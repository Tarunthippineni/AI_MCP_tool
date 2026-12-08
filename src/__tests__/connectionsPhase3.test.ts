// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAppContext, createRequestHandler } from '../../server/index.js';

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

async function invoke(handler: Handler, opts: { method: string; url: string; body?: unknown; token?: string }) {
  const bodyStr = opts.body !== undefined ? JSON.stringify(opts.body) : '';
  const req = Readable.from(bodyStr ? [Buffer.from(bodyStr)] : []) as IncomingMessage;
  req.method = opts.method;
  req.url = opts.url;
  req.headers = {
    ...(bodyStr ? { 'content-type': 'application/json' } : {}),
    ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
  };
  let status = 200;
  const headers: Record<string, string | string[]> = {};
  const chunks: Buffer[] = [];
  const res = {
    statusCode: 200,
    headersSent: false,
    setHeader(name: string, val: string | string[]) {
      headers[name.toLowerCase()] = val;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    writeHead(code: number, h?: Record<string, string | string[]>) {
      status = code;
      res.statusCode = code;
      res.headersSent = true;
      for (const [k, v] of Object.entries(h ?? {})) headers[k.toLowerCase()] = v;
      return res;
    },
    write(chunk: Buffer | string) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      return true;
    },
    end(chunk?: Buffer | string) {
      if (chunk) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      return res;
    },
  };
  await handler(req, res as unknown as ServerResponse);
  const raw = Buffer.concat(chunks).toString('utf8');
  let json: Record<string, unknown> = {};
  try {
    json = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    json = { raw };
  }
  return { status, json };
}

/** Minimal Store-mode ZIP builder (no compression) for MCP package uploads. */
function buildZipBase64(entries: Array<{ name: string; content: string }>): string {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = table[(c ^ b) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const data = Buffer.from(e.content, 'utf8');
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lh, nameBuf, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + data.length;
  }
  const central = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, eocd]).toString('base64');
}

const EDMX = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="1.0" xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx">
 <edmx:DataServices>
  <Schema Namespace="API_ENTERPRISE_PROJECT_SRV" xmlns="http://schemas.microsoft.com/ado/2008/09/edm">
   <EntityContainer Name="API_ENTERPRISE_PROJECT_SRV_Entities">
    <EntitySet Name="A_EnterpriseProject" EntityType="API_ENTERPRISE_PROJECT_SRV.A_EnterpriseProjectType"/>
    <EntitySet Name="A_EnterpriseProjectElement" EntityType="API_ENTERPRISE_PROJECT_SRV.A_EnterpriseProjectElementType"/>
   </EntityContainer>
  </Schema>
 </edmx:DataServices>
