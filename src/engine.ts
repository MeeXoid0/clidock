import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  AuthController,
  type AuthLoginHandle,
  type AuthLoginOptions,
  type AuthLogoutResult,
  type AuthStatusResult,
} from "./auth_controller.ts";
import {
  buildChildEnv,
  ensureIsolatedDirectories,
  HeaderValidationError,
  IsolationError,
  sweepTempDirectory,
} from "./child_env.ts";
import { hasExpiredQuotaCooldown } from "./core/auth_expiry.ts";
import { ConcurrencyGate } from "./core/concurrency_gate.ts";
import { resolveSpawnCommand } from "./core/platform.ts";
import { normalizeCallerTools } from "./core/schema_normalizer.ts";
import { TelemetryStore } from "./core/telemetry.ts";
import { computeCanonicalHash } from "./core/warm_session_pool.ts";
import {
  createMcpBridgeConfig,
  InProcessMcpBroker,
  type CallerToolDefinition,
  type McpBridgeSession,
} from "./mcp_tool_bridge.ts";
import { applyContext1mSuffix, ModelCatalog, ModelError, type ModelDefinition } from "./model_catalog.ts";
import {
  ConcurrencyLimitError,
  ProcessRunner,
  ProcessTimeoutError,
  type RunnerTransport,
  type RunningProcess,
} from "./process_runner.ts";
import {
  estimateApproximateTokens,
  mapRequestToPrompt,
  PromptMappingError,
  validateMessages,
  type SystemPromptInput,
} from "./prompt_mapper.ts";
import { ClaudeWarmWorkerPool, type PersistentClaudeWorker } from "./providers/claude/warm_transport.ts";
import { SessionConflictError, SessionStore } from "./session_store.ts";
import {
  collectMessageFromEvents,
  translateCliStream,
  UpstreamStreamError,
  type AnthropicMessageResponse,
  type AnthropicSseEvent,
} from "./stream_translator.ts";
import {
  buildControlProbeArgs,
  CapabilityRegistry,
  compileInvocationArgs,
  resolveBinaryPath,
  type BuiltinWebToolsSpec,
  type CapabilityName,
  type ProbeSnapshot,
} from "./version_adapter.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_ROOT = path.resolve(THIS_DIR, "..");

export class DockError extends Error {
  public readonly statusCode: number;
  public readonly errorType: string;
  public readonly retryAfterSec?: number;
  public readonly resetAtEpochSec?: number;

  constructor(
    statusCode: number,
    errorType: string,
    message: string,
    extra?: { retryAfterSec?: number; resetAtEpochSec?: number },
  ) {
    super(message);
    this.name = "DockError";
    this.statusCode = statusCode;
    this.errorType = errorType;
    this.retryAfterSec = extra?.retryAfterSec;
    this.resetAtEpochSec = extra?.resetAtEpochSec;
  }
}

export interface DockLogger {
  info: (event: string, fields?: Record<string, unknown>) => void;
  warn: (event: string, fields?: Record<string, unknown>) => void;
  error: (event: string, fields?: Record<string, unknown>) => void;
}

export interface QuotaWindowInfo {
  utilization: number | null;
  resetsAt: number | null;
  status: string | null;
}

export interface QuotaBucketInfo {
  id: string;
  label: string;
  group?: string;
  utilization: number | null;
  remainingFraction: number | null;
  usedPercent: number | null;
  remainingPercent: number | null;
  resetsAt: number | null;
  resetsAtIso: string | null;
  refreshWindowLabel?: string | null;
  status: string;
  disabled?: boolean;
  modelIds?: string[];
}

export interface QuotaCreditsInfo {
  enabled: boolean;
  unlimited?: boolean;
  balance: number | null;
  used: number | null;
  limit: number | null;
  currency: string | null;
  label: string;
  disabledReason?: string | null;
}

export interface QuotaSnapshot {
  updatedAt: string;
  status: string;
  rateLimitType: string | null;
  subscriptionType?: string | null;
  fiveHour: QuotaWindowInfo | null;
  sevenDay: QuotaWindowInfo | null;
  buckets?: QuotaBucketInfo[];
  credits?: QuotaCreditsInfo | null;
  accountTokenUsage?: Record<string, unknown> | null;
  raw: Record<string, unknown>;
}

export interface DockHooks {
  onRequest?: (ctx: { requestId: string; model: string; stream: boolean }) => void | Promise<void>;
  onResponse?: (ctx: { requestId: string; model: string; stopReason: string | null; durationMs: number }) => void | Promise<void>;
  onError?: (ctx: { requestId: string; error: DockError }) => void | Promise<void>;
}

export type DockProfile = "strict" | "compat";

export interface DockConfig {
  profile?: DockProfile;
  projectRoot?: string;
  binaryPath?: string;
  configDir?: string;
  workdir?: string;
  tmpDir?: string;
  baseEnv?: Record<string, string | undefined>;
  host?: string;
  port?: number;
  apiKey?: string;
  corsOrigins?: string[];
  allowDesktopOrigins?: boolean;
  allowIgnoredParams?: string | string[];
  allowMultimodal?: boolean;
  allowAssistantPrefill?: boolean;
  enableWebTools?: boolean;
  fastMode?: boolean;
  fallbackModel?: string;
  advisorModel?: string;
  maxBudgetUsd?: number;
  taskBudgetTokens?: number;
  mcpTransport?: "http" | "stdio";
  claudeWarmPool?: boolean | { enabled?: boolean; maxWorkers?: number; ttlSec?: number };
  transport?: RunnerTransport;
  maxConcurrent?: number;
  maxQueueSize?: number;
  queueTimeoutMs?: number;
  minRequestGapMs?: number;
  maxBodyBytes?: number;
  requestTimeoutMs?: number;
  ssePingIntervalMs?: number;
  sessionMode?: "stateless" | "stateful";
  sessionTtlSec?: number;
  sessionMaxEntries?: number;
  models?: ReadonlyArray<ModelDefinition | string>;
  modelsFile?: string;
  availableModelsCsv?: string;
  allowUnlistedModels?: boolean;
  approxCountTokens?: boolean;
  enableControlApi?: boolean;
  binaryWatchIntervalMs?: number;
  telemetry?: TelemetryStore;
  hooks?: DockHooks;
  logger?: DockLogger;
}

export interface RuntimeConfigUpdate {
  allowIgnoredParams?: string | string[];
  allowUnlistedModels?: boolean;
  approxCountTokens?: boolean;
  allowAssistantPrefill?: boolean;
  enableWebTools?: boolean;
  fastMode?: boolean;
  fallbackModel?: string | null;
  advisorModel?: string | null;
  maxBudgetUsd?: number | null;
  taskBudgetTokens?: number | null;
  maxConcurrent?: number;
  maxQueueSize?: number;
  minRequestGapMs?: number;
  models?: ReadonlyArray<ModelDefinition | string>;
}

export interface MessagesCreateRequest {
  model: string;
  max_tokens?: number | null;
  messages: unknown[];
  system?: SystemPromptInput;
  stream?: boolean | null;
  tools?: unknown[] | null;
  tool_choice?: Record<string, unknown> | null;
  thinking?: Record<string, unknown> | null;
  output_config?: Record<string, unknown> | null;
  response_format?: Record<string, unknown> | null;
  reasoning_effort?: unknown;
  advisor?: unknown;
  fallback_model?: unknown;
  max_budget_usd?: unknown;
  task_budget?: unknown;
  speed?: unknown;
  fast_mode?: unknown;
  enable_web_tools?: unknown;
  service_tier?: unknown;
  container?: unknown;
  context_management?: unknown;
  metadata?: Record<string, unknown> | null;
  temperature?: unknown;
  top_p?: unknown;
  top_k?: unknown;
  stop_sequences?: unknown;
  [key: string]: unknown;
}

export interface RequestExecutionOptions {
  signal?: AbortSignal;
  sessionKeyHeader?: string;
  allowIgnoredParamsHeader?: boolean;
  anthropicBetaHeader?: string;
  effortHeader?: string;
  advisorModelHeader?: string;
  fallbackModelHeader?: string;
  fastModeHeader?: boolean;
  webToolsHeader?: string;
  maxBudgetUsdHeader?: number;
  taskBudgetTokensHeader?: number;
  customHeaders?: Record<string, string>;
}

export interface MessagesStreamResult {
  stream: AsyncGenerator<AnthropicSseEvent, void, void>;
  headers: Record<string, string>;
  requestId: string;
}

export interface MessagesJsonResult {
  message: AnthropicMessageResponse;
  headers: Record<string, string>;
  requestId: string;
}

export interface CountTokensResult {
  input_tokens: number;
  headers: Record<string, string>;
}

export interface HealthPayload {
  status: "ok" | "degraded" | "unhealthy";
  profile: DockProfile;
  version_state: ProbeSnapshot["versionState"];
  mode: ProbeSnapshot["mode"];
  binary_path: string;
  binary_version: string | null;
  isolated_config_dir: string;
  session_mode: "stateless" | "stateful";
  mcp_transport: "http" | "stdio";
  active_children: number;
  queued_requests: number;
  quota: QuotaSnapshot | null;
  warnings: string[];
  capabilities: ProbeSnapshot["capabilities"];
}

export type DockEventType =
  | "health_changed"
  | "binary_upgraded"
  | "runtime_drift"
  | "auth_state_changed"
  | "request_start"
  | "request_complete"
  | "rate_limit";

