// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LlmInvokeParams } from '../../server/llmGateway.js';

function googleParams(overrides: Partial<LlmInvokeParams> = {}): LlmInvokeParams {
  return {
    providerType: 'google',
    providerLabel: 'Google AI',
    apiKey: 'AQ.Ab8RN6IR-latency-test-key',
    baseUrl: '',
    model: 'gemini-3.1-flash-lite',
    messages: [{ role: 'user', content: 'hello' }],
    ...overrides,
  };
}

function okJson(text: string): Response {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

/** A fetch that never answers until the request is aborted (a stalled model). */
function hangingFetch(init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal;
    const fail = () => reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
    if (signal?.aborted) return fail();
    signal?.addEventListener('abort', fail, { once: true });
  });
}

async function loadGateway(env: Record<string, string> = {}) {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  return import('../../server/llmGateway.js');
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('Gemini thinking settings', () => {
  it('uses the fastest valid thinking setting per model family', async () => {
    const { geminiThinkingConfig } = await loadGateway();
    expect(geminiThinkingConfig('gemini-3.1-flash-lite')).toEqual({ thinkingLevel: 'MINIMAL' });
    expect(geminiThinkingConfig('models/gemini-3.5-flash')).toEqual({ thinkingLevel: 'MINIMAL' });
    expect(geminiThinkingConfig('gemini-3-pro-preview')).toEqual({ thinkingLevel: 'LOW' });
    expect(geminiThinkingConfig('gemini-2.5-flash')).toEqual({ thinkingBudget: 0 });
    expect(geminiThinkingConfig('gemini-2.5-pro')).toEqual({ thinkingBudget: 128 });
    expect(geminiThinkingConfig('gemini-flash-latest')).toEqual({ thinkingLevel: 'MINIMAL' });
    expect(geminiThinkingConfig('gemma-3-27b-it')).toBeUndefined();
  });

  it('honours LLM_THINKING_LEVEL and LLM_THINKING=default', async () => {
    let gw = await loadGateway({ LLM_THINKING_LEVEL: 'low' });
    expect(gw.geminiThinkingConfig('gemini-3.5-flash')).toEqual({ thinkingLevel: 'LOW' });
    gw = await loadGateway({ LLM_THINKING: 'default' });
    expect(gw.geminiThinkingConfig('gemini-3.5-flash')).toBeUndefined();
  });

  it('sends the thinking setting, and retries once without it if the model rejects it', async () => {
    const { LlmGateway } = await loadGateway();
    const bodies: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'thinking_level is not supported by this model.' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return okJson('fine');
    });

    const out = await new LlmGateway().invokeTurn(googleParams());
    expect(out.text).toBe('fine');
    expect(bodies).toHaveLength(2);
    const firstCfg = bodies[0]!.generationConfig as Record<string, unknown>;
    const secondCfg = bodies[1]!.generationConfig as Record<string, unknown>;
    expect(firstCfg.thinkingConfig).toEqual({ thinkingLevel: 'MINIMAL' });
    expect(secondCfg.thinkingConfig).toBeUndefined();
  });
});

describe('first-chunk timeout', () => {
  it('gives up on a stalled stream quickly, without retrying the same model', async () => {
    const { LlmGateway } = await loadGateway({ LLM_FIRST_CHUNK_TIMEOUT_MS: '200', LLM_RETRY_BASE_MS: '100' });
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      calls += 1;
      return hangingFetch(init);
    });

    const started = Date.now();
    const err = await new LlmGateway()
      .invokeTurn(googleParams({ onTokenDelta: () => {} }))
      .then(() => undefined, (e: unknown) => e as { name?: string; kind?: string });
    expect(err?.name).toBe('ProviderTransientError');
    expect(err?.kind).toBe('overloaded');
    expect(calls).toBe(1);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('still treats a real user cancel as an abort', async () => {
    const { LlmGateway } = await loadGateway({ LLM_FIRST_CHUNK_TIMEOUT_MS: '5000' });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => hangingFetch(init));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const err = await new LlmGateway()
      .invokeTurn(googleParams({ onTokenDelta: () => {}, signal: controller.signal }))
      .then(() => undefined, (e: unknown) => e as { name?: string });
    expect(err?.name).toBe('RequestAbortedError');
  });
});
