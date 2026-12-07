import { spawn, type ChildProcessByStdio } from "node:child_process";
import fs from "node:fs";
import type { Readable, Writable } from "node:stream";
import { childSpawnDefaults, killProcessTree, resolveSpawnCommand } from "./core/platform.ts";

export class ConcurrencyLimitError extends Error {
  public readonly statusCode: number = 429;
  public readonly errorType: string = "rate_limit_error";

  constructor(maxConcurrent: number, maxQueueSize: number) {
    super(
      maxQueueSize > 0
        ? `Concurrency pool (${maxConcurrent}) and wait queue (${maxQueueSize}) are full. Retry shortly.`
        : `Concurrency limit reached (${maxConcurrent} active requests). Retry after an active request completes.`,
    );
    this.name = "ConcurrencyLimitError";
  }
}

export class ProcessTimeoutError extends Error {
  public readonly statusCode: number = 504;
  public readonly errorType: string = "api_error";

  constructor(timeoutMs: number) {
    super(`Child process timed out after ${timeoutMs}ms`);
    this.name = "ProcessTimeoutError";
  }
}

export interface ProcessRunnerConfig {
  maxConcurrent?: number;
  /** Maximum queued requests waiting for a polite concurrency slot (0 disables queueing). */
  maxQueueSize?: number;
  /** Maximum time (ms) a request may wait in the queue before failing with 429. */
  queueTimeoutMs?: number;
  minRequestGapMs?: number;
  defaultTimeoutMs?: number;
  killEscalationMs?: number;
  onWarning?: (message: string) => void;
}

export interface SpawnProcessOptions {
  binaryPath: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdinPayload?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  cleanupPaths?: string[];
}

export interface RunningProcess {
  readonly pid: number | undefined;
  readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; aborted: boolean }>;
  terminate: (reason?: string) => void;
  wasTerminatedByCaller: () => boolean;
}

/**
 * Pluggable transport seam allowing alternative execution strategies (e.g. warm standby pool
 * or persistent bidirectional stream-json transport) without changing ClaudeProviderEngine.
 */
export interface RunnerTransport {
  spawnProcess: (options: SpawnProcessOptions) => Promise<RunningProcess>;
  getActiveCount: () => number;
  getQueuedCount: () => number;
  updateLimits: (limits: { maxConcurrent?: number; maxQueueSize?: number; minRequestGapMs?: number }) => void;
  drainAll: (graceMs?: number) => Promise<void>;
}

interface QueuedWaiter {
  grant: () => void;
  reject: (err: Error) => void;
}

function unlinkQuietly(filePaths: readonly string[]): void {
  for (const p of filePaths) {
    try {
      fs.rmSync(p, { force: true });
    } catch {
      // ignore cleanup failures
    }
  }
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  killProcessTree(pid, signal);
}

export class ProcessRunner implements RunnerTransport {
  private maxConcurrentVal: number;
  private maxQueueSizeVal: number;
  private queueTimeoutMsVal: number;
  private minRequestGapMsVal: number;
  public readonly defaultTimeoutMs: number;
  public readonly killEscalationMs: number;

  private activeCount: number = 0;
  private readonly waitQueue: QueuedWaiter[] = [];
  private readonly activePids: Set<number> = new Set();
  private lastSpawnAtMs: number = 0;
  private pacingChain: Promise<void> = Promise.resolve();

  constructor(config: ProcessRunnerConfig = {}) {
    const requestedMax = config.maxConcurrent ?? 2;
    this.maxConcurrentVal = Math.max(1, Math.floor(requestedMax));
    this.maxQueueSizeVal = Math.max(0, Math.floor(config.maxQueueSize ?? 16));
    this.queueTimeoutMsVal = Math.max(200, Math.floor(config.queueTimeoutMs ?? 45_000));
    this.minRequestGapMsVal = Math.max(0, Math.floor(config.minRequestGapMs ?? 0));
    this.defaultTimeoutMs = Math.max(1000, Math.floor(config.defaultTimeoutMs ?? 300_000));
    this.killEscalationMs = Math.max(200, Math.floor(config.killEscalationMs ?? 2000));

    if (this.maxConcurrentVal > 4 && config.onWarning) {
      config.onWarning(
        `maxConcurrent=${this.maxConcurrentVal} exceeds recommended personal-subscription ceiling (<= 4; default 2).`,
      );
    }
  }

