import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AuthLoginCompletion,
  AuthLoginHandle,
  AuthLoginOptions,
  AuthLogoutResult,
  AuthStatusResult,
} from "../../auth_controller.ts";
import { sweepTempDirectory } from "../../child_env.ts";
import { hasExpiredQuotaCooldown } from "../../core/auth_expiry.ts";
import { ConcurrencyGate } from "../../core/concurrency_gate.ts";
import { JsonRpcStdioClient } from "../../core/jsonrpc_stdio_client.ts";
import { chmodIfPosix, resolveSpawnCommand } from "../../core/platform.ts";
import { normalizeToolInputSchema } from "../../core/schema_normalizer.ts";
import { TelemetryStore } from "../../core/telemetry.ts";
import type { CliDockConfig, CliDockServerEngine, DualModelListResponse } from "../../core/types.ts";
import { CLIDOCK_VERSION } from "../../core/version.ts";
import {
  computeCanonicalHash,
  ensureIsolatedGitBarrier,
  WarmSessionPool,
  type WarmPoolContentBlock,
} from "../../core/warm_session_pool.ts";
import {
  DockError,
  DockEventBus,
  normalizeDockError,
  parseAllowIgnoredParams,
  type CountTokensResult,
  type DockHooks,
  type DockLogger,
  type DockProfile,
  type HealthPayload,
  type MessagesCreateRequest,
  type MessagesJsonResult,
  type MessagesStreamResult,
  type QuotaBucketInfo,
  type QuotaCreditsInfo,
  type QuotaSnapshot,
  type QuotaWindowInfo,
  type RequestExecutionOptions,
  type RuntimeConfigUpdate,
} from "../../engine.ts";
import type { CallerToolDefinition } from "../../mcp_tool_bridge.ts";
import { ModelCatalog, type ModelDefinition } from "../../model_catalog.ts";
import {
  buildStatelessContentBlocks,
  estimateApproximateTokens,
  normalizeSystemPrompt,
  validateMessages,
} from "../../prompt_mapper.ts";
import {
  classifyUpstreamError,
  collectMessageFromEvents,
  type AnthropicSseEvent,
} from "../../stream_translator.ts";
import type { ProbeSnapshot } from "../../version_adapter.ts";
import {
  buildCodexAppServerArgs,
  buildCodexAuthLoginArgs,
  buildCodexAuthLogoutArgs,
  buildCodexChildEnv,
  buildCodexThreadWebSearchConfig,
  CODEX_RPC_METHODS,
  CodexCapabilityRegistry,
  readCodexIsolatedTokenExpiry,
  resolveCodexBinaryPath,
} from "./adapter.ts";
import { DEFAULT_CODEX_STATIC_MODELS } from "./catalog.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_ROOT = path.resolve(THIS_DIR, "../../..");

const NOOP_LOGGER: DockLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

const NEUTRAL_CODEX_BASE_INSTRUCTIONS = "You are a helpful, accurate assistant.";

interface AsyncEventQueue<T> {
  push: (item: T) => void;
  fail: (err: Error) => void;
  finish: () => void;
  iterator: AsyncGenerator<T, void, void>;
}

function createAsyncEventQueue<T>(): AsyncEventQueue<T> {
  const buffer: T[] = [];
  let error: Error | null = null;
  let done = false;
  let waiter: { resolve: (r: IteratorResult<T, void>) => void; reject: (e: Error) => void } | null = null;

  return {
    push: (item: T) => {
      if (done || error) return;
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.resolve({ value: item, done: false });
      } else {
        buffer.push(item);
      }
    },
    fail: (err: Error) => {
      if (done || error) return;
      error = err;
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.reject(err);
      }
    },
    finish: () => {
      if (done || error) return;
      done = true;
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.resolve({ value: undefined, done: true });
      }
    },
    iterator: (async function* () {
      while (true) {
        if (buffer.length > 0) {
          yield buffer.shift()!;
          continue;
        }
        if (error) throw error;
        if (done) return;
        const next = await new Promise<IteratorResult<T, void>>((resolve, reject) => {
          waiter = { resolve, reject };
        });
        if (next.done) return;
        yield next.value;
      }
    })(),
  };
}

function parseCodexRateLimitSnapshot(
  rawRateLimits: Record<string, unknown>,
  fullPayload?: Record<string, unknown>,
  tokenUsagePayload?: Record<string, unknown> | null,
): QuotaSnapshot {
  const ordinaryAllowed = fullPayload?.ordinaryUsageAllowed !== false;
  const planType = typeof rawRateLimits.planType === "string" ? rawRateLimits.planType : "codex";

  const extractWin = (w: unknown): QuotaWindowInfo | null => {
    if (!w || typeof w !== "object") return null;
    const obj = w as Record<string, unknown>;
    const pct =
      typeof obj.usedPercent === "number"
        ? obj.usedPercent
        : typeof obj.utilization === "number"
          ? obj.utilization <= 1
            ? obj.utilization * 100
            : obj.utilization
          : null;
    const resetsAt = typeof obj.resetsAt === "number" ? obj.resetsAt : null;
    return {
      utilization: pct !== null ? Math.min(1, Math.max(0, pct / 100)) : null,
      resetsAt,
      status: !ordinaryAllowed || (pct !== null && pct >= 100) ? "rejected" : pct !== null && pct >= 85 ? "allowed_warning" : "allowed",
    };
  };

  const makeBucket = (
    id: string,
    label: string,
    group: string,
    win: QuotaWindowInfo | null,
    windowLabel?: string,
    modelIds?: string[],
  ): QuotaBucketInfo | null => {
    if (!win || win.utilization === null) return null;
    const util = Math.min(1, Math.max(0, win.utilization));
    const rem = Math.max(0, 1 - util);
    return {
      id,
      label,
      group,
      utilization: util,
      remainingFraction: rem,
      usedPercent: Math.round(util * 1000) / 10,
      remainingPercent: Math.round(rem * 1000) / 10,
      resetsAt: win.resetsAt,
      resetsAtIso: win.resetsAt ? new Date(win.resetsAt * 1000).toISOString() : null,
      refreshWindowLabel: windowLabel ?? null,
      status: win.status ?? "allowed",
      ...(modelIds && modelIds.length > 0 ? { modelIds } : {}),
    };
  };

  const fiveHour = extractWin(rawRateLimits.primary);
  const sevenDay = extractWin(rawRateLimits.secondary);
  const buckets: QuotaBucketInfo[] = [];

  const b5 = makeBucket("primary_5h", "5-Hour Rolling Window", "session", fiveHour, "5h window");
  if (b5) buckets.push(b5);
  const b7 = makeBucket("secondary_7d", "7-Day Weekly Window", "weekly", sevenDay, "7d window");
  if (b7) buckets.push(b7);

  // Individual limit if present
  if (rawRateLimits.individualLimit && typeof rawRateLimits.individualLimit === "object") {
    const il = rawRateLimits.individualLimit as Record<string, unknown>;
    const remPct = typeof il.remainingPercent === "number" ? il.remainingPercent : null;
    const resetsAt = typeof il.resetsAt === "number" ? il.resetsAt : null;
    if (remPct !== null) {
      const rem = Math.min(1, Math.max(0, remPct / 100));
      const util = 1 - rem;
      buckets.push({
        id: "individual_limit",
        label: "Individual Seat Limit",
        group: "seat",
        utilization: util,
        remainingFraction: rem,
        usedPercent: Math.round(util * 1000) / 10,
        remainingPercent: Math.round(rem * 1000) / 10,
        resetsAt,
        resetsAtIso: resetsAt ? new Date(resetsAt * 1000).toISOString() : null,
        refreshWindowLabel: null,
        status: rem <= 0 ? "rejected" : "allowed",
      });
    }
  }

  // Dynamic per-model / per-bucket limits from rateLimitsByLimitId
  const byId =
    fullPayload?.rateLimitsByLimitId && typeof fullPayload.rateLimitsByLimitId === "object"
      ? (fullPayload.rateLimitsByLimitId as Record<string, unknown>)
      : null;
  if (byId) {
    for (const [limitId, rawSnap] of Object.entries(byId)) {
      if (!rawSnap || typeof rawSnap !== "object") continue;
      const snap = rawSnap as Record<string, unknown>;
      const limitName =
        typeof snap.limitName === "string" && snap.limitName.trim()
          ? snap.limitName.trim()
          : typeof snap.normalModelSlug === "string" && snap.normalModelSlug.trim()
            ? snap.normalModelSlug.trim()
            : limitId;
      const modelSlug = typeof snap.normalModelSlug === "string" ? [snap.normalModelSlug] : undefined;
      const pWin = extractWin(snap.primary);
      const sWin = extractWin(snap.secondary);
      const bp = makeBucket(`${limitId}_5h`, `${limitName} (5h)`, "model_bucket", pWin, "5h window", modelSlug);
      if (bp && !buckets.some((x) => x.label === bp.label)) buckets.push(bp);
      const bs = makeBucket(`${limitId}_7d`, `${limitName} (7d)`, "model_bucket", sWin, "7d window", modelSlug);
      if (bs && !buckets.some((x) => x.label === bs.label)) buckets.push(bs);
    }
  }

  // Credits & reset credits
  let credits: QuotaCreditsInfo | null = null;
  if (rawRateLimits.credits && typeof rawRateLimits.credits === "object") {
    const c = rawRateLimits.credits as Record<string, unknown>;
    const hasCredits = c.hasCredits === true;
    const unlimited = c.unlimited === true;
    const balance =
      typeof c.balance === "number"
        ? c.balance
        : typeof c.balance === "string" && Number.isFinite(Number.parseFloat(c.balance))
          ? Number.parseFloat(c.balance)
          : null;
    const resetCredits =
      fullPayload?.rateLimitResetCredits && typeof fullPayload.rateLimitResetCredits === "object"
        ? (fullPayload.rateLimitResetCredits as Record<string, unknown>).availableCount
        : undefined;
    const resetNote = typeof resetCredits === "number" && resetCredits > 0 ? ` (+${resetCredits} reset passes)` : "";
    credits = {
      enabled: hasCredits || unlimited,
      unlimited,
      balance,
      used: null,
      limit: null,
      currency: "credits",
      label: unlimited
        ? `Unlimited Credits${resetNote}`
        : balance !== null
          ? `Credits Balance: ${balance}${resetNote}`
          : hasCredits
            ? `Credits Enabled${resetNote}`
            : `No Extra Credits${resetNote}`,
    };
  }

  return {
    updatedAt: new Date().toISOString(),
    status: !ordinaryAllowed ? "rejected" : "allowed",
    rateLimitType: planType,
    subscriptionType: planType,
    fiveHour,
    sevenDay,
    buckets,
    credits,
    accountTokenUsage: tokenUsagePayload ?? null,
    raw: fullPayload ? { ...fullPayload, ...(tokenUsagePayload ? { tokenUsage: tokenUsagePayload } : {}) } : { ...rawRateLimits },
  };
}

