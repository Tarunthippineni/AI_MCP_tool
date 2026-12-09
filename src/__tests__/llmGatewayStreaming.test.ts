// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAppContext, createRequestHandler } from '../../server/index.js';
import { executeProviderChat, expandedOutputBudget, isMaxTokensFinish } from '../../server/aiProviders.js';
import {
  LlmGateway,
  RateLimitError,
  RequestAbortedError,
  splitGoogleBaseUrl,
  type LlmInvokeParams,
  type LlmTurnResult,
} from '../../server/llmGateway.js';
import { parseDurationToMs, parseGoogleRateLimit, parseRetryAfterHeaders } from '../../server/llmErrors.js';
import type { StoredAiProviderRecord } from '../../server/securityVault.js';

const GOOGLE_KEY = 'AQ.Ab8RN6IR-stream-test-key';

function googleParams(overrides: Partial<LlmInvokeParams> = {}): LlmInvokeParams {
  return {
    providerType: 'google',
    providerLabel: 'Google AI',
    apiKey: GOOGLE_KEY,
    baseUrl: '',
    model: 'gemini-2.5-flash',
    messages: [{ role: 'user', content: 'hello' }],
    ...overrides,
  };
}

function sseResponse(chunks: unknown[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function textChunk(text: string, finishReason?: string) {
  return {
    candidates: [{ content: { role: 'model', parts: [{ text }] }, ...(finishReason ? { finishReason } : {}) }],
    usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 },
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

const GOOGLE_429_BODY = {
  error: {
    code: 429,
    status: 'RESOURCE_EXHAUSTED',
    message: 'You exceeded your current quota. Please retry in 37.2s.',
    details: [
      {
        '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
        violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }],
      },
      { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '37s' },
    ],
  },
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Phase 2A: Google @google/genai streaming, fallback and abort', () => {
  it('streams token-by-token through generateContentStream and onTokenDelta', async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      urls.push(String(url));
      if (String(url).includes(':streamGenerateContent')) {
        return sseResponse([textChunk('Hel'), textChunk('lo '), textChunk('world', 'STOP')]);
      }
      return new Response('unexpected', { status: 500 });
    });

    const deltas: string[] = [];
    const out = await new LlmGateway().invokeTurn(googleParams({ onTokenDelta: (d) => deltas.push(d) }));
    expect(deltas).toEqual(['Hel', 'lo ', 'world']);
    expect(out.text).toBe('Hello world');
    expect(out.finishReason).toBe('STOP');
    expect(urls[0]).toContain('/v1beta/models/gemini-2.5-flash:streamGenerateContent');
    expect(urls[0]).not.toContain('/v1beta/v1beta/');
  });

  it('falls back to a single non-streaming call when the stream breaks before any text', async () => {
    let nonStreamCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes(':streamGenerateContent')) throw new TypeError('fetch failed');
      if (u.includes(':generateContent')) {
        nonStreamCalls += 1;
        return jsonResponse(textChunk('Recovered answer', 'STOP'));
      }
      return new Response('unexpected', { status: 500 });
    });

    const deltas: string[] = [];
    const out = await new LlmGateway().invokeTurn(googleParams({ onTokenDelta: (d) => deltas.push(d) }));
    expect(nonStreamCalls).toBe(1);
    expect(out.text).toBe('Recovered answer');
    expect(deltas).toEqual(['Recovered answer']);
  });

  it('does not fall back (or double-bill) on a 429 and raises a typed RateLimitError', async () => {
    let nonStreamCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes(':streamGenerateContent')) return jsonResponse(GOOGLE_429_BODY, 429);
      if (u.includes(':generateContent')) nonStreamCalls += 1;
      return jsonResponse(textChunk('should not be used'));
    });

    const err = await new LlmGateway()
      .invokeTurn(googleParams({ onTokenDelta: () => undefined }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    const rl = err as RateLimitError;
    expect(rl.statusCode).toBe(429);
    expect(rl.scope).toBe('day');
    expect(rl.retryAfterMs).toBe(37_000);
    expect(rl.retryAfterSeconds).toBe(37);
    expect(rl.message).toMatch(/daily quota/i);
    expect(nonStreamCalls).toBe(0);
  });

  it('rejects with RequestAbortedError when the caller aborts', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const controller = new AbortController();
    controller.abort();
    await expect(
      new LlmGateway().invokeTurn(googleParams({ signal: controller.signal, onTokenDelta: () => undefined })),
    ).rejects.toBeInstanceOf(RequestAbortedError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('aborts an in-flight OpenAI-compatible request', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
    );
    const controller = new AbortController();
    const pending = new LlmGateway().invokeTurn({
      providerType: 'openai',
      providerLabel: 'OpenAI',
      apiKey: 'sk-test',
      baseUrl: '',
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'hi' }],
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 5);
    await expect(pending).rejects.toBeInstanceOf(RequestAbortedError);
  });

  it('splits stored Google base URLs into SDK host + apiVersion', () => {
    expect(splitGoogleBaseUrl('https://generativelanguage.googleapis.com/v1beta')).toEqual({
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiVersion: 'v1beta',
    });
    expect(splitGoogleBaseUrl('https://proxy.example.test/google/v1/')).toEqual({
      baseUrl: 'https://proxy.example.test/google',
      apiVersion: 'v1',
    });
    expect(splitGoogleBaseUrl('https://proxy.example.test')).toEqual({ baseUrl: 'https://proxy.example.test' });
  });
});

