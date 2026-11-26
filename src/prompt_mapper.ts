import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export class PromptMappingError extends Error {
  public readonly statusCode: number;
  public readonly errorType: string;

  constructor(statusCode: number, errorType: string, message: string) {
    super(message);
    this.name = "PromptMappingError";
    this.statusCode = statusCode;
    this.errorType = errorType;
  }
}

export interface TextContentBlock {
  type: "text";
  text: string;
  cache_control?: unknown;
}

export interface ImageContentBlock {
  type: "image";
  source: Record<string, unknown>;
  cache_control?: unknown;
}

export interface DocumentContentBlock {
  type: "document";
  source: Record<string, unknown>;
  title?: string;
  context?: string;
  citations?: unknown;
  cache_control?: unknown;
}

export interface AudioContentBlock {
  type: "audio";
  source: Record<string, unknown>;
  format?: string;
  transcript?: string;
  title?: string;
}

export interface ToolUseContentBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
  cache_control?: unknown;
}

export interface ToolResultContentBlock {
  type: "tool_result";
  tool_use_id: string;
  content?: string | Array<Record<string, unknown>>;
  is_error?: boolean;
  cache_control?: unknown;
}

export interface ThinkingContentBlock {
  type: "thinking" | "redacted_thinking";
  thinking?: string;
  signature?: string;
  data?: string;
}

export type AnthropicContentBlock =
  | TextContentBlock
  | ImageContentBlock
  | DocumentContentBlock
  | AudioContentBlock
  | ToolUseContentBlock
  | ToolResultContentBlock
  | ThinkingContentBlock
  | Record<string, unknown>;

export interface AnthropicMessageParam {
  role: "user" | "assistant";
  content: string | AnthropicContentBlock[];
}

export type SystemPromptInput = string | Array<{ type: string; text?: string; cache_control?: unknown }> | undefined | null;

export interface MappedPrompt {
  systemPrompt?: string;
  systemPromptFile?: string;
  systemByteLength: number;
  stdinNdjsonLine: string;
  cleanupPaths: string[];
  assistantPrefillPrefix?: string;
}

export interface MapPromptOptions {
  system?: SystemPromptInput;
  systemSuffixDirective?: string;
  messages: unknown;
  tmpDir: string;
  mode: "stateless" | "delta";
  allowSystemPromptFile: boolean;
  /** Default true (verified natively supported via stream-json). Set false to force 400. */
  allowMultimodal?: boolean;
  /** Emulate trailing non-empty assistant prefill instead of rejecting with 400. */
  allowAssistantPrefill?: boolean;
  systemSpillThresholdBytes?: number;
}

const DEFAULT_SYSTEM_SPILL_BYTES = 8192;

export function normalizeSystemPrompt(system: SystemPromptInput): string {
  if (system === undefined || system === null) {
    return "";
  }
  if (typeof system === "string") {
    return system;
  }
  if (!Array.isArray(system)) {
    throw new PromptMappingError(400, "invalid_request_error", "Field 'system' must be a string or an array of text blocks.");
  }
  const parts: string[] = [];
  for (let i = 0; i < system.length; i += 1) {
    const block = system[i];
    if (!block || typeof block !== "object") {
      throw new PromptMappingError(400, "invalid_request_error", `system[${i}] must be an object.`);
    }
    if (block.type !== "text" || typeof block.text !== "string") {
      throw new PromptMappingError(
        400,
        "invalid_request_error",
        `Unsupported system block type '${String(block.type)}' at system[${i}]. Only 'text' blocks are supported.`,
      );
    }
    parts.push(block.text);
  }
  return parts.join("\n\n");
}

