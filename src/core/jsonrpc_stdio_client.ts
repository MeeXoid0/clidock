import { spawn, type ChildProcessByStdio } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import type { Readable, Writable } from "node:stream";
import { childSpawnDefaults, killProcessTree, resolveSpawnCommand } from "./platform.ts";

export class JsonRpcRemoteError extends Error {
  public readonly code: number;
  public readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "JsonRpcRemoteError";
    this.code = code;
    this.data = data;
  }
}

export interface JsonRpcNotificationMessage {
  method: string;
  params: Record<string, unknown>;
}

export interface JsonRpcServerRequestMessage {
  id: string | number;
  method: string;
  params: Record<string, unknown>;
}

export interface JsonRpcStdioClientOptions {
  label: string;
  binaryPath: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  defaultTimeoutMs?: number;
  killEscalationMs?: number;
  onInitialize?: (client: JsonRpcStdioClient) => Promise<void>;
  onStderrLine?: (line: string) => void;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  cleanupAbort?: () => void;
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  killProcessTree(pid, signal);
}

/**
 * Supervised newline-delimited JSON-RPC 2.0 client over stdio.
 * Shared by both Codex (`codex app-server --listen stdio://`) and Antigravity (`agy acp --stdio`).
 * Spawns in a detached process group (`detached: true`) and guarantees zero orphan child PIDs on close().
 */
export class JsonRpcStdioClient {
  private readonly opts: JsonRpcStdioClientOptions;
  private child: ChildProcessByStdio<Writable, Readable, Readable> | null = null;
  private rlOut: readline.Interface | null = null;
  private rlErr: readline.Interface | null = null;
  private startPromise: Promise<void> | null = null;
  private closedPermanently: boolean = false;
  private nextId: number = 1;

  private readonly pending: Map<string | number, PendingRpc> = new Map();
  private readonly notificationListeners: Set<(msg: JsonRpcNotificationMessage) => void> = new Set();
  private readonly serverRequestHandlers: Set<
    (
      msg: JsonRpcServerRequestMessage,
      respond: (result: unknown) => void,
      respondError: (code: number, message: string, data?: unknown) => void,
    ) => boolean | Promise<boolean>
  > = new Set();

  constructor(opts: JsonRpcStdioClientOptions) {
    this.opts = opts;
  }

  public get pid(): number | undefined {
    return this.child?.pid;
  }

  public isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  public onNotification(listener: (msg: JsonRpcNotificationMessage) => void): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  public onServerRequest(
    handler: (
      msg: JsonRpcServerRequestMessage,
      respond: (result: unknown) => void,
      respondError: (code: number, message: string, data?: unknown) => void,
    ) => boolean | Promise<boolean>,
  ): () => void {
    this.serverRequestHandlers.add(handler);
    return () => {
      this.serverRequestHandlers.delete(handler);
    };
  }

