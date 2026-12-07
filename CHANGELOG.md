# Changelog

All notable changes to **CliDock** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [0.2.1] - 2026-12-07

### Added
- **First-Class Provider Binary Installation (`clidock install` & `/install`) + On-Demand Auto-Install:**
  - Added `clidock install [claude|codex|agy|all]` (plus positional provider support on `clidock update [provider]`) and interactive `/install [provider]` inside the live TUI, streaming download & SHA-verification progress live to the terminal.
  - Running `clidock login <provider>` or `/login <provider>` when that provider's binary is absent now **automatically downloads and verifies** the missing binary on demand before starting OAuth login (opt out via `--no-auto-install`).
  - Improved the TUI startup banner badge for absent binaries (`○ binary absent (/install <provider> or /login <provider>)`).
- **Expanded Setup, Binary Install, Login & Uninstall Documentation:** Updated `README.md` and `README.zh-CN.md` with clear instructions covering global vs local install setup, automatic & manual provider binary installation, isolated login/logout, self-update, and full uninstall (`clidock uninstall` / `--purge-state`).

### Fixed
- **Fixed global installer silently skipping binary downloads through `~/.clidock/current` symlink/junction:** Updated the direct-entrypoint guard in `scripts/fetch-binaries.ts` and `scripts/release.ts` to compare `fs.realpathSync(...)` paths, and added post-download binary-existence verification in `install.sh` and `install.ps1` so global installs never report success when a selected binary is missing.
- **Prevented unhandled `ENOENT` crash on missing-binary login:** Added upfront binary existence checks and `child.on("error")` handlers to `startAuthLogin()` in `src/providers/agy/backend.ts`, `src/providers/codex/backend.ts`, and `src/auth_controller.ts`, plus clean TUI error handling so missing binaries never crash Node.
- **Updated Windows Git Bash hint in `install.sh` & `clidock doctor` install hint:** Directed MINGW/MSYS/Cygwin shells directly to the native PowerShell `install.ps1` one-liner and updated `clidock doctor` missing-binary hints to recommend `clidock install <provider>`.

---

## [0.2.0] - 2026-12-07

### Added
- **Native Windows Support & `install.ps1`:**
  - Zero-elevation PowerShell 5.1+/7+ one-line installer (`install.ps1`) supporting both remote GitHub Release installs and `-Local` repo installs, automatic isolated Node.js `>= 22.18.0` bootstrapping with `SHASUMS256.txt` verification, NTFS junction updates, `clidock.cmd` / `clidock.ps1` shims, and user-only state ACLs.
  - Native Windows `clidock.cmd` launcher, cross-platform `src/core/platform.ts` (safe shell-free spawning, `taskkill /T /F` process-tree cleanup, `.exe` binary resolution), Windows binary fetcher support in `scripts/fetch-binaries.ts`, Windows self-update/uninstall support in `scripts/self-update.ts`, and `windows-latest` added to GitHub CI & Release verification matrices.
- **Claude Warm Standby / Persistent `stream-json` Worker Pool (`src/providers/claude/warm_transport.ts`):**
  - Opt-in prefix-matched persistent Claude CLI worker pool (`CLIDOCK_CLAUDE_WARM_POOL=true` or `claudeWarmPool.enabled: true` in `config.json`) keeping workers warm across multi-turn stateless HTTP requests, emitting `X-CliDock-Session: hit|miss` and preserving Anthropic prompt caching without cold binary boot per turn.
- **Quota-Aware Cross-Provider Failover + Circuit Breaker (`src/core/failover.ts`):**
  - Opt-in declarative failover chains (`CLIDOCK_FALLBACK="claude/claude-opus-5-5 -> codex/gpt-6.2-sol -> agy/gemini-4-carbon"` or `config.json`) combining live cached quota telemetry with a per-provider circuit breaker.
  - Strictly enforces pre-first-byte failover boundaries (never splices mid-stream), exposes `X-CliDock-Failover` and `X-CliDock-Model-Actual` headers, and surfaces failover badges in `/logs`.
- **Native OS Background Service (`clidock daemon`) & Live TUI Attach (`clidock attach`):**
  - Cross-platform user-level daemon management (`install | start | stop | restart | status | logs | uninstall`) using macOS `launchd` LaunchAgent, Linux `systemd --user`, and Windows per-user Scheduled Tasks (no admin required).
  - `clidock attach` connects an interactive terminal session directly to a running background daemon via localhost HTTP + the new `GET /v1/clidock/logs/stream` SSE push endpoint without stopping the daemon on detach.
