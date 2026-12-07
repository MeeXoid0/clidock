import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { AuthLoginHandle } from "./auth_controller.ts";
import { extractRequestInspection } from "./core/telemetry.ts";
import type { CliDockServerEngine, HttpListenInfo } from "./core/types.ts";
import { CLIDOCK_VERSION } from "./core/version.ts";
import {
  DockError,
  normalizeDockError,
  type MessagesCreateRequest,
  type RequestExecutionOptions,
} from "./engine.ts";
import {
  formatOpenAiErrorBody,
  messagesResponseToOpenAiChatJson,
  messagesStreamToOpenAiChatSse,
  openaiChatRequestToMessagesRequest,
} from "./protocols/openai_chat.ts";
import {
  messagesResponseToOpenAiResponsesJson,
  messagesStreamToOpenAiResponsesSse,
  openaiResponsesRequestToMessagesRequest,
} from "./protocols/openai_responses.ts";
import { formatSseEvent, type AnthropicMessageResponse, type AnthropicSseEvent } from "./stream_translator.ts";

export type { HttpListenInfo };

const LOCALHOST_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
const DESKTOP_SHELL_ORIGIN_RE = /^(?:file:\/\/.*|null|tauri:\/\/.*|capacitor:\/\/.*|app:\/\/.*|vscode-webview:\/\/.*)$/i;
const SAFE_HEADER_TOKEN_RE = /^[a-zA-Z0-9_-]{1,128}$/;

const BASE_ALLOWED_HEADERS = [
  "content-type",
  "accept",
  "x-api-key",
  "authorization",
  "openai-organization",
  "openai-project",
  "openai-beta",
  "anthropic-version",
  "anthropic-beta",
  "anthropic-dangerous-direct-browser-access",
  "x-clidock-provider",
  "x-clidock-effort",
  "x-clidock-advisor-model",
  "x-clidock-fallback-model",
  "x-clidock-fast-mode",
  "x-clidock-web-tools",
  "x-clidock-max-budget-usd",
  "x-clidock-task-budget",
  "x-clidock-allow-ignored-params",
  "x-session-key",
  "x-layer-allow-ignored-params",
  "x-layer-effort",
  "x-layer-advisor-model",
  "x-layer-fallback-model",
  "x-layer-fast-mode",
  "x-layer-web-tools",
  "x-layer-max-budget-usd",
  "x-layer-task-budget",
];

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getHeaderString(req: IncomingMessage, ...names: string[]): string | undefined {
  for (const name of names) {
    const raw = req.headers[name.toLowerCase()];
    if (Array.isArray(raw) && raw[0] !== undefined) return raw[0];
    if (typeof raw === "string") return raw;
  }
  return undefined;
}

function parseTruthyHeader(val?: string): boolean {
  if (!val) return false;
  const v = val.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on" || v === "*";
}

function parseOptionalFloat(val?: string): number | undefined {
  if (!val) return undefined;
  const n = Number.parseFloat(val.trim());
  return Number.isFinite(n) ? n : undefined;
}

function parseOptionalInt(val?: string): number | undefined {
  if (!val) return undefined;
  const n = Number.parseInt(val.trim(), 10);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Normalizes Anthropic (/messages, /messages/count_tokens), OpenAI (/chat/completions, /responses),
 * model discovery (/models), and CliDock profile/monitoring (/clidock/*) paths whether or not
 * the client base URL already includes /v1.
 */
export function normalizeApiPathname(rawPath: string): string {
  let clean = rawPath.replace(/\/{2,}/g, "/");
  if (clean.length > 1 && clean.endsWith("/")) {
    clean = clean.slice(0, -1);
  }
  while (clean.startsWith("/v1/v1/")) {
    clean = `/v1/${clean.slice("/v1/v1/".length)}`;
  }
  if (clean === "/v1/v1") {
    clean = "/v1";
  }
  if (
    clean === "/messages" ||
    clean === "/messages/count_tokens" ||
    clean === "/chat/completions" ||
    clean === "/responses" ||
    clean === "/models" ||
    clean.startsWith("/models/") ||
    clean.startsWith("/clidock/")
  ) {
    return `/v1${clean}`;
  }
  return clean;
}

function isOpenAiPathname(pathname: string): boolean {
  return pathname === "/v1/chat/completions" || pathname === "/v1/responses";
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  const headers: Record<string, string | number> = {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
    "Cache-Control": "no-store",
    ...extraHeaders,
  };
  res.writeHead(statusCode, headers);
  res.end(payload);
}

function writeProtocolError(
  res: ServerResponse,
  err: DockError,
  openAiFormat: boolean,
  corsHeaders?: Record<string, string>,
): void {
  const extra: Record<string, string> = { ...corsHeaders };
  if (err.retryAfterSec !== undefined) {
    extra["Retry-After"] = String(err.retryAfterSec);
  }
  const payload = openAiFormat
    ? formatOpenAiErrorBody(err)
    : {
        type: "error",
        error: {
          type: err.errorType,
          message: err.message,
        },
      };
  writeJson(res, err.statusCode, payload, extra);
}

async function readJsonBody(req: IncomingMessage, maxBodyBytes: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBodyBytes) {
        settled = true;
        req.pause();
        reject(
          new DockError(
            400,
            "invalid_request_error",
            `Request body exceeds maximum allowed size of ${maxBodyBytes} bytes.`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(new DockError(400, "invalid_request_error", `Request read error: ${err.message}`));
      }
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new DockError(400, "invalid_request_error", "Request JSON body must be an object."));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new DockError(400, "invalid_request_error", "Malformed JSON request body."));
      }
    });
  });
}