export class DockEventBus extends EventTarget {
  public emitEvent(type: DockEventType, detail: Record<string, unknown>): void {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  public on(type: DockEventType, listener: (detail: Record<string, unknown>) => void): () => void {
    const handler = (ev: Event): void => {
      const ce = ev as CustomEvent<Record<string, unknown>>;
      listener(ce.detail);
    };
    this.addEventListener(type, handler);
    return () => this.removeEventListener(type, handler);
  }
}

const SAMPLING_COMPAT_GROUP = [
  "temperature",
  "top_p",
  "top_k",
  "stop_sequences",
  "anthropic-beta",
  "service_tier",
  "container",
  "context_management",
] as const;

const ALLOWED_EFFORT_LEVELS = new Set(["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

function normalizeClaudeEffort(effort: string): string {
  if (effort === "minimal") return "low";
  if (effort === "ultra") return "max";
  return effort;
}

export function parseAllowIgnoredParams(input?: string | string[]): Set<string> {
  const result = new Set<string>();
  if (!input) return result;
  const rawTokens = Array.isArray(input) ? input : input.split(",");
  for (const raw of rawTokens) {
    const tok = raw.trim().toLowerCase();
    if (!tok) continue;
    if (tok === "sampling") {
      for (const p of SAMPLING_COMPAT_GROUP) result.add(p);
    } else {
      result.add(tok);
    }
  }
  return result;
}

export function normalizeDockError(err: unknown): DockError {
  if (err instanceof DockError) return err;
  if (
    err instanceof HeaderValidationError ||
    err instanceof IsolationError ||
    err instanceof ModelError ||
    err instanceof PromptMappingError ||
    err instanceof SessionConflictError ||
    err instanceof ConcurrencyLimitError ||
    err instanceof ProcessTimeoutError ||
    err instanceof UpstreamStreamError
  ) {
    const extra =
      err instanceof UpstreamStreamError
        ? { retryAfterSec: err.retryAfterSec, resetAtEpochSec: err.resetAtEpochSec }
        : undefined;
    return new DockError(err.statusCode, err.errorType, err.message, extra);
  }
  return new DockError(502, "api_error", err instanceof Error ? err.message : String(err));
}

const CLAUDE_BUCKET_LABELS: Readonly<Record<string, string>> = {
  five_hour: "Current Session (5h)",
  seven_day: "Weekly All Models (7d)",
  seven_day_opus: "Weekly Opus Limit (7d)",
  seven_day_sonnet: "Weekly Sonnet Limit (7d)",
  seven_day_oauth_apps: "Weekly OAuth Apps (7d)",
  seven_day_cowork: "Weekly Cowork Limit (7d)",
  session: "Current Session (5h)",
  weekly_all: "Weekly All Models (7d)",
};

function humanizeClaudeBucketKey(key: string): string {
  if (CLAUDE_BUCKET_LABELS[key]) return CLAUDE_BUCKET_LABELS[key];
  return key
    .split("_")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function parseEpochOrIso(val: unknown): { epochSec: number | null; iso: string | null } {
  if (typeof val === "number" && Number.isFinite(val)) {
    const epochSec = val > 1e11 ? Math.floor(val / 1000) : Math.floor(val);
    return { epochSec, iso: new Date(epochSec * 1000).toISOString() };
  }
  if (typeof val === "string" && val.trim()) {
    const ms = Date.parse(val.trim());
    if (Number.isFinite(ms)) {
      return { epochSec: Math.floor(ms / 1000), iso: new Date(ms).toISOString() };
    }
  }
  return { epochSec: null, iso: null };
}

function normalizeUtilizationFraction(rawVal: unknown): number | null {
  if (typeof rawVal !== "number" || !Number.isFinite(rawVal)) return null;
  // rate_limit_event uses 0..1 (e.g. 0.51), while control get_usage uses 0..100 (e.g. 52) when > 1
  const frac = rawVal > 1 ? rawVal / 100 : rawVal;
  return Math.min(1, Math.max(0, frac));
}

function parseQuotaSnapshot(info: Record<string, unknown>, prevSubscriptionType?: string | null): QuotaSnapshot {
  const unified =
    info.unifiedWindows && typeof info.unifiedWindows === "object"
      ? (info.unifiedWindows as Record<string, unknown>)
      : null;

  const extractWin = (rawWin: unknown): QuotaWindowInfo | null => {
    if (!rawWin || typeof rawWin !== "object") return null;
    const w = rawWin as Record<string, unknown>;
    const util = normalizeUtilizationFraction(w.utilization);
    const parsedTime = parseEpochOrIso(w.resetsAt ?? w.resets_at);
    return {
      utilization: util,
      resetsAt: parsedTime.epochSec,
      status: typeof w.status === "string" ? w.status : null,
    };
  };

  const buckets: QuotaBucketInfo[] = [];
  if (unified) {
    for (const [key, rawWin] of Object.entries(unified)) {
      const win = extractWin(rawWin);
      if (!win || win.utilization === null) continue;
      const rem = Math.max(0, 1 - win.utilization);
      buckets.push({
        id: key,
        label: humanizeClaudeBucketKey(key),
        group: key.startsWith("five_hour") ? "session" : "weekly",
        utilization: win.utilization,
        remainingFraction: rem,
        usedPercent: Math.round(win.utilization * 1000) / 10,
        remainingPercent: Math.round(rem * 1000) / 10,
        resetsAt: win.resetsAt,
        resetsAtIso: win.resetsAt ? new Date(win.resetsAt * 1000).toISOString() : null,
        refreshWindowLabel: key.startsWith("five_hour") ? "5h window" : "7d window",
        status: win.status ?? "allowed",
      });
    }
  }

  let credits: QuotaCreditsInfo | null = null;
  if (typeof info.overageEnabled === "boolean") {
    const overStatus = typeof info.overageStatus === "string" ? info.overageStatus : null;
    const reason = typeof info.overageDisabledReason === "string" ? info.overageDisabledReason : null;
    credits = {
      enabled: info.overageEnabled && overStatus !== "rejected",
      balance: null,
      used: null,
      limit: null,
      currency: "USD",
      label:
        info.overageEnabled && overStatus !== "rejected"
          ? "Extra Usage Enabled"
          : `Extra Usage Inactive${reason ? ` (${reason})` : ""}`,
      disabledReason: reason,
    };
  }

  return {
    updatedAt: new Date().toISOString(),
    status: typeof info.status === "string" ? info.status : "allowed",
    rateLimitType: typeof info.rateLimitType === "string" ? info.rateLimitType : null,
    subscriptionType: prevSubscriptionType ?? null,
    fiveHour: unified ? extractWin(unified.five_hour) : null,
    sevenDay: unified ? extractWin(unified.seven_day) : null,
    buckets,
    credits,
    raw: { ...info },
  };
}

function parseControlUsageResponse(resp: Record<string, unknown>): QuotaSnapshot {
  const subType = typeof resp.subscription_type === "string" ? resp.subscription_type : null;
  const rl = resp.rate_limits && typeof resp.rate_limits === "object" ? (resp.rate_limits as Record<string, unknown>) : {};

  const parseNamedWin = (rawWin: unknown): { win: QuotaWindowInfo; rawPercent: number } | null => {
    if (!rawWin || typeof rawWin !== "object") return null;
    const w = rawWin as Record<string, unknown>;
    if (typeof w.utilization !== "number") return null;
    // In /api/oauth/usage (control get_usage), utilization is an integer/float percentage 0..100!
    const pct = Math.min(100, Math.max(0, w.utilization));
    const frac = pct / 100;
    const t = parseEpochOrIso(w.resets_at ?? w.resetsAt);
    const locked = typeof w.locked_reason === "string" && w.locked_reason.length > 0;
    return {
      rawPercent: pct,
      win: {
        utilization: frac,
        resetsAt: t.epochSec,
        status: locked || pct >= 100 ? "rejected" : pct >= 80 ? "allowed_warning" : "allowed",
      },
    };
  };

  const buckets: QuotaBucketInfo[] = [];
  const skipKeys = new Set(["extra_usage", "limits", "spend", "promo_credits", "ended_promo_credits", "pace", "indicator", "message_limit", "usage_scopes"]);

  for (const [key, val] of Object.entries(rl)) {
    if (skipKeys.has(key) || !val || typeof val !== "object" || Array.isArray(val)) continue;
    const parsed = parseNamedWin(val);
    if (!parsed) continue;
    const remPct = Math.max(0, 100 - parsed.rawPercent);
    buckets.push({
      id: key,
      label: humanizeClaudeBucketKey(key),
      group: key.startsWith("five_hour") ? "session" : "weekly",
      utilization: parsed.win.utilization,
      remainingFraction: remPct / 100,
      usedPercent: Math.round(parsed.rawPercent * 10) / 10,
      remainingPercent: Math.round(remPct * 10) / 10,
      resetsAt: parsed.win.resetsAt,
      resetsAtIso: parsed.win.resetsAt ? new Date(parsed.win.resetsAt * 1000).toISOString() : null,
      refreshWindowLabel: key.startsWith("five_hour") ? "5h window" : "7d window",
      status: parsed.win.status ?? "allowed",
    });
  }

  // Also include any distinct items from rl.limits[] not already covered
  if (Array.isArray(rl.limits)) {
    for (const item of rl.limits) {
      if (!item || typeof item !== "object") continue;
      const l = item as Record<string, unknown>;
      const kind = typeof l.kind === "string" ? l.kind : "";
      if (!kind || kind === "session" || kind === "weekly_all") continue;
      if (buckets.some((b) => b.id === kind)) continue;
      const pct = typeof l.percent === "number" ? Math.min(100, Math.max(0, l.percent)) : null;
      if (pct === null) continue;
      const t = parseEpochOrIso(l.resets_at);
      const remPct = Math.max(0, 100 - pct);
      buckets.push({
        id: kind,
        label: humanizeClaudeBucketKey(kind),
        group: typeof l.group === "string" ? l.group : "limit",
        utilization: pct / 100,
        remainingFraction: remPct / 100,
        usedPercent: Math.round(pct * 10) / 10,
        remainingPercent: Math.round(remPct * 10) / 10,
        resetsAt: t.epochSec,
        resetsAtIso: t.iso,
        refreshWindowLabel: null,
        status: pct >= 100 ? "rejected" : pct >= 80 ? "allowed_warning" : "allowed",
      });
    }
  }

  const fiveHour = parseNamedWin(rl.five_hour)?.win ?? null;
  const sevenDay = parseNamedWin(rl.seven_day)?.win ?? null;

  let credits: QuotaCreditsInfo | null = null;
  if (rl.extra_usage && typeof rl.extra_usage === "object") {
    const eu = rl.extra_usage as Record<string, unknown>;
    const decimals = typeof eu.decimal_places === "number" ? eu.decimal_places : 2;
    const scale = 10 ** decimals;
    const limitDollars = typeof eu.monthly_limit === "number" ? eu.monthly_limit / scale : null;
    const usedDollars = typeof eu.used_credits === "number" ? eu.used_credits / scale : null;
    const currency = typeof eu.currency === "string" ? eu.currency : "USD";
    const enabled = eu.is_enabled === true;
    const reason = typeof eu.disabled_reason === "string" ? eu.disabled_reason : null;
    credits = {
      enabled,
      balance: limitDollars !== null && usedDollars !== null ? Math.max(0, limitDollars - usedDollars) : null,
      used: usedDollars,
      limit: limitDollars,
      currency,
      label:
        usedDollars !== null && limitDollars !== null
          ? `Extra Usage: $${usedDollars.toFixed(2)} / $${limitDollars.toFixed(2)} ${currency}${!enabled && reason ? ` (${reason})` : ""}`
          : enabled
            ? "Extra Usage Enabled"
            : `Extra Usage Off${reason ? ` (${reason})` : ""}`,
      disabledReason: reason,
    };
  }

  const worstStatus = buckets.some((b) => b.status === "rejected")
    ? "rejected"
    : buckets.some((b) => b.status === "allowed_warning")
      ? "allowed_warning"
      : "allowed";

  return {
    updatedAt: new Date().toISOString(),
    status: worstStatus,
    rateLimitType: subType ? `claude_${subType}` : "claude",
    subscriptionType: subType,
    fiveHour,
    sevenDay,
    buckets,
    credits,
    raw: { ...resp },
  };
}

const NOOP_LOGGER: DockLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

export class ClaudeProviderEngine {
  public readonly provider = "claude" as const;
  public readonly profile: DockProfile;
  public readonly host: string;
  public readonly port: number;
  public readonly apiKey: string | undefined;
  public readonly corsOrigins: readonly string[];
  public readonly allowDesktopOrigins: boolean;
  public readonly maxBodyBytes: number;
  public readonly ssePingIntervalMs: number;
  public readonly enableControlApi: boolean;
  public readonly sessionMode: "stateless" | "stateful";
  public readonly mcpTransport: "http" | "stdio";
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
  private fallbackModelDefault?: string;
  private advisorModelDefault?: string;
  private maxBudgetUsdDefault?: number;
  private taskBudgetTokensDefault?: number;

  private readonly baseEnv?: Record<string, string | undefined>;
  private allowIgnoredSet: Set<string>;
  private readonly requestTimeoutMs: number;
  private readonly binaryWatchIntervalMs: number;
  private readonly hooks?: DockHooks;
  private readonly logger: DockLogger;

  private readonly registry: CapabilityRegistry;
  private readonly runner: RunnerTransport;
  private readonly warmPool: ClaudeWarmWorkerPool | null;
  private readonly warmGate: ConcurrencyGate;
  private readonly claudeWarmPoolEnabled: boolean;
  private readonly mcpBroker: InProcessMcpBroker;
  private readonly authController: AuthController;
  private readonly modelCatalog: ModelCatalog;
  private readonly sessionStore: SessionStore;

  private latestQuota: QuotaSnapshot | null = null;
  private lastCooldownReprobeAtMs: number = 0;
  private initialized: boolean = false;
  private lastHealthStatus: string | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private gcTimer: NodeJS.Timeout | null = null;

  constructor(config: DockConfig = {}) {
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
    this.port = config.port ?? 4141;
    this.apiKey = config.apiKey && config.apiKey.trim().length > 0 ? config.apiKey.trim() : undefined;
    this.corsOrigins = (config.corsOrigins ?? []).map((o) => o.trim()).filter(Boolean);
    this.allowDesktopOrigins = config.allowDesktopOrigins ?? true;
    this.maxBodyBytes = Math.max(1024, Math.floor(config.maxBodyBytes ?? 32 * 1024 * 1024));
    this.requestTimeoutMs = Math.max(1000, Math.floor(config.requestTimeoutMs ?? 300_000));
    this.ssePingIntervalMs = Math.max(50, Math.floor(config.ssePingIntervalMs ?? 15_000));
    this.enableControlApi = config.enableControlApi === true;
    this.sessionMode = config.sessionMode ?? "stateless";
    this.mcpTransport = config.mcpTransport ?? "http";

    this.approxCountTokensVal = config.approxCountTokens ?? isCompat;
    this.allowMultimodalVal = config.allowMultimodal !== false;
    this.allowAssistantPrefillVal = config.allowAssistantPrefill ?? isCompat;
    this.enableWebToolsDefault = config.enableWebTools === true;
    this.fastModeDefault = config.fastMode === true;
    this.fallbackModelDefault = config.fallbackModel;
    this.advisorModelDefault = config.advisorModel;
    this.maxBudgetUsdDefault = config.maxBudgetUsd;
    this.taskBudgetTokensDefault = config.taskBudgetTokens;

    this.binaryWatchIntervalMs = Math.max(0, Math.floor(config.binaryWatchIntervalMs ?? 30_000));
    this.hooks = config.hooks;
    this.logger = config.logger ?? NOOP_LOGGER;
    this.baseEnv = config.baseEnv;

    this.allowIgnoredSet = parseAllowIgnoredParams(
      config.allowIgnoredParams ?? (isCompat ? "*" : undefined),
    );
    this.events = new DockEventBus();
    this.telemetry = config.telemetry ?? new TelemetryStore();

    const projectRoot = path.resolve(config.projectRoot ?? DEFAULT_PROJECT_ROOT);
    const stateRoot = path.join(projectRoot, ".state");

    this.binaryPath = resolveBinaryPath(projectRoot, config.binaryPath);
    this.configDir = path.resolve(config.configDir ?? path.join(stateRoot, "claude-home"));
    this.workdir = path.resolve(config.workdir ?? path.join(stateRoot, "workdir"));
    this.tmpDir = path.resolve(config.tmpDir ?? path.join(stateRoot, "tmp"));

    this.registry = new CapabilityRegistry({
      binaryPath: this.binaryPath,
      configDir: this.configDir,
      workdir: this.workdir,
      tmpDir: this.tmpDir,
      baseEnv: this.baseEnv,
      sessionStatelessMode: this.sessionMode === "stateless",
    });

    this.runner =
      config.transport ??
      new ProcessRunner({
        maxConcurrent: config.maxConcurrent ?? 2,
        maxQueueSize: config.maxQueueSize ?? (isCompat ? 16 : 0),
        queueTimeoutMs: config.queueTimeoutMs ?? 45_000,
        minRequestGapMs: config.minRequestGapMs ?? 0,
        defaultTimeoutMs: this.requestTimeoutMs,
        onWarning: (msg) => this.logger.warn("concurrency_warning", { message: msg }),
      });

    const wpOpt = config.claudeWarmPool;
    this.claudeWarmPoolEnabled =
      wpOpt === true || (typeof wpOpt === "object" && wpOpt !== null && wpOpt.enabled === true);
    this.warmPool = this.claudeWarmPoolEnabled
      ? new ClaudeWarmWorkerPool({
          maxWorkers: typeof wpOpt === "object" && wpOpt?.maxWorkers ? wpOpt.maxWorkers : 4,
          ttlMs: typeof wpOpt === "object" && wpOpt?.ttlSec ? wpOpt.ttlSec * 1000 : 5 * 60 * 1000,
          defaultTimeoutMs: this.requestTimeoutMs,
        })
      : null;
    this.warmGate = new ConcurrencyGate({
      maxConcurrent: config.maxConcurrent ?? 2,
      maxQueueSize: config.maxQueueSize ?? (isCompat ? 16 : 0),
      queueTimeoutMs: config.queueTimeoutMs ?? 45_000,
      minRequestGapMs: config.minRequestGapMs ?? 0,
      onWarning: (msg) => this.logger.warn("concurrency_warning", { message: msg }),
    });

    this.mcpBroker = new InProcessMcpBroker();

    this.authController = new AuthController({
      binaryPath: this.binaryPath,
      configDir: this.configDir,
      workdir: this.workdir,
      tmpDir: this.tmpDir,
      baseEnv: this.baseEnv,
      onAuthStateChange: (status) => {
        this.events.emitEvent("auth_state_changed", { status });
      },
    });

    this.modelCatalog = new ModelCatalog({
      models: config.models,
      modelsFile: config.modelsFile,
      availableModelsCsv: config.availableModelsCsv,
      allowUnlistedModels: config.allowUnlistedModels ?? isCompat,
    });

    this.sessionStore = new SessionStore({
      enabled: this.sessionMode === "stateful",
      stateFilePath: path.join(stateRoot, "sessions.json"),
      configDir: this.configDir,
      ttlSec: config.sessionTtlSec ?? 3600,
      maxEntries: config.sessionMaxEntries ?? 200,
    });
  }

  public get approxCountTokens(): boolean {
    return this.approxCountTokensVal;
  }

  public updateConfig(update: RuntimeConfigUpdate): void {
    if (update.allowIgnoredParams !== undefined) {
      this.allowIgnoredSet = parseAllowIgnoredParams(update.allowIgnoredParams);
    }
    if (update.approxCountTokens !== undefined) {
      this.approxCountTokensVal = update.approxCountTokens;
    }
    if (update.allowAssistantPrefill !== undefined) {
      this.allowAssistantPrefillVal = update.allowAssistantPrefill;
    }
    if (update.enableWebTools !== undefined) {
      this.enableWebToolsDefault = update.enableWebTools;
    }
    if (update.fastMode !== undefined) {
      this.fastModeDefault = update.fastMode;
    }
    if (update.fallbackModel !== undefined) {
      this.fallbackModelDefault = update.fallbackModel ?? undefined;
    }
    if (update.advisorModel !== undefined) {
      this.advisorModelDefault = update.advisorModel ?? undefined;
    }
    if (update.maxBudgetUsd !== undefined) {
      this.maxBudgetUsdDefault = update.maxBudgetUsd ?? undefined;
    }
    if (update.taskBudgetTokens !== undefined) {
      this.taskBudgetTokensDefault = update.taskBudgetTokens ?? undefined;
    }
    if (
      update.maxConcurrent !== undefined ||
      update.maxQueueSize !== undefined ||
      update.minRequestGapMs !== undefined
    ) {
      this.runner.updateLimits({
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

  public async init(): Promise<ProbeSnapshot> {
    ensureIsolatedDirectories({
      configDir: this.configDir,
      workdir: this.workdir,
      tmpDir: this.tmpDir,
    });

    const swept = sweepTempDirectory(this.tmpDir);
    if (swept > 0) {
      this.logger.info("tmp_swept", { removed: swept, tmpDir: this.tmpDir });
    }

    const snap = await this.registry.probe();
    this.initialized = true;
    this.emitHealthIfChanged(snap);

    if (this.binaryWatchIntervalMs > 0 && !this.watchTimer) {
      this.watchTimer = setInterval(() => {
        void this.checkBinaryWatch();
      }, this.binaryWatchIntervalMs);
      this.watchTimer.unref();
    }

    if (this.sessionMode === "stateful" && !this.gcTimer) {
      this.gcTimer = setInterval(() => {
        const res = this.sessionStore.gc();
        if (res.removedSessions.length > 0) {
          this.logger.info("session_gc", res);
        }
      }, 60_000);
      this.gcTimer.unref();
    }

    return snap;
  }

  private emitHealthIfChanged(snap: ProbeSnapshot): void {
    const sig = `${snap.status}:${snap.mode}:${snap.versionState}:${snap.binaryVersion}`;
    if (sig !== this.lastHealthStatus) {
      this.lastHealthStatus = sig;
      this.events.emitEvent("health_changed", { health: this.health() });
    }
  }

  private async checkBinaryWatch(): Promise<void> {
    try {
      const check = await this.registry.checkBinaryChanged();
      if (check.changed) {
        this.logger.warn("binary_upgraded", {
          previousVersion: check.previousVersion,
          newVersion: check.newVersion,
          mode: check.snapshot.mode,
        });
        this.events.emitEvent("binary_upgraded", {
          previousVersion: check.previousVersion,
          newVersion: check.newVersion,
          snapshot: check.snapshot,
        });
        this.emitHealthIfChanged(check.snapshot);
      }
    } catch {
      // ignore transient watch errors
    }
  }

  public async refreshProbes(): Promise<ProbeSnapshot> {
    const prev = this.registry.snapshot().binaryVersion;
    const snap = await this.registry.probe();
    this.initialized = true;
    if (prev !== null && prev !== snap.binaryVersion) {
      this.events.emitEvent("binary_upgraded", {
        previousVersion: prev,
        newVersion: snap.binaryVersion,
        snapshot: snap,
      });
    }
    this.emitHealthIfChanged(snap);
    return snap;
  }

  public logHttpError(info: Record<string, unknown>): void {
    this.logger.warn("http_error", info);
  }

  public getRegistry(): CapabilityRegistry {
    return this.registry;
  }

  public isHealthy(): boolean {
    return this.registry.isHealthy();
  }

  private maybeReprobeExpiredCooldown(): void {
    if (!hasExpiredQuotaCooldown(this.latestQuota)) return;
    const now = Date.now();
    if (now - this.lastCooldownReprobeAtMs < 30_000) return;
    this.lastCooldownReprobeAtMs = now;
    void this.refreshQuota().catch(() => {});
  }

  public quota(): QuotaSnapshot | null {
    this.maybeReprobeExpiredCooldown();
    return this.latestQuota ? { ...this.latestQuota } : null;
  }

  /**
   * Queries live zero-token subscription quotas (`get_usage`) and account-unlocked models (`list_models`)
   * directly from the isolated Claude CLI control plane (~150ms, 0 LLM tokens consumed).
   */
  public async refreshQuota(): Promise<QuotaSnapshot | null> {
    if (!this.registry.isHealthy()) return this.quota();
    try {
      ensureIsolatedDirectories({
        configDir: this.configDir,
        workdir: this.workdir,
        tmpDir: this.tmpDir,
      });
      const env = buildChildEnv({
        configDir: this.configDir,
        tmpDir: this.tmpDir,
        baseEnv: this.baseEnv,
      });
      const args = buildControlProbeArgs();

      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve();
          }
        };

        const probeCmd = resolveSpawnCommand(this.binaryPath, args);
        const child = spawn(probeCmd.command, probeCmd.args, {
          cwd: this.workdir,
          env,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        });
        child.stdin.on("error", () => {
          // Ignore EPIPE / ERR_STREAM_WRITE_AFTER_END when child exits early
        });

        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          finish();
        }, 8000);
        timer.unref();

        const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
        let gotUsage = false;
        let gotModels = false;
        let endedStdin = false;

        rl.on("line", (rawLine) => {
          const trimmed = rawLine.trim();
          if (!trimmed.startsWith("{")) return;
          try {
            const frame = JSON.parse(trimmed) as Record<string, unknown>;
            if (frame.type !== "control_response" || !frame.response || typeof frame.response !== "object") return;
            const cr = frame.response as Record<string, unknown>;
            if (cr.subtype !== "success" || !cr.response || typeof cr.response !== "object") return;
            const payload = cr.response as Record<string, unknown>;

            if (cr.request_id === "clidock_models" && Array.isArray(payload.models)) {
              gotModels = true;
              const discovered: ModelDefinition[] = [];
              for (const item of payload.models) {
                if (!item || typeof item !== "object") continue;
                const m = item as Record<string, unknown>;
                const val = typeof m.value === "string" ? m.value.trim() : "";
                const resolvedId = typeof m.resolvedModel === "string" ? m.resolvedModel.trim() : val;
                if (!resolvedId || val === "default") continue;
                const efforts = Array.isArray(m.supportedEffortLevels)
                  ? m.supportedEffortLevels.map(String)
                  : ["low", "medium", "high", "xhigh", "max"];
                const disp = typeof m.displayName === "string" && m.displayName ? m.displayName : resolvedId;
                const desc = typeof m.description === "string" ? m.description : undefined;
                discovered.push({
                  id: resolvedId,
                  object: "model",
                  created: 1790812800,
                  created_at: "2026-10-01T00:00:00Z",
                  owned_by: "anthropic",
                  provider: "claude",
                  display_name: disp,
                  type: "model",
                  ...(desc ? { description: desc } : {}),
                  supported_efforts: efforts,
                  input_modalities: ["text", "image", "document"],
                });
              }
              if (discovered.length > 0) {
                this.modelCatalog.mergeDiscoveredModels(discovered);
              }
            } else if (cr.request_id === "clidock_usage" && payload.rate_limits) {
              gotUsage = true;
              this.latestQuota = parseControlUsageResponse(payload);
              this.events.emitEvent("rate_limit", { provider: "claude", quota: this.latestQuota });
            }

            if (gotUsage && gotModels && !endedStdin) {
              endedStdin = true;
              try {
                if (!child.stdin.writableEnded && !child.stdin.destroyed) {
                  child.stdin.end(
                    `${JSON.stringify({ type: "control_request", request_id: "clidock_end", request: { subtype: "end_session" } })}\n`,
                  );
                }
              } catch {
                // ignore
              }
            }
          } catch {
            // ignore non-JSON lines
          }
        });

        child.on("error", () => {
          rl.close();
          finish();
        });
        child.on("close", () => {
          rl.close();
          finish();
        });

        const requests = [
          { type: "control_request", request_id: "clidock_init", request: { subtype: "initialize" } },
          { type: "control_request", request_id: "clidock_models", request: { subtype: "list_models" } },
          {
            type: "control_request",
            request_id: "clidock_usage",
            request: { subtype: "get_usage", detached: true, skip_behaviors: true },
          },
        ];
        child.stdin.write(`${requests.map((r) => JSON.stringify(r)).join("\n")}\n`);
      });
    } catch {
      // ignore if binary is mock or unauthenticated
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
      session_mode: this.sessionMode,
      mcp_transport: this.mcpTransport,
      active_children: this.runner.getActiveCount(),
      queued_requests: this.runner.getQueuedCount(),
      quota: this.quota(),
      warnings: snap.warnings,
      capabilities: snap.capabilities,
    };
  }

  public listModels(): ReturnType<ModelCatalog["list"]> {
    return this.modelCatalog.list();
  }

  public getModel(id: string): ModelDefinition | null {
    return this.modelCatalog.get(id);
  }

  public async authStatus(): Promise<AuthStatusResult> {
    return this.authController.status();
  }

  public startAuthLogin(options?: AuthLoginOptions): AuthLoginHandle {
    return this.authController.startLogin(options);
  }

  public async authLogout(): Promise<AuthLogoutResult> {
    return this.authController.logout();
  }

  public countTokens(req: Partial<MessagesCreateRequest>): CountTokensResult {
    if (!this.approxCountTokensVal) {
      throw new DockError(
        501,
        "api_error",
        "POST /v1/messages/count_tokens is not supported natively in strict mode. Enable approxCountTokens / compat profile for deterministic multimodal-aware counts.",
      );
    }
    this.modelCatalog.validate(req.model);
    const inputTokens = estimateApproximateTokens(req.system, req.messages, req.tools);
    return {
      input_tokens: inputTokens,
      headers: {
        "X-Layer-Token-Count": "approximate",
      },
    };
  }

  private isParamIgnoredAllowed(paramName: string, perRequestAllow: boolean): boolean {
    if (perRequestAllow) return true;
    return this.allowIgnoredSet.has("*") || this.allowIgnoredSet.has(paramName.toLowerCase());
  }

  private validateAndCompileRequest(
    req: MessagesCreateRequest,
    opts: RequestExecutionOptions,
  ): {
    model: string;
    fallbackModel?: string;
    advisorModel?: string;
    fastMode: boolean;
    maxBudgetUsd?: number;
    taskBudgetTokens?: number;
    builtinWebTools?: BuiltinWebToolsSpec;
    stream: boolean;
    ignoredParams: string[];
    assistedParams: string[];
    tools: CallerToolDefinition[];
    toolChoiceDirective?: string;
    thinkingSpec?: { type: "enabled" | "adaptive" | "disabled"; budgetTokens?: number; display?: "summarized" | "omitted" };
    allowThinkingBlocks: boolean;
    outputConfigSpec?: { effort?: string; jsonSchema?: string };
  } {
    if (!this.initialized) {
      throw new DockError(503, "overloaded_error", "Engine not initialized yet. Call init() before handling requests.");
    }
    if (!this.registry.isHealthy()) {
      throw new DockError(
        503,
        "overloaded_error",
        `Engine unhealthy: ${this.registry.snapshot().warnings.join("; ") || "required capabilities absent"}`,
      );
    }

    if (this.registry.getCapability("tool_isolation_hard").status !== "ok") {
      throw new DockError(
        501,
        "api_error",
        `Hard built-in tool isolation is unavailable (${this.registry.getCapability("tool_isolation_hard").detail}). Refusing to risk tool leak.`,
      );
    }
    if (this.registry.getCapability("skills_settings_isolation").status !== "ok") {
      throw new DockError(
        501,
        "api_error",
        `Skills/settings isolation is unavailable (${this.registry.getCapability("skills_settings_isolation").detail}). Refusing to risk persona/skill leak.`,
      );
    }

    let model = this.modelCatalog.validate(req.model);
    const stream = req.stream === true;
    if (stream && this.registry.getCapability("stream_partial_sse").status !== "ok") {
      throw new DockError(501, "api_error", "Streaming SSE capability is unavailable on this binary.");
    }

    const ignoredParams: string[] = [];
    const assistedParams: string[] = [];
    const perReqAllow = opts.allowIgnoredParamsHeader === true;

    // Auto-map inbound anthropic-beta: context-1m-* to <model>[1m] (1M subscription context window!)
    const betaRaw = typeof opts.anthropicBetaHeader === "string" ? opts.anthropicBetaHeader.trim() : "";
    let nonEnforcedBetaPresent = false;
    if (betaRaw.length > 0) {
      const betaParts = betaRaw.split(",").map((b) => b.trim()).filter(Boolean);
      const otherBetas: string[] = [];
      for (const b of betaParts) {
        if (/^context-1m\b/i.test(b)) {
          model = applyContext1mSuffix(model);
          assistedParams.push("context_1m");
        } else {
          otherBetas.push(b);
        }
      }
      nonEnforcedBetaPresent = otherBetas.length > 0;
    }

    // max_tokens
    if (req.max_tokens !== undefined && req.max_tokens !== null) {
      if (typeof req.max_tokens !== "number" || !Number.isInteger(req.max_tokens) || req.max_tokens <= 0) {
        throw new DockError(400, "invalid_request_error", "Field 'max_tokens' must be a positive integer when provided.");
      }
      ignoredParams.push("max_tokens");
    }

    // Fast mode (speed: "fast" / fast_mode / X-Layer-Fast-Mode)
    let fastMode = this.fastModeDefault || opts.fastModeHeader === true || req.fast_mode === true;
    let nonFastSpeedPresent = false;
    if (req.speed !== undefined && req.speed !== null) {
      if (req.speed === "fast") {
        fastMode = true;
      } else if (req.speed === "standard") {
        // default speed; no-op
      } else {
        nonFastSpeedPresent = true;
      }
    }

    // Sampling & extra non-CLI SDK fields
    const samplingFields: Array<{ name: string; present: boolean }> = [
      { name: "temperature", present: req.temperature !== undefined && req.temperature !== null },
      { name: "top_p", present: req.top_p !== undefined && req.top_p !== null },
      { name: "top_k", present: req.top_k !== undefined && req.top_k !== null },
      { name: "stop_sequences", present: req.stop_sequences !== undefined && req.stop_sequences !== null },
      { name: "anthropic-beta", present: nonEnforcedBetaPresent },
      { name: "service_tier", present: req.service_tier !== undefined && req.service_tier !== null },
      { name: "container", present: req.container !== undefined && req.container !== null },
      { name: "context_management", present: req.context_management !== undefined && req.context_management !== null },
      { name: "speed", present: nonFastSpeedPresent },
    ];

    for (const f of samplingFields) {
      if (!f.present) continue;
      if (this.isParamIgnoredAllowed(f.name, perReqAllow)) {
        ignoredParams.push(f.name);
      } else {
        throw new DockError(
          400,
          "invalid_request_error",
          `Parameter '${f.name}' cannot be enforced by the CLI backend in strict mode. Omit it or enable compat profile / allowIgnoredParams / X-Layer-Allow-Ignored-Params: true.`,
        );
      }
    }

    // Thinking control + thinking.effort extraction
    const thinkingCapOk = this.registry.getCapability("thinking_control").status === "ok";
    let thinkingSpec: { type: "enabled" | "adaptive" | "disabled"; budgetTokens?: number; display?: "summarized" | "omitted" } | undefined;
    let allowThinkingBlocks = false;
    let thinkingEffortCandidate: string | undefined;

    if (req.thinking !== undefined && req.thinking !== null) {
      if (!thinkingCapOk) {
        throw new DockError(501, "api_error", "Thinking control capability is unavailable on this binary.");
      }
      if (!req.thinking || typeof req.thinking !== "object" || Array.isArray(req.thinking)) {
        throw new DockError(400, "invalid_request_error", "Field 'thinking' must be an object.");
      }
      if (typeof req.thinking.effort === "string") {
        thinkingEffortCandidate = req.thinking.effort;
      }
      const tType = req.thinking.type;
      const rawDisplay = req.thinking.display;
      let display: "summarized" | "omitted" | undefined;
      if (rawDisplay !== undefined && rawDisplay !== null) {
        if (rawDisplay !== "summarized" && rawDisplay !== "omitted") {
          throw new DockError(400, "invalid_request_error", "Field 'thinking.display' must be 'summarized' or 'omitted'.");
        }
        display = rawDisplay;
      }

      if (tType === "disabled") {
        thinkingSpec = { type: "disabled" };
        allowThinkingBlocks = false;
      } else if (tType === "adaptive") {
        thinkingSpec = { type: "adaptive", display };
        allowThinkingBlocks = true;
      } else if (tType === "between_tools") {
        thinkingSpec = { type: "adaptive", display };
        allowThinkingBlocks = true;
        ignoredParams.push("thinking.between_tools");
      } else if (tType === "enabled") {
        const budget = req.thinking.budget_tokens;
        if (budget !== undefined && budget !== null) {
          if (typeof budget !== "number" || !Number.isInteger(budget) || budget <= 0) {
            throw new DockError(
              400,
              "invalid_request_error",
              "Field 'thinking.budget_tokens' must be a positive integer when thinking.type is 'enabled'.",
            );
          }
          thinkingSpec = { type: "enabled", budgetTokens: budget, display };
        } else {
          thinkingSpec = { type: "adaptive", display };
        }
        allowThinkingBlocks = true;
      } else if (this.isParamIgnoredAllowed("thinking", perReqAllow)) {
        thinkingSpec = { type: "adaptive", display };
        allowThinkingBlocks = true;
        ignoredParams.push(`thinking.${String(tType)}`);
      } else {
        throw new DockError(
          400,
          "invalid_request_error",
          `Invalid thinking.type '${String(tType)}'. Expected 'enabled', 'adaptive', 'between_tools', or 'disabled'.`,
        );
      }
    } else if (thinkingCapOk) {
      thinkingSpec = { type: "disabled" };
      allowThinkingBlocks = false;
    }

    // Tools: custom MCP tools + subscription web search/fetch + advisor_* server tool
    let tools: CallerToolDefinition[] = [];
    let wantWebSearch = this.enableWebToolsDefault || req.enable_web_tools === true;
    let wantWebFetch = this.enableWebToolsDefault || req.enable_web_tools === true;
    if (opts.webToolsHeader) {
      const wt = opts.webToolsHeader.toLowerCase();
      if (wt === "1" || wt === "true" || wt === "both" || wt === "all") {
        wantWebSearch = true;
        wantWebFetch = true;
      } else if (wt.includes("search")) {
        wantWebSearch = true;
      } else if (wt.includes("fetch")) {
        wantWebFetch = true;
      }
    }

    let advisorFromTools: string | undefined;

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

        if (tType && /^web_search(?:_|$)/i.test(tType)) {
          wantWebSearch = true;
          continue;
        }
        if (tType && /^web_fetch(?:_|$)/i.test(tType)) {
          wantWebFetch = true;
          continue;
        }
        if (tType && /^advisor(?:_|$)/i.test(tType)) {
          if (typeof t.model === "string" && t.model.trim().length > 0) {
            advisorFromTools = t.model.trim();
          }
          continue;
        }

        if (tType !== undefined && tType !== "custom") {
          throw new DockError(
            400,
            "invalid_request_error",
            `Unsupported server tool type '${tType}' at tools[${i}]. Supported server tools: web_search_*, web_fetch_*, advisor_*.`,
          );
        }
        if (typeof t.name !== "string" || t.name.trim().length === 0) {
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

    // Smart tool_choice enforcement
    let toolChoiceDirective: string | undefined;
    if (req.tool_choice !== undefined && req.tool_choice !== null) {
      if (!req.tool_choice || typeof req.tool_choice !== "object" || Array.isArray(req.tool_choice)) {
        throw new DockError(400, "invalid_request_error", "Field 'tool_choice' must be an object.");
      }
      const tcType = req.tool_choice.type;
      if (tcType === "none") {
        tools = [];
        wantWebSearch = false;
        wantWebFetch = false;
      } else if (tcType === "auto") {
        // enforced natively
      } else if (tcType === "tool") {
        if (!this.isParamIgnoredAllowed("tool_choice", perReqAllow)) {
          throw new DockError(
            400,
            "invalid_request_error",
            "tool_choice.type 'tool' requires compat profile or allowIgnoredParams opt-in (enforced via single-tool MCP filter + directive).",
          );
        }
        const targetName = typeof req.tool_choice.name === "string" ? req.tool_choice.name.trim() : "";
        const matched = tools.filter((t) => t.name === targetName);
        if (matched.length === 0) {
          throw new DockError(
            400,
            "invalid_request_error",
            `tool_choice requested tool '${targetName}', which is not present in tools[].`,
          );
        }
        tools = matched;
        toolChoiceDirective = `IMPORTANT: You MUST invoke the tool "${targetName}" in this turn with appropriate JSON arguments instead of replying with plain text.`;
        assistedParams.push("tool_choice");
        ignoredParams.push("tool_choice");
      } else if (tcType === "any") {
        if (!this.isParamIgnoredAllowed("tool_choice", perReqAllow)) {
          throw new DockError(
            400,
            "invalid_request_error",
            "tool_choice.type 'any' requires compat profile or allowIgnoredParams opt-in.",
          );
        }
        if (tools.length > 0) {
          toolChoiceDirective = `IMPORTANT: You MUST invoke at least one of the provided tools (${tools.map((t) => t.name).join(", ")}) in this turn.`;
          assistedParams.push("tool_choice");
        }
        ignoredParams.push("tool_choice");
      } else {
        throw new DockError(400, "invalid_request_error", `Invalid tool_choice.type '${String(tcType)}'.`);
      }
    }

    if (tools.length > 0) {
      if (this.registry.getCapability("mcp_tool_bridge").status !== "ok") {
        throw new DockError(501, "api_error", "MCP tool bridge capability is unavailable on this binary.");
      }
      if (this.registry.getCapability("stream_partial_sse").status !== "ok") {
        throw new DockError(501, "api_error", "Partial streaming capability is required for single-turn tool_use bridging.");
      }
    }

    const builtinWebTools: BuiltinWebToolsSpec | undefined =
      wantWebSearch || wantWebFetch ? { search: wantWebSearch, fetch: wantWebFetch } : undefined;

    // Effort & JSON Schema (output_config / reasoning_effort / response_format / X-Layer-Effort)
    let effortStr: string | undefined;
    if (opts.effortHeader) effortStr = opts.effortHeader.trim().toLowerCase();
    else if (typeof req.reasoning_effort === "string") effortStr = req.reasoning_effort.trim().toLowerCase();
    else if (thinkingEffortCandidate) effortStr = thinkingEffortCandidate.trim().toLowerCase();

    let jsonSchemaStr: string | undefined;
    let taskBudgetFromOutputCfg: number | undefined;

    if (req.output_config !== undefined && req.output_config !== null) {
      if (!req.output_config || typeof req.output_config !== "object" || Array.isArray(req.output_config)) {
        throw new DockError(400, "invalid_request_error", "Field 'output_config' must be an object.");
      }
      if (req.output_config.effort !== undefined && req.output_config.effort !== null) {
        effortStr = String(req.output_config.effort).trim().toLowerCase();
      }
      if (req.output_config.format !== undefined && req.output_config.format !== null) {
        const fmt = req.output_config.format;
        if (!fmt || typeof fmt !== "object" || Array.isArray(fmt)) {
          throw new DockError(400, "invalid_request_error", "Field 'output_config.format' must be an object.");
        }
        const fmtObj = fmt as Record<string, unknown>;
        if (fmtObj.type !== "json_schema" || !fmtObj.schema || typeof fmtObj.schema !== "object") {
          throw new DockError(
            400,
            "invalid_request_error",
            "Field 'output_config.format' must have type 'json_schema' with an object 'schema'.",
          );
        }
        jsonSchemaStr = JSON.stringify(fmtObj.schema);
      }
      if (req.output_config.task_budget !== undefined && req.output_config.task_budget !== null) {
        const tb = req.output_config.task_budget;
        if (typeof tb === "number") {
          taskBudgetFromOutputCfg = tb;
        } else if (tb && typeof tb === "object" && typeof (tb as Record<string, unknown>).total === "number") {
          taskBudgetFromOutputCfg = (tb as Record<string, unknown>).total as number;
        }
      }
    }

    // Hybrid SDK response_format compatibility ({ type: "json_schema", json_schema: { schema } })
    if (!jsonSchemaStr && req.response_format && typeof req.response_format === "object") {
      const rf = req.response_format;
      if (rf.type === "json_schema") {
        const inner = rf.json_schema && typeof rf.json_schema === "object" ? (rf.json_schema as Record<string, unknown>) : rf;
        const schema = inner.schema && typeof inner.schema === "object" ? inner.schema : null;
        if (schema) {
          jsonSchemaStr = JSON.stringify(schema);
        }
      }
    }

    let outputConfigSpec: { effort?: string; jsonSchema?: string } | undefined;
    if (effortStr !== undefined || jsonSchemaStr !== undefined) {
      if (this.registry.getCapability("output_config_control").status !== "ok") {
        throw new DockError(501, "api_error", "output_config capability is unavailable on this binary.");
      }
      outputConfigSpec = {};
      if (effortStr !== undefined) {
        if (!ALLOWED_EFFORT_LEVELS.has(effortStr)) {
          throw new DockError(
            400,
            "invalid_request_error",
            `Invalid effort level '${effortStr}'. Expected low|medium|high|xhigh|max.`,
          );
        }
        outputConfigSpec.effort = normalizeClaudeEffort(effortStr);
      }
      if (jsonSchemaStr !== undefined) {
        outputConfigSpec.jsonSchema = jsonSchemaStr;
      }
    }

    // Advisor, fallback_model, max_budget_usd, task_budget
    const advisorModel =
      opts.advisorModelHeader ??
      (typeof req.advisor === "string" ? req.advisor.trim() : undefined) ??
      advisorFromTools ??
      this.advisorModelDefault;

    const fallbackModel =
      opts.fallbackModelHeader ??
      (typeof req.fallback_model === "string" ? req.fallback_model.trim() : undefined) ??
      this.fallbackModelDefault;

    const rawBudgetUsd =
      opts.maxBudgetUsdHeader ??
      (typeof req.max_budget_usd === "number" ? req.max_budget_usd : undefined) ??
      this.maxBudgetUsdDefault;
    const maxBudgetUsd =
      typeof rawBudgetUsd === "number" && Number.isFinite(rawBudgetUsd) && rawBudgetUsd > 0 ? rawBudgetUsd : undefined;

    const rawTaskBudget =
      opts.taskBudgetTokensHeader ??
      taskBudgetFromOutputCfg ??
      (typeof req.task_budget === "number" ? req.task_budget : undefined) ??
      this.taskBudgetTokensDefault;
    const taskBudgetTokens =
      typeof rawTaskBudget === "number" && Number.isInteger(rawTaskBudget) && rawTaskBudget > 0
        ? rawTaskBudget
        : undefined;

    return {
      model,
      fallbackModel,
      advisorModel,
      fastMode,
      maxBudgetUsd,
      taskBudgetTokens,
      builtinWebTools,
      stream,
      ignoredParams,
      assistedParams,
      tools,
      toolChoiceDirective,
      thinkingSpec,
      allowThinkingBlocks,
      outputConfigSpec,
    };
  }

  private buildBaseResponseHeaders(
    ignoredParams: readonly string[],
    assistedParams: readonly string[],
    filteredThinking: boolean,
  ): Record<string, string> {
    const headers: Record<string, string> = {};
    if (ignoredParams.length > 0) {
      const joined = [...new Set(ignoredParams)].join(",");
      headers["X-CliDock-Ignored-Params"] = joined;
      headers["X-Layer-Ignored-Params"] = joined;
    }
    if (assistedParams.length > 0) {
      const joined = [...new Set(assistedParams)].join(",");
      headers["X-CliDock-Assisted-Params"] = joined;
      headers["X-Layer-Assisted-Params"] = joined;
    }
    if (filteredThinking) {
      headers["X-CliDock-Filtered-Blocks"] = "thinking";
      headers["X-Layer-Filtered-Blocks"] = "thinking";
    }
    const versionWarn = this.registry.getVersionWarningHeader();
    if (versionWarn) {
      headers["X-CliDock-Version-Warning"] = versionWarn;
      headers["X-Layer-Version-Warning"] = versionWarn;
    }
    if (this.latestQuota?.fiveHour && this.latestQuota.fiveHour.utilization !== null) {
      const q5 = `utilization=${this.latestQuota.fiveHour.utilization};resets_at=${this.latestQuota.fiveHour.resetsAt ?? ""}`;
      headers["X-CliDock-Quota-5h"] = q5;
      headers["X-Layer-Quota-5h"] = q5;
    }
    if (this.latestQuota?.sevenDay && this.latestQuota.sevenDay.utilization !== null) {
      const q7 = `utilization=${this.latestQuota.sevenDay.utilization};resets_at=${this.latestQuota.sevenDay.resetsAt ?? ""}`;
      headers["X-CliDock-Quota-7d"] = q7;
      headers["X-Layer-Quota-7d"] = q7;
    }
    return headers;
  }

  public async createMessageStream(
    req: MessagesCreateRequest,
    opts: RequestExecutionOptions = {},
  ): Promise<MessagesStreamResult> {
    const requestId = `req_dock_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const startedAt = Date.now();
    const compiled = this.validateAndCompileRequest(req, opts);

    if (this.hooks?.onRequest) {
      await this.hooks.onRequest({ requestId, model: compiled.model, stream: compiled.stream });
    }

    const metadataUserId =
      req.metadata && typeof req.metadata === "object" && typeof req.metadata.user_id === "string"
        ? req.metadata.user_id
        : undefined;

    const sessionRes = this.sessionStore.resolve({
      messages: Array.isArray(req.messages) ? req.messages : [],
      sessionKeyHeader: opts.sessionKeyHeader,
      metadataUserId,
    });

    const cleanupPaths: string[] = [];
    let mcpSession: McpBridgeSession | null = null;
    let warmLease: { release: () => void } | null = null;
    let warmWorker: PersistentClaudeWorker | null = null;
    let warmSessionHit = false;
    let warmConfigHash = "";
    let validatedWarmMessages: ReturnType<typeof validateMessages>["messages"] = [];
    let warmWorkerOwnsResources = false;
    let normalizedSchemaCount = 0;

    try {
      const env = buildChildEnv({
        configDir: this.configDir,
        tmpDir: this.tmpDir,
        baseEnv: this.baseEnv,
        customHeaders: opts.customHeaders,
      });

      const normTools = compiled.tools.length > 0 ? normalizeCallerTools(compiled.tools) : null;
      const effectiveTools = normTools ? normTools.tools : compiled.tools;
      normalizedSchemaCount = normTools ? normTools.modifiedCount : 0;

      const canUseWarmPool =
        this.claudeWarmPoolEnabled &&
        this.warmPool !== null &&
        sessionRes.mode === "stateless" &&
        !compiled.builtinWebTools;

      const sysCapOk = this.registry.getCapability("system_prompt_replace").status === "ok";
      let proc: RunningProcess;
      let assistantPrefillPrefix: string | undefined;

      if (canUseWarmPool) {
        const validated = validateMessages(req.messages, {
          allowMultimodal: this.allowMultimodalVal,
          allowAssistantPrefill: this.allowAssistantPrefillVal,
        });
        validatedWarmMessages = validated.messages;
        if (!validated.assistantPrefillPrefix) {
          warmConfigHash = computeCanonicalHash({
            model: compiled.model,
            fallbackModel: compiled.fallbackModel,
            advisorModel: compiled.advisorModel,
            system: req.system ?? "",
            toolChoiceDirective: compiled.toolChoiceDirective ?? "",
            tools: effectiveTools,
            thinkingSpec: compiled.thinkingSpec,
            outputConfigSpec: compiled.outputConfigSpec,
            fastMode: compiled.fastMode,
            customHeaders: opts.customHeaders ?? {},
          });

          warmLease = await this.warmGate.acquire(opts.signal);
          const warmHit = this.warmPool!.checkoutMatchingPrefix({
            configHash: warmConfigHash,
            incomingMessages: validated.messages,
            allowToolResultDelta: true,
          });

          if (warmHit) {
            warmSessionHit = true;
            warmWorker = warmHit.worker;
            warmWorkerOwnsResources = true;
            const deltaMapped = mapRequestToPrompt({
              system: req.system,
              systemSuffixDirective: compiled.toolChoiceDirective,
              messages: warmHit.deltaMessages.map((m) => ({ role: m.role, content: m.blocks })),
              tmpDir: this.tmpDir,
              mode: "delta",
              allowSystemPromptFile: false,
              allowMultimodal: this.allowMultimodalVal,
              allowAssistantPrefill: false,
            });
            cleanupPaths.push(...deltaMapped.cleanupPaths);
            this.events.emitEvent("request_start", {
              requestId,
              model: compiled.model,
              stream: compiled.stream,
              toolCount: effectiveTools.length,
              webTools: false,
              sessionMode: "warm_pool_hit",
            });
            this.logger.info("request_start", {
              requestId,
              model: compiled.model,
              stream: compiled.stream,
              toolCount: effectiveTools.length,
              sessionCache: "hit",
            });
            proc = warmWorker.runTurn(deltaMapped.stdinNdjsonLine, {
              timeoutMs: this.requestTimeoutMs,
              signal: opts.signal,
            });
          } else {
            const mapped = mapRequestToPrompt({
              system: req.system,
              systemSuffixDirective: compiled.toolChoiceDirective,
              messages: req.messages,
              tmpDir: this.tmpDir,
              mode: sessionRes.promptMode,
              allowSystemPromptFile: sysCapOk,
              allowMultimodal: this.allowMultimodalVal,
              allowAssistantPrefill: this.allowAssistantPrefillVal,
            });
            cleanupPaths.push(...mapped.cleanupPaths);
            if (effectiveTools.length > 0) {
              if (this.mcpTransport === "http") {
                mcpSession = await this.mcpBroker.registerTools(effectiveTools);
              } else {
                mcpSession = createMcpBridgeConfig(effectiveTools, this.tmpDir);
              }
              cleanupPaths.push(...mcpSession.cleanupPaths);
            }
            const args = compileInvocationArgs({
              model: compiled.model,
              fallbackModel: compiled.fallbackModel,
              advisorModel: compiled.advisorModel,
              fastMode: compiled.fastMode,
              maxBudgetUsd: compiled.maxBudgetUsd,
              taskBudgetTokens: compiled.taskBudgetTokens,
              builtinWebTools: compiled.builtinWebTools,
              systemPrompt: mapped.systemPrompt,
              systemPromptFile: mapped.systemPromptFile,
              systemPromptSnapshotOff: true,
              sessionMode: sessionRes.mode,
              sessionId: sessionRes.sessionId,
              resumeSessionId: sessionRes.resumeSessionId,
              resumeSessionAt: sessionRes.resumeSessionAt,
              mcpConfigPath: mcpSession?.configPath,
              maxTurns: 1,
              thinking: compiled.thinkingSpec,
              outputConfig: compiled.outputConfigSpec,
              includePartialMessages: this.registry.getCapability("stream_partial_sse").status === "ok",
            });
            this.events.emitEvent("request_start", {
              requestId,
              model: compiled.model,
              stream: compiled.stream,
              toolCount: effectiveTools.length,
              webTools: false,
              sessionMode: "warm_pool_miss",
            });
            this.logger.info("request_start", {
              requestId,
              model: compiled.model,
              stream: compiled.stream,
              toolCount: effectiveTools.length,
              sessionCache: "miss",
            });
            const ownedMcp = mcpSession;
            warmWorker = this.warmPool!.spawnWorker({
              binaryPath: this.binaryPath,
              args,
              cwd: this.workdir,
              env,
              cleanupPaths: [...cleanupPaths],
              aliasMap: ownedMcp?.aliasMap,
              onDisposeExtra: ownedMcp ? () => ownedMcp.cleanup() : undefined,
            });
            warmWorkerOwnsResources = true;
            proc = warmWorker.runTurn(mapped.stdinNdjsonLine, {
              timeoutMs: this.requestTimeoutMs,
              signal: opts.signal,
            });
          }
        } else {
          // Assistant prefill falls back cleanly to standard single-turn spawn
          const mapped = mapRequestToPrompt({
            system: req.system,
            systemSuffixDirective: compiled.toolChoiceDirective,
            messages: req.messages,
            tmpDir: this.tmpDir,
            mode: sessionRes.promptMode,
            allowSystemPromptFile: sysCapOk,
            allowMultimodal: this.allowMultimodalVal,
            allowAssistantPrefill: this.allowAssistantPrefillVal,
          });
          cleanupPaths.push(...mapped.cleanupPaths);
          assistantPrefillPrefix = mapped.assistantPrefillPrefix;
          if (mapped.assistantPrefillPrefix) compiled.assistedParams.push("assistant_prefill");
          if (effectiveTools.length > 0) {
            mcpSession =
              this.mcpTransport === "http"
                ? await this.mcpBroker.registerTools(effectiveTools)
                : createMcpBridgeConfig(effectiveTools, this.tmpDir);
            cleanupPaths.push(...mcpSession.cleanupPaths);
          }
          const args = compileInvocationArgs({
            model: compiled.model,
            fallbackModel: compiled.fallbackModel,
            advisorModel: compiled.advisorModel,
            fastMode: compiled.fastMode,
            maxBudgetUsd: compiled.maxBudgetUsd,
            taskBudgetTokens: compiled.taskBudgetTokens,
            builtinWebTools: compiled.builtinWebTools,
            systemPrompt: mapped.systemPrompt,
            systemPromptFile: mapped.systemPromptFile,
            systemPromptSnapshotOff: true,
            sessionMode: sessionRes.mode,
            sessionId: sessionRes.sessionId,
            resumeSessionId: sessionRes.resumeSessionId,
            resumeSessionAt: sessionRes.resumeSessionAt,
            mcpConfigPath: mcpSession?.configPath,
            maxTurns: 1,
            thinking: compiled.thinkingSpec,
            outputConfig: compiled.outputConfigSpec,
            includePartialMessages: this.registry.getCapability("stream_partial_sse").status === "ok",
          });
          proc = await this.runner.spawnProcess({
            binaryPath: this.binaryPath,
            args,
            cwd: this.workdir,
            env,
            stdinPayload: mapped.stdinNdjsonLine,
            timeoutMs: this.requestTimeoutMs,
            signal: opts.signal,
            cleanupPaths,
          });
          if (mcpSession) {
            const s = mcpSession;
            void proc.exitPromise.finally(() => s.cleanup());
          }
        }
      } else {
        const mapped = mapRequestToPrompt({
          system: req.system,
          systemSuffixDirective: compiled.toolChoiceDirective,
          messages: req.messages,
          tmpDir: this.tmpDir,
          mode: sessionRes.promptMode,
          allowSystemPromptFile: sysCapOk,
          allowMultimodal: this.allowMultimodalVal,
          allowAssistantPrefill: this.allowAssistantPrefillVal,
        });
        cleanupPaths.push(...mapped.cleanupPaths);
        assistantPrefillPrefix = mapped.assistantPrefillPrefix;
        if (mapped.assistantPrefillPrefix) {
          compiled.assistedParams.push("assistant_prefill");
        }

        if (effectiveTools.length > 0) {
          if (this.mcpTransport === "http") {
            mcpSession = await this.mcpBroker.registerTools(effectiveTools);
          } else {
            mcpSession = createMcpBridgeConfig(effectiveTools, this.tmpDir);
          }
          cleanupPaths.push(...mcpSession.cleanupPaths);
        }

        const maxTurns = compiled.builtinWebTools ? 6 : 1;

        const args = compileInvocationArgs({
          model: compiled.model,
          fallbackModel: compiled.fallbackModel,
          advisorModel: compiled.advisorModel,
          fastMode: compiled.fastMode,
          maxBudgetUsd: compiled.maxBudgetUsd,
          taskBudgetTokens: compiled.taskBudgetTokens,
          builtinWebTools: compiled.builtinWebTools,
          systemPrompt: mapped.systemPrompt,
          systemPromptFile: mapped.systemPromptFile,
          systemPromptSnapshotOff: true,
          sessionMode: sessionRes.mode,
          sessionId: sessionRes.sessionId,
          resumeSessionId: sessionRes.resumeSessionId,
          resumeSessionAt: sessionRes.resumeSessionAt,
          mcpConfigPath: mcpSession?.configPath,
          maxTurns,
          thinking: compiled.thinkingSpec,
          outputConfig: compiled.outputConfigSpec,
          includePartialMessages: this.registry.getCapability("stream_partial_sse").status === "ok",
        });

        this.events.emitEvent("request_start", {
          requestId,
          model: compiled.model,
          stream: compiled.stream,
          toolCount: effectiveTools.length,
          webTools: Boolean(compiled.builtinWebTools),
          sessionMode: sessionRes.mode,
        });
        this.logger.info("request_start", {
          requestId,
          model: compiled.model,
          stream: compiled.stream,
          toolCount: effectiveTools.length,
          webTools: Boolean(compiled.builtinWebTools),
          sessionMode: sessionRes.mode,
        });

        proc = await this.runner.spawnProcess({
          binaryPath: this.binaryPath,
          args,
          cwd: this.workdir,
          env,
          stdinPayload: mapped.stdinNdjsonLine,
          timeoutMs: this.requestTimeoutMs,
          signal: opts.signal,
          cleanupPaths,
        });

        // Ensure in-memory MCP token is cleaned up when process exits
        if (mcpSession) {
          const s = mcpSession;
          void proc.exitPromise.finally(() => s.cleanup());
        }
      }

      const translation = translateCliStream({
        stdout: proc.child.stdout,
        stderr: proc.child.stderr,
        exitPromise: proc.exitPromise,
        requestedModel: compiled.model,
        allowThinkingBlocks: compiled.allowThinkingBlocks,
        aliasMap: mcpSession?.aliasMap ?? warmWorker?.aliasMap,
        builtinWebTools: compiled.builtinWebTools,
        assistantPrefillPrefix,
        pingIntervalMs: this.ssePingIntervalMs,
        onHaltToolUse: () => proc.terminate("tool_use_message_stop"),
        onRuntimeDrift: (capability: CapabilityName, reason: string) => {
          this.registry.recordRuntimeDrift(capability, "degraded", reason);
          this.logger.error("runtime_drift", { capability, reason, requestId });
          this.events.emitEvent("runtime_drift", { capability, reason, requestId });
          this.emitHealthIfChanged(this.registry.snapshot());
        },
        onRateLimitEvent: (info) => {
          this.latestQuota = parseQuotaSnapshot(info, this.latestQuota?.subscriptionType);
          this.events.emitEvent("rate_limit", { requestId, info, quota: this.latestQuota });
        },
      });

      const iter = translation.events;
      let firstResult: IteratorResult<AnthropicSseEvent, void>;
      try {
        firstResult = await iter.next();
      } catch (err) {
        proc.terminate("priming_error");
        if (warmWorker && this.warmPool) {
          this.warmPool.releaseAndDispose(warmWorker);
          warmWorker = null;
        }
        warmLease?.release();
        warmLease = null;
        sessionRes.release();
        const norm = normalizeDockError(err);
        if (this.hooks?.onError) {
          await this.hooks.onError({ requestId, error: norm });
        }
        this.events.emitEvent("request_complete", {
          requestId,
          ok: false,
          statusCode: norm.statusCode,
          durationMs: Date.now() - startedAt,
        });
        throw norm;
      }

      const headers: Record<string, string> = {
        ...this.buildBaseResponseHeaders(
          compiled.ignoredParams,
          compiled.assistedParams,
          translation.getMetadata().filteredThinking,
        ),
        ...(warmWorker ? { "X-CliDock-Session": warmSessionHit ? "hit" : "miss" } : {}),
        ...(normalizedSchemaCount > 0 ? { "X-CliDock-Normalized-Schemas": String(normalizedSchemaCount) } : {}),
      };

      const engineSelf = this;
      const activeWarmWorker = warmWorker;
      const activeWarmLease = warmLease;
      async function* wrappedStream(): AsyncGenerator<AnthropicSseEvent, void, void> {
        let completedOk = false;
        let streamedAssistantText = "";
        const captureText = (ev: AnthropicSseEvent): void => {
          if (ev.event === "content_block_delta") {
            const delta = ev.data.delta as Record<string, unknown> | undefined;
            if (delta?.type === "text_delta" && typeof delta.text === "string") {
              streamedAssistantText += delta.text;
            }
          }
        };
        try {
          if (!firstResult.done) {
            captureText(firstResult.value);
            yield firstResult.value;
          }
          while (true) {
            const next = await iter.next();
            if (next.done) break;
            captureText(next.value);
            yield next.value;
          }
          completedOk = true;
          sessionRes.commitTurn(translation.getMetadata().assistantUuid ?? undefined);
        } catch (err) {
          proc.terminate("stream_error");
          const norm = normalizeDockError(err);
          if (engineSelf.hooks?.onError) {
            await engineSelf.hooks.onError({ requestId, error: norm });
          }
          throw norm;
        } finally {
          if (!completedOk) {
            proc.terminate("stream_closed");
          }
          try {
            await iter.return();
          } catch {
            // ignore iterator close error
          }
          const meta = translation.getMetadata();
          if (activeWarmWorker && engineSelf.warmPool) {
            if (completedOk && meta.stopReason === "end_turn" && activeWarmWorker.isReusable()) {
              engineSelf.warmPool.checkin({
                worker: activeWarmWorker,
                configHash: warmConfigHash,
                requestMessages: validatedWarmMessages,
                assistantText: streamedAssistantText,
              });
            } else {
              engineSelf.warmPool.releaseAndDispose(activeWarmWorker);
            }
          }
          activeWarmLease?.release();
          sessionRes.release();
          const durationMs = Date.now() - startedAt;
          if (completedOk && engineSelf.hooks?.onResponse) {
            await engineSelf.hooks.onResponse({
              requestId,
              model: meta.resolvedModel,
              stopReason: meta.stopReason,
              durationMs,
            });
          }
          engineSelf.events.emitEvent("request_complete", {
            requestId,
            ok: completedOk,
            model: meta.resolvedModel,
            stopReason: meta.stopReason,
            durationMs,
          });
          engineSelf.logger.info("request_complete", {
            requestId,
            ok: completedOk,
            model: meta.resolvedModel,
            stopReason: meta.stopReason,
            durationMs,
          });
        }
      }

      return {
        stream: wrappedStream(),
        headers,
        requestId,
      };
    } catch (err) {
      if (warmWorker && this.warmPool) {
        this.warmPool.releaseAndDispose(warmWorker);
      }
      warmLease?.release();
      sessionRes.release();
      if (!warmWorkerOwnsResources && mcpSession) mcpSession.cleanup();
      throw normalizeDockError(err);
    }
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
    if (this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = null;
    }
    if (this.gcTimer) {
      clearInterval(this.gcTimer);
      this.gcTimer = null;
    }
    this.warmGate.rejectQueued("Claude engine closing");
    if (this.warmPool) {
      await this.warmPool.close(3000);
    }
    await this.runner.drainAll(3000);
    await this.mcpBroker.close();
  }
}
