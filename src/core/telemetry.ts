import crypto from "node:crypto";

export interface TelemetryAttachmentInfo {
  kind: "image" | "audio" | "document";
  mediaType: string;
  sourceType: "base64" | "url" | "text" | "file";
  bytesApprox: number;
  title?: string;
}

export interface TelemetryMessageDetail {
  role: string;
  preview: string;
  blocks: Array<{
    type: string;
    preview: string;
    meta?: Record<string, unknown>;
  }>;
}

export interface TelemetryToolCallInfo {
  id: string;
  name: string;
  argumentsJson: string;
}

export interface RequestLogEntry {
  seq: number;
  id: string;
  startedAt: string;
  completedAt: string | null;
  durationMs: number;
  ttftMs: number | null;
  method: string;
  path: string;
  protocol: "anthropic-messages" | "openai-chat" | "openai-responses" | "count-tokens" | "discovery" | "control" | "other";
  provider: string;
  routedProvider: string | null;
  status: number | "pending";
  stream: boolean;
  model: string | null;
  resolvedModel: string | null;
  effort: string | null;
  thinking: string | null;
  fastMode: boolean;
  webSearch: boolean;
  stopReason: string | null;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    reasoningTokens: number;
    totalTokens: number;
  };
  collapsedPrompt: string;
  collapsedResponse: string;
  systemPrompt: string | null;
  messages: TelemetryMessageDetail[];
  attachments: TelemetryAttachmentInfo[];
  toolsOffered: string[];
  responseThinking: string | null;
  responseText: string | null;
  responseToolCalls: TelemetryToolCallInfo[];
  responseHeaders: Record<string, string>;
  errorMessage: string | null;
}

export interface ProviderUsageStats {
  requests: number;
  llmRequests: number;
  activeRequests: number;
  errorRequests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export interface ModelUsageStats {
  model: string;
  provider: string;
  requests: number;
  errorRequests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  totalDurationMs: number;
  avgLatencyMs: number;
  lastUsedAt: string;
}

export interface TelemetrySummary {
  startedAt: string;
  uptimeSec: number;
  activeRequests: number;
  totalRequests: number;
  llmRequests: number;
  errorRequests: number;
  tokens: {
    input: number;
    output: number;
    cached: number;
    reasoning: number;
    total: number;
  };
  byProvider: Record<string, ProviderUsageStats>;
  byModel: Record<string, ModelUsageStats>;
}

export type TelemetryEventType = "log_start" | "log_update" | "log_complete" | "logs_cleared";

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}… [+${text.length - maxChars} chars]`;
}

function singleLinePreview(text: string, maxChars: number = 96): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars - 1)}…`;
}

function estimateBase64Bytes(b64: string): number {
  return Math.max(0, Math.floor((b64.length * 3) / 4));
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
}

/**
 * Extracts structured prompt previews, message blocks, attachments (images, audio/voice, PDFs),
 * effort/thinking settings, and offered tool names from any normalized MessagesCreateRequest.
 */
