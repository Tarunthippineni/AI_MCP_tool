import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import cors from 'cors';
import { z } from 'zod';
import {
  AiProvidersManager,
  DetectValidateProviderSchema,
  executeProviderChat,
  type ProviderToolDeclaration,
  type ToolExecutionSummary,
  UpdateProviderSchema,
} from './aiProviders.js';
import {
  AuthManager,
  extractRequestMetadata,
  LoginSchema,
  OAuthExchangeSchema,
  parseSessionTokenFromRequest,
  PinLoginSchema,
  RegisterSchema,
  SESSION_COOKIE_NAME,
  UpdateProfileSchema,
} from './authManager.js';
import type { ToolAccessMode } from './contracts.js';
import {
  DataApiInputSchema,
  DataApiManager,
  sanitizeToolIdentifier,
} from './dataApiManager.js';
import { WorkspaceDb } from './db.js';
import { toUserFriendlyError } from './errorUtils.js';
import {
  ENV_TENANT_DAILY_TOKENS,
  ENV_USER_DAILY_TOKENS,
  enforceRateLimit,
  getQuotaSettings,
  getQuotaStatus,
  recordTokenUsage,
  resetTokenUsage,
  updateQuotaSettings,
  redactToolArgs,
  wrapUntrustedData,
} from './guardrails.js';
import { HotCache } from './hotCache.js';
import {
  clampMaxOutputTokens,
  DEFAULT_MAX_OUTPUT_TOKENS,
  isDeprecatedModelId,
  ModelAvailabilityError,
  type UnifiedLlmMessage,
} from './llmGateway.js';
import {
  IngestMcpFilesSchema,
  McpManager,
  McpServerUpsertSchema,
} from './mcpManager.js';
import {
  formatFreshnessHHMM,
  normalizeToMediatorRecords,
  RestDataApiSyncAdapter,
} from './mediatorRag.js';
import { ProviderTransientError, RateLimitError, isAbortError } from './llmErrors.js';
import { MemoryWorker } from './memoryWorker.js';
import { buildGroundedSystemPrompt } from './prompts/groundedSystemPrompt.js';
import { buildWorkspaceManifest, collectSyncStats } from './prompts/workspaceManifest.js';
import { ANALYZE_RECORDS_DECLARATION, analyzeRecords } from './retrieval/analyzeRecords.js';
import {
  createEmbeddingProvider,
  GeminiEmbeddingProvider,
  type EmbeddingProvider,
} from './retrieval/embeddings.js';
import { AnswerCache, canonicalToolArgs, isCacheableQuestion } from './answerCache.js';
import { CHARTS_SKILL_NAME, seedBuiltInSkills } from './builtInSkills.js';
import {
  buildGatewayCatalogBlock,
  buildSapGatewayRules,
  hasGoodsReceiptApi,
  isGatewayToolSet,
  type GatewayServerInfo,
} from './prompts/gatewayPrompt.js';
import { isTrivialGreeting, selectToolsForTurn, type RoutableTool } from './retrieval/toolRouter.js';
import { shapeToolPayload } from './retrieval/toolResultShaper.js';
import { detectAndConnectSource } from './connections/detectConnection.js';
import { allocateHistoryBudget } from '../src/lib/historyBudget.js';
import { SecurityVault } from './securityVault.js';
import { SkillsManager, SkillUpsertSchema } from './skillsManager.js';
import { GenAiTelemetry } from './telemetry.js';

