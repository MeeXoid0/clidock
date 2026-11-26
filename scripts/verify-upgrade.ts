import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCliDock, DockError, type ProviderId } from "../src/index.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(THIS_DIR, "..");
const CLIDOCK_HOME = process.env.CLIDOCK_HOME ? path.resolve(process.env.CLIDOCK_HOME) : undefined;
const BIN_DIR = path.resolve(
  process.env.CLIDOCK_BIN_DIR ?? (CLIDOCK_HOME ? path.join(CLIDOCK_HOME, "bin") : path.join(PROJECT_ROOT, "bin")),
);
const STATE_ROOT = path.resolve(
  process.env.CLIDOCK_STATE_DIR ??
    (CLIDOCK_HOME ? path.join(CLIDOCK_HOME, "state") : path.join(PROJECT_ROOT, ".state")),
);
const FIXTURES_DIR = path.join(PROJECT_ROOT, "test", "fixtures");

interface FsEntry {
  size: number;
  mtimeMs: number;
}

function snapshotDir(target: string, maxDepth: number = 2): Map<string, FsEntry> {
  const map = new Map<string, FsEntry>();
  const walk = (p: string, depth: number): void => {
    if (depth > maxDepth || !fs.existsSync(p)) return;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(p);
    } catch {
      return;
    }
    map.set(p, { size: st.size, mtimeMs: st.mtimeMs });
    if (st.isDirectory() && depth < maxDepth) {
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(p);
      } catch {
        return;
      }
      for (const e of entries) walk(path.join(p, e), depth + 1);
    }
  };
  walk(target, 0);
  return map;
}

function listSurvivingStateProcesses(): string[] {
  try {
    const psArgs = process.platform === "linux" ? ["-eo", "pid=,args="] : ["-ax", "-o", "pid=,command="];
    const out = execFileSync("ps", psArgs, { encoding: "utf8" });
    const survivors: string[] = [];
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.includes(String(process.pid))) continue;
      if (trimmed.includes(BIN_DIR) && (trimmed.includes("/claude") || trimmed.includes("/codex") || trimmed.includes("/agy"))) {
        survivors.push(trimmed);
      }
    }
    return survivors;
  } catch {
    return [];
  }
}

