import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createMultiDock } from "../../src/index.ts";
import { collectLiveMonitorSnapshot, renderMonitorDashboardFrame } from "../../src/tui/monitor_cli.ts";
import {
  CliDockInteractiveSession,
  applyTabCompletion,
  getSlashCommandSuggestions,
  parseKeyTokens,
  renderSlashCommandMenu,
} from "../../src/tui/terminal_ui.ts";
import { createPalette, visibleWidth } from "../../src/tui/usage_renderer.ts";

function makeFakeClaudeCli(dir: string): string {
  const p = path.join(dir, "fake-claude");
  const script = `#!/usr/bin/env node
const readline = require("node:readline");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("2.1.331 (Claude Code)"); process.exit(0); }
if (args.includes("auth") && args.includes("--help")) { console.log("login logout status --json --claudeai --console --sso --email"); process.exit(0); }
if (args.includes("auth") && args.includes("status")) {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email: "user@example.com", subscriptionType: "pro" }));
  process.exit(0);
}
if (args.includes("--help")) {
  console.log("--print --input-format --output-format --include-partial-messages --verbose --model --fallback-model --system-prompt --tools --allowed-tools --strict-mcp-config --mcp-config --setting-sources --settings --disable-slash-commands --max-turns --max-budget-usd --effort --json-schema --session-id --resume --fork-session --no-session-persistence");
  process.exit(0);
}
// Stage 2 hidden flag checks
for (const h of ["--system-prompt-file", "--thinking", "--max-thinking-tokens", "--thinking-display", "--max-turns", "--resume-session-at", "--advisor", "--task-budget"]) {
  if (args.length === 1 && args[0] === h) {
    process.stderr.write("error: option '" + h + " <value>' argument missing\\n");
    process.exit(1);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") {
    const sub = msg.request.subtype;
    if (sub === "initialize") {
      console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { commands: [] } } }));
    } else if (sub === "list_models") {
      console.log(JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: {
            models: [
              { value: "claude-opus-5-5", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
              { value: "claude-fable-5-2", resolvedModel: "claude-fable-5-2", displayName: "Fable 5.2", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] }
            ]
          }
        }
      }));
    } else if (sub === "get_usage") {
      console.log(JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: {
            subscription_type: "pro",
            rate_limits: {
              five_hour: { utilization: 18, resets_at: "2026-12-01T05:00:00Z" },
              seven_day: { utilization: 54, resets_at: "2026-12-05T05:00:00Z" },
              seven_day_opus: { utilization: 30, resets_at: "2026-12-05T05:00:00Z" },
              extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1250, decimal_places: 2, currency: "USD" }
            }
          }
        }
      }));
    } else if (sub === "end_session") {
      console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } }));
      process.exit(0);
    }
    return;
  }

  // Normal user message turn
  const modelIdx = args.indexOf("--model");
  const model = modelIdx !== -1 ? args[modelIdx + 1] : "claude-sonnet-5-5";
  console.log(JSON.stringify({ type: "system", subtype: "init", model, tools: [], skills: [], slash_commands: [], plugins: [] }));
  console.log(JSON.stringify({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed",
      unifiedWindows: {
        five_hour: { utilization: 0.18, resetsAt: 1796100000, status: "allowed" },
        seven_day: { utilization: 0.54, resetsAt: 1796500000, status: "allowed" }
      }
    }
  }));
  console.log(JSON.stringify({
    type: "stream_event",
    event: { type: "message_start", message: { id: "msg_sim_1", type: "message", role: "assistant", model, content: [], usage: { input_tokens: 45, output_tokens: 0, cache_read_input_tokens: 120 } } }
  }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Analyzing multimodal user input..." } } }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_stop", index: 0 } }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "CLAUDE_SIM_OK" } } }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_stop", index: 1 } }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { input_tokens: 45, output_tokens: 19, cache_read_input_tokens: 120 } } }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "message_stop" } }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
  process.exit(0);
});
`;
  fs.writeFileSync(p, script, { mode: 0o700 });
  fs.chmodSync(p, 0o700);
  return p;
}

function makeFakeCodexCli(dir: string): { binPath: string; seenAudioLogPath: string } {
  const p = path.join(dir, "fake-codex");
  const seenAudioLogPath = path.join(dir, "codex-seen-audio.json");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("codex-cli 0.172.0"); process.exit(0); }
