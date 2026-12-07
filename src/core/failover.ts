import type { QuotaSnapshot } from "../engine.ts";
import { hasExpiredQuotaCooldown } from "./auth_expiry.ts";
import type { ProviderId } from "./types.ts";

export interface FailoverTarget {
  provider: ProviderId;
  /** Target model name (without `<provider>/` prefix), or `*` for provider-level matching. */
  model: string;
}

export interface FailoverChain {
  raw: string;
  entries: FailoverTarget[];
}

export interface FailoverPolicyConfig {
  enabled: boolean;
  chains: FailoverChain[];
  circuitBreakerThreshold: number;
  circuitBreakerCooldownMs: number;
  quotaExhaustedThreshold: number;
}

export interface ProviderCircuitState {
  consecutiveFailures: number;
  openedAtMs: number | null;
  cooldownUntilMs: number | null;
  lastError: string | null;
}

function parseSingleTarget(token: string): FailoverTarget | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return null;
  const prov = trimmed.slice(0, slash).trim().toLowerCase();
  const model = trimmed.slice(slash + 1).trim();
  if ((prov === "claude" || prov === "codex" || prov === "agy") && model.length > 0) {
    return { provider: prov, model };
  }
  return null;
}

/**
 * Parses declarative failover chains such as:
 * `"claude/claude-opus-5-5 -> codex/gpt-6.2-sol -> agy/gemini-4-carbon"`
 * Multiple chains can be separated by `;` or newlines when supplied as a single env string.
 */
