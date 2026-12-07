import { ApiHttpServer, normalizeApiPathname, type HttpListenInfo } from "./api_router.ts";
import type {
  AuthLoginHandle,
  AuthLoginOptions,
  AuthLogoutResult,
  AuthStatusResult,
} from "./auth_controller.ts";
import {
  resolveModelRoute,
  UnifiedGatewayEngine,
  wrapEngineAsCliDock,
  type MultiDock,
  type MultiDockConfig,
  type MultiDockFailoverOptions,
  type MultiDockListenResult,
} from "./core/multi_dock.ts";
import {
  TelemetryStore,
  type ModelUsageStats,
  type ProviderUsageStats,
  type RequestLogEntry,
  type TelemetryAttachmentInfo,
  type TelemetrySummary,
} from "./core/telemetry.ts";
import type {
  CliDock,
  CliDockConfig,
  CliDockServerEngine,
  DockTargetId,
  DualModelListResponse,
  ProviderId,
} from "./core/types.ts";
import {
  ClaudeProviderEngine,
  DockError,
  type CountTokensResult,
  type DockConfig,
  type DockEventBus,
  type DockEventType,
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
} from "./engine.ts";
import type { ModelCapabilities, ModelDefinition } from "./model_catalog.ts";
import type { RunnerTransport } from "./process_runner.ts";
import { AgyDockEngine } from "./providers/agy/backend.ts";
import { CodexDockEngine } from "./providers/codex/backend.ts";
import type { AnthropicMessageResponse, AnthropicSseEvent } from "./stream_translator.ts";
import type { CapabilityEntry, CapabilityName, ProbeSnapshot } from "./version_adapter.ts";

export type {
  AnthropicMessageResponse,
  AnthropicSseEvent,
  AuthLoginHandle,
  AuthLoginOptions,
  AuthLogoutResult,
  AuthStatusResult,
  CapabilityEntry,
  CapabilityName,
  CliDock,
  CliDockConfig,
  CliDockServerEngine,
  CountTokensResult,
  DockConfig,
  DockEventBus,
  DockEventType,
  DockHooks,
  DockLogger,
  DockProfile,
  DockTargetId,
  DualModelListResponse,
  HealthPayload,
  HttpListenInfo,
  MessagesCreateRequest,
  MessagesJsonResult,
  MessagesStreamResult,
  ModelCapabilities,
  ModelDefinition,
  ModelUsageStats,
  MultiDock,
  MultiDockConfig,
  MultiDockFailoverOptions,
  MultiDockListenResult,
  ProbeSnapshot,
  ProviderId,
  ProviderUsageStats,
  QuotaBucketInfo,
  QuotaCreditsInfo,
  QuotaSnapshot,
  QuotaWindowInfo,
  RequestExecutionOptions,
  RequestLogEntry,
  RunnerTransport,
  RuntimeConfigUpdate,
  TelemetryAttachmentInfo,
  TelemetrySummary,
};

export { ApiHttpServer, DockError, normalizeApiPathname, resolveModelRoute, TelemetryStore };

/**
 * Creates a standalone isolated dock for a single subscription CLI provider:
 * - `provider: "claude"` (default port 4141)
 * - `provider: "codex"` (default port 4142)
 * - `provider: "agy"` (default port 4143)
 */
export function createCliDock(config: CliDockConfig = {}): CliDock {
  const provider = config.provider ?? "claude";
  if (provider === "codex") {
    return wrapEngineAsCliDock(new CodexDockEngine(config));
  }
  if (provider === "agy") {
    return wrapEngineAsCliDock(new AgyDockEngine(config));
  }
  return wrapEngineAsCliDock(new ClaudeProviderEngine(config));
}

/**
 * Coordinates multiple isolated CLI docks simultaneously on dedicated loopback ports
 * (default: Claude :4141, Codex :4142, Antigravity :4143) plus an optional unified
 * model-routing gateway (default: :4140).
 */
export function createMultiDock(config: MultiDockConfig = {}): MultiDock {
  const sharedTelemetry = config.telemetry ?? new TelemetryStore();
  const providers: readonly ProviderId[] =
    config.providers && config.providers.length > 0 ? config.providers : ["claude", "codex", "agy"];
  const sharedBase: Partial<CliDockConfig> = {
    profile: config.profile ?? "compat",
    projectRoot: config.projectRoot,
    host: config.host ?? "127.0.0.1",
    apiKey: config.apiKey,
    corsOrigins: config.corsOrigins,
    allowDesktopOrigins: config.allowDesktopOrigins,
    enableControlApi: config.enableControlApi,
    telemetry: sharedTelemetry,
    logger: config.logger,
  };

  const docks = new Map<ProviderId, CliDock>();
  for (const p of providers) {
    const perProv = p === "claude" ? config.claude : p === "codex" ? config.codex : config.agy;
    const defaultPort = p === "claude" ? 4141 : p === "codex" ? 4142 : 4143;
    const dock = createCliDock({
      ...sharedBase,
      port: defaultPort,
      ...(perProv ?? {}),
      telemetry: sharedTelemetry,
      provider: p,
    });
    docks.set(p, dock);
  }

  const gateway =
    config.enableGateway !== false
      ? wrapEngineAsCliDock(
          new UnifiedGatewayEngine(docks, {
            profile: config.profile ?? "compat",
            host: config.host ?? "127.0.0.1",
            port: config.gatewayPort ?? 4140,
            apiKey: config.apiKey,
            corsOrigins: config.corsOrigins,
            allowDesktopOrigins: config.allowDesktopOrigins,
            enableControlApi: config.enableControlApi,
            failover: config.failover,
            modelAliases: config.modelAliases,
            enableDefaultAliases: config.enableDefaultAliases,
            telemetry: sharedTelemetry,
            logger: config.logger,
          }),
        )
      : null;

  return {
    docks,
    gateway,
    telemetry: sharedTelemetry,
    initAll: async () => {
      const entries = await Promise.all(
        [...docks.entries()].map(async ([id, d]) => [id, await d.init()] as const),
      );
      return Object.fromEntries(entries) as Record<ProviderId, ProbeSnapshot>;
    },
    listenAll: async () => {
      try {
        const provListens = await Promise.all(
          [...docks.entries()].map(async ([id, d]) => [id, await d.listen()] as const),
        );
        const gwListen = gateway ? await gateway.listen() : null;
        return {
          providers: Object.fromEntries(provListens) as Partial<Record<ProviderId, HttpListenInfo>>,
          gateway: gwListen,
        };
      } catch (err) {
        if (gateway) await gateway.close().catch(() => {});
        await Promise.all([...docks.values()].map((d) => d.close().catch(() => {})));
        throw err;
      }
    },
    healthAll: () => {
      if (gateway) return gateway.health() as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [id, d] of docks.entries()) {
        out[id] = d.health();
      }
      return out;
    },
    closeAll: async () => {
      if (gateway) await gateway.close();
      await Promise.all([...docks.values()].map((d) => d.close()));
    },
  };
}
