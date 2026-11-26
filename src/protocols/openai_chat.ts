import crypto from "node:crypto";
import type { DockError, MessagesCreateRequest } from "../engine.ts";
import type { AnthropicMessageResponse, AnthropicSseEvent } from "../stream_translator.ts";

export interface ConvertedOpenAiChatRequest {
  messagesReq: MessagesCreateRequest;
  includeUsageInStream: boolean;
}

export function formatOpenAiErrorBody(err: DockError): Record<string, unknown> {
  return {
    error: {
      message: err.message,
      type: err.errorType,
      param: null,
      code: err.errorType,
    },
  };
}

function parseDataUri(uri: string): { mediaType: string; data: string } | null {
  const m = uri.match(/^data:([^;,]+);base64,(.+)$/s);
  if (!m) return null;
  return { mediaType: m[1].trim(), data: m[2].trim() };
}

function audioFormatToMimeType(fmt?: string): string {
  const clean = (fmt ?? "wav").trim().toLowerCase().replace(/^\./, "");
  if (clean === "mp3" || clean === "mpeg") return "audio/mpeg";
  if (clean === "ogg" || clean === "opus") return "audio/ogg";
  if (clean === "webm") return "audio/webm";
  if (clean === "flac") return "audio/flac";
  if (clean === "m4a" || clean === "mp4" || clean === "aac") return "audio/mp4";
  if (clean.startsWith("audio/")) return clean;
  return "audio/wav";
}

function convertUserContentParts(rawContent: unknown): string | Array<Record<string, unknown>> {
  if (typeof rawContent === "string") {
    return rawContent;
  }
  if (!Array.isArray(rawContent)) {
    return String(rawContent ?? "");
  }
  const blocks: Array<Record<string, unknown>> = [];
  for (const part of rawContent) {
    if (typeof part === "string") {
      blocks.push({ type: "text", text: part });
      continue;
    }
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    const pType = p.type;
    if (pType === "text" || pType === "input_text") {
      blocks.push({ type: "text", text: typeof p.text === "string" ? p.text : "" });
    } else if (pType === "image_url") {
      const imgObj = p.image_url && typeof p.image_url === "object" ? (p.image_url as Record<string, unknown>) : null;
      const url = typeof p.image_url === "string" ? p.image_url : typeof imgObj?.url === "string" ? imgObj.url : "";
      const parsedData = parseDataUri(url);
      if (parsedData) {
        blocks.push({
          type: "image",
          source: { type: "base64", media_type: parsedData.mediaType, data: parsedData.data },
        });
      } else if (url) {
        blocks.push({
          type: "image",
          source: { type: "url", url },
        });
      }
    } else if (pType === "file" && p.file && typeof p.file === "object") {
      const f = p.file as Record<string, unknown>;
      const fileData = typeof f.file_data === "string" ? f.file_data : "";
      const parsed = parseDataUri(fileData);
      if (parsed) {
        blocks.push({
          type: "document",
          source: { type: "base64", media_type: parsed.mediaType, data: parsed.data },
          ...(typeof f.filename === "string" ? { title: f.filename } : {}),
        });
      } else if (fileData) {
        blocks.push({
          type: "document",
          source: { type: "base64", media_type: "application/pdf", data: fileData },
        });
      }
    } else if (pType === "input_audio") {
      const audObj = p.input_audio && typeof p.input_audio === "object" ? (p.input_audio as Record<string, unknown>) : p;
      const rawData = typeof audObj.data === "string" ? audObj.data.trim() : "";
      const fmt = typeof audObj.format === "string" ? audObj.format.trim() : "wav";
      const parsedUri = parseDataUri(rawData);
      if (parsedUri) {
        blocks.push({
          type: "audio",
          format: fmt,
          source: { type: "base64", media_type: parsedUri.mediaType, data: parsedUri.data },
        });
      } else if (rawData) {
        blocks.push({
          type: "audio",
          format: fmt,
          source: { type: "base64", media_type: audioFormatToMimeType(fmt), data: rawData },
        });
      } else if (typeof audObj.url === "string" && audObj.url) {
        blocks.push({
          type: "audio",
          format: fmt,
          source: { type: "url", url: audObj.url },
        });
      }
    } else if (pType === "image" || pType === "document" || pType === "audio") {
      blocks.push({ ...p });
    }
  }
  return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
}

function safeParseJsonObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return { _raw: raw };
    }
  }
  return {};
}

export function openaiChatRequestToMessagesRequest(body: Record<string, unknown>): ConvertedOpenAiChatRequest {
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  const systemParts: string[] = [];
  const convertedMessages: Array<{ role: "user" | "assistant"; content: Array<Record<string, unknown>> }> = [];

  const appendBlocks = (role: "user" | "assistant", blocks: Array<Record<string, unknown>>): void => {
    if (blocks.length === 0) return;
    const prev = convertedMessages[convertedMessages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      convertedMessages.push({ role, content: [...blocks] });
    }
  };

  for (const item of rawMessages) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const role = typeof m.role === "string" ? m.role : "user";

    if (role === "system" || role === "developer") {
      if (typeof m.content === "string") {
        if (m.content.trim().length > 0) systemParts.push(m.content);
      } else if (Array.isArray(m.content)) {
        const txt = m.content
          .map((p) => (p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string" ? (p as Record<string, unknown>).text : ""))
          .filter(Boolean)
          .join("\n");
        if (txt.trim().length > 0) systemParts.push(txt);
      }
      continue;
    }

    if (role === "tool" || role === "function") {
      const toolCallId =
        typeof m.tool_call_id === "string" && m.tool_call_id.length > 0
          ? m.tool_call_id
          : typeof m.name === "string"
            ? m.name
            : "call_unknown";
      const contentVal =
        typeof m.content === "string"
          ? m.content
          : m.content === null || m.content === undefined
            ? ""
            : JSON.stringify(m.content);
      appendBlocks("user", [
        {
          type: "tool_result",
          tool_use_id: toolCallId,
          content: contentVal,
        },
      ]);
      continue;
    }

    if (role === "assistant") {
      const blocks: Array<Record<string, unknown>> = [];
      const reasoning =
        typeof m.reasoning_content === "string"
          ? m.reasoning_content
          : typeof m.reasoning === "string"
            ? m.reasoning
            : "";
      if (reasoning.length > 0) {
        blocks.push({ type: "thinking", thinking: reasoning });
      }
      if (typeof m.content === "string" && m.content.length > 0) {
        blocks.push({ type: "text", text: m.content });
      } else if (Array.isArray(m.content)) {
        for (const p of m.content) {
          if (p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string") {
            const t = String((p as Record<string, unknown>).text);
            if (t.length > 0) blocks.push({ type: "text", text: t });
          }
        }
      }
      if (m.audio && typeof m.audio === "object") {
        const aud = m.audio as Record<string, unknown>;
        if (typeof aud.transcript === "string" && aud.transcript.trim()) {
          blocks.push({ type: "text", text: aud.transcript });
        }
      }
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          if (!tc || typeof tc !== "object") continue;
          const tcObj = tc as Record<string, unknown>;
          const fn = tcObj.function && typeof tcObj.function === "object" ? (tcObj.function as Record<string, unknown>) : {};
          const id = typeof tcObj.id === "string" && tcObj.id ? tcObj.id : `call_${crypto.randomUUID().slice(0, 12)}`;
          const name = typeof fn.name === "string" ? fn.name : "unknown_tool";
          const input = safeParseJsonObject(fn.arguments);
          blocks.push({ type: "tool_use", id, name, input });
        }
      }
      if (blocks.length === 0) {
        blocks.push({ type: "text", text: "" });
      }
      appendBlocks("assistant", blocks);
      continue;
    }

    // Default: user message
    const userContent = convertUserContentParts(m.content);
    const userBlocks = typeof userContent === "string" ? [{ type: "text", text: userContent }] : userContent;
    appendBlocks("user", userBlocks);
  }

  // Convert tools[]
  let mappedTools: Array<Record<string, unknown>> | undefined;
  if (Array.isArray(body.tools)) {
    mappedTools = [];
    for (const rawTool of body.tools) {
      if (!rawTool || typeof rawTool !== "object") continue;
      const t = rawTool as Record<string, unknown>;
      if (t.type === "function" && t.function && typeof t.function === "object") {
        const fn = t.function as Record<string, unknown>;
        if (typeof fn.name === "string" && fn.name.trim()) {
          mappedTools.push({
            name: fn.name.trim(),
            description: typeof fn.description === "string" ? fn.description : "",
            input_schema:
              fn.parameters && typeof fn.parameters === "object" && !Array.isArray(fn.parameters)
                ? (fn.parameters as Record<string, unknown>)
                : { type: "object", properties: {} },
          });
        }
      } else if (typeof t.type === "string" && /^web_search/i.test(t.type)) {
        mappedTools.push({ type: "web_search_20250305", name: "web_search" });
      } else if (typeof t.name === "string" && t.input_schema && typeof t.input_schema === "object") {
        mappedTools.push({ ...t });
      }
    }
  }

  // Convert tool_choice
  let mappedToolChoice: Record<string, unknown> | undefined;
  if (body.tool_choice !== undefined && body.tool_choice !== null) {
    if (body.tool_choice === "none") {
      mappedToolChoice = { type: "none" };
    } else if (body.tool_choice === "auto") {
      mappedToolChoice = { type: "auto" };
    } else if (body.tool_choice === "required") {
      mappedToolChoice = { type: "any" };
    } else if (typeof body.tool_choice === "object" && !Array.isArray(body.tool_choice)) {
      const tc = body.tool_choice as Record<string, unknown>;
      if (tc.type === "function" && tc.function && typeof tc.function === "object") {
        const fn = tc.function as Record<string, unknown>;
        if (typeof fn.name === "string") {
          mappedToolChoice = { type: "tool", name: fn.name };
        }
      } else if (typeof tc.type === "string") {
        mappedToolChoice = { ...tc };
      }
    }
  }

  // Reasoning / Thinking controls (OpenAI reasoning_effort + Cherry Studio enable_thinking / thinking)
  let reasoningEffort: string | undefined;
  if (typeof body.reasoning_effort === "string" && body.reasoning_effort.trim()) {
    reasoningEffort = body.reasoning_effort.trim().toLowerCase();
  } else if (body.reasoning && typeof body.reasoning === "object") {
    const r = body.reasoning as Record<string, unknown>;
    if (typeof r.effort === "string" && r.effort.trim()) {
      reasoningEffort = r.effort.trim().toLowerCase();
    }
  }

  let thinking: Record<string, unknown> | undefined;
  if (body.thinking && typeof body.thinking === "object" && !Array.isArray(body.thinking)) {
    thinking = body.thinking as Record<string, unknown>;
  } else if (body.enable_thinking === true || reasoningEffort !== undefined) {
    thinking = { type: "adaptive" };
  } else if (body.enable_thinking === false) {
    thinking = { type: "disabled" };
  }

  // Structured output / response_format
  let responseFormat: Record<string, unknown> | undefined;
  if (body.response_format && typeof body.response_format === "object" && !Array.isArray(body.response_format)) {
    const rf = body.response_format as Record<string, unknown>;
    if (rf.type === "json_schema") {
      responseFormat = rf;
    } else if (rf.type === "json_object") {
      systemParts.push("Respond strictly with a valid JSON object and no surrounding markdown fences.");
    }
  }

  // Max tokens
  const rawMax = body.max_completion_tokens ?? body.max_tokens;
  const maxTokens = typeof rawMax === "number" && Number.isInteger(rawMax) && rawMax > 0 ? rawMax : undefined;

  // Fast / priority service_tier
  const rawTier = typeof body.service_tier === "string" ? body.service_tier.toLowerCase() : "";
  const speed = rawTier === "priority" || rawTier === "fast" || body.speed === "fast" ? "fast" : undefined;

  const streamOpts =
    body.stream_options && typeof body.stream_options === "object"
      ? (body.stream_options as Record<string, unknown>)
      : null;
  const includeUsageInStream = streamOpts?.include_usage !== false;

  const messagesReq: MessagesCreateRequest = {
    model: typeof body.model === "string" ? body.model : "",
    messages: convertedMessages,
    ...(systemParts.length > 0 ? { system: systemParts.join("\n\n") } : {}),
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
    ...(body.stream === true ? { stream: true } : {}),
    ...(mappedTools !== undefined ? { tools: mappedTools } : {}),
    ...(mappedToolChoice !== undefined ? { tool_choice: mappedToolChoice } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
    ...(responseFormat !== undefined ? { response_format: responseFormat } : {}),
    ...(speed !== undefined ? { speed } : {}),
    ...(body.temperature !== undefined && body.temperature !== null ? { temperature: body.temperature } : {}),
    ...(body.top_p !== undefined && body.top_p !== null ? { top_p: body.top_p } : {}),
    ...(body.stop !== undefined && body.stop !== null
      ? { stop_sequences: Array.isArray(body.stop) ? body.stop : [body.stop] }
      : {}),
    ...(body.web_search_options ? { enable_web_tools: true } : {}),
  };

  return { messagesReq, includeUsageInStream };
}

