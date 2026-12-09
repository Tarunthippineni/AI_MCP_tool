import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import type {
  CallerContext,
  LiveToolAdapter,
  ToolAccessMode,
  ToolInvocationSpec,
  ToolResultEnvelope,
} from './contracts.js';
import { type DataApiManager, sanitizeToolIdentifier, shapeResponsePayload } from './dataApiManager.js';
import type { WorkspaceDb } from './db.js';
import { assertSafeOutboundHttpUrl, validateArgsAgainstJsonSchema } from './guardrails.js';
import type { ProviderToolDeclaration } from './llmGateway.js';
import {
  type McpCatalogApiSummary,
  resolveMcpHttpHeaders,
  unwrapMcpCallToolResult,
} from './mcpGatewayHelpers.js';
import { parseDotEnvText, type SecurityVault } from './securityVault.js';

export type { McpCatalogApiSummary };

export type McpTransportType = 'sse' | 'stdio' | 'http';

export interface McpToolRecord {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  accessMode: ToolAccessMode;
  enabled: boolean;
}

export interface McpResourceRecord {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptRecord {
  name: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

export interface DiscoveredInsideApi {
  id: string;
  name: string;
  toolName: string;
  description: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  baseUrl: string;
  path: string;
  headers: Array<{ key: string; value: string }>;
  queryParams: Array<{ key: string; value: string }>;
  bodyTemplate?: string;
  paginationConfig?: {
    limitParam: string;
    fieldsParam: string;
    cursorParam: string;
    defaultLimit: number;
    maxLimit: number;
  };
  syncEnabled?: boolean;
  syncEntityType?: string;
  requiredEnvKeys: string[];
}

export interface McpServerRecord {
  id: string;
  tenantId: string;
  name: string;
  transport: McpTransportType;
  target: string;
  command?: string;
  args?: string[];
  headers?: Record<string, string>;
  scriptDir?: string;
  scriptFile?: string;
  runtime?: string;
  envFileName?: string;
  envKeys: string[];
  suggestedEnvKeys?: string[];
  insideApis?: DiscoveredInsideApi[];
  catalogApis?: McpCatalogApiSummary[];
  aclScopes: string[];
  running: boolean;
  connected: boolean;
  enabled: boolean;
  tools: McpToolRecord[];
  resources: McpResourceRecord[];
  prompts: McpPromptRecord[];
  lastTestedAt?: string;
  lastError?: string;
  /** Background setup (package install + first connect) progress, when one ran. */
  setupStatus?: McpSetupStatus;
}

/**
 * installing: packages are being installed (connecting is blocked until done);
 * connecting: packages installed, first connection running; ready / failed: finished.
 */
export interface McpSetupStatus {
  state: 'installing' | 'connecting' | 'ready' | 'failed';
  message: string;
  startedAt: string;
  finishedAt?: string;
}

interface DbMcpServerRow {
  server_id: string;
  tenant_id: string;
  name: string;
  transport: McpTransportType;
  target: string;
  command: string | null;
  args_json: string;
  headers_json: string;
  script_dir: string | null;
  script_file: string | null;
  runtime: string | null;
  secret_ref: string | null;
  env_keys_json: string;
  suggested_env_json?: string | null;
  inside_apis_json?: string | null;
  catalog_apis_json?: string | null;
  acl_scopes_json: string;
  tools_json: string;
  resources_json: string;
  prompts_json: string;
  running: number;
  connected: number;
  enabled: number;
  last_tested_at: string | null;
  last_error: string | null;
}

export const McpServerUpsertSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1, 'Server name is required.').max(100),
  transport: z.enum(['sse', 'stdio', 'http']).optional(),
  target: z.string().min(1, 'Provide an MCP URL or Stdio CLI command.'),
  headers: z.record(z.string(), z.string()).optional(),
  aclScopes: z.array(z.string()).optional(),
  envText: z.string().max(32_000).optional(),
  enabled: z.boolean().optional().default(true),
});

export const IngestMcpFilesSchema = z.object({
  targetServerId: z.string().optional(),
  envText: z.string().max(32_000).optional(),
  files: z
    .array(
      z.object({
        name: z.string().min(1).max(200),
        content: z.string().max(25_000_000),
        encoding: z.enum(['utf8', 'base64']).optional().default('utf8'),
      }),
    )
    .min(1, 'Provide at least one file to ingest.'),
});