function validateMediaSource(
  block: Record<string, unknown>,
  kind: "image" | "document" | "audio",
  location: string,
): Record<string, unknown> {
  const src = block.source;
  if (!src || typeof src !== "object" || Array.isArray(src)) {
    throw new PromptMappingError(400, "invalid_request_error", `${kind} block at ${location} requires an object 'source'.`);
  }
  const srcObj = src as Record<string, unknown>;
  const srcType = srcObj.type;
  if (srcType === "base64") {
    if (typeof srcObj.media_type !== "string" || typeof srcObj.data !== "string" || srcObj.data.length === 0) {
      throw new PromptMappingError(
        400,
        "invalid_request_error",
        `${kind} base64 source at ${location} requires non-empty string 'media_type' and 'data'.`,
      );
    }
  } else if (srcType === "url") {
    if (typeof srcObj.url !== "string" || srcObj.url.length === 0) {
      throw new PromptMappingError(400, "invalid_request_error", `${kind} url source at ${location} requires string 'url'.`);
    }
  } else if (kind === "document" && srcType === "text") {
    if (typeof srcObj.data !== "string") {
      throw new PromptMappingError(400, "invalid_request_error", `document text source at ${location} requires string 'data'.`);
    }
  } else if (kind === "document" && srcType === "content") {
    if (srcObj.content === undefined) {
      throw new PromptMappingError(400, "invalid_request_error", `document content source at ${location} requires 'content'.`);
    }
  } else if (srcType === "file") {
    if (typeof srcObj.file_id !== "string" || srcObj.file_id.length === 0) {
      throw new PromptMappingError(400, "invalid_request_error", `${kind} file source at ${location} requires string 'file_id'.`);
    }
  } else {
    throw new PromptMappingError(
      400,
      "invalid_request_error",
      `Invalid ${kind}.source.type '${String(srcType)}' at ${location}.`,
    );
  }
  return srcObj;
}

function validateAndNormalizeBlocks(
  content: unknown,
  role: "user" | "assistant",
  msgIdx: number,
  allowMultimodal: boolean,
): AnthropicContentBlock[] {
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  if (!Array.isArray(content) || content.length === 0) {
    throw new PromptMappingError(
      400,
      "invalid_request_error",
      `messages[${msgIdx}].content must be a non-empty string or non-empty content block array.`,
    );
  }

  const normalized: AnthropicContentBlock[] = [];
  for (let i = 0; i < content.length; i += 1) {
    const loc = `messages[${msgIdx}].content[${i}]`;
    const raw = content[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new PromptMappingError(400, "invalid_request_error", `${loc} must be an object.`);
    }
    const block = raw as Record<string, unknown>;
    const bType = block.type;

    if (bType === "image") {
      if (!allowMultimodal) {
        throw new PromptMappingError(400, "invalid_request_error", `Content block type 'image' at ${loc} is disabled.`);
      }
      if (role !== "user") {
        throw new PromptMappingError(400, "invalid_request_error", `image block at ${loc} is only valid in user messages.`);
      }
      const src = validateMediaSource(block, "image", loc);
      normalized.push({ type: "image", source: src });
    } else if (bType === "document") {
      if (!allowMultimodal) {
        throw new PromptMappingError(400, "invalid_request_error", `Content block type 'document' at ${loc} is disabled.`);
      }
      if (role !== "user") {
        throw new PromptMappingError(400, "invalid_request_error", `document block at ${loc} is only valid in user messages.`);
      }
      const src = validateMediaSource(block, "document", loc);
      const docBlock: DocumentContentBlock = { type: "document", source: src };
      if (typeof block.title === "string") docBlock.title = block.title;
      if (typeof block.context === "string") docBlock.context = block.context;
      if (block.citations !== undefined && block.citations !== null) docBlock.citations = block.citations;
      normalized.push(docBlock);
    } else if (bType === "audio") {
      if (!allowMultimodal) {
        throw new PromptMappingError(400, "invalid_request_error", `Content block type 'audio' at ${loc} is disabled.`);
      }
      if (role !== "user") {
        throw new PromptMappingError(400, "invalid_request_error", `audio block at ${loc} is only valid in user messages.`);
      }
      const src = validateMediaSource(block, "audio", loc);
      const audioBlock: AudioContentBlock = { type: "audio", source: src };
      if (typeof block.format === "string") audioBlock.format = block.format;
      if (typeof block.transcript === "string") audioBlock.transcript = block.transcript;
      if (typeof block.title === "string") audioBlock.title = block.title;
      normalized.push(audioBlock);
    } else if (bType === "text") {
      if (typeof block.text !== "string") {
        throw new PromptMappingError(400, "invalid_request_error", `Text block at ${loc} must have string 'text'.`);
      }
      normalized.push({ type: "text", text: block.text });
    } else if (bType === "tool_use" || bType === "server_tool_use") {
      if (role !== "assistant") {
        throw new PromptMappingError(400, "invalid_request_error", `tool_use block at ${loc} is only valid in assistant messages.`);
      }
      if (typeof block.id !== "string" || typeof block.name !== "string") {
        throw new PromptMappingError(400, "invalid_request_error", `tool_use block at ${loc} requires string 'id' and 'name'.`);
      }
      const inputObj =
        block.input && typeof block.input === "object" && !Array.isArray(block.input)
          ? (block.input as Record<string, unknown>)
          : {};
      normalized.push({ type: "tool_use", id: block.id, name: block.name, input: inputObj });
    } else if (bType === "tool_result" || bType === "web_search_tool_result") {
      if (role !== "user" && bType === "tool_result") {
        throw new PromptMappingError(400, "invalid_request_error", `tool_result block at ${loc} is only valid in user messages.`);
      }
      if (bType === "web_search_tool_result") {
        normalized.push({ type: "text", text: JSON.stringify(block.content ?? "") });
        continue;
      }
      if (typeof block.tool_use_id !== "string" || block.tool_use_id.length === 0) {
        throw new PromptMappingError(400, "invalid_request_error", `tool_result block at ${loc} requires string 'tool_use_id'.`);
      }
      if (Array.isArray(block.content)) {
        for (let j = 0; j < block.content.length; j += 1) {
          const sub = block.content[j];
          if (sub && typeof sub === "object") {
            const sb = sub as Record<string, unknown>;
            if (sb.type === "image" || sb.type === "document") {
              if (!allowMultimodal) {
                throw new PromptMappingError(
                  400,
                  "invalid_request_error",
                  `Nested '${sb.type}' content inside tool_result at ${loc} is disabled.`,
                );
              }
              validateMediaSource(sb, sb.type, `${loc}.content[${j}]`);
            }
          }
        }
      }
      normalized.push({
        type: "tool_result",
        tool_use_id: block.tool_use_id,
        content: block.content as string | Array<Record<string, unknown>> | undefined,
        is_error: block.is_error === true,
      });
    } else if (bType === "thinking" || bType === "redacted_thinking") {
      normalized.push(block);
    } else {
      throw new PromptMappingError(
        400,
        "invalid_request_error",
        `Unsupported content block type '${String(bType)}' at ${loc}.`,
      );
    }
  }
  return normalized;
}

