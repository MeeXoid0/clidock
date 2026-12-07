import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultSystemPath, resolvePlatformBinaryPath, resolveSpawnCommand } from "../../core/platform.ts";
import { applyLoopbackNoProxy } from "../../core/proxy_env.ts";

/**
 * Dedicated quarantine module for all Claude CLI binary specifics:
 * - Known binary versions & discovery
 * - Visible & hidden CLI flag spellings and invocation compilation
 * - Safe subscription built-in web tools (WebSearch / WebFetch) & inline HTTP MCP config
 * - Binary env var names (direct transport, isolated config dir, scrubs, forced vars)
 * - Wire header names & forbidden custom header guards
 * - MCP server naming & tool prefix conventions
 * - Two-stage parallel zero-network capability probing & binary watch
 */

export type CapabilityName =
  | "binary_version_identity"
  | "first_party_direct_env"
  | "cli_print_stdin"
  | "stream_partial_sse"
  | "system_prompt_replace"
  | "tool_isolation_hard"
  | "skills_settings_isolation"
  | "mcp_tool_bridge"
  | "session_continuity"
  | "header_validation_guard"
  | "entrypoint_isolation"
  | "beta_protocol_baseline"
  | "thinking_control"
  | "output_config_control"
  | "advisor_and_budget_control"
  | "auth_cli_control"
  | "wiggly_dove_optional";

export type CapabilityStatus = "ok" | "degraded" | "absent";

export type VersionState = "KNOWN_COMPATIBLE" | "UNKNOWN_VERSION" | "ABSENT";

export interface CapabilityEntry {
  status: CapabilityStatus;
  detail: string;
  runtimeDrift?: string;
}

export interface HiddenFlagProbeResult {
  flag: string;
  supported: boolean;
  stderr: string;
  exitCode: number | null;
}

export interface BinaryEnvPolicy {
  readonly directTransportVar: string;
  readonly configDirVar: string;
  readonly customHeadersVar: string;
  readonly scrub: readonly string[];
  readonly forced: Readonly<Record<string, string>>;
}

export interface McpProtocolConfig {
  readonly serverName: string;
  readonly toolPrefix: string;
  readonly maxExposedToolNameLength: number;
}

export interface WireProtocolConstants {
  readonly forbiddenCustomHeaders: readonly string[];
  readonly requestIdPattern: RegExp;
  readonly knownVersions: readonly string[];
  readonly billingSystemPrefix: string;
  readonly sdkAgentSystemLine: string;
  readonly optionalUnverifiedHeader: string;
}

export interface BuiltinWebToolsSpec {
  search?: boolean;
  fetch?: boolean;
}

export interface InvocationSpec {
  model: string;
  fallbackModel?: string;
  advisorModel?: string;
  systemPrompt?: string;
  systemPromptFile?: string;
  systemPromptSnapshotOff?: boolean;
  sessionMode: "create" | "resume" | "fork" | "stateless";
  sessionId?: string;
  resumeSessionId?: string;
  resumeSessionAt?: string;
  /** File path or inline JSON string passed to --mcp-config */
  mcpConfigPath?: string;
  builtinWebTools?: BuiltinWebToolsSpec;
  fastMode?: boolean;
  maxTurns?: number;
  maxBudgetUsd?: number;
  taskBudgetTokens?: number;
  thinking?: {
    type: "enabled" | "adaptive" | "disabled";
    budgetTokens?: number;
    display?: "summarized" | "omitted";
  };
  outputConfig?: {
    effort?: string;
    jsonSchema?: string;
  };
  includePartialMessages?: boolean;
}

export interface AuthLoginArgsOptions {
  provider?: "claudeai" | "console";
  email?: string;
  sso?: boolean;
}

export interface ProbeSnapshot {
  status: "ok" | "degraded" | "unhealthy";
  versionState: VersionState;
  mode: "full" | "reduced" | "unhealthy";
  binaryPath: string;
  binaryRealpath: string | null;
  binaryMtimeMs: number | null;
  binaryVersion: string | null;
  rawVersionOutput: string | null;
  isolatedConfigDir: string;
  probedAt: string;
  probeDurationMs: number;
  warnings: string[];
  stage1Flags: string[];
  stage2HiddenFlags: Record<string, { supported: boolean; detail: string }>;
  capabilities: Record<CapabilityName, CapabilityEntry>;
}

const KNOWN_VERSIONS = ["2.1.327", "2.1.331", "2.1.332"] as const;

const FLAGS = {
  version: "--version",
  help: "--help",
  print: "--print",
  inputFormat: "--input-format",
  outputFormat: "--output-format",
  includePartialMessages: "--include-partial-messages",
  verbose: "--verbose",
  model: "--model",
  fallbackModel: "--fallback-model",
  advisor: "--advisor",
  sessionId: "--session-id",
  resume: "--resume",
  forkSession: "--fork-session",
  resumeSessionAt: "--resume-session-at",
  noSessionPersistence: "--no-session-persistence",
  systemPrompt: "--system-prompt",
  systemPromptFile: "--system-prompt-file",
  systemPromptSnapshot: "--system-prompt-snapshot",
  tools: "--tools",
  allowedTools: "--allowed-tools",
  strictMcpConfig: "--strict-mcp-config",
  mcpConfig: "--mcp-config",
  settingSources: "--setting-sources",
  settings: "--settings",
  disableSlashCommands: "--disable-slash-commands",
  maxTurns: "--max-turns",
  maxBudgetUsd: "--max-budget-usd",
  taskBudget: "--task-budget",
  thinking: "--thinking",
  maxThinkingTokens: "--max-thinking-tokens",
  thinkingDisplay: "--thinking-display",
  effort: "--effort",
  jsonSchema: "--json-schema",
} as const;

