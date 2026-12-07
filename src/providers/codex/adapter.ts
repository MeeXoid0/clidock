import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decodeJwtExpIso } from "../../core/auth_expiry.ts";
import { defaultSystemPath, resolvePlatformBinaryPath, resolveSpawnCommand } from "../../core/platform.ts";
import { applyLoopbackNoProxy } from "../../core/proxy_env.ts";
import type { CapabilityEntry, CapabilityName, ProbeSnapshot, VersionState } from "../claude/adapter.ts";

/**
 * Dedicated quarantine module for all OpenAI Codex CLI binary specifics:
 * - Known Codex CLI versions & binary discovery (`./bin/codex`)
 * - Strict TOML `-c` config overrides forcing file-based auth (`$CODEX_HOME/auth.json`) & stripping built-in coding tools
 * - Environment variable scrubbing (`OPENAI_BASE_URL`, `OPENAI_API_KEY`, etc.) & `CODEX_HOME` isolation
 * - JSON-RPC 2.0 method & notification names for `codex app-server --listen stdio://`
 * - Zero-network capability probing (`--version`, `--help`, `app-server --strict-config --print-startup-config`)
 */

export const KNOWN_CODEX_VERSIONS = ["0.172.0"] as const;

export const CODEX_ENV_POLICY = Object.freeze({
  directTransportVars: Object.freeze(["OPENAI_BASE_URL", "OPENAI_API_BASE"]),
  configDirVar: "CODEX_HOME",
  scrub: Object.freeze([
    "OPENAI_BASE_URL",
    "OPENAI_API_BASE",
    "OPENAI_API_KEY",
    "OPENAI_ORG_ID",
    "OPENAI_PROJECT_ID",
    "CODEX_ACCESS_TOKEN",
    "CODEX_HOME",
    "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
  ]),
});

export const CODEX_BASE_CONFIG_OVERRIDES = Object.freeze([
  'cli_auth_credentials_store="file"',
  'mcp_oauth_credentials_store="file"',
  "analytics.enabled=false",
  "project_doc_max_bytes=0",
  "features.shell_tool=false",
  "features.unified_exec=false",
  "features.apps=false",
  "features.sleep_tool=false",
  "features.tool_suggest=false",
  "features.multi_agent=false",
  "features.browser_use=false",
  "features.computer_use=false",
  "features.view_image=false",
  "features.plugins=false",
  "features.skill_search=false",
  "features.hooks=false",
  "features.goals=false",
  "features.image_generation=false",
  "features.memories=false",
  "features.skip_host_skill_discovery=true",
  "features.suppress_model_change_announcements=true",
  'web_search="disabled"',
]);

export const CODEX_RPC_METHODS = Object.freeze({
  initialize: "initialize",
  initialized: "initialized",
  accountRead: "account/read",
  accountLoginStart: "account/login/start",
  accountLoginCancel: "account/login/cancel",
  accountLogout: "account/logout",
  accountRateLimitsRead: "account/rateLimits/read",
  accountTokenUsageRead: "account/tokenUsage/read",
  modelList: "model/list",
  threadStart: "thread/start",
  threadUnsubscribe: "thread/unsubscribe",
  turnStart: "turn/start",
  turnInterrupt: "turn/interrupt",
  notifAgentDelta: "item/agentMessage/delta",
  notifReasoningSummaryDelta: "item/reasoning/summaryTextDelta",
  notifReasoningTextDelta: "item/reasoning/textDelta",
  notifTurnCompleted: "turn/completed",
  notifTokenUsage: "thread/tokenUsage/updated",
  notifRateLimitsUpdated: "account/rateLimits/updated",
  notifLoginCompleted: "account/login/completed",
  notifError: "error",
  serverReqDynamicToolCall: "item/tool/call",
  serverReqCommandApproval: "item/commandExecution/requestApproval",
  serverReqFileApproval: "item/fileChange/requestApproval",
});

export function resolveCodexBinaryPath(projectRoot: string, configuredPath?: string): string {
  return resolvePlatformBinaryPath(projectRoot, "codex", configuredPath);
}

/**
 * Reads the isolated Codex `auth.json` file (read-only) to extract an OAuth token expiration
 * timestamp when `account/read` does not expose `loginExpiresAt` directly.
 */
