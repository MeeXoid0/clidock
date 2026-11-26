import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createCliDock,
  createMultiDock,
  TelemetryStore,
  type CliDockConfig,
  type DockLogger,
  type DockProfile,
  type ProviderId,
} from "./index.ts";
import { CLIDOCK_VERSION } from "./core/version.ts";
import {
  buildDirectIsolatedQuotaInputs,
  collectLiveMonitorSnapshot,
  renderMonitorDashboardFrame,
} from "./tui/monitor_cli.ts";
import { CliDockInteractiveSession, type HostedProviderEntry } from "./tui/terminal_ui.ts";
import { createPalette } from "./tui/usage_renderer.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(THIS_DIR, "..");

function readEnv(...names: string[]): string | undefined {
  for (const name of names) {
    const v = process.env[name];
    if (v !== undefined && v !== "") return v;
  }
  return undefined;
}

function readOptionalBoolEnv(...names: string[]): boolean | undefined {
  const raw = readEnv(...names);
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return undefined;
}

function readOptionalIntEnv(...names: string[]): number | undefined {
  const raw = readEnv(...names);
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function readOptionalFloatEnv(...names: string[]): number | undefined {
  const raw = readEnv(...names);
  if (raw === undefined) return undefined;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function createJsonLogger(): DockLogger {
  const write = (level: string, event: string, fields?: Record<string, unknown>): void => {
    const entry = {
      ts: new Date().toISOString(),
      level,
      event,
      ...(fields ?? {}),
    };
    process.stdout.write(`${JSON.stringify(entry)}\n`);
  };
  return {
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    error: (event, fields) => write("error", event, fields),
  };
}

function createSilentLogger(): DockLogger {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
  };
}

function isColorEnabled(args: readonly string[]): boolean {
  if (args.includes("--no-color") || process.env.NO_COLOR !== undefined) return false;
  return Boolean(process.stdout.isTTY);
}

function buildProviderConfigFromEnv(
  provider: ProviderId,
  opts: {
    portOverride?: number;
    profileOverride?: DockProfile;
    logger?: DockLogger;
    telemetry?: TelemetryStore;
  } = {},
): CliDockConfig {
  const profileRaw = readEnv("CLIDOCK_PROFILE", "LAYER_PROFILE")?.trim().toLowerCase();
  const profile: DockProfile =
    opts.profileOverride ?? (profileRaw === "strict" ? "strict" : profileRaw === "compat" ? "compat" : "compat");

  const clidockHome = readEnv("CLIDOCK_HOME") ? path.resolve(readEnv("CLIDOCK_HOME")!) : undefined;
  const stateRoot = path.resolve(
    readEnv("CLIDOCK_STATE_DIR", "LAYER_STATE_DIR") ??
      (clidockHome ? path.join(clidockHome, "state") : path.join(PROJECT_ROOT, ".state")),
  );
  const binDirOverride = readEnv("CLIDOCK_BIN_DIR") ?? (clidockHome ? path.join(clidockHome, "bin") : undefined);
  const defaultBinFromDir = binDirOverride ? path.join(path.resolve(binDirOverride), provider) : undefined;
  const sessionModeRaw = readEnv("CLIDOCK_SESSION_MODE", "LAYER_SESSION_MODE")?.trim().toLowerCase();
  const sessionMode = sessionModeRaw === "stateful" ? "stateful" : "stateless";

  const mcpTransportRaw = readEnv("CLIDOCK_MCP_TRANSPORT", "LAYER_MCP_TRANSPORT")?.trim().toLowerCase();
  const mcpTransport = mcpTransportRaw === "stdio" ? "stdio" : "http";

  const corsRaw = readEnv("CLIDOCK_CORS_ORIGINS", "LAYER_CORS_ORIGINS");
  const corsOrigins = corsRaw
    ? corsRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const defaultPort = provider === "claude" ? 4141 : provider === "codex" ? 4142 : 4143;
  const portEnv =
    provider === "claude"
      ? readOptionalIntEnv("CLIDOCK_CLAUDE_PORT", "CLIDOCK_PORT", "LAYER_PORT")
      : provider === "codex"
        ? readOptionalIntEnv("CLIDOCK_CODEX_PORT", "CLIDOCK_PORT")
        : readOptionalIntEnv("CLIDOCK_AGY_PORT", "CLIDOCK_PORT");

  const binEnv =
    provider === "claude"
      ? readEnv("CLIDOCK_CLAUDE_BIN", "CLIDOCK_BINARY_PATH", "LAYER_BINARY_PATH") ?? defaultBinFromDir
      : provider === "codex"
        ? readEnv("CLIDOCK_CODEX_BIN") ?? defaultBinFromDir
        : readEnv("CLIDOCK_AGY_BIN") ?? defaultBinFromDir;

  const cfgDirDefault =
    provider === "claude"
      ? path.join(stateRoot, "claude-home")
      : provider === "codex"
        ? path.join(stateRoot, "codex-home")
        : path.join(stateRoot, "agy-home");

  const cfgDirEnv =
    provider === "claude"
      ? readEnv("CLIDOCK_CLAUDE_HOME", "CLIDOCK_CONFIG_DIR", "LAYER_CONFIG_DIR")
      : provider === "codex"
        ? readEnv("CLIDOCK_CODEX_HOME")
        : readEnv("CLIDOCK_AGY_HOME");

  const workdirDefault =
    provider === "claude"
      ? path.join(stateRoot, "workdir")
      : provider === "codex"
        ? path.join(stateRoot, "codex-workdir")
        : path.join(stateRoot, "agy-workdir");

  return {
    provider,
    profile,
    projectRoot: PROJECT_ROOT,
    binaryPath: binEnv,
    configDir: path.resolve(cfgDirEnv ?? cfgDirDefault),
    workdir: path.resolve(readEnv("CLIDOCK_WORKDIR", "LAYER_WORKDIR") ?? workdirDefault),
    tmpDir: path.resolve(readEnv("CLIDOCK_TMPDIR", "LAYER_TMPDIR") ?? path.join(stateRoot, "tmp")),
    baseEnv: process.env,
    host: readEnv("CLIDOCK_HOST", "LAYER_HOST") ?? "127.0.0.1",
    port: opts.portOverride ?? portEnv ?? defaultPort,
    apiKey: readEnv("CLIDOCK_API_KEY", "LAYER_API_KEY"),
    corsOrigins,
    allowDesktopOrigins: readOptionalBoolEnv("CLIDOCK_ALLOW_DESKTOP_ORIGINS", "LAYER_ALLOW_DESKTOP_ORIGINS"),
    allowIgnoredParams: readEnv("CLIDOCK_ALLOW_IGNORED_PARAMS", "LAYER_ALLOW_IGNORED_PARAMS"),
    allowMultimodal: readOptionalBoolEnv("CLIDOCK_ALLOW_MULTIMODAL", "LAYER_ALLOW_MULTIMODAL"),
    allowAssistantPrefill: readOptionalBoolEnv("CLIDOCK_ALLOW_ASSISTANT_PREFILL", "LAYER_ALLOW_ASSISTANT_PREFILL"),
    enableWebTools: readOptionalBoolEnv("CLIDOCK_ENABLE_WEB_TOOLS", "LAYER_ENABLE_WEB_TOOLS"),
    fastMode: readOptionalBoolEnv("CLIDOCK_FAST_MODE", "LAYER_FAST_MODE"),
    fallbackModel: readEnv("CLIDOCK_FALLBACK_MODEL", "LAYER_FALLBACK_MODEL"),
    advisorModel: readEnv("CLIDOCK_ADVISOR_MODEL", "LAYER_ADVISOR_MODEL"),
    maxBudgetUsd: readOptionalFloatEnv("CLIDOCK_MAX_BUDGET_USD", "LAYER_MAX_BUDGET_USD"),
    taskBudgetTokens: readOptionalIntEnv("CLIDOCK_TASK_BUDGET_TOKENS", "LAYER_TASK_BUDGET_TOKENS"),
    agyAccount: readEnv("CLIDOCK_AGY_ACCOUNT"),
    mcpTransport,
    maxConcurrent: readOptionalIntEnv("CLIDOCK_MAX_CONCURRENT", "LAYER_MAX_CONCURRENT"),
    maxQueueSize: readOptionalIntEnv("CLIDOCK_MAX_QUEUE_SIZE", "LAYER_MAX_QUEUE_SIZE"),
    queueTimeoutMs: readOptionalIntEnv("CLIDOCK_QUEUE_TIMEOUT_MS", "LAYER_QUEUE_TIMEOUT_MS"),
    minRequestGapMs: readOptionalIntEnv("CLIDOCK_MIN_REQUEST_GAP_MS", "LAYER_MIN_REQUEST_GAP_MS"),
    maxBodyBytes: readOptionalIntEnv("CLIDOCK_MAX_BODY_BYTES", "LAYER_MAX_BODY_BYTES"),
    requestTimeoutMs: readOptionalIntEnv("CLIDOCK_REQUEST_TIMEOUT_MS", "LAYER_REQUEST_TIMEOUT_MS"),
    ssePingIntervalMs: readOptionalIntEnv("CLIDOCK_SSE_PING_INTERVAL_MS", "LAYER_SSE_PING_INTERVAL_MS"),
    sessionMode,
    sessionTtlSec: readOptionalIntEnv("CLIDOCK_SESSION_TTL_SEC", "LAYER_SESSION_TTL_SEC"),
    sessionMaxEntries: readOptionalIntEnv("CLIDOCK_SESSION_MAX_ENTRIES", "LAYER_SESSION_MAX_ENTRIES"),
    modelsFile: readEnv("CLIDOCK_MODELS_FILE", "LAYER_MODELS_FILE"),
    availableModelsCsv: readEnv("CLIDOCK_AVAILABLE_MODELS", "LAYER_AVAILABLE_MODELS"),
    allowUnlistedModels: readOptionalBoolEnv("CLIDOCK_ALLOW_UNLISTED_MODELS", "LAYER_ALLOW_UNLISTED_MODELS"),
    approxCountTokens: readOptionalBoolEnv("CLIDOCK_APPROX_COUNT_TOKENS", "LAYER_APPROX_COUNT_TOKENS"),
    enableControlApi: readOptionalBoolEnv("CLIDOCK_ENABLE_CONTROL_API", "LAYER_ENABLE_CONTROL_API"),
    binaryWatchIntervalMs: readOptionalIntEnv("CLIDOCK_BINARY_WATCH_MS", "LAYER_BINARY_WATCH_MS") ?? 30_000,
    telemetry: opts.telemetry,
    logger: opts.logger ?? createJsonLogger(),
  };
}

function parseProvidersOption(raw?: string, fallback: ProviderId[] = ["claude"]): ProviderId[] {
  if (!raw || raw.trim() === "") return fallback;
  if (raw.trim().toLowerCase() === "all") return ["claude", "codex", "agy"];
  const list: ProviderId[] = [];
  for (const part of raw.split(",")) {
    const p = part.trim().toLowerCase();
    if (p === "claude" || p === "codex" || p === "agy") {
      if (!list.includes(p)) list.push(p);
    } else if (p) {
      throw new Error(`Unknown provider '${p}'. Expected claude, codex, agy, or all.`);
    }
  }
  return list.length > 0 ? list : fallback;
}

function getFlagValue(args: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && args[i + 1]) return args[i + 1];
    if (args[i].startsWith(`${flag}=`)) return args[i].slice(flag.length + 1);
  }
  return undefined;
}