const SAFE_WEB_TOOLS = {
  search: "WebSearch",
  fetch: "WebFetch",
} as const;

const AUTH_COMMANDS = {
  root: "auth",
  status: "status",
  login: "login",
  logout: "logout",
  jsonFlag: "--json",
  claudeAiFlag: "--claudeai",
  consoleFlag: "--console",
  emailFlag: "--email",
  ssoFlag: "--sso",
} as const;

const STAGE2_HIDDEN_FLAGS = [
  FLAGS.systemPromptFile,
  FLAGS.thinking,
  FLAGS.maxThinkingTokens,
  FLAGS.thinkingDisplay,
  FLAGS.maxTurns,
  FLAGS.resumeSessionAt,
  FLAGS.advisor,
  FLAGS.taskBudget,
] as const;

const ENV_POLICY: BinaryEnvPolicy = Object.freeze({
  directTransportVar: "ANTHROPIC_BASE_URL",
  configDirVar: "CLAUDE_CONFIG_DIR",
  customHeadersVar: "ANTHROPIC_CUSTOM_HEADERS",
  scrub: Object.freeze([
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_CUSTOM_HEADERS",
    "CLAUDECODE",
    "CLAUDE_CODE_SSE_PORT",
    "CLAUDE_CODE_ATTRIBUTION_HEADER",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_AGENT_SDK_VERSION",
    "CLAUDE_CODE_SIMULATE_PROXY_USAGE",
    "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS",
    "CLAUDE_CODE_SIMPLE",
    "CLAUDE_CODE_SAFE_MODE",
  ]),
  forced: Object.freeze({
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_POLICY_SKILLS: "1",
  }),
});

const MCP_CONFIG: McpProtocolConfig = Object.freeze({
  serverName: "c",
  toolPrefix: "mcp__c__",
  maxExposedToolNameLength: 64,
});

const WIRE_CONSTANTS: WireProtocolConstants = Object.freeze({
  forbiddenCustomHeaders: Object.freeze([
    "x-claude-code-session-id",
    "user-agent",
    "x-claude-code-sandy-plover",
    "x-claude-code-wiggly-dove",
    "x-anthropic-billing-header",
    "host",
    "content-length",
    "authorization",
    "x-api-key",
  ]),
  requestIdPattern: /^req_[A-Za-z0-9_-]{1,36}$/,
  knownVersions: KNOWN_VERSIONS,
  billingSystemPrefix: "x-anthropic-billing-header",
  sdkAgentSystemLine: "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
  optionalUnverifiedHeader: "x-claude-code-wiggly-dove",
});

export interface InitFrameAudit {
  tools: string[];
  skills: unknown[];
  slashCommands: unknown[];
  nonBuiltinPlugins: unknown[];
  toolLeak: string | null;
  skillLeak: string | null;
  pluginLeak: string | null;
}

export function getSafeBuiltinWebToolNames(spec?: BuiltinWebToolsSpec): string[] {
  if (!spec) return [];
  const names: string[] = [];
  if (spec.search) names.push(SAFE_WEB_TOOLS.search);
  if (spec.fetch) names.push(SAFE_WEB_TOOLS.fetch);
  return names;
}

export function isCallerMcpToolName(rawName: string): boolean {
  return rawName.startsWith(MCP_CONFIG.toolPrefix);
}

export function isSafeBuiltinWebToolName(rawName: string): boolean {
  return rawName === SAFE_WEB_TOOLS.search || rawName === SAFE_WEB_TOOLS.fetch;
}

export function buildInlineHttpMcpConfigJson(url: string): string {
  return JSON.stringify({
    mcpServers: {
      [MCP_CONFIG.serverName]: {
        type: "http",
        url,
      },
    },
  });
}

/**
 * Audits a live CLI system/init frame against hard isolation invariants.
 * Built-in internal plugins (path === "builtin") are excluded from external plugin leaks.
 */
