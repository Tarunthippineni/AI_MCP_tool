import type { AiProviderType } from './securityVault.js';
import { ApiError, FunctionCallingConfigMode, GoogleGenAI, type Content, type GenerateContentConfig, type ThinkingLevel } from '@google/genai';
import {
  ProviderTransientError,
  RateLimitError,
  RequestAbortedError,
  classifyTransientFailure,
  computeBackoffMs,
  inferRateLimitScope,
  isAbortError,
  parseGoogleRateLimit,
  parseRetryAfterHeaders,
  sleepWithAbort,
  throwIfAborted,
} from './llmErrors.js';

export { ProviderTransientError, RateLimitError, RequestAbortedError } from './llmErrors.js';
export type { RateLimitScope } from './llmErrors.js';

export interface ProviderToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface UnifiedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /**
   * Gemini 3+ "thought signature" attached to this function call. It is opaque, of no fixed
   * length, and MUST be replayed unmodified with the call in the same turn.
   */
  thoughtSignature?: string;
  /**
   * Provider extras on OpenAI-compatible tool calls (e.g. Gemini's
   * `extra_content.google.thought_signature`), replayed unmodified.
   */
  extraContent?: Record<string, unknown>;
}

/**
 * Extracts function calls from Gemini response parts, keeping each part's thoughtSignature.
 * A signature that arrives on a part without a functionCall (possible in streaming) is held
 * and attached to the next function call that has none.
 */
function collectGeminiFunctionCalls(
  parts: Array<{ functionCall?: { id?: string; name?: string; args?: Record<string, unknown> }; thoughtSignature?: string }> | undefined,
  startIndex: number,
  signatures: { pending: string | undefined },
): UnifiedToolCall[] {
  const calls: UnifiedToolCall[] = [];
  for (const part of parts ?? []) {
    if (!part.functionCall) {
      if (part.thoughtSignature) signatures.pending = part.thoughtSignature;
      continue;
    }
    const fc = part.functionCall;
    const signature = part.thoughtSignature ?? signatures.pending;
    signatures.pending = undefined;
    calls.push({
      id: fc.id || `gc-${Date.now().toString(36)}-${startIndex + calls.length}`,
      name: fc.name ?? '',
      arguments: fc.args ?? {},
      ...(signature ? { thoughtSignature: signature } : {}),
    });
  }
  return calls;
}

export interface UnifiedLlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  toolCalls?: UnifiedToolCall[];
  toolCallId?: string;
  toolName?: string;
}

export interface LlmTurnResult {
  text: string;
  toolCalls: UnifiedToolCall[];
  usage: {
    inputTokens: number;
    outputTokens: number;
  };
  finishReason: string;
}

export interface LlmInvokeParams {
  providerType: AiProviderType;
  providerLabel: string;
  apiKey: string;
  baseUrl: string;
  model: string;
  systemInstruction?: string;
  messages: UnifiedLlmMessage[];
  tools?: ProviderToolDeclaration[];
  maxTokens?: number;
  timeoutMs?: number;
  /** Sampling temperature. Callers pick a lower value when tools are attached (factual mode)
   *  and a higher value for plain chat; adapters that don't support it may ignore it. */
  temperature?: number;
  onTokenDelta?: (delta: string) => void;
  /** Cancels the in-flight provider request (e.g. the browser closed the SSE stream). */
  signal?: AbortSignal;
  /** Total tries for 503/504/5xx (default LLM_MAX_ATTEMPTS). Background jobs pass 1. */
  maxAttempts?: number;
  /**
   * 'none' = the tools stay declared (so providers such as OpenRouter can still validate earlier
   * tool calls in the history) but the model may NOT call them and must answer in text.
   * Used for the final "write the answer" turn. Default 'auto'.
   */
  toolChoice?: 'auto' | 'none';
}

export interface ToolExecutionSummary {
  id: string;
  callId: string;
  source: 'mcp' | 'data-api' | 'mediator-rag' | 'skill' | 'analytics';
  providerName: string;
  toolName: string;
  arguments: Record<string, unknown>;
  status: 'success' | 'error' | 'hitl_pending' | 'rejected' | 'fallback_rag';
  httpStatus?: number;
  durationMs: number;
  summary: string;
  freshnessNotice?: string;
  /** Records returned by the tool, for plain-language chat rows ("12 records"). */
  recordCount?: number;
}

export interface ToolExecutionBatch {
  resultsByCallId: Array<{ callId: string; name: string; serialized: string }>;
  executions: ToolExecutionSummary[];
  hitlPendingCalls?: UnifiedToolCall[];
}

export interface LlmProviderAdapter {
  listModels(apiKey: string, baseUrl: string, timeoutMs?: number): Promise<string[]>;
  invokeTurn(params: LlmInvokeParams): Promise<LlmTurnResult>;
}

const DEFAULT_MODELS_TIMEOUT_MS = 15_000;
function envMs(name: string, fallback: number, min: number, max: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min ? Math.min(max, Math.floor(n)) : fallback;
}
/** Per-request Gemini/OpenAI/Anthropic deadline. Tool-heavy turns (API/MCP) need more than 45 s. */
const DEFAULT_CHAT_TIMEOUT_MS = envMs('LLM_CHAT_TIMEOUT_MS', 45_000, 10_000, 300_000);
/**
 * Max wait for the FIRST streamed chunk (text or function call). A healthy Gemini model answers in
 * a few seconds; a stalled/overloaded one can hang until the full request timeout. When this fires
 * the model is treated as overloaded straight away so the caller fails over to another model
 * instead of retrying the same stalled one. 0 disables the guard.
 */
const LLM_FIRST_CHUNK_TIMEOUT_MS = envMs('LLM_FIRST_CHUNK_TIMEOUT_MS', 15_000, 0, 120_000);

/** Thrown when a stream produced no chunk within LLM_FIRST_CHUNK_TIMEOUT_MS. */
export class FirstChunkTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`No response from the model within ${Math.round(timeoutMs / 1000)} seconds.`);
    this.name = 'FirstChunkTimeoutError';
  }
}

