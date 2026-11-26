import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { AuthController } from "../src/auth_controller.ts";
import { buildChildEnv, ensureIsolatedDirectories } from "../src/child_env.ts";
import { createMcpBridgeConfig, type CallerToolDefinition } from "../src/mcp_tool_bridge.ts";
import { ProcessRunner } from "../src/process_runner.ts";
import {
  CapabilityRegistry,
  compileInvocationArgs,
  getTranscriptSearchRoot,
  getWireProtocolConstants,
  resolveBinaryPath,
} from "../src/version_adapter.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(THIS_DIR, "..");
const STATE_ROOT = path.join(PROJECT_ROOT, ".state");
const CONFIG_DIR = path.join(STATE_ROOT, "claude-home");
const WORKDIR = path.join(STATE_ROOT, "workdir");
const TMP_DIR = path.join(STATE_ROOT, "tmp");
const BINARY_PATH = resolveBinaryPath(PROJECT_ROOT, process.env.CLIDOCK_CLAUDE_BIN ?? process.env.CLIDOCK_BINARY_PATH);

interface FsSnapshotEntry {
  size: number;
  mtimeMs: number;
  isDir: boolean;
}

function snapshotGlobalClaudeState(): Map<string, FsSnapshotEntry> {
  const home = os.homedir();
  const map = new Map<string, FsSnapshotEntry>();
  const targets = [path.join(home, ".claude"), path.join(home, ".claude.json")];

  const walk = (target: string): void => {
    if (!fs.existsSync(target)) return;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(target);
    } catch {
      return;
    }
    map.set(target, { size: st.size, mtimeMs: st.mtimeMs, isDir: st.isDirectory() });
    if (st.isDirectory()) {
      let entries: string[];
      try {
        entries = fs.readdirSync(target);
      } catch {
        return;
      }
      for (const entry of entries) {
        walk(path.join(target, entry));
      }
    }
  };

  for (const t of targets) {
    walk(t);
  }
  return map;
}

function diffSnapshots(before: Map<string, FsSnapshotEntry>, after: Map<string, FsSnapshotEntry>): string[] {
  const diffs: string[] = [];
  for (const [k, v] of after.entries()) {
    const prev = before.get(k);
    if (!prev) {
      diffs.push(`CREATED: ${k}`);
    } else if (prev.size !== v.size || prev.mtimeMs !== v.mtimeMs) {
      diffs.push(`MODIFIED: ${k} (size ${prev.size}->${v.size}, mtime ${prev.mtimeMs}->${v.mtimeMs})`);
    }
  }
  for (const k of before.keys()) {
    if (!after.has(k)) {
      diffs.push(`DELETED: ${k}`);
    }
  }
  return diffs;
}

function classifyGlobalDiffs(
  diffs: string[],
  sessionIds: readonly string[],
  projectSlug: string,
): { dockLeaks: string[]; unrelatedExternalActivity: string[] } {
  const home = os.homedir();
  const projectsPrefix = path.join(home, ".claude", "projects") + path.sep;
  const dockLeaks: string[] = [];
  const unrelatedExternalActivity: string[] = [];

  for (const entry of diffs) {
    const filePath = entry.replace(/^(CREATED|MODIFIED|DELETED):\s+/, "").replace(/\s+\(size.*\)$/, "");
    const touchesSession = sessionIds.some((id) => filePath.includes(id));
    const touchesThisProject = filePath.includes(projectSlug);
    if (filePath.startsWith(projectsPrefix) && !touchesSession && !touchesThisProject) {
      unrelatedExternalActivity.push(entry);
    } else {
      dockLeaks.push(entry);
    }
  }
  return { dockLeaks, unrelatedExternalActivity };
}

function findTranscriptFiles(rootDir: string, sessionId: string): string[] {
  const matches: string[] = [];
  if (!fs.existsSync(rootDir)) return matches;
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full);
      } else if (entry === `${sessionId}.jsonl`) {
        matches.push(full);
      }
    }
  };
  walk(rootDir);
  return matches;
}

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

interface TurnRunResult {
  initFrame: Record<string, unknown> | null;
  frames: Array<Record<string, unknown>>;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  toolUseId: string | null;
  toolUseName: string | null;
  assistantText: string;
  stopReason: string | null;
  turn2Detected: boolean;
}