export class CodexDockEngine implements CliDockServerEngine {
  public readonly provider = "codex" as const;
  public readonly profile: DockProfile;
  public readonly host: string;
  public readonly port: number;
  public readonly apiKey: string | undefined;
  public readonly corsOrigins: readonly string[];
  public readonly allowDesktopOrigins: boolean;
  public readonly maxBodyBytes: number;
  public readonly ssePingIntervalMs: number;
  public readonly enableControlApi: boolean;
  public readonly events: DockEventBus;
  public readonly telemetry: TelemetryStore;

  public readonly binaryPath: string;
  public readonly configDir: string;
  public readonly workdir: string;
  public readonly tmpDir: string;

  private approxCountTokensVal: boolean;
  private allowMultimodalVal: boolean;
  private allowAssistantPrefillVal: boolean;
  private enableWebToolsDefault: boolean;
  private fastModeDefault: boolean;
  private allowIgnoredSet: Set<string>;

  private readonly baseEnv?: Record<string, string | undefined>;
  private readonly requestTimeoutMs: number;
  private readonly hooks?: DockHooks;
  private readonly logger: DockLogger;

  private readonly registry: CodexCapabilityRegistry;
  private readonly gate: ConcurrencyGate;
  private readonly modelCatalog: ModelCatalog;
  private readonly warmThreads = new WarmSessionPool<{ threadId: string }>({
    maxEntries: 16,
    ttlMs: 10 * 60 * 1000,
  });
  private rpcClient: JsonRpcStdioClient | null = null;

  private latestQuota: QuotaSnapshot | null = null;
  private lastCooldownReprobeAtMs: number = 0;
  private initialized: boolean = false;

  constructor(config: CliDockConfig = {}) {
    const host = (config.host ?? "127.0.0.1").trim();
    if (host !== "127.0.0.1") {
      throw new DockError(
        400,
        "invalid_request_error",
        `Refusing non-loopback bind host '${host}'. clidock strictly binds to 127.0.0.1 only.`,
      );
    }

    this.profile = config.profile === "compat" ? "compat" : "strict";
    const isCompat = this.profile === "compat";

    this.host = host;
    this.port = config.port ?? 4142;
    this.apiKey = config.apiKey && config.apiKey.trim().length > 0 ? config.apiKey.trim() : undefined;
    this.corsOrigins = (config.corsOrigins ?? []).map((o) => o.trim()).filter(Boolean);
    this.allowDesktopOrigins = config.allowDesktopOrigins ?? true;
    this.maxBodyBytes = Math.max(1024, Math.floor(config.maxBodyBytes ?? 32 * 1024 * 1024));
    this.requestTimeoutMs = Math.max(1000, Math.floor(config.requestTimeoutMs ?? 300_000));
    this.ssePingIntervalMs = Math.max(50, Math.floor(config.ssePingIntervalMs ?? 15_000));
    this.enableControlApi = config.enableControlApi === true;

    this.approxCountTokensVal = config.approxCountTokens ?? isCompat;
    this.allowMultimodalVal = config.allowMultimodal !== false;
    this.allowAssistantPrefillVal = config.allowAssistantPrefill ?? isCompat;
    this.enableWebToolsDefault = config.enableWebTools === true;
    this.fastModeDefault = config.fastMode === true;

    this.hooks = config.hooks;
    this.logger = config.logger ?? NOOP_LOGGER;
    this.baseEnv = config.baseEnv;
    this.allowIgnoredSet = parseAllowIgnoredParams(config.allowIgnoredParams ?? (isCompat ? "*" : undefined));
    this.events = new DockEventBus();
    this.telemetry = config.telemetry ?? new TelemetryStore();

    const projectRoot = path.resolve(config.projectRoot ?? DEFAULT_PROJECT_ROOT);
    const stateRoot = path.join(projectRoot, ".state");

    this.binaryPath = resolveCodexBinaryPath(projectRoot, config.binaryPath);
    this.configDir = path.resolve(config.configDir ?? path.join(stateRoot, "codex-home"));
    this.workdir = path.resolve(config.workdir ?? path.join(stateRoot, "codex-workdir"));
    this.tmpDir = path.resolve(config.tmpDir ?? path.join(stateRoot, "tmp"));

    this.registry = new CodexCapabilityRegistry({
      binaryPath: this.binaryPath,
      configDir: this.configDir,
      workdir: this.workdir,
      tmpDir: this.tmpDir,
      baseEnv: this.baseEnv,
    });

    this.gate = new ConcurrencyGate({
      maxConcurrent: config.maxConcurrent ?? 2,
      maxQueueSize: config.maxQueueSize ?? (isCompat ? 16 : 0),
      queueTimeoutMs: config.queueTimeoutMs ?? 45_000,
      minRequestGapMs: config.minRequestGapMs ?? 0,
      onWarning: (msg) => this.logger.warn("concurrency_warning", { provider: "codex", message: msg }),
    });

    this.modelCatalog = new ModelCatalog({
      provider: "codex",
      ownedBy: "openai",
      defaultStaticModels: DEFAULT_CODEX_STATIC_MODELS,
      models: config.models,
      modelsFile: config.modelsFile,
      availableModelsCsv: config.availableModelsCsv,
      allowUnlistedModels: config.allowUnlistedModels ?? isCompat,
    });
  }

