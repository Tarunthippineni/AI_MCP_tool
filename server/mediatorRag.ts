import { createHash, randomBytes } from 'node:crypto';
import type {
  CallerContext,
  MediatorRecordEnvelope,
  MediatorSyncAdapter,
  SyncBatchEvent,
  ToolResultEnvelope,
} from './contracts.js';
import type { WorkspaceDb } from './db.js';
import { extractEnvelopeCollection } from './mcpGatewayHelpers.js';
import { buildTenantAclSqlFilter } from './retrieval/aclSql.js';
import {
  computeHashEmbedding,
  cosineSimilarity,
  HASH_EMBEDDING_DIMENSIONS,
  HASH_EMBEDDING_MODEL_ID,
  type EmbeddingProvider,
} from './retrieval/embeddings.js';

const SENSITIVE_FIELD_RE =
  /(?:password|passwd|pwd|secret|token|api[-_]?key|authorization|cookie|private[-_]?key|access[-_]?key|ssn|credit[-_]?card|cvv)/i;

const EMAIL_RE = /\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
const SSN_RE = /\b\d{3}-\d{2}-(\d{4})\b/g;
const CARD_RE = /\b(?:\d[ -]*?){13,16}\b/g;
const BEARER_RE = /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,})\b/g;

export function maskPiiString(value: string): string {
  return value
    .replace(BEARER_RE, '[REDACTED_CREDENTIAL]')
    .replace(SSN_RE, '***-**-$1')
    .replace(EMAIL_RE, (_m, first: string, domain: string) => `${first}***@${domain}`)
    .replace(CARD_RE, (m) => {
      const digits = m.replace(/\D/g, '');
      return digits.length >= 13 ? `****-****-****-${digits.slice(-4)}` : m;
    });
}

export function stripSecretsAndMaskPii(
  input: unknown,
  depth = 0,
): unknown {
  if (depth > 8) return '[TRUNCATED_DEPTH]';
  if (input === null || input === undefined) return input;
  if (typeof input === 'string') return maskPiiString(input);
  if (typeof input === 'number' || typeof input === 'boolean') return input;
  if (Array.isArray(input)) {
    return input.slice(0, 200).map((item) => stripSecretsAndMaskPii(item, depth + 1));
  }
  if (typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (SENSITIVE_FIELD_RE.test(k)) {
        continue;
      }
      out[k] = stripSecretsAndMaskPii(v, depth + 1);
    }
    return out;
  }
  return String(input);
}

export function flattenJsonRecord(
  obj: unknown,
  prefix = '',
  out: Record<string, unknown> = {},
): Record<string, unknown> {
  if (obj === null || obj === undefined) return out;
  if (typeof obj !== 'object' || Array.isArray(obj)) {
    const key = prefix || 'value';
    if (Array.isArray(obj)) {
      out[key] = obj.slice(0, 20).map((v) =>
        typeof v === 'object' ? JSON.stringify(v) : String(v),
      ).join(', ');
    } else {
      out[key] = obj;
    }
    return out;
  }

  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const nextKey = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      flattenJsonRecord(v, nextKey, out);
    } else if (Array.isArray(v)) {
      out[nextKey] = v
        .slice(0, 20)
        .map((item) => (typeof item === 'object' ? JSON.stringify(item) : String(item)))
        .join(', ');
    } else {
      out[nextKey] = v;
    }
  }
  return out;
}

export function computeLocalEmbedding(text: string): number[] {
  return computeHashEmbedding(text, HASH_EMBEDDING_DIMENSIONS);
}

export { cosineSimilarity };

/**
 * Renders structured enterprise JSON into natural-language prose + field summary so both
 * FTS5 bm25() and dense vector embeddings retrieve exact IDs and human phrasing reliably.
 */