function wrapStreamWithTelemetry(
  source: AsyncIterable<AnthropicSseEvent>,
  tracker: ReturnType<CliDockServerEngine["telemetry"]["startRequest"]>,
  fallbackModel: string,
  responseHeaders: Record<string, string>,
): AsyncGenerator<AnthropicSseEvent, void, void> {
  if (responseHeaders["X-CliDock-Provider"]) {
    tracker.setRoutedProvider(responseHeaders["X-CliDock-Provider"]);
  }

  return (async function* () {
    let resolvedModel = fallbackModel;
    let stopReason: string | null = null;
    let inTok = 0;
    let outTok = 0;
    let cachedTok = 0;
    let reasonTok = 0;
    const toolBuffers = new Map<number, { id: string; name: string; buf: string }>();

    try {
      for await (const ev of source) {
        const d = ev.data;
        if (ev.event === "message_start" && d.message && typeof d.message === "object") {
          const m = d.message as Record<string, unknown>;
          if (typeof m.model === "string" && m.model) resolvedModel = m.model;
          if (m.usage && typeof m.usage === "object") {
            const u = m.usage as Record<string, unknown>;
            if (typeof u.input_tokens === "number") inTok = u.input_tokens;
            if (typeof u.output_tokens === "number") outTok = u.output_tokens;
            if (typeof u.cache_read_input_tokens === "number") cachedTok = u.cache_read_input_tokens;
            if (typeof u.reasoning_tokens === "number") reasonTok = u.reasoning_tokens;
          }
        } else if (ev.event === "content_block_start" && typeof d.index === "number" && d.content_block) {
          const cb = d.content_block as Record<string, unknown>;
          if (cb.type === "tool_use") {
            toolBuffers.set(d.index, {
              id: typeof cb.id === "string" ? cb.id : "tool_1",
              name: typeof cb.name === "string" ? cb.name : "tool",
              buf: "",
            });
          }
        } else if (ev.event === "content_block_delta" && typeof d.index === "number" && d.delta) {
          const delta = d.delta as Record<string, unknown>;
          if (delta.type === "text_delta" && typeof delta.text === "string") {
            tracker.appendText(delta.text);
          } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
            tracker.appendThinking(delta.thinking);
          } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
            const tb = toolBuffers.get(d.index);
            if (tb) tb.buf += delta.partial_json;
          }
        } else if (ev.event === "content_block_stop" && typeof d.index === "number") {
          const tb = toolBuffers.get(d.index);
          if (tb) {
            tracker.addToolCall({ id: tb.id, name: tb.name, argumentsJson: tb.buf || "{}" });
            toolBuffers.delete(d.index);
          }
        } else if (ev.event === "message_delta") {
          const delta = d.delta && typeof d.delta === "object" ? (d.delta as Record<string, unknown>) : null;
          if (delta && typeof delta.stop_reason === "string") stopReason = delta.stop_reason;
          if (d.usage && typeof d.usage === "object") {
            const u = d.usage as Record<string, unknown>;
            if (typeof u.input_tokens === "number") inTok = u.input_tokens;
            if (typeof u.output_tokens === "number") outTok = u.output_tokens;
            if (typeof u.cache_read_input_tokens === "number") cachedTok = u.cache_read_input_tokens;
            if (typeof u.reasoning_tokens === "number") reasonTok = u.reasoning_tokens;
          }
        }
        yield ev;
      }

      tracker.complete({
        status: 200,
        resolvedModel,
        stopReason,
        inputTokens: inTok,
        outputTokens: outTok,
        cachedTokens: cachedTok,
        reasoningTokens: reasonTok,
        responseHeaders,
      });
    } catch (err) {
      const norm = normalizeDockError(err);
      tracker.complete({
        status: norm.statusCode,
        resolvedModel,
        stopReason: "error",
        inputTokens: inTok,
        outputTokens: outTok,
        cachedTokens: cachedTok,
        reasoningTokens: reasonTok,
        responseHeaders,
        errorMessage: norm.message,
      });
      throw err;
    }
  })();
}

function recordJsonMessageTelemetry(
  msg: AnthropicMessageResponse,
  tracker: ReturnType<CliDockServerEngine["telemetry"]["startRequest"]>,
  responseHeaders: Record<string, string>,
): void {
  if (responseHeaders["X-CliDock-Provider"]) {
    tracker.setRoutedProvider(responseHeaders["X-CliDock-Provider"]);
  }
  for (const b of msg.content) {
    if (b.type === "thinking" && typeof b.thinking === "string") {
      tracker.appendThinking(b.thinking);
    } else if (b.type === "text" && typeof b.text === "string") {
      tracker.appendText(b.text);
    } else if (b.type === "tool_use") {
      tracker.addToolCall({
        id: typeof b.id === "string" ? b.id : "tool_1",
        name: typeof b.name === "string" ? b.name : "tool",
        argumentsJson: JSON.stringify(b.input ?? {}),
      });
    }
  }
  tracker.complete({
    status: 200,
    resolvedModel: msg.model,
    stopReason: msg.stop_reason,
    inputTokens: msg.usage?.input_tokens ?? 0,
    outputTokens: msg.usage?.output_tokens ?? 0,
    cachedTokens: msg.usage?.cache_read_input_tokens ?? 0,
    reasoningTokens: msg.usage?.reasoning_tokens ?? 0,
    responseHeaders,
  });
}