async function runSingleTurn(options: {
  runner: ProcessRunner;
  env: NodeJS.ProcessEnv;
  args: string[];
  stdinEvent: Record<string, unknown>;
  haltOnToolUse?: "message_stop" | "assistant_frame" | "none";
}): Promise<TurnRunResult> {
  const proc = await options.runner.spawnProcess({
    binaryPath: BINARY_PATH,
    args: options.args,
    cwd: WORKDIR,
    env: options.env,
    stdinPayload: JSON.stringify(options.stdinEvent),
    timeoutMs: 90_000,
  });

  const frames: Array<Record<string, unknown>> = [];
  let initFrame: Record<string, unknown> | null = null;
  let stderr = "";
  let toolUseId: string | null = null;
  let toolUseName: string | null = null;
  let stopReason: string | null = null;
  let assistantText = "";
  let messageStartCount = 0;
  let turn2Detected = false;
  let haltTriggered = false;

  proc.child.stderr.setEncoding("utf8");
  proc.child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const rl = readline.createInterface({
    input: proc.child.stdout,
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    frames.push(frame);

    if (frame.type === "system" && frame.subtype === "init") {
      initFrame = frame;
    }

    if (frame.type === "stream_event" && frame.event && typeof frame.event === "object") {
      const ev = frame.event as Record<string, unknown>;
      if (ev.type === "message_start") {
        messageStartCount += 1;
        if (messageStartCount > 1) {
          turn2Detected = true;
        }
      }
      if (ev.type === "content_block_start" && ev.content_block && typeof ev.content_block === "object") {
        const cb = ev.content_block as Record<string, unknown>;
        if (cb.type === "tool_use" && typeof cb.id === "string") {
          toolUseId = cb.id;
          toolUseName = typeof cb.name === "string" ? cb.name : null;
        }
      }
      if (ev.type === "content_block_delta" && ev.delta && typeof ev.delta === "object") {
        const delta = ev.delta as Record<string, unknown>;
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          assistantText += delta.text;
        }
      }
      if (ev.type === "message_delta" && ev.delta && typeof ev.delta === "object") {
        const delta = ev.delta as Record<string, unknown>;
        if (typeof delta.stop_reason === "string") {
          stopReason = delta.stop_reason;
        }
      }
      if (
        ev.type === "message_stop" &&
        stopReason === "tool_use" &&
        options.haltOnToolUse === "message_stop" &&
        !haltTriggered
      ) {
        haltTriggered = true;
        proc.terminate("tool_use_message_stop");
      }
    }

    if (frame.type === "assistant" && frame.message && typeof frame.message === "object") {
      const msg = frame.message as Record<string, unknown>;
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block && typeof block === "object") {
            const b = block as Record<string, unknown>;
            if (b.type === "tool_use" && typeof b.id === "string" && !toolUseId) {
              toolUseId = b.id;
              toolUseName = typeof b.name === "string" ? b.name : null;
            }
            if (b.type === "text" && typeof b.text === "string" && assistantText.length === 0) {
              assistantText += b.text;
            }
          }
        }
      }
      if (
        (stopReason === "tool_use" || toolUseId !== null) &&
        options.haltOnToolUse === "assistant_frame" &&
        !haltTriggered
      ) {
        haltTriggered = true;
        proc.terminate("tool_use_assistant_frame");
      }
    }
  }

  const exit = await proc.exitPromise;
  return {
    initFrame,
    frames,
    stderr,
    exitCode: exit.code,
    signal: exit.signal,
    toolUseId,
    toolUseName,
    assistantText,
    stopReason,
    turn2Detected,
  };
}

interface JsonlAudit {
  filePath: string | null;
  exists: boolean;
  hasToolUse: boolean;
  hasValidRequestId: boolean;
  requestId: string | null;
  hasSyntheticToolResult: boolean;
  lineCount: number;
}