export function renderRecordSearchableText(
  entityType: string,
  externalId: string,
  flattened: Record<string, unknown>,
): string {
  const parts: string[] = [];
  const label = entityType ? `${entityType} ${externalId}` : externalId;
  const title =
    flattened.ProjectDescription ??
    flattened.ProjectElementDescription ??
    flattened.title ??
    flattened.name ??
    flattened.description ??
    flattened.Description;
  parts.push(title ? `${label}: ${String(title)}.` : `${label}.`);

  const status =
    flattened.ProcessingStatusText ??
    flattened.StatusText ??
    flattened.Status ??
    flattened.status ??
    flattened.ProcessingStatus;
  if (status !== undefined && status !== '') {
    const code =
      flattened.ProcessingStatus && flattened.ProcessingStatus !== status
        ? ` (${String(flattened.ProcessingStatus)})`
        : '';
    parts.push(`Status: ${String(status)}${code}.`);
  }

  const company = flattened.CompanyCode ?? flattened.companyCode;
  if (company) parts.push(`Company Code: ${String(company)}.`);

  const parentProject = flattened.Project && flattened.ProjectElement ? flattened.Project : undefined;
  if (parentProject) parts.push(`Parent Project: ${String(parentProject)}.`);

  const manager = flattened.ProjectManager ?? flattened.owner ?? flattened.assignee;
  if (manager) parts.push(`Manager: ${String(manager)}.`);

  const supplier = flattened.Supplier ?? flattened.Vendor ?? flattened.vendor;
  if (supplier) parts.push(`Supplier: ${String(supplier)}.`);

  const cost = flattened.PlannedCost ?? flattened.NetAmount ?? flattened.amount ?? flattened.cost;
  const currency = flattened.Currency ?? flattened.currency ?? '';
  if (cost !== undefined && cost !== '') {
    parts.push(`Cost: ${String(cost)}${currency ? ` ${String(currency)}` : ''}.`);
  }

  const startDate = flattened.ProjectStartDate ?? flattened.PlannedStartDate ?? flattened.startDate;
  const endDate = flattened.ProjectEndDate ?? flattened.PlannedEndDate ?? flattened.endDate;
  if (startDate || endDate) {
    parts.push(`Dates: ${String(startDate ?? '?')} to ${String(endDate ?? '?')}.`);
  }

  const rawPairs = Object.entries(flattened)
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join(' | ');

  return `${parts.join(' ')} | ${rawPairs}`.slice(0, 4000);
}

const COMPOUND_ID_RE = /\b[A-Za-z]{1,6}-\d{2,}(?:\.\d+)?\b/g;
const QUERY_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'which', 'who', 'when',
  'where', 'does', 'did', 'are', 'was', 'were', 'how', 'is', 'of', 'to', 'in', 'on', 'by',
  'show', 'find', 'get', 'list', 'give', 'tell', 'details', 'all', 'any', 'me', 'my',
]);

function extractCompoundIds(text: string): string[] {
  return Array.from(new Set((text.match(COMPOUND_ID_RE) ?? []).map((m) => m.toUpperCase())));
}

function buildFtsMatchExpression(query: string): { expr: string | null; queryIds: string[] } {
  const queryIds = extractCompoundIds(query);
  const terms = new Set<string>();

  for (const id of queryIds) {
    // FTS5 unicode61 indexes hyphen/dot separated parts sequentially, so a quoted phrase
    // requires adjacent tokens ("p 1002" or "p 1002 1") instead of matching any generic word.
    const parts = id
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
    if (parts.length > 0) {
      terms.add(`"${parts.join(' ')}"`);
    }
  }

  const cleanTokens = query
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_ ]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !QUERY_STOPWORDS.has(t))
    .slice(0, 10);

  for (const tok of cleanTokens) {
    if (!/^[a-z0-9_\p{L}\p{N}]+$/u.test(tok)) continue;
    terms.add(`${tok}*`);
  }

  if (terms.size === 0) return { expr: null, queryIds };
  return { expr: Array.from(terms).join(' OR '), queryIds };
}

