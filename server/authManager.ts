import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import type { CallerContext } from './contracts.js';
import { DEFAULT_TENANT_ID, type WorkspaceDb } from './db.js';
import {
  hashPasswordBcrypt,
  isBcryptHash,
  verifyLegacyScryptHash,
  verifyPasswordBcrypt,
  type SecurityVault,
  type VaultStatusInfo,
} from './securityVault.js';

export interface PublicUserProfile {
  id: string;
  tenantId: string;
  username: string;
  email: string;
  name: string;
  role: string;
  aclRoles: string[];
  avatarUrl: string;
  hasPin: boolean;
  preferences: {
    theme: 'light' | 'dark';
    defaultView: 'workspace' | 'settings';
    autoOpenMini: boolean;
    systemInstruction: string;
    hitlConfirmMutations: boolean;
    /** Chat background image: an https:// URL or a base64 image data URI. Empty = no wallpaper. */
    chatWallpaperUrl: string;
  };
  vaultStatus: VaultStatusInfo;
  createdAt: string;
  lastLoginAt?: string;
}

export interface SessionSummaryDto {
  sessionId: string;
  authMethod: string;
  userAgent: string;
  ipAddress: string;
  status: string;
  lastActiveAt: string;
  createdAt: string;
  expiresAt: string;
  isCurrent: boolean;
}

export interface AuthenticatedContext {
  user: PublicUserProfile;
  caller: CallerContext;
  sessionId: string;
  tokenJti: string;
}

export const LoginSchema = z.object({
  identifier: z.string().min(1, 'Enter your email or username.'),
  password: z.string().min(1, 'Enter your password.'),
});

export const PinLoginSchema = z.object({
  identifier: z.string().optional(),
  pin: z.string().min(4, 'PIN must be at least 4 characters.').max(12),
});

export const RegisterSchema = z.object({
  email: z.string().email('Enter a valid email address.'),
  username: z.string().min(2).max(40),
  name: z.string().min(2).max(80),
  role: z.string().max(80).optional().default('AI Engineer'),
  tenantName: z.string().max(64).optional(),
  password: z.string().min(6, 'Password must be at least 6 characters.'),
  pin: z.string().min(4).max(12).optional(),
});

export const OAuthExchangeSchema = z.object({
  provider: z.enum(['oidc', 'google', 'microsoft', 'github', 'okta']).default('oidc'),
  idToken: z.string().min(10, 'OAuth token is required.'),
});

export const UpdateProfileSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  email: z.string().email().optional(),
  username: z.string().min(2).max(40).optional(),
  role: z.string().min(1).max(80).optional(),
  avatarUrl: z.string().max(2048).optional(),
  preferences: z
    .object({
      theme: z.enum(['light', 'dark']).optional(),
      defaultView: z.enum(['workspace', 'settings']).optional(),
      autoOpenMini: z.boolean().optional(),
      systemInstruction: z.string().max(4000).optional(),
      hitlConfirmMutations: z.boolean().optional(),
      // Generous cap for a locally-picked image encoded as base64 (~6MB of base64 text covers a
      // multi-megabyte photo); a plain https:// URL is of course far smaller than this.
      chatWallpaperUrl: z.string().max(6_000_000).optional(),
    })
    .optional(),
  newPin: z.string().min(4).max(12).optional(),
  clearPin: z.boolean().optional(),
  currentPassword: z.string().optional(),
  newPassword: z.string().min(6).optional(),
});

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_COOKIE_NAME = 'ai_chat_session';

interface DbUserRow {
  user_id: string;
  tenant_id: string;
  username: string;
  email: string;
  name: string;
  job_title: string;
  acl_roles_json: string;
  avatar_url: string;
  password_hash: string;
  pin_hash: string | null;
  preferences_json: string;
  created_at: string;
  last_login_at: string | null;
}

