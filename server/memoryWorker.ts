import { randomBytes } from 'node:crypto';
import type { AiProvidersManager } from './aiProviders.js';
import type { CallerContext, MemoryCategory, MemoryFact } from './contracts.js';
import type { WorkspaceDb } from './db.js';
import type { HotCache, HotTurnEntry } from './hotCache.js';
import { computeLocalEmbedding, cosineSimilarity, maskPiiString } from './mediatorRag.js';
import { HASH_EMBEDDING_MODEL_ID, type EmbeddingProvider } from './retrieval/embeddings.js';

export interface StoredChatMessage {
  msgId: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  badge?: string;
  toolSummaries?: Array<{
    id: string;
    callId: string;
    source: string;
    providerName: string;
    toolName: string;
    status: string;
    durationMs: number;
    summary: string;
    freshnessNotice?: string;
  }>;
  tokenCount: number;
  createdAt: string;
}

export interface TurnCompletedEvent {
  ctx: CallerContext;
  threadId: string;
  trigger: 'turn_threshold' | 'idle' | 'close' | 'manual';
}

const MEMORY_DEDUP_THRESHOLD = 0.86;
const DISTILL_TURN_INTERVAL = 4;

/** Context facts ("I work in company code 1010") expire; preferences and workflows do not. */
const DOMAIN_FACT_TTL_MS = (() => {
  const days = Number(process.env.MEMORY_DOMAIN_FACT_TTL_DAYS);
  return (Number.isFinite(days) && days > 0 ? days : 7) * 24 * 60 * 60 * 1000;
})();
/** Max wait for a query embedding before falling back to the local hash vector. */
const QUERY_EMBED_TIMEOUT_MS = 1_500;

type ExtractedFact = { category: MemoryCategory; fact_text: string; confidence: number };

/**
 * Live data and transient states must never become long-term memory: they go stale and get
 * re-injected into later prompts as if they were still true ("0 sales orders", "API missing").
 */
const VOLATILE_FACT_PATTERNS: RegExp[] = [
  /\b(currently|right now|at the moment|as of|today|yesterday|this (week|month|year))\b/i,
  /\b(there (are|is|were|was)|no records?|zero|none (found|available)|empty)\b/i,
  /\b\d+\s+(records?|rows?|items?|orders?|sales orders?|purchase orders?|invoices?|products?|partners?|documents?|results?)\b/i,
  /\b(count|total|sum|average|amount|revenue|net value)\s+(is|was|of|=)\b/i,
  /\b(error|errors|failed|failure|fails|inaccessible|unavailable|not available|not configured|missing|lacks?|timeout|timed out|overloaded|cannot|can't|unable)\b/i,
  /\b(synced|sync(ed)? records|cached)\b/i,
  /[$€£₹]\s?\d|\b\d[\d,.]*\s?(usd|eur|inr|gbp)\b/i,
];

export function isVolatileFact(text: string): boolean {
  return VOLATILE_FACT_PATTERNS.some((re) => re.test(text));
}

/** Keeps only durable preferences / workflows / context; drops errors and live-data facts. */
export function filterDurableFacts(facts: ExtractedFact[]): ExtractedFact[] {
  return facts.filter((f) => f.category !== 'unresolved_error' && !isVolatileFact(f.fact_text));
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('embedding timeout')), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

function parseVector(json: string): number[] {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? (v as number[]) : [];
  } catch {
    return [];
  }
}

export class MemoryWorker {
  private readonly queue: TurnCompletedEvent[] = [];
  private processing = false;

  /** Returns a real (e.g. Gemini) embedding provider for a tenant, or null to use local hash vectors. */
  private embeddingResolver: ((tenantId: string) => EmbeddingProvider | null) | null = null;

  constructor(
    private readonly db: WorkspaceDb,
    private readonly hotCache: HotCache,
    private readonly aiProviders: AiProvidersManager,
  ) {}

  setEmbeddingResolver(resolver: ((tenantId: string) => EmbeddingProvider | null) | null): void {
    this.embeddingResolver = resolver;
  }

  private resolveEmbedder(tenantId: string): EmbeddingProvider | null {
    try {
      const p = this.embeddingResolver?.(tenantId) ?? null;
      return p && p.modelId !== HASH_EMBEDDING_MODEL_ID ? p : null;
    } catch {
      return null;
    }
  }

