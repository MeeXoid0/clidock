# CliDock

> **Status: `v0.1.x` Early Preview (macOS & Linux)** — Actively maintained daily. Core isolation, TUI, and dual OpenAI/Anthropic routing are functional today; CLI flags and profile schemas may evolve prior to `v1.0.0` (Windows support coming soon).

**Zero-dependency local subscription CLI dock, interactive terminal UI, and `127.0.0.1` API gateway for macOS & Linux.**

CliDock docks official **Anthropic Claude Code (`claude`)**, **OpenAI Codex (`codex`)**, and **Google Antigravity (`agy`)** CLI binaries inside strictly isolated `0700` sandboxes and exposes **both** the **Anthropic Messages API** (`/v1/messages`) and **OpenAI APIs** (`/v1/chat/completions`, `/v1/responses`) on localhost — with live subscription quota bars, interactive request/response inspection, and **zero touches** to your host `~/.claude`, `~/.codex`, `~/.gemini`, or global OS Keychain.

```text
                         ┌──> :4141 Claude Dock       (isolated claude-home)
  [Any App / SDK / UI] ──┼──> :4142 Codex Dock        (isolated codex-home)
          │              ├──> :4143 Antigravity Dock  (isolated agy-home)
          └──────────────┴──> :4140 Unified Gateway   (claude/* | codex/* | agy/*)
```

Connect Cherry Studio, Cline, Roo Code, Cursor, Continue, Zed, Open WebUI, `@anthropic-ai/sdk`, or the `openai` SDK — or build a native **`CliDock` Provider Profile** in your own app using [`CLIDOCK_PROVIDER_PROFILE_GUIDE.md`](./CLIDOCK_PROVIDER_PROFILE_GUIDE.md).

<p align="center">
  <img src="./docs/assets/clidock-demo.gif" alt="CliDock Interactive Terminal UI — Multi-provider routing, live subscription quotas, and request inspection" width="880" />
</p>

---

## Installation (macOS & Linux)

> **Supported Platforms:** macOS (`arm64` Apple Silicon & `x64` Intel) and Linux (`x64` & `arm64`). Native Windows support is coming soon (use WSL2 Ubuntu on Windows today).

### Option 1: One-Line From-Scratch Install (Recommended)

Installs `clidock` globally (`~/.clidock` + `~/.local/bin/clidock`), automatically bootstraps an isolated Node.js 22 LTS runtime if your machine doesn't already have Node `>= 22.18.0` (no `sudo` required), asks which upstream CLIs you want to dock, downloads & cryptographically verifies their latest binaries, and runs the offline verification suite:

```bash
curl -fsSL https://raw.githubusercontent.com/MeeXoid0/clidock/main/install.sh | bash
```

Non-interactive / CI options:

```bash
# Install all 3 upstream CLIs (claude, codex, agy) + run full verification non-interactively:
curl -fsSL https://raw.githubusercontent.com/MeeXoid0/clidock/main/install.sh | bash -s -- --providers all

# Install only specific CLIs (e.g. Claude + Codex):
curl -fsSL https://raw.githubusercontent.com/MeeXoid0/clidock/main/install.sh | bash -s -- --providers claude,codex
```

### Option 2: Clone Repository & Install Locally

```bash
git clone https://github.com/MeeXoid0/clidock.git
cd clidock
./install.sh
```

Running `./install.sh` inside the cloned repository prepares isolated `./.state` and `./bin` directories, prompts you to choose which upstream CLIs to fetch & verify, runs the full test/isolation suite, and links `clidock` into `~/.local/bin/clidock` (pass `--no-shim` if you prefer using `./clidock` only).

---

## Quickstart & Interactive Terminal UI

### 1. Authenticate Your Isolated Subscription Accounts

```bash
clidock login claude                  # Isolated Claude subscription OAuth
clidock login codex                   # Isolated ChatGPT/Codex browser OAuth
clidock login codex --device-auth     # Headless / SSH device-code OAuth
clidock login agy                     # Isolated Google Antigravity OAuth
clidock status                        # Check binary health, login status & live quotas
```

### 2. Start Hosting (Launches Interactive CLI Environment)

```bash
clidock all            # Host ALL 3 providers (:4141..:4143) + Unified Gateway (:4140)
clidock claude         # Host Claude Code only on http://127.0.0.1:4141/v1
clidock codex          # Host OpenAI Codex only on http://127.0.0.1:4142/v1
clidock agy            # Host Google Antigravity only on http://127.0.0.1:4143/v1

# Headless / background NDJSON log mode:
clidock all --headless
```

Once started in an interactive terminal, `clidock` opens a live dashboard (`clidock › `) streaming incoming requests while accepting `/commands`:

| Interactive Command | What It Does |
| --- | --- |
| **`/usage`** *(or `/quota`, `/credits`)* | Queries **live subscription quotas** directly from each provider (`%` used/remaining progress bars, dynamic model-group buckets, extra credits, and exact reset countdowns) + session token totals |
| **`/logs`** | Opens the **interactive dropdown request/response inspector** — use `↑`/`↓` + `Enter`/`Space` or mouse click to inspect full prompts, system instructions, media attachments, thinking traces, tool calls, TTFT, and tokens |
| **`/open <#>`** *(e.g. `/open 3`)* | Directly expands full request/response details of log `#3` inline |
| **`/models [claude\|codex\|agy]`** | Lists all live synced subscription models, context windows (`1M` / `512K` / `400K`), modalities (`text+img+pdf+audio`), and effort levels |
| **`/login [claude\|codex\|agy] [--device]`** | Runs isolated OAuth / device-code login inside the live terminal and hot-reloads unlocked models & quotas |
| **`/logout [claude\|codex\|agy]`** | Signs out of the isolated provider state without touching your host machine's global CLI logins |
| **`/status`** *(or `/health`)* | Displays ports, binary versions, active/queued requests, and isolated state paths |
| **`/update [--check]`** | Checks or downloads & SHA-verifies the latest upstream `claude`, `codex`, and `agy` binaries |
| **`/clear`** / **`/help`** / **`/quit`** | Clears screen (or `/clear logs`), prints command help, or gracefully stops the server |