export interface ValidatedMessagesResult {
  messages: Array<{ role: "user" | "assistant"; blocks: AnthropicContentBlock[] }>;
  assistantPrefillPrefix?: string;
}

export function validateMessages(
  rawMessages: unknown,
  opts?: { allowMultimodal?: boolean; allowAssistantPrefill?: boolean },
): ValidatedMessagesResult {
  const allowMultimodal = opts?.allowMultimodal !== false;
  const allowAssistantPrefill = opts?.allowAssistantPrefill === true;

  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw new PromptMappingError(400, "invalid_request_error", "Field 'messages' must be a non-empty array.");
  }

  const parsed: Array<{ role: "user" | "assistant"; blocks: AnthropicContentBlock[] }> = [];
  for (let i = 0; i < rawMessages.length; i += 1) {
    const item = rawMessages[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new PromptMappingError(400, "invalid_request_error", `messages[${i}] must be an object.`);
    }
    const obj = item as Record<string, unknown>;
    if (obj.role !== "user" && obj.role !== "assistant") {
      throw new PromptMappingError(
        400,
        "invalid_request_error",
        `messages[${i}].role must be 'user' or 'assistant' (got '${String(obj.role)}').`,
      );
    }
    const blocks = validateAndNormalizeBlocks(obj.content, obj.role, i, allowMultimodal);
    parsed.push({ role: obj.role, blocks });
  }

  // Strip trailing empty/whitespace-only assistant turn if client appended an empty placeholder
  while (parsed.length > 1 && parsed[parsed.length - 1].role === "assistant") {
    const last = parsed[parsed.length - 1];
    const onlyEmptyText = last.blocks.every(
      (b) => (b as Record<string, unknown>).type === "text" && String((b as Record<string, unknown>).text ?? "").trim() === "",
    );
    if (onlyEmptyText) {
      parsed.pop();
    } else {
      break;
    }
  }

  let assistantPrefillPrefix: string | undefined;
  if (parsed[parsed.length - 1].role === "assistant") {
    if (!allowAssistantPrefill) {
      throw new PromptMappingError(
        400,
        "invalid_request_error",
        "Assistant message prefill (ending messages[] with role 'assistant') is not supported in strict mode. Enable compat profile to emulate assistant prefill.",
      );
    }
    const prefillTurn = parsed.pop()!;
    if (parsed.length === 0) {
      throw new PromptMappingError(400, "invalid_request_error", "Messages cannot consist solely of an assistant turn.");
    }
    assistantPrefillPrefix = prefillTurn.blocks
      .filter((b) => (b as Record<string, unknown>).type === "text")
      .map((b) => String((b as Record<string, unknown>).text ?? ""))
      .join("");
  }

  return { messages: parsed, assistantPrefillPrefix };
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Prevents literal closing delimiter tags in code/chat from breaking <conversation_history> framing.
 */
