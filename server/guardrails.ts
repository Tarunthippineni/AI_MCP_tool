import { createHash } from 'node:crypto';
import type { CallerContext } from './contracts.js';
import type { WorkspaceDb } from './db.js';
import type { HotCache } from './hotCache.js';

export interface QuotaCheckResult {
  allowed: boolean;
  reason?: string;
  userTokensUsed: number;
  tenantTokensUsed: number;
  userQuota: number;
  tenantQuota: number;
  requestsInWindow: number;
}

const DEFAULT_RATE_MAX = Math.max(10, Number(process.env.RATE_LIMIT_MAX_REQUESTS ?? 120));
const DEFAULT_RATE_WINDOW_MS = Math.max(1000, Number(process.env.RATE_LIMIT_WINDOW_MS ?? 60_000));
const DEFAULT_TENANT_DAILY_TOKENS = Math.max(
  1000,
  Number(process.env.DAILY_TENANT_TOKEN_QUOTA ?? 250_000),
);
const DEFAULT_USER_DAILY_TOKENS = Math.max(
  1000,
  Number(process.env.DAILY_USER_TOKEN_QUOTA ?? 100_000),
);

function currentDateBucket(): string {
  return new Date().toISOString().slice(0, 10);
}

export function enforceRateLimit(
  cache: HotCache,
  ctx: CallerContext,
  opts?: { maxRequests?: number; windowMs?: number },
): { allowed: boolean; remaining: number; resetInMs: number } {
  const max = opts?.maxRequests ?? DEFAULT_RATE_MAX;
  const win = opts?.windowMs ?? DEFAULT_RATE_WINDOW_MS;
  const userCheck = cache.consumeRateLimit(`rl:user:${ctx.tenantId}:${ctx.userId}`, max, win);
  if (!userCheck.allowed) return userCheck;
  const tenantCheck = cache.consumeRateLimit(`rl:tenant:${ctx.tenantId}`, max * 4, win);
  return tenantCheck.allowed ? userCheck : tenantCheck;
}

export function getQuotaStatus(db: WorkspaceDb, ctx: CallerContext): QuotaCheckResult {
  const bucket = currentDateBucket();
  const userRow = db.db
    .prepare(
      `SELECT request_count, input_tokens, output_tokens
       FROM tenant_quotas WHERE tenant_id = ? AND user_id = ? AND window_key = ?`,
    )
    .get(ctx.tenantId, ctx.userId, bucket) as
    | { request_count: number; input_tokens: number; output_tokens: number }
    | undefined;

  const tenantRow = db.db
    .prepare(
      `SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS total_tokens
       FROM tenant_quotas WHERE tenant_id = ? AND window_key = ?`,
    )
    .get(ctx.tenantId, bucket) as { total_tokens: number } | undefined;

  const userTokensUsed = (userRow?.input_tokens ?? 0) + (userRow?.output_tokens ?? 0);
  const tenantTokensUsed = tenantRow?.total_tokens ?? 0;

  if (userTokensUsed >= DEFAULT_USER_DAILY_TOKENS) {
    return {
      allowed: false,
      reason: `Daily user token quota reached (${userTokensUsed}/${DEFAULT_USER_DAILY_TOKENS}).`,
      userTokensUsed,
      tenantTokensUsed,
      userQuota: DEFAULT_USER_DAILY_TOKENS,
      tenantQuota: DEFAULT_TENANT_DAILY_TOKENS,
      requestsInWindow: userRow?.request_count ?? 0,
    };
  }
  if (tenantTokensUsed >= DEFAULT_TENANT_DAILY_TOKENS) {
    return {
      allowed: false,
      reason: `Daily tenant token quota reached (${tenantTokensUsed}/${DEFAULT_TENANT_DAILY_TOKENS}).`,
      userTokensUsed,
      tenantTokensUsed,
      userQuota: DEFAULT_USER_DAILY_TOKENS,
      tenantQuota: DEFAULT_TENANT_DAILY_TOKENS,
      requestsInWindow: userRow?.request_count ?? 0,
    };
  }

  return {
    allowed: true,
    userTokensUsed,
    tenantTokensUsed,
    userQuota: DEFAULT_USER_DAILY_TOKENS,
    tenantQuota: DEFAULT_TENANT_DAILY_TOKENS,
    requestsInWindow: userRow?.request_count ?? 0,
  };
}

export function recordTokenUsage(
  db: WorkspaceDb,
  ctx: CallerContext,
  inputTokens: number,
  outputTokens: number,
): void {
  const bucket = currentDateBucket();
  const now = new Date().toISOString();
  db.db
    .prepare(
      `INSERT INTO tenant_quotas (tenant_id, user_id, window_key, request_count, input_tokens, output_tokens, updated_at)
       VALUES (?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT(tenant_id, user_id, window_key) DO UPDATE SET
         request_count = request_count + 1,
         input_tokens = input_tokens + excluded.input_tokens,
         output_tokens = output_tokens + excluded.output_tokens,
         updated_at = excluded.updated_at`,
    )
    .run(ctx.tenantId, ctx.userId, bucket, Math.max(0, inputTokens), Math.max(0, outputTokens), now);
}

