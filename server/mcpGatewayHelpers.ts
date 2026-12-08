import { createHash } from 'node:crypto';
import { assertSafeOutboundHttpUrl } from './guardrails.js';

export interface McpCatalogApiSummary {
  api_id: string;
  domain: string;
  access: string;
  odataVersion?: string;
  summary: string;
  params?: string[];
}

export interface XsuaaConfig {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  username?: string;
  password?: string;
  scope?: string;
}

interface CachedTokenEntry {
  token: string;
  expiresAtMs: number;
}

const xsuaaTokenCache = new Map<string, CachedTokenEntry>();
const xsuaaInFlight = new Map<string, Promise<string>>();
const XSUAA_REFRESH_MARGIN_MS = 30_000;
const XSUAA_FETCH_TIMEOUT_MS = 10_000;

export function clearXsuaaTokenCache(): void {
  xsuaaTokenCache.clear();
  xsuaaInFlight.clear();
}

function interpolateHeaderTemplate(value: string, env: Record<string, string | undefined>): string {
  return value.replace(/\{\{\s*([A-Z0-9_.-]+)\s*\}\}/gi, (_m, k: string) => env[k] ?? '');
}

function isEmptyAuthHeader(headerName: string, value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (headerName.toLowerCase() === 'authorization') {
    return /^(bearer|basic)\s*$/i.test(trimmed);
  }
  return false;
}

function normalizeXsuaaTokenEndpoint(rawUrl: string): URL {
  const safe = assertSafeOutboundHttpUrl(rawUrl.trim());
  if (safe.pathname === '' || safe.pathname === '/') {
    safe.pathname = '/oauth/token';
  }
  return safe;
}

export function extractXsuaaConfig(
  serverEnv: Record<string, string> = {},
  processEnv: Record<string, string | undefined> = process.env,
): XsuaaConfig | null {
  const serverTokenUrl = serverEnv.XSUAA_TOKEN_URL?.trim();
  const serverClientId = serverEnv.XSUAA_CLIENT_ID?.trim();
  const serverClientSecret = serverEnv.XSUAA_CLIENT_SECRET?.trim();

  if (serverTokenUrl && serverClientId && serverClientSecret) {
    return {
      tokenUrl: serverTokenUrl,
      clientId: serverClientId,
      clientSecret: serverClientSecret,
      username: serverEnv.XSUAA_USERNAME?.trim() || undefined,
      password: serverEnv.XSUAA_PASSWORD?.trim() || undefined,
      scope: serverEnv.XSUAA_SCOPE?.trim() || undefined,
    };
  }

  // Allow mixed overrides if some XSUAA fields are in process .env and rest are per-server,
  // unless an explicit non-XSUAA static token was already provided on the server.
  const tokenUrl = (serverTokenUrl || processEnv.XSUAA_TOKEN_URL)?.trim();
  const clientId = (serverClientId || processEnv.XSUAA_CLIENT_ID)?.trim();
  const clientSecret = (serverClientSecret || processEnv.XSUAA_CLIENT_SECRET)?.trim();

  if (!tokenUrl || !clientId || !clientSecret) {
    return null;
  }

  return {
    tokenUrl,
    clientId,
    clientSecret,
    username: (serverEnv.XSUAA_USERNAME || processEnv.XSUAA_USERNAME)?.trim() || undefined,
    password: (serverEnv.XSUAA_PASSWORD || processEnv.XSUAA_PASSWORD)?.trim() || undefined,
    scope: (serverEnv.XSUAA_SCOPE || processEnv.XSUAA_SCOPE)?.trim() || undefined,
  };
}

