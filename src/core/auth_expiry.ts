import type { QuotaSnapshot } from "../engine.ts";

export interface LoginExpiryInfo {
  expiresAt: string;
  msRemaining: number;
  daysRemaining: number;
  hoursRemaining: number;
  expired: boolean;
  expiringSoon: boolean;
  warningText: string | null;
}

/**
 * Decodes the `exp` claim from an unencrypted JWT (Base64URL) offline without verifying
 * signatures, returning an ISO-8601 timestamp string or `null` if unavailable.
 */
export function decodeJwtExpIso(token: string | null | undefined): string | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.trim().split(".");
  if (parts.length < 2) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const json = Buffer.from(padded, "base64").toString("utf8");
    const payload = JSON.parse(json) as { exp?: unknown };
    if (typeof payload.exp === "number" && Number.isFinite(payload.exp) && payload.exp > 1_000_000_000) {
      return new Date(payload.exp * 1000).toISOString();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Computes human-readable login expiry warning details when a session expires within
 * `thresholdDays` (default 7 days) or has already expired.
 */
export function computeLoginExpiryInfo(
  loginExpiresAt: string | null | undefined,
  thresholdDays: number = 7,
  nowMs: number = Date.now(),
): LoginExpiryInfo | null {
  if (!loginExpiresAt || typeof loginExpiresAt !== "string") return null;
  const expMs = Date.parse(loginExpiresAt);
  if (!Number.isFinite(expMs)) return null;

  const msRemaining = expMs - nowMs;
  const hoursRemaining = Math.floor(msRemaining / 3_600_000);
  const daysRemaining = Math.floor(msRemaining / 86_400_000);
  const expired = msRemaining <= 0;
  const expiringSoon = !expired && msRemaining <= thresholdDays * 86_400_000;

  let warningText: string | null = null;
  if (expired) {
    warningText = "login expired (re-run login)";
  } else if (expiringSoon) {
    if (daysRemaining >= 1) {
      warningText = `login expires in ${daysRemaining}d`;
    } else {
      warningText = `login expires in ${Math.max(1, hoursRemaining)}h`;
    }
  }

  return {
    expiresAt: new Date(expMs).toISOString(),
    msRemaining,
    daysRemaining,
    hoursRemaining,
    expired,
    expiringSoon,
    warningText,
  };
}

/**
 * Returns true if the cached quota snapshot shows an exhausted/rejected window or bucket
 * whose `resetsAt` timestamp has already passed — indicating we should proactively re-probe
 * the upstream control plane rather than staying stuck on a stale cooldown.
 */
export function hasExpiredQuotaCooldown(
  quota: QuotaSnapshot | null | undefined,
  nowEpochSec: number = Math.floor(Date.now() / 1000),
): boolean {
  if (!quota) return false;

  const isExhaustedWin = (status?: string | null, util?: number | null): boolean =>
    status === "rejected" || status === "exhausted" || (typeof util === "number" && util >= 0.99);

  if (
    quota.fiveHour &&
    isExhaustedWin(quota.fiveHour.status, quota.fiveHour.utilization) &&
    typeof quota.fiveHour.resetsAt === "number" &&
    quota.fiveHour.resetsAt > 0 &&
    nowEpochSec >= quota.fiveHour.resetsAt
  ) {
    return true;
  }

  if (
    quota.sevenDay &&
    isExhaustedWin(quota.sevenDay.status, quota.sevenDay.utilization) &&
    typeof quota.sevenDay.resetsAt === "number" &&
    quota.sevenDay.resetsAt > 0 &&
    nowEpochSec >= quota.sevenDay.resetsAt
  ) {
    return true;
  }

  if (Array.isArray(quota.buckets)) {
    for (const b of quota.buckets) {
      if (
        isExhaustedWin(b.status, b.utilization) &&
        typeof b.resetsAt === "number" &&
        b.resetsAt > 0 &&
        nowEpochSec >= b.resetsAt
      ) {
        return true;
      }
    }
  }

  return false;
}
