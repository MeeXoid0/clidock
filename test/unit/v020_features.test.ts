import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  computeLoginExpiryInfo,
  decodeJwtExpIso,
  hasExpiredQuotaCooldown,
} from "../../src/core/auth_expiry.ts";
import {
  buildFetchBinariesCliArgs,
  extractPositionalPort,
  formatPortInUseGuidance,
  isPortInUseError,
  parsePortNumber,
  resolveMultiDockPorts,
} from "../../src/core/cli_ports.ts";
import { loadConfigFile, writeStarterConfigFile } from "../../src/core/config_file.ts";
import {
  buildLaunchdPlist,
  buildSystemdServiceUnit,
  buildWindowsDaemonLauncherCmd,
} from "../../src/core/daemon.ts";
import { renderDoctorReport, runDoctorDiagnostics } from "../../src/core/doctor.ts";
import {
  isProviderQuotaExhausted,
  parseFailoverChains,
  ProviderCircuitBreaker,
  resolveFallbackTargets,
} from "../../src/core/failover.ts";
import {
  buildAliasModelDefinitions,
  parseModelAliasesEnv,
  resolveModelAlias,
} from "../../src/core/model_aliases.ts";
import {
  childSpawnDefaults,
  defaultSystemPath,
  exeName,
  resolveSpawnCommand,
} from "../../src/core/platform.ts";
import { hasConfiguredProxy, mergeNoProxyValue } from "../../src/core/proxy_env.ts";
import { normalizeToolInputSchema } from "../../src/core/schema_normalizer.ts";
import { WarmSessionPool } from "../../src/core/warm_session_pool.ts";
import { createCliDock, createMultiDock, resolveModelRoute } from "../../src/index.ts";
import { buildToolAliasMap } from "../../src/mcp_tool_bridge.ts";
import { parseRetryAfterSecondsFromText } from "../../src/stream_translator.ts";
import { createPalette, renderUsageReport } from "../../src/tui/usage_renderer.ts";