export function auditInitFrame(
  initFrame: Record<string, unknown>,
  expectedExposedTools: readonly string[],
): InitFrameAudit {
  const tools = Array.isArray(initFrame.tools)
    ? initFrame.tools.filter((t): t is string => typeof t === "string")
    : [];
  const skills = Array.isArray(initFrame.skills) ? initFrame.skills : [];
  const slashCommands = Array.isArray(initFrame.slash_commands) ? initFrame.slash_commands : [];
  const rawPlugins = Array.isArray(initFrame.plugins) ? initFrame.plugins : [];

  const nonBuiltinPlugins = rawPlugins.filter((p) => {
    if (typeof p === "string") {
      return !p.endsWith("@builtin");
    }
    if (p && typeof p === "object") {
      const obj = p as Record<string, unknown>;
      return obj.path !== "builtin" && !(typeof obj.source === "string" && obj.source.endsWith("@builtin"));
    }
    return true;
  });

  const expectedSet = new Set(expectedExposedTools);
  const unexpectedTools = tools.filter((t) => !expectedSet.has(t));
  const toolLeak =
    unexpectedTools.length > 0 ? `Unexpected tools leaked in init frame: ${unexpectedTools.join(", ")}` : null;

  const skillReasons: string[] = [];
  if (skills.length > 0) skillReasons.push(`skills=${JSON.stringify(skills)}`);
  if (slashCommands.length > 0) skillReasons.push(`slash_commands=${JSON.stringify(slashCommands)}`);
  const skillLeak = skillReasons.length > 0 ? `Unexpected skills/commands leaked: ${skillReasons.join("; ")}` : null;

  const pluginLeak =
    nonBuiltinPlugins.length > 0
      ? `Unexpected non-builtin plugins leaked: ${JSON.stringify(nonBuiltinPlugins)}`
      : null;

  return {
    tools,
    skills,
    slashCommands,
    nonBuiltinPlugins,
    toolLeak,
    skillLeak,
    pluginLeak,
  };
}

export function getEnvPolicy(): BinaryEnvPolicy {
  return ENV_POLICY;
}

export function getMcpProtocolConfig(): McpProtocolConfig {
  return MCP_CONFIG;
}

export function getWireProtocolConstants(): WireProtocolConstants {
  return WIRE_CONSTANTS;
}

export function getForbiddenCustomHeaders(): readonly string[] {
  return WIRE_CONSTANTS.forbiddenCustomHeaders;
}

export function getDefaultPinnedBinaryPath(projectRoot: string): string {
  return resolvePlatformBinaryPath(projectRoot, "claude");
}

export function resolveBinaryPath(projectRoot: string, configuredPath?: string): string {
  return resolvePlatformBinaryPath(projectRoot, "claude", configuredPath);
}

/**
 * Isolation guard: ensures configDir is non-empty, absolute, and never points to
 * the host user's home directory or global ~/.claude directory.
 */
export function validateIsolatedConfigDir(configDir: string): { ok: true; resolved: string } | { ok: false; reason: string } {
  if (!configDir || configDir.trim().length === 0) {
    return { ok: false, reason: "Isolated config directory must be non-empty." };
  }
  const resolved = path.resolve(configDir.trim());
  const home = path.resolve(os.homedir());
  const globalClaudeDir = path.resolve(path.join(home, ".claude"));

  if (resolved === home) {
    return { ok: false, reason: `Refusing to use host home directory (${home}) as isolated config dir.` };
  }
  if (resolved === globalClaudeDir || resolved.startsWith(globalClaudeDir + path.sep)) {
    return {
      ok: false,
      reason: `Refusing to use or nest inside host global config directory (${globalClaudeDir}).`,
    };
  }
  return { ok: true, resolved };
}

export function encodeProjectDirName(workdir: string): string {
  return path.resolve(workdir).replace(/[^a-zA-Z0-9]/g, "-");
}

export function getTranscriptSearchRoot(configDir: string): string {
  return path.join(path.resolve(configDir), "projects");
}

export function buildAuthStatusArgs(): string[] {
  return [AUTH_COMMANDS.root, AUTH_COMMANDS.status, AUTH_COMMANDS.jsonFlag];
}

export function buildAuthLoginArgs(options: AuthLoginArgsOptions = {}): string[] {
  const args: string[] = [AUTH_COMMANDS.root, AUTH_COMMANDS.login];
  if (options.provider === "console") {
    args.push(AUTH_COMMANDS.consoleFlag);
  } else if (options.provider === "claudeai") {
    args.push(AUTH_COMMANDS.claudeAiFlag);
  }
  if (options.sso) {
    args.push(AUTH_COMMANDS.ssoFlag);
  }
  if (options.email && options.email.trim().length > 0) {
    args.push(AUTH_COMMANDS.emailFlag, options.email.trim());
  }
  return args;
}

export function buildAuthLogoutArgs(): string[] {
  return [AUTH_COMMANDS.root, AUTH_COMMANDS.logout];
}

/**
 * Builds isolated zero-token `stream-json` control session args for querying live
 * subscription quotas (`get_usage`) and account-unlocked models (`list_models`).
 */
export function buildControlProbeArgs(): string[] {
  return [
    FLAGS.print,
    FLAGS.inputFormat,
    "stream-json",
    FLAGS.outputFormat,
    "stream-json",
    FLAGS.verbose,
    FLAGS.tools,
    "",
    FLAGS.strictMcpConfig,
    FLAGS.settingSources,
    "",
    FLAGS.disableSlashCommands,
    FLAGS.noSessionPersistence,
  ];
}

