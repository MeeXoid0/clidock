import type { ModelDefinition } from "../../model_catalog.ts";

function makeAgyModel(
  id: string,
  displayName: string,
  efforts: string[],
  contextWindow: number = 200_000,
  description?: string,
): ModelDefinition {
  const createdAt = "2026-11-01T00:00:00Z";
  return {
    id,
    object: "model",
    created: 1793491200,
    created_at: createdAt,
    owned_by: "google-antigravity",
    provider: "agy",
    display_name: displayName,
    type: "model",
    context_window: contextWindow,
    max_output_tokens: 65_536,
    supported_efforts: efforts,
    input_modalities: id.startsWith("claude-") ? ["text", "image", "document"] : ["text", "image", "document", "audio"],
    output_modalities: ["text"],
    ...(description ? { description } : {}),
  };
}

/**
 * Static baseline catalog for Antigravity subscription models.
 * Automatically enriched at runtime via isolated model discovery and session config options.
 */
export const DEFAULT_AGY_STATIC_MODELS: readonly ModelDefinition[] = Object.freeze([
  // Gemini 4 Family (1,048,576 token context window verified via ACP usage_update.size)
  makeAgyModel("gemini-4-neon", "Gemini 4 Neon", ["low", "medium", "high", "xhigh"], 1_048_576, "Flagship deep-reasoning Gemini 4 model (1M context)."),
  makeAgyModel("gemini-4-neon-xhigh", "Gemini 4 Neon (XHigh)", ["xhigh"], 1_048_576),
  makeAgyModel("gemini-4-carbon", "Gemini 4 Carbon", ["low", "medium", "high"], 1_048_576, "Balanced Gemini 4 coding & general model (1M context)."),
  makeAgyModel("gemini-4-hydrogen", "Gemini 4 Hydrogen", ["low", "medium", "high", "xhigh"], 1_048_576, "Fast Gemini 4 model available across all Antigravity tiers (1M context)."),
  // Multi-Agent Orchestrator
  makeAgyModel("gemini-pro-orchestrator", "Orchestrator (Gemini 4)", ["low", "medium", "high", "xhigh"], 1_048_576, "Plan-and-execute multi-agent orchestrator."),
  // Anthropic Models included with Antigravity Subscription
  makeAgyModel("claude-opus-5-5-thinking", "Claude Opus 5.5 (Antigravity Thinking)", ["low", "medium", "high", "max"], 200_000),
  makeAgyModel("claude-sonnet-5-5-thinking", "Claude Sonnet 5.5 (Antigravity Thinking)", ["low", "medium", "high", "max"], 200_000),
  // Gemini 3.x / API Key / Enterprise Models
  makeAgyModel("gemini-3.1-pro", "Gemini 3.1 Pro", ["low", "medium", "high"], 1_048_576),
  makeAgyModel("gemini-3.5-flash", "Gemini 3.5 Flash", ["low", "medium", "high"], 1_048_576),
  makeAgyModel("gemini-3-pro", "Gemini 3 Pro", ["low", "high"], 1_048_576),
  makeAgyModel("gemini-3-flash", "Gemini 3 Flash", ["low", "medium", "high"], 1_048_576),
]);
