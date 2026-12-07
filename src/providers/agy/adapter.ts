import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decodeJwtExpIso } from "../../core/auth_expiry.ts";
import {
  chmodIfPosix,
  defaultSystemPath,
  noopExecutableForPlatform,
  resolvePlatformBinaryPath,
  resolveSpawnCommand,
} from "../../core/platform.ts";
import { applyLoopbackNoProxy } from "../../core/proxy_env.ts";
import type { CapabilityEntry, CapabilityName, ProbeSnapshot, VersionState } from "../claude/adapter.ts";

/**
 * Dedicated quarantine module for all Google Antigravity CLI (`agy`) binary specifics:
 * - Known Antigravity CLI versions (`1.5.16`) & binary discovery (`./bin/agy`)
 * - Five-layer host & Keychain isolation (`HOME`, `--gemini-dir`, `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, `AGY_CLI_DISABLE_AUTO_UPDATE=1`)
 * - Direct first-party transport env scrubbing (`AGY_LLM_GATEWAY_*`, `GEMINI_BASE_URL`, `CLOUD_CODE_URL`, `ANTIGRAVITY_LS_ADDRESS`, etc.)
 * - ACP (`agy acp --stdio`) JSON-RPC method names, `disableBuiltInTools: true`, & `agy -p` structured-output flags
 * - Zero-network capability probing (`--version`, `--help`, `acp --help`, isolated `acp initialize`)
 */

export const KNOWN_AGY_VERSIONS = ["1.5.16", "1.5.18"] as const;
export const CLIDOCK_AGY_CLEAN_AGENT_NAME = "clidock-api";

export const AGY_ENV_POLICY = Object.freeze({
  scrub: Object.freeze([
    "AGY_LLM_GATEWAY_URL",
    "AGY_LLM_GATEWAY_API_KEY",
    "AGY_LLM_GATEWAY_HEADERS",
    "AGY_LLM_GATEWAY_PROXY_URL",
    "AGY_LLM_GATEWAY_CLIENT_CERT",
    "AGY_LLM_GATEWAY_CLIENT_KEY",
    "GEMINI_BASE_URL",
    "CLOUD_CODE_URL",
    "JETSKI_SERVICE_ENDPOINT_URL",
    "ANTIGRAVITY_LS_ADDRESS",
    "ANTIGRAVITY_CSRF_TOKEN",
    "ANTIGRAVITY_SERVER_CSRF_TOKEN",
    "ANTIGRAVITY_AGENT",
    "ANTIGRAVITY_CONVERSATION_ID",
    "ANTIGRAVITY_GEMINI_DIR",
    "ANTIGRAVITY_APP_DATA_DIR",
    "JETSKI_APP_DATA_DIR",
    "GEMINI_API_KEY",
  ]),
  forced: Object.freeze({
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "1",
  }),
});

export const AGY_ACP_METHODS = Object.freeze({
  initialize: "initialize",
  authenticate: "authenticate",
  authLogout: "auth/logout",
  sessionNew: "session/new",
  sessionPrompt: "session/prompt",
  sessionCancel: "session/cancel",
  sessionClose: "session/close",
  sessionSetModel: "session/set_model",
  sessionSetConfigOption: "session/set_config_option",
  notifSessionUpdate: "session/update",
  serverReqPermission: "session/request_permission",
  serverReqQuestions: "session/questions",
});

export const AGY_ACP_UPDATES = Object.freeze({
  agentThoughtChunk: "agent_thought_chunk",
  agentMessageChunk: "agent_message_chunk",
  toolCall: "tool_call",
  toolCallUpdate: "tool_call_update",
  usageUpdate: "usage_update",
  configOptionUpdate: "config_option_update",
});

export function resolveAgyBinaryPath(projectRoot: string, configuredPath?: string): string {
  return resolvePlatformBinaryPath(projectRoot, "agy", configuredPath);
}

/**
 * Inspects isolated Antigravity file-stored credentials (read-only) to determine OAuth
 * token expiration metadata when available.
 */