interface JwtClaims {
  sub: string;
  tenant_id: string;
  acl_roles: string[];
  jti: string;
  sid: string;
  iat: number;
  exp: number;
}

export function sanitizeAvatarUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  throw new Error('Avatar URL must use https://, http://, or a safe base64 image data URI.');
}

/** Same accepted shapes as an avatar image, worded for the chat-wallpaper setting. */
export function sanitizeWallpaperUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  throw new Error('Wallpaper must be an https:// image URL or a picture chosen from your device.');
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input: string): string {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64').toString('utf8');
}

function signJwtHs256(claims: JwtClaims, secret: string): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64UrlEncode(JSON.stringify(claims));
  const sig = createHmac('sha256', secret).update(`${header}.${payload}`).digest();
  return `${header}.${payload}.${base64UrlEncode(sig)}`;
}

function verifyJwtHs256(token: string, secret: string): JwtClaims | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts as [string, string, string];
  const expected = base64UrlEncode(
    createHmac('sha256', secret).update(`${header}.${payload}`).digest(),
  );
  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const claims = JSON.parse(base64UrlDecode(payload)) as JwtClaims;
    if (!claims.sub || !claims.jti || !claims.tenant_id) return null;
    if (claims.exp && claims.exp * 1000 <= Date.now()) return null;
    return claims;
  } catch {
    return null;
  }
}

function verifyStoredSecretAndUpgrade(
  candidate: string,
  storedHash: string,
  onUpgrade: (bcryptHash: string) => void,
): boolean {
  if (!storedHash) return false;
  if (isBcryptHash(storedHash)) {
    return verifyPasswordBcrypt(candidate, storedHash);
  }
  if (storedHash.startsWith('scrypt:')) {
    const [, salt, hex] = storedHash.split(':');
    if (salt && hex && verifyLegacyScryptHash(candidate, salt, hex)) {
      onUpgrade(hashPasswordBcrypt(candidate));
      return true;
    }
  }
  return false;
}

export function parseSessionTokenFromRequest(req: IncomingMessage): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }

  const headerToken = req.headers['x-session-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }

  const cookieHeader = req.headers.cookie;
  if (typeof cookieHeader === 'string' && cookieHeader.length > 0) {
    for (const part of cookieHeader.split(';')) {
      const eqIdx = part.indexOf('=');
      if (eqIdx <= 0) continue;
      const k = part.slice(0, eqIdx).trim();
      const v = part.slice(eqIdx + 1).trim();
      if (k === SESSION_COOKIE_NAME && v) {
        return decodeURIComponent(v);
      }
    }
  }
  return null;
}

export function extractRequestMetadata(req?: IncomingMessage): {
  userAgent: string;
  ipAddress: string;
} {
  if (!req) return { userAgent: '', ipAddress: '' };
  const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 180) : '';
  const fwd = typeof req.headers['x-forwarded-for'] === 'string' ? req.headers['x-forwarded-for'].split(',')[0]?.trim() : '';
  const ip = fwd || req.socket?.remoteAddress || '127.0.0.1';
  return { userAgent: ua, ipAddress: ip };
}

export class AuthManager {
  constructor(
    private readonly vault: SecurityVault,
    private readonly db: WorkspaceDb,
  ) {
    this.ensureDefaultAccount();
  }

