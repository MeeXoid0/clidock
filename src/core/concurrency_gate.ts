import { ConcurrencyLimitError } from "../process_runner.ts";

export interface ConcurrencyGateConfig {
  maxConcurrent?: number;
  maxQueueSize?: number;
  queueTimeoutMs?: number;
  minRequestGapMs?: number;
  onWarning?: (message: string) => void;
}

export interface SlotLease {
  release: () => void;
}

interface QueuedWaiter {
  grant: () => void;
  reject: (err: Error) => void;
}

/**
 * Polite per-provider concurrency semaphore with bounded FIFO wait queue and optional pacing.
 * Used by persistent JSON-RPC backends (Codex app-server & Antigravity ACP) where turns
 * multiplex over a single supervised daemon process rather than spawning a child per turn.
 */
export class ConcurrencyGate {
  private maxConcurrentVal: number;
  private maxQueueSizeVal: number;
  private queueTimeoutMsVal: number;
  private minRequestGapMsVal: number;

  private activeCount: number = 0;
  private readonly waitQueue: QueuedWaiter[] = [];
  private lastStartAtMs: number = 0;
  private pacingChain: Promise<void> = Promise.resolve();

  constructor(config: ConcurrencyGateConfig = {}) {
    this.maxConcurrentVal = Math.max(1, Math.floor(config.maxConcurrent ?? 2));
    this.maxQueueSizeVal = Math.max(0, Math.floor(config.maxQueueSize ?? 16));
    this.queueTimeoutMsVal = Math.max(200, Math.floor(config.queueTimeoutMs ?? 45_000));
    this.minRequestGapMsVal = Math.max(0, Math.floor(config.minRequestGapMs ?? 0));

    if (this.maxConcurrentVal > 4 && config.onWarning) {
      config.onWarning(
        `maxConcurrent=${this.maxConcurrentVal} exceeds recommended personal-subscription ceiling (<= 4; default 2).`,
      );
    }
  }

  public getActiveCount(): number {
    return this.activeCount;
  }

  public getQueuedCount(): number {
    return this.waitQueue.length;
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

  private pumpQueue(): void {
    while (this.activeCount < this.maxConcurrentVal && this.waitQueue.length > 0) {
      const next = this.waitQueue.shift()!;
      this.activeCount += 1;
      next.grant();
    }
  }

  private acquireRawSlot(signal?: AbortSignal): Promise<void> {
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
        if (idx !== -1) this.waitQueue.splice(idx, 1);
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
      const waitMs = this.lastStartAtMs + this.minRequestGapMsVal - Date.now();
      if (waitMs > 0) {
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new Error("Aborted while waiting for pacing"));
            return;
          }
          const onAbort = (): void => {
            clearTimeout(timer);
            reject(new Error("Aborted while waiting for pacing"));
          };
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          }, waitMs);
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
      this.lastStartAtMs = Date.now();
    } finally {
      release();
    }
  }

  public async acquire(signal?: AbortSignal): Promise<SlotLease> {
    await this.acquireRawSlot(signal);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.activeCount = Math.max(0, this.activeCount - 1);
      this.pumpQueue();
    };

    try {
      await this.waitForPacing(signal);
    } catch (err) {
      release();
      throw err;
    }

    if (signal?.aborted) {
      release();
      throw new Error("Request aborted after acquiring concurrency slot");
    }

    return { release };
  }

  public rejectQueued(reason: string = "Engine shutting down"): void {
    while (this.waitQueue.length > 0) {
      const w = this.waitQueue.shift()!;
      w.reject(new Error(reason));
    }
  }
}