/**
 * Low-latency thinking settings for Gemini models. Tool-routing and grounded answers do not need
 * deep reasoning, and the default dynamic thinking adds seconds per turn and eats the output budget.
 * Override with LLM_THINKING_LEVEL=minimal|low|medium|high, or LLM_THINKING=default to send nothing.
 */
export function geminiThinkingConfig(model: string): GenerateContentConfig['thinkingConfig'] | undefined {
  const mode = (process.env.LLM_THINKING ?? '').trim().toLowerCase();
  if (mode === 'default' || mode === 'off') return undefined;
  const id = model.replace(/^models\//, '').toLowerCase();
  const isPro = /pro/.test(id);
  if (/^gemini-2\.5-/.test(id)) {
    // 2.5 Flash / Flash-Lite can switch thinking off; 2.5 Pro needs at least 128 tokens.
    return { thinkingBudget: isPro ? 128 : 0 };
  }
  const m = /^gemini-(\d+)/.exec(id);
  const major = m ? Number(m[1]) : NaN;
  if (!(major >= 3) && !/^gemini-(flash|pro|flash-lite)-latest$/.test(id)) return undefined;
  const wanted = (process.env.LLM_THINKING_LEVEL ?? '').trim().toUpperCase();
  const allowed = ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH'];
  // Pro models do not accept MINIMAL; use LOW there.
  const level = allowed.includes(wanted) ? wanted : isPro ? 'LOW' : 'MINIMAL';
  return { thinkingLevel: (isPro && level === 'MINIMAL' ? 'LOW' : level) as ThinkingLevel };
}
/** Total tries per model turn for 503/504/5xx (1 = never retry). */
const LLM_MAX_ATTEMPTS = envMs('LLM_MAX_ATTEMPTS', 3, 1, 6);
const LLM_RETRY_BASE_MS = envMs('LLM_RETRY_BASE_MS', 1_500, 100, 30_000);

export const DEFAULT_MAX_OUTPUT_TOKENS = 1536;
export const MIN_OUTPUT_TOKENS = 128;

/** OpenAI reasoning models (o-series, gpt-5 family) reject a non-default `temperature`. */
export function modelSupportsTemperature(model: string): boolean {
  return !/(^|\/)(o\d|gpt-5)/i.test(model.trim());
}

/** True when a provider rejected the request because of the sampling parameter itself. */
function isTemperatureRejection(status: number, message: string | undefined): boolean {
  return status === 400 && /temperature/i.test(message ?? '');
}
/**
 * Hard ceiling on a single model turn's output budget, whatever a caller or env var requests.
 * 16000 gives genuinely difficult, multi-section SAP analyses (long tables, several domains
 * compared at once) real room, while staying well inside what every connected provider here
 * (Groq, OpenRouter, Google, Anthropic, OpenAI) accepts for one completion.
 */
export const MAX_OUTPUT_TOKENS_CAP = 16000;

/** @deprecated Gemini 2.5 is retired for new keys; kept only so old imports still compile. */
export const GEMINI_25_MODELS = [] as const;

export function clampMaxOutputTokens(
  requested?: number,
  defaultVal = DEFAULT_MAX_OUTPUT_TOKENS,
): number {
  const envCap = Number(process.env.MAX_OUTPUT_TOKENS);
  const envDefault =
    Number.isFinite(envCap) && envCap >= MIN_OUTPUT_TOKENS
      ? Math.min(MAX_OUTPUT_TOKENS_CAP, Math.floor(envCap))
      : defaultVal;
  const raw =
    typeof requested === 'number' && Number.isFinite(requested)
      ? Math.floor(requested)
      : envDefault;
  return Math.min(MAX_OUTPUT_TOKENS_CAP, Math.max(MIN_OUTPUT_TOKENS, raw));
}

export function isGoogleModelAvailabilityError(status: number, message: string): boolean {
  const lower = message.toLowerCase();
  return (
    status === 404 ||
    lower.includes('no longer available to new users') ||
    lower.includes('not available to new users') ||
    lower.includes('model is no longer available') ||
    lower.includes('is not found for api version') ||
    (lower.includes('models/') && lower.includes('not found')) ||
    lower.includes('not enabled for') ||
    lower.includes('multiturn chat is not enabled') ||
    lower.includes('not supported for generatecontent')
  );
}

export class ModelAvailabilityError extends Error {
  constructor(
    readonly statusCode: number,
    readonly modelId: string,
    message: string,
    /** Set once the unavailable model was retired: the provider + model the next request uses. */
    readonly replacement?: { providerId: string; providerLabel: string; model: string | null },
  ) {
    super(message);
    this.name = 'ModelAvailabilityError';
  }
}

export const DEFAULT_BASE_URLS: Record<AiProviderType, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta',
  groq: 'https://api.groq.com/openai/v1',
  mistral: 'https://api.mistral.ai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  ollama: 'http://localhost:11434/v1',
  custom: '',
};

export const PROVIDER_DISPLAY_NAMES: Record<AiProviderType, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google AI',
  groq: 'Groq',
  mistral: 'Mistral',
  openrouter: 'OpenRouter',
  ollama: 'Ollama',
  custom: 'Custom OpenAI-Compatible',
};

const NON_CHAT_MODEL_RE =
  /(?:-tts\b|\btts-|\bwhisper|dall-e|gpt-image|chatgpt-image|imagen|veo-|lyria|native-audio|audio-preview|-realtime\b|embedding|moderation|^aqa$|robotics|computer-use|image-generation|\bsora\b|-image(?:-preview)?\b|transcribe|diarize|search-api)/i;

/**
 * Filters out Text-to-Speech, image/video generation, embedding, moderation, and non-chat models
 * so model dropdowns and automatic defaults never pick a model that rejects multiturn chat/tools.
 */