  private toPublicProfile(row: DbUserRow): PublicUserProfile {
    let aclRoles = ['member'];
    try {
      const parsed = JSON.parse(row.acl_roles_json) as unknown;
      if (Array.isArray(parsed)) {
        aclRoles = parsed.map((r) => String(r));
      }
    } catch {
      aclRoles = ['member'];
    }

    let prefs = {
      theme: 'light' as 'light' | 'dark',
      defaultView: 'workspace' as 'workspace' | 'settings',
      autoOpenMini: false,
      systemInstruction:
        'You are a versatile AI Assistant. Route historical questions to Mediator-RAG and live lookups or mutations to Data APIs and MCP tools.',
      hitlConfirmMutations: true,
      chatWallpaperUrl: '',
    };
    try {
      const parsed = JSON.parse(row.preferences_json) as Partial<typeof prefs>;
      prefs = {
        ...prefs,
        ...parsed,
        hitlConfirmMutations: parsed.hitlConfirmMutations ?? true,
        chatWallpaperUrl: parsed.chatWallpaperUrl ?? '',
      };
    } catch {
      // keep defaults
    }

    return {
      id: row.user_id,
      tenantId: row.tenant_id,
      username: row.username,
      email: row.email,
      name: row.name,
      role: row.job_title,
      aclRoles,
      avatarUrl: row.avatar_url,
      hasPin: Boolean(row.pin_hash),
      preferences: prefs,
      vaultStatus: this.vault.getVaultStatus(),
      createdAt: row.created_at,
      lastLoginAt: row.last_login_at ?? undefined,
    };
  }

  private ensureDefaultAccount() {
    const countRow = this.db.db.prepare('SELECT COUNT(*) AS cnt FROM users').get() as { cnt: number };
    if (countRow.cnt > 0) return;

    const email = (process.env.DEFAULT_ADMIN_EMAIL || 'admin@workspace.local').trim().toLowerCase();
    const username = (process.env.DEFAULT_ADMIN_USERNAME || 'admin').trim().toLowerCase();
    const password = process.env.DEFAULT_ADMIN_PASSWORD || 'admin1234';
    const pin = process.env.DEFAULT_ADMIN_PIN || '1234';
    const now = new Date().toISOString();

    const pwHash = hashPasswordBcrypt(password);
    const pinHash = hashPasswordBcrypt(pin);
    const defaultPrefs = {
      theme: 'light',
      defaultView: 'workspace',
      autoOpenMini: false,
      hitlConfirmMutations: true,
      systemInstruction:
        'You are a versatile AI Assistant with access to Mediator-RAG, live Data APIs, and MCP tools. Be clear, accurate, and format multi-record outputs in clean Markdown tables.',
    };

    this.db.db
      .prepare(
        `INSERT INTO users (
          user_id, tenant_id, username, email, name, job_title, acl_roles_json,
          avatar_url, password_hash, pin_hash, preferences_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)`,
      )
      .run(
        'usr-admin-1',
        DEFAULT_TENANT_ID,
        username,
        email,
        'Alex Morgan',
        'AI Systems Architect',
        JSON.stringify(['admin', 'operator', 'member']),
        pwHash,
        pinHash,
        JSON.stringify(defaultPrefs),
        now,
      );

    this.db.db
      .prepare(
        `INSERT OR IGNORE INTO tenant_settings (tenant_id, rag_context, updated_at)
         VALUES (?, ?, ?)`,
      )
      .run(
        DEFAULT_TENANT_ID,
        'Use Mediator-RAG (search_mediator_knowledge) for synced/historical knowledge, Data APIs for live REST endpoints, and MCP tools for external systems.',
        now,
      );
  }

