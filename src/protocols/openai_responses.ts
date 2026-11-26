import crypto from "node:crypto";
import type { MessagesCreateRequest } from "../engine.ts";
import type { AnthropicMessageResponse, AnthropicSseEvent } from "../stream_translator.ts";

function parseDataUri(uri: string): { mediaType: string; data: string } | null {
  const m = uri.match(/^data:([^;,]+);base64,(.+)$/s);
  if (!m) return null;
  return { mediaType: m[1].trim(), data: m[2].trim() };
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

function convertResponsesContentItem(part: unknown): Record<string, unknown> | null {
  if (typeof part === "string") {
    return { type: "text", text: part };
  }
  if (!part || typeof part !== "object") return null;
  const p = part as Record<string, unknown>;
  if (p.type === "input_text" || p.type === "output_text" || p.type === "text") {
    return { type: "text", text: typeof p.text === "string" ? p.text : "" };
  }
  if (p.type === "input_image" || p.type === "image_url") {
    const url =
      typeof p.image_url === "string"
        ? p.image_url
        : p.image_url && typeof p.image_url === "object" && typeof (p.image_url as Record<string, unknown>).url === "string"
          ? String((p.image_url as Record<string, unknown>).url)
          : "";
    const dataUri = parseDataUri(url);
    if (dataUri) {
      return { type: "image", source: { type: "base64", media_type: dataUri.mediaType, data: dataUri.data } };
    }
    if (url) {
      return { type: "image", source: { type: "url", url } };
    }
  }
  if (p.type === "input_file") {
    const fileData = typeof p.file_data === "string" ? p.file_data : "";
    const parsed = parseDataUri(fileData);
    if (parsed) {
      return { type: "document", source: { type: "base64", media_type: parsed.mediaType, data: parsed.data } };
    }
    if (fileData) {
      return { type: "document", source: { type: "base64", media_type: "application/pdf", data: fileData } };
    }
  }
  if (p.type === "input_audio" || p.type === "audio") {
    const audObj = p.input_audio && typeof p.input_audio === "object" ? (p.input_audio as Record<string, unknown>) : p;
    const rawData = typeof audObj.data === "string" ? audObj.data.trim() : "";
    const fmt = typeof audObj.format === "string" ? audObj.format.trim().toLowerCase() : "wav";
    const mime =
      fmt === "mp3" || fmt === "mpeg"
        ? "audio/mpeg"
        : fmt === "ogg"
          ? "audio/ogg"
          : fmt === "webm"
            ? "audio/webm"
            : fmt === "flac"
              ? "audio/flac"
              : fmt === "m4a" || fmt === "mp4"
                ? "audio/mp4"
                : "audio/wav";
    const parsed = parseDataUri(rawData);
    if (parsed) {
      return { type: "audio", format: fmt, source: { type: "base64", media_type: parsed.mediaType, data: parsed.data } };
    }
    if (rawData) {
      return { type: "audio", format: fmt, source: { type: "base64", media_type: mime, data: rawData } };
    }
    if (typeof audObj.url === "string" && audObj.url) {
      return { type: "audio", format: fmt, source: { type: "url", url: audObj.url } };
    }
  }
  return null;
}

export function openaiResponsesRequestToMessagesRequest(body: Record<string, unknown>): MessagesCreateRequest {
  const systemParts: string[] = [];
  if (typeof body.instructions === "string" && body.instructions.trim()) {
    systemParts.push(body.instructions);
  }

  const messages: Array<{ role: "user" | "assistant"; content: Array<Record<string, unknown>> }> = [];
  const append = (role: "user" | "assistant", blocks: Array<Record<string, unknown>>): void => {
    if (blocks.length === 0) return;
    const last = messages[messages.length - 1];
    if (last && last.role === role) {
      last.content.push(...blocks);
    } else {
      messages.push({ role, content: [...blocks] });
    }
  };

  if (typeof body.input === "string") {
    append("user", [{ type: "text", text: body.input }]);
  } else if (Array.isArray(body.input)) {
    for (const rawItem of body.input) {
      if (typeof rawItem === "string") {
        append("user", [{ type: "text", text: rawItem }]);
        continue;
      }
      if (!rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as Record<string, unknown>;
      const iType = typeof item.type === "string" ? item.type : "message";

      if (iType === "function_call") {
        const callId = typeof item.call_id === "string" ? item.call_id : typeof item.id === "string" ? item.id : "call_1";
        const name = typeof item.name === "string" ? item.name : "tool";
        append("assistant", [{ type: "tool_use", id: callId, name, input: safeParseJsonObject(item.arguments) }]);
        continue;
      }

      if (iType === "function_call_output") {
        const callId = typeof item.call_id === "string" ? item.call_id : "call_1";
        const output = typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "");
        append("user", [{ type: "tool_result", tool_use_id: callId, content: output }]);
        continue;
      }

      const role = typeof item.role === "string" ? item.role : "user";
      if (role === "system" || role === "developer") {
        if (typeof item.content === "string") {
          systemParts.push(item.content);
        } else if (Array.isArray(item.content)) {
          const t = item.content
            .map((c) => convertResponsesContentItem(c))
            .filter((b): b is Record<string, unknown> => b !== null && b.type === "text")
            .map((b) => String(b.text ?? ""))
            .join("\n");
          if (t) systemParts.push(t);
        }
        continue;
      }

      const targetRole: "user" | "assistant" = role === "assistant" ? "assistant" : "user";
      if (typeof item.content === "string") {
        append(targetRole, [{ type: "text", text: item.content }]);
      } else if (Array.isArray(item.content)) {
        const blocks = item.content
          .map((c) => convertResponsesContentItem(c))
          .filter((b): b is Record<string, unknown> => b !== null);
        append(targetRole, blocks.length > 0 ? blocks : [{ type: "text", text: "" }]);
      }
    }
  }

  let mappedTools: Array<Record<string, unknown>> | undefined;
  if (Array.isArray(body.tools)) {
    mappedTools = [];
    for (const rawTool of body.tools) {
      if (!rawTool || typeof rawTool !== "object") continue;
      const t = rawTool as Record<string, unknown>;
      if (t.type === "function") {
        const fnSource = t.function && typeof t.function === "object" ? (t.function as Record<string, unknown>) : t;
        if (typeof fnSource.name === "string" && fnSource.name.trim()) {
          mappedTools.push({
            name: fnSource.name.trim(),
            description: typeof fnSource.description === "string" ? fnSource.description : "",
            input_schema:
              fnSource.parameters && typeof fnSource.parameters === "object" && !Array.isArray(fnSource.parameters)
                ? (fnSource.parameters as Record<string, unknown>)
                : { type: "object", properties: {} },
          });
        }
      } else if (typeof t.type === "string" && /^web_search/i.test(t.type)) {
        mappedTools.push({ type: "web_search_20250305", name: "web_search" });
      }
    }
  }

  let mappedToolChoice: Record<string, unknown> | undefined;
  if (body.tool_choice !== undefined && body.tool_choice !== null) {
    if (body.tool_choice === "none") mappedToolChoice = { type: "none" };
    else if (body.tool_choice === "auto") mappedToolChoice = { type: "auto" };
    else if (body.tool_choice === "required") mappedToolChoice = { type: "any" };
    else if (typeof body.tool_choice === "object" && !Array.isArray(body.tool_choice)) {
      const tc = body.tool_choice as Record<string, unknown>;
      if (tc.type === "function" && typeof tc.name === "string") {
        mappedToolChoice = { type: "tool", name: tc.name };
      }
    }
  }

  let reasoningEffort: string | undefined;
  let thinking: Record<string, unknown> | undefined;
  if (body.reasoning && typeof body.reasoning === "object") {
    const r = body.reasoning as Record<string, unknown>;
    if (typeof r.effort === "string" && r.effort.trim()) {
      reasoningEffort = r.effort.trim().toLowerCase();
      thinking = { type: "adaptive" };
    }
    if (r.summary && r.summary !== "none") {
      thinking = { type: "adaptive" };
    }
  }

  let outputConfig: Record<string, unknown> | undefined;
  if (body.text && typeof body.text === "object") {
    const txt = body.text as Record<string, unknown>;
    if (txt.format && typeof txt.format === "object") {
      const fmt = txt.format as Record<string, unknown>;
      if (fmt.type === "json_schema" && fmt.schema && typeof fmt.schema === "object") {
        outputConfig = { format: { type: "json_schema", schema: fmt.schema } };
      }
    }
  }

  const rawMax = body.max_output_tokens ?? body.max_tokens;
  const maxTokens = typeof rawMax === "number" && Number.isInteger(rawMax) && rawMax > 0 ? rawMax : undefined;
  const rawTier = typeof body.service_tier === "string" ? body.service_tier.toLowerCase() : "";
  const speed = rawTier === "priority" || rawTier === "fast" ? "fast" : undefined;

  return {
    model: typeof body.model === "string" ? body.model : "",
    messages,
    ...(systemParts.length > 0 ? { system: systemParts.join("\n\n") } : {}),
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
    ...(body.stream === true ? { stream: true } : {}),
    ...(mappedTools !== undefined ? { tools: mappedTools } : {}),
    ...(mappedToolChoice !== undefined ? { tool_choice: mappedToolChoice } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
    ...(outputConfig !== undefined ? { output_config: outputConfig } : {}),
    ...(speed !== undefined ? { speed } : {}),
    ...(body.temperature !== undefined && body.temperature !== null ? { temperature: body.temperature } : {}),
    ...(body.top_p !== undefined && body.top_p !== null ? { top_p: body.top_p } : {}),
  };
}

export function messagesResponseToOpenAiResponsesJson(msg: AnthropicMessageResponse): Record<string, unknown> {
  const respId = msg.id.startsWith("resp_") ? msg.id : `resp_${msg.id.replace(/^msg_/, "")}`;
  const output: Array<Record<string, unknown>> = [];
  const textParts: string[] = [];

  for (const b of msg.content) {
    if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.length > 0) {
      output.push({
        id: `rs_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
        type: "reasoning",
        summary: [{ type: "summary_text", text: b.thinking }],
      });
    } else if (b.type === "text" && typeof b.text === "string") {
      textParts.push(b.text);
    } else if (b.type === "tool_use") {
      const callId = typeof b.id === "string" ? b.id : `call_${crypto.randomUUID().slice(0, 12)}`;
      output.push({
        id: `fc_${callId.replace(/^call_/, "")}`,
        type: "function_call",
        call_id: callId,
        name: typeof b.name === "string" ? b.name : "tool",
        arguments: JSON.stringify(b.input ?? {}),
        status: "completed",
      });
    }
  }

  if (textParts.length > 0 || output.length === 0) {
    const joined = textParts.join("");
    output.push({
      id: `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: joined, annotations: [] }],
    });
  }

  const uncachedIn = msg.usage?.input_tokens ?? 0;
  const cachedIn = msg.usage?.cache_read_input_tokens ?? 0;
  const inTok = uncachedIn + cachedIn;
  const outTok = msg.usage?.output_tokens ?? 0;
  const reasonTok = msg.usage?.reasoning_tokens ?? 0;

  return {
    id: respId,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    error: null,
    model: msg.model,
    output,
    output_text: textParts.join(""),
    usage: {
      input_tokens: inTok,
      input_tokens_details: { cached_tokens: cachedIn },
      output_tokens: outTok,
      output_tokens_details: { reasoning_tokens: reasonTok },
      total_tokens: inTok + outTok,
    },
  };
}