function mapStopReasonToOpenAi(stopReason: string | null, hasToolCalls: boolean): string {
  if (hasToolCalls || stopReason === "tool_use") return "tool_calls";
  if (stopReason === "max_tokens") return "length";
  return "stop";
}

export function messagesResponseToOpenAiChatJson(msg: AnthropicMessageResponse): Record<string, unknown> {
  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolCalls: Array<Record<string, unknown>> = [];

  for (const b of msg.content) {
    if (b.type === "text" && typeof b.text === "string") {
      textParts.push(b.text);
    } else if (b.type === "thinking" && typeof b.thinking === "string") {
      reasoningParts.push(b.thinking);
    } else if (b.type === "tool_use") {
      toolCalls.push({
        id: typeof b.id === "string" ? b.id : `call_${crypto.randomUUID().slice(0, 12)}`,
        type: "function",
        function: {
          name: typeof b.name === "string" ? b.name : "tool",
          arguments: JSON.stringify(b.input ?? {}),
        },
      });
    }
  }

  const outMessage: Record<string, unknown> = {
    role: "assistant",
    content: textParts.length > 0 ? textParts.join("") : toolCalls.length > 0 ? null : "",
  };
  if (reasoningParts.length > 0) {
    outMessage.reasoning_content = reasoningParts.join("");
  }
  if (toolCalls.length > 0) {
    outMessage.tool_calls = toolCalls;
  }

  const uncachedIn = msg.usage?.input_tokens ?? 0;
  const cachedIn = msg.usage?.cache_read_input_tokens ?? 0;
  const promptTokens = uncachedIn + cachedIn;
  const completionTokens = msg.usage?.output_tokens ?? 0;
  const reasoningTokens = msg.usage?.reasoning_tokens ?? 0;

  return {
    id: msg.id.startsWith("chatcmpl_") ? msg.id : `chatcmpl_${msg.id.replace(/^msg_/, "")}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: msg.model,
    choices: [
      {
        index: 0,
        message: outMessage,
        logprobs: null,
        finish_reason: mapStopReasonToOpenAi(msg.stop_reason, toolCalls.length > 0),
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      prompt_tokens_details: {
        cached_tokens: cachedIn,
      },
      ...(reasoningTokens > 0
        ? {
            completion_tokens_details: {
              reasoning_tokens: reasoningTokens,
            },
          }
        : {}),
    },
  };
}

export async function* messagesStreamToOpenAiChatSse(
  stream: AsyncIterable<AnthropicSseEvent>,
  fallbackModel: string,
  includeUsage: boolean = true,
): AsyncGenerator<string, void, void> {
  let chatId = `chatcmpl_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  let model = fallbackModel;
  const created = Math.floor(Date.now() / 1000);
  let sentRoleChunk = false;
  let toolCallOutIdx = 0;
  const blockToToolIdx = new Map<number, number>();
  let sawToolCalls = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let reasoningTokens = 0;
  let stopReason: string | null = null;

  const makeChunk = (delta: Record<string, unknown>, finishReason: string | null, usage?: Record<string, unknown>): string => {
    const payload: Record<string, unknown> = {
      id: chatId,
      object: "chat.completion.chunk",
      created,
      model,
      choices:
        usage && Object.keys(delta).length === 0 && finishReason === null
          ? []
          : [
              {
                index: 0,
                delta,
                logprobs: null,
                finish_reason: finishReason,
              },
            ],
    };
    if (usage) {
      payload.usage = usage;
    }
    return `data: ${JSON.stringify(payload)}\n\n`;
  };

  for await (const ev of stream) {
    const data = ev.data;
    if (ev.event === "message_start" && data.message && typeof data.message === "object") {
      const m = data.message as Record<string, unknown>;
      if (typeof m.id === "string" && m.id) {
        chatId = m.id.startsWith("chatcmpl_") ? m.id : `chatcmpl_${m.id.replace(/^msg_/, "")}`;
      }
      if (typeof m.model === "string" && m.model) {
        model = m.model;
      }
      if (m.usage && typeof m.usage === "object") {
        const u = m.usage as Record<string, unknown>;
        if (typeof u.input_tokens === "number") inputTokens = u.input_tokens;
        if (typeof u.output_tokens === "number") outputTokens = u.output_tokens;
        if (typeof u.cache_read_input_tokens === "number") cachedTokens = u.cache_read_input_tokens;
        if (typeof u.reasoning_tokens === "number") reasoningTokens = u.reasoning_tokens;
      }
      if (!sentRoleChunk) {
        sentRoleChunk = true;
        yield makeChunk({ role: "assistant", content: "" }, null);
      }
      continue;
    }

    if (ev.event === "content_block_start" && typeof data.index === "number" && data.content_block) {
      if (!sentRoleChunk) {
        sentRoleChunk = true;
        yield makeChunk({ role: "assistant", content: "" }, null);
      }
      const cb = data.content_block as Record<string, unknown>;
      if (cb.type === "tool_use") {
        const tcIdx = toolCallOutIdx++;
        blockToToolIdx.set(data.index, tcIdx);
        sawToolCalls = true;
        const id = typeof cb.id === "string" ? cb.id : `call_${crypto.randomUUID().slice(0, 12)}`;
        const name = typeof cb.name === "string" ? cb.name : "tool";
        const initialArgs =
          cb.input && typeof cb.input === "object" && Object.keys(cb.input as Record<string, unknown>).length > 0
            ? JSON.stringify(cb.input)
            : "";
        yield makeChunk(
          {
            tool_calls: [
              {
                index: tcIdx,
                id,
                type: "function",
                function: { name, arguments: initialArgs },
              },
            ],
          },
          null,
        );
      }
      continue;
    }

    if (ev.event === "content_block_delta" && typeof data.index === "number" && data.delta) {
      const d = data.delta as Record<string, unknown>;
      if (d.type === "text_delta" && typeof d.text === "string" && d.text.length > 0) {
        yield makeChunk({ content: d.text }, null);
      } else if (d.type === "thinking_delta" && typeof d.thinking === "string" && d.thinking.length > 0) {
        yield makeChunk({ reasoning_content: d.thinking }, null);
      } else if (d.type === "input_json_delta" && typeof d.partial_json === "string" && d.partial_json.length > 0) {
        const tcIdx = blockToToolIdx.get(data.index) ?? 0;
        yield makeChunk(
          {
            tool_calls: [
              {
                index: tcIdx,
                function: { arguments: d.partial_json },
              },
            ],
          },
          null,
        );
      }
      continue;
    }

    if (ev.event === "message_delta") {
      const d = data.delta && typeof data.delta === "object" ? (data.delta as Record<string, unknown>) : null;
      if (d && typeof d.stop_reason === "string") {
        stopReason = d.stop_reason;
      }
      if (data.usage && typeof data.usage === "object") {
        const u = data.usage as Record<string, unknown>;
        if (typeof u.input_tokens === "number") inputTokens = u.input_tokens;
        if (typeof u.output_tokens === "number") outputTokens = u.output_tokens;
        if (typeof u.cache_read_input_tokens === "number") cachedTokens = u.cache_read_input_tokens;
        if (typeof u.reasoning_tokens === "number") reasoningTokens = u.reasoning_tokens;
      }
      continue;
    }
  }

  const finalFinishReason = mapStopReasonToOpenAi(stopReason, sawToolCalls);
  yield makeChunk({}, finalFinishReason);

  if (includeUsage) {
    const promptTokens = inputTokens + cachedTokens;
    yield makeChunk({}, null, {
      prompt_tokens: promptTokens,
      completion_tokens: outputTokens,
      total_tokens: promptTokens + outputTokens,
      prompt_tokens_details: {
        cached_tokens: cachedTokens,
      },
      ...(reasoningTokens > 0
        ? {
            completion_tokens_details: {
              reasoning_tokens: reasoningTokens,
            },
          }
        : {}),
    });
  }

  yield "data: [DONE]\n\n";
}
