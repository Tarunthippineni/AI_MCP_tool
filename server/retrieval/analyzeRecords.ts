import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { CallerContext } from '../contracts.js';
import type { ProviderToolDeclaration } from '../llmGateway.js';
import { formatFreshnessHHMM } from '../mediatorRag.js';
import { buildTenantAclSqlFilter } from './aclSql.js';

const FIELD_NAME_RE = /^[A-Za-z0-9_.]+$/;

export const AnalyzeFilterSchema = z.object({
  field: z.string().min(1).max(80).regex(FIELD_NAME_RE, 'Invalid filter field name.'),
  op: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'in']),
  value: z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.array(z.union([z.string(), z.number(), z.boolean()])).max(50),
  ]),
});

export const AnalyzeAggregateSchema = z.object({
  op: z.enum(['count', 'sum', 'avg', 'min', 'max']),
  field: z.string().min(1).max(80).regex(FIELD_NAME_RE, 'Invalid aggregate field name.').optional(),
  as: z.string().min(1).max(60).regex(/^[A-Za-z0-9_.-]+$/).optional(),
});

export const AnalyzeRecordsInputSchema = z.object({
  sourceSystem: z.string().max(120).optional(),
  entityType: z.string().max(120).optional(),
  filters: z.array(AnalyzeFilterSchema).max(16).optional().default([]),
  groupBy: z
    .union([
      z.string().min(1).max(80).regex(FIELD_NAME_RE),
      z.array(z.string().min(1).max(80).regex(FIELD_NAME_RE)).max(4),
    ])
    .optional(),
  aggregates: z
    .array(AnalyzeAggregateSchema)
    .max(10)
    .optional()
    .default([{ op: 'count', as: 'count' }]),
  sortBy: z.string().max(80).optional(),
  sortDir: z.enum(['asc', 'desc']).optional().default('desc'),
  limit: z.number().int().min(1).max(200).optional().default(50),
});

export type AnalyzeRecordsInput = z.infer<typeof AnalyzeRecordsInputSchema>;

export const ANALYZE_RECORDS_DECLARATION: ProviderToolDeclaration = {
  name: 'analyze_records',
  description:
    '[Analytics] Run exact read-only counts, sums, averages, min/max and group-by aggregations across locally synced/cached enterprise records (never raw SQL). Always use this instead of adding rows mentally.',
  parameters: {
    type: 'object',
    properties: {
      sourceSystem: { type: 'string', description: 'Optional source system ID filter' },
      entityType: {
        type: 'string',
        description: 'Optional entity type filter, e.g. EnterpriseProject, EnterpriseProjectElement, PurchaseOrder',
      },
      filters: {
        type: 'array',
        description: 'Structured filters evaluated after tenant & ACL checks',
        items: {
          type: 'object',
          properties: {
            field: { type: 'string', description: 'Field name, e.g. CompanyCode, ProcessingStatusText, Project' },
            op: { type: 'string', enum: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'in'] },
            value: { description: 'Comparison value (string, number, boolean, or array for "in")' },
          },
          required: ['field', 'op', 'value'],
        },
      },
      groupBy: {
        type: 'array',
        description: 'Optional field name(s) to group results by, e.g. ["ProcessingStatusText"] or ["CompanyCode"]',
        items: { type: 'string' },
      },
      aggregates: {
        type: 'array',
        description: 'Aggregations to compute: count, sum, avg, min, max',
        items: {
          type: 'object',
          properties: {
            op: { type: 'string', enum: ['count', 'sum', 'avg', 'min', 'max'] },
            field: { type: 'string', description: 'Numeric field for sum/avg/min/max (e.g. PlannedCost, NetAmount)' },
            as: { type: 'string', description: 'Output metric key name' },
          },
          required: ['op'],
        },
      },
      sortBy: { type: 'string', description: 'Metric or group key to sort groups by' },
      sortDir: { type: 'string', enum: ['asc', 'desc'] },
      limit: { type: 'number', description: 'Max grouped rows to return (1-200)' },
    },
  },
};

