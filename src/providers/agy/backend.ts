import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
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
import { JsonRpcRemoteError, JsonRpcStdioClient } from "../../core/jsonrpc_stdio_client.ts";
import { childSpawnDefaults, chmodIfPosix, isWindows, killProcessTree, resolveSpawnCommand } from "../../core/platform.ts";
import { normalizeCallerTools } from "../../core/schema_normalizer.ts";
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
import { InProcessMcpBroker, type CallerToolDefinition, type McpBridgeSession } from "../../mcp_tool_bridge.ts";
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
  AGY_ACP_METHODS,
  AGY_ACP_UPDATES,
  AgyCapabilityRegistry,
  buildAgyAcpArgs,
  buildAgyAcpLoginArgs,
  buildAgyChildEnv,
  buildAgyModelsArgs,
  buildAgyNewSessionParams,
  buildAgyPrintStructuredArgs,
  buildAgyQuotaPrintArgs,
  readAgyIsolatedTokenExpiry,
  resolveAgyBinaryPath,
  seedAgyIsolatedConfig,
} from "./adapter.ts";
import { DEFAULT_AGY_STATIC_MODELS } from "./catalog.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_ROOT = path.resolve(THIS_DIR, "../../..");

const NOOP_LOGGER: DockLogger = {
  info: () => { },
  warn: () => { },
  error: () => { },
};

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

function normalizeAgyEffort(effort?: string): string | undefined {
  if (!effort) return undefined;
  const e = effort.trim().toLowerCase();
  if (e === "minimal") return "low";
  if (e === "ultra") return "max";
  if (["low", "medium", "high", "xhigh", "max"].includes(e)) return e;
  return "medium";
}

function extractMcpEndpointFromInlineJson(inlineJson: string): { serverName: string; url: string } | null {
  try {
    const parsed = JSON.parse(inlineJson) as { mcpServers?: Record<string, { url?: string }> };
    if (parsed.mcpServers) {
      for (const [name, cfg] of Object.entries(parsed.mcpServers)) {
        if (cfg && typeof cfg.url === "string") {
          return { serverName: name, url: cfg.url };
        }
      }
    }
  } catch {
    // ignore
  }
  return null;
}

export class AgyDockEngine implements CliDockServerEngine {
  public readonly provider = "agy" as const;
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
  private allowIgnoredSet: Set<string>;
  private readonly agyAccount?: string;
  private readonly baseEnv?: Record<string, string | undefined>;
  private readonly requestTimeoutMs: number;
  private readonly hooks?: DockHooks;
  private readonly logger: DockLogger;

  private readonly registry: AgyCapabilityRegistry;
  private readonly gate: ConcurrencyGate;
  private readonly mcpBroker: InProcessMcpBroker;
  private readonly modelCatalog: ModelCatalog;
  private readonly warmSessions = new WarmSessionPool<{
    sessionId: string;
    mcpSession: McpBridgeSession | null;
    currentEffort?: string;
  }>({ maxEntries: 16, ttlMs: 10 * 60 * 1000 });
  private acpClient: JsonRpcStdioClient | null = null;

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
    this.port = config.port ?? 4143;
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
    this.agyAccount = config.agyAccount;
    this.hooks = config.hooks;
    this.logger = config.logger ?? NOOP_LOGGER;
    this.baseEnv = config.baseEnv;
    this.allowIgnoredSet = parseAllowIgnoredParams(config.allowIgnoredParams ?? (isCompat ? "*" : undefined));
    this.events = new DockEventBus();
    this.telemetry = config.telemetry ?? new TelemetryStore();

    const projectRoot = path.resolve(config.projectRoot ?? DEFAULT_PROJECT_ROOT);
    const stateRoot = path.join(projectRoot, ".state");

    this.binaryPath = resolveAgyBinaryPath(projectRoot, config.binaryPath);
    this.configDir = path.resolve(config.configDir ?? path.join(stateRoot, "agy-home"));
    this.workdir = path.resolve(config.workdir ?? path.join(stateRoot, "agy-workdir"));
    this.tmpDir = path.resolve(config.tmpDir ?? path.join(stateRoot, "tmp"));

    this.registry = new AgyCapabilityRegistry({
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
      onWarning: (msg) => this.logger.warn("concurrency_warning", { provider: "agy", message: msg }),
    });

    this.mcpBroker = new InProcessMcpBroker();

    this.modelCatalog = new ModelCatalog({
      provider: "agy",
      ownedBy: "google-antigravity",
      defaultStaticModels: DEFAULT_AGY_STATIC_MODELS,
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
    seedAgyIsolatedConfig(this.configDir);
  }

  private maybeReprobeExpiredCooldown(): void {
    if (!hasExpiredQuotaCooldown(this.latestQuota)) return;
    const now = Date.now();
    if (now - this.lastCooldownReprobeAtMs < 30_000) return;
    this.lastCooldownReprobeAtMs = now;
    void this.refreshQuota().catch(() => {});
  }

  private getOrCreateAcpClient(): JsonRpcStdioClient {
    if (this.acpClient) return this.acpClient;
    this.ensureDirs();
    const env = buildAgyChildEnv({
      configDir: this.configDir,
      tmpDir: this.tmpDir,
      baseEnv: this.baseEnv,
      agyAccount: this.agyAccount,
    });

    const client = new JsonRpcStdioClient({
      label: "agy-acp",
      binaryPath: this.binaryPath,
      args: buildAgyAcpArgs(this.configDir),
      cwd: this.workdir,
      env,
      defaultTimeoutMs: this.requestTimeoutMs,
      onInitialize: async (c) => {
        await c.requestRaw(
          AGY_ACP_METHODS.initialize,
          {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: "clidock", version: CLIDOCK_VERSION },
          },
          { timeoutMs: 12_000 },
        );
      },
    });

    // Auto-cancel or approve MCP tool permission requests while rejecting any built-in tool permission
    client.onServerRequest((msg, respond) => {
      if (msg.method === AGY_ACP_METHODS.serverReqPermission) {
        const options = Array.isArray(msg.params.options)
          ? (msg.params.options as Array<Record<string, unknown>>)
          : [];
        const rejectOpt = options.find((o) => o && (o.kind === "reject_once" || o.kind === "reject"));
        respond({
          outcome: rejectOpt
            ? { outcome: "selected", optionId: rejectOpt.optionId }
            : { outcome: "cancelled" },
        });
        return true;
      }
      if (msg.method === AGY_ACP_METHODS.serverReqQuestions) {
        respond({ outcome: "cancelled" });
        return true;
      }
      return false;
    });

    this.acpClient = client;
    return client;
  }