function runHelperScriptSubprocess(scriptName: string, args: string[]): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve) => {
    const scriptPath = path.join(PROJECT_ROOT, "scripts", scriptName);
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: PROJECT_ROOT,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout?.on("data", (d: Buffer) => {
      out += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      out += d.toString("utf8");
    });
    child.on("close", (code) => resolve({ exitCode: code ?? 1, output: out.trim() }));
    child.on("error", (err) => resolve({ exitCode: 1, output: err.message }));
  });
}

function runFetchBinariesSubprocess(args: string[]): Promise<{ exitCode: number; output: string }> {
  return runHelperScriptSubprocess("fetch-binaries.ts", args);
}

function canSystemAutoOpenBrowser(): boolean {
  if (process.platform === "darwin") return true;
  if (process.platform === "linux") {
    return Boolean(readEnv("DISPLAY", "WAYLAND_DISPLAY"));
  }
  return false;
}

function printHelp(enableColor: boolean): void {
  const c = createPalette(enableColor);
  const cmd = Boolean(readEnv("CLIDOCK_HOME", "CLIDOCK_CLI_NAME")) ? "clidock" : "./clidock";
  console.log(`${c.bold}${c.cyan}CliDock v${CLIDOCK_VERSION}${c.reset} — Isolated Multi-Provider Subscription CLI Dock (Claude Code · Codex · Antigravity)

${c.bold}Quick Hosting Commands (Launches Interactive Terminal UI):${c.reset}
  ${c.cyan}${cmd} claude${c.reset}               Host Claude Code on http://127.0.0.1:4141/v1
  ${c.cyan}${cmd} codex${c.reset}                Host OpenAI Codex on http://127.0.0.1:4142/v1
  ${c.cyan}${cmd} agy${c.reset}                  Host Google Antigravity on http://127.0.0.1:4143/v1
  ${c.cyan}${cmd} all${c.reset}                  Host all 3 providers (:4141..:4143) + Unified Gateway (:4140)
  ${c.gray}Add --headless or --json for non-interactive NDJSON log output; --port <n> to override port.${c.reset}

${c.bold}Live Monitoring & Quota Commands:${c.reset}
  ${c.cyan}${cmd} usage${c.reset}                Print exact live subscription quotas, reset timers & token usage
  ${c.cyan}${cmd} monitor${c.reset}              Live-refreshing terminal dashboard of quotas, tokens & HTTP requests

${c.bold}Isolated Account, Binary & Release Management:${c.reset}
  ${c.cyan}${cmd} login [claude|codex|agy] [--device-auth]${c.reset}
  ${c.cyan}${cmd} logout [claude|codex|agy|all]${c.reset}
  ${c.cyan}${cmd} status${c.reset}
  ${c.cyan}${cmd} update [--check|--rollback] [--provider claude|codex|agy|all]${c.reset}
  ${c.cyan}${cmd} self-update [--check|--version vX.Y.Z]${c.reset}
  ${c.cyan}${cmd} uninstall [--purge-state]${c.reset}

${c.bold}Interactive Slash Commands Inside Hosted Terminal:${c.reset}
  ${c.cyan}/usage${c.reset} · ${c.cyan}/logs${c.reset} · ${c.cyan}/open <#>${c.reset} · ${c.cyan}/models${c.reset} · ${c.cyan}/login${c.reset} · ${c.cyan}/logout${c.reset} · ${c.cyan}/status${c.reset} · ${c.cyan}/update${c.reset} · ${c.cyan}/clear${c.reset} · ${c.cyan}/quit${c.reset}`);
}

