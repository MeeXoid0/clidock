import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chmodIfPosix } from "./platform.ts";
import type { DockProfile } from "../engine.ts";
import type { ProviderId } from "./types.ts";

export interface ClaudeWarmPoolFileConfig {
  enabled?: boolean;
  maxWorkers?: number;
  ttlSec?: number;
}

export interface FailoverFileConfig {
  enabled?: boolean;
  /** Declarative chains, e.g. ["claude/claude-opus-5-5 -> codex/gpt-6.2-sol -> agy/gemini-4-carbon"] */
  chains?: string[];
  /** Consecutive transient/429 failures before opening a provider's circuit breaker (default: 2). */
  circuitBreakerThreshold?: number;
  /** Cooldown seconds before half-opening a tripped circuit breaker (default: 60). */
  circuitBreakerCooldownSec?: number;
  /** Skip primary preemptively when cached quota utilization >= threshold (default: 0.99). */
  quotaExhaustedThreshold?: number;
}

export interface CliDockFileConfig {
  profile?: DockProfile;
  providers?: ProviderId[];
  host?: string;
  enableGateway?: boolean;
  gatewayPort?: number;
  ports?: Partial<Record<ProviderId, number>>;
  apiKey?: string;
  corsOrigins?: string[];
  allowDesktopOrigins?: boolean;
  enableControlApi?: boolean;
  maxConcurrent?: number;
  maxQueueSize?: number;
  queueTimeoutMs?: number;
  minRequestGapMs?: number;
  maxBodyBytes?: number;
  requestTimeoutMs?: number;
  ssePingIntervalMs?: number;
  sessionMode?: "stateless" | "stateful";
  mcpTransport?: "http" | "stdio";
  enableWebTools?: boolean;
  fastMode?: boolean;
  allowMultimodal?: boolean;
  allowAssistantPrefill?: boolean;
  allowUnlistedModels?: boolean;
  approxCountTokens?: boolean;
  allowIgnoredParams?: string | string[];
  claudeWarmPool?: boolean | ClaudeWarmPoolFileConfig;
  failover?: FailoverFileConfig;
  /** Virtual & custom model alias mappings, e.g. { "gpt-4o": "codex/gpt-6.2-sol" } */
  modelAliases?: Record<string, string>;
  /** Expose built-in virtual tier aliases (`clidock/fast`, `clidock/smart`, `clidock/reasoning`). Default: true. */
  enableDefaultAliases?: boolean;
}

export interface LoadedConfigResult {
  exists: boolean;
  path: string;
  config: CliDockFileConfig;
  error?: string;
}