export class ApiHttpServer {
  private readonly engine: CliDockServerEngine;
  private server: http.Server | null = null;
  private listenPort: number | null = null;
  private readonly activeLogins: Map<string, AuthLoginHandle> = new Map();
  private readonly activeLogStreams: Set<ServerResponse> = new Set();

  constructor(engine: CliDockServerEngine) {
    this.engine = engine;
  }

  private checkHostAndOrigin(req: IncomingMessage): { corsHeaders: Record<string, string> } {
    const hostHeader = getHeaderString(req, "host");
    if (!hostHeader || !LOCALHOST_HOST_RE.test(hostHeader.trim())) {
      throw new DockError(
        400,
        "invalid_request_error",
        `Rejected non-localhost Host header '${hostHeader ?? ""}' (DNS-rebinding protection).`,
      );
    }

    const originHeader = getHeaderString(req, "origin");
    const corsHeaders: Record<string, string> = {};
    if (originHeader && originHeader.trim().length > 0) {
      const origin = originHeader.trim();
      const explicitlyAllowed =
        this.engine.corsOrigins.includes("*") || this.engine.corsOrigins.includes(origin);
      const desktopAllowed = this.engine.allowDesktopOrigins && DESKTOP_SHELL_ORIGIN_RE.test(origin);

      if (!explicitlyAllowed && !desktopAllowed) {
        throw new DockError(
          400,
          "invalid_request_error",
          `Rejected non-allowlisted browser Origin '${origin}' (CSRF protection). Add to CLIDOCK_CORS_ORIGINS if trusted.`,
        );
      }

      const allowHeaderSet = new Set<string>(BASE_ALLOWED_HEADERS);
      const reqHeadersRaw = getHeaderString(req, "access-control-request-headers");
      if (reqHeadersRaw) {
        for (const h of reqHeadersRaw.split(",")) {
          const clean = h.trim().toLowerCase();
          if (clean && SAFE_HEADER_TOKEN_RE.test(clean)) {
            allowHeaderSet.add(clean);
          }
        }
      }

      corsHeaders["Access-Control-Allow-Origin"] = origin;
      corsHeaders["Vary"] = "Origin";
      corsHeaders["Access-Control-Allow-Headers"] = [...allowHeaderSet].join(", ");
      corsHeaders["Access-Control-Allow-Methods"] = "GET, POST, DELETE, OPTIONS";
      corsHeaders["Access-Control-Expose-Headers"] = [
        "X-CliDock-Provider",
        "X-CliDock-Session",
        "X-CliDock-Failover",
        "X-CliDock-Model-Actual",
        "X-CliDock-Alias",
        "X-CliDock-Normalized-Schemas",
        "X-CliDock-Ignored-Params",
        "X-CliDock-Assisted-Params",
        "X-CliDock-Filtered-Blocks",
        "X-CliDock-Version-Warning",
        "X-CliDock-Quota-5h",
        "X-CliDock-Quota-7d",
        "X-Layer-Ignored-Params",
        "X-Layer-Assisted-Params",
        "X-Layer-Filtered-Blocks",
        "X-Layer-Version-Warning",
        "X-Layer-Token-Count",
        "X-Layer-Quota-5h",
        "X-Layer-Quota-7d",
        "Retry-After",
      ].join(", ");
    }

    return { corsHeaders };
  }

  private checkApiKey(req: IncomingMessage, requireKeyAlways: boolean): void {
    const expected = this.engine.apiKey;
    if (!expected) {
      if (requireKeyAlways) {
        throw new DockError(
          401,
          "authentication_error",
          "Control API requires an explicit apiKey (CLIDOCK_API_KEY) to be configured.",
        );
      }
      return;
    }

    const xApiKey = getHeaderString(req, "x-api-key")?.trim();
    const authHeader = getHeaderString(req, "authorization")?.trim();
    let supplied: string | undefined = xApiKey;
    if (!supplied && authHeader && /^bearer\s+/i.test(authHeader)) {
      supplied = authHeader.replace(/^bearer\s+/i, "").trim();
    }

    if (!supplied || !timingSafeStringEqual(supplied, expected)) {
      throw new DockError(401, "authentication_error", "Invalid or missing API key.");
    }
  }

  private extractExecutionOptions(req: IncomingMessage, signal: AbortSignal): RequestExecutionOptions {
    const providerOverride = getHeaderString(req, "x-clidock-provider")?.trim().toLowerCase();
    return {
      signal,
      sessionKeyHeader: getHeaderString(req, "x-session-key"),
      allowIgnoredParamsHeader: parseTruthyHeader(
        getHeaderString(req, "x-clidock-allow-ignored-params", "x-layer-allow-ignored-params"),
      ),
      anthropicBetaHeader: getHeaderString(req, "anthropic-beta"),
      effortHeader: getHeaderString(req, "x-clidock-effort", "x-layer-effort"),
      advisorModelHeader: getHeaderString(req, "x-clidock-advisor-model", "x-layer-advisor-model"),
      fallbackModelHeader: getHeaderString(req, "x-clidock-fallback-model", "x-layer-fallback-model"),
      fastModeHeader: parseTruthyHeader(getHeaderString(req, "x-clidock-fast-mode", "x-layer-fast-mode")),
      webToolsHeader: getHeaderString(req, "x-clidock-web-tools", "x-layer-web-tools"),
      maxBudgetUsdHeader: parseOptionalFloat(
        getHeaderString(req, "x-clidock-max-budget-usd", "x-layer-max-budget-usd"),
      ),
      taskBudgetTokensHeader: parseOptionalInt(
        getHeaderString(req, "x-clidock-task-budget", "x-layer-task-budget"),
      ),
      ...(providerOverride ? { customHeaders: { "X-CliDock-Provider": providerOverride } } : {}),
    };
  }

