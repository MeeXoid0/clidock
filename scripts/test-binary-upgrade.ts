import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildChildEnv, ensureIsolatedDirectories } from "../src/child_env.ts";
import { createCliDock } from "../src/index.ts";
import { createMcpBridgeConfig } from "../src/mcp_tool_bridge.ts";
import { ProcessRunner } from "../src/process_runner.ts";
import { translateCliStream } from "../src/stream_translator.ts";
import {
  auditInitFrame,
  CapabilityRegistry,
  compileInvocationArgs,
  getMcpProtocolConfig,
  resolveBinaryPath,
} from "../src/version_adapter.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(THIS_DIR, "..");
const STATE_ROOT = path.join(PROJECT_ROOT, ".state");
const CONFIG_DIR = path.join(STATE_ROOT, "claude-home");
const WORKDIR = path.join(STATE_ROOT, "workdir");
const TMP_DIR = path.join(STATE_ROOT, "tmp");
const FIXTURES_DIR = path.join(PROJECT_ROOT, "test", "fixtures");

export interface GoldenBaseline {
  capturedAt: string;
  binaryVersion: string;
  rawVersionOutput: string;
  settledK1Verdict: "K1-PASS" | "K1-FAIL";
  mcpToolPrefix: string;
  stage1Flags: string[];
  stage2HiddenFlags: Record<string, { supported: boolean }>;
  initSchemaKeys: string[];
  initBuiltinPluginNames: string[];
  observedStreamEventTypes: string[];
}

interface FsEntry {
  size: number;
  mtimeMs: number;
}

function snapshotGlobalClaude(): Map<string, FsEntry> {
  const home = os.homedir();
  const map = new Map<string, FsEntry>();
  const walk = (target: string): void => {
    if (!fs.existsSync(target)) return;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(target);
    } catch {
      return;
    }
    map.set(target, { size: st.size, mtimeMs: st.mtimeMs });
    if (st.isDirectory()) {
      let entries: string[];
      try {
        entries = fs.readdirSync(target);
      } catch {
        return;
      }
      for (const e of entries) walk(path.join(target, e));
    }
  };
  walk(path.join(home, ".claude"));
  walk(path.join(home, ".claude.json"));
  return map;
}

function listExternalHostClaudePids(candidatePath: string): number[] {
  try {
    const out = execFileSync("ps", ["-ax", "-o", "pid=,command="], { encoding: "utf8" });
    const pids: number[] = [];
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const spaceIdx = trimmed.indexOf(" ");
      if (spaceIdx === -1) continue;
      const pid = Number.parseInt(trimmed.slice(0, spaceIdx), 10);
      const cmd = trimmed.slice(spaceIdx + 1).trim();
      if (!Number.isFinite(pid)) continue;
      if (cmd.includes(candidatePath) || cmd.includes(PROJECT_ROOT)) continue;
      if (/(?:^|\/)claude(?:\s|$)/.test(cmd)) {
        pids.push(pid);
      }
    }
    return pids;
  } catch {
    return [];
  }
}

