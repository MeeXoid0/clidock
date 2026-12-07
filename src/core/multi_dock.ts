import { ApiHttpServer } from "../api_router.ts";
import type { AuthLoginHandle, AuthLoginOptions, AuthLogoutResult, AuthStatusResult } from "../auth_controller.ts";
import {
  DockError,
  DockEventBus,
  normalizeDockError,
  type CountTokensResult,
  type DockLogger,
  type DockProfile,
  type MessagesCreateRequest,
  type MessagesJsonResult,
  type MessagesStreamResult,
  type QuotaSnapshot,
  type RequestExecutionOptions,
  type RuntimeConfigUpdate,
} from "../engine.ts";
import type { ModelDefinition } from "../model_catalog.ts";
import type { ProbeSnapshot } from "../version_adapter.ts";
import {
  isFailoverEligibleStatus,
  isProviderQuotaExhausted,
  parseFailoverChains,
  ProviderCircuitBreaker,
  resolveFallbackTargets,
  type FailoverChain,
} from "./failover.ts";
import { buildAliasModelDefinitions, resolveModelAlias } from "./model_aliases.ts";
import { TelemetryStore } from "./telemetry.ts";
import type {
  CliDock,
  CliDockConfig,
  CliDockServerEngine,
  DualModelListResponse,
  HttpListenInfo,
  ProviderId,
} from "./types.ts";

export interface MultiDockFailoverOptions {
  enabled?: boolean;
  chains?: string | readonly string[];
  circuitBreakerThreshold?: number;
  circuitBreakerCooldownSec?: number;
  quotaExhaustedThreshold?: number;
}

export interface MultiDockConfig {
  providers?: readonly ProviderId[];
  profile?: DockProfile;
  projectRoot?: string;
  host?: string;
  apiKey?: string;
  corsOrigins?: string[];
  allowDesktopOrigins?: boolean;
  enableControlApi?: boolean;
  enableGateway?: boolean;
  gatewayPort?: number;
  failover?: MultiDockFailoverOptions;
  modelAliases?: Record<string, string>;
  enableDefaultAliases?: boolean;
  claude?: Partial<CliDockConfig>;
  codex?: Partial<CliDockConfig>;
  agy?: Partial<CliDockConfig>;
  telemetry?: TelemetryStore;
  logger?: DockLogger;
}

export interface MultiDockListenResult {
  providers: Partial<Record<ProviderId, HttpListenInfo>>;
  gateway: HttpListenInfo | null;
}

export interface MultiDock {
  readonly docks: ReadonlyMap<ProviderId, CliDock>;
  readonly gateway: CliDock | null;
  readonly telemetry: TelemetryStore;
  initAll: () => Promise<Record<ProviderId, ProbeSnapshot>>;
  listenAll: () => Promise<MultiDockListenResult>;
  healthAll: () => Record<string, unknown>;
  closeAll: () => Promise<void>;
}

