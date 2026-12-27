import crypto from "node:crypto";
import { buildBagOfWordsVector, cosineSimilarity } from "./nlp";
import type { UserProfile } from "./types";

interface CacheEntry<T> {
  profileScope: string;
  query: string;
  bowVector: Map<string, number>;
  value: T;
  expiresAt: number;
  createdAt: number;
}

const DEFAULT_MAX_SIZE = 128;
const DEFAULT_TTL_MS = 5 * 60 * 1000; // 5 minutes
const SEMANTIC_HIT_THRESHOLD = 0.88;

/**
 * Bounded LRU Cache with:
 *   1) Exact MD5 hash lookup (O(1))
 *   2) Bag-of-Words cosine-similarity semantic lookup (cosine >= 0.88, same safety profile!)
 *
 * IMPORTANT: Used ONLY for read-only discovery/refusal responses.
 * Cart mutations, order previews, confirmation IDs, and order placement are NEVER cached.
 */
class BoundedSemanticLruCache<T> {
  private readonly maxSize: number;
  private readonly ttlMs: number;
  private readonly map = new Map<string, CacheEntry<T>>();
  public exactHits = 0;
  public semanticHits = 0;
  public misses = 0;

  constructor(maxSize = DEFAULT_MAX_SIZE, ttlMs = DEFAULT_TTL_MS) {
    this.maxSize = maxSize;
    this.ttlMs = ttlMs;
  }

  get(
    key: string,
    profileScope: string,
    query: string
  ): { value: T; hitType: "exact" | "semantic"; similarity: number } | null {
    const now = Date.now();

    // 1) Exact MD5 match
    const exact = this.map.get(key);
    if (exact && now <= exact.expiresAt) {
      this.map.delete(key);
      this.map.set(key, exact);
      this.exactHits += 1;
      return { value: exact.value, hitType: "exact", similarity: 1 };
    }
    if (exact && now > exact.expiresAt) {
      this.map.delete(key);
    }

    // 2) Semantic Bag-of-Words cosine match (strictly within the SAME safety profile!)
    const qVec = buildBagOfWordsVector(query);
    if (qVec.size > 0) {
      let bestKey: string | null = null;
      let bestEntry: CacheEntry<T> | null = null;
      let bestScore = 0;

      for (const [k, entry] of this.map.entries()) {
        if (now > entry.expiresAt) {
          this.map.delete(k);
          continue;
        }
        if (entry.profileScope !== profileScope) continue;
        const sim = cosineSimilarity(qVec, entry.bowVector);
        if (sim >= SEMANTIC_HIT_THRESHOLD && sim > bestScore) {
          bestScore = sim;
          bestKey = k;
          bestEntry = entry;
        }
      }

      if (bestKey && bestEntry) {
        this.map.delete(bestKey);
        this.map.set(bestKey, bestEntry);
        this.semanticHits += 1;
        return { value: bestEntry.value, hitType: "semantic", similarity: Number(bestScore.toFixed(3)) };
      }
    }

    this.misses += 1;
    return null;
  }

  set(key: string, profileScope: string, query: string, value: T): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxSize) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) this.map.delete(oldestKey);
    }
    this.map.set(key, {
      profileScope,
      query,
      bowVector: buildBagOfWordsVector(query),
      value,
      createdAt: Date.now(),
      expiresAt: Date.now() + this.ttlMs,
    });
  }

  stats() {
    return {
      size: this.map.size,
      maxSize: this.maxSize,
      exactHits: this.exactHits,
      semanticHits: this.semanticHits,
      misses: this.misses,
    };
  }
}

export function buildProfileScope(
  user: Pick<UserProfile, "diet" | "allergens" | "city" | "defaultBudget">
): string {
  return JSON.stringify({
    d: user.diet,
    a: [...user.allergens].sort(),
    c: user.city.trim().toLowerCase(),
    b: user.defaultBudget,
  });
}

export function buildQueryCacheKey(
  user: Pick<UserProfile, "diet" | "allergens" | "city" | "defaultBudget">,
  sanitizedQuery: string
): string {
  const scope = buildProfileScope(user);
  return crypto
    .createHash("md5")
    .update(`${scope}|${sanitizedQuery.trim().toLowerCase()}`)
    .digest("hex");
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
  __twiggySemanticCache?: BoundedSemanticLruCache<CachedReadResponse>;
};

export const queryLruCache: BoundedSemanticLruCache<CachedReadResponse> =
  globalForCache.__twiggySemanticCache ??
  (globalForCache.__twiggySemanticCache = new BoundedSemanticLruCache<CachedReadResponse>());