export async function fetchXsuaaAccessToken(config: XsuaaConfig): Promise<string> {
  const endpoint = normalizeXsuaaTokenEndpoint(config.tokenUrl);
  const cacheKey = createHash('sha256')
    .update(
      `${endpoint.toString()}|${config.clientId}|${config.clientSecret}|${config.username ?? ''}|${config.scope ?? ''}`,
    )
    .digest('hex');

  const cached = xsuaaTokenCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAtMs - XSUAA_REFRESH_MARGIN_MS) {
    return cached.token;
  }

  const pending = xsuaaInFlight.get(cacheKey);
  if (pending) return pending;

  const task = (async () => {
    const bodyParams = new URLSearchParams();
    if (config.username && config.password) {
      bodyParams.set('grant_type', 'password');
      bodyParams.set('username', config.username);
      bodyParams.set('password', config.password);
    } else {
      bodyParams.set('grant_type', 'client_credentials');
    }
    if (config.scope) {
      bodyParams.set('scope', config.scope);
    }

    const basicCreds = Buffer.from(`${config.clientId}:${config.clientSecret}`, 'utf8').toString('base64');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), XSUAA_FETCH_TIMEOUT_MS);

    try {
      const res = await fetch(endpoint.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          Authorization: `Basic ${basicCreds}`,
        },
        body: bodyParams.toString(),
        signal: controller.signal,
      });

      const rawText = await res.text();
      if (!res.ok) {
        throw new Error(`XSUAA OAuth2 token exchange failed (${res.status}). Check client credentials.`);
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        throw new Error('XSUAA OAuth2 token endpoint did not return valid JSON.');
      }

      const accessToken = typeof parsed.access_token === 'string' ? parsed.access_token.trim() : '';
      if (!accessToken) {
        throw new Error('XSUAA OAuth2 response did not contain an access_token.');
      }

      const expiresInSec =
        typeof parsed.expires_in === 'number' && Number.isFinite(parsed.expires_in) && parsed.expires_in > 0
          ? parsed.expires_in
          : Number(parsed.expires_in) > 0
            ? Number(parsed.expires_in)
            : 300;

      xsuaaTokenCache.set(cacheKey, {
        token: accessToken,
        expiresAtMs: Date.now() + expiresInSec * 1000,
      });
      return accessToken;
    } finally {
      clearTimeout(timer);
      xsuaaInFlight.delete(cacheKey);
    }
  })();

  xsuaaInFlight.set(cacheKey, task);
  return task;
}

/**
 * Resolves outbound HTTP headers for an MCP server by interpolating {{VAR}} placeholders
 * from encrypted per-server secrets (`serverEnv`), applying explicit bearer tokens, and
 * falling back to XSUAA OAuth2 client-credentials / password token exchange when configured
 * in either per-server secrets or process `.env`.
 */
export async function resolveMcpHttpHeaders(
  explicitHeaders: Record<string, string> | undefined,
  serverEnv: Record<string, string> = {},
  processEnv: Record<string, string | undefined> = process.env,
): Promise<Record<string, string>> {
  const combinedEnv: Record<string, string | undefined> = {
    ...processEnv,
    ...serverEnv,
  };

  const resolved: Record<string, string> = {};
  let hasAuthorization = false;

  for (const [rawKey, rawVal] of Object.entries(explicitHeaders ?? {})) {
    const key = rawKey.trim();
    if (!key) continue;
    const val = interpolateHeaderTemplate(String(rawVal ?? ''), combinedEnv).trim();
    if (isEmptyAuthHeader(key, val)) continue;
    if (key.toLowerCase() === 'authorization') {
      hasAuthorization = true;
      resolved.Authorization = val;
    } else {
      resolved[key] = val;
    }
  }

  if (hasAuthorization) {
    return resolved;
  }

  const serverBearer =
    serverEnv.MCP_BEARER_TOKEN?.trim() ||
    serverEnv.BEARER_TOKEN?.trim() ||
    serverEnv.API_TOKEN?.trim() ||
    serverEnv.AUTH_TOKEN?.trim();
  if (serverBearer) {
    resolved.Authorization = /^bearer\s+/i.test(serverBearer) ? serverBearer : `Bearer ${serverBearer}`;
    return resolved;
  }

  const serverXsuaa = extractXsuaaConfig(serverEnv, {});
  if (serverXsuaa) {
    const token = await fetchXsuaaAccessToken(serverXsuaa);
    resolved.Authorization = `Bearer ${token}`;
    return resolved;
  }

  const envBearer =
    processEnv.MCP_BEARER_TOKEN?.trim() ||
    processEnv.BEARER_TOKEN?.trim();
  if (envBearer) {
    resolved.Authorization = /^bearer\s+/i.test(envBearer) ? envBearer : `Bearer ${envBearer}`;
    return resolved;
  }

  const xsuaaCfg = extractXsuaaConfig(serverEnv, processEnv);
  if (xsuaaCfg) {
    const token = await fetchXsuaaAccessToken(xsuaaCfg);
    resolved.Authorization = `Bearer ${token}`;
  }

  return resolved;
}