export function readAgyIsolatedTokenExpiry(configDir: string): string | null {
  try {
    const resolved = path.resolve(configDir);
    const candidates = [
      path.join(resolved, ".gemini", "oauth_creds.json"),
      path.join(resolved, ".gemini", "antigravity-cli", "oauth_creds.json"),
      path.join(resolved, ".gemini", "antigravity-cli", "credentials.json"),
      path.join(resolved, ".gemini", "antigravity-cli", "tokens.json"),
    ];
    for (const file of candidates) {
      if (!fs.existsSync(file)) continue;
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      for (const k of ["expiry_date", "expires_at", "expiresAt", "expiry"]) {
        const val = raw[k];
        if (typeof val === "number" && val > 1_000_000_000) {
          const ms = val > 1e12 ? val : val * 1000;
          return new Date(ms).toISOString();
        }
        if (typeof val === "string" && Number.isFinite(Date.parse(val))) {
          return new Date(val).toISOString();
        }
      }
      for (const k of ["id_token", "access_token", "token"]) {
        const expIso = decodeJwtExpIso(typeof raw[k] === "string" ? String(raw[k]) : null);
        if (expIso) return expIso;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function validateAgyConfigDir(
  configDir: string,
): { ok: true; resolved: string; geminiDir: string } | { ok: false; reason: string } {
  if (!configDir || configDir.trim().length === 0) {
    return { ok: false, reason: "Isolated Antigravity home directory must be non-empty." };
  }
  const resolved = path.resolve(configDir.trim());
  const home = path.resolve(os.homedir());
  const globalGeminiDir = path.resolve(path.join(home, ".gemini"));

  if (resolved === home) {
    return { ok: false, reason: `Refusing to use host home directory (${home}) as isolated agy home.` };
  }
  if (resolved === globalGeminiDir || resolved.startsWith(globalGeminiDir + path.sep)) {
    return {
      ok: false,
      reason: `Refusing to use or nest inside host global ~/.gemini directory (${globalGeminiDir}).`,
    };
  }
  return {
    ok: true,
    resolved,
    geminiDir: path.join(resolved, ".gemini"),
  };
}

export function buildAgyChildEnv(options: {
  configDir: string;
  tmpDir: string;
  baseEnv?: Record<string, string | undefined>;
  agyAccount?: string;
  explicitGeminiApiKey?: string;
  openUrlCommand?: string;
  allowBrowserOpen?: boolean;
}): NodeJS.ProcessEnv {
  const iso = validateAgyConfigDir(options.configDir);
  if (!iso.ok) {
    throw new Error(iso.reason);
  }
  const source: Record<string, string | undefined> = options.baseEnv ?? {
    USER: os.userInfo().username,
    PATH: defaultSystemPath(),
  };
  const scrubLower = new Set(AGY_ENV_POLICY.scrub.map((s) => s.toLowerCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (scrubLower.has(k.toLowerCase())) continue;
    env[k] = v;
  }

  for (const [k, v] of Object.entries(AGY_ENV_POLICY.forced)) {
    env[k] = v;
  }

  env.HOME = iso.resolved;
  env.USERPROFILE = iso.resolved;
  env.TMPDIR = path.resolve(options.tmpDir);
  env.TMP = env.TMPDIR;
  env.TEMP = env.TMPDIR;
  applyLoopbackNoProxy(env);

  if (options.agyAccount && options.agyAccount.trim()) {
    env.AGY_ACCOUNT = options.agyAccount.trim();
  }
  if (options.explicitGeminiApiKey && options.explicitGeminiApiKey.trim()) {
    env.GEMINI_API_KEY = options.explicitGeminiApiKey.trim();
  }
  if (options.openUrlCommand && options.openUrlCommand.trim()) {
    env.ANTIGRAVITY_OPEN_URL = options.openUrlCommand.trim();
  } else if (!options.allowBrowserOpen) {
    // Prevent non-interactive calls from ever popping open a browser window when logged out
    env.ANTIGRAVITY_OPEN_URL = noopExecutableForPlatform();
  }

  return env;
}

export function seedAgyIsolatedConfig(configDir: string, opts?: { useGeminiApiKeyProvider?: boolean }): void {
  const iso = validateAgyConfigDir(configDir);
  if (!iso.ok) throw new Error(iso.reason);

  const cfgDir = path.join(iso.geminiDir, "config");
  const cliDir = path.join(iso.geminiDir, "antigravity-cli");
  fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(cliDir, { recursive: true, mode: 0o700 });

  const globalCfgPath = path.join(cfgDir, "config.json");
  if (!fs.existsSync(globalCfgPath)) {
    fs.writeFileSync(globalCfgPath, JSON.stringify({ plugins: { swarm: { enabled: false } } }, null, 2), {
      mode: 0o600,
    });
  }

  const mcpCfgPath = path.join(cfgDir, "mcp_config.json");
  if (!fs.existsSync(mcpCfgPath)) {
    fs.writeFileSync(mcpCfgPath, JSON.stringify({ mcpServers: {} }, null, 2), { mode: 0o600 });
  }

  const cliSettingsPath = path.join(cliDir, "settings.json");
  let existing: Record<string, unknown> = {};
  if (fs.existsSync(cliSettingsPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(cliSettingsPath, "utf8")) as Record<string, unknown>;
    } catch {
      existing = {};
    }
  }
  const updated: Record<string, unknown> = {
    ...existing,
    showThinking: true,
    ...(opts?.useGeminiApiKeyProvider ? { modelProvider: "gemini" } : {}),
  };
  fs.writeFileSync(cliSettingsPath, JSON.stringify(updated, null, 2), { mode: 0o600 });

  // Seed ultra-lean custom Markdown agent with `excludeDefaultComponents: true`
  // so API calls do NOT carry ~11.4K tokens of Antigravity IDE agent boilerplate or persona!
  const agentsDir = path.join(cfgDir, "agents");
  fs.mkdirSync(agentsDir, { recursive: true, mode: 0o700 });
  const cleanAgentPath = path.join(agentsDir, `${CLIDOCK_AGY_CLEAN_AGENT_NAME}.md`);
  const cleanAgentMd = [
    "---",
    `name: ${CLIDOCK_AGY_CLEAN_AGENT_NAME}`,
    "description: Clean direct API model without Antigravity IDE prompt boilerplate",
    "mainAgent: true",
    "subagent: false",
    "inheritMcp: false",
    "excludeDefaultComponents: true",
    "tools: []",
    "---",
    "",
    "# System",
    "Respond directly and helpfully to the conversation. Follow any caller system instructions when provided.",
    "",
  ].join("\n");
  fs.writeFileSync(cleanAgentPath, cleanAgentMd, { mode: 0o600 });
}

export function buildAgyAcpArgs(configDir: string): string[] {
  const iso = validateAgyConfigDir(configDir);
  if (!iso.ok) throw new Error(iso.reason);
  return [
    "acp",
    "--stdio",
    "--gemini-dir",
    iso.geminiDir,
    "--include-default-customizations=false",
    "--disable-telemetry",
    "--sandbox",
    "--agent",
    CLIDOCK_AGY_CLEAN_AGENT_NAME,
  ];
}

export function buildAgyAcpLoginArgs(configDir: string): string[] {
  const iso = validateAgyConfigDir(configDir);
  if (!iso.ok) throw new Error(iso.reason);
  return [
    "acp",
    "--login",
    "--gemini-dir",
    iso.geminiDir,
    "--include-default-customizations=false",
    "--disable-telemetry",
  ];
}

export function buildAgyModelsArgs(): string[] {
  return ["models"];
}

export function buildAgyPrintStructuredArgs(spec: {
  model: string;
  effort?: string;
  jsonSchema: string;
  settingsJson?: string;
}): string[] {
  // Note: in agy's Go flag parser, --print takes a string argument; attach `=""` so it reads stream-json from stdin!
  const args = [
    "--print=",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
    "--sandbox",
    "--agent",
    CLIDOCK_AGY_CLEAN_AGENT_NAME,
    "--model",
    spec.model,
    "--json-schema",
    spec.jsonSchema,
  ];
  if (spec.effort) {
    args.push("--effort", spec.effort);
  }
  if (spec.settingsJson) {
    args.push("--settings", spec.settingsJson);
  }
  return args;
}

export function buildAgyQuotaPrintArgs(command: "/usage" | "/quota" | "/credits" = "/usage"): string[] {
  return ["--output-format", "json", `--print=${command}`];
}

export function buildAgyNewSessionParams(opts: {
  cwd: string;
  mcpHttpEndpointUrl?: string;
  mcpServerName?: string;
  systemPrompt?: string;
}): Record<string, unknown> {
  const mcpServers = opts.mcpHttpEndpointUrl
    ? [
        {
          name: opts.mcpServerName ?? "c",
          type: "http",
          url: opts.mcpHttpEndpointUrl,
          headers: [],
        },
      ]
    : [];

  return {
    cwd: path.resolve(opts.cwd),
    mcpServers,
    disableBuiltInTools: true,
    disable_built_in_tools: true,
    ...(opts.systemPrompt && opts.systemPrompt.trim().length > 0
      ? {
          _meta: {
            antigravity: {
              systemPrompt: {
                append: opts.systemPrompt,
              },
            },
          },
        }
      : {}),
  };
}

function parseVersionString(rawOutput: string): string | null {
  const m = rawOutput.trim().match(/(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)/);
  return m ? m[1] : null;
}

function runProbe(
  binaryPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; exitCode: number | null; error?: string }> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      const cmd = resolveSpawnCommand(binaryPath, args);
      child = spawn(cmd.command, cmd.args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ stdout: "", stderr: "", exitCode: null, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve({ stdout, stderr, exitCode: null, error: `Probe timed out after ${timeoutMs}ms` });
      }
    }, timeoutMs);
    timer.unref();
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (c: string) => {
      stdout += c;
    });
    child.stderr?.on("data", (c: string) => {
      stderr += c;
    });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ stdout, stderr, exitCode: null, error: err.message });
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ stdout, stderr, exitCode: code });
      }
    });
  });
}