  private ensureDirs(): void {
    for (const dir of [this.configDir, this.workdir, this.tmpDir]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodIfPosix(dir, 0o700);
    }
    ensureIsolatedGitBarrier(this.workdir);
  }

  private maybeReprobeExpiredCooldown(): void {
    if (!hasExpiredQuotaCooldown(this.latestQuota)) return;
    const now = Date.now();
    if (now - this.lastCooldownReprobeAtMs < 30_000) return;
    this.lastCooldownReprobeAtMs = now;
    void this.refreshQuota().catch(() => {});
  }

  private getOrCreateRpcClient(): JsonRpcStdioClient {
    if (this.rpcClient) return this.rpcClient;
    this.ensureDirs();
    const env = buildCodexChildEnv({
      configDir: this.configDir,
      tmpDir: this.tmpDir,
      baseEnv: this.baseEnv,
    });

    const client = new JsonRpcStdioClient({
      label: "codex-app-server",
      binaryPath: this.binaryPath,
      args: buildCodexAppServerArgs(),
      cwd: this.workdir,
      env,
      defaultTimeoutMs: 30_000,
      onInitialize: async (c) => {
        await c.requestRaw(
          CODEX_RPC_METHODS.initialize,
          {
            clientInfo: { name: "clidock", version: CLIDOCK_VERSION },
            capabilities: { experimentalApi: true },
          },
          { timeoutMs: 10_000 },
        );
        c.notifyRaw(CODEX_RPC_METHODS.initialized, {});
      },
    });

    // Reject any unexpected command/file approval requests defensively
    client.onServerRequest((msg, respond) => {
      if (
        msg.method === CODEX_RPC_METHODS.serverReqCommandApproval ||
        msg.method === CODEX_RPC_METHODS.serverReqFileApproval
      ) {
        respond({ decision: "decline" });
        return true;
      }
      return false;
    });

    // Listen for live rate-limit rolling updates
    client.onNotification((notif) => {
      if (notif.method === CODEX_RPC_METHODS.notifRateLimitsUpdated && notif.params.rateLimits) {
        this.latestQuota = parseCodexRateLimitSnapshot(notif.params.rateLimits as Record<string, unknown>);
        this.events.emitEvent("rate_limit", { provider: "codex", quota: this.latestQuota });
      }
    });

    this.rpcClient = client;
    return client;
  }

  private async syncLiveCatalogAndQuota(): Promise<void> {
    if (!this.registry.isHealthy()) return;
    try {
      const client = this.getOrCreateRpcClient();
      const modelRes = (await client.request<Record<string, unknown>>(
        CODEX_RPC_METHODS.modelList,
        { includeHidden: false, limit: 100 },
        { timeoutMs: 8000 },
      )) ?? {};
      if (Array.isArray(modelRes.data) && modelRes.data.length > 0) {
        const discovered: ModelDefinition[] = [];
        for (const item of modelRes.data) {
          if (!item || typeof item !== "object") continue;
          const m = item as Record<string, unknown>;
          if (typeof m.id !== "string" || !m.id) continue;
          const efforts = Array.isArray(m.supportedReasoningEfforts)
            ? m.supportedReasoningEfforts
                .map((e) => (e && typeof e === "object" && typeof (e as Record<string, unknown>).reasoningEffort === "string" ? String((e as Record<string, unknown>).reasoningEffort) : ""))
                .filter(Boolean)
            : undefined;
          discovered.push({
            id: m.id,
            object: "model",
            created: 1790812800,
            created_at: "2026-10-01T00:00:00Z",
            owned_by: "openai",
            provider: "codex",
            display_name: typeof m.displayName === "string" && m.displayName ? m.displayName : m.id,
            type: "model",
            ...(typeof m.description === "string" && m.description ? { description: m.description } : {}),
            ...(efforts && efforts.length > 0 ? { supported_efforts: efforts } : {}),
            ...(Array.isArray(m.inputModalities) ? { input_modalities: m.inputModalities.map(String) } : {}),
          });
        }
        if (discovered.length > 0) {
          this.modelCatalog.mergeDiscoveredModels(discovered);
        }
      }
    } catch {
      // keep static fallback catalog if daemon cannot list models
    }

    try {
      await this.refreshQuota();
    } catch {
      // ignore unauthenticated quota read at startup
    }
  }

  public async init(): Promise<ProbeSnapshot> {
    this.ensureDirs();
    sweepTempDirectory(this.tmpDir, 3600_000);
    const snap = await this.registry.probe();
    this.initialized = true;
    await this.syncLiveCatalogAndQuota();
    this.events.emitEvent("health_changed", { provider: "codex", health: this.health() });
    return snap;
  }

  public async refreshProbes(): Promise<ProbeSnapshot> {
    const snap = await this.registry.probe();
    this.initialized = true;
    await this.syncLiveCatalogAndQuota();
    return snap;
  }

  public updateConfig(update: RuntimeConfigUpdate): void {
    if (update.allowIgnoredParams !== undefined) {
      this.allowIgnoredSet = parseAllowIgnoredParams(update.allowIgnoredParams);
    }
    if (update.approxCountTokens !== undefined) this.approxCountTokensVal = update.approxCountTokens;
    if (update.allowAssistantPrefill !== undefined) this.allowAssistantPrefillVal = update.allowAssistantPrefill;
    if (update.enableWebTools !== undefined) this.enableWebToolsDefault = update.enableWebTools;
    if (update.fastMode !== undefined) this.fastModeDefault = update.fastMode;
    if (
      update.maxConcurrent !== undefined ||
      update.maxQueueSize !== undefined ||
      update.minRequestGapMs !== undefined
    ) {
      this.gate.updateLimits({
        maxConcurrent: update.maxConcurrent,
        maxQueueSize: update.maxQueueSize,
        minRequestGapMs: update.minRequestGapMs,
      });
    }
    if (update.models !== undefined || update.allowUnlistedModels !== undefined) {
      this.modelCatalog.reload({
        models: update.models,
        allowUnlistedModels: update.allowUnlistedModels,
      });
    }
  }

  public logHttpError(info: Record<string, unknown>): void {
    this.logger.warn("http_error", info);
  }

  public isHealthy(): boolean {
    return this.registry.isHealthy();
  }

  public quota(): QuotaSnapshot | null {
    this.maybeReprobeExpiredCooldown();
    return this.latestQuota ? { ...this.latestQuota } : null;
  }

  public async refreshQuota(): Promise<QuotaSnapshot | null> {
    if (!this.registry.isHealthy()) return null;
    try {
      const client = this.getOrCreateRpcClient();
      const [res, tokRes] = await Promise.all([
        client.request<Record<string, unknown>>(CODEX_RPC_METHODS.accountRateLimitsRead, {}, { timeoutMs: 8000 }).catch(() => null),
        client.request<Record<string, unknown>>(CODEX_RPC_METHODS.accountTokenUsageRead, {}, { timeoutMs: 6000 }).catch(() => null),
      ]);
      if (res && res.rateLimits && typeof res.rateLimits === "object") {
        this.latestQuota = parseCodexRateLimitSnapshot(res.rateLimits as Record<string, unknown>, res, tokRes);
        return this.quota();
      }
      if (tokRes) {
        this.latestQuota = {
          updatedAt: new Date().toISOString(),
          status: "allowed",
          rateLimitType: "codex",
          subscriptionType: "codex",
          fiveHour: null,
          sevenDay: null,
          buckets: [],
          credits: null,
          accountTokenUsage: tokRes,
          raw: { tokenUsage: tokRes },
        };
        return this.quota();
      }
    } catch {
      // unauthenticated or unavailable
    }
    return this.quota();
  }