export function extractRequestInspection(
  reqBody: Record<string, unknown>,
  headers?: { effort?: string; fastMode?: boolean; webTools?: string },
): {
  model: string | null;
  effort: string | null;
  thinking: string | null;
  fastMode: boolean;
  webSearch: boolean;
  systemPrompt: string | null;
  messages: TelemetryMessageDetail[];
  attachments: TelemetryAttachmentInfo[];
  toolsOffered: string[];
  collapsedPrompt: string;
} {
  const model = typeof reqBody.model === "string" && reqBody.model.trim() ? reqBody.model.trim() : null;

  // Effort
  let effort: string | null = headers?.effort?.trim() || null;
  if (!effort && typeof reqBody.reasoning_effort === "string") effort = reqBody.reasoning_effort.trim();
  if (!effort && reqBody.output_config && typeof reqBody.output_config === "object") {
    const oc = reqBody.output_config as Record<string, unknown>;
    if (typeof oc.effort === "string") effort = oc.effort.trim();
  }
  if (!effort && reqBody.thinking && typeof reqBody.thinking === "object") {
    const th = reqBody.thinking as Record<string, unknown>;
    if (typeof th.effort === "string") effort = th.effort.trim();
  }

  // Thinking
  let thinking: string | null = null;
  if (reqBody.thinking && typeof reqBody.thinking === "object" && !Array.isArray(reqBody.thinking)) {
    const th = reqBody.thinking as Record<string, unknown>;
    const tType = typeof th.type === "string" ? th.type : "enabled";
    if (tType === "enabled" && typeof th.budget_tokens === "number") {
      thinking = `enabled(${th.budget_tokens})`;
    } else {
      thinking = tType;
    }
  } else if (effort) {
    thinking = "adaptive";
  }

  const fastMode =
    headers?.fastMode === true ||
    reqBody.fast_mode === true ||
    reqBody.speed === "fast" ||
    reqBody.service_tier === "priority";

  let webSearch = reqBody.enable_web_tools === true || Boolean(headers?.webTools);

  // System prompt
  let systemPrompt: string | null = null;
  if (typeof reqBody.system === "string" && reqBody.system.trim()) {
    systemPrompt = truncateText(reqBody.system, 16_384);
  } else if (Array.isArray(reqBody.system)) {
    const joined = reqBody.system
      .map((b) => (b && typeof b === "object" && typeof (b as Record<string, unknown>).text === "string" ? String((b as Record<string, unknown>).text) : ""))
      .filter(Boolean)
      .join("\n\n");
    if (joined.trim()) systemPrompt = truncateText(joined, 16_384);
  }

  // Tools
  const toolsOffered: string[] = [];
  if (Array.isArray(reqBody.tools)) {
    for (const rawT of reqBody.tools) {
      if (!rawT || typeof rawT !== "object") continue;
      const t = rawT as Record<string, unknown>;
      const tType = typeof t.type === "string" ? t.type : "";
      if (/^web_search|^web_fetch/i.test(tType)) {
        webSearch = true;
        toolsOffered.push(tType);
      } else if (typeof t.name === "string") {
        toolsOffered.push(t.name);
      } else if (t.function && typeof t.function === "object" && typeof (t.function as Record<string, unknown>).name === "string") {
        toolsOffered.push(String((t.function as Record<string, unknown>).name));
      }
    }
  }

  // Messages & multimodal attachments
  const attachments: TelemetryAttachmentInfo[] = [];
  const messages: TelemetryMessageDetail[] = [];
  let lastUserText = "";

  const rawMsgs = Array.isArray(reqBody.messages) ? reqBody.messages : [];
  for (const item of rawMsgs) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const role = typeof m.role === "string" ? m.role : "user";
    const blockDetails: TelemetryMessageDetail["blocks"] = [];
    const textPieces: string[] = [];

    if (typeof m.content === "string") {
      textPieces.push(m.content);
      blockDetails.push({ type: "text", preview: truncateText(m.content, 4096) });
    } else if (Array.isArray(m.content)) {
      for (const rawBlk of m.content) {
        if (!rawBlk || typeof rawBlk !== "object") continue;
        const b = rawBlk as Record<string, unknown>;
        const bType = typeof b.type === "string" ? b.type : "unknown";

        if (bType === "text" && typeof b.text === "string") {
          textPieces.push(b.text);
          blockDetails.push({ type: "text", preview: truncateText(b.text, 4096) });
        } else if (bType === "image" || bType === "document" || bType === "audio") {
          const src = b.source && typeof b.source === "object" ? (b.source as Record<string, unknown>) : {};
          const srcTypeRaw = typeof src.type === "string" ? src.type : "base64";
          const sourceType: TelemetryAttachmentInfo["sourceType"] =
            srcTypeRaw === "url" || srcTypeRaw === "text" || srcTypeRaw === "file" ? srcTypeRaw : "base64";
          const mediaType =
            typeof src.media_type === "string"
              ? src.media_type
              : bType === "image"
                ? "image/*"
                : bType === "audio"
                  ? "audio/*"
                  : "application/pdf";
          const bytesApprox =
            typeof src.data === "string"
              ? sourceType === "base64"
                ? estimateBase64Bytes(src.data)
                : Buffer.byteLength(src.data, "utf8")
              : 0;
          const title = typeof b.title === "string" ? b.title : undefined;
          const att: TelemetryAttachmentInfo = {
            kind: bType,
            mediaType,
            sourceType,
            bytesApprox,
            ...(title ? { title } : {}),
          };
          attachments.push(att);
          const badge = `[${bType.toUpperCase()}: ${mediaType}${bytesApprox > 0 ? ` · ${formatByteSize(bytesApprox)}` : ""}${title ? ` · "${title}"` : ""}]`;
          textPieces.push(badge);
          blockDetails.push({
            type: bType,
            preview: badge,
            meta: { mediaType, sourceType, bytesApprox, ...(typeof src.url === "string" ? { url: src.url } : {}) },
          });
        } else if (bType === "tool_use") {
          const name = typeof b.name === "string" ? b.name : "tool";
          const args = JSON.stringify(b.input ?? {});
          const prev = `tool_use ${name}(${truncateText(args, 240)})`;
          textPieces.push(prev);
          blockDetails.push({ type: "tool_use", preview: truncateText(args, 2048), meta: { id: b.id, name } });
        } else if (bType === "tool_result") {
          const cStr = typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? "");
          const prev = `tool_result(${String(b.tool_use_id ?? "")}): ${singleLinePreview(cStr, 80)}`;
          textPieces.push(prev);
          blockDetails.push({
            type: "tool_result",
            preview: truncateText(cStr, 2048),
            meta: { tool_use_id: b.tool_use_id, is_error: b.is_error === true },
          });
        } else if (bType === "thinking") {
          const thTxt = typeof b.thinking === "string" ? b.thinking : "";
          blockDetails.push({ type: "thinking", preview: truncateText(thTxt, 2048) });
        }
      }
    }

    const combined = textPieces.join(" ");
    if (role === "user" && combined.trim()) {
      lastUserText = combined;
    }
    messages.push({
      role,
      preview: singleLinePreview(combined, 120),
      blocks: blockDetails,
    });
  }

  const mediaSummaryParts: string[] = [];
  const imgCount = attachments.filter((a) => a.kind === "image").length;
  const audCount = attachments.filter((a) => a.kind === "audio").length;
  const docCount = attachments.filter((a) => a.kind === "document").length;
  if (imgCount > 0) mediaSummaryParts.push(`${imgCount} image${imgCount > 1 ? "s" : ""}`);
  if (audCount > 0) mediaSummaryParts.push(`${audCount} audio`);
  if (docCount > 0) mediaSummaryParts.push(`${docCount} doc${docCount > 1 ? "s" : ""}`);
  if (toolsOffered.length > 0) mediaSummaryParts.push(`${toolsOffered.length} tool${toolsOffered.length > 1 ? "s" : ""}`);

  const suffix = mediaSummaryParts.length > 0 ? ` [${mediaSummaryParts.join(", ")}]` : "";
  const basePreview = singleLinePreview(lastUserText, 84) || "(empty prompt)";
  const collapsedPrompt = `${basePreview}${suffix}`;

  return {
    model,
    effort,
    thinking,
    fastMode,
    webSearch,
    systemPrompt,
    messages,
    attachments,
    toolsOffered,
    collapsedPrompt,
  };
}