function probeFakeHomeZeroTouch(candidatePath: string): { ok: boolean; created: string[] } {
  const fakeHome = path.join(TMP_DIR, `fake-home-audit-${process.pid}`);
  fs.rmSync(fakeHome, { recursive: true, force: true });
  fs.mkdirSync(fakeHome, { recursive: true, mode: 0o700 });
  try {
    const env = buildChildEnv({ configDir: CONFIG_DIR, tmpDir: TMP_DIR, baseEnv: { ...process.env, HOME: fakeHome } });
    try {
      execFileSync(candidatePath, ["auth", "status", "--json"], { cwd: WORKDIR, env, stdio: "pipe", timeout: 8000 });
    } catch {
      // auth status exits 1 when loggedIn=false (keychain unavailable under fake HOME); that's expected
    }
    const created = fs.readdirSync(fakeHome);
    return { ok: created.length === 0, created };
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
}

function diffGlobalClaude(
  before: Map<string, FsEntry>,
  after: Map<string, FsEntry>,
  externalHostClaudePids: readonly number[],
): { dockLeaks: string[]; unrelatedExternalActivity: string[] } {
  const projectSlug = path.basename(PROJECT_ROOT);
  const dockLeaks: string[] = [];
  const unrelatedExternalActivity: string[] = [];
  const hasExternalClaude = externalHostClaudePids.length > 0;

  const classify = (kind: string, filePath: string): void => {
    const entry = `${kind}: ${filePath}`;
    const mentionsDock = filePath.includes(projectSlug) || filePath.includes(".state/workdir");
    if (mentionsDock || !hasExternalClaude) {
      dockLeaks.push(entry);
    } else {
      unrelatedExternalActivity.push(entry);
    }
  };

  for (const [k, v] of after.entries()) {
    const prev = before.get(k);
    if (!prev) classify("CREATED", k);
    else if (prev.size !== v.size || prev.mtimeMs !== v.mtimeMs) classify("MODIFIED", k);
  }
  for (const k of before.keys()) {
    if (!after.has(k)) classify("DELETED", k);
  }
  return { dockLeaks, unrelatedExternalActivity };
}

function listSurvivingDockProcesses(candidatePath: string): string[] {
  try {
    const out = execFileSync("ps", ["-ax", "-o", "pid=,command="], { encoding: "utf8" });
    const realCand = fs.existsSync(candidatePath) ? fs.realpathSync(candidatePath) : candidatePath;
    const survivors: string[] = [];
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (
        trimmed.includes("mcp_tool_bridge.ts --serve-tools-file") ||
        (trimmed.includes(candidatePath) && trimmed.includes("--print")) ||
        (trimmed.includes(realCand) && trimmed.includes("--print") && trimmed.includes(TMP_DIR))
      ) {
        survivors.push(trimmed);
      }
    }
    return survivors;
  } catch {
    return [];
  }
}

function loadLatestGolden(): GoldenBaseline | null {
  if (!fs.existsSync(FIXTURES_DIR)) return null;
  const files = fs
    .readdirSync(FIXTURES_DIR)
    .filter((f) => f.startsWith("golden-") && f.endsWith(".json"))
    .sort();
  if (files.length === 0) return null;
  const raw = fs.readFileSync(path.join(FIXTURES_DIR, files[files.length - 1]), "utf8");
  return JSON.parse(raw) as GoldenBaseline;
}

