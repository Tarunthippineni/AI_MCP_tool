/**
 * Semantic answer cache (speed): when the same user asks the same, or a near-identical,
 * standalone question again within a short TTL, the previous grounded answer is reused instead of
 * running the LLM + tools again. The reused answer is clearly labelled with its time.
 *
 * Safety rules:
 *  - Scoped per tenant + user (never shared across users: ACLs can differ).
 *  - Only standalone read questions: no write intent, no follow-ups that depend on chat history
 *    ("those", "them", "above", "more"...), no "refresh"/"live" requests.
 *  - Semantic matches need a real embedding model (cosine >= threshold) AND the same numbers /
 *    quoted values, so "top 5" never reuses a "top 10" answer. Without real embeddings only an
 *    exact (normalized) question match is reused.
 *  - Callers store only answers whose tool calls all succeeded and were read-only, and clear the
 *    tenant's entries whenever a write is approved.
 */
import { cosineSimilarity } from './retrieval/embeddings.js';

export interface CachedAnswerPayload {
  text: string;
  model: string;
  providerLabel: string;
  toolNames: string[];
}

interface Entry {
  scope: string;
  normalized: string;
  anchors: string;
  vector: number[] | null;
  vectorModel: string | null;
  payload: CachedAnswerPayload;
  createdAt: number;
  expiresAt: number;
}

export interface AnswerCacheHit {
  payload: CachedAnswerPayload;
  createdAt: number;
  similarity: number;
}

function envNumber(name: string, fallback: number, min: number, max: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min ? Math.min(max, n) : fallback;
}

const WRITE_INTENT =
  /\b(create|add|insert|new|update|change|modify|edit|set|patch|delete|remove|cancel|close|release|approve|post|submit|book|reverse)\b/i;
/** Follow-ups that only make sense with the chat history, plus explicit "give me fresh data". */
const NOT_STANDALONE =
  /\b(this|that|these|those|them|it|its|above|previous|earlier|same|again|more|next|another|other|rest|refresh|reload|re-?run|live|latest data|right now)\b/i;

/** Lowercase, collapse spaces, drop trailing punctuation. */
export function normalizeQuestion(q: string): string {
  return (q || '')
    .toLowerCase()
    .replace(/[“”"']/g, '"')
    .replace(/\s+/g, ' ')
    .replace(/[\s?!.]+$/g, '')
    .trim();
}

/** Numbers, IDs and quoted values must match exactly for a semantic hit. */
export function questionAnchors(q: string): string {
  const nums = (q.match(/\d[\d.,:/-]*/g) ?? []).map((n) => n.replace(/[.,]$/, ''));
  const quoted = (q.match(/"[^"]+"/g) ?? []).map((s) => s.toLowerCase());
  return [...nums.sort(), ...quoted.sort()].join('|');
}

/** True when a question can safely be answered from (and stored in) the answer cache. */
export function isCacheableQuestion(q: string): boolean {
  const n = normalizeQuestion(q);
  if (n.split(' ').length < 3) return false;
  if (WRITE_INTENT.test(n)) return false;
  if (NOT_STANDALONE.test(n)) return false;
  return true;
}

/** Stable JSON for cache keys: object keys sorted, undefined dropped. */
export function canonicalToolArgs(value: unknown): string {
  if (value === null || value === undefined || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalToolArgs).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalToolArgs(obj[k])}`)
    .join(',')}}`;
}

export class AnswerCache {
  private entries: Entry[] = [];
  readonly ttlMs = envNumber('ANSWER_CACHE_TTL_MS', 10 * 60_000, 0, 60 * 60_000);
  readonly threshold = envNumber('ANSWER_CACHE_SIMILARITY', 0.92, 0.8, 0.999);
  private readonly maxEntries = 500;

  get enabled(): boolean {
    if (process.env.VITEST && process.env.ANSWER_CACHE !== 'true') return false; // tests count LLM calls
    return this.ttlMs > 0 && process.env.ANSWER_CACHE !== 'false';
  }

  static scope(tenantId: string, userId: string): string {
    return `${tenantId}::${userId}`;
  }

  private prune(now = Date.now()): void {
    this.entries = this.entries.filter((e) => e.expiresAt > now);
    if (this.entries.length > this.maxEntries) this.entries = this.entries.slice(-this.maxEntries);
  }

  lookup(
    scope: string,
    question: string,
    vector: number[] | null,
    vectorModel: string | null,
  ): AnswerCacheHit | null {
    if (!this.enabled) return null;
    const now = Date.now();
    this.prune(now);
    const normalized = normalizeQuestion(question);
    const anchors = questionAnchors(normalized);
    let best: AnswerCacheHit | null = null;
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      const e = this.entries[i]!;
      if (e.scope !== scope) continue;
      if (e.normalized === normalized) return { payload: e.payload, createdAt: e.createdAt, similarity: 1 };
      if (!vector || !e.vector || !vectorModel || e.vectorModel !== vectorModel) continue;
      if (e.anchors !== anchors) continue;
      const sim = cosineSimilarity(vector, e.vector);
      if (sim >= this.threshold && (!best || sim > best.similarity)) {
        best = { payload: e.payload, createdAt: e.createdAt, similarity: sim };
      }
    }
    return best;
  }

  store(
    scope: string,
    question: string,
    vector: number[] | null,
    vectorModel: string | null,
    payload: CachedAnswerPayload,
  ): void {
    if (!this.enabled || !payload.text.trim()) return;
    const now = Date.now();
    const normalized = normalizeQuestion(question);
    this.entries = this.entries.filter((e) => !(e.scope === scope && e.normalized === normalized));
    this.entries.push({
      scope,
      normalized,
      anchors: questionAnchors(normalized),
      vector,
      vectorModel: vector ? vectorModel : null,
      payload,
      createdAt: now,
      expiresAt: now + this.ttlMs,
    });
    this.prune(now);
  }

  /** Drop every cached answer of a tenant (call after any approved write). */
  invalidateTenant(tenantId: string): void {
    this.entries = this.entries.filter((e) => !e.scope.startsWith(`${tenantId}::`));
  }
}