describe('Phase 2A: RateLimitError parsing across providers', () => {
  it('parses durations, Retry-After headers and Google RetryInfo / QuotaFailure', () => {
    expect(parseDurationToMs('37s')).toBe(37_000);
    expect(parseDurationToMs('1.5s')).toBe(1_500);
    expect(parseDurationToMs('500ms')).toBe(500);
    expect(parseDurationToMs('2m')).toBe(120_000);
    expect(parseDurationToMs('soon')).toBeUndefined();

    const now = Date.parse('2026-12-04T08:00:00Z');
    expect(parseRetryAfterHeaders(new Headers({ 'retry-after': '20' }), now)).toBe(20_000);
    expect(parseRetryAfterHeaders(new Headers({ 'retry-after-ms': '1500' }), now)).toBe(1_500);
    expect(parseRetryAfterHeaders(new Headers({ 'retry-after': 'Fri, 04 Dec 2026 08:01:00 GMT' }), now)).toBe(60_000);
    expect(parseRetryAfterHeaders(new Headers({}), now)).toBeUndefined();

    const g = parseGoogleRateLimit(JSON.stringify(GOOGLE_429_BODY));
    expect(g.scope).toBe('day');
    expect(g.retryAfterMs).toBe(37_000);

    const perMinute = parseGoogleRateLimit({
      error: {
        message: 'Quota exceeded. Please retry in 12s.',
        details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel' }] }],
      },
    });
    expect(perMinute.scope).toBe('minute');
    expect(perMinute.retryAfterMs).toBe(12_000);
  });

  it('maps OpenAI-compatible 429s (Retry-After + RPM text) to RateLimitError', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(
        { error: { message: 'Rate limit reached for gpt-4o-mini on requests per min (RPM): Limit 3, Used 3.' } },
        429,
        { 'retry-after': '20' },
      ),
    );
    const err = await new LlmGateway()
      .invokeTurn({
        providerType: 'groq',
        providerLabel: 'Groq',
        apiKey: 'gsk_test',
        baseUrl: '',
        model: 'llama-3.3-70b',
        messages: [{ role: 'user', content: 'hi' }],
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).scope).toBe('minute');
    expect((err as RateLimitError).retryAfterMs).toBe(20_000);
    expect((err as RateLimitError).message).toContain('Groq');
  });

  it('maps Anthropic 429s to a per-minute RateLimitError', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ type: 'error', error: { type: 'rate_limit_error', message: 'Number of request tokens has exceeded your rate limit.' } }, 429, {
        'retry-after': '15',
      }),
    );
    const err = await new LlmGateway()
      .invokeTurn({
        providerType: 'anthropic',
        providerLabel: 'Anthropic',
        apiKey: 'sk-ant-test',
        baseUrl: '',
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'hi' }],
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).scope).toBe('minute');
    expect((err as RateLimitError).retryAfterSeconds).toBe(15);
  });
});

