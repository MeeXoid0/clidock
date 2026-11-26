import type { ModelDefinition } from "../../model_catalog.ts";

function makeCodexModel(
  id: string,
  displayName: string,
  efforts: string[],
  description?: string,
): ModelDefinition {
  const createdAt = "2026-10-01T00:00:00Z";
  return {
    id,
    object: "model",
    created: 1790812800,
    created_at: createdAt,
    owned_by: "openai",
    provider: "codex",
    display_name: displayName,
    type: "model",
    ...(description ? { description } : {}),
    context_window: 400_000,
    max_output_tokens: 128_000,
    supported_efforts: efforts,
    input_modalities: ["text", "image", "audio"],
    output_modalities: ["text"],
  };
}

/**
 * Static baseline catalog for the Codex provider plus common OpenAI model IDs.
 * Automatically enriched at runtime with live catalog entries from the Codex daemon.
 */
export const DEFAULT_CODEX_STATIC_MODELS: readonly ModelDefinition[] = Object.freeze([
  makeCodexModel("gpt-6.2-sol", "GPT-6.2-Sol", ["low", "medium", "high", "xhigh", "max", "ultra"], "Fast, go-to model for coding and everyday work."),
  makeCodexModel("gpt-6.2-astra", "GPT-6.2-Astra", ["low", "medium", "high", "xhigh", "max", "ultra"]),
  makeCodexModel("gpt-6.1-terra", "GPT-6.1 Terra", ["low", "medium", "high", "xhigh", "max", "ultra"]),
  makeCodexModel("gpt-6.1-sol", "GPT-6.1-Sol", ["low", "medium", "high", "xhigh", "max", "ultra"]),
  makeCodexModel("gpt-6-astra", "GPT-6-Astra", ["low", "medium", "high", "xhigh", "max", "ultra"]),
  makeCodexModel("gpt-6-sol", "GPT-6-Sol", ["low", "medium", "high", "xhigh", "max", "ultra"]),
  makeCodexModel("gpt-6-luna", "GPT-6-Luna", ["low", "medium", "high", "xhigh", "max"]),
  makeCodexModel("gpt-5.6-sol", "GPT-5.6-Sol", ["low", "medium", "high", "xhigh", "max", "ultra"]),
  makeCodexModel("gpt-5.6-terra", "GPT-5.6-Terra", ["low", "medium", "high", "xhigh", "max", "ultra"]),
  makeCodexModel("gpt-5.6-luna", "GPT-5.6-Luna", ["low", "medium", "high", "xhigh", "max"]),
  makeCodexModel("gpt-5.5", "GPT-5.5", ["low", "medium", "high", "xhigh"]),
]);