  private async buildProfileManifest(refresh: boolean): Promise<Record<string, unknown>> {
    const port = this.listenPort ?? this.engine.port;
    const baseUrl = `http://${this.engine.host}:${port}`;

    let quotasByProvider: Record<string, unknown>;
    if (this.engine.allQuotas) {
      quotasByProvider = await this.engine.allQuotas(refresh);
    } else {
      const q = refresh && this.engine.refreshQuota ? await this.engine.refreshQuota() : this.engine.quota();
      quotasByProvider = { [this.engine.provider]: q };
    }

    let authByProvider: Record<string, unknown>;
    if (this.engine.allAuthStatuses) {
      authByProvider = await this.engine.allAuthStatuses();
    } else {
      const st = await this.engine.authStatus().catch(() => null);
      authByProvider = { [this.engine.provider]: st };
    }

    const modelsList = this.engine.listModels();
    const modalitySet = new Set<string>();
    const effortSet = new Set<string>();
    let anyWebSearch = false;
    let anyFastMode = false;

    for (const m of modelsList.data) {
      for (const mod of m.input_modalities ?? ["text"]) modalitySet.add(mod);
      for (const eff of m.supported_efforts ?? []) effortSet.add(eff);
      if (m.capabilities?.web_search) anyWebSearch = true;
      if (m.capabilities?.fast_mode) anyFastMode = true;
    }

    return {
      object: "clidock.profile",
      clidock_version: CLIDOCK_VERSION,
      provider: this.engine.provider,
      mode: this.engine.provider === "gateway" ? "gateway" : "single",
      profile: this.engine.profile,
      host: this.engine.host,
      port,
      base_url: baseUrl,
      auth_required_for_api: Boolean(this.engine.apiKey),
      endpoints: {
        anthropic_messages: `${baseUrl}/v1/messages`,
        anthropic_count_tokens: `${baseUrl}/v1/messages/count_tokens`,
        openai_chat_completions: `${baseUrl}/v1/chat/completions`,
        openai_responses: `${baseUrl}/v1/responses`,
        models: `${baseUrl}/v1/models`,
        profile: `${baseUrl}/v1/clidock/profile`,
        usage: `${baseUrl}/v1/clidock/usage`,
        logs: `${baseUrl}/v1/clidock/logs`,
        logs_stream: `${baseUrl}/v1/clidock/logs/stream`,
        health: `${baseUrl}/health`,
      },
      headers: {
        provider_override: "X-CliDock-Provider",
        effort_override: "X-CliDock-Effort",
        fast_mode: "X-CliDock-Fast-Mode",
        web_tools: "X-CliDock-Web-Tools",
        advisor_model: "X-CliDock-Advisor-Model",
        fallback_model: "X-CliDock-Fallback-Model",
        max_budget_usd: "X-CliDock-Max-Budget-Usd",
        task_budget_tokens: "X-CliDock-Task-Budget",
        extended_context_beta: "anthropic-beta: context-1m-2025-08-07",
      },
      capabilities: {
        streaming_sse: true,
        protocols: ["anthropic-messages", "openai-chat-completions", "openai-responses"],
        thinking: true,
        supported_efforts: [...effortSet],
        custom_tools: true,
        parallel_tool_calls: true,
        tool_choice: ["auto", "any", "tool", "none"],
        web_search: anyWebSearch,
        structured_json_schema: true,
        tool_schema_normalization: true,
        fast_mode: anyFastMode,
        prefix_model_routing: this.engine.provider === "gateway",
        virtual_model_aliases: this.engine.provider === "gateway",
        quota_aware_failover: this.engine.provider === "gateway",
        live_log_stream_sse: true,
        input_modalities: [...modalitySet],
        output_modalities: ["text"],
      },
      health: this.engine.health(),
      auth: authByProvider,
      quotas: quotasByProvider,
      session_telemetry: this.engine.telemetry.summary(),
      models: modelsList.data,
    };
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let corsHeaders: Record<string, string> = {};
    let pathname = "/";
    let activeTracker: ReturnType<CliDockServerEngine["telemetry"]["startRequest"]> | null = null;

    try {
      const sec = this.checkHostAndOrigin(req);
      corsHeaders = sec.corsHeaders;

      const method = (req.method ?? "GET").toUpperCase();
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      pathname = normalizeApiPathname(parsedUrl.pathname);

      if (method === "OPTIONS") {
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }

      if (method === "GET" && (pathname === "/" || pathname === "/v1")) {
        const port = this.listenPort ?? this.engine.port;
        writeJson(
          res,
          200,
          {
            name: "clidock",
            version: CLIDOCK_VERSION,
            status: this.engine.isHealthy() ? "ok" : "unhealthy",
            provider: this.engine.provider,
            profile: this.engine.profile,
            endpoints: [
              "/v1/models",
              "/v1/messages",
              "/v1/chat/completions",
              "/v1/responses",
              "/v1/clidock/profile",
              "/v1/clidock/usage",
              "/v1/clidock/logs",
              "/v1/clidock/logs/stream",
              "/health",
            ],
            port,
          },
          corsHeaders,
        );
        return;
      }

      if (method === "GET" && (pathname === "/health" || pathname === "/v1/health")) {
        const health = this.engine.health();
        const code = this.engine.isHealthy() ? 200 : 503;
        writeJson(res, code, health, corsHeaders);
        return;
      }

      if (pathname.startsWith("/control/")) {
        if (!this.engine.enableControlApi) {
          throw new DockError(404, "not_found_error", `Route not found: ${method} ${pathname}`);
        }
        this.checkApiKey(req, true);
        await this.handleControlRoute(method, pathname, req, res, corsHeaders);
        return;
      }

      if (pathname.startsWith("/v1/")) {
        this.checkApiKey(req, false);

        if (method === "GET" && pathname === "/v1/clidock/profile") {
          const refresh = parseTruthyHeader(parsedUrl.searchParams.get("refresh") ?? undefined);
          const manifest = await this.buildProfileManifest(refresh);
          writeJson(res, 200, manifest, corsHeaders);
          return;
        }

        if (method === "GET" && pathname === "/v1/clidock/usage") {
          const refresh = parseTruthyHeader(parsedUrl.searchParams.get("refresh") ?? undefined);
          let quotas: Record<string, unknown>;
          if (this.engine.allQuotas) {
            quotas = await this.engine.allQuotas(refresh);
          } else {
            const q = refresh && this.engine.refreshQuota ? await this.engine.refreshQuota() : this.engine.quota();
            quotas = { [this.engine.provider]: q };
          }
          writeJson(
            res,
            200,
            {
              object: "clidock.usage",
              updated_at: new Date().toISOString(),
              provider: this.engine.provider,
              quotas,
              session_telemetry: this.engine.telemetry.summary(),
            },
            corsHeaders,
          );
          return;
        }

        if (method === "GET" && pathname === "/v1/clidock/logs") {
          const seqParam = parseOptionalInt(parsedUrl.searchParams.get("seq") ?? undefined);
          if (seqParam !== undefined) {
            const entry = this.engine.telemetry.getBySeq(seqParam);
            if (!entry) {
              throw new DockError(404, "not_found_error", `Log entry #${seqParam} not found.`);
            }
            writeJson(res, 200, entry, corsHeaders);
            return;
          }
          const limit = parseOptionalInt(parsedUrl.searchParams.get("limit") ?? undefined) ?? 50;
          const onlyLlm = parseTruthyHeader(parsedUrl.searchParams.get("only_llm") ?? undefined);
          const provFilter = parsedUrl.searchParams.get("provider") ?? undefined;
          const entries = this.engine.telemetry.list({ limit, onlyLlm, provider: provFilter });
          writeJson(
            res,
            200,
            {
              object: "clidock.logs",
              count: entries.length,
              summary: this.engine.telemetry.summary(),
              data: entries,
            },
            corsHeaders,
          );
          return;
        }

        if (method === "GET" && pathname === "/v1/clidock/logs/stream") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
            ...corsHeaders,
          });
          this.activeLogStreams.add(res);
          res.write(`event: connected\ndata: ${JSON.stringify({ provider: this.engine.provider, version: CLIDOCK_VERSION })}\n\n`);

          const sendLogEvent = (type: string, entry?: unknown): void => {
            if (res.writableEnded) return;
            res.write(`event: ${type}\ndata: ${JSON.stringify(entry !== undefined ? { entry } : {})}\n\n`);
          };
          const unsubStart = this.engine.telemetry.subscribe("log_start", (e) => sendLogEvent("log_start", e));
          const unsubUpdate = this.engine.telemetry.subscribe("log_update", (e) => sendLogEvent("log_update", e));
          const unsubComplete = this.engine.telemetry.subscribe("log_complete", (e) => sendLogEvent("log_complete", e));
          const unsubCleared = this.engine.telemetry.subscribe("logs_cleared", (e) => sendLogEvent("logs_cleared", e));

          const pingTimer = setInterval(() => {
            if (!res.writableEnded) res.write(": keepalive\n\n");
          }, this.engine.ssePingIntervalMs);
          pingTimer.unref();

          const cleanup = (): void => {
            this.activeLogStreams.delete(res);
            clearInterval(pingTimer);
            unsubStart();
            unsubUpdate();
            unsubComplete();
            unsubCleared();
          };
          res.once("close", cleanup);
          return;
        }