  public health(): HealthPayload {
    const snap = this.registry.snapshot();
    return {
      status: snap.status,
      profile: this.profile,
      version_state: snap.versionState,
      mode: snap.mode,
      binary_path: snap.binaryPath,
      binary_version: snap.binaryVersion,
      isolated_config_dir: snap.isolatedConfigDir,
      session_mode: "stateless",
      mcp_transport: "http",
      active_children: this.gate.getActiveCount(),
      queued_requests: this.gate.getQueuedCount(),
      quota: this.quota(),
      warnings: snap.warnings,
      capabilities: snap.capabilities,
    };
  }

  public listModels(): DualModelListResponse {
    return this.modelCatalog.list();
  }

  public getModel(id: string): ModelDefinition | null {
    return this.modelCatalog.get(id);
  }

  public countTokens(req: Partial<MessagesCreateRequest>): CountTokensResult {
    if (!this.approxCountTokensVal) {
      throw new DockError(
        501,
        "api_error",
        "POST /v1/messages/count_tokens requires compat profile or approxCountTokens=true.",
      );
    }
    this.modelCatalog.validate(req.model);
    const inputTokens = estimateApproximateTokens(req.system, req.messages, req.tools);
    return {
      input_tokens: inputTokens,
      headers: { "X-Layer-Token-Count": "approximate" },
    };
  }