</edmx:Edmx>`;

interface SnapshotDataApi {
  id: string;
  name: string;
  url: string;
  connected: boolean;
  lastStatus?: number;
  headers: Array<{ key: string; value: string }>;
}

describe('Phase 3: POST /api/connections/detect ("Connect something")', () => {
  const dirs: string[] = [];
  const dbs: Array<{ close: () => void }> = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (dbs.length > 0) dbs.pop()!.close();
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  async function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'ai-chat-phase3-'));
    dirs.push(dir);
    const ctx = createAppContext(dir);
    dbs.push(ctx.db);
    const handler = createRequestHandler(ctx);
    const login = await invoke(handler, { method: 'POST', url: '/api/auth/login', body: { identifier: 'admin', password: 'admin1234' } });
    return { ctx, handler, token: String(login.json.sessionToken) };
  }

  it('requires a signed-in session', async () => {
    const { handler } = await setup();
    const res = await invoke(handler, { method: 'POST', url: '/api/connections/detect', body: { url: 'https://x.example.test' } });
    expect(res.status).toBe(401);
  });

  it('detects an OData service from $metadata and adds one read-only source per entity set', async () => {
    const { handler, token } = await setup();
    const seen: Array<{ url: string; auth?: string }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ url, auth: hdrs.Authorization });
      if (url === 'https://sap.example.test/sap/opu/odata/sap/API_ENTERPRISE_PROJECT_SRV/$metadata') {
        return new Response(EDMX, { status: 200, headers: { 'Content-Type': 'application/xml' } });
      }
      return new Response('not found', { status: 404 });
    });

    const res = await invoke(handler, {
      method: 'POST',
      url: '/api/connections/detect',
      token,
      body: {
        url: 'https://sap.example.test/sap/opu/odata/sap/API_ENTERPRISE_PROJECT_SRV/$metadata',
        name: 'SAP Enterprise Projects',
        credentials: 'SAP_USER:secret-pass',
      },
    });

    expect(res.status).toBe(200);
    const result = res.json.result as Record<string, unknown>;
    expect(result.technicalKind).toBe('odata');
    expect(result.kind).toBe('data-source');
    expect(result.accessLabel).toBe('Read only');
    expect(result.importedApisCount).toBe(2);
    expect(String(result.plainSummary)).toContain('A_EnterpriseProject');
    // Basic auth was sent to the probe, but the secret never comes back to the browser.
    expect(seen[0]?.auth).toMatch(/^Basic /);
    expect(JSON.stringify(res.json)).not.toContain('secret-pass');

    const apis = (res.json.snapshot as { dataApis: SnapshotDataApi[] }).dataApis;
    const projects = apis.find((a) => a.url.endsWith('/API_ENTERPRISE_PROJECT_SRV/A_EnterpriseProject'));
    expect(projects?.name).toBe('SAP Enterprise Projects: A_EnterpriseProject');
    expect(projects?.connected).toBe(true);
    expect(projects?.lastStatus).toBe(200);
  });

  it('detects a plain REST JSON endpoint', async () => {
    const { handler, token } = await setup();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input) === 'https://api.example.test/v1/orders.json') {
        return new Response(JSON.stringify([{ id: 'SO-1' }, { id: 'SO-2' }, { id: 'SO-3' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    });

    const res = await invoke(handler, {
      method: 'POST',
      url: '/api/connections/detect',
      token,
      body: { url: 'https://api.example.test/v1/orders.json', name: 'Sales Orders' },
    });
    expect(res.status).toBe(200);
    const result = res.json.result as Record<string, unknown>;
    expect(result.technicalKind).toBe('rest');
    expect(result.accessLabel).toBe('Read only');
    expect(String(result.plainSummary)).toContain('3 readable record');
    const apis = (res.json.snapshot as { dataApis: SnapshotDataApi[] }).dataApis;
    expect(apis.find((a) => a.name === 'Sales Orders')?.connected).toBe(true);
  });

  it('returns plain-language errors for rejected sign-in, missing input and unrecognized services', async () => {
    const { handler, token } = await setup();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('https://locked.example.test/')) return new Response('nope', { status: 401 });
      return new Response('<html>hello</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    });

    const denied = await invoke(handler, {
      method: 'POST',
      url: '/api/connections/detect',
      token,
      body: { url: 'https://locked.example.test/odata/$metadata' },
    });
    expect(denied.status).toBe(400);
    expect(String(denied.json.error)).toMatch(/Sign-in required/);

    const empty = await invoke(handler, { method: 'POST', url: '/api/connections/detect', token, body: {} });
    expect(empty.status).toBe(400);
    expect(String(empty.json.error)).toMatch(/web link/i);

    const unknown = await invoke(handler, {
      method: 'POST',
      url: '/api/connections/detect',
      token,
      body: { url: 'https://www.example.test/brochure.xml' },
    });
    expect(unknown.status).toBe(400);
    expect(String(unknown.json.error)).not.toMatch(/TypeError|stack|undefined/);
  });

  it('detects a dropped MCP package and auto-imports its insideApis as data sources', async () => {
    const { handler, token } = await setup();
    const zip = buildZipBase64([
      {
        name: 'sap-enterprise-project-mcp/package.json',
        content: JSON.stringify({ name: 'sap-enterprise-project-mcp', type: 'module', main: 'src/index.js', scripts: { stdio: 'node src/index.js --stdio' } }),
      },
      { name: 'sap-enterprise-project-mcp/src/index.js', content: '// supports --stdio mode\nprocess.exit(0);' },
      {
        name: 'sap-enterprise-project-mcp/src/config.js',
        content: 'export const cfg = { url: process.env.SAP_SERVICE_URL, user: process.env.SAP_USER, password: process.env.SAP_PASSWORD };',
      },
      {
        name: 'sap-enterprise-project-mcp/sap-credentials.example.json',
        content: JSON.stringify({ url: 'https://my-tenant.s4hana.cloud.sap/sap/opu/odata/sap/API_ENTERPRISE_PROJECT_SRV;v=0002', user: 'U', password: '<paste>' }),
      },
      {
        name: 'sap-enterprise-project-mcp/src/projects.js',
        content: 'export const PROJECT_SET = "A_EnterpriseProject"; export const ELEM = "/A_EnterpriseProjectElement";',
      },
    ]);

    const res = await invoke(handler, {
      method: 'POST',
      url: '/api/connections/detect',
      token,
      body: { files: [{ name: 'sap-enterprise-project-mcp.zip', content: zip, encoding: 'base64' }] },
    });

    expect(res.status).toBe(200);
    const result = res.json.result as Record<string, unknown>;
    expect(result.kind).toBe('business-app');
    expect(result.technicalKind).toBe('mcp');
    expect(typeof result.serverId).toBe('string');
    // insideApis were imported automatically -- no separate "Import" click needed.
    expect(Number(result.importedApisCount)).toBeGreaterThanOrEqual(2);
    const snapshot = res.json.snapshot as { dataApis: SnapshotDataApi[]; mcpServers: Array<{ id: string }> };
    expect(snapshot.mcpServers.some((s) => s.id === result.serverId)).toBe(true);
    expect(snapshot.dataApis.some((a) => a.url.endsWith('/A_EnterpriseProject'))).toBe(true);
  }, 30_000);

  it('re-tests a saved source by id without re-saving masked secrets', async () => {
    const { ctx, handler, token } = await setup();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ value: [{ id: 1 }] }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    const save = await invoke(handler, {
      method: 'POST',
      url: '/api/data-apis',
      token,
      body: {
        name: 'Inventory',
        url: 'https://inv.example.test/items',
        method: 'GET',
        headers: [{ key: 'Authorization', value: 'Bearer {{API_TOKEN}}' }],
        envText: 'API_TOKEN=real-secret-token',
      },
    });
    expect(save.status).toBe(201);
    const apiId = String(save.json.apiId);

    const retest = await invoke(handler, { method: 'POST', url: `/api/data-apis/${apiId}/retest`, token, body: {} });
    expect(retest.status).toBe(200);
    expect(retest.json.connected).toBe(true);
    const stored = ctx.dataApis.getDataApiById('tenant-default', apiId);
    expect(stored?.envSecrets.API_TOKEN).toBe('real-secret-token');
    expect(stored?.connected).toBe(true);
  });
});
