import fs from "node:fs";

export interface ModelCapabilities {
  streaming: boolean;
  thinking: boolean;
  effort: boolean;
  tools: boolean;
  web_search: boolean;
  json_schema: boolean;
  fast_mode: boolean;
  vision: boolean;
  document: boolean;
  audio: boolean;
}

export interface ModelDefinition {
  id: string;
  object: "model";
  created: number;
  created_at: string;
  owned_by: string;
  provider?: "claude" | "codex" | "agy";
  display_name: string;
  type: "model";
  description?: string;
  context_window?: number;
  max_output_tokens?: number;
  supported_efforts?: string[];
  input_modalities?: string[];
  output_modalities?: string[];
  capabilities?: ModelCapabilities;
}

export interface ModelCatalogConfig {
  provider?: "claude" | "codex" | "agy";
  ownedBy?: string;
  defaultStaticModels?: readonly ModelDefinition[];
  models?: ReadonlyArray<(Partial<ModelDefinition> & { id: string }) | string>;
  modelsFile?: string;
  availableModelsCsv?: string;
  allowUnlistedModels?: boolean;
}

export class ModelError extends Error {
  public readonly statusCode: number;
  public readonly errorType: string;

  constructor(statusCode: number, errorType: string, message: string) {
    super(message);
    this.name = "ModelError";
    this.statusCode = statusCode;
    this.errorType = errorType;
  }
}

// Allows standard Anthropic/OpenAI/Gemini model IDs, provider prefixes (claude/..., codex/..., agy/...), and [1m] extended-context suffixes
const VALID_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/\-[\]]{0,127}$/;

function defaultContextWindowForModel(id: string, provider: "claude" | "codex" | "agy"): number {
  if (id.endsWith("[1m]")) return 1_000_000;
  if (provider === "agy") {
    if (/^gemini-/i.test(id)) return 1_048_576;
    if (/^claude-.*(?:5-5|5-2|5-1)/i.test(id)) return 1_000_000;
    return 200_000;
  }
  if (provider === "codex") return 400_000;
  return /5-5|5-2|5-1/i.test(id) ? 1_000_000 : 200_000;
}

function isoToEpochSec(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 1767225600;
}

function defaultCapabilitiesForProvider(
  provider: "claude" | "codex" | "agy",
  inputModalities: readonly string[],
  fastMode: boolean = true,
): ModelCapabilities {
  return {
    streaming: true,
    thinking: true,
    effort: true,
    tools: true,
    web_search: provider === "claude" || provider === "codex",
    json_schema: true,
    fast_mode: fastMode && (provider === "claude" || provider === "codex"),
    vision: inputModalities.includes("image"),
    document: inputModalities.includes("document"),
    audio: inputModalities.includes("audio"),
  };
}

function makeClaudeModel(id: string, displayName: string, createdAt: string): ModelDefinition {
  const inputModalities = ["text", "image", "document"];
  const supportsFast = /opus-5-5|fable-5-2|^opus|^fable/i.test(id);
  return {
    id,
    object: "model",
    created: isoToEpochSec(createdAt),
    created_at: createdAt,
    owned_by: "anthropic",
    provider: "claude",
    display_name: displayName,
    type: "model",
    context_window: id.endsWith("[1m]") || /5-5|5-2|5-1/i.test(id) ? 1_000_000 : 200_000,
    max_output_tokens: 128_000,
    supported_efforts: ["low", "medium", "high", "xhigh", "max"],
    input_modalities: inputModalities,
    output_modalities: ["text"],
    capabilities: defaultCapabilitiesForProvider("claude", inputModalities, supportsFast),
  };
}

