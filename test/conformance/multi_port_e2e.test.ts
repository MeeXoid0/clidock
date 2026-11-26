import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createMultiDock } from "../../src/index.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(THIS_DIR, "../..");
const BIN_DIR = path.join(PROJECT_ROOT, "bin");

function httpReq(
  port: number,
  method: string,
  pathName: string,
  body?: unknown,
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: pathName,
        headers: payload
          ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }
          : {},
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
    if (payload) req.write(payload);
    req.end();
  });
}

describe("Live Multi-Port E2E Conformance Across Real ./bin/{claude,codex,agy} Binaries", () => {
  it("boots Claude, Codex (0.172.0), and Antigravity (1.5.x) simultaneously + Unified Gateway, verifies real catalogs, dual protocols, and clean shutdown", async () => {
    const hasClaude = fs.existsSync(path.join(BIN_DIR, "claude"));
    const hasCodex = fs.existsSync(path.join(BIN_DIR, "codex"));
    const hasAgy = fs.existsSync(path.join(BIN_DIR, "agy"));
    assert.equal(hasClaude && hasCodex && hasAgy, true, "Expected ./bin/claude, ./bin/codex, and ./bin/agy to be pinned");

    const multi = createMultiDock({
      providers: ["claude", "codex", "agy"],
      profile: "compat",
      projectRoot: PROJECT_ROOT,
      enableGateway: true,
      gatewayPort: 0,
      enableControlApi: true,
      apiKey: undefined,
      claude: { port: 0, binaryWatchIntervalMs: 0 },
      codex: { port: 0, binaryWatchIntervalMs: 0 },
      agy: { port: 0, binaryWatchIntervalMs: 0 },
    });

    try {
      const snaps = await multi.initAll();
      assert.equal(snaps.claude.status !== "unhealthy", true);
      assert.equal(snaps.codex.status, "ok");
      assert.equal(snaps.codex.binaryVersion, "0.172.0");
      assert.equal(snaps.agy.status, "ok");
      assert.match(snaps.agy.binaryVersion ?? "", /^1\.5\.\d+$/);
      assert.equal(snaps.agy.versionState, "KNOWN_COMPATIBLE");

      const listened = await multi.listenAll();
      const gwPort = listened.gateway!.port;
      const claudePort = listened.providers.claude!.port;
      const codexPort = listened.providers.codex!.port;
      const agyPort = listened.providers.agy!.port;

      // 1. Verify individual /health & /v1/models on all 4 live loopback ports
      const [hGw, hClaude, hCodex, hAgy] = await Promise.all([
        httpReq(gwPort, "GET", "/health"),
        httpReq(claudePort, "GET", "/health"),
        httpReq(codexPort, "GET", "/health"),
        httpReq(agyPort, "GET", "/health"),
      ]);
      assert.equal(hGw.statusCode, 200);
      assert.equal(hClaude.statusCode, 200);
      assert.equal(hCodex.statusCode, 200);
      assert.equal(hAgy.statusCode, 200);

      // 2. Real Codex app-server live model/list verification
      const codexModelsRes = await httpReq(codexPort, "GET", "/v1/models");
      assert.equal(codexModelsRes.statusCode, 200);
      const codexModels = JSON.parse(codexModelsRes.body) as { object: string; data: Array<{ id: string }> };
      assert.equal(codexModels.object, "list");
      assert.ok(codexModels.data.some((m) => m.id === "gpt-6.2-sol"));

      // 3. Real Antigravity models & auth boundary check
      const agyAuth = await multi.docks.get("agy")!.auth.status();
      if (!agyAuth.loggedIn) {
        const agyUnauthChat = await httpReq(agyPort, "POST", "/v1/chat/completions", {
          model: "gemini-4-hydrogen",
          messages: [{ role: "user", content: "ping" }],
        });
        assert.equal(agyUnauthChat.statusCode, 401);
        const errBody = JSON.parse(agyUnauthChat.body) as { error: { type: string } };
        assert.equal(errBody.error.type, "authentication_error");
      } else {
        const agyLive = await httpReq(gwPort, "POST", "/v1/chat/completions", {
          model: "agy/gemini-4-hydrogen",
          messages: [{ role: "user", content: "Reply with ONLY: AGY_LIVE_OK" }],
        });
        if (agyLive.statusCode === 429) {
          const errBody = JSON.parse(agyLive.body) as { error?: { type?: string; message?: string } };
          assert.equal(errBody.error?.type, "rate_limit_error");
          assert.match(errBody.error?.message ?? "", /quota reached|rate limit/i);
        } else {
          assert.equal(agyLive.statusCode, 200);
          assert.match(agyLive.body, /AGY_LIVE_OK/);
        }
      }

      // 4. Real Codex auth boundary or live turn check
      const codexAuth = await multi.docks.get("codex")!.auth.status();
      if (codexAuth.loggedIn) {
        const codexLive = await httpReq(gwPort, "POST", "/v1/chat/completions", {
          model: "codex/gpt-6.2-sol",
          messages: [{ role: "user", content: "Reply with ONLY: CODEX_LIVE_OK" }],
        });
        assert.equal(codexLive.statusCode, 200);
        assert.match(codexLive.body, /CODEX_LIVE_OK/);
      }

      // 5. Real Claude live turns via OpenAI Chat Completions, OpenAI Responses, AND Anthropic Messages through Gateway!
      const claudeAuth = await multi.docks.get("claude")!.auth.status();
      if (claudeAuth.loggedIn) {
        const [oaiChat, oaiResp, anthMsg] = await Promise.all([
          httpReq(gwPort, "POST", "/v1/chat/completions", {
            model: "claude/haiku",
            stream: true,
            messages: [
              { role: "system", content: "Reply concisely." },
              { role: "user", content: "Reply with ONLY: OAI_CHAT_LIVE_OK" },
            ],
          }),
          httpReq(gwPort, "POST", "/v1/responses", {
            model: "claude/haiku",
            instructions: "Reply concisely.",
            input: "Reply with ONLY: OAI_RESP_LIVE_OK",
          }),
          httpReq(claudePort, "POST", "/v1/messages", {
            model: "haiku",
            messages: [{ role: "user", content: "Reply with ONLY: ANTH_MSG_LIVE_OK" }],
          }),
        ]);

        assert.equal(oaiChat.statusCode, 200);
        const joinedChatDeltas = oaiChat.body
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
          .map((l) => {
            const j = JSON.parse(l.slice(6)) as { choices?: Array<{ delta?: { content?: string } }> };
            return j.choices?.[0]?.delta?.content ?? "";
          })
          .join("");
        assert.match(joinedChatDeltas, /OAI_CHAT_LIVE_OK/);
        assert.match(oaiChat.body, /data: \[DONE\]/);

        assert.equal(oaiResp.statusCode, 200);
        const respParsed = JSON.parse(oaiResp.body) as { object: string; output_text: string };
        assert.equal(respParsed.object, "response");
        assert.match(respParsed.output_text, /OAI_RESP_LIVE_OK/);

        assert.equal(anthMsg.statusCode, 200);
        assert.match(anthMsg.body, /ANTH_MSG_LIVE_OK/);

        // 5b. Verify live zero-token /v1/clidock/profile?refresh=true, /v1/clidock/usage, and /v1/clidock/logs!
        const [profRes, usageRes, logsRes] = await Promise.all([
          httpReq(gwPort, "GET", "/v1/clidock/profile?refresh=true"),
          httpReq(gwPort, "GET", "/v1/clidock/usage"),
          httpReq(gwPort, "GET", "/v1/clidock/logs?only_llm=true"),
        ]);
        assert.equal(profRes.statusCode, 200);
        const profJson = JSON.parse(profRes.body) as Record<string, unknown>;
        assert.equal(profJson.object, "clidock.profile");
        assert.equal(profJson.mode, "gateway");
        const quotasMap = profJson.quotas as Record<string, { buckets?: Array<{ id: string }> }>;
        assert.ok((quotasMap.claude?.buckets?.length ?? 0) >= 2, "Expected live Claude 5h/7d buckets from control_request get_usage");

        assert.equal(usageRes.statusCode, 200);
        const usageJson = JSON.parse(usageRes.body) as { session_telemetry: { llmRequests: number; tokens: { total: number } } };
        assert.ok(usageJson.session_telemetry.llmRequests >= 3);
        assert.ok(usageJson.session_telemetry.tokens.total > 0);

        assert.equal(logsRes.statusCode, 200);
        const logsJson = JSON.parse(logsRes.body) as { count: number };
        assert.ok(logsJson.count >= 3);
      }
    } finally {
      await multi.closeAll();
    }

    // 6. Confirm zero surviving daemon processes from ./bin/ after closeAll()
    await new Promise((r) => setTimeout(r, 400));
    const psOut = execFileSync("ps", ["-ax", "-o", "pid=,command="], { encoding: "utf8" });
    const leaked = psOut
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.includes(BIN_DIR) && (s.includes("/codex") || s.includes("/agy") || s.includes("/claude")));
    assert.deepEqual(leaked, [], `Leaked child processes found after MultiDock.closeAll(): ${leaked.join(" | ")}`);
  });
});
