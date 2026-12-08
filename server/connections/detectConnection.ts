import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CallerContext } from '../contracts.js';
import { type DataApiManager, sanitizeToolIdentifier } from '../dataApiManager.js';
import { assertSafeOutboundHttpUrl } from '../guardrails.js';
import { extractEnvelopeCollection, resolveMcpHttpHeaders } from '../mcpGatewayHelpers.js';
import type { McpManager, McpServerRecord } from '../mcpManager.js';
import { parseDotEnvText, type HttpMethodType } from '../securityVault.js';

export type DetectedAccessLevel = 'read-only' | 'can-edit' | 'can-delete';

export const DetectConnectionInputSchema = z.object({
  url: z.string().max(2000).optional(),
  name: z.string().max(120).optional(),
  credentials: z.string().max(8000).optional(),
  envText: z.string().max(16_000).optional(),
  headers: z
    .array(z.object({ key: z.string(), value: z.string() }))
    .optional()
    .default([]),
  files: z
    .array(
      z.object({
        name: z.string().min(1).max(200),
        content: z.string().max(20 * 1024 * 1024),
        encoding: z.enum(['utf8', 'base64']).optional().default('utf8'),
      }),
    )
    .optional(),
});

export interface DetectConnectionResult {
  ok: boolean;
  kind: 'business-app' | 'data-source';
  technicalKind: 'mcp' | 'odata' | 'openapi' | 'rest';
  name: string;
  plainSummary: string;
  accessLevel: DetectedAccessLevel;
  accessLabel: string;
  capabilities: string[];
  importedApisCount: number;
  importedApiNames: string[];
  serverId?: string;
  apiIds?: string[];
  warning?: string;
}

const PROBE_TIMEOUT_MS = 10_000;

function formatAccessLabelServer(level: DetectedAccessLevel): string {
  if (level === 'can-delete') return 'Can delete (asks approval)';
  if (level === 'can-edit') return 'Can edit (asks approval)';
  return 'Read only';
}

function isDeleteNameOrMethod(name: string, method?: string): boolean {
  return (
    method?.toUpperCase() === 'DELETE' ||
    /(^|[_\-\s.])(delete|remove|purge|destroy)/i.test(name)
  );
}

function deriveMcpAccessLevel(server: McpServerRecord): DetectedAccessLevel {
  const enabledTools = server.tools.filter((t) => t.enabled !== false);
  const writes = enabledTools.filter((t) => t.accessMode === 'write');
  if (writes.length > 0) {
    return writes.some((t) => isDeleteNameOrMethod(t.name)) ? 'can-delete' : 'can-edit';
  }
  const insideWrites = (server.insideApis ?? []).filter((a) => a.method !== 'GET');
  if (insideWrites.length > 0) {
    return insideWrites.some((a) => isDeleteNameOrMethod(a.toolName, a.method))
      ? 'can-delete'
      : 'can-edit';
  }
  return 'read-only';
}

function deriveNameFromUrl(rawUrl: string, fallback = 'Connected Service'): string {
  try {
    const u = new URL(rawUrl);
    const parts = u.pathname.split('/').filter(Boolean);
    const tail = parts[parts.length - 1];
    if (tail && !/^\$metadata$/i.test(tail) && !/^mcp$/i.test(tail)) {
      return tail.replace(/[_-]+/g, ' ').slice(0, 60);
    }
    return u.hostname.replace(/^www\./, '').slice(0, 60) || fallback;
  } catch {
    return fallback;
  }
}