export function resolveModelRoute(
  rawModel: string,
  enabledProviders: ReadonlySet<ProviderId>,
  headerOverride?: string,
  opts?: {
    modelAliases?: Readonly<Record<string, string>>;
    enableDefaultAliases?: boolean;
  },
): { provider: ProviderId; strippedModel: string; aliasApplied?: string } {
  const initialTrimmed = (rawModel ?? "").trim();
  if (!initialTrimmed) {
    throw new DockError(400, "invalid_request_error", "Field 'model' is required and must be non-empty.");
  }

  const aliasRes = resolveModelAlias(
    initialTrimmed,
    enabledProviders,
    opts?.modelAliases,
    opts?.enableDefaultAliases ?? true,
  );
  const trimmed = aliasRes.resolvedModel;
  const aliasMeta = aliasRes.aliasApplied ? { aliasApplied: aliasRes.aliasApplied } : {};

  // 1. Explicit <provider>/<model> prefix always wins (disambiguates e.g. claude/claude-opus-5-5 vs agy/claude-opus-5-5-thinking)
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    const prefix = trimmed.slice(0, slashIdx).toLowerCase();
    const rest = trimmed.slice(slashIdx + 1).trim();
    if ((prefix === "claude" || prefix === "codex" || prefix === "agy") && rest.length > 0) {
      if (!enabledProviders.has(prefix)) {
        throw new DockError(404, "not_found_error", `Provider '${prefix}' is not enabled on this MultiDock gateway.`);
      }
      return { provider: prefix, strippedModel: rest, ...aliasMeta };
    }
  }

  // 2. Explicit X-CliDock-Provider header override
  if (headerOverride === "claude" || headerOverride === "codex" || headerOverride === "agy") {
    if (!enabledProviders.has(headerOverride)) {
      throw new DockError(404, "not_found_error", `Requested provider '${headerOverride}' is not enabled.`);
    }
    return { provider: headerOverride, strippedModel: trimmed, ...aliasMeta };
  }

  const lower = trimmed.toLowerCase();

  // 3. Unambiguous model family auto-routing
  if (/^(?:gpt-|o1|o3|o4|codex|chatgpt)/i.test(lower) || lower.includes("daybreak")) {
    if (enabledProviders.has("codex")) return { provider: "codex", strippedModel: trimmed, ...aliasMeta };
  }
  if (/^(?:gemini|orchestrator)/i.test(lower) || lower.endsWith("-thinking")) {
    if (enabledProviders.has("agy")) return { provider: "agy", strippedModel: trimmed, ...aliasMeta };
  }
  if (/^(?:claude|fable|opus|sonnet|haiku)/i.test(lower)) {
    if (enabledProviders.has("claude")) return { provider: "claude", strippedModel: trimmed, ...aliasMeta };
    if (enabledProviders.has("agy")) return { provider: "agy", strippedModel: trimmed, ...aliasMeta };
  }

  // Fallback to first enabled provider
  for (const candidate of ["claude", "codex", "agy"] as const) {
    if (enabledProviders.has(candidate)) {
      return { provider: candidate, strippedModel: trimmed, ...aliasMeta };
    }
  }

  throw new DockError(503, "overloaded_error", "No providers are enabled on MultiDock gateway.");
}

export class UnifiedGatewayEngine implements CliDockServerEngine {
  public readonly provider = "gateway" as const;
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

  private readonly docks: ReadonlyMap<ProviderId, CliDock>;
  private readonly logger?: DockLogger;
  private failoverEnabled: boolean;
  private failoverChains: FailoverChain[];
  private quotaExhaustedThreshold: number;
  private circuitBreaker: ProviderCircuitBreaker;
  private modelAliases: Record<string, string>;
  private enableDefaultAliases: boolean;

  constructor(
    docks: ReadonlyMap<ProviderId, CliDock>,
    opts: {
      profile?: DockProfile;
      host?: string;
      port?: number;
      apiKey?: string;
      corsOrigins?: string[];
      allowDesktopOrigins?: boolean;
      enableControlApi?: boolean;
      failover?: MultiDockFailoverOptions;
      modelAliases?: Record<string, string>;
      enableDefaultAliases?: boolean;
      telemetry?: TelemetryStore;
      logger?: DockLogger;
    } = {},
  ) {
    const host = (opts.host ?? "127.0.0.1").trim();
    if (host !== "127.0.0.1") {
      throw new DockError(400, "invalid_request_error", `Refusing non-loopback gateway host '${host}'.`);
    }
    this.docks = docks;
    this.profile = opts.profile ?? "compat";
    this.host = host;
    this.port = opts.port ?? 4140;
    this.apiKey = opts.apiKey;
    this.corsOrigins = opts.corsOrigins ?? [];
    this.allowDesktopOrigins = opts.allowDesktopOrigins ?? true;
    this.maxBodyBytes = 32 * 1024 * 1024;
    this.ssePingIntervalMs = 15_000;
    this.enableControlApi = opts.enableControlApi === true;
    this.events = new DockEventBus();
    this.telemetry = opts.telemetry ?? new TelemetryStore();
    this.logger = opts.logger;

    this.failoverChains = parseFailoverChains(opts.failover?.chains);
    this.failoverEnabled = opts.failover?.enabled === true && this.failoverChains.length > 0;
    this.quotaExhaustedThreshold = opts.failover?.quotaExhaustedThreshold ?? 0.99;
    this.circuitBreaker = new ProviderCircuitBreaker({
      threshold: opts.failover?.circuitBreakerThreshold ?? 2,
      cooldownMs: (opts.failover?.circuitBreakerCooldownSec ?? 60) * 1000,
    });
    this.modelAliases = { ...(opts.modelAliases ?? {}) };
    this.enableDefaultAliases = opts.enableDefaultAliases !== false;
  }

