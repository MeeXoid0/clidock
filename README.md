# CliDock

<p align="left">
  <a href="https://github.com/MeeXoid0/clidock/actions/workflows/ci.yml"><img src="https://github.com/MeeXoid0/clidock/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/MeeXoid0/clidock/actions/workflows/upstream-cli-watch.yml"><img src="https://github.com/MeeXoid0/clidock/actions/workflows/upstream-cli-watch.yml/badge.svg" alt="Upstream CLI Compatibility Watch" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/dependencies-0%20npm%20packages-brightgreen.svg" alt="Zero npm dependencies" />
  <img src="https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20Windows-informational.svg" alt="macOS | Linux | Windows" />
</p>

> **English** | **[简体中文](./README.zh-CN.md)** | **[Changelog](./CHANGELOG.md)** | **[Client Setup Guide](./docs/CLIENTS.md)**

> **Status: `v0.2.0` (macOS, Linux & Native Windows)** — Actively maintained with automated daily **Upstream CLI Compatibility Watch** verification against latest official `claude`, `codex`, and `agy` binaries.

**Zero-dependency local subscription CLI dock, interactive terminal UI, background daemon, and `127.0.0.1` API gateway for macOS, Linux, and Windows.**

CliDock docks official **Anthropic Claude Code (`claude`)**, **OpenAI Codex (`codex`)**, and **Google Antigravity (`agy`)** CLI binaries inside strictly isolated `0700` sandboxes and exposes **both** the **Anthropic Messages API** (`/v1/messages`) and **OpenAI APIs** (`/v1/chat/completions`, `/v1/responses`) on localhost — with live subscription quota bars, quota-aware cross-provider failover, warm prompt-cache session pools, interactive request inspection, and **zero touches** to your host `~/.claude`, `~/.codex`, `~/.gemini`, or global OS Keychain.

```text
                         ┌──> :4141 Claude Dock       (isolated claude-home)
  [Any App / SDK / UI] ──┼──> :4142 Codex Dock        (isolated codex-home)
          │              ├──> :4143 Antigravity Dock  (isolated agy-home)
          └──────────────┴──> :4140 Unified Gateway   (claude/* | codex/* | agy/* | aliases | failover)
```

Connect Cherry Studio, Cline, Roo Code, Cursor, Continue, Zed, OpenCode, Open WebUI, `@anthropic-ai/sdk`, or the `openai` SDK — or build a native **`CliDock` Provider Profile** in your own app using [`CLIDOCK_PROVIDER_PROFILE_GUIDE.md`](./CLIDOCK_PROVIDER_PROFILE_GUIDE.md).

<p align="center">
  <img src="./docs/assets/clidock-demo.gif" alt="CliDock Interactive Terminal UI — Multi-provider routing, live subscription quotas, and request inspection" width="880" />
</p>

---

## Installation (macOS, Linux & Native Windows)

> **Zero `sudo` / Zero Administrator required:** Both installers automatically bootstrap an isolated Node.js 22 LTS runtime if your machine doesn't already have Node `>= 22.18.0`, verify SHA-256/SHA-512 checksums, and run offline verification checks.

### macOS & Linux (`arm64` & `x64`)

```bash
curl -fsSL https://github.com/MeeXoid0/clidock/releases/latest/download/install.sh | bash
```

During Step 3, the installer prompts you to pick which upstream provider CLIs (`claude`, `codex`, `agy`, or all 3) to download and SHA-verify into `~/.clidock/bin`. You can also pre-select non-interactively:

```bash
# Install all 3 upstream CLIs (claude, codex, agy) non-interactively:
curl -fsSL https://github.com/MeeXoid0/clidock/releases/latest/download/install.sh | bash -s -- --providers all

# Install specific CLIs only (or --providers none to install binaries later):
curl -fsSL https://github.com/MeeXoid0/clidock/releases/latest/download/install.sh | bash -s -- --providers claude,agy
```

### Windows (PowerShell 5.1+ / PowerShell 7+, `x64` & `arm64`)

```powershell
irm https://github.com/MeeXoid0/clidock/releases/latest/download/install.ps1 | iex
```

*(Non-interactive Windows examples: `.\install.ps1 -Providers all -Yes` or `.\install.ps1 -Providers claude,agy`.)*

