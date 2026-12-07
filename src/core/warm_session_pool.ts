import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AnthropicContentBlock } from "../prompt_mapper.ts";

export type WarmPoolContentBlock = AnthropicContentBlock;

export interface WarmPoolMessage {
  role: "user" | "assistant";
  blocks?: readonly WarmPoolContentBlock[];
  content?: string | readonly WarmPoolContentBlock[];
}

/**
 * Creates a self-contained empty `.git` barrier inside an isolated provider workdir
 * so CLI agents (`agy`, `codex`, etc.) never walk upward into parent directories
 * (such as `clidock`'s own repository) or ingest unrelated workspace files/rules.
 */
export function ensureIsolatedGitBarrier(workdir: string): void {
  const gitDir = path.join(workdir, ".git");
  const headPath = path.join(gitDir, "HEAD");
  if (fs.existsSync(headPath)) return;
  try {
    fs.mkdirSync(path.join(gitDir, "objects"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(gitDir, "refs", "heads"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(headPath, "ref: refs/heads/main\n", { mode: 0o600 });
    fs.writeFileSync(
      path.join(gitDir, "config"),
      "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n",
      { mode: 0o600 },
    );
  } catch {
    // Non-fatal if read-only filesystem
  }
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((v) => sortKeysDeep(v));
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      const val = obj[key];
      if (val !== undefined && key !== "cache_control") {
        out[key] = sortKeysDeep(val);
      }
    }
    return out;
  }
  return value;
}

export function computeCanonicalHash(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(sortKeysDeep(value))).digest("hex");
}

function getMessageBlocks(msg: WarmPoolMessage): readonly AnthropicContentBlock[] {
  if (Array.isArray(msg.blocks)) return msg.blocks;
  if (Array.isArray(msg.content)) return msg.content;
  if (typeof msg.content === "string") return [{ type: "text", text: msg.content }];
  return [];
}

/**
 * Normalizes conversation messages for multi-turn prefix matching across both
 * OpenAI Chat/Responses clients (e.g. Cherry Studio, which strips `reasoning_content`
 * on subsequent turns) and Anthropic Messages clients (which may echo `thinking` blocks).
 */
export function canonicalizeMessageForPrefix(msg: WarmPoolMessage): Record<string, unknown> {
  const normBlocks: Array<Record<string, unknown>> = [];
  let pendingText = "";

  const flushText = (): void => {
    const trimmed = pendingText.trim();
    if (trimmed.length > 0) {
      normBlocks.push({ type: "text", text: trimmed });
    }
    pendingText = "";
  };

  for (const blk of getMessageBlocks(msg)) {
    if (!blk || typeof blk !== "object") continue;
    const bType = blk.type;
    // Ignore ephemeral thinking blocks so OpenAI & Anthropic clients hash identically
    if (bType === "thinking" || bType === "redacted_thinking") {
      continue;
    }
    if (bType === "text" && typeof blk.text === "string") {
      pendingText = pendingText ? `${pendingText}\n${blk.text}` : blk.text;
      continue;
    }
    flushText();
    if (bType === "image" || bType === "audio" || bType === "document") {
      const src = blk.source && typeof blk.source === "object" ? (blk.source as Record<string, unknown>) : {};
      const dataStr = typeof src.data === "string" ? src.data : typeof src.url === "string" ? src.url : "";
      const digest = crypto.createHash("sha256").update(dataStr).digest("hex").slice(0, 24);
      normBlocks.push({
        type: bType,
        media_type: src.media_type ?? "",
        digest,
      });
    } else if (bType === "tool_use") {
      normBlocks.push({
        type: "tool_use",
        id: blk.id ?? "",
        name: blk.name ?? "",
        input: sortKeysDeep(blk.input ?? {}),
      });
    } else if (bType === "tool_result") {
      normBlocks.push({
        type: "tool_result",
        tool_use_id: blk.tool_use_id ?? "",
        content: typeof blk.content === "string" ? blk.content : JSON.stringify(sortKeysDeep(blk.content ?? "")),
      });
    } else {
      normBlocks.push(sortKeysDeep(blk) as Record<string, unknown>);
    }
  }
  flushText();

  return {
    role: msg.role,
    blocks: normBlocks,
  };
}

export function computeConversationPrefixHash(messages: readonly WarmPoolMessage[]): string {
  return computeCanonicalHash(messages.map((m) => canonicalizeMessageForPrefix(m)));
}

function isDeltaUserTurnMessages(
  deltaMessages: readonly WarmPoolMessage[],
  allowToolResultDelta: boolean,
): boolean {
  if (deltaMessages.length === 0) return false;
  for (const m of deltaMessages) {
    if (m.role !== "user") return false;
    if (!allowToolResultDelta) {
      for (const blk of getMessageBlocks(m)) {
        if (blk.type === "tool_result") return false;
      }
    }
  }
  return true;
}

export interface WarmSessionEntry<TPayload> {
  id: string;
  configHash: string;
  historyHash: string;
  messageCount: number;
  payload: TPayload;
  lastUsedAtMs: number;
  onDispose: () => void;
}

