import { spawn, type ChildProcessByStdio } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import readline from "node:readline";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { childSpawnDefaults, killProcessTree, resolveSpawnCommand } from "../../core/platform.ts";
import {
  WarmSessionPool,
  type WarmPoolContentBlock,
  type WarmPoolMessage,
} from "../../core/warm_session_pool.ts";
import { ProcessTimeoutError, type RunningProcess } from "../../process_runner.ts";
import type { ToolAliasMap } from "../../mcp_tool_bridge.ts";

export interface ClaudeWarmWorkerPoolConfig {
  maxWorkers?: number;
  ttlMs?: number;
  defaultTimeoutMs?: number;
  killEscalationMs?: number;
}

export interface SpawnWarmClaudeWorkerOptions {
  binaryPath: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  cleanupPaths?: string[];
  aliasMap?: ToolAliasMap;
  onDisposeExtra?: () => void;
}

interface ActiveTurnState {
  stdout: PassThrough;
  stderr: PassThrough;
  resolveExit: (res: {
    code: number | null;
    signal: NodeJS.Signals | null;
    timedOut: boolean;
    aborted: boolean;
  }) => void;
  timer: NodeJS.Timeout | null;
  cleanupAbort?: () => void;
  terminatedByCaller: boolean;
  settled: boolean;
}

function unlinkPathsQuietly(paths: readonly string[]): void {
  for (const p of paths) {
    try {
      fs.rmSync(p, { force: true });
    } catch {
      // ignore
    }
  }
}

/**
 * Persistent bidirectional NDJSON worker wrapping a single warm Claude CLI child process.
 * Keeps `stdin` open across turns so Turn 2..N skip cold binary boot (~800ms–2s) and reuse
 * Anthropic's server-side prompt cache seamlessly on stateless HTTP clients.
 */
export class PersistentClaudeWorker {
  public readonly id: string;
  public readonly aliasMap?: ToolAliasMap;
  private readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  private readonly rlOut: readline.Interface;
  private readonly cleanupPaths: string[];
  private readonly onDisposeExtra?: () => void;
  private readonly killEscalationMs: number;

  private activeTurn: ActiveTurnState | null = null;
  private exited: boolean = false;
  private poisoned: boolean = false;
  private disposed: boolean = false;
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  private readonly exitWaiters: Array<() => void> = [];

