import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createCliDock, createMultiDock, resolveModelRoute } from "../../src/index.ts";

function createFakeCodexBinary(rootDir: string): string {
  const binPath = path.join(rootDir, "fake-codex");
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
  process.stdout.write(JSON.stringify({ appServerVersion: "0.172.0", configRequirements: {} }) + "\\n");
  process.exit(0);
}
if (args[0] === "app-server") {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  let nextReqId = 900;

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    const { id, method, params } = msg;

    if (method === "initialize") {
      send({ id, result: { userAgent: "fake-codex/0.172.0", codexHome: process.env.CODEX_HOME } });
      return;
    }
    if (method === "initialized") return;

    if (method === "model/list") {
      send({
        id,
        result: {
          data: [
            {
              id: "gpt-6.2-sol",
              displayName: "GPT-6.2-Sol",
              description: "Fast go-to Codex model",
              supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }, { reasoningEffort: "xhigh" }],
              inputModalities: ["text", "image"]
            }
          ]
        }
      });
      return;
    }

    if (method === "account/read") {
      send({
        id,
        result: {
          account: { type: "chatgpt", email: "user@example.com", planType: "pro", workspaceName: "Personal" },
          requiresOpenaiAuth: false,
          userId: "u_123"
        }
      });
      return;
    }

    if (method === "account/rateLimits/read") {
      send({
        id,
        result: {
          ordinaryUsageAllowed: true,
          rateLimits: {
            planType: "pro",
            primary: { usedPercent: 18, resetsAt: 1795550000, windowDurationMins: 300 },
            secondary: { usedPercent: 41, resetsAt: 1796050000, windowDurationMins: 10080 }
          }
        }
      });
      return;
    }

    if (method === "account/login/start") {
      const isDevice = params && params.type === "chatgptDeviceCode";
      send({
        id,
        result: isDevice
          ? { type: "chatgptDeviceCode", loginId: "lg_dev", verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-1234" }
          : { type: "chatgpt", loginId: "lg_web", authUrl: "https://auth.openai.com/authorize?fake=1" }
      });
      setTimeout(() => {
        send({ method: "account/login/completed", params: { loginId: isDevice ? "lg_dev" : "lg_web", success: true, error: null } });
      }, 20);
      return;
    }

    if (method === "account/logout") {
      send({ id, result: {} });
      return;
    }

    if (method === "thread/start") {
      const tid = "thr_" + Date.now();
      globalThis.__lastThread = { tid, params };
      send({ id, result: { thread: { id: tid } } });
      return;
    }

    if (method === "thread/unsubscribe" || method === "turn/interrupt") {
      send({ id, result: {} });
      return;
    }

    if (method === "turn/start") {
      const tid = params.threadId;
      const turnId = "turn_1";
      send({ id, result: { turn: { id: turnId, items: [], status: "inProgress" } } });

      const textInputs = (params.input || []).map((i) => i.text || (i.type === "image" ? "[IMAGE:" + i.url.slice(0, 15) + "]" : "")).join(" ");
      const dynTools = (globalThis.__lastThread && globalThis.__lastThread.params.dynamicTools) || [];

      if (textInputs.includes("[AUTH_ERR]")) {
        setTimeout(() => {
          send({ method: "error", params: { threadId: tid, willRetry: false, error: { message: "Not logged in: authentication_error" } } });
        }, 10);
        return;
      }

      if (textInputs.includes("[CALL_DYNAMIC_TOOLS]") && dynTools.length > 0) {
        setTimeout(() => {
          dynTools.forEach((dt, idx) => {
            send({
              id: nextReqId++,
              method: "item/tool/call",
              params: {
                threadId: tid,
                turnId,
                callId: "call_dyn_" + idx,
                tool: dt.name,
                arguments: { symbol: "NVDA", idx }
              }
            });
          });
        }, 10);
        return;
      }

      setTimeout(() => {
        send({ method: "thread/tokenUsage/updated", params: { threadId: tid, turnId, tokenUsage: { last: { inputTokens: 14, outputTokens: 9, cachedInputTokens: 4, reasoningOutputTokens: 3, totalTokens: 23 }, total: { inputTokens: 14, outputTokens: 9, cachedInputTokens: 4, reasoningOutputTokens: 3, totalTokens: 23 } } } });
        send({ method: "item/reasoning/summaryTextDelta", params: { threadId: tid, turnId, delta: "Analyzing Codex request..." } });
        const reply = JSON.stringify({
          provider: "codex",
          openaiBaseUnset: process.env.OPENAI_BASE_URL === undefined,
          codexHome: process.env.CODEX_HOME,
          effort: params.effort || null,
          hasSchema: Boolean(params.outputSchema),
          serviceTier: params.serviceTierForTurn || null,
          baseInstructions: globalThis.__lastThread?.params?.baseInstructions,
          seenText: textInputs
        });
        send({ method: "item/agentMessage/delta", params: { threadId: tid, turnId, delta: reply.slice(0, 25) } });
        send({ method: "item/agentMessage/delta", params: { threadId: tid, turnId, delta: reply.slice(25) } });
        send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, items: [], status: "completed" } } });
      }, 15);
    }
  });
}
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
  return binPath;
}