  public updateGatewayRouting(update: {
    failover?: MultiDockFailoverOptions;
    modelAliases?: Record<string, string>;
    enableDefaultAliases?: boolean;
  }): void {
    if (update.failover !== undefined) {
      this.failoverChains = parseFailoverChains(update.failover.chains);
      this.failoverEnabled = update.failover.enabled === true && this.failoverChains.length > 0;
      if (update.failover.quotaExhaustedThreshold !== undefined) {
        this.quotaExhaustedThreshold = update.failover.quotaExhaustedThreshold;
      }
      if (
        update.failover.circuitBreakerThreshold !== undefined ||
        update.failover.circuitBreakerCooldownSec !== undefined
      ) {
        this.circuitBreaker = new ProviderCircuitBreaker({
          threshold: update.failover.circuitBreakerThreshold ?? 2,
          cooldownMs: (update.failover.circuitBreakerCooldownSec ?? 60) * 1000,
        });
      }
    }
    if (update.modelAliases !== undefined) {
      this.modelAliases = { ...update.modelAliases };
    }
    if (update.enableDefaultAliases !== undefined) {
      this.enableDefaultAliases = update.enableDefaultAliases;
    }
  }

  private enabledSet(): Set<ProviderId> {
    return new Set(this.docks.keys());
  }

  private defaultDock(): CliDock {
    const first = this.docks.values().next().value;
    if (!first) throw new DockError(503, "overloaded_error", "No provider docks configured.");
    return first;
  }

  public async init(): Promise<ProbeSnapshot> {
    let firstSnap: ProbeSnapshot | null = null;
    for (const d of this.docks.values()) {
      const s = await d.init();
      if (!firstSnap) firstSnap = s;
    }
    if (!firstSnap) throw new Error("No provider docks initialized.");
    return firstSnap;
  }

  public async refreshProbes(): Promise<ProbeSnapshot> {
    let firstSnap: ProbeSnapshot | null = null;
    for (const d of this.docks.values()) {
      const s = await d.refreshProbes();
      if (!firstSnap) firstSnap = s;
    }
    if (!firstSnap) throw new Error("No provider docks probed.");
    return firstSnap;
  }

  public updateConfig(update: RuntimeConfigUpdate): void {
    for (const d of this.docks.values()) {
      d.updateConfig(update);
    }
  }

  public isHealthy(): boolean {
    for (const d of this.docks.values()) {
      if (d.engine.isHealthy()) return true;
    }
    return false;
  }

  public quota(): QuotaSnapshot | null {
    return this.defaultDock().quota();
  }

  public async refreshQuota(): Promise<QuotaSnapshot | null> {
    await Promise.all([...this.docks.values()].map((d) => d.refreshQuota().catch(() => null)));
    return this.defaultDock().quota();
  }

  public async allQuotas(refresh: boolean = false): Promise<Record<string, QuotaSnapshot | null>> {
    const entries = await Promise.all(
      [...this.docks.entries()].map(async ([id, d]) => {
        const q = refresh ? await d.refreshQuota().catch(() => d.quota()) : d.quota();
        return [id, q] as const;
      }),
    );
    return Object.fromEntries(entries);
  }

