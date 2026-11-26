import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getTranscriptSearchRoot } from "./version_adapter.ts";

export class SessionConflictError extends Error {
  public readonly statusCode: number = 409;
  public readonly errorType: string = "invalid_request_error";

  constructor(sessionKey: string) {
    super(`Concurrent request already in flight for session '${sessionKey}'. Retry after the active turn completes.`);
    this.name = "SessionConflictError";
  }
}

export interface SessionStoreConfig {
  /**
   * false under settled K1-FAIL (stateless no-op stub, zero persistence).
   * true under K1-PASS (stateful lineage index with create/resume/fork + GC).
   */
  enabled: boolean;
  stateFilePath?: string;
  configDir: string;
  ttlSec?: number;
  maxEntries?: number;
  supportsResumeAt?: boolean;
}

export interface SessionCheckpoint {
  prefixHash: string;
  messageCount: number;
  assistantMessageUuid?: string;
}

export interface SessionRecord {
  sessionId: string;
  correlationKey: string;
  checkpoints: SessionCheckpoint[];
  createdAtMs: number;
  lastUsedAtMs: number;
}

export interface SessionResolution {
  mode: "stateless" | "create" | "resume" | "fork";
  sessionId?: string;
  resumeSessionId?: string;
  resumeSessionAt?: string;
  promptMode: "stateless" | "delta";
  release: () => void;
  commitTurn: (assistantMessageUuid?: string) => void;
}

export interface ResolveSessionInput {
  messages: unknown[];
  sessionKeyHeader?: string;
  metadataUserId?: string;
}

/**
 * Strips moving ephemeral fields (e.g. cache_control) recursively before deterministic hashing.
 */
export function stripEphemeralFields(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripEphemeralFields(item));
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const sortedKeys = Object.keys(obj)
      .filter((k) => k !== "cache_control")
      .sort();
    const clean: Record<string, unknown> = {};
    for (const k of sortedKeys) {
      const v = obj[k];
      if (v !== undefined) {
        clean[k] = stripEphemeralFields(v);
      }
    }
    return clean;
  }
  return value;
}

export function computePrefixHash(messagesSlice: readonly unknown[]): string {
  const canonical = JSON.stringify(stripEphemeralFields(messagesSlice));
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function findTranscriptPaths(rootDir: string, sessionId: string): string[] {
  const matches: string[] = [];
  if (!fs.existsSync(rootDir)) return matches;
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (entry === sessionId) {
          matches.push(full);
        } else {
          walk(full);
        }
      } else if (entry === `${sessionId}.jsonl`) {
        matches.push(full);
      }
    }
  };
  walk(rootDir);
  return matches;
}

export class SessionStore {
  public readonly enabled: boolean;
  private readonly stateFilePath: string | null;
  private readonly configDir: string;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly supportsResumeAt: boolean;

  private readonly records: Map<string, SessionRecord> = new Map();
  private readonly inFlightLocks: Set<string> = new Set();

  constructor(config: SessionStoreConfig) {
    this.enabled = config.enabled;
    this.stateFilePath = config.stateFilePath ? path.resolve(config.stateFilePath) : null;
    this.configDir = path.resolve(config.configDir);
    this.ttlMs = Math.max(10, config.ttlSec ?? 3600) * 1000;
    this.maxEntries = Math.max(1, config.maxEntries ?? 200);
    this.supportsResumeAt = config.supportsResumeAt ?? true;

    if (this.enabled && this.stateFilePath) {
      this.loadFromDisk();
    }
  }

  private loadFromDisk(): void {
    if (!this.stateFilePath || !fs.existsSync(this.stateFilePath)) return;
    try {
      const raw = fs.readFileSync(this.stateFilePath, "utf8");
      const parsed = JSON.parse(raw) as { sessions?: SessionRecord[] };
      if (Array.isArray(parsed.sessions)) {
        for (const rec of parsed.sessions) {
          if (rec && typeof rec.sessionId === "string" && Array.isArray(rec.checkpoints)) {
            this.records.set(rec.sessionId, rec);
          }
        }
      }
    } catch {
      // ignore corrupted index and rebuild cleanly
    }
  }

