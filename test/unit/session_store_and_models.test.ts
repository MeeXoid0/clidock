import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ModelCatalog, ModelError } from "../../src/model_catalog.ts";
import {
  computePrefixHash,
  SessionConflictError,
  SessionStore,
} from "../../src/session_store.ts";

describe("SessionStore & ModelCatalog", () => {
  it("operates as a zero-persistence stateless no-op when disabled (K1-FAIL settled mode)", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cd-sess-off-"));
    try {
      const stateFile = path.join(tmpRoot, "sessions.json");
      const store = new SessionStore({
        enabled: false,
        stateFilePath: stateFile,
        configDir: path.join(tmpRoot, "claude-home"),
      });
      const r = store.resolve({ messages: [{ role: "user", content: "hi" }] });
      assert.equal(r.mode, "stateless");
      assert.equal(r.promptMode, "stateless");
      r.commitTurn("u1");
      r.release();
      assert.equal(fs.existsSync(stateFile), false);
      assert.equal(store.size(), 0);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("supports cache_control-stripped hashing, create(>1 flatten), resume, fork, 409 mutex, and isolated GC", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cd-sess-on-"));
    try {
      const configDir = path.join(tmpRoot, "claude-home");
      const stateFile = path.join(tmpRoot, "sessions.json");
      const store = new SessionStore({
        enabled: true,
        stateFilePath: stateFile,
        configDir,
        ttlSec: 10,
        maxEntries: 5,
      });

      // cache_control stripping invariance
      const m1 = [{ role: "user", content: [{ type: "text", text: "hello", cache_control: { type: "ephemeral" } }] }];
      const m2 = [{ role: "user", content: [{ type: "text", text: "hello" }] }];
      assert.equal(computePrefixHash(m1), computePrefixHash(m2));

      // create with messages.length > 1 must flatten
      const multiCreate = store.resolve({
        messages: [
          { role: "user", content: "turn 1" },
          { role: "assistant", content: "reply 1" },
          { role: "user", content: "turn 2" },
        ],
        sessionKeyHeader: "conv-a",
      });
      assert.equal(multiCreate.mode, "create");
      assert.equal(multiCreate.promptMode, "stateless");
      assert.ok(multiCreate.sessionId);

      // Per-session mutex throws 409 while in flight
      assert.throws(
        () => store.resolve({ messages: [{ role: "user", content: "concurrent" }], sessionKeyHeader: "conv-a" }),
        (err: unknown) => err instanceof SessionConflictError && err.statusCode === 409,
      );

      const sid = multiCreate.sessionId;
      multiCreate.commitTurn("asst-uuid-1");
      multiCreate.release();

      // Record assistant reply so Turn 3 matches tip
      const afterTurn2 = [
        { role: "user", content: "turn 1" },
        { role: "assistant", content: "reply 1" },
        { role: "user", content: "turn 2" },
        { role: "assistant", content: "reply 2" },
      ];
      store.recordAssistantTurn(sid, afterTurn2, "asst-uuid-2");

      // Tip match -> resume with delta prompt
      const resumed = store.resolve({
        messages: [...afterTurn2, { role: "user", content: "turn 3" }],
        sessionKeyHeader: "conv-a",
      });
      assert.equal(resumed.mode, "resume");
      assert.equal(resumed.resumeSessionId, sid);
      assert.equal(resumed.promptMode, "delta");
      resumed.commitTurn("asst-uuid-3");
      resumed.release();

      // Earlier checkpoint match -> fork with resumeSessionAt
      const forked = store.resolve({
        messages: [...afterTurn2, { role: "user", content: "branch 3b" }],
        sessionKeyHeader: "conv-a",
      });
      assert.equal(forked.mode, "fork");
      assert.equal(forked.resumeSessionId, sid);
      assert.equal(forked.resumeSessionAt, "asst-uuid-2");
      assert.notEqual(forked.sessionId, sid);
      forked.commitTurn("asst-uuid-fork");
      forked.release();

      // Create fake transcript files inside isolated configDir/projects/... and verify GC cleans them
      const projDir = path.join(configDir, "projects", "-fake-workdir");
      fs.mkdirSync(projDir, { recursive: true });
      const transcriptFile = path.join(projDir, `${sid}.jsonl`);
      const siblingDir = path.join(projDir, sid);
      fs.writeFileSync(transcriptFile, '{"type":"assistant"}\n');
      fs.mkdirSync(siblingDir, { recursive: true });
      fs.writeFileSync(path.join(siblingDir, "sub.jsonl"), "{}\n");

      const gcRes = store.gc(Date.now() + 60_000);
      assert.ok(gcRes.removedSessions.includes(sid));
      assert.equal(fs.existsSync(transcriptFile), false);
      assert.equal(fs.existsSync(siblingDir), false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("enforces ModelCatalog override precedence and 404/400 validation", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cd-models-"));
    try {
      const modelsFile = path.join(tmpRoot, "models.json");
      fs.writeFileSync(modelsFile, JSON.stringify([{ id: "file-model-1", display_name: "File Model 1" }]));

      // Programmatic beats file and CSV
      const c1 = new ModelCatalog({
        models: ["prog-model-1"],
        modelsFile,
        availableModelsCsv: "csv-model-1",
      });
      assert.equal(c1.list().data[0].id, "prog-model-1");
      assert.equal(c1.validate("prog-model-1"), "prog-model-1");
      assert.throws(
        () => c1.validate("unknown-model"),
        (err: unknown) => err instanceof ModelError && err.statusCode === 404,
      );
      assert.throws(
        () => c1.validate("bad model with spaces"),
        (err: unknown) => err instanceof ModelError && err.statusCode === 400,
      );

      // File beats CSV
      const c2 = new ModelCatalog({ modelsFile, availableModelsCsv: "csv-model-1" });
      assert.equal(c2.list().data[0].id, "file-model-1");

      // CSV beats static
      const c3 = new ModelCatalog({ availableModelsCsv: "csv-a, csv-b" });
      assert.deepEqual(
        c3.list().data.map((m) => m.id),
        ["csv-a", "csv-b"],
      );

      // allowUnlistedModels passes valid unknown model ID
      const c4 = new ModelCatalog({ allowUnlistedModels: true });
      assert.equal(c4.validate("claude-future-9"), "claude-future-9");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