async function handleAuthCli(subArgs: string[]): Promise<number> {
  const action = subArgs[0] ?? "status";
  // Allow positional provider e.g. `clidock auth login codex` as well as `--provider codex`
  const positionalProv = ["claude", "codex", "agy", "all"].find((p) => subArgs.slice(1).includes(p));
  const provRaw =
    getFlagValue(subArgs, "--provider") ??
    getFlagValue(subArgs, "--providers") ??
    positionalProv ??
    readEnv("CLIDOCK_PROVIDER");
  const providers = parseProvidersOption(provRaw ?? (action === "status" ? "all" : "claude"));

  if (action === "status") {
    if (providers.length === 1) {
      const cfg = buildProviderConfigFromEnv(providers[0], { logger: createSilentLogger() });
      const dock = createCliDock({ ...cfg, binaryWatchIntervalMs: 0 });
      try {
        await dock.init();
        const st = await dock.auth.status();
        console.log(JSON.stringify(st, null, 2));
        return st.loggedIn ? 0 : 1;
      } finally {
        await dock.close();
      }
    }

    const summary: Record<string, unknown> = {};
    let anyLoggedIn = false;
    for (const p of providers) {
      const cfg = buildProviderConfigFromEnv(p, { logger: createSilentLogger() });
      const dock = createCliDock({ ...cfg, binaryWatchIntervalMs: 0 });
      try {
        const snap = await dock.init();
        const st = await dock.auth.status();
        const quota = st.loggedIn ? await dock.refreshQuota().catch(() => null) : null;
        if (st.loggedIn) anyLoggedIn = true;
        summary[p] = {
          binaryVersion: snap.binaryVersion,
          versionState: snap.versionState,
          loggedIn: st.loggedIn,
          authMethod: st.authMethod,
          email: st.email,
          subscriptionType: st.subscriptionType,
          configDirectory: st.configDirectory,
          quota,
        };
      } finally {
        await dock.close();
      }
    }
    console.log(JSON.stringify(summary, null, 2));
    return anyLoggedIn ? 0 : 1;
  }

  if (action === "login") {
    const targetProvider = providers[0];
    const cfg = buildProviderConfigFromEnv(targetProvider, { logger: createSilentLogger() });
    const dock = createCliDock({ ...cfg, binaryWatchIntervalMs: 0 });
    try {
      await dock.init();
      let claudeSubProvider: "claudeai" | "console" | undefined;
      let sso = false;
      let email: string | undefined;
      const deviceAuth = subArgs.includes("--device-auth") || subArgs.includes("--device");

      for (const tok of subArgs.slice(1)) {
        if (tok === "console" || tok === "--console") claudeSubProvider = "console";
        else if (tok === "claudeai" || tok === "--claudeai") claudeSubProvider = "claudeai";
        else if (tok === "sso" || tok === "--sso") sso = true;
        else if (tok.startsWith("email=")) email = tok.slice("email=".length);
      }

      console.log(`Starting isolated clidock login for '${targetProvider}' (configDir: ${cfg.configDir})`);
      console.log("Host global ~/.claude, ~/.codex, ~/.gemini, and global Keychain entries will NOT be modified.");

      const handle = dock.auth.startLogin({
        interactive: true,
        provider: claudeSubProvider,
        sso,
        email,
        ...(deviceAuth ? { deviceAuth: true } : {}),
      } as Parameters<typeof dock.auth.startLogin>[0]);
      const done = await handle.waitForCompletion();
      console.log(
        JSON.stringify(
          {
            provider: targetProvider,
            ok: done.ok,
            loggedIn: done.status.loggedIn,
            authMethod: done.status.authMethod,
            configDirectory: done.status.configDirectory,
          },
          null,
          2,
        ),
      );
      return done.ok ? 0 : 1;
    } finally {
      await dock.close();
    }
  }

  if (action === "logout") {
    const results: Record<string, unknown> = {};
    let allOk = true;
    for (const p of providers) {
      const cfg = buildProviderConfigFromEnv(p, { logger: createSilentLogger() });
      const dock = createCliDock({ ...cfg, binaryWatchIntervalMs: 0 });
      try {
        await dock.init();
        const res = await dock.auth.logout();
        if (!res.ok) allOk = false;
        results[p] = { ok: res.ok, loggedIn: res.status.loggedIn, configDirectory: res.status.configDirectory };
      } finally {
        await dock.close();
      }
    }
    console.log(JSON.stringify(providers.length === 1 ? results[providers[0]] : results, null, 2));
    return allOk ? 0 : 1;
  }

  console.error(`Unknown auth subcommand: ${action}. Expected status | login | logout.`);
  return 2;
}