export interface MediatorSearchHit {
  recordId: string;
  sourceSystem: string;
  entityType: string;
  externalId: string;
  normalizedData: Record<string, unknown>;
  searchableText: string;
  syncedAt: string;
  score: number;
}

export function formatFreshnessHHMM(isoTimestamp: string): string {
  const d = new Date(isoTimestamp);
  if (Number.isNaN(d.getTime())) return '00:00';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function normalizeToMediatorRecords(params: {
  tenantId: string;
  sourceSystem: string;
  entityType: string;
  aclScopes: string[];
  fieldMap?: Record<string, string>;
  rawPayload: unknown;
  maxRecords?: number;
}): MediatorRecordEnvelope[] {
  const {
    tenantId,
    sourceSystem,
    entityType,
    aclScopes,
    fieldMap = {},
    rawPayload,
    maxRecords = 5000,
  } = params;
  const now = new Date().toISOString();

  const extracted = extractEnvelopeCollection(rawPayload);
  const items: unknown[] = extracted
    ? extracted.items
    : rawPayload !== undefined && rawPayload !== null
      ? [{ value: rawPayload }]
      : [];

  return items.slice(0, Math.max(1, maxRecords)).map((item, idx) => {
    const cleaned = stripSecretsAndMaskPii(item);
    const flattened = flattenJsonRecord(cleaned);

    // Apply adapter canonical field mapping if configured
    for (const [foreignKey, canonicalKey] of Object.entries(fieldMap)) {
      if (foreignKey in flattened && !(canonicalKey in flattened)) {
        flattened[canonicalKey] = flattened[foreignKey];
      }
    }

    const externalIdCandidate =
      flattened.id ??
      flattened.ProjectElement ??
      flattened.Project ??
      flattened.PurchaseOrder ??
      flattened.external_id ??
      flattened.order_id ??
      flattened.orderNo ??
      flattened.code ??
      flattened.key ??
      `item-${idx + 1}`;
    const externalId = String(externalIdCandidate).slice(0, 120);
    const searchableText = renderRecordSearchableText(entityType, externalId, flattened);

    return {
      record_id: `med-${createHash('sha256')
        .update(`${tenantId}:${sourceSystem}:${entityType}:${externalId}`)
        .digest('hex')
        .slice(0, 16)}`,
      tenant_id: tenantId,
      source_system: sourceSystem,
      entity_type: entityType,
      external_id: externalId,
      acl_scopes: aclScopes.length > 0 ? aclScopes : ['member', 'admin'],
      normalized_data: flattened,
      searchable_text: searchableText,
      updated_at: String(flattened.updated_at ?? flattened.updatedAt ?? now),
      schema_version: '1.0',
    };
  });
}

export class RestDataApiSyncAdapter implements MediatorSyncAdapter {
  constructor(
    readonly adapterId: string,
    private readonly config: {
      entityType: string;
      aclScopes: string[];
      fieldMap: Record<string, string>;
      pullLive: () => Promise<unknown>;
    },
  ) {}

  async pullSync(ctx: CallerContext, opts?: { fullSync?: boolean }): Promise<SyncBatchEvent> {
    const raw = await this.config.pullLive();
    const records = normalizeToMediatorRecords({
      tenantId: ctx.tenantId,
      sourceSystem: this.adapterId,
      entityType: this.config.entityType,
      aclScopes: this.config.aclScopes,
      fieldMap: this.config.fieldMap,
      rawPayload: raw,
    });
    const now = new Date().toISOString();
    return {
      event_id: `sync-${randomBytes(8).toString('hex')}`,
      tenant_id: ctx.tenantId,
      adapter_id: this.adapterId,
      operation: opts?.fullSync ? 'full_sync' : 'upsert',
      records,
      idempotency_key: `${this.adapterId}:${createHash('sha256').update(JSON.stringify(records)).digest('hex').slice(0, 16)}`,
      occurred_at: now,
    };
  }

  normalizeWebhook(
    ctx: CallerContext,
    payload: unknown,
    idempotencyKey?: string,
  ): SyncBatchEvent {
    const records = normalizeToMediatorRecords({
      tenantId: ctx.tenantId,
      sourceSystem: this.adapterId,
      entityType: this.config.entityType,
      aclScopes: this.config.aclScopes,
      fieldMap: this.config.fieldMap,
      rawPayload: payload,
    });
    const now = new Date().toISOString();
    return {
      event_id: `wh-${randomBytes(8).toString('hex')}`,
      tenant_id: ctx.tenantId,
      adapter_id: this.adapterId,
      operation: 'upsert',
      records,
      idempotency_key:
        idempotencyKey?.trim() ||
        `wh:${this.adapterId}:${createHash('sha256').update(JSON.stringify(records)).digest('hex').slice(0, 16)}`,
      occurred_at: now,
    };
  }
}

export class MediatorRagService {
  constructor(private readonly db: WorkspaceDb) {}

  async ingestSyncBatchWithEmbeddings(
    batch: SyncBatchEvent,
    provider?: EmbeddingProvider,
  ): Promise<{
    ingestedCount: number;
    deduplicated: boolean;
    syncedAt: string;
  }> {
    if (!provider || batch.records.length === 0 || batch.operation === 'delete') {
      return this.ingestSyncBatch(batch);
    }
    const vectors = await provider.embed(batch.records.map((r) => r.searchable_text));
    return this.ingestSyncBatch(batch, {
      embeddingModel: provider.modelId,
      embeddingDim: provider.dimensions,
      precomputedEmbeddings: vectors,
    });
  }

  ingestSyncBatch(
    batch: SyncBatchEvent,
    opts?: {
      embeddingModel?: string;
      embeddingDim?: number;
      precomputedEmbeddings?: number[][];
    },
  ): {
    ingestedCount: number;
    deduplicated: boolean;
    syncedAt: string;
  } {
    const existingEvent = this.db.db
      .prepare('SELECT 1 FROM sync_events WHERE tenant_id = ? AND idempotency_key = ?')
      .get(batch.tenant_id, batch.idempotency_key);

    if (existingEvent) {
      return {
        ingestedCount: 0,
        deduplicated: true,
        syncedAt: batch.occurred_at,
      };
    }

    const now = new Date().toISOString();
    this.db.db.exec('BEGIN;');
    try {
      if (batch.operation === 'full_sync') {
        const oldIds = this.db.db
          .prepare('SELECT record_id FROM mediator_records WHERE tenant_id = ? AND source_system = ?')
          .all(batch.tenant_id, batch.adapter_id) as unknown as Array<{ record_id: string }>;
        for (const row of oldIds) {
          this.db.db.prepare('DELETE FROM mediator_records_fts WHERE record_id = ?').run(row.record_id);
        }
        this.db.db
          .prepare('DELETE FROM mediator_records WHERE tenant_id = ? AND source_system = ?')
          .run(batch.tenant_id, batch.adapter_id);
      }

      for (let i = 0; i < batch.records.length; i += 1) {
        const rec = batch.records[i]!;
        if (batch.operation === 'delete') {
          this.db.db
            .prepare('DELETE FROM mediator_records WHERE record_id = ? AND tenant_id = ?')
            .run(rec.record_id, batch.tenant_id);
          this.db.db.prepare('DELETE FROM mediator_records_fts WHERE record_id = ?').run(rec.record_id);
          continue;
        }

        const precomputed = opts?.precomputedEmbeddings?.[i];
        const embedding =
          precomputed && precomputed.length > 0
            ? precomputed
            : computeLocalEmbedding(rec.searchable_text);
        const embeddingModel =
          precomputed && opts?.embeddingModel ? opts.embeddingModel : HASH_EMBEDDING_MODEL_ID;
        const embeddingDim = embedding.length;

        this.db.db
          .prepare(
            `INSERT INTO mediator_records (
              record_id, tenant_id, source_system, entity_type, external_id,
              acl_scopes_json, normalized_data_json, searchable_text, chunk_embedding_json,
              embedding_model, embedding_dim, schema_version, source_updated_at, synced_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(tenant_id, source_system, entity_type, external_id) DO UPDATE SET
              acl_scopes_json = excluded.acl_scopes_json,
              normalized_data_json = excluded.normalized_data_json,
              searchable_text = excluded.searchable_text,
              chunk_embedding_json = excluded.chunk_embedding_json,
              embedding_model = excluded.embedding_model,
              embedding_dim = excluded.embedding_dim,
              source_updated_at = excluded.source_updated_at,
              synced_at = excluded.synced_at`,
          )
          .run(
            rec.record_id,
            batch.tenant_id,
            rec.source_system,
            rec.entity_type,
            rec.external_id,
            JSON.stringify(rec.acl_scopes),
            JSON.stringify(rec.normalized_data),
            rec.searchable_text,
            JSON.stringify(embedding),
            embeddingModel,
            embeddingDim,
            rec.schema_version,
            rec.updated_at,
            now,
          );

        this.db.db.prepare('DELETE FROM mediator_records_fts WHERE record_id = ?').run(rec.record_id);
        this.db.db
          .prepare(
            'INSERT INTO mediator_records_fts (record_id, tenant_id, searchable_text) VALUES (?, ?, ?)',
          )
          .run(rec.record_id, batch.tenant_id, rec.searchable_text);
      }

      this.db.db
        .prepare(
          `INSERT INTO sync_events (event_id, tenant_id, adapter_id, operation, idempotency_key, record_count, status, occurred_at)
           VALUES (?, ?, ?, ?, ?, ?, 'completed', ?)`,
        )
        .run(
          batch.event_id,
          batch.tenant_id,
          batch.adapter_id,
          batch.operation,
          batch.idempotency_key,
          batch.records.length,
          batch.occurred_at,
        );

      this.db.db.exec('COMMIT;');
      return {
        ingestedCount: batch.records.length,
        deduplicated: false,
        syncedAt: now,
      };
    } catch (err) {
      this.db.db.exec('ROLLBACK;');
      throw err;
    }
  }

  /**
   * OWASP LLM08:2025 — Mandatory SQL-level pre-filtering on `tenant_id` AND `acl_scopes`
   * BEFORE FTS5 bm25() ranking or vector cosine similarity scoring.
   */
  searchKnowledge(
    ctx: CallerContext,
    query: string,
    opts?: {
      sourceSystem?: string;
      entityType?: string;
      limit?: number;
      queryVector?: number[];
      /** Minimum cosine similarity for a vector-only hit (no FTS / ID match). */
      minVectorSimilarity?: number;
    },
  ): MediatorSearchHit[] {
    const limit = Math.min(50, Math.max(1, opts?.limit ?? 8));
    const { clause: aclClause, params: aclParams } = buildTenantAclSqlFilter(ctx, 'r');

    const sqlParts = [
      `SELECT r.record_id, r.tenant_id, r.source_system, r.entity_type, r.external_id,`,
      `       r.normalized_data_json, r.searchable_text, r.chunk_embedding_json, r.embedding_dim, r.synced_at`,
      `FROM mediator_records r`,
      `WHERE ${aclClause}`,
    ];
    const sqlArgs: Array<string> = [...aclParams];
    if (opts?.sourceSystem) {
      sqlParts.push('AND r.source_system = ?');
      sqlArgs.push(opts.sourceSystem);
    }
    if (opts?.entityType) {
      sqlParts.push('AND r.entity_type = ?');
      sqlArgs.push(opts.entityType);
    }
    sqlParts.push('ORDER BY r.synced_at DESC');

    const candidates = this.db.db
      .prepare(sqlParts.join(' '))
      .all(...sqlArgs) as unknown as Array<{
      record_id: string;
      tenant_id: string;
      source_system: string;
      entity_type: string;
      external_id: string;
      normalized_data_json: string;
      searchable_text: string;
      chunk_embedding_json: string;
      embedding_dim: number;
      synced_at: string;
    }>;

    if (candidates.length === 0) return [];

    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      return candidates.slice(0, limit).map((row) => {
        let normalizedData: Record<string, unknown> = {};
        try {
          normalizedData = JSON.parse(row.normalized_data_json) as Record<string, unknown>;
        } catch {
          normalizedData = {};
        }
        return {
          recordId: row.record_id,
          sourceSystem: row.source_system,
          entityType: row.entity_type,
          externalId: row.external_id,
          normalizedData,
          searchableText: row.searchable_text,
          syncedAt: row.synced_at,
          score: 1,
        };
      });
    }

    // FTS5 bm25() retrieval strictly scoped by SQL-level tenant_id + ACL pre-filter
    const { expr: ftsExpr, queryIds } = buildFtsMatchExpression(trimmedQuery);
    const ftsRankById = new Map<string, number>();

    if (ftsExpr) {
      try {
        const ftsSqlParts = [
          `SELECT fts.record_id, bm25(mediator_records_fts) AS bm25_score`,
          `FROM mediator_records_fts fts`,
          `JOIN mediator_records r ON r.record_id = fts.record_id`,
          `WHERE fts.tenant_id = ? AND ${aclClause} AND mediator_records_fts MATCH ?`,
        ];
        const ftsArgs: Array<string> = [ctx.tenantId, ...aclParams, ftsExpr];
        if (opts?.sourceSystem) {
          ftsSqlParts.splice(4, 0, 'AND r.source_system = ?');
          ftsArgs.splice(ftsArgs.length - 1, 0, opts.sourceSystem);
        }
        if (opts?.entityType) {
          ftsSqlParts.splice(4, 0, 'AND r.entity_type = ?');
          ftsArgs.splice(ftsArgs.length - 1, 0, opts.entityType);
        }
        ftsSqlParts.push('ORDER BY bm25_score ASC LIMIT 120');

        const ftsRows = this.db.db
          .prepare(ftsSqlParts.join(' '))
          .all(...ftsArgs) as unknown as Array<{ record_id: string; bm25_score: number }>;
        ftsRows.forEach((r, idx) => {
          ftsRankById.set(r.record_id, idx + 1);
        });
      } catch {
        // Fallback smoothly if FTS query syntax had edge characters
      }
    }

    const queryVec =
      opts?.queryVector && opts.queryVector.length > 0
        ? opts.queryVector
        : computeLocalEmbedding(trimmedQuery);

    const vecScored = candidates
      .map((row) => {
        let vec: number[] = [];
        try {
          vec = JSON.parse(row.chunk_embedding_json) as number[];
        } catch {
          vec = [];
        }
        const sim = vec.length === queryVec.length ? cosineSimilarity(queryVec, vec) : 0;
        return { recordId: row.record_id, sim };
      })
      .filter((x) => x.sim > 0)
      .sort((a, b) => b.sim - a.sim);

    // Relevance floor: a record with no lexical evidence (FTS5 match or ID match) is only a hit
    // when its vector similarity is strong. Without this, every ACL-permitted record came back
    // with a zero/near-zero score and padded the top-K with unrelated data, so a query for
    // something the caller may not see returned the caller's other records instead of nothing.
    // Hash vectors (64-dim, signed buckets) sit near 0 for unrelated text; dense model
    // embeddings have a higher baseline similarity between unrelated texts.
    const minVectorSimilarity =
      opts?.minVectorSimilarity ?? (queryVec.length === HASH_EMBEDDING_DIMENSIONS ? 0.3 : 0.6);
    const vecSimById = new Map<string, number>();
    const vecRankById = new Map<string, number>();
    vecScored.forEach((entry, idx) => {
      vecSimById.set(entry.recordId, entry.sim);
      vecRankById.set(entry.recordId, idx + 1);
    });

    // Reciprocal Rank Fusion (RRF, k = 60) + exact identifier match tie-breaker
    const RRF_K = 60;
    const queryIdSet = new Set(queryIds);

    const relevant = candidates.filter((row) => {
      if (ftsRankById.has(row.record_id)) return true;
      const extUpper = row.external_id.toUpperCase();
      if (queryIdSet.has(extUpper) || queryIds.some((id) => extUpper.startsWith(`${id}.`))) return true;
      return (vecSimById.get(row.record_id) ?? 0) >= minVectorSimilarity;
    });

    const scored: MediatorSearchHit[] = relevant.map((row) => {
      const ftsRank = ftsRankById.get(row.record_id);
      const vecRank = vecRankById.get(row.record_id);
      const ftsRrf = ftsRank ? 1.5 / (RRF_K + ftsRank) : 0;
      const vecRrf = vecRank ? 1.0 / (RRF_K + vecRank) : 0;

      const extUpper = row.external_id.toUpperCase();
      const exactIdBoost =
        queryIdSet.has(extUpper)
          ? 2.0 / RRF_K
          : queryIds.some((id) => extUpper.startsWith(`${id}.`))
            ? 0.6 / RRF_K
            : 0;

      let normalizedData: Record<string, unknown> = {};
      try {
        normalizedData = JSON.parse(row.normalized_data_json) as Record<string, unknown>;
      } catch {
        normalizedData = {};
      }
      return {
        recordId: row.record_id,
        sourceSystem: row.source_system,
        entityType: row.entity_type,
        externalId: row.external_id,
        normalizedData,
        searchableText: row.searchable_text,
        syncedAt: row.synced_at,
        score: Number((exactIdBoost + ftsRrf + vecRrf).toFixed(6)),
      };
    });

    return scored
      .sort((a, b) => b.score - a.score || b.syncedAt.localeCompare(a.syncedAt))
      .slice(0, limit);
  }

  listRecords(ctx: CallerContext, sourceSystem?: string, limit = 50): MediatorSearchHit[] {
    return this.searchKnowledge(ctx, '', { sourceSystem, limit });
  }

  getLatestSyncTimestamp(ctx: CallerContext, sourceSystem: string): string | null {
    const row = this.db.db
      .prepare(
        `SELECT MAX(synced_at) AS latest FROM mediator_records WHERE tenant_id = ? AND source_system = ?`,
      )
      .get(ctx.tenantId, sourceSystem) as unknown as { latest: string | null } | undefined;
    return row?.latest ?? null;
  }

  buildFallbackEnvelope(
    ctx: CallerContext,
    sourceSystem: string,
    query: string,
  ): ToolResultEnvelope | null {
    // The live call for THIS source failed: prefer cached rows relevant to the call's arguments,
    // otherwise serve the source's latest cached rows (still tenant + ACL pre-filtered in SQL).
    const relevantHits = query.trim() ? this.searchKnowledge(ctx, query, { sourceSystem, limit: 10 }) : [];
    const hits = relevantHits.length > 0 ? relevantHits : this.listRecords(ctx, sourceSystem, 10);
    if (hits.length === 0) return null;
    const latest = hits[0]!.syncedAt;
    const hhmm = formatFreshnessHHMM(latest);
    const freshnessNotice = `Live system unavailable; showing synced data from ${hhmm} (as of ${hhmm})`;
    return {
      status: 'ok',
      summary: `${freshnessNotice} (${hits.length} cached Mediator-RAG record(s))`,
      payload: {
        freshnessNotice,
        asOf: hhmm,
        syncedAt: latest,
        records: hits.map((h) => h.normalizedData),
      },
      metadata: {
        source: `mediator-rag:${sourceSystem}`,
        fetched_at: latest,
        truncated: false,
        record_count: hits.length,
        freshness_notice: freshnessNotice,
      },
    };
  }
}