export function parseFailoverChains(input?: string | readonly string[]): FailoverChain[] {
  if (!input) return [];
  const rawList: string[] =
    typeof input === "string"
      ? input
          .split(/[;\n]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [...input];

  const chains: FailoverChain[] = [];
  for (const raw of rawList) {
    const parts = raw
      .split(/\s*(?:->|→)\s*/)
      .map((p) => parseSingleTarget(p))
      .filter((t): t is FailoverTarget => t !== null);
    if (parts.length >= 2) {
      chains.push({ raw, entries: parts });
    }
  }
  return chains;
}

/**
 * Finds ordered fallback candidates for a requested `(provider, model)` pair.
 * Exact `provider/model` matches take priority over provider-wildcard `provider/*` rules.
 */
export function resolveFallbackTargets(
  primaryProvider: ProviderId,
  primaryModel: string,
  chains: readonly FailoverChain[],
): FailoverTarget[] {
  const lowerModel = primaryModel.trim().toLowerCase();

  // Pass 1: exact provider + model match
  for (const chain of chains) {
    const idx = chain.entries.findIndex(
      (e) => e.provider === primaryProvider && e.model.toLowerCase() === lowerModel,
    );
    if (idx !== -1 && idx + 1 < chain.entries.length) {
      return chain.entries.slice(idx + 1).filter((e) => e.model !== "*");
    }
  }

  // Pass 2: provider wildcard match (`claude/* -> codex/gpt-6.2-sol`)
  for (const chain of chains) {
    const idx = chain.entries.findIndex((e) => e.provider === primaryProvider && e.model === "*");
    if (idx !== -1 && idx + 1 < chain.entries.length) {
      return chain.entries.slice(idx + 1).filter((e) => e.model !== "*");
    }
  }

  return [];
}

/**
 * Returns true if the cached quota snapshot indicates the provider is currently exhausted
 * (utilization >= threshold or rejected/exhausted status) AND its reset window has NOT passed yet.
 */
export function isProviderQuotaExhausted(
  quota: QuotaSnapshot | null | undefined,
  threshold: number = 0.99,
  nowEpochSec: number = Math.floor(Date.now() / 1000),
): boolean {
  if (!quota) return false;
  if (hasExpiredQuotaCooldown(quota, nowEpochSec)) {
    return false;
  }

  const checkWindow = (
    win?: { utilization: number | null; resetsAt: number | null; status?: string | null } | null,
  ): boolean => {
    if (!win) return false;
    if (typeof win.resetsAt === "number" && win.resetsAt > 0 && nowEpochSec >= win.resetsAt) {
      return false;
    }
    if (win.status === "rejected" || win.status === "exhausted") return true;
    if (typeof win.utilization === "number" && win.utilization >= threshold) return true;
    return false;
  };

  if (checkWindow(quota.fiveHour) || checkWindow(quota.sevenDay)) {
    return true;
  }
  if (quota.status === "rejected" || quota.status === "exhausted") {
    return true;
  }
  return false;
}

/**
 * Returns true when an error thrown BEFORE first stream byte is safe to fail over
 * to an alternate provider in the configured chain. Never fails over on 400 invalid requests.
 */
export function isFailoverEligibleStatus(statusCode: number): boolean {
  return statusCode === 429 || statusCode === 503 || statusCode === 529 || statusCode === 502 || statusCode === 401;
}

/**
 * Per-provider circuit breaker preventing repeated doomed round-trips during upstream
 * outages or active 429 rate-limit windows, with automatic half-open recovery.
 */
export class ProviderCircuitBreaker {
  private readonly threshold: number;
  private readonly defaultCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly states: Map<ProviderId, ProviderCircuitState> = new Map();

  constructor(opts?: { threshold?: number; cooldownMs?: number; maxCooldownMs?: number }) {
    this.threshold = Math.max(1, Math.floor(opts?.threshold ?? 2));
    this.defaultCooldownMs = Math.max(5_000, Math.floor(opts?.cooldownMs ?? 60_000));
    this.maxCooldownMs = Math.max(this.defaultCooldownMs, Math.floor(opts?.maxCooldownMs ?? 15 * 60_000));
  }

  private getOrCreate(provider: ProviderId): ProviderCircuitState {
    let st = this.states.get(provider);
    if (!st) {
      st = { consecutiveFailures: 0, openedAtMs: null, cooldownUntilMs: null, lastError: null };
      this.states.set(provider, st);
    }
    return st;
  }

  public isOpen(provider: ProviderId, nowMs: number = Date.now()): boolean {
    const st = this.states.get(provider);
    if (!st || st.cooldownUntilMs === null) return false;
    if (nowMs >= st.cooldownUntilMs) {
      // Half-open: clear cooldown so the next request probes recovery
      st.cooldownUntilMs = null;
      st.openedAtMs = null;
      return false;
    }
    return true;
  }

  public recordSuccess(provider: ProviderId): void {
    const st = this.getOrCreate(provider);
    st.consecutiveFailures = 0;
    st.openedAtMs = null;
    st.cooldownUntilMs = null;
    st.lastError = null;
  }

  public recordFailure(
    provider: ProviderId,
    statusCode: number,
    message: string,
    opts?: { retryAfterSec?: number; nowMs?: number },
  ): void {
    if (!isFailoverEligibleStatus(statusCode)) return;
    const now = opts?.nowMs ?? Date.now();
    const st = this.getOrCreate(provider);
    st.consecutiveFailures += 1;
    st.lastError = message;

    // 429 rate limits trip the breaker immediately; transient 502/503 trip after threshold
    if (statusCode === 429 || st.consecutiveFailures >= this.threshold) {
      const requestedCooldownMs =
        typeof opts?.retryAfterSec === "number" && opts.retryAfterSec > 0
          ? Math.min(this.maxCooldownMs, Math.max(5_000, opts.retryAfterSec * 1000))
          : this.defaultCooldownMs;
      st.openedAtMs = now;
      st.cooldownUntilMs = now + requestedCooldownMs;
    }
  }

  public closeIfQuotaReset(provider: ProviderId, quota: QuotaSnapshot | null | undefined): void {
    if (hasExpiredQuotaCooldown(quota)) {
      this.recordSuccess(provider);
    }
  }

  public snapshot(nowMs: number = Date.now()): Record<string, { open: boolean; consecutiveFailures: number; retryInSec: number | null; lastError: string | null }> {
    const out: Record<string, { open: boolean; consecutiveFailures: number; retryInSec: number | null; lastError: string | null }> = {};
    for (const [prov, st] of this.states.entries()) {
      const open = st.cooldownUntilMs !== null && nowMs < st.cooldownUntilMs;
      out[prov] = {
        open,
        consecutiveFailures: st.consecutiveFailures,
        retryInSec: open && st.cooldownUntilMs !== null ? Math.ceil((st.cooldownUntilMs - nowMs) / 1000) : null,
        lastError: st.lastError,
      };
    }
    return out;
  }
}