/**
 * Unwraps standard MCP `CallToolResult` payloads (`{ content: [{ type: 'text', text }], structuredContent, isError }`)
 * into their underlying JSON structure when possible. Passes through non-MCP payloads unchanged.
 */
export function unwrapMcpCallToolResult(
  rawOut: unknown,
  opts: { throwOnError?: boolean } = {},
): unknown {
  if (!rawOut || typeof rawOut !== 'object' || Array.isArray(rawOut)) {
    return rawOut;
  }

  const obj = rawOut as Record<string, unknown>;
  const looksLikeMcpResult =
    Array.isArray(obj.content) || 'structuredContent' in obj || 'isError' in obj;
  if (!looksLikeMcpResult) {
    return rawOut;
  }

  const textBlocks: string[] = [];
  if (Array.isArray(obj.content)) {
    for (const part of obj.content) {
      if (part && typeof part === 'object') {
        const block = part as Record<string, unknown>;
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          textBlocks.push(block.text.trim());
        }
      }
    }
  }

  if (obj.isError === true) {
    const errText = textBlocks.join('\n').trim() || 'MCP tool returned an error.';
    if (opts.throwOnError !== false) {
      try {
        const parsed = JSON.parse(errText) as Record<string, unknown>;
        const msg =
          (typeof parsed.error === 'string' && parsed.error) ||
          (typeof parsed.message === 'string' && parsed.message) ||
          errText;
        throw new Error(msg);
      } catch (innerErr) {
        if (innerErr instanceof Error && innerErr.message !== errText && !/JSON/i.test(innerErr.message)) {
          throw innerErr;
        }
        throw new Error(errText);
      }
    }
    return { status: 'error', error: errText };
  }

  if (obj.structuredContent !== undefined && obj.structuredContent !== null) {
    if (
      typeof obj.structuredContent === 'object' &&
      !Array.isArray(obj.structuredContent)
    ) {
      const sc = obj.structuredContent as Record<string, unknown>;
      const keys = Object.keys(sc);
      if (keys.length === 1 && keys[0] === 'result' && Array.isArray(sc.result)) {
        return sc.result;
      }
    }
    return obj.structuredContent;
  }

  if (textBlocks.length === 1) {
    try {
      return JSON.parse(textBlocks[0]!) as unknown;
    } catch {
      return textBlocks[0]!;
    }
  }

  if (textBlocks.length > 1) {
    const parsedBlocks: unknown[] = [];
    let allParsed = true;
    for (const txt of textBlocks) {
      try {
        parsedBlocks.push(JSON.parse(txt) as unknown);
      } catch {
        allParsed = false;
        break;
      }
    }
    if (allParsed) {
      return parsedBlocks;
    }
    return textBlocks.join('\n');
  }

  return rawOut;
}

const ARRAY_KEYS = ['items', 'records', 'results', 'result', 'value', 'orders', 'rows', 'data', 'apis', 'domains'] as const;

export interface ExtractedEnvelope {
  items: unknown[];
  /** Preserves outer envelope metadata when reshaping array / nested `data` payloads. */
  rebuildShaped: (
    sliced: unknown[],
    truncated: boolean,
    pickFields: (item: unknown) => unknown,
  ) => unknown;
}

/**
 * Normalizes flat arrays, OData v2/v4 envelopes (`d.results`, `value`), and FastMCP gateway
 * envelopes (`{ status: "ok", data: { items: [...] } }`, `{ data: { item: {...} } }`,
 * `{ data: [...] }`, `{ data: { ... } }`) into a canonical item list + envelope shaper.
 */