export async function* messagesStreamToOpenAiResponsesSse(
  stream: AsyncIterable<AnthropicSseEvent>,
  fallbackModel: string,
): AsyncGenerator<string, void, void> {
  const events: AnthropicSseEvent[] = [];
  let respId = `resp_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  let model = fallbackModel;
  const createdAt = Math.floor(Date.now() / 1000);
  let emittedCreated = false;
  let seq = 0;

  const fmt = (event: string, data: Record<string, unknown>): string => {
    const payload = { ...data, sequence_number: seq++ };
    return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  };

  const fullTextParts: string[] = [];
  const outputItems: Array<Record<string, unknown>> = [];
  const activeBlocks = new Map<number, { kind: "text" | "thinking" | "tool_use"; itemId: string; callId?: string; name?: string; buf: string }>();
  let inTok = 0;
  let outTok = 0;
  let cachedTok = 0;
  let reasonTok = 0;

  for await (const ev of stream) {
    events.push(ev);
    const data = ev.data;

    if (ev.event === "message_start" && data.message && typeof data.message === "object") {
      const m = data.message as Record<string, unknown>;
      if (typeof m.id === "string" && m.id) respId = m.id.startsWith("resp_") ? m.id : `resp_${m.id.replace(/^msg_/, "")}`;
      if (typeof m.model === "string" && m.model) model = m.model;
      if (m.usage && typeof m.usage === "object") {
        const u = m.usage as Record<string, unknown>;
        if (typeof u.input_tokens === "number") inTok = u.input_tokens;
        if (typeof u.output_tokens === "number") outTok = u.output_tokens;
        if (typeof u.cache_read_input_tokens === "number") cachedTok = u.cache_read_input_tokens;
        if (typeof u.reasoning_tokens === "number") reasonTok = u.reasoning_tokens;
      }
      if (!emittedCreated) {
        emittedCreated = true;
        yield fmt("response.created", {
          type: "response.created",
          response: { id: respId, object: "response", created_at: createdAt, status: "in_progress", model, output: [] },
        });
      }
      continue;
    }

    if (!emittedCreated) {
      emittedCreated = true;
      yield fmt("response.created", {
        type: "response.created",
        response: { id: respId, object: "response", created_at: createdAt, status: "in_progress", model, output: [] },
      });
    }

    if (ev.event === "content_block_start" && typeof data.index === "number" && data.content_block) {
      const cb = data.content_block as Record<string, unknown>;
      if (cb.type === "text") {
        const itemId = `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
        activeBlocks.set(data.index, { kind: "text", itemId, buf: "" });
        yield fmt("response.output_item.added", {
          type: "response.output_item.added",
          output_index: outputItems.length,
          item: { id: itemId, type: "message", status: "in_progress", role: "assistant", content: [] },
        });
      } else if (cb.type === "thinking") {
        const itemId = `rs_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
        activeBlocks.set(data.index, { kind: "thinking", itemId, buf: "" });
      } else if (cb.type === "tool_use") {
        const callId = typeof cb.id === "string" ? cb.id : `call_${crypto.randomUUID().slice(0, 12)}`;
        const itemId = `fc_${callId.replace(/^call_/, "")}`;
        const name = typeof cb.name === "string" ? cb.name : "tool";
        activeBlocks.set(data.index, { kind: "tool_use", itemId, callId, name, buf: "" });
        yield fmt("response.output_item.added", {
          type: "response.output_item.added",
          output_index: outputItems.length,
          item: { id: itemId, type: "function_call", call_id: callId, name, arguments: "", status: "in_progress" },
        });
      }
      continue;
    }

    if (ev.event === "content_block_delta" && typeof data.index === "number" && data.delta) {
      const blk = activeBlocks.get(data.index);
      const d = data.delta as Record<string, unknown>;
      if (!blk) continue;
      if (blk.kind === "text" && d.type === "text_delta" && typeof d.text === "string") {
        blk.buf += d.text;
        fullTextParts.push(d.text);
        yield fmt("response.output_text.delta", {
          type: "response.output_text.delta",
          item_id: blk.itemId,
          output_index: outputItems.length,
          content_index: 0,
          delta: d.text,
        });
      } else if (blk.kind === "thinking" && d.type === "thinking_delta" && typeof d.thinking === "string") {
        blk.buf += d.thinking;
        yield fmt("response.reasoning_summary_text.delta", {
          type: "response.reasoning_summary_text.delta",
          item_id: blk.itemId,
          output_index: outputItems.length,
          summary_index: 0,
          delta: d.thinking,
        });
      } else if (blk.kind === "tool_use" && d.type === "input_json_delta" && typeof d.partial_json === "string") {
        blk.buf += d.partial_json;
        yield fmt("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          item_id: blk.itemId,
          output_index: outputItems.length,
          delta: d.partial_json,
        });
      }
      continue;
    }

    if (ev.event === "content_block_stop" && typeof data.index === "number") {
      const blk = activeBlocks.get(data.index);
      if (!blk) continue;
      activeBlocks.delete(data.index);
      if (blk.kind === "text") {
        const doneItem = {
          id: blk.itemId,
          type: "message",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: blk.buf, annotations: [] }],
        };
        outputItems.push(doneItem);
        yield fmt("response.output_item.done", {
          type: "response.output_item.done",
          output_index: outputItems.length - 1,
          item: doneItem,
        });
      } else if (blk.kind === "thinking") {
        const doneItem = {
          id: blk.itemId,
          type: "reasoning",
          summary: [{ type: "summary_text", text: blk.buf }],
        };
        outputItems.push(doneItem);
      } else if (blk.kind === "tool_use") {
        const doneItem = {
          id: blk.itemId,
          type: "function_call",
          call_id: blk.callId ?? "call_1",
          name: blk.name ?? "tool",
          arguments: blk.buf || "{}",
          status: "completed",
        };
        outputItems.push(doneItem);
        yield fmt("response.output_item.done", {
          type: "response.output_item.done",
          output_index: outputItems.length - 1,
          item: doneItem,
        });
      }
      continue;
    }

    if (ev.event === "message_delta" && data.usage && typeof data.usage === "object") {
      const u = data.usage as Record<string, unknown>;
      if (typeof u.input_tokens === "number") inTok = u.input_tokens;
      if (typeof u.output_tokens === "number") outTok = u.output_tokens;
      if (typeof u.cache_read_input_tokens === "number") cachedTok = u.cache_read_input_tokens;
      if (typeof u.reasoning_tokens === "number") reasonTok = u.reasoning_tokens;
    }
  }

  const totalInput = inTok + cachedTok;
  yield fmt("response.completed", {
    type: "response.completed",
    response: {
      id: respId,
      object: "response",
      created_at: createdAt,
      status: "completed",
      error: null,
      model,
      output: outputItems,
      output_text: fullTextParts.join(""),
      usage: {
        input_tokens: totalInput,
        input_tokens_details: { cached_tokens: cachedTok },
        output_tokens: outTok,
        output_tokens_details: { reasoning_tokens: reasonTok },
        total_tokens: totalInput + outTok,
      },
    },
  });
}