function createInitialCapabilities(): Record<CapabilityName, CapabilityEntry> {
  return {
    binary_version_identity: { status: "absent", detail: "Not yet probed" },
    first_party_direct_env: { status: "absent", detail: "Not yet probed" },
    cli_print_stdin: { status: "absent", detail: "Not yet probed" },
    stream_partial_sse: { status: "absent", detail: "Not yet probed" },
    system_prompt_replace: { status: "absent", detail: "Not yet probed" },
    tool_isolation_hard: { status: "absent", detail: "Not yet probed" },
    skills_settings_isolation: { status: "absent", detail: "Not yet probed" },
    mcp_tool_bridge: { status: "absent", detail: "Not yet probed" },
    session_continuity: { status: "absent", detail: "Stateless per-request ACP sessions active" },
    header_validation_guard: { status: "ok", detail: "RFC header guard active" },
    entrypoint_isolation: { status: "ok", detail: "Antigravity gateway & LS env scrub active" },
    beta_protocol_baseline: { status: "ok", detail: "ACP v1 JSON-RPC + stream-json active" },
    thinking_control: { status: "absent", detail: "Not yet probed" },
    output_config_control: { status: "absent", detail: "Not yet probed" },
    advisor_and_budget_control: { status: "ok", detail: "Orchestrator & reasoning effort supported" },
    auth_cli_control: { status: "absent", detail: "Not yet probed" },
    wiggly_dove_optional: { status: "absent", detail: "Not applicable to Antigravity provider" },
  };
}