### 3. Standalone Live Quota Monitor & Updates

```bash
clidock usage                         # One-shot live subscription quota & token report
clidock monitor                       # Auto-refreshing live terminal dashboard
clidock monitor --interval 2          # Custom refresh cadence (seconds)

clidock update --check                # Check docked CLI binaries against latest upstream releases
clidock update                        # Download, SHA-512/SHA-256 verify, and pin latest CLI binaries
clidock update --rollback --provider claude

clidock self-update --check           # Check for a newer CliDock release
clidock self-update                   # Upgrade CliDock atomically (preserves binaries & logins)
clidock uninstall                     # Remove CliDock (keeps ~/.clidock/state unless --purge-state)
```

---

## Unlocked Subscription Capabilities

| Provider | Synced Models & Context | Capabilities Unlocked |
| --- | --- | --- |
| **Claude (`:4141`)** | Live `list_models` sync (`claude-fable-5-2`, `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `[1m]` 1M context, `4.8`/`4.7`/`4.6`, `opusplan`) | Vision (`image`) & PDF (`document`), Audio transcript/annotation fallback, Extended Thinking & Effort (`low`..`max`), Subscription `WebSearch`/`WebFetch`, `--advisor`, JSON Schema, `speed: "fast"`, HTTP MCP Custom Tools, Zero-Token Live `get_usage` Quotas & Extra Usage |
| **Codex (`:4142`)** | Live `model/list` sync (`gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6-sol`, `gpt-5.6-sol`, `gpt-5.5`, etc.) | Persistent `codex app-server` JSON-RPC daemon, Vision (`image`) & Native Audio (`input_audio` / `localAudio`), Reasoning Effort (`low`..`ultra`) & Summaries, Priority Tier (`speed: "fast"`), JSON `outputSchema`, Subscription `web_search`, Native `DynamicToolSpec` Function Calling, Dynamic `rateLimitsByLimitId` Buckets, Credits & Lifetime Token History |
| **Antigravity (`:4143`)** | Live `agy models` sync (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-pro-orchestrator` `1M` context; `claude-opus-5-5-thinking`, `claude-sonnet-5-5-thinking` `200K`) | Persistent `agy acp --stdio` daemon, Vision (`image`), PDF (`document`) & Audio (`audio`), Live Thought Streaming & Effort (`low`..`max`), Constrained `--json-schema`, HTTP MCP Custom Tools, Dynamic `QuotaSummary` Model Buckets & AI Credits |

---

## Connecting Apps & SDKs

See **[`docs/CLIENTS.md`](./docs/CLIENTS.md)** for copy-paste configurations for **Cherry Studio**, **Cline**, **Roo Code**, **Continue**, **Open WebUI**, **Zed**, **`@anthropic-ai/sdk`**, and the **`openai` Python/TypeScript SDKs**.

1. **Drop-in OpenAI / Anthropic Compatible Apps (Cherry Studio, Cline, Roo Code, Cursor, Continue, SDKs):**
   - **Unified Gateway Base URL:** `http://127.0.0.1:4140` *(or `:4141` Claude, `:4142` Codex, `:4143` Antigravity; `/v1` suffix also works automatically)*
   - **API Key:** Any placeholder string (e.g. `clidock-local`) unless you explicitly set `CLIDOCK_API_KEY="my-secret"`.
   - **Endpoints:** `POST /v1/messages`, `POST /v1/chat/completions`, `POST /v1/responses`, `GET /v1/models`.
   - **Prefix Routing on `:4140`:** Use `claude/<model>`, `codex/<model>`, or `agy/<model>` (or header `X-CliDock-Provider: claude|codex|agy`) to route to the exact subscription backend.
2. **Building a First-Class `CliDock` Provider Profile in Your Own App:**
   - See **[`CLIDOCK_PROVIDER_PROFILE_GUIDE.md`](./CLIDOCK_PROVIDER_PROFILE_GUIDE.md)** for full schemas covering `GET /v1/clidock/profile`, `GET /v1/clidock/usage`, `GET /v1/clidock/logs`, multimodal payloads, effort/thinking headers, and a complete TypeScript client reference.

---

## Local-Only Design, Safety & Verification Suite

- **Personal Local Development Use (`127.0.0.1`):** CliDock runs strictly on local loopback (`127.0.0.1`) using unmodified official CLI binaries for personal developer workflows on your own machine. Do not expose CliDock over the public internet or share single-user subscription credentials across multi-tenant users.
- **Zero Host or Keychain Leaks:** Every provider runs strictly inside `~/.clidock/state/{claude,codex,agy}-home` (or `./.state/*` in local clone mode) with base-URL overrides scrubbed and built-in shell/file-edit tools disabled.
- **Note After Moving a Local Clone Folder:** Claude CLI derives its isolated Keychain service suffix from the absolute path of `claude-home`; if you move a local clone directory, run `clidock login claude` once (global `~/.clidock` installs keep a fixed state path across all `clidock self-update` upgrades).

```bash
npm run test:unit         # Offline unit, provider quarantine, dual-protocol, telemetry & packaging suite
npm run verify:upgrade    # 6-vector zero-leak & host-isolation binary audit across claude, codex, and agy
npm run test:e2e          # Live 4-port MultiDock E2E suite
npm run test:conformance  # Full live capability conformance suite
```

## License

[MIT](./LICENSE)
