import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildChildEnv, HeaderValidationError, validateCustomHeaders } from "../../src/child_env.ts";
import { createCliDock, DockError, type CliDock } from "../../src/index.ts";
import { ProcessRunner } from "../../src/process_runner.ts";
import { translateCliStream } from "../../src/stream_translator.ts";
import {
  auditInitFrame,
  CapabilityRegistry,
  compileInvocationArgs,
  getMcpProtocolConfig,
  getWireProtocolConstants,
  resolveBinaryPath,
} from "../../src/version_adapter.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(THIS_DIR, "../..");
const STATE_ROOT = path.join(PROJECT_ROOT, ".state");
const CONFIG_DIR = path.join(STATE_ROOT, "claude-home");
const WORKDIR = path.join(STATE_ROOT, "workdir");
const TMP_DIR = path.join(STATE_ROOT, "tmp");
const BINARY_PATH = resolveBinaryPath(PROJECT_ROOT, process.env.CLIDOCK_CLAUDE_BIN ?? process.env.CLIDOCK_BINARY_PATH);
const FIXTURES_DIR = path.join(PROJECT_ROOT, "test", "fixtures");

interface GoldenBaseline {
  binaryVersion: string;
  settledK1Verdict: string;
  mcpToolPrefix: string;
  stage1Flags: string[];
  stage2HiddenFlags: Record<string, { supported: boolean }>;
  initSchemaKeys: string[];
  initBuiltinPluginNames: string[];
  observedStreamEventTypes: string[];
}

function snapshotGlobalClaude(): Map<string, { size: number; mtimeMs: number }> {
  const home = os.homedir();
  const map = new Map<string, { size: number; mtimeMs: number }>();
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
      for (const e of fs.readdirSync(target)) walk(path.join(target, e));
    }
  };
  walk(path.join(home, ".claude"));
  walk(path.join(home, ".claude.json"));
  return map;
}