function escapeHistoryDelimiters(text: string): string {
  return text.replace(/<\/(conversation_history|turn|tool_call|tool_result)>/gi, "<\\/$1>");
}

function extractToolResultTextAndMedia(content: unknown): {
  text: string;
  mediaBlocks: Array<Record<string, unknown>>;
} {
  if (content === undefined || content === null) return { text: "", mediaBlocks: [] };
  if (typeof content === "string") return { text: content, mediaBlocks: [] };
  if (Array.isArray(content)) {
    const pieces: string[] = [];
    const mediaBlocks: Array<Record<string, unknown>> = [];
    for (const part of content) {
      if (part && typeof part === "object") {
        const p = part as Record<string, unknown>;
        if (p.type === "text" && typeof p.text === "string") {
          pieces.push(p.text);
        } else if (p.type === "image" || p.type === "document" || p.type === "audio") {
          mediaBlocks.push(p);
          pieces.push(`[Attached ${String(p.type)}]`);
        } else {
          pieces.push(JSON.stringify(p));
        }
      } else {
        pieces.push(String(part));
      }
    }
    return { text: pieces.join("\n"), mediaBlocks };
  }
  return { text: JSON.stringify(content), mediaBlocks: [] };
}

function renderBlocksWithMedia(blocks: readonly AnthropicContentBlock[]): {
  text: string;
  mediaBlocks: Array<Record<string, unknown>>;
} {
  const out: string[] = [];
  const mediaBlocks: Array<Record<string, unknown>> = [];

  for (const b of blocks) {
    const block = b as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") {
      out.push(escapeHistoryDelimiters(block.text));
    } else if (block.type === "image" || block.type === "document" || block.type === "audio") {
      mediaBlocks.push(block);
    } else if (block.type === "tool_use") {
      const id = escapeXmlAttr(String(block.id ?? ""));
      const name = escapeXmlAttr(String(block.name ?? ""));
      const inputJson = escapeHistoryDelimiters(JSON.stringify(block.input ?? {}));
      out.push(`<tool_call id="${id}" name="${name}">${inputJson}</tool_call>`);
    } else if (block.type === "tool_result") {
      const id = escapeXmlAttr(String(block.tool_use_id ?? ""));
      const isErr = block.is_error === true ? "true" : "false";
      const extracted = extractToolResultTextAndMedia(block.content);
      mediaBlocks.push(...extracted.mediaBlocks);
      out.push(`<tool_result tool_use_id="${id}" is_error="${isErr}">${escapeHistoryDelimiters(extracted.text)}</tool_result>`);
    }
  }

  return { text: out.join("\n"), mediaBlocks };
}

/**
 * Builds the `stream-json` user `content[]` block array in stateless mode,
 * preserving native `image` and `document` blocks directly alongside flattened text/tool history.
 */