async function handleMonitorOrUsageCli(mode: "usage" | "monitor", subArgs: string[]): Promise<number> {
  const enableColor = isColorEnabled(subArgs);
  const jsonOut = subArgs.includes("--json");
  const once = mode === "usage" || subArgs.includes("--once");
  const intervalSec = Math.max(1, Number.parseInt(getFlagValue(subArgs, "--interval") ?? "3", 10) || 3);
  const portArg = getFlagValue(subArgs, "--port");
  const provRaw = getFlagValue(subArgs, "--provider") ?? ["claude", "codex", "agy", "all"].find((p) => subArgs.includes(p));
  const providers = parseProvidersOption(provRaw ?? "all", ["claude", "codex", "agy"]);

  const ports = portArg
    ? [Number.parseInt(portArg, 10)]
    : provRaw && provRaw !== "all"
      ? providers.map((p) => (p === "claude" ? 4141 : p === "codex" ? 4142 : 4143))
      : [4140, 4141, 4142, 4143];

  const apiKey = readEnv("CLIDOCK_API_KEY", "LAYER_API_KEY");
  const host = readEnv("CLIDOCK_HOST", "LAYER_HOST") ?? "127.0.0.1";

  const buildFallback = async () => {
    const docks = providers.map((p) => ({
      provider: p,
      dock: createCliDock({
        ...buildProviderConfigFromEnv(p, { logger: createSilentLogger() }),
        binaryWatchIntervalMs: 0,
      }),
    }));
    return buildDirectIsolatedQuotaInputs(docks);
  };

  if (once) {
    const snap = await collectLiveMonitorSnapshot({
      host,
      ports,
      apiKey,
      refreshQuotas: true,
      enableColor,
      fallbackFactory: buildFallback,
    });
    if (jsonOut) {
      console.log(JSON.stringify(snap, null, 2));
    } else {
      console.log(renderMonitorDashboardFrame(snap, enableColor));
    }
    return 0;
  }

  // Live continuous monitor loop
  let stopped = false;
  process.on("SIGINT", () => {
    stopped = true;
    process.stdout.write("\n");
    process.exit(0);
  });

  let tick = 0;
  while (!stopped) {
    const refreshQuotas = tick % 5 === 0; // Refresh upstream provider quotas every 5th tick while polling token counts every tick
    const snap = await collectLiveMonitorSnapshot({
      host,
      ports,
      apiKey,
      refreshQuotas,
      enableColor,
      fallbackFactory: tick === 0 ? buildFallback : undefined,
    });
    if (process.stdout.isTTY) {
      process.stdout.write("\x1b[2J\x1b[H");
    }
    process.stdout.write(`${renderMonitorDashboardFrame(snap, enableColor)}\n`);
    process.stdout.write(`\nPress Ctrl+C to exit monitor (refreshing every ${intervalSec}s)…\n`);
    tick += 1;
    await new Promise((r) => setTimeout(r, intervalSec * 1000));
  }
  return 0;
}