export const DEFAULT_CLAUDE_STATIC_MODELS: readonly ModelDefinition[] = Object.freeze([
  // Flagship 5.x & Fable generation (including [1m] 1M-context variants)
  makeClaudeModel("claude-fable-5-2", "Claude Fable 5.2", "2026-10-01T00:00:00Z"),
  makeClaudeModel("claude-fable-5-2[1m]", "Claude Fable 5.2 (1M Context)", "2026-10-01T00:00:00Z"),
  makeClaudeModel("claude-fable-5-1", "Claude Fable 5.1", "2026-08-01T00:00:00Z"),
  makeClaudeModel("claude-fable-5", "Claude Fable 5", "2026-06-01T00:00:00Z"),
  makeClaudeModel("claude-opus-5-5", "Claude Opus 5.5", "2026-09-01T00:00:00Z"),
  makeClaudeModel("claude-opus-5-5[1m]", "Claude Opus 5.5 (1M Context)", "2026-09-01T00:00:00Z"),
  makeClaudeModel("claude-opus-5", "Claude Opus 5", "2026-06-01T00:00:00Z"),
  makeClaudeModel("claude-sonnet-5-5", "Claude Sonnet 5.5", "2026-09-01T00:00:00Z"),
  makeClaudeModel("claude-sonnet-5-5[1m]", "Claude Sonnet 5.5 (1M Context)", "2026-09-01T00:00:00Z"),
  makeClaudeModel("claude-sonnet-5", "Claude Sonnet 5", "2026-06-01T00:00:00Z"),
  makeClaudeModel("claude-haiku-5-5", "Claude Haiku 5.5", "2026-09-01T00:00:00Z"),
  // 4.x generation
  makeClaudeModel("claude-opus-4-8", "Claude Opus 4.8", "2026-05-01T00:00:00Z"),
  makeClaudeModel("claude-opus-4-7", "Claude Opus 4.7", "2026-04-01T00:00:00Z"),
  makeClaudeModel("claude-opus-4-6", "Claude Opus 4.6", "2026-02-01T00:00:00Z"),
  makeClaudeModel("claude-opus-4-6[1m]", "Claude Opus 4.6 (1M Context)", "2026-02-01T00:00:00Z"),
  makeClaudeModel("claude-sonnet-4-6", "Claude Sonnet 4.6", "2026-02-01T00:00:00Z"),
  makeClaudeModel("claude-sonnet-4-6[1m]", "Claude Sonnet 4.6 (1M Context)", "2026-02-01T00:00:00Z"),
  makeClaudeModel("claude-opus-4-5", "Claude Opus 4.5", "2025-11-01T00:00:00Z"),
  makeClaudeModel("claude-opus-4-5-20251101", "Claude Opus 4.5 (2025-11-01)", "2025-11-01T00:00:00Z"),
  makeClaudeModel("claude-sonnet-4-5", "Claude Sonnet 4.5", "2025-09-29T00:00:00Z"),
  makeClaudeModel("claude-sonnet-4-5-20250929", "Claude Sonnet 4.5 (2025-09-29)", "2025-09-29T00:00:00Z"),
  makeClaudeModel("claude-haiku-4-5", "Claude Haiku 4.5", "2025-10-01T00:00:00Z"),
  makeClaudeModel("claude-haiku-4-5-20251001", "Claude Haiku 4.5 (2025-10-01)", "2025-10-01T00:00:00Z"),
  makeClaudeModel("claude-opus-4-1", "Claude Opus 4.1", "2025-08-05T00:00:00Z"),
  makeClaudeModel("claude-opus-4-20250514", "Claude Opus 4 (2025-05-14)", "2025-05-14T00:00:00Z"),
  makeClaudeModel("claude-sonnet-4-20250514", "Claude Sonnet 4 (2025-05-14)", "2025-05-14T00:00:00Z"),
  makeClaudeModel("claude-3-7-sonnet-20250219", "Claude 3.7 Sonnet (2025-02-19)", "2025-02-19T00:00:00Z"),
  makeClaudeModel("claude-3-5-sonnet-20241022", "Claude 3.5 Sonnet (2024-10-22)", "2024-10-22T00:00:00Z"),
  makeClaudeModel("claude-3-5-haiku-20241022", "Claude 3.5 Haiku (2024-10-22)", "2024-10-22T00:00:00Z"),
  // Subscription aliases
  makeClaudeModel("fable", "Claude Fable (Latest Alias)", "2026-10-01T00:00:00Z"),
  makeClaudeModel("fable[1m]", "Claude Fable 1M (Latest Alias)", "2026-10-01T00:00:00Z"),
  makeClaudeModel("opus", "Claude Opus (Latest Alias)", "2026-01-01T00:00:00Z"),
  makeClaudeModel("opus[1m]", "Claude Opus 1M (Latest Alias)", "2026-01-01T00:00:00Z"),
  makeClaudeModel("sonnet", "Claude Sonnet (Latest Alias)", "2026-01-01T00:00:00Z"),
  makeClaudeModel("sonnet[1m]", "Claude Sonnet 1M (Latest Alias)", "2026-01-01T00:00:00Z"),
  makeClaudeModel("haiku", "Claude Haiku (Latest Alias)", "2026-01-01T00:00:00Z"),
  makeClaudeModel("opusplan", "Claude Opus Plan Hybrid", "2026-01-01T00:00:00Z"),
]);

