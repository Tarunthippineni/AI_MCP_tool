// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAppContext, createRequestHandler } from '../../server/index.js';
import type { CallerContext } from '../../server/contracts.js';
import { WorkspaceDb } from '../../server/db.js';
import {
  MediatorRagService,
  normalizeToMediatorRecords,
  renderRecordSearchableText,
} from '../../server/mediatorRag.js';
import {
  HashEmbeddingProvider,
  cosineSimilarity,
} from '../../server/retrieval/embeddings.js';
import { analyzeRecords } from '../../server/retrieval/analyzeRecords.js';
import { scoreTools } from '../../server/retrieval/toolRouter.js';
import { buildWorkspaceManifest, MANIFEST_CHAR_BUDGET } from '../../server/prompts/workspaceManifest.js';
import { SecurityVault } from '../../server/securityVault.js';
import {
  PROJECTS,
  WBS_ELEMENTS,
  buildDistractorTools,
  buildSapTools,
} from '../../eval/fixtures/sapEnterpriseProjects.js';

function createTempDir() {
  return mkdtempSync(join(tmpdir(), 'ai-chat-phase2b-'));
}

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
  // Node's http parser always lowercases incoming header names; mirror that so
  // `Authorization: Bearer ...` reaches the server as `req.headers.authorization`.
  reqStream.headers = {
    ...(bodyStr ? { 'content-type': 'application/json' } : {}),
    ...Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
  };

  let statusCode = 200;
  let headersSentFlag = false;
  const responseHeaders: Record<string, string | string[]> = {};
  const chunks: Buffer[] = [];

  const resObj = {
    statusCode: 200,
    get headersSent() {
      return headersSentFlag;
    },
    setHeader(name: string, val: string | string[]) {
      responseHeaders[name.toLowerCase()] = val;
    },
    getHeader(name: string) {
      return responseHeaders[name.toLowerCase()];
    },
    writeHead(code: number, headers?: Record<string, string | string[]>) {
      statusCode = code;
      resObj.statusCode = code;
      headersSentFlag = true;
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
      if (chunk) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      return resObj;
    },
  } as unknown as ServerResponse;

  await handler(reqStream, resObj);
  const raw = Buffer.concat(chunks).toString('utf8');
  let json: Record<string, unknown> = {};
  try {
    json = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    json = { raw };
  }
  return { status: statusCode, headers: responseHeaders, raw, json };
}