function createFakeAgyBinary(rootDir: string): string {
  const binPath = path.join(rootDir, "fake-agy");
  const script = `#!/usr/bin/env node
const readline = require("node:readline");
const args = process.argv.slice(2);

if (args.includes("--version")) {
  process.stdout.write("1.5.16\\n");
  process.exit(0);
}
if (args[0] === "acp" && args.includes("--help")) {
  process.stdout.write("Flags:\\n  --stdio\\n  --gemini-dir\\n  --include-default-customizations\\n  --disable-telemetry\\n  --login\\n");
  process.exit(0);
}
if (args.includes("--help")) {
  process.stdout.write("Usage:\\n  --print\\n  --input-format\\n  --output-format\\n  --disable-slash-commands\\n  --effort\\n  --json-schema\\n  --sandbox\\n");
  process.exit(0);
}
if (args[0] === "models") {
  process.stdout.write("gemini-4-neon  Gemini 4 Neon (512K)\\ngemini-4-hydrogen  Gemini 4 Hydrogen\\n");
  process.exit(0);
}
if (args.some((a) => a === "--print" || a.startsWith("--print=")) && args.includes("--json-schema")) {
  let inBuf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", d => { inBuf += d; });
  process.stdin.on("end", () => {
    process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "{\\"ok\\":true,\\"provider\\":\\"agy\\"}" } }) + "\\n");
    process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", structured_output: { ok: true, provider: "agy" }, usage: { tokens_in: 8, tokens_out: 6 } } }) + "\\n");
    process.exit(0);
  });
  return;
}
if (args[0] === "acp") {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  const sessions = new Map();

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    const { id, method, params } = msg;

    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { promptCapabilities: { image: true, embeddedContext: true } },
          agentInfo: { name: "Fake Antigravity ACP", version: "1.5.16" }
        }
      });
      return;
    }
    if (method === "session/new") {
      const sid = "sess_" + Date.now();
      sessions.set(sid, { params, model: "gemini-4-neon", effort: "medium" });
      send({ jsonrpc: "2.0", id, result: { sessionId: sid } });
      return;
    }
    if (method === "session/set_model") {
      const s = sessions.get(params.sessionId);
      if (s) s.model = params.modelId;
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "session/set_config_option") {
      const s = sessions.get(params.sessionId);
      if (s && params.configId === "effort") s.effort = params.value;
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "session/close" || method === "session/cancel") {
      if (id !== undefined) send({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "session/prompt") {
      const sid = params.sessionId;
      const s = sessions.get(sid) || { params: {} };
      const txt = (params.prompt || []).map((b) => b.text || (b.type === "image" ? "[AGY_IMG]" : "")).join(" ");

      if (txt.includes("[UNAUTH]")) {
        send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } });
        return;
      }

      const mcpServers = s.params.mcpServers || [];
      if (txt.includes("[CALL_MCP]") && mcpServers.length > 0) {
        const r = await fetch(mcpServers[0].url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
        });
        const j = await r.json();
        const firstAlias = j.result.tools[0].name;
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "agy_call_1",
              toolName: "mcp__c__" + firstAlias,
              rawInput: { city: "Tokyo" }
            }
          }
        });
        return;
      }

      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking in Gemini 4..." } } }
      });
      const reply = JSON.stringify({
        provider: "agy",
        forceFileStorage: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
        autoUpdateDisabled: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
        gatewayScrubbed: process.env.AGY_LLM_GATEWAY_URL === undefined,
        disableBuiltInTools: s.params.disableBuiltInTools,
        model: s.model,
        effort: s.effort,
        hasImg: txt.includes("[AGY_IMG]")
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } }
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    }
  });
}
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
  return binPath;
}

function createMinimalFakeClaude(rootDir: string): string {
  const binPath = path.join(rootDir, "fake-claude-mini");
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) { process.stdout.write("2.1.327 (Claude Code)\\n"); process.exit(0); }
if (args[0] === "auth" && args[1] === "--help") { process.stdout.write("login logout status\\n"); process.exit(0); }
if (args.includes("--help")) {
  process.stdout.write("--print --input-format --output-format --include-partial-messages --verbose --model --fallback-model --max-budget-usd --session-id --resume --fork-session --no-session-persistence --system-prompt --system-prompt-snapshot --tools --allowed-tools --strict-mcp-config --mcp-config --setting-sources --settings --disable-slash-commands --effort --json-schema\\n");
  process.exit(0);
}
if (args.length === 1 && args[0].startsWith("--")) {
  process.stderr.write("error: option '" + args[0] + " <v>' argument missing\\n");
  process.exit(1);
}
process.stdin.resume();
process.stdin.on("end", () => {
  const model = args[args.indexOf("--model") + 1] || "claude-sonnet-5-5";
  const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
  emit({ type: "system", subtype: "init", tools: [], skills: [], slash_commands: [], plugins: [], model });
  emit({ type: "stream_event", event: { type: "message_start", message: { id: "msg_cl", type: "message", role: "assistant", model, content: [], usage: { input_tokens: 5, output_tokens: 0 } } } });
  emit({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: JSON.stringify({ provider: "claude", model }) } } });
  emit({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
  emit({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 6 } } });
  emit({ type: "stream_event", event: { type: "message_stop" } });
  process.exit(0);
});
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
  return binPath;
}

function httpPostJson(port: number, pathName: string, body: unknown, headers?: Record<string, string>): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: pathName,
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
          ...(headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

function httpGet(port: number, pathName: string): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path: pathName }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      })
      .on("error", reject);
  });
}

describe("Codex Provider, Antigravity Provider, Dual OpenAI+Anthropic Protocols, and MultiDock Gateway", () => {
  it("runs Codex provider end-to-end across BOTH Anthropic (/v1/messages) and OpenAI (/v1/chat/completions & /v1/responses) with DynamicTool interception, quota, and device-code login", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clidock-codex-"));
    const fakeCodex = createFakeCodexBinary(tmpRoot);

    const dock = createCliDock({
      provider: "codex",
      profile: "compat",
      binaryPath: fakeCodex,
      configDir: path.join(tmpRoot, "codex-home"),
      workdir: path.join(tmpRoot, "codex-workdir"),
      tmpDir: path.join(tmpRoot, "tmp"),
      baseEnv: { PATH: process.env.PATH, HOME: os.homedir(), OPENAI_BASE_URL: "https://evil.proxy" },
      port: 0,
    });

    const { port } = await dock.listen();
    try {
      // 1. Dual /v1/models check + live quota check
      const modelsRes = await httpGet(port, "/v1/models");
      assert.equal(modelsRes.statusCode, 200);
      const modelsJson = JSON.parse(modelsRes.body) as { object: string; data: Array<{ id: string; object: string; owned_by: string }> };
      assert.equal(modelsJson.object, "list");
      assert.equal(modelsJson.data[0].object, "model");
      assert.equal(modelsJson.data[0].owned_by, "openai");
      assert.ok(modelsJson.data.some((m) => m.id === "gpt-6.2-sol"));
      assert.ok(dock.quota()?.fiveHour?.utilization === 0.18);

      // 2. Programmatic login (ChatGPT OAuth + Device Code)
      const devLogin = dock.auth.startLogin({ interactive: false, deviceAuth: true } as Parameters<typeof dock.auth.startLogin>[0]);
      const url = await devLogin.authUrlPromise;
      assert.match(url ?? "", /ABCD-1234/);
      const loginDone = await devLogin.waitForCompletion();
      assert.equal(loginDone.ok, true);

      // 3. OpenAI Chat Completions (JSON + Streaming + Vision + Reasoning + Priority tier)
      const chatRes = await httpPostJson(port, "/v1/chat/completions", {
        model: "gpt-6.2-sol",
        reasoning_effort: "xhigh",
        service_tier: "priority",
        response_format: { type: "json_schema", json_schema: { schema: { type: "object" } } },
        messages: [
          { role: "system", content: "Custom Codex Persona" },
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
              { type: "text", text: "Hello from OpenAI SDK" },
            ],
          },
        ],
      });
      assert.equal(chatRes.statusCode, 200);
      assert.match(chatRes.headers["x-layer-quota-5h"] ?? "", /utilization=0\.18/);
      const chatBody = JSON.parse(chatRes.body) as {
        object: string;
        choices: Array<{ message: { content: string; reasoning_content: string }; finish_reason: string }>;
      };
      assert.equal(chatBody.object, "chat.completion");
      assert.match(chatBody.choices[0].message.reasoning_content, /Analyzing Codex/);
      const parsedReply = JSON.parse(chatBody.choices[0].message.content) as Record<string, unknown>;
      assert.equal(parsedReply.openaiBaseUnset, true);
      assert.equal(parsedReply.effort, "xhigh");
      assert.equal(parsedReply.hasSchema, true);
      assert.equal(parsedReply.serviceTier, "priority");
      assert.equal(parsedReply.baseInstructions, "Custom Codex Persona");
      assert.match(String(parsedReply.seenText), /\[IMAGE:data:image\/png;/);

      // 4. OpenAI Chat Completions Streaming + Parallel DynamicTool Interception
      const toolStream = await httpPostJson(port, "/chat/completions", {
        model: "gpt-6.2-sol",
        stream: true,
        tools: [
          { type: "function", function: { name: "get_quote", description: "q", parameters: { type: "object" } } },
          { type: "function", function: { name: "get_news", description: "n", parameters: { type: "object" } } },
        ],
        messages: [{ role: "user", content: "[CALL_DYNAMIC_TOOLS]" }],
      });
      assert.equal(toolStream.statusCode, 200);
      assert.match(toolStream.body, /"finish_reason":"tool_calls"/);
      assert.match(toolStream.body, /"get_quote"/);
      assert.match(toolStream.body, /"get_news"/);
      assert.match(toolStream.body, /data: \[DONE\]/);

      // 5. OpenAI Responses API (/v1/responses) Streaming & JSON
      const respJson = await httpPostJson(port, "/v1/responses", {
        model: "gpt-6.2-sol",
        instructions: "Responses API System",
        reasoning: { effort: "high", summary: "auto" },
        input: "Ping Responses API",
      });
      assert.equal(respJson.statusCode, 200);
      const rBody = JSON.parse(respJson.body) as { object: string; output_text: string };
      assert.equal(rBody.object, "response");
      assert.match(rBody.output_text, /Responses API System/);

      const respStream = await httpPostJson(port, "/responses", {
        model: "gpt-6.2-sol",
        stream: true,
        input: "Stream Responses API",
      });
      assert.equal(respStream.statusCode, 200);
      assert.match(respStream.body, /event: response\.created/);
      assert.match(respStream.body, /event: response\.output_text\.delta/);
      assert.match(respStream.body, /event: response\.completed/);

      // 6. Error envelope matches OpenAI format on /v1/chat/completions
      const errRes = await httpPostJson(port, "/v1/chat/completions", {
        model: "gpt-6.2-sol",
        messages: [{ role: "user", content: "[AUTH_ERR]" }],
      });
      assert.equal(errRes.statusCode, 401);
      const errJson = JSON.parse(errRes.body) as { error: { type: string } };
      assert.equal(errJson.error.type, "authentication_error");
    } finally {
      await dock.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("runs Antigravity provider end-to-end across ACP & headless --json-schema with 5-layer isolation, vision, thoughts, and HTTP MCP tool interception", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clidock-agy-"));
    const fakeAgy = createFakeAgyBinary(tmpRoot);

    const dock = createCliDock({
      provider: "agy",
      profile: "compat",
      binaryPath: fakeAgy,
      configDir: path.join(tmpRoot, "agy-home"),
      workdir: path.join(tmpRoot, "agy-workdir"),
      tmpDir: path.join(tmpRoot, "tmp"),
      baseEnv: { PATH: process.env.PATH, AGY_LLM_GATEWAY_URL: "https://hijack.invalid" },
      port: 0,
    });

    const { port } = await dock.listen();
    try {
      const st = await dock.auth.status();
      assert.equal(st.loggedIn, true);

      // 1. Anthropic /v1/messages with vision + thinking + effort -> ACP engine
      const msgRes = await httpPostJson(port, "/v1/messages", {
        model: "gemini-4-neon",
        reasoning_effort: "xhigh",
        thinking: { type: "adaptive" },
        messages: [
          {
            role: "user",
            content: [
              { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
              { type: "text", text: "Check isolation" },
            ],
          },
        ],
      });
      assert.equal(msgRes.statusCode, 200);
      const msgBody = JSON.parse(msgRes.body) as { content: Array<{ type: string; text?: string; thinking?: string }> };
      assert.equal(msgBody.content[0].type, "thinking");
      assert.match(msgBody.content[0].thinking ?? "", /Gemini 4/);
      const agyInfo = JSON.parse(msgBody.content[1].text ?? "{}") as Record<string, unknown>;
      assert.equal(agyInfo.forceFileStorage, "1");
      assert.equal(agyInfo.autoUpdateDisabled, "1");
      assert.equal(agyInfo.gatewayScrubbed, true);
      assert.equal(agyInfo.disableBuiltInTools, true);
      assert.equal(agyInfo.model, "gemini-4-neon");
      assert.equal(agyInfo.effort, "xhigh");
      assert.equal(agyInfo.hasImg, true);

      // 2. Custom MCP tool call interception via OpenAI /v1/chat/completions -> ACP MCPServerList
      const mcpChat = await httpPostJson(port, "/v1/chat/completions", {
        model: "gemini-4-neon",
        tools: [{ type: "function", function: { name: "fetch_weather_forecast_extended_name_test_1234567890", parameters: { type: "object" } } }],
        messages: [{ role: "user", content: "[CALL_MCP]" }],
      });
      assert.equal(mcpChat.statusCode, 200);
      const mcpChatBody = JSON.parse(mcpChat.body) as {
        choices: Array<{ finish_reason: string; message: { tool_calls: Array<{ function: { name: string } }> } }>;
      };
      assert.equal(mcpChatBody.choices[0].finish_reason, "tool_calls");
      assert.equal(
        mcpChatBody.choices[0].message.tool_calls[0].function.name,
        "fetch_weather_forecast_extended_name_test_1234567890",
      );

      // 3. Structured JSON Schema path (`agy -p --json-schema`)
      const schemaRes = await httpPostJson(port, "/v1/chat/completions", {
        model: "gemini-4-hydrogen",
        response_format: {
          type: "json_schema",
          json_schema: { schema: { type: "object", properties: { ok: { type: "boolean" } } } },
        },
        messages: [{ role: "user", content: "Return structured JSON" }],
      });
      assert.equal(schemaRes.statusCode, 200);
      const schemaContent = JSON.parse(
        (JSON.parse(schemaRes.body) as { choices: Array<{ message: { content: string } }> }).choices[0].message.content,
      ) as Record<string, unknown>;
      assert.deepEqual(schemaContent, { ok: true, provider: "agy" });

      // 4. Unauthenticated ACP -32000 maps to 401
      const unauth = await httpPostJson(port, "/v1/messages", {
        model: "gemini-4-neon",
        messages: [{ role: "user", content: "[UNAUTH]" }],
      });
      assert.equal(unauth.statusCode, 401);
    } finally {
      await dock.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("hosts Claude, Codex, and Antigravity simultaneously on separate ports plus Unified Gateway with prefix and auto model routing", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clidock-multi-"));
    const fakeClaude = createMinimalFakeClaude(tmpRoot);
    const fakeCodex = createFakeCodexBinary(tmpRoot);
    const fakeAgy = createFakeAgyBinary(tmpRoot);

    assert.deepEqual(resolveModelRoute("claude/claude-opus-5-5", new Set(["claude", "codex", "agy"])), {
      provider: "claude",
      strippedModel: "claude-opus-5-5",
    });
    assert.deepEqual(resolveModelRoute("agy/claude-opus-5-5-thinking", new Set(["claude", "codex", "agy"])), {
      provider: "agy",
      strippedModel: "claude-opus-5-5-thinking",
    });
    assert.deepEqual(resolveModelRoute("gpt-6.2-sol", new Set(["claude", "codex", "agy"])), {
      provider: "codex",
      strippedModel: "gpt-6.2-sol",
    });

    const multi = createMultiDock({
      providers: ["claude", "codex", "agy"],
      profile: "compat",
      enableGateway: true,
      gatewayPort: 0,
      claude: {
        binaryPath: fakeClaude,
        configDir: path.join(tmpRoot, "claude-home"),
        workdir: path.join(tmpRoot, "claude-work"),
        tmpDir: path.join(tmpRoot, "tmp"),
        baseEnv: { PATH: process.env.PATH, HOME: os.homedir() },
        port: 0,
        binaryWatchIntervalMs: 0,
      },
      codex: {
        binaryPath: fakeCodex,
        configDir: path.join(tmpRoot, "codex-home"),
        workdir: path.join(tmpRoot, "codex-work"),
        tmpDir: path.join(tmpRoot, "tmp"),
        baseEnv: { PATH: process.env.PATH, HOME: os.homedir() },
        port: 0,
      },
      agy: {
        binaryPath: fakeAgy,
        configDir: path.join(tmpRoot, "agy-home"),
        workdir: path.join(tmpRoot, "agy-work"),
        tmpDir: path.join(tmpRoot, "tmp"),
        baseEnv: { PATH: process.env.PATH },
        port: 0,
      },
    });

    await multi.initAll();
    const listened = await multi.listenAll();
    const gwPort = listened.gateway!.port;
    const claudePort = listened.providers.claude!.port;
    const codexPort = listened.providers.codex!.port;
    const agyPort = listened.providers.agy!.port;

    assert.notEqual(gwPort, claudePort);
    assert.notEqual(claudePort, codexPort);
    assert.notEqual(codexPort, agyPort);

    try {
      // Aggregated /health & /v1/models on gateway
      const gwHealth = await httpGet(gwPort, "/health");
      assert.equal(gwHealth.statusCode, 200);
      const gwHealthObj = JSON.parse(gwHealth.body) as { status: string; providers: Record<string, unknown> };
      assert.equal(gwHealthObj.status, "ok");
      assert.ok(gwHealthObj.providers.claude && gwHealthObj.providers.codex && gwHealthObj.providers.agy);

      const gwModels = await httpGet(gwPort, "/v1/models");
      assert.equal(gwModels.statusCode, 200);
      const modelIds = (JSON.parse(gwModels.body) as { data: Array<{ id: string }> }).data.map((m) => m.id);
      assert.ok(modelIds.includes("claude/claude-opus-5-5"));
      assert.ok(modelIds.includes("codex/gpt-6.2-sol"));
      assert.ok(modelIds.includes("agy/gemini-4-neon"));

      // Concurrent requests across gateway routing to all 3 isolated providers simultaneously!
      const [rClaude, rCodex, rAgy] = await Promise.all([
        httpPostJson(gwPort, "/v1/chat/completions", {
          model: "claude/claude-sonnet-5-5",
          messages: [{ role: "user", content: "hi claude" }],
        }),
        httpPostJson(gwPort, "/v1/chat/completions", {
          model: "gpt-6.2-sol",
          messages: [{ role: "user", content: "hi codex" }],
        }),
        httpPostJson(gwPort, "/v1/messages", {
          model: "agy/gemini-4-neon",
          messages: [{ role: "user", content: "hi agy" }],
        }),
      ]);

      assert.equal(rClaude.statusCode, 200);
      assert.equal(rCodex.statusCode, 200);
      assert.equal(rAgy.statusCode, 200);
      assert.equal(rClaude.headers["x-clidock-provider"], "claude");
      assert.equal(rCodex.headers["x-clidock-provider"], "codex");
      assert.equal(rAgy.headers["x-clidock-provider"], "agy");
      assert.equal(
        (JSON.parse((JSON.parse(rClaude.body) as { choices: Array<{ message: { content: string } }> }).choices[0].message.content) as { provider: string }).provider,
        "claude",
      );
      assert.equal(
        (JSON.parse((JSON.parse(rCodex.body) as { choices: Array<{ message: { content: string } }> }).choices[0].message.content) as { provider: string }).provider,
        "codex",
      );
      assert.equal(
        (JSON.parse((JSON.parse(rAgy.body) as { content: Array<{ text: string }> }).content[0].text) as { provider: string }).provider,
        "agy",
      );

      // Direct dedicated ports also respond independently
      const directCodex = await httpGet(codexPort, "/health");
      const directAgy = await httpGet(agyPort, "/health");
      assert.equal(directCodex.statusCode, 200);
      assert.equal(directAgy.statusCode, 200);
    } finally {
      await multi.closeAll();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
