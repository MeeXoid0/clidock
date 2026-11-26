import http from "node:http";
import type { AuthStatusResult } from "../auth_controller.ts";
import type { RequestLogEntry, TelemetrySummary } from "../core/telemetry.ts";
import type { CliDock, ProviderId } from "../core/types.ts";
import type { QuotaSnapshot } from "../engine.ts";
import {
  createPalette,
  renderCollapsedLogLine,
  renderFramedBox,
  renderSectionHeader,
  renderUsageReport,
  type ProviderQuotaRenderInput,
} from "./usage_renderer.ts";

export interface MonitorTargetOptions {
  host?: string;
  ports?: readonly number[];
  apiKey?: string;
  refreshQuotas?: boolean;
  enableColor?: boolean;
  fallbackFactory?: () => Promise<{
    providers: ProviderQuotaRenderInput[];
    telemetry: TelemetrySummary;
    recentLogs: RequestLogEntry[];
  }>;
}

function httpGetJson(url: string, apiKey?: string, timeoutMs: number = 6000): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (apiKey) {
      headers["x-api-key"] = apiKey;
      headers.Authorization = `Bearer ${apiKey}`;
    }
    const req = http.get(url, { headers, timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        resolve(null);
        return;
      }
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          resolve(parsed);
        } catch {
          resolve(null);
        }
      });
    });
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.on("error", () => resolve(null));
  });
}

const EMPTY_TELEMETRY: TelemetrySummary = {
  startedAt: new Date().toISOString(),
  uptimeSec: 0,
  activeRequests: 0,
  totalRequests: 0,
  llmRequests: 0,
  errorRequests: 0,
  tokens: { input: 0, output: 0, cached: 0, reasoning: 0, total: 0 },
  byProvider: {},
  byModel: {},
};

/**
 * Probes running localhost CliDock port(s) (`:4140` gateway or `:4141..:4143` individual ports)
 * via `/v1/clidock/profile` and `/v1/clidock/logs`, falling back to direct isolated CLI queries
 * when no server is currently running!
 */
