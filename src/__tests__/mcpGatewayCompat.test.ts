// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

const transportState = vi.hoisted(() => ({
  captured: [] as Array<{ url: string; opts?: { requestInit?: RequestInit } }>,
  tools: [] as Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }>,
  onStart: undefined as
    | ((url: string, opts?: { requestInit?: RequestInit }) => void | Promise<void>)
    | undefined,
  onCallTool: undefined as
    | ((
        name: string,
        args: Record<string, unknown>,
        opts?: { requestInit?: RequestInit },
      ) => unknown | Promise<unknown>)
    | undefined,
}));

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => {
  class StreamableHTTPError extends Error {
    readonly code: number | undefined;
    constructor(code: number | undefined, message: string | undefined) {
      super(`Streamable HTTP error: Error POSTing to endpoint: ${message ?? ''}`);
      this.code = code;
    }
  }

  class StreamableHTTPClientTransport {
    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: (message: Record<string, unknown>) => void;
    protocolVersion?: string;

    constructor(
      public readonly url: URL,
      public readonly opts?: { requestInit?: RequestInit },
    ) {
      transportState.captured.push({ url: url.toString(), opts });
    }

    async start(): Promise<void> {
      if (transportState.onStart) {
        await transportState.onStart(this.url.toString(), this.opts);
      }
    }

    async close(): Promise<void> {
      this.onclose?.();
    }

    setProtocolVersion(version: string): void {
      this.protocolVersion = version;
    }

    async send(message: Record<string, unknown>): Promise<void> {
      if (message.id === undefined) return;
      const id = message.id;
      const method = String(message.method ?? '');
      const params = (message.params ?? {}) as Record<string, unknown>;

      if (method === 'initialize') {
        const protocolVersion =
          typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26';
        queueMicrotask(() => {
          this.onmessage?.({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion,
              capabilities: { tools: {}, resources: {}, prompts: {} },
              serverInfo: { name: 'enterprise-api-gateway', version: '1.1.0' },
            },
          });
        });
        return;
      }

      if (method === 'tools/list') {
        queueMicrotask(() => {
          this.onmessage?.({
            jsonrpc: '2.0',
            id,
            result: { tools: transportState.tools },
          });
        });
        return;
      }

      if (method === 'resources/list') {
        queueMicrotask(() => {
          this.onmessage?.({ jsonrpc: '2.0', id, result: { resources: [] } });
        });
        return;
      }

      if (method === 'prompts/list') {
        queueMicrotask(() => {
          this.onmessage?.({ jsonrpc: '2.0', id, result: { prompts: [] } });
        });
        return;
      }

      if (method === 'tools/call') {
        const toolName = String(params.name ?? '');
        const toolArgs = (params.arguments ?? {}) as Record<string, unknown>;
        const result = transportState.onCallTool
          ? await transportState.onCallTool(toolName, toolArgs, this.opts)
          : { content: [{ type: 'text', text: JSON.stringify({ status: 'ok', data: { items: [] } }) }] };
        queueMicrotask(() => {
          this.onmessage?.({
            jsonrpc: '2.0',
            id,
            result,
          });
        });
        return;
      }

      queueMicrotask(() => {
        this.onmessage?.({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unsupported mock method: ${method}` },
        });
      });
    }
  }

  return { StreamableHTTPClientTransport, StreamableHTTPError };
});

import { shapeResponsePayload } from '../../server/dataApiManager.js';
import { createAppContext, createRequestHandler } from '../../server/index.js';
import {
  clearXsuaaTokenCache,
  fetchXsuaaAccessToken,
  resolveMcpHttpHeaders,
  unwrapMcpCallToolResult,
} from '../../server/mcpGatewayHelpers.js';
import { inspectExtractedProject } from '../../server/mcpManager.js';
import { normalizeToMediatorRecords } from '../../server/mediatorRag.js';
import { buildGroundedSystemPrompt } from '../../server/prompts/groundedSystemPrompt.js';
import {
  buildWorkspaceManifest,
  MANIFEST_CHAR_BUDGET,
} from '../../server/prompts/workspaceManifest.js';

async function invokeHandler(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  opts: {
    method: string;
    url: string;
    body?: unknown;
    headers?: Record<string, string>;
  },
) {
  const bodyStr = opts.body !== undefined ? JSON.stringify(opts.body) : '';
  const reqStream = Readable.from(bodyStr ? [Buffer.from(bodyStr)] : []) as IncomingMessage;
  reqStream.method = opts.method;
  reqStream.url = opts.url;
  reqStream.headers = {
    ...(bodyStr ? { 'content-type': 'application/json' } : {}),
    ...(opts.headers ?? {}),
  };

  let statusCode = 200;
  const responseHeaders: Record<string, string | string[]> = {};
  const chunks: Buffer[] = [];

  const resObj = {
    statusCode: 200,
    headersSent: false,
    setHeader(name: string, val: string | string[]) {
      responseHeaders[name.toLowerCase()] = val;
    },
    getHeader(name: string) {
      return responseHeaders[name.toLowerCase()];
    },
    writeHead(code: number, headers?: Record<string, string | string[]>) {
      statusCode = code;
      resObj.statusCode = code;
      resObj.headersSent = true;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          responseHeaders[k.toLowerCase()] = v;
        }
      }
      return resObj;
    },
    write(chunk: Buffer | string) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      return true;
    },
    end(chunk?: Buffer | string) {
      if (chunk) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      }
      return resObj;
    },
  };

  await handler(reqStream, resObj as unknown as ServerResponse);
  const rawBody = Buffer.concat(chunks).toString('utf8');
  let json: Record<string, unknown> = {};
  try {
    json = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
  } catch {
    json = { raw: rawBody };
  }
  return { status: statusCode, json };
}

const GATEWAY_META_TOOLS = [
  {
    name: 'list_domains',
    description: 'List enterprise API domains.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'search_apis',
    description: 'Search APIs in the gateway catalog.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        domain: { type: 'string' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'describe_api',
    description: 'Describe parameters and OData version of an API.',
    inputSchema: {
      type: 'object',
      properties: { api_id: { type: 'string' } },
      required: ['api_id'],
    },
  },
  {
    name: 'execute_api',
    description: 'Execute a gateway API call with structured JSON params.',
    inputSchema: {
      type: 'object',
      properties: {
        api_id: { type: 'string' },
        params: { type: 'object' },
      },
      required: ['api_id'],
    },
  },
  {
    name: 'aggregate_api',
    description: 'Run counts, sums, averages, and top-N aggregations on an API.',
    inputSchema: {
      type: 'object',
      properties: {
        api_id: { type: 'string' },
        group_by: { type: 'string' },
        metric: { type: 'string' },
      },
      required: ['api_id'],
    },
  },
];

const SAMPLE_CATALOG_APIS = Array.from({ length: 13 }, (_, idx) => {
  const num = idx + 1;
  const isV4 = idx % 2 === 1;
  const isWrite = idx === 12;
  const id =
    idx === 0
      ? 'sap_projects'
      : idx === 1
        ? 'sap_purchase_orders'
        : idx === 12
          ? 'create_purchase_order'
          : `sap_entity_${num}`;
  return {
    api_id: id,
    domain: idx < 4 ? 'projects' : idx < 9 ? 'procurement' : 'finance',
    access: isWrite ? 'read/write' : 'read',
    odata_version: isV4 ? 'V4' : 'V2',
    summary: isV4
      ? `Query ${id} records via OData V4 service`
      : `Read ${id} headers from S/4HANA OData V2`,
    required_params: isWrite ? ['CompanyCode', 'Supplier'] : ['CompanyCode'],
    optional_params: ['$filter', '$top', 'CreatedDate'],
  };
});

describe('MCP Enterprise API Gateway Compatibility', () => {
  const dirs: string[] = [];
  const dbs: Array<{ close: () => void }> = [];
  const originalXsuaaEnv = {
    XSUAA_TOKEN_URL: process.env.XSUAA_TOKEN_URL,
    XSUAA_CLIENT_ID: process.env.XSUAA_CLIENT_ID,
    XSUAA_CLIENT_SECRET: process.env.XSUAA_CLIENT_SECRET,
    MCP_BEARER_TOKEN: process.env.MCP_BEARER_TOKEN,
  };

  afterEach(() => {
    vi.restoreAllMocks();
    clearXsuaaTokenCache();
    transportState.captured = [];
    transportState.tools = [];
    transportState.onStart = undefined;
    transportState.onCallTool = undefined;

    process.env.XSUAA_TOKEN_URL = originalXsuaaEnv.XSUAA_TOKEN_URL;
    process.env.XSUAA_CLIENT_ID = originalXsuaaEnv.XSUAA_CLIENT_ID;
    process.env.XSUAA_CLIENT_SECRET = originalXsuaaEnv.XSUAA_CLIENT_SECRET;
    process.env.MCP_BEARER_TOKEN = originalXsuaaEnv.MCP_BEARER_TOKEN;

    while (dbs.length > 0) dbs.pop()!.close();
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  function setupApp() {
    const dir = mkdtempSync(join(tmpdir(), 'ai-chat-gw-'));
    dirs.push(dir);
    const ctx = createAppContext(dir);
    dbs.push(ctx.db);
    const handler = createRequestHandler(ctx);
    return { ctx, handler };
  }

  it('attaches custom Bearer headers and exchanges/caches XSUAA OAuth2 tokens for Streamable HTTP', async () => {
    clearXsuaaTokenCache();
    const tokenCalls: Array<{ url: string; auth?: string; body?: string }> = [];

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === 'https://auth.example.test/oauth/token') {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        tokenCalls.push({
          url,
          auth: hdrs.Authorization,
          body: String(init?.body ?? ''),
        });
        return new Response(
          JSON.stringify({ access_token: 'xsuaa-jwt-token-001', expires_in: 600 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    });

    // 1. Explicit templated Bearer header
    const directHeaders = await resolveMcpHttpHeaders(
      { Authorization: 'Bearer {{API_TOKEN}}', 'X-Client': 'gateway-ui' },
      { API_TOKEN: 'static-bearer-999' },
      {},
    );
    expect(directHeaders.Authorization).toBe('Bearer static-bearer-999');
    expect(directHeaders['X-Client']).toBe('gateway-ui');

    // 2. XSUAA exchange + in-memory cache reuse
    const firstXsuaa = await fetchXsuaaAccessToken({
      tokenUrl: 'https://auth.example.test/oauth/token',
      clientId: 'gw-client',
      clientSecret: 'gw-secret',
    });
    const secondXsuaa = await fetchXsuaaAccessToken({
      tokenUrl: 'https://auth.example.test/oauth/token',
      clientId: 'gw-client',
      clientSecret: 'gw-secret',
    });
    expect(firstXsuaa).toBe('xsuaa-jwt-token-001');
    expect(secondXsuaa).toBe('xsuaa-jwt-token-001');
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0]?.auth).toMatch(/^Basic /);
    expect(tokenCalls[0]?.body).toContain('grant_type=client_credentials');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // 3. StreamableHTTPClientTransport receives Authorization: Bearer from XSUAA during McpManager.testServer
    const { ctx } = setupApp();
    transportState.tools = GATEWAY_META_TOOLS.slice(0, 2);
    await ctx.mcp.testServer('tenant-default', {
      name: 'XSUAA Gateway',
      transport: 'http',
      target: 'https://gateway.example.test/mcp',
      envText: [
        'XSUAA_TOKEN_URL=https://auth.example.test/oauth/token',
        'XSUAA_CLIENT_ID=gw-client',
        'XSUAA_CLIENT_SECRET=gw-secret',
      ].join('\n'),
      enabled: true,
    });

    expect(transportState.captured.length).toBeGreaterThanOrEqual(1);
    const lastTransportCall = transportState.captured[transportState.captured.length - 1]!;
    expect(lastTransportCall.url).toBe('https://gateway.example.test/mcp');
    expect(
      (lastTransportCall.opts?.requestInit?.headers as Record<string, string>)?.Authorization,
    ).toBe('Bearer xsuaa-jwt-token-001');
  });

  it('probes /health and /ready alongside Streamable HTTP and detects gateway servers from root URL', async () => {
    const { ctx, handler } = setupApp();
    const login = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/auth/login',
      body: { identifier: 'admin', password: 'admin1234' },
    });
    const token = String(login.json.sessionToken);

    transportState.tools = GATEWAY_META_TOOLS;
    const describedIds: string[] = [];
    transportState.onStart = async (url) => {
      // Simulate root URL failing MCP handshake so `/health` detection routes to `/mcp`
      if (url === 'https://gateway-root.example.test') {
        throw new Error('HTTP 404 on root path');
      }
    };
    transportState.onCallTool = async (name, args) => {
      if (name === 'list_domains') {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ status: 'ok', data: { domains: ['projects', 'procurement', 'finance'] } }),
            },
          ],
        };
      }
      if (name === 'search_apis') {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                status: 'ok',
                data: { items: SAMPLE_CATALOG_APIS, total_count: 13 },
              }),
            },
          ],
        };
      }
      if (name === 'describe_api') {
        const apiId = String(args.api_id ?? '');
        describedIds.push(apiId);
        const found = SAMPLE_CATALOG_APIS.find((a) => a.api_id === apiId);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ status: 'ok', data: { item: found } }),
            },
          ],
        };
      }
      return { content: [{ type: 'text', text: JSON.stringify({ status: 'ok', data: { items: [] } }) }] };
    };

    const probedPaths: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      probedPaths.push(url);
      if (url === 'https://gateway-root.example.test/health') {
        return new Response(
          JSON.stringify({ status: 'ok', service: 'enterprise-api-gateway', apis_count: 13 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://gateway-root.example.test/ready') {
        return new Response(JSON.stringify({ ready: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    });

    const res = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/connections/detect',
      headers: { authorization: `Bearer ${token}` },
      body: {
        url: 'https://gateway-root.example.test',
        credentials: 'Bearer gateway-secret-token',
      },
    });

    expect(res.status).toBe(200);
    expect(probedPaths).toContain('https://gateway-root.example.test/health');
    expect(probedPaths).toContain('https://gateway-root.example.test/ready');

    const result = res.json.result as Record<string, unknown>;
    expect(result.technicalKind).toBe('mcp');
    expect(result.importedApisCount).toBe(13);
    expect(String(result.plainSummary)).toContain('13 available API(s)');
    expect(describedIds).toHaveLength(13);

    const savedServers = ctx.mcp.listPublicServers('tenant-default');
    expect(savedServers).toHaveLength(1);
    const gw = savedServers[0]!;
    expect(gw.catalogApis).toHaveLength(13);
    expect(gw.tools.find((t) => t.name === 'execute_api')?.accessMode).toBe('read-only');

    // Catalog is injected into the workspace manifest within token budget, and prompt carries OData rules
    const manifest = buildWorkspaceManifest({
      mcpServers: [
        {
          id: gw.id,
          name: gw.name,
          enabled: gw.enabled,
          connected: gw.connected,
          tools: gw.tools,
          catalogApis: gw.catalogApis,
        },
      ],
      dataApis: [],
    });
    expect(manifest.length).toBeLessThanOrEqual(MANIFEST_CHAR_BUDGET);
    expect(manifest).toContain('Gateway API catalog (13):');
    expect(manifest).toContain('sap_projects');
    expect(manifest).toContain('OData V2');
    expect(manifest).toContain('OData V4');

    const sysPrompt = buildGroundedSystemPrompt({
      manifest,
      capabilities: { hasAnalyzeRecords: false, hasTools: true },
    });
    expect(sysPrompt).toContain('pass params as a JSON object');
    expect(sysPrompt).toContain("datetime'YYYY-MM-DDT00:00:00'");
    expect(sysPrompt).toContain('YYYY-MM-DD');
    expect(sysPrompt).toContain('call aggregate_api directly');
  });

  it('unwraps gateway {status:"ok", data:{items:[...]}} and {data:{item:{...}}} across shaper, RAG, and chat cache', async () => {
    const itemsPayload = {
      status: 'ok',
      data: {
        items: [
          { Project: 'P-1002', Description: 'Plant Alpha Expansion', Cost: 120000 },
          { Project: 'P-1003', Description: 'Substation Grid Upgrade', Cost: 85000 },
        ],
        total_count: 2,
      },
    };
    const mcpWrapped = {
      content: [{ type: 'text', text: JSON.stringify(itemsPayload) }],
    };

    const unwrapped = unwrapMcpCallToolResult(mcpWrapped);
    expect(unwrapped).toEqual(itemsPayload);

    const shapedItems = shapeResponsePayload(mcpWrapped, { limit: 25 });
    expect(shapedItems.recordCount).toBe(2);
    expect((shapedItems.shaped as { data: { items: unknown[] } }).data.items).toHaveLength(2);

    const singleItemPayload = {
      status: 'ok',
      data: {
        item: { PurchaseOrder: '4500001234', Supplier: 'ACME Corp', NetAmount: 4200 },
      },
    };
    const shapedSingle = shapeResponsePayload(singleItemPayload, { limit: 25 });
    expect(shapedSingle.recordCount).toBe(1);

    const emptyPayload = {
      status: 'ok',
      data: { items: [], total_count: 0 },
    };
    expect(shapeResponsePayload(emptyPayload, { limit: 25 }).recordCount).toBe(0);
    expect(
      normalizeToMediatorRecords({
        tenantId: 'tenant-default',
        sourceSystem: 'mcp:gw',
        entityType: 'sap_projects',
        aclScopes: ['admin'],
        rawPayload: emptyPayload,
      }),
    ).toHaveLength(0);

    const normalized = normalizeToMediatorRecords({
      tenantId: 'tenant-default',
      sourceSystem: 'mcp:gw',
      entityType: 'sap_projects',
      aclScopes: ['admin'],
      rawPayload: mcpWrapped,
    });
    expect(normalized).toHaveLength(2);
    expect(normalized.map((r) => r.external_id)).toEqual(['P-1002', 'P-1003']);

    // End-to-end chat turn with mocked OpenAI + live execute_api writing through to mediator_records
    const { ctx, handler } = setupApp();
    const login = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/auth/login',
      body: { identifier: 'admin', password: 'admin1234' },
    });
    const authHdr = { authorization: `Bearer ${String(login.json.sessionToken)}` };

    transportState.tools = GATEWAY_META_TOOLS;
    transportState.onCallTool = async (name) => {
      if (name === 'list_domains') {
        return { content: [{ type: 'text', text: JSON.stringify({ status: 'ok', data: { domains: ['projects'] } }) }] };
      }
      if (name === 'search_apis') {
        return {
          content: [{ type: 'text', text: JSON.stringify({ status: 'ok', data: { items: [SAMPLE_CATALOG_APIS[0]] } }) }],
        };
      }
      if (name === 'describe_api') {
        return {
          content: [{ type: 'text', text: JSON.stringify({ status: 'ok', data: { item: SAMPLE_CATALOG_APIS[0] } }) }],
        };
      }
      if (name === 'execute_api') {
        return mcpWrapped;
      }
      return { content: [{ type: 'text', text: JSON.stringify({ status: 'ok', data: { items: [] } }) }] };
    };

    const tested = await ctx.mcp.testServer('tenant-default', {
      name: 'Enterprise Gateway',
      transport: 'http',
      target: 'https://gateway-chat.example.test/mcp',
      headers: { Authorization: 'Bearer gw-tok' },
      enabled: true,
    });

    let llmStep = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'gpt-4.1' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/chat/completions')) {
        llmStep += 1;
        if (llmStep === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: 'call-gw-1',
                        type: 'function',
                        function: {
                          name: 'execute_api',
                          arguments: JSON.stringify({
                            api_id: 'sap_projects',
                            params: { $top: 10 },
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 20, completion_tokens: 10 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: { content: 'Found P-1002 and P-1003 via Enterprise Gateway.' },
              },
            ],
            usage: { prompt_tokens: 30, completion_tokens: 12 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    await invokeHandler(handler, {
      method: 'POST',
      url: '/api/providers/detect-validate',
      headers: authHdr,
      body: { apiKey: 'sk-gw-openai-test-key', setActive: true },
    });

    const chatRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/chat',
      headers: authHdr,
      body: { message: 'List our SAP projects from Enterprise Gateway', threadId: 't-gw-compat' },
    });

    expect(chatRes.status).toBe(200);
    expect(chatRes.json.hitlRequired).toBe(false);
    const execs = chatRes.json.toolExecutions as Array<{ toolName: string; recordCount?: number }>;
    expect(execs[0]?.toolName).toBe('execute_api');
    expect(execs[0]?.recordCount).toBe(2);

    const cached = ctx.dataApis.mediatorRag.listRecords(
      { userId: 'usr-admin', tenantId: 'tenant-default', aclRoles: ['admin'], sessionId: 's' },
      `mcp:${tested.server.id}`,
    );
    expect(cached).toHaveLength(2);
    expect(cached.map((c) => c.externalId).sort()).toEqual(['P-1002', 'P-1003']);
  });

  it('parses specs/catalog.json cleanly without duplicate partial insideApis and reuses warm pooled MCP clients', async () => {
    const gatewayCatalogJson = [
      {
        api_id: 'get_product',
        domain: 'Master Data',
        access: 'read',
        method: 'GET',
        path: "/sap/opu/odata4/sap/api_product/srvd_a2x/sap/product/0002/Product('{Product}')",
        summary: 'Read a product master (OData V4)',
        parameters: { properties: { Product: { type: 'string' } }, required: ['Product'] },
      },
      {
        api_id: 'get_sales_order',
        domain: 'Sales',
        access: 'read',
        method: 'GET',
        path: "/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder('{SalesOrder}')",
        summary: 'Read sales order header (OData V2)',
        parameters: { properties: { SalesOrder: { type: 'string' } }, required: ['SalesOrder'] },
      },
      {
        api_id: 'create_business_partner_supplier',
        domain: 'Master Data',
        access: 'write',
        method: 'POST',
        path: '/sap/opu/odata/sap/API_BUSINESS_PARTNER/A_BusinessPartner',
        summary: 'Create supplier business partner',
        parameters: { properties: { OrganizationBPName1: { type: 'string' } }, required: ['OrganizationBPName1'] },
      },
    ];

    const inspected = inspectExtractedProject([
      { relPath: 'app/server.py', content: 'from fastmcp import FastMCP\nmcp = FastMCP("gw")\n' },
      { relPath: 'specs/catalog.json', content: JSON.stringify(gatewayCatalogJson) },
    ]);
    expect(inspected.catalogApis).toHaveLength(3);
    expect(inspected.catalogApis.map((c) => c.api_id)).toEqual([
      'get_product',
      'get_sales_order',
      'create_business_partner_supplier',
    ]);
    expect(inspected.catalogApis[0]?.odataVersion).toBe('OData V4');
    expect(inspected.catalogApis[1]?.odataVersion).toBe('OData V2');
    expect(inspected.insideApis).toEqual([]);

    // Verify top_k domain sweep collects > 5 APIs even when broad search caps at 5,
    // and consecutive callServerTool calls reuse 1 pooled StreamableHTTP connection.
    const { ctx } = setupApp();
    transportState.tools = GATEWAY_META_TOOLS.map((t) =>
      t.name === 'search_apis'
        ? {
            ...t,
            inputSchema: {
              type: 'object',
              properties: {
                query: { type: 'string' },
                domain: { type: 'string' },
                top_k: { type: 'number' },
              },
              required: ['query'],
            },
          }
        : t,
    );

    const searchArgsSeen: Array<Record<string, unknown>> = [];
    transportState.onCallTool = async (name, args) => {
      if (name === 'list_domains') {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify([
                { domain: 'projects', api_count: 4 },
                { domain: 'procurement', api_count: 5 },
                { domain: 'finance', api_count: 4 },
              ]),
            },
          ],
        };
      }
      if (name === 'search_apis') {
        searchArgsSeen.push(args);
        const domain = typeof args.domain === 'string' ? args.domain : undefined;
        const pool = domain
          ? SAMPLE_CATALOG_APIS.filter((a) => a.domain === domain)
          : SAMPLE_CATALOG_APIS.slice(0, 5);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(pool.slice(0, Number(args.top_k ?? 5))),
            },
          ],
        };
      }
      if (name === 'describe_api') {
        const api = SAMPLE_CATALOG_APIS.find((a) => a.api_id === args.api_id);
        return { content: [{ type: 'text', text: JSON.stringify(api ?? {}) }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify({ status: 'ok', data: { items: [{ id: 'R1' }] } }) }] };
    };

    const tested = await ctx.mcp.testServer('tenant-default', {
      name: 'Pooled Gateway',
      transport: 'http',
      target: 'https://pooled-gw.example.test/mcp',
      enabled: true,
    });
    expect(searchArgsSeen[0]?.top_k).toBe(10);
    expect(tested.server.catalogApis).toHaveLength(13);

    const transportCreationsAfterTest = transportState.captured.length;
    await ctx.mcp.callServerTool('tenant-default', tested.server.id, 'execute_api', {
      api_id: 'sap_projects',
      params: {},
    });
    await ctx.mcp.callServerTool('tenant-default', tested.server.id, 'execute_api', {
      api_id: 'sap_purchase_orders',
      params: {},
    });
    // Both tool calls reused the warm pooled client without re-spawning / reconnecting.
    expect(transportState.captured.length).toBe(transportCreationsAfterTest);
  });

  it('fast-paths greetings without heavy prompts and deduplicates identical read tool calls per turn', async () => {
    const { ctx, handler } = setupApp();
    const login = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/auth/login',
      body: { identifier: 'admin', password: 'admin1234' },
    });
    const authHdr = { authorization: `Bearer ${String(login.json.sessionToken)}` };

    transportState.tools = GATEWAY_META_TOOLS;
    let execCalls = 0;
    transportState.onCallTool = async (name) => {
      if (name === 'execute_api') {
        execCalls += 1;
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ status: 'ok', data: { items: [{ Project: 'P-1002' }] } }),
            },
          ],
        };
      }
      return { content: [{ type: 'text', text: JSON.stringify([]) }] };
    };
    await ctx.mcp.testServer('tenant-default', {
      name: 'Dedup Gateway',
      transport: 'http',
      target: 'https://dedup-gw.example.test/mcp',
      enabled: true,
    });

    const systemPromptsSeen: string[] = [];
    let chatTurn = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'gpt-4.1' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/chat/completions')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ role: string; content: string }>;
          tools?: unknown[];
        };
        const sysMsg = body.messages?.find((m) => m.role === 'system')?.content ?? '';
        systemPromptsSeen.push(sysMsg);
        const userMsg = body.messages?.[body.messages.length - 1]?.content ?? '';
        if (userMsg === 'hi' && !body.tools?.length) {
          return new Response(
            JSON.stringify({
              choices: [{ finish_reason: 'stop', message: { content: 'Hello!' } }],
              usage: { prompt_tokens: 10, completion_tokens: 4 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        chatTurn += 1;
        if (chatTurn <= 2) {
          // Request identical read tool call twice across consecutive rounds
          return new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: `call-dup-${chatTurn}`,
                        type: 'function',
                        function: {
                          name: 'execute_api',
                          arguments: JSON.stringify({ params: { $top: 5 }, api_id: 'sap_projects' }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 20, completion_tokens: 10 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { content: 'Project P-1002 returned.' } }],
            usage: { prompt_tokens: 25, completion_tokens: 8 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    await invokeHandler(handler, {
      method: 'POST',
      url: '/api/providers/detect-validate',
      headers: authHdr,
      body: { apiKey: 'sk-dedup-openai-test-key', setActive: true },
    });

    const hiRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/chat',
      headers: authHdr,
      body: { message: 'hi', threadId: 't-fast-hi' },
    });
    expect(hiRes.status).toBe(200);
    expect(hiRes.json.text).toBe('Hello!');
    expect((hiRes.json.timings as { totalMs: number }).totalMs).toBeGreaterThanOrEqual(0);
    expect(systemPromptsSeen[0]).not.toContain('Live Workspace Manifest');

    const bizRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/chat',
      headers: authHdr,
      body: { message: 'Show sap projects twice', threadId: 't-dedup' },
    });
    expect(bizRes.status).toBe(200);
    // Identical second execute_api call was served from per-turn cache instead of re-invoking MCP.
    expect(execCalls).toBe(1);
    expect((bizRes.json.timings as { dedupedTools: number }).dedupedTools).toBe(1);
  });
});
