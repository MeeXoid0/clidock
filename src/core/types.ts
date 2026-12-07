import type { AuthLoginHandle, AuthLoginOptions, AuthLogoutResult, AuthStatusResult } from "../auth_controller.ts";
import type {
  CountTokensResult,
  DockEventBus,
  DockHooks,
  DockLogger,
  DockProfile,
  HealthPayload,
  MessagesCreateRequest,
  MessagesJsonResult,
  MessagesStreamResult,
  QuotaSnapshot,
  RequestExecutionOptions,
  RuntimeConfigUpdate,
} from "../engine.ts";
import type { ModelDefinition } from "../model_catalog.ts";
import type { ProbeSnapshot } from "../version_adapter.ts";
import type { TelemetryStore } from "./telemetry.ts";

export type ProviderId = "claude" | "codex" | "agy";
export type DockTargetId = ProviderId | "gateway";

export interface HttpListenInfo {
  host: string;
  port: number;
  url: string;
}

export interface DualModelListResponse {
  object: "list";
  data: ModelDefinition[];
  has_more: boolean;
  first_id: string | null;
  last_id: string | null;
}

export interface CliDockServerEngine {
  readonly provider: DockTargetId;
  readonly profile: DockProfile;
  readonly host: string;
  readonly port: number;
  readonly apiKey: string | undefined;
  readonly corsOrigins: readonly string[];
  readonly allowDesktopOrigins: boolean;
  readonly maxBodyBytes: number;
  readonly ssePingIntervalMs: number;
  readonly enableControlApi: boolean;
  readonly events: DockEventBus;
  readonly telemetry: TelemetryStore;

  init: () => Promise<ProbeSnapshot>;
  refreshProbes: () => Promise<ProbeSnapshot>;
  updateConfig: (update: RuntimeConfigUpdate) => void;
  isHealthy: () => boolean;
  health: () => HealthPayload | Record<string, unknown>;
  quota: () => QuotaSnapshot | null;
  refreshQuota?: () => Promise<QuotaSnapshot | null>;
  allQuotas?: (refresh?: boolean) => Promise<Record<string, QuotaSnapshot | null>>;
  allAuthStatuses?: () => Promise<Record<string, AuthStatusResult>>;
  logHttpError: (info: Record<string, unknown>) => void;

  listModels: () => DualModelListResponse;
  getModel: (id: string) => ModelDefinition | null;
  countTokens: (req: Partial<MessagesCreateRequest>) => CountTokensResult;

  authStatus: () => Promise<AuthStatusResult>;
  startAuthLogin: (options?: AuthLoginOptions) => AuthLoginHandle;
  authLogout: () => Promise<AuthLogoutResult>;

  createMessageStream: (req: MessagesCreateRequest, opts?: RequestExecutionOptions) => Promise<MessagesStreamResult>;
  createMessage: (req: MessagesCreateRequest, opts?: RequestExecutionOptions) => Promise<MessagesJsonResult>;
  close: () => Promise<void>;
}

export interface CliDockConfig {
  provider?: ProviderId;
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
  codexTransport?: "app-server" | "exec";
  agyTransport?: "acp" | "print";
  agyAccount?: string;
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

export interface CliDock {
  readonly provider: DockTargetId;
  readonly events: DockEventBus;
  readonly telemetry: TelemetryStore;
  readonly engine: CliDockServerEngine;
  init: () => Promise<ProbeSnapshot>;
  refreshProbes: () => Promise<ProbeSnapshot>;
  updateConfig: (update: RuntimeConfigUpdate) => void;
  quota: () => QuotaSnapshot | null;
  refreshQuota: () => Promise<QuotaSnapshot | null>;
  health: () => HealthPayload | Record<string, unknown>;
  listen: () => Promise<HttpListenInfo>;
  close: () => Promise<void>;
  readonly auth: {
    status: () => Promise<AuthStatusResult>;
    startLogin: (options?: AuthLoginOptions) => AuthLoginHandle;
    logout: () => Promise<AuthLogoutResult>;
  };
  readonly models: {
    list: () => DualModelListResponse;
    get: (id: string) => ModelDefinition | null;
  };
  readonly messages: {
    create: (
      req: MessagesCreateRequest,
      opts?: RequestExecutionOptions,
    ) => Promise<MessagesJsonResult | MessagesStreamResult>;
    createJson: (req: MessagesCreateRequest, opts?: RequestExecutionOptions) => Promise<MessagesJsonResult>;
    createStream: (req: MessagesCreateRequest, opts?: RequestExecutionOptions) => Promise<MessagesStreamResult>;
    countTokens: (req: Partial<MessagesCreateRequest>) => CountTokensResult;
  };
}