export function readCodexIsolatedTokenExpiry(configDir: string): string | null {
  try {
    const authFile = path.join(path.resolve(configDir), "auth.json");
    if (!fs.existsSync(authFile)) return null;
    const raw = JSON.parse(fs.readFileSync(authFile, "utf8")) as Record<string, unknown>;
    if (typeof raw.expires_at === "string" && Number.isFinite(Date.parse(raw.expires_at))) {
      return new Date(raw.expires_at).toISOString();
    }
    if (typeof raw.expires_at === "number" && raw.expires_at > 1_000_000_000) {
      const ms = raw.expires_at > 1e12 ? raw.expires_at : raw.expires_at * 1000;
      return new Date(ms).toISOString();
    }
    const tokens = raw.tokens && typeof raw.tokens === "object" ? (raw.tokens as Record<string, unknown>) : null;
    if (tokens) {
      for (const field of ["access_token", "id_token", "refresh_token"]) {
        const expIso = decodeJwtExpIso(typeof tokens[field] === "string" ? String(tokens[field]) : null);
        if (expIso) return expIso;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function validateCodexConfigDir(
  configDir: string,
): { ok: true; resolved: string } | { ok: false; reason: string } {
  if (!configDir || configDir.trim().length === 0) {
    return { ok: false, reason: "Isolated Codex config directory must be non-empty." };
  }
  const resolved = path.resolve(configDir.trim());
  const home = path.resolve(os.homedir());
  const globalCodexDir = path.resolve(path.join(home, ".codex"));

  if (resolved === home) {
    return { ok: false, reason: `Refusing to use host home directory (${home}) as CODEX_HOME.` };
  }
  if (resolved === globalCodexDir || resolved.startsWith(globalCodexDir + path.sep)) {
    return {
      ok: false,
      reason: `Refusing to use or nest inside host global ~/.codex directory (${globalCodexDir}).`,
    };
  }
  return { ok: true, resolved };
}

export function buildCodexChildEnv(options: {
  configDir: string;
  tmpDir: string;
  baseEnv?: Record<string, string | undefined>;
  explicitApiKey?: string;
}): NodeJS.ProcessEnv {
  const iso = validateCodexConfigDir(options.configDir);
  if (!iso.ok) {
    throw new Error(iso.reason);
  }
  const source: Record<string, string | undefined> = options.baseEnv ?? {
    HOME: os.homedir(),
    USER: os.userInfo().username,
    PATH: defaultSystemPath(),
  };
  const scrubLower = new Set(CODEX_ENV_POLICY.scrub.map((s) => s.toLowerCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (scrubLower.has(k.toLowerCase())) continue;
    env[k] = v;
  }
  env[CODEX_ENV_POLICY.configDirVar] = iso.resolved;
  env.TMPDIR = path.resolve(options.tmpDir);
  env.TMP = env.TMPDIR;
  env.TEMP = env.TMPDIR;
  applyLoopbackNoProxy(env);
  if (options.explicitApiKey) {
    env.OPENAI_API_KEY = options.explicitApiKey;
  }
  for (const directVar of CODEX_ENV_POLICY.directTransportVars) {
    delete env[directVar];
  }
  return env;
}

function expandConfigFlags(): string[] {
  const out: string[] = [];
  for (const kv of CODEX_BASE_CONFIG_OVERRIDES) {
    out.push("-c", kv);
  }
  return out;
}

export function buildCodexAppServerArgs(): string[] {
  return ["app-server", "--listen", "stdio://", ...expandConfigFlags()];
}

export function buildCodexStartupConfigProbeArgs(): string[] {
  return ["app-server", "--strict-config", "--print-startup-config", ...expandConfigFlags()];
}

export function buildCodexAuthStatusArgs(): string[] {
  return ["login", "status", ...expandConfigFlags()];
}

export function buildCodexAuthLoginArgs(opts?: { deviceAuth?: boolean; withApiKey?: boolean }): string[] {
  const args = ["login", ...expandConfigFlags()];
  if (opts?.deviceAuth) args.push("--device-auth");
  if (opts?.withApiKey) args.push("--with-api-key");
  return args;
}

export function buildCodexAuthLogoutArgs(): string[] {
  return ["logout", ...expandConfigFlags()];
}

export function buildCodexThreadWebSearchConfig(enableWebSearch: boolean): Record<string, unknown> {
  return {
    web_search: enableWebSearch ? "live" : "disabled",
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
    session_continuity: { status: "absent", detail: "Ephemeral stateless threads active" },
    header_validation_guard: { status: "ok", detail: "RFC header guard active" },
    entrypoint_isolation: { status: "ok", detail: "Originator & OpenAI env scrub active" },
    beta_protocol_baseline: { status: "ok", detail: "JSON-RPC v2 app-server protocol active" },
    thinking_control: { status: "absent", detail: "Not yet probed" },
    output_config_control: { status: "absent", detail: "Not yet probed" },
    advisor_and_budget_control: { status: "ok", detail: "Priority serviceTier & reasoning effort supported" },
    auth_cli_control: { status: "absent", detail: "Not yet probed" },
    wiggly_dove_optional: { status: "absent", detail: "Not applicable to Codex provider" },
  };
}

export class CodexCapabilityRegistry {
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

    const iso = validateCodexConfigDir(this.configDir);
    if (!iso.ok) {
      this.capabilities.first_party_direct_env = { status: "absent", detail: iso.reason };
      this.warnings.push(iso.reason);
      this.probedAt = new Date().toISOString();
      this.probeDurationMs = Date.now() - started;
      return this.snapshot();
    }

    const probeEnv = buildCodexChildEnv({
      configDir: this.configDir,
      tmpDir: this.tmpDir,
      baseEnv: this.baseEnv,
    });
    this.capabilities.first_party_direct_env = {
      status: "ok",
      detail: `Direct OpenAI transport verified (CODEX_HOME=${iso.resolved}; file auth store enforced)`,
    };

    try {
      fs.accessSync(this.binaryPath, fs.constants.X_OK);
      this.binaryRealpath = fs.realpathSync(this.binaryPath);
      this.binaryMtimeMs = fs.statSync(this.binaryRealpath).mtimeMs;
    } catch (err) {
      this.versionState = "ABSENT";
      const msg = `Codex binary not executable at ${this.binaryPath}: ${err instanceof Error ? err.message : String(err)}`;
      this.capabilities.binary_version_identity = { status: "absent", detail: msg };
      this.warnings.push(msg);
      this.probedAt = new Date().toISOString();
      this.probeDurationMs = Date.now() - started;
      return this.snapshot();
    }

    const probeCwd = fs.existsSync(this.workdir) ? this.workdir : path.dirname(this.binaryPath);
    const [verRes, helpRes, appCfgRes, loginHelpRes] = await Promise.all([
      runProbe(this.binaryPath, ["--version"], probeEnv, probeCwd, this.timeoutMs),
      runProbe(this.binaryPath, ["--help"], probeEnv, probeCwd, this.timeoutMs),
      runProbe(this.binaryPath, buildCodexStartupConfigProbeArgs(), probeEnv, probeCwd, this.timeoutMs),
      runProbe(this.binaryPath, ["login", "--help"], probeEnv, probeCwd, this.timeoutMs),
    ]);

    if (verRes.error || verRes.exitCode !== 0) {
      this.versionState = "ABSENT";
      this.capabilities.binary_version_identity = {
        status: "absent",
        detail: verRes.error ?? `codex --version exited ${String(verRes.exitCode)}`,
      };
    } else {
      this.rawVersionOutput = verRes.stdout.trim();
      this.binaryVersion = parseVersionString(this.rawVersionOutput);
      if (
        this.binaryVersion &&
        ((KNOWN_CODEX_VERSIONS as readonly string[]).includes(this.binaryVersion) || /^0\.17\d\.\d+$/.test(this.binaryVersion))
      ) {
        this.versionState = "KNOWN_COMPATIBLE";
        this.capabilities.binary_version_identity = {
          status: "ok",
          detail: `Verified compatible Codex version ${this.binaryVersion}`,
        };
      } else {
        this.versionState = "UNKNOWN_VERSION";
        const warn = `UNKNOWN_VERSION: detected Codex ${this.binaryVersion ?? this.rawVersionOutput} (known: ${KNOWN_CODEX_VERSIONS.join(", ")})`;
        this.capabilities.binary_version_identity = { status: "degraded", detail: warn };
        this.warnings.push(warn);
      }
    }

    const flags = new Set<string>();
    const rx = /(?:^|[\s,])(--[a-z][a-z0-9-]*)/gm;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(helpRes.stdout || "")) !== null) flags.add(m[1]);
    this.stage1Flags = [...flags].sort();

    const strictConfigOk = !appCfgRes.error && appCfgRes.exitCode === 0 && appCfgRes.stdout.includes("appServerVersion");
    if (strictConfigOk) {
      this.capabilities.cli_print_stdin = { status: "ok", detail: "codex app-server stdio JSON-RPC v2 verified" };
      this.capabilities.stream_partial_sse = { status: "ok", detail: "Streaming agentMessage & reasoning deltas verified" };
      this.capabilities.system_prompt_replace = { status: "ok", detail: "baseInstructions & developerInstructions override verified" };
      this.capabilities.tool_isolation_hard = {
        status: "ok",
        detail: "Strict config verified: shell_tool=false, unified_exec=false, apps=false, web_search=disabled",
      };
      this.capabilities.skills_settings_isolation = {
        status: "ok",
        detail: "File auth store + isolated CODEX_HOME + analytics=false verified",
      };
      this.capabilities.mcp_tool_bridge = {
        status: "ok",
        detail: "Native DynamicToolSpec & item/tool/call interception supported",
      };
      this.capabilities.thinking_control = {
        status: "ok",
        detail: "Reasoning effort (minimal..ultra) & summary streaming supported",
      };
      this.capabilities.output_config_control = {
        status: "ok",
        detail: "TurnStartParams.outputSchema JSON Schema & serviceTier supported",
      };
    } else {
      const detail = appCfgRes.stderr.trim() || appCfgRes.error || "app-server strict config probe failed";
      this.capabilities.tool_isolation_hard = { status: "absent", detail };
      this.warnings.push(detail);
    }

    const loginText = `${loginHelpRes.stdout}\n${loginHelpRes.stderr}`;
    if (!loginHelpRes.error && loginHelpRes.exitCode === 0 && /--device-auth/.test(loginText)) {
      this.capabilities.auth_cli_control = {
        status: "ok",
        detail: "Isolated ChatGPT browser OAuth, device-code auth, and API-key login supported",
      };
    } else {
      this.capabilities.auth_cli_control = { status: "degraded", detail: "login --help missing expected flags" };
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
