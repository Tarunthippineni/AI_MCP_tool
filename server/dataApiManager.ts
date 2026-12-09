import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type {
  CallerContext,
  LiveToolAdapter,
  ToolAccessMode,
  ToolInvocationSpec,
  ToolResultEnvelope,
} from './contracts.js';
import type { WorkspaceDb } from './db.js';
import {
  assertSafeOutboundHttpUrl,
  validateArgsAgainstJsonSchema,
} from './guardrails.js';
import {
  MediatorRagService,
  normalizeToMediatorRecords,
  RestDataApiSyncAdapter,
} from './mediatorRag.js';
import { extractEnvelopeCollection, unwrapMcpCallToolResult } from './mcpGatewayHelpers.js';
import type { EmbeddingProvider } from './retrieval/embeddings.js';
import type { ProviderToolDeclaration } from './llmGateway.js';
import {
  maskSecretValue,
  parseDotEnvText,
  type HttpMethodType,
  type SecurityVault,
} from './securityVault.js';

export const HTTP_METHODS: readonly HttpMethodType[] = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
];

export interface PaginationConfig {
  limitParam: string;
  fieldsParam: string;
  cursorParam: string;
  defaultLimit: number;
  maxLimit: number;
}

export const DEFAULT_PAGINATION_CONFIG: PaginationConfig = {
  limitParam: 'limit',
  fieldsParam: 'fields',
  cursorParam: 'cursor',
  defaultLimit: 25,
  maxLimit: 100,
};

export const DataApiInputSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1, 'API name is required.').max(100),
  toolName: z.string().optional(),
  description: z.string().max(1000).optional().default('Execute dynamic REST Data API call'),
  url: z.string().optional(),
  baseUrl: z.string().optional(),
  path: z.string().optional().default(''),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']).default('GET'),
  accessMode: z.enum(['read-only', 'write']).optional(),
  headers: z
    .array(z.object({ key: z.string(), value: z.string() }))
    .optional()
    .default([]),
  queryParams: z
    .array(z.object({ key: z.string(), value: z.string() }))
    .optional()
    .default([]),
  bodyTemplate: z.string().max(16_000).optional().default(''),
  requestSchema: z.record(z.string(), z.unknown()).optional(),
  responseSchema: z.record(z.string(), z.unknown()).optional(),
  paginationConfig: z
    .object({
      limitParam: z.string().default('limit'),
      fieldsParam: z.string().default('fields'),
      cursorParam: z.string().default('cursor'),
      defaultLimit: z.number().int().min(1).max(200).default(25),
      maxLimit: z.number().int().min(1).max(500).default(100),
    })
    .optional(),
  syncEnabled: z.boolean().optional().default(false),
  syncEntityType: z.string().max(80).optional().default('record'),
  syncFieldMap: z.record(z.string(), z.string()).optional().default({}),
  aclScopes: z.array(z.string()).optional().default(['member', 'admin']),
  envText: z.string().max(16_000).optional(),
  envSecrets: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().optional().default(true),
});

export interface DataApiRecord {
  id: string;
  tenantId: string;
  name: string;
  toolName: string;
  description: string;
  baseUrl: string;
  path: string;
  url: string;
  method: HttpMethodType;
  accessMode: ToolAccessMode;
  headers: Array<{ key: string; value: string }>;
  queryParams: Array<{ key: string; value: string }>;
  bodyTemplate: string;
  requestSchema: Record<string, unknown>;
  responseSchema: Record<string, unknown>;
  paginationConfig: PaginationConfig;
  syncEnabled: boolean;
  syncEntityType: string;
  syncFieldMap: Record<string, string>;
  aclScopes: string[];
  envSecrets: Record<string, string>;
  enabled: boolean;
  connected: boolean;
  lastStatus?: number;
  lastTestedAt?: string;
  lastSyncedAt?: string;
  lastError?: string;
}

interface DbDataApiRow {
  api_id: string;
  tenant_id: string;
  name: string;
  tool_name: string;
  description: string;
  base_url: string;
  path: string;
  method: HttpMethodType;
  access_mode: ToolAccessMode;
  headers_json: string;
  query_params_json: string;
  body_template: string;
  request_schema_json: string;
  response_schema_json: string;
  pagination_config_json: string;
  sync_enabled: number;
  sync_entity_type: string;
  sync_field_map_json: string;
  acl_scopes_json: string;
  secret_ref: string;
  env_keys_json: string;
  enabled: number;
  connected: number;
  last_status: number | null;
  last_tested_at: string | null;
  last_synced_at: string | null;
  last_error: string | null;
}

interface CircuitState {
  failures: number;
  openedUntil: number;
}

const DATA_API_TIMEOUT_MS = 12_000;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_OPEN_MS = 30_000;

export function sanitizeToolIdentifier(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const safe = normalized || 'data_api_tool';
  return (/^[a-z_]/.test(safe) ? safe : `fn_${safe}`).slice(0, 64);
}

function defaultAccessModeForMethod(method: HttpMethodType): ToolAccessMode {
  return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ? 'write' : 'read-only';
}