export function compileInvocationArgs(spec: InvocationSpec): string[] {
  const args: string[] = [
    FLAGS.print,
    FLAGS.inputFormat,
    "stream-json",
    FLAGS.outputFormat,
    "stream-json",
    FLAGS.verbose,
  ];

  if (spec.includePartialMessages !== false) {
    args.push(FLAGS.includePartialMessages);
  }

  args.push(FLAGS.model, spec.model);

  if (spec.fallbackModel && spec.fallbackModel.trim().length > 0) {
    args.push(FLAGS.fallbackModel, spec.fallbackModel.trim());
  }

  if (spec.advisorModel && spec.advisorModel.trim().length > 0) {
    args.push(FLAGS.advisor, spec.advisorModel.trim());
  }

  // Session mode flags (--session-id is incompatible with --resume unless --fork-session is set)
  if (spec.sessionMode === "stateless") {
    args.push(FLAGS.noSessionPersistence);
  } else if (spec.sessionMode === "create") {
    if (!spec.sessionId) {
      throw new Error("InvocationSpec.sessionId is required when sessionMode === 'create'");
    }
    args.push(FLAGS.sessionId, spec.sessionId);
  } else if (spec.sessionMode === "resume") {
    if (!spec.resumeSessionId) {
      throw new Error("InvocationSpec.resumeSessionId is required when sessionMode === 'resume'");
    }
    args.push(FLAGS.resume, spec.resumeSessionId);
  } else if (spec.sessionMode === "fork") {
    if (!spec.resumeSessionId || !spec.sessionId) {
      throw new Error("InvocationSpec.resumeSessionId and sessionId are required when sessionMode === 'fork'");
    }
    args.push(FLAGS.resume, spec.resumeSessionId, FLAGS.forkSession, FLAGS.sessionId, spec.sessionId);
    if (spec.resumeSessionAt) {
      args.push(FLAGS.resumeSessionAt, spec.resumeSessionAt);
    }
  }

  // System prompt replacement (Rows 3-4: never --append-system-prompt)
  if (spec.systemPromptFile) {
    args.push(FLAGS.systemPromptFile, spec.systemPromptFile);
  } else {
    args.push(FLAGS.systemPrompt, spec.systemPrompt ?? "");
  }

  if (spec.systemPromptSnapshotOff !== false) {
    args.push(FLAGS.systemPromptSnapshot, "off");
  }

  // Hard built-in tool isolation (Rows 10-11): "" by default, or strictly WebSearch/WebFetch when explicitly opted in
  const safeWebList = getSafeBuiltinWebToolNames(spec.builtinWebTools);
  if (safeWebList.length > 0) {
    const joined = safeWebList.join(",");
    args.push(FLAGS.tools, joined, FLAGS.allowedTools, joined);
  } else {
    args.push(FLAGS.tools, "");
  }

  args.push(
    FLAGS.strictMcpConfig,
    FLAGS.settingSources,
    "",
    FLAGS.disableSlashCommands,
  );

  if (spec.fastMode === true) {
    args.push(FLAGS.settings, JSON.stringify({ fastMode: true }));
  }

  if (spec.mcpConfigPath) {
    args.push(FLAGS.mcpConfig, spec.mcpConfigPath);
  }

  if (typeof spec.maxTurns === "number" && Number.isInteger(spec.maxTurns) && spec.maxTurns > 0) {
    args.push(FLAGS.maxTurns, String(spec.maxTurns));
  }

  if (typeof spec.maxBudgetUsd === "number" && Number.isFinite(spec.maxBudgetUsd) && spec.maxBudgetUsd > 0) {
    args.push(FLAGS.maxBudgetUsd, String(spec.maxBudgetUsd));
  }

  if (
    typeof spec.taskBudgetTokens === "number" &&
    Number.isInteger(spec.taskBudgetTokens) &&
    spec.taskBudgetTokens > 0
  ) {
    args.push(FLAGS.taskBudget, String(spec.taskBudgetTokens));
  }

  // Thinking controls
  if (spec.thinking) {
    if (spec.thinking.type === "disabled") {
      args.push(FLAGS.thinking, "disabled");
    } else if (spec.thinking.type === "adaptive") {
      args.push(FLAGS.thinking, "adaptive");
      if (spec.thinking.display) {
        args.push(FLAGS.thinkingDisplay, spec.thinking.display);
      }
    } else if (spec.thinking.type === "enabled") {
      if (typeof spec.thinking.budgetTokens === "number" && spec.thinking.budgetTokens > 0) {
        args.push(FLAGS.maxThinkingTokens, String(Math.floor(spec.thinking.budgetTokens)));
      } else {
        args.push(FLAGS.thinking, "adaptive");
      }
      if (spec.thinking.display) {
        args.push(FLAGS.thinkingDisplay, spec.thinking.display);
      }
    }
  }

  // Output config controls
  if (spec.outputConfig?.effort) {
    args.push(FLAGS.effort, spec.outputConfig.effort);
  }
  if (spec.outputConfig?.jsonSchema) {
    args.push(FLAGS.jsonSchema, spec.outputConfig.jsonSchema);
  }

  return args;
}

export function parseVersionString(rawOutput: string): string | null {
  const match = rawOutput.trim().match(/(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)/);
  return match ? match[1] : null;
}