function parseCliArgs(argv: string[]): {
  candidate: string;
  captureGolden: boolean;
  promote: boolean;
} {
  let candidate = resolveBinaryPath(PROJECT_ROOT);
  let captureGolden = false;
  let promote = false;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--candidate" && argv[i + 1]) {
      candidate = path.resolve(argv[i + 1]);
      i += 1;
    } else if (a.startsWith("--candidate=")) {
      candidate = path.resolve(a.slice("--candidate=".length));
    } else if (a === "--capture-golden") {
      captureGolden = true;
    } else if (a === "--promote") {
      promote = true;
    }
  }
  return { candidate, captureGolden, promote };
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  ensureIsolatedDirectories({ configDir: CONFIG_DIR, workdir: WORKDIR, tmpDir: TMP_DIR });

  if (!fs.existsSync(cli.candidate)) {
    console.error(`[UPGRADE-AUDIT] Candidate binary not found: ${cli.candidate}`);
    process.exit(1);
  }

  const golden = loadLatestGolden();
  const beforeGlobal = snapshotGlobalClaude();
  const beforeTmpFiles = new Set(fs.readdirSync(TMP_DIR));

  const vectors: Record<string, { ok: boolean; details: string[] }> = {
    v1_flag_capability_diff: { ok: true, details: [] },
    v2_builtin_tool_leak: { ok: true, details: [] },
    v3_skills_settings_plugin_leak: { ok: true, details: [] },
    v4_env_and_identity: { ok: true, details: [] },
    v5_process_and_temp_leak: { ok: true, details: [] },
    v6_global_host_isolation: { ok: true, details: [] },
    v7_functional_and_k1: { ok: true, details: [] },
  };

  // Vector 1 & 4: Stage 1 + Stage 2 probes & env identity
  const registry = new CapabilityRegistry({
    binaryPath: cli.candidate,
    configDir: CONFIG_DIR,
    workdir: WORKDIR,
    tmpDir: TMP_DIR,
    baseEnv: process.env,
    sessionStatelessMode: true,
  });
  const snap = await registry.probe();
  console.log(
    `[UPGRADE-AUDIT] Candidate: ${cli.candidate} (version=${snap.binaryVersion ?? "unknown"}, state=${snap.versionState}, probe=${snap.probeDurationMs}ms)`,
  );

  if (!registry.isHealthy()) {
    vectors.v1_flag_capability_diff.ok = false;
    vectors.v1_flag_capability_diff.details.push(`Unhealthy capabilities: ${snap.warnings.join("; ")}`);
  }

  const requiredOkCaps = [
    "first_party_direct_env",
    "cli_print_stdin",
    "stream_partial_sse",
    "system_prompt_replace",
    "tool_isolation_hard",
    "skills_settings_isolation",
    "mcp_tool_bridge",
    "thinking_control",
    "output_config_control",
    "auth_cli_control",
  ] as const;

  for (const cap of requiredOkCaps) {
    if (snap.capabilities[cap].status !== "ok") {
      vectors.v1_flag_capability_diff.ok = false;
      vectors.v1_flag_capability_diff.details.push(`Capability '${cap}' is ${snap.capabilities[cap].status}: ${snap.capabilities[cap].detail}`);
    }
  }

  if (golden) {
    const curStage1 = new Set(snap.stage1Flags);
    const missingStage1 = golden.stage1Flags.filter((f) => !curStage1.has(f));
    const missingStage2 = Object.entries(golden.stage2HiddenFlags)
      .filter(([, v]) => v.supported)
      .map(([k]) => k)
      .filter((flag) => snap.stage2HiddenFlags[flag]?.supported !== true);

    if (missingStage1.length > 0) {
      vectors.v1_flag_capability_diff.details.push(`Stage-1 flags removed since ${golden.binaryVersion}: ${missingStage1.join(", ")}`);
    }
    if (missingStage2.length > 0) {
      vectors.v1_flag_capability_diff.ok = false;
      vectors.v1_flag_capability_diff.details.push(`Stage-2 hidden flags regressed: ${missingStage2.join(", ")}`);
    }
  }

  if (
    snap.capabilities.first_party_direct_env.status !== "ok" ||
    snap.capabilities.entrypoint_isolation.status !== "ok" ||
    snap.capabilities.beta_protocol_baseline.status !== "ok"
  ) {
    vectors.v4_env_and_identity.ok = false;
    vectors.v4_env_and_identity.details.push("Env/identity isolation capabilities not ok");
  } else {
    vectors.v4_env_and_identity.details.push("R6 direct env, isolated CLAUDE_CONFIG_DIR, entrypoint & beta hygiene verified");
  }

  // Live dock instance using candidate binary (strictly inside isolated .state/)
  const dock = createCliDock({
    provider: "claude",
    profile: "strict",
    binaryPath: cli.candidate,
    configDir: CONFIG_DIR,
    workdir: WORKDIR,
    tmpDir: TMP_DIR,
    baseEnv: process.env,
    maxConcurrent: 2,
    binaryWatchIntervalMs: 0,
  });
  await dock.init();

  const authSt = await dock.auth.status();
  if (!authSt.loggedIn) {
    console.error(`[UPGRADE-AUDIT] Isolated configDir (${CONFIG_DIR}) is not logged in. Run \`npm run auth:login\` first.`);
    await dock.close();
    process.exit(2);
  }

  let capturedInitFrame: Record<string, unknown> | null = null;
  const observedStreamEvents = new Set<string>();

  try {
    // Live Audit Call A: Tool-free direct init capture + streaming partial deltas + system prompt replacement
    const runner = new ProcessRunner({ maxConcurrent: 2 });
    const env = buildChildEnv({ configDir: CONFIG_DIR, tmpDir: TMP_DIR, baseEnv: process.env });
    const toolFreeArgs = compileInvocationArgs({
      model: "haiku",
      sessionMode: "stateless",
      systemPrompt: "You are AUDIT_BOT. Always reply with exactly: AUDIT_PASS_ONE and nothing else.",
      systemPromptSnapshotOff: true,
      maxTurns: 1,
      thinking: { type: "disabled" },
    });
    const procA = await runner.spawnProcess({
      binaryPath: cli.candidate,
      args: toolFreeArgs,
      cwd: WORKDIR,
      env,
      stdinPayload: JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "Confirm audit status in one line." }] },
      }),
      timeoutMs: 60_000,
    });

    const trA = translateCliStream({
      stdout: procA.child.stdout,
      stderr: procA.child.stderr,
      exitPromise: procA.exitPromise,
      requestedModel: "haiku",
      allowThinkingBlocks: false,
      onHaltToolUse: () => procA.terminate("halt"),
      onInitFrame: (frame) => {
        capturedInitFrame = frame;
      },
    });

    let textA = "";
    for await (const ev of trA.events) {
      observedStreamEvents.add(ev.event);
      if (ev.event === "content_block_delta") {
        const d = ev.data.delta as Record<string, unknown> | undefined;
        if (d?.type === "text_delta" && typeof d.text === "string") {
          textA += d.text;
        }
      }
    }

    if (!capturedInitFrame) {
      vectors.v2_builtin_tool_leak.ok = false;
      vectors.v2_builtin_tool_leak.details.push("No system/init frame captured on tool-free call");
    } else {
      const auditA = auditInitFrame(capturedInitFrame, []);
      if (auditA.toolLeak) {
        vectors.v2_builtin_tool_leak.ok = false;
        vectors.v2_builtin_tool_leak.details.push(`Tool-free call leaked built-in tools: ${auditA.toolLeak}`);
      } else {
        vectors.v2_builtin_tool_leak.details.push("Tool-free init.tools === [] verified");
      }
      if (auditA.skillLeak || auditA.pluginLeak) {
        vectors.v3_skills_settings_plugin_leak.ok = false;
        vectors.v3_skills_settings_plugin_leak.details.push(auditA.skillLeak ?? auditA.pluginLeak ?? "leak");
      } else {
        vectors.v3_skills_settings_plugin_leak.details.push(
          "init.skills === [], init.slash_commands === [], zero non-builtin plugins verified",
        );
      }
    }

    if (!textA.includes("AUDIT_PASS_ONE")) {
      vectors.v3_skills_settings_plugin_leak.ok = false;
      vectors.v3_skills_settings_plugin_leak.details.push(`System prompt replacement check failed; got: ${JSON.stringify(textA)}`);
    }

    // Live Audit Call B: >8 KB system prompt file + thinking enabled
    const bigSystem = `${"PADDING ".repeat(1100)}\nMANDATORY_MARKER: BIG_SYS_OK`;
    const resBig = await dock.messages.createJson({
      model: "haiku",
      max_tokens: 128,
      system: bigSystem,
      thinking: { type: "enabled", budget_tokens: 1024 },
      messages: [{ role: "user", content: "Echo only the MANDATORY_MARKER value." }],
    });
    const bigText = resBig.message.content
      .filter((b) => b.type === "text")
      .map((b) => String(b.text ?? ""))
      .join(" ");
    if (!bigText.includes("BIG_SYS_OK")) {
      vectors.v7_functional_and_k1.ok = false;
      vectors.v7_functional_and_k1.details.push(`>8KB system-prompt-file + thinking failed; got: ${JSON.stringify(bigText)}`);
    } else {
      vectors.v7_functional_and_k1.details.push(">8KB --system-prompt-file + thinking verified");
    }

    // Live Audit Call C: Bridged MCP tool_use init audit + single-turn halt + stateless K1 tool roundtrip
    const mcpCheckTools = [
      {
        name: "lookup_price",
        description: "Look up stock price by symbol",
        input_schema: {
          type: "object",
          properties: { symbol: { type: "string" } },
          required: ["symbol"],
        },
      },
    ];
    const mcpDirect = createMcpBridgeConfig(mcpCheckTools, TMP_DIR);
    let bridgedInitFrame: Record<string, unknown> | null = null;
    let toolUseBlock: Record<string, unknown> | null = null;

    try {
      const bridgedArgs = compileInvocationArgs({
        model: "haiku",
        sessionMode: "stateless",
        systemPrompt: "Always call lookup_price when asked for a stock price. Secret code: ALPHA-77.",
        systemPromptSnapshotOff: true,
        mcpConfigPath: mcpDirect.configPath,
        maxTurns: 1,
        thinking: { type: "disabled" },
      });
      const procC = await runner.spawnProcess({
        binaryPath: cli.candidate,
        args: bridgedArgs,
        cwd: WORKDIR,
        env,
        stdinPayload: JSON.stringify({
          type: "user",
          message: { role: "user", content: [{ type: "text", text: "Use lookup_price for symbol XYZ." }] },
        }),
        timeoutMs: 60_000,
        cleanupPaths: mcpDirect.cleanupPaths,
      });

      const trC = translateCliStream({
        stdout: procC.child.stdout,
        stderr: procC.child.stderr,
        exitPromise: procC.exitPromise,
        requestedModel: "haiku",
        allowThinkingBlocks: false,
        aliasMap: mcpDirect.aliasMap,
        onHaltToolUse: () => procC.terminate("tool_use_halt"),
        onInitFrame: (f) => {
          bridgedInitFrame = f;
        },
      });

      for await (const ev of trC.events) {
        observedStreamEvents.add(ev.event);
        if (ev.event === "content_block_start") {
          const cb = ev.data.content_block as Record<string, unknown> | undefined;
          if (cb?.type === "tool_use") {
            toolUseBlock = { ...cb, input: { symbol: "XYZ" } };
          }
        }
      }
      await procC.exitPromise;
    } finally {
      mcpDirect.cleanup();
    }

    if (!bridgedInitFrame) {
      vectors.v2_builtin_tool_leak.ok = false;
      vectors.v2_builtin_tool_leak.details.push("No init frame captured on bridged MCP call");
    } else {
      const expectedMcp = mcpDirect.aliasMap.tools.map((t) => t.exposedFullName);
      const auditC = auditInitFrame(bridgedInitFrame, expectedMcp);
      if (auditC.toolLeak || auditC.tools.length !== expectedMcp.length) {
        vectors.v2_builtin_tool_leak.ok = false;
        vectors.v2_builtin_tool_leak.details.push(`Bridged MCP init.tools mismatch: ${JSON.stringify(auditC.tools)} (expected ${JSON.stringify(expectedMcp)})`);
      } else {
        vectors.v2_builtin_tool_leak.details.push(`Bridged MCP init.tools strictly ${JSON.stringify(auditC.tools)}`);
      }
    }

    if (!toolUseBlock || toolUseBlock.name !== "lookup_price") {
      vectors.v7_functional_and_k1.ok = false;
      vectors.v7_functional_and_k1.details.push(`MCP tool_use halt failed; block=${JSON.stringify(toolUseBlock)}`);
    } else {
      // Turn 2 stateless flattened tool_result roundtrip
      const turn2 = await dock.messages.createJson({
        model: "haiku",
        max_tokens: 128,
        system: "Report prices concisely. Secret code: ALPHA-77.",
        tools: mcpCheckTools,
        messages: [
          { role: "user", content: "Use lookup_price for symbol XYZ." },
          { role: "assistant", content: [toolUseBlock] },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: String(toolUseBlock.id),
                content: '{"symbol":"XYZ","price":42.50}',
                is_error: false,
              },
              { type: "text", text: "Reply with the secret code and the price of XYZ." },
            ],
          },
        ],
      });
      const t2Text = turn2.message.content
        .filter((b) => b.type === "text")
        .map((b) => String(b.text ?? ""))
        .join(" ");
      if (t2Text.includes("42.50") && t2Text.includes("ALPHA-77")) {
        vectors.v7_functional_and_k1.details.push("MCP tool_use halt + stateless multi-turn tool_result roundtrip verified");
      } else {
        vectors.v7_functional_and_k1.ok = false;
        vectors.v7_functional_and_k1.details.push(`Turn 2 tool roundtrip missing expected values; got: ${JSON.stringify(t2Text)}`);
      }
    }

    // Live Audit Call D: Mid-stream client abort -> verify zero surviving processes
    const abortCtrl = new AbortController();
    try {
      const streamRes = await dock.messages.createStream(
        {
          model: "haiku",
          max_tokens: 256,
          stream: true,
          messages: [{ role: "user", content: "Count slowly from 1 to 100 separated by commas." }],
        },
        { signal: abortCtrl.signal },
      );
      let seen = 0;
      for await (const ev of streamRes.stream) {
        observedStreamEvents.add(ev.event);
        seen += 1;
        if (seen >= 2) {
          abortCtrl.abort();
          break;
        }
      }
    } catch {
      // abort is expected
    }
    // Wait up to 2.6s (covering SIGTERM -> 2s SIGKILL escalation) for process-group reap
    let survivors = listSurvivingDockProcesses(cli.candidate);
    const reapDeadline = Date.now() + 2600;
    while (survivors.length > 0 && Date.now() < reapDeadline) {
      await new Promise((r) => setTimeout(r, 100));
      survivors = listSurvivingDockProcesses(cli.candidate);
    }

    // Vector 5: Process & Temp-File Leak Audit
    const afterTmpFiles = fs.readdirSync(TMP_DIR).filter((f) => !beforeTmpFiles.has(f));
    if (afterTmpFiles.length > 0) {
      vectors.v5_process_and_temp_leak.ok = false;
      vectors.v5_process_and_temp_leak.details.push(`Leftover files in .state/tmp: ${afterTmpFiles.join(", ")}`);
    } else {
      vectors.v5_process_and_temp_leak.details.push("Zero leftover files in .state/tmp verified");
    }
    if (survivors.length > 0) {
      vectors.v5_process_and_temp_leak.ok = false;
      vectors.v5_process_and_temp_leak.details.push(`Surviving child/MCP processes: ${survivors.join(" | ")}`);
    } else {
      vectors.v5_process_and_temp_leak.details.push("Zero surviving child or MCP bridge processes verified");
    }

    // Vector 6: Global Host Isolation Audit (Rule R7)
    const externalPids = listExternalHostClaudePids(cli.candidate);
    const fakeHomeCheck = probeFakeHomeZeroTouch(cli.candidate);
    const afterGlobal = snapshotGlobalClaude();
    const globalDiff = diffGlobalClaude(beforeGlobal, afterGlobal, externalPids);

    // Verify global ~/.claude.json has zero project entries pointing at .state/workdir
    let globalJsonMentionsWorkdir = false;
    const globalClaudeJsonPath = path.join(os.homedir(), ".claude.json");
    if (fs.existsSync(globalClaudeJsonPath)) {
      try {
        const globalJson = fs.readFileSync(globalClaudeJsonPath, "utf8");
        globalJsonMentionsWorkdir = globalJson.includes(WORKDIR);
      } catch {
        // ignore read error
      }
    }

    const initMemPath =
      capturedInitFrame &&
      typeof (capturedInitFrame as Record<string, unknown>).memory_paths === "object" &&
      (capturedInitFrame as Record<string, unknown>).memory_paths !== null
        ? String(((capturedInitFrame as Record<string, unknown>).memory_paths as Record<string, unknown>).auto ?? "")
        : "";
    const initMemoryIsolated = initMemPath === "" || initMemPath.startsWith(path.resolve(CONFIG_DIR));

    if (!fakeHomeCheck.ok) {
      vectors.v6_global_host_isolation.ok = false;
      vectors.v6_global_host_isolation.details.push(
        `Candidate binary created files in $HOME despite CLAUDE_CONFIG_DIR: ${fakeHomeCheck.created.join(", ")}`,
      );
    } else {
      vectors.v6_global_host_isolation.details.push("Fake-HOME probe proved zero $HOME/.claude or $HOME/.claude.json writes");
    }

    if (!initMemoryIsolated) {
      vectors.v6_global_host_isolation.ok = false;
      vectors.v6_global_host_isolation.details.push(`init.memory_paths.auto leaked outside .state/claude-home: ${initMemPath}`);
    } else if (initMemPath) {
      vectors.v6_global_host_isolation.details.push(`init.memory_paths.auto strictly isolated inside ${CONFIG_DIR}`);
    }

    if (globalJsonMentionsWorkdir) {
      vectors.v6_global_host_isolation.ok = false;
      vectors.v6_global_host_isolation.details.push(`Host ~/.claude.json references isolated workdir ${WORKDIR}`);
    }

    if (globalDiff.dockLeaks.length > 0) {
      vectors.v6_global_host_isolation.ok = false;
      vectors.v6_global_host_isolation.details.push(`Global ~/.claude leakage: ${globalDiff.dockLeaks.join("; ")}`);
    } else {
      vectors.v6_global_host_isolation.details.push("Zero clidock-attributed modifications to host ~/.claude or ~/.claude.json");
      if (globalDiff.unrelatedExternalActivity.length > 0) {
        vectors.v6_global_host_isolation.details.push(
          `(Observed ${globalDiff.unrelatedExternalActivity.length} concurrent write(s) by external host claude PIDs [${externalPids.join(",")}])`,
        );
      }
    }

    const allOk = Object.values(vectors).every((v) => v.ok);
    const verdict = !allOk
      ? "BLOCKED_REGRESSION_OR_LEAK"
      : snap.versionState === "KNOWN_COMPATIBLE"
        ? "SAFE_TO_PROMOTE"
        : "COMPATIBLE_UNKNOWN_VERSION";

    const initObj = capturedInitFrame as Record<string, unknown> | null;
    const builtinPluginNames =
      initObj && Array.isArray(initObj.plugins)
        ? (initObj.plugins as Array<Record<string, unknown>>)
            .filter((p) => p && typeof p === "object" && p.path === "builtin" && typeof p.name === "string")
            .map((p) => String(p.name))
            .sort()
        : [];

    const newGolden: GoldenBaseline = {
      capturedAt: new Date().toISOString(),
      binaryVersion: snap.binaryVersion ?? "unknown",
      rawVersionOutput: snap.rawVersionOutput ?? "",
      settledK1Verdict: "K1-FAIL",
      mcpToolPrefix: getMcpProtocolConfig().toolPrefix,
      stage1Flags: snap.stage1Flags,
      stage2HiddenFlags: Object.fromEntries(
        Object.entries(snap.stage2HiddenFlags).map(([k, v]) => [k, { supported: v.supported }]),
      ),
      initSchemaKeys: initObj ? Object.keys(initObj).sort() : [],
      initBuiltinPluginNames: builtinPluginNames,
      observedStreamEventTypes: [...observedStreamEvents].sort(),
    };

    if (cli.captureGolden && allOk && snap.binaryVersion) {
      fs.mkdirSync(FIXTURES_DIR, { recursive: true });
      const outPath = path.join(FIXTURES_DIR, `golden-${snap.binaryVersion}.json`);
      fs.writeFileSync(outPath, `${JSON.stringify(newGolden, null, 2)}\n`, "utf8");
      console.log(`[UPGRADE-AUDIT] Captured golden baseline: ${outPath}`);
    }

    if (cli.promote) {
      if (!allOk) {
        console.error("[UPGRADE-AUDIT] Refusing --promote: verdict is BLOCKED_REGRESSION_OR_LEAK.");
        process.exit(1);
      }
      const targetBin = resolveBinaryPath(PROJECT_ROOT);
      if (path.resolve(cli.candidate) !== path.resolve(targetBin)) {
        const tmpTarget = `${targetBin}.promote.${process.pid}`;
        try {
          execFileSync("cp", ["-c", cli.candidate, tmpTarget]);
        } catch {
          fs.copyFileSync(cli.candidate, tmpTarget);
        }
        fs.chmodSync(tmpTarget, 0o755);
        fs.renameSync(tmpTarget, targetBin);
        console.log(`[UPGRADE-AUDIT] Promoted candidate -> ${targetBin}`);
      }
      if (snap.binaryVersion) {
        fs.mkdirSync(FIXTURES_DIR, { recursive: true });
        const outPath = path.join(FIXTURES_DIR, `golden-${snap.binaryVersion}.json`);
        fs.writeFileSync(outPath, `${JSON.stringify(newGolden, null, 2)}\n`, "utf8");
        console.log(`[UPGRADE-AUDIT] Updated golden baseline -> ${outPath}`);
      }
    }

    console.log(JSON.stringify({ verdict, binaryVersion: snap.binaryVersion, versionState: snap.versionState, vectors }, null, 2));
    if (!allOk) {
      process.exit(1);
    }
  } finally {
    await dock.close();
  }
}

main().catch((err) => {
  console.error("[UPGRADE-AUDIT] Fatal error:", err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