  /**
   * Anti-Bloat Rule 1 & 2: Persists synthesized text messages to Warm DB & Tier 1 HotCache.
   * Never stores raw MCP or Data API JSON payloads inside `messages`.
   */
  recordMessage(
    ctx: CallerContext,
    threadId: string,
    msg: {
      role: 'user' | 'assistant';
      content: string;
      badge?: string;
      toolSummaries?: StoredChatMessage['toolSummaries'];
      tokenCount?: number;
    },
  ): StoredChatMessage {
    const msgId = `msg-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const createdAt = new Date().toISOString();
    const safeContent = msg.content.slice(0, 16_000);
    const tokenCount = msg.tokenCount ?? Math.ceil(safeContent.length / 4);

    this.db.db
      .prepare(
        `INSERT INTO messages (
          msg_id, session_id, tenant_id, user_id, role, content, badge,
          tool_summaries_json, token_count, distilled, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        msgId,
        threadId,
        ctx.tenantId,
        ctx.userId,
        msg.role,
        safeContent,
        msg.badge ?? null,
        msg.toolSummaries ? JSON.stringify(msg.toolSummaries) : null,
        tokenCount,
        createdAt,
      );

    this.hotCache.appendHotTurn(ctx.tenantId, threadId, {
      msgId,
      role: msg.role,
      content: safeContent,
      createdAt,
    });

    return {
      msgId,
      sessionId: threadId,
      role: msg.role,
      content: safeContent,
      badge: msg.badge,
      toolSummaries: msg.toolSummaries,
      tokenCount,
      createdAt,
    };
  }

  getThreadMessages(ctx: CallerContext, threadId: string, limit = 100): StoredChatMessage[] {
    const rows = this.db.db
      .prepare(
        `SELECT msg_id, session_id, role, content, badge, tool_summaries_json, token_count, created_at
         FROM messages
         WHERE tenant_id = ? AND user_id = ? AND session_id = ?
         ORDER BY created_at ASC LIMIT ?`,
      )
      .all(ctx.tenantId, ctx.userId, threadId, Math.min(300, Math.max(1, limit))) as unknown as Array<{
      msg_id: string;
      session_id: string;
      role: 'user' | 'assistant';
      content: string;
      badge: string | null;
      tool_summaries_json: string | null;
      token_count: number;
      created_at: string;
    }>;

    return rows.map((r) => ({
      msgId: r.msg_id,
      sessionId: r.session_id,
      role: r.role,
      content: r.content,
      badge: r.badge ?? undefined,
      toolSummaries: r.tool_summaries_json
        ? (JSON.parse(r.tool_summaries_json) as StoredChatMessage['toolSummaries'])
        : undefined,
      tokenCount: r.token_count,
      createdAt: r.created_at,
    }));
  }

  /**
   * Chat threads of the calling user (tenant + user scoped), newest activity first. The title
   * is the first user message of the thread, trimmed for display.
   */
  listThreads(
    ctx: CallerContext,
    limit = 50,
  ): Array<{ threadId: string; title: string; messageCount: number; createdAt: string; updatedAt: string }> {
    const rows = this.db.db
      .prepare(
        `SELECT m.session_id AS threadId,
                COUNT(*) AS messageCount,
                MIN(m.created_at) AS createdAt,
                MAX(m.created_at) AS updatedAt,
                (SELECT f.content FROM messages f
                  WHERE f.tenant_id = m.tenant_id AND f.user_id = m.user_id
                    AND f.session_id = m.session_id AND f.role = 'user'
                  ORDER BY f.created_at ASC LIMIT 1) AS firstUserMessage
         FROM messages m
         WHERE m.tenant_id = ? AND m.user_id = ?
         GROUP BY m.session_id
         ORDER BY updatedAt DESC
         LIMIT ?`,
      )
      .all(ctx.tenantId, ctx.userId, Math.min(200, Math.max(1, limit))) as unknown as Array<{
      threadId: string;
      messageCount: number;
      createdAt: string;
      updatedAt: string;
      firstUserMessage: string | null;
    }>;

    return rows.map((r) => {
      const firstLine = (r.firstUserMessage ?? '').replace(/\s+/g, ' ').trim();
      return {
        threadId: r.threadId,
        title: firstLine ? (firstLine.length > 60 ? `${firstLine.slice(0, 59)}…` : firstLine) : 'New chat',
        messageCount: Number(r.messageCount) || 0,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      };
    });
  }