export function normalizeModelEntry(
  entry: (Partial<ModelDefinition> & { id: string }) | string,
  defaults?: { provider?: "claude" | "codex" | "agy"; ownedBy?: string },
): ModelDefinition | null {
  const provider = defaults?.provider ?? "claude";
  const ownedBy =
    defaults?.ownedBy ?? (provider === "codex" ? "openai" : provider === "agy" ? "google-antigravity" : "anthropic");

  if (typeof entry === "string") {
    const id = entry.trim();
    if (!id || !VALID_MODEL_ID_RE.test(id)) return null;
    const createdAt = "2026-01-01T00:00:00Z";
    const mods = provider === "codex" ? ["text", "image", "audio"] : provider === "agy" ? ["text", "image", "document", "audio"] : ["text", "image", "document"];
    return {
      id,
      object: "model",
      created: isoToEpochSec(createdAt),
      created_at: createdAt,
      owned_by: ownedBy,
      provider,
      display_name: id,
      type: "model",
      context_window: defaultContextWindowForModel(id, provider),
      max_output_tokens: 128_000,
      supported_efforts: ["low", "medium", "high", "xhigh", "max"],
      input_modalities: mods,
      output_modalities: ["text"],
      capabilities: defaultCapabilitiesForProvider(provider, mods),
    };
  }
  if (!entry || typeof entry !== "object" || typeof entry.id !== "string") return null;
  const id = entry.id.trim();
  if (!id || !VALID_MODEL_ID_RE.test(id)) return null;
  const createdAt =
    typeof entry.created_at === "string" && entry.created_at.trim() ? entry.created_at.trim() : "2026-01-01T00:00:00Z";
  const resolvedProv = entry.provider ?? provider;
  const inputMods = entry.input_modalities
    ? [...entry.input_modalities]
    : resolvedProv === "codex"
      ? ["text", "image", "audio"]
      : resolvedProv === "agy"
        ? ["text", "image", "document", "audio"]
        : ["text", "image", "document"];
  return {
    id,
    object: "model",
    created: typeof entry.created === "number" ? entry.created : isoToEpochSec(createdAt),
    created_at: createdAt,
    owned_by: typeof entry.owned_by === "string" && entry.owned_by ? entry.owned_by : ownedBy,
    provider: resolvedProv,
    display_name:
      typeof entry.display_name === "string" && entry.display_name.trim() ? entry.display_name.trim() : id,
    type: "model",
    ...(entry.description ? { description: entry.description } : {}),
    context_window: entry.context_window ?? defaultContextWindowForModel(id, resolvedProv),
    max_output_tokens: entry.max_output_tokens ?? 128_000,
    supported_efforts: entry.supported_efforts ? [...entry.supported_efforts] : ["low", "medium", "high", "xhigh", "max"],
    input_modalities: inputMods,
    output_modalities: entry.output_modalities ? [...entry.output_modalities] : ["text"],
    capabilities: entry.capabilities ? { ...entry.capabilities } : defaultCapabilitiesForProvider(resolvedProv, inputMods),
  };
}

function loadModelsFromFile(
  filePath: string,
  defaults?: { provider?: "claude" | "codex" | "agy"; ownedBy?: string },
): ModelDefinition[] {
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  const arr = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).data)
      ? ((parsed as Record<string, unknown>).data as unknown[])
      : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).models)
        ? ((parsed as Record<string, unknown>).models as unknown[])
        : [];
  const results: ModelDefinition[] = [];
  for (const item of arr) {
    const norm = normalizeModelEntry(item as (Partial<ModelDefinition> & { id: string }) | string, defaults);
    if (norm) results.push(norm);
  }
  return results;
}

export function applyContext1mSuffix(modelId: string): string {
  if (modelId.endsWith("[1m]")) return modelId;
  return `${modelId}[1m]`;
}