export function extractFlagsFromHelp(helpText: string): Set<string> {
  const flags = new Set<string>();
  const regex = /(?:^|[\s,])(--[a-z][a-z0-9-]*)/gm;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(helpText)) !== null) {
    flags.add(match[1]);
  }
  return flags;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function runZeroNetworkProbe(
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
      child = spawn(cmd.command, cmd.args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({
        stdout: "",
        stderr: "",
        exitCode: null,
        error: err instanceof Error ? err.message : String(err),
      });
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
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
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

function buildProbeEnv(configDir: string, tmpDir: string, baseEnv?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const source: Record<string, string | undefined> = baseEnv ?? {
    HOME: os.homedir(),
    USER: os.userInfo().username,
    PATH: defaultSystemPath(),
  };

  const scrubLower = new Set(ENV_POLICY.scrub.map((k) => k.toLowerCase()));
  const env: NodeJS.ProcessEnv = {};

  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (scrubLower.has(k.toLowerCase())) continue;
    env[k] = v;
  }

  for (const [k, v] of Object.entries(ENV_POLICY.forced)) {
    env[k] = v;
  }
  env[ENV_POLICY.configDirVar] = path.resolve(configDir);
  env.TMPDIR = path.resolve(tmpDir);
  env.TMP = env.TMPDIR;
  env.TEMP = env.TMPDIR;
  applyLoopbackNoProxy(env);
  delete env[ENV_POLICY.directTransportVar];
  return env;
}

export interface CapabilityProbeOptions {
  binaryPath: string;
  configDir: string;
  workdir: string;
  tmpDir: string;
  baseEnv?: Record<string, string | undefined>;
  sessionStatelessMode?: boolean;
  timeoutMs?: number;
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
    session_continuity: { status: "absent", detail: "Not yet probed" },
    header_validation_guard: { status: "ok", detail: "Pre-send RFC header guard active" },
    entrypoint_isolation: { status: "ok", detail: "Entrypoint env scrub active" },
    beta_protocol_baseline: { status: "ok", detail: "Beta env hygiene active" },
    thinking_control: { status: "absent", detail: "Not yet probed" },
    output_config_control: { status: "absent", detail: "Not yet probed" },
    advisor_and_budget_control: { status: "absent", detail: "Not yet probed" },
    auth_cli_control: { status: "absent", detail: "Not yet probed" },
    wiggly_dove_optional: {
      status: "absent",
      detail: `Optional unverified feature (${WIRE_CONSTANTS.optionalUnverifiedHeader}); absent by default`,
    },
  };
}

export class CapabilityRegistry {
  private binaryPath: string;
  private configDir: string;
  private workdir: string;
  private tmpDir: string;
  private baseEnv?: Record<string, string | undefined>;
  private sessionStatelessMode: boolean;
  private timeoutMs: number;

  private binaryRealpath: string | null = null;
  private binaryMtimeMs: number | null = null;
  private binaryVersion: string | null = null;
  private rawVersionOutput: string | null = null;
  private versionState: VersionState = "ABSENT";
  private stage1Flags: Set<string> = new Set();
  private stage2HiddenFlags: Record<string, { supported: boolean; detail: string }> = {};
  private capabilities: Record<CapabilityName, CapabilityEntry> = createInitialCapabilities();
  private warnings: string[] = [];
  private probedAt: string = new Date(0).toISOString();
  private probeDurationMs: number = 0;

  constructor(options: CapabilityProbeOptions) {
    this.binaryPath = path.resolve(options.binaryPath);
    this.configDir = path.resolve(options.configDir);
    this.workdir = path.resolve(options.workdir);
    this.tmpDir = path.resolve(options.tmpDir);
    this.baseEnv = options.baseEnv;
    this.sessionStatelessMode = options.sessionStatelessMode ?? false;
    this.timeoutMs = options.timeoutMs ?? 8000;
  }

  public setSessionStatelessMode(stateless: boolean): void {
    this.sessionStatelessMode = stateless;
    if (stateless) {
      this.capabilities.session_continuity = {
        status: "absent",
        detail: "Disabled under K1-FAIL stateless fallback mode",
      };
    }
  }