  clearThread(ctx: CallerContext, threadId: string): void {
    this.db.db
      .prepare('DELETE FROM messages WHERE tenant_id = ? AND user_id = ? AND session_id = ?')
      .run(ctx.tenantId, ctx.userId, threadId);
    this.hotCache.clearSession(ctx.tenantId, threadId);
  }

  /**
   * Anti-Bloat Rule 2: Feeds LLM ONLY the Hot Window (last 10–15 turns) from HotCache / DB.
   */
  getHotWindow(ctx: CallerContext, threadId: string, maxTurns = 12): HotTurnEntry[] {
    const cached = this.hotCache.getHotTurns(ctx.tenantId, threadId);
    if (cached && cached.length > 0) {
      return cached.slice(-maxTurns);
    }

    const rows = this.db.db
      .prepare(
        `SELECT msg_id, role, content, created_at
         FROM messages
         WHERE tenant_id = ? AND user_id = ? AND session_id = ?
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(ctx.tenantId, ctx.userId, threadId, maxTurns) as unknown as Array<{
      msg_id: string;
      role: 'user' | 'assistant';
      content: string;
      created_at: string;
    }>;

    const ordered = rows
      .reverse()
      .map((r) => ({
        msgId: r.msg_id,
        role: r.role,
        content: r.content,
        createdAt: r.created_at,
      }));
    if (ordered.length > 0) {
      this.hotCache.setHotTurns(ctx.tenantId, threadId, ordered);
    }
    return ordered;
  }

  /**
   * Top-K semantic retrieval over compact distilled `agent_memories` (Warm DB).
   */
  retrieveTopKMemories(ctx: CallerContext, query: string, topK = 5): MemoryFact[] {
    const rows = this.db.db
      .prepare(
        `SELECT * FROM agent_memories
         WHERE tenant_id = ? AND (user_id = ? OR scope = 'tenant')
           AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .all(ctx.tenantId, ctx.userId, new Date().toISOString()) as unknown as Array<{
      memory_id: string;
      tenant_id: string;
      user_id: string;
      scope: MemoryFact['scope'];
      category: MemoryCategory;
      fact_text: string;
      embedding_json: string;
      confidence: number;
      updated_at: string;
    }>;

    if (rows.length === 0) return [];
    const queryVec = computeLocalEmbedding(query);

    return rows
      .map((r) => {
        let vec: number[] = [];
        try {
          vec = JSON.parse(r.embedding_json) as number[];
        } catch {
          vec = [];
        }
        const sim = query.trim() ? cosineSimilarity(queryVec, vec) : 0.4;
        const score = sim * 0.7 + r.confidence * 0.3;
        return {
          score,
          fact: {
            memory_id: r.memory_id,
            tenant_id: r.tenant_id,
            user_id: r.user_id,
            scope: r.scope,
            category: r.category,
            fact_text: r.fact_text,
            confidence: r.confidence,
            updated_at: r.updated_at,
          } satisfies MemoryFact,
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)
      .map((x) => x.fact);
  }

  /**
   * Top-K retrieval with real embeddings when available. Rows embedded by the same model are
   * compared with the model's query vector; older hash-embedded rows are compared with a local
   * hash vector, so mixed tables keep working while new memories get semantic vectors.
   */
  async retrieveTopKMemoriesAsync(ctx: CallerContext, query: string, topK = 5): Promise<MemoryFact[]> {
    const rows = this.db.db
      .prepare(
        `SELECT * FROM agent_memories
         WHERE tenant_id = ? AND (user_id = ? OR scope = 'tenant')
           AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .all(ctx.tenantId, ctx.userId, new Date().toISOString()) as unknown as Array<{
      memory_id: string;
      tenant_id: string;
      user_id: string;
      scope: MemoryFact['scope'];
      category: MemoryCategory;
      fact_text: string;
      embedding_json: string;
      embedding_model?: string;
      confidence: number;
      updated_at: string;
    }>;
    if (rows.length === 0) return [];

    const hashQuery = computeLocalEmbedding(query);
    const embedder = this.resolveEmbedder(ctx.tenantId);
    let modelQuery: number[] | null = null;
    if (embedder && query.trim() && rows.some((r) => r.embedding_model === embedder.modelId)) {
      try {
        modelQuery = (await withTimeout(embedder.embed([query]), QUERY_EMBED_TIMEOUT_MS))[0] ?? null;
      } catch {
        modelQuery = null;
      }
    }

    return rows
      .map((r) => {
        const stored = parseVector(r.embedding_json);
        let sim: number;
        if (!query.trim()) sim = 0.4;
        else if (modelQuery && embedder && r.embedding_model === embedder.modelId) sim = cosineSimilarity(modelQuery, stored);
        else if ((r.embedding_model ?? HASH_EMBEDDING_MODEL_ID) === HASH_EMBEDDING_MODEL_ID) sim = cosineSimilarity(hashQuery, stored);
        else sim = cosineSimilarity(hashQuery, computeLocalEmbedding(r.fact_text));
        // Preferences apply broadly; context facts must actually relate to the question.
        if (r.category === 'domain_fact' && sim < 0.3) return null;
        return {
          score: sim * 0.7 + r.confidence * 0.3,
          fact: {
            memory_id: r.memory_id,
            tenant_id: r.tenant_id,
            user_id: r.user_id,
            scope: r.scope,
            category: r.category,
            fact_text: r.fact_text,
            confidence: r.confidence,
            updated_at: r.updated_at,
          } satisfies MemoryFact,
        };
      })
      .filter((x): x is { score: number; fact: MemoryFact } => x !== null)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)
      .map((x) => x.fact);
  }

  listMemories(ctx: CallerContext): MemoryFact[] {
    const rows = this.db.db
      .prepare(
        `SELECT memory_id, tenant_id, user_id, scope, category, fact_text, confidence, updated_at
         FROM agent_memories
         WHERE tenant_id = ? AND (user_id = ? OR scope = 'tenant')
         ORDER BY updated_at DESC LIMIT 100`,
      )
      .all(ctx.tenantId, ctx.userId) as unknown as MemoryFact[];
    return rows;
  }

  /**
   * Emits non-blocking `conversation.turn_completed` event to the async queue worker.
   */
  emitTurnCompleted(event: TurnCompletedEvent): void {
    this.queue.push(event);
    if (!this.processing) {
      setTimeout(() => {
        void this.drainQueue();
      }, 15);
    }
  }

  async drainQueue(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length > 0) {
        const evt = this.queue.shift()!;
        await this.processEvent(evt).catch(() => {});
      }
    } finally {
      this.processing = false;
    }
  }

  private async processEvent(event: TurnCompletedEvent): Promise<number> {
    const undistilled = this.db.db
      .prepare(
        `SELECT msg_id, role, content FROM messages
         WHERE tenant_id = ? AND user_id = ? AND session_id = ? AND distilled = 0
         ORDER BY created_at ASC LIMIT 24`,
      )
      .all(event.ctx.tenantId, event.ctx.userId, event.threadId) as unknown as Array<{
      msg_id: string;
      role: 'user' | 'assistant';
      content: string;
    }>;

    if (undistilled.length === 0) return 0;
    if (event.trigger === 'turn_threshold' && undistilled.length < DISTILL_TURN_INTERVAL) {
      return 0;
    }

    const transcriptText = undistilled
      .map((m) => `${m.role.toUpperCase()}: ${maskPiiString(m.content.slice(0, 600))}`)
      .join('\n');

    let extractedFacts: Array<{ category: MemoryCategory; fact_text: string; confidence: number }> = [];
    const fastProvider = this.aiProviders.getFastProvider(event.ctx.tenantId);

    if (fastProvider && fastProvider.activeModel) {
      try {
        const res = await this.aiProviders.gateway.invokeTurn({
          providerType: fastProvider.provider,
          providerLabel: fastProvider.label,
          apiKey: fastProvider.apiKey,
          baseUrl: fastProvider.baseUrl ?? '',
          model: fastProvider.activeModel,
          systemInstruction:
            'Extract ONLY durable facts about the USER from this conversation: preferences (format, language, level of detail, charts vs tables), recurring workflows (what they usually ask and how), and stable context (their role, team, default company code, plant, sales org, region). ' +
            'NEVER extract business data or system state: no counts, totals, amounts, record lists, dates of documents, "currently/there are" statements, tool or API errors, missing configuration, or anything that can change. Those are fetched live. ' +
            'Ignore greetings, small talk and raw tool outputs. If nothing qualifies, return {"facts":[]}. ' +
            'Return strict JSON: {"facts":[{"category":"preference|workflow|domain_fact","fact_text":"concise sentence about the user","confidence":0.85}]}',
          messages: [{ role: 'user', content: transcriptText }],
          maxTokens: 400,
          timeoutMs: 12_000,
          maxAttempts: 1,
        });
        const jsonMatch = res.text.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]) as {
            facts?: Array<{ category?: string; fact_text?: string; confidence?: number }>;
          };
          extractedFacts = (parsed.facts ?? [])
            .filter((f) => typeof f.fact_text === 'string' && f.fact_text.trim().length > 6)
            .map((f) => ({
              category: (
                ['preference', 'workflow', 'domain_fact', 'unresolved_error'].includes(
                  String(f.category),
                )
                  ? f.category
                  : 'preference'
              ) as MemoryCategory,
              fact_text: maskPiiString(f.fact_text!.trim()).slice(0, 400),
              confidence: Math.min(1, Math.max(0.4, Number(f.confidence ?? 0.8))),
            }));
        }
      } catch {
        extractedFacts = this.extractDeterministicFacts(undistilled);
      }
    } else {
      extractedFacts = this.extractDeterministicFacts(undistilled);
    }

    const upserted = await this.upsertMemoryFactsAsync(
      event.ctx,
      event.threadId,
      filterDurableFacts(extractedFacts),
    );
    for (const m of undistilled) {
      this.db.db.prepare('UPDATE messages SET distilled = 1 WHERE msg_id = ?').run(m.msg_id);
    }
    return upserted;
  }

  private extractDeterministicFacts(
    turns: Array<{ role: 'user' | 'assistant'; content: string }>,
  ): Array<{ category: MemoryCategory; fact_text: string; confidence: number }> {
    const facts: Array<{ category: MemoryCategory; fact_text: string; confidence: number }> = [];
    for (const t of turns) {
      if (t.role !== 'user') continue;
      const clean = t.content.trim();
      if (/\b(?:prefer|always use|format as|my default|remember that)\b/i.test(clean)) {
        facts.push({
          category: 'preference',
          fact_text: maskPiiString(clean).slice(0, 280),
          confidence: 0.78,
        });
      }
    }
    return facts.slice(0, 4);
  }

  /** Synchronous upsert with local hash vectors (kept for callers/tests that cannot await). */
  upsertMemoryFacts(
    ctx: CallerContext,
    sourceSessionId: string,
    facts: Array<{ category: MemoryCategory; fact_text: string; confidence: number }>,
  ): number {
    const durable = filterDurableFacts(facts);
    return this.writeMemoryFacts(
      ctx,
      sourceSessionId,
      durable,
      durable.map((f) => computeLocalEmbedding(f.fact_text)),
      HASH_EMBEDDING_MODEL_ID,
    );
  }

  /** Upsert using the tenant's real embedding model when available (falls back to hash vectors). */
  async upsertMemoryFactsAsync(
    ctx: CallerContext,
    sourceSessionId: string,
    facts: Array<{ category: MemoryCategory; fact_text: string; confidence: number }>,
  ): Promise<number> {
    const durable = filterDurableFacts(facts);
    if (durable.length === 0) return 0;
    const embedder = this.resolveEmbedder(ctx.tenantId);
    if (embedder) {
      try {
        const vectors = await embedder.embed(durable.map((f) => f.fact_text));
        if (vectors.length === durable.length) {
          return this.writeMemoryFacts(ctx, sourceSessionId, durable, vectors, embedder.modelId);
        }
      } catch {
        // fall through to local hash vectors
      }
    }
    return this.writeMemoryFacts(
      ctx,
      sourceSessionId,
      durable,
      durable.map((f) => computeLocalEmbedding(f.fact_text)),
      HASH_EMBEDDING_MODEL_ID,
    );
  }

  private writeMemoryFacts(
    ctx: CallerContext,
    sourceSessionId: string,
    facts: Array<{ category: MemoryCategory; fact_text: string; confidence: number }>,
    vectors: number[][],
    modelId: string,
  ): number {
    if (facts.length === 0) return 0;
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const existing = this.db.db
      .prepare(
        `SELECT memory_id, fact_text, embedding_json, embedding_model, confidence
         FROM agent_memories WHERE tenant_id = ? AND user_id = ?`,
      )
      .all(ctx.tenantId, ctx.userId) as unknown as Array<{
      memory_id: string;
      fact_text: string;
      embedding_json: string;
      embedding_model?: string;
      confidence: number;
    }>;

    let count = 0;
    facts.forEach((fact, idx) => {
      const vec = vectors[idx] ?? computeLocalEmbedding(fact.fact_text);
      const vecModel = vectors[idx] ? modelId : HASH_EMBEDDING_MODEL_ID;
      const hashVec = vecModel === HASH_EMBEDDING_MODEL_ID ? vec : computeLocalEmbedding(fact.fact_text);
      const dup = existing.find((e) => {
        if (e.fact_text.toLowerCase() === fact.fact_text.toLowerCase()) return true;
        const sameModel = (e.embedding_model ?? HASH_EMBEDDING_MODEL_ID) === vecModel;
        const ev = sameModel ? parseVector(e.embedding_json) : computeLocalEmbedding(e.fact_text);
        return cosineSimilarity(sameModel ? vec : hashVec, ev) >= MEMORY_DEDUP_THRESHOLD;
      });
      const expiresAt =
        fact.category === 'domain_fact' ? new Date(nowMs + DOMAIN_FACT_TTL_MS).toISOString() : null;

      if (dup) {
        this.db.db
          .prepare(
            `UPDATE agent_memories SET fact_text = ?, embedding_json = ?, embedding_model = ?, confidence = ?,
               updated_at = ?, expires_at = ?
             WHERE memory_id = ?`,
          )
          .run(
            fact.fact_text,
            JSON.stringify(vec),
            vecModel,
            Math.max(dup.confidence, fact.confidence),
            now,
            expiresAt,
            dup.memory_id,
          );
      } else {
        const memoryId = `mem-${randomBytes(6).toString('hex')}`;
        this.db.db
          .prepare(
            `INSERT INTO agent_memories (
              memory_id, tenant_id, user_id, scope, category, fact_text, embedding_json, embedding_model,
              confidence, source_session_id, updated_at, expires_at
            ) VALUES (?, ?, ?, 'user', ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            memoryId,
            ctx.tenantId,
            ctx.userId,
            fact.category,
            fact.fact_text,
            JSON.stringify(vec),
            vecModel,
            fact.confidence,
            sourceSessionId,
            now,
            expiresAt,
          );
        existing.push({
          memory_id: memoryId,
          fact_text: fact.fact_text,
          embedding_json: JSON.stringify(vec),
          embedding_model: vecModel,
          confidence: fact.confidence,
        });
      }
      count += 1;
    });
    return count;
  }

  /**
   * Periodic Memory Compaction: merges redundant entries and prunes expired or low-confidence facts.
   */
  compactMemories(tenantId: string, userId?: string): { pruned: number; merged: number } {
    const nowIso = new Date().toISOString();
    const pruneRes = this.db.db
      .prepare(
        `DELETE FROM agent_memories
         WHERE tenant_id = ? ${userId ? 'AND user_id = ?' : ''}
           AND (confidence < 0.35 OR (expires_at IS NOT NULL AND expires_at <= ?))`,
      )
      .run(...(userId ? [tenantId, userId, nowIso] : [tenantId, nowIso]));

    const rows = this.db.db
      .prepare(
        `SELECT memory_id, user_id, fact_text, embedding_json, confidence, updated_at
         FROM agent_memories WHERE tenant_id = ? ${userId ? 'AND user_id = ?' : ''}
         ORDER BY updated_at DESC`,
      )
      .all(...(userId ? [tenantId, userId] : [tenantId])) as unknown as Array<{
      memory_id: string;
      user_id: string;
      fact_text: string;
      embedding_json: string;
      confidence: number;
      updated_at: string;
    }>;

    const kept: Array<{ user_id: string; vec: number[] }> = [];
    let merged = 0;

    for (const r of rows) {
      let vec: number[] = [];
      try {
        vec = JSON.parse(r.embedding_json) as number[];
      } catch {
        vec = [];
      }
      const isDup = kept.some(
        (k) => k.user_id === r.user_id && cosineSimilarity(k.vec, vec) >= 0.9,
      );
      if (isDup) {
        this.db.db.prepare('DELETE FROM agent_memories WHERE memory_id = ?').run(r.memory_id);
        merged += 1;
      } else {
        kept.push({ user_id: r.user_id, vec });
      }
    }

    return { pruned: Number(pruneRes.changes), merged };
  }
}