Or clone locally and install on any OS (keeps repo `./.state` and `./bin` separate from a global `~/.clidock` install):

```bash
git clone https://github.com/MeeXoid0/clidock.git
cd clidock
./install.sh --local    # macOS / Linux
# .\install.ps1 -Local  # Windows PowerShell
```

---

## Quickstart: Binaries, Login, Hosting & Uninstall

### 1. Install or Update Provider Binaries (Automatic or Manual)

CliDock runs isolated, unmodified official CLI binaries (`claude`, `codex`, `agy`) stored in `~/.clidock/bin` (never touching your system's global CLIs):

- **Automatic on-demand install:** If you skipped binary download during setup (or add another provider later), simply running `clidock login <provider>` — or `/login <provider>` inside the TUI — **automatically downloads and SHA-verifies** the missing binary before starting sign-in *(pass `--no-auto-install` to disable)*.
- **Manual install / update anytime:**

```bash
clidock install                       # Download & verify all 3 binaries (claude, codex, agy)
clidock install agy                   # Install a single provider binary (claude | codex | agy)
clidock install claude,codex          # Install a specific combination of providers
clidock update --check                # Check for newer upstream CLI versions without downloading
clidock update [claude|codex|agy|all] # Upgrade installed CLI binaries (with rollback backup)
clidock update --rollback             # Roll back to the previous binary version
```

### 2. Isolated Login, Logout & Diagnostics

Every account is stored strictly inside `~/.clidock/state/{claude,codex,agy}-home` (`0700` permissions) — your host machine's `~/.claude`, `~/.codex`, `~/.gemini`, and global Keychain entries are never modified:

```bash
clidock login claude                  # Isolated Claude subscription OAuth (auto-installs if absent)
clidock login codex                   # Isolated ChatGPT/Codex browser OAuth
clidock login codex --device-auth     # Headless / SSH device-code OAuth
clidock login agy                     # Isolated Google Antigravity OAuth
clidock logout [claude|codex|agy|all] # Sign out of isolated provider session(s)
clidock status                        # Binary health, login expiry warnings & live quotas
clidock doctor                        # Full runtime, proxy, isolation, binary & port diagnostics
```

### 3. Start Hosting (Interactive TUI or Background Daemon)

```bash
clidock all                           # Interactive TUI: all 3 providers (:4141..:4143) + Gateway (:4140)
clidock claude                        # Claude Code only on http://127.0.0.1:4141/v1
clidock codex                         # OpenAI Codex only on http://127.0.0.1:4142/v1
clidock agy                           # Google Antigravity only on http://127.0.0.1:4143/v1
clidock all --headless                # Non-interactive NDJSON log output

# Custom ports (if default ports 4140..4143 are occupied by another app):
clidock claude 5151                   # Host Claude on http://127.0.0.1:5151/v1 (also works for codex / agy)
clidock all 5150                      # Shift full block: Gateway :5150, Claude :5151, Codex :5152, Agy :5153

# Run silently at login (macOS launchd / Linux systemd --user / Windows Scheduled Task):
clidock daemon install
clidock daemon status
clidock attach [port]                 # Attach live TUI (/usage, /logs, SSE feed) without stopping daemon
```

Once started in an interactive terminal, `clidock` opens a live dashboard (`clidock › `) streaming incoming requests while accepting `/commands`:

| Interactive Command | What It Does |
| --- | --- |
| **`/usage`** *(or `/quota`, `/credits`)* | Queries **live subscription quotas** directly from each provider (`%` used/remaining progress bars, dynamic model-group buckets, login-expiry warnings, extra credits, and exact reset countdowns) + session token totals |
| **`/logs`** | Opens the **interactive dropdown request/response inspector** — inspect prompts, media attachments, thinking traces, tool calls, `cache:HIT` badges, `↪ claude→codex` failover badges, TTFT, and tokens |
| **`/open <#>`** *(e.g. `/open 3`)* | Directly expands full request/response details of log `#3` inline |
| **`/models [claude\|codex\|agy]`** | Lists live synced subscription models, virtual aliases (`clidock/fast`, `clidock/smart`, `clidock/reasoning`), context windows, modalities, and efforts |
| **`/reload`** | Hot-reloads `~/.clidock/config.json` (failover chains, model aliases, concurrency limits) without restarting |
| **`/login [claude\|codex\|agy] [--device]`** | Runs isolated OAuth / device-code login inside the live terminal (auto-installing the binary if absent) and hot-reloads unlocked models & quotas |
| **`/logout [claude\|codex\|agy]`** | Signs out of the isolated provider state without touching your host machine's global CLI logins |
| **`/install [claude\|codex\|agy\|all]`** | Downloads & SHA-verifies missing upstream provider CLI binaries right inside the live TUI |
| **`/status`** *(or `/health`)* | Displays ports, binary versions, circuit breakers, active/queued requests, and isolated state paths |
| **`/update [provider] [--check]`** | Checks or downloads & SHA-verifies the latest upstream `claude`, `codex`, and `agy` binaries |
| **`/clear`** / **`/help`** / **`/quit`** | Clears screen (or `/clear logs`), prints command help, or gracefully stops the server |

### 4. Persistent Config, Virtual Aliases, Failover & Claude Warm Pool (`v0.2.0+`)

Generate a starter config at `~/.clidock/config.json` (`CLI flags > CLIDOCK_* env > config.json > defaults`):

```bash
clidock config init
clidock config show
```

Example `~/.clidock/config.json`:

```json
{
  "profile": "compat",
  "gatewayPort": 4140,
  "claudeWarmPool": {
    "enabled": true,
    "maxWorkers": 4,
    "ttlSec": 300
  },
  "enableDefaultAliases": true,
  "modelAliases": {
    "gpt-4o": "codex/gpt-6.2-sol",
    "claude-3-5-sonnet": "claude/claude-sonnet-4-6"
  },
  "failover": {
    "enabled": true,
    "chains": [
      "claude/claude-opus-5-5 -> codex/gpt-6.2-sol -> agy/gemini-4-carbon"
    ],
    "circuitBreakerThreshold": 2,
    "circuitBreakerCooldownSec": 60,
    "quotaExhaustedThreshold": 0.99
  }
}
```

- **Opt-in Quota-Aware Failover:** Off by default so model identity never changes silently. When enabled, CliDock checks live cached quotas + circuit-breaker state before dispatch and fails over **only before the first stream byte**, exposing `X-CliDock-Failover` and `X-CliDock-Model-Actual` headers.
- **Virtual Tier & Legacy Model Aliases:** Use `clidock/fast`, `clidock/smart`, `clidock/reasoning`, or remap hardcoded IDE dropdown IDs (`gpt-4o`, `claude-3-5-sonnet`) to any enabled provider.
- **Agentic Prompt-Cache Continuity:** `WarmSessionPool` preserves warm sessions across multi-step `tool_result` agent loops (`Cline`, `Roo Code`, `Cursor`) and bounded JSON Schema normalization prevents `$ref`/`$defs`/nullable tool rejections.

### 5. Updating & Uninstalling CliDock

```bash
# Self-update CliDock to the latest verified GitHub Release:
clidock self-update --check           # Check for a newer CliDock release
clidock self-update                   # Atomically upgrade ~/.clidock/current

# Uninstall CliDock cleanly (host ~/.claude, ~/.codex, ~/.gemini are NEVER touched):
clidock daemon uninstall              # Stop & remove background login service (if installed)
clidock uninstall                     # Remove app shims & binaries (keeps isolated logins in ~/.clidock/state)
clidock uninstall --purge-state       # Full removal including isolated ~/.clidock/state & config
```

---

## Tested Coding Agents & Clients

See **[`docs/CLIENTS.md`](./docs/CLIENTS.md)** for exact copy-paste configs.

| Client / SDK | Best Endpoint | Base URL | Highlights |
| :--- | :--- | :--- | :--- |
| **Cline & Roo Code** | `/v1/messages` or `/v1/chat/completions` | `http://127.0.0.1:4140/v1` | Warm `tool_result` session hits, bounded MCP schema normalizer, SSE keepalive |
| **Cherry Studio** | `/v1/messages` · `/v1/chat/completions` · `/v1/responses` | `http://127.0.0.1:4140` | Full multimodal (vision, PDF, audio), reasoning summaries, virtual aliases |
| **Cursor / Continue / Zed** | `/v1/chat/completions` | `http://127.0.0.1:4140/v1` | Remap hardcoded dropdown models (`gpt-4o`) via `modelAliases` |
| **OpenCode & OpenAI Agents SDK** | `/v1/responses` | `http://127.0.0.1:4140/v1` | Streaming reasoning with 15s SSE keepalive pings, tool calling |
| **Open WebUI** | `/v1/chat/completions` | `http://127.0.0.1:4140/v1` | Unified `GET /v1/models` discovery across Claude, Codex & Antigravity |
| **`@anthropic-ai/sdk` & `openai` SDK** | `/v1/messages` · `/v1/responses` | `http://127.0.0.1:4140` | Zero-key localhost loopback (or optional `CLIDOCK_API_KEY`) |

---

## Unlocked Subscription Capabilities

| Provider | Synced Models & Context | Capabilities Unlocked |
| --- | --- | --- |
| **Claude (`:4141`)** | Live `list_models` sync (`claude-fable-5-2`, `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `[1m]` 1M context, `4.8`/`4.7`/`4.6`, `opusplan`) | Optional Warm Standby `stream-json` Pool, Vision (`image`) & PDF (`document`), Extended Thinking & Effort (`low`..`max`), Subscription `WebSearch`/`WebFetch`, `--advisor`, JSON Schema, `speed: "fast"`, HTTP MCP Custom Tools, Zero-Token Live `get_usage` Quotas & Extra Usage |
| **Codex (`:4142`)** | Live `model/list` sync (`gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6-sol`, `gpt-5.6-sol`, `gpt-5.5`, etc.) | Persistent `codex app-server` JSON-RPC daemon with warm `tool_result` reuse, Vision (`image`) & Native Audio (`input_audio` / `localAudio`), Reasoning Effort (`low`..`ultra`) & Summaries, Priority Tier (`speed: "fast"`), JSON `outputSchema`, Subscription `web_search`, Normalized `DynamicToolSpec` Calling, Dynamic `rateLimitsByLimitId` Buckets & Credits |
| **Antigravity (`:4143`)** | Live `agy models` sync (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-pro-orchestrator` `1M` context; `claude-opus-5-5-thinking`, `claude-sonnet-5-5-thinking` `200K`) | Persistent `agy acp --stdio` daemon with warm `tool_result` reuse, Vision (`image`), PDF (`document`) & Audio (`audio`), Live Thought Streaming & Effort (`low`..`max`), Constrained `--json-schema`, Normalized HTTP MCP Custom Tools, Dynamic `QuotaSummary` Model Buckets & AI Credits |

---

## Local-Only Design, Proxy Support & WSL2 FAQ

- **Why `127.0.0.1` only (never `0.0.0.0`)?** CliDock is built strictly for personal local development using unmodified first-party CLI binaries. Binding loopback only prevents accidental LAN/internet exposure of personal subscription sessions.
- **Using CliDock with WSL2:** Native Windows (`install.ps1`) is now supported directly. If you still run CliDock inside WSL2 while connecting from Windows desktop apps (Cherry Studio, VS Code), WSL2's default localhost forwarding (or `networkingMode=mirrored` in `%USERPROFILE%\.wslconfig`) routes `http://127.0.0.1:4140` automatically without loosening bind security.
- **Behind a Corporate VPN or Local HTTP Proxy (`HTTP_PROXY` / `HTTPS_PROXY`):** CliDock wrappers automatically enable `NODE_USE_ENV_PROXY=1` for `clidock update` / `self-update` and merge both `NO_PROXY` and `no_proxy` while ensuring `127.0.0.1,localhost,::1` always bypass proxies so local MCP & loopback sockets never loop back through your VPN.
- **Zero Host or Keychain Leaks:** Every provider runs strictly inside `~/.clidock/state/{claude,codex,agy}-home` (or `./.state/*` in local clone mode) with base-URL overrides scrubbed and built-in shell/file-edit tools disabled.

```bash
npm run test:unit         # Offline unit, provider quarantine, dual-protocol, failover, warm-pool & packaging suite
npm run verify:upgrade    # 6-vector zero-leak & host-isolation binary audit across claude, codex, and agy
npm run test:e2e          # Live 4-port MultiDock E2E suite
npm run test:conformance  # Full live capability conformance suite
```

## License

[MIT](./LICENSE)