export class ModelCatalog {
  private models: ModelDefinition[];
  private byId: Map<string, ModelDefinition>;
  private allowUnlistedModels: boolean;
  private readonly provider: "claude" | "codex" | "agy";
  private readonly ownedBy: string;
  private readonly defaultStaticModels: readonly ModelDefinition[];

  constructor(config: ModelCatalogConfig = {}) {
    this.provider = config.provider ?? "claude";
    this.ownedBy =
      config.ownedBy ??
      (this.provider === "codex" ? "openai" : this.provider === "agy" ? "google-antigravity" : "anthropic");
    this.defaultStaticModels = config.defaultStaticModels ?? DEFAULT_CLAUDE_STATIC_MODELS;
    this.allowUnlistedModels = config.allowUnlistedModels === true;
    this.models = [];
    this.byId = new Map();
    this.reload(config);
  }

  public reload(config: ModelCatalogConfig): void {
    if (config.allowUnlistedModels !== undefined) {
      this.allowUnlistedModels = config.allowUnlistedModels === true;
    }

    const defaults = { provider: this.provider, ownedBy: this.ownedBy };
    let resolved: ModelDefinition[] = [];
    if (config.models && config.models.length > 0) {
      for (const item of config.models) {
        const norm = normalizeModelEntry(item, defaults);
        if (norm) resolved.push(norm);
      }
    } else if (config.modelsFile && config.modelsFile.trim().length > 0) {
      resolved = loadModelsFromFile(config.modelsFile.trim(), defaults);
    } else if (config.availableModelsCsv && config.availableModelsCsv.trim().length > 0) {
      for (const tok of config.availableModelsCsv.split(",")) {
        const norm = normalizeModelEntry(tok, defaults);
        if (norm) resolved.push(norm);
      }
    }

    if (resolved.length === 0) {
      resolved = this.defaultStaticModels.map((m) => ({ ...m }));
    }

    const dedup = new Map<string, ModelDefinition>();
    for (const m of resolved) {
      if (!dedup.has(m.id)) {
        dedup.set(m.id, m);
      }
    }

    this.models = [...dedup.values()];
    this.byId = dedup;
  }

  public mergeDiscoveredModels(discovered: readonly ModelDefinition[]): void {
    const dedup = new Map<string, ModelDefinition>();
    for (const d of discovered) {
      const norm = normalizeModelEntry(d, { provider: this.provider, ownedBy: this.ownedBy });
      if (norm) dedup.set(norm.id, norm);
    }
    for (const existing of this.models) {
      if (!dedup.has(existing.id)) {
        dedup.set(existing.id, existing);
      }
    }
    this.models = [...dedup.values()];
    this.byId = dedup;
  }

  public list(): {
    object: "list";
    data: ModelDefinition[];
    has_more: boolean;
    first_id: string | null;
    last_id: string | null;
  } {
    return {
      object: "list",
      data: this.models.map((m) => ({ ...m })),
      has_more: false,
      first_id: this.models.length > 0 ? this.models[0].id : null,
      last_id: this.models.length > 0 ? this.models[this.models.length - 1].id : null,
    };
  }

  public get(id: string): ModelDefinition | null {
    const found = this.byId.get(id);
    if (found) return { ...found };
    if (this.allowUnlistedModels && VALID_MODEL_ID_RE.test(id)) {
      return normalizeModelEntry(id, { provider: this.provider, ownedBy: this.ownedBy });
    }
    return null;
  }

  public validate(modelId: unknown): string {
    if (typeof modelId !== "string" || modelId.trim().length === 0) {
      throw new ModelError(400, "invalid_request_error", "Field 'model' is required and must be a non-empty string.");
    }
    const id = modelId.trim();
    if (!VALID_MODEL_ID_RE.test(id)) {
      throw new ModelError(400, "invalid_request_error", `Invalid model identifier syntax: ${JSON.stringify(id)}`);
    }
    const baseWithout1m = id.endsWith("[1m]") ? id.slice(0, -4) : id;
    if (!this.allowUnlistedModels && !this.byId.has(id) && !this.byId.has(baseWithout1m)) {
      throw new ModelError(
        404,
        "not_found_error",
        `Model '${id}' is not in the configured model catalog. Query GET /v1/models or enable allowUnlistedModels / compat profile.`,
      );
    }
    return id;
  }
}
