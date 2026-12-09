/**
 * Typed LLM provider errors shared by every adapter in server/llmGateway.ts.
 *
 * RateLimitError: HTTP 429 from Google (Gemini), OpenAI-compatible providers or Anthropic.
 * Carries the provider's retry hint (Google `RetryInfo.retryDelay`, `Retry-After`,
 * `retry-after-ms`) and whether the exhausted quota is per-minute or per-day, so the UI can say
 * "try again in 37 s" vs "daily quota used up" instead of a vague failure. No model switching.
 */

export type RateLimitScope = 'minute' | 'day' | 'unknown';

export class RateLimitError extends Error {
  readonly statusCode = 429;
  readonly code = 'rate_limited';

  constructor(
    readonly providerLabel: string,
    readonly scope: RateLimitScope,
    readonly retryAfterMs: number | undefined,
    readonly providerMessage: string,
  ) {
    super(buildRateLimitMessage(providerLabel, scope, retryAfterMs));
    this.name = 'RateLimitError';
  }

  get retryAfterSeconds(): number | undefined {
    return this.retryAfterMs === undefined ? undefined : Math.ceil(this.retryAfterMs / 1000);
  }
}

/**
 * Extracts a retry wait duration in milliseconds from a RateLimitError (header-parsed retryAfterMs
 * or error string like "try again in 36s"), defaulting to 60 seconds.
 */
export function extractRetryWaitMs(err: unknown, defaultMs = 60_000): number {
  if (err instanceof RateLimitError && err.retryAfterMs !== undefined && err.retryAfterMs > 0) {
    return err.retryAfterMs;
  }
  const msg =
    err instanceof RateLimitError
      ? `${err.providerMessage} ${err.message}`
      : err instanceof Error
        ? err.message
        : String(err ?? '');
  const match = /(?:try again in|retry in|retry after)\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|seconds?|m|min|minutes?)?/i.exec(
    msg,
  );
  if (match) {
    const val = Number(match[1]);
    if (Number.isFinite(val) && val > 0) {
      const unit = (match[2] ?? 's').toLowerCase();
      if (unit.startsWith('ms')) return Math.ceil(val);
      if (unit.startsWith('m')) return Math.ceil(val * 60_000);
      return Math.ceil(val * 1000);
    }
  }
  return defaultMs;
}

/**
 * Transient provider failure that outlived our automatic retries:
 *  - 'overloaded': HTTP 503 / UNAVAILABLE ("This model is currently experiencing high demand")
 *  - 'timeout'   : HTTP 504 / DEADLINE_EXCEEDED ("Deadline expired before operation could complete")
 *                  or our own client-side request timeout
 *  - 'server'    : any other 5xx (500 INTERNAL, 502, ...)
 * Carries `attempts` so the UI / logs can say "tried 3 times".
 */
export type TransientProviderKind = 'overloaded' | 'timeout' | 'server';

export class ProviderTransientError extends Error {
  readonly code: 'provider_overloaded' | 'provider_timeout' | 'provider_error';

  constructor(
    readonly providerLabel: string,
    readonly kind: TransientProviderKind,
    readonly statusCode: number,
    readonly attempts: number,
    readonly providerMessage: string,
  ) {
    super(buildTransientMessage(providerLabel, kind, attempts));
    this.name = 'ProviderTransientError';
    this.code =
      kind === 'overloaded' ? 'provider_overloaded' : kind === 'timeout' ? 'provider_timeout' : 'provider_error';
  }
}

export function buildTransientMessage(providerLabel: string, kind: TransientProviderKind, attempts: number): string {
  const who = providerLabel || 'The AI provider';
  const tried = attempts > 1 ? ` after ${attempts} attempts` : '';
  if (kind === 'overloaded') {
    return (
      `${who} is under heavy load right now${tried}. This is temporary - please send your message again ` +
      'in a few seconds, or pick another model / API key in Settings -> AI Model APIs.'
    );
  }
  if (kind === 'timeout') {
    return (
      `${who} took too long to answer${tried}. Try a narrower question (for example filter by a status ` +
      'or ask for fewer records), or send it again in a moment.'
    );
  }
  return `${who} had a temporary server problem${tried}. Please try again in a moment.`;
}

/** Classifies an HTTP status / provider status string / message as a retryable transient failure. */
export function classifyTransientFailure(
  status: number | undefined,
  text: string,
): TransientProviderKind | undefined {
  const t = (text || '').toLowerCase();
  if (status === 503 || /\bunavailable\b|high demand|overloaded|try again later/.test(t)) return 'overloaded';
  if (
    status === 504 ||
    status === 408 ||
    /deadline[_ ]exceeded|deadline expired|timed out|timeout|etimedout|econnreset|socket hang up/.test(t)
  ) {
    return 'timeout';
  }
  if (status !== undefined && status >= 500) return 'server';
  return undefined;
}

export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  /** 0..1 fraction of random jitter subtracted/added so parallel chats do not retry in lockstep. */
  jitter?: number;
  random?: () => number;
}

/** Exponential backoff with jitter: attempt 1 -> ~baseMs, 2 -> ~2x, 3 -> ~4x ... capped at maxMs. */
export function computeBackoffMs(attempt: number, opts: BackoffOptions = {}): number {
  const base = opts.baseMs ?? 1500;
  const max = opts.maxMs ?? 12_000;
  const jitter = opts.jitter ?? 0.3;
  const rnd = (opts.random ?? Math.random)();
  const exp = Math.min(max, base * 2 ** Math.max(0, attempt - 1));
  const delta = exp * jitter * (rnd * 2 - 1);
  return Math.max(250, Math.round(exp + delta));
}