  public async ensureStarted(): Promise<void> {
    if (this.closedPermanently) {
      throw new Error(`${this.opts.label} JSON-RPC client is closed.`);
    }
    if (this.isRunning() && !this.startPromise) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this.spawnAndHandshake();
    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  private async spawnAndHandshake(): Promise<void> {
    const resolvedBin = path.resolve(this.opts.binaryPath);
    const resolvedCwd = path.resolve(this.opts.cwd);

    const cmd = resolveSpawnCommand(resolvedBin, this.opts.args);
    const child = spawn(cmd.command, cmd.args, {
      cwd: resolvedCwd,
      env: this.opts.env,
      ...childSpawnDefaults(true),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;

    child.stdin.on("error", () => {
      // ignore EPIPE on process exit
    });

    const rlOut = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const rlErr = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
    this.rlOut = rlOut;
    this.rlErr = rlErr;

    rlOut.on("line", (line) => {
      this.handleStdoutLine(line);
    });

    rlErr.on("line", (line) => {
      if (this.opts.onStderrLine) {
        this.opts.onStderrLine(line);
      }
    });

    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (this.child === child) {
        this.child = null;
      }
      rlOut.close();
      rlErr.close();
      const err = new Error(
        `${this.opts.label} JSON-RPC daemon exited (code=${String(code)}, signal=${String(signal)})`,
      );
      this.rejectAllPending(err);
    };

    child.once("error", (err) => {
      if (this.child === child) {
        this.child = null;
      }
      rlOut.close();
      rlErr.close();
      this.rejectAllPending(err instanceof Error ? err : new Error(String(err)));
    });

    child.once("close", onExit);

    if (this.opts.onInitialize) {
      try {
        await this.opts.onInitialize(this);
      } catch (err) {
        await this.terminateCurrentChild();
        throw err;
      }
    }
  }

  private writeRawJson(payload: Record<string, unknown>): void {
    if (!this.child || this.child.stdin.destroyed || !this.child.stdin.writable) {
      throw new Error(`${this.opts.label} stdin is not writable.`);
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
  }

  private handleStdoutLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed || !trimmed.startsWith("{")) return;

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string" && msg.method.length > 0;

    // 1. Response to a client-initiated request
    if (hasId && !hasMethod) {
      const id = msg.id as string | number;
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();

      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as Record<string, unknown>;
        const code = typeof errObj.code === "number" ? errObj.code : -32603;
        const errMsg = typeof errObj.message === "string" ? errObj.message : "JSON-RPC error";
        entry.reject(new JsonRpcRemoteError(code, errMsg, errObj.data));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 2. Server-initiated request (has both id and method, e.g. Codex item/tool/call or ACP request_permission)
    if (hasId && hasMethod) {
      const reqMsg: JsonRpcServerRequestMessage = {
        id: msg.id as string | number,
        method: msg.method as string,
        params: msg.params && typeof msg.params === "object" ? (msg.params as Record<string, unknown>) : {},
      };
      let responded = false;
      const respond = (result: unknown): void => {
        if (responded) return;
        responded = true;
        try {
          this.writeRawJson({ jsonrpc: "2.0", id: reqMsg.id, result });
        } catch {
          // ignore if closed
        }
      };
      const respondError = (code: number, message: string, data?: unknown): void => {
        if (responded) return;
        responded = true;
        try {
          this.writeRawJson({
            jsonrpc: "2.0",
            id: reqMsg.id,
            error: data !== undefined ? { code, message, data } : { code, message },
          });
        } catch {
          // ignore if closed
        }
      };

      void (async () => {
        for (const handler of this.serverRequestHandlers) {
          try {
            const handled = await handler(reqMsg, respond, respondError);
            if (handled || responded) return;
          } catch (err) {
            respondError(-32603, err instanceof Error ? err.message : String(err));
            return;
          }
        }
        if (!responded) {
          respondError(-32601, `Unhandled server request method: ${reqMsg.method}`);
        }
      })();
      return;
    }

    // 3. Server notification (method, no id)
    if (hasMethod) {
      const notif: JsonRpcNotificationMessage = {
        method: msg.method as string,
        params: msg.params && typeof msg.params === "object" ? (msg.params as Record<string, unknown>) : {},
      };
      for (const listener of this.notificationListeners) {
        try {
          listener(notif);
        } catch {
          // ignore listener errors
        }
      }
    }
  }

  public notifyRaw(method: string, params: Record<string, unknown> = {}): void {
    this.writeRawJson({
      jsonrpc: "2.0",
      method,
      params,
    });
  }

  public requestRaw<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    const id = this.nextId++;
    const timeoutMs = opts?.timeoutMs ?? this.opts.defaultTimeoutMs ?? 60_000;

    return new Promise<T>((resolve, reject) => {
      if (opts?.signal?.aborted) {
        reject(new Error(`JSON-RPC request '${method}' aborted before send.`));
        return;
      }

      const onAbort = (): void => {
        const cur = this.pending.get(id);
        if (cur) {
          this.pending.delete(id);
          clearTimeout(cur.timer);
          reject(new Error(`JSON-RPC request '${method}' aborted.`));
        }
      };

      const timer = setTimeout(() => {
        const cur = this.pending.get(id);
        if (cur) {
          this.pending.delete(id);
          opts?.signal?.removeEventListener("abort", onAbort);
          reject(new Error(`${this.opts.label} JSON-RPC '${method}' timed out after ${timeoutMs}ms.`));
        }
      }, timeoutMs);
      timer.unref();

      const cleanupAbort = opts?.signal
        ? (): void => {
            opts.signal!.removeEventListener("abort", onAbort);
          }
        : undefined;

      if (opts?.signal) {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
        cleanupAbort,
      });

      try {
        this.writeRawJson({
          jsonrpc: "2.0",
          id,
          method,
          params,
        });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        cleanupAbort?.();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public async request<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    await this.ensureStarted();
    return this.requestRaw<T>(method, params, opts);
  }

  public async notify(method: string, params: Record<string, unknown> = {}): Promise<void> {
    await this.ensureStarted();
    this.notifyRaw(method, params);
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(err);
    }
  }

  private async terminateCurrentChild(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = null;
    this.rlOut?.close();
    this.rlErr?.close();
    this.rlOut = null;
    this.rlErr = null;

    const pid = child.pid;
    if (child.exitCode !== null) return;

    const closed = new Promise<void>((resolve) => {
      child.once("close", () => resolve());
    });

    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    killProcessGroup(pid, "SIGTERM");

    const escMs = this.opts.killEscalationMs ?? 2000;
    const timer = setTimeout(() => {
      killProcessGroup(pid, "SIGKILL");
    }, escMs);
    timer.unref();

    await closed;
    clearTimeout(timer);
  }

  public async restart(): Promise<void> {
    await this.terminateCurrentChild();
    if (!this.closedPermanently) {
      await this.ensureStarted();
    }
  }

  public async close(): Promise<void> {
    this.closedPermanently = true;
    this.rejectAllPending(new Error(`${this.opts.label} JSON-RPC client closed.`));
    await this.terminateCurrentChild();
  }
}
