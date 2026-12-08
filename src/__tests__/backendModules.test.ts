// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAppContext, createRequestHandler } from '../../server/index.js';
import { detectProviderFromApiKey } from '../../server/aiProviders.js';
import { clampMaxOutputTokens } from '../../server/llmGateway.js';

function createTempDir() {
  return mkdtempSync(join(tmpdir(), 'ai-chat-vault-test-'));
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
  const raw = Buffer.concat(chunks).toString('utf8');
  let json: Record<string, unknown> = {};
  try {
    json = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    json = {};
  }
  return { status: statusCode, headers: responseHeaders, json, raw };
}

describe('Backend 5-Module Security, AI Providers, Data APIs & Multi-MCP Integration', () => {
  const createdDirs: string[] = [];
  const openDbs: Array<{ close: () => void }> = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
    while (createdDirs.length > 0) {
      const dir = createdDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('encrypts vault at rest in ./.secure/, issues JWTs with tenant/RBAC, manages active sessions, and persists across restarts', async () => {
    const dir = createTempDir();
    createdDirs.push(dir);

    const ctx1 = createAppContext(dir);
    openDbs.push(ctx1.db);
    const handler1 = createRequestHandler(ctx1);

    // Unauthenticated access to protected route returns 401
    const unauth = await invokeHandler(handler1, { method: 'GET', url: '/api/profile' });
    expect(unauth.status).toBe(401);

    // Password login succeeds, returns JWT, and sets HttpOnly session cookie
    const loginRes = await invokeHandler(handler1, {
      method: 'POST',
      url: '/api/auth/login',
      body: { identifier: 'admin@workspace.local', password: 'admin1234' },
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.json.authenticated).toBe(true);
    const sessionToken = String(loginRes.json.sessionToken ?? '');
    expect(sessionToken.split('.').length).toBe(3);

    // Update profile metadata inline (tenantId and aclRoles remain immutable)
    const profileRes = await invokeHandler(handler1, {
      method: 'PUT',
      url: '/api/profile',
      headers: { authorization: `Bearer ${sessionToken}` },
      body: {
        name: 'Jordan Lee',
        role: 'Principal AI Architect',
        preferences: { theme: 'dark', hitlConfirmMutations: true },
      },
    });
    expect(profileRes.status).toBe(200);
    expect((profileRes.json.user as { tenantId: string }).tenantId).toBe('tenant-default');

    // Verify JWT signing secret is AES-256-GCM encrypted in ./.secure/auth/jwt.key.enc
    const jwtEncText = readFileSync(join(dir, '.secure', 'auth', 'jwt.key.enc'), 'utf8');
    expect(jwtEncText).toContain('aes-256-gcm');

    // List active sessions
    const sessionsRes = await invokeHandler(handler1, {
      method: 'GET',
      url: '/api/sessions',
      headers: { authorization: `Bearer ${sessionToken}` },
    });
    expect(sessionsRes.status).toBe(200);
    expect((sessionsRes.json.sessions as unknown[]).length).toBe(1);

    // Close DB before re-instantiating context from disk
    ctx1.db.close();

    // Re-instantiating context from disk preserves JWT session + edited profile + PIN unlock
    const ctx2 = createAppContext(dir);
    openDbs.push(ctx2.db);
    const handler2 = createRequestHandler(ctx2);

    const profilePersisted = await invokeHandler(handler2, {
      method: 'GET',
      url: '/api/profile',
      headers: { authorization: `Bearer ${sessionToken}` },
    });
    expect(profilePersisted.status).toBe(200);
    expect((profilePersisted.json.user as { name: string }).name).toBe('Jordan Lee');

    // Logout revokes session
    await invokeHandler(handler2, {
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${sessionToken}` },
    });
    const afterLogout = await invokeHandler(handler2, {
      method: 'GET',
      url: '/api/profile',
      headers: { authorization: `Bearer ${sessionToken}` },
    });
    expect(afterLogout.status).toBe(401);

    // PIN quick-unlock works
    const pinRes = await invokeHandler(handler2, {
      method: 'POST',
      url: '/api/auth/pin-login',
      body: { pin: '1234' },
    });
    expect(pinRes.status).toBe(200);
    expect(pinRes.json.authenticated).toBe(true);

    // Registration validation returns readable text rather than raw Zod JSON arrays
    const badRegRes = await invokeHandler(handler2, {
      method: 'POST',
      url: '/api/auth/register',
      body: {
        name: 'Tarun Teja',
        username: 'tarunlibra',
        email: 'tarun@example.com',
        role: 'AI Engineer',
        password: 'pw',
      },
    });
    expect(badRegRes.status).toBe(400);
    expect(typeof badRegRes.json.error).toBe('string');
    expect(String(badRegRes.json.error)).not.toContain('[{');
    expect(String(badRegRes.json.error).toLowerCase()).toContain('6');

    // Valid account creation stores encrypted account and returns session token
    const goodRegRes = await invokeHandler(handler2, {
      method: 'POST',
      url: '/api/auth/register',
      body: {
        name: 'Tarun Teja',
        username: 'tarunlibra',
        email: 'tarun@example.com',
        role: 'AI Engineer',
        password: 'password123',
      },
    });
    expect(goodRegRes.status).toBe(201);
    expect(goodRegRes.json.authenticated).toBe(true);
    expect(typeof goodRegRes.json.sessionToken).toBe('string');

    // Duplicate registration fails with a readable message
    const dupRegRes = await invokeHandler(handler2, {
      method: 'POST',
      url: '/api/auth/register',
      body: {
        name: 'Tarun Teja',
        username: 'tarunlibra',
        email: 'tarun@example.com',
        password: 'password123',
      },
    });
    expect(dupRegRes.status).toBe(400);
    expect(String(dupRegRes.json.error).length).toBeGreaterThan(8);
  });

  it('auto-detects AI provider prefixes, discovers /models dynamically, and runs multi-method Data APIs + RAG', async () => {
    expect(detectProviderFromApiKey('sk-ant-api03-xyz').provider).toBe('anthropic');
    expect(detectProviderFromApiKey('sk-proj-abc').provider).toBe('openai');
    expect(detectProviderFromApiKey('AIzaSyExampleKey').provider).toBe('google');
    expect(detectProviderFromApiKey('AQ.Ab8RN6IR-sgWaq-test').provider).toBe('google');
    expect(detectProviderFromApiKey('gsk_live123').provider).toBe('groq');
    expect(detectProviderFromApiKey('sk-or-v1-xyz').provider).toBe('openrouter');
    expect(() => detectProviderFromApiKey('unknown-prefix-key')).toThrow(/Select a Provider/i);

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
    const authHdr = { authorization: `Bearer ${String(loginRes.json.sessionToken)}` };

    // Mock OpenAI /models + /chat/completions + custom Data API across PATCH/POST
    let chatTurn = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const urlStr = String(url);
      if (urlStr === 'https://generativelanguage.googleapis.com/v1beta/models') {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        expect(hdrs['x-goog-api-key']).toBe('AQ.Ab8RN6IR-google-auth-key');
        return new Response(
          JSON.stringify({
            models: [
              { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr === 'https://api.openai.com/v1/models') {
        return new Response(
          JSON.stringify({ data: [{ id: 'gpt-4.1' }, { id: 'gpt-4o-mini' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr.startsWith('https://erp.company.test/v1/orders')) {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        expect(hdrs.Authorization).toBe('Bearer super-secret-api-token');
        return new Response(
          JSON.stringify({ ok: true, methodUsed: init?.method, orders: [{ id: 'ORD-77', total: 1200 }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr === 'https://api.openai.com/v1/chat/completions') {
        chatTurn += 1;
        if (chatTurn === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'tc-1',
                        type: 'function',
                        function: { name: 'update_erp_order', arguments: '{"status":"APPROVED"}' },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '| Order | Total |\n| --- | --- |\n| ORD-77 | $1,200 |',
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    });

    // 1. Auto-detect Google AQ. key via x-goog-api-key (no hardcoded Gemini list) + OpenAI key + Primary/Fast slots
    const googleRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/providers/detect-validate',
      headers: authHdr,
      body: { apiKey: 'AQ.Ab8RN6IR-google-auth-key', slot: 'fast' },
    });
    expect(googleRes.status).toBe(200);
    expect(googleRes.json.detectedProvider).toBe('google');
    expect(googleRes.json.models).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro']);

    const provRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/providers/detect-validate',
      headers: authHdr,
      body: { apiKey: 'sk-proj-testkey999', setActive: true },
    });
    expect(provRes.status).toBe(200);
    expect(provRes.json.detectedProvider).toBe('openai');
    expect(provRes.json.models).toEqual(['gpt-4.1', 'gpt-4o-mini']);
    const snapAi = (provRes.json.snapshot as { aiProviders: { primarySlot: { model: string }; fastSlot: { provider: string } } }).aiProviders;
    expect(snapAi.primarySlot.model).toBe('gpt-4.1');
    expect(snapAi.fastSlot.provider).toBe('google');

    // 2. Register and test PATCH Data API with .env secret binding
    const testApiRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/data-apis/test',
      headers: authHdr,
      body: {
        name: 'Update ERP Order',
        toolName: 'update_erp_order',
        description: 'Patch order state',
        url: 'https://erp.company.test/v1/orders',
        method: 'PATCH',
        headers: [{ key: 'Authorization', value: 'Bearer {{ERP_TOKEN}}' }],
        queryParams: [{ key: 'status', value: '{{status}}' }],
        bodyTemplate: '{"status":"{{status}}"}',
        envText: 'ERP_TOKEN=super-secret-api-token',
      },
    });
    expect(testApiRes.status).toBe(200);
    expect(testApiRes.json.connected).toBe(true);

    const createdApiId = (
      (testApiRes.json.snapshot as { dataApis: Array<{ id: string }> }).dataApis[0]!
    ).id;
    // Ensure .secure/data-apis/tenant-default/<apiId>.env.enc is AES-256-GCM encrypted & API snapshot masks secret
    const envOnDisk = readFileSync(
      join(dir, '.secure', 'data-apis', 'tenant-default', `${createdApiId}.env.enc`),
      'utf8',
    );
    expect(envOnDisk).toContain('aes-256-gcm');
    expect(envOnDisk).not.toContain('super-secret-api-token');
    expect(JSON.stringify(testApiRes.json.snapshot)).not.toContain('super-secret-api-token');

    // Sync Data API into Mediator-RAG with PII scrubbing + tenant/ACL pre-filtering
    const syncApiRes = await invokeHandler(handler, {
      method: 'POST',
      url: `/api/data-apis/${createdApiId}/sync`,
      headers: authHdr,
      body: { fullSync: true },
    });
    expect(syncApiRes.status).toBe(200);
    expect(syncApiRes.json.ingestedCount).toBe(1);

    const searchRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/mediator/search',
      headers: authHdr,
      body: { query: 'ORD-77' },
    });
    expect(searchRes.status).toBe(200);
    expect((searchRes.json.hits as unknown[]).length).toBe(1);

    // 3. Execute chat workflow triggering mutating PATCH Data API -> pauses for HITL Consent Gate
    const chatRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/chat',
      headers: authHdr,
      body: { message: 'Update and summarize order' },
    });
    expect(chatRes.status).toBe(200);
    expect(chatRes.json.hitlRequired).toBe(true);
    const approvalId = (chatRes.json.approvalRequest as { approvalId: string }).approvalId;
    expect(approvalId).toBeTruthy();

    // Approve HITL request -> executes PATCH Data API and synthesizes Markdown table
    const hitlRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/chat/hitl-decision',
      headers: authHdr,
      body: { approvalId, decision: 'approve' },
    });
    expect(hitlRes.status).toBe(200);
    expect(String(hitlRes.json.text)).toContain('ORD-77');
    expect(hitlRes.json.toolExecutions).toHaveLength(1);
  });

  it('ingests dropped mcp.json, Python/TS/Java scripts into ./mcp-servers/, auto-detects runtime, and isolates .env secrets in ./.secure/', async () => {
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
    const authHdr = { authorization: `Bearer ${String(loginRes.json.sessionToken)}` };

    const ingestRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/mcp/ingest',
      headers: authHdr,
      body: {
        files: [
          {
            name: 'claude_desktop_config.json',
            content: JSON.stringify({
              mcpServers: {
                github: {
                  command: 'npx',
                  args: ['-y', '@modelcontextprotocol/server-github'],
                  env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_super_secret_12345' },
                },
              },
            }),
          },
          {
            name: 'inventory_tools.py',
            content: '# /// script\n# dependencies = ["mcp"]\nprint("ready")\n',
          },
          {
            name: 'orders_bridge.ts',
            content: 'console.log("mcp");',
          },
          {
            name: 'inventory.env',
            content: 'ERP_DB_PASS=hidden_db_secret_987\n',
          },
        ],
      },
    });

    expect(ingestRes.status).toBe(200);
    expect(ingestRes.json.ok).toBe(true);

    const scripts = ingestRes.json.savedScripts as Array<{ fileName: string; runtime: string; path: string }>;
    expect(scripts.find((s) => s.fileName === 'inventory_tools.py')?.runtime).toBe('uv');
    expect(scripts.find((s) => s.fileName === 'orders_bridge.ts')?.runtime).toBe('npx tsx');

    // Script written safely inside ./mcp-servers/<server-id>/
    const savedPy = readFileSync(
      join(dir, 'mcp-servers', 'mcp-script-inventory_tools', 'inventory_tools.py'),
      'utf8',
    );
    expect(savedPy).toContain('print("ready")');

    // Secret values stored encrypted in ./.secure/mcp/*.env.enc and never exposed in plaintext or response JSON
    const ghEnv = readFileSync(join(dir, '.secure', 'mcp', 'mcp-github.env.enc'), 'utf8');
    expect(ghEnv).toContain('aes-256-gcm');
    expect(ghEnv).not.toContain('ghp_super_secret_12345');
    const invEnv = readFileSync(
      join(dir, '.secure', 'mcp', 'mcp-script-inventory_tools.env.enc'),
      'utf8',
    );
    expect(invEnv).toContain('aes-256-gcm');
    expect(invEnv).not.toContain('hidden_db_secret_987');
    expect(JSON.stringify(ingestRes.json.snapshot)).not.toContain('ghp_super_secret_12345');
    expect(JSON.stringify(ingestRes.json.snapshot)).not.toContain('hidden_db_secret_987');
  });

  it('enforces Mediator-RAG PII masking, tenant/ACL pre-filtering isolation, circuit-breaker RAG fallback, and SSE streaming', async () => {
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
    const authHdr = { authorization: `Bearer ${String(loginRes.json.sessionToken)}` };

    let upstreamAvailable = true;
    let sseTurn = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const urlStr = String(url);
      if (urlStr === 'https://api.openai.com/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'gpt-4.1' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr.startsWith('https://crm.example.test/v1/customers')) {
        if (!upstreamAvailable) {
          return new Response('Service Unavailable', { status: 503, statusText: 'Service Unavailable' });
        }
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'CUST-101',
                account: 'Northstar Logistics',
                contactEmail: 'alice.smith@northstar.test',
                notes: 'Customer tax ref 123-45-6789',
                taxSsn: '123-45-6789',
                apiKey: 'live_secret_token_should_strip',
                tier: 'Enterprise',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr === 'https://api.openai.com/v1/chat/completions') {
        sseTurn += 1;
        if (sseTurn === 1) {
          return new Response(
            JSON.stringify({
              usage: { prompt_tokens: 40, completion_tokens: 15 },
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'tc-read-1',
                        type: 'function',
                        function: { name: 'crm_customers', arguments: '{"limit":5}' },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            usage: { prompt_tokens: 60, completion_tokens: 22 },
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: 'Showing synced CRM account `Northstar Logistics` from Mediator-RAG fallback.',
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    });

    await invokeHandler(handler, {
      method: 'POST',
      url: '/api/providers/detect-validate',
      headers: authHdr,
      body: { apiKey: 'sk-proj-testkey888', setActive: true },
    });

    const saveApi = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/data-apis',
      headers: authHdr,
      body: {
        name: 'CRM Customers',
        toolName: 'crm_customers',
        description: 'Read CRM customer directory',
        url: 'https://crm.example.test/v1/customers',
        method: 'GET',
        accessMode: 'read-only',
        syncEnabled: true,
        syncEntityType: 'customer',
        aclScopes: ['admin'],
      },
    });
    expect(saveApi.status).toBe(201);
    const crmApiId = String(saveApi.json.apiId);

    const syncRes = await invokeHandler(handler, {
      method: 'POST',
      url: `/api/data-apis/${crmApiId}/sync`,
      headers: authHdr,
      body: { fullSync: true },
    });
    expect(syncRes.status).toBe(200);
    expect(syncRes.json.ingestedCount).toBe(1);

    // Verify PII masking & secret stripping inside stored Mediator-RAG records
    const listRecs = await invokeHandler(handler, {
      method: 'GET',
      url: `/api/mediator/records?source=${encodeURIComponent(crmApiId)}`,
      headers: authHdr,
    });
    expect(listRecs.status).toBe(200);
    const storedStr = JSON.stringify(listRecs.json.records);
    expect(storedStr).toContain('Northstar Logistics');
    expect(storedStr).not.toContain('alice.smith@northstar.test');
    expect(storedStr).toContain('a***@northstar.test');
    expect(storedStr).not.toContain('123-45-6789');
    expect(storedStr).toContain('***-**-6789');
    expect(storedStr).not.toContain('taxSsn');
    expect(storedStr).not.toContain('live_secret_token_should_strip');

    // Enforce Tenant Isolation and ACL Scope Pre-Filtering BEFORE scoring
    const otherTenantHits = ctx.dataApis.mediatorRag.searchKnowledge(
      { userId: 'u-other', tenantId: 'tenant-beta', aclRoles: ['admin'], sessionId: 's-other' },
      'Northstar',
    );
    expect(otherTenantHits).toHaveLength(0);

    const unauthorizedRoleHits = ctx.dataApis.mediatorRag.searchKnowledge(
      { userId: 'u-viewer', tenantId: 'tenant-default', aclRoles: ['viewer'], sessionId: 's-v' },
      'Northstar',
    );
    expect(unauthorizedRoleHits).toHaveLength(0);

    // Upstream API goes down (503) -> SSE /api/chat/stream falls back to Mediator-RAG with HH:MM freshness notice
    upstreamAvailable = false;
    const sseRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/chat/stream',
      headers: authHdr,
      body: { message: 'Look up Northstar Logistics CRM account', threadId: 'thread-fallback' },
    });
    expect(sseRes.status).toBe(200);
    expect(String(sseRes.headers['content-type'] ?? '')).toContain('text/event-stream');
    expect(sseRes.raw).toContain('event: done');
    expect(sseRes.raw).toContain('Live system unavailable; showing synced data from');
    expect(sseRes.raw).toContain('Northstar Logistics');
  });

  it('enforces Anti-Bloat limits, 20 KB SKILL.md progressive loading, async Fast-Model memory distillation/compaction, <=8 tool cap, and OTel GenAI spans', async () => {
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
    const authHdr = { authorization: `Bearer ${String(loginRes.json.sessionToken)}` };

    // 1. Validate SKILL.md size cap (20 KB) & frontmatter enforcement + progressive catalog
    const oversizedSkill = `---\nname: huge\ndescription: too big\nallowed_tools: []\n---\n\n${'x'.repeat(21 * 1024)}`;
    const rejectBig = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/skills',
      headers: authHdr,
      body: { rawSkillMd: oversizedSkill },
    });
    expect(rejectBig.status).toBe(400);
    expect(String(rejectBig.json.error)).toContain('20 KB');

    const validSkill = `---\nname: order-triage\ndescription: Diagnose delayed enterprise orders.\nallowed_tools: [search_mediator_knowledge]\ntriggers: [delayed order]\n---\n\nSECRET_STEP_DO_NOT_INJECT_EAGERLY: Run search_mediator_knowledge and verify tracking IDs.`;
    const createSkillRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/skills',
      headers: authHdr,
      body: { rawSkillMd: validSkill },
    });
    expect(createSkillRes.status).toBe(201);

    const catalogPrompt = ctx.skills.buildCatalogPrompt('tenant-default');
    expect(catalogPrompt).toContain('order-triage');
    expect(catalogPrompt).not.toContain('SECRET_STEP_DO_NOT_INJECT_EAGERLY');

    const loadedSkill = ctx.skills.loadSkillOnDemand('tenant-default', 'order-triage');
    expect(loadedSkill.found).toBe(true);
    expect(loadedSkill.wrappedContent).toContain('<skill_instructions skill="order-triage">');
    expect(loadedSkill.wrappedContent).toContain('SECRET_STEP_DO_NOT_INJECT_EAGERLY');

    // 2. Mock OpenAI primary + Groq fast model; test runaway >8 tool loop cap + distill + OTel spans
    let toolLoopCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const urlStr = String(url);
      if (urlStr === 'https://api.openai.com/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'gpt-4.1' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr === 'https://api.groq.com/openai/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'llama-3.1-8b-instant' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr === 'https://api.openai.com/v1/chat/completions') {
        toolLoopCount += 1;
        // Request tool calls every single turn to verify maxToolCallsPerTurn = 8 safety cap!
        return new Response(
          JSON.stringify({
            usage: { prompt_tokens: 30, completion_tokens: 12 },
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: `tc-loop-${toolLoopCount}`,
                      type: 'function',
                      function: {
                        name: 'load_skill',
                        arguments: JSON.stringify({
                          skill_name: 'order-triage',
                          token: 'should_be_redacted_in_audit',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr === 'https://api.groq.com/openai/v1/chat/completions') {
        return new Response(
          JSON.stringify({
            usage: { prompt_tokens: 25, completion_tokens: 35 },
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    facts: [
                      {
                        category: 'workflow',
                        fact_text: 'User runs order-triage skill before checking shipping delays.',
                        confidence: 0.9,
                      },
                      {
                        category: 'workflow',
                        fact_text: 'User runs order-triage skill before checking shipping delays!',
                        confidence: 0.85,
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    });

    await invokeHandler(handler, {
      method: 'POST',
      url: '/api/providers/detect-validate',
      headers: authHdr,
      body: { apiKey: 'gsk_fast_model_test', slot: 'fast' },
    });
    await invokeHandler(handler, {
      method: 'POST',
      url: '/api/providers/detect-validate',
      headers: authHdr,
      body: { apiKey: 'sk-proj-primary-test', slot: 'primary', setActive: true },
    });

    const loopChatRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/chat',
      headers: authHdr,
      body: { message: 'Investigate order triage loop', threadId: 'thread-anti-bloat' },
    });
    expect(loopChatRes.status).toBe(200);
    // Max 8 tool calls enforced per turn
    expect((loopChatRes.json.toolExecutions as unknown[]).length).toBeLessThanOrEqual(8);

    // 3. Anti-Bloat: messages table has zero raw <untrusted_data> / SKILL markdown dumps,
    // while mcp_audit_logs records compact redacted tool arguments & summaries
    const msgRes = await invokeHandler(handler, {
      method: 'GET',
      url: '/api/chats/thread-anti-bloat/messages',
      headers: authHdr,
    });
    const storedMsgsStr = JSON.stringify(msgRes.json.messages);
    expect(storedMsgsStr).not.toContain('SECRET_STEP_DO_NOT_INJECT_EAGERLY');
    expect(storedMsgsStr).not.toContain('<untrusted_data');

    const auditRes = await invokeHandler(handler, {
      method: 'GET',
      url: '/api/audit-logs',
      headers: authHdr,
    });
    const auditLogs = auditRes.json.auditLogs as Array<{ tool_name: string; args_redacted: string }>;
    expect(auditLogs.length).toBeGreaterThan(0);
    expect(auditLogs[0]!.tool_name).toBe('load_skill');
    expect(auditLogs[0]!.args_redacted).not.toContain('should_be_redacted_in_audit');
    expect(auditLogs[0]!.args_redacted).toContain('[REDACTED]');

    // 4. Async Fast-Model memory distillation + duplicate compaction
    const distillRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/memories/distill',
      headers: authHdr,
      body: { threadId: 'thread-anti-bloat' },
    });
    expect(distillRes.status).toBe(200);
    expect((distillRes.json.memories as unknown[]).length).toBeGreaterThanOrEqual(1);

    const compactRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/memories/compact',
      headers: authHdr,
      body: {},
    });
    expect(compactRes.status).toBe(200);

    // 5. OpenTelemetry GenAI spans emitted cleanly with linked traceId and zero leaked secrets
    const traceRes = await invokeHandler(handler, {
      method: 'GET',
      url: '/api/telemetry/traces',
      headers: authHdr,
    });
    expect(traceRes.status).toBe(200);
    const spans = traceRes.json.spans as Array<{ traceId: string; name: string }>;
    const spanNames = new Set(spans.map((s) => s.name));
    expect(spanNames.has('invoke_agent')).toBe(true);
    expect(spanNames.has('chat')).toBe(true);
    expect(spanNames.has('execute_tool')).toBe(true);
    expect(JSON.stringify(spans)).not.toContain('sk-proj-primary-test');
    expect(JSON.stringify(spans)).not.toContain('gsk_fast_model_test');
  });

  it('filters/repairs Gemini -tts models, ingests .zip MCP packages, binds .env credentials, and imports inside OData/REST APIs into Data APIs', async () => {
    // Helper to build a standards-compliant Store-mode ZIP archive in pure Node.js
    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[n] = c >>> 0;
    }
    const crc32 = (buf: Buffer) => {
      let c = 0xffffffff;
      for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
    const buildZipBase64 = (entries: Array<{ name: string; content: string }>): string => {
      const locals: Buffer[] = [];
      const centrals: Buffer[] = [];
      let offset = 0;
      for (const e of entries) {
        const nameBuf = Buffer.from(e.name, 'utf8');
        const dataBuf = Buffer.from(e.content, 'utf8');
        const crc = crc32(dataBuf);

        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034b50, 0);
        lh.writeUInt16LE(20, 4);
        lh.writeUInt16LE(0, 6);
        lh.writeUInt16LE(0, 8); // Store
        lh.writeUInt32LE(crc, 14);
        lh.writeUInt32LE(dataBuf.length, 18);
        lh.writeUInt32LE(dataBuf.length, 22);
        lh.writeUInt16LE(nameBuf.length, 26);
        locals.push(lh, nameBuf, dataBuf);

        const ch = Buffer.alloc(46);
        ch.writeUInt32LE(0x02014b50, 0);
        ch.writeUInt16LE(20, 4);
        ch.writeUInt16LE(20, 6);
        ch.writeUInt16LE(0, 8);
        ch.writeUInt16LE(0, 10);
        ch.writeUInt32LE(crc, 16);
        ch.writeUInt32LE(dataBuf.length, 20);
        ch.writeUInt32LE(dataBuf.length, 24);
        ch.writeUInt16LE(nameBuf.length, 28);
        ch.writeUInt32LE(offset, 42);
        centrals.push(ch, nameBuf);
        offset += lh.length + nameBuf.length + dataBuf.length;
      }
      const centralBuf = Buffer.concat(centrals);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(entries.length, 8);
      eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(centralBuf.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...locals, centralBuf, eocd]).toString('base64');
    };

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
    const authHdr = { authorization: `Bearer ${String(loginRes.json.sessionToken)}` };

    // 1. Mock Google /models returning gemini-2.5-flash-preview-tts FIRST + real chat models
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const urlStr = String(url);
      if (urlStr === 'https://generativelanguage.googleapis.com/v1beta/models') {
        return new Response(
          JSON.stringify({
            models: [
              { name: 'models/gemini-2.5-flash-preview-tts', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemma-3-27b-it', supportedGenerationMethods: ['generateContent'] },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr.startsWith('https://sap.example.test/sap/opu/odata/sap/API_ENTERPRISE_PROJECT_SRV')) {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        expect(hdrs.Authorization).toBe(
          `Basic ${Buffer.from('SAP_API_USER:super-sap-secret').toString('base64')}`,
        );
        return new Response(
          JSON.stringify({
            d: {
              results: [
                { ProjectUUID: 'uuid-1', Project: 'PRJ-100', ProjectDescription: 'S/4 Cloud Rollout' },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    });

    // Should filter out -tts and gemma- and pick gemini-2.5-flash instead of tts!
    const googleRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/providers/detect-validate',
      headers: authHdr,
      body: { apiKey: 'AQ.Ab8RN6IR-google-auth-key', setActive: true },
    });
    expect(googleRes.status).toBe(200);
    expect(googleRes.json.models).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro']);

    // Also simulate a legacy corrupt DB row having gemini-2.5-flash-preview-tts -> auto-repairs on read
    ctx.db.db
      .prepare("UPDATE ai_providers SET primary_model = 'models/gemini-2.5-flash-preview-tts'")
      .run();
    const repairedSnap = await invokeHandler(handler, {
      method: 'GET',
      url: '/api/workspace/snapshot',
      headers: authHdr,
    });
    expect(
      (repairedSnap.json.activeProvider as { model: string }).model,
    ).toBe('gemini-2.5-flash');

    // 2. Drop a .zip MCP package containing package.json, src/index.js (--stdio), src/config.js & OData entities
    const zipBase64 = buildZipBase64([
      {
        name: 'sap-enterprise-project-mcp/package.json',
        content: JSON.stringify({
          name: 'sap-enterprise-project-mcp',
          version: '1.2.1',
          type: 'module',
          main: 'src/index.js',
          scripts: { stdio: 'node --env-file=.env src/index.js --stdio' },
        }),
      },
      {
        name: 'sap-enterprise-project-mcp/src/index.js',
        content: '// supports --stdio mode\nconsole.error("ready");',
      },
      {
        name: 'sap-enterprise-project-mcp/src/config.js',
        content:
          'export const cfg = { url: process.env.SAP_SERVICE_URL, user: process.env.SAP_USER, password: process.env.SAP_PASSWORD };',
      },
      {
        name: 'sap-enterprise-project-mcp/sap-credentials.example.json',
        content: JSON.stringify({
          url: 'https://my433933-api.s4hana.cloud.sap/sap/opu/odata/sap/API_ENTERPRISE_PROJECT_SRV;v=0002',
          user: 'S4H_ROBOSFT',
          password: '<paste-password-here>',
        }),
      },
      {
        name: 'sap-enterprise-project-mcp/src/projects.js',
        content:
          'export const PROJECT_SET = "A_EnterpriseProject"; export const ELEM = "/A_EnterpriseProjectElement";',
      },
    ]);

    const ingestZip = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/mcp/ingest',
      headers: authHdr,
      body: {
        files: [
          {
            name: 'sap-enterprise-project-mcp-v1.2.1.zip',
            content: zipBase64,
            encoding: 'base64',
          },
        ],
      },
    });
    expect(ingestZip.status).toBe(200);
    expect(ingestZip.json.ok).toBe(true);
    expect(
      existsSync(join(dir, 'mcp-servers', 'mcp-zip-sap_enterprise_project_mcp', 'src', 'index.js')),
    ).toBe(true);

    const servers = (ingestZip.json.snapshot as {
      mcpServers: Array<{
        id: string;
        target: string;
        suggestedEnvKeys?: string[];
        insideApis?: Array<{ path: string }>;
      }>;
    }).mcpServers;
    expect(servers).toHaveLength(1);
    const mcpId = servers[0]!.id;
    expect(servers[0]!.target).toBe('node src/index.js --stdio');
    expect(servers[0]!.suggestedEnvKeys).toEqual(
      expect.arrayContaining(['SAP_SERVICE_URL', 'SAP_USER', 'SAP_PASSWORD']),
    );
    expect(servers[0]!.insideApis?.map((a) => a.path)).toEqual(
      expect.arrayContaining(['/A_EnterpriseProject', '/A_EnterpriseProjectElement', '/$metadata']),
    );

    // 3. Bind encrypted SAP credentials & import inside OData APIs into Data APIs
    const bindRes = await invokeHandler(handler, {
      method: 'POST',
      url: `/api/mcp/servers/${mcpId}/env`,
      headers: authHdr,
      body: {
        envText:
          'SAP_SERVICE_URL=https://sap.example.test/sap/opu/odata/sap/API_ENTERPRISE_PROJECT_SRV;v=0002\nSAP_USER=SAP_API_USER\nSAP_PASSWORD=super-sap-secret',
      },
    });
    expect(bindRes.status).toBe(200);

    const importRes = await invokeHandler(handler, {
      method: 'POST',
      url: `/api/mcp/servers/${mcpId}/import-apis`,
      headers: authHdr,
      body: {},
    });
    expect(importRes.status).toBe(200);
    expect(Number(importRes.json.importedCount)).toBeGreaterThanOrEqual(3);

    const dataApis = (importRes.json.snapshot as {
      dataApis: Array<{ id: string; url: string; toolName: string }>;
    }).dataApis;
    const projApi = dataApis.find((d) => d.url.endsWith('/A_EnterpriseProject'));
    expect(projApi).toBeTruthy();

    // Sync imported SAP Data API -> decodes Basic auth + unwraps OData { d: { results } } into Mediator-RAG!
    const syncSapRes = await invokeHandler(handler, {
      method: 'POST',
      url: `/api/data-apis/${projApi!.id}/sync`,
      headers: authHdr,
      body: { fullSync: true },
    });
    expect(syncSapRes.status).toBe(200);
    expect(syncSapRes.json.ingestedCount).toBe(1);
    expect(JSON.stringify(importRes.json.snapshot)).not.toContain('super-sap-secret');
  });

  it('surfaces unavailable-model errors without silent fallback, clamps maxOutputTokens, sends no tools on greetings, and passes the full small toolset on business turns', async () => {
    expect(clampMaxOutputTokens(undefined)).toBe(1536);
    expect(clampMaxOutputTokens(65536)).toBe(4096);
    expect(clampMaxOutputTokens(12)).toBe(128);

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
    const authHdr = { authorization: `Bearer ${String(loginRes.json.sessionToken)}` };

    const seenGoogleCalls: Array<{
      model: string;
      maxOutputTokens: number;
      toolCount: number;
      toolNames: string[];
      historyCount: number;
      temperature?: number;
      systemText: string;
    }> = [];
    let proRevoked = false;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const urlStr = String(url);
      if (urlStr === 'https://generativelanguage.googleapis.com/v1beta/models') {
        return new Response(
          JSON.stringify({
            models: [
              { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-2.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      const match = urlStr.match(/\/models\/([^:]+):generateContent$/);
      if (match) {
        const calledModel = decodeURIComponent(match[1]!);
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as {
          generationConfig?: { maxOutputTokens?: number; temperature?: number };
          systemInstruction?: { parts?: Array<{ text?: string }> };
          tools?: Array<{ functionDeclarations?: Array<{ name?: string }> }>;
          contents?: Array<unknown>;
        };
        const toolCount = parsedBody.tools?.[0]?.functionDeclarations?.length ?? 0;
        seenGoogleCalls.push({
          model: calledModel,
          maxOutputTokens: parsedBody.generationConfig?.maxOutputTokens ?? -1,
          toolCount,
          toolNames: (parsedBody.tools?.[0]?.functionDeclarations ?? []).map((d) => String(d.name)),
          historyCount: parsedBody.contents?.length ?? 0,
          temperature: parsedBody.generationConfig?.temperature,
          systemText: (parsedBody.systemInstruction?.parts ?? []).map((pt) => pt.text ?? '').join('\n'),
        });

        // gemini-2.5-flash is listed by /models but refused for new users; gemini-2.5-pro gets
        // revoked later in the test to simulate a model retired after the key was added.
        if (calledModel === 'gemini-2.5-flash' || (proRevoked && calledModel === 'gemini-2.5-pro')) {
          return new Response(
            JSON.stringify({
              error: {
                code: 400,
                message: `This model models/${calledModel} is no longer available to new users.`,
              },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }

        return new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [{ text: `Hello! Replied cleanly with ${calledModel}.` }],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 22, candidatesTokenCount: 9 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response('Not found', { status: 404 });
    });

    const provRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/providers/detect-validate',
      headers: authHdr,
      body: { apiKey: 'AQ.Ab8RN6IR-fallback-test-key', setActive: true },
    });
    expect(provRes.status).toBe(200);
    // Adding the key probes the ranked models: gemini-2.5-flash is refused for this key, so it is
    // dropped and the first model that really answers (gemini-2.5-pro) becomes the active one.
    expect(provRes.json.models).toEqual(['gemini-2.5-pro', 'gemini-2.5-flash-lite']);
    // Probed in one parallel batch (fast key setup); the best-ranked model that answers wins.
    expect(seenGoogleCalls.map((c) => c.model).sort()).toEqual([
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.5-pro',
    ]);
    expect(seenGoogleCalls.every((c) => c.maxOutputTokens === 128)).toBe(true);
    expect((provRes.json.snapshot as { activeProvider: { model: string } }).activeProvider.model).toBe(
      'gemini-2.5-pro',
    );

    // Connect two unrelated Data APIs + a SAP Data API so we verify unused schemas are NOT sent on casual "hi"
    await invokeHandler(handler, {
      method: 'POST',
      url: '/api/data-apis',
      headers: authHdr,
      body: {
        name: 'SAP Enterprise Projects',
        toolName: 'sap_enterprise_projects',
        description: 'List SAP S/4HANA projects',
        url: 'https://sap.example.test/A_EnterpriseProject',
        method: 'GET',
      },
    });
    await invokeHandler(handler, {
      method: 'POST',
      url: '/api/data-apis',
      headers: authHdr,
      body: {
        name: 'Weather Sensor API',
        toolName: 'weather_sensors',
        description: 'Read warehouse temperature',
        url: 'https://weather.example.test/v1/readings',
        method: 'GET',
      },
    });

    // The active model is retired after the key was added: the chat returns one clear,
    // plain-language error (no raw JSON, no silent answer from another model), the model is
    // removed from this key's list, and the user is told which model the next message uses.
    const hugeClientHistory = Array.from({ length: 12 }, (_, idx) => ({
      role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `Turn ${idx}: ${'x'.repeat(1200)}`,
    }));

    proRevoked = true;
    seenGoogleCalls.length = 0;
    const blockedRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/chat',
      headers: authHdr,
      body: { message: 'hi', history: hugeClientHistory, threadId: 'thread-lite' },
    });
    expect(blockedRes.status).toBe(400);
    const blockedError = String(blockedRes.json.error);
    expect(blockedError).toContain('"gemini-2.5-pro" is not available');
    expect(blockedError).toContain('Your next message will use "gemini-2.5-flash-lite"');
    expect(blockedError).not.toContain('{');
    // 1 chat call to the retired model + 1 tiny probe confirming the replacement really answers.
    expect(seenGoogleCalls).toHaveLength(2);
    expect(seenGoogleCalls[1]).toMatchObject({ model: 'gemini-2.5-flash-lite', maxOutputTokens: 128 });
    expect(seenGoogleCalls[0]?.model).toBe('gemini-2.5-pro');
    expect(seenGoogleCalls[0]?.toolCount).toBe(0);
    expect(seenGoogleCalls[0]?.maxOutputTokens).toBe(1536);
    expect(seenGoogleCalls[0]?.historyCount).toBeLessThanOrEqual(7);

    const afterRetire = await invokeHandler(handler, {
      method: 'GET',
      url: '/api/workspace/snapshot',
      headers: authHdr,
    });
    expect((afterRetire.json.activeProvider as { model: string }).model).toBe('gemini-2.5-flash-lite');
    expect(
      (afterRetire.json.aiProviders as { providers: Array<{ availableModels: string[] }> }).providers[0]
        ?.availableModels,
    ).toEqual(['gemini-2.5-flash-lite']);

    seenGoogleCalls.length = 0;
    const casualRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/chat',
      headers: authHdr,
      body: { message: 'hi', history: hugeClientHistory, threadId: 'thread-lite' },
    });
    expect(casualRes.status).toBe(200);
    expect(casualRes.json.model).toBe('gemini-2.5-flash-lite');
    expect(casualRes.json.fallbackNotice).toBeUndefined();
    expect(String(casualRes.json.text)).toContain('Replied cleanly with gemini-2.5-flash-lite');
    expect(seenGoogleCalls[0]?.model).toBe('gemini-2.5-flash-lite');
    expect(seenGoogleCalls[0]?.toolCount).toBe(0);
    expect(seenGoogleCalls[0]?.maxOutputTokens).toBe(1536);

    // Business prompt with a small toolset (<= 24 tools): the model gets EVERY enabled tool so a
    // keyword miss can never blind it (2 Data APIs + search_mediator_knowledge + analyze_records;
    // no load_skill because no skills are active).
    seenGoogleCalls.length = 0;
    const sapTurn = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/chat',
      headers: authHdr,
      body: { message: 'list sap enterprise projects', threadId: 'thread-lite' },
    });
    expect(sapTurn.status).toBe(200);
    expect(seenGoogleCalls[0]?.toolCount).toBe(4);
    expect(seenGoogleCalls[0]?.toolNames).toEqual(
      expect.arrayContaining([
        'sap_enterprise_projects',
        'weather_sensors',
        'search_mediator_knowledge',
        'analyze_records',
      ]),
    );
    expect(seenGoogleCalls[0]?.toolNames).not.toContain('load_skill');
    // Factual mode sampling + grounded prompt with a secret-free Live Workspace Manifest
    expect(seenGoogleCalls[0]?.temperature).toBe(0.15);
    const systemText = seenGoogleCalls[0]?.systemText ?? '';
    expect(systemText).toContain('Live Workspace Manifest');
    expect(systemText).toContain('SAP Enterprise Projects [GET; read only]');
    expect(systemText).toContain('Weather Sensor API [GET; read only]');
    expect(systemText).toContain('Tool-first for business data');
    expect(systemText).not.toContain('sap.example.test');
    expect(systemText).not.toContain('weather.example.test');
  });
});