export async function collectLiveMonitorSnapshot(opts: MonitorTargetOptions): Promise<{
  source: "live_server" | "offline_cli";
  connectedUrls: string[];
  providers: ProviderQuotaRenderInput[];
  telemetry: TelemetrySummary;
  recentLogs: RequestLogEntry[];
}> {
  const host = opts.host ?? "127.0.0.1";
  const candidatePorts = opts.ports && opts.ports.length > 0 ? opts.ports : [4140, 4141, 4142, 4143];
  const refreshQuery = opts.refreshQuotas ? "?refresh=true" : "";

  // 1. Try Unified Gateway (:4140) first if included so we don't double-count across ports
  if (candidatePorts.includes(4140)) {
    const gwBase = `http://${host}:4140`;
    const profile = await httpGetJson(`${gwBase}/v1/clidock/profile${refreshQuery}`, opts.apiKey, 10_000);
    if (profile && profile.object === "clidock.profile") {
      const logsRes = await httpGetJson(`${gwBase}/v1/clidock/logs?limit=8`, opts.apiKey, 4000);
      const authMap = (profile.auth as Record<string, AuthStatusResult | undefined>) ?? {};
      const quotasMap = (profile.quotas as Record<string, QuotaSnapshot | null | undefined>) ?? {};
      const healthObj = (profile.health as Record<string, unknown>) ?? {};
      const provHealth = (healthObj.providers as Record<string, Record<string, unknown>>) ?? {};
      const enabled = Array.isArray(healthObj.enabled_providers)
        ? (healthObj.enabled_providers as string[])
        : Object.keys(quotasMap);

      const providers: ProviderQuotaRenderInput[] = enabled.map((pid) => ({
        provider: pid,
        binaryVersion: typeof provHealth[pid]?.binary_version === "string" ? String(provHealth[pid].binary_version) : null,
        url: `${gwBase}/v1`,
        auth: authMap[pid] ?? null,
        quota: quotasMap[pid] ?? null,
      }));

      return {
        source: "live_server",
        connectedUrls: [gwBase],
        providers,
        telemetry: (profile.session_telemetry as TelemetrySummary) ?? EMPTY_TELEMETRY,
        recentLogs: Array.isArray(logsRes?.data) ? (logsRes.data as RequestLogEntry[]) : [],
      };
    }
  }

  // 2. Probe individual ports (:4141, :4142, :4143 or user-specified port)
  const individualPorts = candidatePorts.filter((p) => p !== 4140);
  const connectedUrls: string[] = [];
  const providers: ProviderQuotaRenderInput[] = [];
  const recentLogs: RequestLogEntry[] = [];
  const mergedTelemetry: TelemetrySummary = {
    startedAt: new Date().toISOString(),
    uptimeSec: 0,
    activeRequests: 0,
    totalRequests: 0,
    llmRequests: 0,
    errorRequests: 0,
    tokens: { input: 0, output: 0, cached: 0, reasoning: 0, total: 0 },
    byProvider: {},
    byModel: {},
  };

  for (const port of individualPorts) {
    const base = `http://${host}:${port}`;
    const profile = await httpGetJson(`${base}/v1/clidock/profile${refreshQuery}`, opts.apiKey, 10_000);
    if (!profile || profile.object !== "clidock.profile") continue;

    connectedUrls.push(base);
    const authMap = (profile.auth as Record<string, AuthStatusResult | undefined>) ?? {};
    const quotasMap = (profile.quotas as Record<string, QuotaSnapshot | null | undefined>) ?? {};
    const healthObj = (profile.health as Record<string, unknown>) ?? {};

    if (profile.mode === "gateway") {
      const provHealth = (healthObj.providers as Record<string, Record<string, unknown>>) ?? {};
      const enabled = Array.isArray(healthObj.enabled_providers)
        ? (healthObj.enabled_providers as string[])
        : Object.keys(quotasMap);
      for (const pid of enabled) {
        providers.push({
          provider: pid,
          binaryVersion: typeof provHealth[pid]?.binary_version === "string" ? String(provHealth[pid].binary_version) : null,
          url: `${base}/v1`,
          auth: authMap[pid] ?? null,
          quota: quotasMap[pid] ?? null,
        });
      }
    } else {
      const pid = String(profile.provider ?? "claude");
      providers.push({
        provider: pid,
        binaryVersion: typeof healthObj.binary_version === "string" ? healthObj.binary_version : null,
        url: `${base}/v1`,
        auth: authMap[pid] ?? null,
        quota: quotasMap[pid] ?? null,
        modelCount: Array.isArray(profile.models) ? profile.models.length : undefined,
      });
    }

    const st = profile.session_telemetry as TelemetrySummary | undefined;
    if (st) {
      mergedTelemetry.uptimeSec = Math.max(mergedTelemetry.uptimeSec, st.uptimeSec);
      mergedTelemetry.activeRequests += st.activeRequests;
      mergedTelemetry.totalRequests += st.totalRequests;
      mergedTelemetry.llmRequests += st.llmRequests;
      mergedTelemetry.errorRequests += st.errorRequests;
      mergedTelemetry.tokens.input += st.tokens.input;
      mergedTelemetry.tokens.output += st.tokens.output;
      mergedTelemetry.tokens.cached += st.tokens.cached;
      mergedTelemetry.tokens.reasoning += st.tokens.reasoning;
      mergedTelemetry.tokens.total += st.tokens.total;
      Object.assign(mergedTelemetry.byProvider, st.byProvider);
      Object.assign(mergedTelemetry.byModel, st.byModel);
    }

    const logsRes = await httpGetJson(`${base}/v1/clidock/logs?limit=6`, opts.apiKey, 4000);
    if (Array.isArray(logsRes?.data)) {
      recentLogs.push(...(logsRes.data as RequestLogEntry[]));
    }
  }

  if (connectedUrls.length > 0) {
    recentLogs.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    return {
      source: "live_server",
      connectedUrls,
      providers,
      telemetry: mergedTelemetry,
      recentLogs: recentLogs.slice(-8),
    };
  }

  // 3. Fallback: query isolated CLIs directly when no server is running
  if (opts.fallbackFactory) {
    const fb = await opts.fallbackFactory();
    return {
      source: "offline_cli",
      connectedUrls: [],
      ...fb,
    };
  }

  return {
    source: "offline_cli",
    connectedUrls: [],
    providers: [],
    telemetry: EMPTY_TELEMETRY,
    recentLogs: [],
  };
}

export function renderMonitorDashboardFrame(
  snap: Awaited<ReturnType<typeof collectLiveMonitorSnapshot>>,
  enableColor: boolean = true,
): string {
  const c = createPalette(enableColor);
  const lines: string[] = [];
  const modeLabel =
    snap.source === "live_server"
      ? `${c.green}● Connected to ${snap.connectedUrls.join(", ")}${c.reset}`
      : `${c.yellow}○ Direct CLI Inspection (no active server listening)${c.reset}`;

  lines.push(
    renderFramedBox({
      title: "CliDock Live Monitor",
      sections: [[`${modeLabel}   ${c.gray}${new Date().toLocaleTimeString()}${c.reset}`]],
      palette: c,
    }),
  );
  lines.push(renderUsageReport(snap.providers, snap.telemetry, c));

  if (snap.recentLogs.length > 0) {
    lines.push("");
    lines.push(renderSectionHeader("Recent Live HTTP Activity", c));
    for (const entry of snap.recentLogs) {
      lines.push(renderCollapsedLogLine(entry, c, false, false));
    }
  }

  return lines.join("\n");
}

export async function buildDirectIsolatedQuotaInputs(
  docks: ReadonlyArray<{ provider: ProviderId; dock: CliDock }>,
): Promise<{
  providers: ProviderQuotaRenderInput[];
  telemetry: TelemetrySummary;
  recentLogs: RequestLogEntry[];
}> {
  const providers: ProviderQuotaRenderInput[] = [];
  for (const { provider, dock } of docks) {
    try {
      const probe = await dock.init();
      const auth = await dock.auth.status();
      const quota = auth.loggedIn ? await dock.refreshQuota().catch(() => dock.quota()) : null;
      providers.push({
        provider,
        binaryVersion: probe.binaryVersion,
        url: null,
        auth,
        quota,
        modelCount: dock.models.list().data.length,
      });
    } finally {
      await dock.close();
    }
  }
  return { providers, telemetry: EMPTY_TELEMETRY, recentLogs: [] };
}