async function runServerCli(subArgs: string[], defaultProviders: ProviderId[] = ["claude"]): Promise<void> {
  const headless =
    subArgs.includes("--headless") ||
    subArgs.includes("--json") ||
    readOptionalBoolEnv("CLIDOCK_HEADLESS") === true ||
    !process.stdin.isTTY ||
    !process.stdout.isTTY;

  const enableColor = isColorEnabled(subArgs);
  const logger = headless ? createJsonLogger() : createSilentLogger();
  const sharedTelemetry = new TelemetryStore();

  const provRaw =
    getFlagValue(subArgs, "--provider") ??
    getFlagValue(subArgs, "--providers") ??
    readEnv("CLIDOCK_PROVIDERS", "CLIDOCK_PROVIDER");
  const providers = parseProvidersOption(provRaw, defaultProviders);

  const profileFlag = getFlagValue(subArgs, "--profile")?.trim().toLowerCase();
  const profileOverride: DockProfile | undefined =
    profileFlag === "compat" ? "compat" : profileFlag === "strict" ? "strict" : undefined;

  const portFlag = getFlagValue(subArgs, "--port");
  const singlePortOverride = portFlag ? Number.parseInt(portFlag, 10) : undefined;
  const enableGatewayFlag =
    subArgs.includes("--gateway") ||
    readOptionalBoolEnv("CLIDOCK_ENABLE_GATEWAY") === true ||
    (providers.length > 1 && !subArgs.includes("--no-gateway"));

  const onUpdateBinaries = async (checkOnly: boolean): Promise<string> => {
    const res = await runFetchBinariesSubprocess(checkOnly ? ["--check"] : []);
    return res.output || (res.exitCode === 0 ? "Binaries up to date." : "Binary update check failed.");
  };

  // Single-provider dedicated server mode
  if (providers.length === 1 && !enableGatewayFlag) {
    const p = providers[0];
    const config = buildProviderConfigFromEnv(p, {
      portOverride: singlePortOverride,
      profileOverride,
      logger,
      telemetry: sharedTelemetry,
    });
    const dock = createCliDock(config);

    const snap = await dock.init();
    const listenInfo = await dock.listen();

    let shuttingDown = false;
    const shutdown = async (signal: string): Promise<void> => {
      if (shuttingDown) return;
      shuttingDown = true;
      if (headless) logger.info("server_shutdown_start", { signal, provider: p });
      try {
        await dock.close();
        if (headless) logger.info("server_shutdown_complete", { signal, provider: p });
        process.exit(0);
      } catch (err) {
        if (headless) logger.error("server_shutdown_error", { error: err instanceof Error ? err.message : String(err) });
        process.exit(1);
      }
    };

    if (!headless) {
      const tui = new CliDockInteractiveSession({
        providers: [{ id: p, dock, listen: listenInfo, binaryVersion: snap.binaryVersion }],
        gateway: null,
        telemetry: sharedTelemetry,
        enableColor,
        canAutoOpenBrowser: canSystemAutoOpenBrowser(),
        onUpdateBinaries,
        onShutdown: () => shutdown("TUI_EXIT"),
      });
      process.on("SIGTERM", () => void shutdown("SIGTERM"));
      await tui.startInteractiveRepl();
      return;
    }

    logger.info("server_listening", {
      provider: p,
      url: listenInfo.url,
      protocols: ["anthropic:/v1/messages", "openai:/v1/chat/completions", "openai:/v1/responses", "clidock:/v1/clidock/profile"],
      profile: dock.engine.profile,
      binaryVersion: snap.binaryVersion,
      versionState: snap.versionState,
      mode: snap.mode,
      isolatedConfigDir: snap.isolatedConfigDir,
      probeDurationMs: snap.probeDurationMs,
      warnings: snap.warnings,
      controlApiEnabled: dock.engine.enableControlApi,
    });

    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("SIGTERM", () => void shutdown("SIGTERM"));
    return;
  }

  // Multi-port coordinated hosting (`clidock all` / `start:all`)
  const claudePort = Number.parseInt(getFlagValue(subArgs, "--claude-port") ?? "", 10);
  const codexPort = Number.parseInt(getFlagValue(subArgs, "--codex-port") ?? "", 10);
  const agyPort = Number.parseInt(getFlagValue(subArgs, "--agy-port") ?? "", 10);
  const gatewayPort =
    Number.parseInt(getFlagValue(subArgs, "--gateway-port") ?? "", 10) ||
    readOptionalIntEnv("CLIDOCK_GATEWAY_PORT") ||
    4140;

  const claudeCfg = buildProviderConfigFromEnv("claude", {
    portOverride: Number.isFinite(claudePort) ? claudePort : undefined,
    profileOverride,
    logger,
    telemetry: sharedTelemetry,
  });
  const codexCfg = buildProviderConfigFromEnv("codex", {
    portOverride: Number.isFinite(codexPort) ? codexPort : undefined,
    profileOverride,
    logger,
    telemetry: sharedTelemetry,
  });
  const agyCfg = buildProviderConfigFromEnv("agy", {
    portOverride: Number.isFinite(agyPort) ? agyPort : undefined,
    profileOverride,
    logger,
    telemetry: sharedTelemetry,
  });

  const multi = createMultiDock({
    providers,
    profile: profileOverride ?? claudeCfg.profile ?? "compat",
    projectRoot: PROJECT_ROOT,
    host: claudeCfg.host,
    apiKey: claudeCfg.apiKey,
    corsOrigins: claudeCfg.corsOrigins ? [...claudeCfg.corsOrigins] : [],
    allowDesktopOrigins: claudeCfg.allowDesktopOrigins,
    enableControlApi: claudeCfg.enableControlApi,
    enableGateway: enableGatewayFlag,
    gatewayPort,
    claude: claudeCfg,
    codex: codexCfg,
    agy: agyCfg,
    telemetry: sharedTelemetry,
    logger,
  });

  const snaps = await multi.initAll();
  const listenRes = await multi.listenAll();

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (headless) logger.info("multidock_shutdown_start", { signal });
    try {
      await multi.closeAll();
      if (headless) logger.info("multidock_shutdown_complete", { signal });
      process.exit(0);
    } catch (err) {
      if (headless) logger.error("multidock_shutdown_error", { error: err instanceof Error ? err.message : String(err) });
      process.exit(1);
    }
  };

  if (!headless) {
    const hostedList: HostedProviderEntry[] = [];
    for (const p of providers) {
      const d = multi.docks.get(p);
      const l = listenRes.providers[p];
      if (d && l) {
        hostedList.push({
          id: p,
          dock: d,
          listen: l,
          binaryVersion: snaps[p]?.binaryVersion ?? null,
        });
      }
    }
    const tui = new CliDockInteractiveSession({
      providers: hostedList,
      gateway: multi.gateway && listenRes.gateway ? { dock: multi.gateway, listen: listenRes.gateway } : null,
      telemetry: sharedTelemetry,
      enableColor,
      canAutoOpenBrowser: canSystemAutoOpenBrowser(),
      onUpdateBinaries,
      onShutdown: () => shutdown("TUI_EXIT"),
    });
    process.on("SIGTERM", () => void shutdown("SIGTERM"));
    await tui.startInteractiveRepl();
    return;
  }

  logger.info("multidock_listening", {
    gatewayUrl: listenRes.gateway?.url ?? null,
    providerUrls: Object.fromEntries(Object.entries(listenRes.providers).map(([k, v]) => [k, v?.url ?? null])),
    protocols: ["anthropic:/v1/messages", "openai:/v1/chat/completions", "openai:/v1/responses", "clidock:/v1/clidock/profile"],
    versions: Object.fromEntries(Object.entries(snaps).map(([k, s]) => [k, s.binaryVersion])),
  });

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const first = argv[0]?.toLowerCase();

  if (first === "help" || first === "--help" || first === "-h") {
    printHelp(isColorEnabled(argv));
    return;
  }

  if (first === "--version" || first === "-v" || first === "version") {
    console.log(`clidock ${CLIDOCK_VERSION}`);
    return;
  }

  // Direct provider shortcut commands: `clidock claude`, `clidock codex`, `clidock agy`, `clidock all`
  if (first === "claude" || first === "codex" || first === "agy") {
    await runServerCli(argv.slice(1), [first]);
    return;
  }
  if (first === "all") {
    await runServerCli(["--gateway", ...argv.slice(1)], ["claude", "codex", "agy"]);
    return;
  }

  // Monitoring & live quota commands
  if (first === "usage" || first === "quota" || first === "quotas" || first === "credits") {
    const code = await handleMonitorOrUsageCli("usage", argv.slice(1));
    process.exit(code);
  }
  if (first === "monitor" || first === "top" || first === "watch") {
    const code = await handleMonitorOrUsageCli("monitor", argv.slice(1));
    process.exit(code);
  }

  // Top-level auth shortcuts (`clidock login codex`, `clidock logout agy`, `clidock status`)
  if (first === "auth") {
    const code = await handleAuthCli(argv.slice(1));
    process.exit(code);
  }
  if (first === "login" || first === "logout" || first === "status") {
    const code = await handleAuthCli([first, ...argv.slice(1)]);
    process.exit(code);
  }

  // Top-level binary update shortcut (`clidock update [--check|--rollback]`)
  if (first === "update" || first === "binaries") {
    const res = await runFetchBinariesSubprocess(argv.slice(1));
    console.log(res.output);
    process.exit(res.exitCode);
  }

  // Self-update & uninstall commands (`clidock self-update`, `clidock uninstall`)
  if (first === "self-update" || first === "upgrade") {
    const res = await runHelperScriptSubprocess("self-update.ts", argv.slice(1));
    console.log(res.output);
    process.exit(res.exitCode);
  }
  if (first === "uninstall") {
    const res = await runHelperScriptSubprocess("self-update.ts", ["--uninstall", ...argv.slice(1)]);
    console.log(res.output);
    process.exit(res.exitCode);
  }

  // Default / `serve` / `start`
  if (argv.length === 0 || first === "serve" || first === "start" || first?.startsWith("--")) {
    const sub = first === "serve" || first === "start" ? argv.slice(1) : argv;
    // When user runs `./clidock` interactively with zero args, host ALL providers + gateway!
    // When invoked headlessly with zero args (`npm start` in scripts), preserve single-provider default unless CLIDOCK_PROVIDERS is set.
    const defaultProvs: ProviderId[] =
      argv.length === 0 && process.stdin.isTTY && process.stdout.isTTY ? ["claude", "codex", "agy"] : ["claude"];
    await runServerCli(sub, defaultProvs);
    return;
  }

  printHelp(isColorEnabled(argv));
  process.exit(2);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