function makePersistentWarmClaudeFakeBin(
  rootDir: string,
  opts: { mode?: "ok" | "rate_limit"; delayMs?: number } = {},
): string {
  const binPath = path.join(rootDir, `fake-warm-claude-${Math.random().toString(36).slice(2, 8)}`);
  const mode = opts.mode ?? "ok";
  const delayMs = opts.delayMs ?? 0;

  const script = `#!/usr/bin/env node
const readline = require("node:readline");
const args = process.argv.slice(2);
const MODE = ${JSON.stringify(mode)};
const DELAY_MS = ${JSON.stringify(delayMs)};

if (args.includes("--version")) {
  process.stdout.write("2.1.332 (Claude Code)\\n");
  process.exit(0);
}
if (args[0] === "auth") {
  if (args[1] === "--help") {
    process.stdout.write("Commands:\\n  login\\n  logout\\n  status\\n");
    process.exit(0);
  }
  if (args[1] === "status") {
    process.stdout.write(JSON.stringify({
      loggedIn: true,
      authMethod: "claude.ai",
      apiProvider: "firstParty",
      configDirectory: process.env.CLAUDE_CONFIG_DIR || "",
      loginExpiresAt: new Date(Date.now() + 3 * 86400_000 + 3600_000).toISOString()
    }) + "\\n");
    process.exit(0);
  }
}
if (args.includes("--help")) {
  process.stdout.write([
    "Options:",
    "  --print",
    "  --input-format <format>",
    "  --output-format <format>",
    "  --include-partial-messages",
    "  --verbose",
    "  --model <model>",
    "  --fallback-model <model>",
    "  --max-budget-usd <amount>",
    "  --session-id <uuid>",
    "  --resume [value]",
    "  --fork-session",
    "  --no-session-persistence",
    "  --system-prompt <prompt>",
    "  --system-prompt-snapshot <on|off>",
    "  --tools <tools...>",
    "  --allowed-tools <tools...>",
    "  --strict-mcp-config",
    "  --mcp-config <configs...>",
    "  --setting-sources <sources>",
    "  --settings <file-or-json>",
    "  --disable-slash-commands",
    "  --effort <level>",
    "  --json-schema <schema>"
  ].join("\\n") + "\\n");
  process.exit(0);
}
if (args.length === 1 && args[0].startsWith("--")) {
  process.stderr.write("error: option '" + args[0] + " <val>' argument missing\\n");
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let turn = 0;

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed = {};
  try { parsed = JSON.parse(trimmed); } catch {}
  if (parsed.type === "control_request") {
    process.stdout.write(JSON.stringify({
      type: "control_response",
      response: { subtype: "success", request_id: parsed.request_id, response: {} }
    }) + "\\n");
    return;
  }

  turn += 1;
  const curTurn = turn;
  const modelIdx = args.indexOf("--model");
  const model = modelIdx !== -1 ? args[modelIdx + 1] : "claude-opus-5-5";
  const blocks = parsed?.message?.content || [];
  const promptText = blocks.map((b) => b.text || "").join(" ");

  const reply = "pid=" + process.pid + " turn=" + curTurn + " echo=" + promptText;
  const msgId = "msg_warm_" + curTurn;

  if (MODE === "rate_limit") {
    process.stdout.write(JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      result: "Rate limit exceeded. Resets in 2h 15m",
      errors: ["Rate limit exceeded. Resets in 2h 15m"]
    }) + "\\n");
    return;
  }

  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", tools: [], skills: [], slash_commands: [], plugins: [] }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "stream_event",
    event: {
      type: "message_start",
      message: { id: msgId, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } }
    }
  }) + "\\n");

  setTimeout(() => {
    process.stdout.write(JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply } }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_stop", index: 0 }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "stream_event",
      event: {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { input_tokens: 10, output_tokens: 12, cache_read_input_tokens: curTurn > 1 ? 80 : 0 }
      }
    }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "stream_event", event: { type: "message_stop" } }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: reply,
      usage: { input_tokens: 10, output_tokens: 12, cache_read_input_tokens: curTurn > 1 ? 80 : 0 }
    }) + "\\n");
  }, DELAY_MS);
});
`;
  fs.writeFileSync(binPath, script, { mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(binPath, 0o700);
  return binPath;
}

function makeFakeCodexFallbackBin(rootDir: string): string {
  const binPath = path.join(rootDir, `fake-codex-fb-${Math.random().toString(36).slice(2, 8)}`);
  const script = `#!/usr/bin/env node
const readline = require("node:readline");
const args = process.argv.slice(2);

if (args.includes("--version")) {
  process.stdout.write("codex-cli 0.172.0\\n");
  process.exit(0);
}
if (args[0] === "login" && args.includes("--help")) {
  process.stdout.write("Options:\\n  --device-auth\\n  --with-api-key\\n");
  process.exit(0);
}
if (args.includes("--help")) {
  process.stdout.write("Options:\\n  --enable\\n  --disable\\n  --strict-config\\n");
  process.exit(0);
}
if (args[0] === "app-server" && args.includes("--print-startup-config")) {
  process.stdout.write(JSON.stringify({ appServerVersion: "0.172.0" }) + "\\n");
  process.exit(0);
}
if (args[0] === "app-server") {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    const { id, method, params } = msg;
    if (method === "initialize") { send({ id, result: { userAgent: "fake-codex/0.172.0" } }); return; }
    if (method === "initialized") return;
    if (method === "model/list") {
      send({ id, result: { data: [{ id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" }] } });
      return;
    }
    if (method === "account/read") {
      send({ id, result: { account: { type: "chatgpt", email: "dev@example.com", planType: "pro" } } });
      return;
    }
    if (method === "account/rateLimits/read") {
      send({ id, result: { ordinaryUsageAllowed: true, rateLimits: { planType: "pro", primary: { usedPercent: 10, resetsAt: 1899999999 } } } });
      return;
    }
    if (method === "thread/start") {
      send({ id, result: { thread: { id: "thr_fb_" + Date.now() } } });
      return;
    }
    if (method === "thread/unsubscribe" || method === "turn/interrupt") {
      send({ id, result: {} });
      return;
    }
    if (method === "turn/start") {
      const tid = params.threadId;
      send({ id, result: { turn: { id: "turn_fb_1" } } });
      setTimeout(() => {
        send({ method: "item/agentMessage/delta", params: { threadId: tid, delta: "codex-fallback-reply" } });
        send({ method: "turn/completed", params: { threadId: tid, turn: { id: "turn_fb_1", status: "completed" } } });
      }, 10);
      return;
    }
    send({ id, result: {} });
  });
}
`;
  fs.writeFileSync(binPath, script, { mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(binPath, 0o700);
  return binPath;
}

describe("v0.2.0 Core Fixes, Optimizations, Failover, Warm Pool, Config, Daemon & Windows Helpers", () => {
  it("normalizes recursive $ref/$defs, nullable unions, and draft metadata safely in tool JSON schemas", () => {
    const raw = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "https://example.com/node.json",
      $defs: {
        TreeNode: {
          type: "object",
          properties: {
            label: { anyOf: [{ type: "string" }, { type: "null" }], description: "Node title" },
            kind: { const: "leaf" },
            next: { $ref: "#/$defs/TreeNode", description: "Self-recursive link" },
          },
        },
      },
      type: "object",
      properties: {
        root: { $ref: "#/$defs/TreeNode" },
        tag: { type: ["string", "null"] },
      },
    };

    const res = normalizeToolInputSchema(raw);
    assert.equal(res.modified, true);
    assert.equal("$schema" in res.schema, false);
    assert.equal("$defs" in res.schema, false);
    assert.ok(res.notes.includes("inlined_local_ref"));
    assert.ok(res.notes.includes("flattened_recursive_cycle"));
    assert.ok(res.notes.includes("simplified_nullable_anyOf"));
    assert.ok(res.notes.includes("simplified_nullable_type_array"));
    assert.ok(res.notes.includes("converted_const_to_enum"));

    const props = res.schema.properties as Record<string, Record<string, unknown>>;
    assert.equal(props.tag.type, "string");
    const rootProps = (props.root.properties as Record<string, Record<string, unknown>>);
    assert.equal(rootProps.label.type, "string");
    assert.deepEqual(rootProps.kind.enum, ["leaf"]);
    assert.equal(rootProps.next.type, "object");

    // Also verify buildToolAliasMap runs schema normalization automatically
    const aliasMap = buildToolAliasMap([{ name: "inspect_tree", input_schema: raw }]);
    assert.equal("$defs" in aliasMap.tools[0].inputSchema, false);
  });

  it("supports WarmSessionPool agentic tool_result delta matching with structured assistant tool_use blocks", () => {
    const pool = new WarmSessionPool<{ sid: string }>({ maxEntries: 4, ttlMs: 60_000 });
    let disposed = false;

    const turn1Msgs = [{ role: "user" as const, blocks: [{ type: "text", text: "Read package.json" }] }];
    pool.checkin({
      id: "sess_1",
      configHash: "cfg_a",
      requestMessages: turn1Msgs,
      assistantBlocks: [
        { type: "text", text: "Checking package.json..." },
        { type: "tool_use", id: "call_42", name: "read_file", input: { path: "package.json" } },
      ],
      payload: { sid: "sess_1" },
      onDispose: () => {
        disposed = true;
      },
    });

    const turn2Incoming = [
      ...turn1Msgs,
      {
        role: "assistant" as const,
        blocks: [
          { type: "text", text: "Checking package.json..." },
          { type: "tool_use", id: "call_42", name: "read_file", input: { path: "package.json" } },
        ],
      },
      {
        role: "user" as const,
        blocks: [{ type: "tool_result", tool_use_id: "call_42", content: '{"version":"0.2.0"}' }],
      },
    ];

    // Strict mode (allowToolResultDelta: false) must miss
    const miss = pool.checkoutMatchingPrefix({
      configHash: "cfg_a",
      incomingMessages: turn2Incoming,
      allowToolResultDelta: false,
    });
    assert.equal(miss, null);

    // Agentic tool-result mode must HIT and return ONLY the tool_result delta
    const hit = pool.checkoutMatchingPrefix({
      configHash: "cfg_a",
      incomingMessages: turn2Incoming,
      allowToolResultDelta: true,
    });
    assert.ok(hit !== null);
    assert.equal(hit!.entry.payload.sid, "sess_1");
    assert.equal(hit!.hasToolResultDelta, true);
    assert.equal(hit!.deltaMessages.length, 1);
    assert.equal(disposed, false);
  });

  it("merges uppercase NO_PROXY and lowercase no_proxy without losing user entries and preserves loopback", () => {
    const merged = mergeNoProxyValue(undefined, "corp.internal,10.0.0.0/8");
    assert.equal(merged, "corp.internal,10.0.0.0/8,127.0.0.1,localhost,::1");
    assert.equal(mergeNoProxyValue("LOCALHOST,my.lan", "my.lan,127.0.0.1"), "LOCALHOST,my.lan,127.0.0.1,::1");
    assert.equal(hasConfiguredProxy({ https_proxy: "http://127.0.0.1:7890" }), true);
    assert.equal(hasConfiguredProxy({ PATH: "/usr/bin" }), false);
  });

  it("computes login expiry warnings, decodes JWT exp, detects elapsed cooldowns, and parses textual Retry-After", () => {
    const futureExp = Math.floor(Date.now() / 1000) + 3 * 86400 + 600;
    const payloadB64 = Buffer.from(JSON.stringify({ sub: "u1", exp: futureExp })).toString("base64url");
    const fakeJwt = `eyJhbGciOiJub25lIn0.${payloadB64}.sig`;
    const expIso = decodeJwtExpIso(fakeJwt);
    assert.ok(expIso !== null);

    const expInfo = computeLoginExpiryInfo(expIso, 7);
    assert.ok(expInfo !== null);
    assert.equal(expInfo!.expiringSoon, true);
    assert.equal(expInfo!.expired, false);
    assert.match(expInfo!.warningText ?? "", /expires in 3d/);

    const expiredInfo = computeLoginExpiryInfo(new Date(Date.now() - 10_000).toISOString());
    assert.equal(expiredInfo?.expired, true);
    assert.match(expiredInfo?.warningText ?? "", /expired/);

    // Render warning in usage report
    const rendered = renderUsageReport(
      [
        {
          provider: "claude",
          binaryVersion: "2.1.332",
          auth: {
            loggedIn: true,
            authMethod: "claude.ai",
            apiProvider: "firstParty",
            configDirectory: "/tmp/c",
            projectsDirectory: null,
            loginExpiresAt: expIso,
            email: "dev@example.com",
            orgId: null,
            orgName: null,
            subscriptionType: "max",
            raw: {},
          },
          quota: null,
        },
      ],
      {
        startedAt: new Date().toISOString(),
        uptimeSec: 5,
        activeRequests: 0,
        totalRequests: 0,
        llmRequests: 0,
        errorRequests: 0,
        tokens: { input: 0, output: 0, cached: 0, reasoning: 0, total: 0 },
        byProvider: {},
        byModel: {},
      },
      createPalette(false),
    );
    assert.match(rendered, /expires in 3d/);

    // Expired quota cooldown detection
    assert.equal(
      hasExpiredQuotaCooldown({
        updatedAt: new Date().toISOString(),
        status: "rejected",
        rateLimitType: "claude",
        fiveHour: { utilization: 1, resetsAt: Math.floor(Date.now() / 1000) - 5, status: "rejected" },
        sevenDay: null,
        raw: {},
      }),
      true,
    );

    // Textual Retry-After parsing
    assert.equal(parseRetryAfterSecondsFromText("Quota reached. Resets in 1h 30m"), 5400);
    assert.equal(parseRetryAfterSecondsFromText("Too many requests. Retry-After: 45s"), 45);
  });

  it("loads/writes persistent config.json, resolves virtual/custom model aliases, and builds cross-platform daemon configs & Windows helpers", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clidock-v020-cfg-"));
    try {
      const cfgPath = path.join(tmpDir, "config.json");
      const created = writeStarterConfigFile(cfgPath);
      assert.equal(created.created, true);

      const loaded = loadConfigFile(cfgPath);
      assert.equal(loaded.exists, true);
      assert.equal(loaded.error, undefined);
      assert.equal(loaded.config.gatewayPort, 4140);
      assert.equal(loaded.config.failover?.enabled, false);

      // Virtual + custom model aliases
      const enabled = new Set<"claude" | "codex" | "agy">(["claude", "codex"]);
      const parsedEnv = parseModelAliasesEnv("gpt-4o=codex/gpt-6.2-sol,fast-dev=clidock/fast");
      const r1 = resolveModelAlias("fast-dev", enabled, parsedEnv, true);
      assert.equal(r1.resolvedModel, "claude/claude-haiku-4-5");
      assert.ok(r1.aliasApplied?.startsWith("fast-dev->"));

      const routed = resolveModelRoute("gpt-4o", enabled, undefined, { modelAliases: parsedEnv });
      assert.equal(routed.provider, "codex");
      assert.equal(routed.strippedModel, "gpt-6.2-sol");
      assert.equal(routed.aliasApplied, "gpt-4o->codex/gpt-6.2-sol");

      const aliasDefs = buildAliasModelDefinitions(enabled, parsedEnv, true);
      assert.ok(aliasDefs.some((d) => d.id === "clidock/fast"));
      assert.ok(aliasDefs.some((d) => d.id === "gpt-4o"));

      // Cross-platform daemon config templates
      const daemonOpts = {
        nodePath: "/usr/local/bin/node",
        mainScriptPath: "/Users/dev/.clidock/current/src/main.ts",
        clidockHome: "/Users/dev/.clidock",
        gatewayPort: 4140,
        extraEnv: { HTTPS_PROXY: "http://127.0.0.1:7890" },
      };
      const plist = buildLaunchdPlist(daemonOpts);
      assert.ok(plist.includes("dev.clidock.gateway"));
      assert.ok(plist.includes("NODE_USE_ENV_PROXY"));

      const unit = buildSystemdServiceUnit(daemonOpts);
      assert.ok(unit.includes("ExecStart="));
      assert.ok(unit.includes("Restart=on-failure"));

      const winCmd = buildWindowsDaemonLauncherCmd(daemonOpts);
      assert.ok(winCmd.includes("CLIDOCK_HOME="));
      assert.ok(winCmd.includes("NODE_USE_ENV_PROXY=1"));

      // Cross-platform Windows helpers
      assert.equal(exeName("claude", "win32"), "claude.exe");
      assert.equal(exeName("claude", "darwin"), "claude");
      assert.ok(defaultSystemPath("win32").includes(";"));
      assert.deepEqual(childSpawnDefaults(true, "win32"), { detached: false, windowsHide: true });

      const shebangFile = path.join(tmpDir, "fake-node-cli");
      fs.writeFileSync(shebangFile, "#!/usr/bin/env node\nconsole.log('ok');\n");
      const winResolved = resolveSpawnCommand(shebangFile, ["--version"], "win32");
      assert.equal(winResolved.command, process.execPath);
      assert.deepEqual(winResolved.args, [shebangFile, "--version"]);
      const winExe = resolveSpawnCommand("C:\\bin\\claude.exe", ["--version"], "win32");
      assert.equal(winExe.command, "C:\\bin\\claude.exe");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("emits SSE keepalive pings on /v1/responses, reuses warm persistent Claude workers across turns, and pushes live logs over /v1/clidock/logs/stream", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clidock-v020-warm-"));
    const fakeClaude = makePersistentWarmClaudeFakeBin(tmpRoot, { mode: "ok", delayMs: 140 });

    const dock = createCliDock({
      provider: "claude",
      profile: "compat",
      port: 0,
      binaryPath: fakeClaude,
      configDir: path.join(tmpRoot, "claude-home"),
      workdir: path.join(tmpRoot, "workdir"),
      tmpDir: path.join(tmpRoot, "tmp"),
      ssePingIntervalMs: 50,
      claudeWarmPool: { enabled: true, maxWorkers: 2, ttlSec: 60 },
      binaryWatchIntervalMs: 0,
    });

    try {
      await dock.init();
      const info = await dock.listen();

      // Subscribe to /v1/clidock/logs/stream SSE and wait until connected before firing requests
      const receivedSseEvents: string[] = [];
      let sseReq: http.ClientRequest | null = null;
      let resolveConnected!: () => void;
      const sseConnected = new Promise<void>((r) => {
        resolveConnected = r;
      });
      const sseDone = new Promise<void>((resolve) => {
        sseReq = http.get(`${info.url}/v1/clidock/logs/stream`, (res) => {
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            receivedSseEvents.push(chunk);
            const joined = receivedSseEvents.join("");
            if (joined.includes("event: connected")) {
              resolveConnected();
            }
            if (joined.includes("event: log_complete")) {
              sseReq?.destroy();
              resolve();
            }
          });
        });
        sseReq.on("error", () => {
          resolveConnected();
          resolve();
        });
      });
      await sseConnected;

      // Turn 1 via POST /v1/responses (streaming with reasoning enabled) -> verifies SSE keepalive pings + warm miss
      const res1 = await fetch(`${info.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-opus-5-5",
          stream: true,
          reasoning: { effort: "high" },
          input: "hello warm turn 1",
        }),
      });
      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get("x-clidock-session"), "miss");
      const sseBody1 = await res1.text();
      assert.ok(sseBody1.includes(": keepalive\n\n"), "Expected /v1/responses stream to emit SSE keepalive pings");
      const pid1Match = sseBody1.match(/pid=(\d+)\s+turn=1/);
      assert.ok(pid1Match, `Expected pid & turn=1 in Turn 1 output, got: ${sseBody1}`);
      const workerPid1 = pid1Match[1];

      // Turn 2 via POST /v1/messages (multi-turn continuation with matching thinking/effort config) -> must HIT the exact same warm Claude worker PID!
      const reply1Text = `pid=${workerPid1} turn=1 echo=hello warm turn 1`;
      const res2 = await fetch(`${info.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-opus-5-5",
          max_tokens: 128,
          thinking: { type: "adaptive" },
          reasoning_effort: "high",
          messages: [
            { role: "user", content: "hello warm turn 1" },
            { role: "assistant", content: reply1Text },
            { role: "user", content: "follow up turn 2" },
          ],
        }),
      });
      assert.equal(res2.status, 200);
      assert.equal(res2.headers.get("x-clidock-session"), "hit");
      const json2 = (await res2.json()) as { content: Array<{ text?: string }> };
      const text2 = json2.content[0]?.text ?? "";
      assert.ok(
        text2.includes(`pid=${workerPid1} turn=2`),
        `Expected Turn 2 to reuse warm worker pid=${workerPid1} on turn=2, got: ${text2}`,
      );

      await sseDone;
      assert.ok(receivedSseEvents.join("").includes("event: connected"));
      assert.ok(receivedSseEvents.join("").includes("event: log_complete"));
    } finally {
      await dock.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it("executes opt-in quota-aware cross-provider failover with circuit breaker and clean headers, while keeping failover off by default", async () => {
    // Unit-check circuit breaker & quota exhaustion helpers
    const chains = parseFailoverChains("claude/claude-opus-5-5 -> codex/gpt-6.2-sol -> agy/gemini-4-carbon");
    const fallbacks = resolveFallbackTargets("claude", "claude-opus-5-5", chains);
    assert.deepEqual(fallbacks, [
      { provider: "codex", model: "gpt-6.2-sol" },
      { provider: "agy", model: "gemini-4-carbon" },
    ]);
    assert.equal(
      isProviderQuotaExhausted({
        updatedAt: new Date().toISOString(),
        status: "rejected",
        rateLimitType: "claude",
        fiveHour: { utilization: 1.0, resetsAt: Math.floor(Date.now() / 1000) + 3600, status: "rejected" },
        sevenDay: null,
        raw: {},
      }),
      true,
    );

    const cb = new ProviderCircuitBreaker({ threshold: 2, cooldownMs: 60_000 });
    cb.recordFailure("claude", 429, "rate limit", { retryAfterSec: 30, nowMs: 1000 });
    assert.equal(cb.isOpen("claude", 5000), true);
    assert.equal(cb.isOpen("claude", 35_000), false); // auto half-open after cooldown

    // Live MultiDock failover integration (Claude returns 429 -> fails over cleanly to Codex!)
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clidock-v020-fo-"));
    const fakeClaude429 = makePersistentWarmClaudeFakeBin(tmpRoot, { mode: "rate_limit" });
    const fakeCodexOk = makeFakeCodexFallbackBin(tmpRoot);

    const multi = createMultiDock({
      providers: ["claude", "codex"],
      profile: "compat",
      gatewayPort: 0,
      enableGateway: true,
      failover: {
        enabled: true,
        chains: ["claude/claude-opus-5-5 -> codex/gpt-6.2-sol"],
        circuitBreakerThreshold: 1,
        circuitBreakerCooldownSec: 60,
      },
      modelAliases: { "my-opus": "claude/claude-opus-5-5" },
      claude: {
        port: 0,
        binaryPath: fakeClaude429,
        configDir: path.join(tmpRoot, "claude-home"),
        workdir: path.join(tmpRoot, "claude-wd"),
        tmpDir: path.join(tmpRoot, "tmp"),
        binaryWatchIntervalMs: 0,
      },
      codex: {
        port: 0,
        binaryPath: fakeCodexOk,
        configDir: path.join(tmpRoot, "codex-home"),
        workdir: path.join(tmpRoot, "codex-wd"),
        tmpDir: path.join(tmpRoot, "tmp"),
      },
    });

    try {
      await multi.initAll();
      const listenRes = await multi.listenAll();
      const gwUrl = listenRes.gateway!.url;

      // Request via custom alias -> resolves to claude/claude-opus-5-5 -> 429 -> fails over to codex/gpt-6.2-sol!
      const resp = await fetch(`${gwUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "my-opus",
          max_tokens: 64,
          messages: [{ role: "user", content: "Hello failover" }],
        }),
      });
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get("x-clidock-provider"), "codex");
      assert.equal(resp.headers.get("x-clidock-failover"), "claude->codex");
      assert.equal(resp.headers.get("x-clidock-model-actual"), "codex/gpt-6.2-sol");
      assert.equal(resp.headers.get("x-clidock-alias"), "my-opus->claude/claude-opus-5-5");
      const body = (await resp.json()) as { content: Array<{ text?: string }> };
      assert.equal(body.content[0]?.text, "codex-fallback-reply");

      // Health should show Claude's circuit breaker is now OPEN
      const healthRes = await fetch(`${gwUrl}/health`);
      const health = (await healthRes.json()) as {
        failover_enabled?: boolean;
        circuit_breakers?: Record<string, { open: boolean }>;
      };
      assert.equal(health.failover_enabled, true);
      assert.equal(health.circuit_breakers?.claude?.open, true);

      // Run doctor diagnostics cleanly against this isolated setup
      const docReport = await runDoctorDiagnostics({
        configPath: path.join(tmpRoot, "missing-config.json"),
        stateRoot: tmpRoot,
        ports: [listenRes.gateway!.port],
        envMap: { HTTPS_PROXY: "http://127.0.0.1:7890", NODE_USE_ENV_PROXY: "1" },
        providers: [
          {
            id: "claude",
            binaryPath: fakeClaude429,
            configDir: path.join(tmpRoot, "claude-home"),
            createDock: () =>
              createCliDock({
                provider: "claude",
                binaryPath: fakeClaude429,
                configDir: path.join(tmpRoot, "claude-home"),
                workdir: path.join(tmpRoot, "claude-wd"),
                tmpDir: path.join(tmpRoot, "tmp"),
                binaryWatchIntervalMs: 0,
              }),
          },
        ],
        redactEmails: true,
      });
      const renderedDoc = renderDoctorReport(docReport, false);
      assert.ok(renderedDoc.includes("CliDock Doctor"));
      assert.ok(renderedDoc.includes("Active CliDock server running"));
      assert.ok(renderedDoc.includes("expires in 3d"));
    } finally {
      await multi.closeAll();
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it("supports positional port overrides (clidock <provider> <port>, clidock all <port>) and actionable EADDRINUSE guidance", () => {
    assert.equal(parsePortNumber("5153"), 5153);
    assert.equal(parsePortNumber("0"), null);
    assert.equal(parsePortNumber("70000"), null);
    assert.equal(parsePortNumber("4143abc"), null);

    // Single provider positional port with flags before or after
    const p1 = extractPositionalPort(["5153", "--headless"], "clidock agy [port]");
    assert.equal(p1.error, undefined);
    assert.equal(p1.port, 5153);
    assert.deepEqual(p1.remainingArgs, ["--headless"]);

    const p2 = extractPositionalPort(["--config", "/tmp/c.json", "5151", "--json"], "clidock claude [port]");
    assert.equal(p2.error, undefined);
    assert.equal(p2.port, 5151);
    assert.deepEqual(p2.remainingArgs, ["--config", "/tmp/c.json", "--json"]);

    // Rejects invalid positional port cleanly
    const pBad = extractPositionalPort(["notaport"], "clidock agy [port]");
    assert.match(pBad.error ?? "", /Invalid port 'notaport'/);

    // `clidock all 5150` shifts gateway + provider port block (5150..5153) unless pinned
    const block = resolveMultiDockPorts({ basePort: 5150 });
    assert.equal(block.gatewayPort, 5150);
    assert.deepEqual(block.providerPorts, { claude: 5151, codex: 5152, agy: 5153 });

    // Explicit provider flag overrides shifted port
    const blockPinned = resolveMultiDockPorts({ basePort: 5150, agyPortFlag: 6003 });
    assert.equal(blockPinned.gatewayPort, 5150);
    assert.deepEqual(blockPinned.providerPorts, { claude: 5151, codex: 5152, agy: 6003 });

    // Detects EADDRINUSE and prints helpful CliDock-vs-external guidance
    const fakeErr = Object.assign(new Error("listen EADDRINUSE 127.0.0.1:4143"), {
      code: "EADDRINUSE",
      address: "127.0.0.1",
      port: 4143,
    });
    const inUse = isPortInUseError(fakeErr);
    assert.deepEqual(inUse, { host: "127.0.0.1", port: 4143 });

    const daemonMsg = formatPortInUseGuidance({
      host: "127.0.0.1",
      port: 4143,
      target: "agy",
      isCliDockRunning: true,
      cmdPrefix: "./clidock",
    });
    assert.ok(daemonMsg.includes("./clidock attach 4143"));
    assert.ok(daemonMsg.includes("./clidock daemon stop"));
    assert.ok(daemonMsg.includes("./clidock agy 5153"));

    const otherMsg = formatPortInUseGuidance({
      host: "127.0.0.1",
      port: 4143,
      target: "agy",
      isCliDockRunning: false,
      cmdPrefix: "./clidock",
    });
    assert.ok(otherMsg.includes("./clidock agy 5153"));
    assert.ok(otherMsg.includes("./clidock config init"));
  });

  it("handles missing binaries gracefully on login without ENOENT crashes and builds install/update provider args cleanly", async () => {
    assert.deepEqual(buildFetchBinariesCliArgs([]).args, ["--provider", "all"]);
    assert.deepEqual(buildFetchBinariesCliArgs(["agy"]).args, ["--provider", "agy"]);
    assert.deepEqual(buildFetchBinariesCliArgs(["claude,codex"]).args, ["--provider", "claude,codex"]);
    assert.deepEqual(buildFetchBinariesCliArgs(["claude", "agy", "--check"]).args, ["--provider", "claude,agy", "--check"]);
    assert.deepEqual(buildFetchBinariesCliArgs(["--provider", "codex", "--rollback"]).args, [
      "--provider",
      "codex",
      "--rollback",
    ]);
    assert.match(buildFetchBinariesCliArgs(["bogus"]).error ?? "", /Unknown provider 'bogus'/);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clidock-absent-login-"));
    const missingBin = path.join(tmpRoot, "does-not-exist-bin");
    try {
      for (const provider of ["claude", "codex", "agy"] as const) {
        const dock = createCliDock({
          provider,
          binaryPath: missingBin,
          configDir: path.join(tmpRoot, `${provider}-home`),
          workdir: path.join(tmpRoot, `${provider}-wd`),
          tmpDir: path.join(tmpRoot, "tmp"),
          binaryWatchIntervalMs: 0,
        });
        try {
          const handle = dock.auth.startLogin({
            interactive: false,
            deviceAuth: true,
          } as Parameters<typeof dock.auth.startLogin>[0]);
          const authUrl = await handle.authUrlPromise;
          assert.equal(authUrl, null);
          await assert.rejects(
            () => handle.waitForCompletion(),
            new RegExp(`clidock install ${provider}`),
          );
        } finally {
          await dock.close();
        }
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it("executes fetch-binaries.ts and release.ts entrypoints cleanly when invoked through a symlink or Windows junction", () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clidock-symlink-entry-"));
    const linkPath = path.join(tmpRoot, "current");
    const outDir = path.join(tmpRoot, "out");
    try {
      fs.symlinkSync(repoRoot, linkPath, process.platform === "win32" ? "junction" : "dir");

      // Invoking fetch-binaries.ts through symlink must actually enter runCli() (not silently exit 0)
      const fetchRes = spawnSync(
        process.execPath,
        [path.join(linkPath, "scripts", "fetch-binaries.ts"), "--provider", "bogus_symlink_check"],
        { encoding: "utf8" },
      );
      assert.equal(fetchRes.status, 1, `Expected fetch-binaries.ts via symlink to run CLI and fail on invalid provider, got status=${fetchRes.status}`);
      assert.match(fetchRes.stderr ?? "", /Unknown provider 'bogus_symlink_check'/);

      // Invoking release.ts --pack through symlink must actually enter main() and create tarball
      const packRes = spawnSync(
        process.execPath,
        [path.join(linkPath, "scripts", "release.ts"), "--pack", "v0.2.1", "--out-dir", outDir],
        { encoding: "utf8" },
      );
      assert.equal(packRes.status, 0, `release.ts via symlink failed: ${packRes.stderr}`);
      assert.ok(fs.existsSync(path.join(outDir, "clidock-v0.2.1.tar.gz")));
      assert.ok(fs.existsSync(path.join(outDir, "SHA256SUMS")));
    } finally {
      // Unlink symlink/junction safely before removing tmpRoot
      try {
        fs.unlinkSync(linkPath);
      } catch {
        try {
          fs.rmdirSync(linkPath);
        } catch {
          // ignore
        }
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