function buildProbeAuth(
  credentialsRaw?: string,
  envTextRaw?: string,
  inputHeaders: Array<{ key: string; value: string }> = [],
): {
  headers: Record<string, string>;
  headerEntries: Array<{ key: string; value: string }>;
  envSecrets: Record<string, string>;
  envText: string;
} {
  const envSecrets: Record<string, string> = {};
  if (envTextRaw?.trim()) {
    Object.assign(envSecrets, parseDotEnvText(envTextRaw));
  }
  const credTrim = credentialsRaw?.trim() ?? '';
  const headerEntries = [...inputHeaders.filter((h) => h.key.trim() && h.value.trim())];
  const headers: Record<string, string> = {};
  for (const h of headerEntries) {
    headers[h.key.trim()] = h.value.trim();
  }

  if (credTrim) {
    if (credTrim.includes('=') && !/^bearer\s+/i.test(credTrim)) {
      Object.assign(envSecrets, parseDotEnvText(credTrim));
    } else if (/^(bearer|basic)\s+/i.test(credTrim)) {
      headers.Authorization = credTrim;
      headerEntries.push({ key: 'Authorization', value: 'Bearer {{API_TOKEN}}' });
      const tok = credTrim.replace(/^(bearer|basic)\s+/i, '').trim();
      if (/^bearer\s+/i.test(credTrim)) {
        envSecrets.API_TOKEN = tok;
      } else {
        headerEntries[headerEntries.length - 1] = { key: 'Authorization', value: 'Basic {{BASIC_AUTH}}' };
        envSecrets.BASIC_AUTH = tok;
      }
    } else if (/^[^:\s]+:[^\s]+$/.test(credTrim)) {
      const encoded = Buffer.from(credTrim, 'utf8').toString('base64');
      headers.Authorization = `Basic ${encoded}`;
      headerEntries.push({ key: 'Authorization', value: 'Basic {{BASIC_AUTH}}' });
      envSecrets.BASIC_AUTH = encoded;
    } else {
      headers.Authorization = `Bearer ${credTrim}`;
      headerEntries.push({ key: 'Authorization', value: 'Bearer {{API_TOKEN}}' });
      envSecrets.API_TOKEN = credTrim;
    }
  }

  if (!headers.Authorization) {
    if (envSecrets.API_TOKEN) {
      headers.Authorization = `Bearer ${envSecrets.API_TOKEN}`;
      headerEntries.push({ key: 'Authorization', value: 'Bearer {{API_TOKEN}}' });
    } else if (envSecrets.SAP_USER && envSecrets.SAP_PASSWORD) {
      const encoded = Buffer.from(`${envSecrets.SAP_USER}:${envSecrets.SAP_PASSWORD}`).toString('base64');
      headers.Authorization = `Basic ${encoded}`;
      headerEntries.push({ key: 'Authorization', value: 'Basic {{SAP_BASIC_AUTH}}' });
    }
  }

  const mergedEnvText = Object.entries(envSecrets)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  return { headers, headerEntries, envSecrets, envText: mergedEnvText };
}