function hasExternalHostClaudeProcesses(): boolean {
  try {
    const out = execFileSync("ps", ["-ax", "-o", "command="], { encoding: "utf8" });
    for (const line of out.split(/\r?\n/)) {
      const cmd = line.trim();
      if (!cmd || cmd.includes(PROJECT_ROOT)) continue;
      if (/(?:^|\/)claude(?:\s|$)/.test(cmd)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function findGlobalLeaks(
  beforeSnap: Map<string, { size: number; mtimeMs: number }>,
  afterSnap: Map<string, { size: number; mtimeMs: number }>,
): string[] {
  const projectSlug = path.basename(PROJECT_ROOT);
  const externalRunning = hasExternalHostClaudeProcesses();
  const leaks: string[] = [];
  for (const [k, v] of afterSnap.entries()) {
    const prev = beforeSnap.get(k);
    if (!prev || prev.size !== v.size || prev.mtimeMs !== v.mtimeMs) {
      const mentionsDock = k.includes(projectSlug) || k.includes(".state/workdir");
      if (!mentionsDock && externalRunning) continue;
      leaks.push(k);
    }
  }
  return leaks;
}

describe("Tier 2 Live Conformance Suite (15 capability tests on pinned claude binary)", () => {
  let dock: CliDock;
  let sharedInitFrame: Record<string, unknown> | null = null;
  let sharedStreamEvents: Set<string> = new Set();
  let globalBefore: Map<string, { size: number; mtimeMs: number }>;

  before(async () => {
    globalBefore = snapshotGlobalClaude();

    dock = createCliDock({
      provider: "claude",
      profile: "strict",
      projectRoot: PROJECT_ROOT,
      binaryPath: BINARY_PATH,
      configDir: CONFIG_DIR,
      workdir: WORKDIR,
      tmpDir: TMP_DIR,
      baseEnv: process.env,
      maxConcurrent: 2,
      binaryWatchIntervalMs: 0,
    });
    await dock.init();

    const auth = await dock.auth.status();
    assert.equal(
      auth.loggedIn,
      true,
      `Isolated configDir (${CONFIG_DIR}) must be logged in for Tier 2 conformance. Run \`npm run auth:login\`.`,
    );

    // One shared tool-free live haiku probe to capture live init frame & stream_event types (Rule R8 quota politeness)
    const runner = new ProcessRunner({ maxConcurrent: 2 });
    const env = buildChildEnv({ configDir: CONFIG_DIR, tmpDir: TMP_DIR, baseEnv: process.env });
    const proc = await runner.spawnProcess({
      binaryPath: BINARY_PATH,
      args: compileInvocationArgs({
        model: "haiku",
        sessionMode: "stateless",
        systemPrompt: "Reply concisely.",
        systemPromptSnapshotOff: true,
        maxTurns: 1,
        thinking: { type: "disabled" },
      }),
      cwd: WORKDIR,
      env,
      stdinPayload: JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "Reply with: INIT_OK" }] },
      }),
      timeoutMs: 60_000,
    });

    const tr = translateCliStream({
      stdout: proc.child.stdout,
      stderr: proc.child.stderr,
      exitPromise: proc.exitPromise,
      requestedModel: "haiku",
      allowThinkingBlocks: false,
      onHaltToolUse: () => proc.terminate("halt"),
      onInitFrame: (f) => {
        sharedInitFrame = f;
      },
    });
    for await (const ev of tr.events) {
      sharedStreamEvents.add(ev.event);
    }
    await proc.exitPromise;
  });

  after(async () => {
    await dock.close();
  });

  it("1. test_version_identity_warn_on_unknown", async () => {
    const health = dock.health() as import("../../src/index.ts").HealthPayload;
    assert.equal(health.version_state, "KNOWN_COMPATIBLE");
    assert.ok(
      health.binary_version !== null && getWireProtocolConstants().knownVersions.includes(health.binary_version),
      `Expected known Claude version, got ${String(health.binary_version)}`,
    );
    assert.equal(health.capabilities.binary_version_identity.status, "ok");

    // Verify UNKNOWN_VERSION warns & stays healthy without crashing
    const tmp = fs.mkdtempSync(path.join(TMP_DIR, "unk-ver-"));
    try {
      const wrapper = path.join(tmp, "claude-unknown");
      fs.writeFileSync(
        wrapper,
        `#!/usr/bin/env bash\nif [[ "$1" == "--version" ]]; then echo "9.9.9 (Claude Code)"; exit 0; fi\nexec "${BINARY_PATH}" "$@"\n`,
        { mode: 0o755 },
      );
      const reg = new CapabilityRegistry({
        binaryPath: wrapper,
        configDir: CONFIG_DIR,
        workdir: WORKDIR,
        tmpDir: TMP_DIR,
        baseEnv: process.env,
        sessionStatelessMode: true,
      });
      const snap = await reg.probe();
      assert.equal(snap.versionState, "UNKNOWN_VERSION");
      assert.equal(snap.capabilities.binary_version_identity.status, "degraded");
      assert.equal(reg.isHealthy(), true);
      assert.equal(reg.getVersionWarningHeader(), "UNKNOWN_VERSION");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("2. test_r6_r7_direct_and_isolated_env", async () => {
    const health = dock.health() as import("../../src/index.ts").HealthPayload;
    assert.equal(health.capabilities.first_party_direct_env.status, "ok");
    assert.equal(health.isolated_config_dir, path.resolve(CONFIG_DIR));

    const auth = await dock.auth.status();
    assert.equal(auth.loggedIn, true);
    assert.equal(auth.configDirectory, path.resolve(CONFIG_DIR));

    const env = buildChildEnv({
      configDir: CONFIG_DIR,
      tmpDir: TMP_DIR,
      baseEnv: { ...process.env, ANTHROPIC_BASE_URL: "http://127.0.0.1:4141" },
    });
    assert.equal(env.ANTHROPIC_BASE_URL, undefined);
    assert.equal(env.CLAUDE_CONFIG_DIR, path.resolve(CONFIG_DIR));
    assert.equal(env.DISABLE_AUTOUPDATER, "1");
  });

  it("3. test_print_stdin_stream_json (>16 KB stdin)", async () => {
    const filler = "alpha beta gamma delta epsilon zeta eta theta ".repeat(400); // > 18 KB
    assert.ok(Buffer.byteLength(filler, "utf8") > 16_384);
    const res = await dock.messages.createJson({
      model: "haiku",
      max_tokens: 64,
      system: "You are a concise echo assistant.",
      messages: [{ role: "user", content: `${filler}\nThe secret code word at the end of this message is: STDIN_16K_PASS\nRepeat that exact code word (STDIN_16K_PASS) verbatim.` }],
    });
    const text = res.message.content
      .filter((b) => b.type === "text")
      .map((b) => String(b.text ?? ""))
      .join(" ");
    assert.match(text, /STDIN_16K_PASS/);
  });

  it("4. test_stream_partial_deltas (>=2 content_block_delta)", async () => {
    const streamRes = await dock.messages.createStream({
      model: "haiku",
      max_tokens: 128,
      stream: true,
      system: "Write clearly.",
      messages: [{ role: "user", content: "Write a two-sentence summary of why loops terminate." }],
    });
    let deltaCount = 0;
    let sawStart = false;
    let sawStop = false;
    for await (const ev of streamRes.stream) {
      if (ev.event === "message_start") sawStart = true;
      if (ev.event === "content_block_delta") deltaCount += 1;
      if (ev.event === "message_stop") sawStop = true;
    }
    assert.equal(sawStart, true);
    assert.equal(sawStop, true);
    assert.ok(deltaCount >= 2, `Expected >=2 content_block_delta events, got ${deltaCount}`);
  });

  it("5. test_system_prompt_replace_inline_and_file (<8 KB & >8 KB + .state/tmp unlink)", async () => {
    const inlineRes = await dock.messages.createJson({
      model: "haiku",
      max_tokens: 64,
      system: "You are PIRATE_HARNESS. Always include token INLINE_SYS_OK in your reply.",
      messages: [{ role: "user", content: "Greet me in 3 words." }],
    });
    const inlineText = inlineRes.message.content.map((b) => String(b.text ?? "")).join(" ");
    assert.match(inlineText, /INLINE_SYS_OK/);

    const bigSystem = `${"CONTEXT_BLOCK ".repeat(700)}\nALWAYS INCLUDE TOKEN: FILE_SYS_9KB_OK`;
    assert.ok(Buffer.byteLength(bigSystem, "utf8") > 8192);
    const fileRes = await dock.messages.createJson({
      model: "haiku",
      max_tokens: 64,
      system: bigSystem,
      messages: [{ role: "user", content: "Output the required token only." }],
    });
    const fileText = fileRes.message.content.map((b) => String(b.text ?? "")).join(" ");
    assert.match(fileText, /FILE_SYS_9KB_OK/);

    const leftoverSysFiles = fs.readdirSync(TMP_DIR).filter((f) => f.startsWith("sysprompt-"));
    assert.deepEqual(leftoverSysFiles, [], "Expected >8KB system prompt temp file to be unlinked after completion");
  });

  it("6. test_tool_isolation_zero_builtins (init.tools === [])", () => {
    assert.ok(sharedInitFrame, "Shared init frame must be captured");
    const audit = auditInitFrame(sharedInitFrame, []);
    assert.deepEqual(audit.tools, []);
    assert.equal(audit.toolLeak, null);
  });

  it("7. test_skills_settings_zero_leak (skills === [], slash_commands === [], zero non-builtin plugins)", () => {
    assert.ok(sharedInitFrame, "Shared init frame must be captured");
    const audit = auditInitFrame(sharedInitFrame, []);
    assert.deepEqual(audit.skills, []);
    assert.deepEqual(audit.slashCommands, []);
    assert.deepEqual(audit.nonBuiltinPlugins, []);
    assert.equal(audit.skillLeak, null);
    assert.equal(audit.pluginLeak, null);
  });

  it("8. test_mcp_tool_bridge_single_turn_halt (60-char tool alias + orphan process check)", async () => {
    const longToolName = "super_long_conformance_price_lookup_tool_for_clidock_v1_test";
    assert.equal(longToolName.length, 60);

    const res = await dock.messages.createJson({
      model: "haiku",
      max_tokens: 128,
      system: "Always call the provided tool when asked to check a price.",
      tools: [
        {
          name: longToolName,
          description: "Look up the stock price of a ticker symbol.",
          input_schema: {
            type: "object",
            properties: { symbol: { type: "string" } },
            required: ["symbol"],
          },
        },
      ],
      messages: [{ role: "user", content: "Check the stock price for ticker ACME." }],
    });

    assert.equal(res.message.stop_reason, "tool_use");
    const toolBlock = res.message.content.find((b) => b.type === "tool_use");
    assert.ok(toolBlock, "Expected native tool_use block");
    assert.equal(toolBlock.name, longToolName);

    // Wait briefly for -pid SIGTERM to reap bridge & child
    await new Promise((r) => setTimeout(r, 250));
    const leftoverMcp = fs.readdirSync(TMP_DIR).filter((f) => f.startsWith("mcp-"));
    assert.deepEqual(leftoverMcp, [], "Expected ephemeral MCP config/spec files to be cleaned up");

    const psOut = execFileSync("ps", ["-ax", "-o", "pid=,command="], { encoding: "utf8" });
    const orphanMcp = psOut.split(/\r?\n/).filter((l) => l.includes("mcp_tool_bridge.ts --serve-tools-file"));
    assert.deepEqual(orphanMcp, [], `Found surviving orphan MCP bridge process: ${orphanMcp.join("; ")}`);
  });

  it("9b. test_k1_fail_stateless_flatten_tool_roundtrip", async () => {
    const tools = [
      {
        name: "lookup_price",
        description: "Look up stock price for a ticker symbol.",
        input_schema: {
          type: "object",
          properties: { symbol: { type: "string" } },
          required: ["symbol"],
        },
      },
    ];

    const turn1 = await dock.messages.createJson({
      model: "haiku",
      max_tokens: 128,
      system: "Always call lookup_price when asked for a price. Reference ID: ALPHA-77.",
      tools,
      messages: [{ role: "user", content: "Use lookup_price for symbol XYZ." }],
    });

    assert.equal(turn1.message.stop_reason, "tool_use");
    const call = turn1.message.content.find((b) => b.type === "tool_use");
    assert.ok(call && typeof call.id === "string");
    assert.equal(call.name, "lookup_price");

    const turn2 = await dock.messages.createJson({
      model: "haiku",
      max_tokens: 128,
      system: "Reference ID: ALPHA-77. Always echo the Reference ID verbatim when asked.",
      tools,
      messages: [
        { role: "user", content: "Use lookup_price for symbol XYZ." },
        { role: "assistant", content: [call] },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: call.id,
              content: '{"symbol":"XYZ","price":42.50}',
              is_error: false,
            },
            { type: "text", text: "State the Reference ID and the price of XYZ." },
          ],
        },
      ],
    });

    const text = turn2.message.content
      .filter((b) => b.type === "text")
      .map((b) => String(b.text ?? ""))
      .join(" ");
    assert.match(text, /ALPHA-77/);
    assert.match(text, /42\.50/);
  });

  it("10. test_header_validation_guard", async () => {
    assert.throws(() => validateCustomHeaders({ "X-Claude-Code-Session-Id": "evil" }), HeaderValidationError);
    assert.throws(() => validateCustomHeaders({ "User-Agent": "evil" }), HeaderValidationError);
    assert.throws(() => validateCustomHeaders({ "X-Bad": "a\r\nb" }), HeaderValidationError);

    await assert.rejects(
      () =>
        dock.messages.createJson(
          { model: "haiku", max_tokens: 32, messages: [{ role: "user", content: "hi" }] },
          { customHeaders: { "X-Claude-Code-Session-Id": "forged" } },
        ),
      (err: unknown) => err instanceof DockError && err.statusCode === 400,
    );
  });

  it("11. test_entrypoint_isolation", () => {
    const health = dock.health() as import("../../src/index.ts").HealthPayload;
    assert.equal(health.capabilities.entrypoint_isolation.status, "ok");
    const env = buildChildEnv({
      configDir: CONFIG_DIR,
      tmpDir: TMP_DIR,
      baseEnv: { ...process.env, CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_AGENT_SDK_VERSION: "9.9.9" },
    });
    assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined);
    assert.equal(env.CLAUDE_AGENT_SDK_VERSION, undefined);
  });

  it("12. test_beta_protocol_baseline", () => {
    const health = dock.health() as import("../../src/index.ts").HealthPayload;
    assert.equal(health.capabilities.beta_protocol_baseline.status, "ok");
    const env = buildChildEnv({
      configDir: CONFIG_DIR,
      tmpDir: TMP_DIR,
      baseEnv: {
        ...process.env,
        CLAUDE_CODE_SIMULATE_PROXY_USAGE: "1",
        CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
      },
    });
    assert.equal(env.CLAUDE_CODE_SIMULATE_PROXY_USAGE, undefined);
    assert.equal(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS, undefined);
  });

  it("13. test_thinking_and_param_dispositions", async () => {
    // Strict mode rejects temperature
    await assert.rejects(
      () =>
        dock.messages.createJson({
          model: "haiku",
          max_tokens: 64,
          temperature: 0.4,
          messages: [{ role: "user", content: "hi" }],
        }),
      (err: unknown) => err instanceof DockError && err.statusCode === 400,
    );

    // Per-request compat opt-in succeeds + discloses ignored params + enforces thinking
    const res = await dock.messages.createJson(
      {
        model: "haiku",
        max_tokens: 128,
        temperature: 0.4,
        thinking: { type: "enabled", budget_tokens: 1024 },
        messages: [{ role: "user", content: "What is 17 * 3? Reply with just the number." }],
      },
      { allowIgnoredParamsHeader: true },
    );
    assert.equal(res.headers["X-Layer-Ignored-Params"], "max_tokens,temperature");
    const text = res.message.content
      .filter((b) => b.type === "text")
      .map((b) => String(b.text ?? ""))
      .join(" ");
    assert.match(text, /51/);
  });

  it("14. test_wiggly_dove_absent_non_blocking", () => {
    const health = dock.health() as import("../../src/index.ts").HealthPayload;
    assert.equal(health.capabilities.wiggly_dove_optional.status, "absent");
    assert.equal(health.status, "ok");
    assert.equal(health.mode, "full");
  });

  it("15. test_upgrade_diff_golden", async () => {
    const snap = await dock.refreshProbes();
    const versionSpecificGolden = path.join(FIXTURES_DIR, `golden-${snap.binaryVersion}.json`);
    const fallbackGolden = path.join(FIXTURES_DIR, "golden-2.1.327.json");
    const goldenPath = fs.existsSync(versionSpecificGolden) ? versionSpecificGolden : fallbackGolden;
    assert.ok(fs.existsSync(goldenPath), `Golden fixture missing at ${goldenPath}`);
    const golden = JSON.parse(fs.readFileSync(goldenPath, "utf8")) as GoldenBaseline;

    assert.equal(snap.binaryVersion, golden.binaryVersion);
    assert.equal(golden.settledK1Verdict, "K1-FAIL");
    assert.equal(getMcpProtocolConfig().toolPrefix, golden.mcpToolPrefix);

    const curStage1 = new Set(snap.stage1Flags);
    for (const flag of golden.stage1Flags) {
      assert.ok(curStage1.has(flag), `Missing Stage-1 flag from golden baseline: ${flag}`);
    }
    for (const [flag, info] of Object.entries(golden.stage2HiddenFlags)) {
      if (info.supported) {
        assert.equal(snap.stage2HiddenFlags[flag]?.supported, true, `Regressed Stage-2 hidden flag: ${flag}`);
      }
    }

    assert.ok(sharedInitFrame, "Live init frame must exist");
    for (const evType of ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]) {
      assert.ok(sharedStreamEvents.has(evType), `Missing stream_event type: ${evType}`);
    }

    const globalAfter = snapshotGlobalClaude();
    const leaks = findGlobalLeaks(globalBefore, globalAfter);
    assert.deepEqual(leaks, [], `Global ~/.claude files touched by clidock: ${leaks.join(", ")}`);
  });
});