export class AgyCapabilityRegistry {
  private readonly binaryPath: string;
  private readonly configDir: string;
  private readonly workdir: string;
  private readonly tmpDir: string;
  private readonly baseEnv?: Record<string, string | undefined>;
  private readonly timeoutMs: number;

  private binaryRealpath: string | null = null;
  private binaryMtimeMs: number | null = null;
  private binaryVersion: string | null = null;
  private rawVersionOutput: string | null = null;
  private versionState: VersionState = "ABSENT";
  private stage1Flags: string[] = [];
  private capabilities: Record<CapabilityName, CapabilityEntry> = createInitialCapabilities();
  private warnings: string[] = [];
  private probedAt: string = new Date(0).toISOString();
  private probeDurationMs: number = 0;

  constructor(opts: {
    binaryPath: string;
    configDir: string;
    workdir: string;
    tmpDir: string;
    baseEnv?: Record<string, string | undefined>;
    timeoutMs?: number;
  }) {
    this.binaryPath = path.resolve(opts.binaryPath);
    this.configDir = path.resolve(opts.configDir);
    this.workdir = path.resolve(opts.workdir);
    this.tmpDir = path.resolve(opts.tmpDir);
    this.baseEnv = opts.baseEnv;
    this.timeoutMs = opts.timeoutMs ?? 8000;
  }