  public get maxConcurrent(): number {
    return this.maxConcurrentVal;
  }

  public get maxQueueSize(): number {
    return this.maxQueueSizeVal;
  }

  public get minRequestGapMs(): number {
    return this.minRequestGapMsVal;
  }

  public updateLimits(limits: { maxConcurrent?: number; maxQueueSize?: number; minRequestGapMs?: number }): void {
    if (limits.maxConcurrent !== undefined) {
      this.maxConcurrentVal = Math.max(1, Math.floor(limits.maxConcurrent));
      this.pumpQueue();
    }
    if (limits.maxQueueSize !== undefined) {
      this.maxQueueSizeVal = Math.max(0, Math.floor(limits.maxQueueSize));
    }
    if (limits.minRequestGapMs !== undefined) {
      this.minRequestGapMsVal = Math.max(0, Math.floor(limits.minRequestGapMs));
    }
  }

  public getActiveCount(): number {
    return this.activeCount;
  }

  public getQueuedCount(): number {
    return this.waitQueue.length;
  }

  public getActivePids(): number[] {
    return [...this.activePids];
  }

  private pumpQueue(): void {
    while (this.activeCount < this.maxConcurrentVal && this.waitQueue.length > 0) {
      const next = this.waitQueue.shift()!;
      this.activeCount += 1;
      next.grant();
    }
  }