export function resolveConfigFilePath(opts?: {
  explicitPath?: string;
  clidockHome?: string;
}): string {
  if (opts?.explicitPath && opts.explicitPath.trim()) {
    return path.resolve(opts.explicitPath.trim());
  }
  const baseHome = opts?.clidockHome ? path.resolve(opts.clidockHome) : path.join(os.homedir(), ".clidock");
  return path.join(baseHome, "config.json");
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function validateProviders(raw: unknown): ProviderId[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ProviderId[] = [];
  for (const item of raw) {
    if (item === "claude" || item === "codex" || item === "agy") {
      if (!out.includes(item)) out.push(item);
    }
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeConfigObject(raw: Record<string, unknown>): CliDockFileConfig {
  const cfg: CliDockFileConfig = {};

  if (raw.profile === "compat" || raw.profile === "strict") cfg.profile = raw.profile;
  const provs = validateProviders(raw.providers);
  if (provs) cfg.providers = provs;
  if (typeof raw.host === "string" && raw.host.trim()) cfg.host = raw.host.trim();
  if (typeof raw.enableGateway === "boolean") cfg.enableGateway = raw.enableGateway;
  if (typeof raw.gatewayPort === "number" && Number.isInteger(raw.gatewayPort) && raw.gatewayPort > 0) {
    cfg.gatewayPort = raw.gatewayPort;
  }

  if (isPlainRecord(raw.ports)) {
    const ports: Partial<Record<ProviderId, number>> = {};
    for (const p of ["claude", "codex", "agy"] as const) {
      const val = raw.ports[p];
      if (typeof val === "number" && Number.isInteger(val) && val > 0 && val <= 65535) {
        ports[p] = val;
      }
    }
    if (Object.keys(ports).length > 0) cfg.ports = ports;
  }

  if (typeof raw.apiKey === "string" && raw.apiKey.trim()) cfg.apiKey = raw.apiKey.trim();
  if (Array.isArray(raw.corsOrigins)) {
    cfg.corsOrigins = raw.corsOrigins.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  }
  if (typeof raw.allowDesktopOrigins === "boolean") cfg.allowDesktopOrigins = raw.allowDesktopOrigins;
  if (typeof raw.enableControlApi === "boolean") cfg.enableControlApi = raw.enableControlApi;

  const numKeys = [
    "maxConcurrent",
    "maxQueueSize",
    "queueTimeoutMs",
    "minRequestGapMs",
    "maxBodyBytes",
    "requestTimeoutMs",
    "ssePingIntervalMs",
  ] as const;
  for (const k of numKeys) {
    const v = raw[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      cfg[k] = Math.floor(v);
    }
  }

  if (raw.sessionMode === "stateless" || raw.sessionMode === "stateful") cfg.sessionMode = raw.sessionMode;
  if (raw.mcpTransport === "http" || raw.mcpTransport === "stdio") cfg.mcpTransport = raw.mcpTransport;

  const boolKeys = [
    "enableWebTools",
    "fastMode",
    "allowMultimodal",
    "allowAssistantPrefill",
    "allowUnlistedModels",
    "approxCountTokens",
    "enableDefaultAliases",
  ] as const;
  for (const k of boolKeys) {
    if (typeof raw[k] === "boolean") cfg[k] = raw[k];
  }

  if (typeof raw.allowIgnoredParams === "string") {
    cfg.allowIgnoredParams = raw.allowIgnoredParams;
  } else if (Array.isArray(raw.allowIgnoredParams)) {
    cfg.allowIgnoredParams = raw.allowIgnoredParams.filter((x): x is string => typeof x === "string");
  }

  if (typeof raw.claudeWarmPool === "boolean") {
    cfg.claudeWarmPool = raw.claudeWarmPool;
  } else if (isPlainRecord(raw.claudeWarmPool)) {
    const wp: ClaudeWarmPoolFileConfig = {};
    if (typeof raw.claudeWarmPool.enabled === "boolean") wp.enabled = raw.claudeWarmPool.enabled;
    if (typeof raw.claudeWarmPool.maxWorkers === "number" && raw.claudeWarmPool.maxWorkers > 0) {
      wp.maxWorkers = Math.floor(raw.claudeWarmPool.maxWorkers);
    }
    if (typeof raw.claudeWarmPool.ttlSec === "number" && raw.claudeWarmPool.ttlSec >= 5) {
      wp.ttlSec = Math.floor(raw.claudeWarmPool.ttlSec);
    }
    cfg.claudeWarmPool = wp;
  }

  if (isPlainRecord(raw.failover)) {
    const fo: FailoverFileConfig = {};
    if (typeof raw.failover.enabled === "boolean") fo.enabled = raw.failover.enabled;
    if (Array.isArray(raw.failover.chains)) {
      fo.chains = raw.failover.chains
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .map((x) => x.trim());
    }
    if (typeof raw.failover.circuitBreakerThreshold === "number" && raw.failover.circuitBreakerThreshold >= 1) {
      fo.circuitBreakerThreshold = Math.floor(raw.failover.circuitBreakerThreshold);
    }
    if (typeof raw.failover.circuitBreakerCooldownSec === "number" && raw.failover.circuitBreakerCooldownSec >= 5) {
      fo.circuitBreakerCooldownSec = Math.floor(raw.failover.circuitBreakerCooldownSec);
    }
    if (
      typeof raw.failover.quotaExhaustedThreshold === "number" &&
      raw.failover.quotaExhaustedThreshold > 0 &&
      raw.failover.quotaExhaustedThreshold <= 1
    ) {
      fo.quotaExhaustedThreshold = raw.failover.quotaExhaustedThreshold;
    }
    cfg.failover = fo;
  }

  if (isPlainRecord(raw.modelAliases)) {
    const aliases: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.modelAliases)) {
      if (typeof v === "string" && k.trim() && v.trim()) {
        aliases[k.trim()] = v.trim();
      }
    }
    if (Object.keys(aliases).length > 0) {
      cfg.modelAliases = aliases;
    }
  }

  return cfg;
}

export function loadConfigFile(configPath: string): LoadedConfigResult {
  const resolved = path.resolve(configPath);
  if (!fs.existsSync(resolved)) {
    return { exists: false, path: resolved, config: {} };
  }
  try {
    const text = fs.readFileSync(resolved, "utf8");
    const parsed: unknown = JSON.parse(text);
    if (!isPlainRecord(parsed)) {
      return {
        exists: true,
        path: resolved,
        config: {},
        error: `Config file ${resolved} must contain a top-level JSON object.`,
      };
    }
    return {
      exists: true,
      path: resolved,
      config: sanitizeConfigObject(parsed),
    };
  } catch (err) {
    return {
      exists: true,
      path: resolved,
      config: {},
      error: `Failed to parse config file ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function createStarterConfig(): CliDockFileConfig {
  return {
    profile: "compat",
    host: "127.0.0.1",
    gatewayPort: 4140,
    ports: {
      claude: 4141,
      codex: 4142,
      agy: 4143,
    },
    maxConcurrent: 2,
    claudeWarmPool: {
      enabled: false,
      maxWorkers: 4,
      ttlSec: 300,
    },
    enableDefaultAliases: true,
    modelAliases: {
      "gpt-4o": "codex/gpt-6.2-sol",
      "claude-3-5-sonnet": "claude/claude-sonnet-4-6",
    },
    failover: {
      enabled: false,
      chains: ["claude/claude-opus-5-5 -> codex/gpt-6.2-sol -> agy/gemini-4-carbon"],
      circuitBreakerThreshold: 2,
      circuitBreakerCooldownSec: 60,
      quotaExhaustedThreshold: 0.99,
    },
  };
}

export function writeStarterConfigFile(configPath: string, overwrite: boolean = false): { created: boolean; path: string } {
  const resolved = path.resolve(configPath);
  if (fs.existsSync(resolved) && !overwrite) {
    return { created: false, path: resolved };
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  chmodIfPosix(path.dirname(resolved), 0o700);
  fs.writeFileSync(resolved, `${JSON.stringify(createStarterConfig(), null, 2)}\n`, { mode: 0o600 });
  chmodIfPosix(resolved, 0o600);
  return { created: true, path: resolved };
}
