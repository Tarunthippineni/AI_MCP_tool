import bcrypt from 'bcryptjs';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

export interface StoredUserRecord {
  id: string;
  tenantId?: string;
  username: string;
  email: string;
  name: string;
  role: string;
  aclRoles?: string[];
  avatarUrl: string;
  passwordSalt: string;
  passwordHash: string;
  pinSalt?: string;
  pinHash?: string;
  preferences: {
    theme: 'light' | 'dark';
    defaultView: 'workspace' | 'settings';
    autoOpenMini: boolean;
    systemInstruction: string;
    hitlConfirmMutations?: boolean;
  };
  createdAt: string;
  lastLoginAt?: string;
}

export interface StoredSessionRecord {
  token: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
}

export type AiProviderType =
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'groq'
  | 'mistral'
  | 'openrouter'
  | 'ollama'
  | 'custom';

export interface StoredAiProviderRecord {
  id: string;
  label: string;
  provider: AiProviderType;
  apiKey: string;
  baseUrl?: string;
  activeModel: string;
  availableModels: string[];
  enabled: boolean;
  connected: boolean;
  lastValidatedAt?: string;
  lastError?: string;
}

export type HttpMethodType = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

export interface StoredDataApiRecord {
  id: string;
  name: string;
  toolName: string;
  description: string;
  url: string;
  method: HttpMethodType;
  headers: Array<{ key: string; value: string }>;
  queryParams: Array<{ key: string; value: string }>;
  bodyTemplate: string;
  envSecrets: Record<string, string>;
  enabled: boolean;
  connected: boolean;
  lastStatus?: number;
  lastTestedAt?: string;
  lastError?: string;
}

export interface StoredMcpToolRecord {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  enabled: boolean;
}

export interface StoredMcpServerRecord {
  id: string;
  name: string;
  transport: 'sse' | 'stdio' | 'http';
  target: string;
  command?: string;
  args?: string[];
  headers?: Record<string, string>;
  scriptFile?: string;
  runtime?: string;
  envFileName?: string;
  envKeys: string[];
  connected: boolean;
  enabled: boolean;
  tools: StoredMcpToolRecord[];
  lastTestedAt?: string;
  lastError?: string;
}

export interface VaultState {
  users: StoredUserRecord[];
  sessions: StoredSessionRecord[];
  providers: StoredAiProviderRecord[];
  activeProviderId: string | null;
  dataApis: StoredDataApiRecord[];
  mcpServers: StoredMcpServerRecord[];
  ragContext: string;
}

export interface EncryptedEnvelope {
  v: 1;
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  data: string;
}

export interface VaultStatusInfo {
  encryptedAtRest: boolean;
  algorithm: 'aes-256-gcm';
  secureFolder: '.secure';
  masterKeySource: 'environment' | 'local-dev-keyfile';
}

export function createDefaultVaultState(): VaultState {
  return {
    users: [],
    sessions: [],
    providers: [],
    activeProviderId: null,
    dataApis: [],
    mcpServers: [],
    ragContext:
      'Use Mediator-RAG (search_mediator_knowledge) for synced/historical knowledge, Data APIs for live REST endpoints, and MCP tools for live external systems.',
  };
}

export function maskSecretValue(secret: string): string {
  const s = secret.trim();
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

export function parseDotEnvText(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key) {
      result[key] = val;
    }
  }
  return result;
}