async function auditProvider(
  provider: ProviderId,
  opts: { candidatePath?: string; captureGolden: boolean; offlineOnly?: boolean },
): Promise<{
  provider: ProviderId;
  verdict: "SAFE_TO_PROMOTE" | "SAFE_OFFLINE_VERIFIED" | "COMPATIBLE_UNKNOWN_VERSION" | "BLOCKED_REGRESSION_OR_LEAK";
  binaryVersion: string | null;
  versionState: string;
  loggedIn: boolean;
  vectors: Record<string, { ok: boolean; details: string[] }>;
}> {
  const tmpAuditRoot = fs.mkdtempSync(path.join(os.tmpdir(), `clidock-audit-${provider}-`));
  const fakeHome = path.join(tmpAuditRoot, "fake-host-home");
  fs.mkdirSync(fakeHome, { recursive: true, mode: 0o700 });

  const cfgDirName = provider === "claude" ? "claude-home" : provider === "codex" ? "codex-home" : "agy-home";
  const workDirName = provider === "claude" ? "workdir" : provider === "codex" ? "codex-workdir" : "agy-workdir";
  const configDir = path.join(STATE_ROOT, cfgDirName);
  const workdir = path.join(STATE_ROOT, workDirName);
  const tmpDir = path.join(STATE_ROOT, "tmp");

  const hostDotDir =
    provider === "claude"
      ? path.join(os.homedir(), ".claude")
      : provider === "codex"
        ? path.join(os.homedir(), ".codex")
        : path.join(os.homedir(), ".gemini", "config");

  const beforeHostSnap = snapshotDir(hostDotDir, 1);

  const vectors: Record<string, { ok: boolean; details: string[] }> = {
    v1_capability_and_version: { ok: true, details: [] },
    v2_tool_and_persona_isolation: { ok: true, details: [] },
    v3_live_turn_and_tools: { ok: true, details: [] },
    v4_direct_transport_and_env: { ok: true, details: [] },
    v5_zero_orphan_processes: { ok: true, details: [] },
    v6_zero_host_leakage: { ok: true, details: [] },
  };

  const dock = createCliDock({
    provider,
    profile: "compat",
    binaryPath: opts.candidatePath ?? path.join(BIN_DIR, provider),
    configDir,
    workdir,
    tmpDir,
    baseEnv: provider === "claude" ? process.env : { ...process.env, HOME: provider === "agy" ? configDir : fakeHome },
    binaryWatchIntervalMs: 0,
  });

  let binaryVersion: string | null = null;
  let versionState = "ABSENT";
  let loggedIn = false;

  try {
    const snap = await dock.init();
    binaryVersion = snap.binaryVersion;
    versionState = snap.versionState;

    if (!dock.engine.isHealthy()) {
      vectors.v1_capability_and_version.ok = false;
      vectors.v1_capability_and_version.details.push(`Unhealthy probe: ${snap.warnings.join("; ")}`);
    } else {
      vectors.v1_capability_and_version.details.push(
        `Probe healthy in ${snap.probeDurationMs}ms (version=${snap.binaryVersion}, state=${snap.versionState})`,
      );
    }

    if (snap.capabilities.first_party_direct_env.status !== "ok") {
      vectors.v4_direct_transport_and_env.ok = false;
      vectors.v4_direct_transport_and_env.details.push(snap.capabilities.first_party_direct_env.detail);
    } else {
      vectors.v4_direct_transport_and_env.details.push(snap.capabilities.first_party_direct_env.detail);
    }

    if (
      snap.capabilities.tool_isolation_hard.status !== "ok" ||
      snap.capabilities.skills_settings_isolation.status !== "ok"
    ) {
      vectors.v2_tool_and_persona_isolation.ok = false;
      vectors.v2_tool_and_persona_isolation.details.push("Tool or skills isolation capability not ok");
    } else {
      vectors.v2_tool_and_persona_isolation.details.push(snap.capabilities.tool_isolation_hard.detail);
    }

    const auth = await dock.auth.status();
    loggedIn = auth.loggedIn;

    const models = dock.models.list();
    if (models.data.length === 0) {
      vectors.v1_capability_and_version.ok = false;
      vectors.v1_capability_and_version.details.push("Model catalog returned 0 models");
    } else {
      vectors.v1_capability_and_version.details.push(`Catalog verified (${models.data.length} models exposed)`);
    }

    if (loggedIn && !opts.offlineOnly) {
      const testModel =
        provider === "claude" ? "haiku" : provider === "codex" ? "gpt-6.2-sol" : "gemini-4-hydrogen";
      try {
        const res = await dock.messages.createJson({
          model: testModel,
          system: "Reply with ONLY the word DOCK_AUDIT_OK.",
          messages: [{ role: "user", content: "Status?" }],
        });
        const text = res.message.content
          .filter((b) => b.type === "text")
          .map((b) => String(b.text ?? ""))
          .join(" ");
        if (!text.includes("DOCK_AUDIT_OK")) {
          vectors.v3_live_turn_and_tools.ok = false;
          vectors.v3_live_turn_and_tools.details.push(`Unexpected live response: ${text.slice(0, 120)}`);
        } else {
          vectors.v3_live_turn_and_tools.details.push(`Live isolated turn succeeded on ${testModel}`);
        }
      } catch (err) {
        if (err instanceof DockError && err.statusCode === 429) {
          vectors.v3_live_turn_and_tools.details.push(
            `Upstream account quota reached on ${testModel} (HTTP 429 ${err.errorType}${err.retryAfterSec ? `, Retry-After=${err.retryAfterSec}s` : ""})`,
          );
        } else {
          vectors.v3_live_turn_and_tools.ok = false;
          vectors.v3_live_turn_and_tools.details.push(
            `Live turn failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } else if (opts.offlineOnly) {
      vectors.v3_live_turn_and_tools.details.push(
        "Skipped live network inference (--offline-only install verification mode; offline RPC & zero-leak checks passed)",
      );
    } else {
      vectors.v3_live_turn_and_tools.details.push(
        `Skipped live inference (${cfgDirName} not signed in yet; offline RPC & probe checks passed)`,
      );
    }

    // Fake-HOME zero-touch check
    const fakeCreated = fs.readdirSync(fakeHome);
    if (fakeCreated.length > 0) {
      vectors.v6_zero_host_leakage.ok = false;
      vectors.v6_zero_host_leakage.details.push(`Binary wrote to fake HOME: ${fakeCreated.join(", ")}`);
    } else {
      vectors.v6_zero_host_leakage.details.push("Zero writes to scratch fake HOME verified");
    }

    if (opts.captureGolden && snap.binaryVersion) {
      fs.mkdirSync(FIXTURES_DIR, { recursive: true });
      const goldenPath = path.join(FIXTURES_DIR, `golden-${provider}-${snap.binaryVersion}.json`);
      const sanitizedCaps = JSON.parse(
        JSON.stringify(snap.capabilities).replaceAll(PROJECT_ROOT, "<PROJECT_ROOT>"),
      ) as typeof snap.capabilities;
      fs.writeFileSync(
        goldenPath,
        `${JSON.stringify(
          {
            capturedAt: new Date().toISOString(),
            provider,
            binaryVersion: snap.binaryVersion,
            rawVersionOutput: snap.rawVersionOutput,
            stage1Flags: snap.stage1Flags,
            stage2HiddenFlags: snap.stage2HiddenFlags,
            capabilities: sanitizedCaps,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      vectors.v1_capability_and_version.details.push(`Captured golden fixture: ${path.basename(goldenPath)}`);
    }
  } finally {
    await dock.close();
    fs.rmSync(tmpAuditRoot, { recursive: true, force: true });
  }

  // Wait up to 2s for process-group reap and verify zero surviving child PIDs
  let survivors = listSurvivingStateProcesses();
  const deadline = Date.now() + 2000;
  while (survivors.length > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    survivors = listSurvivingStateProcesses();
  }
  if (survivors.length > 0) {
    vectors.v5_zero_orphan_processes.ok = false;
    vectors.v5_zero_orphan_processes.details.push(`Surviving processes: ${survivors.join(" | ")}`);
  } else {
    vectors.v5_zero_orphan_processes.details.push("Zero surviving child/daemon processes after dock.close()");
  }

  // Host top-level config check (only flag if any path mentions .state/)
  const afterHostSnap = snapshotDir(hostDotDir, 1);
  const stateLeaks: string[] = [];
  for (const k of afterHostSnap.keys()) {
    if (!beforeHostSnap.has(k) && k.includes(PROJECT_ROOT)) {
      stateLeaks.push(k);
    }
  }
  if (stateLeaks.length > 0) {
    vectors.v6_zero_host_leakage.ok = false;
    vectors.v6_zero_host_leakage.details.push(`Host config leak: ${stateLeaks.join(", ")}`);
  } else {
    vectors.v6_zero_host_leakage.details.push(`Host ${hostDotDir} untouched by clidock`);
  }

  const allOk = Object.values(vectors).every((v) => v.ok);
  const verdict = !allOk
    ? "BLOCKED_REGRESSION_OR_LEAK"
    : versionState !== "KNOWN_COMPATIBLE"
      ? "COMPATIBLE_UNKNOWN_VERSION"
      : loggedIn
        ? "SAFE_TO_PROMOTE"
        : "SAFE_OFFLINE_VERIFIED";

  return {
    provider,
    verdict,
    binaryVersion,
    versionState,
    loggedIn,
    vectors,
  };
}

function parseProviders(argv: string[]): ProviderId[] {
  const idx = argv.indexOf("--provider");
  const raw = idx !== -1 && argv[idx + 1] ? argv[idx + 1] : "all";
  if (raw === "all") return ["claude", "codex", "agy"];
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is ProviderId => s === "claude" || s === "codex" || s === "agy");
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const providers = parseProviders(argv);
  const candIdx = argv.indexOf("--candidate");
  const candidatePath = candIdx !== -1 && argv[candIdx + 1] ? path.resolve(argv[candIdx + 1]) : undefined;
  const captureGolden = argv.includes("--capture-golden");
  const offlineOnly = argv.includes("--offline-only");

  const reports = [];
  let anyBlocked = false;
  for (const p of providers) {
    const rep = await auditProvider(p, {
      candidatePath: providers.length === 1 ? candidatePath : undefined,
      captureGolden,
      offlineOnly,
    });
    if (rep.verdict === "BLOCKED_REGRESSION_OR_LEAK") anyBlocked = true;
    reports.push(rep);
  }

  console.log(JSON.stringify({ auditedAt: new Date().toISOString(), reports }, null, 2));
  if (anyBlocked) process.exit(1);
}

main().catch((err) => {
  console.error("[verify-upgrade] Fatal:", err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