const MCP_TIMEOUT_MS = 20_000;
/** Enterprise OData / gateway tools can legitimately take 20-40 s; override with MCP_CALL_TIMEOUT_MS. */
const MCP_CALL_TIMEOUT_MS = (() => {
  const n = Number(process.env.MCP_CALL_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 5_000 ? Math.min(180_000, Math.floor(n)) : 45_000;
})();
const ALLOWED_STDIO_EXECUTABLES = new Set([
  'npx',
  'npx.cmd',
  'node',
  'node.exe',
  'python',
  'python3',
  'python.exe',
  'uvx',
  'uv',
  'deno',
  'bun',
  'java',
  'tsx',
]);

const SCRIPT_EXTENSIONS = new Set(['.py', '.ts', '.tsx', '.js', '.mjs', '.cjs', '.java']);

function splitCommandArgs(commandLine: string): { command: string; args: string[] } {
  const parts =
    commandLine
      .trim()
      .match(/"[^"]*"|'[^']*'|\S+/g)
      ?.map((tok) => tok.replace(/^['"]|['"]$/g, '')) ?? [];
  return { command: parts[0] ?? '', args: parts.slice(1) };
}

function inferMcpTransport(target: string, explicit?: McpTransportType): McpTransportType {
  if (explicit) return explicit;
  const trimmed = target.trim().toLowerCase();
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed.includes('/sse') ? 'sse' : 'http';
  }
  return 'stdio';
}

function normalizeJsonSchema(rawSchema: unknown): Record<string, unknown> {
  if (!rawSchema || typeof rawSchema !== 'object') {
    return { type: 'object', properties: {} };
  }
  const obj = rawSchema as Record<string, unknown>;
  const properties = obj.properties && typeof obj.properties === 'object' ? obj.properties : {};
  return {
    type: 'object',
    properties,
    ...(Array.isArray(obj.required) ? { required: obj.required } : {}),
  };
}

export function inferToolAccessMode(
  toolName: string,
  description: string,
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean },
): ToolAccessMode {
  if (annotations?.destructiveHint === true) return 'write';
  if (annotations?.readOnlyHint === true) return 'read-only';
  const normalizedName = toolName.trim().toLowerCase();
  if (
    ['list_domains', 'search_apis', 'describe_api', 'aggregate_api', 'execute_api'].includes(
      normalizedName,
    )
  ) {
    return 'read-only';
  }
  const combined = `${toolName} ${description}`.toLowerCase();
  if (
    /\b(create|update|delete|remove|write|insert|upsert|patch|put|post|send|approve|reject|cancel|trigger|run_mutation|modify|set_|drop_|add_)\b/.test(
      combined,
    )
  ) {
    return 'write';
  }
  return 'read-only';
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      rejectPromise(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolvePromise(val);
      },
      (err: unknown) => {
        clearTimeout(timer);
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

export function detectScriptRuntime(fileName: string, content: string, scriptPath: string): {
  runtime: string;
  command: string;
  args: string[];
} {
  const ext = extname(fileName).toLowerCase();
  if (ext === '.py') {
    const usesUv = content.includes('# /// script') || content.includes('uv run');
    if (usesUv) {
      return { runtime: 'uv', command: 'uv', args: ['run', scriptPath] };
    }
    return { runtime: 'python', command: 'python', args: [scriptPath] };
  }
  if (ext === '.ts' || ext === '.tsx') {
    return { runtime: 'npx tsx', command: 'npx', args: ['tsx', scriptPath] };
  }
  if (ext === '.java') {
    return { runtime: 'java', command: 'java', args: [scriptPath] };
  }
  return { runtime: 'node', command: 'node', args: [scriptPath] };
}

export function sanitizeDroppedFileName(rawName: string): string {
  const cleanBase = basename(rawName).replace(/[^A-Za-z0-9._-]/g, '_');
  if (!cleanBase || cleanBase === '.' || cleanBase === '..') {
    return `mcp-script-${Date.now().toString(36)}.js`;
  }
  return cleanBase;
}

const MAX_ZIP_ENTRIES = 250;
const MAX_ZIP_UNCOMPRESSED_BYTES = 20 * 1024 * 1024;

function sanitizeZipRelativePath(rawPath: string): string | null {
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!normalized || normalized.endsWith('/')) return null;
  if (normalized.includes('\0') || /^[A-Za-z]:/.test(normalized)) return null;
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '..' || p === '.')) return null;
  const joined = parts.join('/');
  if (/^(?:node_modules|\.git|__MACOSX)\//i.test(joined) || /\/node_modules\//i.test(joined)) {
    return null;
  }
  return joined;
}

export function extractZipEntries(zipBuffer: Buffer): Array<{ relPath: string; data: Buffer }> {
  if (zipBuffer.length < 22) {
    throw new Error('Uploaded .zip archive is too small or corrupted.');
  }

  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= minOffset; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid .zip archive: End-of-Central-Directory header not found.');
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  const rawEntries: Array<{ rawPath: string; data: Buffer }> = [];
  let cursor = cdOffset;
  let totalBytes = 0;

  for (let i = 0; i < totalEntries && cursor + 46 <= zipBuffer.length; i += 1) {
    if (rawEntries.length >= MAX_ZIP_ENTRIES) {
      throw new Error(`ZIP archive exceeds ${MAX_ZIP_ENTRIES} extractable files.`);
    }
    const sig = zipBuffer.readUInt32LE(cursor);
    if (sig !== 0x02014b50) break;

    const method = zipBuffer.readUInt16LE(cursor + 10);
    const compSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompSize = zipBuffer.readUInt32LE(cursor + 24);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const localOffset = zipBuffer.readUInt32LE(cursor + 42);
    const rawName = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    const cleanPath = sanitizeZipRelativePath(rawName);
    if (!cleanPath) continue;

    if (localOffset + 30 > zipBuffer.length || zipBuffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local entry header for ${cleanPath}.`);
    }
    const lfNameLen = zipBuffer.readUInt16LE(localOffset + 26);
    const lfExtraLen = zipBuffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lfNameLen + lfExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBuffer.length) {
      throw new Error(`Truncated ZIP entry for ${cleanPath}.`);
    }

    const compressed = zipBuffer.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(compressed);
    } else if (method === 8) {
      data = inflateRawSync(compressed);
    } else {
      throw new Error(`Unsupported ZIP compression method (${method}) for ${cleanPath}.`);
    }

    totalBytes += Math.max(data.length, uncompSize);
    if (totalBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new Error('Extracted ZIP archive exceeds 20 MB uncompressed size limit.');
    }
    rawEntries.push({ rawPath: cleanPath, data });
  }

  if (rawEntries.length === 0) {
    throw new Error('The uploaded .zip archive contained no usable files.');
  }

  return stripCommonRootFolder(rawEntries);
}

/**
 * Strips a single shared top-level wrapper folder
 * (e.g. enterprise-project-mcp/src/index.js -> src/index.js, or npm-pack "package/...").
 */
function stripCommonRootFolder(
  rawEntries: Array<{ rawPath: string; data: Buffer }>,
): Array<{ relPath: string; data: Buffer }> {
  let entries = rawEntries.map((e) => ({ relPath: e.rawPath, data: e.data }));
  // Repeat for nested wrappers, e.g. "gateway_mcp/gateway/app/server.py" -> "app/server.py".
  for (let depth = 0; depth < 4; depth += 1) {
    const firstSegments = new Set(
      entries.map((e) => (e.relPath.includes('/') ? e.relPath.split('/')[0]! : '')),
    );
    if (firstSegments.size !== 1 || firstSegments.has('')) break;
    const prefix = `${Array.from(firstSegments)[0]!}/`;
    entries = entries.map((e) => ({ relPath: e.relPath.slice(prefix.length), data: e.data }));
  }
  return entries;
}

function readTarString(block: Buffer, start: number, length: number): string {
  const slice = block.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul >= 0 ? nul : slice.length).toString('utf8');
}

function readTarSize(header: Buffer): number {
  const field = header.subarray(124, 136);
  // GNU base-256 encoding for very large files: we never accept files that big.
  if ((field[0]! & 0x80) !== 0) {
    throw new Error('TAR archive contains a file that is too large to import.');
  }
  const octal = readTarString(header, 124, 12).trim();
  const size = octal ? Number.parseInt(octal, 8) : 0;
  if (!Number.isFinite(size) || size < 0) {
    throw new Error('Invalid TAR archive: unreadable file size.');
  }
  return size;
}

function parsePaxPath(data: Buffer): string | null {
  // PAX records: "<len> <key>=<value>\n"
  for (const line of data.toString('utf8').split('\n')) {
    const m = line.match(/^\d+ path=(.*)$/);
    if (m) return m[1]!;
  }
  return null;
}

/**
 * Pure-Node TAR (ustar / GNU / PAX) reader. Only regular files are extracted; directories,
 * links and device entries are skipped. Paths go through the same traversal-safe
 * sanitizer as ZIP entries, with the same entry-count and size limits.
 */
export function extractTarEntries(tarBuffer: Buffer): Array<{ relPath: string; data: Buffer }> {
  if (tarBuffer.length < 512) {
    throw new Error('Uploaded .tar archive is too small or corrupted.');
  }
  const rawEntries: Array<{ rawPath: string; data: Buffer }> = [];
  let offset = 0;
  let totalBytes = 0;
  let pendingLongName: string | null = null;
  let pendingPaxPath: string | null = null;

  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break; // end-of-archive marker

    const size = readTarSize(header);
    const typeFlag = String.fromCharCode(header[156] ?? 0);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tarBuffer.length) {
      throw new Error('Truncated TAR archive: a file extends past the end of the upload.');
    }
    const data = tarBuffer.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / 512) * 512;

    if (typeFlag === 'L') {
      pendingLongName = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (typeFlag === 'x') {
      pendingPaxPath = parsePaxPath(data);
      continue;
    }
    if (typeFlag === 'g') continue; // global PAX header

    const ustarPrefix =
      readTarString(header, 257, 6) === 'ustar' ? readTarString(header, 345, 155) : '';
    const headerName = readTarString(header, 0, 100);
    const rawName =
      pendingPaxPath ?? pendingLongName ?? (ustarPrefix ? `${ustarPrefix}/${headerName}` : headerName);
    pendingLongName = null;
    pendingPaxPath = null;

    // '0' or NUL = regular file; '7' = contiguous file. Everything else is skipped.
    if (typeFlag !== '0' && typeFlag !== '\0' && typeFlag !== '7') continue;

    const cleanPath = sanitizeZipRelativePath(rawName);
    if (!cleanPath) continue;
    if (rawEntries.length >= MAX_ZIP_ENTRIES) {
      throw new Error(`TAR archive exceeds ${MAX_ZIP_ENTRIES} extractable files.`);
    }
    totalBytes += data.length;
    if (totalBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new Error('Extracted TAR archive exceeds 20 MB uncompressed size limit.');
    }
    rawEntries.push({ rawPath: cleanPath, data: Buffer.from(data) });
  }

  if (rawEntries.length === 0) {
    throw new Error('The uploaded .tar archive contained no usable files.');
  }
  return stripCommonRootFolder(rawEntries);
}

/** File names accepted as MCP package archives. */
export function isMcpArchiveFileName(fileName: string): boolean {
  return /\.(?:zip|tar|tgz|tar\.gz)$/i.test(fileName);
}

/**
 * Extracts a dropped MCP package. Detects the real format from the bytes (not only the file
 * name): ZIP ("PK"), gzip-compressed TAR (.tar.gz / .tgz) or plain TAR ("ustar").
 */
export function extractArchiveEntries(
  buffer: Buffer,
  fileName: string,
): Array<{ relPath: string; data: Buffer }> {
  const isGzip = buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
  if (isGzip) {
    let unpacked: Buffer;
    try {
      unpacked = gunzipSync(buffer, { maxOutputLength: MAX_ZIP_UNCOMPRESSED_BYTES + 1024 * 1024 });
    } catch {
      throw new Error(
        `"${fileName}" could not be decompressed. It is corrupted or larger than the 20 MB limit when unpacked.`,
      );
    }
    return extractTarEntries(unpacked);
  }
  const isZip = buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50;
  if (isZip) return extractZipEntries(buffer);
  const isTar = buffer.length >= 262 && buffer.subarray(257, 262).toString('latin1') === 'ustar';
  if (isTar || /\.tar$/i.test(fileName)) return extractTarEntries(buffer);
  if (/\.zip$/i.test(fileName)) return extractZipEntries(buffer);
  throw new Error(`"${fileName}" is not a readable .zip, .tar, .tar.gz or .tgz archive.`);
}

function isNoiseUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return (
    lower.includes('schemas.microsoft.com') ||
    lower.includes('www.w3.org') ||
    lower.includes('www.sap.com/protocols') ||
    lower.includes('example.com') ||
    lower.includes('cfapps.') ||
    lower.includes('localhost:8080/health') ||
    lower.includes('github.com')
  );
}

const RUNTIME_ENV_IGNORE = new Set([
  'PORT',
  'NODE_ENV',
  'PATH',
  'HOME',
  'USERPROFILE',
  'VCAP_SERVICES',
  'VCAP_APPLICATION',
  'MCP_TRANSPORT',
]);

function extractParamsFromSchema(schemaObj: Record<string, unknown> | undefined): string[] | undefined {
  if (!schemaObj || typeof schemaObj !== 'object') return undefined;
  const req = new Set(Array.isArray(schemaObj.required) ? schemaObj.required.map((x) => String(x)) : []);
  const out: string[] = [];
  if (schemaObj.properties && typeof schemaObj.properties === 'object') {
    for (const k of Object.keys(schemaObj.properties as Record<string, unknown>)) {
      out.push(req.has(k) ? `${k}*` : k);
    }
  }
  return out.length > 0 ? out.slice(0, 8) : undefined;
}

export function inspectExtractedProject(
  textFiles: Array<{ relPath: string; content: string }>,
): {
  suggestedEnvKeys: string[];
  insideApis: DiscoveredInsideApi[];
  catalogApis: McpCatalogApiSummary[];
} {
  const envKeys = new Set<string>();
  const insideApis: DiscoveredInsideApi[] = [];
  const catalogApis: McpCatalogApiSummary[] = [];
  const seenApiSignatures = new Set<string>();

  let detectedServiceBaseHint = '';
  let hasBasicCreds = false;
  const odataEntitySets = new Set<string>();

  for (const f of textFiles) {
    const lowerPath = f.relPath.toLowerCase();
    const isTestFile = lowerPath.startsWith('test/') || lowerPath.includes('/test/');

    // Parse .env.example / credentials examples
    if (lowerPath.endsWith('.env.example') || lowerPath.endsWith('.env.sample')) {
      for (const k of Object.keys(parseDotEnvText(f.content))) {
        envKeys.add(k);
      }
    }

    if (lowerPath.endsWith('.json') && lowerPath.includes('credential')) {
      try {
        const parsed = JSON.parse(f.content) as Record<string, unknown>;
        if (typeof parsed.url === 'string' && parsed.url.startsWith('http')) {
          detectedServiceBaseHint = parsed.url.trim().replace(/\/+$/, '');
          if (detectedServiceBaseHint.includes('/sap/opu/odata')) {
            envKeys.add('SAP_SERVICE_URL');
          }
        }
        if ('user' in parsed) {
          hasBasicCreds = true;
          envKeys.add('SAP_USER');
        }
        if ('password' in parsed) {
          hasBasicCreds = true;
          envKeys.add('SAP_PASSWORD');
        }
      } catch {
        // Ignore malformed example json
      }
    }

    // Scan env vars referenced in non-test source files
    // Only REQUIRED settings are suggested: a variable read with a default in code
    // (os.getenv("X", "off"), os.environ.get("X", 1), process.env.X ?? "y") is optional and
    // must not be presented to the user as something they have to fill in.
    if (!isTestFile && /\.(?:js|mjs|cjs|ts|tsx|py)$/i.test(lowerPath)) {
      const envMatches = f.content.matchAll(
        /process\.env\.([A-Z][A-Z0-9_]{2,})(\s*(?:\?\?|\|\|))?|os\.(?:environ\.get|getenv)\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]\s*(,)?|os\.environ\[\s*['"]([A-Z][A-Z0-9_]{2,})['"]\s*\]/g,
      );
      for (const m of envMatches) {
        const k = m[1] || m[3] || m[5];
        const hasDefault = Boolean(m[2] || m[4]);
        if (k && !hasDefault && !RUNTIME_ENV_IGNORE.has(k)) {
          envKeys.add(k);
        }
      }
    }

    // Parse Enterprise API Gateway specs/catalog.json directly into compact catalogApis
    if (!isTestFile && (lowerPath === 'catalog.json' || lowerPath.endsWith('/catalog.json'))) {
      try {
        const parsedCatalog = JSON.parse(f.content) as unknown;
        if (Array.isArray(parsedCatalog)) {
          for (const rawItem of parsedCatalog) {
            if (!rawItem || typeof rawItem !== 'object') continue;
            const entry = rawItem as Record<string, unknown>;
            const apiId = typeof entry.api_id === 'string' ? entry.api_id.trim() : '';
            const method = typeof entry.method === 'string' ? entry.method.trim().toUpperCase() : '';
            const path = typeof entry.path === 'string' ? entry.path.trim() : '';
            if (!apiId || !method) continue;
            const domain = String(entry.domain ?? 'general').trim() || 'general';
            const rawAccess = String(entry.access ?? '').toLowerCase();
            const access =
              rawAccess === 'write' || ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
                ? 'read/write'
                : 'read';
            const summaryText = String(entry.summary ?? '')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 140);
            const odataVersion =
              /\/odata4\//i.test(path) || /OData\s*V?4/i.test(summaryText)
                ? 'OData V4'
                : /\/odata\//i.test(path) || /OData\s*V?2/i.test(summaryText)
                  ? 'OData V2'
                  : undefined;
            const params = extractParamsFromSchema(
              entry.parameters && typeof entry.parameters === 'object'
                ? (entry.parameters as Record<string, unknown>)
                : undefined,
            );
            if (!catalogApis.some((c) => c.api_id === apiId)) {
              catalogApis.push({
                api_id: apiId,
                domain,
                access,
                ...(odataVersion ? { odataVersion } : {}),
                summary: summaryText,
                ...(params ? { params } : {}),
              });
            }
          }
        }
      } catch {
        // Ignore malformed catalog.json
      }
    }

    // Detect OData V2/V4 service URLs & entity sets
    const odataUrlMatch = f.content.match(/https?:\/\/[A-Za-z0-9._:-]+\/sap\/opu\/odata\/sap\/[A-Za-z0-9_;=-]+/i);
    if (odataUrlMatch && !detectedServiceBaseHint) {
      detectedServiceBaseHint = odataUrlMatch[0].replace(/\/+$/, '');
    }

    for (const m of f.content.matchAll(/EntitySet\s+Name="([A-Za-z0-9_]+)"|(?:PROJECT_SET|ENTITY_SET)\s*=\s*["']([A-Za-z0-9_]+)["']|\/(A_[A-Za-z0-9_]+)/g)) {
      const entity = m[1] || m[2] || m[3];
      if (entity && !entity.startsWith('A_Example')) {
        odataEntitySets.add(entity);
      }
    }

    // Detect OpenAPI / Swagger specs
    if (lowerPath.endsWith('.json') && /openapi|swagger/i.test(f.content.slice(0, 1200))) {
      try {
        const spec = JSON.parse(f.content) as {
          servers?: Array<{ url?: string }>;
          paths?: Record<string, Record<string, { summary?: string; description?: string }>>;
        };
        const base = spec.servers?.[0]?.url?.replace(/\/+$/, '') || '{{API_BASE_URL}}';
        if (spec.paths && typeof spec.paths === 'object') {
          for (const [p, ops] of Object.entries(spec.paths)) {
            for (const [methodKey, op] of Object.entries(ops ?? {})) {
              const upper = methodKey.toUpperCase();
              if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(upper)) continue;
              const sig = `${upper}:${p}`;
              if (seenApiSignatures.has(sig)) continue;
              seenApiSignatures.add(sig);
              const apiSlug = sanitizeToolIdentifier(`${upper}_${p}`);
              insideApis.push({
                id: `inside-${apiSlug}`,
                name: op.summary || `${upper} ${p}`,
                toolName: apiSlug,
                description: op.description || op.summary || `Call ${upper} ${p}`,
                method: upper as DiscoveredInsideApi['method'],
                baseUrl: base,
                path: p.startsWith('/') ? p : `/${p}`,
                headers: [],
                queryParams: [],
                syncEnabled: upper === 'GET',
                syncEntityType: p.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'record',
                requiredEnvKeys: Array.from(envKeys),
              });
            }
          }
        }
      } catch {
        // Ignore invalid json
      }
    }

    // Detect explicit REST base URLs in source files if no OData or OpenAPI found
    if (!isTestFile && /\.(?:js|mjs|cjs|ts|tsx|py)$/i.test(lowerPath)) {
      for (const uMatch of f.content.matchAll(/https:\/\/[A-Za-z0-9.-]+\/[^\s"'`)<>]+/g)) {
        const urlStr = uMatch[0].replace(/[),.;'"]+$/, '');
        if (isNoiseUrl(urlStr) || urlStr.includes('/sap/opu/odata')) continue;
        try {
          const parsedUrl = new URL(urlStr);
          const origin = `${parsedUrl.protocol}//${parsedUrl.host}`;
          const p = parsedUrl.pathname || '/';
          const sig = `GET:${origin}${p}`;
          if (!seenApiSignatures.has(sig) && p !== '/') {
            seenApiSignatures.add(sig);
            const slug = sanitizeToolIdentifier(parsedUrl.pathname);
            insideApis.push({
              id: `inside-${slug}`,
              name: `${parsedUrl.host}${p}`,
              toolName: slug,
              description: `Direct REST endpoint discovered at ${urlStr}`,
              method: 'GET',
              baseUrl: origin,
              path: p,
              headers: [],
              queryParams: [],
              syncEnabled: false,
              syncEntityType: 'record',
              requiredEnvKeys: Array.from(envKeys),
            });
          }
        } catch {
          // Ignore invalid URL fragments
        }
      }
    }
  }

  // Build Enterprise / OData Inside Data APIs cleanly when an OData service is detected
  // (Skip duplicate standalone OData stubs when a Gateway catalog.json already defines the APIs.)
  const isSapOdata =
    catalogApis.length === 0 &&
    (envKeys.has('SAP_SERVICE_URL') ||
      odataEntitySets.size > 0 ||
      detectedServiceBaseHint.includes('/sap/opu/odata'));

  if (isSapOdata) {
    const basePlaceholder = envKeys.has('SAP_SERVICE_URL')
      ? '{{SAP_SERVICE_URL}}'
      : detectedServiceBaseHint || '{{SAP_SERVICE_URL}}';
    const authHeaders =
      hasBasicCreds || (envKeys.has('SAP_USER') && envKeys.has('SAP_PASSWORD'))
        ? [
            { key: 'Accept', value: 'application/json' },
            { key: 'Authorization', value: 'Basic {{SAP_BASIC_AUTH}}' },
          ]
        : [{ key: 'Accept', value: 'application/json' }];
    const reqEnv = Array.from(
      new Set(['SAP_SERVICE_URL', 'SAP_USER', 'SAP_PASSWORD', ...envKeys]),
    );

    const entityList =
      odataEntitySets.size > 0
        ? Array.from(odataEntitySets)
        : ['A_EnterpriseProject', 'A_EnterpriseProjectElement'];

    for (const entity of entityList.slice(0, 6)) {
      const readSig = `GET:/${entity}`;
      if (!seenApiSignatures.has(readSig)) {
        seenApiSignatures.add(readSig);
        insideApis.push({
          id: `inside-${sanitizeToolIdentifier(`get_${entity}`)}`,
          name: `SAP ${entity} (Query)`,
          toolName: sanitizeToolIdentifier(`query_${entity}`),
          description: `Read ${entity} records from SAP OData V2 ($top, $filter, $select supported).`,
          method: 'GET',
          baseUrl: basePlaceholder,
          path: `/${entity}`,
          headers: authHeaders,
          queryParams: [
            { key: '$format', value: 'json' },
            { key: '$top', value: '{{$top}}' },
            { key: '$filter', value: '{{$filter}}' },
          ],
          paginationConfig: {
            limitParam: '$top',
            fieldsParam: '$select',
            cursorParam: '$skip',
            defaultLimit: 25,
            maxLimit: 100,
          },
          syncEnabled: true,
          syncEntityType: entity.replace(/^A_/, '').toLowerCase(),
          requiredEnvKeys: reqEnv,
        });
      }
    }

    if (!seenApiSignatures.has('GET:/$metadata')) {
      seenApiSignatures.add('GET:/$metadata');
      insideApis.push({
        id: 'inside-sap_odata_metadata',
        name: 'SAP OData $metadata',
        toolName: 'sap_odata_metadata',
        description: 'Fetch live SAP OData EDMX schema metadata.',
        method: 'GET',
        baseUrl: basePlaceholder,
        path: '/$metadata',
        headers: authHeaders.filter((h) => h.key !== 'Accept'),
        queryParams: [],
        syncEnabled: false,
        syncEntityType: 'metadata',
        requiredEnvKeys: reqEnv,
      });
    }
  }

  return {
    suggestedEnvKeys: Array.from(envKeys),
    insideApis: insideApis.slice(0, 12),
    catalogApis,
  };
}