  public async authStatus(): Promise<AuthStatusResult> {
    this.ensureDirs();
    try {
      const client = this.getOrCreateRpcClient();
      const res = (await client.request<Record<string, unknown>>(
        CODEX_RPC_METHODS.accountRead,
        { refreshToken: false },
        { timeoutMs: 8000 },
      )) ?? {};
      const acct = res.account && typeof res.account === "object" ? (res.account as Record<string, unknown>) : null;
      if (acct) {
        const acctType = typeof acct.type === "string" ? acct.type : "chatgpt";
        const loginExpiresAt =
          typeof acct.expiresAt === "string"
            ? acct.expiresAt
            : readCodexIsolatedTokenExpiry(this.configDir);
        return {
          loggedIn: true,
          authMethod: acctType,
          apiProvider: "openai",
          configDirectory: this.configDir,
          projectsDirectory: null,
          loginExpiresAt,
          email: typeof acct.email === "string" ? acct.email : null,
          orgId: typeof res.userId === "string" ? res.userId : null,
          orgName: typeof acct.workspaceName === "string" ? acct.workspaceName : null,
          subscriptionType: typeof acct.planType === "string" ? acct.planType : null,
          raw: res,
        };
      }
      return {
        loggedIn: false,
        authMethod: "none",
        apiProvider: "openai",
        configDirectory: this.configDir,
        projectsDirectory: null,
        loginExpiresAt: null,
        email: null,
        orgId: null,
        orgName: null,
        subscriptionType: null,
        raw: res,
      };
    } catch (err) {
      return {
        loggedIn: false,
        authMethod: "none",
        apiProvider: "openai",
        configDirectory: this.configDir,
        projectsDirectory: null,
        loginExpiresAt: null,
        email: null,
        orgId: null,
        orgName: null,
        subscriptionType: null,
        raw: { error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  public startAuthLogin(options: AuthLoginOptions & { deviceAuth?: boolean } = {}): AuthLoginHandle {
    this.ensureDirs();
    if (!fs.existsSync(this.binaryPath)) {
      const msg = `OpenAI Codex CLI binary is not installed at ${this.binaryPath}. Run 'clidock install codex' (or '/install codex') to download it.`;
      return {
        pid: undefined,
        authUrlPromise: Promise.resolve(null),
        submitCode: () => false,
        waitForCompletion: () => Promise.reject(new Error(msg)),
        cancel: () => {},
      };
    }

    const interactive = options.interactive === true;
    const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;

    if (!interactive) {
      // Programmatic non-interactive OAuth / device-code via codex app-server JSON-RPC!
      const client = this.getOrCreateRpcClient();
      let loginId: string | null = null;
      let cancelled = false;

      let resolveUrl!: (url: string | null) => void;
      const authUrlPromise = new Promise<string | null>((r) => {
        resolveUrl = r;
      });

      const completionPromise = new Promise<AuthLoginCompletion>((resolve, reject) => {
        const timer = setTimeout(() => {
          unsub();
          reject(new Error(`Codex login timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref();

        const unsub = client.onNotification((notif) => {
          if (notif.method === CODEX_RPC_METHODS.notifLoginCompleted) {
            if (loginId && notif.params.loginId && notif.params.loginId !== loginId) return;
            clearTimeout(timer);
            unsub();
            void (async () => {
              const status = await this.authStatus();
              await this.syncLiveCatalogAndQuota();
              this.events.emitEvent("auth_state_changed", { provider: "codex", status });
              resolve({
                ok: notif.params.success === true && status.loggedIn,
                exitCode: notif.params.success === true ? 0 : 1,
                authUrl: null,
                status,
                stdout: JSON.stringify(notif.params),
                stderr: typeof notif.params.error === "string" ? notif.params.error : "",
              });
            })();
          }
        });

        void (async () => {
          try {
            const loginParams = options.deviceAuth ? { type: "chatgptDeviceCode" } : { type: "chatgpt" };
            const res = (await client.request<Record<string, unknown>>(
              CODEX_RPC_METHODS.accountLoginStart,
              loginParams,
              { timeoutMs: 15_000 },
            )) ?? {};
            if (cancelled) return;
            loginId = typeof res.loginId === "string" ? res.loginId : null;
            const url =
              typeof res.authUrl === "string"
                ? res.authUrl
                : typeof res.verificationUrl === "string"
                  ? `${res.verificationUrl}${typeof res.userCode === "string" ? ` (Code: ${res.userCode})` : ""}`
                  : null;
            resolveUrl(url);
          } catch (err) {
            clearTimeout(timer);
            unsub();
            resolveUrl(null);
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        })();
      });

      return {
        pid: client.pid,
        authUrlPromise,
        submitCode: () => false,
        waitForCompletion: () => completionPromise,
        cancel: () => {
          cancelled = true;
          if (loginId) {
            void client.request(CODEX_RPC_METHODS.accountLoginCancel, { loginId }).catch(() => {});
          }
        },
      };
    }

    // Interactive CLI login (`./bin/codex login` or `--device-auth`)
    if (!fs.existsSync(this.binaryPath)) {
      const msg = `OpenAI Codex CLI binary is not installed at ${this.binaryPath}. Run 'clidock install codex' (or '/install codex') to download it.`;
      return {
        pid: undefined,
        authUrlPromise: Promise.resolve(null),
        submitCode: () => false,
        waitForCompletion: () => Promise.reject(new Error(msg)),
        cancel: () => {},
      };
    }

    const env = buildCodexChildEnv({
      configDir: this.configDir,
      tmpDir: this.tmpDir,
      baseEnv: this.baseEnv,
    });
    const args = buildCodexAuthLoginArgs({ deviceAuth: options.deviceAuth });
    const loginCmd = resolveSpawnCommand(this.binaryPath, args);
    const child = spawn(loginCmd.command, loginCmd.args, {
      cwd: this.workdir,
      env,
      windowsHide: true,
      stdio: ["inherit", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let detectedUrl: string | null = null;
    let urlResolved = false;
    let resolveUrl!: (url: string | null) => void;
    const authUrlPromise = new Promise<string | null>((r) => {
      resolveUrl = r;
    });

    const scanUrl = (chunk: string): void => {
      if (urlResolved) return;
      const m = chunk.match(/https:\/\/[^\s"'<>]+/);
      if (m) {
        detectedUrl = m[0];
        urlResolved = true;
        resolveUrl(detectedUrl);
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (c: string) => {
      stdout += c;
      process.stdout.write(c);
      scanUrl(c);
    });
    child.stderr?.on("data", (c: string) => {
      stderr += c;
      process.stderr.write(c);
      scanUrl(c);
    });

    const completionPromise = new Promise<AuthLoginCompletion>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        if (!urlResolved) {
          urlResolved = true;
          resolveUrl(detectedUrl);
        }
        reject(new Error(`Codex CLI login timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!urlResolved) {
          urlResolved = true;
          resolveUrl(detectedUrl);
        }
        const code = (err as { code?: string }).code;
        if (code === "ENOENT") {
          reject(
            new Error(
              `OpenAI Codex CLI binary is not installed at ${this.binaryPath}. Run 'clidock install codex' (or '/install codex') to download it.`,
            ),
          );
          return;
        }
        reject(err);
      });

      child.on("close", async (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!urlResolved) {
          urlResolved = true;
          resolveUrl(detectedUrl);
        }
        // Restart daemon if running so it reloads fresh isolated auth file
        if (this.rpcClient) {
          await this.rpcClient.restart().catch(() => {});
        }
        const status = await this.authStatus();
        await this.syncLiveCatalogAndQuota();
        this.events.emitEvent("auth_state_changed", { provider: "codex", status });
        resolve({
          ok: code === 0 && status.loggedIn,
          exitCode: code,
          authUrl: detectedUrl,
          status,
          stdout,
          stderr,
        });
      });
    });

    return {
      pid: child.pid,
      authUrlPromise,
      submitCode: () => false,
      waitForCompletion: () => completionPromise,
      cancel: () => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      },
    };
  }

  public async authLogout(): Promise<AuthLogoutResult> {
    this.ensureDirs();
    let stdout = "";
    let stderr = "";
    let exitCode: number | null = 0;

    this.warmThreads.clearAll();

    try {
      const client = this.getOrCreateRpcClient();
      await client.request(CODEX_RPC_METHODS.accountLogout, {}, { timeoutMs: 8000 });
    } catch {
      const env = buildCodexChildEnv({ configDir: this.configDir, tmpDir: this.tmpDir, baseEnv: this.baseEnv });
      await new Promise<void>((resolve) => {
        const logoutCmd = resolveSpawnCommand(this.binaryPath, buildCodexAuthLogoutArgs());
        const child = spawn(logoutCmd.command, logoutCmd.args, {
          cwd: this.workdir,
          env,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        child.stdout?.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
        });
        child.stderr?.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        child.on("close", (c) => {
          exitCode = c;
          resolve();
        });
        child.on("error", () => resolve());
      });
    }

    try {
      fs.rmSync(path.join(this.configDir, "auth.json"), { force: true });
    } catch {
      // ignore
    }

    const status = await this.authStatus();
    this.latestQuota = null;
    this.events.emitEvent("auth_state_changed", { provider: "codex", status });
    return {
      ok: !status.loggedIn,
      exitCode,
      stdout,
      stderr,
      status,
    };
  }

  private isParamIgnoredAllowed(paramName: string, perReqAllow: boolean): boolean {
    if (perReqAllow) return true;
    return this.allowIgnoredSet.has("*") || this.allowIgnoredSet.has(paramName.toLowerCase());
  }

  private buildHeaders(ignoredParams: string[], assistedParams: string[], filteredThinking: boolean): Record<string, string> {
    const headers: Record<string, string> = {};
    if (ignoredParams.length > 0) headers["X-Layer-Ignored-Params"] = [...new Set(ignoredParams)].join(",");
    if (assistedParams.length > 0) headers["X-Layer-Assisted-Params"] = [...new Set(assistedParams)].join(",");
    if (filteredThinking) headers["X-Layer-Filtered-Blocks"] = "thinking";
    if (this.latestQuota?.fiveHour && this.latestQuota.fiveHour.utilization !== null) {
      headers["X-Layer-Quota-5h"] = `utilization=${this.latestQuota.fiveHour.utilization};resets_at=${this.latestQuota.fiveHour.resetsAt ?? ""}`;
    }
    if (this.latestQuota?.sevenDay && this.latestQuota.sevenDay.utilization !== null) {
      headers["X-Layer-Quota-7d"] = `utilization=${this.latestQuota.sevenDay.utilization};resets_at=${this.latestQuota.sevenDay.resetsAt ?? ""}`;
    }
    return headers;
  }

  public async createMessageStream(
    req: MessagesCreateRequest,
    opts: RequestExecutionOptions = {},
  ): Promise<MessagesStreamResult> {
    if (!this.initialized) {
      throw new DockError(503, "overloaded_error", "Codex engine not initialized. Call init() first.");
    }
    if (!this.registry.isHealthy()) {
      throw new DockError(
        503,
        "overloaded_error",
        `Codex engine unhealthy: ${this.registry.snapshot().warnings.join("; ")}`,
      );
    }

    const requestId = `req_codex_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const startedAt = Date.now();
    const perReqAllow = opts.allowIgnoredParamsHeader === true;
    const ignoredParams: string[] = [];
    const assistedParams: string[] = [];

    const model = this.modelCatalog.validate(req.model);
    if (req.max_tokens !== undefined && req.max_tokens !== null) {
      if (typeof req.max_tokens !== "number" || !Number.isInteger(req.max_tokens) || req.max_tokens <= 0) {
        throw new DockError(400, "invalid_request_error", "Field 'max_tokens' must be a positive integer.");
      }
      ignoredParams.push("max_tokens");
    }

    for (const p of ["temperature", "top_p", "top_k", "stop_sequences"]) {
      if (req[p] !== undefined && req[p] !== null) {
        if (!this.isParamIgnoredAllowed(p, perReqAllow)) {
          throw new DockError(
            400,
            "invalid_request_error",
            `Parameter '${p}' cannot be enforced by Codex CLI in strict mode. Enable compat profile or allowIgnoredParams.`,
          );
        }
        ignoredParams.push(p);
      }
    }

    // Thinking & effort extraction
    let allowThinkingBlocks = false;
    let effortStr: string | undefined;
    if (opts.effortHeader) effortStr = opts.effortHeader.trim().toLowerCase();
    else if (typeof req.reasoning_effort === "string") effortStr = req.reasoning_effort.trim().toLowerCase();

    if (req.thinking && typeof req.thinking === "object" && !Array.isArray(req.thinking)) {
      const tType = req.thinking.type;
      if (typeof req.thinking.effort === "string" && !effortStr) {
        effortStr = req.thinking.effort.trim().toLowerCase();
      }
      if (tType === "enabled" || tType === "adaptive" || tType === "between_tools") {
        allowThinkingBlocks = true;
      } else if (tType === "disabled") {
        allowThinkingBlocks = false;
      }
    }
    if (effortStr && req.thinking === undefined) {
      allowThinkingBlocks = true;
    }

    // Structured JSON Schema extraction
    let outputSchema: Record<string, unknown> | undefined;
    if (req.output_config && typeof req.output_config === "object" && !Array.isArray(req.output_config)) {
      if (typeof req.output_config.effort === "string" && !effortStr) {
        effortStr = req.output_config.effort.trim().toLowerCase();
      }
      const fmt = req.output_config.format as Record<string, unknown> | undefined;
      if (fmt && fmt.type === "json_schema" && fmt.schema && typeof fmt.schema === "object") {
        outputSchema = fmt.schema as Record<string, unknown>;
      }
    }
    if (!outputSchema && req.response_format && typeof req.response_format === "object") {
      const rf = req.response_format;
      if (rf.type === "json_schema") {
        const inner = rf.json_schema && typeof rf.json_schema === "object" ? (rf.json_schema as Record<string, unknown>) : rf;
        if (inner.schema && typeof inner.schema === "object") {
          outputSchema = inner.schema as Record<string, unknown>;
        }
      }
    }

    // Tools & live web search extraction
    let tools: CallerToolDefinition[] = [];
    let wantWebSearch = this.enableWebToolsDefault || req.enable_web_tools === true;
    if (opts.webToolsHeader && /^(1|true|all|both|search)$/i.test(opts.webToolsHeader.trim())) {
      wantWebSearch = true;
    }

    if (req.tools !== undefined && req.tools !== null) {
      if (!Array.isArray(req.tools)) {
        throw new DockError(400, "invalid_request_error", "Field 'tools' must be an array.");
      }
      for (let i = 0; i < req.tools.length; i += 1) {
        const raw = req.tools[i];
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          throw new DockError(400, "invalid_request_error", `tools[${i}] must be an object.`);
        }
        const t = raw as Record<string, unknown>;
        const tType = typeof t.type === "string" ? t.type : undefined;
        if (tType && /^web_search/i.test(tType)) {
          wantWebSearch = true;
          continue;
        }
        if (tType && /^web_fetch/i.test(tType)) {
          wantWebSearch = true;
          continue;
        }
        if (typeof t.name !== "string" || !t.name.trim()) {
          throw new DockError(400, "invalid_request_error", `tools[${i}].name must be a non-empty string.`);
        }
        if (!t.input_schema || typeof t.input_schema !== "object" || Array.isArray(t.input_schema)) {
          throw new DockError(400, "invalid_request_error", `tools[${i}].input_schema must be a JSON Schema object.`);
        }
        tools.push({
          name: t.name.trim(),
          description: typeof t.description === "string" ? t.description : "",
          input_schema: t.input_schema as Record<string, unknown>,
        });
      }
    }

    let toolChoiceDirective = "";
    if (req.tool_choice && typeof req.tool_choice === "object" && !Array.isArray(req.tool_choice)) {
      const tcType = req.tool_choice.type;
      if (tcType === "none") {
        tools = [];
        wantWebSearch = false;
      } else if (tcType === "tool" && typeof req.tool_choice.name === "string") {
        const target = req.tool_choice.name.trim();
        tools = tools.filter((t) => t.name === target);
        toolChoiceDirective = `IMPORTANT: You MUST invoke the function "${target}" in this turn.`;
        assistedParams.push("tool_choice");
      } else if (tcType === "any" && tools.length > 0) {
        toolChoiceDirective = `IMPORTANT: You MUST invoke at least one of the provided tools (${tools.map((t) => t.name).join(", ")}) in this turn.`;
        assistedParams.push("tool_choice");
      }
    }

    const fastMode = this.fastModeDefault || opts.fastModeHeader === true || req.fast_mode === true || req.speed === "fast";

    // Validate & flatten messages into Codex UserInput[]
    const validated = validateMessages(req.messages, {
      allowMultimodal: this.allowMultimodalVal,
      allowAssistantPrefill: this.allowAssistantPrefillVal,
    });
    if (validated.assistantPrefillPrefix) {
      assistedParams.push("assistant_prefill");
    }

    let systemText = normalizeSystemPrompt(req.system);
    if (toolChoiceDirective) {
      systemText = systemText ? `${systemText}\n\n${toolChoiceDirective}` : toolChoiceDirective;
    }
    const baseInstructions = systemText.trim().length > 0 ? systemText : NEUTRAL_CODEX_BASE_INSTRUCTIONS;

    let normalizedSchemaCount = 0;
    const dynamicTools = tools.map((t) => {
      const norm = normalizeToolInputSchema(t.input_schema);
      if (norm.modified) normalizedSchemaCount += 1;
      return {
        type: "function",
        name: t.name,
        description: t.description ?? "",
        inputSchema: norm.schema,
      };
    });

    const canPoolThread = !validated.assistantPrefillPrefix && toolChoiceDirective === "";
    const threadConfigHash = computeCanonicalHash({
      model,
      baseInstructions,
      dynamicTools,
      wantWebSearch,
      fastMode,
    });

    if (this.hooks?.onRequest) {
      await this.hooks.onRequest({ requestId, model, stream: req.stream === true });
    }

    const lease = await this.gate.acquire(opts.signal);
    const client = this.getOrCreateRpcClient();

    const warmHit = canPoolThread
      ? this.warmThreads.checkoutMatchingPrefix({
          configHash: threadConfigHash,
          incomingMessages: validated.messages,
          allowToolResultDelta: true,
        })
      : null;

    const blocksForTurn = warmHit
      ? buildStatelessContentBlocks(warmHit.deltaMessages)
      : buildStatelessContentBlocks(validated.messages, validated.assistantPrefillPrefix);

    const codexInputs: Array<Record<string, unknown>> = [];
    const audioCleanupPaths: string[] = [];

    for (const blk of blocksForTurn) {
      if (blk.type === "text" && typeof blk.text === "string") {
        codexInputs.push({ type: "text", text: blk.text });
      } else if (blk.type === "image" && blk.source && typeof blk.source === "object") {
        const src = blk.source as Record<string, unknown>;
        if (src.type === "base64" && typeof src.media_type === "string" && typeof src.data === "string") {
          codexInputs.push({ type: "image", url: `data:${src.media_type};base64,${src.data}` });
        } else if (src.type === "url" && typeof src.url === "string") {
          codexInputs.push({ type: "image", url: src.url });
        }
      } else if (blk.type === "audio" && blk.source && typeof blk.source === "object") {
        const src = blk.source as Record<string, unknown>;
        if (src.type === "base64" && typeof src.data === "string") {
          const mime = typeof src.media_type === "string" ? src.media_type : "audio/wav";
          const ext = mime.includes("mpeg") || mime.includes("mp3")
            ? "mp3"
            : mime.includes("ogg")
              ? "ogg"
              : mime.includes("webm")
                ? "webm"
                : mime.includes("flac")
                  ? "flac"
                  : mime.includes("mp4") || mime.includes("m4a")
                    ? "m4a"
                    : "wav";
          this.ensureDirs();
          const audioPath = path.join(this.tmpDir, `codex-audio-${crypto.randomUUID()}.${ext}`);
          fs.writeFileSync(audioPath, Buffer.from(src.data, "base64"), { mode: 0o600 });
          fs.chmodSync(audioPath, 0o600);
          audioCleanupPaths.push(audioPath);
          codexInputs.push({ type: "localAudio", path: audioPath });
        } else if (src.type === "url" && typeof src.url === "string") {
          codexInputs.push({ type: "audio", url: src.url });
        }
      } else if (blk.type === "document" && blk.source && typeof blk.source === "object") {
        const src = blk.source as Record<string, unknown>;
        if (src.type === "text" && typeof src.data === "string") {
          codexInputs.push({ type: "text", text: `<document>\n${src.data}\n</document>` });
        } else {
          codexInputs.push({ type: "text", text: `[Attached document: ${String(blk.title ?? "document")}]` });
        }
      }
    }
    if (codexInputs.length === 0) {
      codexInputs.push({ type: "text", text: "" });
    }

    let threadId: string | null = warmHit ? warmHit.entry.payload.threadId : null;
    let threadCheckedBackIn = false;
    let turnId: string | null = null;
    const queue = createAsyncEventQueue<AnthropicSseEvent>();

    let messageStarted = false;
    let nextBlockIndex = 0;
    let activeThinkingIdx: number | null = null;
    let activeTextIdx: number | null = null;
    let filteredThinking = false;
    let prefillRemaining = validated.assistantPrefillPrefix ?? "";
    let assistantReplyText = "";
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let reasoningTokens = 0;
    let finishedStream = false;
    let stopReasonFinal: string | null = null;

    const pendingToolCalls: Array<{
      id: string;
      name: string;
      args: Record<string, unknown>;
      respond: (result: unknown) => void;
    }> = [];
    let toolFlushTimer: NodeJS.Timeout | null = null;

    const emitMessageStartIfNeeded = (): void => {
      if (messageStarted) return;
      messageStarted = true;
      queue.push({
        event: "message_start",
        data: {
          type: "message_start",
          message: {
            id: `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
            type: "message",
            role: "assistant",
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: inputTokens, output_tokens: 0 },
          },
        },
      });
    };

    const closeOpenBlocks = (): void => {
      if (activeThinkingIdx !== null) {
        queue.push({
          event: "content_block_stop",
          data: { type: "content_block_stop", index: activeThinkingIdx },
        });
        activeThinkingIdx = null;
      }
      if (activeTextIdx !== null) {
        queue.push({
          event: "content_block_stop",
          data: { type: "content_block_stop", index: activeTextIdx },
        });
        activeTextIdx = null;
      }
    };

    const cleanupListenersAndThread = (): void => {
      if (toolFlushTimer) {
        clearTimeout(toolFlushTimer);
        toolFlushTimer = null;
      }
      unsubNotif();
      unsubServerReq();
      while (audioCleanupPaths.length > 0) {
        const p = audioCleanupPaths.pop()!;
        try {
          fs.rmSync(p, { force: true });
        } catch {
          // ignore
        }
      }
      if (!threadCheckedBackIn && threadId) {
        const tid = threadId;
        threadId = null;
        void client.request(CODEX_RPC_METHODS.threadUnsubscribe, { threadId: tid }, { timeoutMs: 3000 }).catch(() => {});
      }
    };

    const flushInterceptedToolCallsAndHalt = (): void => {
      if (finishedStream || pendingToolCalls.length === 0) return;
      finishedStream = true;
      emitMessageStartIfNeeded();
      closeOpenBlocks();

      for (const tc of pendingToolCalls) {
        const idx = nextBlockIndex++;
        queue.push({
          event: "content_block_start",
          data: {
            type: "content_block_start",
            index: idx,
            content_block: { type: "tool_use", id: tc.id, name: tc.name, input: {} },
          },
        });
        queue.push({
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index: idx,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(tc.args) },
          },
        });
        queue.push({
          event: "content_block_stop",
          data: { type: "content_block_stop", index: idx },
        });
      }

      stopReasonFinal = "tool_use";
      queue.push({
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null },
          usage: {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            ...(cacheReadTokens > 0 ? { cache_read_input_tokens: cacheReadTokens } : {}),
          },
        },
      });
      queue.push({ event: "message_stop", data: { type: "message_stop" } });

      // Interrupt turn immediately so Codex does NOT run a second model turn after dynamic tool call!
      if (threadId && turnId) {
        void client
          .request(CODEX_RPC_METHODS.turnInterrupt, { threadId, turnId }, { timeoutMs: 3000 })
          .catch(() => {});
      }
      for (const tc of pendingToolCalls) {
        tc.respond({
          success: false,
          contentItems: [{ type: "inputText", text: "Tool execution delegated to API caller." }],
        });
      }

      if (canPoolThread && !opts.signal?.aborted && threadId) {
        const pooledTid = threadId;
        threadCheckedBackIn = true;
        threadId = null;
        const assistantBlocks: WarmPoolContentBlock[] = [];
        if (assistantReplyText) {
          assistantBlocks.push({ type: "text", text: assistantReplyText });
        }
        for (const tc of pendingToolCalls) {
          assistantBlocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.args });
        }
        cleanupListenersAndThread();
        this.warmThreads.checkin({
          id: pooledTid,
          configHash: threadConfigHash,
          requestMessages: validated.messages,
          assistantBlocks,
          payload: { threadId: pooledTid },
          onDispose: () => {
            void client.request(CODEX_RPC_METHODS.threadUnsubscribe, { threadId: pooledTid }, { timeoutMs: 3000 }).catch(() => {});
          },
        });
      } else {
        cleanupListenersAndThread();
      }
      queue.finish();
    };

    const unsubServerReq = client.onServerRequest((msg, respond) => {
      if (msg.method !== CODEX_RPC_METHODS.serverReqDynamicToolCall) return false;
      if (!threadId || msg.params.threadId !== threadId) return false;

      const callId = typeof msg.params.callId === "string" ? msg.params.callId : `toolu_${crypto.randomUUID().slice(0, 12)}`;
      const toolName = typeof msg.params.tool === "string" ? msg.params.tool : "tool";
      const rawArgs = msg.params.arguments;
      const argsObj =
        rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};

      pendingToolCalls.push({ id: callId, name: toolName, args: argsObj, respond });
      if (!toolFlushTimer) {
        // Short 25ms coalescing window to capture all parallel dynamic tool calls in the same response batch
        toolFlushTimer = setTimeout(() => {
          flushInterceptedToolCallsAndHalt();
        }, 25);
        toolFlushTimer.unref();
      }
      return true;
    });

    const unsubNotif = client.onNotification((notif) => {
      if (finishedStream || !threadId) return;
      if (notif.params.threadId && notif.params.threadId !== threadId) return;

      if (notif.method === CODEX_RPC_METHODS.notifTokenUsage) {
        const tu = notif.params.tokenUsage as Record<string, unknown> | undefined;
        const last = tu?.last as Record<string, unknown> | undefined;
        if (last) {
          const rawIn = typeof last.inputTokens === "number" ? last.inputTokens : inputTokens;
          const rawCached = typeof last.cachedInputTokens === "number" ? last.cachedInputTokens : cacheReadTokens;
          inputTokens = rawCached > 0 && rawIn >= rawCached ? rawIn - rawCached : rawIn;
          cacheReadTokens = rawCached;
          if (typeof last.outputTokens === "number") outputTokens = last.outputTokens;
          if (typeof last.reasoningOutputTokens === "number") reasoningTokens = last.reasoningOutputTokens;
        }
        return;
      }

      if (
        notif.method === CODEX_RPC_METHODS.notifReasoningSummaryDelta ||
        notif.method === CODEX_RPC_METHODS.notifReasoningTextDelta
      ) {
        const deltaText = typeof notif.params.delta === "string" ? notif.params.delta : "";
        if (!deltaText) return;
        if (!allowThinkingBlocks) {
          filteredThinking = true;
          return;
        }
        emitMessageStartIfNeeded();
        if (activeTextIdx !== null) {
          queue.push({ event: "content_block_stop", data: { type: "content_block_stop", index: activeTextIdx } });
          activeTextIdx = null;
        }
        if (activeThinkingIdx === null) {
          activeThinkingIdx = nextBlockIndex++;
          queue.push({
            event: "content_block_start",
            data: {
              type: "content_block_start",
              index: activeThinkingIdx,
              content_block: { type: "thinking", thinking: "" },
            },
          });
        }
        queue.push({
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index: activeThinkingIdx,
            delta: { type: "thinking_delta", thinking: deltaText },
          },
        });
        return;
      }

      if (notif.method === CODEX_RPC_METHODS.notifAgentDelta) {
        const deltaText = typeof notif.params.delta === "string" ? notif.params.delta : "";
        if (!deltaText) return;
        emitMessageStartIfNeeded();
        if (activeThinkingIdx !== null) {
          queue.push({ event: "content_block_stop", data: { type: "content_block_stop", index: activeThinkingIdx } });
          activeThinkingIdx = null;
        }
        if (activeTextIdx === null) {
          activeTextIdx = nextBlockIndex++;
          queue.push({
            event: "content_block_start",
            data: { type: "content_block_start", index: activeTextIdx, content_block: { type: "text", text: "" } },
          });
          if (prefillRemaining.length > 0) {
            assistantReplyText += prefillRemaining;
            queue.push({
              event: "content_block_delta",
              data: {
                type: "content_block_delta",
                index: activeTextIdx,
                delta: { type: "text_delta", text: prefillRemaining },
              },
            });
            prefillRemaining = "";
          }
        }
        assistantReplyText += deltaText;
        queue.push({
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index: activeTextIdx,
            delta: { type: "text_delta", text: deltaText },
          },
        });
        return;
      }

      if (notif.method === CODEX_RPC_METHODS.notifError) {
        const errObj = notif.params.error as Record<string, unknown> | undefined;
        const msg =
          typeof errObj?.message === "string"
            ? errObj.message
            : typeof notif.params.message === "string"
              ? notif.params.message
              : "Codex turn error";
        if (notif.params.willRetry === true) return;
        finishedStream = true;
        cleanupListenersAndThread();
        queue.fail(classifyUpstreamError(msg));
        return;
      }

      if (notif.method === CODEX_RPC_METHODS.notifTurnCompleted) {
        if (pendingToolCalls.length > 0) {
          flushInterceptedToolCallsAndHalt();
          return;
        }
        const turnObj = notif.params.turn as Record<string, unknown> | undefined;
        const status = typeof turnObj?.status === "string" ? turnObj.status : "completed";
        if (status === "failed") {
          const turnErr = turnObj?.error as Record<string, unknown> | undefined;
          const errText = typeof turnErr?.message === "string" ? turnErr.message : "Codex turn failed";
          finishedStream = true;
          cleanupListenersAndThread();
          queue.fail(classifyUpstreamError(errText));
          return;
        }

        // Synthesize text from turn.items if deltas were not emitted
        if (activeTextIdx === null && Array.isArray(turnObj?.items)) {
          for (const item of turnObj.items as Array<Record<string, unknown>>) {
            if (item && item.type === "agentMessage" && typeof item.text === "string" && item.text.length > 0) {
              emitMessageStartIfNeeded();
              activeTextIdx = nextBlockIndex++;
              queue.push({
                event: "content_block_start",
                data: { type: "content_block_start", index: activeTextIdx, content_block: { type: "text", text: "" } },
              });
              const full = prefillRemaining ? `${prefillRemaining}${item.text}` : item.text;
              prefillRemaining = "";
              assistantReplyText += full;
              queue.push({
                event: "content_block_delta",
                data: { type: "content_block_delta", index: activeTextIdx, delta: { type: "text_delta", text: full } },
              });
            }
          }
        }

        emitMessageStartIfNeeded();
        closeOpenBlocks();
        stopReasonFinal = "end_turn";
        finishedStream = true;

        queue.push({
          event: "message_delta",
          data: {
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: {
              input_tokens: inputTokens,
              output_tokens: outputTokens,
              ...(cacheReadTokens > 0 ? { cache_read_input_tokens: cacheReadTokens } : {}),
              ...(reasoningTokens > 0 ? { reasoning_tokens: reasoningTokens } : {}),
            },
          },
        });
        queue.push({ event: "message_stop", data: { type: "message_stop" } });

        try {
          if (canPoolThread && !opts.signal?.aborted && threadId) {
            const pooledTid = threadId;
            threadCheckedBackIn = true;
            threadId = null;
            cleanupListenersAndThread();
            this.warmThreads.checkin({
              id: pooledTid,
              configHash: threadConfigHash,
              requestMessages: validated.messages,
              assistantText: assistantReplyText,
              payload: { threadId: pooledTid },
              onDispose: () => {
                void client.request(CODEX_RPC_METHODS.threadUnsubscribe, { threadId: pooledTid }, { timeoutMs: 3000 }).catch(() => {});
              },
            });
          } else {
            cleanupListenersAndThread();
          }
        } finally {
          queue.finish();
        }
      }
    });

    const onAbort = (): void => {
      if (finishedStream) return;
      finishedStream = true;
      if (threadId && turnId) {
        void client
          .request(CODEX_RPC_METHODS.turnInterrupt, { threadId, turnId }, { timeoutMs: 3000 })
          .catch(() => {});
      }
      cleanupListenersAndThread();
      queue.finish();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      this.events.emitEvent("request_start", { provider: "codex", requestId, model, stream: req.stream === true });
      this.logger.info("request_start", {
        provider: "codex",
        requestId,
        model,
        stream: req.stream === true,
        sessionCache: warmHit ? "hit" : "miss",
      });

      if (!warmHit || !threadId) {
        const threadRes = (await client.request<Record<string, unknown>>(
          CODEX_RPC_METHODS.threadStart,
          {
            ephemeral: true,
            cwd: this.workdir,
            model,
            approvalPolicy: "never",
            sandbox: "read-only",
            baseInstructions,
            developerInstructions: "",
            serviceTier: fastMode ? "priority" : null,
            config: buildCodexThreadWebSearchConfig(wantWebSearch),
            ...(dynamicTools.length > 0 ? { dynamicTools } : {}),
          },
          { timeoutMs: 20_000, signal: opts.signal },
        )) ?? {};

        const threadObj = threadRes.thread as Record<string, unknown> | undefined;
        threadId =
          typeof threadObj?.id === "string"
            ? threadObj.id
            : typeof threadRes.threadId === "string"
              ? threadRes.threadId
              : null;
        if (!threadId) {
          throw new DockError(502, "api_error", "Codex daemon did not return a thread id.");
        }
      }

      const turnRes = (await client.request<Record<string, unknown>>(
        CODEX_RPC_METHODS.turnStart,
        {
          threadId,
          input: codexInputs,
          ...(effortStr ? { effort: effortStr } : {}),
          summary: allowThinkingBlocks ? "auto" : "none",
          ...(outputSchema ? { outputSchema } : {}),
          ...(fastMode ? { serviceTierForTurn: "priority" } : {}),
        },
        { timeoutMs: 20_000, signal: opts.signal },
      )) ?? {};

      const turnObj = turnRes.turn as Record<string, unknown> | undefined;
      turnId = typeof turnObj?.id === "string" ? turnObj.id : null;
    } catch (err) {
      opts.signal?.removeEventListener("abort", onAbort);
      cleanupListenersAndThread();
      lease.release();
      const norm = normalizeDockError(
        err instanceof DockError ? err : classifyUpstreamError(err instanceof Error ? err.message : String(err)),
      );
      if (this.hooks?.onError) await this.hooks.onError({ requestId, error: norm });
      throw norm;
    }

    // Prime first event so pre-stream auth/quota/model errors surface as clean HTTP status codes!
    const iter = queue.iterator;
    let firstEvent: IteratorResult<AnthropicSseEvent, void>;
    try {
      firstEvent = await iter.next();
    } catch (err) {
      opts.signal?.removeEventListener("abort", onAbort);
      cleanupListenersAndThread();
      lease.release();
      const norm = normalizeDockError(err);
      if (this.hooks?.onError) await this.hooks.onError({ requestId, error: norm });
      throw norm;
    }

    const headers: Record<string, string> = {
      ...this.buildHeaders(ignoredParams, assistedParams, filteredThinking),
      "X-CliDock-Session": warmHit ? "hit" : "miss",
      ...(normalizedSchemaCount > 0 ? { "X-CliDock-Normalized-Schemas": String(normalizedSchemaCount) } : {}),
    };
    const self = this;

    async function* streamGenerator(): AsyncGenerator<AnthropicSseEvent, void, void> {
      let ok = false;
      try {
        if (!firstEvent.done) {
          yield firstEvent.value;
        }
        while (true) {
          const next = await iter.next();
          if (next.done) break;
          yield next.value;
        }
        ok = true;
      } catch (err) {
        const norm = normalizeDockError(err);
        if (self.hooks?.onError) await self.hooks.onError({ requestId, error: norm });
        throw norm;
      } finally {
        opts.signal?.removeEventListener("abort", onAbort);
        if (!finishedStream) {
          onAbort();
        }
        cleanupListenersAndThread();
        lease.release();
        const durationMs = Date.now() - startedAt;
        if (ok && self.hooks?.onResponse) {
          await self.hooks.onResponse({ requestId, model, stopReason: stopReasonFinal, durationMs });
        }
        self.events.emitEvent("request_complete", {
          provider: "codex",
          requestId,
          ok,
          model,
          stopReason: stopReasonFinal,
          durationMs,
        });
        self.logger.info("request_complete", {
          provider: "codex",
          requestId,
          ok,
          model,
          stopReason: stopReasonFinal,
          durationMs,
        });
      }
    }

    return {
      stream: streamGenerator(),
      headers,
      requestId,
    };
  }

  public async createMessage(
    req: MessagesCreateRequest,
    opts: RequestExecutionOptions = {},
  ): Promise<MessagesJsonResult> {
    const streamRes = await this.createMessageStream({ ...req, stream: false }, opts);
    const message = await collectMessageFromEvents(streamRes.stream, req.model);
    return {
      message,
      headers: streamRes.headers,
      requestId: streamRes.requestId,
    };
  }

  public async close(): Promise<void> {
    this.gate.rejectQueued("Codex engine closing");
    this.warmThreads.clearAll();
    if (this.rpcClient) {
      const c = this.rpcClient;
      this.rpcClient = null;
      await c.close();
    }
  }
}