export class TelemetryStore extends EventTarget {
  private readonly maxEntries: number;
  private readonly startedAtMs: number;
  private readonly startedAtIso: string;
  private nextSeq: number = 1;
  private entries: RequestLogEntry[] = [];
  private bySeq: Map<number, RequestLogEntry> = new Map();

  private activeRequests: number = 0;
  private totalRequests: number = 0;
  private llmRequests: number = 0;
  private errorRequests: number = 0;
  private totalInputTokens: number = 0;
  private totalOutputTokens: number = 0;
  private totalCachedTokens: number = 0;
  private totalReasoningTokens: number = 0;

  private readonly providerStats: Map<string, ProviderUsageStats> = new Map();
  private readonly modelStats: Map<string, ModelUsageStats> = new Map();

  constructor(maxEntries: number = 250) {
    super();
    this.maxEntries = Math.max(20, maxEntries);
    this.startedAtMs = Date.now();
    this.startedAtIso = new Date(this.startedAtMs).toISOString();
  }

  private emitTelemetry(type: TelemetryEventType, entry?: RequestLogEntry): void {
    this.dispatchEvent(new CustomEvent(type, { detail: entry }));
  }

  public subscribe(type: TelemetryEventType, fn: (entry?: RequestLogEntry) => void): () => void {
    const handler = (ev: Event): void => {
      fn((ev as CustomEvent<RequestLogEntry | undefined>).detail);
    };
    this.addEventListener(type, handler);
    return () => this.removeEventListener(type, handler);
  }