function auditTranscript(sessionId: string, expectedToolUseId: string | null): JsonlAudit {
  const searchRoot = getTranscriptSearchRoot(CONFIG_DIR);
  const files = findTranscriptFiles(searchRoot, sessionId);
  if (files.length === 0) {
    return {
      filePath: null,
      exists: false,
      hasToolUse: false,
      hasValidRequestId: false,
      requestId: null,
      hasSyntheticToolResult: false,
      lineCount: 0,
    };
  }

  const filePath = files[0];
  const raw = fs.readFileSync(filePath, "utf8");
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const reqIdRe = getWireProtocolConstants().requestIdPattern;

  let hasToolUse = false;
  let hasValidRequestId = false;
  let requestId: string | null = null;
  let hasSyntheticToolResult = false;

  for (const line of lines) {
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (typeof rec.requestId === "string" && reqIdRe.test(rec.requestId)) {
      hasValidRequestId = true;
      requestId = rec.requestId;
    }

    const msg = rec.message && typeof rec.message === "object" ? (rec.message as Record<string, unknown>) : null;
    if (msg && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "tool_use" && (!expectedToolUseId || b.id === expectedToolUseId)) {
          hasToolUse = true;
        }
        if (b.type === "tool_result") {
          hasSyntheticToolResult = true;
        }
      }
    }
  }

  return {
    filePath,
    exists: true,
    hasToolUse,
    hasValidRequestId,
    requestId,
    hasSyntheticToolResult,
    lineCount: lines.length,
  };
}