        if (method === "GET" && pathname === "/v1/models") {
          const tracker = this.engine.telemetry.startRequest({
            method: "GET",
            path: "/v1/models",
            protocol: "discovery",
            provider: this.engine.provider,
            collapsedPrompt: "GET /v1/models",
          });
          const list = this.engine.listModels();
          tracker.complete({
            status: 200,
            collapsedResponse: `${list.data.length} models returned`,
          });
          writeJson(res, 200, list, corsHeaders);
          return;
        }

        if (method === "GET" && pathname.startsWith("/v1/models/")) {
          const modelId = decodeURIComponent(pathname.slice("/v1/models/".length));
          const found = this.engine.getModel(modelId);
          if (!found) {
            throw new DockError(404, "not_found_error", `Model '${modelId}' not found.`);
          }
          writeJson(res, 200, found, corsHeaders);
          return;
        }

        if (method === "POST" && pathname === "/v1/messages/count_tokens") {
          const body = await readJsonBody(req, this.engine.maxBodyBytes);
          const tracker = this.engine.telemetry.startRequest({
            method: "POST",
            path: "/v1/messages/count_tokens",
            protocol: "count-tokens",
            provider: this.engine.provider,
            inspection: extractRequestInspection(body),
          });
          activeTracker = tracker;
          const counted = this.engine.countTokens(body as Partial<MessagesCreateRequest>);
          tracker.complete({
            status: 200,
            inputTokens: counted.input_tokens,
            collapsedResponse: `input_tokens: ${counted.input_tokens}`,
            responseHeaders: counted.headers,
          });
          writeJson(res, 200, { input_tokens: counted.input_tokens }, { ...corsHeaders, ...counted.headers });
          return;
        }

