import crypto from "node:crypto";
import readline from "node:readline";
import type { Readable } from "node:stream";
import type { ToolAliasMap } from "./mcp_tool_bridge.ts";
import {
  auditInitFrame,
  getSafeBuiltinWebToolNames,
  isCallerMcpToolName,
  isSafeBuiltinWebToolName,
  type BuiltinWebToolsSpec,
  type CapabilityName,
} from "./version_adapter.ts";

export class UpstreamStreamError extends Error {
  public readonly statusCode: number;
  public readonly errorType: string;
  public readonly retryAfterSec?: number;
  public readonly resetAtEpochSec?: number;

  constructor(
    statusCode: number,
    errorType: string,
    message: string,
    extra?: { retryAfterSec?: number; resetAtEpochSec?: number },
  ) {
    super(message);
    this.name = "UpstreamStreamError";
    this.statusCode = statusCode;
    this.errorType = errorType;
    this.retryAfterSec = extra?.retryAfterSec;
    this.resetAtEpochSec = extra?.resetAtEpochSec;
  }
}

export interface AnthropicSseEvent {
  event: string;
  data: Record<string, unknown>;
}

export interface AnthropicMessageResponse {
  id: string;
  type: "message";
  role: "assistant";
  model: string;
  content: Array<Record<string, unknown>>;
  stop_reason: string | null;
  stop_sequence: string | null;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    reasoning_tokens?: number;
  };
}

export interface TranslateStreamOptions {
  stdout: Readable;
  stderr: Readable;
  exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; aborted: boolean }>;
  requestedModel: string;
  allowThinkingBlocks: boolean;
  aliasMap?: ToolAliasMap;
  builtinWebTools?: BuiltinWebToolsSpec;
  assistantPrefillPrefix?: string;
  pingIntervalMs?: number;
  onHaltToolUse: () => void;
  onRuntimeDrift?: (capability: CapabilityName, reason: string) => void;
  onRateLimitEvent?: (info: Record<string, unknown>) => void;
  onInitFrame?: (initFrame: Record<string, unknown>) => void;
}

export interface TranslationOutcome {
  events: AsyncGenerator<AnthropicSseEvent, void, void>;
  getMetadata: () => {
    filteredThinking: boolean;
    messageId: string | null;
    assistantUuid: string | null;
    stopReason: string | null;
    resolvedModel: string;
  };
}

export function parseRetryAfterSecondsFromText(text: string): number | undefined {
  if (!text) return undefined;
  const resetMatch = text.match(
    /(?:resets?|try\s+again|retry(?:\s+after)?)\s+in\s+(?:(\d+)\s*d(?:ays?)?\s*)?(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:in(?:utes?)?)?\s*)?(?:(\d+)\s*s(?:ec(?:onds?)?)?)?/i,
  );
  if (resetMatch && (resetMatch[1] || resetMatch[2] || resetMatch[3] || resetMatch[4])) {
    const d = resetMatch[1] ? Number.parseInt(resetMatch[1], 10) : 0;
    const h = resetMatch[2] ? Number.parseInt(resetMatch[2], 10) : 0;
    const m = resetMatch[3] ? Number.parseInt(resetMatch[3], 10) : 0;
    const s = resetMatch[4] ? Number.parseInt(resetMatch[4], 10) : 0;
    const total = d * 86_400 + h * 3600 + m * 60 + s;
    if (total > 0) return total;
  }
  const retryAfterMatch = text.match(/retry[- ]after[:\s]+(\d+)\s*s?/i);
  if (retryAfterMatch) {
    const sec = Number.parseInt(retryAfterMatch[1], 10);
    if (Number.isFinite(sec) && sec > 0) return sec;
  }
  return undefined;
}

