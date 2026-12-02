import { createHash } from "node:crypto";

interface CacheRecord {
  readonly expiresAt: number;
  readonly reason: string;
}

export class AllowDecisionCache {
  private readonly entries = new Map<string, CacheRecord>();
  private readonly maxEntries: number;

  constructor(maxEntries = 500) {
    this.maxEntries = maxEntries;
  }

  private buildKey(
    sessionID: string,
    workspaceDir: string,
    action: string,
    resources: readonly string[],
  ): string {
    const hash = createHash("sha256");
    hash.update(sessionID);
    hash.update("\0");
    hash.update(workspaceDir);
    hash.update("\0");
    hash.update(action);
    for (const resource of resources) {
      hash.update("\0");
      hash.update(resource);
    }
    return hash.digest("hex");
  }

  get(
    sessionID: string,
    workspaceDir: string,
    action: string,
    resources: readonly string[],
    now = Date.now(),
  ): { reason: string } | undefined {
    const key = this.buildKey(sessionID, workspaceDir, action, resources);
    const record = this.entries.get(key);
    if (!record) return undefined;
    if (record.expiresAt <= now) {
      this.entries.delete(key);
      return undefined;
    }
    return { reason: record.reason };
  }

  setAllow(
    sessionID: string,
    workspaceDir: string,
    action: string,
    resources: readonly string[],
    ttlMs: number,
    reason: string,
    now = Date.now(),
  ): void {
    if (ttlMs <= 0) return;
    const key = this.buildKey(sessionID, workspaceDir, action, resources);
    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, {
      expiresAt: now + ttlMs,
      reason,
    });
  }

  clear(): void {
    this.entries.clear();
  }
}