export function extractEnvelopeCollection(rawData: unknown): ExtractedEnvelope | null {
  const unwrapped = unwrapMcpCallToolResult(rawData, { throwOnError: false });

  if (Array.isArray(unwrapped)) {
    return {
      items: unwrapped,
      rebuildShaped: (sliced) => sliced,
    };
  }

  if (!unwrapped || typeof unwrapped !== 'object') {
    return null;
  }

  const obj = unwrapped as Record<string, unknown>;
  const odataD = obj.d && typeof obj.d === 'object' && !Array.isArray(obj.d)
    ? (obj.d as Record<string, unknown>)
    : null;

  if (odataD && Array.isArray(odataD.results)) {
    const arr = odataD.results as unknown[];
    return {
      items: arr,
      rebuildShaped: (sliced, truncated) => ({
        d: { ...odataD, results: sliced },
        totalReturned: sliced.length,
        truncated,
      }),
    };
  }

  // Nested gateway envelope: { status: "ok", data: { items: [...] } } or { data: { item: {...} } }
  const nestedDataObj =
    obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : null;

  if (nestedDataObj) {
    const innerD =
      nestedDataObj.d && typeof nestedDataObj.d === 'object' && !Array.isArray(nestedDataObj.d)
        ? (nestedDataObj.d as Record<string, unknown>)
        : null;
    if (innerD && Array.isArray(innerD.results)) {
      return {
        items: innerD.results as unknown[],
        rebuildShaped: (sliced, truncated) => ({
          ...obj,
          data: { ...nestedDataObj, d: { ...innerD, results: sliced } },
          totalReturned: sliced.length,
          truncated,
        }),
      };
    }

    for (const k of ARRAY_KEYS) {
      if (Array.isArray(nestedDataObj[k])) {
        const arr = nestedDataObj[k] as unknown[];
        return {
          items: arr,
          rebuildShaped: (sliced, truncated) => ({
            ...obj,
            data: { ...nestedDataObj, [k]: sliced },
            totalReturned: sliced.length,
            truncated,
          }),
        };
      }
    }

    if (
      nestedDataObj.item &&
      typeof nestedDataObj.item === 'object' &&
      !Array.isArray(nestedDataObj.item)
    ) {
      return {
        items: [nestedDataObj.item],
        rebuildShaped: (_sliced, _truncated, pickFields) => ({
          ...obj,
          data: { ...nestedDataObj, item: pickFields(nestedDataObj.item) },
          totalReturned: 1,
          truncated: false,
        }),
      };
    }

    if (
      nestedDataObj.record &&
      typeof nestedDataObj.record === 'object' &&
      !Array.isArray(nestedDataObj.record)
    ) {
      return {
        items: [nestedDataObj.record],
        rebuildShaped: (_sliced, _truncated, pickFields) => ({
          ...obj,
          data: { ...nestedDataObj, record: pickFields(nestedDataObj.record) },
          totalReturned: 1,
          truncated: false,
        }),
      };
    }

    if (obj.status === 'error' || Object.keys(nestedDataObj).length === 0) {
      return {
        items: [],
        rebuildShaped: () => unwrapped,
      };
    }

    return {
      items: [nestedDataObj],
      rebuildShaped: (_sliced, _truncated, pickFields) => ({
        ...obj,
        data: pickFields(nestedDataObj),
      }),
    };
  }

  for (const k of ARRAY_KEYS) {
    if (Array.isArray(obj[k])) {
      const arr = obj[k] as unknown[];
      return {
        items: arr,
        rebuildShaped: (sliced, truncated) => ({
          ...obj,
          [k]: sliced,
          totalReturned: sliced.length,
          truncated,
        }),
      };
    }
  }

  if (obj.item && typeof obj.item === 'object' && !Array.isArray(obj.item)) {
    return {
      items: [obj.item],
      rebuildShaped: (_sliced, _truncated, pickFields) => ({
        ...obj,
        item: pickFields(obj.item),
      }),
    };
  }

  if (obj.status === 'error' || (Array.isArray(obj.content) && obj.content.length === 0 && !obj.structuredContent)) {
    return {
      items: [],
      rebuildShaped: () => unwrapped,
    };
  }

  if (odataD) {
    return {
      items: [odataD],
      rebuildShaped: (_sliced, _truncated, pickFields) => pickFields(obj),
    };
  }

  return {
    items: [obj],
    rebuildShaped: (_sliced, _truncated, pickFields) => pickFields(obj),
  };
}
