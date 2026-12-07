import type { ModelDefinition } from "../model_catalog.ts";
import type { ProviderId } from "./types.ts";

export interface VirtualAliasSpec {
  id: string;
  description: string;
  candidates: ReadonlyArray<{ provider: ProviderId; model: string }>;
}

/**
 * Smart default virtual tier aliases automatically resolved against whichever
 * providers are currently enabled on the MultiDock gateway.
 */
export const DEFAULT_VIRTUAL_TIER_ALIASES: readonly VirtualAliasSpec[] = [
  {
    id: "clidock/fast",
    description: "Virtual fast tier (auto-maps to fastest enabled subscription model)",
    candidates: [
      { provider: "claude", model: "claude-haiku-4-5" },
      { provider: "codex", model: "gpt-5.1-codex-mini" },
      { provider: "agy", model: "gemini-4-hydrogen" },
    ],
  },
  {
    id: "clidock/smart",
    description: "Virtual flagship tier (auto-maps to primary coding/general model)",
    candidates: [
      { provider: "claude", model: "claude-sonnet-4-6" },
      { provider: "codex", model: "gpt-6.2-sol" },
      { provider: "agy", model: "gemini-4-carbon" },
    ],
  },
  {
    id: "clidock/reasoning",
    description: "Virtual deep-reasoning tier (auto-maps to flagship reasoning model)",
    candidates: [
      { provider: "claude", model: "claude-opus-5-5" },
      { provider: "codex", model: "gpt-6.2-sol" },
      { provider: "agy", model: "claude-opus-5-5-thinking" },
    ],
  },
];

export function parseModelAliasesEnv(raw?: string): Record<string, string> {
  if (!raw || !raw.trim()) return {};
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === "string" && k.trim() && v.trim()) {
            out[k.trim()] = v.trim();
          }
        }
        return out;
      }
    } catch {
      return {};
    }
  }
  const out: Record<string, string> = {};
  for (const part of trimmed.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k && v) out[k] = v;
  }
  return out;
}

/**
 * Resolves custom model aliases (case-insensitive) and built-in virtual tier aliases
 * (`clidock/fast`, `clidock/smart`, `clidock/reasoning`) with cycle protection.
 */
export function resolveModelAlias(
  rawModel: string,
  enabledProviders: ReadonlySet<ProviderId>,
  customAliases?: Readonly<Record<string, string>>,
  enableDefaultAliases: boolean = true,
): { resolvedModel: string; aliasApplied: string | null } {
  const trimmed = (rawModel ?? "").trim();
  if (!trimmed) return { resolvedModel: trimmed, aliasApplied: null };

  // Build normalized lookup table (custom aliases always take precedence over defaults)
  const lookup = new Map<string, string>();
  if (enableDefaultAliases) {
    for (const tier of DEFAULT_VIRTUAL_TIER_ALIASES) {
      const pick = tier.candidates.find((c) => enabledProviders.has(c.provider));
      if (pick) {
        lookup.set(tier.id.toLowerCase(), `${pick.provider}/${pick.model}`);
      }
    }
  }
  if (customAliases) {
    for (const [k, v] of Object.entries(customAliases)) {
      if (k.trim() && v.trim()) {
        lookup.set(k.trim().toLowerCase(), v.trim());
      }
    }
  }

  let current = trimmed;
  let firstAlias: string | null = null;
  const visited = new Set<string>();

  for (let hop = 0; hop < 8; hop += 1) {
    const key = current.toLowerCase();
    if (visited.has(key)) break;
    visited.add(key);

    const next = lookup.get(key);
    if (!next || next.toLowerCase() === key) break;
    if (!firstAlias) firstAlias = current;
    current = next;
  }

  return {
    resolvedModel: current,
    aliasApplied: firstAlias ? `${firstAlias}->${current}` : null,
  };
}

/**
 * Synthesizes `ModelDefinition` entries for configured virtual and custom aliases so
 * clients polling `GET /v1/models` (Cursor, Cherry Studio, Raycast, Cline) see them directly.
 */
export function buildAliasModelDefinitions(
  enabledProviders: ReadonlySet<ProviderId>,
  customAliases?: Readonly<Record<string, string>>,
  enableDefaultAliases: boolean = true,
): ModelDefinition[] {
  const defs: ModelDefinition[] = [];
  const seen = new Set<string>();

  const pushAlias = (id: string, target: string, desc: string): void => {
    const key = id.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const targetPrefix = target.split("/")[0]?.toLowerCase();
    const resolvedProvider: ProviderId | undefined =
      targetPrefix === "claude" || targetPrefix === "codex" || targetPrefix === "agy" ? targetPrefix : undefined;
    defs.push({
      id,
      object: "model",
      created: 1796000000,
      created_at: "2026-12-01T00:00:00Z",
      owned_by: "clidock-alias",
      ...(resolvedProvider ? { provider: resolvedProvider } : {}),
      display_name: `${id} → ${target}`,
      description: desc,
      type: "model",
    });
  };

  if (customAliases) {
    for (const [aliasId, target] of Object.entries(customAliases)) {
      if (!aliasId.trim() || !target.trim()) continue;
      pushAlias(aliasId.trim(), target.trim(), `User model alias resolving to ${target.trim()}`);
    }
  }

  if (enableDefaultAliases) {
    for (const tier of DEFAULT_VIRTUAL_TIER_ALIASES) {
      const pick = tier.candidates.find((c) => enabledProviders.has(c.provider));
      if (pick) {
        pushAlias(tier.id, `${pick.provider}/${pick.model}`, tier.description);
      }
    }
  }

  return defs;
}