- **Persistent `~/.clidock/config.json`, Virtual Model Aliases & `clidock doctor`:**
  - Optional persistent configuration (`clidock config init|show|path`) with `CLI flags > CLIDOCK_* env > config.json > defaults` precedence and hot-reloading via `/reload` or `SIGHUP`.
  - Virtual tier aliases (`clidock/fast`, `clidock/smart`, `clidock/reasoning`) and custom user aliases (`modelAliases`) surfaced directly in `GET /v1/models` with `X-CliDock-Alias` headers.
  - One-command `clidock doctor [--json]` diagnostics verifying Node runtime, config validity, proxy bypass, state isolation, binary probes, auth/expiry status, and localhost port status.
- **Bounded Recursive Tool JSON Schema Normalizer (`src/core/schema_normalizer.ts`):**
  - Safely resolves local `#/$defs/...` and `#/definitions/...` `$ref` pointers with recursion cycle protection, strips unsupported draft metadata keys (`$schema`, `$id`, `$defs`), and collapses nullable `anyOf`/`oneOf` unions across MCP & Codex dynamic tools.
- **Login-Expiry Warnings & Proactive Cooldown Re-Probing (`src/core/auth_expiry.ts`):**
  - Surfaces expiring-soon (`< 7d`) and expired login warnings in `clidock status`, `clidock doctor`, `/usage`, and the TUI banner, extracts token expiry from isolated Codex/Agy credentials, and automatically re-probes exhausted quota buckets once their `resetsAt` window elapses.
- **Positional Custom Port Overrides & Actionable Port-Conflict UX (`src/core/cli_ports.ts`):**
  - Added direct positional port syntax: `clidock <provider> <port>` (e.g., `clidock claude 5151`, `clidock codex 5152`, `clidock agy 5153`), `clidock all <port>` (shifts gateway + provider ports to `<port>..<port>+3` unless individually pinned), and `clidock attach <port>`, plus `-p` shorthand for `--port`.
  - Replaced raw `EADDRINUSE` stack traces with actionable guidance detecting whether a CliDock background daemon (`clidock attach` / `clidock daemon stop`) or another local service holds the port, and cleanly releasing any partially bound sockets on multi-dock startup failure.
- **Documentation Upgrades:** Updated `CLIDOCK_PROVIDER_PROFILE_GUIDE.md` to full `v0.2.0` spec (custom ports, aliases, failover headers, `/v1/clidock/logs/stream` SSE client, login expiry), and added `README.zh-CN.md`, live Upstream CLI Compatibility Watch badge, Tested Clients compatibility matrix, and WSL2/loopback FAQ.

### Fixed
- **Missing SSE keepalive pings on `POST /v1/responses`:** Added `pingTimer` (`: keepalive\n\n`) and cleanup in `handleOpenAiResponsesPost` (`src/api_router.ts`) to prevent 60-second idle socket drops during long reasoning turns.
- **Agentic `tool_result` warm-session cache misses:** Extended `WarmSessionPool` (`src/core/warm_session_pool.ts`) to record structured assistant `tool_use` blocks and match subsequent `tool_result` user deltas so multi-step coding loops (`Cline`, `Roo Code`, `Cursor`) stay on `X-CliDock-Session: hit` across Codex and Antigravity.
- **HTTP/HTTPS proxy handling & lowercase `no_proxy` merging:** Automatically enables `NODE_USE_ENV_PROXY=1` in launchers/installers when proxy env vars are present and merges both `NO_PROXY` and `no_proxy` while guaranteeing `127.0.0.1,localhost,::1` always bypass proxies.
- **Consistent `429` + `Retry-After` parsing:** Extended `classifyUpstreamError` (`src/stream_translator.ts`) to parse textual cooldown strings (`Resets in Xh Ym`, `retry after Ns`) across all providers.
- **Global `state` directory permissions:** Tightened `ensureIsolatedDirectories` (`src/child_env.ts`) to apply `0700` permissions on both `.state` and global `~/.clidock/state` parents on POSIX.

---

## [0.1.0] - 2026-11-26

### Added
- Initial Early Preview release for macOS and Linux with zero npm dependencies (`node:*` stdlib only, Node `>= 22.18.0` native erasable TypeScript).
- Strict `0700` isolated docking for Claude Code (`:4141`), OpenAI Codex (`:4142`), and Google Antigravity (`:4143`), plus Unified Gateway (`:4140`).
- Dual Anthropic (`/v1/messages`, `/v1/messages/count_tokens`) and OpenAI (`/v1/chat/completions`, `/v1/responses`) HTTP APIs with streaming SSE, tool calling, multimodal support, and extended thinking/effort controls.
- Interactive TUI with live zero-token `/usage` quota bars, interactive `/logs` inspector, `/models`, `/login`, `/logout`, `/update`, and `install.sh` + `clidock self-update`.
