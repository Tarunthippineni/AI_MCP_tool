// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LlmGateway,
  ProviderTransientError,
  RequestAbortedError,
  type LlmInvokeParams,
} from '../../server/llmGateway.js';
import { classifyTransientFailure, computeBackoffMs, sleepWithAbort } from '../../server/llmErrors.js';

function googleParams(overrides: Partial<LlmInvokeParams> = {}): LlmInvokeParams {
  return {
    providerType: 'google',
    providerLabel: 'Google AI',
    apiKey: 'AQ.Ab8RN6IR-retry-test-key',
    baseUrl: '',
    model: 'gemini-3.1-flash-lite',
    messages: [{ role: 'user', content: 'List active SAP enterprise projects' }],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const HIGH_DEMAND = {
  error: {
    code: 503,
    status: 'UNAVAILABLE',
    message: 'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.',
  },
};
const DEADLINE = { error: { code: 504, status: 'DEADLINE_EXCEEDED', message: 'Deadline expired before operation could complete.' } };
const OK = {
  candidates: [{ content: { role: 'model', parts: [{ text: 'Here are the projects.' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4 },
};

afterEach(() => vi.restoreAllMocks());

describe('transient provider failure helpers', () => {
  it('classifies 503 / 504 / 5xx and Google status text', () => {
    expect(classifyTransientFailure(503, '')).toBe('overloaded');
    expect(classifyTransientFailure(undefined, 'This model is currently experiencing high demand')).toBe('overloaded');
    expect(classifyTransientFailure(504, '')).toBe('timeout');
    expect(classifyTransientFailure(undefined, 'Deadline expired before operation could complete.')).toBe('timeout');
    expect(classifyTransientFailure(500, 'INTERNAL')).toBe('server');
    expect(classifyTransientFailure(400, 'bad request')).toBeUndefined();
    expect(classifyTransientFailure(401, 'API key not valid')).toBeUndefined();
  });

  it('backs off exponentially, capped, with bounded jitter', () => {
    const mid = () => 0.5; // zero jitter
    expect(computeBackoffMs(1, { baseMs: 1000, random: mid })).toBe(1000);
    expect(computeBackoffMs(2, { baseMs: 1000, random: mid })).toBe(2000);
    expect(computeBackoffMs(3, { baseMs: 1000, random: mid })).toBe(4000);
    expect(computeBackoffMs(10, { baseMs: 1000, maxMs: 5000, random: mid })).toBe(5000);
    expect(computeBackoffMs(2, { baseMs: 1000, random: () => 0 })).toBeGreaterThanOrEqual(1400);
    expect(computeBackoffMs(2, { baseMs: 1000, random: () => 1 })).toBeLessThanOrEqual(2600);
  });

  it('sleepWithAbort rejects immediately when the signal aborts', async () => {
    const ac = new AbortController();
    const p = sleepWithAbort(60_000, ac.signal);
    ac.abort();
    await expect(p).rejects.toBeInstanceOf(RequestAbortedError);
  });
});

describe('Google adapter: automatic retry on 503 / 504', () => {
  it('recovers from two 503 "high demand" responses and returns the answer', async () => {
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      return calls < 3 ? jsonResponse(HIGH_DEMAND, 503) : jsonResponse(OK);
    });
    const out = await new LlmGateway().invokeTurn(googleParams());
    expect(out.text).toBe('Here are the projects.');
    expect(calls).toBe(3);
  }, 20_000);

  it('retries a 504 DEADLINE_EXCEEDED once and succeeds', async () => {
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      return calls === 1 ? jsonResponse(DEADLINE, 504) : jsonResponse(OK);
    });
    const out = await new LlmGateway().invokeTurn(googleParams());
    expect(out.text).toContain('projects');
    expect(calls).toBe(2);
  }, 20_000);

  it('gives a friendly typed error after all attempts fail (no raw provider JSON)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse(HIGH_DEMAND, 503));
    const err = await new LlmGateway().invokeTurn(googleParams()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderTransientError);
    const e = err as ProviderTransientError;
    expect(e.code).toBe('provider_overloaded');
    expect(e.statusCode).toBe(503);
    expect(e.message).toMatch(/heavy load/i);
    expect(e.message).not.toContain('{');
  }, 30_000);

  it('does NOT retry auth / bad-request errors', async () => {
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      return jsonResponse({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid.' } }, 400);
    });
    await expect(new LlmGateway().invokeTurn(googleParams())).rejects.toThrow(/API key not valid/);
    expect(calls).toBe(1);
  });

  it('stops waiting when the user cancels during backoff', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse(HIGH_DEMAND, 503));
    const ac = new AbortController();
    const p = new LlmGateway().invokeTurn(googleParams({ signal: ac.signal }));
    setTimeout(() => ac.abort(), 300);
    await expect(p).rejects.toBeInstanceOf(RequestAbortedError);
  }, 10_000);
});