  public async probe(): Promise<ProbeSnapshot> {
    const started = Date.now();
    this.warnings = [];
    this.stage1Flags = new Set();
    this.stage2HiddenFlags = {};
    this.capabilities = createInitialCapabilities();

    const isoCheck = validateIsolatedConfigDir(this.configDir);
    if (!isoCheck.ok) {
      this.capabilities.first_party_direct_env = { status: "absent", detail: isoCheck.reason };
      this.warnings.push(isoCheck.reason);
    } else {
      const probeEnv = buildProbeEnv(this.configDir, this.tmpDir, this.baseEnv);
      const hasDirectVar = ENV_POLICY.directTransportVar in probeEnv;
      const hasConfigVar = probeEnv[ENV_POLICY.configDirVar] === isoCheck.resolved;
      if (!hasDirectVar && hasConfigVar) {
        this.capabilities.first_party_direct_env = {
          status: "ok",
          detail: `Direct first-party env verified (${ENV_POLICY.directTransportVar} unset; ${ENV_POLICY.configDirVar}=${isoCheck.resolved})`,
        };
      } else {
        this.capabilities.first_party_direct_env = {
          status: "absent",
          detail: "Env policy violation in probe environment",
        };
      }
    }

    try {
      fs.accessSync(this.binaryPath, fs.constants.X_OK);
      this.binaryRealpath = fs.realpathSync(this.binaryPath);
      this.binaryMtimeMs = fs.statSync(this.binaryRealpath).mtimeMs;
    } catch (err) {
      this.binaryRealpath = null;
      this.binaryMtimeMs = null;
      this.binaryVersion = null;
      this.rawVersionOutput = null;
      this.versionState = "ABSENT";
      const msg = `Binary not found or not executable at ${this.binaryPath}: ${err instanceof Error ? err.message : String(err)}`;
      this.capabilities.binary_version_identity = { status: "absent", detail: msg };
      this.warnings.push(msg);
      this.probedAt = new Date().toISOString();
      this.probeDurationMs = Date.now() - started;
      return this.snapshot();
    }

    const probeCwd = fs.existsSync(this.workdir) ? this.workdir : path.dirname(this.binaryPath);
    const probeEnv = buildProbeEnv(this.configDir, this.tmpDir, this.baseEnv);

    // Stage 1 (parallel): --version, --help, auth --help
    const [versionRes, helpRes, authHelpRes] = await Promise.all([
      runZeroNetworkProbe(this.binaryPath, [FLAGS.version], probeEnv, probeCwd, this.timeoutMs),
      runZeroNetworkProbe(this.binaryPath, [FLAGS.help], probeEnv, probeCwd, this.timeoutMs),
      runZeroNetworkProbe(this.binaryPath, [AUTH_COMMANDS.root, FLAGS.help], probeEnv, probeCwd, this.timeoutMs),
    ]);

    if (versionRes.error || versionRes.exitCode !== 0) {
      this.binaryVersion = null;
      this.rawVersionOutput = versionRes.stdout.trim() || versionRes.stderr.trim() || null;
      this.versionState = "ABSENT";
      this.capabilities.binary_version_identity = {
        status: "absent",
        detail: versionRes.error ?? `Version probe exited ${versionRes.exitCode}: ${versionRes.stderr.trim()}`,
      };
    } else {
      this.rawVersionOutput = versionRes.stdout.trim();
      this.binaryVersion = parseVersionString(this.rawVersionOutput);
      if (this.binaryVersion && (KNOWN_VERSIONS as readonly string[]).includes(this.binaryVersion)) {
        this.versionState = "KNOWN_COMPATIBLE";
        this.capabilities.binary_version_identity = {
          status: "ok",
          detail: `Verified known binary version ${this.binaryVersion}`,
        };
      } else {
        this.versionState = "UNKNOWN_VERSION";
        const warnMsg = `UNKNOWN_VERSION: detected ${this.binaryVersion ?? this.rawVersionOutput} (known: ${KNOWN_VERSIONS.join(", ")})`;
        this.capabilities.binary_version_identity = {
          status: "degraded",
          detail: warnMsg,
        };
        this.warnings.push(warnMsg);
      }
    }

    const helpText = helpRes.stdout || "";
    this.stage1Flags = extractFlagsFromHelp(helpText);

    // Stage 2 (parallel across CPU cores): hidden flag parse probes (zero network)
    const stage2Results: HiddenFlagProbeResult[] = await Promise.all(
      STAGE2_HIDDEN_FLAGS.map(async (flag) => {
        const res = await runZeroNetworkProbe(this.binaryPath, [flag], probeEnv, probeCwd, this.timeoutMs);
        const combined = `${res.stderr}\n${res.stdout}`.trim();
        const missingArgRe = new RegExp(`option '${escapeRegExp(flag)}[^']*' argument missing`, "i");
        const unknownOptRe = /unknown option/i;
        const supported = !res.error && missingArgRe.test(combined) && !unknownOptRe.test(combined);
        return {
          flag,
          supported,
          stderr: combined,
          exitCode: res.exitCode,
        };
      }),
    );

    for (const r of stage2Results) {
      this.stage2HiddenFlags[r.flag] = {
        supported: r.supported,
        detail: r.supported ? "Accepted (missing-argument parse verified)" : r.stderr || "Unsupported",
      };
    }

    const hasFlag = (f: string): boolean => this.stage1Flags.has(f);
    const hasHidden = (f: string): boolean => this.stage2HiddenFlags[f]?.supported === true;

    if (hasFlag(FLAGS.print) && hasFlag(FLAGS.inputFormat) && hasFlag(FLAGS.outputFormat) && hasFlag(FLAGS.model)) {
      this.capabilities.cli_print_stdin = {
        status: "ok",
        detail: "Non-interactive print + stream-json stdin/stdout (including multimodal content[]) supported",
      };
    } else {
      this.capabilities.cli_print_stdin = {
        status: "absent",
        detail: "Missing required print/input-format/output-format/model flags",
      };
    }

    if (hasFlag(FLAGS.includePartialMessages) && hasFlag(FLAGS.verbose)) {
      this.capabilities.stream_partial_sse = {
        status: "ok",
        detail: "Partial streaming deltas + verbose frame output supported",
      };
    } else {
      this.capabilities.stream_partial_sse = {
        status: "absent",
        detail: "Missing partial streaming or verbose flags",
      };
    }

    if (hasFlag(FLAGS.systemPrompt) && hasFlag(FLAGS.systemPromptSnapshot) && hasHidden(FLAGS.systemPromptFile)) {
      this.capabilities.system_prompt_replace = {
        status: "ok",
        detail: "Inline, snapshot-off, and >8KB file system prompt replacement supported",
      };
    } else if (hasFlag(FLAGS.systemPrompt)) {
      this.capabilities.system_prompt_replace = {
        status: "degraded",
        detail: `Inline system prompt available; snapshot=${hasFlag(FLAGS.systemPromptSnapshot)}, file=${hasHidden(FLAGS.systemPromptFile)}`,
      };
      this.warnings.push(this.capabilities.system_prompt_replace.detail);
    } else {
      this.capabilities.system_prompt_replace = {
        status: "absent",
        detail: "System prompt replacement flag absent",
      };
    }

    if (hasFlag(FLAGS.tools) && hasFlag(FLAGS.strictMcpConfig)) {
      this.capabilities.tool_isolation_hard = {
        status: "ok",
        detail: "Hard built-in tool stripping + selective safe web tools + strict MCP config supported",
      };
    } else {
      this.capabilities.tool_isolation_hard = {
        status: "absent",
        detail: "Cannot guarantee zero built-in tool leak",
      };
    }

    if (hasFlag(FLAGS.settingSources) && hasFlag(FLAGS.disableSlashCommands)) {
      this.capabilities.skills_settings_isolation = {
        status: "ok",
        detail: "Setting sources isolation + slash-command/skill disable + policy-skill env guard supported",
      };
    } else {
      this.capabilities.skills_settings_isolation = {
        status: "absent",
        detail: "Missing setting-sources or slash-command isolation flags",
      };
    }

    if (hasFlag(FLAGS.mcpConfig) && hasFlag(FLAGS.strictMcpConfig) && hasHidden(FLAGS.maxTurns)) {
      this.capabilities.mcp_tool_bridge = {
        status: "ok",
        detail: "Strict MCP config (in-memory HTTP & stdio) + max-turns guard supported",
      };
    } else {
      this.capabilities.mcp_tool_bridge = {
        status: "absent",
        detail: `MCP bridge flags incomplete (mcp=${hasFlag(FLAGS.mcpConfig)}, strict=${hasFlag(FLAGS.strictMcpConfig)}, maxTurns=${hasHidden(FLAGS.maxTurns)})`,
      };
    }

    if (this.sessionStatelessMode) {
      this.capabilities.session_continuity = {
        status: "absent",
        detail: "Disabled under K1-FAIL stateless fallback mode",
      };
    } else if (
      hasFlag(FLAGS.sessionId) &&
      hasFlag(FLAGS.resume) &&
      hasFlag(FLAGS.forkSession) &&
      hasHidden(FLAGS.resumeSessionAt)
    ) {
      this.capabilities.session_continuity = {
        status: "ok",
        detail: "Stateful session create, resume, fork, and resume-session-at supported",
      };
    } else if (hasFlag(FLAGS.sessionId) && hasFlag(FLAGS.resume) && hasFlag(FLAGS.forkSession)) {
      this.capabilities.session_continuity = {
        status: "degraded",
        detail: "Create/resume/fork available; resume-session-at absent",
      };
    } else {
      this.capabilities.session_continuity = {
        status: "absent",
        detail: "Session create/resume/fork flags absent",
      };
    }

    if (hasHidden(FLAGS.thinking) && hasHidden(FLAGS.maxThinkingTokens) && hasHidden(FLAGS.thinkingDisplay)) {
      this.capabilities.thinking_control = {
        status: "ok",
        detail: "Thinking mode, budget tokens, and display controls supported",
      };
    } else {
      this.capabilities.thinking_control = {
        status: "absent",
        detail: `Thinking flags incomplete (mode=${hasHidden(FLAGS.thinking)}, tokens=${hasHidden(FLAGS.maxThinkingTokens)}, display=${hasHidden(FLAGS.thinkingDisplay)})`,
      };
    }

    if (hasFlag(FLAGS.effort) && hasFlag(FLAGS.jsonSchema)) {
      this.capabilities.output_config_control = {
        status: "ok",
        detail: "Effort and JSON schema output config flags supported",
      };
    } else if (hasFlag(FLAGS.effort) || hasFlag(FLAGS.jsonSchema)) {
      this.capabilities.output_config_control = {
        status: "degraded",
        detail: `Partial output config support (effort=${hasFlag(FLAGS.effort)}, jsonSchema=${hasFlag(FLAGS.jsonSchema)})`,
      };
    } else {
      this.capabilities.output_config_control = {
        status: "absent",
        detail: "Effort and JSON schema flags absent",
      };
    }

    if (hasHidden(FLAGS.advisor) && hasHidden(FLAGS.taskBudget)) {
      this.capabilities.advisor_and_budget_control = {
        status: "ok",
        detail: "Advisor model, task token budget, fallback model, max-budget-usd, and fast-mode controls supported",
      };
    } else if (hasFlag(FLAGS.fallbackModel) || hasFlag(FLAGS.maxBudgetUsd)) {
      this.capabilities.advisor_and_budget_control = {
        status: "degraded",
        detail: `Partial budget/fallback controls (advisor=${hasHidden(FLAGS.advisor)}, taskBudget=${hasHidden(FLAGS.taskBudget)})`,
      };
    } else {
      this.capabilities.advisor_and_budget_control = {
        status: "absent",
        detail: "Advisor and budget flags absent",
      };
    }

    const authText = `${authHelpRes.stdout}\n${authHelpRes.stderr}`;
    if (
      !authHelpRes.error &&
      authHelpRes.exitCode === 0 &&
      /\blogin\b/.test(authText) &&
      /\blogout\b/.test(authText) &&
      /\bstatus\b/.test(authText)
    ) {
      this.capabilities.auth_cli_control = {
        status: "ok",
        detail: "Isolated auth status/login/logout subcommands supported",
      };
    } else {
      this.capabilities.auth_cli_control = {
        status: "absent",
        detail: "Auth subcommand unavailable",
      };
    }

    this.probedAt = new Date().toISOString();
    this.probeDurationMs = Date.now() - started;
    return this.snapshot();
  }

