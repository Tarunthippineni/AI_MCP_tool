// @vitest-environment node
/**
 * End-to-end checks of the LLM <-> tool router <-> MCP <-> Mediator-RAG chain.
 *
 *  - REAL MCP: spawns mcp-servers/mcp-zip-enterprise_api_gateway_mcp over stdio (needs a Python
 *    with `fastmcp` installed; the whole block is skipped otherwise). Set MCP_GATEWAY_PYTHON to
 *    a python executable (e.g. the gateway's .venv python) if `python3` / `python` on PATH lacks it.
 *  - Gemini is mocked at the HTTP layer (fetch), so the real @google/genai SDK, retry loop,
 *    model fallback and tool loop all run.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppContext, createRequestHandler } from '../../server/index.js';
import { resetModelCooldowns } from '../../server/aiProviders.js';

const GATEWAY_DIR = resolve(process.cwd(), 'mcp-servers', 'mcp-zip-enterprise_api_gateway_mcp');
const LAUNCHER = join(GATEWAY_DIR, '_workspace_stdio_launcher.py');
const GOOGLE_KEY = 'AQ.Ab8RN6IR-integration-test-key';
const PRIMARY = 'gemini-3.5-flash';
const FALLBACK = 'gemini-3.5-flash-lite';

function findPython(): { dir?: string; ok: boolean } {
  if (!existsSync(LAUNCHER)) return { ok: false };
  const candidates = [process.env.MCP_GATEWAY_PYTHON, 'python3', 'python'].filter(Boolean) as string[];
  for (const c of candidates) {
    const r = spawnSync(c, ['-c', 'import fastmcp'], { encoding: 'utf8' });
    if (r.status === 0) return { ok: true, dir: c.includes('/') || c.includes('\\') ? dirname(c) : undefined };
  }
  return { ok: false };
}
const PY = findPython();

async function invoke(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  opts: { method: string; url: string; body?: unknown; headers?: Record<string, string> },
) {
  const bodyStr = opts.body !== undefined ? JSON.stringify(opts.body) : '';
  const req = Readable.from(bodyStr ? [Buffer.from(bodyStr)] : []) as IncomingMessage;
  req.method = opts.method;
  req.url = opts.url;
  req.headers = {
    ...(bodyStr ? { 'content-type': 'application/json' } : {}),
    ...Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
  };
  let status = 200;
  const chunks: Buffer[] = [];
  const res = {
    statusCode: 200,
    headersSent: false,
    setHeader() {},
    getHeader() {
      return undefined;
    },
    writeHead(code: number) {
      status = code;
      return res;
    },
    write(c: Buffer | string) {
      chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
      return true;
    },
    end(c?: Buffer | string) {
      if (c) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
      return res;
    },
  };
  await handler(req, res as unknown as ServerResponse);
  const raw = Buffer.concat(chunks).toString('utf8');
  let json: Record<string, unknown> = {};
  try {
    json = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    json = {};
  }
  return { status, raw, json };
}

function geminiJson(parts: unknown[]): Response {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 6 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}
const HIGH_DEMAND = () =>
  new Response(
    JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'This model is currently experiencing high demand.' } }),
    { status: 503, headers: { 'Content-Type': 'application/json' } },
  );

interface MockState {
  overloaded: Set<string>;
  callsByModel: Record<string, number>;
  declaredToolNames: string[];
  functionResponses: unknown[];
}

/** Fake Gemini: lists models, 503s for `overloaded` models, calls search_apis once, then answers. */
function installGeminiMock(): MockState {
  const state: MockState = { overloaded: new Set(), callsByModel: {}, declaredToolNames: [], functionResponses: [] };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/v1beta/models')) {
      return new Response(
        JSON.stringify({
          models: [PRIMARY, FALLBACK].map((m) => ({ name: `models/${m}`, supportedGenerationMethods: ['generateContent'] })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    const m = url.match(/models\/([^:/]+):(?:stream)?[gG]enerateContent/);
    if (!m) return new Response('Not found', { status: 404 });
    const model = m[1]!;
    state.callsByModel[model] = (state.callsByModel[model] ?? 0) + 1;
    if (state.overloaded.has(model)) return HIGH_DEMAND();

    const body = JSON.parse(String(init?.body ?? '{}')) as {
      contents?: Array<{ parts?: Array<Record<string, unknown>> }>;
      tools?: Array<{ functionDeclarations?: Array<{ name: string }> }>;
    };
    const decls = body.tools?.[0]?.functionDeclarations ?? [];
    if (decls.length) state.declaredToolNames = decls.map((d) => d.name);
    const parts = (body.contents ?? []).flatMap((c) => c.parts ?? []);
    const responses = parts.filter((p) => p.functionResponse);
    if (responses.length > 0) {
      state.functionResponses = responses;
      return geminiJson([{ text: `Found: ${JSON.stringify(responses[0]).includes('get_sales_order') ? 'get_sales_order' : 'result'}.` }]);
    }
    const search = decls.find((d) => d.name.includes('search_apis'));
    if (search) return geminiJson([{ functionCall: { name: search.name, args: { query: 'sales order', top_k: 3 } } }]);
    return geminiJson([{ text: 'OK' }]);
  });
  return state;
}

describe('LLM <-> MCP <-> RAG integration', () => {
  const dirs: string[] = [];
  const dbs: Array<{ close: () => void }> = [];
  const oldPath = process.env.PATH;

  beforeEach(() => resetModelCooldowns());
  afterEach(() => {
    vi.restoreAllMocks();
    process.env.PATH = oldPath;
    while (dbs.length > 0) dbs.pop()!.close();
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  async function boot() {
    const dir = mkdtempSync(join(tmpdir(), 'ai-chat-int-'));
    dirs.push(dir);
    const ctx = createAppContext(dir);
    dbs.push(ctx.db);
    const handler = createRequestHandler(ctx);
    const state = installGeminiMock();
    const login = await invoke(handler, { method: 'POST', url: '/api/auth/login', body: { identifier: 'admin', password: 'admin1234' } });
    const auth = { authorization: `Bearer ${String(login.json.sessionToken)}` };
    const prov = await invoke(handler, { method: 'POST', url: '/api/providers/detect-validate', headers: auth, body: { apiKey: GOOGLE_KEY, setActive: true } });
    expect(prov.status).toBe(200);
    state.callsByModel = {}; // key detection probes each model once; count only the chat calls
    return { ctx, handler, auth, state };
  }

  async function connectGateway(ctx: ReturnType<typeof createAppContext>) {
    if (PY.dir) process.env.PATH = `${PY.dir}${delimiter}${process.env.PATH ?? ''}`;
    const pyName = PY.dir ? 'python' : spawnSync('python3', ['-c', 'import fastmcp']).status === 0 ? 'python3' : 'python';
    return ctx.mcp.testServer('tenant-default', {
      name: 'enterprise-api-gateway_mcp',
      transport: 'stdio',
      target: `${pyName} "${LAUNCHER}"`,
      envText: 'AUTH_MODE=off\nDESTINATION_MODE=static\nSTATIC_DESTINATIONS={}\n',
      enabled: true,
    });
  }

  describe.skipIf(!PY.ok)('real enterprise-api-gateway MCP over stdio', () => {
    it('connects, discovers the gateway meta-tools and answers a real search_apis call', async () => {
      const { ctx } = await boot();
      const t0 = Date.now();
      const out = await connectGateway(ctx);
      expect(out.connected).toBe(true);
      const discoveredNames = out.tools.map((t) => t.name).sort();
      expect(discoveredNames).toEqual(
        expect.arrayContaining(['describe_api', 'execute_api', 'list_domains', 'search_apis']),
      );
      for (const n of discoveredNames) {
        expect(['aggregate_api', 'describe_api', 'execute_api', 'list_domains', 'search_apis']).toContain(n);
      }
      expect(out.server.catalogApis?.length ?? 0).toBeGreaterThanOrEqual(8);
      expect(Date.now() - t0).toBeLessThan(30_000);

      const result = (await ctx.mcp.callServerTool('tenant-default', out.server.id, 'search_apis', {
        query: 'read sales order',
        top_k: 3,
      })) as { content?: Array<{ text?: string }>; isError?: boolean };
      expect(result.isError).toBeFalsy();
      expect(result.content?.[0]?.text).toContain('get_sales_order');
    }, 60_000);

    it('full chat loop: Gemini calls the MCP tool, result flows back, answer is returned', async () => {
      const { ctx, handler, auth, state } = await boot();
      const out = await connectGateway(ctx);
      const turn = await invoke(handler, {
        method: 'POST',
        url: '/api/chat',
        headers: auth,
        body: { message: 'Find the API to read a sales order', threadId: 't-int-1', model: FALLBACK },
      });
      expect(turn.status).toBe(200);
      expect(String(turn.json.text)).toContain('get_sales_order');
      expect(state.declaredToolNames.some((n) => n.includes('search_apis'))).toBe(true);
      const execs = turn.json.toolExecutions as Array<{ source: string; status: string; toolName: string }>;
      expect(execs.some((e) => e.source === 'mcp' && e.status === 'success' && e.toolName.includes('search_apis'))).toBe(true);
      expect(state.functionResponses.length).toBeGreaterThan(0);
      expect(out.server.id).toBeTruthy();
    }, 90_000);
  });

  it('an MCP timeout is isolated: the tool shows an error, the chat still completes (no 500)', async () => {
    const { ctx, handler, auth } = await boot();
    const srv = ctx.mcp.saveOrUpdateServer('tenant-default', {
      name: 'enterprise-api-gateway_mcp',
      transport: 'http',
      target: 'https://mcp.example.test/mcp',
      enabled: true,
    });
    ctx.db.db
      .prepare('UPDATE mcp_servers SET connected = 1, tools_json = ? WHERE server_id = ?')
      .run(
        JSON.stringify([
          { name: 'search_apis', description: 'Find APIs matching a business request (search_apis)', inputSchema: { type: 'object', properties: { query: { type: 'string' } } }, accessMode: 'read-only', enabled: true },
        ]),
        srv.id,
      );
    vi.spyOn(ctx.mcp, 'callServerTool').mockRejectedValue(new Error('MCP call timed out after 45s'));
    const turn = await invoke(handler, {
      method: 'POST',
      url: '/api/chat',
      headers: auth,
      body: { message: 'Find the API to read a sales order', threadId: 't-int-2', model: FALLBACK },
    });
    expect(turn.status).toBe(200);
    const execs = turn.json.toolExecutions as Array<{ status: string }>;
    expect(execs.length).toBeGreaterThan(0);
    expect(execs.every((e) => e.status === 'error' || e.status === 'fallback_rag')).toBe(true);
    expect(String(turn.json.text).length).toBeGreaterThan(0);
  }, 30_000);

  it('Gemini 503 on the selected model: retries, then answers from another model and says so', async () => {
    const { handler, auth, state } = await boot();
    state.overloaded.add(PRIMARY);
    const turn = await invoke(handler, { method: 'POST', url: '/api/chat', headers: auth, body: { message: 'hi', threadId: 't-int-3', model: PRIMARY } });
    expect(turn.status).toBe(200);
    expect(turn.json.model).toBe(FALLBACK);
    expect(String(turn.json.text)).toMatch(/was overloaded/);
    expect(state.callsByModel[PRIMARY]).toBe(3); // 3 attempts before giving up on it

    // Cooldown: the next message skips the overloaded model entirely.
    const before = state.callsByModel[PRIMARY];
    const turn2 = await invoke(handler, { method: 'POST', url: '/api/chat', headers: auth, body: { message: 'hello again', threadId: 't-int-3', model: PRIMARY } });
    expect(turn2.status).toBe(200);
    expect(turn2.json.model).toBe(FALLBACK);
    expect(state.callsByModel[PRIMARY]).toBe(before);
  }, 30_000);

  it('every model overloaded: friendly 503 with a retryable code (no raw provider JSON)', async () => {
    const { handler, auth, state } = await boot();
    state.overloaded.add(PRIMARY);
    state.overloaded.add(FALLBACK);
    const turn = await invoke(handler, { method: 'POST', url: '/api/chat', headers: auth, body: { message: 'hi', threadId: 't-int-4', model: PRIMARY } });
    expect(turn.status).toBe(503);
    expect(turn.json.code).toBe('provider_overloaded');
    expect(turn.json.retryable).toBe(true);
    expect(String(turn.json.error)).toMatch(/heavy load/i);
    expect(String(turn.json.error)).not.toContain('{');
  }, 30_000);

  it('LLM_MODEL_FALLBACK=false keeps the old behaviour (no switch, friendly error)', async () => {
    vi.stubEnv('LLM_MODEL_FALLBACK', 'false');
    const { handler, auth, state } = await boot();
    state.overloaded.add(PRIMARY);
    const turn = await invoke(handler, { method: 'POST', url: '/api/chat', headers: auth, body: { message: 'hi', threadId: 't-int-5', model: PRIMARY } });
    vi.unstubAllEnvs();
    expect(turn.status).toBe(503);
    expect(state.callsByModel[FALLBACK] ?? 0).toBe(0);
  }, 30_000);
});
