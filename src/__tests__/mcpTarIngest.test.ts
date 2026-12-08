// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { createAppContext } from '../../server/index.js';
import { extractArchiveEntries, isMcpArchiveFileName } from '../../server/mcpManager.js';

/** Builds a minimal POSIX ustar archive (regular files 'F', directories 'D'). */
function buildTar(entries: Array<{ name: string; content?: string; type?: 'F' | 'D' }>): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.content ?? '', 'utf8');
    const header = Buffer.alloc(512, 0);
    header.write(e.name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'latin1');
    header.write('0000000\0', 108, 8, 'latin1');
    header.write('0000000\0', 116, 8, 'latin1');
    header.write(`${(e.type === 'D' ? 0 : data.length).toString(8).padStart(11, '0')}\0`, 124, 12, 'latin1');
    header.write('00000000000\0', 136, 12, 'latin1');
    header.write(e.type === 'D' ? '5' : '0', 156, 1, 'latin1');
    header.write('ustar\0', 257, 6, 'latin1');
    header.write('00', 263, 2, 'latin1');
    header.fill(0x20, 148, 156);
    let sum = 0;
    for (const b of header) sum += b;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
    blocks.push(header);
    if (e.type !== 'D' && data.length > 0) {
      blocks.push(data, Buffer.alloc((512 - (data.length % 512)) % 512, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

const PACKAGE_ENTRIES = [
  { name: 'enterprise-api-gateway-mcp/', type: 'D' as const },
  {
    name: 'enterprise-api-gateway-mcp/package.json',
    content: JSON.stringify({ name: 'enterprise-api-gateway-mcp', type: 'module', main: 'dist/index.js' }),
  },
  { name: 'enterprise-api-gateway-mcp/dist/', type: 'D' as const },
  { name: 'enterprise-api-gateway-mcp/dist/index.js', content: '// MCP server (--stdio)\nconsole.error("ready");' },
  { name: 'enterprise-api-gateway-mcp/../evil.js', content: 'should never be written' },
];

describe('MCP package ingestion: .tar / .tar.gz / .tgz', () => {
  const dirs: string[] = [];
  const dbs: Array<{ close: () => void }> = [];
  afterEach(() => {
    while (dbs.length > 0) dbs.pop()!.close();
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('recognizes archive file names', () => {
    for (const n of ['a.zip', 'a.tar', 'a.tgz', 'a.tar.gz', 'enterprise-api-gateway_mcp__1_.tar']) {
      expect(isMcpArchiveFileName(n)).toBe(true);
    }
    expect(isMcpArchiveFileName('a.json')).toBe(false);
  });

  it('extracts tar and gzip-compressed tar, strips the wrapper folder and blocks path traversal', () => {
    const tar = buildTar(PACKAGE_ENTRIES);
    for (const [buf, name] of [
      [tar, 'enterprise-api-gateway_mcp__1_.tar'],
      [gzipSync(tar), 'enterprise-api-gateway-mcp.tar.gz'],
      [gzipSync(tar), 'enterprise-api-gateway-mcp.tgz'],
    ] as const) {
      const entries = extractArchiveEntries(buf, name);
      expect(entries.map((e) => e.relPath).sort()).toEqual(['dist/index.js', 'package.json']);
      expect(entries.find((e) => e.relPath === 'dist/index.js')?.data.toString('utf8')).toContain('MCP server');
    }
  });

  it('rejects files that are not archives with a clear message', () => {
    expect(() => extractArchiveEntries(Buffer.from('just text, not an archive'), 'notes.tgz')).toThrow(
      /could not be decompressed|not a readable/,
    );
  });

  it('imports a dropped .tar MCP package as a stdio server using package.json "main"', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-chat-tar-'));
    dirs.push(dir);
    const ctx = createAppContext(dir);
    dbs.push(ctx.db);

    const result = ctx.mcp.ingestDroppedFiles('tenant-default', {
      files: [
        {
          name: 'enterprise-api-gateway_mcp__1_.tar',
          content: buildTar(PACKAGE_ENTRIES).toString('base64'),
          encoding: 'base64',
        },
      ],
    });

    const srv = result.importedServers[0]!;
    expect(srv.name).toBe('enterprise-api-gateway-mcp');
    expect(srv.transport).toBe('stdio');
    expect(srv.target).toBe('node dist/index.js --stdio');
    expect(existsSync(join(dir, 'mcp-servers', srv.id, 'dist', 'index.js'))).toBe(true);
    expect(existsSync(join(dir, 'mcp-servers', 'evil.js'))).toBe(false);
    expect(existsSync(join(dir, 'mcp-servers', srv.id, '..', 'evil.js'))).toBe(false);
  });

  it('runs a nested Python FastMCP package (HTTP entrypoint, stdout logging) over stdio via a launcher', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-chat-pyfastmcp-'));
    dirs.push(dir);
    const ctx = createAppContext(dir);
    dbs.push(ctx.db);

    const root = 'enterprise-api-gateway_mcp/enterprise-api-gateway';
    const tar = buildTar([
      { name: 'enterprise-api-gateway_mcp/', type: 'D' },
      { name: `${root}/`, type: 'D' },
      { name: `${root}/requirements.txt`, content: 'fastmcp>=4.2\nhttpx>=0.27\n' },
      { name: `${root}/app/__init__.py`, content: '' },
      {
        name: `${root}/app/config.py`,
        content:
          'import os\nauth_mode = os.getenv("AUTH_MODE", "off")\ndestination_mode = os.getenv("DESTINATION_MODE", "static")\n',
      },
      {
        // Mentions FastMCP in a docstring only: must NOT be picked as the entry point.
        name: `${root}/app/executor.py`,
        content: '"""Executor (FastMCP 4 elicitation)."""\nimport os\nSECRET = os.environ["GATEWAY_SECRET"]\n',
      },
      {
        name: `${root}/app/server.py`,
        content: [
          'import logging, sys',
          'from fastmcp import FastMCP',
          'from .config import auth_mode',
          'logging.basicConfig(stream=sys.stdout)',
          'mcp = FastMCP(',
          '    "enterprise-api-gateway",',
          ')',
          'def main():',
          '    mcp.run(transport="http", port=8080)',
          'if __name__ == "__main__":',
          '    main()',
        ].join('\n'),
      },
      { name: `${root}/tests/test_gateway.py`, content: 'from fastmcp import FastMCP\nx = FastMCP("t")\n' },
    ]);

    const result = ctx.mcp.ingestDroppedFiles('tenant-default', {
      files: [{ name: 'enterprise-api-gateway_mcp (1).tar', content: tar.toString('base64'), encoding: 'base64' }],
    });
    const srv = result.importedServers[0]!;
    const serverDir = join(dir, 'mcp-servers', srv.id);

    // Both wrapper folders are removed, so the package root (with app/) is the working folder.
    expect(existsSync(join(serverDir, 'app', 'server.py'))).toBe(true);
    expect(srv.transport).toBe('stdio');
    expect(srv.target).toBe('python _workspace_stdio_launcher.py');

    const launcher = readFileSync(join(serverDir, '_workspace_stdio_launcher.py'), 'utf8');
    expect(launcher).toContain('importlib.import_module("app.server"), "mcp"');
    expect(launcher).toContain('server.run(transport="stdio")');
    expect(launcher).toContain('logging.basicConfig(stream=sys.stderr');

    // Settings with a default in code are optional; only truly required ones are suggested.
    expect(srv.suggestedEnvKeys ?? []).toEqual(['GATEWAY_SECRET']);
  });
});