async function fetchWithTimeout(
  rawUrl: string,
  headers: Record<string, string>,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<{ status: number; contentType: string; text: string }> {
  const safeUrl = assertSafeOutboundHttpUrl(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(safeUrl.toString(), {
      method: 'GET',
      headers: {
        Accept: 'application/json, application/xml, text/xml;q=0.9, */*;q=0.8',
        ...headers,
      },
      signal: controller.signal,
    });
    const text = await res.text();
    return {
      status: res.status,
      contentType: res.headers.get('content-type') ?? '',
      text,
    };
  } finally {
    clearTimeout(timer);
  }
}

interface GatewayHealthInfo {
  detected: boolean;
  apiCount?: number;
  serviceName?: string;
  authRequiredHint?: boolean;
}

function parseApiCountFromHealth(obj: Record<string, unknown>): number | undefined {
  const directKeys = [
    'apis_count',
    'api_count',
    'catalog_count',
    'total_apis',
    'apiCount',
    'catalogCount',
    'tools_count',
  ];
  for (const k of directKeys) {
    const v = obj[k];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  }
  if (Array.isArray(obj.apis)) return obj.apis.length;
  if (typeof obj.apis === 'number' && Number.isFinite(obj.apis) && obj.apis >= 0) return obj.apis;
  if (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
    return parseApiCountFromHealth(obj.data as Record<string, unknown>);
  }
  const textHints = [obj.message, obj.status_detail, obj.detail, obj.summary]
    .filter((x): x is string => typeof x === 'string');
  for (const txt of textHints) {
    const m = txt.match(/\b(\d+)\s+APIs?\b/i);
    if (m?.[1]) return Number(m[1]);
  }
  return undefined;
}

async function probeGatewayHealthAndReady(
  rawUrl: string,
  headers: Record<string, string>,
): Promise<GatewayHealthInfo> {
  let originRoot: string;
  try {
    const u = assertSafeOutboundHttpUrl(rawUrl);
    const trimmedPath = u.pathname.replace(/\/+(?:mcp|sse)\/?$/i, '').replace(/\/+$/, '');
    originRoot = `${u.origin}${trimmedPath}`;
  } catch {
    return { detected: false };
  }

  const probePaths = [`${originRoot}/health`, `${originRoot}/ready`];
  const results = await Promise.all(
    probePaths.map((u) => fetchWithTimeout(u, headers, 4000).catch(() => null)),
  );

  let detected = false;
  let apiCount: number | undefined;
  let serviceName: string | undefined;
  let authRequiredHint = false;

  for (const r of results) {
    if (!r) continue;
    if (r.status === 401 || r.status === 403) {
      authRequiredHint = true;
      continue;
    }
    if (r.status < 200 || r.status >= 300) continue;

    let parsed: Record<string, unknown> | null = null;
    try {
      const json = JSON.parse(r.text) as unknown;
      if (json && typeof json === 'object' && !Array.isArray(json)) {
        parsed = json as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }

    if (parsed) {
      const statusStr = String(parsed.status ?? '').toLowerCase();
      const looksHealthy =
        statusStr === 'ok' ||
        statusStr === 'healthy' ||
        statusStr === 'ready' ||
        parsed.ready === true ||
        parsed.ok === true;
      const count = parseApiCountFromHealth(parsed);
      const svc =
        typeof parsed.service === 'string'
          ? parsed.service
          : typeof parsed.name === 'string'
            ? parsed.name
            : typeof parsed.app === 'string'
              ? parsed.app
              : undefined;
      if (looksHealthy || count !== undefined || svc) {
        detected = true;
        if (count !== undefined && apiCount === undefined) apiCount = count;
        if (svc && !serviceName) serviceName = svc;
      }
    } else if (/healthy|ready|fastmcp|gateway|\d+\s+APIs?/i.test(r.text)) {
      detected = true;
      const m = r.text.match(/\b(\d+)\s+APIs?\b/i);
      if (m?.[1] && apiCount === undefined) apiCount = Number(m[1]);
    }
  }

  return { detected, apiCount, serviceName, authRequiredHint };
}

function parseODataEntitySets(xmlText: string): Array<{ name: string; entityType: string }> {
  const found: Array<{ name: string; entityType: string }> = [];
  const seen = new Set<string>();
  const re = /<(?:\w+:)?EntitySet\b([^>]*)\/?>/gi;
  for (const m of xmlText.matchAll(re)) {
    const attrs = m[1] ?? '';
    const nameMatch = attrs.match(/\bName\s*=\s*["']([^"']+)["']/i);
    const typeMatch = attrs.match(/\bEntityType\s*=\s*["']([^"']+)["']/i);
    const name = nameMatch?.[1]?.trim();
    if (name && !seen.has(name)) {
      seen.add(name);
      found.push({ name, entityType: typeMatch?.[1]?.trim() ?? name });
    }
  }
  return found;
}

export async function detectAndConnectSource(
  params: {
    mcp: McpManager;
    dataApis: DataApiManager;
  },
  caller: CallerContext,
  rawInput: unknown,
): Promise<DetectConnectionResult> {
  const parsed = DetectConnectionInputSchema.parse(rawInput ?? {});
  const auth = buildProbeAuth(parsed.credentials, parsed.envText, parsed.headers);

  // Path 1: Dropped files / package (.zip, script, .json, .env) -> MCP ingestion & inside API import
  if (parsed.files && parsed.files.length > 0) {
    const ingested = params.mcp.ingestDroppedFiles(caller.tenantId, {
      files: parsed.files,
      ...(auth.envText.trim() ? { envText: auth.envText } : {}),
    });

    const primarySrv = ingested.importedServers[0];
    if (!primarySrv) {
      throw new Error('No business app configuration could be read from those files.');
    }

    let testedSrv = primarySrv;
    let testWarning: string | undefined;
    try {
      const tested = await params.mcp.testServer(caller.tenantId, primarySrv.id);
      testedSrv = tested.server;
    } catch (err) {
      testWarning = err instanceof Error ? err.message : undefined;
    }

    let importedApisCount = 0;
    let importedApiNames: string[] = [];
    let importedIsCatalog = false;
    if ((testedSrv.insideApis?.length ?? 0) > 0) {
      const imported = params.mcp.importInsideApisToDataApis(
        caller.tenantId,
        testedSrv.id,
        params.dataApis,
      );
      importedApisCount = imported.importedCount;
      importedApiNames = imported.importedNames;
    } else if ((testedSrv.catalogApis?.length ?? 0) > 0) {
      importedIsCatalog = true;
      importedApisCount = testedSrv.catalogApis!.length;
      importedApiNames = testedSrv.catalogApis!.map((a) => a.api_id).slice(0, 25);
    }

    const accessLevel = deriveMcpAccessLevel(testedSrv);
    const actionCount = testedSrv.tools.filter((t) => t.enabled).length;
    const capCount = actionCount > 0 ? actionCount : importedApisCount;

    return {
      ok: true,
      kind: 'business-app',
      technicalKind: 'mcp',
      name: parsed.name?.trim() || testedSrv.name,
      plainSummary:
        capCount > 0
          ? `Added "${testedSrv.name}" with ${capCount} ready action(s)${
              importedApisCount > 0
                ? ` and ${importedApisCount} ${importedIsCatalog ? 'catalog API(s)' : 'data endpoint(s)'}`
                : ''
            }.`
          : `Added "${testedSrv.name}". Provide any missing sign-in credentials to test live actions.`,
      accessLevel,
      accessLabel: formatAccessLabelServer(accessLevel),
      capabilities:
        testedSrv.tools.length > 0
          ? testedSrv.tools.map((t) => t.name).slice(0, 12)
          : importedApiNames.slice(0, 12),
      importedApisCount,
      importedApiNames,
      serverId: testedSrv.id,
      ...(testWarning && !testedSrv.connected ? { warning: 'Saved app package; add missing credentials or click Test once ready.' } : {}),
    };
  }

  const rawUrl = parsed.url?.trim() ?? '';
  if (!rawUrl) {
    throw new Error('Enter a web link (URL) or drop an app file package to connect.');
  }

  assertSafeOutboundHttpUrl(rawUrl);
  const serviceName = parsed.name?.trim() || deriveNameFromUrl(rawUrl);

  // Probe 1: MCP handshake over Streamable HTTP / SSE + /health /ready gateway detection
  const skipMcpProbe = /\/\$metadata(?:\?|$)|\.(?:json|yaml|yml|xml)(?:\?|$)/i.test(rawUrl);
  const explicitHeadersObj =
    auth.headerEntries.length > 0
      ? Object.fromEntries(
          auth.headerEntries.map((h) => [h.key, headersReplaceEnv(h.value, auth.envSecrets)]),
        )
      : undefined;

  if (!skipMcpProbe) {
    const probeAuthHeaders = await resolveMcpHttpHeaders(explicitHeadersObj, auth.envSecrets).catch(
      () => auth.headers,
    );
    const healthPromise = probeGatewayHealthAndReady(rawUrl, probeAuthHeaders);

    const candidateTargets: Array<{ target: string; transport: 'http' | 'sse' }> = [
      {
        target: rawUrl,
        transport: /\/sse(?:\?|$)/i.test(rawUrl) ? 'sse' : 'http',
      },
    ];

    let mcpAuthRejected = false;

    const tryMcpCandidate = async (candidateUrl: string, preferredTransport: 'http' | 'sse') => {
      const tempProbeId = `mcp-probe-${createHash('sha256').update(candidateUrl).digest('hex').slice(0, 8)}`;
      try {
        const probeRes = await params.mcp.testServer(caller.tenantId, {
          id: tempProbeId,
          name: serviceName,
          transport: preferredTransport,
          target: candidateUrl,
          ...(explicitHeadersObj ? { headers: explicitHeadersObj } : {}),
          ...(auth.envText ? { envText: auth.envText } : {}),
          enabled: true,
        });

        if (probeRes.connected) {
          return probeRes;
        }
        await params.mcp.removeServer(caller.tenantId, tempProbeId).catch(() => {});
        return null;
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (/\b(401|403)\b|unauthorized|forbidden/i.test(msg)) {
          mcpAuthRejected = true;
        }
        await params.mcp.removeServer(caller.tenantId, tempProbeId).catch(() => {});
        return null;
      }
    };

    const primaryProbe = await tryMcpCandidate(
      candidateTargets[0]!.target,
      candidateTargets[0]!.transport,
    );
    const healthInfo = await healthPromise;

    let connectedProbe = primaryProbe;
    if (
      !connectedProbe &&
      !mcpAuthRejected &&
      healthInfo.detected &&
      !/\/(?:mcp|sse)(?:\?|$)/i.test(rawUrl)
    ) {
      const mcpEndpoint = `${rawUrl.replace(/\/+$/, '')}/mcp`;
      connectedProbe = await tryMcpCandidate(mcpEndpoint, 'http');
    }

    if (connectedProbe) {
      let importedApisCount = 0;
      let importedApiNames: string[] = [];
      if ((connectedProbe.server.insideApis?.length ?? 0) > 0) {
        const imported = params.mcp.importInsideApisToDataApis(
          caller.tenantId,
          connectedProbe.server.id,
          params.dataApis,
        );
        importedApisCount = imported.importedCount;
        importedApiNames = imported.importedNames;
      }

      const catalogApis = connectedProbe.server.catalogApis ?? [];
      const reportedApiCount =
        catalogApis.length > 0 ? catalogApis.length : (healthInfo.apiCount ?? importedApisCount);
      if (importedApisCount === 0 && reportedApiCount > 0) {
        importedApisCount = reportedApiCount;
        if (catalogApis.length > 0) {
          importedApiNames = catalogApis.map((a) => a.api_id).slice(0, 25);
        }
      }

      const accessLevel = deriveMcpAccessLevel(connectedProbe.server);
      const displayName = parsed.name?.trim() || healthInfo.serviceName || serviceName;
      const summaryApisNote =
        reportedApiCount > 0 ? `, ${reportedApiCount} available API(s)` : '';

      return {
        ok: true,
        kind: 'business-app',
        technicalKind: 'mcp',
        name: displayName,
        plainSummary: `Connected to "${displayName}" (${connectedProbe.tools.length} available action(s)${summaryApisNote}).`,
        accessLevel,
        accessLabel: formatAccessLabelServer(accessLevel),
        capabilities:
          catalogApis.length > 0
            ? catalogApis.map((a) => a.api_id).slice(0, 15)
            : connectedProbe.tools.map((t) => t.name).slice(0, 12),
        importedApisCount,
        importedApiNames,
        serverId: connectedProbe.server.id,
      };
    }

    if (mcpAuthRejected || (healthInfo.detected && healthInfo.authRequiredHint)) {
      throw new Error(
        'Sign-in required: that service rejected access. Add your token, API key, or XSUAA credentials and try again.',
      );
    }
  }

  const probeHeaders = await resolveMcpHttpHeaders(explicitHeadersObj, auth.envSecrets).catch(
    () => auth.headers,
  );
  const effectiveFetchHeaders = Object.keys(probeHeaders).length > 0 ? probeHeaders : auth.headers;

  // Probe 2: OData $metadata / OpenAPI JSON / Plain REST JSON
  try {
    const primaryRes = await fetchWithTimeout(rawUrl, effectiveFetchHeaders);

    if (primaryRes.status === 401 || primaryRes.status === 403) {
      throw new Error(
        'Sign-in required: that service rejected access. Add your token, API key, or username:password and try again.',
      );
    }

    // Check if OData $metadata XML (either returned directly or via /$metadata sibling)
    let edmxText = '';
    const looksXml =
      primaryRes.status >= 200 &&
      primaryRes.status < 300 &&
      (/<(?:\w+:)?Edmx\b|<(?:\w+:)?EntitySet\b/i.test(primaryRes.text) ||
        primaryRes.contentType.includes('xml'));

    if (looksXml) {
      edmxText = primaryRes.text;
    } else if (!/\.json(?:\?|$)/i.test(rawUrl)) {
      const baseRoot = rawUrl.replace(/\/+$/, '').replace(/\/\$metadata$/, '');
      const metaUrl = `${baseRoot}/$metadata`;
      const metaRes = await fetchWithTimeout(metaUrl, effectiveFetchHeaders).catch(() => null);
      if (metaRes && metaRes.status >= 200 && metaRes.status < 300 && /<(?:\w+:)?EntitySet\b/i.test(metaRes.text)) {
        edmxText = metaRes.text;
      }
    }

    if (edmxText) {
      const entitySets = parseODataEntitySets(edmxText).slice(0, 8);
      if (entitySets.length > 0) {
        const cleanBase = rawUrl.replace(/\/+$/, '').replace(/\/\$metadata$/, '');
        const apiIds: string[] = [];
        const names: string[] = [];
        for (const es of entitySets) {
          const saved = params.dataApis.saveDataApi(caller.tenantId, {
            name: `${serviceName}: ${es.name}`.slice(0, 100),
            toolName: sanitizeToolIdentifier(`${serviceName}_${es.name}`),
            description: `Read ${es.name} records from ${serviceName}.`,
            url: `${cleanBase}/${es.name}`,
            path: '',
            method: 'GET',
            accessMode: 'read-only',
            headers: auth.headerEntries,
            queryParams: [],
            bodyTemplate: '',
            paginationConfig: {
              limitParam: '$top',
              fieldsParam: '$select',
              cursorParam: '$skiptoken',
              defaultLimit: 25,
              maxLimit: 100,
            },
            syncEnabled: true,
            syncEntityType: es.name,
            syncFieldMap: {},
            aclScopes: ['member', 'admin'],
            envSecrets: Object.keys(auth.envSecrets).length > 0 ? auth.envSecrets : undefined,
            enabled: true,
          });
          params.dataApis.markConnected(caller.tenantId, saved.id, 200);
          apiIds.push(saved.id);
          names.push(saved.name);
        }
        return {
          ok: true,
          kind: 'data-source',
          technicalKind: 'odata',
          name: serviceName,
          plainSummary: `Connected "${serviceName}" with ${entitySets.length} readable data collection(s): ${entitySets.map((e) => e.name).join(', ')}.`,
          accessLevel: 'read-only',
          accessLabel: formatAccessLabelServer('read-only'),
          capabilities: entitySets.map((e) => e.name),
          importedApisCount: apiIds.length,
          importedApiNames: names,
          apiIds,
        };
      }
    }

    // Check OpenAPI / Swagger JSON
    let jsonPayload: unknown = null;
    if (primaryRes.status >= 200 && primaryRes.status < 300) {
      try {
        jsonPayload = JSON.parse(primaryRes.text);
      } catch {
        jsonPayload = null;
      }
    }
    if (!jsonPayload && !/\.json(?:\?|$)/i.test(rawUrl)) {
      const origin = new URL(rawUrl).origin;
      for (const specPath of [`${rawUrl.replace(/\/+$/, '')}/openapi.json`, `${origin}/openapi.json`]) {
        const specRes = await fetchWithTimeout(specPath, auth.headers).catch(() => null);
        if (specRes && specRes.status >= 200 && specRes.status < 300) {
          try {
            const candidate = JSON.parse(specRes.text) as Record<string, unknown>;
            if (candidate && typeof candidate === 'object' && ('openapi' in candidate || 'swagger' in candidate)) {
              jsonPayload = candidate;
              break;
            }
          } catch {
            // Keep probing
          }
        }
      }
    }

    if (
      jsonPayload &&
      typeof jsonPayload === 'object' &&
      !Array.isArray(jsonPayload) &&
      ('openapi' in jsonPayload || 'swagger' in jsonPayload) &&
      'paths' in jsonPayload &&
      typeof (jsonPayload as { paths?: unknown }).paths === 'object'
    ) {
      const specObj = jsonPayload as {
        info?: { title?: string };
        paths: Record<string, Record<string, { operationId?: string; summary?: string }>>;
      };
      const apiTitle = specObj.info?.title?.trim() || serviceName;
      const baseRoot = rawUrl.replace(/\/+$/, '').replace(/\/(?:openapi|swagger)\.json$/i, '');
      const apiIds: string[] = [];
      const names: string[] = [];
      let hasEdit = false;
      let hasDelete = false;

      for (const [pathStr, pathItem] of Object.entries(specObj.paths)) {
        if (!pathItem || typeof pathItem !== 'object') continue;
        for (const methodKey of ['get', 'post', 'put', 'patch', 'delete']) {
          const op = pathItem[methodKey];
          if (!op || apiIds.length >= 8) continue;
          const methodUpper = methodKey.toUpperCase() as HttpMethodType;
          const accessMode = methodUpper === 'GET' ? 'read-only' : 'write';
          if (accessMode === 'write') {
            if (methodUpper === 'DELETE') hasDelete = true;
            else hasEdit = true;
          }
          const opName = op.operationId || `${methodKey}_${pathStr.replace(/[^A-Za-z0-9]+/g, '_')}`;
          const saved = params.dataApis.saveDataApi(caller.tenantId, {
            name: (op.summary || `${apiTitle}: ${methodUpper} ${pathStr}`).slice(0, 100),
            toolName: sanitizeToolIdentifier(opName),
            description: (op.summary || `Call ${methodUpper} ${pathStr} on ${apiTitle}`).slice(0, 400),
            url: `${baseRoot}${pathStr.startsWith('/') ? pathStr : `/${pathStr}`}`,
            path: '',
            method: methodUpper,
            accessMode,
            headers: auth.headerEntries,
            queryParams: [],
            bodyTemplate: '',
            syncEnabled: accessMode === 'read-only',
            syncEntityType: opName.slice(0, 80),
            syncFieldMap: {},
            aclScopes: ['member', 'admin'],
            envSecrets: Object.keys(auth.envSecrets).length > 0 ? auth.envSecrets : undefined,
            enabled: true,
          });
          params.dataApis.markConnected(caller.tenantId, saved.id, 200);
          apiIds.push(saved.id);
          names.push(saved.name);
        }
      }

      if (apiIds.length > 0) {
        const accessLevel: DetectedAccessLevel = hasDelete
          ? 'can-delete'
          : hasEdit
            ? 'can-edit'
            : 'read-only';
        return {
          ok: true,
          kind: 'data-source',
          technicalKind: 'openapi',
          name: apiTitle,
          plainSummary: `Connected "${apiTitle}" with ${apiIds.length} action(s).`,
          accessLevel,
          accessLabel: formatAccessLabelServer(accessLevel),
          capabilities: names,
          importedApisCount: apiIds.length,
          importedApiNames: names,
          apiIds,
        };
      }
    }

    // Plain REST JSON endpoint
    if (jsonPayload !== null && primaryRes.status >= 200 && primaryRes.status < 300) {
      const saved = params.dataApis.saveDataApi(caller.tenantId, {
        name: serviceName,
        toolName: sanitizeToolIdentifier(serviceName),
        description: `Fetch live records from ${serviceName}.`,
        url: rawUrl,
        path: '',
        method: 'GET',
        accessMode: 'read-only',
        headers: auth.headerEntries,
        queryParams: [],
        bodyTemplate: '',
        syncEnabled: true,
        syncEntityType: sanitizeToolIdentifier(serviceName).slice(0, 80),
        syncFieldMap: {},
        aclScopes: ['member', 'admin'],
        envSecrets: Object.keys(auth.envSecrets).length > 0 ? auth.envSecrets : undefined,
        enabled: true,
      });
      params.dataApis.markConnected(caller.tenantId, saved.id, primaryRes.status);

      const extractedSample = extractEnvelopeCollection(jsonPayload);
      const sampleCount = extractedSample ? extractedSample.items.length : 1;

      return {
        ok: true,
        kind: 'data-source',
        technicalKind: 'rest',
        name: serviceName,
        plainSummary: `Connected "${serviceName}" (${sampleCount} readable record(s) found).`,
        accessLevel: 'read-only',
        accessLabel: formatAccessLabelServer('read-only'),
        capabilities: [serviceName],
        importedApisCount: 1,
        importedApiNames: [serviceName],
        apiIds: [saved.id],
      };
    }

    throw new Error(
      `That link answered with status ${primaryRes.status} and could not be recognized as an app or data source. Check the web address and credentials.`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (/Sign-in required|not allowed|blocked|address|recognized/i.test(msg)) {
      throw new Error(msg);
    }
    throw new Error(
      'Could not connect to that web address. Check that the link is reachable and any required sign-in credentials are filled in.',
    );
  }
}

function headersReplaceEnv(value: string, env: Record<string, string>): string {
  return value.replace(/\{\{\s*([A-Z0-9_.-]+)\s*\}\}/gi, (_m, k: string) => env[k] ?? '');
}
