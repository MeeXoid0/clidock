# Building a Dedicated `CliDock` Provider Profile — Client Integration Specification (`v0.2.0`)

> **Developer Reference (For Application & SDK Maintainers):**
> This specification documents how to integrate a native **`CliDock` provider profile** into any desktop AI client, IDE extension, or SDK layer (alongside standard **OpenRouter**, **Anthropic**, or **OpenAI** provider profiles).
>
> By pointing your app's `CliDock` provider profile at **only one localhost URL** (default `http://127.0.0.1:4140` for the Unified Multi-Provider Gateway, `:4141` / `:4142` / `:4143` for an individual provider, or **any user-chosen custom port** started via `clidock <provider> <port>` / `clidock all <port>`) plus an optional API key, your app can **auto-discover and unlock 100% of the capabilities** offered by the user's active **Claude Code (`claude`)**, **OpenAI Codex (`codex`)**, and **Google Antigravity (`agy`)** subscriptions — across **macOS, Linux, and Native Windows** — including live account-unlocked model catalogs, virtual & custom model aliases (`clidock/fast`, `clidock/smart`, `clidock/reasoning`), opt-in quota-aware cross-provider failover with circuit breakers, warm multi-turn & agentic `tool_result` prompt-cache reuse, bounded recursive tool JSON Schema normalization, dynamic subscription quota bars & login-expiry warnings, live SSE log streaming, multimodal vision/PDF/audio inputs, extended thinking & reasoning effort sliders, custom function calling, live web search, 1M context windows, fast/priority mode, and structured JSON schemas.

---

## 1. How `CliDock` Works (Architecture Mental Model)

`CliDock` is a zero-dependency local loopback bridge (`127.0.0.1` only) for **macOS, Linux, and Native Windows** (`install.sh` / `install.ps1`) that supervises isolated, unmodified official CLI binaries (`claude`, `codex`, `agy`) inside `.state/<provider>-home` (or `~/.clidock/state/<provider>-home`) and translates standard HTTP/SSE requests into each provider's native first-party protocol:

| Default Port | Target | Underlying Transport | Models Unlocked |
| --- | --- | --- | --- |
| **`http://127.0.0.1:4140`** *(or `clidock all <port>`)* | **`gateway` (Recommended Default)** | Routes across all enabled docks (`claude`, `codex`, `agy`) with virtual/custom model aliases & opt-in quota-aware failover + circuit breaker | Every model from all enabled subscriptions (unprefixed `gpt-6.2-sol`, prefixed `claude/claude-opus-5-5`, `codex/gpt-6.2-sol`, `agy/gemini-4-carbon`, plus virtual aliases `clidock/fast`, `clidock/smart`, `clidock/reasoning` & user `modelAliases`) |
| **`http://127.0.0.1:4141`** *(or `clidock claude <port>`)* | **`claude`** | Warm Standby persistent `claude -p --input-format stream-json` worker pool (`X-CliDock-Session: hit\|miss`) + zero-token `control_request` plane | Anthropic Claude Pro/Max/Team subscription models (`claude-fable-5-2`, `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `[1m]` 1M context, `opusplan`, etc.) |
| **`http://127.0.0.1:4142`** *(or `clidock codex <port>`)* | **`codex`** | Persistent isolated `codex app-server --listen stdio://` JSON-RPC v2 daemon with warm multi-turn & agentic `tool_result` session continuity | ChatGPT Plus/Pro/Team Codex models (`gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6-sol`, `gpt-5.6-sol`, etc.) |
| **`http://127.0.0.1:4143`** *(or `clidock agy <port>`)* | **`agy`** | Persistent isolated `agy acp --stdio` JSON-RPC daemon with warm multi-turn & agentic `tool_result` session continuity + `agy --json-schema` | Google Antigravity subscription models (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-pro-orchestrator`, `claude-opus-5-5-thinking`, `gemini-3.1-pro`, etc.) |

### Custom Ports & Background Daemon Support (`v0.2.0`)
Users whose default ports (`4140`–`4143`) conflict with another local service can bind CliDock to any custom port without editing code:
- **Single provider manual port:** `clidock claude 5151`, `clidock codex 5152`, `clidock agy 5153` *(or `--port <n>` / `-p <n>`)*
- **Shifted multi-dock port block:** `clidock all 5150` *(shifts Gateway → `:5150`, Claude → `:5151`, Codex → `:5152`, Antigravity → `:5153` unless individually pinned via `--claude-port` / env / `~/.clidock/config.json`)*
- **Persistent background daemon:** `clidock daemon install` runs CliDock silently at login (macOS `launchd`, Linux `systemd --user`, Windows Scheduled Task), and `clidock attach [port]` connects an interactive TUI to it live.
- **Client Profile Rule:** **Never hardcode `4140`–`4143`.** Default the input field to `http://127.0.0.1:4140`, allow any valid `http://127.0.0.1:<port>` (or `http://localhost:<port>`) URL, and if connection fails with `ECONNREFUSED`, prompt the user to check `clidock daemon status` or run `clidock doctor`.

### Key Guarantees for Your Client App
1. **Path Normalization Built-In:** Whether the user enters `http://127.0.0.1:4140`, `http://127.0.0.1:5153`, or `http://127.0.0.1:4140/v1` (or even if your SDK accidentally constructs `/v1/v1/messages`), `CliDock` normalizes the path automatically. **Strip trailing slashes and `/v1` when storing `baseUrl`, then append `/v1/...` cleanly.**
2. **Tri-Protocol Support on Every Port:** Every port simultaneously serves:
   - **Anthropic Messages API:** `POST /v1/messages` & `POST /v1/messages/count_tokens`
   - **OpenAI Chat Completions API:** `POST /v1/chat/completions`
   - **OpenAI Responses API:** `POST /v1/responses` *(with `: keepalive` SSE pings during long thinking pauses)*
   - **CliDock Native Discovery, Quota & Live Log API:** `GET /v1/clidock/profile`, `GET /v1/clidock/usage`, `GET /v1/clidock/logs`, `GET /v1/clidock/logs/stream` *(SSE)*, `GET /v1/models`, `GET /health`
3. **Authentication Header:**
   - If `auth_required_for_api` is `false` (default on localhost), no API key is required (any placeholder key like `"clidock-local"` is accepted).
   - If the user configured `CLIDOCK_API_KEY` (or `apiKey` in `~/.clidock/config.json`), pass it via **either** `Authorization: Bearer <key>` **or** `x-api-key: <key>`.
4. **CORS & Exposed Telemetry Headers Ready for Browser / Desktop Webviews:** `tauri://`, `file://`, `app://`, `capacitor://`, and `vscode-webview://` origins work out of the box, and `Access-Control-Expose-Headers` explicitly exposes `X-CliDock-Provider`, `X-CliDock-Session`, `X-CliDock-Failover`, `X-CliDock-Model-Actual`, `X-CliDock-Alias`, `X-CliDock-Normalized-Schemas`, `X-CliDock-Quota-5h`, `X-CliDock-Quota-7d`, `X-CliDock-Assisted-Params`, and `Retry-After`. Never override the `Host` header to a non-localhost hostname (DNS-rebinding protection enforces `127.0.0.1` / `localhost`).
5. **Automatic Tool Schema Normalization:** Clients and MCP packs can send complex JSON Schemas containing `$defs`, local `$ref` pointers (including recursive definitions), `$schema`/`$id`, or nullable `anyOf`/`oneOf` unions without pre-flattening — `CliDock` normalizes them safely before forwarding to upstream CLIs and reports the count via `X-CliDock-Normalized-Schemas`.

---

## 2. Step-by-Step Implementation Checklist for the Client App

When implementing a dedicated **`CliDock` Provider Profile** in your app's settings & API layer, wire these 5 steps:

### Step 1 — Connection Settings UI (Minimal User Input)
Ask the user for **only two fields**:
1. **CliDock Base URL** *(default: `http://127.0.0.1:4140`)*
2. **API Key (Optional)** *(placeholder: `Leave blank unless CLIDOCK_API_KEY is set`)*

Add a **"Test & Sync CliDock"** button that calls:
```http
GET {baseUrl}/v1/clidock/profile?refresh=true
```
Passing `?refresh=true` instructs `CliDock` to query all hosted CLIs live (~150ms, **0 LLM tokens spent**), syncing newly unlocked account models (e.g. if Google just unlocked `gemini-4-carbon` on the user's Antigravity account today) and fetching exact live subscription quota buckets.

---

### Step 2 — Parse `GET /v1/clidock/profile?refresh=true` (Single Source of Truth)

#### Exact Response Schema
```ts
export interface CliDockProfileResponse {
  object: "clidock.profile";
  clidock_version: string;                  // e.g. "0.2.0"
  provider: "gateway" | "claude" | "codex" | "agy";
  mode: "gateway" | "single";
  profile: "compat" | "strict";
  host: string;                             // "127.0.0.1"
  port: number;                             // e.g. 4140 (or custom user port e.g. 5150)
  base_url: string;                         // "http://127.0.0.1:4140"
  auth_required_for_api: boolean;
  endpoints: {
    anthropic_messages: string;             // ".../v1/messages"
    anthropic_count_tokens: string;         // ".../v1/messages/count_tokens"
    openai_chat_completions: string;        // ".../v1/chat/completions"
    openai_responses: string;               // ".../v1/responses"
    models: string;                         // ".../v1/models"
    profile: string;                        // ".../v1/clidock/profile"
    usage: string;                          // ".../v1/clidock/usage"
    logs: string;                           // ".../v1/clidock/logs"
    logs_stream: string;                    // ".../v1/clidock/logs/stream" (SSE real-time log feed)
    health: string;                         // ".../health"
  };
  headers: Record<string, string>;
  capabilities: {
    streaming_sse: boolean;
    protocols: Array<"anthropic-messages" | "openai-chat-completions" | "openai-responses">;
    thinking: boolean;
    supported_efforts: string[];            // ["low", "medium", "high", "xhigh", "max", "ultra"]
    custom_tools: boolean;
    parallel_tool_calls: boolean;
    tool_choice: Array<"auto" | "any" | "tool" | "none">;
    web_search: boolean;
    structured_json_schema: boolean;
    tool_schema_normalization: boolean;     // true in v0.2.0+: safely flattens $defs/$ref/nullable schemas
    fast_mode: boolean;
    prefix_model_routing: boolean;
    virtual_model_aliases: boolean;         // true in gateway mode: exposes clidock/fast|smart|reasoning + custom aliases
    quota_aware_failover: boolean;          // true in gateway mode (active when health.failover_enabled === true)
    live_log_stream_sse: boolean;           // true in v0.2.0+: GET /v1/clidock/logs/stream SSE push
    input_modalities: Array<"text" | "image" | "document" | "audio">;
    output_modalities: Array<"text">;
  };
  health: Record<string, unknown>;          // Includes failover_enabled, failover_chains, circuit_breakers, model_aliases in gateway mode
  auth: Record<string, {
    loggedIn: boolean;
    authMethod: string;                     // e.g. "claude.ai", "chatgpt", "oauth-personal", "none"
    apiProvider: string;
    email: string | null;
    subscriptionType: string | null;        // e.g. "pro", "max", "plus", "antigravity"
    loginExpiresAt?: string | null;         // ISO-8601 expiry timestamp when available (display warning if < 7d!)
    configDirectory: string;
  } | null>;
  quotas: Record<string, CliDockQuotaSnapshot | null>;
  session_telemetry: CliDockTelemetrySummary;
  models: CliDockModelDefinition[];
}

export interface CliDockModelDefinition {
  id: string;                               // e.g. "clidock/smart", "claude/claude-opus-5-5", "codex/gpt-6.2-sol", "agy/gemini-4-carbon"
  object: "model";
  created: number;
  created_at: string;
  owned_by: string;                         // "anthropic" | "openai" | "google-antigravity" | "clidock-alias"
  provider?: "claude" | "codex" | "agy";
  display_name: string;
  type: "model";
  description?: string;
  context_window?: number;                  // e.g. 1000000, 512000, 400000, 200000
  max_output_tokens?: number;               // e.g. 128000, 65536
  supported_efforts?: string[];             // exact effort levels supported by THIS model!
  input_modalities?: Array<"text" | "image" | "document" | "audio">;
  output_modalities?: Array<"text">;
  capabilities?: {
    streaming: boolean;
    thinking: boolean;
    effort: boolean;
    tools: boolean;
    web_search: boolean;
    json_schema: boolean;
    fast_mode: boolean;
    vision: boolean;                        // true -> enable Image upload button in UI
    document: boolean;                      // true -> enable PDF/Document upload button in UI
    audio: boolean;                         // true -> enable Voice/Audio attachment button in UI
  };
}
```

#### Smart Model Filtering Rule for Gateway Mode (`mode === "gateway"`)
When connected to the Unified Gateway (`:4140` or custom `clidock all <port>`), `models[]` contains **three** categories:
1. **Virtual & Custom Aliases (`m.owned_by === "clidock-alias"`):** `clidock/fast`, `clidock/smart`, `clidock/reasoning`, plus any user-defined remaps in `~/.clidock/config.json` (`modelAliases`). Pin these in a **"Smart Aliases"** group at the top of your picker!
2. **Explicit Provider-Prefixed IDs (`m.id.includes("/")`):** `claude/claude-opus-5-5`, `codex/gpt-6.2-sol`, `agy/gemini-4-carbon`.
3. **Unprefixed Convenience IDs:** `claude-opus-5-5`, `gpt-6.2-sol`, `gemini-4-carbon`.

- **Recommendation for Dedicated `CliDock` Profiles:**
  1. Filter out models belonging to providers where `auth[model.provider]?.loggedIn === false` (or show them badged as `"Sign in via clidock login <provider>"`).
  2. Display **login-expiry warnings** when `auth[provider]?.loginExpiresAt` is within 7 days (or already elapsed) so users refresh credentials proactively before sessions fail.
  3. In `gateway` mode, prefer displaying **Virtual Aliases** (`owned_by === "clidock-alias"`) plus **prefixed IDs** (`m.id.includes("/")`) grouped by `m.provider` (`Claude Code`, `OpenAI Codex`, `Google Antigravity`)! Using `claude/...`, `codex/...`, and `agy/...` guarantees 100% deterministic provider routing even when two subscriptions offer similarly named models (such as `claude/claude-opus-5-5` vs `agy/claude-opus-5-5-thinking`).

---

### Step 3 — Choose Your Request Wire Protocol & Map All Capabilities

You can use **either** `/v1/messages` (Anthropic format) **or** `/v1/chat/completions` (OpenAI format) for **all three providers**! `POST /v1/messages` is the native canonical representation inside `CliDock` and exposes every capability with zero loss, while `POST /v1/chat/completions` is ideal if your app already has an OpenAI streaming pipeline.

Below is the **exact mapping table** for unlocking every subscription capability in both protocols:

| Capability | `POST /v1/messages` (Anthropic Protocol) | `POST /v1/chat/completions` (OpenAI Protocol) | Universal Header Alternative |
| --- | --- | --- | --- |
| **Provider Selection** | `model: "codex/gpt-6.2-sol"` | `model: "agy/gemini-4-carbon"` | `X-CliDock-Provider: claude \| codex \| agy` |
| **Extended Thinking / Reasoning Stream** | `thinking: { type: "adaptive" }` *(or `{ type: "enabled", budget_tokens: 8192 }` or `{ type: "disabled" }`)* | `enable_thinking: true` *(streams `delta.reasoning_content`)* | — |
| **Reasoning Effort Level** | `output_config: { effort: "high" }` *(or `reasoning_effort: "xhigh"`)* — values per `model.supported_efforts` (`low`, `medium`, `high`, `xhigh`, `max`, `ultra`) | `reasoning_effort: "high"` | `X-CliDock-Effort: high` |
| **1M Extended Context (Claude)** | Use `model: "claude-opus-5-5[1m]"` **or** send header `anthropic-beta: context-1m-2025-08-07` | Use `model: "claude/claude-opus-5-5[1m]"` **or** header `anthropic-beta: context-1m-2025-08-07` | `anthropic-beta: context-1m-2025-08-07` |
| **Fast / Priority Speed Tier** | `speed: "fast"` *(or `fast_mode: true`)* | `service_tier: "priority"` *(or `speed: "fast"`)* | `X-CliDock-Fast-Mode: true` |
| **Live Subscription Web Search** | Include `{ type: "web_search_20250305", name: "web_search" }` in `tools[]` *(or `enable_web_tools: true`)* | `web_search_options: {}` *(or include `{ type: "web_search_preview" }` in `tools[]`)* | `X-CliDock-Web-Tools: all` |
| **Custom Function / Tool Calling** | `tools: [{ name, description, input_schema }]` + `tool_choice: { type: "auto" \| "any" \| "none" \| "tool", name? }` | `tools: [{ type: "function", function: { name, description, parameters } }]` + `tool_choice: "auto" \| "required" \| "none" \| { type: "function", function: { name } }` | — |
| **Structured JSON Schema Output** | `output_config: { format: { type: "json_schema", schema: {...} } }` | `response_format: { type: "json_schema", json_schema: { name: "out", schema: {...} } }` | — |
| **Claude Advisor Model Pairing** | `advisor: "claude-opus-5-5"` *(pairs e.g. `haiku`/`sonnet` executor with an `opus` advisor)* | — | `X-CliDock-Advisor-Model: claude-opus-5-5` |
| **Fallback Model & Budgets** | `fallback_model: "sonnet"`, `max_budget_usd: 1.5`, `task_budget: 32000` | — | `X-CliDock-Fallback-Model`, `X-CliDock-Task-Budget` |

---

### Step 4 — Multimodal Inputs (Images, PDFs/Documents & Voice/Audio)

Check `model.capabilities.vision`, `model.capabilities.document`, and `model.capabilities.audio` (or `model.input_modalities`) to dynamically enable attachment pickers in your UI:

#### A. Via `POST /v1/messages` (Anthropic Content Blocks)
```json
{
  "model": "codex/gpt-6.2-sol",
  "stream": true,
  "output_config": { "effort": "high" },
  "thinking": { "type": "adaptive" },
  "messages": [
    {
      "role": "user",
      "content": [
        {
          "type": "image",
          "source": { "type": "base64", "media_type": "image/png", "data": "<BASE64_PNG>" }
        },
        {
          "type": "document",
          "title": "spec.pdf",
          "source": { "type": "base64", "media_type": "application/pdf", "data": "<BASE64_PDF>" }
        },
        {
          "type": "audio",
          "format": "wav",
          "source": { "type": "base64", "media_type": "audio/wav", "data": "<BASE64_WAV>" }
        },
        {
          "type": "text",
          "text": "Analyze the screenshot, PDF spec, and voice note together."
        }
      ]
    }
  ]
}
```

#### B. Via `POST /v1/chat/completions` (OpenAI Content Parts)
```json
{
  "model": "agy/gemini-4-carbon",
  "stream": true,
  "reasoning_effort": "high",
  "messages": [
    {
      "role": "user",
      "content": [
        { "type": "image_url", "image_url": { "url": "data:image/png;base64,<BASE64_PNG>" } },
        { "type": "file", "file": { "filename": "spec.pdf", "file_data": "data:application/pdf;base64,<BASE64_PDF>" } },
        { "type": "input_audio", "input_audio": { "data": "<BASE64_WAV>", "format": "wav" } },
        { "type": "text", "text": "Summarize all three attachments." }
      ]
    }
  ]
}
```

---

### Step 5 — Live Subscription Quota Bars & Session Token Telemetry UI

Unlike static API-key providers, `CliDock` exposes **real-time, dynamic subscription quota buckets, credits, and reset timestamps** via:
```http
GET {baseUrl}/v1/clidock/usage?refresh=true
```
*(Use `?refresh=true` when opening your app's settings/usage popover or every ~60s; use `GET {baseUrl}/v1/clidock/usage` without `refresh` after each turn for zero-overhead cached quota + exact live session token counters!)*

#### Exact Quota & Telemetry Schema
```ts
export interface CliDockUsageResponse {
  object: "clidock.usage";
  updated_at: string;
  provider: string;
  quotas: Record<string, CliDockQuotaSnapshot | null>;
  session_telemetry: CliDockTelemetrySummary;
}

export interface CliDockQuotaBucket {
  id: string;                        // e.g. "five_hour", "seven_day", "seven_day_opus", "gemini_4_carbon", "primary_5h"
  label: string;                     // Human-ready UI label! e.g. "Current Session (5h)", "Gemini 4 Carbon", "GPT-6.2-Sol (5h)"
  group?: string;                    // "session" | "weekly" | "model_bucket" | "seat"
  utilization: number | null;        // 0.0 .. 1.0 (fraction USED)
  remainingFraction: number | null;  // 0.0 .. 1.0 (fraction REMAINING)
  usedPercent: number | null;        // 0 .. 100
  remainingPercent: number | null;   // 0 .. 100
  resetsAt: number | null;           // Unix epoch seconds when bucket resets!
  resetsAtIso: string | null;        // ISO-8601 timestamp
  refreshWindowLabel?: string | null;// e.g. "5h window", "7d window", "Refreshes in 3h 40m", "Disabled"
  status: string;                    // "allowed" | "allowed_warning" | "rejected" | "disabled" | "exhausted"
  disabled?: boolean;                // true when admin/tier disables a specific bucket
  modelIds?: string[];
}

export interface CliDockQuotaSnapshot {
  updatedAt: string;
  status: string;
  rateLimitType: string | null;
  subscriptionType?: string | null;  // e.g. "pro", "max", "plus", "antigravity"
  fiveHour: { utilization: number | null; resetsAt: number | null; status: string | null } | null;
  sevenDay: { utilization: number | null; resetsAt: number | null; status: string | null } | null;
  buckets?: CliDockQuotaBucket[];    // ALWAYS render buckets[] dynamically so newly added provider buckets appear automatically!
  credits?: {
    enabled: boolean;
    unlimited?: boolean;
    balance: number | null;
    used: number | null;
    limit: number | null;
    currency: string | null;         // "USD" | "credits" | "AI Credits"
    label: string;                   // Ready-to-display string, e.g. "Available AI Credits: 500" or "Extra Usage: $0.00 / $20.00 USD"
    disabledReason?: string | null;
  } | null;
  accountTokenUsage?: Record<string, unknown> | null;
}

export interface CliDockTelemetrySummary {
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
  byProvider: Record<string, {
    requests: number;
    llmRequests: number;
    activeRequests: number;
    errorRequests: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    totalTokens: number;
  }>;
  byModel: Record<string, {
    model: string;
    provider: string;
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    totalTokens: number;
    avgLatencyMs: number;
  }>;
}
```

> **Crucial UI Rule for Dynamic Quotas:**
> **Never hardcode bucket IDs** in your UI! Iterate over `quota.buckets ?? []` dynamically. When providers roll out new model-specific buckets or tier changes (for example, Antigravity adding `Gemini 4 Carbon` or disabling a bucket, Anthropic adding `seven_day_opus` / `seven_day_sonnet`, or OpenAI Codex returning per-model `rateLimitsByLimitId` entries), `quota.buckets` automatically contains the exact `label`, `usedPercent`, `remainingPercent`, `disabled`, and `resetsAt` timestamp!

#### Per-Response Passive Headers, Live SSE Logs & Token Breakdowns (`v0.2.0`)
Every `/v1/messages`, `/v1/chat/completions`, and `/v1/responses` reply also includes:
- `X-CliDock-Provider`: `"claude" | "codex" | "agy" | "gateway"`
- `X-CliDock-Session`: `"hit" | "miss"` — indicates whether **`claude`** (warm standby pool), **`codex`**, or **`agy`** automatically reused a warm prefix-matched session/worker (including across agentic `tool_result` steps!) for KV prompt-cache hits on stateless clients
- `X-CliDock-Failover`: e.g. `"claude->codex"` — present when opt-in quota-aware failover redirected the turn cleanly **before the first stream byte**
- `X-CliDock-Model-Actual`: e.g. `"codex/gpt-6.2-sol"` — the actual model that served the turn after failover (render a subtle badge in chat UI when it differs from the requested model!)
- `X-CliDock-Alias`: e.g. `"clidock/fast->claude/claude-haiku-4-5"` — present when a virtual tier or custom `config.json` alias was resolved
- `X-CliDock-Normalized-Schemas`: e.g. `"2"` — count of caller tool schemas whose `$defs`/`$ref`/nullable unions were normalized cleanly
- `X-CliDock-Quota-5h`: `utilization=0.12;resets_at=1795585200` (when available)
- `X-CliDock-Quota-7d`: `utilization=0.52;resets_at=1796011200` (when available)
- `X-CliDock-Assisted-Params`: e.g. `context_1m`, `tool_choice`, `assistant_prefill`

And every response populates live subscription usage breakdowns automatically:
- **OpenAI `/v1/chat/completions`**: `usage.prompt_tokens_details.cached_tokens`, `usage.completion_tokens_details.reasoning_tokens`
- **OpenAI `/v1/responses`**: `usage.input_tokens_details.cached_tokens`, `usage.output_tokens_details.reasoning_tokens`
- **Anthropic `/v1/messages`**: `usage.input_tokens`, `usage.cache_read_input_tokens`, `usage.cache_creation_input_tokens`, `usage.output_tokens`

**SSE Keepalive & Live Inspector Streams (`v0.2.0`):**
- All three streaming routes (`/v1/messages`, `/v1/chat/completions`, `/v1/responses`) periodically emit `: keepalive\n\n` SSE comment lines during long thinking/reasoning turns to prevent 60-second idle socket timeouts. Ensure your SSE parser ignores comment lines starting with `:`.
- To build a live request/quota inspector pane in your IDE extension or desktop app, subscribe to `GET {baseUrl}/v1/clidock/logs/stream` (`text/event-stream`). It emits `event: connected` followed by `event: log` payloads (`{ entry: RequestLogEntry }`) in real time — the exact same endpoint powering `clidock attach`.

---

## 3. Error Handling Rules (Strict Subscription Safety)

Your `CliDock` provider adapter **MUST** follow these retry rules:
1. **`401 authentication_error`:** Do **NOT** retry automatically. Surface a clear UI prompt: *"Provider `<provider>` is not signed in on CliDock. Run `clidock login <provider>` (or `/login <provider>` inside CliDock)."*
2. **`429 rate_limit_error`:** Do **NOT** hammer retries. Read the `Retry-After` response header (unified across all 3 providers in `v0.2.0`, in seconds until the subscription window resets) and display the reset countdown to the user — or let CliDock's opt-in quota-aware failover handle cross-provider routing automatically via `~/.clidock/config.json`.
3. **`503 overloaded_error`:** Upstream capacity or binary unhealthy — wait before retrying or check `GET /health` (which also exposes gateway `circuit_breakers`).
4. **Connection Refused (`ECONNREFUSED`):** Guide the user to verify the configured port matches `clidock daemon status` or `clidock <provider> <port>`, or run `clidock doctor`.

---

## 4. Reference TypeScript Client Adapter (Copy-Paste Ready)

Drop this self-contained TypeScript client directly into your app's provider layer:

```ts
export interface CliDockClientConfig {
  /** Base URL entered by user, e.g. "http://127.0.0.1:4140" or "http://127.0.0.1:4141/v1" */
  baseUrl?: string;
  /** Optional CLIDOCK_API_KEY if configured on the server */
  apiKey?: string;
}

export function normalizeCliDockBaseUrl(rawUrl: string = "http://127.0.0.1:4140"): string {
  let clean = rawUrl.trim().replace(/\/+$/, "");
  if (clean.endsWith("/v1")) {
    clean = clean.slice(0, -3);
  }
  return clean || "http://127.0.0.1:4140";
}

export class CliDockProviderClient {
  public readonly baseUrl: string;
  private readonly apiKey?: string;

  constructor(config: CliDockClientConfig = {}) {
    this.baseUrl = normalizeCliDockBaseUrl(config.baseUrl);
    this.apiKey = config.apiKey?.trim() || undefined;
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(extra ?? {}),
    };
    if (this.apiKey) {
      headers["Authorization"] = `Bearer ${this.apiKey}`;
      headers["x-api-key"] = this.apiKey;
    }
    return headers;
  }

  /**
   * 1. One-call discovery: fetches server capabilities, auth state, live synced models,
   *    dynamic subscription quota buckets, and session token counters.
   */
  public async fetchProfile(refreshLiveQuotas: boolean = true): Promise<Record<string, unknown>> {
    const qs = refreshLiveQuotas ? "?refresh=true" : "";
    const res = await fetch(`${this.baseUrl}/v1/clidock/profile${qs}`, {
      method: "GET",
      headers: this.buildHeaders(),
    });
    if (!res.ok) {
      throw new Error(`CliDock profile discovery failed (HTTP ${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as Record<string, unknown>;
  }

  /**
   * 2. Poll live subscription quotas & session token usage for UI status bars.
   */
  public async fetchUsage(refreshLiveQuotas: boolean = false): Promise<Record<string, unknown>> {
    const qs = refreshLiveQuotas ? "?refresh=true" : "";
    const res = await fetch(`${this.baseUrl}/v1/clidock/usage${qs}`, {
      method: "GET",
      headers: this.buildHeaders(),
    });
    if (!res.ok) {
      throw new Error(`CliDock usage query failed (HTTP ${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as Record<string, unknown>;
  }

  /**
   * 3. Stream chat with full support for thinking/reasoning deltas, effort, web search,
   *    multimodal attachments (image/pdf/audio), 1M context, fast mode, custom tools,
   *    warm-session headers, virtual aliases, and opt-in failover metadata!
   */
  public async *streamChat(params: {
    model: string;
    system?: string;
    messages: Array<Record<string, unknown>>;
    effort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
    enableThinking?: boolean;
    thinkingBudgetTokens?: number;
    fastMode?: boolean;
    enableWebSearch?: boolean;
    context1m?: boolean;
    jsonSchema?: Record<string, unknown>;
    tools?: Array<{ name: string; description?: string; input_schema: Record<string, unknown> }>;
    toolChoice?: { type: "auto" | "any" | "none" | "tool"; name?: string };
    signal?: AbortSignal;
  }): AsyncGenerator<
    | {
        type: "response_meta";
        provider: string | null;
        session: string | null;
        failover: string | null;
        modelActual: string | null;
        alias: string | null;
        normalizedSchemas: number;
      }
    | { type: "thinking_delta"; text: string }
    | { type: "text_delta"; text: string }
    | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
    | { type: "done"; stopReason: string | null; usage: { inputTokens: number; outputTokens: number } },
    void,
    void
  > {
    const toolsPayload: Array<Record<string, unknown>> = [...(params.tools ?? [])];
    if (params.enableWebSearch) {
      toolsPayload.push({ type: "web_search_20250305", name: "web_search" });
    }

    const outputConfig: Record<string, unknown> = {};
    if (params.effort) outputConfig.effort = params.effort;
    if (params.jsonSchema) outputConfig.format = { type: "json_schema", schema: params.jsonSchema };

    const thinking =
      params.enableThinking === false
        ? { type: "disabled" }
        : params.thinkingBudgetTokens
          ? { type: "enabled", budget_tokens: params.thinkingBudgetTokens }
          : params.enableThinking || params.effort
            ? { type: "adaptive" }
            : undefined;

    const extraHeaders: Record<string, string> = {};
    if (params.context1m) {
      extraHeaders["anthropic-beta"] = "context-1m-2025-08-07";
    }

    const res = await fetch(`${this.baseUrl}/v1/messages`, {
      method: "POST",
      headers: this.buildHeaders(extraHeaders),
      signal: params.signal,
      body: JSON.stringify({
        model: params.model,
        stream: true,
        ...(params.system ? { system: params.system } : {}),
        messages: params.messages,
        ...(thinking ? { thinking } : {}),
        ...(Object.keys(outputConfig).length > 0 ? { output_config: outputConfig } : {}),
        ...(params.fastMode ? { speed: "fast" } : {}),
        ...(toolsPayload.length > 0 ? { tools: toolsPayload } : {}),
        ...(params.toolChoice ? { tool_choice: params.toolChoice } : {}),
      }),
    });

    if (!res.ok || !res.body) {
      const errBody = await res.text();
      throw new Error(`CliDock request failed (HTTP ${res.status}): ${errBody}`);
    }

    yield {
      type: "response_meta",
      provider: res.headers.get("x-clidock-provider"),
      session: res.headers.get("x-clidock-session"),
      failover: res.headers.get("x-clidock-failover"),
      modelActual: res.headers.get("x-clidock-model-actual"),
      alias: res.headers.get("x-clidock-alias"),
      normalizedSchemas: Number.parseInt(res.headers.get("x-clidock-normalized-schemas") ?? "0", 10) || 0,
    };

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let inputTokens = 0;
    let outputTokens = 0;
    let stopReason: string | null = null;
    const activeTools = new Map<number, { id: string; name: string; jsonBuf: string }>();

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        const rawFrame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);

        let dataLine = "";
        for (const line of rawFrame.split(/\r?\n/)) {
          if (line.startsWith("data:")) dataLine += line.slice(5).trim();
        }
        if (!dataLine) continue;

        const ev = JSON.parse(dataLine) as Record<string, unknown>;
        if (ev.type === "message_start" && ev.message && typeof ev.message === "object") {
          const u = (ev.message as Record<string, unknown>).usage as Record<string, unknown> | undefined;
          if (typeof u?.input_tokens === "number") inputTokens = u.input_tokens;
        } else if (ev.type === "content_block_start" && typeof ev.index === "number" && ev.content_block) {
          const cb = ev.content_block as Record<string, unknown>;
          if (cb.type === "tool_use") {
            activeTools.set(ev.index, {
              id: String(cb.id ?? ""),
              name: String(cb.name ?? ""),
              jsonBuf: "",
            });
          }
        } else if (ev.type === "content_block_delta" && typeof ev.index === "number" && ev.delta) {
          const d = ev.delta as Record<string, unknown>;
          if (d.type === "thinking_delta" && typeof d.thinking === "string") {
            yield { type: "thinking_delta", text: d.thinking };
          } else if (d.type === "text_delta" && typeof d.text === "string") {
            yield { type: "text_delta", text: d.text };
          } else if (d.type === "input_json_delta" && typeof d.partial_json === "string") {
            const t = activeTools.get(ev.index);
            if (t) t.jsonBuf += d.partial_json;
          }
        } else if (ev.type === "content_block_stop" && typeof ev.index === "number") {
          const t = activeTools.get(ev.index);
          if (t) {
            activeTools.delete(ev.index);
            let parsedArgs: Record<string, unknown> = {};
            try {
              parsedArgs = t.jsonBuf ? (JSON.parse(t.jsonBuf) as Record<string, unknown>) : {};
            } catch {
              parsedArgs = { _raw: t.jsonBuf };
            }
            yield { type: "tool_use", id: t.id, name: t.name, input: parsedArgs };
          }
        } else if (ev.type === "message_delta") {
          const d = ev.delta as Record<string, unknown> | undefined;
          if (typeof d?.stop_reason === "string") stopReason = d.stop_reason;
          const u = ev.usage as Record<string, unknown> | undefined;
          if (typeof u?.input_tokens === "number") inputTokens = u.input_tokens;
          if (typeof u?.output_tokens === "number") outputTokens = u.output_tokens;
        } else if (ev.type === "error") {
          const errObj = ev.error as Record<string, unknown> | undefined;
          throw new Error(String(errObj?.message ?? "CliDock stream error"));
        }
      }
    }

    yield {
      type: "done",
      stopReason,
      usage: { inputTokens, outputTokens },
    };
  }

  /**
   * 4. Subscribe to real-time request/failover/session logs over SSE (`GET /v1/clidock/logs/stream`).
   */
  public async *streamLogs(signal?: AbortSignal): AsyncGenerator<Record<string, unknown>, void, void> {
    const res = await fetch(`${this.baseUrl}/v1/clidock/logs/stream`, {
      method: "GET",
      headers: this.buildHeaders({ Accept: "text/event-stream" }),
      signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`CliDock live log stream failed (HTTP ${res.status}): ${await res.text()}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        const rawFrame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        let eventName = "message";
        let dataLine = "";
        for (const line of rawFrame.split(/\r?\n/)) {
          if (line.startsWith(":")) continue; // Ignore SSE keepalive comments
          if (line.startsWith("event:")) eventName = line.slice(6).trim();
          if (line.startsWith("data:")) dataLine += line.slice(5).trim();
        }
        if (eventName === "log" && dataLine) {
          yield JSON.parse(dataLine) as Record<string, unknown>;
        }
      }
    }
  }
}
```