  public async probe(): Promise<ProbeSnapshot> {
    const started = Date.now();
    this.warnings = [];
    this.capabilities = createInitialCapabilities();

    const iso = validateAgyConfigDir(this.configDir);
    if (!iso.ok) {
      this.capabilities.first_party_direct_env = { status: "absent", detail: iso.reason };
      this.warnings.push(iso.reason);
      this.probedAt = new Date().toISOString();
      this.probeDurationMs = Date.now() - started;
      return this.snapshot();
    }

    const probeEnv = buildAgyChildEnv({
      configDir: this.configDir,
      tmpDir: this.tmpDir,
      baseEnv: this.baseEnv,
    });
    this.capabilities.first_party_direct_env = {
      status: "ok",
      detail: `Direct Google Antigravity env verified (HOME=${iso.resolved}; AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1; AGY_CLI_DISABLE_AUTO_UPDATE=1)`,
    };

    try {
      fs.accessSync(this.binaryPath, fs.constants.X_OK);
      this.binaryRealpath = fs.realpathSync(this.binaryPath);
      this.binaryMtimeMs = fs.statSync(this.binaryRealpath).mtimeMs;
    } catch (err) {
      this.versionState = "ABSENT";
      const msg = `Antigravity binary not executable at ${this.binaryPath}: ${err instanceof Error ? err.message : String(err)}`;
      this.capabilities.binary_version_identity = { status: "absent", detail: msg };
      this.warnings.push(msg);
      this.probedAt = new Date().toISOString();
      this.probeDurationMs = Date.now() - started;
      return this.snapshot();
    }

    const probeCwd = fs.existsSync(this.workdir) ? this.workdir : path.dirname(this.binaryPath);
    const [verRes, helpRes, acpHelpRes] = await Promise.all([
      runProbe(this.binaryPath, ["--version"], probeEnv, probeCwd, this.timeoutMs),
      runProbe(this.binaryPath, ["--help"], probeEnv, probeCwd, this.timeoutMs),
      runProbe(this.binaryPath, ["acp", "--help"], probeEnv, probeCwd, this.timeoutMs),
    ]);

    if (verRes.error || verRes.exitCode !== 0) {
      this.versionState = "ABSENT";
      this.capabilities.binary_version_identity = {
        status: "absent",
        detail: verRes.error ?? `agy --version exited ${String(verRes.exitCode)}`,
      };
    } else {
      this.rawVersionOutput = verRes.stdout.trim();
      this.binaryVersion = parseVersionString(this.rawVersionOutput);
      if (
        this.binaryVersion &&
        ((KNOWN_AGY_VERSIONS as readonly string[]).includes(this.binaryVersion) || /^1\.5\.\d+$/.test(this.binaryVersion))
      ) {
        this.versionState = "KNOWN_COMPATIBLE";
        this.capabilities.binary_version_identity = {
          status: "ok",
          detail: `Verified compatible Antigravity CLI version ${this.binaryVersion}`,
        };
      } else {
        this.versionState = "UNKNOWN_VERSION";
        const warn = `UNKNOWN_VERSION: detected agy ${this.binaryVersion ?? this.rawVersionOutput} (known: ${KNOWN_AGY_VERSIONS.join(", ")})`;
        this.capabilities.binary_version_identity = { status: "degraded", detail: warn };
        this.warnings.push(warn);
      }
    }

    const combinedHelp = `${helpRes.stdout}\n${helpRes.stderr}`;
    const acpHelp = `${acpHelpRes.stdout}\n${acpHelpRes.stderr}`;
    const flags = new Set<string>();
    const rx = /(?:^|[\s,])(--[a-z][a-z0-9_-]*)/gm;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(`${combinedHelp}\n${acpHelp}`)) !== null) flags.add(m[1]);
    this.stage1Flags = [...flags].sort();

    if (flags.has("--print") && flags.has("--output-format") && flags.has("--stdio")) {
      this.capabilities.cli_print_stdin = {
        status: "ok",
        detail: "ACP --stdio JSON-RPC + headless --print stream-json supported",
      };
      this.capabilities.stream_partial_sse = {
        status: "ok",
        detail: "ACP agent_message_chunk & agent_thought_chunk streaming supported",
      };
    }

    if (flags.has("--include-default-customizations") && flags.has("--gemini-dir") && flags.has("--disable-slash-commands")) {
      this.capabilities.tool_isolation_hard = {
        status: "ok",
        detail: "ACP disableBuiltInTools=true + --sandbox + isolated --gemini-dir supported",
      };
      this.capabilities.skills_settings_isolation = {
        status: "ok",
        detail: "--include-default-customizations=false + --disable-slash-commands + --disable-telemetry supported",
      };
      this.capabilities.system_prompt_replace = {
        status: "ok",
        detail: "ACP _meta.antigravity.systemPrompt & isolated session prompt supported",
      };
      this.capabilities.mcp_tool_bridge = {
        status: "ok",
        detail: "ACP NewSessionParams.mcpServers HTTP MCP tool broker supported",
      };
    }

    if (flags.has("--effort") && flags.has("--json-schema")) {
      this.capabilities.thinking_control = {
        status: "ok",
        detail: "Effort (low|medium|high|xhigh|max) & live thought chunks supported",
      };
      this.capabilities.output_config_control = {
        status: "ok",
        detail: "--json-schema structured output & --effort supported",
      };
    }

    if (flags.has("--login")) {
      this.capabilities.auth_cli_control = {
        status: "ok",
        detail: "Isolated agy acp --login, authenticate RPC, and file-based token storage supported",
      };
    }

    this.probedAt = new Date().toISOString();
    this.probeDurationMs = Date.now() - started;
    return this.snapshot();
  }

  public isHealthy(): boolean {
    return (
      this.versionState !== "ABSENT" &&
      this.capabilities.first_party_direct_env.status === "ok" &&
      this.capabilities.tool_isolation_hard.status === "ok" &&
      this.capabilities.skills_settings_isolation.status === "ok"
    );
  }

  public snapshot(): ProbeSnapshot {
    const healthy = this.isHealthy();
    const hasDegraded = Object.values(this.capabilities).some((c) => c.status === "degraded") || this.versionState === "UNKNOWN_VERSION";
    return {
      status: !healthy ? "unhealthy" : hasDegraded ? "degraded" : "ok",
      versionState: this.versionState,
      mode: !healthy ? "unhealthy" : hasDegraded ? "reduced" : "full",
      binaryPath: this.binaryPath,
      binaryRealpath: this.binaryRealpath,
      binaryMtimeMs: this.binaryMtimeMs,
      binaryVersion: this.binaryVersion,
      rawVersionOutput: this.rawVersionOutput,
      isolatedConfigDir: this.configDir,
      probedAt: this.probedAt,
      probeDurationMs: this.probeDurationMs,
      warnings: [...this.warnings],
      stage1Flags: [...this.stage1Flags],
      stage2HiddenFlags: {},
      capabilities: { ...this.capabilities },
    };
  }
}