  public async checkBinaryChanged(): Promise<{
    changed: boolean;
    previousVersion: string | null;
    newVersion: string | null;
    snapshot: ProbeSnapshot;
  }> {
    const previousVersion = this.binaryVersion;
    let currentRealpath: string | null = null;
    let currentMtimeMs: number | null = null;
    try {
      currentRealpath = fs.realpathSync(this.binaryPath);
      currentMtimeMs = fs.statSync(currentRealpath).mtimeMs;
    } catch {
      currentRealpath = null;
      currentMtimeMs = null;
    }

    const changed = currentRealpath !== this.binaryRealpath || currentMtimeMs !== this.binaryMtimeMs;
    if (changed) {
      const snap = await this.probe();
      return {
        changed: true,
        previousVersion,
        newVersion: snap.binaryVersion,
        snapshot: snap,
      };
    }
    return {
      changed: false,
      previousVersion,
      newVersion: this.binaryVersion,
      snapshot: this.snapshot(),
    };
  }

  public recordRuntimeDrift(capability: CapabilityName, status: "degraded" | "absent", reason: string): void {
    const existing = this.capabilities[capability];
    this.capabilities[capability] = {
      status,
      detail: existing ? existing.detail : reason,
      runtimeDrift: reason,
    };
    const msg = `RUNTIME_DRIFT[${capability}]: ${reason}`;
    if (!this.warnings.includes(msg)) {
      this.warnings.push(msg);
    }
  }