  private async runShortCli(args: string[], timeoutMs: number = 10_000): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
    this.ensureDirs();
    const env = buildAgyChildEnv({
      configDir: this.configDir,
      tmpDir: this.tmpDir,
      baseEnv: this.baseEnv,
      agyAccount: this.agyAccount,
    });
    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      const shortCmd = resolveSpawnCommand(this.binaryPath, args);
      const child = spawn(shortCmd.command, shortCmd.args, {
        cwd: this.workdir,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve({ stdout, stderr, exitCode: null });
        }
      }, timeoutMs);
      timer.unref();
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      const abortOnAuthPrompt = (text: string): void => {
        if (!settled && /authentication required|waiting for authentication|paste the authorization code/i.test(text)) {
          settled = true;
          clearTimeout(timer);
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve({ stdout, stderr, exitCode: 1 });
        }
      };
      child.stdout?.on("data", (c: string) => {
        stdout += c;
        abortOnAuthPrompt(stdout);
      });
      child.stderr?.on("data", (c: string) => {
        stderr += c;
        abortOnAuthPrompt(stderr);
      });
      child.on("error", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ stdout, stderr, exitCode: null });
        }
      });
      child.on("close", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ stdout, stderr, exitCode: code });
        }
      });
    });
  }

  private async syncModelsFromCli(): Promise<boolean> {
    if (!this.registry.isHealthy()) return false;
    const res = await this.runShortCli(buildAgyModelsArgs(), 10_000);
    const combined = `${res.stdout}\n${res.stderr}`;
    if (res.exitCode !== 0 || /please sign in|not logged in|authentication required/i.test(combined)) {
      return false;
    }

    const discovered: ModelDefinition[] = [];
    for (const rawLine of res.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || /^available|^model\b|^-+/i.test(line)) continue;
      const m = line.match(/^([a-z0-9][a-z0-9._-]{2,80})(?:\s+(.*))?$/i);
      if (m) {
        const id = m[1];
        const desc = m[2]?.trim() || id;
        discovered.push({
          id,
          object: "model",
          created: 1793491200,
          created_at: "2026-11-01T00:00:00Z",
          owned_by: "google-antigravity",
          provider: "agy",
          display_name: desc,
          type: "model",
        });
      }
    }
    if (discovered.length > 0) {
      this.modelCatalog.mergeDiscoveredModels(discovered);
    }
    return true;
  }

  public async init(): Promise<ProbeSnapshot> {
    this.ensureDirs();
    sweepTempDirectory(this.tmpDir, 3600_000);
    const snap = await this.registry.probe();
    this.initialized = true;
    await this.syncModelsFromCli().catch(() => false);
    this.events.emitEvent("health_changed", { provider: "agy", health: this.health() });
    return snap;
  }

  public async refreshProbes(): Promise<ProbeSnapshot> {
    const snap = await this.registry.probe();
    this.initialized = true;
    await this.syncModelsFromCli().catch(() => false);
    return snap;
  }

  public updateConfig(update: RuntimeConfigUpdate): void {
    if (update.allowIgnoredParams !== undefined) {
      this.allowIgnoredSet = parseAllowIgnoredParams(update.allowIgnoredParams);
    }
    if (update.approxCountTokens !== undefined) this.approxCountTokensVal = update.approxCountTokens;
    if (update.allowAssistantPrefill !== undefined) this.allowAssistantPrefillVal = update.allowAssistantPrefill;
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
      const loggedIn = await this.syncModelsFromCli();
      if (!loggedIn) return this.quota();

      const [usageRes, creditsRes] = await Promise.all([
        this.runShortCli(buildAgyQuotaPrintArgs("/usage"), 10_000),
        this.runShortCli(buildAgyQuotaPrintArgs("/credits"), 8_000).catch(() => ({ stdout: "", stderr: "", exitCode: 1 })),
      ]);

      let res = usageRes;
      if (res.exitCode !== 0 || !res.stdout.trim()) {
        res = await this.runShortCli(buildAgyQuotaPrintArgs("/quota"), 10_000);
      }

      const rawText = res.stdout.trim();
      const buckets: QuotaBucketInfo[] = [];
      let credits: QuotaCreditsInfo | null = null;
      let fiveHour: QuotaWindowInfo | null = null;
      let sevenDay: QuotaWindowInfo | null = null;
      let parsedObj: Record<string, unknown> = {};

      if (rawText) {
        try {
          parsedObj = JSON.parse(rawText) as Record<string, unknown>;
        } catch {
          parsedObj = { text: rawText };
        }

        // 0. Parse structured slash-command usage payload (`command.data.groups`)
        const cmdObj = parsedObj.command as Record<string, unknown> | undefined;
        const cmdData = cmdObj?.data as Record<string, unknown> | undefined;
        if (cmdData && Array.isArray(cmdData.groups)) {
          for (const rawGroup of cmdData.groups as unknown[]) {
            if (!rawGroup || typeof rawGroup !== "object") continue;
            const g = rawGroup as Record<string, unknown>;
            const rawGroupName = typeof g.name === "string" && g.name.trim() ? g.name.trim() : "Models";
            const shortGroup = /^claude\s+and\s+gpt/i.test(rawGroupName) ? "Claude & GPT" : rawGroupName;
            const groupDesc = typeof g.description === "string" ? g.description.trim() : "";
            const modelsMatch = groupDesc.match(/models within this group:\s*(.+)$/i);
            const groupModels = modelsMatch
              ? modelsMatch[1]
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
              : undefined;

            const rawGroupBuckets = Array.isArray(g.buckets) ? (g.buckets as Array<Record<string, unknown>>) : [];
            // Sort 5h rolling window first, weekly window second (matching Claude & Codex order)
            const sortedBuckets = [...rawGroupBuckets].sort((a, b) => {
              const wa = String(a?.window ?? a?.id ?? "");
              const wb = String(b?.window ?? b?.id ?? "");
              const rank = (w: string): number => (w === "5h" || /5h|five/i.test(w) ? 0 : 1);
              return rank(wa) - rank(wb);
            });

            for (const rb of sortedBuckets) {
              if (!rb || typeof rb !== "object") continue;
              const id = String(rb.id ?? `${shortGroup}_${buckets.length + 1}`);
              const win = typeof rb.window === "string" ? rb.window.toLowerCase() : "";
              const rawName = String(rb.name ?? id);
              const shortWin =
                win === "5h" || /five\s*hour/i.test(rawName)
                  ? "5-Hour Limit"
                  : win === "weekly" || /weekly/i.test(rawName)
                    ? "Weekly Limit"
                    : rawName.replace(/\s*Remaining$/i, "");
              const label = `${shortGroup} · ${shortWin}`;
              const disabled = rb.disabled === true;
              const remFrac =
                typeof rb.remaining_fraction === "number"
                  ? Math.min(1, Math.max(0, rb.remaining_fraction))
                  : typeof rb.remainingFraction === "number"
                    ? Math.min(1, Math.max(0, rb.remainingFraction))
                    : disabled
                      ? 0
                      : null;
              const util = remFrac !== null ? 1 - remFrac : null;

              const rawReset =
                typeof rb.reset_time === "string"
                  ? rb.reset_time
                  : typeof rb.resetTime === "string"
                    ? rb.resetTime
                    : null;
              const parsedMs = rawReset ? Date.parse(rawReset) : Number.NaN;
              // Antigravity emits "1970-01-01T00:00:00Z" when a quota window has 0 usage and hasn't started ticking yet
              const isEpochZero = !Number.isFinite(parsedMs) || parsedMs <= 86_400_000;
              const resetEpoch = !isEpochZero ? Math.floor(parsedMs / 1000) : null;
              const resetIso = !isEpochZero ? rawReset : null;
              const fallbackLabel = isEpochZero
                ? win === "5h"
                  ? "5h window (starts on 1st use)"
                  : win === "weekly"
                    ? "7d window (starts on 1st use)"
                    : "starts on 1st use"
                : win === "5h"
                  ? "5h rolling"
                  : win === "weekly"
                    ? "7d rolling"
                    : null;

              const status = disabled
                ? "disabled"
                : remFrac !== null && remFrac <= 0
                  ? "exhausted"
                  : remFrac !== null && remFrac <= 0.15
                    ? "allowed_warning"
                    : "allowed";

              buckets.push({
                id,
                label,
                group: rawGroupName,
                utilization: util,
                remainingFraction: remFrac,
                usedPercent: util !== null ? Math.round(util * 1000) / 10 : null,
                remainingPercent: remFrac !== null ? Math.round(remFrac * 1000) / 10 : null,
                resetsAt: resetEpoch,
                resetsAtIso: resetIso,
                refreshWindowLabel: fallbackLabel,
                status,
                disabled,
                ...(groupModels && groupModels.length > 0 ? { modelIds: groupModels } : {}),
              });

              if (!fiveHour && win === "5h" && util !== null) {
                fiveHour = { utilization: util, resetsAt: resetEpoch, status };
              }
              if (!sevenDay && win === "weekly" && util !== null) {
                sevenDay = { utilization: util, resetsAt: resetEpoch, status };
              }
            }
          }
        }

        // 1. Parse structured QuotaSummary / FetchQuotaStatusResponse JSON if present
        const summary =
          (parsedObj.quotaSummary as Record<string, unknown> | undefined) ??
          (parsedObj.quota_summary as Record<string, unknown> | undefined) ??
          parsedObj;

        const collectRawBuckets: Array<Record<string, unknown>> = [];
        if (buckets.length === 0 && Array.isArray(summary.groups)) {
          for (const g of summary.groups) {
            if (g && typeof g === "object" && Array.isArray((g as Record<string, unknown>).buckets)) {
              for (const b of (g as Record<string, unknown>).buckets as unknown[]) {
                if (b && typeof b === "object") {
                  collectRawBuckets.push({
                    ...(b as Record<string, unknown>),
                    _groupName: (g as Record<string, unknown>).displayName ?? (g as Record<string, unknown>).display_name,
                  });
                }
              }
            }
          }
        }
        if (buckets.length === 0 && Array.isArray(summary.buckets)) {
          for (const b of summary.buckets) {
            if (b && typeof b === "object") collectRawBuckets.push(b as Record<string, unknown>);
          }
        }

        for (const rb of collectRawBuckets) {
          const id = String(rb.bucketId ?? rb.bucket_id ?? rb.displayName ?? rb.display_name ?? `bucket_${buckets.length + 1}`);
          const label = String(rb.displayName ?? rb.display_name ?? id);
          const disabled = rb.disabled === true;
          const remFrac =
            typeof rb.remainingFraction === "number"
              ? Math.min(1, Math.max(0, rb.remainingFraction))
              : typeof rb.remaining_fraction === "number"
                ? Math.min(1, Math.max(0, rb.remaining_fraction))
                : disabled
                  ? 0
                  : null;
          const util = remFrac !== null ? 1 - remFrac : null;
          const resetIso =
            typeof rb.resetTime === "string"
              ? rb.resetTime
              : typeof rb.reset_time === "string"
                ? rb.reset_time
                : null;
          const resetEpoch = resetIso && Number.isFinite(Date.parse(resetIso)) && Date.parse(resetIso) > 86_400_000 ? Math.floor(Date.parse(resetIso) / 1000) : null;
          const winLabel =
            typeof rb.refreshWindowLabel === "string"
              ? rb.refreshWindowLabel
              : typeof rb.refresh_window_label === "string"
                ? rb.refresh_window_label
                : null;

          buckets.push({
            id,
            label,
            group: typeof rb._groupName === "string" ? rb._groupName : "model_bucket",
            utilization: util,
            remainingFraction: remFrac,
            usedPercent: util !== null ? Math.round(util * 1000) / 10 : null,
            remainingPercent: remFrac !== null ? Math.round(remFrac * 1000) / 10 : null,
            resetsAt: resetEpoch,
            resetsAtIso: resetEpoch !== null ? resetIso : null,
            refreshWindowLabel: winLabel,
            status: disabled ? "disabled" : remFrac !== null && remFrac <= 0 ? "exhausted" : remFrac !== null && remFrac <= 0.15 ? "allowed_warning" : "allowed",
            disabled,
          });
        }

        // Credits JSON extraction (both `availableCredits` and `/credits` `command.data.remaining_credits`)
        const rawCred =
          (parsedObj.availableCredits as Record<string, unknown> | undefined) ??
          (parsedObj.available_credits as Record<string, unknown> | undefined) ??
          (summary.remainingCredits as Record<string, unknown> | undefined) ??
          (summary.credits as Record<string, unknown> | undefined);
        if (rawCred && typeof rawCred === "object") {
          const amt =
            typeof rawCred.creditAmount === "number"
              ? rawCred.creditAmount
              : typeof rawCred.credit_amount === "number"
                ? rawCred.credit_amount
                : typeof rawCred.balance === "number"
                  ? rawCred.balance
                  : null;
          credits = {
            enabled: amt === null || amt > 0,
            balance: amt,
            used: null,
            limit: null,
            currency: "AI Credits",
            label: amt !== null ? `Available AI Credits: ${amt.toLocaleString("en-US")}` : "AI Credits Enabled",
          };
        }

        if (!credits && creditsRes.exitCode === 0 && creditsRes.stdout.trim()) {
          try {
            const credJson = JSON.parse(creditsRes.stdout.trim()) as Record<string, unknown>;
            const cCmd = credJson.command as Record<string, unknown> | undefined;
            const cData = cCmd?.data as Record<string, unknown> | undefined;
            if (cData && typeof cData.remaining_credits === "number") {
              const bal = cData.remaining_credits;
              credits = {
                enabled: bal > 0,
                balance: bal,
                used: null,
                limit: null,
                currency: "AI Credits",
                label: bal > 0 ? `Available AI Credits: ${bal.toLocaleString("en-US")}` : "AI Credits: 0 remaining",
              };
            }
          } catch {
            // ignore
          }
        }

        // 2. Fallback: parse formatted CLI text lines (including tab-delimited rows) if structured fields absent
        const textSource =
          typeof parsedObj.response === "string"
            ? parsedObj.response
            : typeof parsedObj.text === "string"
              ? parsedObj.text
              : buckets.length === 0
                ? rawText
                : "";
        if (textSource && buckets.length === 0) {
          for (const rawLine of textSource.split(/\r?\n/)) {
            const line = rawLine.replace(/\x1b\[[0-9;]*m/g, "").trim();
            if (!line) continue;
            const tabParts = line.split("\t").map((s) => s.trim());
            if (tabParts.length >= 3 && /\d+%/.test(tabParts[2])) {
              const grp = /^claude\s+and\s+gpt/i.test(tabParts[0]) ? "Claude & GPT" : tabParts[0];
              const winName = tabParts[1].replace(/\s*Remaining$/i, "");
              const remPct = Math.min(100, Math.max(0, Number.parseFloat(tabParts[2])));
              const usedPct = 100 - remPct;
              const rawIso = tabParts[3] ?? null;
              const ms = rawIso ? Date.parse(rawIso) : Number.NaN;
              const epoch = Number.isFinite(ms) && ms > 86_400_000 ? Math.floor(ms / 1000) : null;
              buckets.push({
                id: `${grp}_${winName}`.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
                label: `${grp} · ${winName}`,
                group: tabParts[0],
                utilization: usedPct / 100,
                remainingFraction: remPct / 100,
                usedPercent: Math.round(usedPct * 10) / 10,
                remainingPercent: Math.round(remPct * 10) / 10,
                resetsAt: epoch,
                resetsAtIso: epoch !== null ? rawIso : null,
                refreshWindowLabel: epoch === null ? "starts on 1st use" : null,
                status: remPct <= 0 ? "exhausted" : remPct <= 15 ? "allowed_warning" : "allowed",
              });
              continue;
            }
            const credMatch = line.match(/(?:Available\s+)?AI\s+Credits:\s*([\d,]+)/i);
            if (credMatch) {
              const bal = Number.parseInt(credMatch[1].replace(/,/g, ""), 10);
              credits = {
                enabled: true,
                balance: Number.isFinite(bal) ? bal : null,
                used: null,
                limit: null,
                currency: "AI Credits",
                label: `Available AI Credits: ${credMatch[1]}`,
              };
              continue;
            }
            const disabledMatch = line.match(/^([A-Za-z0-9][A-Za-z0-9 .()+-]{2,48}?)\s{2,}Disabled\b/i);
            if (disabledMatch) {
              const name = disabledMatch[1].trim();
              buckets.push({
                id: name.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
                label: name,
                group: "model_bucket",
                utilization: 1,
                remainingFraction: 0,
                usedPercent: 100,
                remainingPercent: 0,
                resetsAt: null,
                resetsAtIso: null,
                refreshWindowLabel: "Disabled",
                status: "disabled",
                disabled: true,
              });
              continue;
            }
            const pctMatch = line.match(
              /^([A-Za-z0-9][A-Za-z0-9 .()+-]{2,48}?)\s+.*?(\d{1,3}(?:\.\d+)?)%\s*(remaining|used)?(?:\s+.*?((?:Resets|Refreshes)\s+in\s+[^\n]+))?/i,
            );
            if (pctMatch) {
              const name = pctMatch[1].trim();
              const num = Number.parseFloat(pctMatch[2]);
              const dir = (pctMatch[3] ?? "remaining").toLowerCase();
              const remPct = dir === "used" ? Math.max(0, 100 - num) : Math.min(100, num);
              const usedPct = 100 - remPct;
              buckets.push({
                id: name.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
                label: name,
                group: "model_bucket",
                utilization: usedPct / 100,
                remainingFraction: remPct / 100,
                usedPercent: Math.round(usedPct * 10) / 10,
                remainingPercent: Math.round(remPct * 10) / 10,
                resetsAt: null,
                resetsAtIso: null,
                refreshWindowLabel: pctMatch[4]?.trim() ?? null,
                status: remPct <= 0 ? "exhausted" : remPct <= 15 ? "allowed_warning" : "allowed",
              });
            }
          }
        }
      }

      const unlockedModels = this.modelCatalog.list().data.map((m) => m.id);
      const worstStatus = buckets.some((b) => b.status === "exhausted")
        ? "rejected"
        : buckets.some((b) => b.status === "allowed_warning")
          ? "allowed_warning"
          : "allowed";
      this.latestQuota = {
        updatedAt: new Date().toISOString(),
        status: worstStatus,
        rateLimitType: "antigravity_subscription",
        subscriptionType: "antigravity",
        fiveHour,
        sevenDay,
        buckets,
        credits,
        raw: { ...parsedObj, unlockedModelsCount: unlockedModels.length, unlockedModels },
      };
      return this.quota();
    } catch {
      // ignore if unauthenticated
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

  private detectSignedInEmail(): string | null {
    try {
      const logDir = path.join(this.configDir, ".gemini", "antigravity-cli", "log");
      if (!fs.existsSync(logDir)) return null;
      const files = fs
        .readdirSync(logDir)
        .filter((f) => f.endsWith(".log"))
        .map((f) => {
          const full = path.join(logDir, f);
          return { full, mtime: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, 4);
      for (const f of files) {
        const txt = fs.readFileSync(f.full, "utf8");
        const m = txt.match(/applyAuthResult:\s*email=([^\s,]+)/);
        if (m && m[1]) return m[1];
      }
    } catch {
      // ignore
    }
    return null;
  }

  public async authStatus(): Promise<AuthStatusResult> {
    this.ensureDirs();
    const loggedIn = await this.syncModelsFromCli();
    const email = loggedIn ? this.detectSignedInEmail() : null;
    const loginExpiresAt = loggedIn ? readAgyIsolatedTokenExpiry(this.configDir) : null;
    return {
      loggedIn,
      authMethod: loggedIn ? "oauth-personal" : "none",
      apiProvider: "google-antigravity",
      configDirectory: this.configDir,
      projectsDirectory: path.join(this.configDir, ".gemini", "config", "projects"),
      loginExpiresAt,
      email,
      orgId: null,
      orgName: null,
      subscriptionType: loggedIn ? "antigravity" : null,
      raw: { loggedIn, email, forceFileTokenStorage: true },
    };
  }

  public startAuthLogin(
    options: AuthLoginOptions & {
      methodId?: "oauth-personal" | "oauth-business" | "gemini-api-key" | "agent-platform";
      allowBrowserOpen?: boolean;
    } = {},
  ): AuthLoginHandle {
    this.ensureDirs();
    if (!fs.existsSync(this.binaryPath)) {
      const msg = `Google Antigravity CLI binary is not installed at ${this.binaryPath}. Run 'clidock install agy' (or '/install agy') to download it.`;
      return {
        pid: undefined,
        authUrlPromise: Promise.resolve(null),
        submitCode: () => false,
        waitForCompletion: () => Promise.reject(new Error(msg)),
        cancel: () => {},
      };
    }

    const interactive = options.interactive === true;
    const allowBrowser = options.allowBrowserOpen ?? interactive;
    const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;
    const args = buildAgyAcpLoginArgs(this.configDir);

    // If neither interactive nor browser-allowed, capture OAuth URL cleanly via ANTIGRAVITY_OPEN_URL echo script
    let helperScriptPath: string | null = null;
    if (!interactive && !allowBrowser) {
      if (isWindows()) {
        helperScriptPath = path.join(this.tmpDir, `agy-open-url-${crypto.randomUUID()}.cmd`);
        fs.writeFileSync(helperScriptPath, "@echo off\r\necho AGY_OAUTH_URL: %~1\r\n");
      } else {
        const shPath = path.join(this.tmpDir, `agy-open-url-${crypto.randomUUID()}.sh`);
        fs.writeFileSync(shPath, '#!/bin/sh\necho "AGY_OAUTH_URL: $1"\n', { mode: 0o700 });
        chmodIfPosix(shPath, 0o700);
        helperScriptPath = shPath;
      }
    }

    const env = buildAgyChildEnv({
      configDir: this.configDir,
      tmpDir: this.tmpDir,
      baseEnv: this.baseEnv,
      agyAccount: this.agyAccount,
      openUrlCommand: helperScriptPath ?? undefined,
      allowBrowserOpen: allowBrowser,
    });

    const loginCmd = resolveSpawnCommand(this.binaryPath, args);
    const child = spawn(loginCmd.command, loginCmd.args, {
      cwd: this.workdir,
      env,
      ...childSpawnDefaults(!interactive),
      stdio: interactive ? ["inherit", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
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
      if (interactive) process.stdout.write(c);
      scanUrl(c);
    });
    child.stderr?.on("data", (c: string) => {
      stderr += c;
      if (interactive) process.stderr.write(c);
      scanUrl(c);
    });

    const cleanupHelper = (): void => {
      if (helperScriptPath) {
        try {
          fs.rmSync(helperScriptPath, { force: true });
        } catch {
          // ignore
        }
      }
    };

    const completionPromise = new Promise<AuthLoginCompletion>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanupHelper();
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        if (!urlResolved) {
          urlResolved = true;
          resolveUrl(detectedUrl);
        }
        reject(new Error(`Antigravity login timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupHelper();
        if (!urlResolved) {
          urlResolved = true;
          resolveUrl(detectedUrl);
        }
        const code = (err as { code?: string }).code;
        if (code === "ENOENT") {
          reject(
            new Error(
              `Google Antigravity CLI binary is not installed at ${this.binaryPath}. Run 'clidock install agy' (or '/install agy') to download it.`,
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
        cleanupHelper();
        if (!urlResolved) {
          urlResolved = true;
          resolveUrl(detectedUrl);
        }
        if (this.acpClient) {
          await this.acpClient.restart().catch(() => { });
        }
        const status = await this.authStatus();
        this.events.emitEvent("auth_state_changed", { provider: "agy", status });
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
      submitCode: (code: string) => {
        if (!child.stdin || child.stdin.destroyed) return false;
        child.stdin.write(`${code.trim()}\n`);
        return true;
      },
      waitForCompletion: () => completionPromise,
      cancel: () => {
        cleanupHelper();
        try {
          if (!interactive && child.pid) {
            killProcessTree(child.pid, "SIGTERM");
          } else {
            child.kill("SIGTERM");
          }
        } catch {
          // ignore
        }
      },
    };
  }

  public async authLogout(): Promise<AuthLogoutResult> {
    this.ensureDirs();
    this.warmSessions.clearAll();
    try {
      const client = this.getOrCreateAcpClient();
      await client.request(AGY_ACP_METHODS.authLogout, {}, { timeoutMs: 8000 });
    } catch {
      // fallback: remove file-stored credentials inside isolated .state/agy-home
    }

    const cliDir = path.join(this.configDir, ".gemini", "antigravity-cli");
    if (fs.existsSync(cliDir)) {
      for (const entry of fs.readdirSync(cliDir)) {
        if (/token|oauth|auth|cred|secret/i.test(entry)) {
          try {
            fs.rmSync(path.join(cliDir, entry), { recursive: true, force: true });
          } catch {
            // ignore
          }
        }
      }
    }

    if (this.acpClient) {
      await this.acpClient.restart().catch(() => { });
    }

    const status = await this.authStatus();
    this.latestQuota = null;
    this.events.emitEvent("auth_state_changed", { provider: "agy", status });
    return {
      ok: !status.loggedIn,
      exitCode: 0,
      stdout: "Logged out of isolated Antigravity directory.",
      stderr: "",
      status,
    };
  }

  private isParamIgnoredAllowed(paramName: string, perReqAllow: boolean): boolean {
    if (perReqAllow) return true;
    return this.allowIgnoredSet.has("*") || this.allowIgnoredSet.has(paramName.toLowerCase());
  }

  private async runPrintStructuredTurn(opts: {
    model: string;
    effort?: string;
    jsonSchemaStr: string;
    systemPrompt: string;
    promptText: string;
    allowThinkingBlocks: boolean;
    prefillPrefix?: string;
    signal?: AbortSignal;
  }): Promise<AsyncGenerator<AnthropicSseEvent, void, void>> {
    const env = buildAgyChildEnv({
      configDir: this.configDir,
      tmpDir: this.tmpDir,
      baseEnv: this.baseEnv,
      agyAccount: this.agyAccount,
    });
    const args = buildAgyPrintStructuredArgs({
      model: opts.model,
      effort: opts.effort,
      jsonSchema: opts.jsonSchemaStr,
    });

    const printCmd = resolveSpawnCommand(this.binaryPath, args);
    const child = spawn(printCmd.command, printCmd.args, {
      cwd: this.workdir,
      env,
      ...childSpawnDefaults(true),
      stdio: ["pipe", "pipe", "pipe"],
    });

    const fullInput = opts.systemPrompt ? `${opts.systemPrompt}\n\n${opts.promptText}` : opts.promptText;
    child.stdin.end(`${JSON.stringify({ role: "user", content: fullInput })}\n`, "utf8");

    const stderrChunks: string[] = [];
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c: string) => {
      if (stderrChunks.length < 32) stderrChunks.push(c);
    });

    const onAbort = (): void => {
      if (child.pid) {
        killProcessTree(child.pid, "SIGTERM");
      }
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    async function* gen(): AsyncGenerator<AnthropicSseEvent, void, void> {
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      let started = false;
      let blockIdx = 0;
      let activeThink: number | null = null;
      let activeText: number | null = null;
      let prefill = opts.prefillPrefix ?? "";
      let inTok = 0;
      let outTok = 0;
      let emittedStop = false;

      const ensureStart = (): AnthropicSseEvent | null => {
        if (started) return null;
        started = true;
        return {
          event: "message_start",
          data: {
            type: "message_start",
            message: {
              id: `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
              type: "message",
              role: "assistant",
              model: opts.model,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0 },
            },
          },
        };
      };

      try {
        for await (const raw of rl) {
          const line = raw.trim();
          if (!line.startsWith("{")) continue;
          let frame: Record<string, unknown>;
          try {
            frame = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }

          if (frame.event === "step_update" && frame.step_update && typeof frame.step_update === "object") {
            const su = frame.step_update as Record<string, unknown>;
            if (typeof su.thinking_delta === "string" && su.thinking_delta && opts.allowThinkingBlocks) {
              const ms = ensureStart();
              if (ms) yield ms;
              if (activeThink === null) {
                activeThink = blockIdx++;
                yield {
                  event: "content_block_start",
                  data: { type: "content_block_start", index: activeThink, content_block: { type: "thinking", thinking: "" } },
                };
              }
              yield {
                event: "content_block_delta",
                data: { type: "content_block_delta", index: activeThink, delta: { type: "thinking_delta", thinking: su.thinking_delta } },
              };
            }
            if (typeof su.text_delta === "string" && su.text_delta) {
              const ms = ensureStart();
              if (ms) yield ms;
              if (activeThink !== null) {
                yield { event: "content_block_stop", data: { type: "content_block_stop", index: activeThink } };
                activeThink = null;
              }
              if (activeText === null) {
                activeText = blockIdx++;
                yield {
                  event: "content_block_start",
                  data: { type: "content_block_start", index: activeText, content_block: { type: "text", text: "" } },
                };
                if (prefill) {
                  yield {
                    event: "content_block_delta",
                    data: { type: "content_block_delta", index: activeText, delta: { type: "text_delta", text: prefill } },
                  };
                  prefill = "";
                }
              }
              yield {
                event: "content_block_delta",
                data: { type: "content_block_delta", index: activeText, delta: { type: "text_delta", text: su.text_delta } },
              };
            }
          } else if (frame.event === "result" && frame.result && typeof frame.result === "object") {
            const res = frame.result as Record<string, unknown>;
            if (res.status === "ERROR") {
              throw classifyUpstreamError(String(res.error ?? res.response ?? "Antigravity print error"));
            }
            const usage = res.usage as Record<string, unknown> | undefined;
            if (usage) {
              if (typeof usage.tokens_in === "number") inTok = usage.tokens_in;
              if (typeof usage.tokens_out === "number") outTok = usage.tokens_out;
            }
            if (activeText === null) {
              const finalTxt =
                res.structured_output !== undefined
                  ? JSON.stringify(res.structured_output)
                  : typeof res.response === "string"
                    ? res.response
                    : "";
              const ms = ensureStart();
              if (ms) yield ms;
              activeText = blockIdx++;
              yield {
                event: "content_block_start",
                data: { type: "content_block_start", index: activeText, content_block: { type: "text", text: "" } },
              };
              yield {
                event: "content_block_delta",
                data: { type: "content_block_delta", index: activeText, delta: { type: "text_delta", text: `${prefill}${finalTxt}` } },
              };
            }
            if (activeThink !== null) {
              yield { event: "content_block_stop", data: { type: "content_block_stop", index: activeThink } };
              activeThink = null;
            }
            if (activeText !== null) {
              yield { event: "content_block_stop", data: { type: "content_block_stop", index: activeText } };
              activeText = null;
            }
            yield {
              event: "message_delta",
              data: {
                type: "message_delta",
                delta: { stop_reason: "end_turn", stop_sequence: null },
                usage: { input_tokens: inTok, output_tokens: outTok },
              },
            };
            yield { event: "message_stop", data: { type: "message_stop" } };
            emittedStop = true;
            break;
          }
        }

        const exitCode = await new Promise<number | null>((r) => {
          if (child.exitCode !== null) r(child.exitCode);
          else child.once("close", (c) => r(c));
        });
        if (!emittedStop && !opts.signal?.aborted) {
          throw classifyUpstreamError(stderrChunks.join("").trim() || `agy -p exited with code ${String(exitCode)}`);
        }
      } finally {
        opts.signal?.removeEventListener("abort", onAbort);
        rl.close();
        onAbort();
      }
    }

    return gen();
  }

  public async createMessageStream(
    req: MessagesCreateRequest,
    opts: RequestExecutionOptions = {},
  ): Promise<MessagesStreamResult> {
    if (!this.initialized) {
      throw new DockError(503, "overloaded_error", "Antigravity engine not initialized. Call init() first.");
    }
    if (!this.registry.isHealthy()) {
      throw new DockError(
        503,
        "overloaded_error",
        `Antigravity engine unhealthy: ${this.registry.snapshot().warnings.join("; ")}`,
      );
    }

    const requestId = `req_agy_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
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
            `Parameter '${p}' cannot be enforced by Antigravity CLI in strict mode. Enable compat profile or allowIgnoredParams.`,
          );
        }
        ignoredParams.push(p);
      }
    }

    // Effort & thinking
    let allowThinkingBlocks = false;
    let effortRaw: string | undefined;
    if (opts.effortHeader) effortRaw = opts.effortHeader;
    else if (typeof req.reasoning_effort === "string") effortRaw = req.reasoning_effort;

    if (req.thinking && typeof req.thinking === "object" && !Array.isArray(req.thinking)) {
      if (typeof req.thinking.effort === "string" && !effortRaw) effortRaw = req.thinking.effort;
      const tType = req.thinking.type;
      if (tType === "enabled" || tType === "adaptive" || tType === "between_tools") {
        allowThinkingBlocks = true;
      }
    }
    if (effortRaw && req.thinking === undefined) {
      allowThinkingBlocks = true;
    }

    // JSON Schema extraction
    let jsonSchemaStr: string | undefined;
    if (req.output_config && typeof req.output_config === "object" && !Array.isArray(req.output_config)) {
      if (typeof req.output_config.effort === "string" && !effortRaw) effortRaw = req.output_config.effort;
      const fmt = req.output_config.format as Record<string, unknown> | undefined;
      if (fmt?.type === "json_schema" && fmt.schema && typeof fmt.schema === "object") {
        jsonSchemaStr = JSON.stringify(fmt.schema);
      }
    }
    if (!jsonSchemaStr && req.response_format && typeof req.response_format === "object") {
      const rf = req.response_format;
      if (rf.type === "json_schema") {
        const inner = rf.json_schema && typeof rf.json_schema === "object" ? (rf.json_schema as Record<string, unknown>) : rf;
        if (inner.schema && typeof inner.schema === "object") {
          jsonSchemaStr = JSON.stringify(inner.schema);
        }
      }
    }
    const effort = normalizeAgyEffort(effortRaw);

    // Caller tools
    let tools: CallerToolDefinition[] = [];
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
        if (typeof t.type === "string" && /^(web_search|web_fetch|advisor)/i.test(t.type)) {
          ignoredParams.push(t.type);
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
      } else if (tcType === "tool" && typeof req.tool_choice.name === "string") {
        const target = req.tool_choice.name.trim();
        tools = tools.filter((t) => t.name === target);
        toolChoiceDirective = `IMPORTANT: You MUST call the MCP tool "${target}" in this turn.`;
        assistedParams.push("tool_choice");
      } else if (tcType === "any" && tools.length > 0) {
        toolChoiceDirective = `IMPORTANT: You MUST call at least one of the provided MCP tools (${tools.map((t) => t.name).join(", ")}) in this turn.`;
        assistedParams.push("tool_choice");
      }
    }

    const validated = validateMessages(req.messages, {
      allowMultimodal: this.allowMultimodalVal,
      allowAssistantPrefill: this.allowAssistantPrefillVal,
    });
    if (validated.assistantPrefillPrefix) {
      assistedParams.push("assistant_prefill");
    }

    const statelessBlocks = buildStatelessContentBlocks(validated.messages, validated.assistantPrefillPrefix);
    let systemPrompt = normalizeSystemPrompt(req.system);
    if (toolChoiceDirective) {
      systemPrompt = systemPrompt ? `${systemPrompt}\n\n${toolChoiceDirective}` : toolChoiceDirective;
    }

    if (this.hooks?.onRequest) {
      await this.hooks.onRequest({ requestId, model, stream: req.stream === true });
    }

    const lease = await this.gate.acquire(opts.signal);

    // Structured JSON Schema headless path
    if (jsonSchemaStr && tools.length === 0) {
      try {
        const promptText = statelessBlocks
          .map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : `[Attachment: ${String(b.type)}]`))
          .join("\n");
        const printGen = await this.runPrintStructuredTurn({
          model,
          effort,
          jsonSchemaStr,
          systemPrompt,
          promptText,
          allowThinkingBlocks,
          prefillPrefix: validated.assistantPrefillPrefix,
          signal: opts.signal,
        });
        const first = await printGen.next();
        const headers: Record<string, string> = {};
        if (ignoredParams.length > 0) headers["X-Layer-Ignored-Params"] = [...new Set(ignoredParams)].join(",");
        if (assistedParams.length > 0) headers["X-Layer-Assisted-Params"] = [...new Set(assistedParams)].join(",");

        async function* wrapPrint(): AsyncGenerator<AnthropicSseEvent, void, void> {
          try {
            if (!first.done) yield first.value;
            while (true) {
              const n = await printGen.next();
              if (n.done) break;
              yield n.value;
            }
          } finally {
            lease.release();
          }
        }
        return { stream: wrapPrint(), headers, requestId };
      } catch (err) {
        lease.release();
        throw normalizeDockError(err);
      }
    }

    // Primary persistent ACP JSON-RPC path (with automatic prefix-matched WarmSessionPool for prompt caching!)
    const normTools = normalizeCallerTools(tools);
    const normalizedTools = normTools.tools;
    const normalizedSchemaCount = normTools.modifiedCount;

    const client = this.getOrCreateAcpClient();
    const canPoolSession = !validated.assistantPrefillPrefix && toolChoiceDirective === "";
    const sessionConfigHash = computeCanonicalHash({
      model,
      systemPrompt: systemPrompt.trim(),
      tools: normalizedTools.map((t) => ({ name: t.name, description: t.description ?? "", input_schema: t.input_schema })),
    });

    const warmHit = canPoolSession
      ? this.warmSessions.checkoutMatchingPrefix({
        configHash: sessionConfigHash,
        incomingMessages: validated.messages,
        allowToolResultDelta: true,
      })
      : null;

    let mcpSession: McpBridgeSession | null = warmHit ? warmHit.entry.payload.mcpSession : null;
    if (!warmHit && normalizedTools.length > 0) {
      mcpSession = await this.mcpBroker.registerTools(normalizedTools);
    }

    const sourceBlocks = warmHit
      ? buildStatelessContentBlocks(warmHit.deltaMessages)
      : statelessBlocks;

    const acpPromptBlocks: Array<Record<string, unknown>> = [];
    for (const blk of sourceBlocks) {
      if (blk.type === "text" && typeof blk.text === "string") {
        acpPromptBlocks.push({ type: "text", text: blk.text });
      } else if (blk.type === "image" && blk.source && typeof blk.source === "object") {
        const src = blk.source as Record<string, unknown>;
        if (src.type === "base64" && typeof src.media_type === "string" && typeof src.data === "string") {
          acpPromptBlocks.push({ type: "image", mimeType: src.media_type, data: src.data });
        } else if (src.type === "url" && typeof src.url === "string") {
          acpPromptBlocks.push({ type: "resource_link", uri: src.url, name: "image" });
        }
      } else if (blk.type === "document" && blk.source && typeof blk.source === "object") {
        const src = blk.source as Record<string, unknown>;
        if (src.type === "text" && typeof src.data === "string") {
          acpPromptBlocks.push({
            type: "resource",
            resource: { uri: "file:///document.txt", mimeType: "text/plain", text: src.data },
          });
        } else if (src.type === "base64" && typeof src.media_type === "string" && typeof src.data === "string") {
          acpPromptBlocks.push({
            type: "resource",
            resource: { uri: "file:///document.pdf", mimeType: src.media_type, blob: src.data },
          });
        }
      } else if (blk.type === "audio" && blk.source && typeof blk.source === "object") {
        const src = blk.source as Record<string, unknown>;
        if (src.type === "base64" && typeof src.data === "string") {
          const mime = typeof src.media_type === "string" ? src.media_type : "audio/wav";
          acpPromptBlocks.push({
            type: "audio",
            mimeType: mime,
            data: src.data,
          });
        } else if (src.type === "url" && typeof src.url === "string") {
          acpPromptBlocks.push({ type: "resource_link", uri: src.url, name: "audio" });
        }
      }
    }
    if (acpPromptBlocks.length === 0) {
      acpPromptBlocks.push({ type: "text", text: "" });
    }

    const queue = createAsyncEventQueue<AnthropicSseEvent>();
    let sessionId: string | null = warmHit ? warmHit.entry.payload.sessionId : null;
    let sessionCheckedBackIn = false;
    let finishedStream = false;
    let messageStarted = false;
    let nextIdx = 0;
    let activeThinkingIdx: number | null = null;
    let activeTextIdx: number | null = null;
    let filteredThinking = false;
    let prefillRemaining = validated.assistantPrefillPrefix ?? "";
    let assistantReplyText = "";
    let quotaNoticeHoldBuffer = "";
    let decidedNotQuotaNotice = false;
    let inTokens = 0;
    let outTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let thoughtTokens = 0;
    let stopReasonFinal: string | null = null;
    const seenToolCallIds = new Set<string>();

    const emitStart = (): void => {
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
            usage: { input_tokens: inTokens, output_tokens: 0 },
          },
        },
      });
    };

    const parseAgyQuotaNotice = (raw: string): { message: string; retryAfterSec?: number } | null => {
      const clean = raw.replace(/\s+/g, " ").trim();
      if (!clean) return null;
      if (!/(?:⚠\s*)?(?:.*?\bquota\s+reached\b|rate\s+limit\s+(?:reached|exceeded)|too\s+many\s+requests)/i.test(clean)) {
        return null;
      }
      let retryAfterSec: number | undefined;
      const m = clean.match(
        /Resets\s+in\s+(?:(\d+)\s*d(?:ays?)?\s*)?(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:in(?:utes?)?)?\s*)?(?:(\d+)\s*s(?:ec(?:onds?)?)?)?/i,
      );
      if (m && (m[1] || m[2] || m[3] || m[4])) {
        const d = m[1] ? Number.parseInt(m[1], 10) : 0;
        const h = m[2] ? Number.parseInt(m[2], 10) : 0;
        const mins = m[3] ? Number.parseInt(m[3], 10) : 0;
        const s = m[4] ? Number.parseInt(m[4], 10) : 0;
        const total = d * 86_400 + h * 3600 + mins * 60 + s;
        if (total > 0) retryAfterSec = total;
      }
      return { message: clean, ...(retryAfterSec ? { retryAfterSec } : {}) };
    };

    const emitTextDelta = (txt: string): void => {
      if (!txt) return;
      emitStart();
      if (activeThinkingIdx !== null) {
        queue.push({ event: "content_block_stop", data: { type: "content_block_stop", index: activeThinkingIdx } });
        activeThinkingIdx = null;
      }
      if (activeTextIdx === null) {
        activeTextIdx = nextIdx++;
        queue.push({
          event: "content_block_start",
          data: { type: "content_block_start", index: activeTextIdx, content_block: { type: "text", text: "" } },
        });
        if (prefillRemaining) {
          assistantReplyText += prefillRemaining;
          queue.push({
            event: "content_block_delta",
            data: { type: "content_block_delta", index: activeTextIdx, delta: { type: "text_delta", text: prefillRemaining } },
          });
          prefillRemaining = "";
        }
      }
      assistantReplyText += txt;
      queue.push({
        event: "content_block_delta",
        data: { type: "content_block_delta", index: activeTextIdx, delta: { type: "text_delta", text: txt } },
      });
    };

    const flushQuotaHoldIfAny = (): void => {
      decidedNotQuotaNotice = true;
      if (quotaNoticeHoldBuffer.length > 0) {
        const pending = quotaNoticeHoldBuffer;
        quotaNoticeHoldBuffer = "";
        emitTextDelta(pending);
      }
    };

    const closeOpen = (): void => {
      if (activeThinkingIdx !== null) {
        queue.push({ event: "content_block_stop", data: { type: "content_block_stop", index: activeThinkingIdx } });
        activeThinkingIdx = null;
      }
      if (activeTextIdx !== null) {
        queue.push({ event: "content_block_stop", data: { type: "content_block_stop", index: activeTextIdx } });
        activeTextIdx = null;
      }
    };

    const resolveOriginalToolName = (rawName: string): string => {
      if (!mcpSession) return rawName;
      const direct = mcpSession.aliasMap.toOriginalName.get(rawName);
      if (direct) return direct;
      for (const spec of mcpSession.aliasMap.tools) {
        if (
          rawName === spec.alias ||
          rawName.endsWith(`__${spec.alias}`) ||
          rawName.endsWith(`:${spec.alias}`) ||
          rawName.endsWith(`/${spec.alias}`)
        ) {
          return spec.originalName;
        }
      }
      return rawName;
    };

    const disposeSessionAndMcp = (sidToClose: string | null, mcpToClose: McpBridgeSession | null): void => {
      if (sidToClose) {
        void client
          .request(AGY_ACP_METHODS.sessionClose, { sessionId: sidToClose }, { timeoutMs: 3000 })
          .catch(() => { })
          .finally(() => {
            mcpToClose?.cleanup();
          });
      } else {
        mcpToClose?.cleanup();
      }
    };

    const cleanupSession = (): void => {
      unsubNotif();
      if (sessionCheckedBackIn) {
        return;
      }
      const sid = sessionId;
      const mcp = mcpSession;
      sessionId = null;
      mcpSession = null;
      disposeSessionAndMcp(sid, mcp);
    };

    const unsubNotif = client.onNotification((notif) => {
      if (finishedStream || notif.method !== AGY_ACP_METHODS.notifSessionUpdate) return;
      if (!sessionId || notif.params.sessionId !== sessionId) return;
      const upd = notif.params.update as Record<string, unknown> | undefined;
      if (!upd || typeof upd.sessionUpdate !== "string") return;

      const kind = upd.sessionUpdate;
      if (kind === AGY_ACP_UPDATES.usageUpdate) {
        if (typeof upd.used === "number" && inTokens === 0) inTokens = upd.used;
        return;
      }

      if (kind === AGY_ACP_UPDATES.agentThoughtChunk) {
        const content = upd.content as Record<string, unknown> | undefined;
        const txt = typeof content?.text === "string" ? content.text : "";
        if (!txt) return;
        flushQuotaHoldIfAny();
        if (!allowThinkingBlocks) {
          filteredThinking = true;
          return;
        }
        emitStart();
        if (activeTextIdx !== null) {
          queue.push({ event: "content_block_stop", data: { type: "content_block_stop", index: activeTextIdx } });
          activeTextIdx = null;
        }
        if (activeThinkingIdx === null) {
          activeThinkingIdx = nextIdx++;
          queue.push({
            event: "content_block_start",
            data: { type: "content_block_start", index: activeThinkingIdx, content_block: { type: "thinking", thinking: "" } },
          });
        }
        queue.push({
          event: "content_block_delta",
          data: { type: "content_block_delta", index: activeThinkingIdx, delta: { type: "thinking_delta", thinking: txt } },
        });
        return;
      }

      if (kind === AGY_ACP_UPDATES.agentMessageChunk) {
        const content = upd.content as Record<string, unknown> | undefined;
        const txt = typeof content?.text === "string" ? content.text : "";
        if (!txt) return;
        // Buffer leading `⚠ ... quota reached` banner until we confirm real LLM usage (0ms delay for normal text)
        if (!decidedNotQuotaNotice && activeThinkingIdx === null && activeTextIdx === null && seenToolCallIds.size === 0) {
          quotaNoticeHoldBuffer += txt;
          const trimmed = quotaNoticeHoldBuffer.trimStart();
          if (trimmed.length === 0) return;
          const maybeWarningPrefix =
            trimmed.startsWith("⚠") ||
            /^(?:Individual|Model|Group|Account|Weekly|5-hour)?\s*quota\b/i.test(trimmed) ||
            /^(?:rate\s+limit|too\s+many)/i.test(trimmed);
          if (!maybeWarningPrefix || quotaNoticeHoldBuffer.length > 400) {
            flushQuotaHoldIfAny();
          }
          return;
        }
        flushQuotaHoldIfAny();
        emitTextDelta(txt);
        return;
      }

      if (kind === AGY_ACP_UPDATES.toolCall || kind === AGY_ACP_UPDATES.toolCallUpdate) {
        const callId = typeof upd.toolCallId === "string" ? upd.toolCallId : `toolu_${crypto.randomUUID().slice(0, 12)}`;
        const rawInput = upd.rawInput;
        if (seenToolCallIds.has(callId) || rawInput === undefined) return;
        seenToolCallIds.add(callId);
        flushQuotaHoldIfAny();

        const rawTitle =
          typeof upd.toolName === "string"
            ? upd.toolName
            : typeof upd.name === "string"
              ? upd.name
              : typeof upd.title === "string"
                ? upd.title
                : "tool";
        const origName = resolveOriginalToolName(rawTitle);
        const inputObj =
          rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
            ? (rawInput as Record<string, unknown>)
            : {};

        finishedStream = true;
        emitStart();
        closeOpen();

        const idx = nextIdx++;
        queue.push({
          event: "content_block_start",
          data: {
            type: "content_block_start",
            index: idx,
            content_block: { type: "tool_use", id: callId, name: origName, input: {} },
          },
        });
        queue.push({
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index: idx,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(inputObj) },
          },
        });
        queue.push({ event: "content_block_stop", data: { type: "content_block_stop", index: idx } });

        stopReasonFinal = "tool_use";
        queue.push({
          event: "message_delta",
          data: {
            type: "message_delta",
            delta: { stop_reason: "tool_use", stop_sequence: null },
            usage: {
              input_tokens: inTokens,
              output_tokens: outTokens,
              ...(cacheReadTokens > 0 ? { cache_read_input_tokens: cacheReadTokens } : {}),
              ...(cacheWriteTokens > 0 ? { cache_creation_input_tokens: cacheWriteTokens } : {}),
              ...(thoughtTokens > 0 ? { reasoning_tokens: thoughtTokens } : {}),
            },
          },
        });
        queue.push({ event: "message_stop", data: { type: "message_stop" } });

        if (sessionId) {
          void client.notify(AGY_ACP_METHODS.sessionCancel, { sessionId }).catch(() => { });
        }
        if (canPoolSession && !opts.signal?.aborted && sessionId) {
          const pooledSid = sessionId;
          const pooledMcp = mcpSession;
          sessionCheckedBackIn = true;
          sessionId = null;
          mcpSession = null;
          unsubNotif();
          const assistantBlocks: WarmPoolContentBlock[] = [];
          if (assistantReplyText) {
            assistantBlocks.push({ type: "text", text: assistantReplyText });
          }
          assistantBlocks.push({ type: "tool_use", id: callId, name: origName, input: inputObj });
          this.warmSessions.checkin({
            id: pooledSid,
            configHash: sessionConfigHash,
            requestMessages: validated.messages,
            assistantBlocks,
            payload: { sessionId: pooledSid, mcpSession: pooledMcp, currentEffort: effort },
            onDispose: () => disposeSessionAndMcp(pooledSid, pooledMcp),
          });
        } else {
          cleanupSession();
        }
        queue.finish();
      }
    });

    const onAbort = (): void => {
      if (finishedStream) return;
      finishedStream = true;
      if (sessionId) {
        void client.notify(AGY_ACP_METHODS.sessionCancel, { sessionId }).catch(() => { });
      }
      cleanupSession();
      queue.finish();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      this.events.emitEvent("request_start", { provider: "agy", requestId, model, stream: req.stream === true });
      this.logger.info("request_start", {
        provider: "agy",
        requestId,
        model,
        stream: req.stream === true,
        sessionCache: warmHit ? "hit" : "miss",
      });

      if (warmHit && sessionId) {
        if (effort && effort !== warmHit.entry.payload.currentEffort) {
          await client
            .request(
              AGY_ACP_METHODS.sessionSetConfigOption,
              { sessionId, configId: "effort", value: effort },
              { timeoutMs: 8000, signal: opts.signal },
            )
            .catch(() => { });
        }
      } else {
        const mcpEndpoint = mcpSession ? extractMcpEndpointFromInlineJson(mcpSession.configPath) : null;
        const newSessRes = (await client.request<Record<string, unknown>>(
          AGY_ACP_METHODS.sessionNew,
          buildAgyNewSessionParams({
            cwd: this.workdir,
            mcpHttpEndpointUrl: mcpEndpoint?.url,
            mcpServerName: mcpEndpoint?.serverName,
            systemPrompt,
          }),
          { timeoutMs: 20_000, signal: opts.signal },
        )) ?? {};

        sessionId =
          typeof newSessRes.sessionId === "string"
            ? newSessRes.sessionId
            : typeof newSessRes.session_id === "string"
              ? newSessRes.session_id
              : null;
        if (!sessionId) {
          throw new DockError(502, "api_error", "Antigravity ACP server did not return a sessionId.");
        }

        await client
          .request(AGY_ACP_METHODS.sessionSetModel, { sessionId, modelId: model }, { timeoutMs: 8000, signal: opts.signal })
          .catch(() =>
            client
              .request(
                AGY_ACP_METHODS.sessionSetConfigOption,
                { sessionId, configId: "model", value: model },
                { timeoutMs: 8000, signal: opts.signal },
              )
              .catch(() => { }),
          );

        if (effort) {
          await client
            .request(
              AGY_ACP_METHODS.sessionSetConfigOption,
              { sessionId, configId: "effort", value: effort },
              { timeoutMs: 8000, signal: opts.signal },
            )
            .catch(() => { });
        }
      }

      const activeSid = sessionId!;
      void client
        .request<Record<string, unknown>>(
          AGY_ACP_METHODS.sessionPrompt,
          { sessionId: activeSid, prompt: acpPromptBlocks },
          { timeoutMs: this.requestTimeoutMs, signal: opts.signal },
        )
        .then((promptRes) => {
          if (finishedStream) return;
          finishedStream = true;

          // Extract authoritative per-turn token & cache counts from `promptRes.usage`
          const u = promptRes?.usage as Record<string, unknown> | undefined;
          if (u && typeof u === "object") {
            if (typeof u.inputTokens === "number") inTokens = u.inputTokens;
            if (typeof u.outputTokens === "number") outTokens = u.outputTokens;
            if (typeof u.cachedReadTokens === "number") cacheReadTokens = u.cachedReadTokens;
            if (typeof u.cachedWriteTokens === "number") cacheWriteTokens = u.cachedWriteTokens;
            if (typeof u.thoughtTokens === "number") thoughtTokens = u.thoughtTokens;
          }

          if (quotaNoticeHoldBuffer.length > 0) {
            if (inTokens === 0 && outTokens === 0) {
              const quotaNotice = parseAgyQuotaNotice(quotaNoticeHoldBuffer);
              if (quotaNotice) {
                quotaNoticeHoldBuffer = "";
                cleanupSession();
                queue.fail(
                  new DockError(
                    429,
                    "rate_limit_error",
                    quotaNotice.message,
                    quotaNotice.retryAfterSec ? { retryAfterSec: quotaNotice.retryAfterSec } : undefined,
                  ),
                );
                return;
              }
            }
            flushQuotaHoldIfAny();
          }

          emitStart();
          closeOpen();
          const sr = typeof promptRes?.stopReason === "string" ? promptRes.stopReason : "end_turn";
          stopReasonFinal = sr === "max_tokens" ? "max_tokens" : "end_turn";
          queue.push({
            event: "message_delta",
            data: {
              type: "message_delta",
              delta: { stop_reason: stopReasonFinal, stop_sequence: null },
              usage: {
                input_tokens: inTokens,
                output_tokens: outTokens,
                ...(cacheReadTokens > 0 ? { cache_read_input_tokens: cacheReadTokens } : {}),
                ...(cacheWriteTokens > 0 ? { cache_creation_input_tokens: cacheWriteTokens } : {}),
                ...(thoughtTokens > 0 ? { reasoning_tokens: thoughtTokens } : {}),
              },
            },
          });
          queue.push({ event: "message_stop", data: { type: "message_stop" } });

          try {
            if (stopReasonFinal === "end_turn" && canPoolSession && !opts.signal?.aborted) {
              const pooledSid = sessionId!;
              const pooledMcp = mcpSession;
              sessionCheckedBackIn = true;
              sessionId = null;
              mcpSession = null;
              unsubNotif();
              this.warmSessions.checkin({
                id: pooledSid,
                configHash: sessionConfigHash,
                requestMessages: validated.messages,
                assistantText: assistantReplyText,
                payload: { sessionId: pooledSid, mcpSession: pooledMcp, currentEffort: effort },
                onDispose: () => disposeSessionAndMcp(pooledSid, pooledMcp),
              });
            } else {
              cleanupSession();
            }
          } finally {
            queue.finish();
          }
        })
        .catch((err) => {
          if (finishedStream) return;
          finishedStream = true;
          cleanupSession();
          const msg = err instanceof Error ? err.message : String(err);
          const isAuth =
            (err instanceof JsonRpcRemoteError && err.code === -32000) ||
            /authentication required|not logged in|sign in/i.test(msg);
          queue.fail(
            classifyUpstreamError(msg, {
              errorCode: isAuth ? "authentication_failed" : undefined,
              apiErrorStatus: isAuth ? 401 : null,
            }),
          );
        });
    } catch (err) {
      opts.signal?.removeEventListener("abort", onAbort);
      cleanupSession();
      lease.release();
      const msg = err instanceof Error ? err.message : String(err);
      const isAuth =
        (err instanceof JsonRpcRemoteError && err.code === -32000) ||
        /authentication required|not logged in|sign in/i.test(msg);
      const norm = normalizeDockError(
        err instanceof DockError
          ? err
          : classifyUpstreamError(msg, {
            errorCode: isAuth ? "authentication_failed" : undefined,
            apiErrorStatus: isAuth ? 401 : null,
          }),
      );
      if (this.hooks?.onError) await this.hooks.onError({ requestId, error: norm });
      throw norm;
    }

    const iter = queue.iterator;
    let firstEvent: IteratorResult<AnthropicSseEvent, void>;
    try {
      firstEvent = await iter.next();
    } catch (err) {
      opts.signal?.removeEventListener("abort", onAbort);
      cleanupSession();
      lease.release();
      const norm = normalizeDockError(err);
      if (this.hooks?.onError) await this.hooks.onError({ requestId, error: norm });
      throw norm;
    }

    const headers: Record<string, string> = {
      "X-CliDock-Session": warmHit ? "hit" : "miss",
      ...(normalizedSchemaCount > 0 ? { "X-CliDock-Normalized-Schemas": String(normalizedSchemaCount) } : {}),
    };
    if (ignoredParams.length > 0) headers["X-Layer-Ignored-Params"] = [...new Set(ignoredParams)].join(",");
    if (assistedParams.length > 0) headers["X-Layer-Assisted-Params"] = [...new Set(assistedParams)].join(",");
    if (filteredThinking) headers["X-Layer-Filtered-Blocks"] = "thinking";

    const self = this;
    async function* streamGen(): AsyncGenerator<AnthropicSseEvent, void, void> {
      let ok = false;
      try {
        if (!firstEvent.done) yield firstEvent.value;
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
        if (!finishedStream) onAbort();
        cleanupSession();
        lease.release();
        const durationMs = Date.now() - startedAt;
        if (ok && self.hooks?.onResponse) {
          await self.hooks.onResponse({ requestId, model, stopReason: stopReasonFinal, durationMs });
        }
        self.events.emitEvent("request_complete", {
          provider: "agy",
          requestId,
          ok,
          model,
          stopReason: stopReasonFinal,
          durationMs,
        });
        self.logger.info("request_complete", {
          provider: "agy",
          requestId,
          ok,
          model,
          stopReason: stopReasonFinal,
          durationMs,
        });
      }
    }

    return {
      stream: streamGen(),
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
    this.gate.rejectQueued("Antigravity engine closing");
    this.warmSessions.clearAll();
    if (this.acpClient) {
      const c = this.acpClient;
      this.acpClient = null;
      await c.close();
    }
    await this.mcpBroker.close();
  }
}