  constructor(opts: SpawnWarmClaudeWorkerOptions & { killEscalationMs: number }) {
    this.id = `cwarm_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    this.aliasMap = opts.aliasMap;
    this.cleanupPaths = opts.cleanupPaths ? [...opts.cleanupPaths] : [];
    this.onDisposeExtra = opts.onDisposeExtra;
    this.killEscalationMs = opts.killEscalationMs;

    const cmd = resolveSpawnCommand(opts.binaryPath, opts.args);
    this.child = spawn(cmd.command, cmd.args, {
      cwd: opts.cwd,
      env: opts.env,
      ...childSpawnDefaults(true),
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.stdin.on("error", () => {
      this.poisoned = true;
    });

    this.rlOut = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rlOut.on("line", (line) => {
      this.handleStdoutLine(line);
    });

    this.child.stderr.on("data", (chunk: Buffer | string) => {
      if (this.activeTurn && !this.activeTurn.settled) {
        this.activeTurn.stderr.write(chunk);
      }
    });

    this.child.once("error", () => {
      this.exited = true;
      this.poisoned = true;
      this.settleActiveTurn({ code: 1, signal: null, timedOut: false, aborted: false });
      this.cleanupResources();
      this.resolveExitWaiters();
    });

    this.child.once("close", (code, signal) => {
      this.exited = true;
      this.exitCode = code;
      this.exitSignal = signal;
      this.settleActiveTurn({ code, signal, timedOut: false, aborted: false });
      this.cleanupResources();
      this.resolveExitWaiters();
    });
  }

  private resolveExitWaiters(): void {
    while (this.exitWaiters.length > 0) {
      const fn = this.exitWaiters.shift();
      fn?.();
    }
  }

  public waitForExit(timeoutMs: number = 2500): Promise<void> {
    if (this.exited) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref();
      this.exitWaiters.push(finish);
    });
  }

  public get pid(): number | undefined {
    return this.child.pid;
  }

  public isReusable(): boolean {
    return (
      !this.exited &&
      !this.poisoned &&
      !this.disposed &&
      this.activeTurn === null &&
      !this.child.killed &&
      !this.child.stdin.destroyed &&
      this.child.stdin.writable
    );
  }

  private handleStdoutLine(rawLine: string): void {
    const turn = this.activeTurn;
    if (!turn || turn.settled) return;

    turn.stdout.write(`${rawLine}\n`);

    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("{")) return;
    try {
      const parsed = JSON.parse(trimmed) as { type?: unknown };
      if (parsed.type === "result") {
        // End of turn! Close the per-turn virtual stream while keeping the child alive for Turn N+1.
        this.settleActiveTurn({ code: 0, signal: null, timedOut: false, aborted: false });
      }
    } catch {
      // pass non-JSON lines through without failing
    }
  }

  private settleActiveTurn(res: {
    code: number | null;
    signal: NodeJS.Signals | null;
    timedOut: boolean;
    aborted: boolean;
  }): void {
    const turn = this.activeTurn;
    if (!turn || turn.settled) return;
    turn.settled = true;
    this.activeTurn = null;
    if (turn.timer) clearTimeout(turn.timer);
    turn.cleanupAbort?.();
    turn.stdout.end();
    turn.stderr.end();
    turn.resolveExit(res);
  }

  private cleanupResources(): void {
    this.rlOut.close();
    unlinkPathsQuietly(this.cleanupPaths);
    this.cleanupPaths.length = 0;
    if (this.onDisposeExtra) {
      try {
        this.onDisposeExtra();
      } catch {
        // ignore
      }
    }
  }

  /**
   * Executes a single NDJSON user turn on this persistent worker and returns a `RunningProcess`
   * facade compatible with `translateCliStream()`.
   */
  public runTurn(
    ndjsonLine: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): RunningProcess {
    if (!this.isReusable()) {
      throw new Error("Persistent Claude worker is no longer reusable.");
    }

    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const timeoutMs = opts?.timeoutMs ?? 300_000;

    let resolveExit!: ActiveTurnState["resolveExit"];
    const exitPromise = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      timedOut: boolean;
      aborted: boolean;
    }>((resolve) => {
      resolveExit = resolve;
    });

    const turnState: ActiveTurnState = {
      stdout,
      stderr,
      resolveExit,
      timer: null,
      terminatedByCaller: false,
      settled: false,
    };

    const killAndFail = (reason: "timeout" | "abort" | "terminate"): void => {
      this.poisoned = true;
      if (reason === "terminate") {
        turnState.terminatedByCaller = true;
      }
      this.dispose();
      this.settleActiveTurn({
        code: reason === "terminate" ? 0 : this.exitCode,
        signal: reason === "terminate" ? "SIGTERM" : this.exitSignal,
        timedOut: reason === "timeout",
        aborted: reason === "abort",
      });
    };

    if (timeoutMs > 0) {
      turnState.timer = setTimeout(() => {
        if (!turnState.settled) {
          stderr.write(`${new ProcessTimeoutError(timeoutMs).message}\n`);
          killAndFail("timeout");
        }
      }, timeoutMs);
      turnState.timer.unref();
    }

    if (opts?.signal) {
      const onAbort = (): void => {
        if (!turnState.settled) killAndFail("abort");
      };
      if (opts.signal.aborted) {
        this.activeTurn = turnState;
        killAndFail("abort");
      } else {
        opts.signal.addEventListener("abort", onAbort, { once: true });
        turnState.cleanupAbort = () => opts.signal!.removeEventListener("abort", onAbort);
      }
    }

    this.activeTurn = turnState;

    if (!turnState.settled) {
      try {
        const line = ndjsonLine.endsWith("\n") ? ndjsonLine : `${ndjsonLine}\n`;
        this.child.stdin.write(line, "utf8");
      } catch {
        killAndFail("terminate");
      }
    }

    const virtualChild = {
      pid: this.child.pid,
      stdin: this.child.stdin,
      stdout,
      stderr,
    } as unknown as ChildProcessByStdio<Writable, Readable, Readable>;

    return {
      pid: this.child.pid,
      child: virtualChild,
      exitPromise,
      terminate: () => {
        killAndFail("terminate");
      },
      wasTerminatedByCaller: () => turnState.terminatedByCaller,
    };
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.poisoned = true;
    try {
      if (!this.child.stdin.writableEnded && !this.child.stdin.destroyed) this.child.stdin.end();
    } catch {
      // ignore
    }
    if (!this.exited && this.child.pid) {
      const pid = this.child.pid;
      killProcessTree(pid, "SIGTERM");
      const esc = setTimeout(() => {
        if (!this.exited) killProcessTree(pid, "SIGKILL");
      }, this.killEscalationMs);
      esc.unref();
    } else {
      this.cleanupResources();
    }
  }
}

/**
 * Prefix-matched LRU + TTL pool of persistent Claude CLI `stream-json` workers.
 */
export class ClaudeWarmWorkerPool {
  private readonly pool: WarmSessionPool<PersistentClaudeWorker>;
  private readonly killEscalationMs: number;
  private readonly checkedOut: Set<PersistentClaudeWorker> = new Set();
  private readonly trackedWorkers: Set<PersistentClaudeWorker> = new Set();

  constructor(config: ClaudeWarmWorkerPoolConfig = {}) {
    this.pool = new WarmSessionPool<PersistentClaudeWorker>({
      maxEntries: Math.max(1, Math.floor(config.maxWorkers ?? 4)),
      ttlMs: Math.max(5_000, Math.floor(config.ttlMs ?? 5 * 60 * 1000)),
    });
    this.killEscalationMs = Math.max(200, Math.floor(config.killEscalationMs ?? 2000));
  }

  public checkoutMatchingPrefix<TMsg extends WarmPoolMessage>(opts: {
    configHash: string;
    incomingMessages: readonly TMsg[];
    allowToolResultDelta?: boolean;
  }): { worker: PersistentClaudeWorker; deltaMessages: TMsg[]; hasToolResultDelta: boolean } | null {
    const hit = this.pool.checkoutMatchingPrefix(opts);
    if (!hit) return null;
    const worker = hit.entry.payload;
    if (!worker.isReusable()) {
      worker.dispose();
      return null;
    }
    this.checkedOut.add(worker);
    return {
      worker,
      deltaMessages: hit.deltaMessages,
      hasToolResultDelta: hit.hasToolResultDelta,
    };
  }

  public spawnWorker(opts: SpawnWarmClaudeWorkerOptions): PersistentClaudeWorker {
    const worker = new PersistentClaudeWorker({
      ...opts,
      killEscalationMs: this.killEscalationMs,
    });
    this.checkedOut.add(worker);
    this.trackedWorkers.add(worker);
    void worker.waitForExit(0x7fffffff).then(() => {
      this.trackedWorkers.delete(worker);
    });
    return worker;
  }

  public checkin(opts: {
    worker: PersistentClaudeWorker;
    configHash: string;
    requestMessages: readonly WarmPoolMessage[];
    assistantText?: string;
    assistantBlocks?: readonly WarmPoolContentBlock[];
  }): boolean {
    this.checkedOut.delete(opts.worker);
    if (!opts.worker.isReusable()) {
      opts.worker.dispose();
      return false;
    }
    this.pool.checkin({
      id: opts.worker.id,
      configHash: opts.configHash,
      requestMessages: opts.requestMessages,
      assistantText: opts.assistantText,
      assistantBlocks: opts.assistantBlocks,
      payload: opts.worker,
      onDispose: () => opts.worker.dispose(),
    });
    return true;
  }

  public releaseAndDispose(worker: PersistentClaudeWorker): void {
    this.checkedOut.delete(worker);
    worker.dispose();
  }

  public idleCount(): number {
    return this.pool.size();
  }

  public clearAll(): void {
    this.pool.clearAll();
    for (const w of [...this.checkedOut]) {
      this.checkedOut.delete(w);
      w.dispose();
    }
  }

  /**
   * Disposes all pooled and active workers and waits for child processes to actually exit
   * (critical on Windows so `cwd` / `workdir` directory locks are released before close returns).
   */
  public async close(timeoutMs: number = 2500): Promise<void> {
    const workers = [...this.trackedWorkers];
    this.clearAll();
    for (const w of workers) {
      w.dispose();
    }
    await Promise.all(workers.map((w) => w.waitForExit(timeoutMs)));
  }
}