function cleanupSessionArtifacts(sessionIds: string[]): void {
  const root = getTranscriptSearchRoot(CONFIG_DIR);
  for (const sid of sessionIds) {
    for (const f of findTranscriptFiles(root, sid)) {
      try {
        fs.rmSync(f, { force: true });
      } catch {
        // ignore
      }
      const siblingDir = f.replace(/\.jsonl$/, "");
      try {
        fs.rmSync(siblingDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

async function main(): Promise<void> {
  ensureIsolatedDirectories({ configDir: CONFIG_DIR, workdir: WORKDIR, tmpDir: TMP_DIR });

  const registry = new CapabilityRegistry({
    binaryPath: BINARY_PATH,
    configDir: CONFIG_DIR,
    workdir: WORKDIR,
    tmpDir: TMP_DIR,
    baseEnv: process.env,
  });
  const probeSnap = await registry.probe();
  console.log(
    `[K1] Binary: ${probeSnap.binaryVersion ?? "unknown"} (${probeSnap.versionState}), probe=${probeSnap.probeDurationMs}ms, mode=${probeSnap.mode}`,
  );
  if (!registry.isHealthy()) {
    console.error("[K1] Binary probe unhealthy:", JSON.stringify(probeSnap.warnings));
    process.exit(1);
  }

  const auth = new AuthController({
    binaryPath: BINARY_PATH,
    configDir: CONFIG_DIR,
    workdir: WORKDIR,
    tmpDir: TMP_DIR,
    baseEnv: process.env,
  });
  const authStatus = await auth.status();
  if (!authStatus.loggedIn) {
    console.error(
      `[K1] Isolated configDir (${CONFIG_DIR}) is NOT logged in yet.\n` +
        `Run \`npm run auth:login\` once (strictly isolated — will NOT affect global ~/.claude), then re-run \`npm run k1\`.`,
    );
    process.exit(2);
  }
  console.log(`[K1] Isolated auth OK (method=${authStatus.authMethod}, configDir=${authStatus.configDirectory})`);

  const beforeGlobal = snapshotGlobalClaudeState();
  const env = buildChildEnv({ configDir: CONFIG_DIR, tmpDir: TMP_DIR, baseEnv: process.env });
  const runner = new ProcessRunner({ maxConcurrent: 2 });

  const tools: CallerToolDefinition[] = [
    {
      name: "lookup_price",
      description: "Look up the current market price of a stock ticker symbol.",
      input_schema: {
        type: "object",
        properties: { symbol: { type: "string" } },
        required: ["symbol"],
      },
    },
    {
      name: "lookup_fx",
      description: "Look up an FX exchange rate pair.",
      input_schema: {
        type: "object",
        properties: { pair: { type: "string" } },
        required: ["pair"],
      },
    },
  ];

  const mcp = createMcpBridgeConfig(tools, TMP_DIR);
  const createdSessionIds: string[] = [];

  try {
    const expectedTools = mcp.aliasMap.tools.map((t) => t.exposedFullName).sort();
    const baseSystemPrompt =
      "You are a concise test harness. Always call lookup_price when asked for a price. Remember secret code ALPHA-77.";

    let activeSessionId = crypto.randomUUID();
    createdSessionIds.push(activeSessionId);
    let haltModeUsed: "message_stop" | "assistant_frame" = "message_stop";

    console.log(`[K1] Turn 1 (halt=message_stop, session=${activeSessionId})...`);
    let turn1 = await runSingleTurn({
      runner,
      env,
      args: compileInvocationArgs({
        model: "haiku",
        sessionMode: "create",
        sessionId: activeSessionId,
        systemPrompt: baseSystemPrompt,
        systemPromptSnapshotOff: true,
        mcpConfigPath: mcp.configPath,
        maxTurns: 1,
      }),
      stdinEvent: {
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "Use lookup_price for symbol XYZ." }] },
      },
      haltOnToolUse: "message_stop",
    });

    let audit1 = auditTranscript(activeSessionId, turn1.toolUseId);
    // Section 2 retry rule: if message_stop raced disk flush, retry once waiting for assistant frame
    if (!audit1.exists || !audit1.hasToolUse || !audit1.hasValidRequestId) {
      console.log(
        `[K1] Turn 1 message_stop halt raced disk flush (exists=${audit1.exists}, hasToolUse=${audit1.hasToolUse}, reqId=${audit1.requestId}). Retrying once with halt=assistant_frame...`,
      );
      activeSessionId = crypto.randomUUID();
      createdSessionIds.push(activeSessionId);
      haltModeUsed = "assistant_frame";
      turn1 = await runSingleTurn({
        runner,
        env,
        args: compileInvocationArgs({
          model: "haiku",
          sessionMode: "create",
          sessionId: activeSessionId,
          systemPrompt: baseSystemPrompt,
          systemPromptSnapshotOff: true,
          mcpConfigPath: mcp.configPath,
          maxTurns: 1,
        }),
        stdinEvent: {
          type: "user",
          message: { role: "user", content: [{ type: "text", text: "Use lookup_price for symbol XYZ." }] },
        },
        haltOnToolUse: "assistant_frame",
      });
      audit1 = auditTranscript(activeSessionId, turn1.toolUseId);
    }

    const initTools = Array.isArray(turn1.initFrame?.tools) ? [...(turn1.initFrame.tools as string[])].sort() : [];
    const initSkills = Array.isArray(turn1.initFrame?.skills) ? (turn1.initFrame.skills as unknown[]) : [];
    const initSlash = Array.isArray(turn1.initFrame?.slash_commands)
      ? (turn1.initFrame.slash_commands as unknown[])
      : [];

    const p1ZeroLeakInit =
      turn1.initFrame !== null &&
      JSON.stringify(initTools) === JSON.stringify(expectedTools) &&
      initSkills.length === 0 &&
      initSlash.length === 0;
    const p1LiveToolUse = turn1.toolUseId !== null && !turn1.turn2Detected;
    const p1AuditOk = audit1.exists && audit1.hasToolUse && audit1.hasValidRequestId && !audit1.hasSyntheticToolResult;

    console.log(
      `[K1] Turn 1 results: initOk=${p1ZeroLeakInit} (tools=${JSON.stringify(initTools)}, skills=${initSkills.length}, slash=${initSlash.length}), ` +
        `toolUseId=${turn1.toolUseId}, turn2Detected=${turn1.turn2Detected}, audit=${JSON.stringify(audit1)}`,
    );

    let turn2: TurnRunResult | null = null;
    let p2Ok = false;
    if (turn1.toolUseId && audit1.exists) {
      console.log(`[K1] Turn 2 (--resume ${activeSessionId}, tool_result + updated system prompt)...`);
      turn2 = await runSingleTurn({
        runner,
        env,
        args: compileInvocationArgs({
          model: "haiku",
          sessionMode: "resume",
          resumeSessionId: activeSessionId,
          systemPrompt: `${baseSystemPrompt} Also prefix every reply with [SNAP-OK].`,
          systemPromptSnapshotOff: true,
          mcpConfigPath: mcp.configPath,
          maxTurns: 1,
        }),
        stdinEvent: {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: turn1.toolUseId,
                content: '{"symbol":"XYZ","price":42.50}',
                is_error: false,
              },
              {
                type: "text",
                text: "Report the price concisely.",
              },
            ],
          },
        },
        haltOnToolUse: "none",
      });
      p2Ok =
        turn2.exitCode === 0 &&
        turn2.assistantText.includes("42.50") &&
        turn2.assistantText.includes("[SNAP-OK]");
      console.log(
        `[K1] Turn 2 results: exitCode=${turn2.exitCode}, ok=${p2Ok}, text=${JSON.stringify(turn2.assistantText)}, stderr=${JSON.stringify(turn2.stderr.slice(0, 300))}`,
      );
    }

    let turn3: TurnRunResult | null = null;
    let p3Ok = false;
    let u1Unmutated = false;
    const u2SessionId = crypto.randomUUID();
    createdSessionIds.push(u2SessionId);

    if (p2Ok && audit1.filePath) {
      const hashBeforeFork = sha256File(audit1.filePath);
      console.log(`[K1] Turn 3 (--resume ${activeSessionId} --fork-session --session-id ${u2SessionId})...`);
      turn3 = await runSingleTurn({
        runner,
        env,
        args: compileInvocationArgs({
          model: "haiku",
          sessionMode: "fork",
          resumeSessionId: activeSessionId,
          sessionId: u2SessionId,
          systemPrompt: baseSystemPrompt,
          systemPromptSnapshotOff: true,
          mcpConfigPath: mcp.configPath,
          maxTurns: 1,
        }),
        stdinEvent: {
          type: "user",
          message: {
            role: "user",
            content: [{ type: "text", text: "Reply with only the secret code and the price of XYZ." }],
          },
        },
        haltOnToolUse: "none",
      });
      const hashAfterFork = sha256File(audit1.filePath);
      u1Unmutated = hashBeforeFork === hashAfterFork;
      p3Ok =
        turn3.exitCode === 0 &&
        turn3.assistantText.includes("ALPHA-77") &&
        turn3.assistantText.includes("42.50") &&
        u1Unmutated;
      console.log(
        `[K1] Turn 3 results: exitCode=${turn3.exitCode}, ok=${p3Ok}, u1Unmutated=${u1Unmutated}, text=${JSON.stringify(turn3.assistantText)}`,
      );
    }

    const afterGlobal = snapshotGlobalClaudeState();
    const rawGlobalDiffs = diffSnapshots(beforeGlobal, afterGlobal);
    const { dockLeaks, unrelatedExternalActivity } = classifyGlobalDiffs(
      rawGlobalDiffs,
      createdSessionIds,
      path.basename(PROJECT_ROOT),
    );
    const p4ZeroGlobalTouch = dockLeaks.length === 0;

    const passed = p1ZeroLeakInit && p1LiveToolUse && p1AuditOk && p2Ok && p3Ok && p4ZeroGlobalTouch;
    const report = {
      timestamp: new Date().toISOString(),
      binaryVersion: probeSnap.binaryVersion,
      verdict: passed ? "K1-PASS" : "K1-FAIL",
      haltModeUsed,
      predicates: {
        p1ZeroLeakInit,
        p1LiveToolUse,
        p1AuditOk,
        p2Ok,
        p3Ok,
        u1Unmutated,
        p4ZeroGlobalTouch,
      },
      globalDiffs: dockLeaks,
      unrelatedExternalActivity,
      turn1: {
        initTools,
        initSkillsCount: initSkills.length,
        initSlashCount: initSlash.length,
        toolUseId: turn1.toolUseId,
        toolUseName: turn1.toolUseName,
        turn2Detected: turn1.turn2Detected,
        audit: audit1,
        stderr: turn1.stderr.slice(0, 500),
      },
      turn2: turn2
        ? {
            exitCode: turn2.exitCode,
            assistantText: turn2.assistantText,
            stderr: turn2.stderr.slice(0, 500),
          }
        : null,
      turn3: turn3
        ? {
            exitCode: turn3.exitCode,
            assistantText: turn3.assistantText,
            stderr: turn3.stderr.slice(0, 500),
          }
        : null,
    };

    fs.writeFileSync(path.join(STATE_ROOT, "k1-result.json"), JSON.stringify(report, null, 2), { mode: 0o600 });
    console.log(`\n========== VERDICT: ${report.verdict} (haltMode=${haltModeUsed}) ==========`);
    if (!p4ZeroGlobalTouch) {
      console.error("[K1] GLOBAL LEAK DETECTED:", dockLeaks);
    }
    if (!passed) {
      console.log("[K1] Full report written to .state/k1-result.json");
    }
  } finally {
    mcp.cleanup();
    cleanupSessionArtifacts(createdSessionIds);
  }
}

main().catch((err) => {
  console.error("[K1] Fatal error:", err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