  public async allAuthStatuses(): Promise<Record<string, AuthStatusResult>> {
    const entries = await Promise.all(
      [...this.docks.entries()].map(async ([id, d]) => [id, await d.auth.status()] as const),
    );
    return Object.fromEntries(entries);
  }

  public health(): Record<string, unknown> {
    const providersHealth: Record<string, unknown> = {};
    let anyHealthy = false;
    let allHealthy = true;
    for (const [id, d] of this.docks.entries()) {
      providersHealth[id] = d.health();
      if (d.engine.isHealthy()) anyHealthy = true;
      else allHealthy = false;
    }
    return {
      status: !anyHealthy ? "unhealthy" : allHealthy ? "ok" : "degraded",
      provider: "gateway",
      profile: this.profile,
      enabled_providers: [...this.docks.keys()],
      failover_enabled: this.failoverEnabled,
      failover_chains: this.failoverChains.map((c) => c.raw),
      circuit_breakers: this.circuitBreaker.snapshot(),
      model_aliases: { ...this.modelAliases },
      providers: providersHealth,
    };
  }

  public logHttpError(info: Record<string, unknown>): void {
    this.logger?.warn("http_error", info);
  }

  public listModels(): DualModelListResponse {
    const all: ModelDefinition[] = [];
    const seen = new Set<string>();
    for (const [prov, dock] of this.docks.entries()) {
      const list = dock.models.list().data;
      for (const m of list) {
        const prefixedId = `${prov}/${m.id}`;
        if (!seen.has(prefixedId)) {
          seen.add(prefixedId);
          all.push({
            ...m,
            id: prefixedId,
            display_name: `[${prov}] ${m.display_name}`,
          });
        }
        if (!seen.has(m.id)) {
          seen.add(m.id);
          all.push({ ...m });
        }
      }
    }
    for (const aliasDef of buildAliasModelDefinitions(this.enabledSet(), this.modelAliases, this.enableDefaultAliases)) {
      if (!seen.has(aliasDef.id)) {
        seen.add(aliasDef.id);
        all.push(aliasDef);
      }
    }
    return {
      object: "list",
      data: all,
      has_more: false,
      first_id: all.length > 0 ? all[0].id : null,
      last_id: all.length > 0 ? all[all.length - 1].id : null,
    };
  }

  public getModel(id: string): ModelDefinition | null {
    try {
      const routed = resolveModelRoute(id, this.enabledSet(), undefined, {
        modelAliases: this.modelAliases,
        enableDefaultAliases: this.enableDefaultAliases,
      });
      return this.docks.get(routed.provider)?.models.get(routed.strippedModel) ?? null;
    } catch {
      return null;
    }
  }

  public countTokens(req: Partial<MessagesCreateRequest>): CountTokensResult {
    const routed = resolveModelRoute(String(req.model ?? ""), this.enabledSet(), undefined, {
      modelAliases: this.modelAliases,
      enableDefaultAliases: this.enableDefaultAliases,
    });
    const target = this.docks.get(routed.provider)!;
    return target.messages.countTokens({ ...req, model: routed.strippedModel });
  }

  public async authStatus(): Promise<AuthStatusResult> {
    return this.defaultDock().auth.status();
  }

  public startAuthLogin(options?: AuthLoginOptions): AuthLoginHandle {
    return this.defaultDock().auth.startLogin(options);
  }

  public async authLogout(): Promise<AuthLogoutResult> {
    return this.defaultDock().auth.logout();
  }