if (args[0] === "login" && args.includes("--help")) { console.log("--device-auth --with-api-key"); process.exit(0); }
if (args.includes("--help")) { console.log("--config --model --sandbox"); process.exit(0); }
if (args.includes("--print-startup-config")) { console.log('{"appServerVersion":"0.172.0"}'); process.exit(0); }

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
  const notify = (method, params) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");

  if (req.method === "initialize") return reply({ serverInfo: { version: "0.172.0" } });
  if (req.method === "account/read") return reply({ userId: "u_1", account: { type: "chatgpt", email: "codex@example.com", planType: "pro" } });
  if (req.method === "model/list") {
    return reply({
      data: [
        { id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", inputModalities: ["text", "image", "audio"], supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }, { reasoningEffort: "xhigh" }] }
      ]
    });
  }
  if (req.method === "account/rateLimits/read") {
    return reply({
      ordinaryUsageAllowed: true,
      rateLimits: {
        planType: "pro",
        primary: { usedPercent: 12, resetsAt: 1796100000 },
        secondary: { usedPercent: 34, resetsAt: 1796500000 },
        credits: { hasCredits: true, balance: 250, unlimited: false }
      },
      rateLimitsByLimitId: {
        sol_fast: { limitName: "GPT-6.2-Sol Priority", normalModelSlug: "gpt-6.2-sol", primary: { usedPercent: 8, resetsAt: 1796100000 } }
      },
      rateLimitResetCredits: { availableCount: 2 }
    });
  }
  if (req.method === "account/tokenUsage/read") {
    return reply({ summary: { lifetimeTokens: 1450200, currentStreakDays: 9 } });
  }
  if (req.method === "thread/start") return reply({ thread: { id: "th_sim_1" } });
  if (req.method === "thread/unsubscribe") return reply({});
  if (req.method === "turn/start") {
    const inputs = req.params.input || [];
    const localAud = inputs.find((x) => x.type === "localAudio");
    if (localAud) {
      fs.writeFileSync(${JSON.stringify(seenAudioLogPath)}, JSON.stringify({ path: localAud.path, existedDuringTurn: fs.existsSync(localAud.path) }));
    }
    reply({ turn: { id: "tu_1" } });
    setTimeout(() => {
      notify("thread/tokenUsage/updated", { threadId: "th_sim_1", tokenUsage: { last: { inputTokens: 88, outputTokens: 24, cachedInputTokens: 30 } } });
      notify("item/reasoning/summaryTextDelta", { threadId: "th_sim_1", delta: "Processing audio & image..." });
      notify("item/agentMessage/delta", { threadId: "th_sim_1", delta: "CODEX_AUDIO_OK" });
      notify("turn/completed", { threadId: "th_sim_1", turn: { id: "tu_1", status: "completed" } });
    }, 15);
  }
});
`;
  fs.writeFileSync(p, script, { mode: 0o700 });
  fs.chmodSync(p, 0o700);
  return { binPath: p, seenAudioLogPath };
}

function makeFakeAgyCli(dir: string): string {
  const p = path.join(dir, "fake-agy");
  const script = `#!/usr/bin/env node
const readline = require("node:readline");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("agy version 1.5.16"); process.exit(0); }
if (args[0] === "acp" && args.includes("--help")) { console.log("--stdio --login --gemini-dir --include-default-customizations --disable-telemetry --sandbox"); process.exit(0); }
if (args.includes("--help")) { console.log("--print --input-format --output-format --disable-slash-commands --effort --json-schema --model --sandbox --settings"); process.exit(0); }
if (args[0] === "models") {
  console.log("gemini-4-carbon  Gemini 4 Carbon (Newly Unlocked)\\ngemini-4-neon    Gemini 4 Neon");
  process.exit(0);
}
if (args.some((a) => a.startsWith("--print=/usage") || a.startsWith("--print=/quota"))) {
  console.log(JSON.stringify({
    quotaSummary: {
      groups: [
        {
          displayName: "Gemini 4 Models",
          buckets: [
            { bucketId: "g4_carbon", displayName: "Gemini 4 Carbon", remainingFraction: 0.82, resetTime: "2026-12-01T06:00:00Z", refreshWindowLabel: "5h rolling" },
            { bucketId: "g4_neon", displayName: "Gemini 4 Neon", remainingFraction: 0.60, resetTime: "2026-12-01T06:00:00Z", refreshWindowLabel: "5h rolling" },
            { bucketId: "claude_legacy", displayName: "Claude 4 Legacy", remainingFraction: 0, disabled: true }
          ]
        }
      ]
    },
    availableCredits: { creditAmount: 750 }
  }));
  process.exit(0);
}