        if (method === "POST" && pathname === "/v1/messages") {
          await this.handleMessagesPost(req, res, corsHeaders, (t) => {
            activeTracker = t;
          });
          return;
        }

        if (method === "POST" && pathname === "/v1/chat/completions") {
          await this.handleOpenAiChatPost(req, res, corsHeaders, (t) => {
            activeTracker = t;
          });
          return;
        }

        if (method === "POST" && pathname === "/v1/responses") {
          await this.handleOpenAiResponsesPost(req, res, corsHeaders, (t) => {
            activeTracker = t;
          });
          return;
        }
      }

      throw new DockError(404, "not_found_error", `Route not found: ${method} ${pathname}`);
    } catch (err) {
      const dockErr = normalizeDockError(err);
      if (activeTracker) {
        activeTracker.complete({
          status: dockErr.statusCode,
          stopReason: "error",
          errorMessage: dockErr.message,
        });
      } else if (req.method === "POST" || pathname.startsWith("/v1/")) {
        const errTracker = this.engine.telemetry.startRequest({
          method: (req.method ?? "GET").toUpperCase(),
          path: pathname,
          protocol: isOpenAiPathname(pathname)
            ? pathname === "/v1/responses"
              ? "openai-responses"
              : "openai-chat"
            : pathname === "/v1/messages"
              ? "anthropic-messages"
              : "other",
          provider: this.engine.provider,
          collapsedPrompt: `${(req.method ?? "GET").toUpperCase()} ${pathname}`,
        });
        errTracker.complete({
          status: dockErr.statusCode,
          stopReason: "error",
          errorMessage: dockErr.message,
        });
      }

      this.engine.logHttpError({
        provider: this.engine.provider,
        method: req.method ?? "GET",
        url: req.url ?? "/",
        statusCode: dockErr.statusCode,
        errorType: dockErr.errorType,
        message: dockErr.message,
        origin: getHeaderString(req, "origin") ?? null,
      });
      if (!res.headersSent) {
        writeProtocolError(res, dockErr, isOpenAiPathname(pathname), corsHeaders);
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }

  private async handleMessagesPost(
    req: IncomingMessage,
    res: ServerResponse,
    corsHeaders: Record<string, string>,
    registerTracker: (t: ReturnType<CliDockServerEngine["telemetry"]["startRequest"]>) => void,
  ): Promise<void> {
    const body = (await readJsonBody(req, this.engine.maxBodyBytes)) as MessagesCreateRequest;
    const abortController = new AbortController();
    let requestFinished = false;
    const onClose = (): void => {
      if (!requestFinished) abortController.abort();
    };
    res.on("close", onClose);

    const execOpts = this.extractExecutionOptions(req, abortController.signal);
    const tracker = this.engine.telemetry.startRequest({
      method: "POST",
      path: "/v1/messages",
      protocol: "anthropic-messages",
      provider: this.engine.provider,
      stream: body.stream === true,
      inspection: extractRequestInspection(body as Record<string, unknown>, {
        effort: execOpts.effortHeader,
        fastMode: execOpts.fastModeHeader,
        webTools: execOpts.webToolsHeader,
      }),
    });
    registerTracker(tracker);

    try {
      if (body.stream === true) {
        const streamResult = await this.engine.createMessageStream(body, execOpts);
        const outHeaders: Record<string, string> = {
          "X-CliDock-Provider": this.engine.provider,
          ...corsHeaders,
          ...streamResult.headers,
        };
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
          ...outHeaders,
        });

        const pingTimer = setInterval(() => {
          if (!res.writableEnded && !abortController.signal.aborted) {
            res.write(formatSseEvent({ event: "ping", data: { type: "ping" } }));
          }
        }, this.engine.ssePingIntervalMs);
        pingTimer.unref();

        const tapped = wrapStreamWithTelemetry(streamResult.stream, tracker, body.model, outHeaders);
        try {
          for await (const ev of tapped) {
            if (abortController.signal.aborted || res.writableEnded) break;
            res.write(formatSseEvent(ev));
          }
        } catch (streamErr) {
          if (!res.writableEnded && !abortController.signal.aborted) {
            const norm = normalizeDockError(streamErr);
            res.write(
              formatSseEvent({
                event: "error",
                data: { type: "error", error: { type: norm.errorType, message: norm.message } },
              }),
            );
          }
        } finally {
          clearInterval(pingTimer);
          requestFinished = true;
          if (!res.writableEnded) res.end();
        }
        return;
      }

      const jsonResult = await this.engine.createMessage(body, execOpts);
      requestFinished = true;
      const outHeaders: Record<string, string> = {
        "X-CliDock-Provider": this.engine.provider,
        ...corsHeaders,
        ...jsonResult.headers,
      };
      recordJsonMessageTelemetry(jsonResult.message, tracker, outHeaders);
      if (!res.writableEnded && !abortController.signal.aborted) {
        writeJson(res, 200, jsonResult.message, outHeaders);
      }
    } finally {
      requestFinished = true;
      res.removeListener("close", onClose);
    }
  }

  private async handleOpenAiChatPost(
    req: IncomingMessage,
    res: ServerResponse,
    corsHeaders: Record<string, string>,
    registerTracker: (t: ReturnType<CliDockServerEngine["telemetry"]["startRequest"]>) => void,
  ): Promise<void> {
    const rawBody = await readJsonBody(req, this.engine.maxBodyBytes);
    const { messagesReq, includeUsageInStream } = openaiChatRequestToMessagesRequest(rawBody);
    const abortController = new AbortController();
    let requestFinished = false;
    const onClose = (): void => {
      if (!requestFinished) abortController.abort();
    };
    res.on("close", onClose);

    const execOpts = this.extractExecutionOptions(req, abortController.signal);
    const tracker = this.engine.telemetry.startRequest({
      method: "POST",
      path: "/v1/chat/completions",
      protocol: "openai-chat",
      provider: this.engine.provider,
      stream: rawBody.stream === true,
      inspection: extractRequestInspection(messagesReq as Record<string, unknown>, {
        effort: execOpts.effortHeader,
        fastMode: execOpts.fastModeHeader,
        webTools: execOpts.webToolsHeader,
      }),
    });
    registerTracker(tracker);

    try {
      if (rawBody.stream === true) {
        const streamResult = await this.engine.createMessageStream({ ...messagesReq, stream: true }, execOpts);
        const outHeaders: Record<string, string> = {
          "X-CliDock-Provider": this.engine.provider,
          ...corsHeaders,
          ...streamResult.headers,
        };
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
          ...outHeaders,
        });

        const pingTimer = setInterval(() => {
          if (!res.writableEnded && !abortController.signal.aborted) {
            res.write(": keepalive\n\n");
          }
        }, this.engine.ssePingIntervalMs);
        pingTimer.unref();

        const tapped = wrapStreamWithTelemetry(streamResult.stream, tracker, messagesReq.model, outHeaders);
        try {
          for await (const chunk of messagesStreamToOpenAiChatSse(
            tapped,
            messagesReq.model,
            includeUsageInStream,
          )) {
            if (abortController.signal.aborted || res.writableEnded) break;
            res.write(chunk);
          }
        } catch (streamErr) {
          if (!res.writableEnded && !abortController.signal.aborted) {
            const norm = normalizeDockError(streamErr);
            res.write(`data: ${JSON.stringify(formatOpenAiErrorBody(norm))}\n\ndata: [DONE]\n\n`);
          }
        } finally {
          clearInterval(pingTimer);
          requestFinished = true;
          if (!res.writableEnded) res.end();
        }
        return;
      }

      const jsonResult = await this.engine.createMessage({ ...messagesReq, stream: false }, execOpts);
      requestFinished = true;
      const outHeaders: Record<string, string> = {
        "X-CliDock-Provider": this.engine.provider,
        ...corsHeaders,
        ...jsonResult.headers,
      };
      recordJsonMessageTelemetry(jsonResult.message, tracker, outHeaders);
      if (!res.writableEnded && !abortController.signal.aborted) {
        writeJson(res, 200, messagesResponseToOpenAiChatJson(jsonResult.message), outHeaders);
      }
    } finally {
      requestFinished = true;
      res.removeListener("close", onClose);
    }
  }

  private async handleOpenAiResponsesPost(
    req: IncomingMessage,
    res: ServerResponse,
    corsHeaders: Record<string, string>,
    registerTracker: (t: ReturnType<CliDockServerEngine["telemetry"]["startRequest"]>) => void,
  ): Promise<void> {
    const rawBody = await readJsonBody(req, this.engine.maxBodyBytes);
    const messagesReq = openaiResponsesRequestToMessagesRequest(rawBody);
    const abortController = new AbortController();
    let requestFinished = false;
    const onClose = (): void => {
      if (!requestFinished) abortController.abort();
    };
    res.on("close", onClose);

    const execOpts = this.extractExecutionOptions(req, abortController.signal);
    const tracker = this.engine.telemetry.startRequest({
      method: "POST",
      path: "/v1/responses",
      protocol: "openai-responses",
      provider: this.engine.provider,
      stream: rawBody.stream === true,
      inspection: extractRequestInspection(messagesReq as Record<string, unknown>, {
        effort: execOpts.effortHeader,
        fastMode: execOpts.fastModeHeader,
        webTools: execOpts.webToolsHeader,
      }),
    });
    registerTracker(tracker);

    try {
      if (rawBody.stream === true) {
        const streamResult = await this.engine.createMessageStream({ ...messagesReq, stream: true }, execOpts);
        const outHeaders: Record<string, string> = {
          "X-CliDock-Provider": this.engine.provider,
          ...corsHeaders,
          ...streamResult.headers,
        };
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
          ...outHeaders,
        });

        const pingTimer = setInterval(() => {
          if (!res.writableEnded && !abortController.signal.aborted) {
            res.write(": keepalive\n\n");
          }
        }, this.engine.ssePingIntervalMs);
        pingTimer.unref();

        const tapped = wrapStreamWithTelemetry(streamResult.stream, tracker, messagesReq.model, outHeaders);
        try {
          for await (const chunk of messagesStreamToOpenAiResponsesSse(tapped, messagesReq.model)) {
            if (abortController.signal.aborted || res.writableEnded) break;
            res.write(chunk);
          }
        } catch (streamErr) {
          if (!res.writableEnded && !abortController.signal.aborted) {
            const norm = normalizeDockError(streamErr);
            res.write(`event: error\ndata: ${JSON.stringify(formatOpenAiErrorBody(norm))}\n\n`);
          }
        } finally {
          clearInterval(pingTimer);
          requestFinished = true;
          if (!res.writableEnded) res.end();
        }
        return;
      }

      const jsonResult = await this.engine.createMessage({ ...messagesReq, stream: false }, execOpts);
      requestFinished = true;
      const outHeaders: Record<string, string> = {
        "X-CliDock-Provider": this.engine.provider,
        ...corsHeaders,
        ...jsonResult.headers,
      };
      recordJsonMessageTelemetry(jsonResult.message, tracker, outHeaders);
      if (!res.writableEnded && !abortController.signal.aborted) {
        writeJson(res, 200, messagesResponseToOpenAiResponsesJson(jsonResult.message), outHeaders);
      }
    } finally {
      requestFinished = true;
      res.removeListener("close", onClose);
    }
  }

  private async handleControlRoute(
    method: string,
    pathname: string,
    req: IncomingMessage,
    res: ServerResponse,
    corsHeaders: Record<string, string>,
  ): Promise<void> {
    if (method === "GET" && pathname === "/control/auth/status") {
      const status = await this.engine.authStatus();
      writeJson(res, 200, status, corsHeaders);
      return;
    }

    if (method === "GET" && pathname === "/control/quota") {
      const quota = this.engine.refreshQuota ? await this.engine.refreshQuota() : this.engine.quota();
      writeJson(res, 200, { provider: this.engine.provider, quota }, corsHeaders);
      return;
    }

    if (method === "POST" && pathname === "/control/auth/login") {
      const body = await readJsonBody(req, this.engine.maxBodyBytes);
      const handle = this.engine.startAuthLogin({
        interactive: false,
        provider: body.provider === "console" ? "console" : body.provider === "claudeai" ? "claudeai" : undefined,
        sso: body.sso === true,
        email: typeof body.email === "string" ? body.email : undefined,
      });
      const loginId = crypto.randomUUID();
      this.activeLogins.set(loginId, handle);
      void handle.waitForCompletion().finally(() => {
        this.activeLogins.delete(loginId);
      });

      const authUrl = await Promise.race([
        handle.authUrlPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
      ]);
      writeJson(
        res,
        200,
        { login_id: loginId, provider: this.engine.provider, pid: handle.pid ?? null, auth_url: authUrl, status: "pending" },
        corsHeaders,
      );
      return;
    }

    if (method === "POST" && pathname.startsWith("/control/auth/login/") && pathname.endsWith("/code")) {
      const loginId = pathname.slice("/control/auth/login/".length, -"/code".length);
      const handle = this.activeLogins.get(loginId);
      if (!handle) {
        throw new DockError(404, "not_found_error", `No active login session for id '${loginId}'.`);
      }
      const body = await readJsonBody(req, this.engine.maxBodyBytes);
      if (typeof body.code !== "string" || body.code.trim().length === 0) {
        throw new DockError(400, "invalid_request_error", "Field 'code' must be a non-empty string.");
      }
      const submitted = handle.submitCode(body.code);
      writeJson(res, 200, { ok: submitted }, corsHeaders);
      return;
    }

    if (method === "DELETE" && pathname.startsWith("/control/auth/login/")) {
      const loginId = pathname.slice("/control/auth/login/".length);
      const handle = this.activeLogins.get(loginId);
      if (handle) {
        handle.cancel();
        this.activeLogins.delete(loginId);
      }
      writeJson(res, 200, { ok: true }, corsHeaders);
      return;
    }

    if (method === "POST" && pathname === "/control/auth/logout") {
      const out = await this.engine.authLogout();
      writeJson(res, 200, out, corsHeaders);
      return;
    }

    if (method === "POST" && pathname === "/control/probes/refresh") {
      const snap = await this.engine.refreshProbes();
      writeJson(res, 200, snap, corsHeaders);
      return;
    }

    throw new DockError(404, "not_found_error", `Control route not found: ${method} ${pathname}`);
  }

  public async listen(): Promise<HttpListenInfo> {
    if (this.server) {
      const addr = this.server.address() as AddressInfo;
      this.listenPort = addr.port;
      return { host: this.engine.host, port: addr.port, url: `http://${this.engine.host}:${addr.port}` };
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.engine.port, this.engine.host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    const addr = server.address() as AddressInfo;
    this.listenPort = addr.port;
    return {
      host: this.engine.host,
      port: addr.port,
      url: `http://${this.engine.host}:${addr.port}`,
    };
  }

  public async close(): Promise<void> {
    for (const handle of this.activeLogins.values()) {
      handle.cancel();
    }
    this.activeLogins.clear();
    for (const streamRes of [...this.activeLogStreams]) {
      try {
        if (!streamRes.writableEnded) streamRes.end();
      } catch {
        // ignore
      }
    }
    this.activeLogStreams.clear();
    this.listenPort = null;

    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    srv.closeIdleConnections?.();
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }
}
