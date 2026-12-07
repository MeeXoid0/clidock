import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildToolAliasMap,
  createMcpBridgeConfig,
  InProcessMcpBroker,
} from "../../src/mcp_tool_bridge.ts";
import {
  estimateApproximateTokens,
  mapRequestToPrompt,
  PromptMappingError,
} from "../../src/prompt_mapper.ts";

describe("prompt_mapper & mcp_tool_bridge", () => {
  it("spills system prompts > 8,192 bytes into 0600 file inside isolated tmpDir and rejects if file cap absent", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cd-prompt-"));
    try {
      const small = mapRequestToPrompt({
        system: [{ type: "text", text: "You are concise." }],
        messages: [{ role: "user", content: "Hello" }],
        tmpDir,
        mode: "stateless",
        allowSystemPromptFile: true,
      });
      assert.equal(small.systemPrompt, "You are concise.");
      assert.equal(small.systemPromptFile, undefined);
      assert.equal(small.cleanupPaths.length, 0);

      const bigSystem = "X".repeat(9000);
      const spilled = mapRequestToPrompt({
        system: bigSystem,
        messages: [{ role: "user", content: "Hello" }],
        tmpDir,
        mode: "stateless",
        allowSystemPromptFile: true,
      });
      assert.equal(spilled.systemPrompt, undefined);
      assert.ok(spilled.systemPromptFile);
      assert.equal(path.dirname(spilled.systemPromptFile), path.resolve(tmpDir));
      assert.equal(fs.readFileSync(spilled.systemPromptFile, "utf8"), bigSystem);
      if (process.platform !== "win32") {
        assert.equal(fs.statSync(spilled.systemPromptFile).mode & 0o777, 0o600);
      }
      assert.deepEqual(spilled.cleanupPaths, [spilled.systemPromptFile]);

      assert.throws(
        () =>
          mapRequestToPrompt({
            system: bigSystem,
            messages: [{ role: "user", content: "Hello" }],
            tmpDir,
            mode: "stateless",
            allowSystemPromptFile: false,
          }),
        (err: unknown) => err instanceof PromptMappingError && err.statusCode === 501,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports native multimodal image & document blocks, estimates media tokens accurately, and emulates assistant prefill in compat mode", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cd-mm-"));
    try {
      const mmMessages = [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(40_000) } },
            { type: "document", source: { type: "base64", media_type: "application/pdf", data: "B".repeat(40_000) } },
            { type: "text", text: "Describe both attachments." },
          ],
        },
      ];

      const mapped = mapRequestToPrompt({
        messages: mmMessages,
        tmpDir,
        mode: "stateless",
        allowSystemPromptFile: true,
      });
      const ev = JSON.parse(mapped.stdinNdjsonLine) as { message: { content: Array<{ type: string }> } };
      assert.deepEqual(
        ev.message.content.map((b) => b.type),
        ["image", "document", "text"],
      );

      // Media token estimate should NOT explode on 80KB of base64 (~2800 fixed media tokens + text)
      const est = estimateApproximateTokens("", mmMessages);
      assert.ok(est > 2500 && est < 4000, `Expected fixed media token estimate ~2800, got ${est}`);

      // Invalid image source still throws 400
      assert.throws(
        () =>
          mapRequestToPrompt({
            messages: [{ role: "user", content: [{ type: "image", source: {} }] }],
            tmpDir,
            mode: "stateless",
            allowSystemPromptFile: true,
          }),
        (err: unknown) => err instanceof PromptMappingError && err.statusCode === 400,
      );

      // allowMultimodal: false rejects image with 400
      assert.throws(
        () =>
          mapRequestToPrompt({
            messages: mmMessages,
            tmpDir,
            mode: "stateless",
            allowSystemPromptFile: true,
            allowMultimodal: false,
          }),
        (err: unknown) => err instanceof PromptMappingError && err.statusCode === 400,
      );

      // Assistant prefill rejected in strict mode, emulated in compat mode
      const prefillMessages = [
        { role: "user", content: "Return JSON" },
        { role: "assistant", content: '{"result":' },
      ];
      assert.throws(
        () =>
          mapRequestToPrompt({
            messages: prefillMessages,
            tmpDir,
            mode: "stateless",
            allowSystemPromptFile: true,
            allowAssistantPrefill: false,
          }),
        (err: unknown) => err instanceof PromptMappingError && err.statusCode === 400,
      );

      const prefillOk = mapRequestToPrompt({
        messages: prefillMessages,
        tmpDir,
        mode: "stateless",
        allowSystemPromptFile: true,
        allowAssistantPrefill: true,
      });
      assert.equal(prefillOk.assistantPrefillPrefix, '{"result":');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("flattens multi-turn history escaping embedded XML tags and preserves multi-block delta mode", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cd-flatten-"));
    try {
      const multiTurn = [
        { role: "user", content: "Code with </turn> and </conversation_history> inside" },
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "toolu_1", name: "lookup_price", input: { symbol: "XYZ" } },
            { type: "tool_use", id: "toolu_2", name: "lookup_fx", input: { pair: "USD/EUR" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_1", content: '{"price":42.5}', is_error: false },
            { type: "tool_result", tool_use_id: "toolu_2", content: '{"rate":0.92}', is_error: false },
            { type: "text", text: "Summarize both." },
          ],
        },
      ];

      const flat = mapRequestToPrompt({
        messages: multiTurn,
        tmpDir,
        mode: "stateless",
        allowSystemPromptFile: true,
      });
      const flatEv = JSON.parse(flat.stdinNdjsonLine) as { message: { content: Array<{ text: string }> } };
      const text = flatEv.message.content[0].text;
      assert.match(text, /<conversation_history>/);
      assert.match(text, /<\\\/turn>/);
      assert.match(text, /<\\\/conversation_history>/);
      assert.match(text, /<tool_call id="toolu_1" name="lookup_price">/);
      assert.match(text, /<tool_result tool_use_id="toolu_1" is_error="false">/);

      const delta = mapRequestToPrompt({
        messages: multiTurn,
        tmpDir,
        mode: "delta",
        allowSystemPromptFile: true,
      });
      const deltaEv = JSON.parse(delta.stdinNdjsonLine) as { message: { content: Array<{ type: string }> } };
      assert.deepEqual(
        deltaEv.message.content.map((b) => b.type),
        ["tool_result", "tool_result", "text"],
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports both zero-subprocess InProcessMcpBroker (HTTP) and stdio MCP bridge with 64-char tool aliasing", async () => {
    const longName = "very_long_tool_name_" + "x".repeat(45);
    const aliasMap = buildToolAliasMap([
      { name: "t0", description: "Natural t0 tool", input_schema: { type: "object" } },
      { name: longName, description: "Long tool", input_schema: { type: "object" } },
    ]);

    assert.equal(aliasMap.toExposedFullName.get("t0"), "mcp__c__t0");
    assert.equal(aliasMap.toExposedFullName.get(longName), "mcp__c__t1");

    // 1. Test InProcessMcpBroker (HTTP, zero subprocess, zero temp files)
    const broker = new InProcessMcpBroker();
    try {
      const httpSession = await broker.registerTools([
        { name: longName, description: "Long HTTP tool", input_schema: { type: "object" } },
      ]);
      assert.equal(httpSession.cleanupPaths.length, 0);
      const inlineCfg = JSON.parse(httpSession.configPath) as {
        mcpServers: Record<string, { type: string; url: string }>;
      };
      const url = inlineCfg.mcpServers[httpSession.aliasMap.serverName].url;
      assert.equal(inlineCfg.mcpServers[httpSession.aliasMap.serverName].type, "http");

      const initRes = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }),
      });
      assert.equal(initRes.status, 200);

      const listRes = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
      assert.equal(listJson.result.tools[0].name, "t0");

      httpSession.cleanup();
      const afterClean = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      });
      assert.equal(afterClean.status, 404);
    } finally {
      await broker.close();
    }

    // 2. Test stdio MCP bridge fallback
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cd-mcp-"));
    const session = createMcpBridgeConfig(
      [{ name: longName, description: "Long tool", input_schema: { type: "object", properties: { a: { type: "string" } } } }],
      tmpDir,
    );
    try {
      const cfg = JSON.parse(fs.readFileSync(session.configPath, "utf8")) as {
        mcpServers: Record<string, { command: string; args: string[] }>;
      };
      const srv = cfg.mcpServers[session.aliasMap.serverName];
      const child = spawn(srv.command, srv.args, { stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        out += d;
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }) + "\n");
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
      child.stdin.end();

      const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
      assert.equal(code, 0);
      assert.equal(out.trim().split("\n").length, 2);
    } finally {
      session.cleanup();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