describe('Phase 2B: Hybrid FTS5 + RRF RAG, MCP cache fallback, pagination & analyze_records', () => {
  const createdDirs: string[] = [];
  const openDbs: WorkspaceDb[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const db of openDbs.splice(0, openDbs.length)) {
      db.close();
    }
    for (const dir of createdDirs.splice(0, createdDirs.length)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const adminCaller: CallerContext = {
    userId: 'u-admin',
    tenantId: 'tenant-alpha',
    aclRoles: ['member', 'admin'],
    sessionId: 'sess-1',
  };

  const memberCaller: CallerContext = {
    userId: 'u-member',
    tenantId: 'tenant-alpha',
    aclRoles: ['member'],
    sessionId: 'sess-2',
  };

  const otherTenantCaller: CallerContext = {
    userId: 'u-other',
    tenantId: 'tenant-beta',
    aclRoles: ['admin', 'member'],
    sessionId: 'sess-3',
  };

  it('retrieves exact SAP IDs (P-1002, P-1004, P-1002.1, P-1013) via FTS5 bm25() + RRF and guards vector dims', async () => {
    const dir = createTempDir();
    createdDirs.push(dir);
    const vault = new SecurityVault(dir);
    const db = new WorkspaceDb(vault);
    openDbs.push(db);
    const rag = new MediatorRagService(db);

    const projectRecs = normalizeToMediatorRecords({
      tenantId: adminCaller.tenantId,
      sourceSystem: 'api-sap-projects',
      entityType: 'EnterpriseProject',
      aclScopes: ['member'],
      fieldMap: { Project: 'id' },
      rawPayload: { d: { results: PROJECTS } },
    });
    const wbsRecs = normalizeToMediatorRecords({
      tenantId: adminCaller.tenantId,
      sourceSystem: 'api-sap-projects',
      entityType: 'EnterpriseProjectElement',
      aclScopes: ['member'],
      fieldMap: { ProjectElement: 'id' },
      rawPayload: { d: { results: WBS_ELEMENTS } },
    });
    const renderedSample = renderRecordSearchableText('EnterpriseProject', 'P-1002', projectRecs[1]!.normalized_data);
    expect(renderedSample).toContain('EnterpriseProject P-1002: Warehouse Automation Phase 1');
    expect(renderedSample).toContain('480000.00 EUR');

    rag.ingestSyncBatch({
      event_id: 'evt-p',
      tenant_id: adminCaller.tenantId,
      adapter_id: 'api-sap-projects',
      operation: 'upsert',
      records: [...projectRecs, ...wbsRecs],
      idempotency_key: 'phase2b:projects-and-wbs',
      occurred_at: new Date().toISOString(),
    });

    const hashEmb = new HashEmbeddingProvider();
    const [v1, v2] = await hashEmb.embed(['Warehouse Automation Phase 1', 'Warehouse Automation Phase 1']);
    expect(v1).toHaveLength(64);
    expect(cosineSimilarity(v1!, v2!)).toBeCloseTo(1, 5);
    expect(cosineSimilarity(v1!, [1, 2, 3])).toBe(0); // dimension mismatch safety

    expect(rag.searchKnowledge(memberCaller, 'What is the planned cost of project P-1002?', { limit: 5 })[0]?.externalId).toBe('P-1002');
    expect(rag.searchKnowledge(memberCaller, 'When does project P-1004 end?', { limit: 5 })[0]?.externalId).toBe('P-1004');
    expect(rag.searchKnowledge(memberCaller, 'What is the planned cost of WBS element P-1002.1?', { limit: 5 })[0]?.externalId).toBe('P-1002.1');
    expect(rag.searchKnowledge(memberCaller, 'Show the details of project P-1013.', { limit: 5 })[0]?.externalId).toBe('P-1013');
  });

  it('enforces OWASP LLM08 SQL-level tenant & ACL pre-filtering BEFORE FTS5/vector scoring and runs safe analyze_records', () => {
    const dir = createTempDir();
    createdDirs.push(dir);
    const vault = new SecurityVault(dir);
    const db = new WorkspaceDb(vault);
    openDbs.push(db);
    const rag = new MediatorRagService(db);

    // Seed 120 admin-only records matching the word "classified", plus 1 member-accessible record
    const adminFlood = Array.from({ length: 120 }, (_, i) => ({
      id: `ADM-${i + 1}`,
      title: `Classified Executive Salary Record ${i + 1}`,
      CompanyCode: '9999',
      PlannedCost: '100000.00',
    }));
    rag.ingestSyncBatch({
      event_id: 'evt-admin-flood',
      tenant_id: adminCaller.tenantId,
      adapter_id: 'api-secret',
      operation: 'upsert',
      records: normalizeToMediatorRecords({
        tenantId: adminCaller.tenantId,
        sourceSystem: 'api-secret',
        entityType: 'ConfidentialDoc',
        aclScopes: ['admin'],
        rawPayload: adminFlood,
      }),
      idempotency_key: 'phase2b:admin-flood',
      occurred_at: new Date().toISOString(),
    });

    rag.ingestSyncBatch({
      event_id: 'evt-public-sap',
      tenant_id: adminCaller.tenantId,
      adapter_id: 'api-sap-projects',
      operation: 'upsert',
      records: normalizeToMediatorRecords({
        tenantId: adminCaller.tenantId,
        sourceSystem: 'api-sap-projects',
        entityType: 'EnterpriseProject',
        aclScopes: ['member'],
        fieldMap: { Project: 'id' },
        rawPayload: PROJECTS,
      }),
      idempotency_key: 'phase2b:member-projects',
      occurred_at: new Date().toISOString(),
    });

    // Member cannot retrieve ANY admin record even when searching "classified" (120 rows skipped in SQL!)
    expect(rag.searchKnowledge(memberCaller, 'Classified Executive Salary', { limit: 10 })).toHaveLength(0);
    // Cross-tenant isolation
    expect(rag.searchKnowledge(otherTenantCaller, 'P-1002', { limit: 10 })).toHaveLength(0);

    // analyze_records computes exact deterministic counts/sums/groupBy with SQL-level ACL filter
    const secretAggForMember = analyzeRecords(db.db, memberCaller, {
      filters: [{ field: 'CompanyCode', op: 'eq', value: '9999' }],
      aggregates: [{ op: 'count', as: 'total' }],
    });
    expect(secretAggForMember.matchedRecords).toBe(0);

    const sum1010 = analyzeRecords(db.db, memberCaller, {
      entityType: 'EnterpriseProject',
      filters: [{ field: 'CompanyCode', op: 'eq', value: '1010' }],
      aggregates: [
        { op: 'count', as: 'projectCount' },
        { op: 'sum', field: 'PlannedCost', as: 'totalCost' },
      ],
    });
    // PROJECTS fixture seeds 7 EnterpriseProject rows with CompanyCode 1010 (PlannedCost sum 1,165,001).
    expect(sum1010.groups[0]).toMatchObject({ projectCount: 7, totalCost: 1165001 });

    const byStatus = analyzeRecords(db.db, memberCaller, {
      entityType: 'EnterpriseProject',
      groupBy: ['ProcessingStatusText'],
      aggregates: [{ op: 'count', as: 'count' }],
      sortBy: 'count',
      sortDir: 'desc',
    });
    expect(byStatus.groups.find((g) => g.ProcessingStatusText === 'Released')?.count).toBe(8);

    // Reject invalid/injection field names via strict Zod schema
    expect(() =>
      analyzeRecords(db.db, memberCaller, {
        filters: [{ field: '1=1; DROP TABLE users', op: 'eq', value: 'x' }],
      }),
    ).toThrow();
  });

  it('caches read-only Data API & MCP tool calls into Mediator-RAG with "as of HH:MM" fallback and paginates Data API sync', async () => {
    const dir = createTempDir();
    createdDirs.push(dir);
    const ctx = createAppContext(dir);
    openDbs.push(ctx.db);
    const handler = createRequestHandler(ctx);

    const loginRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/auth/login',
      body: { identifier: 'admin', password: 'admin1234' },
    });
    const authHdr = { Authorization: `Bearer ${String(loginRes.json.sessionToken)}` };

    // Mock Google LLM + paginated OData endpoint (3 pages beyond 500 records total -> capped at 520, partial flag on cap)
    let pageCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('https://erp.example.test/odata/Projects')) {
        pageCalls += 1;
        if (pageCalls === 1) {
          const rows = Array.from({ length: 300 }, (_, i) => ({
            Project: `P-${2000 + i}`,
            ProjectDescription: `Batch One Item ${i}`,
            PlannedCost: '100.00',
          }));
          return new Response(
            JSON.stringify({
              d: {
                results: rows,
                __next: 'https://erp.example.test/odata/Projects?$skip=300',
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        const rows = Array.from({ length: 250 }, (_, i) => ({
          Project: `P-${2300 + i}`,
          ProjectDescription: `Batch Two Item ${i}`,
          PlannedCost: '200.00',
        }));
        return new Response(JSON.stringify({ d: { results: rows } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });

    const saveApi = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/data-apis',
      headers: authHdr,
      body: {
        name: 'Paged SAP Projects',
        toolName: 'paged_sap_projects',
        description: 'Paged ERP project feed',
        url: 'https://erp.example.test/odata/Projects',
        method: 'GET',
        accessMode: 'read-only',
        syncEnabled: true,
        syncEntityType: 'EnterpriseProject',
        paginationConfig: {
          limitParam: '$top',
          fieldsParam: '$select',
          cursorParam: '$skiptoken',
          defaultLimit: 50,
          maxLimit: 300,
        },
      },
    });
    expect(saveApi.status).toBe(201);
    const apiId = String(saveApi.json.apiId);

    // Sync follows nextLink beyond 500 records (300 + 250 = 550!)
    const syncFull = await ctx.dataApis.syncDataApiToMediator(
      { userId: 'usr-admin', tenantId: 'tenant-default', aclRoles: ['admin', 'member'], sessionId: 's' },
      apiId,
      true,
    );
    expect(syncFull.ingestedCount).toBe(550);
    expect(syncFull.partiallyIndexed).toBe(false);

    // Cap test: maxRecords = 400 marks partiallyIndexed = true
    pageCalls = 0;
    const syncCapped = await ctx.dataApis.syncDataApiToMediator(
      { userId: 'usr-admin', tenantId: 'tenant-default', aclRoles: ['admin', 'member'], sessionId: 's' },
      apiId,
      true,
      { maxRecords: 400 },
    );
    expect(syncCapped.ingestedCount).toBe(400);
    expect(syncCapped.partiallyIndexed).toBe(true);

    // Verify MCP write-through cache + offline fallback with "as of HH:MM"
    const srv = ctx.mcp.saveOrUpdateServer('tenant-default', {
      name: 'SAP Enterprise Project MCP',
      transport: 'http',
      target: 'https://mcp.example.test/mcp',
      enabled: true,
    });
    ctx.db.db
      .prepare('UPDATE mcp_servers SET connected = 1, tools_json = ? WHERE server_id = ?')
      .run(
        JSON.stringify([
          {
            name: 'list_projects',
            description: 'List SAP projects',
            inputSchema: { type: 'object', properties: {} },
            accessMode: 'read-only',
            enabled: true,
          },
        ]),
        srv.id,
      );

    // Wire OpenAI mock to invoke MCP `list_projects` once, then inspect write-through cache when live MCP fails
    let mcpLiveOnline = true;
    vi.spyOn(ctx.mcp, 'callServerTool').mockImplementation(async () => {
      if (!mcpLiveOnline) {
        throw new Error('MCP upstream offline');
      }
      return { d: { results: [PROJECTS[1]] } };
    });

    // Minimal OpenAI mock on globalThis.fetch
    let llmCall = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'gpt-4.1' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/chat/completions')) {
        llmCall += 1;
        if (llmCall % 2 === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: `call-${llmCall}`,
                        type: 'function',
                        function: { name: 'list_projects', arguments: '{}' },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 15, completion_tokens: 8 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: { content: 'Project P-1002 Warehouse Automation Phase 1.' },
              },
            ],
            usage: { prompt_tokens: 30, completion_tokens: 12 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    // Register the OpenAI provider only after the OpenAI fetch mock is active, so
    // `/models` validation succeeds (the earlier OData mock 404s it -> no provider -> chat 400).
    const providerRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/providers/detect-validate',
      headers: authHdr,
      body: { apiKey: 'sk-phase2b-openai-test-key', setActive: true },
    });
    expect(providerRes.status).toBe(200);

    const liveTurn = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/chat',
      headers: authHdr,
      body: { message: 'Show project P-1002 from SAP Enterprise Project MCP', threadId: 't-mcp-cache' },
    });
    expect(liveTurn.status).toBe(200);

    // Passive write-through cache populated `mcp:<serverId>`
    const mcpCached = ctx.dataApis.mediatorRag.listRecords(
      { userId: 'usr-admin', tenantId: 'tenant-default', aclRoles: ['admin'], sessionId: 's' },
      `mcp:${srv.id}`,
    );
    expect(mcpCached.length).toBeGreaterThanOrEqual(1);
    expect(mcpCached[0]?.externalId).toBe('P-1002');

    // Now live MCP goes offline -> returns fallback cached records with "as of HH:MM"
    mcpLiveOnline = false;
    const offlineTurn = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/chat',
      headers: authHdr,
      body: { message: 'Check project P-1002 again', threadId: 't-mcp-cache' },
    });
    expect(offlineTurn.status).toBe(200);
    const execs = offlineTurn.json.toolExecutions as Array<{
      status: string;
      freshnessNotice?: string;
    }>;
    expect(execs[0]?.status).toBe('fallback_rag');
    expect(execs[0]?.freshnessNotice).toMatch(/as of \d{2}:\d{2}/);
  });

  it('routes SAP Project / WBS / PO queries accurately in large toolsets and keeps Data API + approval names in manifest', () => {
    const sap = buildSapTools().map((t) => ({
      name: t.declaration.name,
      description: t.declaration.description,
      providerName: t.providerName,
      source: t.source,
      accessMode: t.accessMode,
      parameters: t.declaration.parameters,
    }));
    const large = [
      ...sap,
      ...buildDistractorTools().map((t) => ({
        name: t.declaration.name,
        description: t.declaration.description,
        providerName: t.providerName,
        source: t.source,
        accessMode: t.accessMode,
        parameters: t.declaration.parameters,
      })),
    ];

    const p1002Top = scoreTools('What is the planned cost of project P-1002?', large).sort(
      (a, b) => b.score - a.score,
    )[0]!;
    expect(['get_project', 'list_projects']).toContain(p1002Top.name);

    const wbsTop = scoreTools('What is the planned cost of WBS element P-1002.1?', large).sort(
      (a, b) => b.score - a.score,
    )[0]!;
    expect(wbsTop.name).toBe('list_project_elements');

    const poTop = scoreTools('Which purchase orders exist for project P-1001?', large).sort(
      (a, b) => b.score - a.score,
    )[0]!;
    expect(poTop.name).toBe('sap_purchase_orders');

    const manifest = buildWorkspaceManifest({
      mcpServers: [
        {
          id: 'mcp-sap',
          name: 'SAP Enterprise Project MCP',
          enabled: true,
          connected: true,
          tools: sap
            .filter((t) => t.source === 'mcp')
            .map((t) => ({
              name: t.name,
              description: t.description,
              accessMode: t.accessMode,
              enabled: true,
            })),
        },
      ],
      dataApis: large
        .filter((t) => t.source === 'data-api')
        .map((t, idx) => ({
          id: `api-${idx}`,
          name: t.providerName,
          method: t.accessMode === 'write' ? 'POST' : 'GET',
          description: t.description,
          accessMode: t.accessMode,
          enabled: true,
        })),
      syncStats: [],
    });
    expect(manifest.length).toBeLessThanOrEqual(MANIFEST_CHAR_BUDGET);
    expect(manifest).toContain('Weather Sensor API');
    expect(manifest).toContain('SAP Purchase Orders');
    expect(manifest).toContain('update_project (can edit, asks approval)');
    expect(manifest).toContain('delete_project (can delete, asks approval)');
  });
});