function readFieldValue(record: Record<string, unknown>, field: string): unknown {
  if (field in record) return record[field];
  const lower = field.toLowerCase();
  for (const [k, v] of Object.entries(record)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const clean = value.replace(/,/g, '').trim();
    if (!clean) return null;
    const n = Number(clean);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function matchesFilter(
  record: Record<string, unknown>,
  filter: z.infer<typeof AnalyzeFilterSchema>,
): boolean {
  const actual = readFieldValue(record, filter.field);

  if (filter.op === 'in') {
    const candidates = Array.isArray(filter.value) ? filter.value : [filter.value];
    const normActual = actual === undefined || actual === null ? '' : String(actual).toLowerCase();
    return candidates.some((c) => String(c).toLowerCase() === normActual);
  }

  if (filter.op === 'contains') {
    if (actual === undefined || actual === null) return false;
    return String(actual).toLowerCase().includes(String(filter.value).toLowerCase());
  }

  const numActual = toFiniteNumber(actual);
  const numTarget = toFiniteNumber(filter.value);

  if (filter.op === 'eq' || filter.op === 'neq') {
    const equal =
      numActual !== null && numTarget !== null
        ? numActual === numTarget
        : String(actual ?? '').toLowerCase() === String(filter.value).toLowerCase();
    return filter.op === 'eq' ? equal : !equal;
  }

  if (numActual !== null && numTarget !== null) {
    if (filter.op === 'gt') return numActual > numTarget;
    if (filter.op === 'gte') return numActual >= numTarget;
    if (filter.op === 'lt') return numActual < numTarget;
    return numActual <= numTarget;
  }

  const cmp = String(actual ?? '').localeCompare(String(filter.value));
  if (filter.op === 'gt') return cmp > 0;
  if (filter.op === 'gte') return cmp >= 0;
  if (filter.op === 'lt') return cmp < 0;
  return cmp <= 0;
}

function roundMetric(value: number): number {
  return Math.round(value * 100) / 100;
}

export interface AnalyzeRecordsOutput {
  matchedRecords: number;
  totalGroups: number;
  sourceSystems: string[];
  latestSyncedAt: string | null;
  asOf: string | null;
  freshnessNotice?: string;
  groups: Array<Record<string, unknown>>;
}

export function analyzeRecords(
  db: DatabaseSync,
  ctx: CallerContext,
  rawArgs: unknown,
): AnalyzeRecordsOutput {
  const parsed = AnalyzeRecordsInputSchema.parse(rawArgs ?? {});
  const { clause: aclClause, params: aclParams } = buildTenantAclSqlFilter(ctx, 'r');

  const sqlParts = [
    `SELECT r.source_system, r.entity_type, r.normalized_data_json, r.synced_at`,
    `FROM mediator_records r`,
    `WHERE ${aclClause}`,
  ];
  const sqlArgs: string[] = [...aclParams];

  if (parsed.sourceSystem?.trim()) {
    sqlParts.push('AND r.source_system = ?');
    sqlArgs.push(parsed.sourceSystem.trim());
  }
  if (parsed.entityType?.trim()) {
    sqlParts.push('AND r.entity_type = ?');
    sqlArgs.push(parsed.entityType.trim());
  }

  const rows = db.prepare(sqlParts.join(' ')).all(...sqlArgs) as unknown as Array<{
    source_system: string;
    entity_type: string;
    normalized_data_json: string;
    synced_at: string;
  }>;

  const matched: Array<{
    sourceSystem: string;
    entityType: string;
    syncedAt: string;
    data: Record<string, unknown>;
  }> = [];

  for (const row of rows) {
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(row.normalized_data_json) as Record<string, unknown>;
    } catch {
      data = {};
    }
    const enriched: Record<string, unknown> = {
      sourceSystem: row.source_system,
      entityType: row.entity_type,
      ...data,
    };
    if (parsed.filters.every((f) => matchesFilter(enriched, f))) {
      matched.push({
        sourceSystem: row.source_system,
        entityType: row.entity_type,
        syncedAt: row.synced_at,
        data: enriched,
      });
    }
  }

  const groupFields = parsed.groupBy
    ? Array.isArray(parsed.groupBy)
      ? parsed.groupBy
      : [parsed.groupBy]
    : [];

  const buckets = new Map<
    string,
    { keyValues: Record<string, unknown>; items: Array<Record<string, unknown>> }
  >();

  if (groupFields.length === 0) {
    buckets.set('__all__', {
      keyValues: {},
      items: matched.map((m) => m.data),
    });
  } else {
    for (const item of matched) {
      const keyValues: Record<string, unknown> = {};
      const keyParts: string[] = [];
      for (const gf of groupFields) {
        const val = readFieldValue(item.data, gf) ?? 'unknown';
        keyValues[gf] = val;
        keyParts.push(`${gf}=${String(val)}`);
      }
      const key = keyParts.join('|');
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { keyValues, items: [] };
        buckets.set(key, bucket);
      }
      bucket.items.push(item.data);
    }
  }

  const aggregates = parsed.aggregates.length > 0 ? parsed.aggregates : [{ op: 'count' as const, as: 'count' }];

  const groups = Array.from(buckets.values()).map((bucket) => {
    const rowOut: Record<string, unknown> = { ...bucket.keyValues };
    for (const agg of aggregates) {
      const outKey =
        agg.as?.trim() || (agg.field ? `${agg.op}_${agg.field}` : agg.op);
      if (agg.op === 'count') {
        rowOut[outKey] = agg.field
          ? bucket.items.filter((it) => readFieldValue(it, agg.field!) !== undefined && readFieldValue(it, agg.field!) !== null).length
          : bucket.items.length;
        continue;
      }
      if (!agg.field) {
        throw new Error(`Aggregate operation "${agg.op}" requires a "field" name.`);
      }
      const nums = bucket.items
        .map((it) => toFiniteNumber(readFieldValue(it, agg.field!)))
        .filter((n): n is number => n !== null);
      if (nums.length === 0) {
        rowOut[outKey] = null;
        continue;
      }
      if (agg.op === 'sum') {
        rowOut[outKey] = roundMetric(nums.reduce((a, b) => a + b, 0));
      } else if (agg.op === 'avg') {
        rowOut[outKey] = roundMetric(nums.reduce((a, b) => a + b, 0) / nums.length);
      } else if (agg.op === 'min') {
        rowOut[outKey] = Math.min(...nums);
      } else {
        rowOut[outKey] = Math.max(...nums);
      }
    }
    return rowOut;
  });

  if (parsed.sortBy?.trim()) {
    const sortKey = parsed.sortBy.trim();
    const dir = parsed.sortDir === 'asc' ? 1 : -1;
    groups.sort((a, b) => {
      const av = readFieldValue(a, sortKey);
      const bv = readFieldValue(b, sortKey);
      const na = toFiniteNumber(av);
      const nb = toFiniteNumber(bv);
      if (na !== null && nb !== null) return (na - nb) * dir;
      return String(av ?? '').localeCompare(String(bv ?? '')) * dir;
    });
  }

  let latestSyncedAt: string | null = null;
  for (const m of matched) {
    if (!latestSyncedAt || m.syncedAt > latestSyncedAt) {
      latestSyncedAt = m.syncedAt;
    }
  }
  const asOf = latestSyncedAt ? formatFreshnessHHMM(latestSyncedAt) : null;

  return {
    matchedRecords: matched.length,
    totalGroups: groups.length,
    sourceSystems: Array.from(new Set(matched.map((m) => m.sourceSystem))).sort(),
    latestSyncedAt,
    asOf,
    ...(asOf ? { freshnessNotice: `Synced records as of ${asOf}` } : {}),
    groups: groups.slice(0, parsed.limit),
  };
}