function resolveCommandForSpawn(cmd: string, args: string[]): { command: string; args: string[] } {
  if (cmd === 'node' || cmd === 'node.exe') {
    return { command: process.execPath, args };
  }
  if (process.platform === 'win32' && (cmd === 'npx' || cmd === 'npx.cmd' || cmd === 'npm' || cmd === 'npm.cmd')) {
    return { command: 'cmd.exe', args: ['/c', cmd.replace(/\.cmd$/i, ''), ...args] };
  }
  return { command: cmd, args };
}

/** npm dependencies declared in package.json that cannot be resolved yet. */
function missingNodeDependencies(serverDir: string): string[] {
  const pkgPath = join(serverDir, 'package.json');
  if (!existsSync(pkgPath)) return [];
  let pkg: { dependencies?: Record<string, string> };
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { dependencies?: Record<string, string> };
  } catch {
    return [];
  }
  const deps = Object.keys(pkg.dependencies ?? {});
  if (deps.length === 0) return [];
  const localReq = createRequire(pkgPath);
  return deps.filter((dep) => {
    if (existsSync(join(serverDir, 'node_modules', dep))) return false;
    try {
      localReq.resolve(dep);
      return false;
    } catch {
      return true;
    }
  });
}

interface CommandResult {
  code: number | null;
  output: string;
  timedOut: boolean;
  spawnError?: string;
}

/**
 * Runs a command WITHOUT blocking the Node event loop (unlike spawnSync), so the workspace
 * stays responsive while packages install. Keeps the last 4 KB of output and reports the
 * latest output line for live progress.
 */
function runCommandAsync(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  onOutput?: (line: string) => void,
): Promise<CommandResult> {
  return new Promise((resolveResult) => {
    let output = '';
    let timedOut = false;
    let settled = false;
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      resolveResult(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { cwd, windowsHide: true });
    } catch (err) {
      finish({ code: null, output: '', timedOut: false, spawnError: err instanceof Error ? err.message : String(err) });
      return;
    }
    const append = (chunk: Buffer | string) => {
      const text = chunk.toString();
      output = (output + text).slice(-4000);
      const last = text.trim().split(/\r?\n/).pop()?.trim();
      if (last && onOutput) onOutput(last.slice(0, 160));
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      finish({ code: null, output, timedOut, spawnError: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish({ code, output, timedOut });
    });
  });
}

function describeCommandFailure(result: CommandResult, what: string): string {
  if (result.spawnError) return `${what} could not start: ${result.spawnError}`;
  if (result.timedOut) return `${what} took too long and was stopped.`;
  const tail = result.output.trim().split(/\r?\n/).slice(-4).join(' ').slice(-400);
  return `${what} failed${tail ? `: ${tail}` : '.'}`;
}

/** npm install for a Node MCP package (non-blocking). Throws a readable error on failure. */
async function installNodeDependencies(serverDir: string, onProgress: (line: string) => void): Promise<string> {
  const missing = missingNodeDependencies(serverDir);
  if (missing.length === 0) return 'npm packages already installed';
  const spec = resolveCommandForSpawn('npm', ['install', '--omit=dev', '--no-audit', '--no-fund']);
  const result = await runCommandAsync(spec.command, spec.args, serverDir, 300_000, onProgress);
  if (result.code !== 0) throw new Error(describeCommandFailure(result, 'npm install'));
  return `Installed npm packages (${missing.join(', ')})`;
}

const PYTHON_LAUNCHER_FILE = '_workspace_stdio_launcher.py';

function venvPythonPath(serverDir: string): string {
  return process.platform === 'win32'
    ? join(serverDir, '.venv', 'Scripts', 'python.exe')
    : join(serverDir, '.venv', 'bin', 'python');
}

/** site-packages folders of a server's own `.venv` (Windows and POSIX layouts). */
function venvSitePackages(serverDir: string): string[] {
  const out: string[] = [];
  const winSp = join(serverDir, '.venv', 'Lib', 'site-packages');
  if (existsSync(winSp)) out.push(winSp);
  const libDir = join(serverDir, '.venv', 'lib');
  if (existsSync(libDir)) {
    for (const name of readdirSync(libDir)) {
      const sp = join(libDir, name, 'site-packages');
      if (/^python\d/i.test(name) && existsSync(sp)) out.push(sp);
    }
  }
  return out;
}

function pythonRequirementsHash(serverDir: string): string | null {
  const reqPath = join(serverDir, 'requirements.txt');
  if (!existsSync(reqPath)) return null;
  return createHash('sha256').update(readFileSync(reqPath)).digest('hex').slice(0, 16);
}

const PYTHON_DEPS_MARKER = ['.venv', '.workspace-requirements'] as const;

/** True when requirements.txt exists and has not been installed into the server's .venv yet. */
function pythonDependenciesPending(serverDir: string): boolean {
  const hash = pythonRequirementsHash(serverDir);
  if (!hash) return false;
  const marker = join(serverDir, ...PYTHON_DEPS_MARKER);
  return !(existsSync(marker) && readFileSync(marker, 'utf8').trim() === hash);
}

/**
 * Installs requirements.txt into the server's own `.venv` (never the user's global Python),
 * without blocking the event loop. Throws a readable error on failure.
 */
async function installPythonDependencies(
  serverDir: string,
  pythonCommand: string,
  onProgress: (line: string) => void,
): Promise<string> {
  const hash = pythonRequirementsHash(serverDir);
  if (!hash) return 'No requirements.txt';
  if (!existsSync(venvPythonPath(serverDir))) {
    onProgress('Creating a private Python environment (.venv)…');
    const venv = await runCommandAsync(pythonCommand, ['-m', 'venv', '.venv'], serverDir, 180_000, onProgress);
    if (venv.code !== 0) {
      throw new Error(
        `${describeCommandFailure(venv, `Creating a Python environment with "${pythonCommand}"`)} Is Python installed and on PATH?`,
      );
    }
  }
  onProgress('Installing Python packages from requirements.txt…');
  const pip = await runCommandAsync(
    venvPythonPath(serverDir),
    ['-m', 'pip', 'install', '--disable-pip-version-check', '--progress-bar', 'off', '-r', 'requirements.txt'],
    serverDir,
    900_000,
    onProgress,
  );
  if (pip.code !== 0) {
    throw new Error(`${describeCommandFailure(pip, 'pip install')} Check the Python version this package needs.`);
  }
  writeFileSync(join(serverDir, ...PYTHON_DEPS_MARKER), hash);
  return 'Installed Python packages into the server\'s own .venv';
}

function dependenciesPending(serverDir: string, kind: 'node' | 'python'): boolean {
  return kind === 'python' ? pythonDependenciesPending(serverDir) : missingNodeDependencies(serverDir).length > 0;
}

/**
 * Generates a tiny stdio launcher for a FastMCP server. Many FastMCP projects start HTTP in
 * their own entrypoint (mcp.run(transport="http")) and log to stdout, which would corrupt
 * stdio JSON-RPC. The launcher imports the server object and runs it over stdio, sends
 * logging to stderr, and puts the server's own .venv packages first on sys.path.
 */
function buildFastMcpStdioLauncher(moduleName: string, instanceName: string): string {
  return [
    '"""Generated by Integration Assistance: runs this FastMCP server over stdio.',
    'The project files are untouched; re-importing the package recreates this file."""',
    'import glob',
    'import importlib',
    'import logging',
    'import os',
    'import site',
    'import sys',
    '',
    'ROOT = os.path.dirname(os.path.abspath(__file__))',
    'os.chdir(ROOT)',
    'sys.path.insert(0, ROOT)',
    'for sp in glob.glob(os.path.join(ROOT, ".venv", "Lib", "site-packages")) + glob.glob(',
    '    os.path.join(ROOT, ".venv", "lib", "python*", "site-packages")',
    '):',
    '    sys.path.insert(0, sp)',
    '    site.addsitedir(sp)',
    '',
    '# stdout carries MCP JSON-RPC messages: route all logging to stderr. This also turns a',
    '# later logging.basicConfig(stream=sys.stdout) inside the project into a no-op.',
    'logging.basicConfig(stream=sys.stderr, level=logging.INFO)',
    '',
    `server = getattr(importlib.import_module(${JSON.stringify(moduleName)}), ${JSON.stringify(instanceName)})`,
    'server.run(transport="stdio")',
    '',
  ].join('\n');
}

/**
 * Picks the Python file that actually defines the MCP server (not a helper that merely
 * mentions "FastMCP" in a comment) and how to start it.
 */