/**
 * OWASP LLM01:2025 — Wraps untrusted external tool outputs, RAG snippets, or SKILL.md bodies
 * in explicit XML-like data boundaries and neutralizes embedded role/system tag spoofing.
 */
export function wrapUntrustedData(label: string, content: string): string {
  const sanitized = content
    .replace(/<\/?(?:system|developer|assistant|instructions?|untrusted_data)[^>]*>/gi, '[redacted-tag]')
    .trim();
  const safeLabel = label.replace(/[^A-Za-z0-9_.:-]/g, '_');
  return `<untrusted_data source="${safeLabel}">\n${sanitized}\n</untrusted_data>`;
}

/**
 * OWASP LLM05:2025 — Strict JSON Schema validation for LLM-generated tool arguments.
 */
export function validateArgsAgainstJsonSchema(
  args: Record<string, unknown>,
  schema: Record<string, unknown> | undefined,
): { valid: boolean; errors: string[]; sanitized: Record<string, unknown> } {
  if (!schema || typeof schema !== 'object') {
    return { valid: true, errors: [], sanitized: { ...args } };
  }

  const errors: string[] = [];
  const props =
    schema.properties && typeof schema.properties === 'object'
      ? (schema.properties as Record<string, Record<string, unknown>>)
      : {};
  const required = Array.isArray(schema.required)
    ? schema.required.filter((r): r is string => typeof r === 'string')
    : [];

  for (const reqKey of required) {
    if (args[reqKey] === undefined || args[reqKey] === null || args[reqKey] === '') {
      errors.push(`Missing required parameter "${reqKey}".`);
    }
  }

  const sanitized: Record<string, unknown> = {};
  const allowAdditional = schema.additionalProperties !== false;

  for (const [key, value] of Object.entries(args)) {
    const propSchema = props[key];
    if (!propSchema) {
      if (allowAdditional) {
        sanitized[key] = value;
      } else {
        errors.push(`Unexpected parameter "${key}" is not allowed by schema.`);
      }
      continue;
    }

    const expectedType = typeof propSchema.type === 'string' ? propSchema.type : undefined;
    if (expectedType === 'string') {
      if (typeof value !== 'string') {
        errors.push(`Parameter "${key}" must be a string.`);
        continue;
      }
      if (Array.isArray(propSchema.enum) && !propSchema.enum.includes(value)) {
        errors.push(`Parameter "${key}" must be one of: ${propSchema.enum.join(', ')}.`);
        continue;
      }
      sanitized[key] = value;
    } else if (expectedType === 'number' || expectedType === 'integer') {
      const num = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(num) || (expectedType === 'integer' && !Number.isInteger(num))) {
        errors.push(`Parameter "${key}" must be a valid ${expectedType}.`);
        continue;
      }
      if (typeof propSchema.minimum === 'number' && num < propSchema.minimum) {
        errors.push(`Parameter "${key}" must be >= ${propSchema.minimum}.`);
        continue;
      }
      if (typeof propSchema.maximum === 'number' && num > propSchema.maximum) {
        errors.push(`Parameter "${key}" must be <= ${propSchema.maximum}.`);
        continue;
      }
      sanitized[key] = num;
    } else if (expectedType === 'boolean') {
      if (typeof value !== 'boolean') {
        errors.push(`Parameter "${key}" must be a boolean.`);
        continue;
      }
      sanitized[key] = value;
    } else if (expectedType === 'array') {
      if (!Array.isArray(value)) {
        errors.push(`Parameter "${key}" must be an array.`);
        continue;
      }
      sanitized[key] = value;
    } else if (expectedType === 'object') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        errors.push(`Parameter "${key}" must be an object.`);
        continue;
      }
      sanitized[key] = value;
    } else {
      sanitized[key] = value;
    }
  }

  return { valid: errors.length === 0, errors, sanitized };
}

/**
 * Redacts sensitive keys & computes a deterministic args digest for audit logs (Anti-Bloat Rule 1).
 */
export function redactToolArgs(args: Record<string, unknown>): string {
  const redacted: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    const lower = k.toLowerCase();
    if (
      lower.includes('password') ||
      lower.includes('secret') ||
      lower.includes('token') ||
      lower.includes('api_key') ||
      lower.includes('apikey') ||
      lower === 'authorization'
    ) {
      redacted[k] = '[REDACTED]';
    } else if (typeof v === 'string' && v.length > 160) {
      redacted[k] = `${v.slice(0, 120)}...[+${v.length - 120} chars]`;
    } else {
      redacted[k] = v;
    }
  }
  const serialized = JSON.stringify(redacted);
  const hash = createHash('sha256').update(JSON.stringify(args)).digest('hex').slice(0, 12);
  return `${serialized.slice(0, 420)} (sha256:${hash})`;
}

/**
 * Guards outbound URLs against unsafe schemes or link-local cloud metadata SSRF targets.
 */
export function assertSafeOutboundHttpUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are permitted.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === '169.254.169.254' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.internal')
  ) {
    throw new Error(`Outbound requests to metadata/internal host "${host}" are blocked.`);
  }
  return parsed;
}
