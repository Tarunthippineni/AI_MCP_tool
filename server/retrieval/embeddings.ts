import { createHash } from 'node:crypto';
import { ApiError, GoogleGenAI } from '@google/genai';
import { RateLimitError, parseGoogleRateLimit } from '../llmErrors.js';

export interface EmbeddingProvider {
  readonly modelId: string;
  readonly dimensions: number;
  embed(texts: string[]): Promise<number[][]>;
  embedSync?(text: string): number[];
}

export const HASH_EMBEDDING_MODEL_ID = 'hash-64';
export const HASH_EMBEDDING_DIMENSIONS = 64;
export const GEMINI_EMBEDDING_MODEL_ID = 'gemini-embedding-001';
export const GEMINI_EMBEDDING_DIMENSIONS = 768;

export function normalizeVector(raw: number[]): number[] {
  let normSq = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const v = raw[i] ?? 0;
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq);
  if (norm <= 0) return raw.map(() => 0);
  return raw.map((v) => Number((v / norm).toFixed(6)));
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom <= 0) return 0;
  return Math.max(0, dot / denom);
}

/**
 * Deterministic offline embedding over Unicode word tokens, split sub-tokens and character 3-grams.
 * Preserves compound enterprise codes (e.g. P-1002, P-1002.1) as both full and component tokens.
 */
export function computeHashEmbedding(
  text: string,
  dimensions = HASH_EMBEDDING_DIMENSIONS,
): number[] {
  const vec = new Array<number>(dimensions).fill(0);
  const raw = (text || '').toLowerCase().trim();
  if (!raw) return vec;

  const compoundMatches = raw.match(/[\p{L}\p{N}]+(?:[-_.][\p{L}\p{N}]+)+/gu);
  const compoundTokens: string[] = compoundMatches ? Array.from(compoundMatches) : [];
  const compoundSet = new Set(compoundTokens);
  const wordTokens = raw
    .replace(/[^\p{L}\p{N}._-]+/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);

  const tokens = Array.from(new Set([...compoundTokens, ...wordTokens]));
  for (const tok of tokens) {
    const digest = createHash('sha256').update(tok).digest();
    const bucket = digest[0]! % dimensions;
    const sign = (digest[1]! & 1) === 0 ? 1 : -1;
    const weight = compoundSet.has(tok) ? 1.5 : 1;
    vec[bucket] = (vec[bucket] ?? 0) + sign * weight;

    for (let i = 0; i <= tok.length - 3; i += 1) {
      const gram = tok.slice(i, i + 3);
      const gd = createHash('md5').update(gram).digest();
      const gb = gd[0]! % dimensions;
      const gs = (gd[1]! & 1) === 0 ? 0.5 : -0.5;
      vec[gb] = (vec[gb] ?? 0) + gs;
    }
  }

  return normalizeVector(vec);
}

export class HashEmbeddingProvider implements EmbeddingProvider {
  readonly modelId: string;
  readonly dimensions: number;

  constructor(dimensions = HASH_EMBEDDING_DIMENSIONS, modelId = HASH_EMBEDDING_MODEL_ID) {
    this.dimensions = dimensions;
    this.modelId = modelId;
  }

  embedSync(text: string): number[] {
    return computeHashEmbedding(text, this.dimensions);
  }

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => computeHashEmbedding(t, this.dimensions));
  }
}

export class GeminiEmbeddingProvider implements EmbeddingProvider {
  readonly modelId: string;
  readonly dimensions: number;
  private readonly client: GoogleGenAI;

  constructor(
    apiKey: string,
    opts?: { modelId?: string; dimensions?: number; apiVersion?: string },
  ) {
    const cleanKey = apiKey.trim();
    if (!cleanKey) {
      throw new Error('GeminiEmbeddingProvider requires a Google API key.');
    }
    this.modelId = opts?.modelId ?? GEMINI_EMBEDDING_MODEL_ID;
    this.dimensions = opts?.dimensions ?? GEMINI_EMBEDDING_DIMENSIONS;
    this.client = new GoogleGenAI({
      apiKey: cleanKey,
      ...(opts?.apiVersion ? { apiVersion: opts.apiVersion } : {}),
    });
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const results: number[][] = [];
    const batchSize = 50;

    for (let start = 0; start < texts.length; start += batchSize) {
      const batch = texts.slice(start, start + batchSize).map((t) => t.slice(0, 8000) || ' ');
      try {
        const res = await this.client.models.embedContent({
          model: this.modelId,
          contents: batch,
          config: { outputDimensionality: this.dimensions },
        });
        const embeddings = res.embeddings ?? [];
        for (let i = 0; i < batch.length; i += 1) {
          const rawValues = embeddings[i]?.values;
          results.push(
            Array.isArray(rawValues) && rawValues.length > 0
              ? normalizeVector(rawValues)
              : computeHashEmbedding(batch[i]!, this.dimensions),
          );
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 429) {
          const parsed = parseGoogleRateLimit(err.message);
          throw new RateLimitError('Google AI', parsed.scope, parsed.retryAfterMs, parsed.message);
        }
        if (err instanceof Error && /\b429\b|RESOURCE_EXHAUSTED/i.test(err.message)) {
          const parsed = parseGoogleRateLimit(err.message);
          throw new RateLimitError('Google AI', parsed.scope, parsed.retryAfterMs, parsed.message);
        }
        throw err;
      }
    }

    return results;
  }
}

export function createEmbeddingProvider(opts?: {
  apiKey?: string;
  modelId?: string;
  dimensions?: number;
}): EmbeddingProvider {
  if (opts?.apiKey?.trim()) {
    return new GeminiEmbeddingProvider(opts.apiKey, {
      modelId: opts.modelId,
      dimensions: opts.dimensions,
    });
  }
  return new HashEmbeddingProvider();
}