export function classifyUpstreamError(
  messageText: string,
  opts?: {
    errorCode?: string;
    apiErrorStatus?: number | null;
    rateLimitInfo?: Record<string, unknown>;
  },
): UpstreamStreamError {
  const errCode = (opts?.errorCode ?? "").toLowerCase();
  const status = opts?.apiErrorStatus ?? null;
  const text = messageText.trim() || "Upstream Claude CLI returned an error.";

  if (
    errCode === "authentication_failed" ||
    status === 401 ||
    /not logged in|please run \/login|oauth.*expir|invalid.*token|unauthenticated|authentication_error|account_on_hold/i.test(
      text,
    )
  ) {
    return new UpstreamStreamError(401, "authentication_error", text);
  }

  if (
    errCode === "rate_limit" ||
    errCode === "rate_limit_error" ||
    status === 429 ||
    /rate.?limit|quota.*exceeded|quota\s+reached|usage limit|too many requests|429/i.test(text)
  ) {
    const resetsAt =
      opts?.rateLimitInfo && typeof opts.rateLimitInfo.resetsAt === "number"
        ? opts.rateLimitInfo.resetsAt
        : undefined;
    let retryAfterSec =
      resetsAt !== undefined ? Math.max(1, Math.ceil(resetsAt - Date.now() / 1000)) : undefined;
    if (retryAfterSec === undefined) {
      retryAfterSec = parseRetryAfterSecondsFromText(text);
    }
    return new UpstreamStreamError(429, "rate_limit_error", text, {
      resetAtEpochSec: resetsAt,
      retryAfterSec,
    });
  }

  if (
    errCode === "overloaded" ||
    errCode === "overloaded_error" ||
    status === 529 ||
    status === 503 ||
    /overloaded|529|service unavailable|capacity/i.test(text)
  ) {
    return new UpstreamStreamError(503, "overloaded_error", text);
  }

  if (status === 400 || /invalid_request_error|unknown model|model.*not found/i.test(text)) {
    return new UpstreamStreamError(400, "invalid_request_error", text);
  }

  return new UpstreamStreamError(502, "api_error", text);
}

function mapToolName(name: string, aliasMap?: ToolAliasMap): string {
  if (!aliasMap) return name;
  return aliasMap.toOriginalName.get(name) ?? name;
}

function deepCloneBlock(block: Record<string, unknown>, aliasMap?: ToolAliasMap): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...block };
  if (copy.type === "tool_use" && typeof copy.name === "string") {
    copy.name = mapToolName(copy.name, aliasMap);
  }
  return copy;
}

export function formatSseEvent(ev: AnthropicSseEvent): string {
  return `event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`;
}

/**
 * Translates CLI NDJSON stdout into a clean AsyncGenerator of Anthropic SSE events.
 * - Flushes message_start immediately when allowThinkingBlocks === true for sub-500ms TTFB
 *   and immediate SSE ping keepalive; buffers message_start ONLY when allowThinkingBlocks === false
 *   so X-Layer-Filtered-Blocks is accurately known before HTTP headers flush.
 * - Supports multi-turn internal subscription web search/fetch execution seamlessly while
 *   halting immediately on message_stop whenever any caller-owned MCP tool is invoked.
 * - Supports assistant prefill prefix stitching when emulated in compat mode.
 */