/** setTimeout that rejects with RequestAbortedError as soon as `signal` aborts. */
export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new RequestAbortedError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RequestAbortedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Raised when the caller (e.g. a closed browser tab) cancels an in-flight model request. */
export class RequestAbortedError extends Error {
  readonly code = 'aborted';
  constructor(message = 'The request was cancelled.') {
    super(message);
    this.name = 'RequestAbortedError';
  }
}

export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof RequestAbortedError) return true;
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'AbortError';
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new RequestAbortedError();
}

function formatWait(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  if (seconds < 90) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 90) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.ceil(minutes / 60);
  return `${hours} hour${hours === 1 ? '' : 's'}`;
}

export function buildRateLimitMessage(
  providerLabel: string,
  scope: RateLimitScope,
  retryAfterMs: number | undefined,
): string {
  const who = providerLabel || 'The AI provider';
  if (scope === 'day') {
    return (
      `${who} daily quota for this model or API key is used up. Try again ` +
      `${retryAfterMs !== undefined ? `in about ${formatWait(retryAfterMs)}` : 'tomorrow'}, ` +
      'or switch to another model or key in Settings -> AI Model APIs.'
    );
  }
  const wait = retryAfterMs !== undefined ? `in about ${formatWait(retryAfterMs)}` : 'in a moment';
  return (
    `${who} rate limit reached${scope === 'minute' ? ' (requests per minute)' : ''}. ` +
    `Try again ${wait}, or switch to another model or key in Settings -> AI Model APIs.`
  );
}

/** Parses protobuf Duration strings used by Google RetryInfo: "37s", "1.5s", "500ms", "2m". */
export function parseDurationToMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.round(raw * 1000);
  if (typeof raw !== 'string') return undefined;
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i);
  if (!m) return undefined;
  const value = Number(m[1]);
  const unit = (m[2] ?? 's').toLowerCase();
  const factor = unit === 'ms' ? 1 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 1000;
  return Math.round(value * factor);
}

/**
 * HTTP `Retry-After` (delta-seconds or HTTP-date) and OpenAI's `retry-after-ms`.
 * Returns milliseconds, or undefined when absent/unparseable.
 */
export function parseRetryAfterHeaders(
  headers: { get(name: string): string | null } | undefined,
  now = Date.now(),
): number | undefined {
  if (!headers) return undefined;
  const ms = headers.get('retry-after-ms');
  if (ms && /^\d+(\.\d+)?$/.test(ms.trim())) return Math.round(Number(ms));
  const ra = headers.get('retry-after');
  if (!ra) return undefined;
  const trimmed = ra.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}

/** Infers the quota window from provider text, e.g. "requests per day (RPD)" or quotaId names. */
export function inferRateLimitScope(text: string): RateLimitScope {
  const t = text || '';
  if (/per\s*day|perday|\brpd\b|\btpd\b|daily|requests?\s+per\s+24|PerDay/i.test(t)) return 'day';
  if (/per\s*min|perminute|\brpm\b|\btpm\b|per\s+minute|PerMinute/i.test(t)) return 'minute';
  return 'unknown';
}

interface GoogleErrorDetail {
  '@type'?: string;
  retryDelay?: unknown;
  violations?: Array<{ quotaId?: string; quotaMetric?: string }>;
}

/**
 * Parses a Gemini 429 body (the raw JSON string carried by `@google/genai` ApiError.message,
 * or an already-parsed object). Reads google.rpc.RetryInfo.retryDelay and QuotaFailure
 * violations (quotaId like "GenerateRequestsPerDayPerProjectPerModel-FreeTier").
 */
export function parseGoogleRateLimit(raw: unknown): {
  retryAfterMs?: number;
  scope: RateLimitScope;
  message: string;
} {
  let body: unknown = raw;
  if (typeof raw === 'string') {
    const start = raw.indexOf('{');
    try {
      body = JSON.parse(start >= 0 ? raw.slice(start) : raw);
    } catch {
      body = { error: { message: raw } };
    }
  }
  const error = (body as { error?: { message?: string; details?: GoogleErrorDetail[] } })?.error ?? {};
  const details = Array.isArray(error.details) ? error.details : [];
  let retryAfterMs: number | undefined;
  const quotaTexts: string[] = [];
  for (const d of details) {
    const type = String(d?.['@type'] ?? '');
    if (type.endsWith('google.rpc.RetryInfo')) retryAfterMs = parseDurationToMs(d.retryDelay);
    if (type.endsWith('google.rpc.QuotaFailure')) {
      for (const v of d.violations ?? []) quotaTexts.push(`${v.quotaId ?? ''} ${v.quotaMetric ?? ''}`);
    }
  }
  const message = String(error.message ?? (typeof raw === 'string' ? raw : ''));
  if (retryAfterMs === undefined) {
    const m = message.match(/retry in\s+(\d+(?:\.\d+)?)\s*s/i);
    if (m) retryAfterMs = Math.round(Number(m[1]) * 1000);
  }
  const quotaScope = inferRateLimitScope(quotaTexts.join(' '));
  return {
    retryAfterMs,
    scope: quotaScope !== 'unknown' ? quotaScope : inferRateLimitScope(message),
    message,
  };
}