  private prepareTargetCall(
    req: MessagesCreateRequest,
    opts?: RequestExecutionOptions,
  ): {
    target: CliDock;
    provider: ProviderId;
    cleanReq: MessagesCreateRequest;
    cleanOpts: RequestExecutionOptions;
    aliasApplied?: string;
  } {
    const headerOverride = opts?.customHeaders?.["X-CliDock-Provider"];
    const routed = resolveModelRoute(req.model, this.enabledSet(), headerOverride, {
      modelAliases: this.modelAliases,
      enableDefaultAliases: this.enableDefaultAliases,
    });
    const target = this.docks.get(routed.provider)!;
    const nextCustomHeaders = { ...(opts?.customHeaders ?? {}) };
    delete nextCustomHeaders["X-CliDock-Provider"];
    const cleanOpts: RequestExecutionOptions = {
      ...(opts ?? {}),
      customHeaders: Object.keys(nextCustomHeaders).length > 0 ? nextCustomHeaders : undefined,
    };
    return {
      target,
      provider: routed.provider,
      cleanReq: { ...req, model: routed.strippedModel },
      cleanOpts,
      aliasApplied: routed.aliasApplied,
    };
  }

  private buildCandidatePlan(
    primaryProvider: ProviderId,
    primaryModel: string,
    explicitProviderHeader: boolean,
  ): Array<{ provider: ProviderId; model: string; target: CliDock; isFallback: boolean }> {
    const primaryDock = this.docks.get(primaryProvider)!;
    const plan: Array<{ provider: ProviderId; model: string; target: CliDock; isFallback: boolean }> = [
      { provider: primaryProvider, model: primaryModel, target: primaryDock, isFallback: false },
    ];
    if (!this.failoverEnabled || explicitProviderHeader) {
      return plan;
    }
    const fallbacks = resolveFallbackTargets(primaryProvider, primaryModel, this.failoverChains);
    for (const fb of fallbacks) {
      const dock = this.docks.get(fb.provider);
      if (!dock) continue;
      if (plan.some((p) => p.provider === fb.provider && p.model === fb.model)) continue;
      plan.push({ provider: fb.provider, model: fb.model, target: dock, isFallback: true });
    }
    return plan;
  }

  private async dispatchWithFailover<T extends { headers: Record<string, string> }>(
    req: MessagesCreateRequest,
    opts: RequestExecutionOptions,
    invoke: (target: CliDock, cleanReq: MessagesCreateRequest, cleanOpts: RequestExecutionOptions) => Promise<T>,
  ): Promise<T> {
    const explicitHeader = Boolean(opts.customHeaders?.["X-CliDock-Provider"]);
    const prepared = this.prepareTargetCall(req, opts);
    const plan = this.buildCandidatePlan(prepared.provider, prepared.cleanReq.model, explicitHeader);

    let lastErr: unknown = null;
    for (let i = 0; i < plan.length; i += 1) {
      const cand = plan[i];
      const hasMoreCandidates = i + 1 < plan.length;

      // Refresh circuit breaker early if a quota window reset has elapsed
      const cachedQuota = cand.target.quota();
      this.circuitBreaker.closeIfQuotaReset(cand.provider, cachedQuota);

      // Pre-dispatch quota & circuit-breaker skip ONLY when a fallback candidate exists
      if (hasMoreCandidates && this.failoverEnabled) {
        if (!cand.target.engine.isHealthy()) {
          this.logger?.warn("failover_skip_unhealthy", { from: cand.provider, next: plan[i + 1].provider });
          continue;
        }
        if (this.circuitBreaker.isOpen(cand.provider)) {
          this.logger?.warn("failover_skip_circuit_open", { from: cand.provider, next: plan[i + 1].provider });
          continue;
        }
        if (isProviderQuotaExhausted(cachedQuota, this.quotaExhaustedThreshold)) {
          this.logger?.warn("failover_skip_quota_exhausted", { from: cand.provider, next: plan[i + 1].provider });
          continue;
        }
      }

      try {
        // Clean pre-first-byte boundary: engines prime first event before returning stream
        const res = await invoke(cand.target, { ...prepared.cleanReq, model: cand.model }, prepared.cleanOpts);
        this.circuitBreaker.recordSuccess(cand.provider);
        const outHeaders: Record<string, string> = {
          ...res.headers,
          "X-CliDock-Provider": cand.provider,
          ...(prepared.aliasApplied ? { "X-CliDock-Alias": prepared.aliasApplied } : {}),
        };
        if (cand.isFallback) {
          outHeaders["X-CliDock-Failover"] = `${prepared.provider}->${cand.provider}`;
          outHeaders["X-CliDock-Model-Actual"] = `${cand.provider}/${cand.model}`;
        }
        return {
          ...res,
          headers: outHeaders,
        };
      } catch (err) {
        const norm = normalizeDockError(err);
        lastErr = norm;
        if (isFailoverEligibleStatus(norm.statusCode)) {
          this.circuitBreaker.recordFailure(cand.provider, norm.statusCode, norm.message, {
            retryAfterSec: norm.retryAfterSec,
          });
          if (hasMoreCandidates && this.failoverEnabled && !opts.signal?.aborted) {
            this.logger?.warn("failover_triggered", {
              from: cand.provider,
              to: plan[i + 1].provider,
              statusCode: norm.statusCode,
              reason: norm.message,
            });
            continue;
          }
        }
        throw norm;
      }
    }

    throw normalizeDockError(lastErr ?? new DockError(503, "overloaded_error", "All failover candidates failed."));
  }