  private acquireSlot(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new Error("Request aborted before acquiring concurrency slot"));
    }

    if (this.activeCount < this.maxConcurrentVal) {
      this.activeCount += 1;
      return Promise.resolve();
    }

    if (this.waitQueue.length >= this.maxQueueSizeVal) {
      return Promise.reject(new ConcurrencyLimitError(this.maxConcurrentVal, this.maxQueueSizeVal));
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const waiter: QueuedWaiter = {
        grant: () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        reject: (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      };

      const removeFromQueue = (): void => {
        const idx = this.waitQueue.indexOf(waiter);
        if (idx !== -1) {
          this.waitQueue.splice(idx, 1);
        }
      };

      const onAbort = (): void => {
        removeFromQueue();
        waiter.reject(new Error("Request aborted while queued"));
      };

      const timer = setTimeout(() => {
        removeFromQueue();
        waiter.reject(new ConcurrencyLimitError(this.maxConcurrentVal, this.maxQueueSizeVal));
      }, this.queueTimeoutMsVal);
      timer.unref();

      signal?.addEventListener("abort", onAbort, { once: true });
      this.waitQueue.push(waiter);
    });
  }

  private async waitForPacing(signal?: AbortSignal): Promise<void> {
    if (this.minRequestGapMsVal <= 0) return;
    const prev = this.pacingChain;
    let release!: () => void;
    this.pacingChain = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      const now = Date.now();
      const waitMs = this.lastSpawnAtMs + this.minRequestGapMsVal - now;
      if (waitMs > 0) {
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new Error("Aborted while waiting for request pacing"));
            return;
          }
          const onAbort = (): void => {
            clearTimeout(timer);
            reject(new Error("Aborted while waiting for request pacing"));
          };
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          }, waitMs);
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
      this.lastSpawnAtMs = Date.now();
    } finally {
      release();
    }
  }

  public async spawnProcess(options: SpawnProcessOptions): Promise<RunningProcess> {
    const cleanupPaths = options.cleanupPaths ? [...options.cleanupPaths] : [];

    try {
      await this.acquireSlot(options.signal);
    } catch (err) {
      unlinkQuietly(cleanupPaths);
      throw err;
    }

    let slotReleased = false;
    const releaseSlot = (pid?: number): void => {
      if (pid) this.activePids.delete(pid);
      if (!slotReleased) {
        slotReleased = true;
        this.activeCount = Math.max(0, this.activeCount - 1);
        this.pumpQueue();
      }
    };

    try {
      await this.waitForPacing(options.signal);
    } catch (err) {
      releaseSlot();
      unlinkQuietly(cleanupPaths);
      throw err;
    }

    if (options.signal?.aborted) {
      releaseSlot();
      unlinkQuietly(cleanupPaths);
      throw new Error("Request aborted before process spawn");
    }

    let child: ChildProcessByStdio<Writable, Readable, Readable>;
    try {
      const cmd = resolveSpawnCommand(options.binaryPath, options.args);
      child = spawn(cmd.command, cmd.args, {
        cwd: options.cwd,
        env: options.env,
        ...childSpawnDefaults(true),
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      releaseSlot();
      unlinkQuietly(cleanupPaths);
      throw err;
    }

    const pid = child.pid;
    if (pid) {
      this.activePids.add(pid);
    }

    let terminatedByCaller = false;
    let timedOut = false;
    let aborted = false;
    let exited = false;
    let escalationTimer: NodeJS.Timeout | null = null;
    let timeoutTimer: NodeJS.Timeout | null = null;

    const clearTimers = (): void => {
      if (escalationTimer) {
        clearTimeout(escalationTimer);
        escalationTimer = null;
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
    };

    const terminate = (_reason?: string): void => {
      if (exited) return;
      terminatedByCaller = true;
      try {
        child.stdout.resume();
        child.stderr.resume();
      } catch {
        // ignore
      }
      killProcessGroup(pid, "SIGTERM");
      if (!escalationTimer) {
        escalationTimer = setTimeout(() => {
          if (!exited) {
            killProcessGroup(pid, "SIGKILL");
          }
        }, this.killEscalationMs);
        escalationTimer.unref();
      }
    };

    const onAbort = (): void => {
      aborted = true;
      terminate("abort_signal");
    };
    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    timeoutTimer = setTimeout(() => {
      if (!exited) {
        timedOut = true;
        terminate("timeout");
      }
    }, timeoutMs);
    timeoutTimer.unref();

    child.stdin.on("error", () => {
      // ignore EPIPE on early exit
    });

    if (options.stdinPayload !== undefined) {
      const payload = options.stdinPayload.endsWith("\n")
        ? options.stdinPayload
        : `${options.stdinPayload}\n`;
      child.stdin.end(payload, "utf8");
    } else {
      child.stdin.end();
    }

    const exitPromise = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      timedOut: boolean;
      aborted: boolean;
    }>((resolve) => {
      let settled = false;
      const finalize = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (settled) return;
        settled = true;
        exited = true;
        clearTimers();
        if (options.signal) {
          options.signal.removeEventListener("abort", onAbort);
        }
        releaseSlot(pid);
        unlinkQuietly(cleanupPaths);
        resolve({ code, signal, timedOut, aborted });
      };

      child.on("error", () => {
        finalize(null, null);
      });
      child.on("close", (code, signal) => {
        finalize(code, signal);
      });
    });

    return {
      pid,
      child,
      exitPromise,
      terminate,
      wasTerminatedByCaller: () => terminatedByCaller,
    };
  }

  public async drainAll(graceMs: number = 3000): Promise<void> {
    while (this.waitQueue.length > 0) {
      const w = this.waitQueue.shift()!;
      w.reject(new Error("Engine shutting down"));
    }
    const pids = [...this.activePids];
    for (const pid of pids) {
      killProcessGroup(pid, "SIGTERM");
    }
    const deadline = Date.now() + graceMs;
    while (this.activePids.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    for (const pid of [...this.activePids]) {
      killProcessGroup(pid, "SIGKILL");
      this.activePids.delete(pid);
    }
  }
}