function splitBaseUrlAndPath(input: z.infer<typeof DataApiInputSchema>): {
  baseUrl: string;
  path: string;
  fullUrl: string;
} {
  const rawFull = input.url?.trim();
  const rawBase = input.baseUrl?.trim();
  const rawPath = input.path?.trim() ?? '';

  if (rawBase) {
    const cleanBase = rawBase.replace(/\/+$/, '');
    const cleanPath = rawPath ? (rawPath.startsWith('/') ? rawPath : `/${rawPath}`) : '';
    const joined = `${cleanBase}${cleanPath}`;
    assertSafeOutboundHttpUrl(joined);
    return { baseUrl: cleanBase, path: cleanPath, fullUrl: joined };
  }

  if (!rawFull) {
    throw new Error('Enter a valid http(s) Base URL or endpoint URL.');
  }
  if (/^\{\{\s*[A-Z0-9_.-]+\s*\}\}/.test(rawFull)) {
    const slashIdx = rawFull.indexOf('/');
    const baseUrl = slashIdx > 0 ? rawFull.slice(0, slashIdx) : rawFull;
    const path = slashIdx > 0 ? rawFull.slice(slashIdx) : '';
    return { baseUrl, path, fullUrl: rawFull };
  }
  const parsed = assertSafeOutboundHttpUrl(rawFull);
  const baseUrl = `${parsed.protocol}//${parsed.host}`;
  const path = `${parsed.pathname === '/' && !rawFull.endsWith('/') ? '' : parsed.pathname}${parsed.search}`;
  return { baseUrl, path, fullUrl: rawFull };
}

function resolveTemplateString(
  template: string,
  envVars: Record<string, string>,
  args: Record<string, unknown>,
): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_full, key: string) => {
    if (key in envVars) return envVars[key] ?? '';
    if (key in args && args[key] !== undefined && args[key] !== null) {
      return String(args[key]);
    }
    return '';
  });
}

function extractDynamicParamNames(api: DataApiRecord, secretKeys: Set<string>): string[] {
  const found = new Set<string>();
  const scan = (str: string) => {
    const regex = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;
    let match = regex.exec(str);
    while (match !== null) {
      const name = match[1]!;
      const isEnvPlaceholder = /^[A-Z][A-Z0-9_]{2,}$/.test(name);
      if (!secretKeys.has(name) && !isEnvPlaceholder) {
        found.add(name);
      }
      match = regex.exec(str);
    }
  };

  scan(api.url);
  for (const h of api.headers) scan(h.value);
  for (const q of api.queryParams) scan(q.value);
  if (api.bodyTemplate) scan(api.bodyTemplate);
  return Array.from(found);
}

function masksFromHeaders(
  headers: Array<{ key: string; value: string }>,
): Array<{ key: string; value: string }> {
  return headers.map((h) => {
    const lower = h.key.toLowerCase();
    const isSensitiveHeader =
      (lower === 'authorization' ||
        lower.includes('api-key') ||
        lower.includes('secret') ||
        lower.includes('token')) &&
      !h.value.includes('{{');
    return {
      key: h.key,
      value: isSensitiveHeader ? maskSecretValue(h.value) : h.value,
    };
  });
}

function pickFieldsFromRecord(obj: unknown, fields: string[] | undefined): unknown {
  if (!fields || fields.length === 0 || !obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return obj;
  }
  const allow = new Set(fields);
  const src = obj as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of allow) {
    if (key in src) out[key] = src[key];
  }
  return out;
}

export function shapeResponsePayload(
  rawData: unknown,
  opts: { limit: number; fields?: string[] },
): { shaped: unknown; truncated: boolean; recordCount: number } {
  const limit = Math.max(1, opts.limit);
  const unwrapped = unwrapMcpCallToolResult(rawData, { throwOnError: false });
  const extracted = extractEnvelopeCollection(unwrapped);
  if (extracted) {
    const truncated = extracted.items.length > limit;
    const sliced = extracted.items
      .slice(0, limit)
      .map((item) => pickFieldsFromRecord(item, opts.fields));
    return {
      shaped: extracted.rebuildShaped(sliced, truncated, (item) =>
        pickFieldsFromRecord(item, opts.fields),
      ),
      truncated,
      recordCount: sliced.length,
    };
  }

  return { shaped: unwrapped, truncated: false, recordCount: unwrapped === undefined ? 0 : 1 };
}