export function buildStatelessContentBlocks(
  messages: ReadonlyArray<{ role: "user" | "assistant"; blocks: AnthropicContentBlock[] }>,
  assistantPrefillPrefix?: string,
): Array<Record<string, unknown>> {
  // Fast path: single user turn with no tool_result blocks -> preserve exact sequence of text/image/document blocks
  if (messages.length === 1 && messages[0].role === "user") {
    const blocks = messages[0].blocks;
    const isDirectUserBlocks = blocks.every((b) => {
      const t = (b as Record<string, unknown>).type;
      return t === "text" || t === "image" || t === "document" || t === "audio";
    });
    if (isDirectUserBlocks) {
      const out = blocks.map((b) => ({ ...(b as Record<string, unknown>) }));
      if (assistantPrefillPrefix && assistantPrefillPrefix.length > 0) {
        out.push({
          type: "text",
          text: `\nContinue the assistant reply directly right after this exact opening prefix (do NOT repeat the prefix itself): ${JSON.stringify(assistantPrefillPrefix)}`,
        });
      }
      return out;
    }
  }

  const outBlocks: Array<Record<string, unknown>> = [];
  const textBuffer: string[] = [];

  const flushText = (): void => {
    if (textBuffer.length > 0) {
      outBlocks.push({ type: "text", text: textBuffer.join("\n") });
      textBuffer.length = 0;
    }
  };

  if (messages.length > 1) {
    textBuffer.push("<conversation_history>");
    for (let i = 0; i < messages.length - 1; i += 1) {
      const m = messages[i];
      const rendered = renderBlocksWithMedia(m.blocks);
      textBuffer.push(`<turn role="${m.role}">`);
      if (rendered.text.length > 0) {
        textBuffer.push(rendered.text);
      }
      if (rendered.mediaBlocks.length > 0) {
        flushText();
        for (const media of rendered.mediaBlocks) {
          outBlocks.push({ ...media });
        }
      }
      textBuffer.push("</turn>");
    }
    textBuffer.push("</conversation_history>");
    textBuffer.push("");
  }

  const latest = messages[messages.length - 1];
  const latestHasToolResult = latest.blocks.some((b) => (b as Record<string, unknown>).type === "tool_result");
  const latestRendered = renderBlocksWithMedia(latest.blocks);

  if (messages.length > 1 && latestHasToolResult) {
    textBuffer.push(
      "The following tool result(s) and user message respond to the conversation above. Use the provided tool result(s) directly to answer (do not re-call a tool whose result was already returned unless additional data is required):",
    );
  }

  if (latestRendered.mediaBlocks.length > 0) {
    flushText();
    for (const media of latestRendered.mediaBlocks) {
      outBlocks.push({ ...media });
    }
  }

  if (latestRendered.text.length > 0) {
    textBuffer.push(latestRendered.text);
  }

  if (assistantPrefillPrefix && assistantPrefillPrefix.length > 0) {
    textBuffer.push(
      `\nContinue the assistant reply directly right after this exact opening prefix (do NOT repeat the prefix itself): ${JSON.stringify(assistantPrefillPrefix)}`,
    );
  }

  flushText();

  if (outBlocks.length === 0) {
    outBlocks.push({ type: "text", text: "" });
  }
  return outBlocks;
}

export function flattenMessagesToText(
  messages: ReadonlyArray<{ role: "user" | "assistant"; blocks: AnthropicContentBlock[] }>,
): string {
  const blocks = buildStatelessContentBlocks(messages);
  return blocks
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => String(b.text))
    .join("\n");
}

/**
 * Multi-block NDJSON encoding for stateful delta turns (resume / fork).
 */
function convertClaudeUnsupportedBlocks(blocks: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return blocks.map((b) => {
    if (b.type !== "audio") return b;
    const src = b.source && typeof b.source === "object" ? (b.source as Record<string, unknown>) : {};
    const mime = typeof src.media_type === "string" ? src.media_type : "audio/wav";
    const transcript = typeof b.transcript === "string" && b.transcript.trim() ? b.transcript.trim() : null;
    if (transcript) {
      return { type: "text", text: `[Audio input (${mime}) transcript]: ${transcript}` };
    }
    const approxKb =
      typeof src.data === "string" ? `${Math.max(1, Math.round((src.data.length * 3) / 4 / 1024))}KB` : "url";
    return { type: "text", text: `[Attached audio clip (${mime}, ${approxKb})]` };
  });
}

export function encodeDeltaUserBlocks(blocks: readonly AnthropicContentBlock[]): Array<Record<string, unknown>> {
  const encoded: Array<Record<string, unknown>> = [];
  for (const b of blocks) {
    const block = b as Record<string, unknown>;
    if (block.type === "text") {
      encoded.push({ type: "text", text: String(block.text ?? "") });
    } else if (block.type === "image" || block.type === "document" || block.type === "audio") {
      encoded.push({ ...block });
    } else if (block.type === "tool_result") {
      encoded.push({
        type: "tool_result",
        tool_use_id: String(block.tool_use_id ?? ""),
        content: block.content ?? "",
        is_error: block.is_error === true,
      });
    }
  }
  if (encoded.length === 0) {
    encoded.push({ type: "text", text: "" });
  }
  return encoded;
}