  private saveToDisk(): void {
    if (!this.enabled || !this.stateFilePath) return;
    const dir = path.dirname(this.stateFilePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.stateFilePath}.tmp.${process.pid}`;
    const payload = JSON.stringify({ sessions: [...this.records.values()] }, null, 2);
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, this.stateFilePath);
  }

  private deriveCorrelationKey(input: ResolveSessionInput): string {
    if (input.sessionKeyHeader && input.sessionKeyHeader.trim().length > 0) {
      return `hdr:${input.sessionKeyHeader.trim()}`;
    }
    if (input.metadataUserId && input.metadataUserId.trim().length > 0) {
      const digest = crypto.createHash("sha256").update(input.metadataUserId.trim()).digest("hex").slice(0, 24);
      return `uid:${digest}`;
    }
    return "hash:auto";
  }

  public resolve(input: ResolveSessionInput): SessionResolution {
    // K1-FAIL settled path: lightweight stateless no-op
    if (!this.enabled) {
      return {
        mode: "stateless",
        promptMode: "stateless",
        release: () => {},
        commitTurn: () => {},
      };
    }

    const correlationKey = this.deriveCorrelationKey(input);
    const messages = input.messages;
    const n = messages.length;
    const prefixBeforeLatest = n > 1 ? computePrefixHash(messages.slice(0, n - 1)) : null;

    let matchedRecord: SessionRecord | null = null;
    let matchedCheckpointIndex = -1;

    if (prefixBeforeLatest) {
      for (const rec of this.records.values()) {
        if (correlationKey !== "hash:auto" && rec.correlationKey !== correlationKey) {
          continue;
        }
        const idx = rec.checkpoints.findIndex(
          (cp) => cp.prefixHash === prefixBeforeLatest && cp.messageCount === n - 1,
        );
        if (idx !== -1) {
          matchedRecord = rec;
          matchedCheckpointIndex = idx;
          break;
        }
      }
    }

    // Lock key: sessionId if matched, or explicit correlation key if caller supplied one
    const lockKey = matchedRecord ? matchedRecord.sessionId : correlationKey !== "hash:auto" ? correlationKey : null;
    if (lockKey) {
      if (this.inFlightLocks.has(lockKey)) {
        throw new SessionConflictError(lockKey);
      }
      this.inFlightLocks.add(lockKey);
    }

    let released = false;
    const release = (): void => {
      if (!released && lockKey) {
        released = true;
        this.inFlightLocks.delete(lockKey);
      }
    };

    const fullPrefixAfterInput = computePrefixHash(messages);

    if (matchedRecord) {
      const isTip = matchedCheckpointIndex === matchedRecord.checkpoints.length - 1;
      const checkpoint = matchedRecord.checkpoints[matchedCheckpointIndex];

      if (isTip) {
        const rec = matchedRecord;
        return {
          mode: "resume",
          resumeSessionId: rec.sessionId,
          promptMode: "delta",
          release,
          commitTurn: (assistantMessageUuid?: string) => {
            rec.lastUsedAtMs = Date.now();
            rec.checkpoints.push({
              prefixHash: fullPrefixAfterInput,
              messageCount: n,
              assistantMessageUuid,
            });
            this.saveToDisk();
          },
        };
      }

      if (this.supportsResumeAt && checkpoint.assistantMessageUuid) {
        const childSessionId = crypto.randomUUID();
        const parentCheckpoints = matchedRecord.checkpoints.slice(0, matchedCheckpointIndex + 1);
        return {
          mode: "fork",
          resumeSessionId: matchedRecord.sessionId,
          sessionId: childSessionId,
          resumeSessionAt: checkpoint.assistantMessageUuid,
          promptMode: "delta",
          release,
          commitTurn: (assistantMessageUuid?: string) => {
            const now = Date.now();
            this.records.set(childSessionId, {
              sessionId: childSessionId,
              correlationKey,
              checkpoints: [
                ...parentCheckpoints,
                {
                  prefixHash: fullPrefixAfterInput,
                  messageCount: n,
                  assistantMessageUuid,
                },
              ],
              createdAtMs: now,
              lastUsedAtMs: now,
            });
            this.saveToDisk();
          },
        };
      }
    }

    // Create fresh session (if n > 1, prompt_mapper flattens full history so zero history is dropped)
    const newSessionId = crypto.randomUUID();
    return {
      mode: "create",
      sessionId: newSessionId,
      promptMode: n > 1 ? "stateless" : "delta",
      release,
      commitTurn: (assistantMessageUuid?: string) => {
        const now = Date.now();
        this.records.set(newSessionId, {
          sessionId: newSessionId,
          correlationKey,
          checkpoints: [
            {
              prefixHash: fullPrefixAfterInput,
              messageCount: n,
              assistantMessageUuid,
            },
          ],
          createdAtMs: now,
          lastUsedAtMs: now,
        });
        this.saveToDisk();
      },
    };
  }

  public recordAssistantTurn(sessionId: string, messagesIncludingAssistant: readonly unknown[], assistantMessageUuid?: string): void {
    if (!this.enabled) return;
    const rec = this.records.get(sessionId);
    if (!rec) return;
    const hash = computePrefixHash(messagesIncludingAssistant);
    rec.checkpoints.push({
      prefixHash: hash,
      messageCount: messagesIncludingAssistant.length,
      assistantMessageUuid,
    });
    rec.lastUsedAtMs = Date.now();
    this.saveToDisk();
  }

  public gc(nowMs: number = Date.now()): { removedSessions: string[]; removedArtifactPaths: string[] } {
    if (!this.enabled) {
      return { removedSessions: [], removedArtifactPaths: [] };
    }

    const expiredIds: string[] = [];
    for (const [sid, rec] of this.records.entries()) {
      if (this.inFlightLocks.has(sid)) continue;
      if (nowMs - rec.lastUsedAtMs > this.ttlMs) {
        expiredIds.push(sid);
      }
    }

    // LRU eviction if over maxEntries
    const remaining = [...this.records.values()]
      .filter((r) => !expiredIds.includes(r.sessionId) && !this.inFlightLocks.has(r.sessionId))
      .sort((a, b) => a.lastUsedAtMs - b.lastUsedAtMs);

    const overflow = this.records.size - expiredIds.length - this.maxEntries;
    if (overflow > 0) {
      for (let i = 0; i < Math.min(overflow, remaining.length); i += 1) {
        expiredIds.push(remaining[i].sessionId);
      }
    }

    const removedArtifactPaths: string[] = [];
    const searchRoot = getTranscriptSearchRoot(this.configDir);

    for (const sid of expiredIds) {
      this.records.delete(sid);
      const artifactPaths = findTranscriptPaths(searchRoot, sid);
      for (const p of artifactPaths) {
        try {
          fs.rmSync(p, { recursive: true, force: true });
          removedArtifactPaths.push(p);
        } catch {
          // ignore
        }
      }
    }

    if (expiredIds.length > 0) {
      this.saveToDisk();
    }

    return { removedSessions: expiredIds, removedArtifactPaths };
  }

  public size(): number {
    return this.records.size;
  }
}
