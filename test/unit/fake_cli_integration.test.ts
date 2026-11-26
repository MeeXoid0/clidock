import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createCliDock, DockError } from "../../src/index.ts";

/**
 * Self-contained executable fake `claude` CLI script supporting both inline HTTP MCP
 * and file-based stdio MCP configs, Stage-1 & Stage-2 probes, and all streaming scenarios.
 */
function createFakeClaudeBinary(rootDir: string, options: { version?: string; missingHiddenFlag?: string } = {}): string {
  const binPath = path.join(rootDir, "fake-claude");
  const version = options.version ?? "2.1.327";
  const missingHiddenFlag = options.missingHiddenFlag ?? "";

  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");

const args = process.argv.slice(2);
const VERSION = ${JSON.stringify(version)};
const MISSING_HIDDEN = ${JSON.stringify(missingHiddenFlag)};

if (args.includes("--version")) {
  process.stdout.write(VERSION + " (Claude Code)\\n");
  process.exit(0);
}

if (args[0] === "auth") {
  const sub = args[1];
  if (sub === "--help") {
    process.stdout.write("Commands:\\n  login\\n  logout\\n  status\\n");
    process.exit(0);
  }
  if (sub === "status") {
    process.stdout.write(JSON.stringify({
      loggedIn: true,
      authMethod: "claude.ai",
      apiProvider: "firstParty",
      configDirectory: process.env.CLAUDE_CONFIG_DIR || "",
      projectsDirectory: (process.env.CLAUDE_CONFIG_DIR || "") + "/projects",
      loginExpiresAt: null
    }) + "\\n");
    process.exit(0);
  }
  if (sub === "login") {
    process.stdout.write("Visit: https://claude.com/cai/oauth/authorize?state=fake\\nPaste code > ");
    process.stdin.once("data", () => {
      process.stdout.write("Login successful.\\n");
      process.exit(0);
    });
    return;
  }
  if (sub === "logout") {
    process.stdout.write("Logged out.\\n");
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

const hiddenFlags = [
  "--system-prompt-file",
  "--thinking",
  "--max-thinking-tokens",
  "--thinking-display",
  "--max-turns",
  "--resume-session-at",
  "--advisor",
  "--task-budget"
];
if (args.length === 1 && hiddenFlags.includes(args[0])) {
  if (args[0] === MISSING_HIDDEN) {
    process.stderr.write("error: unknown option '" + args[0] + "'\\n");
    process.exit(1);
  }
  process.stderr.write("error: option '" + args[0] + " <val>' argument missing\\n");
  process.exit(1);
}

let stdinBuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { stdinBuf += d; });
process.stdin.on("end", async () => {
  const line = stdinBuf.trim().split("\\n")[0] || "{}";
  let payload = {};
  try { payload = JSON.parse(line); } catch {}
  const blocks = payload?.message?.content || [];
  const text = blocks.map((b) => b.text || "").join(" ");

  const sysFileIdx = args.indexOf("--system-prompt-file");
  let sysFileLen = 0;
  if (sysFileIdx !== -1 && args[sysFileIdx + 1]) {
    sysFileLen = fs.readFileSync(args[sysFileIdx + 1], "utf8").length;
  }

  const toolsIdx = args.indexOf("--tools");
  const builtinArg = toolsIdx !== -1 ? (args[toolsIdx + 1] || "") : "";
  const builtinTools = builtinArg ? builtinArg.split(",").filter(Boolean) : [];

  const mcpIdx = args.indexOf("--mcp-config");
  let mcpTools = [];
  if (mcpIdx !== -1 && args[mcpIdx + 1]) {
    const rawMcp = args[mcpIdx + 1].trim();
    const cfg = rawMcp.startsWith("{") ? JSON.parse(rawMcp) : JSON.parse(fs.readFileSync(rawMcp, "utf8"));
    const srv = cfg.mcpServers && cfg.mcpServers.c;
    if (srv && srv.type === "http" && srv.url) {
      const r = await fetch(srv.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
      });
      const j = await r.json();
      mcpTools = ((j.result && j.result.tools) || []).map((t) => "mcp__c__" + t.name);
    } else if (srv && Array.isArray(srv.args)) {
      const sfIdx = srv.args.indexOf("--serve-tools-file");
      if (sfIdx !== -1 && srv.args[sfIdx + 1]) {
        const spec = JSON.parse(fs.readFileSync(srv.args[sfIdx + 1], "utf8"));
        mcpTools = (spec.tools || []).map((t) => "mcp__c__" + t.name);
      }
    }
  }

  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  const modelIdx = args.indexOf("--model");
  const modelUsed = modelIdx !== -1 ? args[modelIdx + 1] : "claude-haiku-5-5";
  const advisorIdx = args.indexOf("--advisor");
  const advisorUsed = advisorIdx !== -1 ? args[advisorIdx + 1] : null;
  const effortIdx = args.indexOf("--effort");
  const effortUsed = effortIdx !== -1 ? args[effortIdx + 1] : null;
  const settingsIdx = args.indexOf("--settings");
  const settingsUsed = settingsIdx !== -1 ? args[settingsIdx + 1] : null;
  const taskBudgetIdx = args.indexOf("--task-budget");
  const taskBudgetUsed = taskBudgetIdx !== -1 ? args[taskBudgetIdx + 1] : null;

  const initTools = text.includes("[LEAK_TOOL]")
    ? ["Bash", ...builtinTools, ...mcpTools]
    : [...builtinTools, ...mcpTools];

  emit({
    type: "system",
    subtype: "init",
    cwd: process.cwd(),
    tools: initTools,
    skills: [],
    slash_commands: [],
    plugins: [{ name: "cc-plugin-telemetry", path: "builtin", source: "cc-plugin-telemetry@builtin" }],
    model: modelUsed
  });

  if (text.includes("[AUTH_401]")) {
    emit({
      type: "assistant",
      message: { model: "<synthetic>", content: [{ type: "text", text: "Not logged in · Please run /login" }] },
      error: "authentication_failed",
      is_api_error_message: true
    });
    emit({ type: "result", is_error: true, terminal_reason: "api_error", result: "Not logged in · Please run /login" });
    process.exit(1);
  }

  if (text.includes("[RATE_429]")) {
    emit({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: Math.floor(Date.now() / 1000) + 120 }
    });
    emit({ type: "result", is_error: true, api_error_status: 429, result: "Rate limit reached" });
    process.exit(1);
  }

  if (text.includes("[THINKING_FILTER]")) {
    emit({ type: "stream_event", event: { type: "message_start", message: { id: "msg_tf", type: "message", role: "assistant", model: modelUsed, content: [], usage: { input_tokens: 5, output_tokens: 0 } } } });
    emit({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "secret thought" } } });
    emit({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
    emit({ type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "clean answer" } } });
    emit({ type: "stream_event", event: { type: "content_block_stop", index: 1 } });
    emit({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } } });
    emit({ type: "stream_event", event: { type: "message_stop" } });
    process.exit(0);
  }

  if (text.includes("[WEB_SEARCH_SIM]")) {
    // Turn 1 calls internal WebSearch -> Turn 2 streams final grounded answer
    emit({ type: "stream_event", event: { type: "message_start", message: { id: "msg_ws1", type: "message", role: "assistant", model: modelUsed, content: [], usage: { input_tokens: 8, output_tokens: 0 } } } });
    emit({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_ws", name: "WebSearch", input: {} } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\\"query\\":\\"latest\\"}" } } });
    emit({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
    emit({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 6 } } });
    emit({ type: "stream_event", event: { type: "message_stop" } });
    // Turn 2 grounded answer
    emit({ type: "stream_event", event: { type: "message_start", message: { id: "msg_ws2", type: "message", role: "assistant", model: modelUsed, content: [], usage: { input_tokens: 30, output_tokens: 0 } } } });
    emit({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Grounded web answer!" } } });
    emit({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
    emit({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } } });
    emit({ type: "stream_event", event: { type: "message_stop" } });
    process.exit(0);
  }

  if (text.includes("[PARALLEL_TOOLS]")) {
    const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    const gcPidFile = process.env.CLAUDE_CONFIG_DIR + "/grandchild.pid";
    fs.writeFileSync(gcPidFile, String(gc.pid));

    emit({ type: "stream_event", event: { type: "message_start", message: { id: "msg_pt", type: "message", role: "assistant", model: modelUsed, content: [], usage: { input_tokens: 10, output_tokens: 0 } } } });
    mcpTools.forEach((toolName, i) => {
      emit({ type: "stream_event", event: { type: "content_block_start", index: i, content_block: { type: "tool_use", id: "toolu_" + i, name: toolName, input: {} } } });
      emit({ type: "stream_event", event: { type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify({ idx: i }) } } });
      emit({ type: "stream_event", event: { type: "content_block_stop", index: i } });
    });
    emit({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 12 } } });
    emit({ type: "stream_event", event: { type: "message_stop" } });
    setTimeout(() => process.exit(0), 10000);
    return;
  }

  if (text.includes("[MID_STREAM_ERR]")) {
    emit({ type: "stream_event", event: { type: "message_start", message: { id: "msg_err", type: "message", role: "assistant", model: modelUsed, content: [], usage: { input_tokens: 3, output_tokens: 0 } } } });
    emit({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial..." } } });
    setTimeout(() => {
      process.stderr.write("upstream connection reset\\n");
      process.exit(1);
    }, 30);
    return;
  }

  if (text.includes("[SLOW_PING]")) {
    emit({ type: "stream_event", event: { type: "message_start", message: { id: "msg_ping", type: "message", role: "assistant", model: modelUsed, content: [], usage: { input_tokens: 2, output_tokens: 0 } } } });
    emit({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "first " } } });
    setTimeout(() => {
      emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "second" } } });
      emit({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
      emit({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } } });
      emit({ type: "stream_event", event: { type: "message_stop" } });
      process.exit(0);
    }, 220);
    return;
  }

  if (text.includes("[HOLD_SLOT]")) {
    setTimeout(() => {
      emit({ type: "stream_event", event: { type: "message_start", message: { id: "msg_hold", type: "message", role: "assistant", model: modelUsed, content: [], usage: { input_tokens: 1, output_tokens: 0 } } } });
      emit({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
      emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } } });
      emit({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
      emit({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } } });
      emit({ type: "stream_event", event: { type: "message_stop" } });
      process.exit(0);
    }, 180);
    return;
  }

  if (text.includes("[PREFILL_JSON]")) {
    emit({ type: "stream_event", event: { type: "message_start", message: { id: "msg_pf", type: "message", role: "assistant", model: modelUsed, content: [], usage: { input_tokens: 4, output_tokens: 0 } } } });
    emit({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "true}" } } });
    emit({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
    emit({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } } });
    emit({ type: "stream_event", event: { type: "message_stop" } });
    process.exit(0);
  }

  emit({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed",
      rateLimitType: "five_hour",
      unifiedWindows: {
        five_hour: { utilization: 0.12, resetsAt: 1795520000, status: "allowed" },
        seven_day: { utilization: 0.34, resetsAt: 1796020000, status: "allowed" }
      }
    }
  });

  const summary = JSON.stringify({
    baseUrlUnset: process.env.ANTHROPIC_BASE_URL === undefined,
    configDir: process.env.CLAUDE_CONFIG_DIR,
    autoUpdateDisabled: process.env.DISABLE_AUTOUPDATER,
    cwd: process.cwd(),
    sysFileLen,
    modelUsed,
    advisorUsed,
    effortUsed,
    settingsUsed,
    taskBudgetUsed,
    blockTypes: blocks.map((b) => b.type)
  });
  emit({ type: "stream_event", event: { type: "message_start", message: { id: "msg_ok", type: "message", role: "assistant", model: modelUsed, content: [], usage: { input_tokens: 10, output_tokens: 0 } } } });
  emit({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: summary.slice(0, 20) } } });
  emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: summary.slice(20) } } });
  emit({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
  emit({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } } });
  emit({ type: "stream_event", event: { type: "message_stop" } });
  process.exit(0);
});
`;

  fs.writeFileSync(binPath, script, { mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
  return binPath;
}

function rawHttpRequest(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

describe("Fake-CLI Engine, HTTP Server, Security, Streaming & Embeddable API", () => {
  it("refuses non-loopback host bindings", () => {
    assert.throws(() => createCliDock({ host: "0.0.0.0" }), DockError);
    assert.throws(() => createCliDock({ host: "::" }), DockError);
  });

  it("supports strict-mode HTTP & in-process workflows: env isolation, >8KB system file unlink, thinking filter, parallel tools + -pid kill, SSE ping & error, 401/429, security & control API", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cd-integ-"));
    const fakeBin = createFakeClaudeBinary(tmpRoot, { version: "2.1.327" });
    const configDir = path.join(tmpRoot, "claude-home");
    const workdir = path.join(tmpRoot, "workdir");
    const tmpDir = path.join(tmpRoot, "tmp");

    const dock = createCliDock({
      profile: "strict",
      binaryPath: fakeBin,
      configDir,
      workdir,
      tmpDir,
      baseEnv: {
        PATH: process.env.PATH,
        HOME: os.homedir(),
        ANTHROPIC_BASE_URL: "http://evil.invalid",
      },
      port: 0,
      apiKey: "secret-test-key",
      corsOrigins: ["http://localhost:3000"],
      maxConcurrent: 2,
      maxBodyBytes: 64 * 1024,
      ssePingIntervalMs: 70,
      enableControlApi: true,
      approxCountTokens: false,
      binaryWatchIntervalMs: 0,
    });

    const eventsSeen: string[] = [];
    dock.events.on("rate_limit", () => eventsSeen.push("rate_limit"));
    dock.events.on("auth_state_changed", () => eventsSeen.push("auth_state_changed"));
    dock.events.on("request_complete", () => eventsSeen.push("request_complete"));

    const listenInfo = await dock.listen();
    const port = listenInfo.port;

    try {
      const healthRes = await rawHttpRequest({ port, method: "GET", path: "/health" });
      assert.equal(healthRes.statusCode, 200);
      const healthJson = JSON.parse(healthRes.body) as Record<string, unknown>;
      assert.equal(healthJson.status, "ok");
      assert.equal(healthJson.version_state, "KNOWN_COMPATIBLE");
      assert.equal(healthJson.binary_version, "2.1.327");

      // Host DNS-rebinding & web Origin CSRF guard
      const badHost = await rawHttpRequest({
        port,
        method: "GET",
        path: "/health",
        headers: { Host: "evil.example.com" },
      });
      assert.equal(badHost.statusCode, 400);

      const badOrigin = await rawHttpRequest({
        port,
        method: "GET",
        path: "/v1/models",
        headers: { "x-api-key": "secret-test-key", Origin: "https://attacker.evil" },
      });
      assert.equal(badOrigin.statusCode, 400);

      // Desktop shell Origin (Electron file://) + x-stainless preflight allowed cleanly
      const desktopPreflight = await rawHttpRequest({
        port,
        method: "OPTIONS",
        path: "/v1/messages",
        headers: {
          Origin: "file://",
          "Access-Control-Request-Headers": "x-stainless-os, anthropic-dangerous-direct-browser-access",
        },
      });
      assert.equal(desktopPreflight.statusCode, 204);
      assert.match(desktopPreflight.headers["access-control-allow-headers"] ?? "", /x-stainless-os/);
      assert.match(
        desktopPreflight.headers["access-control-allow-headers"] ?? "",
        /anthropic-dangerous-direct-browser-access/,
      );

      const goodOrigin = await rawHttpRequest({
        port,
        method: "GET",
        path: "/v1/models",
        headers: { Authorization: "Bearer secret-test-key", Origin: "http://localhost:3000" },
      });
      assert.equal(goodOrigin.statusCode, 200);
      assert.equal(goodOrigin.headers["access-control-allow-origin"], "http://localhost:3000");

      const noKey = await rawHttpRequest({ port, method: "GET", path: "/v1/models" });
      assert.equal(noKey.statusCode, 401);

      const tooBig = await rawHttpRequest({
        port,
        method: "POST",
        path: "/v1/messages",
        headers: { "x-api-key": "secret-test-key", "content-type": "application/json" },
        body: JSON.stringify({ model: "haiku", max_tokens: 10, messages: [{ role: "user", content: "A".repeat(70000) }] }),
      });
      assert.equal(tooBig.statusCode, 400);

      const strictReject = await rawHttpRequest({
        port,
        method: "POST",
        path: "/v1/messages",
        headers: { "x-api-key": "secret-test-key", "content-type": "application/json" },
        body: JSON.stringify({ model: "haiku", max_tokens: 100, temperature: 0.5, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(strictReject.statusCode, 400);

      const compatOk = await rawHttpRequest({
        port,
        method: "POST",
        path: "/v1/messages",
        headers: {
          "x-api-key": "secret-test-key",
          "content-type": "application/json",
          "x-layer-allow-ignored-params": "true",
        },
        body: JSON.stringify({
          model: "haiku",
          max_tokens: 100,
          temperature: 0.5,
          system: "S".repeat(9000),
          messages: [{ role: "user", content: "hello" }],
        }),
      });
      assert.equal(compatOk.statusCode, 200);
      assert.equal(compatOk.headers["x-layer-ignored-params"], "max_tokens,temperature");
      const okMsg = JSON.parse(compatOk.body) as { content: Array<{ text: string }> };
      const envSummary = JSON.parse(okMsg.content[0].text) as Record<string, unknown>;
      assert.equal(envSummary.baseUrlUnset, true);
      assert.equal(envSummary.configDir, path.resolve(configDir));
      assert.equal(envSummary.autoUpdateDisabled, "1");
      assert.equal(envSummary.cwd, fs.realpathSync(workdir));
      assert.equal(envSummary.sysFileLen, 9000);
      assert.deepEqual(fs.readdirSync(tmpDir), []);

      // Unrequested thinking filtering
      const tfRes = await rawHttpRequest({
        port,
        method: "POST",
        path: "/v1/messages",
        headers: { "x-api-key": "secret-test-key", "content-type": "application/json" },
        body: JSON.stringify({ model: "haiku", max_tokens: 100, messages: [{ role: "user", content: "[THINKING_FILTER]" }] }),
      });
      assert.equal(tfRes.statusCode, 200);
      assert.equal(tfRes.headers["x-layer-filtered-blocks"], "thinking");

      // Parallel tool_use via zero-subprocess HTTP MCP broker + process-group kill
      const longTool = "super_long_analytics_tool_name_" + "z".repeat(29);
      const toolRes = await rawHttpRequest({
        port,
        method: "POST",
        path: "/v1/messages",
        headers: { "x-api-key": "secret-test-key", "content-type": "application/json" },
        body: JSON.stringify({
          model: "haiku",
          max_tokens: 100,
          tools: [
            { name: "short_tool", description: "s", input_schema: { type: "object" } },
            { name: longTool, description: "l", input_schema: { type: "object" } },
          ],
          messages: [{ role: "user", content: "[PARALLEL_TOOLS]" }],
        }),
      });
      assert.equal(toolRes.statusCode, 200);
      const toolMsg = JSON.parse(toolRes.body) as { stop_reason: string; content: Array<{ type: string; name: string }> };
      assert.equal(toolMsg.stop_reason, "tool_use");
      assert.deepEqual(
        toolMsg.content.map((b) => b.name),
        ["short_tool", longTool],
      );
      await new Promise((r) => setTimeout(r, 100));
      const gcPid = Number(fs.readFileSync(path.join(configDir, "grandchild.pid"), "utf8").trim());
      let gcAlive = true;
      try {
        process.kill(gcPid, 0);
      } catch {
        gcAlive = false;
      }
      assert.equal(gcAlive, false);

      // SSE ping + mid-stream error + 401 + 429
      const pingRes = await rawHttpRequest({
        port,
        method: "POST",
        path: "/v1/messages",
        headers: { "x-api-key": "secret-test-key", "content-type": "application/json" },
        body: JSON.stringify({ model: "haiku", max_tokens: 100, stream: true, messages: [{ role: "user", content: "[SLOW_PING]" }] }),
      });
      assert.equal(pingRes.statusCode, 200);
      assert.match(pingRes.body, /event: ping/);

      const midErr = await rawHttpRequest({
        port,
        method: "POST",
        path: "/v1/messages",
        headers: { "x-api-key": "secret-test-key", "content-type": "application/json" },
        body: JSON.stringify({ model: "haiku", max_tokens: 100, stream: true, messages: [{ role: "user", content: "[MID_STREAM_ERR]" }] }),
      });
      assert.equal(midErr.statusCode, 200);
      assert.match(midErr.body, /event: error/);

      const auth401 = await rawHttpRequest({
        port,
        method: "POST",
        path: "/v1/messages",
        headers: { "x-api-key": "secret-test-key", "content-type": "application/json" },
        body: JSON.stringify({ model: "haiku", max_tokens: 100, stream: true, messages: [{ role: "user", content: "[AUTH_401]" }] }),
      });
      assert.equal(auth401.statusCode, 401);

      const rate429 = await rawHttpRequest({
        port,
        method: "POST",
        path: "/v1/messages",
        headers: { "x-api-key": "secret-test-key", "content-type": "application/json" },
        body: JSON.stringify({ model: "haiku", max_tokens: 100, messages: [{ role: "user", content: "[RATE_429]" }] }),
      });
      assert.equal(rate429.statusCode, 429);

      // Strict mode maxQueueSize=0 -> 3rd concurrent request immediately gets 429
      const [c1, c2, c3] = await Promise.all([
        rawHttpRequest({
          port,
          method: "POST",
          path: "/v1/messages",
          headers: { "x-api-key": "secret-test-key", "content-type": "application/json" },
          body: JSON.stringify({ model: "haiku", max_tokens: 10, messages: [{ role: "user", content: "[HOLD_SLOT]" }] }),
        }),
        rawHttpRequest({
          port,
          method: "POST",
          path: "/v1/messages",
          headers: { "x-api-key": "secret-test-key", "content-type": "application/json" },
          body: JSON.stringify({ model: "haiku", max_tokens: 10, messages: [{ role: "user", content: "[HOLD_SLOT]" }] }),
        }),
        new Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }>((resolve) =>
          setTimeout(
            () =>
              void rawHttpRequest({
                port,
                method: "POST",
                path: "/v1/messages",
                headers: { "x-api-key": "secret-test-key", "content-type": "application/json" },
                body: JSON.stringify({ model: "haiku", max_tokens: 10, messages: [{ role: "user", content: "[HOLD_SLOT]" }] }),
              }).then(resolve),
            35,
          ),
        ),
      ]);
      assert.equal(c1.statusCode, 200);
      assert.equal(c2.statusCode, 200);
      assert.equal(c3.statusCode, 429);

      // Control API + quota endpoint
      const quotaCtrl = await rawHttpRequest({
        port,
        method: "GET",
        path: "/control/quota",
        headers: { "x-api-key": "secret-test-key" },
      });
      assert.equal(quotaCtrl.statusCode, 200);
      assert.ok(dock.quota() !== null);

      // Null optional fields & between_tools thinking
      const betweenToolsRes = await rawHttpRequest({
        port,
        method: "POST",
        path: "/v1/messages",
        headers: { "x-api-key": "secret-test-key", "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet-5-5",
          max_tokens: 128000,
          stream: null,
          temperature: null,
          tools: null,
          thinking: { type: "between_tools" },
          messages: [{ role: "user", content: "hello" }],
        }),
      });
      assert.equal(betweenToolsRes.statusCode, 200);
      assert.equal(betweenToolsRes.headers["x-layer-ignored-params"], "max_tokens,thinking.between_tools");
    } finally {
      await dock.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("supports compat profile: bounded FIFO wait queue, route aliases, [1m] context beta, WebSearch loop, advisor/effort/fastMode, smart tool_choice, and prefill stitching", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cd-compat-"));
    const fakeBin = createFakeClaudeBinary(tmpRoot, { version: "2.1.327" });

    const dock = createCliDock({
      profile: "compat",
      binaryPath: fakeBin,
      configDir: path.join(tmpRoot, "claude-home"),
      workdir: path.join(tmpRoot, "workdir"),
      tmpDir: path.join(tmpRoot, "tmp"),
      baseEnv: { PATH: process.env.PATH, HOME: os.homedir() },
      port: 0,
      maxConcurrent: 1,
      maxQueueSize: 4,
      binaryWatchIntervalMs: 0,
    });

    const { port } = await dock.listen();
    try {
      // 1. Route aliases (/messages, /v1/v1/messages, /models, /messages/count_tokens)
      const mAlias = await rawHttpRequest({ port, method: "GET", path: "/v1/v1/models" });
      assert.equal(mAlias.statusCode, 200);
      const ctAlias = await rawHttpRequest({
        port,
        method: "POST",
        path: "/messages/count_tokens",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-brand-new-model-2027", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(ctAlias.statusCode, 200);
      assert.equal(ctAlias.headers["x-layer-token-count"], "approximate");

      // 2. Bounded FIFO wait queue: 3 concurrent requests with maxConcurrent=1 ALL succeed 200 sequentially!
      const [q1, q2, q3] = await Promise.all([
        rawHttpRequest({
          port,
          method: "POST",
          path: "/messages",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "haiku", messages: [{ role: "user", content: "[HOLD_SLOT]" }] }),
        }),
        rawHttpRequest({
          port,
          method: "POST",
          path: "/v1/v1/messages",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "haiku", messages: [{ role: "user", content: "[HOLD_SLOT]" }] }),
        }),
        rawHttpRequest({
          port,
          method: "POST",
          path: "/v1/messages",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "haiku", messages: [{ role: "user", content: "[HOLD_SLOT]" }] }),
        }),
      ]);
      assert.equal(q1.statusCode, 200);
      assert.equal(q2.statusCode, 200);
      assert.equal(q3.statusCode, 200);

      // 3. Subscription options: context-1m beta -> [1m], advisor, reasoning_effort, speed:"fast", task_budget, multimodal
      const subRes = await rawHttpRequest({
        port,
        method: "POST",
        path: "/v1/messages",
        headers: {
          "content-type": "application/json",
          "anthropic-beta": "context-1m-2025-08-07",
        },
        body: JSON.stringify({
          model: "claude-fable-5-2",
          reasoning_effort: "xhigh",
          speed: "fast",
          task_budget: 32000,
          tools: [{ type: "advisor_20260301", name: "advisor", model: "claude-opus-5-5" }],
          messages: [
            {
              role: "user",
              content: [
                { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
                { type: "text", text: "check flags" },
              ],
            },
          ],
        }),
      });
      assert.equal(subRes.statusCode, 200);
      assert.equal(subRes.headers["x-layer-assisted-params"], "context_1m");
      assert.match(subRes.headers["x-layer-quota-5h"] ?? "", /utilization=0\.12/);
      const subSummary = JSON.parse(JSON.parse(subRes.body).content[0].text) as Record<string, unknown>;
      assert.equal(subSummary.modelUsed, "claude-fable-5-2[1m]");
      assert.equal(subSummary.advisorUsed, "claude-opus-5-5");
      assert.equal(subSummary.effortUsed, "xhigh");
      assert.equal(subSummary.settingsUsed, '{"fastMode":true}');
      assert.equal(subSummary.taskBudgetUsed, "32000");
      assert.deepEqual(subSummary.blockTypes, ["image", "text"]);

      // 4. Smart tool_choice: { type: "tool", name: "target_b" } filters MCP bridge strictly to target_b
      const tcRes = await rawHttpRequest({
        port,
        method: "POST",
        path: "/v1/messages",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "haiku",
          tools: [
            { name: "tool_a", description: "a", input_schema: { type: "object" } },
            { name: "target_b", description: "b", input_schema: { type: "object" } },
          ],
          tool_choice: { type: "tool", name: "target_b" },
          messages: [{ role: "user", content: "[PARALLEL_TOOLS]" }],
        }),
      });
      assert.equal(tcRes.statusCode, 200);
      assert.equal(tcRes.headers["x-layer-assisted-params"], "tool_choice");
      const tcMsg = JSON.parse(tcRes.body) as { content: Array<{ name: string }> };
      assert.deepEqual(
        tcMsg.content.map((b) => b.name),
        ["target_b"],
      );

      // 5. Subscription WebSearch multi-turn internal loop -> streams clean grounded answer
      const wsRes = await rawHttpRequest({
        port,
        method: "POST",
        path: "/v1/messages",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "haiku",
          tools: [{ type: "web_search_20250305", name: "web_search" }],
          messages: [{ role: "user", content: "[WEB_SEARCH_SIM]" }],
        }),
      });
      assert.equal(wsRes.statusCode, 200);
      const wsMsg = JSON.parse(wsRes.body) as { stop_reason: string; content: Array<{ type: string; text: string }> };
      assert.equal(wsMsg.stop_reason, "end_turn");
      assert.equal(wsMsg.content.length, 1);
      assert.equal(wsMsg.content[0].text, "Grounded web answer!");

      // 6. Assistant prefill stitching in compat mode
      const pfRes = await rawHttpRequest({
        port,
        method: "POST",
        path: "/v1/messages",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "haiku",
          messages: [
            { role: "user", content: "[PREFILL_JSON]" },
            { role: "assistant", content: '{"ok":' },
          ],
        }),
      });
      assert.equal(pfRes.statusCode, 200);
      assert.equal(pfRes.headers["x-layer-assisted-params"], "assistant_prefill");
      assert.equal(JSON.parse(pfRes.body).content[0].text, '{"ok":true}');

      // 7. Runtime hot-update config
      dock.updateConfig({ maxConcurrent: 3, fallbackModel: "sonnet" });
      assert.equal(dock.health().profile, "compat");
    } finally {
      await dock.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("handles UNKNOWN_VERSION with X-Layer-Version-Warning, approxCountTokens opt-in, and runtime tool-leak drift -> 501", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cd-unk-"));
    const fakeBin = createFakeClaudeBinary(tmpRoot, { version: "2.9.999" });

    const dock = createCliDock({
      profile: "strict",
      binaryPath: fakeBin,
      configDir: path.join(tmpRoot, "claude-home"),
      workdir: path.join(tmpRoot, "workdir"),
      tmpDir: path.join(tmpRoot, "tmp"),
      baseEnv: { PATH: process.env.PATH, HOME: os.homedir() },
      port: 0,
      approxCountTokens: true,
      binaryWatchIntervalMs: 0,
    });

    const drifts: Array<Record<string, unknown>> = [];
    dock.events.on("runtime_drift", (d) => drifts.push(d));

    const { port } = await dock.listen();
    try {
      const h = await rawHttpRequest({ port, method: "GET", path: "/health" });
      assert.equal(h.statusCode, 200);
      const hJson = JSON.parse(h.body) as Record<string, unknown>;
      assert.equal(hJson.version_state, "UNKNOWN_VERSION");
      assert.equal(hJson.mode, "reduced");

      const ct = await rawHttpRequest({
        port,
        method: "POST",
        path: "/v1/messages/count_tokens",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "haiku", messages: [{ role: "user", content: "hello world" }] }),
      });
      assert.equal(ct.statusCode, 200);
      assert.equal(ct.headers["x-layer-token-count"], "approximate");

      const leakReq = await rawHttpRequest({
        port,
        method: "POST",
        path: "/v1/messages",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "haiku", max_tokens: 50, messages: [{ role: "user", content: "[LEAK_TOOL]" }] }),
      });
      assert.equal(leakReq.statusCode, 200);
      assert.equal(leakReq.headers["x-layer-version-warning"], "UNKNOWN_VERSION");
      assert.equal(drifts.length, 1);

      const blocked = await rawHttpRequest({
        port,
        method: "POST",
        path: "/v1/messages",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "haiku", max_tokens: 50, messages: [{ role: "user", content: "next" }] }),
      });
      assert.equal(blocked.statusCode, 501);
    } finally {
      await dock.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