  public async createMessageStream(
    req: MessagesCreateRequest,
    opts: RequestExecutionOptions = {},
  ): Promise<MessagesStreamResult> {
    return this.dispatchWithFailover(req, opts, (target, cleanReq, cleanOpts) =>
      target.messages.createStream(cleanReq, cleanOpts),
    );
  }

  public async createMessage(
    req: MessagesCreateRequest,
    opts: RequestExecutionOptions = {},
  ): Promise<MessagesJsonResult> {
    return this.dispatchWithFailover(req, opts, (target, cleanReq, cleanOpts) =>
      target.messages.createJson(cleanReq, cleanOpts),
    );
  }

  public async close(): Promise<void> {
    // underlying docks are closed by MultiDock.closeAll()
  }
}

export function wrapEngineAsCliDock(engine: CliDockServerEngine): CliDock {
  const httpServer = new ApiHttpServer(engine);
  let didInit = false;

  return {
    provider: engine.provider,
    events: engine.events,
    telemetry: engine.telemetry,
    engine,
    init: async () => {
      const snap = await engine.init();
      didInit = true;
      return snap;
    },
    refreshProbes: () => engine.refreshProbes(),
    updateConfig: (update: RuntimeConfigUpdate) => engine.updateConfig(update),
    quota: () => engine.quota(),
    refreshQuota: () => (engine.refreshQuota ? engine.refreshQuota() : Promise.resolve(engine.quota())),
    health: () => engine.health(),
    listen: async () => {
      if (!didInit) {
        await engine.init();
        didInit = true;
      }
      return httpServer.listen();
    },
    close: async () => {
      await httpServer.close();
      await engine.close();
    },
    auth: {
      status: () => engine.authStatus(),
      startLogin: (options?: AuthLoginOptions) => engine.startAuthLogin(options),
      logout: () => engine.authLogout(),
    },
    models: {
      list: () => engine.listModels(),
      get: (id: string) => engine.getModel(id),
    },
    messages: {
      create: (req: MessagesCreateRequest, opts?: RequestExecutionOptions) => {
        if (req.stream === true) {
          return engine.createMessageStream(req, opts);
        }
        return engine.createMessage(req, opts);
      },
      createJson: (req: MessagesCreateRequest, opts?: RequestExecutionOptions) => engine.createMessage(req, opts),
      createStream: (req: MessagesCreateRequest, opts?: RequestExecutionOptions) =>
        engine.createMessageStream(req, opts),
      countTokens: (req: Partial<MessagesCreateRequest>) => engine.countTokens(req),
    },
  };
}
