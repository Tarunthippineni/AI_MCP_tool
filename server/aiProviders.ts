import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { WorkspaceDb } from './db.js';
import {
  clampMaxOutputTokens,
  DEFAULT_BASE_URLS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  filterAndRankChatModels,
  isChatCapableModelId,
  isDeprecatedModelId,
  LlmGateway,
  ModelAvailabilityError,
  PROVIDER_DISPLAY_NAMES,
  type ProviderToolDeclaration,
  type ToolExecutionBatch,
  type ToolExecutionSummary,
  type UnifiedLlmMessage,
  type UnifiedToolCall,
} from './llmGateway.js';
import { ProviderTransientError, RateLimitError, extractRetryWaitMs, throwIfAborted } from './llmErrors.js';

/** Provider-normalized "ran out of output tokens" finish reasons (Gemini / OpenAI / Anthropic). */
export function isMaxTokensFinish(reason: string | undefined): boolean {
  return /^(max_tokens|length|max_output_tokens)$/i.test((reason ?? '').trim());
}

/** Output budget for the single MAX_TOKENS retry: at least double (min 2048), within caps. */
export function expandedOutputBudget(current: number): number {
  return clampMaxOutputTokens(Math.max(current * 2, 2048));
}

/** How many OTHER models may pick up a truncated answer before giving up. Keeps a difficult
 *  question's worst-case cost and latency bounded (at most this many extra model calls). */
export const MAX_CONTINUATION_HOPS = 2;

/**
 * "Reasoning" models (OpenAI o-series, gpt-oss, DeepSeek R1/reasoner, QwQ, Nemotron "reasoning"
 * models, etc.) spend part of the output token budget on hidden chain-of-thought BEFORE writing
 * the visible answer. With a handful of SAP tool results to review, the default budget can be
 * used up entirely by that hidden reasoning, leaving an empty visible answer even though the
 * provider reports a normal "stop" finish reason (not a token-limit finish). Give these models a
 * larger floor whenever tools are involved, so the reasoning step does not crowd out the answer.
 */
export function isReasoningHeavyModel(model: string): boolean {
  return /gpt-oss|^o\d(?:-|$)|deepseek-r1|deepseek-reasoner|\bqwq\b|\breasoning\b|nemotron|-r1$|thinking/i.test(
    model,
  );
}
import {
  maskSecretValue,
  type AiProviderType,
  type SecurityVault,
  type StoredAiProviderRecord,
} from './securityVault.js';

export type { ProviderToolDeclaration, ToolExecutionBatch, ToolExecutionSummary };
export { DEFAULT_BASE_URLS, PROVIDER_DISPLAY_NAMES };

export const DetectValidateProviderSchema = z.object({
  id: z.string().optional(),
  label: z.string().max(80).optional(),
  provider: z
    .enum(['openai', 'anthropic', 'google', 'groq', 'mistral', 'openrouter', 'ollama', 'custom'])
    .optional(),
  apiKey: z.string().optional().default(''),
  baseUrl: z.string().max(500).optional(),
  activeModel: z.string().max(120).optional(),
  slot: z.enum(['primary', 'fast', 'both']).optional().default('primary'),
  setActive: z.boolean().optional().default(true),
});

export const UpdateProviderSchema = z.object({
  label: z.string().max(80).optional(),
  activeModel: z.string().max(120).optional(),
  fastModel: z.string().max(120).optional(),
  baseUrl: z.string().max(500).optional(),
  enabled: z.boolean().optional(),
  setActive: z.boolean().optional(),
  setSlot: z.enum(['primary', 'fast', 'both']).optional(),
});

interface DbProviderRow {
  provider_id: string;
  tenant_id: string;
  label: string;
  provider_type: AiProviderType;
  base_url: string;
  secret_ref: string;
  masked_api_key: string;
  primary_model: string;
  fast_model: string;
  available_models_json: string;
  is_primary_slot: number;
  is_fast_slot: number;
  enabled: number;
  connected: number;
  last_validated_at: string | null;
  last_error: string | null;
  updated_at: string;
}

interface DbTenantSettingsRow {
  tenant_id: string;
  rag_context: string;
  primary_provider_id: string | null;
  primary_model: string | null;
  fast_provider_id: string | null;
  fast_model: string | null;
}

export interface ModelSlotSummary {
  providerId: string;
  label: string;
  provider: AiProviderType;
  model: string;
}

export function detectProviderFromApiKey(
  rawKey: string,
  hintProvider?: AiProviderType,
  hintBaseUrl?: string,
): { provider: AiProviderType; confidence: 'prefix' | 'base-url' | 'manual'; baseUrl: string } {
  const key = rawKey.trim();
  const cleanUrl = (hintBaseUrl ?? '').trim().replace(/\/+$/, '');

  // Explicit base URL for Ollama local server
  if (
    cleanUrl &&
    (/^https?:\/\/(?:localhost|127\.0\.0\.1):11434/i.test(cleanUrl) || hintProvider === 'ollama')
  ) {
    return { provider: 'ollama', confidence: 'base-url', baseUrl: cleanUrl };
  }

  // Strong prefix heuristics
  if (key.startsWith('sk-ant-')) {
    return {
      provider: hintProvider && hintProvider !== 'anthropic' ? hintProvider : 'anthropic',
      confidence: 'prefix',
      baseUrl: cleanUrl || DEFAULT_BASE_URLS.anthropic,
    };
  }
  if (key.startsWith('sk-or-')) {
    return {
      provider: 'openrouter',
      confidence: 'prefix',
      baseUrl: cleanUrl || DEFAULT_BASE_URLS.openrouter,
    };
  }
  if (key.startsWith('gsk_')) {
    return {
      provider: 'groq',
      confidence: 'prefix',
      baseUrl: cleanUrl || DEFAULT_BASE_URLS.groq,
    };
  }
  if (key.startsWith('AIza') || key.startsWith('AQ.')) {
    return {
      provider: 'google',
      confidence: 'prefix',
      baseUrl: cleanUrl || DEFAULT_BASE_URLS.google,
    };
  }
  if (key.startsWith('sk-')) {
    if (cleanUrl && !cleanUrl.includes('api.openai.com')) {
      return { provider: hintProvider ?? 'custom', confidence: 'base-url', baseUrl: cleanUrl };
    }
    return {
      provider: hintProvider ?? 'openai',
      confidence: 'prefix',
      baseUrl: cleanUrl || DEFAULT_BASE_URLS.openai,
    };
  }

  if (cleanUrl) {
    return { provider: hintProvider ?? 'custom', confidence: 'base-url', baseUrl: cleanUrl };
  }

  if (hintProvider) {
    return {
      provider: hintProvider,
      confidence: 'manual',
      baseUrl: DEFAULT_BASE_URLS[hintProvider],
    };
  }

  throw new Error(
    'Could not auto-detect provider from key prefix. Select a Provider from the dropdown or enter a Custom Base URL.',
  );
}

function pickHeuristicFastModel(models: string[], primaryModel: string): string {
  const liteCandidate = models.find((m) => /flash-lite/i.test(m));
  if (liteCandidate) return liteCandidate;
  const fastCandidate = models.find((m) =>
    /\b(?:mini|nano|lite|haiku|flash|8b|small|instant)\b/i.test(m),
  );
  return fastCandidate ?? models[0] ?? primaryModel;
}

/**
 * A provider is usable only after its API key was validated against the provider's live
 * /models endpoint: enabled, marked connected, holding a key (keyless only for local/custom
 * OpenAI-compatible endpoints) and with at least one discovered chat model. Anything else must
 * never surface a model list or be picked as the active provider.
 */
