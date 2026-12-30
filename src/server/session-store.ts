import {
  mkdir,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { SessionSnapshot } from "../loop/agent-loop.js";

export interface PersistedSessionRecord {
  sessionId: string;
  title: string;
  provider: string;
  model: string;
  createdAt: number;
  updatedAt: number;
  userTurnsCompleted: number;
  rpcCallsTotal: number;
  snapshot: SessionSnapshot;
}

export interface SessionListItem {
  sessionId: string;
  title: string;
  provider: string;
  model: string;
  createdAt: number;
  updatedAt: number;
  taskCount: number;
  totalTokens: number;
  costCny: number;
  costUsd: number;
  savedCostPercent: number;
}

function safeFileId(sessionId: string): string {
  return sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "default";
}

function deriveTitle(rec: PersistedSessionRecord): string {
  if (rec.title && rec.title !== "新对话") return rec.title;
  const firstUser = rec.snapshot.history.find((m) => m.role === "user");
  if (firstUser && firstUser.role === "user") {
    const clean = firstUser.text.replace(/\s+/g, " ").trim();
    return clean.length > 28 ? `${clean.slice(0, 28)}...` : clean || "新对话";
  }
  return "新对话";
}

/**
 * Atomic JSON file-backed session persistence store (zero DB dependencies).
 *
 * Security invariant: API keys are NEVER persisted in session JSON files.
 */
export class SessionStore {
  private readonly dir: string;

  constructor(storageDir: string) {
    this.dir = storageDir;
  }

  private filePath(sessionId: string): string {
    return path.join(this.dir, `${safeFileId(sessionId)}.json`);
  }

  async save(record: PersistedSessionRecord): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const normalized: PersistedSessionRecord = {
      ...record,
      title: deriveTitle(record),
      updatedAt: Date.now(),
    };
    const target = this.filePath(record.sessionId);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify(normalized, null, 2), "utf8");
    await rename(tmp, target);
  }

  async load(sessionId: string): Promise<PersistedSessionRecord | null> {
    try {
      const raw = await readFile(this.filePath(sessionId), "utf8");
      return JSON.parse(raw) as PersistedSessionRecord;
    } catch {
      return null;
    }
  }

  async list(): Promise<SessionListItem[]> {
    try {
      await mkdir(this.dir, { recursive: true });
      const files = await readdir(this.dir);
      const items: SessionListItem[] = [];

      for (const f of files) {
        if (!f.endsWith(".json")) continue;
        try {
          const raw = await readFile(path.join(this.dir, f), "utf8");
          const rec = JSON.parse(raw) as PersistedSessionRecord;
          const bills = rec.snapshot?.taskBillings ?? [];
          let totalTokens = 0;
          let costCny = 0;
          let costUsd = 0;
          let tradCny = 0;
          for (const b of bills) {
            totalTokens += b.lean?.totalTokens ?? 0;
            costCny += b.lean?.costCny ?? 0;
            costUsd += b.lean?.costUsd ?? 0;
            tradCny += b.traditionalBaseline?.costCny ?? 0;
          }
          const savedCostPercent =
            tradCny > 0
              ? Math.round(((tradCny - costCny) / tradCny) * 1000) / 10
              : 0;
          items.push({
            sessionId: rec.sessionId,
            title: deriveTitle(rec),
            provider: rec.provider,
            model: rec.model,
            createdAt: rec.createdAt,
            updatedAt: rec.updatedAt,
            taskCount: bills.length,
            totalTokens,
            costCny,
            costUsd,
            savedCostPercent,
          });
        } catch {
          // Skip corrupt file safely
        }
      }

      return items.sort((a, b) => b.updatedAt - a.updatedAt);
    } catch {
      return [];
    }
  }

  async delete(sessionId: string): Promise<boolean> {
    try {
      await unlink(this.filePath(sessionId));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Forks an existing session into a brand-new persisted session ID (optionally keeping only the first N tasks).
   */
  async fork(
    sourceSessionId: string,
    newSessionId: string,
    keepTaskCount?: number
  ): Promise<PersistedSessionRecord | null> {
    const src = await this.load(sourceSessionId);
    if (!src) return null;

    const clonedSnap: SessionSnapshot = structuredClone(src.snapshot);
    if (
      typeof keepTaskCount === "number" &&
      keepTaskCount >= 0 &&
      keepTaskCount < clonedSnap.taskBillings.length
    ) {
      clonedSnap.taskBillings = clonedSnap.taskBillings.slice(0, keepTaskCount);
      // Trim history right after the Nth user-turn boundary
      let seenUsers = 0;
      let cutIdx = clonedSnap.history.length;
      for (let i = 0; i < clonedSnap.history.length; i++) {
        if (clonedSnap.history[i]!.role === "user") {
          seenUsers++;
          if (seenUsers > keepTaskCount) {
            cutIdx = i;
            break;
          }
        }
      }
      clonedSnap.history = clonedSnap.history.slice(0, cutIdx);
      const totalStepsKept = clonedSnap.taskBillings.reduce(
        (s, b) => s + (b.steps ?? 0),
        0
      );
      clonedSnap.stepUsages = clonedSnap.stepUsages.slice(0, totalStepsKept);
    }

    const forked: PersistedSessionRecord = {
      sessionId: newSessionId,
      title: `${deriveTitle(src)} (分支)`,
      provider: src.provider,
      model: src.model,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      userTurnsCompleted: clonedSnap.taskBillings.length,
      rpcCallsTotal: src.rpcCallsTotal,
      snapshot: clonedSnap,
    };
    await this.save(forked);
    return forked;
  }
}