export function formatDotEnvText(vars: Record<string, string>): string {
  return Object.entries(vars)
    .filter(([k]) => k.trim().length > 0)
    .map(([k, v]) => {
      const safeKey = k.trim().replace(/[^A-Za-z0-9_]/g, '_');
      const needsQuotes = /[\s#"']/.test(v);
      const safeVal = needsQuotes ? `"${v.replace(/"/g, '\\"')}"` : v;
      return `${safeKey}=${safeVal}`;
    })
    .join('\n');
}

export function hashPasswordBcrypt(secret: string): string {
  return bcrypt.hashSync(secret, 10);
}

export function verifyPasswordBcrypt(secret: string, expectedHash: string): boolean {
  if (!expectedHash) return false;
  return bcrypt.compareSync(secret, expectedHash);
}

export function isBcryptHash(hash: string): boolean {
  return /^\$2[aby]\$\d{2}\$/.test(hash);
}

export function verifyLegacyScryptHash(
  secret: string,
  salt: string,
  expectedHash: string,
): boolean {
  if (!salt || !expectedHash) return false;
  const candidate = scryptSync(secret, salt, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  if (candidate.length !== expected.length) return false;
  return timingSafeEqual(candidate, expected);
}

export function hashSecret(secret: string): { salt: string; hash: string } {
  return { salt: 'bcrypt', hash: hashPasswordBcrypt(secret) };
}

export function verifySecretHash(secret: string, salt: string, expectedHash: string): boolean {
  if (!expectedHash) return false;
  if (isBcryptHash(expectedHash)) {
    return verifyPasswordBcrypt(secret, expectedHash);
  }
  return verifyLegacyScryptHash(secret, salt, expectedHash);
}

export function generateSessionToken(): string {
  return randomBytes(32).toString('hex');
}

function sanitizeVaultSegment(segment: string): string {
  const cleaned = basename(segment).replace(/[^A-Za-z0-9._-]/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('Invalid vault path segment.');
  }
  return cleaned;
}

export class SecurityVault {
  readonly baseDir: string;
  readonly secureDir: string;
  readonly mcpServersDir: string;
  readonly dataDir: string;
  private readonly keyFilePath: string;
  private readonly legacyVaultFilePath: string;
  private state: VaultState;

  constructor(baseDir = process.cwd()) {
    this.baseDir = resolve(baseDir);
    this.secureDir = join(this.baseDir, '.secure');
    this.mcpServersDir = join(this.baseDir, 'mcp-servers');
    this.dataDir = join(this.baseDir, 'data');
    this.keyFilePath = join(this.secureDir, 'vault.key');
    this.legacyVaultFilePath = join(this.secureDir, 'vault.enc.json');
    this.ensureDirectories();
    this.state = this.loadLegacyStateFromDisk();
  }

  private ensureDirectories() {
    for (const dir of [
      this.secureDir,
      join(this.secureDir, 'auth'),
      join(this.secureDir, 'providers'),
      join(this.secureDir, 'data-apis'),
      join(this.secureDir, 'mcp'),
    ]) {
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
    }
    if (!existsSync(this.mcpServersDir)) {
      mkdirSync(this.mcpServersDir, { recursive: true });
    }
    if (!existsSync(this.dataDir)) {
      mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    }
  }

  private resolveSafeSecurePath(...segments: string[]): string {
    const safeSegments = segments.map((s) => sanitizeVaultSegment(s));
    const target = resolve(this.secureDir, ...safeSegments);
    if (!target.startsWith(`${this.secureDir}${sep}`)) {
      throw new Error('Vault path escaped isolated .secure directory.');
    }
    return target;
  }

  getMasterKeySource(): 'environment' | 'local-dev-keyfile' {
    return process.env.APP_VAULT_MASTER_KEY?.trim() ? 'environment' : 'local-dev-keyfile';
  }

  getVaultStatus(): VaultStatusInfo {
    return {
      encryptedAtRest: true,
      algorithm: 'aes-256-gcm',
      secureFolder: '.secure',
      masterKeySource: this.getMasterKeySource(),
    };
  }

  private resolveEncryptionKey(): Buffer {
    const envMaster = process.env.APP_VAULT_MASTER_KEY?.trim();
    if (envMaster) {
      return createHash('sha256').update(envMaster).digest();
    }

    this.ensureDirectories();
    if (existsSync(this.keyFilePath)) {
      const hex = readFileSync(this.keyFilePath, 'utf8').trim();
      const buf = Buffer.from(hex, 'hex');
      if (buf.length === 32) return buf;
    }

    const freshKey = randomBytes(32);
    writeFileSync(this.keyFilePath, freshKey.toString('hex'), { encoding: 'utf8', mode: 0o600 });
    return freshKey;
  }

  encryptJson(payload: unknown): EncryptedEnvelope {
    const key = this.resolveEncryptionKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const serialized = JSON.stringify(payload);
    const encrypted = Buffer.concat([cipher.update(serialized, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      v: 1,
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: encrypted.toString('base64'),
    };
  }

  decryptJson<T>(envelope: EncryptedEnvelope): T {
    const key = this.resolveEncryptionKey();
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(envelope.data, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    return JSON.parse(decrypted) as T;
  }

  writeEncryptedSecret(segments: string[], payload: unknown): string {
    this.ensureDirectories();
    const fullPath = this.resolveSafeSecurePath(...segments);
    const parent = dirname(fullPath);
    if (!existsSync(parent)) {
      mkdirSync(parent, { recursive: true, mode: 0o700 });
    }
    const envelope = this.encryptJson(payload);
    writeFileSync(fullPath, JSON.stringify(envelope, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    return segments.join('/');
  }

  readEncryptedSecret<T>(segments: string[]): T | null {
    const fullPath = this.resolveSafeSecurePath(...segments);
    if (!existsSync(fullPath)) return null;
    try {
      const raw = readFileSync(fullPath, 'utf8');
      const envelope = JSON.parse(raw) as EncryptedEnvelope;
      return this.decryptJson<T>(envelope);
    } catch {
      return null;
    }
  }

  deleteEncryptedSecret(segments: string[]): void {
    try {
      const fullPath = this.resolveSafeSecurePath(...segments);
      if (existsSync(fullPath)) {
        unlinkSync(fullPath);
      }
    } catch {
      // Ignore invalid or absent paths
    }
  }

  getOrCreateJwtSecret(): string {
    const fromEnv = process.env.APP_JWT_SECRET?.trim();
    if (fromEnv) return fromEnv;

    const existing = this.readEncryptedSecret<{ secret?: string }>(['auth', 'jwt.key.enc']);
    if (existing?.secret) return existing.secret;

    const fresh = randomBytes(48).toString('hex');
    this.writeEncryptedSecret(['auth', 'jwt.key.enc'], {
      secret: fresh,
      createdAt: new Date().toISOString(),
    });
    return fresh;
  }

  writeProviderKey(tenantId: string, providerId: string, apiKey: string): string {
    return this.writeEncryptedSecret(['providers', tenantId, `${providerId}.key.enc`], { apiKey });
  }

  readProviderKey(tenantId: string, providerId: string): string {
    const decoded = this.readEncryptedSecret<{ apiKey?: string }>([
      'providers',
      tenantId,
      `${providerId}.key.enc`,
    ]);
    return decoded?.apiKey ?? '';
  }

  deleteProviderKey(tenantId: string, providerId: string): void {
    this.deleteEncryptedSecret(['providers', tenantId, `${providerId}.key.enc`]);
  }

  writeDataApiEnv(tenantId: string, apiId: string, vars: Record<string, string>): string {
    return this.writeEncryptedSecret(['data-apis', tenantId, `${apiId}.env.enc`], vars);
  }

  readDataApiEnv(tenantId: string, apiId: string): Record<string, string> {
    return (
      this.readEncryptedSecret<Record<string, string>>([
        'data-apis',
        tenantId,
        `${apiId}.env.enc`,
      ]) ?? {}
    );
  }

  deleteDataApiEnv(tenantId: string, apiId: string): void {
    this.deleteEncryptedSecret(['data-apis', tenantId, `${apiId}.env.enc`]);
  }

  writeMcpEnv(serverId: string, vars: Record<string, string>): string {
    return this.writeEncryptedSecret(['mcp', `${serverId}.env.enc`], vars);
  }

  readMcpEnv(serverId: string): Record<string, string> {
    return this.readEncryptedSecret<Record<string, string>>(['mcp', `${serverId}.env.enc`]) ?? {};
  }

  deleteMcpEnv(serverId: string): void {
    this.deleteEncryptedSecret(['mcp', `${serverId}.env.enc`]);
  }

  /**
   * Encrypted replacement for legacy `.env` files inside `./.secure/`.
   * Always encrypts at rest with AES-256-GCM (`*.env.enc`), never plaintext `.env`.
   */
  writeSecureEnvFile(fileName: string, vars: Record<string, string>): string {
    const safeName = sanitizeVaultSegment(fileName).replace(/\.env(?:\.enc)?$/i, '');
    const encFileName = `${safeName}.env.enc`;
    this.writeEncryptedSecret(['mcp', encFileName], vars);
    return encFileName;
  }

  readSecureEnvFile(fileName: string): Record<string, string> {
    const safeName = sanitizeVaultSegment(fileName);
    const encName = safeName.endsWith('.enc') ? safeName : `${safeName}.enc`;
    const fromMcp = this.readEncryptedSecret<Record<string, string>>(['mcp', encName]);
    if (fromMcp) return fromMcp;
    const fromRoot = this.readEncryptedSecret<Record<string, string>>([encName]);
    if (fromRoot) return fromRoot;
    return {};
  }

  /**
   * Reads legacy `./.secure/vault.enc.json` and any plaintext `./.secure/*.env` files
   * once for non-destructive migration, then removes legacy plaintext `.env` files.
   */
  consumeLegacyMigrationAssets(): {
    legacyState: Partial<VaultState> | null;
    legacyEnvFiles: Record<string, Record<string, string>>;
  } {
    let legacyState: Partial<VaultState> | null = null;
    if (existsSync(this.legacyVaultFilePath)) {
      try {
        const raw = readFileSync(this.legacyVaultFilePath, 'utf8');
        const envelope = JSON.parse(raw) as EncryptedEnvelope;
        legacyState = this.decryptJson<Partial<VaultState>>(envelope);
      } catch {
        legacyState = null;
      }
    }

    const legacyEnvFiles: Record<string, Record<string, string>> = {};
    if (existsSync(this.secureDir)) {
      for (const entry of readdirSync(this.secureDir)) {
        if (entry.endsWith('.env')) {
          const full = join(this.secureDir, entry);
          try {
            const parsed = parseDotEnvText(readFileSync(full, 'utf8'));
            legacyEnvFiles[entry] = parsed;
            rmSync(full, { force: true });
          } catch {
            // Ignore unreadable legacy env
          }
        }
      }
    }

    return { legacyState, legacyEnvFiles };
  }

  private loadLegacyStateFromDisk(): VaultState {
    if (!existsSync(this.legacyVaultFilePath)) {
      return createDefaultVaultState();
    }
    try {
      const raw = readFileSync(this.legacyVaultFilePath, 'utf8');
      const envelope = JSON.parse(raw) as EncryptedEnvelope;
      const decoded = this.decryptJson<Partial<VaultState>>(envelope);
      return {
        ...createDefaultVaultState(),
        ...decoded,
        users: Array.isArray(decoded.users) ? decoded.users : [],
        sessions: Array.isArray(decoded.sessions) ? decoded.sessions : [],
        providers: Array.isArray(decoded.providers) ? decoded.providers : [],
        dataApis: Array.isArray(decoded.dataApis) ? decoded.dataApis : [],
        mcpServers: Array.isArray(decoded.mcpServers) ? decoded.mcpServers : [],
      };
    } catch {
      return createDefaultVaultState();
    }
  }

  private persistLegacyState(nextState: VaultState) {
    this.ensureDirectories();
    const encrypted = this.encryptJson(nextState);
    writeFileSync(this.legacyVaultFilePath, JSON.stringify(encrypted, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  getState(): VaultState {
    return this.state;
  }

  updateState(mutator: (draft: VaultState) => void): VaultState {
    mutator(this.state);
    this.persistLegacyState(this.state);
    return this.state;
  }

  syncDataApisDotEnv() {
    const merged: Record<string, string> = {};
    for (const api of this.state.dataApis) {
      for (const [k, v] of Object.entries(api.envSecrets ?? {})) {
        if (k.trim() && v.trim()) {
          merged[k.trim()] = v;
        }
      }
    }
    this.writeEncryptedSecret(['data-apis', 'legacy-merged.env.enc'], merged);
  }
}