export function mapRequestToPrompt(options: MapPromptOptions): MappedPrompt {
  let normalizedSystem = normalizeSystemPrompt(options.system);
  if (options.systemSuffixDirective && options.systemSuffixDirective.trim().length > 0) {
    normalizedSystem = normalizedSystem
      ? `${normalizedSystem}\n\n${options.systemSuffixDirective.trim()}`
      : options.systemSuffixDirective.trim();
  }

  const systemByteLength = Buffer.byteLength(normalizedSystem, "utf8");
  const threshold = options.systemSpillThresholdBytes ?? DEFAULT_SYSTEM_SPILL_BYTES;
  const cleanupPaths: string[] = [];

  let systemPrompt: string | undefined;
  let systemPromptFile: string | undefined;

  if (systemByteLength > threshold) {
    if (!options.allowSystemPromptFile) {
      throw new PromptMappingError(
        501,
        "api_error",
        `System prompt exceeds ${threshold} bytes (${systemByteLength} bytes) and file-based system prompt capability is unavailable.`,
      );
    }
    const resolvedTmp = path.resolve(options.tmpDir);
    fs.mkdirSync(resolvedTmp, { recursive: true, mode: 0o700 });
    const filePath = path.join(resolvedTmp, `sysprompt-${crypto.randomUUID()}.txt`);
    fs.writeFileSync(filePath, normalizedSystem, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(filePath, 0o600);
    systemPromptFile = filePath;
    cleanupPaths.push(filePath);
  } else {
    systemPrompt = normalizedSystem;
  }

  const validated = validateMessages(options.messages, {
    allowMultimodal: options.allowMultimodal !== false,
    allowAssistantPrefill: options.allowAssistantPrefill === true,
  });

  let contentBlocks: Array<Record<string, unknown>>;
  if (options.mode === "delta") {
    contentBlocks = convertClaudeUnsupportedBlocks(encodeDeltaUserBlocks(validated.messages[validated.messages.length - 1].blocks));
  } else {
    contentBlocks = convertClaudeUnsupportedBlocks(buildStatelessContentBlocks(validated.messages, validated.assistantPrefillPrefix));
  }

  const stdinEvent = {
    type: "user",
    message: {
      role: "user",
      content: contentBlocks,
    },
  };

  return {
    systemPrompt,
    systemPromptFile,
    systemByteLength,
    stdinNdjsonLine: JSON.stringify(stdinEvent),
    cleanupPaths,
    assistantPrefillPrefix: validated.assistantPrefillPrefix,
  };
}

/**
 * Multimodal-aware deterministic local token estimator:
 * - Text & JSON schema ~ 4 chars/token
 * - Image blocks ~ 1,200 tokens (avoids counting raw base64 megabytes as text!)
 * - Document blocks ~ 1,600 tokens for base64 PDFs, or text length / 4 for text docs
 */
export function estimateApproximateTokens(system: SystemPromptInput, messages: unknown, tools?: unknown): number {
  const sysText = normalizeSystemPrompt(system);
  const validated = validateMessages(messages, { allowMultimodal: true, allowAssistantPrefill: true });
  let textChars = sysText.length;
  let fixedMediaTokens = 0;

  for (const m of validated.messages) {
    textChars += 16;
    for (const b of m.blocks) {
      const blk = b as Record<string, unknown>;
      if (blk.type === "image") {
        fixedMediaTokens += 1200;
      } else if (blk.type === "audio") {
        fixedMediaTokens += 800;
      } else if (blk.type === "document") {
        const src = blk.source as Record<string, unknown> | undefined;
        if (src?.type === "text" && typeof src.data === "string") {
          textChars += src.data.length;
        } else {
          fixedMediaTokens += 1600;
        }
      } else if (blk.type === "text" && typeof blk.text === "string") {
        textChars += blk.text.length;
      } else {
        textChars += JSON.stringify(blk).length;
      }
    }
  }

  if (Array.isArray(tools) && tools.length > 0) {
    textChars += JSON.stringify(tools).length;
  }

  return Math.max(1, fixedMediaTokens + Math.ceil(textChars / 4));
}