describe('Phase 2A: MAX_TOKENS retry and abort in executeProviderChat', () => {
  const provider: StoredAiProviderRecord = {
    id: 'p1',
    label: 'Fake',
    provider: 'custom',
    apiKey: '',
    activeModel: 'fake-model',
    availableModels: ['fake-model'],
    enabled: true,
    connected: true,
  };

  function fakeGateway(turns: Array<Partial<LlmTurnResult>>, seen: LlmInvokeParams[]): LlmGateway {
    let i = 0;
    return {
      invokeTurn: async (params: LlmInvokeParams): Promise<LlmTurnResult> => {
        seen.push(params);
        const t = turns[Math.min(i, turns.length - 1)]!;
        i += 1;
        if (t.text) params.onTokenDelta?.(t.text);
        return { text: t.text ?? '', toolCalls: t.toolCalls ?? [], usage: { inputTokens: 1, outputTokens: 1 }, finishReason: t.finishReason ?? 'STOP' };
      },
    } as unknown as LlmGateway;
  }

  const noTools = async () => ({ resultsByCallId: [], executions: [] });

  it('normalizes finish reasons and expands the budget within caps', () => {
    expect(isMaxTokensFinish('MAX_TOKENS')).toBe(true);
    expect(isMaxTokensFinish('length')).toBe(true);
    expect(isMaxTokensFinish('max_tokens')).toBe(true);
    expect(isMaxTokensFinish('STOP')).toBe(false);
    expect(expandedOutputBudget(1536)).toBe(3072);
    expect(expandedOutputBudget(4096)).toBe(8192);
    expect(expandedOutputBudget(16000)).toBe(16000);
  });

  it('retries once with a larger budget when the first turn hits MAX_TOKENS with no text', async () => {
    const seen: LlmInvokeParams[] = [];
    const out = await executeProviderChat({
      gateway: fakeGateway([{ text: '', finishReason: 'MAX_TOKENS' }, { text: 'Complete answer', finishReason: 'STOP' }], seen),
      provider,
      message: 'explain',
      systemInstruction: '',
      tools: [],
      runToolsInParallel: noTools,
    });
    expect(seen).toHaveLength(2);
    expect(seen[0]!.maxTokens).toBe(1536);
    expect(seen[1]!.maxTokens).toBe(3072);
    expect(out.text).toBe('Complete answer');
    expect(out.finishReason).toBe('STOP');
  });

  it('asks the client to reset streamed partial text before the retry', async () => {
    const seen: LlmInvokeParams[] = [];
    const deltas: string[] = [];
    let resets = 0;
    const out = await executeProviderChat({
      gateway: fakeGateway([{ text: 'Partial', finishReason: 'length' }, { text: 'Full answer', finishReason: 'stop' }], seen),
      provider,
      message: 'explain',
      systemInstruction: '',
      tools: [],
      onTokenDelta: (d) => deltas.push(d),
      onStreamReset: () => {
        resets += 1;
        deltas.length = 0;
      },
      runToolsInParallel: noTools,
    });
    expect(resets).toBe(1);
    expect(deltas.join('')).toBe('Full answer');
    expect(out.text).toBe('Full answer');
  });

  it('returns a clear error (not an empty answer) when the retry is still cut off with no text', async () => {
    const seen: LlmInvokeParams[] = [];
    await expect(
      executeProviderChat({
        gateway: fakeGateway([{ text: '', finishReason: 'MAX_TOKENS' }], seen),
        provider,
        message: 'explain',
        systemInstruction: '',
        tools: [],
        runToolsInParallel: noTools,
      }),
    ).rejects.toThrow(/output budget/);
    expect(seen).toHaveLength(2);
  });

  it('labels an answer that is still cut off at the cap instead of returning it silently', async () => {
    const seen: LlmInvokeParams[] = [];
    const out = await executeProviderChat({
      gateway: fakeGateway([{ text: 'Long text', finishReason: 'MAX_TOKENS' }], seen),
      provider,
      message: 'explain',
      systemInstruction: '',
      tools: [],
      maxTokens: 16000,
      runToolsInParallel: noTools,
    });
    expect(seen).toHaveLength(1);
    expect(out.text).toContain('Long text');
    expect(out.text).toContain('16000-token output limit');
  });

  it('stops the run when the signal is already aborted', async () => {
    const seen: LlmInvokeParams[] = [];
    const controller = new AbortController();
    controller.abort();
    await expect(
      executeProviderChat({
        gateway: fakeGateway([{ text: 'x' }], seen),
        provider,
        message: 'hi',
        systemInstruction: '',
        tools: [],
        signal: controller.signal,
        runToolsInParallel: noTools,
      }),
    ).rejects.toBeInstanceOf(RequestAbortedError);
    expect(seen).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
// End-to-end through the HTTP handler: SSE `token` events and typed 429 responses.
// ---------------------------------------------------------------------------------------------

async function invoke(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  opts: { method: string; url: string; body?: unknown; headers?: Record<string, string> },
) {
  const bodyStr = opts.body !== undefined ? JSON.stringify(opts.body) : '';
  const req = Readable.from(bodyStr ? [Buffer.from(bodyStr)] : []) as IncomingMessage;
  req.method = opts.method;
  req.url = opts.url;
  req.headers = { ...(bodyStr ? { 'content-type': 'application/json' } : {}), ...(opts.headers ?? {}) };
  let status = 200;
  const headers: Record<string, string | string[]> = {};
  const chunks: Buffer[] = [];
  const res = {
    statusCode: 200,
    headersSent: false,
    setHeader(name: string, val: string | string[]) {
      headers[name.toLowerCase()] = val;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    writeHead(code: number, h?: Record<string, string | string[]>) {
      status = code;
      res.statusCode = code;
      res.headersSent = true;
      for (const [k, v] of Object.entries(h ?? {})) headers[k.toLowerCase()] = v;
      return res;
    },
    write(chunk: Buffer | string) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      return true;
    },
    end(chunk?: Buffer | string) {
      if (chunk) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      return res;
    },
  };
  await handler(req, res as unknown as ServerResponse);
  const raw = Buffer.concat(chunks).toString('utf8');
  let json: Record<string, unknown> = {};
  try {
    json = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    json = {};
  }
  return { status, raw, json };
}

describe('Phase 2A: /api/chat/stream SSE token events and /api/chat 429 mapping', () => {
  const dirs: string[] = [];
  const dbs: Array<{ close: () => void }> = [];
  afterEach(() => {
    while (dbs.length > 0) dbs.pop()!.close();
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  async function setup(streamHandler: () => Response) {
    const dir = mkdtempSync(join(tmpdir(), 'ai-chat-stream-test-'));
    dirs.push(dir);
    const ctx = createAppContext(dir);
    dbs.push(ctx.db);
    const handler = createRequestHandler(ctx);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const u = String(url);
      if (u.endsWith('/v1beta/models')) {
        return jsonResponse({ models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] }] });
      }
      if (u.includes(':streamGenerateContent') || u.includes(':generateContent')) return streamHandler();
      return new Response('Not found', { status: 404 });
    });

    const login = await invoke(handler, { method: 'POST', url: '/api/auth/login', body: { identifier: 'admin', password: 'admin1234' } });
    const auth = { authorization: `Bearer ${String(login.json.sessionToken)}` };
    const prov = await invoke(handler, {
      method: 'POST',
      url: '/api/providers/detect-validate',
      headers: auth,
      body: { apiKey: GOOGLE_KEY, setActive: true },
    });
    expect(prov.status).toBe(200);
    return { handler, auth };
  }

  it('emits one SSE `token` event per streamed chunk, then `done`', async () => {
    const { handler, auth } = await setup(() => sseResponse([textChunk('Good '), textChunk('morning', 'STOP')]));
    const res = await invoke(handler, { method: 'POST', url: '/api/chat/stream', headers: auth, body: { message: 'hi', threadId: 't-stream' } });
    const tokenEvents = res.raw.split('\n\n').filter((b) => b.startsWith('event: token'));
    expect(tokenEvents).toHaveLength(2);
    expect(tokenEvents[0]).toContain('"delta":"Good "');
    expect(tokenEvents[1]).toContain('"delta":"morning"');
    expect(res.raw).toContain('event: done');
    expect(res.raw).toContain('Good morning');
  });

  it('returns HTTP 429 with code, scope and retryAfterSeconds from /api/chat', async () => {
    const { handler, auth } = await setup(() => jsonResponse(GOOGLE_429_BODY, 429));
    const res = await invoke(handler, { method: 'POST', url: '/api/chat', headers: auth, body: { message: 'hi', threadId: 't-429' } });
    expect(res.status).toBe(429);
    expect(res.json.code).toBe('rate_limited');
    expect(res.json.scope).toBe('day');
    expect(res.json.retryAfterSeconds).toBe(37);
    expect(String(res.json.error)).toMatch(/daily quota/i);
    expect(res.json.fallbackNotice).toBeUndefined();
  });

  it('sends an SSE `error` event with the typed rate-limit payload', async () => {
    const { handler, auth } = await setup(() => jsonResponse(GOOGLE_429_BODY, 429));
    const res = await invoke(handler, { method: 'POST', url: '/api/chat/stream', headers: auth, body: { message: 'hi', threadId: 't-429s' } });
    const errBlock = res.raw.split('\n\n').find((b) => b.startsWith('event: error'));
    expect(errBlock).toBeDefined();
    expect(errBlock).toContain('"code":"rate_limited"');
    expect(errBlock).toContain('"retryAfterSeconds":37');
    expect(res.raw).not.toContain('event: token');
  });
});
