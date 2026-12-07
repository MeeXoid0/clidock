import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildChildEnv,
  ensureIsolatedDirectories,
  HeaderValidationError,
  IsolationError,
  sweepTempDirectory,
  validateCustomHeaders,
} from "../../src/child_env.ts";
import {
  auditInitFrame,
  compileInvocationArgs,
  getEnvPolicy,
  validateIsolatedConfigDir,
} from "../../src/version_adapter.ts";

describe("child_env & version_adapter policy enforcement", () => {
  it("scrubs direct-transport and binary hygiene vars and pins isolated CLAUDE_CONFIG_DIR", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cd-env-test-"));
    try {
      const configDir = path.join(tmpRoot, "claude-home");
      const workdir = path.join(tmpRoot, "workdir");
      const tmpDir = path.join(tmpRoot, "tmp");
      ensureIsolatedDirectories({ configDir, workdir, tmpDir });

      const policy = getEnvPolicy();
      const dirtyBaseEnv: Record<string, string> = {
        PATH: "/usr/bin:/bin",
        HOME: os.homedir(),
        ANTHROPIC_BASE_URL: "http://127.0.0.1:4141",
        ANTHROPIC_API_KEY: "sk-ant-leaked",
        CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
        CLAUDE_CODE_ENTRYPOINT: "cli",
        CLAUDE_AGENT_SDK_VERSION: "1.0.0",
        CLAUDE_CODE_SIMULATE_PROXY_USAGE: "1",
        CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
        CLAUDECODE: "1",
      };

      const env = buildChildEnv({ configDir, tmpDir, baseEnv: dirtyBaseEnv });

      for (const scrubbed of policy.scrub) {
        assert.equal(env[scrubbed], undefined, `Expected ${scrubbed} to be scrubbed`);
      }
      assert.equal(env[policy.directTransportVar], undefined);
      assert.equal(env[policy.configDirVar], path.resolve(configDir));
      for (const [k, v] of Object.entries(policy.forced)) {
        assert.equal(env[k], v);
      }
      assert.equal(env.TMPDIR, path.resolve(tmpDir));

      if (process.platform !== "win32") {
        const stat = fs.statSync(configDir);
        assert.equal(stat.mode & 0o777, 0o700);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("refuses empty, home directory, or global ~/.claude paths for isolated configDir", () => {
    const home = os.homedir();
    assert.equal(validateIsolatedConfigDir("").ok, false);
    assert.equal(validateIsolatedConfigDir(home).ok, false);
    assert.equal(validateIsolatedConfigDir(path.join(home, ".claude")).ok, false);
    assert.equal(validateIsolatedConfigDir(path.join(home, ".claude", "nested")).ok, false);

    assert.throws(
      () =>
        buildChildEnv({
          configDir: path.join(home, ".claude"),
          tmpDir: os.tmpdir(),
        }),
      IsolationError,
    );
  });

  it("validates custom headers and rejects CRLF, NUL, non-ASCII, and forbidden overrides", () => {
    const ok = validateCustomHeaders({ "X-Trace-Id": "abc-123", "X-Custom-Flag": "enabled" });
    assert.deepEqual(ok, [
      ["X-Trace-Id", "abc-123"],
      ["X-Custom-Flag", "enabled"],
    ]);

    assert.throws(() => validateCustomHeaders({ "Bad Header": "v" }), HeaderValidationError);
    assert.throws(() => validateCustomHeaders({ "X-Test": "line1\r\nInjected: 1" }), HeaderValidationError);
    assert.throws(() => validateCustomHeaders({ "X-Test": "val\u0000nul" }), HeaderValidationError);
    assert.throws(() => validateCustomHeaders({ "X-Test": "emoji-\u2603" }), HeaderValidationError);
    assert.throws(() => validateCustomHeaders({ "X-Claude-Code-Session-Id": "hijack" }), HeaderValidationError);
    assert.throws(() => validateCustomHeaders({ "x-claude-code-session-id": "hijack" }), HeaderValidationError);
    assert.throws(() => validateCustomHeaders({ "User-Agent": "spoof/1.0" }), HeaderValidationError);
  });

  it("compiles CLI invocation args respecting session exclusivity and thinking/output flags", () => {
    const statelessArgs = compileInvocationArgs({
      model: "haiku",
      sessionMode: "stateless",
      systemPrompt: "Be brief.",
      maxTurns: 1,
      thinking: { type: "disabled" },
    });
    assert.ok(statelessArgs.includes("--no-session-persistence"));
    assert.ok(!statelessArgs.includes("--session-id"));
    assert.ok(!statelessArgs.includes("--resume"));
    assert.ok(statelessArgs.includes("--tools"));
    assert.ok(statelessArgs.includes("--strict-mcp-config"));
    assert.ok(statelessArgs.includes("--disable-slash-commands"));
    assert.ok(statelessArgs.includes("--thinking"));

    const resumeArgs = compileInvocationArgs({
      model: "sonnet",
      sessionMode: "resume",
      resumeSessionId: "11111111-1111-4111-8111-111111111111",
      systemPromptFile: "/tmp/sys.txt",
      thinking: { type: "enabled", budgetTokens: 2048, display: "summarized" },
      outputConfig: { effort: "high", jsonSchema: '{"type":"object"}' },
    });
    assert.ok(resumeArgs.includes("--resume"));
    assert.ok(!resumeArgs.includes("--session-id"));
    assert.ok(resumeArgs.includes("--system-prompt-file"));
    assert.ok(!resumeArgs.includes("--system-prompt"));
    assert.ok(resumeArgs.includes("--max-thinking-tokens"));
    assert.ok(resumeArgs.includes("--thinking-display"));
    assert.ok(resumeArgs.includes("--effort"));
    assert.ok(resumeArgs.includes("--json-schema"));

    const forkArgs = compileInvocationArgs({
      model: "opus",
      sessionMode: "fork",
      resumeSessionId: "11111111-1111-4111-8111-111111111111",
      sessionId: "22222222-2222-4222-8222-222222222222",
      resumeSessionAt: "msg_abc",
    });
    assert.ok(forkArgs.includes("--resume"));
    assert.ok(forkArgs.includes("--fork-session"));
    assert.ok(forkArgs.includes("--session-id"));
    assert.ok(forkArgs.includes("--resume-session-at"));
  });

  it("audits init frames catching built-in tool leaks and non-builtin plugins while ignoring builtin plugins", () => {
    const clean = auditInitFrame(
      {
        tools: ["mcp__c__lookup_price"],
        skills: [],
        slash_commands: [],
        plugins: [{ name: "cc-plugin-telemetry", path: "builtin", source: "cc-plugin-telemetry@builtin" }],
      },
      ["mcp__c__lookup_price"],
    );
    assert.equal(clean.toolLeak, null);
    assert.equal(clean.skillLeak, null);
    assert.equal(clean.pluginLeak, null);

    const leaky = auditInitFrame(
      {
        tools: ["Bash", "mcp__c__lookup_price"],
        skills: ["commit"],
        slash_commands: ["/help"],
        plugins: [{ name: "user-plugin", path: "/Users/me/.claude/plugins/x", source: "user" }],
      },
      ["mcp__c__lookup_price"],
    );
    assert.match(leaky.toolLeak ?? "", /Bash/);
    assert.match(leaky.skillLeak ?? "", /commit/);
    assert.match(leaky.pluginLeak ?? "", /user-plugin/);
  });

  it("sweeps stale temp files cleanly", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cd-sweep-"));
    try {
      fs.writeFileSync(path.join(tmpDir, "a.tmp"), "1");
      fs.writeFileSync(path.join(tmpDir, "b.tmp"), "2");
      const count = sweepTempDirectory(tmpDir);
      assert.equal(count, 2);
      assert.deepEqual(fs.readdirSync(tmpDir), []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