function parseFieldsArg(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    const list = raw.map((x) => String(x).trim()).filter(Boolean);
    return list.length > 0 ? list : undefined;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const list = raw.split(',').map((x) => x.trim()).filter(Boolean);
    return list.length > 0 ? list : undefined;
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class RestDataApiToolAdapter implements LiveToolAdapter {
  readonly spec: ToolInvocationSpec;

  constructor(
    private readonly api: DataApiRecord,
    private readonly manager: DataApiManager,
    caller: CallerContext,
  ) {
    this.spec = {
      tool_name: api.toolName,
      source: 'data-api',
      access_mode: api.accessMode,
      input_schema: manager.buildInputSchema(api),
      pagination: {
        limit: api.paginationConfig.defaultLimit,
      },
      caller: {
        tenant_id: caller.tenantId,
        user_id: caller.userId,
        user_scopes: caller.aclRoles,
      },
    };
  }

  async execute(args: Record<string, unknown>, ctx: CallerContext): Promise<ToolResultEnvelope> {
    const started = Date.now();
    const validation = validateArgsAgainstJsonSchema(args, this.spec.input_schema);
    if (!validation.valid) {
      return {
        status: 'error',
        summary: `Schema validation failed: ${validation.errors.join(' ')}`,
        payload: { errors: validation.errors },
        metadata: {
          source: `data-api:${this.api.name}`,
          fetched_at: new Date().toISOString(),
          truncated: false,
          record_count: 0,
          latency_ms: Date.now() - started,
        },
      };
    }

    const reqLimit = Number(validation.sanitized[this.api.paginationConfig.limitParam] ?? this.api.paginationConfig.defaultLimit);
    const boundedLimit = Math.min(
      this.api.paginationConfig.maxLimit,
      Math.max(1, Number.isFinite(reqLimit) ? reqLimit : this.api.paginationConfig.defaultLimit),
    );
    const fields = parseFieldsArg(validation.sanitized[this.api.paginationConfig.fieldsParam]);

    try {
      const out = await this.manager.executeDataApi(this.api, validation.sanitized);
      if (out.status >= 500) {
        throw new Error(`Upstream HTTP ${out.status} ${out.statusText}`.trim());
      }
      const { shaped, truncated, recordCount } = shapeResponsePayload(out.data, {
        limit: boundedLimit,
        fields,
      });
      return {
        status: out.status >= 200 && out.status < 400 ? 'ok' : 'error',
        summary: `HTTP ${out.status} · ${recordCount} record(s)${truncated ? ' (paginated)' : ''}`,
        payload: shaped,
        metadata: {
          source: `data-api:${this.api.name}`,
          fetched_at: new Date().toISOString(),
          truncated,
          record_count: recordCount,
          latency_ms: Date.now() - started,
          http_status: out.status,
        },
      };
    } catch (err) {
      // Graceful degradation fallback to Mediator-RAG if synced data exists
      if (this.api.accessMode === 'read-only') {
        const fallback = this.manager.mediatorRag.buildFallbackEnvelope(
          ctx,
          this.api.id,
          JSON.stringify(validation.sanitized),
        );
        if (fallback) {
          return {
            ...fallback,
            metadata: {
              ...fallback.metadata,
              latency_ms: Date.now() - started,
            },
          };
        }
      }

      const msg = err instanceof Error ? err.message : 'Data API request failed';
      return {
        status: 'error',
        summary: msg,
        payload: { error: msg },
        metadata: {
          source: `data-api:${this.api.name}`,
          fetched_at: new Date().toISOString(),
          truncated: false,
          record_count: 0,
          latency_ms: Date.now() - started,
        },
      };
    }
  }
}

export class DataApiManager {
  readonly mediatorRag: MediatorRagService;
  private readonly circuits = new Map<string, CircuitState>();

  constructor(
    private readonly vault: SecurityVault,
    private readonly db: WorkspaceDb,
  ) {
    this.mediatorRag = new MediatorRagService(db);
  }

  private rowToRecord(row: DbDataApiRow): DataApiRecord {
    const parseJson = <T>(raw: string, fallback: T): T => {
      try {
        return JSON.parse(raw) as T;
      } catch {
        return fallback;
      }
    };

    const envSecrets = row.secret_ref
      ? this.vault.readDataApiEnv(row.tenant_id, row.api_id)
      : {};
    const url = `${row.base_url.replace(/\/+$/, '')}${row.path}`;

    return {
      id: row.api_id,
      tenantId: row.tenant_id,
      name: row.name,
      toolName: row.tool_name,
      description: row.description,
      baseUrl: row.base_url,
      path: row.path,
      url,
      method: row.method,
      accessMode: row.access_mode,
      headers: parseJson(row.headers_json, []),
      queryParams: parseJson(row.query_params_json, []),
      bodyTemplate: row.body_template,
      requestSchema: parseJson(row.request_schema_json, {}),
      responseSchema: parseJson(row.response_schema_json, {}),
      paginationConfig: {
        ...DEFAULT_PAGINATION_CONFIG,
        ...parseJson<Partial<PaginationConfig>>(row.pagination_config_json, {}),
      },
      syncEnabled: Boolean(row.sync_enabled),
      syncEntityType: row.sync_entity_type || 'record',
      syncFieldMap: parseJson(row.sync_field_map_json, {}),
      aclScopes: parseJson(row.acl_scopes_json, ['member', 'admin']),
      envSecrets,
      enabled: Boolean(row.enabled),
      connected: Boolean(row.connected),
      lastStatus: row.last_status ?? undefined,
      lastTestedAt: row.last_tested_at ?? undefined,
      lastSyncedAt: row.last_synced_at ?? undefined,
      lastError: row.last_error ?? undefined,
    };
  }

  listPublicDataApis(tenantId: string) {
    const rows = this.db.db
      .prepare('SELECT * FROM data_apis WHERE tenant_id = ? ORDER BY updated_at ASC')
      .all(tenantId) as unknown as DbDataApiRow[];

    return rows.map((row) => {
      const api = this.rowToRecord(row);
      return {
        ...api,
        headers: masksFromHeaders(api.headers),
        envSecretKeys: Object.keys(api.envSecrets),
        envSecrets: Object.fromEntries(
          Object.entries(api.envSecrets).map(([k, v]) => [k, maskSecretValue(v)]),
        ),
      };
    });
  }

  getDataApiById(tenantId: string, apiId: string): DataApiRecord | null {
    const row = this.db.db
      .prepare('SELECT * FROM data_apis WHERE tenant_id = ? AND api_id = ?')
      .get(tenantId, apiId) as unknown as DbDataApiRow | undefined;
    return row ? this.rowToRecord(row) : null;
  }

  private mergeSecrets(
    existing: DataApiRecord | null,
    input: z.infer<typeof DataApiInputSchema>,
  ): Record<string, string> {
    const next: Record<string, string> = { ...(existing?.envSecrets ?? {}) };
    if (input.envText !== undefined) {
      const parsed = parseDotEnvText(input.envText);
      for (const [k, v] of Object.entries(parsed)) {
        if (!v.includes('••••')) {
          next[k] = v;
        }
      }
    }
    if (input.envSecrets) {
      for (const [k, v] of Object.entries(input.envSecrets)) {
        if (v.trim() === '') {
          delete next[k];
        } else if (!v.includes('••••')) {
          next[k] = v;
        }
      }
    }
    return next;
  }

  saveDataApi(tenantId: string, input: z.infer<typeof DataApiInputSchema>): DataApiRecord {
    const id =
      input.id?.trim() ||
      `dapi-${sanitizeToolIdentifier(input.name)}-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
    const existing = this.getDataApiById(tenantId, id);
    const { baseUrl, path } = splitBaseUrlAndPath(input);

    const resolvedHeaders = input.headers
      .filter((h) => h.key.trim().length > 0)
      .map((h) => {
        if (h.value.includes('••••') && existing) {
          const prev = existing.headers.find(
            (eh) => eh.key.toLowerCase() === h.key.toLowerCase(),
          );
          return prev ?? h;
        }
        return h;
      });

    const secrets = this.mergeSecrets(existing, input);
    const secretRef =
      Object.keys(secrets).length > 0
        ? this.vault.writeDataApiEnv(tenantId, id, secrets)
        : '';

    const accessMode = input.accessMode ?? defaultAccessModeForMethod(input.method);
    const paginationConfig: PaginationConfig = {
      ...DEFAULT_PAGINATION_CONFIG,
      ...(input.paginationConfig ?? {}),
    };
    const now = new Date().toISOString();

    this.db.db
      .prepare(
        `INSERT INTO data_apis (
          api_id, tenant_id, name, tool_name, description, base_url, path,
          method, access_mode, headers_json, query_params_json, body_template,
          request_schema_json, response_schema_json, pagination_config_json,
          sync_enabled, sync_entity_type, sync_field_map_json, acl_scopes_json,
          secret_ref, env_keys_json, enabled, connected, last_status, last_tested_at, last_synced_at, last_error, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(api_id) DO UPDATE SET
          name = excluded.name,
          tool_name = excluded.tool_name,
          description = excluded.description,
          base_url = excluded.base_url,
          path = excluded.path,
          method = excluded.method,
          access_mode = excluded.access_mode,
          headers_json = excluded.headers_json,
          query_params_json = excluded.query_params_json,
          body_template = excluded.body_template,
          request_schema_json = excluded.request_schema_json,
          response_schema_json = excluded.response_schema_json,
          pagination_config_json = excluded.pagination_config_json,
          sync_enabled = excluded.sync_enabled,
          sync_entity_type = excluded.sync_entity_type,
          sync_field_map_json = excluded.sync_field_map_json,
          acl_scopes_json = excluded.acl_scopes_json,
          secret_ref = excluded.secret_ref,
          env_keys_json = excluded.env_keys_json,
          enabled = excluded.enabled,
          updated_at = excluded.updated_at`,
      )
      .run(
        id,
        tenantId,
        input.name.trim(),
        sanitizeToolIdentifier(input.toolName?.trim() || input.name),
        input.description.trim(),
        baseUrl,
        path,
        input.method,
        accessMode,
        JSON.stringify(resolvedHeaders),
        JSON.stringify(input.queryParams.filter((q) => q.key.trim().length > 0)),
        input.bodyTemplate.trim(),
        JSON.stringify(input.requestSchema ?? {}),
        JSON.stringify(input.responseSchema ?? {}),
        JSON.stringify(paginationConfig),
        input.syncEnabled ? 1 : 0,
        input.syncEntityType.trim() || 'record',
        JSON.stringify(input.syncFieldMap ?? {}),
        JSON.stringify(input.aclScopes.length > 0 ? input.aclScopes : ['member', 'admin']),
        secretRef,
        JSON.stringify(Object.keys(secrets)),
        input.enabled ? 1 : 0,
        existing?.connected ? 1 : 0,
        existing?.lastStatus ?? null,
        existing?.lastTestedAt ?? null,
        existing?.lastSyncedAt ?? null,
        existing?.lastError ?? null,
        now,
      );

    return this.getDataApiById(tenantId, id)!;
  }

  removeDataApi(tenantId: string, id: string): boolean {
    const res = this.db.db
      .prepare('DELETE FROM data_apis WHERE tenant_id = ? AND api_id = ?')
      .run(tenantId, id);
    const removed = Number(res.changes) > 0;
    if (removed) {
      this.vault.deleteDataApiEnv(tenantId, id);
      this.circuits.delete(id);
    }
    return removed;
  }

  toggleDataApi(tenantId: string, id: string, enabled: boolean): DataApiRecord | null {
    this.db.db
      .prepare('UPDATE data_apis SET enabled = ?, updated_at = ? WHERE tenant_id = ? AND api_id = ?')
      .run(enabled ? 1 : 0, new Date().toISOString(), tenantId, id);
    return this.getDataApiById(tenantId, id);
  }

  /**
   * Records a successful live check (e.g. from the "Connect something" auto-detection probe).
   * Tenant-scoped so one tenant can never mark another tenant's API as connected.
   */
  markConnected(tenantId: string, apiId: string, httpStatus: number): DataApiRecord | null {
    const now = new Date().toISOString();
    this.db.db
      .prepare(
        `UPDATE data_apis SET connected = 1, last_status = ?, last_tested_at = ?, last_error = NULL, updated_at = ?
         WHERE tenant_id = ? AND api_id = ?`,
      )
      .run(httpStatus, now, now, tenantId, apiId);
    return this.getDataApiById(tenantId, apiId);
  }

  private assertCircuitAllows(apiId: string) {
    const circuit = this.circuits.get(apiId);
    if (circuit && circuit.openedUntil > Date.now()) {
      throw new Error(`Circuit breaker open for Data API "${apiId}". Waiting for cooldown.`);
    }
  }

  private recordCircuitSuccess(apiId: string) {
    this.circuits.delete(apiId);
  }

  private recordCircuitFailure(apiId: string) {
    const prev = this.circuits.get(apiId) ?? { failures: 0, openedUntil: 0 };
    const failures = prev.failures + 1;
    const openedUntil =
      failures >= CIRCUIT_FAILURE_THRESHOLD ? Date.now() + CIRCUIT_OPEN_MS : 0;
    this.circuits.set(apiId, { failures, openedUntil });
  }

  async executeDataApi(
    api: DataApiRecord,
    args: Record<string, unknown> = {},
  ): Promise<{ status: number; statusText: string; data: unknown; preview: string }> {
    this.assertCircuitAllows(api.id);

    const envVars: Record<string, string> = { ...api.envSecrets };
    if (envVars.SAP_SERVICE_URL) {
      envVars.SAP_SERVICE_URL = envVars.SAP_SERVICE_URL.trim()
        .replace(/\/+$/, '')
        .replace(/\/(A_[A-Za-z0-9_]+|\$metadata)$/, '');
    }
    if (envVars.SAP_USER && envVars.SAP_PASSWORD && !envVars.SAP_BASIC_AUTH) {
      envVars.SAP_BASIC_AUTH = Buffer.from(`${envVars.SAP_USER}:${envVars.SAP_PASSWORD}`).toString('base64');
    }
    if (envVars.BASIC_USER && envVars.BASIC_PASSWORD && !envVars.BASIC_AUTH) {
      envVars.BASIC_AUTH = Buffer.from(`${envVars.BASIC_USER}:${envVars.BASIC_PASSWORD}`).toString('base64');
    }
    const resolvedUrlStr = resolveTemplateString(api.url, envVars, args);
    if (!/^https?:\/\//i.test(resolvedUrlStr)) {
      throw new Error(
        `Endpoint URL for "${api.name}" needs a concrete http(s):// base URL or missing env variable (configure SAP_SERVICE_URL / API base URL in Data APIs or MCP .env).`,
      );
    }
    const urlObj = assertSafeOutboundHttpUrl(resolvedUrlStr);

    for (const q of api.queryParams) {
      const val = resolveTemplateString(q.value, envVars, args);
      if (val !== '') {
        urlObj.searchParams.set(q.key.trim(), val);
      }
    }

    if (api.method === 'GET' || api.method === 'HEAD' || api.method === 'DELETE') {
      const templateVars = new Set(extractDynamicParamNames(api, new Set(Object.keys(envVars))));
      for (const [k, v] of Object.entries(args)) {
        if (!templateVars.has(k) && v !== undefined && v !== null && String(v).trim() !== '') {
          urlObj.searchParams.set(k, String(v));
        }
      }
    }

    const reqHeaders: Record<string, string> = {
      Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
    };
    for (const h of api.headers) {
      const val = resolveTemplateString(h.value, envVars, args);
      if (h.key.trim() && val !== '') {
        reqHeaders[h.key.trim()] = val;
      }
    }

    const supportsBody = !['GET', 'HEAD', 'OPTIONS'].includes(api.method);
    let bodyString: string | undefined;
    if (supportsBody) {
      if (api.bodyTemplate.trim()) {
        bodyString = resolveTemplateString(api.bodyTemplate, envVars, args);
      } else if (Object.keys(args).length > 0) {
        bodyString = JSON.stringify(args);
      }
      if (
        bodyString !== undefined &&
        !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')
      ) {
        reqHeaders['Content-Type'] = 'application/json';
      }
    }

    const maxAttempts = api.accessMode === 'read-only' ? 3 : 1;
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), DATA_API_TIMEOUT_MS);
      try {
        const res = await fetch(urlObj.toString(), {
          method: api.method,
          headers: reqHeaders,
          ...(bodyString !== undefined ? { body: bodyString } : {}),
          signal: controller.signal,
        });
        clearTimeout(timer);

        if (res.status >= 500 && attempt < maxAttempts) {
          await sleep(150 * 2 ** (attempt - 1));
          continue;
        }

        const text = api.method === 'HEAD' ? '' : await res.text();
        let data: unknown = text;
        try {
          data = text ? (JSON.parse(text) as unknown) : { status: res.status };
        } catch {
          data = text || { status: res.status };
        }

        if (res.status >= 500) {
          this.recordCircuitFailure(api.id);
        } else {
          this.recordCircuitSuccess(api.id);
        }

        return {
          status: res.status,
          statusText: res.statusText,
          data,
          preview: (text || `HTTP ${res.status} ${res.statusText}`).slice(0, 320),
        };
      } catch (err) {
        clearTimeout(timer);
        lastError = err instanceof Error ? err : new Error(String(err));
        if (attempt < maxAttempts) {
          await sleep(150 * 2 ** (attempt - 1));
        }
      }
    }

    this.recordCircuitFailure(api.id);
    throw lastError ?? new Error('Data API request failed');
  }

  async testDataApi(
    tenantId: string,
    input: z.infer<typeof DataApiInputSchema>,
  ): Promise<{
    connected: boolean;
    status: number;
    statusText: string;
    preview: string;
    api: DataApiRecord;
  }> {
    const saved = this.saveDataApi(tenantId, input);
    const now = new Date().toISOString();
    try {
      const result = await this.executeDataApi(saved);
      const ok = result.status >= 200 && result.status < 300;
      this.db.db
        .prepare(
          `UPDATE data_apis
           SET connected = ?, last_status = ?, last_tested_at = ?, last_error = ?, updated_at = ?
           WHERE tenant_id = ? AND api_id = ?`,
        )
        .run(
          ok ? 1 : 0,
          result.status,
          now,
          ok ? null : `HTTP ${result.status} ${result.statusText}`.trim(),
          now,
          tenantId,
          saved.id,
        );
      return {
        connected: ok,
        status: result.status,
        statusText: result.statusText,
        preview: result.preview,
        api: this.getDataApiById(tenantId, saved.id)!,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Request failed';
      this.db.db
        .prepare(
          `UPDATE data_apis SET connected = 0, last_error = ?, updated_at = ?
           WHERE tenant_id = ? AND api_id = ?`,
        )
        .run(msg, now, tenantId, saved.id);
      throw new Error(msg);
    }
  }

  /** Re-tests a saved Data API exactly as stored (no re-save), recording the outcome. */
  async retestSavedDataApi(
    tenantId: string,
    apiId: string,
  ): Promise<{ connected: boolean; status: number; statusText: string; api: DataApiRecord }> {
    const api = this.getDataApiById(tenantId, apiId);
    if (!api) throw new Error('That connection no longer exists.');
    const now = new Date().toISOString();
    try {
      const result = await this.executeDataApi(api);
      const ok = result.status >= 200 && result.status < 300;
      this.db.db
        .prepare(
          `UPDATE data_apis
           SET connected = ?, last_status = ?, last_tested_at = ?, last_error = ?, updated_at = ?
           WHERE tenant_id = ? AND api_id = ?`,
        )
        .run(
          ok ? 1 : 0,
          result.status,
          now,
          ok ? null : `HTTP ${result.status} ${result.statusText}`.trim(),
          now,
          tenantId,
          apiId,
        );
      return {
        connected: ok,
        status: result.status,
        statusText: result.statusText,
        api: this.getDataApiById(tenantId, apiId)!,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Request failed';
      this.db.db
        .prepare(
          `UPDATE data_apis SET connected = 0, last_error = ?, updated_at = ?
           WHERE tenant_id = ? AND api_id = ?`,
        )
        .run(msg, now, tenantId, apiId);
      throw new Error(msg);
    }
  }

  async syncDataApiToMediator(
    ctx: CallerContext,
    apiId: string,
    fullSync = false,
    opts?: { maxRecords?: number; maxPages?: number; embeddingProvider?: EmbeddingProvider },
  ): Promise<{
    ingestedCount: number;
    deduplicated: boolean;
    syncedAt: string;
    partiallyIndexed: boolean;
    totalRecords?: number;
  }> {
    const api = this.getDataApiById(ctx.tenantId, apiId);
    if (!api) throw new Error('Data API not found.');

    const defaultCap = Number(process.env.DATA_API_SYNC_MAX_RECORDS ?? 5000);
    const maxRecords = Math.max(1, Math.min(20_000, opts?.maxRecords ?? (Number.isFinite(defaultCap) ? defaultCap : 5000)));
    const maxPages = Math.max(1, opts?.maxPages ?? 50);
    const pageLimit = Math.min(maxRecords, Math.max(1, api.paginationConfig.maxLimit || 100));

    const extractItemsAndNext = (payload: unknown): {
      items: unknown[];
      nextCursor?: string;
      nextLink?: string;
      totalCount?: number;
    } => {
      if (Array.isArray(payload)) {
        return { items: payload };
      }
      if (!payload || typeof payload !== 'object') {
        return { items: payload === undefined || payload === null ? [] : [{ value: payload }] };
      }
      const obj = payload as Record<string, unknown>;
      const d = obj.d && typeof obj.d === 'object' ? (obj.d as Record<string, unknown>) : null;
      const nextLinkRaw =
        (typeof obj['@odata.nextLink'] === 'string' && obj['@odata.nextLink']) ||
        (typeof obj['odata.nextLink'] === 'string' && obj['odata.nextLink']) ||
        (typeof obj.nextLink === 'string' && obj.nextLink) ||
        (typeof d?.__next === 'string' && d.__next) ||
        undefined;
      const nextCursorRaw =
        (typeof obj.nextCursor === 'string' && obj.nextCursor) ||
        (typeof obj.next_cursor === 'string' && obj.next_cursor) ||
        (typeof obj.cursor === 'string' && obj.cursor) ||
        (typeof obj.nextPageToken === 'string' && obj.nextPageToken) ||
        undefined;
      const totalRaw =
        typeof obj['@odata.count'] === 'number'
          ? obj['@odata.count']
          : typeof d?.__count === 'string' || typeof d?.__count === 'number'
            ? Number(d.__count)
            : typeof obj.totalCount === 'number'
              ? obj.totalCount
              : undefined;

      if (d && Array.isArray(d.results)) {
        return { items: d.results, nextLink: nextLinkRaw, nextCursor: nextCursorRaw, totalCount: totalRaw };
      }
      if (Array.isArray(obj.value)) {
        return { items: obj.value, nextLink: nextLinkRaw, nextCursor: nextCursorRaw, totalCount: totalRaw };
      }
      const arrayProp = ['items', 'records', 'data', 'results', 'orders', 'rows'].find((k) =>
        Array.isArray(obj[k]),
      );
      if (arrayProp) {
        return {
          items: obj[arrayProp] as unknown[],
          nextLink: nextLinkRaw,
          nextCursor: nextCursorRaw,
          totalCount: totalRaw,
        };
      }
      return { items: d ? [d] : [obj], nextLink: nextLinkRaw, nextCursor: nextCursorRaw, totalCount: totalRaw };
    };

    const collected: unknown[] = [];
    let cursorOrSkipArgs: Record<string, unknown> = {
      [api.paginationConfig.limitParam]: pageLimit,
    };
    const seenTokens = new Set<string>();
    let hasMoreBeyondCap = false;
    let totalCountHint: number | undefined;

    for (let page = 0; page < maxPages; page += 1) {
      const res = await this.executeDataApi(api, cursorOrSkipArgs);
      if (res.status >= 400) {
        throw new Error(`Sync source returned HTTP ${res.status}`);
      }
      const { items, nextCursor, nextLink, totalCount } = extractItemsAndNext(res.data);
      if (totalCount !== undefined && Number.isFinite(totalCount)) {
        totalCountHint = totalCount;
      }
      collected.push(...items);

      if (collected.length >= maxRecords) {
        if (nextLink || nextCursor || (totalCountHint !== undefined && totalCountHint > collected.length)) {
          hasMoreBeyondCap = true;
        }
        break;
      }

      if (nextLink) {
        if (seenTokens.has(nextLink)) break;
        seenTokens.add(nextLink);
        const nextUrl = new URL(nextLink, /^https?:\/\//i.test(api.url) ? api.url : 'https://placeholder.local');
        const nextArgs: Record<string, unknown> = {};
        nextUrl.searchParams.forEach((v, k) => {
          nextArgs[k] = v;
        });
        cursorOrSkipArgs = nextArgs;
        continue;
      }

      if (nextCursor) {
        const tokenKey = `${api.paginationConfig.cursorParam}:${nextCursor}`;
        if (seenTokens.has(tokenKey)) break;
        seenTokens.add(tokenKey);
        cursorOrSkipArgs = {
          [api.paginationConfig.limitParam]: pageLimit,
          [api.paginationConfig.cursorParam]: nextCursor,
        };
        continue;
      }

      // Support OData numeric $skip when totalCount exceeds fetched items and page was full
      if (
        totalCountHint !== undefined &&
        collected.length < totalCountHint &&
        items.length >= pageLimit
      ) {
        const skipKey = `$skip:${collected.length}`;
        if (seenTokens.has(skipKey)) break;
        seenTokens.add(skipKey);
        cursorOrSkipArgs = {
          [api.paginationConfig.limitParam]: pageLimit,
          $skip: collected.length,
        };
        continue;
      }

      break;
    }

    const partiallyIndexed = hasMoreBeyondCap || collected.length > maxRecords;
    const boundedItems = collected.slice(0, maxRecords);

    const records = normalizeToMediatorRecords({
      tenantId: ctx.tenantId,
      sourceSystem: api.id,
      entityType: api.syncEntityType,
      aclScopes: api.aclScopes,
      fieldMap: api.syncFieldMap,
      rawPayload: boundedItems,
      maxRecords,
    });

    const batch = {
      event_id: `sync-${randomBytes(8).toString('hex')}`,
      tenant_id: ctx.tenantId,
      adapter_id: api.id,
      operation: (fullSync ? 'full_sync' : 'upsert') as 'full_sync' | 'upsert',
      records,
      idempotency_key: `${api.id}:${fullSync ? 'full' : 'inc'}:${createHash('sha256').update(JSON.stringify(records)).digest('hex').slice(0, 16)}`,
      occurred_at: new Date().toISOString(),
    };

    const out = opts?.embeddingProvider
      ? await this.mediatorRag.ingestSyncBatchWithEmbeddings(batch, opts.embeddingProvider)
      : this.mediatorRag.ingestSyncBatch(batch);

    this.db.db
      .prepare(
        `UPDATE data_apis
         SET last_synced_at = ?, sync_total_count = ?, sync_indexed_count = ?, sync_partially_indexed = ?, updated_at = ?
         WHERE tenant_id = ? AND api_id = ?`,
      )
      .run(
        out.syncedAt,
        totalCountHint ?? collected.length,
        boundedItems.length,
        partiallyIndexed ? 1 : 0,
        out.syncedAt,
        ctx.tenantId,
        apiId,
      );
    return {
      ...out,
      partiallyIndexed,
      totalRecords: totalCountHint ?? collected.length,
    };
  }

  buildInputSchema(api: DataApiRecord): Record<string, unknown> {
    if (
      api.requestSchema &&
      Object.keys(api.requestSchema).length > 0 &&
      api.requestSchema.properties
    ) {
      return api.requestSchema;
    }

    const secretKeys = new Set(Object.keys(api.envSecrets));
    const dynamicVars = extractDynamicParamNames(api, secretKeys);
    const properties: Record<string, Record<string, unknown>> = {};

    for (const varName of dynamicVars) {
      properties[varName] = {
        type: 'string',
        description: `Dynamic template parameter "{{${varName}}}" for ${api.name}`,
      };
    }

    const pag = api.paginationConfig;
    if (!(pag.limitParam in properties)) {
      properties[pag.limitParam] = {
        type: 'number',
        description: `Max records to return (default ${pag.defaultLimit}, max ${pag.maxLimit})`,
      };
    }
    if (!(pag.fieldsParam in properties)) {
      properties[pag.fieldsParam] = {
        type: 'string',
        description: 'Optional comma-separated field allowlist to minimize payload size',
      };
    }
    if (!(pag.cursorParam in properties)) {
      properties[pag.cursorParam] = {
        type: 'string',
        description: 'Optional pagination cursor',
      };
    }

    return {
      type: 'object',
      properties,
    };
  }

  getToolBindings(
    ctx: CallerContext,
  ): Array<{
    api: DataApiRecord;
    adapter: RestDataApiToolAdapter;
    declaration: ProviderToolDeclaration;
  }> {
    const userScopes = new Set(ctx.aclRoles.map((r) => r.toLowerCase()));
    const rows = this.db.db
      // Only enabled APIs reach the model. An API whose connection test failed and that has no
      // synced copy to fall back on is left out too, so the model never picks a dead tool and
      // goes straight to the working MCP tools instead.
      .prepare(
        `SELECT * FROM data_apis
         WHERE tenant_id = ? AND enabled = 1
           AND NOT (connected = 0 AND last_tested_at IS NOT NULL AND sync_enabled = 0)
         ORDER BY updated_at ASC`,
      )
      .all(ctx.tenantId) as unknown as DbDataApiRow[];

    const out: Array<{
      api: DataApiRecord;
      adapter: RestDataApiToolAdapter;
      declaration: ProviderToolDeclaration;
    }> = [];

    for (const row of rows) {
      const api = this.rowToRecord(row);
      const allowed =
        api.aclScopes.length === 0 ||
        api.aclScopes.some((s) => userScopes.has(s.toLowerCase()) || s === '*');
      if (!allowed) continue;

      const adapter = new RestDataApiToolAdapter(api, this, ctx);
      out.push({
        api,
        adapter,
        declaration: {
          name: api.toolName,
          description: `[Data API · ${api.method} · ${api.accessMode.toUpperCase()}] ${api.name}: ${api.description}`,
          parameters: adapter.spec.input_schema,
        },
      });
    }

    return out;
  }
}