function loadDotEnv() {
  const envPath = resolve(process.cwd(), '.env');
  if (!existsSync(envPath)) return;
  const content = readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
    if (key && !(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadDotEnv();

const PORT = Number(process.env.PORT ?? 3005);

const allowedOrigins = (
  process.env.ALLOWED_ORIGINS ||
  'http://localhost:5174,http://127.0.0.1:5174,http://localhost:3005,http://127.0.0.1:3005'
)
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const corsMiddleware = cors({
  origin(origin, callback) {
    if (!origin) {
      callback(null, true);
      return;
    }
    if (
      allowedOrigins.includes(origin) ||
      /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(origin)
    ) {
      callback(null, true);
      return;
    }
    callback(new Error('Origin not allowed by workspace CORS policy.'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
});

function runCors(req: IncomingMessage, res: ServerResponse): Promise<void> {
  return new Promise((resolveCors, rejectCors) => {
    corsMiddleware(req, res, (err?: unknown) => {
      if (err) {
        rejectCors(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      resolveCors();
    });
  });
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const MAX_BODY_BYTES = 26 * 1024 * 1024;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error('Request payload exceeds the 26 MB size limit.');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? (JSON.parse(text) as unknown) : {};
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string | string[]> = {},
) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function setSessionCookieHeader(
  req: IncomingMessage,
  token: string,
  maxAgeSec = 60 * 60 * 24 * 7,
): string {
  const proto = req.headers['x-forwarded-proto'];
  const isSecure = proto === 'https';
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSec}${isSecure ? '; Secure' : ''}`;
}

const ChatRequestSchema = z.object({
  message: z.string().min(1, 'Message cannot be empty.'),
  threadId: z.string().max(120).optional().default('default'),
  providerId: z.string().optional(),
  model: z.string().optional(),
  maxTokens: z.number().int().min(128).max(4096).optional(),
  systemInstruction: z.string().optional(),
  history: z
    .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string() }))
    .optional(),
  contextJson: z.string().optional(),
});

/** Chat error body for /api/chat and the SSE `error` event; typed 429s carry retry hints. */
function chatErrorPayload(err: unknown): Record<string, unknown> {
  const error = toUserFriendlyError(
    err,
    'Unable to complete the AI chat request. Please check your provider and try again.',
  );
  if (err instanceof RateLimitError) {
    return {
      error,
      code: err.code,
      scope: err.scope,
      ...(err.retryAfterSeconds !== undefined ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
    };
  }
  if (err instanceof ProviderTransientError) {
    // Temporary provider problem (503 high demand / 504 deadline): the UI can offer "Retry".
    return { error, code: err.code, retryable: true, attempts: err.attempts };
  }
  if (err instanceof ModelAvailabilityError) {
    // Lets the browser swap its selected model immediately (header + next request).
    return {
      error: err.message || error,
      code: 'model_unavailable',
      unavailableModel: err.modelId,
      ...(err.replacement
        ? {
            providerId: err.replacement.providerId,
            providerLabel: err.replacement.providerLabel,
            nextModel: err.replacement.model,
          }
        : {}),
    };
  }
  return { error };
}

export interface AppServerContext {
  vault: SecurityVault;
  db: WorkspaceDb;
  hotCache: HotCache;
  auth: AuthManager;
  aiProviders: AiProvidersManager;
  dataApis: DataApiManager;
  mcp: McpManager;
  skills: SkillsManager;
  memoryWorker: MemoryWorker;
  telemetry: GenAiTelemetry;
  answerCache: AnswerCache;
  /** Gemini embedding provider for the tenant's connected Google key, or null (hash fallback). */
  resolveEmbedder: (tenantId: string) => EmbeddingProvider | null;
}

export function createAppContext(baseDir = process.cwd()): AppServerContext {
  const vault = new SecurityVault(baseDir);
  const db = new WorkspaceDb(vault);
  const hotCache = new HotCache();
  const aiProviders = new AiProvidersManager(vault, db);
  const skills = new SkillsManager(db);
  const memoryWorker = new MemoryWorker(db, hotCache, aiProviders);

  // One Gemini embedding client per API key (memory + answer cache use real semantic vectors).
  const embedderByKey = new Map<string, EmbeddingProvider>();
  const resolveEmbedder = (tenantId: string): EmbeddingProvider | null => {
    if (process.env.VITEST || process.env.MEMORY_EMBEDDINGS === 'hash') return null;
    const google = aiProviders
      .getPublicState(tenantId)
      .providers.find((p) => p.provider === 'google' && p.enabled && p.connected);
    const full = google ? aiProviders.getProviderById(tenantId, google.id) : null;
    const key = full?.apiKey?.trim();
    if (!key) return null;
    let emb = embedderByKey.get(key);
    if (!emb) {
      emb = new GeminiEmbeddingProvider(key);
      embedderByKey.set(key, emb);
    }
    return emb;
  };
  memoryWorker.setEmbeddingResolver(resolveEmbedder);

  // Built-in skills (charts & analytics) are added once per tenant; users can edit or disable them.
  try {
    if (!process.env.VITEST && process.env.BUILTIN_SKILLS !== 'false') seedBuiltInSkills(skills, db);
  } catch (err) {
    console.warn(`[skills] built-in skill seeding skipped: ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    vault,
    db,
    hotCache,
    auth: new AuthManager(vault, db),
    aiProviders,
    dataApis: new DataApiManager(vault, db),
    mcp: new McpManager(vault, db),
    skills,
    memoryWorker,
    telemetry: new GenAiTelemetry(),
    answerCache: new AnswerCache(),
    resolveEmbedder,
  };
}

export function buildUnifiedWorkspaceSnapshot(ctx: AppServerContext, tenantId = 'tenant-default') {
  const aiState = ctx.aiProviders.getPublicState(tenantId);
  const dataApis = ctx.dataApis.listPublicDataApis(tenantId);
  const mcpServers = ctx.mcp.listPublicServers(tenantId);
  const activeProvider = ctx.aiProviders.getActiveProvider(tenantId);
  const skillsCount = ctx.skills.listSkills(tenantId).filter((s) => s.is_active).length;
  const medRow = ctx.db.db
    .prepare('SELECT COUNT(*) AS cnt FROM mediator_records WHERE tenant_id = ?')
    .get(tenantId) as unknown as { cnt: number } | undefined;

  const connectedCount =
    aiState.providers.filter((p) => p.connected && p.enabled).length +
    dataApis.filter((d) => d.connected && d.enabled).length +
    mcpServers.filter((m) => m.connected && m.enabled).length;

  let ragContext = ctx.vault.getState().ragContext;
  const row = ctx.db.db
    .prepare('SELECT rag_context FROM tenant_settings WHERE tenant_id = ?')
    .get(tenantId) as { rag_context: string } | undefined;
  if (row?.rag_context) ragContext = row.rag_context;

  return {
    aiProviders: aiState,
    activeProvider: aiState.primarySlot
      ? {
          id: aiState.primarySlot.providerId,
          label: aiState.primarySlot.label,
          provider: aiState.primarySlot.provider,
          model: aiState.primarySlot.model,
        }
      : activeProvider
        ? {
            id: activeProvider.id,
            label: activeProvider.label,
            provider: activeProvider.provider,
            model: activeProvider.activeModel,
          }
        : null,
    dataApis,
    mcpServers,
    skillsCount,
    mediatorCount: medRow?.cnt ?? 0,
    ragContext,
    connectedCount,
  };
}

export function createRequestHandler(ctx: AppServerContext) {
  return async function handleApiRequest(req: IncomingMessage, res: ServerResponse) {
    try {
      await runCors(req, res);
    } catch (err) {
      sendJson(res, 403, { error: toUserFriendlyError(err, 'CORS origin denied.') });
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;

    // ------------------------------------------------------------------
    // 1. Public Health & Authentication Endpoints
    // ------------------------------------------------------------------
    if (req.method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        encryptedVault: true,
        secureDir: '.secure',
        storageReady: true,
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/auth/session') {
      const token = parseSessionTokenFromRequest(req);
      const user = ctx.auth.validateSession(token);
      sendJson(res, 200, {
        authenticated: Boolean(user),
        user,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/auth/login') {
      try {
        const parsed = LoginSchema.parse(await readJsonBody(req));
        const meta = extractRequestMetadata(req);
        const { user, sessionToken } = ctx.auth.loginWithPassword(
          parsed.identifier,
          parsed.password,
          meta,
        );
        sendJson(
          res,
          200,
          { authenticated: true, user, sessionToken },
          { 'Set-Cookie': setSessionCookieHeader(req, sessionToken) },
        );
      } catch (err) {
        sendJson(res, 401, {
          authenticated: false,
          error: toUserFriendlyError(err, 'Unable to sign in. Please check your credentials.'),
        });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/auth/pin-login') {
      try {
        const parsed = PinLoginSchema.parse(await readJsonBody(req));
        const meta = extractRequestMetadata(req);
        const { user, sessionToken } = ctx.auth.loginWithPin(parsed.pin, parsed.identifier, meta);
        sendJson(
          res,
          200,
          { authenticated: true, user, sessionToken },
          { 'Set-Cookie': setSessionCookieHeader(req, sessionToken) },
        );
      } catch (err) {
        sendJson(res, 401, {
          authenticated: false,
          error: toUserFriendlyError(err, 'Quick-Unlock PIN did not match.'),
        });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/auth/register') {
      try {
        const parsed = RegisterSchema.parse(await readJsonBody(req));
        const meta = extractRequestMetadata(req);
        const { user, sessionToken } = ctx.auth.registerUser(parsed, meta);
        sendJson(
          res,
          201,
          { authenticated: true, user, sessionToken },
          { 'Set-Cookie': setSessionCookieHeader(req, sessionToken) },
        );
      } catch (err) {
        sendJson(res, 400, {
          authenticated: false,
          error: toUserFriendlyError(err, 'Could not create your account. Please verify your details.'),
        });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/auth/oauth/exchange') {
      try {
        const parsed = OAuthExchangeSchema.parse(await readJsonBody(req));
        const meta = extractRequestMetadata(req);
        const { user, sessionToken } = ctx.auth.exchangeOAuthToken(parsed, meta);
        sendJson(
          res,
          200,
          { authenticated: true, user, sessionToken },
          { 'Set-Cookie': setSessionCookieHeader(req, sessionToken) },
        );
      } catch (err) {
        sendJson(res, 401, {
          authenticated: false,
          error: toUserFriendlyError(err, 'OAuth/OIDC verification failed.'),
        });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      const token = parseSessionTokenFromRequest(req);
      const auth = ctx.auth.validateRequestToken(token);
      if (auth) {
        ctx.memoryWorker.emitTurnCompleted({
          ctx: auth.caller,
          threadId: 'default',
          trigger: 'close',
        });
      }
      ctx.auth.logout(token);
      sendJson(
        res,
        200,
        { ok: true },
        { 'Set-Cookie': setSessionCookieHeader(req, '', 0) },
      );
      return;
    }

    // ------------------------------------------------------------------
    // Auth, Tenant, RBAC & Rate-Limit Guard for All Protected Routes
    // ------------------------------------------------------------------
    const token = parseSessionTokenFromRequest(req);
    const authCtx = ctx.auth.validateRequestToken(token);
    if (!authCtx) {
      sendJson(res, 401, { error: 'Authentication required. Please log in first.' });
      return;
    }

    const rateCheck = enforceRateLimit(ctx.hotCache, authCtx.caller);
    if (!rateCheck.allowed) {
      sendJson(res, 429, {
        error: 'Rate limit exceeded for this user/tenant. Please wait a moment and try again.',
      });
      return;
    }

    const currentUser = authCtx.user;

    // ------------------------------------------------------------------
    // 2. Profile, Active Sessions & General Settings Endpoints
    // ------------------------------------------------------------------
    if (req.method === 'GET' && pathname === '/api/profile') {
      sendJson(res, 200, {
        user: currentUser,
        quota: getQuotaStatus(ctx.db, authCtx.caller),
      });
      return;
    }

    // ------------------------------------------------------------------
    // Usage & daily token quota (Settings -> AI keys -> Usage & limits)
    // ------------------------------------------------------------------
    const canManageQuota =
      process.env.NODE_ENV !== 'production' ||
      authCtx.caller.aclRoles.some((r) => /^(admin|owner|tenant-admin)$/i.test(r));
    const usagePayload = () => ({
      quota: getQuotaStatus(ctx.db, authCtx.caller),
      settings: getQuotaSettings(ctx.db, authCtx.caller.tenantId),
      envDefaults: { userQuota: ENV_USER_DAILY_TOKENS, tenantQuota: ENV_TENANT_DAILY_TOKENS },
      canManage: canManageQuota,
    });

    if (req.method === 'GET' && pathname === '/api/usage') {
      sendJson(res, 200, usagePayload());
      return;
    }

    if (req.method === 'PUT' && pathname === '/api/usage/settings') {
      if (!canManageQuota) {
        sendJson(res, 403, { error: 'Only a workspace admin can change token limits.' });
        return;
      }
      try {
        const QuotaValue = z.union([z.number().int().min(0).max(1_000_000_000), z.null()]).optional();
        const parsed = z
          .object({ userQuota: QuotaValue, tenantQuota: QuotaValue })
          .parse(await readJsonBody(req));
        updateQuotaSettings(ctx.db, authCtx.caller.tenantId, parsed);
        sendJson(res, 200, usagePayload());
      } catch (err) {
        sendJson(res, 400, { error: toUserFriendlyError(err, 'Could not save the token limits.') });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/usage/reset') {
      if (!canManageQuota) {
        sendJson(res, 403, { error: 'Only a workspace admin can reset token usage.' });
        return;
      }
      try {
        const parsed = z
          .object({ scope: z.enum(['user', 'tenant']).optional().default('user') })
          .parse(await readJsonBody(req).catch(() => ({})));
        resetTokenUsage(ctx.db, authCtx.caller, parsed.scope);
        sendJson(res, 200, usagePayload());
      } catch (err) {
        sendJson(res, 400, { error: toUserFriendlyError(err, 'Could not reset token usage.') });
      }
      return;
    }

    if (req.method === 'PUT' && pathname === '/api/profile') {
      try {
        const parsed = UpdateProfileSchema.parse(await readJsonBody(req));
        const updated = ctx.auth.updateProfile(currentUser.id, parsed);
        sendJson(res, 200, { user: updated });
      } catch (err) {
        sendJson(res, 400, {
          error: toUserFriendlyError(err, 'Could not update your profile. Please check your entries.'),
        });
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/sessions') {
      const sessions = ctx.auth.listActiveSessions(
        authCtx.caller.userId,
        authCtx.caller.tenantId,
        authCtx.sessionId,
      );
      sendJson(res, 200, { sessions });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/sessions/revoke-others') {
      const revokedCount = ctx.auth.revokeOtherSessions(
        authCtx.caller.userId,
        authCtx.caller.tenantId,
        authCtx.sessionId,
      );
      const sessions = ctx.auth.listActiveSessions(
        authCtx.caller.userId,
        authCtx.caller.tenantId,
        authCtx.sessionId,
      );
      sendJson(res, 200, { ok: true, revokedCount, sessions });
      return;
    }

    const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
    if (sessionMatch && req.method === 'DELETE') {
      const targetSid = decodeURIComponent(sessionMatch[1]!);
      const revoked = ctx.auth.revokeSession(
        authCtx.caller.userId,
        authCtx.caller.tenantId,
        targetSid,
      );
      if (!revoked) {
        sendJson(res, 404, { error: 'Session not found or already revoked.' });
        return;
      }
      const sessions = ctx.auth.listActiveSessions(
        authCtx.caller.userId,
        authCtx.caller.tenantId,
        authCtx.sessionId,
      );
      sendJson(res, 200, { ok: true, revokedCurrent: targetSid === authCtx.sessionId, sessions });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/workspace/snapshot') {
      sendJson(res, 200, buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId));
      return;
    }

    if (req.method === 'PUT' && pathname === '/api/rag') {
      try {
        const body = z.object({ ragContext: z.string().max(32_000) }).parse(await readJsonBody(req));
        const clean = body.ragContext.trim();
        ctx.vault.updateState((draft) => {
          draft.ragContext = clean;
        });
        ctx.db.db
          .prepare(
            `INSERT INTO tenant_settings (tenant_id, rag_context, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(tenant_id) DO UPDATE SET rag_context = excluded.rag_context, updated_at = excluded.updated_at`,
          )
          .run(authCtx.caller.tenantId, clean, new Date().toISOString());
        sendJson(res, 200, {
          ok: true,
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
      } catch (err) {
        sendJson(res, 400, {
          error: toUserFriendlyError(err, 'Could not save knowledge base instructions.'),
        });
      }
      return;
    }

    // ------------------------------------------------------------------
    // 3. Provider-Agnostic AI Model Endpoints
    // ------------------------------------------------------------------
    if (req.method === 'GET' && pathname === '/api/providers') {
      sendJson(res, 200, ctx.aiProviders.getPublicState(authCtx.caller.tenantId));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/providers/detect-validate') {
      try {
        const parsed = DetectValidateProviderSchema.parse(await readJsonBody(req));
        const result = await ctx.aiProviders.detectValidateAndSave(authCtx.caller.tenantId, parsed);
        sendJson(res, 200, {
          connected: result.connected,
          detectedProvider: result.detectedProvider,
          confidence: result.confidence,
          models: result.models,
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
      } catch (err) {
        sendJson(res, 400, {
          connected: false,
          error: toUserFriendlyError(err, 'Could not verify the API key or load models.'),
        });
      }
      return;
    }

    const providerMatch = pathname.match(/^\/api\/providers\/([^/]+)$/);
    if (providerMatch) {
      const providerId = decodeURIComponent(providerMatch[1]!);
      if (req.method === 'PUT') {
        try {
          const parsed = UpdateProviderSchema.parse(await readJsonBody(req));
          ctx.aiProviders.updateProvider(authCtx.caller.tenantId, providerId, parsed);
          sendJson(res, 200, {
            ok: true,
            snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
          });
        } catch (err) {
          sendJson(res, 400, {
            error: toUserFriendlyError(err, 'Could not update AI provider settings.'),
          });
        }
        return;
      }
      if (req.method === 'DELETE') {
        ctx.aiProviders.removeProvider(authCtx.caller.tenantId, providerId);
        sendJson(res, 200, {
          ok: true,
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
        return;
      }
    }

    // ------------------------------------------------------------------
    // 4. Dynamic "Data APIs" & Application Mediator-RAG Endpoints
    // ------------------------------------------------------------------
    if (req.method === 'GET' && pathname === '/api/data-apis') {
      sendJson(res, 200, { dataApis: ctx.dataApis.listPublicDataApis(authCtx.caller.tenantId) });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/data-apis') {
      try {
        const parsed = DataApiInputSchema.parse(await readJsonBody(req));
        const api = ctx.dataApis.saveDataApi(authCtx.caller.tenantId, parsed);
        sendJson(res, 201, {
          apiId: api.id,
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
      } catch (err) {
        sendJson(res, 400, {
          error: toUserFriendlyError(err, 'Could not save Data API configuration.'),
        });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/data-apis/test') {
      try {
        const parsed = DataApiInputSchema.parse(await readJsonBody(req));
        const resTest = await ctx.dataApis.testDataApi(authCtx.caller.tenantId, parsed);
        sendJson(res, resTest.connected ? 200 : 400, {
          connected: resTest.connected,
          status: resTest.status,
          statusText: resTest.statusText,
          preview: resTest.preview,
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
      } catch (err) {
        sendJson(res, 400, {
          connected: false,
          error: toUserFriendlyError(err, 'Data API connection check failed.'),
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
      }
      return;
    }

    const dataApiSyncMatch = pathname.match(/^\/api\/data-apis\/([^/]+)\/sync$/);
    if (dataApiSyncMatch && req.method === 'POST') {
      const apiId = decodeURIComponent(dataApiSyncMatch[1]!);
      try {
        const body = z
          .object({ fullSync: z.boolean().optional().default(false) })
          .parse(await readJsonBody(req));
        const activeGoogle = ctx.aiProviders
          .getPublicState(authCtx.caller.tenantId)
          .providers.find((p) => p.provider === 'google' && p.enabled && p.connected);
        const fullGoogle = activeGoogle
          ? ctx.aiProviders.getProviderById(authCtx.caller.tenantId, activeGoogle.id)
          : null;
        const embeddingProvider =
          process.env.VITEST !== 'true' && fullGoogle?.apiKey
            ? createEmbeddingProvider({ apiKey: fullGoogle.apiKey })
            : undefined;
        const syncResult = await ctx.dataApis.syncDataApiToMediator(
          authCtx.caller,
          apiId,
          body.fullSync,
          { embeddingProvider },
        );
        sendJson(res, 200, {
          ok: true,
          ...syncResult,
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
      } catch (err) {
        sendJson(res, 400, {
          error: toUserFriendlyError(err, 'Failed to sync Data API records into Mediator-RAG.'),
        });
      }
      return;
    }

    // Re-test a SAVED Data API by id (Connection Card "Test"). Runs the stored configuration
    // as-is, so masked header values from the browser can never overwrite stored secrets.
    const dataApiRetestMatch = pathname.match(/^\/api\/data-apis\/([^/]+)\/retest$/);
    if (dataApiRetestMatch && req.method === 'POST') {
      const apiId = decodeURIComponent(dataApiRetestMatch[1]!);
      try {
        const result = await ctx.dataApis.retestSavedDataApi(authCtx.caller.tenantId, apiId);
        sendJson(res, 200, {
          connected: result.connected,
          status: result.status,
          statusText: result.statusText,
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
      } catch (err) {
        sendJson(res, 400, {
          error: toUserFriendlyError(err, 'Could not reach that source. Check its address and sign-in details.'),
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
      }
      return;
    }

    const dataApiToggleMatch = pathname.match(/^\/api\/data-apis\/([^/]+)\/toggle$/);
    if (dataApiToggleMatch && req.method === 'POST') {
      const apiId = decodeURIComponent(dataApiToggleMatch[1]!);
      try {
        const body = z.object({ enabled: z.boolean() }).parse(await readJsonBody(req));
        ctx.dataApis.toggleDataApi(authCtx.caller.tenantId, apiId, body.enabled);
        sendJson(res, 200, {
          ok: true,
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
      } catch (err) {
        sendJson(res, 400, { error: toUserFriendlyError(err, 'Could not update Data API status.') });
      }
      return;
    }

    const dataApiMatch = pathname.match(/^\/api\/data-apis\/([^/]+)$/);
    if (dataApiMatch) {
      const apiId = decodeURIComponent(dataApiMatch[1]!);
      if (req.method === 'PUT') {
        try {
          const parsed = DataApiInputSchema.parse({
            ...((await readJsonBody(req)) as object),
            id: apiId,
          });
          ctx.dataApis.saveDataApi(authCtx.caller.tenantId, parsed);
          sendJson(res, 200, {
            ok: true,
            snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
          });
        } catch (err) {
          sendJson(res, 400, {
            error: toUserFriendlyError(err, 'Could not update Data API configuration.'),
          });
        }
        return;
      }
      if (req.method === 'DELETE') {
        ctx.dataApis.removeDataApi(authCtx.caller.tenantId, apiId);
        sendJson(res, 200, {
          ok: true,
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
        return;
      }
    }

    // Mediator Webhook & RAG Query Routes
    const mediatorWhMatch = pathname.match(/^\/api\/mediator\/webhook\/([^/]+)$/);
    if (mediatorWhMatch && req.method === 'POST') {
      try {
        const adapterId = decodeURIComponent(mediatorWhMatch[1]!);
        const rawBody = (await readJsonBody(req)) as {
          entityType?: string;
          aclScopes?: string[];
          idempotencyKey?: string;
          records?: unknown;
        };
        const adapter = new RestDataApiSyncAdapter(adapterId, {
          entityType: rawBody.entityType || 'webhook_record',
          aclScopes: Array.isArray(rawBody.aclScopes) ? rawBody.aclScopes : ['member', 'admin'],
          fieldMap: {},
          pullLive: async () => rawBody.records ?? rawBody,
        });
        const batch = adapter.normalizeWebhook(
          authCtx.caller,
          rawBody.records ?? rawBody,
          rawBody.idempotencyKey,
        );
        const result = ctx.dataApis.mediatorRag.ingestSyncBatch(batch);
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        sendJson(res, 400, { error: toUserFriendlyError(err, 'Mediator webhook ingestion failed.') });
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/mediator/records') {
      const urlObj = new URL(req.url ?? '/', 'http://localhost');
      const source = urlObj.searchParams.get('source') || undefined;
      const records = ctx.dataApis.mediatorRag.listRecords(authCtx.caller, source, 50);
      sendJson(res, 200, { records });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/mediator/search') {
      try {
        const body = z
          .object({
            query: z.string().default(''),
            sourceSystem: z.string().optional(),
            entityType: z.string().optional(),
            limit: z.number().int().min(1).max(50).optional().default(8),
          })
          .parse(await readJsonBody(req));
        const hits = ctx.dataApis.mediatorRag.searchKnowledge(authCtx.caller, body.query, {
          sourceSystem: body.sourceSystem,
          entityType: body.entityType,
          limit: body.limit,
        });
        sendJson(res, 200, { hits });
      } catch (err) {
        sendJson(res, 400, { error: toUserFriendlyError(err, 'Mediator search failed.') });
      }
      return;
    }

    // ------------------------------------------------------------------
    // 5. Multi-MCP Server Manager & Drag-and-Drop Ingestion
    // ------------------------------------------------------------------
    if (req.method === 'GET' && pathname === '/api/mcp/servers') {
      sendJson(res, 200, { mcpServers: ctx.mcp.listPublicServers(authCtx.caller.tenantId) });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/mcp/servers') {
      try {
        const parsed = McpServerUpsertSchema.parse(await readJsonBody(req));
        const srv = ctx.mcp.saveOrUpdateServer(authCtx.caller.tenantId, parsed);
        sendJson(res, 201, {
          server: srv,
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
      } catch (err) {
        sendJson(res, 400, {
          error: toUserFriendlyError(err, 'Could not save MCP server settings.'),
        });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/mcp/test') {
      try {
        const parsed = McpServerUpsertSchema.parse(await readJsonBody(req));
        const resMcp = await ctx.mcp.testServer(authCtx.caller.tenantId, parsed);
        sendJson(res, 200, {
          connected: resMcp.connected,
          server: resMcp.server,
          tools: resMcp.tools,
          resources: resMcp.resources,
          prompts: resMcp.prompts,
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
      } catch (err) {
        sendJson(res, 400, {
          connected: false,
          error: toUserFriendlyError(err, 'Could not connect to the MCP server.'),
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/mcp/ingest') {
      try {
        const parsed = IngestMcpFilesSchema.parse(await readJsonBody(req));
        const result = ctx.mcp.ingestDroppedFiles(authCtx.caller.tenantId, parsed);
        sendJson(res, 200, {
          ok: true,
          ...result,
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: toUserFriendlyError(err, 'Could not import the dropped MCP files.'),
        });
      }
      return;
    }

    // "Connect something" wizard: auto-detects MCP -> OData $metadata -> OpenAPI -> plain REST
    // JSON (or ingests dropped MCP packages), saves the connection for the caller's tenant only,
    // and auto-imports any MCP insideApis. Secrets stay server-side (vault); never echoed back.
    if (req.method === 'POST' && pathname === '/api/connections/detect') {
      try {
        const result = await detectAndConnectSource(
          { mcp: ctx.mcp, dataApis: ctx.dataApis },
          authCtx.caller,
          await readJsonBody(req),
        );
        sendJson(res, 200, {
          result,
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
      } catch (err) {
        sendJson(res, 400, {
          error: toUserFriendlyError(
            err,
            'Could not connect that app. Check the web address and any sign-in details, then try again.',
          ),
        });
      }
      return;
    }

    const mcpActionMatch = pathname.match(
      /^\/api\/mcp\/servers\/([^/]+)(?:\/(test|start|stop|toggle|toggle-tool|env|import-apis))?$/,
    );
    if (mcpActionMatch) {
      const serverId = decodeURIComponent(mcpActionMatch[1]!);
      const action = mcpActionMatch[2];

      if (!action && req.method === 'PUT') {
        try {
          const parsed = McpServerUpsertSchema.parse({
            ...((await readJsonBody(req)) as object),
            id: serverId,
          });
          const srv = ctx.mcp.saveOrUpdateServer(authCtx.caller.tenantId, parsed);
          sendJson(res, 200, {
            ok: true,
            server: srv,
            snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
          });
        } catch (err) {
          sendJson(res, 400, {
            error: toUserFriendlyError(err, 'Could not update MCP server configuration.'),
          });
        }
        return;
      }

      if (!action && req.method === 'DELETE') {
        await ctx.mcp.removeServer(authCtx.caller.tenantId, serverId);
        sendJson(res, 200, {
          ok: true,
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
        return;
      }

      if (action === 'test' && req.method === 'POST') {
        try {
          const resMcp = await ctx.mcp.testServer(authCtx.caller.tenantId, serverId);
          sendJson(res, 200, {
            connected: resMcp.connected,
            server: resMcp.server,
            tools: resMcp.tools,
            resources: resMcp.resources,
            prompts: resMcp.prompts,
            snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
          });
        } catch (err) {
          sendJson(res, 400, {
            connected: false,
            error: toUserFriendlyError(err, 'Could not verify the MCP server connection.'),
            snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
          });
        }
        return;
      }

      if (action === 'start' && req.method === 'POST') {
        try {
          const server = await ctx.mcp.startServer(authCtx.caller.tenantId, serverId);
          sendJson(res, 200, {
            ok: true,
            server,
            snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
          });
        } catch (err) {
          sendJson(res, 400, {
            error: toUserFriendlyError(err, 'Could not start the MCP server.'),
            snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
          });
        }
        return;
      }

      if (action === 'stop' && req.method === 'POST') {
        try {
          const server = await ctx.mcp.stopServer(authCtx.caller.tenantId, serverId);
          sendJson(res, 200, {
            ok: true,
            server,
            snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
          });
        } catch (err) {
          sendJson(res, 400, { error: toUserFriendlyError(err, 'Could not stop the MCP server.') });
        }
        return;
      }

      if (action === 'toggle' && req.method === 'POST') {
        try {
          const body = z.object({ enabled: z.boolean() }).parse(await readJsonBody(req));
          ctx.mcp.toggleServer(authCtx.caller.tenantId, serverId, body.enabled);
          sendJson(res, 200, {
            ok: true,
            snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
          });
        } catch (err) {
          sendJson(res, 400, { error: toUserFriendlyError(err, 'Could not toggle MCP server.') });
        }
        return;
      }

      if (action === 'toggle-tool' && req.method === 'POST') {
        try {
          const body = z
            .object({
              toolName: z.string().min(1),
              enabled: z.boolean(),
              accessMode: z.enum(['read-only', 'write']).optional(),
            })
            .parse(await readJsonBody(req));
          ctx.mcp.toggleTool(
            authCtx.caller.tenantId,
            serverId,
            body.toolName,
            body.enabled,
            body.accessMode,
          );
          sendJson(res, 200, {
            ok: true,
            snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
          });
        } catch (err) {
          sendJson(res, 400, { error: toUserFriendlyError(err, 'Could not toggle MCP tool.') });
        }
        return;
      }

      if (action === 'env' && req.method === 'POST') {
        try {
          const body = z.object({ envText: z.string() }).parse(await readJsonBody(req));
          const server = ctx.mcp.bindEnvToServer(authCtx.caller.tenantId, serverId, body.envText);
          const syncedApis = ctx.mcp.syncImportedDataApisEnv(
            authCtx.caller.tenantId,
            serverId,
            ctx.dataApis,
          );
          sendJson(res, 200, {
            ok: true,
            server,
            syncedApis,
            snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
          });
        } catch (err) {
          sendJson(res, 400, {
            error: toUserFriendlyError(err, 'Could not save .env secrets for this MCP server.'),
          });
        }
        return;
      }

      if (action === 'import-apis' && req.method === 'POST') {
        try {
          const result = ctx.mcp.importInsideApisToDataApis(
            authCtx.caller.tenantId,
            serverId,
            ctx.dataApis,
          );
          sendJson(res, 200, {
            ok: true,
            ...result,
            snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
          });
        } catch (err) {
          sendJson(res, 400, {
            error: toUserFriendlyError(err, 'Could not import inside APIs from this MCP server.'),
          });
        }
        return;
      }
    }

    // ------------------------------------------------------------------
    // 5b. Progressive SKILL.md, Memory, Audit Logs & Telemetry Routes
    // ------------------------------------------------------------------
    if (req.method === 'GET' && pathname === '/api/skills') {
      sendJson(res, 200, { skills: ctx.skills.listSkills(authCtx.caller.tenantId) });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/skills') {
      try {
        const parsed = SkillUpsertSchema.parse(await readJsonBody(req));
        const skill = ctx.skills.saveSkill(authCtx.caller, parsed);
        sendJson(res, 201, {
          skill,
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
      } catch (err) {
        sendJson(res, 400, { error: toUserFriendlyError(err, 'Invalid SKILL.md definition.') });
      }
      return;
    }

    const skillToggleMatch = pathname.match(/^\/api\/skills\/([^/]+)\/toggle$/);
    if (skillToggleMatch && req.method === 'POST') {
      const skillId = decodeURIComponent(skillToggleMatch[1]!);
      try {
        const body = z.object({ isActive: z.boolean() }).parse(await readJsonBody(req));
        ctx.skills.toggleSkill(authCtx.caller.tenantId, skillId, body.isActive);
        sendJson(res, 200, {
          ok: true,
          skills: ctx.skills.listSkills(authCtx.caller.tenantId),
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
      } catch (err) {
        sendJson(res, 400, { error: toUserFriendlyError(err, 'Could not toggle skill.') });
      }
      return;
    }

    const skillMatch = pathname.match(/^\/api\/skills\/([^/]+)$/);
    if (skillMatch) {
      const skillId = decodeURIComponent(skillMatch[1]!);
      if (req.method === 'PUT') {
        try {
          const parsed = SkillUpsertSchema.parse({
            ...((await readJsonBody(req)) as object),
            id: skillId,
          });
          const skill = ctx.skills.saveSkill(authCtx.caller, parsed);
          sendJson(res, 200, {
            skill,
            snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
          });
        } catch (err) {
          sendJson(res, 400, { error: toUserFriendlyError(err, 'Could not update skill.') });
        }
        return;
      }
      if (req.method === 'DELETE') {
        ctx.skills.deleteSkill(authCtx.caller.tenantId, skillId);
        sendJson(res, 200, {
          ok: true,
          snapshot: buildUnifiedWorkspaceSnapshot(ctx, authCtx.caller.tenantId),
        });
        return;
      }
    }

    if (req.method === 'GET' && pathname === '/api/memories') {
      sendJson(res, 200, { memories: ctx.memoryWorker.listMemories(authCtx.caller) });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/memories/distill') {
      try {
        const body = z
          .object({ threadId: z.string().optional().default('default') })
          .parse(await readJsonBody(req));
        ctx.memoryWorker.emitTurnCompleted({
          ctx: authCtx.caller,
          threadId: body.threadId,
          trigger: 'manual',
        });
        await ctx.memoryWorker.drainQueue();
        sendJson(res, 200, {
          ok: true,
          memories: ctx.memoryWorker.listMemories(authCtx.caller),
        });
      } catch (err) {
        sendJson(res, 400, { error: toUserFriendlyError(err, 'Memory distillation failed.') });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/memories/compact') {
      const result = ctx.memoryWorker.compactMemories(authCtx.caller.tenantId, authCtx.caller.userId);
      sendJson(res, 200, {
        ok: true,
        ...result,
        memories: ctx.memoryWorker.listMemories(authCtx.caller),
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/chats') {
      // The chat screen is open: make sure the MCP servers are warm before the first question.
      if (process.env.MCP_PREWARM !== 'false' && !process.env.VITEST) {
        ctx.mcp.prewarmEnabledServers(authCtx.caller.tenantId);
      }
      sendJson(res, 200, { threads: ctx.memoryWorker.listThreads(authCtx.caller) });
      return;
    }

    const chatThreadMsgsMatch = pathname.match(/^\/api\/chats\/([^/]+)\/messages$/);
    if (chatThreadMsgsMatch && req.method === 'GET') {
      const threadId = decodeURIComponent(chatThreadMsgsMatch[1]!);
      const messages = ctx.memoryWorker.getThreadMessages(authCtx.caller, threadId);
      sendJson(res, 200, { messages });
      return;
    }

    const chatThreadMatch = pathname.match(/^\/api\/chats\/([^/]+)$/);
    if (chatThreadMatch && req.method === 'DELETE') {
      const threadId = decodeURIComponent(chatThreadMatch[1]!);
      ctx.memoryWorker.emitTurnCompleted({ ctx: authCtx.caller, threadId, trigger: 'close' });
      await ctx.memoryWorker.drainQueue();
      ctx.memoryWorker.clearThread(authCtx.caller, threadId);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/audit-logs') {
      const logs = ctx.db.db
        .prepare(
          `SELECT * FROM mcp_audit_logs WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 80`,
        )
        .all(authCtx.caller.tenantId);
      sendJson(res, 200, { auditLogs: logs });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/telemetry/traces') {
      sendJson(res, 200, {
        spans: ctx.telemetry.getRecentSpans(authCtx.caller.tenantId, 60),
        metrics: ctx.telemetry.getMetricsSummary(authCtx.caller.tenantId),
      });
      return;
    }

    // ------------------------------------------------------------------
    // 6. Universal Multi-Provider AI Chat, Tool Execution & HITL Gate
    // ------------------------------------------------------------------
    // Before serializing a tool result back to the LLM, cap oversized (possibly nested, e.g.
    // OData `value` / `d.results`) lists with explicit totalRows/truncated metadata, keeping
    // identifier fields intact. See server/retrieval/toolResultShaper.ts.
    const capOversizedToolPayload = (payload: unknown): unknown => shapeToolPayload(payload);

    const writeThroughMediatorCache = (params: {
      sourceSystem: string;
      entityType: string;
      aclScopes: string[];
      payload: unknown;
    }): string => {
      const records = normalizeToMediatorRecords({
        tenantId: authCtx.caller.tenantId,
        sourceSystem: params.sourceSystem,
        entityType: params.entityType,
        aclScopes: params.aclScopes,
        rawPayload: params.payload,
      });
      if (records.length === 0) return formatFreshnessHHMM(new Date().toISOString());
      const batchHash = createHash('sha256')
        .update(`${params.sourceSystem}:${Date.now()}:${records.length}`)
        .digest('hex')
        .slice(0, 16);
      const resSync = ctx.dataApis.mediatorRag.ingestSyncBatch({
        event_id: `wt-${randomBytes(6).toString('hex')}`,
        tenant_id: authCtx.caller.tenantId,
        adapter_id: params.sourceSystem,
        operation: 'upsert',
        records,
        idempotency_key: `wt:${params.sourceSystem}:${batchHash}`,
        occurred_at: new Date().toISOString(),
      });
      return formatFreshnessHHMM(resSync.syncedAt);
    };

    /** Read-only MCP results are reused for this long (ms). 0 disables. Max 300000 (5 min). */
    const TOOL_CACHE_TTL_MS = (() => {
      const raw = process.env.TOOL_CACHE_TTL_MS;
      if (raw === undefined && process.env.VITEST) return 0; // tests count real tool calls
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? Math.min(300_000, Math.floor(n)) : 180_000;
    })();

    /** Gateway discovery tools: their results are catalog metadata, not business records. */
    const GATEWAY_META_TOOLS = new Set(['list_domains', 'search_apis', 'describe_api']);

    const buildToolRegistryForCaller = () => {
      type ToolEntry = {
        declaration: ProviderToolDeclaration;
        accessMode: ToolAccessMode;
        resolveAccessMode?: (args: Record<string, unknown>) => ToolAccessMode;
        source: 'mcp' | 'data-api' | 'mediator-rag' | 'skill' | 'analytics';
        providerName: string;
        method?: string;
        target?: string;
        /** MCP tools only: owning server id and the tool's own (unprefixed) name. */
        mcpServerId?: string;
        mcpToolName?: string;
        /** Gateway execute_api / aggregate_api only: api_ids from the server's catalog. */
        catalogApiIds?: Set<string>;
        run: (args: Record<string, unknown>) => Promise<{
          source: 'mcp' | 'data-api' | 'mediator-rag' | 'skill' | 'analytics';
          providerName: string;
          toolName: string;
          httpStatus?: number;
          recordCount: number;
          freshnessNotice?: string;
          statusOverride?: 'success' | 'error' | 'fallback_rag';
          result: unknown;
        }>;
      };

      const registry = new Map<string, ToolEntry>();
      const reserve = (preferred: string): string => {
        const base = sanitizeToolIdentifier(preferred);
        if (!registry.has(base)) return base;
        let i = 2;
        while (registry.has(`${base}_${i}`.slice(0, 64))) i += 1;
        return `${base}_${i}`.slice(0, 64);
      };

      // Progressive SKILL.md Loader (Anti-Bloat Rule 4)
      registry.set('load_skill', {
        accessMode: 'read-only',
        source: 'skill',
        providerName: 'Skills Catalog',
        declaration: {
          name: 'load_skill',
          description:
            '[Skill Loader] Load full SOP / workflow instructions for a skill listed in the system prompt catalog.',
          parameters: {
            type: 'object',
            properties: {
              skill_name: { type: 'string', description: 'Exact skill name from catalog' },
            },
            required: ['skill_name'],
          },
        },
        run: async (args) => {
          const skillName = String(args.skill_name ?? '');
          const loaded = ctx.skills.loadSkillOnDemand(authCtx.caller.tenantId, skillName);
          return {
            source: 'skill',
            providerName: 'Skills Catalog',
            toolName: 'load_skill',
            recordCount: loaded.found ? 1 : 0,
            result: loaded.wrappedContent,
          };
        },
      });

      registry.set('search_mediator_knowledge', {
        accessMode: 'read-only',
        source: 'mediator-rag',
        providerName: 'Mediator-RAG',
        declaration: {
          name: 'search_mediator_knowledge',
          description:
            '[Mediator-RAG] Search locally synced, sanitized enterprise records for historical or analytical queries.',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'Keyword or semantic search query' },
              sourceSystem: { type: 'string', description: 'Optional Data API source ID filter' },
              limit: { type: 'number', description: 'Max matching records (1-20)' },
            },
            required: ['query'],
          },
        },
        run: async (args) => {
          const queryText = String(args.query ?? '');
          let queryVector: number[] | undefined;
          if (process.env.VITEST !== 'true' && queryText.trim()) {
            const dimRow = ctx.db.db
              .prepare(
                `SELECT embedding_model FROM mediator_records WHERE tenant_id = ? AND embedding_model = 'gemini-embedding-001' LIMIT 1`,
              )
              .get(authCtx.caller.tenantId) as { embedding_model?: string } | undefined;
            if (dimRow?.embedding_model === 'gemini-embedding-001') {
              const gSlot = ctx.aiProviders
                .getPublicState(authCtx.caller.tenantId)
                .providers.find((p) => p.provider === 'google' && p.enabled && p.connected);
              const gFull = gSlot
                ? ctx.aiProviders.getProviderById(authCtx.caller.tenantId, gSlot.id)
                : null;
              if (gFull?.apiKey) {
                try {
                  const emb = new GeminiEmbeddingProvider(gFull.apiKey);
                  const vecs = await emb.embed([queryText]);
                  queryVector = vecs[0];
                } catch {
                  // Degrade cleanly to local hash embedding search
                }
              }
            }
          }
          const hits = ctx.dataApis.mediatorRag.searchKnowledge(
            authCtx.caller,
            queryText,
            {
              sourceSystem: typeof args.sourceSystem === 'string' ? args.sourceSystem : undefined,
              limit: typeof args.limit === 'number' ? args.limit : 8,
              queryVector,
            },
          );
          const latestSync = hits[0]?.syncedAt ?? null;
          return {
            source: 'mediator-rag',
            providerName: 'Mediator-RAG',
            toolName: 'search_mediator_knowledge',
            recordCount: hits.length,
            ...(latestSync ? { freshnessNotice: `Synced records as of ${formatFreshnessHHMM(latestSync)}` } : {}),
            result: wrapUntrustedData(
              'mediator-rag',
              JSON.stringify({
                recordCount: hits.length,
                ...(latestSync ? { asOf: formatFreshnessHHMM(latestSync) } : {}),
                records: hits.map((h) => ({
                  sourceSystem: h.sourceSystem,
                  entityType: h.entityType,
                  syncedAt: h.syncedAt,
                  asOf: formatFreshnessHHMM(h.syncedAt),
                  score: h.score,
                  data: h.normalizedData,
                })),
              }),
            ),
          };
        },
      });

      registry.set('analyze_records', {
        accessMode: 'read-only',
        source: 'analytics',
        providerName: 'Workspace Analytics',
        declaration: ANALYZE_RECORDS_DECLARATION,
        run: async (args) => {
          const analysis = analyzeRecords(ctx.db.db, authCtx.caller, args);
          return {
            source: 'analytics',
            providerName: 'Workspace Analytics',
            toolName: 'analyze_records',
            recordCount: analysis.matchedRecords,
            freshnessNotice: analysis.freshnessNotice,
            result: wrapUntrustedData('analytics', JSON.stringify(analysis)),
          };
        },
      });

      for (const item of ctx.dataApis.getToolBindings(authCtx.caller)) {
        const fnName = reserve(item.declaration.name);
        registry.set(fnName, {
          accessMode: item.api.accessMode,
          source: 'data-api',
          providerName: item.api.name,
          method: item.api.method,
          target: item.api.url,
          declaration: { ...item.declaration, name: fnName },
          run: async (args) => {
            const env = await item.adapter.execute(args, authCtx.caller);
            if (env.status === 'error') {
              throw new Error(env.summary);
            }
            if (item.api.accessMode === 'read-only' && !env.metadata.freshness_notice) {
              try {
                writeThroughMediatorCache({
                  sourceSystem: item.api.id,
                  entityType: item.api.syncEntityType || 'record',
                  aclScopes: item.api.aclScopes,
                  payload: env.payload,
                });
              } catch {
                // Keep live response intact if passive caching fails
              }
            }
            return {
              source: env.metadata.freshness_notice ? 'mediator-rag' : 'data-api',
              providerName: item.api.name,
              toolName: fnName,
              httpStatus: env.metadata.http_status,
              recordCount: env.metadata.record_count,
              freshnessNotice: env.metadata.freshness_notice,
              statusOverride: env.metadata.freshness_notice ? 'fallback_rag' : 'success',
              result: wrapUntrustedData(
                `data-api:${item.api.name}`,
                JSON.stringify(capOversizedToolPayload(env.payload)),
              ),
            };
          },
        });
      }

      for (const item of ctx.mcp.getToolBindings(authCtx.caller)) {
        const fnName = reserve(item.declaration.name);
        const resolveMcpCallAccessMode = (args: Record<string, unknown>): ToolAccessMode => {
          if (item.tool.name === 'execute_api') {
            const method = String(args.method ?? '').trim().toUpperCase();
            if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return 'write';
            const apiId = String(args.api_id ?? args.apiId ?? args.id ?? '').trim();
            const catalogEntry = item.server.catalogApis?.find((a) => a.api_id === apiId);
            if (catalogEntry) {
              // The gateway catalog is authoritative per api_id: a read API through execute_api is
              // a read, even though execute_api itself is registered as a write-capable tool.
              return catalogEntry.access.toLowerCase().includes('write') ? 'write' : 'read-only';
            }
            // No catalog entry: fall back to the gateway's naming convention for read APIs.
            if (/^(list|get|search|read|fetch|count|describe)_/i.test(apiId)) return 'read-only';
          }
          return item.tool.accessMode;
        };
        registry.set(fnName, {
          accessMode: item.tool.accessMode,
          resolveAccessMode: item.tool.name === 'execute_api' ? resolveMcpCallAccessMode : undefined,
          source: 'mcp',
          providerName: item.server.name,
          target: item.server.target,
          mcpServerId: item.server.id,
          mcpToolName: item.tool.name,
          catalogApiIds:
            item.tool.name === 'execute_api' || item.tool.name === 'aggregate_api'
              ? new Set((item.server.catalogApis ?? []).map((a) => a.api_id))
              : undefined,
          declaration: { ...item.declaration, name: fnName },
          run: async (args) => {
            const mcpCacheSource = `mcp:${item.server.id}`;
            const isReadOnlyCall = resolveMcpCallAccessMode(args) === 'read-only';

            // Tool result cache: an identical read call by the same user within TOOL_CACHE_TTL_MS
            // reuses the result instead of another MCP/API round trip. Writes clear the server's cache.
            const toolCachePrefix = `mcp::${authCtx.caller.tenantId}::${item.server.id}::`;
            const toolCacheKey =
              `${toolCachePrefix}${authCtx.caller.userId}::${item.tool.name}::${canonicalToolArgs(args)}`;
            const useToolCache = isReadOnlyCall && TOOL_CACHE_TTL_MS > 0 && !args.confirm_token;
            if (useToolCache) {
              const hit = ctx.hotCache.getCachedToolResult<{
                payload: unknown;
                recordCount: number;
                cachedAt: number;
              }>(toolCacheKey);
              if (hit) {
                const at = new Date(hit.cachedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                return {
                  source: 'mcp',
                  providerName: item.server.name,
                  toolName: item.tool.name,
                  recordCount: hit.recordCount,
                  freshnessNotice: `Reused result from ${at} (identical request in the last few minutes).`,
                  result: wrapUntrustedData(
                    `mcp:${item.server.name}`,
                    JSON.stringify(capOversizedToolPayload(hit.payload)),
                  ),
                };
              }
            }

            const env = await item.adapter.execute(args, authCtx.caller);
            if (env.status === 'error') {
              if (isReadOnlyCall) {
                const fallback = ctx.dataApis.mediatorRag.buildFallbackEnvelope(
                  authCtx.caller,
                  mcpCacheSource,
                  JSON.stringify(args),
                );
                if (fallback) {
                  return {
                    source: 'mediator-rag',
                    providerName: item.server.name,
                    toolName: item.tool.name,
                    recordCount: fallback.metadata.record_count,
                    freshnessNotice: fallback.metadata.freshness_notice,
                    statusOverride: 'fallback_rag',
                    result: wrapUntrustedData(
                      `mcp:${item.server.name}`,
                      JSON.stringify(capOversizedToolPayload(fallback.payload)),
                    ),
                  };
                }
              }
              throw new Error(env.summary);
            }
            if (isReadOnlyCall && !GATEWAY_META_TOOLS.has(item.tool.name)) {
              try {
                const cacheEntityType =
                  item.tool.name === 'execute_api' &&
                  typeof args.api_id === 'string' &&
                  args.api_id.trim()
                    ? args.api_id.trim()
                    : item.tool.name;
                writeThroughMediatorCache({
                  sourceSystem: mcpCacheSource,
                  entityType: cacheEntityType,
                  aclScopes: item.server.aclScopes,
                  payload: env.payload,
                });
              } catch {
                // Do not break live MCP execution if write-through cache misses
              }
            }
            if (useToolCache) {
              try {
                // Very large results (fetch_all exports) are not kept in memory.
                if (JSON.stringify(env.payload).length <= 1_500_000) {
                  ctx.hotCache.setCachedToolResult(
                    toolCacheKey,
                    { payload: env.payload, recordCount: env.metadata.record_count, cachedAt: Date.now() },
                    TOOL_CACHE_TTL_MS,
                  );
                }
              } catch {
                // caching is best-effort
              }
            } else if (!isReadOnlyCall) {
              // A write went through: cached reads of this server and cached answers are stale now.
              ctx.hotCache.invalidateToolCache(toolCachePrefix);
              ctx.answerCache.invalidateTenant(authCtx.caller.tenantId);
            }
            return {
              source: 'mcp',
              providerName: item.server.name,
              toolName: item.tool.name,
              recordCount: env.metadata.record_count,
              result: wrapUntrustedData(
                `mcp:${item.server.name}`,
                JSON.stringify(capOversizedToolPayload(env.payload)),
              ),
            };
          },
        });
      }

      // Composite discover_api(query) tool for large gateway catalogs (>60 APIs): combines
      // search_apis + describe_api into a single round-trip.
      const largeGateway = ctx.mcp
        .listPublicServers(authCtx.caller.tenantId)
        .find(
          (srv) =>
            srv.enabled &&
            srv.connected &&
            (srv.catalogApis?.length ?? 0) > 60 &&
            srv.tools.some((t) => t.enabled && t.name === 'search_apis') &&
            srv.tools.some((t) => t.enabled && t.name === 'describe_api'),
        );
      if (largeGateway && !registry.has('discover_api')) {
        const searchEntry = Array.from(registry.values()).find(
          (e) => e.source === 'mcp' && e.mcpServerId === largeGateway.id && e.mcpToolName === 'search_apis',
        );
        const describeEntry = Array.from(registry.values()).find(
          (e) => e.source === 'mcp' && e.mcpServerId === largeGateway.id && e.mcpToolName === 'describe_api',
        );
        if (searchEntry && describeEntry) {
          registry.set('discover_api', {
            accessMode: 'read-only',
            source: 'mcp',
            providerName: largeGateway.name,
            target: largeGateway.target,
            mcpServerId: largeGateway.id,
            mcpToolName: 'discover_api',
            declaration: {
              name: 'discover_api',
              description:
                `[MCP: ${largeGateway.name} · READ-ONLY] Search and describe matching APIs in a single call. ` +
                'Use when the needed api_id is not in the prefetched catalog.',
              parameters: {
                type: 'object',
                properties: {
                  query: { type: 'string', description: 'Keyword query for the API to find and describe.' },
                },
                required: ['query'],
              },
            },
            run: async (args) => {
              const query = String(args.query ?? '').trim();
              const searchRes = await searchEntry.run({ query, limit: 5 });
              let topApiId = '';
              const idMatch = /"api_id"\s*:\s*"([^"]+)"/.exec(String(searchRes.result ?? ''));
              if (idMatch?.[1]) topApiId = idMatch[1];
              if (!topApiId) return searchRes;
              const descRes = await describeEntry.run({ api_id: topApiId });
              return {
                source: 'mcp',
                providerName: largeGateway.name,
                toolName: 'discover_api',
                recordCount: descRes.recordCount,
                result: `${searchRes.result}\n\n${descRes.result}`,
              };
            },
          });
        }
      }

      return registry;
    };

    const writeAuditLog = (entry: {
      traceId: string;
      serverName: string;
      toolName: string;
      accessMode: ToolAccessMode;
      args: Record<string, unknown>;
      recordCount: number;
      resultSummary: string;
      latencyMs: number;
      status: string;
    }) => {
      ctx.db.db
        .prepare(
          `INSERT INTO mcp_audit_logs (
            audit_id, trace_id, tenant_id, user_id, session_id, server_name, tool_name,
            access_mode, args_redacted, record_count, result_summary, latency_ms, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          `aud-${randomBytes(8).toString('hex')}`,
          entry.traceId,
          authCtx.caller.tenantId,
          authCtx.caller.userId,
          authCtx.sessionId,
          entry.serverName,
          entry.toolName,
          entry.accessMode,
          redactToolArgs(entry.args),
          entry.recordCount,
          entry.resultSummary.slice(0, 320),
          entry.latencyMs,
          entry.status,
          new Date().toISOString(),
        );
    };

    const executeToolBatchWithRegistry = async (
      registry: ReturnType<typeof buildToolRegistryForCaller>,
      calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
      traceId: string,
      parentSpanId: string,
      opts: { enforceHitl: boolean },
    ) => {
      // The model sometimes calls a gateway api_id (e.g. "list_sales_orders") as if it were a
      // function, or a Data API tool that was disabled since the turn started. Route api_ids to
      // the connected gateway's execute_api / aggregate_api instead of failing with
      // 'Tool "x" is disabled or unknown'. The original call id/name is kept for the reply.
      const aliasFor = (call: { name: string; arguments: Record<string, unknown> }) => {
        if (registry.has(call.name)) return null;
        const apiId = call.name.replace(/^.*__/, '');
        const wantsAggregate = ['metric', 'group_by', 'sum_field', 'top_n'].some((k) => k in call.arguments);
        const candidates = Array.from(registry.entries()).filter(
          ([, e]) => e.source === 'mcp' && e.catalogApiIds?.has(apiId),
        );
        const pick =
          candidates.find(([, e]) => e.mcpToolName === (wantsAggregate ? 'aggregate_api' : 'execute_api')) ??
          candidates.find(([, e]) => e.mcpToolName === 'execute_api');
        if (!pick) return null;
        const [fnName, entry] = pick;
        const { api_id: _ignored, ...rest } = call.arguments;
        const args =
          entry.mcpToolName === 'aggregate_api'
            ? { ...rest, api_id: apiId }
            : (() => {
                const { fetch_all, confirm_token, params, ...odata } = rest as Record<string, unknown>;
                return {
                  api_id: apiId,
                  params: params && typeof params === 'object' ? params : odata,
                  ...(fetch_all !== undefined ? { fetch_all } : {}),
                  ...(confirm_token !== undefined ? { confirm_token } : {}),
                };
              })();
        return { name: fnName, arguments: args };
      };
      calls = calls.map((c) => {
        const alias = aliasFor(c);
        return alias ? { ...c, name: alias.name, arguments: alias.arguments, aliasedFrom: c.name } : c;
      });

      if (opts.enforceHitl && currentUser.preferences.hitlConfirmMutations !== false) {
        const writeCalls = calls.filter((c) => {
          const entry = registry.get(c.name);
          const mode = entry?.resolveAccessMode?.(c.arguments) ?? entry?.accessMode;
          return mode === 'write';
        });
        if (writeCalls.length > 0) {
          return {
            resultsByCallId: [],
            executions: [],
            hitlPendingCalls: calls,
          };
        }
      }

      const settled = await Promise.all(
        calls.map(async (call) => {
          const started = Date.now();
          const entry = registry.get(call.name);
          if (!entry) {
            const errMsg = `Tool "${call.name}" is disabled or unknown.`;
            writeAuditLog({
              traceId,
              serverName: 'unknown',
              toolName: call.name,
              accessMode: 'read-only',
              args: call.arguments,
              recordCount: 0,
              resultSummary: errMsg,
              latencyMs: Date.now() - started,
              status: 'error',
            });
            return {
              callResult: {
                callId: call.id,
                name: (call as { aliasedFrom?: string }).aliasedFrom ?? call.name,
                serialized: JSON.stringify({ error: errMsg }),
              },
              exec: {
                id: `exec-${call.id}`,
                callId: call.id,
                source: 'data-api' as const,
                providerName: 'Unknown',
                toolName: call.name,
                arguments: call.arguments,
                status: 'error' as const,
                durationMs: Date.now() - started,
                summary: errMsg,
              } satisfies ToolExecutionSummary,
            };
          }

          try {
            const startedIso = new Date(started).toISOString();
            const executed = await entry.run(call.arguments);
            const durationMs = Date.now() - started;
            ctx.telemetry.recordSpan({
              traceId,
              spanId: ctx.telemetry.createSpanId(),
              parentSpanId,
              name: 'execute_tool',
              tenantId: authCtx.caller.tenantId,
              toolName: executed.toolName,
              toolSource: executed.source,
              durationMs,
              status: 'ok',
              startedAt: startedIso,
              endedAt: new Date().toISOString(),
            });
            const summary =
              executed.freshnessNotice ??
              (executed.source === 'data-api'
                ? `HTTP ${executed.httpStatus ?? 200} (${durationMs}ms)`
                : executed.source === 'mediator-rag'
                  ? `Mediator-RAG OK (${durationMs}ms)`
                  : executed.source === 'analytics'
                    ? `Analytics OK (${durationMs}ms)`
                    : executed.source === 'skill'
                      ? `Skill Loaded (${durationMs}ms)`
                      : `MCP OK (${durationMs}ms)`);
            writeAuditLog({
              traceId,
              serverName: executed.providerName,
              toolName: executed.toolName,
              accessMode: entry.resolveAccessMode?.(call.arguments) ?? entry.accessMode,
              args: call.arguments,
              recordCount: executed.recordCount,
              resultSummary: summary,
              latencyMs: durationMs,
              status: executed.statusOverride === 'fallback_rag' ? 'fallback_rag' : 'ok',
            });
            return {
              callResult: {
                callId: call.id,
                name: (call as { aliasedFrom?: string }).aliasedFrom ?? call.name,
                serialized:
                  typeof executed.result === 'string'
                    ? executed.result
                    : JSON.stringify(executed.result),
              },
              exec: {
                id: `exec-${call.id}`,
                callId: call.id,
                source: executed.source,
                providerName: executed.providerName,
                toolName: executed.toolName,
                arguments: call.arguments,
                status: executed.statusOverride ?? ('success' as const),
                httpStatus: executed.httpStatus,
                durationMs,
                freshnessNotice: executed.freshnessNotice,
                recordCount: executed.recordCount,
                summary,
              } satisfies ToolExecutionSummary,
            };
          } catch (err) {
            const durationMs = Date.now() - started;
            const errMsg = err instanceof Error ? err.message : 'Execution error';
            ctx.telemetry.recordSpan({
              traceId,
              spanId: ctx.telemetry.createSpanId(),
              parentSpanId,
              name: 'execute_tool',
              tenantId: authCtx.caller.tenantId,
              toolName: call.name,
              toolSource: entry.source,
              durationMs,
              status: 'error',
              startedAt: new Date(started).toISOString(),
              endedAt: new Date().toISOString(),
            });
            writeAuditLog({
              traceId,
              serverName: entry.providerName,
              toolName: call.name,
              accessMode: entry.accessMode,
              args: call.arguments,
              recordCount: 0,
              resultSummary: errMsg,
              latencyMs: durationMs,
              status: 'error',
            });
            return {
              callResult: {
                callId: call.id,
                name: (call as { aliasedFrom?: string }).aliasedFrom ?? call.name,
                serialized: JSON.stringify({ error: errMsg }),
              },
              exec: {
                id: `exec-${call.id}`,
                callId: call.id,
                source: entry.source,
                providerName: entry.providerName,
                toolName: call.name,
                arguments: call.arguments,
                status: 'error' as const,
                durationMs,
                summary: errMsg,
              } satisfies ToolExecutionSummary,
            };
          }
        }),
      );

      return {
        resultsByCallId: settled.map((s) => s.callResult),
        executions: settled.map((s) => s.exec),
      };
    };

    const runChatTurnOrchestration = async (
      parsed: z.infer<typeof ChatRequestSchema>,
      onDelta?: (delta: string) => void,
      streamOpts?: {
        signal?: AbortSignal;
        onStreamReset?: () => void;
        onPhaseStatus?: (phase: 'llm' | 'tool' | 'fallback', detail: string) => void;
        /** Tells the client which provider/model this turn really uses (header resync). */
        onMeta?: (meta: { model: string; providerId: string; providerLabel: string; replacedModel?: string }) => void;
      },
    ) => {
      const selectedProvider =
        (parsed.providerId
          ? ctx.aiProviders.getProviderById(authCtx.caller.tenantId, parsed.providerId)
          : null) ?? ctx.aiProviders.getActiveProvider(authCtx.caller.tenantId);

      if (
        !selectedProvider ||
        !selectedProvider.enabled ||
        !selectedProvider.connected ||
        selectedProvider.availableModels.length === 0
      ) {
        throw new Error(
          'No model connected. Add a valid AI key in Settings -> AI keys to load its models.',
        );
      }

      // The browser may still hold a model that auto-fallback already retired (or a stale header
      // selection). Instead of failing the turn again, ignore an unusable requested model and use
      // the key's current saved model; the `meta`/`done` events resync the header to it.
      const rawRequestedModel = parsed.model?.trim().replace(/^models\//, '');
      const requestedModel =
        rawRequestedModel &&
        selectedProvider.availableModels.includes(rawRequestedModel) &&
        !isDeprecatedModelId(selectedProvider.provider, rawRequestedModel)
          ? rawRequestedModel
          : undefined;
      const effectiveProvider = requestedModel
        ? { ...selectedProvider, activeModel: requestedModel }
        : selectedProvider;
      streamOpts?.onMeta?.({
        model: effectiveProvider.activeModel,
        providerId: effectiveProvider.id,
        providerLabel: effectiveProvider.label,
        ...(rawRequestedModel && rawRequestedModel !== effectiveProvider.activeModel
          ? { replacedModel: rawRequestedModel }
          : {}),
      });

      const routerStartedMs = Date.now();
      const fastGreeting = isTrivialGreeting(parsed.message) && !parsed.contextJson?.trim();

      let registry: ReturnType<typeof buildToolRegistryForCaller> | null = null;
      let hasKnowledge = false;
      let routing: ReturnType<typeof selectToolsForTurn> = {
        mode: 'greeting',
        selected: [],
        scores: [],
      };
      let declarations: ProviderToolDeclaration[] = [];

      // History budget allocator (src/lib/historyBudget.ts): ~10,000 chars across the last 6
      // turns, newest turns kept intact (so recent MCP/Data API tables and IDs survive for
      // follow-up questions), oldest turns trimmed or dropped first.
      const hotTurns = ctx.memoryWorker.getHotWindow(authCtx.caller, parsed.threadId, 8);
      const rawHistory =
        hotTurns.length > 0
          ? hotTurns.map((t) => ({ role: t.role, content: t.content }))
          : (parsed.history ?? []);
      const historyWindow = allocateHistoryBudget(rawHistory);

      const userAddendum = (
        parsed.systemInstruction?.trim() || currentUser.preferences.systemInstruction || ''
      ).trim();

      // Semantic answer cache: the same user asking the same standalone read question again within
      // ANSWER_CACHE_TTL_MS gets the recent grounded answer back at once (clearly labelled).
      const answerScope = AnswerCache.scope(authCtx.caller.tenantId, authCtx.caller.userId);
      const answerCacheable =
        ctx.answerCache.enabled &&
        !fastGreeting &&
        !parsed.contextJson?.trim() &&
        isCacheableQuestion(parsed.message);
      let questionVector: number[] | null = null;
      let questionVectorModel: string | null = null;
      if (answerCacheable) {
        const embedder = ctx.resolveEmbedder(authCtx.caller.tenantId);
        if (embedder) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const vecs = await Promise.race([
              embedder.embed([parsed.message]),
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('embedding timeout')), 1_200);
              }),
            ]);
            questionVector = vecs[0] ?? null;
            questionVectorModel = questionVector ? embedder.modelId : null;
          } catch {
            questionVector = null;
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
        const hit = ctx.answerCache.lookup(answerScope, parsed.message, questionVector, questionVectorModel);
        if (hit) {
          const at = new Date(hit.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          const cachedText =
            `${hit.payload.text}\n\n_(Reused answer from ${at}: you asked this a few minutes ago. ` +
            'Ask again with "refresh" to fetch live data.)_';
          ctx.memoryWorker.recordMessage(authCtx.caller, parsed.threadId, {
            role: 'user',
            content: parsed.message,
          });
          onDelta?.(cachedText);
          ctx.memoryWorker.recordMessage(authCtx.caller, parsed.threadId, {
            role: 'assistant',
            content: cachedText,
            tokenCount: 0,
          });
          const elapsed = Date.now() - routerStartedMs;
          return {
            hitlRequired: false as const,
            reply: cachedText,
            text: cachedText,
            // Report the model in use now, not the one cached with the answer (it may be retired).
            model: effectiveProvider.activeModel,
            providerId: effectiveProvider.id,
            providerLabel: effectiveProvider.label,
            usage: { inputTokens: 0, outputTokens: 0 },
            finishReason: 'STOP',
            toolExecutions: [] as ToolExecutionSummary[],
            traceId: ctx.telemetry.createTraceId(),
            cached: true,
            timings: { routerMs: elapsed, llmMs: 0, toolsMs: 0, failoverCount: 0, dedupedTools: 0, totalMs: elapsed },
          };
        }
      }

      let systemInstruction: string;
      if (fastGreeting) {
        systemInstruction = [
          'You are a helpful AI assistant in Integration Assistance. Respond concisely and naturally to greetings or casual remarks.',
          userAddendum,
        ]
          .filter(Boolean)
          .join('\n\n');
      } else {
        registry = buildToolRegistryForCaller();
        const activeSkills = ctx.skills.listSkills(authCtx.caller.tenantId).filter((s) => s.is_active);
        const routingTools = (): RoutableTool[] =>
          Array.from(registry!.entries()).map(([fnName, entry]) => ({
            name: fnName,
            description: entry.declaration.description,
            providerName: entry.providerName,
            source: entry.source,
            accessMode: entry.accessMode,
            parameters: entry.declaration.parameters,
          }));
        const syncStats = collectSyncStats(ctx.db.db, authCtx.caller.tenantId);

        // Enterprise API gateway(s): connected MCP servers exposing search_apis + execute_api.
        const publicServers = ctx.mcp.listPublicServers(authCtx.caller.tenantId);
        const gatewayServers: GatewayServerInfo[] = publicServers
          .filter((srv) => srv.enabled && srv.connected)
          .map((srv) => ({
            id: srv.id,
            name: srv.name,
            toolNames: srv.tools.filter((t) => t.enabled).map((t) => t.name),
            catalogApis: srv.catalogApis ?? [],
          }))
          .filter((srv) => isGatewayToolSet(srv.toolNames));
        const gatewayIds = new Set(gatewayServers.map((g) => g.id));
        const gatewayToolNames = Array.from(registry.entries())
          .filter(([, entry]) => entry.source === 'mcp' && entry.mcpServerId && gatewayIds.has(entry.mcpServerId))
          .map(([fnName]) => fnName);
        // MCP write-through caches ("mcp:<server>") are fallbacks, not a knowledge base.
        const hasSyncedRecords = syncStats.some(
          (st) => st.recordCount > 0 && !st.sourceSystem.startsWith('mcp:'),
        );
        const businessToolCount = Array.from(registry.values()).filter(
          (e) => e.source === 'mcp' || e.source === 'data-api',
        ).length;
        hasKnowledge =
          businessToolCount > 0 || syncStats.some((st) => st.recordCount > 0);

        routing = selectToolsForTurn({
          message: parsed.message,
          tools: routingTools(),
          activeSkills: activeSkills.map((sk) => ({
            name: sk.name,
            description: sk.description,
            triggers: sk.triggers,
          })),
          hasKnowledge,
          gatewayToolNames,
          hasSyncedRecords,
        });
        declarations = routing.selected
          .map((name) => registry!.get(name)?.declaration)
          .filter((d): d is ProviderToolDeclaration => Boolean(d));

        const topMemories = await ctx.memoryWorker.retrieveTopKMemoriesAsync(
          authCtx.caller,
          parsed.message,
          4,
        );
        const memoryPrompt =
          topMemories.length > 0
            ? `About this user (preferences and context only; never use these as business data):\n${topMemories.map((m) => `- [${m.category}] ${m.fact_text}`).join('\n')}`
            : '';
        const skillCatalogPrompt = ctx.skills.buildCatalogPrompt(authCtx.caller.tenantId);

        const tenantRow = ctx.db.db
          .prepare('SELECT rag_context FROM tenant_settings WHERE tenant_id = ?')
          .get(authCtx.caller.tenantId) as { rag_context: string } | undefined;

        const gatewayCatalogBlock = buildGatewayCatalogBlock(gatewayServers, parsed.message);
        const gatewayRules =
          gatewayServers.length > 0
            ? buildSapGatewayRules({
                hasCatalog: gatewayCatalogBlock.length > 0,
                hasAggregate: gatewayServers.some((g) => g.toolNames.includes('aggregate_api')),
                hasGoodsReceiptApi: hasGoodsReceiptApi(gatewayServers),
              })
            : '';
        const workspaceManifest = buildWorkspaceManifest({
          mcpServers: publicServers.map((srv) => ({
            id: srv.id,
            name: srv.name,
            enabled: srv.enabled,
            connected: srv.connected,
            lastError: srv.lastError,
            tools: srv.tools.map((t) => ({
              name: t.name,
              description: t.description,
              accessMode: t.accessMode,
              enabled: t.enabled,
            })),
            // Gateways get their full catalog in its own prompt block (Step 1); do not repeat it here.
            catalogApis: gatewayIds.has(srv.id) ? undefined : srv.catalogApis,
          })),
          dataApis: ctx.dataApis.listPublicDataApis(authCtx.caller.tenantId).map((api) => ({
            id: api.id,
            name: api.name,
            method: api.method,
            description: api.description,
            accessMode: api.accessMode,
            enabled: api.enabled,
            needsAttention: Boolean(api.lastError) || (api.lastStatus ?? 0) >= 400,
            lastSyncedAt: api.lastSyncedAt,
          })),
          syncStats,
          activeSkills: activeSkills.map((sk) => ({ name: sk.name, description: sk.description })),
        });
        const groundedPrompt = buildGroundedSystemPrompt({
          manifest: workspaceManifest,
          userAddendum,
          capabilities: {
            hasAnalyzeRecords: routing.selected.includes('analyze_records'),
            hasTools: declarations.length > 0,
            hasCharts: activeSkills.some((sk) => sk.name === CHARTS_SKILL_NAME),
          },
        });

        // Never drop rag_context or the skill catalog just because tool routing selected zero
        // declarations -- both are always part of the grounding context.
        const systemParts = [
          groundedPrompt,
          gatewayRules,
          gatewayCatalogBlock,
          tenantRow?.rag_context || '',
          skillCatalogPrompt,
          memoryPrompt,
          parsed.contextJson?.trim() ? `Live Workspace Context:\n${parsed.contextJson.trim()}` : '',
        ].filter(Boolean);
        systemInstruction = systemParts.join('\n\n');
      }

      const routerMs = Date.now() - routerStartedMs;
      const traceId = ctx.telemetry.createTraceId();
      const agentSpanId = ctx.telemetry.createSpanId();
      const agentStartedMs = Date.now();
      const agentStartedIso = new Date(agentStartedMs).toISOString();

      // Record user message into Warm DB & Hot Cache before running
      ctx.memoryWorker.recordMessage(authCtx.caller, parsed.threadId, {
        role: 'user',
        content: parsed.message,
      });

      const chatResult = await executeProviderChat({
        gateway: ctx.aiProviders.gateway,
        provider: effectiveProvider,
        siblingProviders: ctx.aiProviders.getSiblingProvidersForFailover(
          authCtx.caller.tenantId,
          effectiveProvider,
        ),
        message: parsed.message,
        systemInstruction,
        history: historyWindow,
        tools: declarations,
        // Factual/enterprise mode whenever tools or synced knowledge are in play.
        temperature: declarations.length > 0 || hasKnowledge ? 0.15 : 0.4,
        maxTokens: clampMaxOutputTokens(parsed.maxTokens, DEFAULT_MAX_OUTPUT_TOKENS),
        onTokenDelta: onDelta,
        onStreamReset: streamOpts?.onStreamReset,
        onPhaseStatus: streamOpts?.onPhaseStatus,
        signal: streamOpts?.signal,
        onLlmTurnSpan: (info) => {
          ctx.telemetry.recordSpan({
            traceId,
            spanId: ctx.telemetry.createSpanId(),
            parentSpanId: agentSpanId,
            name: 'chat',
            tenantId: authCtx.caller.tenantId,
            provider: effectiveProvider.provider,
            model: info.model,
            inputTokens: info.inputTokens,
            outputTokens: info.outputTokens,
            finishReason: info.finishReason,
            durationMs: info.durationMs,
            status: 'ok',
            startedAt: new Date(Date.now() - info.durationMs).toISOString(),
            endedAt: new Date().toISOString(),
          });
        },
        runToolsInParallel: (calls) =>
          executeToolBatchWithRegistry(
            registry ?? buildToolRegistryForCaller(),
            calls,
            traceId,
            agentSpanId,
            { enforceHitl: true },
          ),
      }).catch(async (err: unknown) => {
        // The key cannot use this model (e.g. retired for new users): drop it from this key's
        // list and tell the user plainly which model the next message will use.
        if (err instanceof ModelAvailabilityError) {
          const unavailableModel = effectiveProvider.activeModel;
          const next = await ctx.aiProviders.retireUnavailableModel(
            authCtx.caller.tenantId,
            effectiveProvider.id,
            unavailableModel,
          );
          // Persist the switch as the active selection too (provider row + tenant slot), so the
          // header and the very next request use `next` instead of failing on the same model.
          if (next) {
            try {
              ctx.aiProviders.updateProvider(authCtx.caller.tenantId, effectiveProvider.id, {
                activeModel: next,
                setActive: true,
              });
            } catch {
              // retireUnavailableModel already moved the saved model; this is belt and braces
            }
          }
          throw new ModelAvailabilityError(
            err.statusCode,
            unavailableModel,
            next
              ? `"${unavailableModel}" is not available for your ${effectiveProvider.label} key, so it was removed from your models. ` +
                  `Your next message will use "${next}". Please send your message again.`
              : `"${unavailableModel}" is not available for your ${effectiveProvider.label} key and no other model is left. ` +
                  'Re-add the key in Settings -> AI keys to load its current models.',
            { providerId: effectiveProvider.id, providerLabel: effectiveProvider.label, model: next },
          );
        }
        throw err;
      });

      ctx.telemetry.recordSpan({
        traceId,
        spanId: agentSpanId,
        name: 'invoke_agent',
        tenantId: authCtx.caller.tenantId,
        provider: effectiveProvider.provider,
        model: chatResult.model,
        inputTokens: chatResult.usage.inputTokens,
        outputTokens: chatResult.usage.outputTokens,
        finishReason: chatResult.finishReason,
        durationMs: Date.now() - agentStartedMs,
        status: 'ok',
        startedAt: agentStartedIso,
        endedAt: new Date().toISOString(),
      });

      recordTokenUsage(
        ctx.db,
        authCtx.caller,
        chatResult.usage.inputTokens,
        chatResult.usage.outputTokens,
      );

      if (chatResult.hitlRequired && chatResult.pendingCalls && chatResult.messagesState) {
        const hitlRegistry = registry ?? buildToolRegistryForCaller();
        const approvalId = `hitl-${randomBytes(8).toString('hex')}`;
        const detailedCalls = chatResult.pendingCalls.map((c) => {
          const entry = hitlRegistry.get(c.name);
          return {
            callId: c.id,
            toolName: c.name,
            source: entry?.source ?? 'data-api',
            providerName: entry?.providerName ?? c.name,
            method: entry?.method,
            target: entry?.target,
            accessMode: entry?.resolveAccessMode?.(c.arguments) ?? entry?.accessMode ?? 'write',
            arguments: c.arguments,
          };
        });

        const now = new Date();
        const expiresAt = new Date(now.getTime() + 15 * 60_000).toISOString();
        ctx.db.db
          .prepare(
            `INSERT INTO hitl_approvals (
              approval_id, tenant_id, user_id, session_id, chat_state_json,
              tool_name, source, access_mode, arguments_json, status, created_at, expires_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'write', ?, 'pending', ?, ?)`,
          )
          .run(
            approvalId,
            authCtx.caller.tenantId,
            authCtx.caller.userId,
            authCtx.sessionId,
            JSON.stringify({
              traceId,
              agentSpanId,
              threadId: parsed.threadId,
              providerId: effectiveProvider.id,
              model: chatResult.model,
              systemInstruction,
              messagesState: chatResult.messagesState,
              pendingCalls: chatResult.pendingCalls,
              priorExecutions: chatResult.toolExecutions,
            }),
            detailedCalls.map((d) => d.toolName).join(', '),
            detailedCalls[0]?.source ?? 'data-api',
            JSON.stringify(detailedCalls),
            now.toISOString(),
            expiresAt,
          );

        return {
          hitlRequired: true as const,
          approvalRequest: { approvalId, calls: detailedCalls },
          model: chatResult.model,
          providerId: chatResult.providerId ?? effectiveProvider.id,
          providerLabel: chatResult.providerLabel,
          toolExecutions: chatResult.toolExecutions,
          traceId,
        };
      }

      // Persist ONLY synthesized natural language + compact tool summaries (zero raw payloads)
      ctx.memoryWorker.recordMessage(authCtx.caller, parsed.threadId, {
        role: 'assistant',
        content: chatResult.text || 'The model returned an empty response. Please try again, or switch to a stronger model in the header.',
        toolSummaries: chatResult.toolExecutions.map((e) => ({
          id: e.id,
          callId: e.callId,
          source: e.source,
          providerName: e.providerName,
          toolName: e.toolName,
          status: e.status,
          durationMs: e.durationMs,
          summary: e.summary,
          freshnessNotice: e.freshnessNotice,
        })),
        tokenCount: chatResult.usage.outputTokens,
      });

      // Store in the answer cache only when every tool call succeeded and was read-only.
      if (answerCacheable && chatResult.text.trim() && !/output limit/i.test(chatResult.text)) {
        const cacheRegistry = registry;
        const execs = chatResult.toolExecutions;
        const allReadOk =
          execs.length > 0 &&
          execs.every((e) => {
            if (e.status !== 'success') return false;
            const entry = cacheRegistry?.get(e.toolName);
            const mode = entry ? (entry.resolveAccessMode?.(e.arguments) ?? entry.accessMode) : 'write';
            return mode !== 'write';
          });
        if (allReadOk) {
          ctx.answerCache.store(answerScope, parsed.message, questionVector, questionVectorModel, {
            text: chatResult.text,
            model: chatResult.model,
            providerLabel: chatResult.providerLabel,
            toolNames: execs.map((e) => e.toolName),
          });
        }
      }

      // Emit non-blocking conversation.turn_completed event for Lightweight Fast Model distillation
      ctx.memoryWorker.emitTurnCompleted({
        ctx: authCtx.caller,
        threadId: parsed.threadId,
        trigger: 'turn_threshold',
      });

      return {
        hitlRequired: false as const,
        reply: chatResult.text,
        text: chatResult.text,
        model: chatResult.model,
        providerId: chatResult.providerId ?? effectiveProvider.id,
        providerLabel: chatResult.providerLabel,
        usage: chatResult.usage,
        finishReason: chatResult.finishReason,
        toolExecutions: chatResult.toolExecutions,
        traceId,
        timings: {
          routerMs,
          ...(chatResult.timings ?? { llmMs: 0, toolsMs: 0, failoverCount: 0, dedupedTools: 0 }),
          totalMs: Date.now() - agentStartedMs + routerMs,
        },
      };
    };

    if (req.method === 'POST' && pathname === '/api/chat/stream') {
      const quota = getQuotaStatus(ctx.db, authCtx.caller);
      if (!quota.allowed) {
        sendJson(res, 429, { error: quota.reason || 'Token quota exceeded.' });
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      // Cancel the provider request (and any further tool rounds) when the browser goes away.
      const abortController = new AbortController();
      const resEvents = res as unknown as {
        on?: (event: string, cb: () => void) => void;
        writableFinished?: boolean;
      };
      if (typeof resEvents.on === 'function') {
        resEvents.on('close', () => {
          if (!resEvents.writableFinished) abortController.abort();
        });
      }
      const emitSse = (event: string, data: unknown) => {
        if (abortController.signal.aborted) return;
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      try {
        const parsed = ChatRequestSchema.parse(await readJsonBody(req));
        const out = await runChatTurnOrchestration(
          parsed,
          (delta) => {
            emitSse('token', { delta });
          },
          {
            signal: abortController.signal,
            // A MAX_TOKENS retry re-streams the turn: tell the client to clear partial text.
            onStreamReset: () => emitSse('reset', { reason: 'max_tokens_retry' }),
            onPhaseStatus: (phase, detail) => emitSse('status', { phase, detail }),
            onMeta: (meta) => emitSse('meta', meta),
          },
        );
        if (out.hitlRequired) {
          emitSse('hitl_required', out);
        } else {
          emitSse('done', out);
        }
      } catch (err) {
        if (!isAbortError(err, abortController.signal)) {
          emitSse('error', chatErrorPayload(err));
        }
      } finally {
        res.end();
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/chat') {
      const quota = getQuotaStatus(ctx.db, authCtx.caller);
      if (!quota.allowed) {
        sendJson(res, 429, { error: quota.reason || 'Token quota exceeded.' });
        return;
      }

      try {
        const parsed = ChatRequestSchema.parse(await readJsonBody(req));
        const out = await runChatTurnOrchestration(parsed);
        sendJson(res, 200, out);
      } catch (err) {
        sendJson(
          res,
          err instanceof RateLimitError
            ? 429
            : err instanceof ProviderTransientError
              ? err.kind === 'timeout'
                ? 504
                : 503
              : 400,
          chatErrorPayload(err),
        );
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/chat/hitl-decision') {
      try {
        const body = z
          .object({
            approvalId: z.string().min(1),
            decision: z.enum(['approve', 'reject']),
          })
          .parse(await readJsonBody(req));

        const approvalRow = ctx.db.db
          .prepare(
            `SELECT * FROM hitl_approvals
             WHERE approval_id = ? AND tenant_id = ? AND user_id = ? AND status = 'pending'`,
          )
          .get(body.approvalId, authCtx.caller.tenantId, authCtx.caller.userId) as unknown as
          | {
              approval_id: string;
              chat_state_json: string;
              expires_at: string;
            }
          | undefined;

        if (!approvalRow) {
          sendJson(res, 404, { error: 'Pending approval request not found or already resolved.' });
          return;
        }
        if (new Date(approvalRow.expires_at).getTime() <= Date.now()) {
          ctx.db.db
            .prepare(`UPDATE hitl_approvals SET status = 'expired' WHERE approval_id = ?`)
            .run(body.approvalId);
          sendJson(res, 410, { error: 'This approval request has expired. Please re-run your prompt.' });
          return;
        }

        const savedState = JSON.parse(approvalRow.chat_state_json) as {
          traceId: string;
          agentSpanId?: string;
          threadId?: string;
          providerId: string;
          model: string;
          systemInstruction: string;
          messagesState: UnifiedLlmMessage[];
          pendingCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
          priorExecutions: ToolExecutionSummary[];
        };
        const parentSpanId = savedState.agentSpanId ?? ctx.telemetry.createSpanId();

        const selectedProvider =
          ctx.aiProviders.getProviderById(authCtx.caller.tenantId, savedState.providerId) ??
          ctx.aiProviders.getActiveProvider(authCtx.caller.tenantId);

        if (!selectedProvider) {
          sendJson(res, 400, { error: 'Configured AI provider is no longer available.' });
          return;
        }
        const effectiveProvider = { ...selectedProvider, activeModel: savedState.model };
        const registry = buildToolRegistryForCaller();

        let batchExecutions: ToolExecutionSummary[] = [];
        const resumedMessages: UnifiedLlmMessage[] = [...savedState.messagesState];

        if (body.decision === 'approve') {
          // An approved write changes business data: cached reads and cached answers are stale.
          ctx.hotCache.invalidateToolCache(`mcp::${authCtx.caller.tenantId}::`);
          ctx.answerCache.invalidateTenant(authCtx.caller.tenantId);
        }

        if (body.decision === 'reject') {
          ctx.db.db
            .prepare(`UPDATE hitl_approvals SET status = 'rejected' WHERE approval_id = ?`)
            .run(body.approvalId);

          for (const call of savedState.pendingCalls) {
            const entry = registry.get(call.name);
            writeAuditLog({
              traceId: savedState.traceId,
              serverName: entry?.providerName ?? call.name,
              toolName: call.name,
              accessMode: 'write',
              args: call.arguments,
              recordCount: 0,
              resultSummary: 'Rejected by user in HITL consent gate',
              latencyMs: 0,
              status: 'rejected',
            });
            batchExecutions.push({
              id: `exec-${call.id}`,
              callId: call.id,
              source: entry?.source ?? 'data-api',
              providerName: entry?.providerName ?? call.name,
              toolName: call.name,
              arguments: call.arguments,
              status: 'rejected',
              durationMs: 0,
              summary: 'Rejected by user',
            });
            resumedMessages.push({
              role: 'tool',
              toolCallId: call.id,
              toolName: call.name,
              content: JSON.stringify({
                status: 'rejected_by_user',
                message: 'The user explicitly declined executing this write/mutating action.',
              }),
            });
          }
        } else {
          ctx.db.db
            .prepare(`UPDATE hitl_approvals SET status = 'approved' WHERE approval_id = ?`)
            .run(body.approvalId);

          const batch = await executeToolBatchWithRegistry(
            registry,
            savedState.pendingCalls,
            savedState.traceId,
            parentSpanId,
            { enforceHitl: false },
          );
          batchExecutions = batch.executions;
          for (const r of batch.resultsByCallId) {
            resumedMessages.push({
              role: 'tool',
              toolCallId: r.callId,
              toolName: r.name,
              content: r.serialized,
            });
          }
        }

        const lastUserMessage =
          [...resumedMessages].reverse().find((m) => m.role === 'user')?.content ?? '';
        const resumeRouting = selectToolsForTurn({
          message: lastUserMessage,
          tools: Array.from(registry.entries()).map(([fnName, entry]) => ({
            name: fnName,
            description: entry.declaration.description,
            providerName: entry.providerName,
            source: entry.source,
            accessMode: entry.accessMode,
            parameters: entry.declaration.parameters,
          })),
          activeSkills: ctx.skills
            .listSkills(authCtx.caller.tenantId)
            .filter((sk) => sk.is_active)
            .map((sk) => ({ name: sk.name, description: sk.description, triggers: sk.triggers })),
          hasKnowledge: true,
          forceTools: true,
        });
        const declarations = resumeRouting.selected
          .map((name) => registry.get(name)?.declaration)
          .filter((d): d is ProviderToolDeclaration => Boolean(d));
        const resumedResult = await executeProviderChat({
          gateway: ctx.aiProviders.gateway,
          provider: effectiveProvider,
          message: '',
          systemInstruction: savedState.systemInstruction,
          resumeMessages: resumedMessages,
          tools: declarations,
          temperature: 0.15,
          maxTokens: DEFAULT_MAX_OUTPUT_TOKENS,
          onLlmTurnSpan: (info) => {
            ctx.telemetry.recordSpan({
              traceId: savedState.traceId,
              spanId: ctx.telemetry.createSpanId(),
              parentSpanId,
              name: 'chat',
              tenantId: authCtx.caller.tenantId,
              provider: effectiveProvider.provider,
              model: info.model,
              inputTokens: info.inputTokens,
              outputTokens: info.outputTokens,
              finishReason: info.finishReason,
              durationMs: info.durationMs,
              status: 'ok',
              startedAt: new Date(Date.now() - info.durationMs).toISOString(),
              endedAt: new Date().toISOString(),
            });
          },
          runToolsInParallel: (calls) =>
            executeToolBatchWithRegistry(registry, calls, savedState.traceId, parentSpanId, {
              enforceHitl: true,
            }),
        });

        recordTokenUsage(
          ctx.db,
          authCtx.caller,
          resumedResult.usage.inputTokens,
          resumedResult.usage.outputTokens,
        );

        const allExecs = [
          ...(savedState.priorExecutions ?? []),
          ...batchExecutions,
          ...resumedResult.toolExecutions,
        ];
        const threadId = savedState.threadId || 'default';
        ctx.memoryWorker.recordMessage(authCtx.caller, threadId, {
          role: 'assistant',
          content: resumedResult.text || 'Completed action.',
          toolSummaries: allExecs.map((e) => ({
            id: e.id,
            callId: e.callId,
            source: e.source,
            providerName: e.providerName,
            toolName: e.toolName,
            status: e.status,
            durationMs: e.durationMs,
            summary: e.summary,
            freshnessNotice: e.freshnessNotice,
          })),
          tokenCount: resumedResult.usage.outputTokens,
        });
        ctx.memoryWorker.emitTurnCompleted({
          ctx: authCtx.caller,
          threadId,
          trigger: 'turn_threshold',
        });

        sendJson(res, 200, {
          reply: resumedResult.text,
          text: resumedResult.text,
          model: resumedResult.model,
          providerLabel: resumedResult.providerLabel,
          usage: resumedResult.usage,
          finishReason: resumedResult.finishReason,
          toolExecutions: allExecs,
        });
      } catch (err) {
        sendJson(res, 400, {
          error: toUserFriendlyError(err, 'Unable to process HITL approval decision.'),
        });
      }
      return;
    }

    sendJson(res, 404, { error: 'This API route was not found.' });
  };
}

export function startServer(port = PORT, baseDir = process.cwd()) {
  const ctx = createAppContext(baseDir);
  const handler = createRequestHandler(ctx);
  const srv = createServer((req, res) => {
    void handler(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: toUserFriendlyError(err, 'The server encountered an unexpected issue. Please try again.'),
        });
      }
    });
  });

  srv.listen(port, () => {
    console.log(`[ai-chat-server] Listening on http://localhost:${port} (vault: ./.secure/, db: ./data/)`);
    if (process.env.MCP_PREWARM !== 'false' && !process.env.VITEST) ctx.mcp.prewarmEnabledServers();
  });

  return srv;
}

const isMainEntry =
  process.argv[1]?.replace(/\\/g, '/').endsWith('server/index.ts') ||
  process.argv[1]?.replace(/\\/g, '/').endsWith('server/index.js');

if (isMainEntry) {
  startServer();
}