// ACP stdio server
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
  const notify = (method, params) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");

  if (req.method === "initialize") return reply({ protocolVersion: 1 });
  if (req.method === "session/new") return reply({ sessionId: "sess_agy_1" });
  if (req.method === "session/set_model" || req.method === "session/set_config_option" || req.method === "session/close") return reply({});
  if (req.method === "session/prompt") {
    const blocks = req.params.prompt || [];
    const hasAudio = blocks.some((b) => b.type === "audio");
    notify("session/update", { sessionId: "sess_agy_1", update: { sessionUpdate: "usage_update", used: 64 } });
    notify("session/update", { sessionId: "sess_agy_1", update: { sessionUpdate: "agent_thought_chunk", content: { text: "Checking Carbon bucket..." } } });
    notify("session/update", { sessionId: "sess_agy_1", update: { sessionUpdate: "agent_message_chunk", content: { text: hasAudio ? "AGY_CARBON_AUDIO_OK" : "AGY_CARBON_OK" } } });
    return reply({ stopReason: "end_turn" });
  }
});
`;
  fs.writeFileSync(p, script, { mode: 0o700 });
  fs.chmodSync(p, 0o700);
  return p;
}

describe("Simulated End-User Workflows: Profile Discovery, Dynamic Quotas, Multimodal Audio, TUI Commands & Live Monitor", () => {
  it("simulates Cherry Studio, OpenAI Responses audio/vision/PDF, dynamic Carbon/Opus/Codex quotas, /commands & live monitor end-to-end", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clidock-usersim-"));
    const claudeBin = makeFakeClaudeCli(tmpRoot);
    const codexFake = makeFakeCodexCli(tmpRoot);
    const agyBin = makeFakeAgyCli(tmpRoot);

    const multi = createMultiDock({
      providers: ["claude", "codex", "agy"],
      profile: "compat",
      enableGateway: true,
      gatewayPort: 0,
      claude: {
        binaryPath: claudeBin,
        configDir: path.join(tmpRoot, "claude-home"),
        workdir: path.join(tmpRoot, "claude-work"),
        tmpDir: path.join(tmpRoot, "tmp"),
        port: 0,
        binaryWatchIntervalMs: 0,
      },
      codex: {
        binaryPath: codexFake.binPath,
        configDir: path.join(tmpRoot, "codex-home"),
        workdir: path.join(tmpRoot, "codex-work"),
        tmpDir: path.join(tmpRoot, "tmp"),
        port: 0,
      },
      agy: {
        binaryPath: agyBin,
        configDir: path.join(tmpRoot, "agy-home"),
        workdir: path.join(tmpRoot, "agy-work"),
        tmpDir: path.join(tmpRoot, "tmp"),
        port: 0,
      },
    });

    const snaps = await multi.initAll();
    const listens = await multi.listenAll();

    try {
      const gwUrl = listens.gateway!.url;
      const gwPort = listens.gateway!.port;

      // 1. Root connectivity banner (GET / and GET /v1)
      const rootRes = await fetch(`${gwUrl}/v1`);
      assert.equal(rootRes.status, 200);
      const rootJson = (await rootRes.json()) as Record<string, unknown>;
      assert.equal(rootJson.name, "clidock");

      // 2. Profile Discovery Endpoint (`GET /v1/clidock/profile?refresh=true`)
      const profRes = await fetch(`${gwUrl}/v1/clidock/profile?refresh=true`);
      assert.equal(profRes.status, 200);
      const profile = (await profRes.json()) as Record<string, unknown>;
      assert.equal(profile.object, "clidock.profile");
      assert.equal(profile.mode, "gateway");

      const quotas = profile.quotas as Record<string, { buckets: Array<{ label: string; disabled?: boolean }>; credits?: { label: string } }>;
      // Verify Claude zero-token control_request get_usage buckets + extra_usage
      assert.ok(quotas.claude.buckets.some((b) => b.label.includes("Current Session")));
      assert.ok(quotas.claude.buckets.some((b) => b.label.includes("Weekly Opus")));
      assert.match(quotas.claude.credits?.label ?? "", /\$12\.50 \/ \$50\.00 USD/);

      // Verify Codex dynamic rateLimitsByLimitId + reset passes
      assert.ok(quotas.codex.buckets.some((b) => b.label.includes("GPT-6.2-Sol Priority")));
      assert.match(quotas.codex.credits?.label ?? "", /Credits Balance: 250 \(\+2 reset passes\)/);

      // Verify Antigravity dynamic Gemini 4 Carbon bucket + Disabled bucket + AI Credits
      assert.ok(quotas.agy.buckets.some((b) => b.label === "Gemini 4 Carbon"));
      assert.ok(quotas.agy.buckets.some((b) => b.label === "Claude 4 Legacy" && b.disabled === true));
      assert.match(quotas.agy.credits?.label ?? "", /Available AI Credits: 750/);

      // 3. Simulate Cherry Studio streaming OpenAI Chat Completion with thinking, image, and null max_tokens
      const cherryRes = await fetch(`${gwUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CliDock-Effort": "high",
        },
        body: JSON.stringify({
          model: "claude/claude-opus-5-5",
          stream: true,
          enable_thinking: true,
          temperature: 0.6,
          max_tokens: null,
          messages: [
            { role: "system", content: "You are helpful." },
            {
              role: "user",
              content: [
                { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" } },
                { type: "text", text: "Describe this pixel." },
              ],
            },
          ],
        }),
      });
      assert.equal(cherryRes.status, 200);
      const cherrySse = await cherryRes.text();
      assert.match(cherrySse, /reasoning_content/);
      assert.match(cherrySse, /CLAUDE_SIM_OK/);

      // 4. Simulate OpenAI Chat with Voice/Audio (`input_audio`) routed to Codex (`localAudio` temp file + cleanup!)
      const fakeWavB64 = Buffer.from("RIFF$\x00\x00\x00WAVEfmt ").toString("base64");
      const codexAudioRes = await fetch(`${gwUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "codex/gpt-6.2-sol",
          reasoning_effort: "xhigh",
          messages: [
            {
              role: "user",
              content: [
                { type: "input_audio", input_audio: { data: fakeWavB64, format: "wav" } },
                { type: "text", text: "Transcribe and answer this voice note." },
              ],
            },
          ],
        }),
      });
      assert.equal(codexAudioRes.status, 200);
      const codexJson = (await codexAudioRes.json()) as { choices: Array<{ message: { content: string } }> };
      assert.equal(codexJson.choices[0].message.content, "CODEX_AUDIO_OK");

      const seenAudio = JSON.parse(fs.readFileSync(codexFake.seenAudioLogPath, "utf8")) as {
        path: string;
        existedDuringTurn: boolean;
      };
      assert.equal(seenAudio.existedDuringTurn, true, "Temp audio file must exist during Codex turn");
      assert.equal(fs.existsSync(seenAudio.path), false, "Temp audio file must be unlinked immediately after turn");

      // 5. Simulate OpenAI Responses API with Audio + PDF routed to Antigravity `gemini-4-carbon`
      const agyResp = await fetch(`${gwUrl}/v1/responses`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "agy/gemini-4-carbon",
          reasoning: { effort: "high" },
          input: [
            {
              role: "user",
              content: [
                { type: "input_audio", input_audio: { data: fakeWavB64, format: "wav" } },
                { type: "input_file", file_data: `data:application/pdf;base64,${Buffer.from("%PDF-1.4").toString("base64")}` },
                { type: "input_text", text: "Check audio and PDF on Gemini 4 Carbon." },
              ],
            },
          ],
        }),
      });
      assert.equal(agyResp.status, 200);
      const agyRespJson = (await agyResp.json()) as { output_text: string };
      assert.equal(agyRespJson.output_text, "AGY_CARBON_AUDIO_OK");

      // 6. Test `/v1/clidock/logs` & `/v1/clidock/usage`
      const logsHttp = await fetch(`${gwUrl}/v1/clidock/logs?only_llm=true`);
      assert.equal(logsHttp.status, 200);
      const logsBody = (await logsHttp.json()) as { count: number; data: Array<{ seq: number; attachments: unknown[] }> };
      assert.equal(logsBody.count, 3);

      // 7. Test Interactive TUI Slash Commands (`/usage`, `/logs`, `/open <#>`, `/models`, `/status`, `/help`)
      const tui = new CliDockInteractiveSession({
        providers: (["claude", "codex", "agy"] as const).map((id) => ({
          id,
          dock: multi.docks.get(id)!,
          listen: listens.providers[id]!,
          binaryVersion: snaps[id].binaryVersion,
        })),
        gateway: { dock: multi.gateway!, listen: listens.gateway! },
        telemetry: multi.telemetry,
        enableColor: false,
        onShutdown: async () => {},
      });

      const helpOut = await tui.executeCommand("/help");
      assert.match(helpOut.output, /\/usage/);
      assert.match(helpOut.output, /\/open <#>/);

      const usageOut = await tui.executeCommand("/usage");
      assert.match(usageOut.output, /Gemini 4 Carbon/);
      assert.match(usageOut.output, /Weekly Opus Limit/);
      assert.match(usageOut.output, /GPT-6\.2-Sol Priority/);
      assert.match(usageOut.output, /1,450,200 lifetime tokens/);

      const logsOut = await tui.executeCommand("/logs");
      assert.match(logsOut.output, /POST \/v1\/chat\/completions/);
      assert.match(logsOut.output, /POST \/v1\/responses/);

      // Inspect exact audio+PDF request via `/open`
      const targetSeq = logsBody.data[2].seq;
      const openOut = await tui.executeCommand(`/open ${targetSeq}`);
      assert.match(openOut.output, /Multimodal Attachments \(2\)/);
      assert.match(openOut.output, /\[AUDIO\] audio\/wav/);
      assert.match(openOut.output, /\[DOCUMENT\] application\/pdf/);
      assert.match(openOut.output, /AGY_CARBON_AUDIO_OK/);

      const modelsOut = await tui.executeCommand("/models agy carbon");
      assert.match(modelsOut.output, /gemini-4-carbon/);

      const statusOut = await tui.executeCommand("/status");
      assert.match(statusOut.output, /Claude Code/);
      assert.match(statusOut.output, /OpenAI Codex/);
      assert.match(statusOut.output, /Google Antigravity/);

      // 8. Test Standalone Monitor (`collectLiveMonitorSnapshot` + `renderMonitorDashboardFrame`)
      const monSnap = await collectLiveMonitorSnapshot({
        host: "127.0.0.1",
        ports: [gwPort],
        refreshQuotas: false,
        enableColor: false,
      });
      assert.equal(monSnap.source, "live_server");
      assert.equal(monSnap.telemetry.llmRequests, 3);
      const monFrame = renderMonitorDashboardFrame(monSnap, false);
      assert.match(monFrame, /CliDock Live Monitor/);
      assert.match(monFrame, /Gemini 4 Carbon/);

      // 9. Verify exact Terminal Box Boundings (every line identical visibleWidth, zero OSC 8 artifacts)
      const colorTui = new CliDockInteractiveSession({
        providers: [
          {
            id: "claude",
            dock: multi.docks.get("claude")!,
            listen: listens.providers.claude!,
            binaryVersion: snaps.claude.binaryVersion,
          },
        ],
        telemetry: multi.telemetry,
        enableColor: true,
        onShutdown: async () => {},
      });
      for (const banner of [tui.renderBanner(), colorTui.renderBanner()]) {
        assert.equal(banner.includes("\x1b]8;;"), false, "Must never emit OSC 8 hyperlink sequences");
        const bannerLines = banner.split("\n");
        const expectedWidth = visibleWidth(bannerLines[0]);
        assert.ok(expectedWidth >= 70);
        for (const ln of bannerLines) {
          assert.equal(visibleWidth(ln), expectedWidth, `Banner line width mismatch: ${JSON.stringify(ln)}`);
        }
      }

      // 10. Verify Claude-Code-style live `/` command filtering & `/open ` log preview filtering
      const ctxAll = tui.getSuggestionContext();
      const allSlash = getSlashCommandSuggestions("/", ctxAll);
      assert.equal(allSlash.length, 14);
      assert.ok(allSlash.some((s) => s.command === "/reload"));
      assert.ok(allSlash.some((s) => s.command === "/install"));

      const loSlash = getSlashCommandSuggestions("/lo", ctxAll);
      assert.deepEqual(
        loSlash.map((s) => s.command),
        ["/logs", "/login", "/logout", "/install", "/reload"],
      );

      const loginSubs = getSlashCommandSuggestions("/login ", ctxAll);
      assert.ok(loginSubs.some((s) => s.command === "/login claude"));
      assert.ok(loginSubs.some((s) => s.command === "/login codex --device"));
      assert.ok(loginSubs.some((s) => s.command === "/login agy"));

      const openSubs = getSlashCommandSuggestions("/open ", ctxAll);
      assert.equal(openSubs.length, 3, "Should list the 3 recent captured LLM requests live");
      assert.match(openSubs[0].command, /^\/open \d+$/);

      // Verify slash menu box borders also have 100% identical visibleWidth across every line
      const palette = createPalette(true);
      for (const q of ["/", "/lo", "/login ", "/open ", "/zzz_no_match"]) {
        const suggs = getSlashCommandSuggestions(q, ctxAll);
        const menuLines = renderSlashCommandMenu(q, suggs, 0, palette);
        assert.ok(menuLines.length >= 3);
        const menuW = visibleWidth(menuLines[0]);
        for (const mln of menuLines) {
          assert.equal(visibleWidth(mln), menuW, `Slash menu width mismatch on '${q}': ${JSON.stringify(mln)}`);
        }
      }

      // 11. Verify instant Tab completion (`applyTabCompletion`)
      assert.equal(applyTabCompletion("/us", 0, ctxAll).completed, "/usage");
      assert.equal(applyTabCompletion("/usage", 0, ctxAll).completed, "/usage ");
      assert.equal(applyTabCompletion("mod", 0, ctxAll).completed, "/models");
      assert.equal(
        applyTabCompletion("/lo", 1, colorTui.getSuggestionContext()).completed,
        "/login claude",
        "Single-provider session completes /login directly to '/login claude'",
      );

      // 12. Verify raw key tokenizer & in-flight command cancellation (Esc / Ctrl+C / Backspace)
      const toks = parseKeyTokens("\x1b[B\t\x7f\x1b\x03");
      assert.deepEqual(
        toks.map((t) => t.type),
        ["down", "tab", "backspace", "esc", "ctrl_c"],
      );

      const abortCtrl = new AbortController();
      const slowUpdateTui = new CliDockInteractiveSession({
        providers: [
          {
            id: "claude",
            dock: multi.docks.get("claude")!,
            listen: listens.providers.claude!,
            binaryVersion: snaps.claude.binaryVersion,
          },
        ],
        telemetry: multi.telemetry,
        enableColor: false,
        onUpdateBinaries: () => new Promise<string>((r) => setTimeout(() => r("done"), 10_000)),
        onShutdown: async () => {},
      });
      setTimeout(() => abortCtrl.abort(), 25);
      const cancelledRes = await slowUpdateTui.executeCommand("/update", { signal: abortCtrl.signal });
      assert.equal(cancelledRes.cancelled, true);
      assert.match(cancelledRes.output, /Cancelled/);
    } finally {
      await multi.closeAll();
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it("reuses warm ACP/Codex sessions across multi-turn Cherry Studio chats, surfaces cached/reasoning tokens, and parses agy 1.5.18 /usage + /credits", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clidock-warmpool-"));
    const agyStatsPath = path.join(tmpRoot, "agy-stats.json");
    const codexStatsPath = path.join(tmpRoot, "codex-stats.json");

    const agyBin = path.join(tmpRoot, "fake-agy-1518");
    fs.writeFileSync(
      agyBin,
      `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("1.5.18"); process.exit(0); }
if (args[0] === "acp" && args.includes("--help")) { console.log("--stdio --login --gemini-dir --include-default-customizations --disable-telemetry --sandbox --agent"); process.exit(0); }
if (args.includes("--help")) { console.log("--print --input-format --output-format --disable-slash-commands --effort --json-schema --model --sandbox --settings --agent"); process.exit(0); }
if (args[0] === "models") { console.log("gemini-4-neon-high  Gemini 4 Neon (High)"); process.exit(0); }
if (args.includes("--print=/usage")) {
  console.log(JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 3.8 Flash",
            buckets: [
              { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.96, reset_time: "2026-12-03T07:57:20Z" },
              { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.85, reset_time: "2026-11-26T12:57:20Z" }
            ]
          },
          {
            name: "Claude and GPT models",
            description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B",
            buckets: [
              { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
              { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }
            ]
          }
        ]
      }
    }
  }));
  process.exit(0);
}
if (args.includes("--print=/credits")) {
  console.log(JSON.stringify({
    status: "SUCCESS",
    command: { name: "credits", data: { remaining_credits: 0, upgrade_uri: "https://antigravity.google/g1-upgrade" } }
  }));
  process.exit(0);
}

let newSessionCount = 0;
const promptsSeen = [];
const agentIdx = args.indexOf("--agent");
const activeAgent = agentIdx !== -1 ? args[agentIdx + 1] : null;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
  const notify = (method, params) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");

  if (req.method === "initialize") return reply({ protocolVersion: 1 });
  if (req.method === "session/new") {
    newSessionCount += 1;
    return reply({ sessionId: "sess_warm_" + newSessionCount });
  }
  if (req.method === "session/set_model" || req.method === "session/set_config_option" || req.method === "session/close") return reply({});
  if (req.method === "session/prompt") {
    const blocks = req.params.prompt || [];
    const textJoined = blocks.map((b) => b.text || "").join("\\n");
    promptsSeen.push({ sessionId: req.params.sessionId, textJoined, activeAgent });
    fs.writeFileSync(${JSON.stringify(agyStatsPath)}, JSON.stringify({ newSessionCount, promptsSeen }));

    if (textJoined.includes("TRIGGER_QUOTA_BANNER")) {
      notify("session/update", {
        sessionId: req.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { text: "\\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h15m20s.\\n" }
        }
      });
      return reply({
        stopReason: "end_turn",
        usage: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 0 }
      });
    }
    if (textJoined.includes("TRIGGER_REAL_WARNING_PREFIX")) {
      notify("session/update", {
        sessionId: req.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { text: "⚠ Beware of dividing by zero." } }
      });
      return reply({
        stopReason: "end_turn",
        usage: { inputTokens: 15, outputTokens: 8, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 23 }
      });
    }
    const isSecondTurn = promptsSeen.length >= 2;
    const replyText = isSecondTurn ? "I am Gemini 4 Neon." : "Hi! How can I help you today?";
    notify("session/update", { sessionId: req.params.sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { text: "Brief thought." } } });
    notify("session/update", { sessionId: req.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: replyText } } });
    return reply({
      stopReason: "end_turn",
      usage: {
        inputTokens: isSecondTurn ? 32 : 416,
        outputTokens: isSecondTurn ? 28 : 24,
        cachedReadTokens: isSecondTurn ? 440 : 0,
        cachedWriteTokens: 0,
        thoughtTokens: 12,
        totalTokens: isSecondTurn ? 500 : 440
      }
    });
  }
});
`,
      { mode: 0o700 },
    );

    const codexBin = path.join(tmpRoot, "fake-codex-warm");
    fs.writeFileSync(
      codexBin,
      `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("codex-cli 0.172.0"); process.exit(0); }
if (args[0] === "login" && args.includes("--help")) { console.log("--device-auth --with-api-key"); process.exit(0); }
if (args.includes("--help")) { console.log("--config --model --sandbox"); process.exit(0); }
if (args.includes("--print-startup-config")) { console.log('{"appServerVersion":"0.172.0"}'); process.exit(0); }

let threadStartCount = 0;
const turnsSeen = [];
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
  const notify = (method, params) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");

  if (req.method === "initialize") return reply({ serverInfo: { version: "0.172.0" } });
  if (req.method === "account/read") return reply({ userId: "u_1", account: { type: "chatgpt", email: "codex@example.com", planType: "pro" } });
  if (req.method === "model/list") return reply({ data: [{ id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" }] });
  if (req.method === "account/rateLimits/read" || req.method === "account/tokenUsage/read") return reply({});
  if (req.method === "thread/start") {
    threadStartCount += 1;
    return reply({ thread: { id: "th_warm_" + threadStartCount } });
  }
  if (req.method === "thread/unsubscribe") return reply({});
  if (req.method === "turn/start") {
    const textJoined = (req.params.input || []).map((x) => x.text || "").join("\\n");
    turnsSeen.push({ threadId: req.params.threadId, textJoined });
    fs.writeFileSync(${JSON.stringify(codexStatsPath)}, JSON.stringify({ threadStartCount, turnsSeen }));
    const isSecond = turnsSeen.length >= 2;
    const outText = isSecond ? "Codex Turn 2 OK" : "Codex Turn 1 OK";
    reply({ turn: { id: "tu_" + turnsSeen.length } });
    setTimeout(() => {
      notify("thread/tokenUsage/updated", {
        threadId: req.params.threadId,
        tokenUsage: { last: { inputTokens: isSecond ? 520 : 400, outputTokens: 20, cachedInputTokens: isSecond ? 480 : 0, reasoningOutputTokens: 8 } }
      });
      notify("item/agentMessage/delta", { threadId: req.params.threadId, delta: outText });
      notify("turn/completed", { threadId: req.params.threadId, turn: { id: "tu_" + turnsSeen.length, status: "completed" } });
    }, 10);
  }
});
`,
      { mode: 0o700 },
    );

    const agyHome = path.join(tmpRoot, "agy-home");
    const agyLogDir = path.join(agyHome, ".gemini", "antigravity-cli", "log");
    fs.mkdirSync(agyLogDir, { recursive: true });
    fs.writeFileSync(path.join(agyLogDir, "cli-test.log"), "I1126 server_oauth.go:221] applyAuthResult: email=dev@example.com, authMethod=consumer\n");

    const multi = createMultiDock({
      providers: ["codex", "agy"],
      profile: "compat",
      enableGateway: true,
      gatewayPort: 0,
      codex: {
        binaryPath: codexBin,
        configDir: path.join(tmpRoot, "codex-home"),
        workdir: path.join(tmpRoot, "codex-work"),
        tmpDir: path.join(tmpRoot, "tmp"),
        port: 0,
      },
      agy: {
        binaryPath: agyBin,
        configDir: agyHome,
        workdir: path.join(tmpRoot, "agy-work"),
        tmpDir: path.join(tmpRoot, "tmp"),
        port: 0,
      },
    });

    const snaps = await multi.initAll();
    const listens = await multi.listenAll();

    try {
      assert.equal(snaps.agy.versionState, "KNOWN_COMPATIBLE", "agy 1.5.18 must be KNOWN_COMPATIBLE");
      assert.equal(
        fs.existsSync(path.join(agyHome, ".gemini", "config", "agents", "clidock-api.md")),
        true,
        "Must seed clean clidock-api.md custom agent with excludeDefaultComponents: true",
      );
      assert.equal(
        fs.existsSync(path.join(tmpRoot, "agy-work", ".git", "HEAD")),
        true,
        "Must create .git barrier in agy-work",
      );
      assert.equal(
        fs.existsSync(path.join(tmpRoot, "codex-work", ".git", "HEAD")),
        true,
        "Must create .git barrier in codex-work",
      );

      const gwUrl = listens.gateway!.url;
      const cherryTools = [
        { type: "function", function: { name: "fs_read", description: "Read file", parameters: { type: "object", properties: {} } } },
      ];

      // Turn 1 on Antigravity (Cherry Studio format with MCP tools)
      const t1Res = await fetch(`${gwUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "agy/gemini-4-neon-high",
          reasoning_effort: "high",
          tools: cherryTools,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      assert.equal(t1Res.status, 200);
      assert.equal(t1Res.headers.get("x-clidock-session"), "miss");
      const t1Json = (await t1Res.json()) as {
        choices: Array<{ message: { content: string } }>;
        usage: { prompt_tokens: number; completion_tokens: number; prompt_tokens_details: { cached_tokens: number } };
      };
      assert.equal(t1Json.choices[0].message.content, "Hi! How can I help you today?");
      assert.equal(t1Json.usage.prompt_tokens, 416);
      assert.equal(t1Json.usage.completion_tokens, 24);
      assert.equal(t1Json.usage.prompt_tokens_details.cached_tokens, 0);

      // Turn 2 on Antigravity (Cherry Studio omits reasoning_content on prior assistant msg, keeps tools!)
      const t2Res = await fetch(`${gwUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "agy/gemini-4-neon-high",
          reasoning_effort: "low",
          tools: cherryTools,
          messages: [
            { role: "user", content: "hi" },
            { role: "assistant", content: "Hi! How can I help you today?" },
            { role: "user", content: "what model are you?" },
          ],
        }),
      });
      assert.equal(t2Res.status, 200);
      assert.equal(t2Res.headers.get("x-clidock-session"), "hit", "Turn 2 must hit WarmSessionPool!");
      const t2Json = (await t2Res.json()) as {
        choices: Array<{ message: { content: string } }>;
        usage: {
          prompt_tokens: number;
          completion_tokens: number;
          prompt_tokens_details: { cached_tokens: number };
          completion_tokens_details: { reasoning_tokens: number };
        };
      };
      assert.equal(t2Json.choices[0].message.content, "I am Gemini 4 Neon.");
      assert.equal(t2Json.usage.prompt_tokens, 32 + 440, "OpenAI prompt_tokens = uncached + cached");
      assert.equal(t2Json.usage.prompt_tokens_details.cached_tokens, 440);
      assert.equal(t2Json.usage.completion_tokens, 28);
      assert.equal(t2Json.usage.completion_tokens_details.reasoning_tokens, 12);

      const agyStats = JSON.parse(fs.readFileSync(agyStatsPath, "utf8")) as {
        newSessionCount: number;
        promptsSeen: Array<{ sessionId: string; textJoined: string; activeAgent: string }>;
      };
      assert.equal(agyStats.newSessionCount, 1, "session/new must only run ONCE across both turns");
      assert.equal(agyStats.promptsSeen[0].activeAgent, "clidock-api");
      assert.equal(agyStats.promptsSeen[1].textJoined, "what model are you?", "Turn 2 must send ONLY the new delta message!");

      // Turn 1 & Turn 2 on Codex (verify WarmSessionPool thread reuse + cachedInputTokens math!)
      const c1 = await fetch(`${gwUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "codex/gpt-6.2-sol", messages: [{ role: "user", content: "hello codex" }] }),
      });
      assert.equal(c1.headers.get("x-clidock-session"), "miss");
      const c1Json = (await c1.json()) as { choices: Array<{ message: { content: string } }> };

      const c2 = await fetch(`${gwUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "codex/gpt-6.2-sol",
          messages: [
            { role: "user", content: "hello codex" },
            { role: "assistant", content: c1Json.choices[0].message.content },
            { role: "user", content: "follow up question" },
          ],
        }),
      });
      assert.equal(c2.headers.get("x-clidock-session"), "hit", "Codex Turn 2 must reuse warm thread!");
      const c2Json = (await c2.json()) as {
        usage: { prompt_tokens: number; prompt_tokens_details: { cached_tokens: number }; completion_tokens_details: { reasoning_tokens: number } };
      };
      assert.equal(c2Json.usage.prompt_tokens, 520, "Must not double-count cachedInputTokens on Codex");
      assert.equal(c2Json.usage.prompt_tokens_details.cached_tokens, 480);
      assert.equal(c2Json.usage.completion_tokens_details.reasoning_tokens, 8);

      const codexStats = JSON.parse(fs.readFileSync(codexStatsPath, "utf8")) as {
        threadStartCount: number;
        turnsSeen: Array<{ threadId: string; textJoined: string }>;
      };
      assert.equal(codexStats.threadStartCount, 1, "thread/start must only run ONCE across both turns");
      assert.equal(codexStats.turnsSeen[1].textJoined, "follow up question");

      // Verify refined Antigravity `/usage` rendering (`Gemini Models · 5-Hour`, `Claude & GPT · Weekly`, `starts on 1st use`, email, AI Credits)
      const tui = new CliDockInteractiveSession({
        providers: [
          {
            id: "agy",
            dock: multi.docks.get("agy")!,
            listen: listens.providers.agy!,
            binaryVersion: snaps.agy.binaryVersion,
          },
        ],
        telemetry: multi.telemetry,
        enableColor: false,
        onShutdown: async () => {},
      });
      const usageRendered = await tui.executeCommand("/usage");
      assert.match(usageRendered.output, /dev@example\.com/);
      assert.match(usageRendered.output, /Gemini Models: Gemini 4 Neon, Gemini 4 Carbon/);
      assert.match(usageRendered.output, /Gemini Models · 5-Hour/);
      assert.match(usageRendered.output, /Gemini Models · Weekly/);
      assert.match(usageRendered.output, /Claude & GPT · 5-Hour/);
      assert.match(usageRendered.output, /starts on 1st use/);
      assert.match(usageRendered.output, /AI Credits: 0 remaining/);

      // Verify Antigravity `⚠ Individual quota reached...` notice translates to HTTP 429 + Retry-After,
      // while genuine assistant text starting with `⚠` (non-zero usage) still streams normally!
      const quotaErrRes = await fetch(`${gwUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "agy/gemini-4-neon", messages: [{ role: "user", content: "TRIGGER_QUOTA_BANNER" }] }),
      });
      assert.equal(quotaErrRes.status, 429);
      assert.equal(quotaErrRes.headers.get("retry-after"), "8120");
      const quotaErrJson = (await quotaErrRes.json()) as { error: { type: string; message: string } };
      assert.equal(quotaErrJson.error.type, "rate_limit_error");
      assert.match(quotaErrJson.error.message, /Individual quota reached/i);

      const warnOkRes = await fetch(`${gwUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "agy/gemini-4-neon", messages: [{ role: "user", content: "TRIGGER_REAL_WARNING_PREFIX" }] }),
      });
      assert.equal(warnOkRes.status, 200);
      const warnOkJson = (await warnOkRes.json()) as { choices: Array<{ message: { content: string } }> };
      assert.equal(warnOkJson.choices[0].message.content, "⚠ Beware of dividing by zero.");
    } finally {
      await multi.closeAll();
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