function detectPythonMcpEntry(
  files: Array<{ relPath: string; content: string }>,
  allPaths: string[],
): { relPath: string; moduleName: string | null; fastMcpInstance: string | null } | null {
  const candidates = files
    .filter((f) => /\.py$/i.test(f.relPath))
    .filter((f) => !/(^|\/)(tests?|scripts|\.venv|venv|site-packages)\//i.test(f.relPath))
    .filter((f) => !/(^|\/)test_[^/]*\.py$|_test\.py$/i.test(f.relPath))
    .map((f) => {
      const instance = f.content.match(/^([A-Za-z_]\w*)\s*(?::[^=\n]+)?=\s*FastMCP\(/m)?.[1] ?? null;
      const lowLevelServer = /^from mcp\.server(?:\.lowlevel)? import [^\n]*\bServer\b|^\w+\s*=\s*Server\(/m.test(f.content);
      const hasMain = /if\s+__name__\s*==\s*['"]__main__['"]/.test(f.content);
      const base = f.relPath.split('/').pop()!.toLowerCase();
      let score = 0;
      if (instance) score += 10;
      if (lowLevelServer) score += 6;
      if (hasMain) score += 3;
      if (base === 'server.py') score += 3;
      if (base === 'main.py' || base === '__main__.py') score += 2;
      return { f, instance, score, isServer: Boolean(instance) || lowLevelServer };
    })
    .filter((c) => c.isServer)
    .sort((a, b) => b.score - a.score || a.f.relPath.length - b.f.relPath.length);

  const best = candidates[0];
  if (!best) return null;
  const parts = best.f.relPath.replace(/\.py$/i, '').split('/');
  if (parts[parts.length - 1] === '__init__') parts.pop();
  const validModule = parts.length > 0 && parts.every((p) => /^[A-Za-z_]\w*$/.test(p));
  // Module mode is required for packages using relative imports ("from .config import ...").
  const inPackage =
    parts.length > 1 && allPaths.includes(`${parts.slice(0, -1).join('/')}/__init__.py`);
  return {
    relPath: best.f.relPath,
    moduleName: validModule && (inPackage || parts.length === 1 || best.instance) ? parts.join('.') : null,
    fastMcpInstance: best.instance,
  };
}

export class McpToolAdapter implements LiveToolAdapter {
  readonly spec: ToolInvocationSpec;

  constructor(
    private readonly server: McpServerRecord,
    private readonly tool: McpToolRecord,
    private readonly manager: McpManager,
    caller: CallerContext,
  ) {
    this.spec = {
      tool_name: sanitizeToolIdentifier(tool.name),
      source: 'mcp',
      access_mode: tool.accessMode,
      input_schema: normalizeJsonSchema(tool.inputSchema),
      pagination: { limit: 25 },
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
          source: `mcp:${this.server.name}`,
          fetched_at: new Date().toISOString(),
          truncated: false,
          record_count: 0,
          latency_ms: Date.now() - started,
        },
      };
    }

    try {
      const rawOut = unwrapMcpCallToolResult(
        await this.manager.callServerTool(
          ctx.tenantId,
          this.server.id,
          this.tool.name,
          validation.sanitized,
        ),
      );
      const limit = Number(validation.sanitized.limit ?? 25);
      const fields = Array.isArray(validation.sanitized.fields)
        ? validation.sanitized.fields.map((f) => String(f))
        : typeof validation.sanitized.fields === 'string'
          ? validation.sanitized.fields.split(',').map((f) => f.trim()).filter(Boolean)
          : undefined;
      const { shaped, truncated, recordCount } = shapeResponsePayload(rawOut, {
        limit: Number.isFinite(limit) && limit > 0 ? Math.min(100, limit) : 25,
        fields,
      });

      return {
        status: 'ok',
        summary: `MCP ${this.server.name} OK · ${recordCount} item(s)`,
        payload: shaped,
        metadata: {
          source: `mcp:${this.server.name}`,
          fetched_at: new Date().toISOString(),
          truncated,
          record_count: recordCount,
          latency_ms: Date.now() - started,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'MCP execution error';
      return {
        status: 'error',
        summary: msg,
        payload: { error: msg },
        metadata: {
          source: `mcp:${this.server.name}`,
          fetched_at: new Date().toISOString(),
          truncated: false,
          record_count: 0,
          latency_ms: Date.now() - started,
        },
      };
    }
  }
}

/**
 * How long an unused MCP client (and its stdio child process) is kept alive. A cold Python/FastMCP
 * stdio server takes ~7-12 s to start, so a short TTL made the first tool call after a pause slow.
 * Default 30 min; MCP_IDLE_TTL_MS=0 keeps clients for the life of the server.
 */
const MCP_IDLE_TTL_MS = (() => {
  const n = Number(process.env.MCP_IDLE_TTL_MS);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 30 * 60_000;
})();

export class McpManager {
  private readonly activeClients = new Map<
    string,
    { client: Client; tenantId: string; idleTimer?: ReturnType<typeof setTimeout> }
  >();
  private readonly inFlightConnects = new Map<string, Promise<Client>>();
  /** Background package-install + first-connect jobs, keyed by `${tenantId}::${serverId}`. */
  private readonly setupJobs = new Map<string, McpSetupStatus>();
  /** 30-minute in-memory cache of prefetched gateway domain/API catalogs. */
  private readonly gatewayCatalogCache = new Map<
    string,
    { apis: McpCatalogApiSummary[]; expiresAt: number }
  >();
  private static readonly CATALOG_CACHE_TTL_MS = 30 * 60 * 1000;

  constructor(
    private readonly vault: SecurityVault,
    private readonly db: WorkspaceDb,
  ) {
    this.db.registerCloseHook(() => {
      void this.closeAllClients();
    });
  }

  private evictPooledClient(poolKey: string): void {
    const entry = this.activeClients.get(poolKey);
    if (!entry) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    this.activeClients.delete(poolKey);
    void entry.client.close().catch(() => {});
  }

  private touchPooledClient(poolKey: string): void {
    const entry = this.activeClients.get(poolKey);
    if (!entry) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
    if (MCP_IDLE_TTL_MS === 0) return;
    entry.idleTimer = setTimeout(() => {
      this.evictPooledClient(poolKey);
    }, MCP_IDLE_TTL_MS);
    entry.idleTimer.unref?.();
  }

  async closeAllClients(): Promise<void> {
    const entries = Array.from(this.activeClients.entries());
    this.activeClients.clear();
    this.inFlightConnects.clear();
    await Promise.all(
      entries.map(async ([, entry]) => {
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        await entry.client.close().catch(() => {});
      }),
    );
  }

  private rowToRecord(row: DbMcpServerRow): McpServerRecord {
    const parseJson = <T>(raw: string, fallback: T): T => {
      try {
        return JSON.parse(raw) as T;
      } catch {
        return fallback;
      }
    };
    const tools = parseJson<Array<Partial<McpToolRecord>>>(row.tools_json, []).map((t) => ({
      name: String(t.name ?? 'tool'),
      description: String(t.description ?? ''),
      inputSchema: normalizeJsonSchema(t.inputSchema),
      accessMode:
        t.accessMode === 'write' || t.accessMode === 'read-only'
          ? t.accessMode
          : inferToolAccessMode(String(t.name ?? ''), String(t.description ?? '')),
      enabled: t.enabled !== false,
    }));

    return {
      id: row.server_id,
      tenantId: row.tenant_id,
      name: row.name,
      transport: row.transport,
      target: row.target,
      command: row.command ?? undefined,
      args: parseJson(row.args_json, []),
      headers: parseJson(row.headers_json, {}),
      scriptDir: row.script_dir ?? undefined,
      scriptFile: row.script_file ?? undefined,
      runtime: row.runtime ?? undefined,
      envFileName: row.secret_ref ?? undefined,
      envKeys: parseJson(row.env_keys_json, []),
      suggestedEnvKeys: parseJson(row.suggested_env_json ?? '[]', []),
      insideApis: parseJson<DiscoveredInsideApi[]>(row.inside_apis_json ?? '[]', []),
      catalogApis: parseJson<McpCatalogApiSummary[]>(row.catalog_apis_json ?? '[]', []),
      aclScopes: parseJson(row.acl_scopes_json, ['member', 'admin']),
      running: this.activeClients.has(`${row.tenant_id}::${row.server_id}`) || Boolean(row.running),
      connected: Boolean(row.connected),
      enabled: Boolean(row.enabled),
      tools,
      resources: parseJson(row.resources_json, []),
      prompts: parseJson(row.prompts_json, []),
      lastTestedAt: row.last_tested_at ?? undefined,
      lastError: row.last_error ?? undefined,
      ...(this.setupJobs.has(`${row.tenant_id}::${row.server_id}`)
        ? { setupStatus: { ...this.setupJobs.get(`${row.tenant_id}::${row.server_id}`)! } }
        : {}),
    };
  }

  /**
   * Starts (or reuses) a background job that installs a server's packages and then connects
   * it once, so the UI can show live progress instead of the whole app freezing.
   */
  private startDependencySetup(
    tenantId: string,
    serverId: string,
    serverName: string,
    serverDir: string,
    kind: 'node' | 'python',
  ): void {
    const key = `${tenantId}::${serverId}`;
    const current = this.setupJobs.get(key);
    if (current && (current.state === 'installing' || current.state === 'connecting')) return;

    const status: McpSetupStatus = {
      state: 'installing',
      message: kind === 'python' ? 'Preparing to install Python packages…' : 'Preparing to install npm packages…',
      startedAt: new Date().toISOString(),
    };
    this.setupJobs.set(key, status);
    const onProgress = (line: string) => {
      status.message = line;
    };

    void (async () => {
      try {
        const note =
          kind === 'python'
            ? await installPythonDependencies(serverDir, 'python', onProgress)
            : await installNodeDependencies(serverDir, onProgress);
        status.state = 'connecting';
        status.message = `${note}. Connecting to ${serverName}…`;
      } catch (err) {
        status.state = 'failed';
        status.message = err instanceof Error ? err.message : 'Package installation failed.';
        status.finishedAt = new Date().toISOString();
        return;
      }
      try {
        const tested = await this.testServer(tenantId, serverId);
        status.state = tested.connected ? 'ready' : 'failed';
        status.message = tested.connected
          ? `Connected · ${tested.tools.length} ${tested.tools.length === 1 ? 'action' : 'actions'} ready`
          : 'Packages installed, but the server did not connect. Check its .env settings and click Verify.';
      } catch (err) {
        status.state = 'failed';
        status.message = `Packages installed, but the server did not start: ${
          err instanceof Error ? err.message : 'unknown error'
        }. Check its .env settings and click Verify.`;
      } finally {
        status.finishedAt = new Date().toISOString();
      }
    })();
  }

  /**
   * Start (or keep warm) the pooled client of every enabled MCP server, in the background, so the
   * first tool call of a chat does not pay the stdio cold start. Safe to call often: warm servers
   * and connects already in flight are skipped. Pass a tenant to warm only that tenant's servers.
   */
  prewarmEnabledServers(tenantId?: string): void {
    const rows = (
      tenantId
        ? this.db.db.prepare('SELECT * FROM mcp_servers WHERE tenant_id = ? AND enabled = 1').all(tenantId)
        : this.db.db.prepare('SELECT * FROM mcp_servers WHERE enabled = 1').all()
    ) as unknown as DbMcpServerRow[];
    for (const row of rows) {
      const poolKey = `${row.tenant_id}::${row.server_id}`;
      if (this.activeClients.has(poolKey) || this.inFlightConnects.has(poolKey)) continue;
      const server = this.rowToRecord(row);
      const started = Date.now();
      void this.acquirePooledClient(server).then(
        () => console.log(`[mcp] prewarmed ${server.name} in ${Date.now() - started} ms`),
        (err: unknown) =>
          console.warn(`[mcp] prewarm of ${server.name} failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    }
  }

  listPublicServers(tenantId: string): McpServerRecord[] {
    const rows = this.db.db
      .prepare('SELECT * FROM mcp_servers WHERE tenant_id = ? ORDER BY updated_at ASC')
      .all(tenantId) as unknown as DbMcpServerRow[];
    return rows.map((r) => this.rowToRecord(r));
  }

  getServerById(tenantId: string, serverId: string): McpServerRecord | null {
    const row = this.db.db
      .prepare('SELECT * FROM mcp_servers WHERE tenant_id = ? AND server_id = ?')
      .get(tenantId, serverId) as unknown as DbMcpServerRow | undefined;
    return row ? this.rowToRecord(row) : null;
  }

  saveOrUpdateServer(
    tenantId: string,
    input: z.infer<typeof McpServerUpsertSchema>,
  ): McpServerRecord {
    const id =
      input.id?.trim() ||
      `mcp-${sanitizeToolIdentifier(input.name)}-${Date.now().toString(36)}`;
    const existing = this.getServerById(tenantId, id);
    const transport = inferMcpTransport(input.target, input.transport);
    const parsedStdio = transport === 'stdio' ? splitCommandArgs(input.target) : undefined;

    if (transport === 'stdio') {
      const cmd = parsedStdio?.command ?? existing?.command ?? '';
      if (!cmd || !ALLOWED_STDIO_EXECUTABLES.has(cmd)) {
        throw new Error(
          `Executable "${cmd || 'empty'}" is not permitted. Allowed runtimes: ${Array.from(ALLOWED_STDIO_EXECUTABLES).join(', ')}.`,
        );
      }
    } else {
      assertSafeOutboundHttpUrl(input.target.trim());
    }

    let secretRef = existing?.envFileName ?? '';
    let envKeys = existing?.envKeys ?? [];
    if (input.envText !== undefined && input.envText.trim().length > 0) {
      const parsedEnv = parseDotEnvText(input.envText);
      if (Object.keys(parsedEnv).length > 0) {
        const merged = {
          ...this.vault.readMcpEnv(id),
          ...parsedEnv,
        };
        secretRef = this.vault.writeMcpEnv(id, merged);
        envKeys = Object.keys(merged);
      }
    }

    const now = new Date().toISOString();
    this.db.db
      .prepare(
        `INSERT INTO mcp_servers (
          server_id, tenant_id, name, transport, target, command, args_json, headers_json,
          script_dir, script_file, runtime, secret_ref, env_keys_json, acl_scopes_json,
          tools_json, resources_json, prompts_json, catalog_apis_json, running, connected, enabled,
          last_tested_at, last_error, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(server_id) DO UPDATE SET
          name = excluded.name,
          transport = excluded.transport,
          target = excluded.target,
          command = excluded.command,
          args_json = excluded.args_json,
          headers_json = excluded.headers_json,
          secret_ref = excluded.secret_ref,
          env_keys_json = excluded.env_keys_json,
          acl_scopes_json = excluded.acl_scopes_json,
          enabled = excluded.enabled,
          updated_at = excluded.updated_at`,
      )
      .run(
        id,
        tenantId,
        input.name.trim(),
        transport,
        input.target.trim(),
        parsedStdio?.command ?? existing?.command ?? null,
        JSON.stringify(parsedStdio?.args ?? existing?.args ?? []),
        JSON.stringify(input.headers ?? existing?.headers ?? {}),
        existing?.scriptDir ?? null,
        existing?.scriptFile ?? null,
        existing?.runtime ?? null,
        secretRef || null,
        JSON.stringify(envKeys),
        JSON.stringify(input.aclScopes ?? existing?.aclScopes ?? ['member', 'admin']),
        JSON.stringify(existing?.tools ?? []),
        JSON.stringify(existing?.resources ?? []),
        JSON.stringify(existing?.prompts ?? []),
        JSON.stringify(existing?.catalogApis ?? []),
        existing?.running ? 1 : 0,
        existing?.connected ? 1 : 0,
        input.enabled ? 1 : 0,
        existing?.lastTestedAt ?? null,
        existing?.lastError ?? null,
        now,
      );

    this.evictPooledClient(`${tenantId}::${id}`);
    return this.getServerById(tenantId, id)!;
  }

  bindEnvToServer(tenantId: string, serverId: string, envText: string): McpServerRecord {
    const server = this.getServerById(tenantId, serverId);
    if (!server) throw new Error('MCP server not found.');
    const parsed = parseDotEnvText(envText);
    const merged = {
      ...this.vault.readMcpEnv(serverId),
      ...parsed,
    };
    const secretRef = this.vault.writeMcpEnv(serverId, merged);
    const envKeys = Object.keys(merged);
    this.db.db
      .prepare(
        `UPDATE mcp_servers SET secret_ref = ?, env_keys_json = ?, updated_at = ?
         WHERE tenant_id = ? AND server_id = ?`,
      )
      .run(secretRef, JSON.stringify(envKeys), new Date().toISOString(), tenantId, serverId);
    this.evictPooledClient(`${tenantId}::${serverId}`);
    return this.getServerById(tenantId, serverId)!;
  }

  toggleServer(tenantId: string, serverId: string, enabled: boolean): McpServerRecord | null {
    if (!enabled) {
      this.evictPooledClient(`${tenantId}::${serverId}`);
    }
    this.db.db
      .prepare('UPDATE mcp_servers SET enabled = ?, updated_at = ? WHERE tenant_id = ? AND server_id = ?')
      .run(enabled ? 1 : 0, new Date().toISOString(), tenantId, serverId);
    return this.getServerById(tenantId, serverId);
  }

  toggleTool(
    tenantId: string,
    serverId: string,
    toolName: string,
    enabled: boolean,
    accessMode?: ToolAccessMode,
  ): McpServerRecord | null {
    const srv = this.getServerById(tenantId, serverId);
    if (!srv) return null;
    const nextTools = srv.tools.map((t) =>
      t.name === toolName
        ? { ...t, enabled, ...(accessMode ? { accessMode } : {}) }
        : t,
    );
    this.db.db
      .prepare('UPDATE mcp_servers SET tools_json = ?, updated_at = ? WHERE tenant_id = ? AND server_id = ?')
      .run(JSON.stringify(nextTools), new Date().toISOString(), tenantId, serverId);
    return this.getServerById(tenantId, serverId);
  }

  async removeServer(tenantId: string, serverId: string): Promise<boolean> {
    await this.stopServer(tenantId, serverId).catch(() => {});
    const existing = this.getServerById(tenantId, serverId);
    if (!existing) return false;

    const res = this.db.db
      .prepare('DELETE FROM mcp_servers WHERE tenant_id = ? AND server_id = ?')
      .run(tenantId, serverId);
    const removed = Number(res.changes) > 0;
    if (!removed) return false;

    this.vault.deleteMcpEnv(serverId);
    const serverFolder = resolve(this.vault.mcpServersDir, basename(serverId));
    if (serverFolder.startsWith(`${this.vault.mcpServersDir}${sep}`) && existsSync(serverFolder)) {
      rmSync(serverFolder, { recursive: true, force: true });
    }
    return true;
  }

  private async connectClient(server: McpServerRecord): Promise<Client> {
    const client = new Client(
      { name: 'universal-ai-chat-workspace', version: '1.1.0' },
      { capabilities: {} },
    );
    // Strict 1-to-1 isolation: decrypt ONLY this server's .env.enc and inject ONLY into its child env or HTTP headers
    const serverEnv = this.vault.readMcpEnv(server.id);
    const resolvedHttpHeaders =
      server.transport !== 'stdio'
        ? await resolveMcpHttpHeaders(server.headers, serverEnv)
        : undefined;
    const stderrChunks: string[] = [];

    const pythonEnv: Record<string, string> = {};
    if (server.transport === 'stdio' && server.scriptDir) {
      const absScriptDir = resolve(this.vault.baseDir, server.scriptDir);
      const isPython = /^python(?:3|\.exe)?$/i.test(server.command ?? splitCommandArgs(server.target).command);
      const kind = isPython ? 'python' : 'node';
      const job = this.setupJobs.get(`${server.tenantId}::${server.id}`);
      if (job?.state === 'installing') {
        throw new Error(
          `"${server.name}" is still being set up (${job.message}). It connects automatically when ready.`,
        );
      }
      // Packages missing (first run, or an earlier install failed): install in the background
      // instead of blocking the whole workspace.
      if (process.env.VITEST !== 'true' && dependenciesPending(absScriptDir, kind)) {
        this.startDependencySetup(server.tenantId, server.id, server.name, absScriptDir, kind);
        throw new Error(
          `Setting up "${server.name}": installing its ${isPython ? 'Python' : 'npm'} packages. ` +
            'This can take a few minutes; it connects automatically when ready.',
        );
      }
      if (isPython) {
        const sitePackages = venvSitePackages(absScriptDir);
        if (sitePackages.length > 0) {
          pythonEnv.PYTHONPATH = [...sitePackages, process.env.PYTHONPATH ?? '']
            .filter(Boolean)
            .join(process.platform === 'win32' ? ';' : ':');
        }
        // Unbuffered I/O so stdio JSON-RPC is never held back in Python's buffers.
        pythonEnv.PYTHONUNBUFFERED = '1';
      }
    }

    const createTransport = (transportType: McpTransportType) => {
      if (transportType === 'stdio') {
        const parsed = server.command
          ? { command: server.command, args: server.args ?? [] }
          : splitCommandArgs(server.target);
        if (!parsed.command || !ALLOWED_STDIO_EXECUTABLES.has(parsed.command)) {
          throw new Error(
            `Executable "${parsed.command || 'empty'}" is not permitted. Allowed runtimes: ${Array.from(ALLOWED_STDIO_EXECUTABLES).join(', ')}.`,
          );
        }

        const usesRootRelativePath = parsed.args.some((a) => a.startsWith('./mcp-servers/'));
        const workingDir =
          server.scriptDir && !usesRootRelativePath
            ? resolve(this.vault.baseDir, server.scriptDir)
            : this.vault.baseDir;

        const spawnSpec = resolveCommandForSpawn(parsed.command, parsed.args);
        const transport = new StdioClientTransport({
          command: spawnSpec.command,
          args: spawnSpec.args,
          cwd: workingDir,
          stderr: 'pipe',
          env: {
            ...getDefaultEnvironment(),
            ...pythonEnv,
            ...serverEnv,
          },
        });
        transport.stderr?.on('data', (chunk: Buffer | string) => {
          stderrChunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
          if (stderrChunks.length > 20) stderrChunks.shift();
        });
        return transport;
      }

      const targetUrl = assertSafeOutboundHttpUrl(server.target.trim());
      const hasHttpHeaders = Boolean(
        resolvedHttpHeaders && Object.keys(resolvedHttpHeaders).length > 0,
      );
      const requestInit: RequestInit | undefined = hasHttpHeaders
        ? { headers: resolvedHttpHeaders }
        : undefined;
      if (transportType === 'sse') {
        return new SSEClientTransport(targetUrl, {
          requestInit,
          ...(hasHttpHeaders
            ? {
                fetch: (url, init) => {
                  const mergedHeaders = new Headers(init?.headers as HeadersInit | undefined);
                  for (const [hk, hv] of Object.entries(resolvedHttpHeaders!)) {
                    if (!mergedHeaders.has(hk)) mergedHeaders.set(hk, hv);
                  }
                  return fetch(url, { ...init, headers: mergedHeaders });
                },
              }
            : {}),
        });
      }
      return new StreamableHTTPClientTransport(
        targetUrl,
        requestInit ? { requestInit } : undefined,
      );
    };

    let transport = createTransport(server.transport);
    try {
      await withTimeout(client.connect(transport), MCP_TIMEOUT_MS, 'MCP connect');
    } catch (err) {
      const baseMsg = err instanceof Error ? err.message : 'MCP connection failed.';
      if (
        server.transport === 'http' &&
        !/\b(401|403)\b|unauthorized|forbidden/i.test(baseMsg)
      ) {
        try {
          await client.close().catch(() => {});
          transport = createTransport('sse');
          await withTimeout(client.connect(transport), MCP_TIMEOUT_MS, 'MCP SSE connect');
        } catch (sseErr) {
          const sseMsg = sseErr instanceof Error ? sseErr.message : '';
          throw new Error(
            sseMsg && sseMsg !== baseMsg ? `${baseMsg} (SSE fallback: ${sseMsg})` : baseMsg,
          );
        }
      } else if (server.transport === 'stdio') {
        const stderrTail = stderrChunks.join('').trim().slice(-400);
        throw new Error(stderrTail ? `${baseMsg} — ${stderrTail}` : baseMsg);
      } else {
        throw new Error(baseMsg);
      }
    }
    return client;
  }

  private async acquirePooledClient(server: McpServerRecord): Promise<Client> {
    const poolKey = `${server.tenantId}::${server.id}`;
    const existing = this.activeClients.get(poolKey);
    if (existing) {
      this.touchPooledClient(poolKey);
      return existing.client;
    }

    const pending = this.inFlightConnects.get(poolKey);
    if (pending) {
      return await pending;
    }

    const connectTask = (async () => {
      const client = await this.connectClient(server);
      client.onclose = () => {
        const current = this.activeClients.get(poolKey);
        if (current?.client === client) {
          if (current.idleTimer) clearTimeout(current.idleTimer);
          this.activeClients.delete(poolKey);
        }
      };
      this.activeClients.set(poolKey, { client, tenantId: server.tenantId });
      this.touchPooledClient(poolKey);
      return client;
    })();

    this.inFlightConnects.set(poolKey, connectTask);
    try {
      return await connectTask;
    } finally {
      if (this.inFlightConnects.get(poolKey) === connectTask) {
        this.inFlightConnects.delete(poolKey);
      }
    }
  }

  private async withIsolatedClient<T>(
    server: McpServerRecord,
    run: (client: Client) => Promise<T>,
  ): Promise<T> {
    const poolKey = `${server.tenantId}::${server.id}`;
    const hadWarm = this.activeClients.has(poolKey);
    const client = await this.acquirePooledClient(server);
    try {
      const result = await withTimeout(run(client), MCP_CALL_TIMEOUT_MS, 'MCP call');
      this.touchPooledClient(poolKey);
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (hadWarm && /closed|not connected|broken pipe|epipe|eof/i.test(msg)) {
        this.evictPooledClient(poolKey);
        const freshClient = await this.acquirePooledClient(server);
        const retryResult = await withTimeout(run(freshClient), MCP_CALL_TIMEOUT_MS, 'MCP call');
        this.touchPooledClient(poolKey);
        return retryResult;
      }
      if (/closed|not connected|broken pipe|epipe|eof/i.test(msg)) {
        this.evictPooledClient(poolKey);
      }
      throw err;
    }
  }

  private async discoverCapabilities(client: Client, prevTools: McpToolRecord[]) {
    const prevMap = new Map(prevTools.map((t) => [t.name, t]));
    const listedTools = await client.listTools();
    const tools: McpToolRecord[] = (listedTools.tools ?? []).map((t) => {
      const prev = prevMap.get(t.name);
      const annotations = (t as { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } })
        .annotations;
      return {
        name: t.name,
        description: t.description ?? `Execute MCP tool ${t.name}`,
        inputSchema: normalizeJsonSchema(t.inputSchema),
        accessMode:
          prev?.accessMode ??
          inferToolAccessMode(t.name, t.description ?? '', annotations),
        enabled: prev ? prev.enabled : true,
      };
    });

    const resourcesRes = await client.listResources().catch(() => ({ resources: [] }));
    const resources: McpResourceRecord[] = (resourcesRes.resources ?? []).map((r) => ({
      uri: r.uri,
      name: r.name,
      description: r.description,
      mimeType: r.mimeType,
    }));

    const promptsRes = await client.listPrompts().catch(() => ({ prompts: [] }));
    const prompts: McpPromptRecord[] = (promptsRes.prompts ?? []).map((p) => ({
      name: p.name,
      description: p.description,
      arguments: p.arguments,
    }));

    const cacheKey = tools.map((t) => t.name).sort().join(',') || 'default';
    const catalogApis = await this.prefetchGatewayCatalog(client, tools, cacheKey);

    return { tools, resources, prompts, catalogApis };
  }

  private async prefetchGatewayCatalog(
    client: Client,
    tools: McpToolRecord[],
    cacheKey?: string,
  ): Promise<McpCatalogApiSummary[]> {
    if (cacheKey) {
      const cached = this.gatewayCatalogCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now() && cached.apis.length > 0) {
        return cached.apis;
      }
    }
    const byName = new Map(tools.map((t) => [t.name, t]));
    const searchTool = byName.get('search_apis');
    const describeTool = byName.get('describe_api');
    const executeTool = byName.get('execute_api');
    if (!searchTool || !describeTool || !executeTool) {
      return [];
    }

    const startedAt = Date.now();
    const MAX_PREFETCH_MS = 10_000;
    const MAX_APIS = 25;

    const unwrapCall = (raw: unknown): unknown => {
      const unwrapped = unwrapMcpCallToolResult(raw, { throwOnError: false });
      if (unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped)) {
        const obj = unwrapped as Record<string, unknown>;
        if (obj.status === 'error') return null;
        if (obj.data !== undefined) return obj.data;
      }
      return unwrapped;
    };

    const extractItems = (payload: unknown): unknown[] => {
      if (!payload) return [];
      if (Array.isArray(payload)) return payload;
      if (typeof payload !== 'object') return [];
      const obj = payload as Record<string, unknown>;
      for (const k of ['items', 'apis', 'results', 'result', 'records', 'domains', 'data']) {
        if (Array.isArray(obj[k])) return obj[k] as unknown[];
      }
      if (obj.item && typeof obj.item === 'object') return [obj.item];
      return [];
    };

    const normalizeODataVersion = (obj: Record<string, unknown>, textHint: string): string | undefined => {
      const explicit = obj.odata_version ?? obj.odataVersion ?? obj.protocol ?? obj.version ?? obj.api_type;
      const raw = typeof explicit === 'string' ? explicit.trim() : '';
      const vMatch = `${raw} ${textHint}`.match(/\b(?:odata\s*)?v?([24])(?:\.0)?\b/i);
      if (vMatch?.[1] === '2') return 'OData V2';
      if (vMatch?.[1] === '4') return 'OData V4';
      if (/odata/i.test(raw)) return raw;
      return raw || undefined;
    };

    const normalizeParams = (obj: Record<string, unknown>): string[] | undefined => {
      const out: string[] = [];
      const seen = new Set<string>();
      const pushParam = (name: string, required: boolean) => {
        const clean = name.trim();
        if (!clean || seen.has(clean)) return;
        seen.add(clean);
        out.push(required && !clean.endsWith('*') ? `${clean}*` : clean);
      };

      const collectList = (rawList: unknown, required: boolean) => {
        if (Array.isArray(rawList)) {
          for (const entry of rawList) {
            if (typeof entry === 'string') {
              pushParam(entry, required);
            } else if (entry && typeof entry === 'object') {
              const eObj = entry as Record<string, unknown>;
              const nm = String(eObj.name ?? eObj.param ?? eObj.key ?? '');
              if (nm) pushParam(nm, required || eObj.required === true);
            }
          }
        } else if (rawList && typeof rawList === 'object') {
          for (const [k, v] of Object.entries(rawList as Record<string, unknown>)) {
            const vObj = v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
            pushParam(k, required || Boolean(vObj?.required));
          }
        }
      };

      collectList(obj.required_params ?? obj.requiredParams, true);
      collectList(obj.optional_params ?? obj.optionalParams, false);
      collectList(obj.params ?? obj.parameters ?? obj.query_params ?? obj.queryParams, false);
      const schemaObj =
        (obj.input_schema ?? obj.inputSchema ?? obj.params_schema ?? obj.schema) as
          | Record<string, unknown>
          | undefined;
      if (schemaObj && typeof schemaObj === 'object') {
        const reqSet = new Set(
          Array.isArray(schemaObj.required) ? schemaObj.required.map((x) => String(x)) : [],
        );
        if (schemaObj.properties && typeof schemaObj.properties === 'object') {
          for (const k of Object.keys(schemaObj.properties as Record<string, unknown>)) {
            pushParam(k, reqSet.has(k));
          }
        }
      }
      return out.length > 0 ? out.slice(0, 8) : undefined;
    };

    const toCatalogSummary = (
      rawObj: Record<string, unknown>,
      fallback?: Record<string, unknown>,
    ): McpCatalogApiSummary | null => {
      const merged = { ...(fallback ?? {}), ...rawObj };
      const apiId = String(merged.api_id ?? merged.apiId ?? merged.id ?? merged.name ?? '').trim();
      if (!apiId) return null;
      const domain = String(merged.domain ?? merged.category ?? merged.module ?? 'general').trim() || 'general';
      const rawAccess = String(
        merged.access ??
          merged.access_mode ??
          merged.accessMode ??
          (merged.read_only === true ? 'read' : merged.method ?? 'read'),
      )
        .trim()
        .toLowerCase();
      const access =
        rawAccess.includes('write') || /^(post|put|patch|delete)$/i.test(rawAccess)
          ? 'read/write'
          : 'read';
      const rawSummary = String(
        merged.summary ?? merged.description ?? merged.title ?? merged.purpose ?? '',
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140);
      const odataVersion = normalizeODataVersion(merged, rawSummary);
      const params = normalizeParams(merged);
      return {
        api_id: apiId,
        domain,
        access,
        ...(odataVersion ? { odataVersion } : {}),
        summary: rawSummary,
        ...(params ? { params } : {}),
      };
    };

    try {
      const domains: string[] = [];
      const domainCounts = new Map<string, number>();
      let expectedTotalFromDomains = 0;
      if (byName.has('list_domains')) {
        const rawDomains = await client
          .callTool({ name: 'list_domains', arguments: {} })
          .then(unwrapCall)
          .catch(() => null);
        for (const item of extractItems(rawDomains)) {
          if (typeof item === 'string' && item.trim()) {
            domains.push(item.trim());
          } else if (item && typeof item === 'object') {
            const dObj = item as Record<string, unknown>;
            const name = String(dObj.domain ?? dObj.name ?? dObj.id ?? '').trim();
            if (name) {
              domains.push(name);
              const cnt = Number(dObj.api_count ?? dObj.apiCount ?? dObj.count ?? 0);
              if (Number.isFinite(cnt) && cnt > 0) {
                domainCounts.set(name, cnt);
                expectedTotalFromDomains += cnt;
              }
            }
          }
        }
      }

      const searchProps = (searchTool.inputSchema?.properties ?? {}) as Record<string, unknown>;
      const searchRequired = new Set(
        Array.isArray(searchTool.inputSchema?.required)
          ? (searchTool.inputSchema.required as unknown[]).map((x) => String(x))
          : [],
      );
      const queryKey =
        'query' in searchProps ? 'query' : 'q' in searchProps ? 'q' : 'keyword' in searchProps ? 'keyword' : 'query';
      const domainKey =
        'domain' in searchProps ? 'domain' : 'category' in searchProps ? 'category' : 'domain';
      const limitKey =
        'limit' in searchProps
          ? 'limit'
          : 'top_k' in searchProps
            ? 'top_k'
            : 'top' in searchProps
              ? 'top'
              : undefined;
      const limitValue = limitKey === 'top_k' ? 10 : 50;

      const discoveredMap = new Map<string, Record<string, unknown>>();
      const addSearchItems = (items: unknown[]) => {
        for (const it of items) {
          if (!it || typeof it !== 'object') continue;
          const obj = it as Record<string, unknown>;
          const id = String(obj.api_id ?? obj.apiId ?? obj.id ?? obj.name ?? '').trim();
          if (id && !discoveredMap.has(id)) {
            discoveredMap.set(id, obj);
          }
        }
      };

      const broadArgs: Record<string, unknown> = {};
      if (searchRequired.has(queryKey) || queryKey in searchProps) {
        broadArgs[queryKey] = '';
      }
      if (limitKey) {
        broadArgs[limitKey] = limitValue;
      }
      const broadRes = await client
        .callTool({ name: 'search_apis', arguments: broadArgs })
        .then(unwrapCall)
        .catch(() => null);
      addSearchItems(extractItems(broadRes));

      // FastMCP / top_k gateways cap broad searches at 5 or 10 items, so sweep domains whenever
      // any domain APIs could still be missing.
      const mayNeedDomainSweep =
        domains.length > 0 &&
        (discoveredMap.size === 0 ||
          (expectedTotalFromDomains > 0 && discoveredMap.size < expectedTotalFromDomains) ||
          (expectedTotalFromDomains === 0 && discoveredMap.size >= 5));

      if (mayNeedDomainSweep) {
        for (const domain of domains.slice(0, 15)) {
          if (Date.now() - startedAt > MAX_PREFETCH_MS) break;
          const dArgs: Record<string, unknown> = { [domainKey]: domain };
          if (searchRequired.has(queryKey) || queryKey in searchProps) dArgs[queryKey] = '';
          if (limitKey) dArgs[limitKey] = limitValue;
          const res = await client
            .callTool({ name: 'search_apis', arguments: dArgs })
            .then(unwrapCall)
            .catch(() => null);
          addSearchItems(extractItems(res));

          if ((domainCounts.get(domain) ?? 0) > limitValue) {
            for (const subQuery of ['read get list', 'create update post']) {
              if (Date.now() - startedAt > MAX_PREFETCH_MS) break;
              const sqRes = await client
                .callTool({
                  name: 'search_apis',
                  arguments: { [domainKey]: domain, [queryKey]: subQuery, ...(limitKey ? { [limitKey]: limitValue } : {}) },
                })
                .then(unwrapCall)
                .catch(() => null);
              addSearchItems(extractItems(sqRes));
            }
          }
        }
      }

      if (discoveredMap.size === 0) {
        return [];
      }

      const describeProps = (describeTool.inputSchema?.properties ?? {}) as Record<string, unknown>;
      const describeIdKey =
        'api_id' in describeProps
          ? 'api_id'
          : 'apiId' in describeProps
            ? 'apiId'
            : 'id' in describeProps
              ? 'id'
              : 'name' in describeProps
                ? 'name'
                : 'api_id';

      const entries = Array.from(discoveredMap.entries()).slice(0, MAX_APIS);
      const results: McpCatalogApiSummary[] = [];
      const BATCH_SIZE = 4;

      for (let i = 0; i < entries.length; i += BATCH_SIZE) {
        if (Date.now() - startedAt > MAX_PREFETCH_MS) {
          for (const [, summaryObj] of entries.slice(i)) {
            const compact = toCatalogSummary(summaryObj);
            if (compact) results.push(compact);
          }
          break;
        }
        const batch = entries.slice(i, i + BATCH_SIZE);
        const describedBatch = await Promise.all(
          batch.map(async ([apiId, summaryObj]) => {
            try {
              const raw = await client.callTool({
                name: 'describe_api',
                arguments: { [describeIdKey]: apiId },
              });
              const unwrapped = unwrapCall(raw);
              let detailObj: Record<string, unknown> | null = null;
              if (unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped)) {
                const uObj = unwrapped as Record<string, unknown>;
                detailObj =
                  (uObj.item && typeof uObj.item === 'object' ? (uObj.item as Record<string, unknown>) : null) ??
                  (uObj.api && typeof uObj.api === 'object' ? (uObj.api as Record<string, unknown>) : null) ??
                  uObj;
              }
              return toCatalogSummary(detailObj ?? summaryObj, summaryObj);
            } catch {
              return toCatalogSummary(summaryObj);
            }
          }),
        );
        for (const item of describedBatch) {
          if (item) results.push(item);
        }
      }

      if (cacheKey && results.length > 0) {
        this.gatewayCatalogCache.set(cacheKey, {
          apis: results,
          expiresAt: Date.now() + McpManager.CATALOG_CACHE_TTL_MS,
        });
      }
      return results;
    } catch {
      return [];
    }
  }

  async startServer(tenantId: string, serverId: string): Promise<McpServerRecord> {
    const server = this.getServerById(tenantId, serverId);
    if (!server) throw new Error('MCP server not found.');
    const poolKey = `${tenantId}::${serverId}`;
    await this.stopServer(tenantId, serverId).catch(() => {});

    const client = await this.connectClient(server);
    try {
      const { tools, resources, prompts, catalogApis } = await this.discoverCapabilities(
        client,
        server.tools,
      );
      this.activeClients.set(poolKey, { client, tenantId });
      this.touchPooledClient(poolKey);
      const effectiveCatalog =
        catalogApis.length > 0 ? catalogApis : (server.catalogApis ?? []);
      const now = new Date().toISOString();
      this.db.db
        .prepare(
          `UPDATE mcp_servers
           SET running = 1, connected = 1, tools_json = ?, resources_json = ?, prompts_json = ?,
               catalog_apis_json = ?, last_tested_at = ?, last_error = NULL, updated_at = ?
           WHERE tenant_id = ? AND server_id = ?`,
        )
        .run(
          JSON.stringify(tools),
          JSON.stringify(resources),
          JSON.stringify(prompts),
          JSON.stringify(effectiveCatalog),
          now,
          now,
          tenantId,
          serverId,
        );
      return this.getServerById(tenantId, serverId)!;
    } catch (err) {
      await client.close().catch(() => {});
      const msg = err instanceof Error ? err.message : 'Failed to start MCP server.';
      this.db.db
        .prepare(
          'UPDATE mcp_servers SET running = 0, connected = 0, last_error = ?, updated_at = ? WHERE tenant_id = ? AND server_id = ?',
        )
        .run(msg, new Date().toISOString(), tenantId, serverId);
      throw new Error(msg);
    }
  }

  async stopServer(tenantId: string, serverId: string): Promise<McpServerRecord | null> {
    this.evictPooledClient(`${tenantId}::${serverId}`);
    this.db.db
      .prepare('UPDATE mcp_servers SET running = 0, updated_at = ? WHERE tenant_id = ? AND server_id = ?')
      .run(new Date().toISOString(), tenantId, serverId);
    return this.getServerById(tenantId, serverId);
  }

  async testServer(
    tenantId: string,
    inputOrId: string | z.infer<typeof McpServerUpsertSchema>,
  ): Promise<{
    connected: boolean;
    server: McpServerRecord;
    tools: McpToolRecord[];
    resources: McpResourceRecord[];
    prompts: McpPromptRecord[];
  }> {
    const server =
      typeof inputOrId === 'string'
        ? this.getServerById(tenantId, inputOrId)
        : this.saveOrUpdateServer(tenantId, inputOrId);

    if (!server) {
      throw new Error('MCP server configuration not found.');
    }

    const now = new Date().toISOString();
    try {
      const discovered = await this.withIsolatedClient(server, (client) =>
        this.discoverCapabilities(client, server.tools),
      );

      const effectiveCatalog =
        discovered.catalogApis.length > 0
          ? discovered.catalogApis
          : (server.catalogApis ?? []);

      this.db.db
        .prepare(
          `UPDATE mcp_servers
           SET connected = 1, tools_json = ?, resources_json = ?, prompts_json = ?,
               catalog_apis_json = ?, last_tested_at = ?, last_error = NULL, updated_at = ?
           WHERE tenant_id = ? AND server_id = ?`,
        )
        .run(
          JSON.stringify(discovered.tools),
          JSON.stringify(discovered.resources),
          JSON.stringify(discovered.prompts),
          JSON.stringify(effectiveCatalog),
          now,
          now,
          tenantId,
          server.id,
        );

      const updated = this.getServerById(tenantId, server.id)!;
      return {
        connected: true,
        server: updated,
        tools: discovered.tools,
        resources: discovered.resources,
        prompts: discovered.prompts,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'MCP connection failed.';
      this.db.db
        .prepare(
          'UPDATE mcp_servers SET connected = 0, last_error = ?, updated_at = ? WHERE tenant_id = ? AND server_id = ?',
        )
        .run(msg, now, tenantId, server.id);
      throw new Error(msg);
    }
  }

  async callServerTool(
    tenantId: string,
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const srv = this.getServerById(tenantId, serverId);
    if (!srv || !srv.enabled) {
      throw new Error(`MCP server "${serverId}" is not available.`);
    }
    return this.withIsolatedClient(srv, (client) =>
      client.callTool({ name: toolName, arguments: args }),
    );
  }

  ingestDroppedFiles(
    tenantId: string,
    input: z.infer<typeof IngestMcpFilesSchema>,
  ): {
    importedServers: McpServerRecord[];
    savedScripts: Array<{ fileName: string; runtime: string; path: string }>;
    boundEnvKeys: string[];
    summary: string[];
  } {
    const importedServers: McpServerRecord[] = [];
    const savedScripts: Array<{ fileName: string; runtime: string; path: string }> = [];
    const envFilesToBind: Array<{ name: string; vars: Record<string, string> }> = [];
    const summary: string[] = [];

    // Pass 1: Process .json configs & script files first so .env files bind securely
    for (const file of input.files) {
      const safeName = sanitizeDroppedFileName(file.name);
      const ext = extname(safeName).toLowerCase();

      if (safeName.toLowerCase().endsWith('.env') || safeName.toLowerCase() === 'env') {
        const vars = parseDotEnvText(file.content);
        envFilesToBind.push({ name: safeName, vars });
        continue;
      }

      if (ext === '.json') {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(file.content) as unknown;
        } catch {
          throw new Error(`Invalid JSON syntax in ${safeName}.`);
        }

        const root = parsedJson as Record<string, unknown>;
        const serverMap =
          root.mcpServers && typeof root.mcpServers === 'object'
            ? (root.mcpServers as Record<string, Record<string, unknown>>)
            : root.servers && typeof root.servers === 'object'
              ? (root.servers as Record<string, Record<string, unknown>>)
              : null;

        if (serverMap) {
          for (const [serverKey, cfg] of Object.entries(serverMap)) {
            if (!cfg || typeof cfg !== 'object') continue;
            const id = `mcp-${sanitizeToolIdentifier(serverKey)}`;
            const envObj =
              cfg.env && typeof cfg.env === 'object'
                ? Object.fromEntries(
                    Object.entries(cfg.env as Record<string, unknown>).map(([k, v]) => [
                      k,
                      String(v ?? ''),
                    ]),
                  )
                : undefined;

            const envText = envObj
              ? Object.entries(envObj)
                  .map(([k, v]) => `${k}=${v}`)
                  .join('\n')
              : undefined;

            const cmd = typeof cfg.command === 'string' ? cfg.command.trim() : undefined;
            const args = Array.isArray(cfg.args) ? cfg.args.map((a) => String(a)) : [];
            const url = typeof cfg.url === 'string' ? cfg.url.trim() : undefined;
            const target = url || [cmd, ...args].filter(Boolean).join(' ');
            if (!target) continue;

            const saved = this.saveOrUpdateServer(tenantId, {
              id,
              name: serverKey,
              target,
              transport: url ? inferMcpTransport(url) : 'stdio',
              envText,
              enabled: true,
            });
            importedServers.push(saved);
            summary.push(`Parsed MCP config "${serverKey}" from ${safeName}`);
          }
        } else if (typeof root.command === 'string' || typeof root.url === 'string') {
          const name = typeof root.name === 'string' ? root.name : safeName.replace(/\.json$/i, '');
          const cmd = typeof root.command === 'string' ? root.command.trim() : undefined;
          const args = Array.isArray(root.args) ? root.args.map((a) => String(a)) : [];
          const url = typeof root.url === 'string' ? root.url.trim() : undefined;
          const target = url || [cmd, ...args].filter(Boolean).join(' ');
          const saved = this.saveOrUpdateServer(tenantId, {
            name,
            target,
            transport: url ? inferMcpTransport(url) : 'stdio',
            enabled: true,
          });
          importedServers.push(saved);
          summary.push(`Imported MCP config "${name}" from ${safeName}`);
        } else {
          throw new Error(`${safeName} must contain "mcpServers" or "command"/"url".`);
        }
        continue;
      }

      if (SCRIPT_EXTENSIONS.has(ext)) {
        const serverName = safeName.replace(/\.[^.]+$/, '');
        const id = `mcp-script-${sanitizeToolIdentifier(serverName)}`;
        const serverDir = resolve(this.vault.mcpServersDir, id);
        if (!existsSync(serverDir)) {
          mkdirSync(serverDir, { recursive: true });
        }
        const destPath = join(serverDir, safeName);
        writeFileSync(destPath, file.content, { encoding: 'utf8' });

        const relativeScript = `./mcp-servers/${id}/${safeName}`;
        const detected = detectScriptRuntime(safeName, file.content, relativeScript);
        const existing = this.getServerById(tenantId, id);
        const now = new Date().toISOString();

        this.db.db
          .prepare(
            `INSERT INTO mcp_servers (
              server_id, tenant_id, name, transport, target, command, args_json, headers_json,
              script_dir, script_file, runtime, secret_ref, env_keys_json, acl_scopes_json,
              tools_json, resources_json, prompts_json, running, connected, enabled, updated_at
            ) VALUES (?, ?, ?, 'stdio', ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 1, ?)
            ON CONFLICT(server_id) DO UPDATE SET
              target = excluded.target,
              command = excluded.command,
              args_json = excluded.args_json,
              script_dir = excluded.script_dir,
              script_file = excluded.script_file,
              runtime = excluded.runtime,
              updated_at = excluded.updated_at`,
          )
          .run(
            id,
            tenantId,
            serverName,
            `${detected.command} ${detected.args.join(' ')}`.trim(),
            detected.command,
            JSON.stringify(detected.args),
            `./mcp-servers/${id}`,
            relativeScript,
            detected.runtime,
            existing?.envFileName ?? null,
            JSON.stringify(existing?.envKeys ?? []),
            JSON.stringify(existing?.aclScopes ?? ['member', 'admin']),
            JSON.stringify(existing?.tools ?? []),
            JSON.stringify(existing?.resources ?? []),
            JSON.stringify(existing?.prompts ?? []),
            now,
          );

        const saved = this.getServerById(tenantId, id)!;
        savedScripts.push({ fileName: safeName, runtime: detected.runtime, path: relativeScript });
        importedServers.push(saved);
        summary.push(
          `Saved script ${relativeScript} (auto-detected runtime: ${detected.runtime})`,
        );
        continue;
      }

      if (isMcpArchiveFileName(safeName)) {
        if (file.encoding !== 'base64') {
          throw new Error(
            `"${safeName}" arrived as text and is corrupted. Re-upload it from the app (archives are sent as binary).`,
          );
        }
        const rawBytes = Buffer.from(file.content, 'base64');
        const entries = extractArchiveEntries(rawBytes, safeName);

        // Derive clean server identity from package.json name or zip filename
        const pkgEntry = entries.find((e) => e.relPath.toLowerCase() === 'package.json');
        type ZipPkgJson = {
          name?: string;
          main?: string;
          scripts?: Record<string, string>;
          bin?: string | Record<string, string>;
          dependencies?: Record<string, string>;
        };
        let pkgJson: ZipPkgJson | null = null;
        if (pkgEntry) {
          try {
            pkgJson = JSON.parse(pkgEntry.data.toString('utf8')) as ZipPkgJson;
          } catch {
            pkgJson = null;
          }
        }

        const fallbackBase = safeName
          .replace(/\.(?:zip|tgz|tar\.gz|tar)$/i, '')
          .replace(/[_-]+\d+[_-]*$/i, '')
          .replace(/-v?\d+(?:\.\d+)*$/i, '');
        const serverName = (pkgJson?.name?.trim() || fallbackBase || 'mcp-bundle').slice(0, 80);
        const id = `mcp-zip-${sanitizeToolIdentifier(serverName)}`;
        const serverDir = resolve(this.vault.mcpServersDir, id);
        if (!existsSync(serverDir)) {
          mkdirSync(serverDir, { recursive: true });
        }

        const textFiles: Array<{ relPath: string; content: string }> = [];
        for (const entry of entries) {
          const destFile = resolve(serverDir, entry.relPath);
          if (!destFile.startsWith(`${serverDir}${sep}`)) {
            throw new Error(`Unsafe archive entry path blocked: ${entry.relPath}`);
          }
          const parent = dirname(destFile);
          if (!existsSync(parent)) {
            mkdirSync(parent, { recursive: true });
          }
          writeFileSync(destFile, entry.data);
          if (/\.(?:js|mjs|cjs|ts|tsx|py|json|yml|yaml|md|env|example)$/i.test(entry.relPath) || entry.relPath.toLowerCase().includes('.env')) {
            textFiles.push({ relPath: entry.relPath, content: entry.data.toString('utf8') });
          }
        }

        // Detect stdio entrypoint & runtime inside extracted bundle
        let runtime = 'node';
        let command = 'node';
        let args: string[] = [];
        let entryRel = '';

        const hasEntry = (p: string) => entries.some((e) => e.relPath === p);
        const normalizeRel = (p: string | undefined) => (p ?? '').trim().replace(/^\.\//, '');
        // Script commands like "node dist/index.js --stdio" or "tsx src/server.ts".
        const scriptEntry = (script: string | undefined): string | undefined => {
          const m = (script ?? '').match(/\b(?:node|tsx|ts-node|bun)\s+(?:--[\w-]+(?:=\S+)?\s+)*([^\s]+\.(?:m?js|cjs|ts))/);
          const rel = normalizeRel(m?.[1]);
          return rel && hasEntry(rel) ? rel : undefined;
        };
        const binValue =
          typeof pkgJson?.bin === 'string'
            ? pkgJson.bin
            : pkgJson?.bin && typeof pkgJson.bin === 'object'
              ? Object.values(pkgJson.bin)[0]
              : undefined;
        const jsCandidates = [
          normalizeRel(pkgJson?.main),
          normalizeRel(binValue),
          scriptEntry(pkgJson?.scripts?.stdio),
          scriptEntry(pkgJson?.scripts?.start),
          'src/index.js',
          'index.js',
          'dist/index.js',
          'build/index.js',
          'lib/index.js',
          'dist/server.js',
          'build/server.js',
          'src/server.js',
          'server.js',
          'index.mjs',
          'dist/index.mjs',
          'src/index.mjs',
        ].filter((c): c is string => Boolean(c));
        const mainCandidate = jsCandidates.find((c) => /\.(?:m?js|cjs)$/i.test(c) && hasEntry(c));
        // TypeScript-only packages (no built JS): run the source through tsx.
        const tsCandidate = mainCandidate
          ? undefined
          : [
              scriptEntry(pkgJson?.scripts?.stdio),
              scriptEntry(pkgJson?.scripts?.start),
              'src/index.ts',
              'index.ts',
              'src/server.ts',
              'server.ts',
            ].find((c): c is string => Boolean(c) && /\.ts$/i.test(c!) && hasEntry(c!));

        if (mainCandidate || tsCandidate) {
          entryRel = (mainCandidate ?? tsCandidate)!;
          const mainText = textFiles.find((t) => t.relPath === entryRel)?.content ?? '';
          const stdioScript = pkgJson?.scripts?.stdio ?? '';
          const needsStdioFlag = stdioScript.includes('--stdio') || mainText.includes('--stdio');
          const runArgs = needsStdioFlag ? [entryRel, '--stdio'] : [entryRel];
          if (mainCandidate) {
            command = 'node';
            args = runArgs;
            runtime = 'node-package';
          } else {
            command = 'npx';
            args = ['-y', 'tsx', ...runArgs];
            runtime = 'node-tsx';
          }
        } else {
          const pyEntry = detectPythonMcpEntry(
            textFiles,
            entries.map((e) => e.relPath),
          );
          if (pyEntry) {
            const pyText = textFiles.find((t) => t.relPath === pyEntry.relPath)?.content ?? '';
            const hasRequirements = entries.some((e) => e.relPath === 'requirements.txt');
            const usesUv =
              !hasRequirements &&
              (entries.some((e) => e.relPath === 'pyproject.toml') || pyText.includes('# /// script'));
            let launchArgs: string[];
            if (pyEntry.fastMcpInstance && pyEntry.moduleName) {
              // FastMCP: always serve over stdio via a generated launcher, whatever transport
              // the project's own entrypoint uses (often HTTP) and wherever it logs.
              writeFileSync(
                join(serverDir, PYTHON_LAUNCHER_FILE),
                buildFastMcpStdioLauncher(pyEntry.moduleName, pyEntry.fastMcpInstance),
              );
              entryRel = PYTHON_LAUNCHER_FILE;
              launchArgs = [PYTHON_LAUNCHER_FILE];
            } else if (pyEntry.moduleName && pyEntry.relPath.includes('/')) {
              entryRel = pyEntry.relPath;
              launchArgs = ['-m', pyEntry.moduleName];
            } else {
              entryRel = pyEntry.relPath;
              launchArgs = [pyEntry.relPath];
            }
            runtime = usesUv ? 'uv' : 'python';
            command = usesUv ? 'uv' : 'python';
            args = usesUv ? ['run', ...(launchArgs[0] === '-m' ? ['python', ...launchArgs] : launchArgs)] : launchArgs;
          } else {
            const topLevel = Array.from(new Set(entries.map((e) => e.relPath.split('/')[0]!))).slice(0, 12);
            throw new Error(
              `"${safeName}" was unpacked, but no MCP server start file was found. Expected package.json ` +
                `"main"/"bin"/"start", src/index.js, dist/index.js, src/index.ts, or a Python server.py/main.py. ` +
                `Found: ${topLevel.join(', ')}.`,
            );
          }
        }

        // Package installs run in the BACKGROUND (see startDependencySetup) so dropping a
        // package returns immediately and the rest of the app never freezes.
        const setupKind: 'node' | 'python' | null =
          command === 'node' || command === 'npx' ? 'node' : command === 'python' ? 'python' : null;
        const setupNeeded = setupKind !== null && dependenciesPending(serverDir, setupKind);
        const depNote = setupNeeded
          ? process.env.VITEST === 'true'
            ? 'packages not installed in test mode'
            : `installing ${setupKind === 'python' ? 'Python' : 'npm'} packages in the background; it connects automatically when ready`
          : null;
        const analysis = inspectExtractedProject(textFiles);
        const existing = this.getServerById(tenantId, id);
        const now = new Date().toISOString();

        this.db.db
          .prepare(
            `INSERT INTO mcp_servers (
              server_id, tenant_id, name, transport, target, command, args_json, headers_json,
              script_dir, script_file, runtime, secret_ref, env_keys_json,
              suggested_env_json, inside_apis_json, acl_scopes_json,
              tools_json, resources_json, prompts_json, catalog_apis_json, running, connected, enabled, updated_at
            ) VALUES (?, ?, ?, 'stdio', ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 1, ?)
            ON CONFLICT(server_id) DO UPDATE SET
              name = excluded.name,
              target = excluded.target,
              command = excluded.command,
              args_json = excluded.args_json,
              script_dir = excluded.script_dir,
              script_file = excluded.script_file,
              runtime = excluded.runtime,
              suggested_env_json = excluded.suggested_env_json,
              inside_apis_json = excluded.inside_apis_json,
              catalog_apis_json = CASE
                WHEN json_array_length(excluded.catalog_apis_json) > 0 THEN excluded.catalog_apis_json
                ELSE mcp_servers.catalog_apis_json
              END,
              updated_at = excluded.updated_at`,
          )
          .run(
            id,
            tenantId,
            serverName,
            `${command} ${args.join(' ')}`.trim(),
            command,
            JSON.stringify(args),
            `./mcp-servers/${id}`,
            entryRel,
            runtime,
            existing?.envFileName ?? null,
            JSON.stringify(existing?.envKeys ?? []),
            JSON.stringify(analysis.suggestedEnvKeys),
            JSON.stringify(analysis.insideApis),
            JSON.stringify(existing?.aclScopes ?? ['member', 'admin']),
            JSON.stringify(existing?.tools ?? []),
            JSON.stringify(existing?.resources ?? []),
            JSON.stringify(existing?.prompts ?? []),
            JSON.stringify(
              analysis.catalogApis.length > 0 ? analysis.catalogApis : (existing?.catalogApis ?? []),
            ),
            now,
          );

        this.evictPooledClient(`${tenantId}::${id}`);
        const saved = this.getServerById(tenantId, id)!;
        savedScripts.push({ fileName: safeName, runtime, path: `./mcp-servers/${id}` });
        importedServers.push(saved);
        summary.push(
          `Extracted "${safeName}" to ./mcp-servers/${id}/ (${runtime}, ${entries.length} files, ${
            analysis.catalogApis.length > 0
              ? `${analysis.catalogApis.length} gateway API(s) indexed`
              : `${analysis.insideApis.length} inside API(s) discovered`
          }${depNote ? `, ${depNote}` : ''})`,
        );
        if (setupNeeded && setupKind && process.env.VITEST !== 'true') {
          this.startDependencySetup(tenantId, id, serverName, serverDir, setupKind);
        }
        continue;
      }

      throw new Error(
        `Unsupported MCP drop file "${safeName}". Supported: .zip, .tar, .tar.gz, .tgz, .json, .py, .ts, .js, .mjs, .java, .env.`,
      );
    }

    // Pass 2: Encrypt dropped .env secrets inside ./.secure/mcp/<server-id>.env.enc
    if (input.envText?.trim()) {
      const formVars = parseDotEnvText(input.envText);
      if (Object.keys(formVars).length > 0) {
        envFilesToBind.push({ name: 'form.env', vars: formVars });
      }
    }
    const boundEnvKeys: string[] = [];
    for (const envEntry of envFilesToBind) {
      const keys = Object.keys(envEntry.vars);
      if (keys.length === 0) continue;

      const stem = envEntry.name.replace(/\.env$/i, '').toLowerCase();
      const matchedByStem = importedServers.find((s) =>
        s.name.toLowerCase().includes(stem) || s.id.toLowerCase().includes(stem),
      );
      const targetId =
        input.targetServerId?.trim() ||
        matchedByStem?.id ||
        importedServers[0]?.id ||
        this.listPublicServers(tenantId)[0]?.id;

      if (targetId) {
        const merged = {
          ...this.vault.readMcpEnv(targetId),
          ...envEntry.vars,
        };
        const secretRef = this.vault.writeMcpEnv(targetId, merged);
        this.db.db
          .prepare(
            `UPDATE mcp_servers SET secret_ref = ?, env_keys_json = ?, updated_at = ?
             WHERE tenant_id = ? AND server_id = ?`,
          )
          .run(secretRef, JSON.stringify(Object.keys(merged)), new Date().toISOString(), tenantId, targetId);
        const srv = this.getServerById(tenantId, targetId);
        boundEnvKeys.push(...keys);
        summary.push(
          `Encrypted ${keys.length} env key(s) from ${envEntry.name} into ./.secure/mcp/${targetId}.env.enc for "${srv?.name ?? targetId}"`,
        );
      } else {
        this.vault.writeMcpEnv('mcp-shared', envEntry.vars);
        boundEnvKeys.push(...keys);
        summary.push(
          `Encrypted ${keys.length} env key(s) in ./.secure/mcp/mcp-shared.env.enc`,
        );
      }
    }

    return {
      importedServers: importedServers.map((s) => this.getServerById(tenantId, s.id) ?? s),
      savedScripts,
      boundEnvKeys: Array.from(new Set(boundEnvKeys)),
      summary,
    };
  }

  syncImportedDataApisEnv(
    tenantId: string,
    serverId: string,
    dataApiManager: DataApiManager,
  ): number {
    const server = this.getServerById(tenantId, serverId);
    if (!server || !server.insideApis?.length) return 0;
    const srvHash = createHash('sha256').update(server.id).digest('hex').slice(0, 8);
    const hasAnyImported = dataApiManager
      .listPublicDataApis(tenantId)
      .some((d) => d.id.includes(`-${srvHash}-`));
    if (!hasAnyImported) return 0;
    return this.importInsideApisToDataApis(tenantId, serverId, dataApiManager).importedCount;
  }

  importInsideApisToDataApis(
    tenantId: string,
    serverId: string,
    dataApiManager: DataApiManager,
  ): {
    importedCount: number;
    importedNames: string[];
  } {
    const server = this.getServerById(tenantId, serverId);
    if (!server) {
      throw new Error('MCP server not found.');
    }
    const apis = server.insideApis ?? [];
    if (apis.length === 0) {
      throw new Error(`No REST or OData APIs were discovered inside "${server.name}".`);
    }

    const mcpEnv = this.vault.readMcpEnv(server.id);
    const cleanedEnv: Record<string, string> = { ...mcpEnv };
    if (cleanedEnv.SAP_SERVICE_URL) {
      cleanedEnv.SAP_SERVICE_URL = cleanedEnv.SAP_SERVICE_URL.trim()
        .replace(/\/+$/, '')
        .replace(/\/(A_[A-Za-z0-9_]+|\$metadata)$/, '');
    }

    const importedNames: string[] = [];
    const srvHash = createHash('sha256').update(server.id).digest('hex').slice(0, 8);
    for (const inside of apis) {
      const apiHash = createHash('sha256').update(`${inside.method}:${inside.path}:${inside.toolName}`).digest('hex').slice(0, 6);
      const apiId = `dapi-${srvHash}-${apiHash}-${sanitizeToolIdentifier(inside.toolName)}`.slice(0, 64);
      const effectiveUrl =
        inside.baseUrl === '{{SAP_SERVICE_URL}}' && cleanedEnv.SAP_SERVICE_URL
          ? `${cleanedEnv.SAP_SERVICE_URL}${inside.path}`
          : `${inside.baseUrl}${inside.path}`;

      const saved = dataApiManager.saveDataApi(tenantId, {
        id: apiId,
        name: inside.name,
        toolName: inside.toolName,
        description: inside.description,
        url: effectiveUrl,
        path: inside.path,
        method: inside.method,
        accessMode: inside.method === 'GET' ? 'read-only' : 'write',
        headers: inside.headers,
        queryParams: inside.queryParams,
        bodyTemplate: inside.bodyTemplate ?? '',
        paginationConfig: inside.paginationConfig ?? {
          limitParam: 'limit',
          fieldsParam: 'fields',
          cursorParam: 'cursor',
          defaultLimit: 25,
          maxLimit: 100,
        },
        syncEnabled: Boolean(inside.syncEnabled),
        syncEntityType: inside.syncEntityType ?? 'record',
        syncFieldMap: {},
        aclScopes: ['member', 'admin'],
        envSecrets: Object.keys(cleanedEnv).length > 0 ? cleanedEnv : undefined,
        enabled: true,
      });
      importedNames.push(saved.name);
    }

    return {
      importedCount: importedNames.length,
      importedNames,
    };
  }

  getToolBindings(
    ctx: CallerContext,
  ): Array<{
    server: McpServerRecord;
    tool: McpToolRecord;
    adapter: McpToolAdapter;
    declaration: ProviderToolDeclaration;
  }> {
    const userScopes = new Set(ctx.aclRoles.map((r) => r.toLowerCase()));
    const out: Array<{
      server: McpServerRecord;
      tool: McpToolRecord;
      adapter: McpToolAdapter;
      declaration: ProviderToolDeclaration;
    }> = [];

    for (const srv of this.listPublicServers(ctx.tenantId)) {
      if (!srv.enabled || !srv.connected) continue;
      const allowed =
        srv.aclScopes.length === 0 ||
        srv.aclScopes.some((s) => userScopes.has(s.toLowerCase()) || s === '*');
      if (!allowed) continue;

      for (const tool of srv.tools) {
        if (!tool.enabled) continue;
        const adapter = new McpToolAdapter(srv, tool, this, ctx);
        out.push({
          server: srv,
          tool,
          adapter,
          declaration: {
            name: sanitizeToolIdentifier(tool.name),
            description: `[MCP: ${srv.name} · ${tool.accessMode.toUpperCase()}] ${tool.description}`,
            parameters: adapter.spec.input_schema,
          },
        });
      }
    }
    return out;
  }
}