  public getCapability(name: CapabilityName): CapabilityEntry {
    return this.capabilities[name];
  }

  public isHealthy(): boolean {
    return (
      this.capabilities.cli_print_stdin.status === "ok" &&
      this.capabilities.first_party_direct_env.status === "ok" &&
      this.capabilities.binary_version_identity.status !== "absent"
    );
  }

  public getMode(): "full" | "reduced" | "unhealthy" {
    if (!this.isHealthy()) {
      return "unhealthy";
    }
    const coreCaps: CapabilityName[] = [
      "stream_partial_sse",
      "system_prompt_replace",
      "tool_isolation_hard",
      "skills_settings_isolation",
      "mcp_tool_bridge",
      "thinking_control",
      "output_config_control",
    ];
    for (const cap of coreCaps) {
      if (this.capabilities[cap].status !== "ok") {
        return "reduced";
      }
    }
    if (this.versionState === "UNKNOWN_VERSION") {
      return "reduced";
    }
    return "full";
  }

  public getVersionWarningHeader(): string | null {
    return this.versionState === "UNKNOWN_VERSION" ? "UNKNOWN_VERSION" : null;
  }

  public snapshot(): ProbeSnapshot {
    const mode = this.getMode();
    const status = mode === "unhealthy" ? "unhealthy" : mode === "reduced" ? "degraded" : "ok";
    const capsCopy = {} as Record<CapabilityName, CapabilityEntry>;
    for (const [k, v] of Object.entries(this.capabilities) as Array<[CapabilityName, CapabilityEntry]>) {
      capsCopy[k] = { ...v };
    }
    return {
      status,
      versionState: this.versionState,
      mode,
      binaryPath: this.binaryPath,
      binaryRealpath: this.binaryRealpath,
      binaryMtimeMs: this.binaryMtimeMs,
      binaryVersion: this.binaryVersion,
      rawVersionOutput: this.rawVersionOutput,
      isolatedConfigDir: this.configDir,
      probedAt: this.probedAt,
      probeDurationMs: this.probeDurationMs,
      warnings: [...this.warnings],
      stage1Flags: [...this.stage1Flags].sort(),
      stage2HiddenFlags: { ...this.stage2HiddenFlags },
      capabilities: capsCopy,
    };
  }
}