  private getOrCreateProviderStats(provider: string): ProviderUsageStats {
    let st = this.providerStats.get(provider);
    if (!st) {
      st = {
        requests: 0,
        llmRequests: 0,
        activeRequests: 0,
        errorRequests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
      };
      this.providerStats.set(provider, st);
    }
    return st;
  }

  public startRequest(init: {
    method: string;
    path: string;
    protocol: RequestLogEntry["protocol"];
    provider: string;
    stream?: boolean;
    collapsedPrompt?: string;
    inspection?: ReturnType<typeof extractRequestInspection>;
  }): {
    entry: RequestLogEntry;
    markFirstToken: () => void;
    setRoutedProvider: (p: string) => void;
    appendThinking: (delta: string) => void;
    appendText: (delta: string) => void;
    addToolCall: (tc: TelemetryToolCallInfo) => void;
    complete: (fin: {
      status: number;
      resolvedModel?: string | null;
      stopReason?: string | null;
      inputTokens?: number;
      outputTokens?: number;
      cachedTokens?: number;
      reasoningTokens?: number;
      collapsedResponse?: string;
      responseHeaders?: Record<string, string>;
      errorMessage?: string | null;
    }) => void;
  } {
    const seq = this.nextSeq++;
    const startedMs = Date.now();
    const isLlm =
      init.protocol === "anthropic-messages" ||
      init.protocol === "openai-chat" ||
      init.protocol === "openai-responses";

    const insp = init.inspection;
    const entry: RequestLogEntry = {
      seq,
      id: `log_${String(seq).padStart(4, "0")}_${crypto.randomUUID().slice(0, 6)}`,
      startedAt: new Date(startedMs).toISOString(),
      completedAt: null,
      durationMs: 0,
      ttftMs: null,
      method: init.method,
      path: init.path,
      protocol: init.protocol,
      provider: init.provider,
      routedProvider: null,
      status: "pending",
      stream: init.stream === true,
      model: insp?.model ?? null,
      resolvedModel: null,
      effort: insp?.effort ?? null,
      thinking: insp?.thinking ?? null,
      fastMode: insp?.fastMode === true,
      webSearch: insp?.webSearch === true,
      stopReason: null,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
      },
      collapsedPrompt: insp?.collapsedPrompt ?? init.collapsedPrompt ?? `${init.method} ${init.path}`,
      collapsedResponse: "…",
      systemPrompt: insp?.systemPrompt ?? null,
      messages: insp?.messages ?? [],
      attachments: insp?.attachments ?? [],
      toolsOffered: insp?.toolsOffered ?? [],
      responseThinking: null,
      responseText: null,
      responseToolCalls: [],
      responseHeaders: {},
      errorMessage: null,
    };

    this.entries.push(entry);
    this.bySeq.set(seq, entry);
    while (this.entries.length > this.maxEntries) {
      const oldest = this.entries.shift();
      if (oldest) this.bySeq.delete(oldest.seq);
    }