  private issueJwtSession(
    row: DbUserRow,
    authMethod: 'password' | 'pin' | 'oauth' | 'register',
    meta?: { userAgent: string; ipAddress: string },
  ): { user: PublicUserProfile; sessionToken: string } {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + SESSION_TTL_MS;
    const expiresIso = new Date(expiresAtMs).toISOString();
    const sessionId = `sess-${randomBytes(12).toString('hex')}`;
    const tokenJti = randomBytes(24).toString('hex');

    let aclRoles: string[] = ['member'];
    try {
      aclRoles = JSON.parse(row.acl_roles_json) as string[];
    } catch {
      aclRoles = ['member'];
    }

    const secret = this.vault.getOrCreateJwtSecret();
    const jwt = signJwtHs256(
      {
        sub: row.user_id,
        tenant_id: row.tenant_id,
        acl_roles: aclRoles,
        jti: tokenJti,
        sid: sessionId,
        iat: Math.floor(nowMs / 1000),
        exp: Math.floor(expiresAtMs / 1000),
      },
      secret,
    );
    const tokenHash = createHash('sha256').update(jwt).digest('hex');

    // Clean up expired sessions for this user and persist new session
    this.db.db
      .prepare(`DELETE FROM sessions WHERE expires_at <= ?`)
      .run(nowIso);

    this.db.db
      .prepare(
        `INSERT INTO sessions (
          session_id, user_id, tenant_id, token_jti, token_hash, auth_method,
          user_agent, ip_address, status, last_active_at, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .run(
        sessionId,
        row.user_id,
        row.tenant_id,
        tokenJti,
        tokenHash,
        authMethod,
        meta?.userAgent ?? '',
        meta?.ipAddress ?? '',
        nowIso,
        nowIso,
        expiresIso,
      );

    this.db.db
      .prepare('UPDATE users SET last_login_at = ? WHERE user_id = ?')
      .run(nowIso, row.user_id);

    const refreshed = this.db.db
      .prepare('SELECT * FROM users WHERE user_id = ?')
      .get(row.user_id) as unknown as DbUserRow;

    return {
      user: this.toPublicProfile(refreshed),
      sessionToken: jwt,
    };
  }

  loginWithPassword(
    identifier: string,
    password: string,
    meta?: { userAgent: string; ipAddress: string },
  ): { user: PublicUserProfile; sessionToken: string } {
    const norm = identifier.trim().toLowerCase();
    const row = this.db.db
      .prepare('SELECT * FROM users WHERE lower(email) = ? OR lower(username) = ?')
      .get(norm, norm) as DbUserRow | undefined;

    const ok =
      row &&
      verifyStoredSecretAndUpgrade(password, row.password_hash, (upgraded) => {
        this.db.db
          .prepare('UPDATE users SET password_hash = ? WHERE user_id = ?')
          .run(upgraded, row.user_id);
      });

    if (!row || !ok) {
      throw new Error('Invalid email/username or password.');
    }

    return this.issueJwtSession(row, 'password', meta);
  }

  loginWithPin(
    pin: string,
    identifier?: string,
    meta?: { userAgent: string; ipAddress: string },
  ): { user: PublicUserProfile; sessionToken: string } {
    const norm = (identifier ?? '').trim().toLowerCase();
    const candidates = (norm
      ? this.db.db
          .prepare('SELECT * FROM users WHERE lower(email) = ? OR lower(username) = ?')
          .all(norm, norm)
      : this.db.db.prepare('SELECT * FROM users').all()) as unknown as DbUserRow[];

    const match = candidates.find(
      (u) =>
        u.pin_hash &&
        verifyStoredSecretAndUpgrade(pin, u.pin_hash, (upgraded) => {
          this.db.db
            .prepare('UPDATE users SET pin_hash = ? WHERE user_id = ?')
            .run(upgraded, u.user_id);
        }),
    );

    if (!match) {
      throw new Error('Invalid local quick-unlock PIN.');
    }

    return this.issueJwtSession(match, 'pin', meta);
  }

  registerUser(
    input: z.infer<typeof RegisterSchema>,
    meta?: { userAgent: string; ipAddress: string },
  ): { user: PublicUserProfile; sessionToken: string } {
    const normEmail = input.email.trim().toLowerCase();
    const normUsername = input.username.trim().toLowerCase();
    const existing = this.db.db
      .prepare('SELECT 1 FROM users WHERE lower(email) = ? OR lower(username) = ?')
      .get(normEmail, normUsername);

    if (existing) {
      throw new Error('An account with that email or username already exists.');
    }

    const userId = `usr-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const tenantSlug = input.tenantName?.trim()
      ? `tenant-${input.tenantName
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 24)}-${randomBytes(2).toString('hex')}`
      : `tenant-${normUsername.replace(/[^a-z0-9]+/g, '-').slice(0, 18)}-${randomBytes(2).toString('hex')}`;

    const now = new Date().toISOString();
    const pwHash = hashPasswordBcrypt(input.password);
    const pinHash = input.pin ? hashPasswordBcrypt(input.pin) : null;
    const prefs = {
      theme: 'light',
      defaultView: 'workspace',
      autoOpenMini: false,
      hitlConfirmMutations: true,
      systemInstruction:
        'You are a versatile AI Assistant with access to Mediator-RAG, live Data APIs, and MCP tools. Be clear, accurate, and format multi-record outputs in clean Markdown tables.',
    };

    this.db.db
      .prepare(
        `INSERT INTO users (
          user_id, tenant_id, username, email, name, job_title, acl_roles_json,
          avatar_url, password_hash, pin_hash, preferences_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)`,
      )
      .run(
        userId,
        tenantSlug,
        normUsername,
        normEmail,
        input.name.trim(),
        input.role.trim() || 'AI Engineer',
        JSON.stringify(['admin', 'member']),
        pwHash,
        pinHash,
        JSON.stringify(prefs),
        now,
      );

    this.db.db
      .prepare(
        `INSERT OR IGNORE INTO tenant_settings (tenant_id, rag_context, updated_at)
         VALUES (?, ?, ?)`,
      )
      .run(
        tenantSlug,
        'Use Mediator-RAG (search_mediator_knowledge) for synced/historical knowledge, Data APIs for live REST endpoints, and MCP tools for external systems.',
        now,
      );

    const row = this.db.db
      .prepare('SELECT * FROM users WHERE user_id = ?')
      .get(userId) as unknown as DbUserRow;

    return this.issueJwtSession(row, 'register', meta);
  }

  exchangeOAuthToken(
    input: z.infer<typeof OAuthExchangeSchema>,
    meta?: { userAgent: string; ipAddress: string },
  ): { user: PublicUserProfile; sessionToken: string } {
    const sharedSecret = process.env.APP_OAUTH_SHARED_SECRET?.trim();
    if (!sharedSecret) {
      throw new Error(
        'OAuth/OIDC token exchange is disabled because APP_OAUTH_SHARED_SECRET is not configured.',
      );
    }
    const claims = verifyJwtHs256(input.idToken, sharedSecret) as
      | (JwtClaims & { email?: string; name?: string })
      | null;
    if (!claims || !claims.email) {
      throw new Error('Invalid or expired OAuth/OIDC identity token.');
    }

    const normEmail = claims.email.trim().toLowerCase();
    let row = this.db.db
      .prepare('SELECT * FROM users WHERE lower(email) = ?')
      .get(normEmail) as DbUserRow | undefined;

    if (!row) {
      const usernameBase = normEmail.split('@')[0]?.replace(/[^a-z0-9_]/gi, '_') || 'oauth_user';
      const uniqueUsername = `${usernameBase}_${randomBytes(2).toString('hex')}`;
      this.registerUser(
        {
          email: normEmail,
          username: uniqueUsername,
          name: claims.name?.trim() || usernameBase,
          role: 'OAuth Workspace Member',
          password: randomBytes(18).toString('hex'),
        },
        meta,
      );
      row = this.db.db
        .prepare('SELECT * FROM users WHERE lower(email) = ?')
        .get(normEmail) as unknown as DbUserRow;
    }

    return this.issueJwtSession(row, 'oauth', meta);
  }

  validateRequestToken(token: string | null): AuthenticatedContext | null {
    if (!token) return null;
    const nowIso = new Date().toISOString();

    const secret = this.vault.getOrCreateJwtSecret();
    const claims = verifyJwtHs256(token, secret);

    let sessionRow:
      | {
          session_id: string;
          user_id: string;
          tenant_id: string;
          token_jti: string;
          status: string;
          expires_at: string;
          revoked_at: string | null;
        }
      | undefined;

    if (claims) {
      sessionRow = this.db.db
        .prepare(
          `SELECT session_id, user_id, tenant_id, token_jti, status, expires_at, revoked_at
           FROM sessions WHERE token_jti = ? AND user_id = ?`,
        )
        .get(claims.jti, claims.sub) as typeof sessionRow;
    } else {
      const tokenHash = createHash('sha256').update(token).digest('hex');
      sessionRow = this.db.db
        .prepare(
          `SELECT session_id, user_id, tenant_id, token_jti, status, expires_at, revoked_at
           FROM sessions WHERE token_hash = ?`,
        )
        .get(tokenHash) as typeof sessionRow;
    }

    if (
      !sessionRow ||
      sessionRow.revoked_at ||
      sessionRow.status === 'revoked' ||
      new Date(sessionRow.expires_at).getTime() <= Date.now()
    ) {
      return null;
    }

    const userRow = this.db.db
      .prepare('SELECT * FROM users WHERE user_id = ? AND tenant_id = ?')
      .get(sessionRow.user_id, sessionRow.tenant_id) as DbUserRow | undefined;

    if (!userRow) return null;

    this.db.db
      .prepare('UPDATE sessions SET last_active_at = ? WHERE session_id = ?')
      .run(nowIso, sessionRow.session_id);

    const profile = this.toPublicProfile(userRow);
    return {
      user: profile,
      sessionId: sessionRow.session_id,
      tokenJti: sessionRow.token_jti,
      caller: {
        userId: profile.id,
        tenantId: profile.tenantId,
        aclRoles: profile.aclRoles,
        sessionId: sessionRow.session_id,
      },
    };
  }

  validateSession(token: string | null): PublicUserProfile | null {
    return this.validateRequestToken(token)?.user ?? null;
  }

  logout(token: string | null): void {
    const auth = this.validateRequestToken(token);
    if (!auth) return;
    const now = new Date().toISOString();
    this.db.db
      .prepare(`UPDATE sessions SET status = 'revoked', revoked_at = ? WHERE session_id = ?`)
      .run(now, auth.sessionId);
  }

  listActiveSessions(
    userId: string,
    tenantId: string,
    currentSessionId: string,
  ): SessionSummaryDto[] {
    const nowIso = new Date().toISOString();
    const rows = this.db.db
      .prepare(
        `SELECT session_id, auth_method, user_agent, ip_address, status, last_active_at, created_at, expires_at
         FROM sessions
         WHERE user_id = ? AND tenant_id = ? AND revoked_at IS NULL AND status != 'revoked' AND expires_at > ?
         ORDER BY last_active_at DESC`,
      )
      .all(userId, tenantId, nowIso) as Array<{
      session_id: string;
      auth_method: string;
      user_agent: string;
      ip_address: string;
      status: string;
      last_active_at: string;
      created_at: string;
      expires_at: string;
    }>;

    return rows.map((r) => ({
      sessionId: r.session_id,
      authMethod: r.auth_method,
      userAgent: r.user_agent || 'Workspace Client',
      ipAddress: r.ip_address || 'local',
      status: r.status,
      lastActiveAt: r.last_active_at,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      isCurrent: r.session_id === currentSessionId,
    }));
  }

  revokeSession(userId: string, tenantId: string, targetSessionId: string): boolean {
    const now = new Date().toISOString();
    const result = this.db.db
      .prepare(
        `UPDATE sessions SET status = 'revoked', revoked_at = ?
         WHERE session_id = ? AND user_id = ? AND tenant_id = ? AND revoked_at IS NULL`,
      )
      .run(now, targetSessionId, userId, tenantId);
    return Number(result.changes) > 0;
  }

  revokeOtherSessions(userId: string, tenantId: string, currentSessionId: string): number {
    const now = new Date().toISOString();
    const result = this.db.db
      .prepare(
        `UPDATE sessions SET status = 'revoked', revoked_at = ?
         WHERE user_id = ? AND tenant_id = ? AND session_id != ? AND revoked_at IS NULL`,
      )
      .run(now, userId, tenantId, currentSessionId);
    return Number(result.changes);
  }

  updateProfile(userId: string, patch: z.infer<typeof UpdateProfileSchema>): PublicUserProfile {
    const target = this.db.db
      .prepare('SELECT * FROM users WHERE user_id = ?')
      .get(userId) as DbUserRow | undefined;
    if (!target) {
      throw new Error('Authenticated user record not found.');
    }

    let nextEmail = target.email;
    if (patch.email) {
      nextEmail = patch.email.trim().toLowerCase();
      const conflict = this.db.db
        .prepare('SELECT 1 FROM users WHERE user_id != ? AND lower(email) = ?')
        .get(userId, nextEmail);
      if (conflict) throw new Error('Email is already used by another account.');
    }

    let nextUsername = target.username;
    if (patch.username) {
      nextUsername = patch.username.trim().toLowerCase();
      const conflict = this.db.db
        .prepare('SELECT 1 FROM users WHERE user_id != ? AND lower(username) = ?')
        .get(userId, nextUsername);
      if (conflict) throw new Error('Username is already taken.');
    }

    const nextName = patch.name !== undefined ? patch.name.trim() : target.name;
    const nextJobTitle = patch.role !== undefined ? patch.role.trim() : target.job_title;
    const nextAvatar =
      patch.avatarUrl !== undefined ? sanitizeAvatarUrl(patch.avatarUrl) : target.avatar_url;

    const currentPrefs = this.toPublicProfile(target).preferences;
    const nextPrefs = patch.preferences
      ? {
          ...currentPrefs,
          ...(patch.preferences.theme ? { theme: patch.preferences.theme } : {}),
          ...(patch.preferences.defaultView ? { defaultView: patch.preferences.defaultView } : {}),
          ...(patch.preferences.autoOpenMini !== undefined
            ? { autoOpenMini: patch.preferences.autoOpenMini }
            : {}),
          ...(patch.preferences.systemInstruction !== undefined
            ? { systemInstruction: patch.preferences.systemInstruction }
            : {}),
          ...(patch.preferences.hitlConfirmMutations !== undefined
            ? { hitlConfirmMutations: patch.preferences.hitlConfirmMutations }
            : {}),
          ...(patch.preferences.chatWallpaperUrl !== undefined
            ? { chatWallpaperUrl: sanitizeWallpaperUrl(patch.preferences.chatWallpaperUrl) }
            : {}),
        }
      : currentPrefs;

    let nextPinHash = target.pin_hash;
    if (patch.clearPin) {
      nextPinHash = null;
    } else if (patch.newPin) {
      nextPinHash = hashPasswordBcrypt(patch.newPin);
    }

    let nextPwHash = target.password_hash;
    if (patch.newPassword) {
      const currOk =
        patch.currentPassword &&
        verifyStoredSecretAndUpgrade(patch.currentPassword, target.password_hash, () => {});
      if (!currOk) {
        throw new Error('Current password is incorrect.');
      }
      nextPwHash = hashPasswordBcrypt(patch.newPassword);
    }

    this.db.db
      .prepare(
        `UPDATE users SET
          email = ?, username = ?, name = ?, job_title = ?, avatar_url = ?,
          preferences_json = ?, pin_hash = ?, password_hash = ?
         WHERE user_id = ?`,
      )
      .run(
        nextEmail,
        nextUsername,
        nextName,
        nextJobTitle,
        nextAvatar,
        JSON.stringify(nextPrefs),
        nextPinHash,
        nextPwHash,
        userId,
      );

    const updated = this.db.db
      .prepare('SELECT * FROM users WHERE user_id = ?')
      .get(userId) as unknown as DbUserRow;
    return this.toPublicProfile(updated);
  }
}