/**
 * Bounded LRU + TTL warm session pool enabling zero-configuration server-side prompt caching
 * (`cachedReadTokens` / `cachedInputTokens`) across multi-turn HTTP requests from stateless clients
 * like Cherry Studio, Cursor, Open WebUI, and standard OpenAI/Anthropic SDKs.
 */
export class WarmSessionPool<TPayload> {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly idleById: Map<string, WarmSessionEntry<TPayload>> = new Map();

  constructor(opts?: { maxEntries?: number; ttlMs?: number }) {
    this.maxEntries = Math.max(1, opts?.maxEntries ?? 16);
    this.ttlMs = Math.max(5_000, opts?.ttlMs ?? 10 * 60 * 1000);
  }

  public sweepExpired(nowMs: number = Date.now()): void {
    for (const [id, entry] of this.idleById.entries()) {
      if (nowMs - entry.lastUsedAtMs > this.ttlMs) {
        this.idleById.delete(id);
        try {
          entry.onDispose();
        } catch {
          // ignore cleanup errors
        }
      }
    }
  }

  /**
   * Atomically checks out the longest matching idle session whose conversation history
   * matches a prefix of `incomingMessages` under the same `configHash`.
   * Checked-out entries are removed from `idleById` so concurrent requests never collide.
   */
  public checkoutMatchingPrefix<TMsg extends WarmPoolMessage>(opts: {
    configHash: string;
    incomingMessages: readonly TMsg[];
    allowToolResultDelta?: boolean;
  }): { entry: WarmSessionEntry<TPayload>; deltaMessages: TMsg[]; hasToolResultDelta: boolean } | null {
    const now = Date.now();
    this.sweepExpired(now);

    const msgs = opts.incomingMessages;
    if (msgs.length < 2) return null;

    // Sort candidates by longest messageCount first, then most recently used
    const candidates = [...this.idleById.values()]
      .filter((e) => e.configHash === opts.configHash && e.messageCount > 0 && e.messageCount < msgs.length)
      .sort((a, b) => b.messageCount - a.messageCount || b.lastUsedAtMs - a.lastUsedAtMs);

    if (candidates.length === 0) return null;

    const allowToolResultDelta = opts.allowToolResultDelta === true;
    const prefixHashCache = new Map<number, string>();
    for (const cand of candidates) {
      const delta = msgs.slice(cand.messageCount);
      if (!isDeltaUserTurnMessages(delta, allowToolResultDelta)) continue;

      let pHash = prefixHashCache.get(cand.messageCount);
      if (!pHash) {
        pHash = computeConversationPrefixHash(msgs.slice(0, cand.messageCount));
        prefixHashCache.set(cand.messageCount, pHash);
      }
      if (pHash === cand.historyHash) {
        this.idleById.delete(cand.id);
        cand.lastUsedAtMs = now;
        const hasToolResultDelta = delta.some((m) => getMessageBlocks(m).some((b) => b.type === "tool_result"));
        return { entry: cand, deltaMessages: [...delta], hasToolResultDelta };
      }
    }
    return null;
  }

  /**
   * Checks a completed turn session into the warm pool with its updated history hash.
   * Supports both plain assistant text replies and structured assistant content blocks
   * (including `tool_use` blocks so subsequent agentic `tool_result` turns match seamlessly).
   */
  public checkin(opts: {
    id: string;
    configHash: string;
    requestMessages: readonly WarmPoolMessage[];
    assistantText?: string;
    assistantBlocks?: readonly WarmPoolContentBlock[];
    payload: TPayload;
    onDispose: () => void;
  }): void {
    const now = Date.now();
    this.sweepExpired(now);

    const existing = this.idleById.get(opts.id);
    if (existing) {
      this.idleById.delete(opts.id);
    }

    const assistantBlocks: WarmPoolContentBlock[] =
      opts.assistantBlocks && opts.assistantBlocks.length > 0
        ? [...opts.assistantBlocks]
        : [{ type: "text", text: opts.assistantText ?? "" }];

    const fullConversation: WarmPoolMessage[] = [
      ...opts.requestMessages,
      {
        role: "assistant",
        blocks: assistantBlocks,
      },
    ];
    const historyHash = computeConversationPrefixHash(fullConversation);

    while (this.idleById.size >= this.maxEntries) {
      const oldestKey = this.idleById.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = this.idleById.get(oldestKey);
      this.idleById.delete(oldestKey);
      try {
        evicted?.onDispose();
      } catch {
        // ignore
      }
    }

    this.idleById.set(opts.id, {
      id: opts.id,
      configHash: opts.configHash,
      historyHash,
      messageCount: fullConversation.length,
      payload: opts.payload,
      lastUsedAtMs: now,
      onDispose: opts.onDispose,
    });
  }

  public size(): number {
    return this.idleById.size;
  }

  public clearAll(): void {
    const entries = [...this.idleById.values()];
    this.idleById.clear();
    for (const entry of entries) {
      try {
        entry.onDispose();
      } catch {
        // ignore
      }
    }
  }
}
