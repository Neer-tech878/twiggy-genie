import crypto from "node:crypto";
import type { UserProfile } from "./types";

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  createdAt: number;
}

const DEFAULT_MAX_SIZE = 128;
const DEFAULT_TTL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Bounded in-memory LRU cache keyed by MD5 hash of (user safety profile + sanitized query).
 * IMPORTANT: Used ONLY for read-only discovery/refusal responses (search/menu/alternatives).
 * Cart mutations, order previews, confirmation IDs, and order placement are NEVER cached.
 */
class BoundedLruCache<T> {
  private readonly maxSize: number;
  private readonly ttlMs: number;
  private readonly map = new Map<string, CacheEntry<T>>();
  public hits = 0;
  public misses = 0;

  constructor(maxSize = DEFAULT_MAX_SIZE, ttlMs = DEFAULT_TTL_MS) {
    this.maxSize = maxSize;
    this.ttlMs = ttlMs;
  }

  get(key: string): T | null {
    const entry = this.map.get(key);
    if (!entry) {
      this.misses += 1;
      return null;
    }
    if (Date.now() > entry.expiresAt) {
      this.map.delete(key);
      this.misses += 1;
      return null;
    }
    // Refresh recency (move to end of Map iteration order)
    this.map.delete(key);
    this.map.set(key, entry);
    this.hits += 1;
    return entry.value;
  }

  set(key: string, value: T): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxSize) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) this.map.delete(oldestKey);
    }
    this.map.set(key, {
      value,
      createdAt: Date.now(),
      expiresAt: Date.now() + this.ttlMs,
    });
  }

  stats() {
    return {
      size: this.map.size,
      maxSize: this.maxSize,
      hits: this.hits,
      misses: this.misses,
    };
  }
}

export function buildQueryCacheKey(
  user: Pick<UserProfile, "diet" | "allergens" | "city" | "defaultBudget">,
  sanitizedQuery: string
): string {
  const payload = JSON.stringify({
    d: user.diet,
    a: [...user.allergens].sort(),
    c: user.city.trim().toLowerCase(),
    b: user.defaultBudget,
    q: sanitizedQuery.trim().toLowerCase(),
  });
  return crypto.createHash("md5").update(payload).digest("hex");
}

export interface CachedReadResponse {
  reply: string;
  toolTrace: Array<{
    tool: string;
    args: Record<string, unknown>;
    isError: boolean;
    latencyMs: number;
    summary: string;
    result: unknown;
  }>;
  provider: string;
}

const globalForCache = globalThis as unknown as {
  __twiggyQueryCache?: BoundedLruCache<CachedReadResponse>;
};

export const queryLruCache: BoundedLruCache<CachedReadResponse> =
  globalForCache.__twiggyQueryCache ??
  (globalForCache.__twiggyQueryCache = new BoundedLruCache<CachedReadResponse>());
