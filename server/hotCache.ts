export interface HotTurnEntry {
  msgId: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
}

interface CacheBucket<T> {
  value: T;
  expiresAt: number;
}

/**
 * Tier 1 — Hot Ephemeral State (In-Memory TTL Cache):
 * - Stores active session hot windows (last 10–15 turns, strict 1–24h TTL)
 * - Stores sliding-window per-user/per-tenant rate limit counters
 * - Stores short-lived read-only tool response caches
 */
export class HotCache {
  private readonly turnsCache = new Map<string, CacheBucket<HotTurnEntry[]>>();
  private readonly rateBuckets = new Map<string, number[]>();
  private readonly toolCache = new Map<string, CacheBucket<unknown>>();
  private readonly defaultTurnTtlMs: number;
  private readonly maxHotTurns: number;

  constructor(opts?: { turnTtlHours?: number; maxHotTurns?: number }) {
    const rawHours = opts?.turnTtlHours ?? Number(process.env.HOT_CACHE_TTL_HOURS ?? 12);
    const boundedHours = Math.min(24, Math.max(1, Number.isFinite(rawHours) ? rawHours : 12));
    this.defaultTurnTtlMs = boundedHours * 60 * 60 * 1000;
    this.maxHotTurns = Math.min(15, Math.max(10, opts?.maxHotTurns ?? 15));
  }

  private sessionKey(tenantId: string, sessionId: string): string {
    return `${tenantId}::${sessionId}`;
  }

  getHotTurns(tenantId: string, sessionId: string): HotTurnEntry[] | null {
    const key = this.sessionKey(tenantId, sessionId);
    const bucket = this.turnsCache.get(key);
    if (!bucket) return null;
    if (Date.now() > bucket.expiresAt) {
      this.turnsCache.delete(key);
      return null;
    }
    return [...bucket.value];
  }

  setHotTurns(tenantId: string, sessionId: string, turns: HotTurnEntry[]): void {
    const key = this.sessionKey(tenantId, sessionId);
    this.turnsCache.set(key, {
      value: turns.slice(-this.maxHotTurns),
      expiresAt: Date.now() + this.defaultTurnTtlMs,
    });
  }

  appendHotTurn(tenantId: string, sessionId: string, turn: HotTurnEntry): void {
    const existing = this.getHotTurns(tenantId, sessionId) ?? [];
    existing.push(turn);
    this.setHotTurns(tenantId, sessionId, existing);
  }

  clearSession(tenantId: string, sessionId: string): void {
    this.turnsCache.delete(this.sessionKey(tenantId, sessionId));
  }

  getCachedToolResult<T>(cacheKey: string): T | null {
    const bucket = this.toolCache.get(cacheKey);
    if (!bucket) return null;
    if (Date.now() > bucket.expiresAt) {
      this.toolCache.delete(cacheKey);
      return null;
    }
    return bucket.value as T;
  }

  setCachedToolResult(cacheKey: string, value: unknown, ttlMs = 30_000): void {
    // Bounded size: drop the oldest entries first (Map keeps insertion order).
    this.toolCache.delete(cacheKey);
    while (this.toolCache.size >= HotCache.MAX_TOOL_CACHE_ENTRIES) {
      const oldest = this.toolCache.keys().next().value;
      if (oldest === undefined) break;
      this.toolCache.delete(oldest);
    }
    this.toolCache.set(cacheKey, {
      value,
      expiresAt: Date.now() + Math.min(300_000, Math.max(1_000, ttlMs)),
    });
  }

  /** Removes every cached tool result whose key starts with the prefix (e.g. after a write). */
  invalidateToolCache(prefix: string): number {
    let removed = 0;
    for (const k of Array.from(this.toolCache.keys())) {
      if (k.startsWith(prefix)) {
        this.toolCache.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  static readonly MAX_TOOL_CACHE_ENTRIES = 300;

  /**
   * Sliding-window rate limit check. Returns { allowed, remaining, resetInMs }.
   */
  consumeRateLimit(
    bucketKey: string,
    maxRequests: number,
    windowMs: number,
  ): { allowed: boolean; remaining: number; resetInMs: number } {
    const now = Date.now();
    const cutoff = now - windowMs;
    const prev = this.rateBuckets.get(bucketKey) ?? [];
    const active = prev.filter((ts) => ts > cutoff);

    if (active.length >= maxRequests) {
      const oldest = active[0] ?? now;
      this.rateBuckets.set(bucketKey, active);
      return {
        allowed: false,
        remaining: 0,
        resetInMs: Math.max(100, oldest + windowMs - now),
      };
    }

    active.push(now);
    this.rateBuckets.set(bucketKey, active);
    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - active.length),
      resetInMs: windowMs,
    };
  }

  purgeExpired(): number {
    const now = Date.now();
    let purged = 0;
    for (const [k, v] of this.turnsCache.entries()) {
      if (now > v.expiresAt) {
        this.turnsCache.delete(k);
        purged += 1;
      }
    }
    for (const [k, v] of this.toolCache.entries()) {
      if (now > v.expiresAt) {
        this.toolCache.delete(k);
        purged += 1;
      }
    }
    return purged;
  }
}