    this.totalRequests += 1;
    if (isLlm) this.llmRequests += 1;
    this.activeRequests += 1;

    const pStats = this.getOrCreateProviderStats(init.provider);
    pStats.requests += 1;
    if (isLlm) pStats.llmRequests += 1;
    pStats.activeRequests += 1;

    this.emitTelemetry("log_start", entry);

    let settled = false;
    let thinkBuf = "";
    let textBuf = "";

    return {
      entry,
      markFirstToken: () => {
        if (entry.ttftMs === null) {
          entry.ttftMs = Date.now() - startedMs;
          this.emitTelemetry("log_update", entry);
        }
      },
      setRoutedProvider: (routed: string) => {
        if (routed && routed !== entry.provider) {
          entry.routedProvider = routed;
        }
      },
      appendThinking: (delta: string) => {
        if (!delta) return;
        if (entry.ttftMs === null) entry.ttftMs = Date.now() - startedMs;
        if (thinkBuf.length < 16_384) {
          thinkBuf += delta;
          entry.responseThinking = truncateText(thinkBuf, 16_384);
        }
      },
      appendText: (delta: string) => {
        if (!delta) return;
        if (entry.ttftMs === null) entry.ttftMs = Date.now() - startedMs;
        if (textBuf.length < 32_768) {
          textBuf += delta;
          entry.responseText = truncateText(textBuf, 32_768);
          entry.collapsedResponse = singleLinePreview(textBuf, 96);
        }
      },
      addToolCall: (tc: TelemetryToolCallInfo) => {
        if (entry.ttftMs === null) entry.ttftMs = Date.now() - startedMs;
        entry.responseToolCalls.push({
          id: tc.id,
          name: tc.name,
          argumentsJson: truncateText(tc.argumentsJson, 4096),
        });
      },
      complete: (fin) => {
        if (settled) return;
        settled = true;
        const now = Date.now();
        entry.completedAt = new Date(now).toISOString();
        entry.durationMs = Math.max(0, now - startedMs);
        entry.status = fin.status;
        if (fin.resolvedModel) entry.resolvedModel = fin.resolvedModel;
        if (fin.stopReason !== undefined) entry.stopReason = fin.stopReason;
        if (fin.responseHeaders) entry.responseHeaders = { ...fin.responseHeaders };
        if (fin.errorMessage) entry.errorMessage = fin.errorMessage;

        const inTok = Math.max(0, fin.inputTokens ?? 0);
        const outTok = Math.max(0, fin.outputTokens ?? 0);
        const cachedTok = Math.max(0, fin.cachedTokens ?? 0);
        const reasonTok = Math.max(0, fin.reasoningTokens ?? 0);
        const totTok = inTok + cachedTok + outTok;

        entry.usage = {
          inputTokens: inTok,
          outputTokens: outTok,
          cachedTokens: cachedTok,
          reasoningTokens: reasonTok,
          totalTokens: totTok,
        };

        if (fin.collapsedResponse) {
          entry.collapsedResponse = singleLinePreview(fin.collapsedResponse, 96);
        } else if (fin.errorMessage) {
          entry.collapsedResponse = `[HTTP ${fin.status}] ${singleLinePreview(fin.errorMessage, 84)}`;
        } else if (entry.responseToolCalls.length > 0 && !textBuf.trim()) {
          const names = entry.responseToolCalls.map((t) => `${t.name}(${singleLinePreview(t.argumentsJson, 36)})`).join(", ");
          entry.collapsedResponse = `[tool_use] ${singleLinePreview(names, 84)}`;
        } else if (textBuf.trim()) {
          entry.collapsedResponse = singleLinePreview(textBuf, 96);
        } else {
          entry.collapsedResponse = `HTTP ${fin.status}`;
        }

        this.activeRequests = Math.max(0, this.activeRequests - 1);
        pStats.activeRequests = Math.max(0, pStats.activeRequests - 1);

        const effectiveProvider = entry.routedProvider ?? entry.provider;
        const targetProvStats = this.getOrCreateProviderStats(effectiveProvider);
        if (effectiveProvider !== init.provider) {
          targetProvStats.requests += 1;
          if (isLlm) targetProvStats.llmRequests += 1;
        }

        const isErr = fin.status >= 400;
        if (isErr) {
          this.errorRequests += 1;
          targetProvStats.errorRequests += 1;
        }

        this.totalInputTokens += inTok;
        this.totalOutputTokens += outTok;
        this.totalCachedTokens += cachedTok;
        this.totalReasoningTokens += reasonTok;

        targetProvStats.inputTokens += inTok;
        targetProvStats.outputTokens += outTok;
        targetProvStats.cachedTokens += cachedTok;
        targetProvStats.reasoningTokens += reasonTok;
        targetProvStats.totalTokens += totTok;

        const modelKey = entry.resolvedModel ?? entry.model;
        if (isLlm && modelKey) {
          let mStats = this.modelStats.get(modelKey);
          if (!mStats) {
            mStats = {
              model: modelKey,
              provider: effectiveProvider,
              requests: 0,
              errorRequests: 0,
              inputTokens: 0,
              outputTokens: 0,
              cachedTokens: 0,
              reasoningTokens: 0,
              totalTokens: 0,
              totalDurationMs: 0,
              avgLatencyMs: 0,
              lastUsedAt: entry.completedAt,
            };
            this.modelStats.set(modelKey, mStats);
          }
          mStats.requests += 1;
          if (isErr) mStats.errorRequests += 1;
          mStats.inputTokens += inTok;
          mStats.outputTokens += outTok;
          mStats.cachedTokens += cachedTok;
          mStats.reasoningTokens += reasonTok;
          mStats.totalTokens += totTok;
          mStats.totalDurationMs += entry.durationMs;
          mStats.avgLatencyMs = Math.round(mStats.totalDurationMs / mStats.requests);
          mStats.lastUsedAt = entry.completedAt;
        }

        this.emitTelemetry("log_complete", entry);
      },
    };
  }

  public list(opts?: { limit?: number; method?: string; provider?: string; onlyLlm?: boolean }): RequestLogEntry[] {
    let items = this.entries;
    if (opts?.method) {
      const m = opts.method.toUpperCase();
      items = items.filter((e) => e.method === m);
    }
    if (opts?.provider) {
      const p = opts.provider.toLowerCase();
      items = items.filter((e) => e.provider === p || e.routedProvider === p);
    }
    if (opts?.onlyLlm) {
      items = items.filter(
        (e) => e.protocol === "anthropic-messages" || e.protocol === "openai-chat" || e.protocol === "openai-responses",
      );
    }
    const limit = opts?.limit && opts.limit > 0 ? opts.limit : items.length;
    return items.slice(-limit);
  }

  public getBySeq(seq: number): RequestLogEntry | null {
    return this.bySeq.get(seq) ?? null;
  }

  public clearLogs(): void {
    this.entries = [];
    this.bySeq.clear();
    this.emitTelemetry("logs_cleared");
  }

  public summary(): TelemetrySummary {
    const byProvider: Record<string, ProviderUsageStats> = {};
    for (const [k, v] of this.providerStats.entries()) {
      byProvider[k] = { ...v };
    }
    const byModel: Record<string, ModelUsageStats> = {};
    for (const [k, v] of this.modelStats.entries()) {
      byModel[k] = { ...v };
    }
    return {
      startedAt: this.startedAtIso,
      uptimeSec: Math.max(0, Math.floor((Date.now() - this.startedAtMs) / 1000)),
      activeRequests: this.activeRequests,
      totalRequests: this.totalRequests,
      llmRequests: this.llmRequests,
      errorRequests: this.errorRequests,
      tokens: {
        input: this.totalInputTokens,
        output: this.totalOutputTokens,
        cached: this.totalCachedTokens,
        reasoning: this.totalReasoningTokens,
        total: this.totalInputTokens + this.totalCachedTokens + this.totalOutputTokens,
      },
      byProvider,
      byModel,
    };
  }
}