export function isChatCapableModelId(providerType: AiProviderType, rawModelId: string): boolean {
  const id = rawModelId.replace(/^models\//, '').trim();
  if (!id) return false;
  if (NON_CHAT_MODEL_RE.test(id)) return false;
  if (providerType === 'google' && (/^gemma-/i.test(id) || /nano-banana/i.test(id) || /learnlm/i.test(id))) {
    return false;
  }
  if (providerType === 'openai' && (/^babbage|^davinci|^ft:|^o1-mini|^codex-mini/i.test(id))) {
    return false;
  }
  return true;
}

/**
 * Google model IDs that are retired / no longer served to new keys. They are dropped from the
 * model list (when anything else is left) and auto-repaired away from any saved selection, so a
 * stale ID such as "gemini-3.1-flash-lite" or a "models/gemini-2.5-flash" mapping can never be
 * the default again. Extend with GOOGLE_DEPRECATED_MODELS=id1,id2 without a code change.
 */
const GOOGLE_DEPRECATED_MODEL_RE =
  /^(?:gemini-1\.|gemini-2\.0-|gemini-2\.5-|gemini-3\.1-flash-lite\b|gemini-pro$|gemini-pro-vision$)/i;

export function isDeprecatedModelId(providerType: AiProviderType, rawModelId: string): boolean {
  if (providerType !== 'google') return false;
  const id = rawModelId.replace(/^models\//, '').trim().toLowerCase();
  if (!id) return false;
  const extra = (process.env.GOOGLE_DEPRECATED_MODELS ?? '')
    .split(',')
    .map((x) => x.replace(/^models\//, '').trim().toLowerCase())
    .filter(Boolean);
  return GOOGLE_DEPRECATED_MODEL_RE.test(id) || extra.includes(id);
}

/** Preferred current Google defaults, best first. */
export const GOOGLE_PREFERRED_MODELS = ['gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.5-pro'] as const;

function modelPreferenceScore(providerType: AiProviderType, id: string): number {
  const lower = id.toLowerCase();
  let score = 0;
  if (providerType === 'google') {
    if (lower === 'gemini-3.5-flash') score += 100;
    else if (lower === 'gemini-3.5-flash-lite') score += 97;
    else if (lower === 'gemini-3.5-pro') score += 95;
    else if (lower === 'gemini-flash-latest') score += 90;
    else if (lower === 'gemini-flash-lite-latest') score += 89;
    else if (lower === 'gemini-pro-latest') score += 85;
    else if (/^gemini-(?:[3-9]|\d{2,})\./.test(lower) && !lower.includes('preview')) score += 92;
    if (isDeprecatedModelId(providerType, lower)) score -= 200;
    if (lower.includes('-preview') || lower.includes('-exp') || lower.includes('deep-research')) score -= 20;
    if (/-\d{3}$/.test(lower) || /-\d{2}-\d{4}$/.test(lower)) score -= 10;
  } else {
    if (/(?:gpt-4\.1$|gpt-4o$|claude-sonnet|claude-3-7|llama-3\.3-70b|mistral-large)/i.test(lower)) {
      score += 90;
    }
    if (/(?:mini|haiku|flash|instant|small)/i.test(lower)) score += 30;
    if (/(?:preview|exp|\d{4}-\d{2}-\d{2})/i.test(lower)) score -= 10;
    // OpenRouter ":free" variants have very low rate limits and often fail mid tool loop.
    if (providerType === 'openrouter' && lower.endsWith(':free')) score -= 40;
  }
  return score;
}

export function filterAndRankChatModels(providerType: AiProviderType, rawIds: string[]): string[] {
  const deduped = rawIds
    .map((m) => (providerType === 'google' ? m.replace(/^models\//, '').trim() : m.trim()))
    .filter((id, idx, arr) => id.length > 0 && arr.indexOf(id) === idx);

  const chatOnly = deduped.filter((id) => isChatCapableModelId(providerType, id));
  const chatPool = chatOnly.length > 0 ? chatOnly : deduped;
  // Drop retired IDs whenever at least one current model is left.
  const current = chatPool.filter((id) => !isDeprecatedModelId(providerType, id));
  const pool = current.length > 0 ? current : chatPool;

  return [...pool].sort((a, b) => {
    const diff = modelPreferenceScore(providerType, b) - modelPreferenceScore(providerType, a);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
}

function sanitizeSchemaForGemini(raw: unknown, depth = 0): Record<string, unknown> {
  if (depth > 8 || !raw || typeof raw !== 'object') {
    return { type: 'object', properties: {} };
  }
  const src = raw as Record<string, unknown>;
  const desc = typeof src.description === 'string' ? src.description : undefined;

  // Flatten JSON Schema union (anyOf / oneOf) cleanly into Gemini-compatible type
  const unionVariants = Array.isArray(src.anyOf)
    ? src.anyOf
    : Array.isArray(src.oneOf)
      ? src.oneOf
      : null;
  if (unionVariants && unionVariants.length > 0) {
    const strVariant = unionVariants.find(
      (v) => v && typeof v === 'object' && (v as Record<string, unknown>).type === 'string',
    );
    return {
      type: strVariant ? 'string' : 'string',
      ...(desc ? { description: `${desc} (string or JSON string)` } : { description: 'Value or JSON string' }),
    };
  }

  const out: Record<string, unknown> = {};
  const rawType = typeof src.type === 'string' ? src.type.toLowerCase() : 'object';
  const allowedType = ['string', 'number', 'integer', 'boolean', 'array', 'object'].includes(rawType)
    ? rawType
    : 'string';
  out.type = allowedType;
  if (desc) out.description = desc;

  if (Array.isArray(src.enum) && src.enum.length > 0) {
    out.enum = src.enum.filter((v) => ['string', 'number', 'boolean'].includes(typeof v));
  }

  if (allowedType === 'object') {
    const rawProps =
      src.properties && typeof src.properties === 'object'
        ? (src.properties as Record<string, unknown>)
        : {};
    const cleanProps: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawProps)) {
      cleanProps[k] = sanitizeSchemaForGemini(v, depth + 1);
    }
    out.properties = cleanProps;
    if (Array.isArray(src.required) && src.required.length > 0) {
      out.required = src.required.filter((r) => typeof r === 'string' && r in cleanProps);
    }
  } else if (allowedType === 'array') {
    out.items = sanitizeSchemaForGemini(src.items ?? { type: 'string' }, depth + 1);
  }

  return out;
}

function safeParseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

async function fetchJsonWithTimeout<T>(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<{ res: Response; data: T }> {
  throwIfAborted(externalSignal);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  try {
    let res: Response;
    try {
      res = await fetch(url, { ...init, signal: controller.signal });
    } catch (err) {
      if (externalSignal?.aborted) throw new RequestAbortedError();
      if (isAbortError(err)) {
        throw new Error(`The AI provider request timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
      }
      throw err;
    }
    const rawText = await res.text();
    let data = {} as T;
    if (rawText.trim()) {
      try {
        data = JSON.parse(rawText) as T;
      } catch {
        data = { error: { message: rawText.slice(0, 300) } } as T;
      }
    }
    return { res, data };
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

/** Maps an HTTP 429 from an OpenAI-compatible or Anthropic endpoint to a typed RateLimitError. */
function rateLimitFromResponse(
  res: Response,
  providerLabel: string,
  providerMessage: string | undefined,
  defaultScope: 'minute' | 'unknown' = 'unknown',
): RateLimitError {
  const message = providerMessage ?? '';
  const headerHints = [
    res.headers.get('x-ratelimit-remaining-requests') === '0' ? 'requests per minute' : '',
    res.headers.get('x-ratelimit-remaining-tokens') === '0' ? 'tokens per minute' : '',
  ].join(' ');
  const inferred = inferRateLimitScope(`${message} ${headerHints}`);
  return new RateLimitError(
    providerLabel,
    inferred !== 'unknown' ? inferred : defaultScope,
    parseRetryAfterHeaders(res.headers),
    message,
  );
}

class OpenAiCompatibleAdapter implements LlmProviderAdapter {
  constructor(private readonly defaultProvider: AiProviderType) {}

  async listModels(
    apiKey: string,
    baseUrl: string,
    timeoutMs = DEFAULT_MODELS_TIMEOUT_MS,
  ): Promise<string[]> {
    const effectiveBase = (baseUrl || DEFAULT_BASE_URLS[this.defaultProvider]).replace(/\/+$/, '');
    if (!effectiveBase) {
      throw new Error('Provide a Base URL for custom OpenAI-compatible endpoints.');
    }

    const headers: Record<string, string> = {};
    if (apiKey.trim()) {
      headers.Authorization = `Bearer ${apiKey.trim()}`;
    }

    const { res, data } = await fetchJsonWithTimeout<{
      data?: Array<{ id?: string; supported_parameters?: string[] }>;
      models?: Array<{ id?: string; name?: string }>;
      error?: { message?: string };
    }>(`${effectiveBase}/models`, { headers }, timeoutMs);

    if (!res.ok) {
      if (this.defaultProvider === 'ollama') {
        const ollamaRoot = effectiveBase.replace(/\/v1$/i, '');
        const tagsAttempt = await fetchJsonWithTimeout<{
          models?: Array<{ name?: string; model?: string }>;
        }>(`${ollamaRoot}/api/tags`, {}, timeoutMs);
        if (tagsAttempt.res.ok) {
          const tagModels = (tagsAttempt.data.models ?? [])
            .map((m) => (m.name ?? m.model ?? '').trim())
            .filter(Boolean);
          if (tagModels.length > 0) return tagModels.sort((a, b) => a.localeCompare(b));
        }
      }
      throw new Error(
        data.error?.message ||
          `${PROVIDER_DISPLAY_NAMES[this.defaultProvider]} /models failed (HTTP ${res.status})`,
      );
    }

    let dataModels = data.data ?? [];
    if (this.defaultProvider === 'openrouter') {
      // OpenRouter lists hundreds of models; this app is an agent, so keep only models that
      // support tool calling (when OpenRouter reports supported_parameters).
      const withTools = dataModels.filter(
        (m) => Array.isArray(m.supported_parameters) && m.supported_parameters.includes('tools'),
      );
      if (withTools.length > 0) dataModels = withTools;
    }
    const fromData = dataModels.map((m) => m.id?.trim() ?? '');
    const fromModels = (data.models ?? []).map((m) => (m.id ?? m.name ?? '').trim());
    return filterAndRankChatModels(this.defaultProvider, [...fromData, ...fromModels]);
  }

  async invokeTurn(params: LlmInvokeParams): Promise<LlmTurnResult> {
    const effectiveBase = (params.baseUrl || DEFAULT_BASE_URLS[params.providerType]).replace(
      /\/+$/,
      '',
    );
    if (!effectiveBase) {
      throw new Error(`Missing Base URL for provider ${params.providerLabel}.`);
    }

    const chatMessages: Array<Record<string, unknown>> = [];
    if (params.systemInstruction?.trim()) {
      chatMessages.push({ role: 'system', content: params.systemInstruction.trim() });
    }
    for (const msg of params.messages) {
      if (msg.role === 'tool') {
        chatMessages.push({
          role: 'tool',
          tool_call_id: msg.toolCallId ?? '',
          content: msg.content ?? '',
        });
      } else if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
        chatMessages.push({
          role: 'assistant',
          content: msg.content,
          tool_calls: msg.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
            ...(tc.extraContent ? { extra_content: tc.extraContent } : {}),
          })),
        });
      } else {
        chatMessages.push({ role: msg.role, content: msg.content ?? '' });
      }
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (params.apiKey.trim()) {
      headers.Authorization = `Bearer ${params.apiKey.trim()}`;
    }
    if (params.providerType === 'openrouter') {
      // Optional OpenRouter attribution headers (shown on openrouter.ai activity pages).
      headers['HTTP-Referer'] = process.env.OPENROUTER_SITE_URL || 'http://localhost:5174';
      headers['X-Title'] = process.env.OPENROUTER_APP_NAME || 'Integration Assistance';
    }

    const bodyPayload: Record<string, unknown> = {
      model: params.model,
      messages: chatMessages,
      max_tokens: clampMaxOutputTokens(params.maxTokens),
      ...(params.temperature !== undefined && modelSupportsTemperature(params.model)
        ? { temperature: params.temperature }
        : {}),
      // Groq's gpt-oss models (and OpenAI's own o-series) spend output budget on hidden
      // chain-of-thought before the visible answer; "low" leaves more of the budget for the
      // answer itself instead of the model's own reasoning, which otherwise can crowd out the
      // whole response on a tool-heavy turn. Documented for these two combinations only -- left
      // out everywhere else so an unfamiliar provider is never sent a parameter it may reject.
      ...((params.providerType === 'groq' || params.providerType === 'openai') &&
      /gpt-oss|^o\d(?:-|$)/i.test(params.model)
        ? { reasoning_effort: 'low' }
        : {}),
      ...(params.tools && params.tools.length > 0
        ? {
            tools: params.tools.map((t) => ({
              type: 'function',
              function: {
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              },
            })),
            ...(params.toolChoice === 'none' ? { tool_choice: 'none' } : {}),
          }
        : {}),
    };

    const sendChat = (payload: Record<string, unknown>) => fetchJsonWithTimeout<{
      choices?: Array<{
        finish_reason?: string;
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            type: string;
            function: { name: string; arguments: string };
            extra_content?: Record<string, unknown>;
          }>;
        };
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
      error?: { message?: string };
    }>(
      `${effectiveBase}/chat/completions`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      },
      params.timeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS,
      params.signal,
    );

    let { res, data } = await sendChat(bodyPayload);
    if (!res.ok && 'temperature' in bodyPayload && isTemperatureRejection(res.status, data.error?.message)) {
      // This model only accepts its default sampling; retry the same model without temperature.
      delete bodyPayload.temperature;
      ({ res, data } = await sendChat(bodyPayload));
    }
    if (!res.ok && res.status === 402) {
      // OpenRouter reserves max_tokens against remaining credits; clamp to what the account can afford.
      const affordMatch = /can only afford\s+(\d+)/i.exec(data.error?.message ?? '');
      if (affordMatch) {
        const afforded = Number(affordMatch[1]);
        const currentMax = Number(bodyPayload.max_tokens ?? 0);
        const clamped = Math.max(256, afforded - 64);
        if (Number.isFinite(afforded) && afforded > 256 && clamped < currentMax) {
          bodyPayload.max_tokens = clamped;
          ({ res, data } = await sendChat(bodyPayload));
        }
      }
    }

    if (res.status === 429) {
      throw rateLimitFromResponse(res, params.providerLabel, data.error?.message);
    }
    if (!res.ok) {
      throw new Error(
        data.error?.message || `${params.providerLabel} request failed (HTTP ${res.status})`,
      );
    }

    const choice = data.choices?.[0];
    const msg = choice?.message;
    const text = (msg?.content ?? '').trim();
    if (text && params.onTokenDelta) {
      params.onTokenDelta(text);
    }

    const toolCalls: UnifiedToolCall[] = (msg?.tool_calls ?? []).map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: safeParseArgs(tc.function.arguments),
      // e.g. Gemini's OpenAI-compatible `extra_content.google.thought_signature`
      ...(tc.extra_content ? { extraContent: tc.extra_content } : {}),
    }));

    return {
      text,
      toolCalls,
      usage: {
        inputTokens: data.usage?.prompt_tokens ?? 0,
        outputTokens: data.usage?.completion_tokens ?? 0,
      },
      finishReason: choice?.finish_reason ?? 'stop',
    };
  }
}

class AnthropicAdapter implements LlmProviderAdapter {
  async listModels(
    apiKey: string,
    baseUrl: string,
    timeoutMs = DEFAULT_MODELS_TIMEOUT_MS,
  ): Promise<string[]> {
    const effectiveBase = (baseUrl || DEFAULT_BASE_URLS.anthropic).replace(/\/+$/, '');
    const { res, data } = await fetchJsonWithTimeout<{
      data?: Array<{ id?: string }>;
      error?: { message?: string };
    }>(
      `${effectiveBase}/models`,
      {
        headers: {
          'x-api-key': apiKey.trim(),
          'anthropic-version': '2023-06-01',
        },
      },
      timeoutMs,
    );

    if (!res.ok) {
      throw new Error(data.error?.message || `Anthropic /models failed with HTTP ${res.status}`);
    }
    return (data.data ?? []).map((m) => m.id?.trim() ?? '').filter(Boolean);
  }

  async invokeTurn(params: LlmInvokeParams): Promise<LlmTurnResult> {
    const effectiveBase = (params.baseUrl || DEFAULT_BASE_URLS.anthropic).replace(/\/+$/, '');
    const anthropicMessages: Array<Record<string, unknown>> = [];

    for (const msg of params.messages) {
      if (msg.role === 'tool') {
        anthropicMessages.push({
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: msg.toolCallId ?? '',
              content: msg.content ?? '',
            },
          ],
        });
      } else if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
        const blocks: Array<Record<string, unknown>> = [];
        if (msg.content) blocks.push({ type: 'text', text: msg.content });
        for (const tc of msg.toolCalls) {
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: tc.arguments,
          });
        }
        anthropicMessages.push({ role: 'assistant', content: blocks });
      } else if (msg.role === 'user' || msg.role === 'assistant') {
        anthropicMessages.push({ role: msg.role, content: msg.content ?? '' });
      }
    }

    const anthropicBody: Record<string, unknown> = {
      model: params.model,
      max_tokens: clampMaxOutputTokens(params.maxTokens),
      ...(params.temperature !== undefined
        ? { temperature: Math.min(1, Math.max(0, params.temperature)) }
        : {}),
      ...(params.systemInstruction?.trim() ? { system: params.systemInstruction.trim() } : {}),
      messages: anthropicMessages,
      ...(params.tools && params.tools.length > 0
        ? {
            tools: params.tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: t.parameters,
            })),
            ...(params.toolChoice === 'none' ? { tool_choice: { type: 'none' } } : {}),
          }
        : {}),
    };

    const sendMessages = (payload: Record<string, unknown>) => fetchJsonWithTimeout<{
      content?: Array<{
        type: string;
        text?: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
      }>;
      stop_reason?: string;
      usage?: { input_tokens?: number; output_tokens?: number };
      error?: { message?: string };
    }>(
      `${effectiveBase}/messages`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': params.apiKey.trim(),
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(payload),
      },
      params.timeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS,
      params.signal,
    );

    let { res, data } = await sendMessages(anthropicBody);
    if (!res.ok && 'temperature' in anthropicBody && isTemperatureRejection(res.status, data.error?.message)) {
      // Some models only accept their default sampling; retry the same model without it.
      delete anthropicBody.temperature;
      ({ res, data } = await sendMessages(anthropicBody));
    }

    if (res.status === 429) {
      // Anthropic limits are per-minute (RPM / ITPM / OTPM) unless the message says otherwise.
      throw rateLimitFromResponse(res, params.providerLabel || 'Anthropic', data.error?.message, 'minute');
    }
    if (!res.ok) {
      throw new Error(data.error?.message || `Anthropic request failed (HTTP ${res.status})`);
    }

    const blocks = data.content ?? [];
    const text = blocks
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('\n')
      .trim();

    if (text && params.onTokenDelta) {
      params.onTokenDelta(text);
    }

    const toolCalls: UnifiedToolCall[] = blocks
      .filter((b) => b.type === 'tool_use' && b.id && b.name)
      .map((b) => ({
        id: b.id!,
        name: b.name!,
        arguments: b.input ?? {},
      }));

    return {
      text,
      toolCalls,
      usage: {
        inputTokens: data.usage?.input_tokens ?? 0,
        outputTokens: data.usage?.output_tokens ?? 0,
      },
      finishReason: data.stop_reason ?? 'end_turn',
    };
  }
}

// @google/genai's ApiError.message is the raw JSON-stringified error body (e.g.
// `{"error":{"message":"...","code":400}}`), not the clean inner sentence the old hand-rolled
// fetch call used to extract. Pull that sentence back out so availability/rate-limit checks and
// any message we surface to the user stay readable.
/**
 * Pulls the human-readable message out of a Google error. The SDK may wrap the JSON body in
 * extra text ("got status: 404 ... {json}") and the body's message can itself be JSON, so this
 * unwraps up to 3 levels and never returns raw JSON to the user.
 */
export function extractGoogleApiErrorMessage(raw: string): string {
  let current = (raw ?? '').trim();
  for (let depth = 0; depth < 3; depth += 1) {
    const start = current.indexOf('{');
    const end = current.lastIndexOf('}');
    if (start < 0 || end <= start) break;
    try {
      const parsed = JSON.parse(current.slice(start, end + 1)) as { error?: { message?: unknown } };
      const inner = parsed?.error?.message;
      if (typeof inner !== 'string' || !inner.trim()) break;
      current = inner.trim();
    } catch {
      break;
    }
  }
  return current.replace(/\s+/g, ' ').trim();
}

class GoogleHttpAdapter implements LlmProviderAdapter {
  async listModels(
    apiKey: string,
    baseUrl: string,
    timeoutMs = DEFAULT_MODELS_TIMEOUT_MS,
  ): Promise<string[]> {
    const effectiveBase = (baseUrl || DEFAULT_BASE_URLS.google).replace(/\/+$/, '');
    const { res, data } = await fetchJsonWithTimeout<{
      models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
      error?: { message?: string };
    }>(
      `${effectiveBase}/models`,
      {
        headers: {
          'x-goog-api-key': apiKey.trim(),
        },
      },
      timeoutMs,
    );

    if (!res.ok) {
      throw new Error(data.error?.message || `Google AI /models failed (HTTP ${res.status})`);
    }

    const modelsRaw = (data.models ?? [])
      .filter(
        (m) =>
          !Array.isArray(m.supportedGenerationMethods) ||
          m.supportedGenerationMethods.includes('generateContent'),
      )
      .map((m) => (m.name ?? '').replace(/^models\//, '').trim());
    return filterAndRankChatModels('google', modelsRaw);
  }

  async invokeTurn(params: LlmInvokeParams): Promise<LlmTurnResult> {
    const effectiveBase = (params.baseUrl || DEFAULT_BASE_URLS.google).replace(/\/+$/, '');
    const modelId = params.model.replace(/^models\//, '').trim();
    const contents: Array<Record<string, unknown>> = [];

    for (const msg of params.messages) {
      if (msg.role === 'user') {
        contents.push({ role: 'user', parts: [{ text: msg.content ?? '' }] });
      } else if (msg.role === 'assistant') {
        const parts: Array<Record<string, unknown>> = [];
        if (msg.content) parts.push({ text: msg.content });
        for (const tc of msg.toolCalls ?? []) {
          // Gemini 3+ rejects a replayed functionCall without its original thoughtSignature
          // ("Function call is missing a thought_signature"), so send it back verbatim.
          parts.push({
            functionCall: { name: tc.name, args: tc.arguments },
            ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
          });
        }
        contents.push({ role: 'model', parts });
      } else if (msg.role === 'tool') {
        let parsedResp: unknown;
        try {
          parsedResp = msg.content ? JSON.parse(msg.content) : {};
        } catch {
          parsedResp = { text: msg.content ?? '' };
        }
        contents.push({
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: msg.toolName ?? 'tool',
                response:
                  parsedResp && typeof parsedResp === 'object' && !Array.isArray(parsedResp)
                    ? parsedResp
                    : { result: parsedResp },
              },
            },
          ],
        });
      }
    }

    const hasTools = Boolean(params.tools && params.tools.length > 0);
    // Factual/tool-grounded turns use a low temperature; plain chat gets a more natural one.
    // An explicit caller-supplied temperature always wins.
    const temperature = params.temperature ?? (hasTools ? 0.15 : 0.4);
    const timeoutMs = params.timeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS;

    const { baseUrl: sdkBaseUrl, apiVersion } = splitGoogleBaseUrl(effectiveBase);
    const thinkingConfig = geminiThinkingConfig(modelId);
    const config: GenerateContentConfig = {
      httpOptions: { baseUrl: sdkBaseUrl, ...(apiVersion ? { apiVersion } : {}), timeout: timeoutMs },
      temperature,
      maxOutputTokens: clampMaxOutputTokens(params.maxTokens),
      ...(thinkingConfig ? { thinkingConfig } : {}),
      ...(params.signal ? { abortSignal: params.signal } : {}),
      ...(params.systemInstruction?.trim()
        ? { systemInstruction: { parts: [{ text: params.systemInstruction.trim() }] } }
        : {}),
      ...(hasTools
        ? {
            tools: [
              {
                functionDeclarations: (params.tools ?? []).map((t) => ({
                  name: t.name,
                  description: t.description,
                  parametersJsonSchema: sanitizeSchemaForGemini(t.parameters),
                })),
              },
            ],
            ...(params.toolChoice === 'none'
              ? { toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.NONE } } }
              : {}),
          }
        : {}),
    };

    const ai = new GoogleGenAI({ apiKey: params.apiKey.trim() });
    const request = { model: modelId, contents: contents as unknown as Content[], config };
    throwIfAborted(params.signal);

    // Retry loop for transient Google failures: 503 "high demand", 504 "Deadline expired",
    // other 5xx, and our own client-side timeout. 429 / auth / bad-request / model-availability
    // errors are NOT retried (they would fail the same way or burn more quota).
    // Once text has been streamed to the user we never retry (it would duplicate output).
    let useStreaming = Boolean(params.onTokenDelta);
    let lastTransient: { kind: 'overloaded' | 'timeout' | 'server'; status: number; message: string } | undefined;

    const maxAttempts = Math.max(1, Math.min(6, Math.floor(params.maxAttempts ?? LLM_MAX_ATTEMPTS)));
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let emittedText = false;
      try {
        if (useStreaming && params.onTokenDelta) {
          const onTokenDelta = params.onTokenDelta;
          return await this.runStreaming(
            ai,
            request,
            (delta) => {
              emittedText = true;
              onTokenDelta(delta);
            },
            params.signal,
          );
        }
        const result = await this.runNonStreaming(ai, request);
        if (params.onTokenDelta && result.text) params.onTokenDelta(result.text);
        return result;
      } catch (err) {
        // Only a real user/browser cancel counts as an abort. The SDK's own timeout also throws
        // an AbortError/TimeoutError, which must surface as a timeout, not a silent cancel.
        if (params.signal?.aborted || err instanceof RequestAbortedError) throw new RequestAbortedError();

        // A stalled stream: do not retry the same model (it would stall again). Report it as
        // overloaded so the caller cools this model down and fails over immediately.
        if (err instanceof FirstChunkTimeoutError) {
          console.warn(`[llm] Google ${modelId} sent nothing for ${err.timeoutMs} ms; failing over`);
          throw new ProviderTransientError(params.providerLabel || 'Google AI', 'overloaded', 504, attempt, err.message);
        }
        // Some models/endpoints reject thinking settings: retry once without them.
        if (
          request.config.thinkingConfig &&
          err instanceof ApiError &&
          err.status === 400 &&
          /thinking/i.test(err.message ?? '')
        ) {
          delete request.config.thinkingConfig;
          attempt -= 1;
          continue;
        }

        const transient = this.classifyGoogleTransient(err, params.signal);
        // A broken SSE stream (network / parse) is retried once as a plain request.
        if (!transient && useStreaming && !emittedText && !(err instanceof ApiError) &&
            !(err instanceof RateLimitError) && !(err instanceof ModelAvailabilityError)) {
          useStreaming = false;
          attempt -= 1;
          continue;
        }
        if (!transient || emittedText) throw this.mapGoogleError(err, modelId);

        lastTransient = transient;
        if (attempt >= maxAttempts) break;
        // After the first 503/504 on a stream, retry as non-streaming: it fails more cleanly.
        if (transient.kind !== 'overloaded') useStreaming = false;
        const wait = computeBackoffMs(attempt, { baseMs: LLM_RETRY_BASE_MS });
        console.warn(
          `[llm] Google ${modelId} ${transient.kind} (HTTP ${transient.status}) attempt ${attempt}/${maxAttempts}; retrying in ${wait} ms`,
        );
        await sleepWithAbort(wait, params.signal);
      }
    }

    throw new ProviderTransientError(
      params.providerLabel || 'Google AI',
      lastTransient?.kind ?? 'server',
      lastTransient?.status ?? 503,
      maxAttempts,
      lastTransient?.message ?? '',
    );
  }

  /** Returns a transient-failure descriptor for 503/504/5xx/timeouts, else undefined. */
  private classifyGoogleTransient(
    err: unknown,
    signal?: AbortSignal,
  ): { kind: 'overloaded' | 'timeout' | 'server'; status: number; message: string } | undefined {
    if (err instanceof RateLimitError || err instanceof ModelAvailabilityError) return undefined;
    if (err instanceof ApiError) {
      const message = extractGoogleApiErrorMessage(err.message);
      if (err.status === 429 || isGoogleModelAvailabilityError(err.status, message)) return undefined;
      const kind = classifyTransientFailure(err.status, `${err.message} ${message}`);
      return kind ? { kind, status: err.status, message } : undefined;
    }
    const name = err && typeof err === 'object' ? String((err as { name?: unknown }).name ?? '') : '';
    if (!signal?.aborted && (name === 'AbortError' || name === 'TimeoutError')) {
      return { kind: 'timeout', status: 504, message: 'Request timed out' };
    }
    const msg = err instanceof Error ? err.message : String(err ?? '');
    const kind = classifyTransientFailure(undefined, msg);
    return kind === 'timeout' ? { kind, status: 504, message: msg } : undefined;
  }

  /** Real token-by-token streaming via generateContentStream. */
  private async runStreaming(
    ai: GoogleGenAI,
    request: { model: string; contents: Content[]; config: GenerateContentConfig },
    onDelta: (delta: string) => void,
    userSignal?: AbortSignal,
  ): Promise<LlmTurnResult> {
    const firstChunkMs = LLM_FIRST_CHUNK_TIMEOUT_MS;
    if (firstChunkMs <= 0) return this.consumeStream(ai, request, onDelta);

    // Own abort controller so a stalled first chunk can cancel the HTTP request,
    // while a real user cancel still propagates.
    const controller = new AbortController();
    const onUserAbort = () => controller.abort();
    if (userSignal?.aborted) controller.abort();
    userSignal?.addEventListener('abort', onUserAbort, { once: true });
    let stalled = false;
    let gotFirstChunk = false;
    const timer = setTimeout(() => {
      if (!gotFirstChunk) {
        stalled = true;
        controller.abort();
      }
    }, firstChunkMs);
    try {
      return await this.consumeStream(
        ai,
        { ...request, config: { ...request.config, abortSignal: controller.signal } },
        onDelta,
        () => {
          gotFirstChunk = true;
          clearTimeout(timer);
        },
      );
    } catch (err) {
      if (stalled && !userSignal?.aborted) throw new FirstChunkTimeoutError(firstChunkMs);
      throw err;
    } finally {
      clearTimeout(timer);
      userSignal?.removeEventListener('abort', onUserAbort);
    }
  }

  private async consumeStream(
    ai: GoogleGenAI,
    request: { model: string; contents: Content[]; config: GenerateContentConfig },
    onDelta: (delta: string) => void,
    onFirstChunk?: () => void,
  ): Promise<LlmTurnResult> {
    const stream = await ai.models.generateContentStream(request);
    let text = '';
    let toolCalls: UnifiedToolCall[] = [];
    let finishReason = 'STOP';
    let inputTokens = 0;
    let outputTokens = 0;

    const signatures = { pending: undefined as string | undefined };
    for await (const chunk of stream) {
      onFirstChunk?.();
      const delta = chunk.text ?? '';
      if (delta) {
        text += delta;
        onDelta(delta);
      }
      const chunkCalls = collectGeminiFunctionCalls(chunk.candidates?.[0]?.content?.parts, toolCalls.length, signatures);
      if (chunkCalls.length > 0) toolCalls = [...toolCalls, ...chunkCalls];
      const cand = chunk.candidates?.[0];
      if (cand?.finishReason) finishReason = String(cand.finishReason);
      if (chunk.usageMetadata) {
        inputTokens = chunk.usageMetadata.promptTokenCount ?? inputTokens;
        outputTokens = chunk.usageMetadata.candidatesTokenCount ?? outputTokens;
      }
    }

    return { text: text.trim(), toolCalls, usage: { inputTokens, outputTokens }, finishReason };
  }

  /** Non-streaming call, used by the non-SSE /api/chat path and as the stream fallback. */
  private async runNonStreaming(
    ai: GoogleGenAI,
    request: { model: string; contents: Content[]; config: GenerateContentConfig },
  ): Promise<LlmTurnResult> {
    const response = await ai.models.generateContent(request);
    const text = (response.text ?? '').trim();
    const toolCalls = collectGeminiFunctionCalls(response.candidates?.[0]?.content?.parts, 0, {
      pending: undefined,
    });
    return {
      text,
      toolCalls,
      usage: {
        inputTokens: response.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: response.usageMetadata?.candidatesTokenCount ?? 0,
      },
      finishReason: String(response.candidates?.[0]?.finishReason ?? 'STOP'),
    };
  }

  /** Typed, user-readable errors. No silent model switching. */
  private mapGoogleError(err: unknown, modelId: string): Error {
    if (err instanceof ApiError) {
      if (err.status === 429) {
        const parsed = parseGoogleRateLimit(err.message);
        return new RateLimitError('Google AI', parsed.scope, parsed.retryAfterMs, parsed.message);
      }
      const cleanMessage = extractGoogleApiErrorMessage(err.message);
      if (isGoogleModelAvailabilityError(err.status, cleanMessage)) {
        return new ModelAvailabilityError(err.status, modelId, cleanMessage);
      }
      return new Error(cleanMessage || `Google AI request failed (HTTP ${err.status})`);
    }
    return err instanceof Error ? err : new Error(String(err));
  }
}

/**
 * The SDK appends its own API version to `httpOptions.baseUrl`, so a stored base URL such as
 * "https://generativelanguage.googleapis.com/v1beta" must be split into host + apiVersion.
 * Passing it whole would request ".../v1beta/v1beta/models/...".
 */
export function splitGoogleBaseUrl(base: string): { baseUrl: string; apiVersion?: string } {
  const trimmed = base.replace(/\/+$/, '');
  const m = trimmed.match(/^(.*)\/(v\d+(?:alpha|beta)?\d*)$/i);
  if (!m) return { baseUrl: trimmed };
  return { baseUrl: m[1]!, apiVersion: m[2]! };
}

export class LlmGateway {
  private readonly adapters: Record<AiProviderType, LlmProviderAdapter> = {
    openai: new OpenAiCompatibleAdapter('openai'),
    anthropic: new AnthropicAdapter(),
    google: new GoogleHttpAdapter(),
    groq: new OpenAiCompatibleAdapter('groq'),
    mistral: new OpenAiCompatibleAdapter('mistral'),
    openrouter: new OpenAiCompatibleAdapter('openrouter'),
    ollama: new OpenAiCompatibleAdapter('ollama'),
    custom: new OpenAiCompatibleAdapter('custom'),
  };

  getAdapter(providerType: AiProviderType): LlmProviderAdapter {
    return this.adapters[providerType] ?? this.adapters.custom;
  }

  async listModels(
    providerType: AiProviderType,
    apiKey: string,
    baseUrl: string,
  ): Promise<string[]> {
    return this.getAdapter(providerType).listModels(apiKey, baseUrl);
  }

  async invokeTurn(params: LlmInvokeParams): Promise<LlmTurnResult> {
    return this.getAdapter(params.providerType).invokeTurn(params);
  }

  /**
   * Sends one tiny request to check that `model` really answers for this key. Providers often
   * list models in /models that a given key cannot use (e.g. Gemini models retired for new
   * users). Returns 'unavailable' only for a definitive model-availability error; anything else
   * (rate limit, network, unexpected response) is 'unknown' so a flaky probe never hides a model.
   */
  async probeModel(params: {
    providerType: AiProviderType;
    providerLabel: string;
    apiKey: string;
    baseUrl: string;
    model: string;
  }): Promise<'available' | 'unavailable' | 'unknown'> {
    try {
      await this.invokeTurn({
        ...params,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        maxTokens: MIN_OUTPUT_TOKENS,
        temperature: 0,
        timeoutMs: 10_000,
        maxAttempts: 1,
      });
      return 'available';
    } catch (err) {
      return err instanceof ModelAvailabilityError ? 'unavailable' : 'unknown';
    }
  }
}