export function translateCliStream(options: TranslateStreamOptions): TranslationOutcome {
  let filteredThinking = false;
  let messageId: string | null = null;
  let assistantUuid: string | null = null;
  let stopReason: string | null = null;
  let resolvedModel = options.requestedModel;

  const stderrChunks: string[] = [];
  options.stderr.setEncoding("utf8");
  options.stderr.on("data", (chunk: string) => {
    if (stderrChunks.length < 64) {
      stderrChunks.push(chunk);
    }
  });

  async function* run(): AsyncGenerator<AnthropicSseEvent, void, void> {
    const rl = readline.createInterface({
      input: options.stdout,
      crlfDelay: Infinity,
    });

    const expectedMcpTools = options.aliasMap ? options.aliasMap.tools.map((t) => t.exposedFullName) : [];
    const expectedWebTools = getSafeBuiltinWebToolNames(options.builtinWebTools);
    const expectedTools = [...expectedMcpTools, ...expectedWebTools];
    const hasInternalWebTools = expectedWebTools.length > 0;

    let messageStartCount = 0;
    let pendingMessageStart: AnthropicSseEvent | null = null;
    let emittedMessageStart = false;
    let emittedMessageStop = false;
    let seenCallerToolUseInTurn = false;
    let seenInternalWebToolInTurn = false;
    let haltTriggered = false;
    let lastRateLimitInfo: Record<string, unknown> | undefined;
    let prefillRemaining = options.assistantPrefillPrefix ?? "";

    // Per-turn content block index remapping (continues monotonically across internal web-search turns)
    let skippedSourceIndices = new Set<number>();
    let indexMap = new Map<number, number>();
    let nextOutputIndex = 0;

    let fallbackAssistantMessage: Record<string, unknown> | null = null;
    let pendingError: UpstreamStreamError | null = null;

    const flushPendingMessageStart = function* (): Generator<AnthropicSseEvent, void, void> {
      if (pendingMessageStart && !emittedMessageStart) {
        emittedMessageStart = true;
        yield pendingMessageStart;
        pendingMessageStart = null;
      }
    };

    try {
      for await (const rawLine of rl) {
        if (haltTriggered) {
          break;
        }
        const trimmed = rawLine.trim();
        if (!trimmed) continue;

        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          continue;
        }

        const fType = frame.type;
        if (emittedMessageStop && fType === "stream_event") {
          continue;
        }

        // 1. System init frame -> runtime zero-leak audit (Rows 10-11)
        if (fType === "system" && frame.subtype === "init") {
          if (typeof frame.model === "string" && frame.model.length > 0) {
            resolvedModel = frame.model;
          }
          if (options.onInitFrame) {
            options.onInitFrame(frame);
          }
          const audit = auditInitFrame(frame, expectedTools);
          if (audit.toolLeak && options.onRuntimeDrift) {
            options.onRuntimeDrift("tool_isolation_hard", audit.toolLeak);
          }
          if ((audit.skillLeak || audit.pluginLeak) && options.onRuntimeDrift) {
            options.onRuntimeDrift("skills_settings_isolation", audit.skillLeak ?? audit.pluginLeak ?? "leak");
          }
          continue;
        }

        // 2. Rate-limit telemetry event + live quota cache
        if (fType === "rate_limit_event" && frame.rate_limit_info && typeof frame.rate_limit_info === "object") {
          const info = frame.rate_limit_info as Record<string, unknown>;
          lastRateLimitInfo = info;
          if (options.onRateLimitEvent) {
            options.onRateLimitEvent(info);
          }
          const status = typeof info.status === "string" ? info.status.toLowerCase() : "";
          if (status === "rejected" || status === "rate_limited" || status === "exceeded") {
            const rlType = typeof info.rateLimitType === "string" ? info.rateLimitType : "quota";
            pendingError = classifyUpstreamError(`Anthropic subscription rate limit reached (${rlType}).`, {
              errorCode: "rate_limit_error",
              apiErrorStatus: 429,
              rateLimitInfo: info,
            });
          }
          continue;
        }

        // 3. Partial streaming events (primary path)
        if (fType === "stream_event" && frame.event && typeof frame.event === "object") {
          const ev = frame.event as Record<string, unknown>;
          const evType = typeof ev.type === "string" ? ev.type : "";

          if (evType === "message_start") {
            messageStartCount += 1;
            seenCallerToolUseInTurn = false;
            seenInternalWebToolInTurn = false;
            skippedSourceIndices = new Set<number>();
            indexMap = new Map<number, number>();

            if (messageStartCount > 1) {
              if (!hasInternalWebTools) {
                // Never stream a second internal CLI turn unless internal web tools are active
                haltTriggered = true;
                options.onHaltToolUse();
                break;
              }
              // Continuation turn after internal web tool: suppress duplicate message_start
              continue;
            }

            const msg = ev.message && typeof ev.message === "object" ? { ...(ev.message as Record<string, unknown>) } : {};
            if (typeof msg.id === "string") messageId = msg.id;
            if (typeof msg.model === "string" && msg.model !== "<synthetic>") resolvedModel = msg.model;
            pendingMessageStart = { event: "message_start", data: { type: "message_start", message: msg } };

            // Fast TTFB: when thinking blocks are allowed, no thinking-filter header deferral is needed!
            if (options.allowThinkingBlocks) {
              yield* flushPendingMessageStart();
            }
            continue;
          }

          if (messageStartCount > 1 && !hasInternalWebTools) {
            continue;
          }

          if (evType === "content_block_start") {
            const srcIdx = typeof ev.index === "number" ? ev.index : 0;
            const rawCb =
              ev.content_block && typeof ev.content_block === "object"
                ? (ev.content_block as Record<string, unknown>)
                : {};
            const rawToolName = typeof rawCb.name === "string" ? rawCb.name : "";
            const cbType = typeof rawCb.type === "string" ? rawCb.type : "";

            if ((cbType === "thinking" || cbType === "redacted_thinking") && !options.allowThinkingBlocks) {
              skippedSourceIndices.add(srcIdx);
              filteredThinking = true;
              continue;
            }

            // Internal safe web tool blocks run inside Claude CLI; hide raw built-in tool_use from external caller
            if (
              (cbType === "tool_use" && isSafeBuiltinWebToolName(rawToolName)) ||
              cbType === "server_tool_use" ||
              cbType === "web_search_tool_result"
            ) {
              seenInternalWebToolInTurn = true;
              skippedSourceIndices.add(srcIdx);
              continue;
            }

            if (cbType === "tool_use") {
              if (isCallerMcpToolName(rawToolName) || !hasInternalWebTools) {
                seenCallerToolUseInTurn = true;
              }
            }

            const cb = deepCloneBlock(rawCb, options.aliasMap);
            const outIdx = nextOutputIndex;
            nextOutputIndex += 1;
            indexMap.set(srcIdx, outIdx);

            yield* flushPendingMessageStart();
            yield {
              event: "content_block_start",
              data: { type: "content_block_start", index: outIdx, content_block: cb },
            };

            if (cbType === "text" && prefillRemaining.length > 0) {
              yield {
                event: "content_block_delta",
                data: {
                  type: "content_block_delta",
                  index: outIdx,
                  delta: { type: "text_delta", text: prefillRemaining },
                },
              };
              prefillRemaining = "";
            }
            continue;
          }

          if (evType === "content_block_delta") {
            const srcIdx = typeof ev.index === "number" ? ev.index : 0;
            if (skippedSourceIndices.has(srcIdx)) continue;
            const outIdx = indexMap.get(srcIdx) ?? srcIdx;
            yield* flushPendingMessageStart();
            yield {
              event: "content_block_delta",
              data: { type: "content_block_delta", index: outIdx, delta: ev.delta },
            };
            continue;
          }

          if (evType === "content_block_stop") {
            const srcIdx = typeof ev.index === "number" ? ev.index : 0;
            if (skippedSourceIndices.has(srcIdx)) continue;
            const outIdx = indexMap.get(srcIdx) ?? srcIdx;
            yield* flushPendingMessageStart();
            yield {
              event: "content_block_stop",
              data: { type: "content_block_stop", index: outIdx },
            };
            continue;
          }

          if (evType === "message_delta") {
            const delta = ev.delta && typeof ev.delta === "object" ? (ev.delta as Record<string, unknown>) : {};
            const turnStop = typeof delta.stop_reason === "string" ? delta.stop_reason : null;
            if (turnStop) {
              stopReason = turnStop;
            }
            // If this turn only ran internal web tools (no caller MCP tool), wait for the follow-up grounded turn!
            if (turnStop === "tool_use" && seenInternalWebToolInTurn && !seenCallerToolUseInTurn) {
              continue;
            }
            yield* flushPendingMessageStart();
            const outData: Record<string, unknown> = { type: "message_delta", delta };
            if (ev.usage !== undefined) outData.usage = ev.usage;
            yield { event: "message_delta", data: outData };
            continue;
          }

          if (evType === "message_stop") {
            // Internal web tool turn completed -> continue reading next turn from CLI!
            if (stopReason === "tool_use" && seenInternalWebToolInTurn && !seenCallerToolUseInTurn) {
              continue;
            }
            yield* flushPendingMessageStart();
            emittedMessageStop = true;
            yield { event: "message_stop", data: { type: "message_stop" } };
            if (stopReason === "tool_use" || seenCallerToolUseInTurn) {
              haltTriggered = true;
              options.onHaltToolUse();
              break;
            }
            // On normal end_turn, continue draining trailing rate_limit_event & result lines until natural EOF
            continue;
          }

          if (evType === "ping") {
            yield { event: "ping", data: { type: "ping" } };
            continue;
          }

          continue;
        }

        // 4. Full assistant frame (handles synthetic auth/API errors + non-partial fallback)
        if (fType === "assistant") {
          if (typeof frame.uuid === "string") {
            assistantUuid = frame.uuid;
          }
          const isApiErr = frame.is_api_error_message === true || typeof frame.error === "string";
          const msgObj = frame.message && typeof frame.message === "object" ? (frame.message as Record<string, unknown>) : null;
          if (isApiErr || msgObj?.model === "<synthetic>") {
            let errText = "";
            if (msgObj && Array.isArray(msgObj.content)) {
              errText = msgObj.content
                .map((b) => (b && typeof b === "object" && typeof (b as Record<string, unknown>).text === "string" ? (b as Record<string, unknown>).text : ""))
                .filter(Boolean)
                .join(" ");
            }
            pendingError = classifyUpstreamError(errText || String(frame.error ?? "Upstream authentication/API error"), {
              errorCode: typeof frame.error === "string" ? frame.error : undefined,
              rateLimitInfo: lastRateLimitInfo,
            });
            continue;
          }
          if (msgObj && !emittedMessageStart && !pendingMessageStart) {
            fallbackAssistantMessage = msgObj;
          }
          continue;
        }

        // 5. Final result frame
        if (fType === "result") {
          if (emittedMessageStop) {
            break;
          }
          if (frame.is_error === true && !emittedMessageStop) {
            if (seenCallerToolUseInTurn && frame.subtype === "error_max_turns") {
              continue;
            }
            const errText =
              typeof frame.result === "string" && frame.result.length > 0
                ? frame.result
                : `Claude CLI returned error result (${String(frame.subtype ?? "error")})`;
            pendingError = classifyUpstreamError(errText, {
              errorCode: typeof frame.terminal_reason === "string" ? frame.terminal_reason : undefined,
              apiErrorStatus: typeof frame.api_error_status === "number" ? frame.api_error_status : null,
              rateLimitInfo: lastRateLimitInfo,
            });
          }
          continue;
        }
      }
    } finally {
      rl.close();
    }

    const exit = await options.exitPromise;

    if (exit.aborted) {
      return;
    }

    if (exit.timedOut && !emittedMessageStop) {
      throw new UpstreamStreamError(504, "api_error", "Upstream Claude CLI timed out before completing response.");
    }

    if (pendingError && !emittedMessageStop) {
      throw pendingError;
    }

    // Non-partial fallback synthesis if stream_events weren't emitted but an assistant frame arrived
    if (!emittedMessageStop && fallbackAssistantMessage) {
      const id =
        typeof fallbackAssistantMessage.id === "string"
          ? fallbackAssistantMessage.id
          : `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
      messageId = id;
      const model =
        typeof fallbackAssistantMessage.model === "string" ? fallbackAssistantMessage.model : resolvedModel;
      resolvedModel = model;
      const rawBlocks = Array.isArray(fallbackAssistantMessage.content)
        ? (fallbackAssistantMessage.content as Array<Record<string, unknown>>)
        : [];
      const outBlocks: Array<Record<string, unknown>> = [];
      for (const b of rawBlocks) {
        if ((b.type === "thinking" || b.type === "redacted_thinking") && !options.allowThinkingBlocks) {
          filteredThinking = true;
          continue;
        }
        outBlocks.push(deepCloneBlock(b, options.aliasMap));
      }

      const usage =
        fallbackAssistantMessage.usage && typeof fallbackAssistantMessage.usage === "object"
          ? (fallbackAssistantMessage.usage as Record<string, unknown>)
          : { input_tokens: 0, output_tokens: 0 };
      const finalStop =
        typeof fallbackAssistantMessage.stop_reason === "string" ? fallbackAssistantMessage.stop_reason : "end_turn";
      stopReason = finalStop;

      yield {
        event: "message_start",
        data: {
          type: "message_start",
          message: {
            id,
            type: "message",
            role: "assistant",
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage,
          },
        },
      };

      for (let idx = 0; idx < outBlocks.length; idx += 1) {
        const blk = outBlocks[idx];
        if (blk.type === "text") {
          const fullText = prefillRemaining
            ? `${prefillRemaining}${String(blk.text ?? "")}`
            : String(blk.text ?? "");
          prefillRemaining = "";
          yield {
            event: "content_block_start",
            data: { type: "content_block_start", index: idx, content_block: { type: "text", text: "" } },
          };
          yield {
            event: "content_block_delta",
            data: { type: "content_block_delta", index: idx, delta: { type: "text_delta", text: fullText } },
          };
          yield { event: "content_block_stop", data: { type: "content_block_stop", index: idx } };
        } else if (blk.type === "tool_use") {
          yield {
            event: "content_block_start",
            data: {
              type: "content_block_start",
              index: idx,
              content_block: { type: "tool_use", id: blk.id, name: blk.name, input: {} },
            },
          };
          yield {
            event: "content_block_delta",
            data: {
              type: "content_block_delta",
              index: idx,
              delta: { type: "input_json_delta", partial_json: JSON.stringify(blk.input ?? {}) },
            },
          };
          yield { event: "content_block_stop", data: { type: "content_block_stop", index: idx } };
        } else {
          yield {
            event: "content_block_start",
            data: { type: "content_block_start", index: idx, content_block: blk },
          };
          yield { event: "content_block_stop", data: { type: "content_block_stop", index: idx } };
        }
      }

      yield {
        event: "message_delta",
        data: { type: "message_delta", delta: { stop_reason: finalStop, stop_sequence: null }, usage },
      };
      yield { event: "message_stop", data: { type: "message_stop" } };
      emittedMessageStop = true;
      return;
    }

    if (!emittedMessageStop) {
      const stderrSummary = stderrChunks.join("").trim();
      const errMsg =
        stderrSummary ||
        `Claude CLI exited unexpectedly before message_stop (code=${String(exit.code)}, signal=${String(exit.signal)})`;
      throw classifyUpstreamError(errMsg, { rateLimitInfo: lastRateLimitInfo });
    }
  }

  return {
    events: run(),
    getMetadata: () => ({
      filteredThinking,
      messageId,
      assistantUuid,
      stopReason,
      resolvedModel,
    }),
  };
}

export async function collectMessageFromEvents(
  events: AsyncIterable<AnthropicSseEvent>,
  fallbackModel: string,
): Promise<AnthropicMessageResponse> {
  const msg: AnthropicMessageResponse = {
    id: `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
    type: "message",
    role: "assistant",
    model: fallbackModel,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
    },
  };

  const blocksByIndex = new Map<number, Record<string, unknown>>();
  const toolJsonBuffers = new Map<number, string>();

  for await (const ev of events) {
    const data = ev.data;
    if (ev.event === "message_start" && data.message && typeof data.message === "object") {
      const m = data.message as Record<string, unknown>;
      if (typeof m.id === "string") msg.id = m.id;
      if (typeof m.model === "string") msg.model = m.model;
      if (m.usage && typeof m.usage === "object") {
        const u = m.usage as Record<string, unknown>;
        if (typeof u.input_tokens === "number") msg.usage.input_tokens = u.input_tokens;
        if (typeof u.output_tokens === "number") msg.usage.output_tokens = u.output_tokens;
        if (typeof u.cache_creation_input_tokens === "number") {
          msg.usage.cache_creation_input_tokens = u.cache_creation_input_tokens;
        }
        if (typeof u.cache_read_input_tokens === "number") {
          msg.usage.cache_read_input_tokens = u.cache_read_input_tokens;
        }
      }
    } else if (ev.event === "content_block_start" && typeof data.index === "number" && data.content_block) {
      const cb = { ...(data.content_block as Record<string, unknown>) };
      blocksByIndex.set(data.index, cb);
      if (cb.type === "tool_use") {
        toolJsonBuffers.set(data.index, "");
      }
    } else if (ev.event === "content_block_delta" && typeof data.index === "number" && data.delta) {
      const blk = blocksByIndex.get(data.index);
      const delta = data.delta as Record<string, unknown>;
      if (!blk) continue;
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        blk.text = `${typeof blk.text === "string" ? blk.text : ""}${delta.text}`;
      } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
        blk.thinking = `${typeof blk.thinking === "string" ? blk.thinking : ""}${delta.thinking}`;
      } else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
        blk.signature = `${typeof blk.signature === "string" ? blk.signature : ""}${delta.signature}`;
      } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
        toolJsonBuffers.set(data.index, `${toolJsonBuffers.get(data.index) ?? ""}${delta.partial_json}`);
      }
    } else if (ev.event === "content_block_stop" && typeof data.index === "number") {
      const blk = blocksByIndex.get(data.index);
      if (blk && blk.type === "tool_use") {
        const rawJson = (toolJsonBuffers.get(data.index) ?? "").trim();
        if (rawJson.length > 0) {
          try {
            blk.input = JSON.parse(rawJson) as Record<string, unknown>;
          } catch {
            blk.input = {};
          }
        } else if (!blk.input || typeof blk.input !== "object") {
          blk.input = {};
        }
      }
    } else if (ev.event === "message_delta") {
      const delta = data.delta && typeof data.delta === "object" ? (data.delta as Record<string, unknown>) : null;
      if (delta) {
        if (typeof delta.stop_reason === "string") msg.stop_reason = delta.stop_reason;
        if (delta.stop_sequence !== undefined) {
          msg.stop_sequence = typeof delta.stop_sequence === "string" ? delta.stop_sequence : null;
        }
      }
      if (data.usage && typeof data.usage === "object") {
        const u = data.usage as Record<string, unknown>;
        if (typeof u.output_tokens === "number") msg.usage.output_tokens = u.output_tokens;
        if (typeof u.input_tokens === "number") msg.usage.input_tokens = u.input_tokens;
        if (typeof u.cache_creation_input_tokens === "number") {
          msg.usage.cache_creation_input_tokens = u.cache_creation_input_tokens;
        }
        if (typeof u.cache_read_input_tokens === "number") {
          msg.usage.cache_read_input_tokens = u.cache_read_input_tokens;
        }
        if (typeof u.reasoning_tokens === "number") {
          msg.usage.reasoning_tokens = u.reasoning_tokens;
        }
      }
    }
  }

  const orderedIndices = [...blocksByIndex.keys()].sort((a, b) => a - b);
  msg.content = orderedIndices.map((idx) => blocksByIndex.get(idx)!);
  return msg;
}