function isValidatedProviderRow(row: DbProviderRow, models: string[]): boolean {
  const keylessAllowed = row.provider_type === 'ollama' || row.provider_type === 'custom';
  return (
    Boolean(row.enabled) &&
    Boolean(row.connected) &&
    (Boolean(row.secret_ref) || keylessAllowed) &&
    models.length > 0
  );
}

function parseModelList(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map((m) => String(m)).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/** Keeps a selected model only if the validated key actually returned it. */
function pickValidatedModel(preferred: string | null | undefined, fallback: string, models: string[]): string {
  const clean = (preferred ?? '').replace(/^models\//, '').trim();
  if (clean && models.includes(clean)) return clean;
  if (fallback && models.includes(fallback)) return fallback;
  return models[0] ?? '';
}

export class AiProvidersManager {
  readonly gateway = new LlmGateway();

  constructor(
    private readonly vault: SecurityVault,
    private readonly db: WorkspaceDb,
  ) {}

  private rowToStored(row: DbProviderRow): StoredAiProviderRecord {
    let availableModels: string[] = [];
    try {
      const parsed = JSON.parse(row.available_models_json) as unknown;
      if (Array.isArray(parsed)) availableModels = parsed.map((m) => String(m));
    } catch {
      availableModels = [];
    }
    const apiKey = row.secret_ref
      ? this.vault.readProviderKey(row.tenant_id, row.provider_id)
      : '';
    return {
      id: row.provider_id,
      label: row.label,
      provider: row.provider_type,
      apiKey,
      baseUrl: row.base_url,
      activeModel: row.primary_model,
      availableModels,
      enabled: Boolean(row.enabled),
      connected: Boolean(row.connected),
      lastValidatedAt: row.last_validated_at ?? undefined,
      lastError: row.last_error ?? undefined,
    };
  }

  private getTenantSettings(tenantId: string): DbTenantSettingsRow {
    const row = this.db.db
      .prepare('SELECT * FROM tenant_settings WHERE tenant_id = ?')
      .get(tenantId) as unknown as DbTenantSettingsRow | undefined;
    if (row) return row;

    const now = new Date().toISOString();
    this.db.db
      .prepare(
        `INSERT OR IGNORE INTO tenant_settings (tenant_id, rag_context, updated_at)
         VALUES (?, ?, ?)`,
      )
      .run(
        tenantId,
        'Use Mediator-RAG for synced/historical knowledge, Data APIs for live REST endpoints, and MCP tools for external systems.',
        now,
      );
    return {
      tenant_id: tenantId,
      rag_context:
        'Use Mediator-RAG for synced/historical knowledge, Data APIs for live REST endpoints, and MCP tools for external systems.',
      primary_provider_id: null,
      primary_model: null,
      fast_provider_id: null,
      fast_model: null,
    };
  }

  private repairNonChatModels(tenantId: string): void {
    const rows = this.db.db
      .prepare('SELECT * FROM ai_providers WHERE tenant_id = ?')
      .all(tenantId) as unknown as DbProviderRow[];
    const settings = this.getTenantSettings(tenantId);
    const now = new Date().toISOString();

    for (const r of rows) {
      let rawModels: string[] = [];
      try {
        rawModels = JSON.parse(r.available_models_json) as string[];
      } catch {
        rawModels = [];
      }
      const rankedChat = filterAndRankChatModels(r.provider_type, rawModels);
      const currentPrimaryClean = r.primary_model.replace(/^models\//, '').trim();
      // A saved model is repaired when it is not a chat model, is a retired ID, or is no longer
      // in the key's (cleaned) model list -- e.g. after an auto-fallback removed it.
      const isUsable = (m: string) =>
        Boolean(m) &&
        isChatCapableModelId(r.provider_type, m) &&
        !isDeprecatedModelId(r.provider_type, m) &&
        (rankedChat.length === 0 || rankedChat.includes(m));
      const needsModelRepair = rankedChat.length > 0 && !isUsable(currentPrimaryClean);
      const repairedPrimary = needsModelRepair ? rankedChat[0]! : currentPrimaryClean;
      const currentFastClean = (r.fast_model ?? '').replace(/^models\//, '').trim();
      const repairedFast =
        rankedChat.length > 0 && !isUsable(currentFastClean)
          ? pickHeuristicFastModel(rankedChat, repairedPrimary)
          : currentFastClean;

      const modelsChanged = JSON.stringify(rankedChat) !== r.available_models_json;
      if (needsModelRepair || modelsChanged || repairedFast !== r.fast_model) {
        this.db.db
          .prepare(
            `UPDATE ai_providers
             SET primary_model = ?, fast_model = ?, available_models_json = ?, updated_at = ?
             WHERE tenant_id = ? AND provider_id = ?`,
          )
          .run(
            repairedPrimary,
            repairedFast,
            JSON.stringify(rankedChat),
            now,
            tenantId,
            r.provider_id,
          );
      }

      // One source of truth: the key's saved model. The tenant slot (what the header shows and
      // what chat requests use) is kept identical to it, so Settings and the header never disagree
      // and a model removed by auto-fallback can't linger in the slot.
      if (
        settings.primary_provider_id === r.provider_id &&
        repairedPrimary &&
        (settings.primary_model ?? '').replace(/^models\//, '').trim() !== repairedPrimary
      ) {
        this.db.db
          .prepare('UPDATE tenant_settings SET primary_model = ?, updated_at = ? WHERE tenant_id = ?')
          .run(repairedPrimary, now, tenantId);
      }
      if (
        settings.fast_provider_id === r.provider_id &&
        settings.fast_model &&
        !isUsable(settings.fast_model.replace(/^models\//, '').trim())
      ) {
        this.db.db
          .prepare('UPDATE tenant_settings SET fast_model = ?, updated_at = ? WHERE tenant_id = ?')
          .run(repairedFast, now, tenantId);
      }
    }
  }

  getPublicState(tenantId: string) {
    this.repairNonChatModels(tenantId);
    const rows = this.db.db
      .prepare('SELECT * FROM ai_providers WHERE tenant_id = ? ORDER BY updated_at ASC')
      .all(tenantId) as unknown as DbProviderRow[];

    const settings = this.getTenantSettings(tenantId);
    const providers = rows.map((r) => {
      const discovered = parseModelList(r.available_models_json);
      const validated = isValidatedProviderRow(r, discovered);
      // Only models returned by a validated key are ever exposed -- never stale/hardcoded ones.
      const availableModels = validated ? discovered : [];
      const activeModel = validated ? pickValidatedModel(r.primary_model, '', availableModels) : '';
      return {
        id: r.provider_id,
        label: r.label,
        provider: r.provider_type,
        hasApiKey: Boolean(r.secret_ref),
        maskedApiKey: r.masked_api_key,
        baseUrl: r.base_url,
        activeModel,
        fastModel: validated ? pickValidatedModel(r.fast_model, activeModel, availableModels) : '',
        availableModels,
        enabled: Boolean(r.enabled),
        connected: validated,
        lastValidatedAt: r.last_validated_at ?? undefined,
        lastError:
          r.last_error ??
          (Boolean(r.enabled) && !validated
            ? 'This API key has not been validated yet. Re-enter it to load its models.'
            : undefined),
      };
    });

    const primaryProv =
      providers.find((p) => p.id === settings.primary_provider_id && p.connected) ??
      providers.find((p) => p.connected) ??
      null;
    const fastProv =
      providers.find((p) => p.id === settings.fast_provider_id && p.connected) ?? primaryProv;

    const primarySlot: ModelSlotSummary | null = primaryProv
      ? {
          providerId: primaryProv.id,
          label: primaryProv.label,
          provider: primaryProv.provider,
          model:
            settings.primary_provider_id === primaryProv.id
              ? pickValidatedModel(settings.primary_model, primaryProv.activeModel, primaryProv.availableModels)
              : primaryProv.activeModel,
        }
      : null;

    const fastSlot: ModelSlotSummary | null = fastProv
      ? {
          providerId: fastProv.id,
          label: fastProv.label,
          provider: fastProv.provider,
          model:
            settings.fast_provider_id === fastProv.id
              ? pickValidatedModel(settings.fast_model, fastProv.fastModel, fastProv.availableModels)
              : fastProv.fastModel || fastProv.activeModel,
        }
      : null;

    return {
      activeProviderId: primarySlot?.providerId ?? null,
      primarySlot,
      fastSlot,
      providers,
    };
  }

  getActiveProvider(tenantId: string): StoredAiProviderRecord | null {
    this.repairNonChatModels(tenantId);
    const settings = this.getTenantSettings(tenantId);
    if (settings.primary_provider_id) {
      const explicit = this.db.db
        .prepare('SELECT * FROM ai_providers WHERE tenant_id = ? AND provider_id = ? AND enabled = 1')
        .get(tenantId, settings.primary_provider_id) as unknown as DbProviderRow | undefined;
      if (explicit && isValidatedProviderRow(explicit, parseModelList(explicit.available_models_json))) {
        const rec = this.rowToStored(explicit);
        rec.activeModel = pickValidatedModel(settings.primary_model, rec.activeModel, rec.availableModels);
        return rec;
      }
    }
    return this.firstValidatedProvider(tenantId);
  }

  /** First enabled provider whose key was validated and returned models, or null. */
  private firstValidatedProvider(tenantId: string): StoredAiProviderRecord | null {
    const rows = this.db.db
      .prepare(
        'SELECT * FROM ai_providers WHERE tenant_id = ? AND enabled = 1 AND connected = 1 ORDER BY updated_at ASC',
      )
      .all(tenantId) as unknown as DbProviderRow[];
    const row = rows.find((r) => isValidatedProviderRow(r, parseModelList(r.available_models_json)));
    if (!row) return null;
    const rec = this.rowToStored(row);
    rec.activeModel = pickValidatedModel(rec.activeModel, '', rec.availableModels);
    return rec;
  }

  getFastProvider(tenantId: string): StoredAiProviderRecord | null {
    this.repairNonChatModels(tenantId);
    const settings = this.getTenantSettings(tenantId);
    if (settings.fast_provider_id) {
      const explicit = this.db.db
        .prepare('SELECT * FROM ai_providers WHERE tenant_id = ? AND provider_id = ? AND enabled = 1')
        .get(tenantId, settings.fast_provider_id) as unknown as DbProviderRow | undefined;
      if (explicit && isValidatedProviderRow(explicit, parseModelList(explicit.available_models_json))) {
        const rec = this.rowToStored(explicit);
        rec.activeModel = pickValidatedModel(
          settings.fast_model || explicit.fast_model,
          rec.activeModel,
          rec.availableModels,
        );
        return rec;
      }
    }
    return this.getActiveProvider(tenantId);
  }

  getProviderById(tenantId: string, providerId: string): StoredAiProviderRecord | null {
    const row = this.db.db
      .prepare('SELECT * FROM ai_providers WHERE tenant_id = ? AND provider_id = ?')
      .get(tenantId, providerId) as unknown as DbProviderRow | undefined;
    return row ? this.rowToStored(row) : null;
  }

  /**
   * Other enabled, validated keys for failover: same-vendor sibling keys first (Tier 2),
   * followed by cross-vendor enabled providers for this tenant (Tier 3).
   */
  getSiblingProvidersForFailover(
    tenantId: string,
    primary: StoredAiProviderRecord,
  ): StoredAiProviderRecord[] {
    const CROSS_VENDOR_PRIORITY: Record<AiProviderType, number> = {
      google: 1,
      openai: 2,
      anthropic: 3,
      groq: 4,
      openrouter: 5,
      mistral: 6,
      ollama: 7,
      custom: 8,
    };
    const rows = this.db.db
      .prepare(
        `SELECT * FROM ai_providers
         WHERE tenant_id = ? AND provider_id != ? AND enabled = 1 AND connected = 1
         ORDER BY updated_at DESC`,
      )
      .all(tenantId, primary.id) as unknown as DbProviderRow[];
    return rows
      .filter((r) => isValidatedProviderRow(r, parseModelList(r.available_models_json)))
      .map((r) => this.rowToStored(r))
      .sort((a, b) => {
        const aSame = a.provider === primary.provider ? 0 : 1;
        const bSame = b.provider === primary.provider ? 0 : 1;
        if (aSame !== bSame) return aSame - bSame;
        const aPrio = CROSS_VENDOR_PRIORITY[a.provider] ?? 99;
        const bPrio = CROSS_VENDOR_PRIORITY[b.provider] ?? 99;
        return aPrio - bPrio;
      });
  }

  /**
   * Tries the ranked models in order (up to 5) with a tiny request and returns the first one
   * that answers. `confirmed` is true only when a model really answered; models proven
   * unavailable before it are returned so they can be dropped from the list. When no model can
   * be confirmed (all failed or the probe itself failed), the list is left untouched.
   */
  private async pickWorkingModel(
    providerType: AiProviderType,
    apiKey: string,
    baseUrl: string,
    rankedModels: string[],
  ): Promise<{ model?: string; confirmed: boolean; unavailable: string[] }> {
    // Probe in small parallel batches (instead of one model at a time) so adding a key stays
    // fast; the result still honours the ranking: the best-ranked model that answers wins.
    const BATCH_SIZE = 3;
    const unavailable: string[] = [];
    const candidates = rankedModels.slice(0, 6);
    for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
      const batch = candidates.slice(i, i + BATCH_SIZE);
      const results = await Promise.all(
        batch.map((model) =>
          this.gateway.probeModel({
            providerType,
            providerLabel: PROVIDER_DISPLAY_NAMES[providerType],
            apiKey,
            baseUrl,
            model,
          }),
        ),
      );
      for (let j = 0; j < batch.length; j += 1) {
        const model = batch[j]!;
        const result = results[j]!;
        if (result === 'available') return { model, confirmed: true, unavailable };
        if (result === 'unknown') return { model, confirmed: false, unavailable };
        unavailable.push(model);
      }
    }
    return { model: undefined, confirmed: false, unavailable };
  }

  /**
   * Called when a chat hits "model not available for this key": removes that model from the
   * provider's list and moves the provider (and the tenant's primary/fast slot) to the next
   * listed model. Returns the model that will be used next, or null if none is left.
   */
  async retireUnavailableModel(tenantId: string, providerId: string, model: string): Promise<string | null> {
    const row = this.db.db
      .prepare('SELECT * FROM ai_providers WHERE tenant_id = ? AND provider_id = ?')
      .get(tenantId, providerId) as unknown as DbProviderRow | undefined;
    if (!row) return null;
    const clean = model.replace(/^models\//, '').trim();
    let remaining = parseModelList(row.available_models_json).filter((m) => m !== clean);

    // Make sure the model we move to really answers, so the user does not hit the same error
    // again on the next message (keys often have several retired models listed).
    let next = remaining[0] ?? null;
    if (remaining.length > 0) {
      const stored = this.rowToStored(row);
      const picked = await this.pickWorkingModel(
        stored.provider,
        stored.apiKey,
        stored.baseUrl ?? '',
        remaining,
      );
      if (picked.confirmed && picked.unavailable.length > 0) {
        remaining = remaining.filter((m) => !picked.unavailable.includes(m));
      }
      next = picked.model ?? remaining[0] ?? null;
    }
    const now = new Date().toISOString();
    this.db.db
      .prepare(
        `UPDATE ai_providers
         SET available_models_json = ?,
             primary_model = CASE WHEN primary_model = ? THEN ? ELSE primary_model END,
             fast_model = CASE WHEN fast_model = ? THEN ? ELSE fast_model END,
             last_error = ?, updated_at = ?
         WHERE tenant_id = ? AND provider_id = ?`,
      )
      .run(
        JSON.stringify(remaining),
        clean,
        next ?? '',
        clean,
        next ?? '',
        `Model "${clean}" is not available for this API key.`,
        now,
        tenantId,
        providerId,
      );
    const settings = this.getTenantSettings(tenantId);
    if (settings.primary_provider_id === providerId && settings.primary_model === clean) {
      this.db.db
        .prepare('UPDATE tenant_settings SET primary_model = ?, updated_at = ? WHERE tenant_id = ?')
        .run(next ?? '', now, tenantId);
    }
    if (settings.fast_provider_id === providerId && settings.fast_model === clean) {
      this.db.db
        .prepare('UPDATE tenant_settings SET fast_model = ?, updated_at = ? WHERE tenant_id = ?')
        .run(next ?? '', now, tenantId);
    }
    return next;
  }

  async detectValidateAndSave(
    tenantId: string,
    input: z.infer<typeof DetectValidateProviderSchema>,
  ): Promise<{
    connected: boolean;
    detectedProvider: AiProviderType;
    confidence: 'prefix' | 'base-url' | 'manual';
    models: string[];
    providerRecord: StoredAiProviderRecord;
  }> {
    const existing = input.id ? this.getProviderById(tenantId, input.id) : null;
    const rawKey =
      input.apiKey.trim() && !input.apiKey.includes('••••')
        ? input.apiKey.trim()
        : (existing?.apiKey ?? '');

    const detected = detectProviderFromApiKey(rawKey, input.provider, input.baseUrl);
    if (!rawKey && detected.provider !== 'custom' && detected.provider !== 'ollama') {
      throw new Error('Provide an API key to validate and fetch available models.');
    }

    const resolvedBaseUrl = (input.baseUrl ?? detected.baseUrl ?? '').trim().replace(/\/+$/, '');
    const id =
      input.id?.trim() ||
      `ai-${detected.provider}-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;

    const rawModels = await this.gateway.listModels(detected.provider, rawKey, resolvedBaseUrl);
    let models = filterAndRankChatModels(detected.provider, rawModels);

    const requestedModel = input.activeModel?.replace(/^models\//, '').trim();
    const requestedIsUsable =
      Boolean(requestedModel) &&
      (models.length === 0 || models.includes(requestedModel!)) &&
      isChatCapableModelId(detected.provider, requestedModel!);

    // Google lists models in /models that a given key may not be allowed to use (e.g.
    // "no longer available to new users"). Pick the first model that really answers.
    let probedPrimary: string | undefined;
    if (!requestedIsUsable && detected.provider === 'google' && models.length > 0) {
      const picked = await this.pickWorkingModel(detected.provider, rawKey, resolvedBaseUrl, models);
      probedPrimary = picked.model;
      if (picked.confirmed && picked.unavailable.length > 0) {
        models = models.filter((m) => !picked.unavailable.includes(m));
      }
    }

    const chosenPrimary = requestedIsUsable
      ? requestedModel!
      : (probedPrimary ?? models[0] ?? requestedModel ?? '');
    const chosenFast = pickHeuristicFastModel(models, chosenPrimary);
    const now = new Date().toISOString();

    const secretRef = rawKey ? this.vault.writeProviderKey(tenantId, id, rawKey) : '';
    const maskedKey = rawKey ? maskSecretValue(rawKey) : '';
    const label = input.label?.trim() || PROVIDER_DISPLAY_NAMES[detected.provider];

    const settings = this.getTenantSettings(tenantId);
    const assignPrimary =
      input.setActive || input.slot === 'primary' || input.slot === 'both' || !settings.primary_provider_id;
    const assignFast =
      input.slot === 'fast' || input.slot === 'both' || !settings.fast_provider_id;

    this.db.db
      .prepare(
        `INSERT INTO ai_providers (
          provider_id, tenant_id, label, provider_type, base_url, secret_ref,
          masked_api_key, primary_model, fast_model, available_models_json,
          is_primary_slot, is_fast_slot, enabled, connected, last_validated_at, last_error, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, NULL, ?)
        ON CONFLICT(provider_id) DO UPDATE SET
          label = excluded.label,
          provider_type = excluded.provider_type,
          base_url = excluded.base_url,
          secret_ref = excluded.secret_ref,
          masked_api_key = excluded.masked_api_key,
          primary_model = excluded.primary_model,
          fast_model = excluded.fast_model,
          available_models_json = excluded.available_models_json,
          connected = 1,
          last_validated_at = excluded.last_validated_at,
          last_error = NULL,
          updated_at = excluded.updated_at`,
      )
      .run(
        id,
        tenantId,
        label,
        detected.provider,
        resolvedBaseUrl,
        secretRef,
        maskedKey,
        chosenPrimary,
        chosenFast,
        JSON.stringify(models),
        assignPrimary ? 1 : 0,
        assignFast ? 1 : 0,
        now,
        now,
      );

    if (assignPrimary) {
      this.db.db
        .prepare(
          'UPDATE tenant_settings SET primary_provider_id = ?, primary_model = ?, updated_at = ? WHERE tenant_id = ?',
        )
        .run(id, chosenPrimary, now, tenantId);
    }
    if (assignFast) {
      this.db.db
        .prepare(
          'UPDATE tenant_settings SET fast_provider_id = ?, fast_model = ?, updated_at = ? WHERE tenant_id = ?',
        )
        .run(id, chosenFast, now, tenantId);
    }

    const record: StoredAiProviderRecord = {
      id,
      label,
      provider: detected.provider,
      apiKey: rawKey,
      baseUrl: resolvedBaseUrl,
      activeModel: chosenPrimary,
      availableModels: models,
      enabled: true,
      connected: true,
      lastValidatedAt: now,
    };

    return {
      connected: true,
      detectedProvider: detected.provider,
      confidence: detected.confidence,
      models,
      providerRecord: record,
    };
  }

  updateProvider(
    tenantId: string,
    id: string,
    patch: z.infer<typeof UpdateProviderSchema>,
  ): StoredAiProviderRecord {
    const existing = this.db.db
      .prepare('SELECT * FROM ai_providers WHERE tenant_id = ? AND provider_id = ?')
      .get(tenantId, id) as unknown as DbProviderRow | undefined;
    if (!existing) throw new Error('Provider configuration not found.');

    const now = new Date().toISOString();
    const nextLabel = patch.label !== undefined ? patch.label.trim() : existing.label;
    const nextPrimaryModel =
      patch.activeModel !== undefined ? patch.activeModel.trim() : existing.primary_model;
    const nextFastModel =
      patch.fastModel !== undefined ? patch.fastModel.trim() : existing.fast_model;
    const nextBaseUrl = patch.baseUrl !== undefined ? patch.baseUrl.trim() : existing.base_url;
    const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;

    // Only models returned by this provider's validated key may be selected.
    const validatedModels = parseModelList(existing.available_models_json);
    for (const requested of [patch.activeModel, patch.fastModel]) {
      const clean = requested?.replace(/^models\//, '').trim();
      if (clean && !validatedModels.includes(clean)) {
        throw new Error(
          validatedModels.length === 0
            ? 'This API key has not returned any models yet. Re-enter the key to validate it and load its models.'
            : `Model "${clean}" is not available for this API key. Choose one of the models returned by the key.`,
        );
      }
    }

    this.db.db
      .prepare(
        `UPDATE ai_providers
         SET label = ?, primary_model = ?, fast_model = ?, base_url = ?, enabled = ?, updated_at = ?
         WHERE tenant_id = ? AND provider_id = ?`,
      )
      .run(nextLabel, nextPrimaryModel, nextFastModel, nextBaseUrl, nextEnabled, now, tenantId, id);

    const settings = this.getTenantSettings(tenantId);
    if (patch.setActive || patch.setSlot === 'primary' || patch.setSlot === 'both') {
      this.db.db
        .prepare(
          'UPDATE tenant_settings SET primary_provider_id = ?, primary_model = ?, updated_at = ? WHERE tenant_id = ?',
        )
        .run(id, nextPrimaryModel, now, tenantId);
    } else if (patch.activeModel !== undefined && settings.primary_provider_id === id) {
      this.db.db
        .prepare('UPDATE tenant_settings SET primary_model = ?, updated_at = ? WHERE tenant_id = ?')
        .run(nextPrimaryModel, now, tenantId);
    }

    if (patch.setSlot === 'fast' || patch.setSlot === 'both') {
      this.db.db
        .prepare(
          'UPDATE tenant_settings SET fast_provider_id = ?, fast_model = ?, updated_at = ? WHERE tenant_id = ?',
        )
        .run(id, patch.fastModel?.trim() || nextPrimaryModel, now, tenantId);
    } else if (patch.fastModel !== undefined && settings.fast_provider_id === id) {
      this.db.db
        .prepare('UPDATE tenant_settings SET fast_model = ?, updated_at = ? WHERE tenant_id = ?')
        .run(nextFastModel, now, tenantId);
    }

    return this.getProviderById(tenantId, id)!;
  }

  removeProvider(tenantId: string, id: string): boolean {
    const res = this.db.db
      .prepare('DELETE FROM ai_providers WHERE tenant_id = ? AND provider_id = ?')
      .run(tenantId, id);
    const removed = Number(res.changes) > 0;
    if (!removed) return false;

    this.vault.deleteProviderKey(tenantId, id);
    const settings = this.getTenantSettings(tenantId);
    const remaining = this.db.db
      .prepare('SELECT provider_id, primary_model, fast_model FROM ai_providers WHERE tenant_id = ? LIMIT 1')
      .get(tenantId) as unknown as
      | { provider_id: string; primary_model: string; fast_model: string }
      | undefined;

    const now = new Date().toISOString();
    if (settings.primary_provider_id === id) {
      this.db.db
        .prepare(
          'UPDATE tenant_settings SET primary_provider_id = ?, primary_model = ?, updated_at = ? WHERE tenant_id = ?',
        )
        .run(remaining?.provider_id ?? null, remaining?.primary_model ?? null, now, tenantId);
    }
    if (settings.fast_provider_id === id) {
      this.db.db
        .prepare(
          'UPDATE tenant_settings SET fast_provider_id = ?, fast_model = ?, updated_at = ? WHERE tenant_id = ?',
        )
        .run(
          remaining?.provider_id ?? null,
          remaining?.fast_model ?? remaining?.primary_model ?? null,
          now,
          tenantId,
        );
    }

    return true;
  }
}

// ---------------------------------------------------------------------------------------------
// Overload protection: when a model keeps answering 503 / 504 even after the gateway's retries,
// fall back to another model of the SAME provider/key (never another vendor), tell the user which
// model answered, and "cool down" the bad model for a minute so the next messages do not wait
// through three more failed attempts. Disable with LLM_MODEL_FALLBACK=false.
// ---------------------------------------------------------------------------------------------
/** How long an overloaded/stalled model is skipped before it is tried again (default 5 min). */
const MODEL_COOLDOWN_MS = (() => {
  const n = Number(process.env.LLM_MODEL_COOLDOWN_MS);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 300_000;
})();
const modelCooldownUntil = new Map<string, number>();
const freeModelInFlight = new Set<string>();

function cooldownKey(providerId: string, model: string): string {
  return `${providerId}:${model}`;
}
function isCoolingDown(providerId: string, model: string, now = Date.now()): boolean {
  const until = modelCooldownUntil.get(cooldownKey(providerId, model));
  return until !== undefined && until > now;
}
function markCoolingDown(
  providerId: string,
  model: string,
  cooldownMs = MODEL_COOLDOWN_MS,
  now = Date.now(),
): void {
  if (cooldownMs > 0) {
    modelCooldownUntil.set(cooldownKey(providerId, model), now + cooldownMs);
  }
}
function isFreeModelBusy(providerId: string, model: string): boolean {
  return model.toLowerCase().endsWith(':free') && freeModelInFlight.has(cooldownKey(providerId, model));
}
function isModelEligible(providerId: string, model: string): boolean {
  return !isCoolingDown(providerId, model) && !isFreeModelBusy(providerId, model);
}
/** Test helper. */
export function resetModelCooldowns(): void {
  modelCooldownUntil.clear();
  freeModelInFlight.clear();
}
function fallbackEnabled(): boolean {
  return process.env.LLM_MODEL_FALLBACK !== 'false';
}
function fallbackNoticeEnabled(): boolean {
  return process.env.LLM_FALLBACK_NOTICE !== 'false';
}

/** Model rounds per question (tool rounds + the final answer round). LLM_MAX_TURNS=2..10. */
const DEFAULT_MAX_TURNS = (() => {
  const n = Number(process.env.LLM_MAX_TURNS);
  return Number.isFinite(n) && n >= 2 ? Math.min(10, Math.floor(n)) : 6;
})();

/** Added to the system prompt for the forced last round, when the model may no longer call tools. */
export const FINAL_ANSWER_INSTRUCTION =
  'FINAL ANSWER STEP: you cannot call any more tools now. Using ONLY the tool results already in ' +
  "this conversation, write the complete answer to the user's latest question (key numbers, a short " +
  'table, and a ```chart block if a comparison or trend was asked for). If some requested data was ' +
  'not available, say so in one line and present the closest data you did get. Do not describe ' +
  'which tools you would call next.';

/** Shown only when the model returns no text even after the forced final round. */
export function buildNoAnswerFallback(executions: ToolExecutionSummary[]): string {
  const ok = executions.filter((e) => e.status === 'success' || e.status === 'fallback_rag').length;
  const names = [...new Set(executions.map((e) => e.toolName))].slice(0, 5).join(', ');
  return (
    `I ran ${executions.length} data lookup${executions.length === 1 ? '' : 's'} ` +
    `(${ok} succeeded: ${names}), but the model did not write an answer from the results. ` +
    'Please ask again, ask a narrower question, or switch to a stronger model in the header.'
  );
}

const DEFAULT_TURN_WALL_CLOCK_MS = (() => {
  const n = Number(process.env.LLM_TURN_BUDGET_MS);
  return Number.isFinite(n) && n >= 5_000 ? Math.min(300_000, Math.floor(n)) : 45_000;
})();

function canonicalJson(val: unknown): string {
  if (val === null || val === undefined || typeof val !== 'object') {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return `[${val.map(canonicalJson).join(',')}]`;
  }
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

function isCacheableReadCall(name: string, args: Record<string, unknown>): boolean {
  const lower = name.toLowerCase();
  if (/^(create|update|delete|remove|patch|put|post|send|approve|reject|cancel|write|insert|upsert)/.test(lower)) {
    return false;
  }
  if (lower === 'execute_api') {
    const method = String(args.method ?? '').trim().toUpperCase();
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return false;
  }
  return true;
}

export async function executeProviderChat(params: {
  gateway?: LlmGateway;
  provider: StoredAiProviderRecord;
  siblingProviders?: StoredAiProviderRecord[];
  message: string;
  systemInstruction: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  resumeMessages?: UnifiedLlmMessage[];
  tools: ProviderToolDeclaration[];
  /** Sampling temperature for every model turn of this run. Defaults to 0.15 (factual mode)
   *  when tools are attached, otherwise 0.4. Fixed for the whole run so the final summarizing
   *  turn (sent without tools once the tool-call cap is hit) stays in factual mode. */
  temperature?: number;
  maxTokens?: number;
  maxToolCallsPerTurn?: number;
  maxWallClockMs?: number;
  onTokenDelta?: (delta: string) => void;
  /** Called before a MAX_TOKENS retry re-streams a turn, so the client can clear partial text. */
  onStreamReset?: () => void;
  /** Emits granular phase notifications during streaming turns. */
  onPhaseStatus?: (phase: 'llm' | 'tool' | 'fallback', detail: string) => void;
  /** Cancels the whole run (model turns and further tool rounds). */
  signal?: AbortSignal;
  onLlmTurnSpan?: (info: {
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    finishReason: string;
  }) => void;
  runToolsInParallel: (
    calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
  ) => Promise<ToolExecutionBatch>;
}): Promise<{
  text: string;
  model: string;
  /** Provider record actually used (differs from the requested one after sibling-key failover). */
  providerId?: string;
  providerLabel: string;
  usage: { inputTokens: number; outputTokens: number };
  finishReason: string;
  toolExecutions: ToolExecutionSummary[];
  hitlRequired?: boolean;
  pendingCalls?: UnifiedToolCall[];
  messagesState?: UnifiedLlmMessage[];
  timings?: {
    llmMs: number;
    toolsMs: number;
    failoverCount: number;
    dedupedTools: number;
  };
}> {
  const gateway = params.gateway ?? new LlmGateway();
  const maxToolCallsCap = Math.min(8, Math.max(1, params.maxToolCallsPerTurn ?? 8));
  const clampedMaxTokens = clampMaxOutputTokens(params.maxTokens, DEFAULT_MAX_OUTPUT_TOKENS);
  const maxTurns = DEFAULT_MAX_TURNS;
  const wallClockBudgetMs = params.maxWallClockMs ?? DEFAULT_TURN_WALL_CLOCK_MS;
  const chatStartedAt = Date.now();
  const allExecutions: ToolExecutionSummary[] = [];
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalToolCallsExecuted = 0;
  let lastFinishReason = 'stop';
  let activeProvider = params.provider;
  let activeModelForRun = params.provider.activeModel.replace(/^models\//, '').trim();
  let fellBackFrom: string | undefined;
  let failoverCount = 0;
  let llmMs = 0;
  let toolsMs = 0;
  let dedupedTools = 0;
  const runTemperature = params.temperature ?? (params.tools.length > 0 ? 0.15 : 0.4);
  const toolResultCache = new Map<string, string>();

  let maxTokensRetryUsed = false;
  // Reasoning models (gpt-oss, o-series, DeepSeek R1, Nemotron "reasoning" models, ...) spend
  // output budget on hidden chain-of-thought before the visible answer. With several SAP tool
  // results to digest, the default 1536-token budget is often used up by that hidden reasoning
  // alone, so the visible answer comes back empty even on a normal (non-truncated) finish. Start
  // these models with a larger floor whenever tools are in play.
  // Cap at 3072 on OpenRouter/Groq to respect tight credit reservations and TPM limits;
  // finishReason === 'length' still retries higher when needed.
  const reasoningFloorTarget =
    activeProvider.provider === 'openrouter' || activeProvider.provider === 'groq' ? 3072 : 6000;
  const reasoningFloor =
    params.tools.length > 0 && isReasoningHeavyModel(activeModelForRun)
      ? clampMaxOutputTokens(reasoningFloorTarget)
      : 0;
  let currentMaxTokens = Math.max(clampedMaxTokens, reasoningFloor);
  // Per-round options read by callModel (set before each round).
  let turnToolChoice: 'auto' | 'none' = 'auto';
  let turnSystemSuffix = '';

  const callModel = async (
    targetProvider: StoredAiProviderRecord,
    model: string,
    messagesForTurn: UnifiedLlmMessage[],
    toolsForTurn: ProviderToolDeclaration[],
    maxAttempts?: number,
  ) => {
    const isFree = model.toLowerCase().endsWith(':free');
    const slotKey = cooldownKey(targetProvider.id, model);
    if (isFree) freeModelInFlight.add(slotKey);
    try {
      return await gateway.invokeTurn({
        providerType: targetProvider.provider,
        providerLabel: targetProvider.label,
        apiKey: targetProvider.apiKey,
        baseUrl: targetProvider.baseUrl ?? '',
        model,
        systemInstruction: turnSystemSuffix
          ? `${params.systemInstruction}\n\n${turnSystemSuffix}`
          : params.systemInstruction,
        messages: messagesForTurn,
        tools: toolsForTurn,
        ...(toolsForTurn.length > 0 && turnToolChoice === 'none' ? { toolChoice: 'none' as const } : {}),
        maxTokens: currentMaxTokens,
        temperature: runTemperature,
        onTokenDelta: params.onTokenDelta,
        signal: params.signal,
        ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      });
    } finally {
      if (isFree) freeModelInFlight.delete(slotKey);
    }
  };

  /** Other models on the same key, best-ranked first, skipping cooled-down or busy :free ones. */
  const alternativeModels = (targetProvider: StoredAiProviderRecord, currentModel: string): string[] =>
    (targetProvider.availableModels ?? [])
      .map((m) => m.replace(/^models\//, '').trim())
      .filter((m, i, arr) => m && m !== currentModel && arr.indexOf(m) === i)
      .filter((m) => isModelEligible(targetProvider.id, m))
      .slice(0, 2);

  const invokeModelTurn = async (
    messagesForTurn: UnifiedLlmMessage[],
    toolsForTurn: ProviderToolDeclaration[],
  ) => {
    throwIfAborted(params.signal);
    try {
      // Skip any model currently in cooldown or busy on a :free concurrency slot.
      if (fallbackEnabled() && !isModelEligible(activeProvider.id, activeModelForRun)) {
        const alt = alternativeModels(activeProvider, activeModelForRun)[0];
        if (alt) {
          fellBackFrom = fellBackFrom ?? activeModelForRun;
          activeModelForRun = alt;
          failoverCount += 1;
        } else {
          for (const sibling of params.siblingProviders ?? []) {
            const sibModel = [sibling.activeModel, ...(sibling.availableModels ?? [])]
              .map((m) => m.replace(/^models\//, '').trim())
              .find((m) => Boolean(m) && isModelEligible(sibling.id, m));
            if (sibModel) {
              fellBackFrom = fellBackFrom ?? activeModelForRun;
              activeProvider = sibling;
              activeModelForRun = sibModel;
              failoverCount += 1;
              break;
            }
          }
        }
      }
      try {
        return await callModel(activeProvider, activeModelForRun, messagesForTurn, toolsForTurn);
      } catch (err) {
        const isTransient = err instanceof ProviderTransientError;
        const isRateLimit = err instanceof RateLimitError;
        if ((!isTransient && !isRateLimit) || !fallbackEnabled()) throw err;

        markCoolingDown(
          activeProvider.id,
          activeModelForRun,
          isRateLimit ? extractRetryWaitMs(err) : MODEL_COOLDOWN_MS,
        );

        // Tier 1: Same provider key, alternate non-cooled-down model.
        for (const alt of alternativeModels(activeProvider, activeModelForRun)) {
          throwIfAborted(params.signal);
          params.onPhaseStatus?.('fallback', `Switching to ${alt}...`);
          try {
            const out = await callModel(activeProvider, alt, messagesForTurn, toolsForTurn, 2);
            fellBackFrom = fellBackFrom ?? activeModelForRun;
            activeModelForRun = alt;
            failoverCount += 1;
            return out;
          } catch (altErr) {
            if (altErr instanceof ProviderTransientError) {
              markCoolingDown(activeProvider.id, alt, MODEL_COOLDOWN_MS);
              continue;
            }
            if (altErr instanceof RateLimitError) {
              markCoolingDown(activeProvider.id, alt, extractRetryWaitMs(altErr));
              continue;
            }
            throw altErr;
          }
        }

        // Tier 2 (same-vendor sibling keys) & Tier 3 (cross-vendor enabled providers for tenant).
        for (const sibling of params.siblingProviders ?? []) {
          const sibModels = [sibling.activeModel, ...(sibling.availableModels ?? [])]
            .map((m) => m.replace(/^models\//, '').trim())
            .filter((m, i, arr) => Boolean(m) && arr.indexOf(m) === i)
            .filter((m) => isModelEligible(sibling.id, m))
            .slice(0, 2);
          for (const sibModel of sibModels) {
            throwIfAborted(params.signal);
            params.onPhaseStatus?.('fallback', `Switching to ${sibling.label} (${sibModel})...`);
            try {
              const out = await callModel(sibling, sibModel, messagesForTurn, toolsForTurn, 2);
              fellBackFrom = fellBackFrom ?? activeModelForRun;
              activeProvider = sibling;
              activeModelForRun = sibModel;
              failoverCount += 1;
              return out;
            } catch (sibErr) {
              if (sibErr instanceof ProviderTransientError) {
                markCoolingDown(sibling.id, sibModel, MODEL_COOLDOWN_MS);
                continue;
              }
              if (sibErr instanceof RateLimitError) {
                markCoolingDown(sibling.id, sibModel, extractRetryWaitMs(sibErr));
                continue;
              }
              throw sibErr;
            }
          }
        }

        throw err; // every candidate was overloaded/exhausted: surface the friendly error
      }
    } catch (err) {
      if (err instanceof ModelAvailabilityError) {
        throw new ModelAvailabilityError(
          err.statusCode,
          activeModelForRun,
          `Model "${activeModelForRun}" is not available for this API key (${err.message}). Select a different model in the header or add another key in Settings.`,
        );
      }
      throw err;
    }
  };

  const messages: UnifiedLlmMessage[] = params.resumeMessages
    ? [...params.resumeMessages]
    : [
        ...(params.history ?? []).map((h) => ({
          role: h.role,
          content: h.content,
        })),
        { role: 'user', content: params.message },
      ];

  let finalText = '';

  for (let turn = 0; turn < maxTurns; turn += 1) {
    const budgetExhausted =
      turn > 0 && allExecutions.length > 0 && Date.now() - chatStartedAt >= wallClockBudgetMs;
    // The last allowed round, a used-up tool budget or an expired time budget all make this the
    // FINAL round: tools stay declared (providers such as OpenRouter validate the earlier tool
    // calls against them) but tool_choice is 'none', so the model must write its answer.
    // Before this fix the loop could spend every round on tool calls and return empty text.
    const finalTurn =
      params.tools.length > 0 &&
      turn > 0 &&
      (totalToolCallsExecuted >= maxToolCallsCap || budgetExhausted || turn === maxTurns - 1);
    const toolsForTurn = params.tools;
    turnToolChoice = finalTurn ? 'none' : 'auto';
    turnSystemSuffix = finalTurn ? FINAL_ANSWER_INSTRUCTION : '';
    const runTurn = async () => {
      const turnStarted = Date.now();
      params.onPhaseStatus?.(
        'llm',
        toolsForTurn.length > 0 && !finalTurn
          ? `Thinking with ${activeModelForRun}...`
          : `Writing final answer...`,
      );
      const out = await invokeModelTurn(messages, toolsForTurn);
      const dur = Date.now() - turnStarted;
      llmMs += dur;
      totalInputTokens += out.usage.inputTokens;
      totalOutputTokens += out.usage.outputTokens;
      params.onLlmTurnSpan?.({
        model: activeModelForRun,
        inputTokens: out.usage.inputTokens,
        outputTokens: out.usage.outputTokens,
        durationMs: dur,
        finishReason: out.finishReason,
      });
      return out;
    };

    let res = await runTurn();
    // Some providers ignore tool_choice "none"; tool calls in the final round are dropped.
    if (finalTurn && res.toolCalls.length > 0) res = { ...res, toolCalls: [] };

    // MAX_TOKENS: retry this turn ONCE per run with an expanded budget (within caps) instead of
    // returning a truncated or empty answer. Thinking models often spend the whole budget
    // before writing any text.
    if (isMaxTokensFinish(res.finishReason) && res.toolCalls.length === 0 && !maxTokensRetryUsed) {
      const expanded = expandedOutputBudget(currentMaxTokens);
      if (expanded > currentMaxTokens) {
        maxTokensRetryUsed = true;
        currentMaxTokens = expanded;
        if (res.text && params.onTokenDelta) params.onStreamReset?.();
        res = await runTurn();
        if (finalTurn && res.toolCalls.length > 0) res = { ...res, toolCalls: [] };
      }
    }

    // Still truncated after the same model's own retry: hand the partial answer to OTHER
    // connected models (same key's alternates, then sibling keys) and have each continue where
    // the last one stopped, instead of cutting the answer off. Bounded to MAX_CONTINUATION_HOPS
    // extra calls so a genuinely huge answer cannot run away in cost or latency.
    let continuedWithOtherModel = false;
    if (isMaxTokensFinish(res.finishReason) && res.toolCalls.length === 0 && res.text.trim()) {
      const triedThisRun = new Set<string>([`${activeProvider.id}:${activeModelForRun}`]);
      let combinedText = res.text;
      let hop = 0;
      while (hop < MAX_CONTINUATION_HOPS) {
        const candidates: Array<{ provider: StoredAiProviderRecord; model: string }> = [
          ...alternativeModels(activeProvider, activeModelForRun).map((model) => ({
            provider: activeProvider,
            model,
          })),
          ...(params.siblingProviders ?? []).flatMap((sibling) =>
            [sibling.activeModel, ...(sibling.availableModels ?? [])]
              .map((m) => m.replace(/^models\//, '').trim())
              .filter((m, i, arr) => Boolean(m) && arr.indexOf(m) === i)
              .map((model) => ({ provider: sibling, model })),
          ),
        ].filter(
          (c) => !triedThisRun.has(`${c.provider.id}:${c.model}`) && !isCoolingDown(c.provider.id, c.model),
        );
        const next = candidates[0];
        if (!next) break;
        triedThisRun.add(`${next.provider.id}:${next.model}`);
        hop += 1;

        const continuationBudget = isReasoningHeavyModel(next.model)
          ? Math.max(currentMaxTokens, clampMaxOutputTokens(6000))
          : currentMaxTokens;
        currentMaxTokens = continuationBudget; // callModel reads this closure variable at call time
        params.onPhaseStatus?.('fallback', `Output limit reached, continuing with ${next.model}...`);
        const continuationMessages: UnifiedLlmMessage[] = [
          ...messages,
          { role: 'assistant', content: combinedText },
          {
            role: 'user',
            content:
              'Your answer above was cut off by an output-length limit, mid-way through. ' +
              'Continue writing it from exactly where it stopped. Do not repeat or restate ' +
              'anything already written above, and do not re-introduce the answer.',
          },
        ];
        throwIfAborted(params.signal);
        try {
          const started = Date.now();
          const out = await callModel(next.provider, next.model, continuationMessages, [], 2);
          const dur = Date.now() - started;
          llmMs += dur;
          totalInputTokens += out.usage.inputTokens;
          totalOutputTokens += out.usage.outputTokens;
          params.onLlmTurnSpan?.({
            model: next.model,
            inputTokens: out.usage.inputTokens,
            outputTokens: out.usage.outputTokens,
            durationMs: dur,
            finishReason: out.finishReason,
          });
          if (!out.text.trim()) break; // this model had nothing to add either; stop handing off
          combinedText = `${combinedText}${out.text}`;
          activeProvider = next.provider;
          activeModelForRun = next.model;
          failoverCount += 1;
          continuedWithOtherModel = true;
          res = { ...res, text: combinedText, finishReason: out.finishReason, toolCalls: [] };
          if (!isMaxTokensFinish(out.finishReason)) break; // finished normally: no more hops needed
        } catch {
          break; // this candidate failed outright; stop handing off rather than throwing mid-answer
        }
      }
    }
    lastFinishReason = res.finishReason;

    if (isMaxTokensFinish(res.finishReason) && res.toolCalls.length === 0) {
      if (!res.text) {
        throw new Error(
          `The model used its whole output budget (${currentMaxTokens} tokens) without producing ` +
            'an answer. Ask for a shorter answer, or choose a model with a larger output limit.',
        );
      }
      const notice = `\n\n_(Answer stopped at the ${currentMaxTokens}-token output limit, even after handing off to another model. Ask me to continue for the rest.)_`;
      res = { ...res, text: `${res.text}${notice}` };
      params.onTokenDelta?.(notice);
    } else if (continuedWithOtherModel && res.text) {
      // The hand-off actually finished the answer: say so plainly, since a different model wrote
      // the end of it (and each extra model call has its own cost on the active key).
      const notice = `\n\n_(Output limit reached partway through; ${activeModelForRun} finished writing the answer.)_`;
      res = { ...res, text: `${res.text}${notice}` };
      params.onTokenDelta?.(notice);
    }

    if (res.text) {
      finalText = res.text;
    }

    if (res.toolCalls.length === 0) {
      // The adapter itself already streamed/emitted this turn's text via onTokenDelta above --
      // do not re-emit finalText here, or it would be duplicated in the SSE stream.
      break;
    }

    const remainingBudget = maxToolCallsCap - totalToolCallsExecuted;
    if (remainingBudget <= 0) {
      const capNotice =
        'Tool execution limit reached for this turn. Summarizing results gathered so far.';
      finalText = finalText || capNotice;
      if (params.onTokenDelta) params.onTokenDelta(finalText);
      break;
    }

    const allowedCalls = res.toolCalls.slice(0, remainingBudget);
    totalToolCallsExecuted += allowedCalls.length;

    messages.push({
      role: 'assistant',
      content: res.text || null,
      toolCalls: allowedCalls,
    });

    throwIfAborted(params.signal);
    const toExecute: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
    const dedupedByCallId = new Map<string, string>();
    for (const c of allowedCalls) {
      if (isCacheableReadCall(c.name, c.arguments)) {
        const key = `${c.name}::${canonicalJson(c.arguments)}`;
        const cached = toolResultCache.get(key);
        if (cached !== undefined) {
          dedupedByCallId.set(c.id, cached);
          dedupedTools += 1;
          continue;
        }
      }
      toExecute.push(c);
    }

    if (toExecute.length > 0) {
      params.onPhaseStatus?.(
        'tool',
        `Running ${toExecute.map((c) => c.name).slice(0, 3).join(', ')}...`,
      );
    }

    const toolTurnStarted = Date.now();
    const batch: ToolExecutionBatch =
      toExecute.length > 0
        ? await params.runToolsInParallel(toExecute)
        : { resultsByCallId: [], executions: [] };
    toolsMs += Date.now() - toolTurnStarted;
    allExecutions.push(...batch.executions);

    if (batch.hitlPendingCalls && batch.hitlPendingCalls.length > 0) {
      return {
        text: finalText || 'Approval required before executing state-changing action(s).',
        model: activeModelForRun,
        providerId: activeProvider.id,
        providerLabel: activeProvider.label,
        usage: {
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
        },
        finishReason: 'hitl_required',
        toolExecutions: allExecutions,
        hitlRequired: true,
        pendingCalls: batch.hitlPendingCalls,
        messagesState: messages,
        timings: { llmMs, toolsMs, failoverCount, dedupedTools },
      };
    }

    const freshByCallId = new Map(batch.resultsByCallId.map((r) => [r.callId, r]));
    const execStatusByCallId = new Map(batch.executions.map((e) => [e.callId, e.status]));

    for (const c of allowedCalls) {
      const fresh = freshByCallId.get(c.id);
      if (fresh) {
        if (isCacheableReadCall(c.name, c.arguments) && execStatusByCallId.get(c.id) === 'success') {
          toolResultCache.set(`${c.name}::${canonicalJson(c.arguments)}`, fresh.serialized);
        }
        messages.push({
          role: 'tool',
          toolCallId: fresh.callId,
          toolName: fresh.name,
          content: fresh.serialized,
        });
      } else {
        const cachedSerialized = dedupedByCallId.get(c.id) ?? '{}';
        messages.push({
          role: 'tool',
          toolCallId: c.id,
          toolName: c.name,
          content: cachedSerialized,
        });
      }
    }
  }

  // Safety net: tools ran but no text came back (e.g. the model returned an empty final round).
  // One rescue round WITHOUT tool declarations, then a clear message instead of an empty reply.
  if (!finalText.trim() && allExecutions.length > 0) {
    throwIfAborted(params.signal);
    turnToolChoice = 'auto';
    turnSystemSuffix = FINAL_ANSWER_INSTRUCTION;
    // Reasoning models can also burn the ENTIRE budget on hidden chain-of-thought on this very
    // rescue round. If so, expand the budget once (same mechanism as the in-loop MAX_TOKENS
    // retry) before giving up, rather than reporting no answer at all.
    if (!maxTokensRetryUsed) {
      const expanded = expandedOutputBudget(currentMaxTokens);
      if (expanded > currentMaxTokens) {
        maxTokensRetryUsed = true;
        currentMaxTokens = expanded;
      }
    }
    try {
      params.onPhaseStatus?.('llm', 'Writing final answer...');
      const runRescue = async () => {
        const started = Date.now();
        const out = await invokeModelTurn(messages, []);
        const dur = Date.now() - started;
        llmMs += dur;
        totalInputTokens += out.usage.inputTokens;
        totalOutputTokens += out.usage.outputTokens;
        params.onLlmTurnSpan?.({
          model: activeModelForRun,
          inputTokens: out.usage.inputTokens,
          outputTokens: out.usage.outputTokens,
          durationMs: dur,
          finishReason: out.finishReason,
        });
        return out;
      };
      let out = await runRescue();
      // Truncated by the token budget (not just "no text"): expand once more and retry this
      // same rescue round, instead of accepting a truncated/empty answer.
      if (isMaxTokensFinish(out.finishReason) && !out.text.trim()) {
        const expanded = expandedOutputBudget(currentMaxTokens);
        if (expanded > currentMaxTokens) {
          currentMaxTokens = expanded;
          out = await runRescue();
        }
      }
      lastFinishReason = out.finishReason;
      if (out.text.trim()) finalText = out.text; // already streamed by the adapter
    } catch (err) {
      if (params.signal?.aborted) throw err;
      // fall through to the plain-language fallback below
    }
    if (!finalText.trim()) {
      finalText = buildNoAnswerFallback(allExecutions);
      params.onTokenDelta?.(finalText);
    }
  }

  if (fellBackFrom && fallbackNoticeEnabled() && finalText) {
    const notice = `\n\n_(${fellBackFrom} was overloaded, so this answer came from ${activeModelForRun}.)_`;
    finalText += notice;
    params.onTokenDelta?.(notice);
  }

  return {
    text: finalText,
    model: activeModelForRun,
    providerId: activeProvider.id,
    providerLabel: activeProvider.label,
    usage: {
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
    },
    finishReason: lastFinishReason,
    toolExecutions: allExecutions,
    timings: { llmMs, toolsMs, failoverCount, dedupedTools },
  };
}
