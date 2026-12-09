import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import {
  createDefaultVaultState,
  isBcryptHash,
  maskSecretValue,
  type SecurityVault,
} from './securityVault.js';

export const DEFAULT_TENANT_ID = (process.env.DEFAULT_TENANT_ID || 'tenant-default').trim();

export class WorkspaceDb {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly archiveDir: string;
  private readonly closeHooks: Array<() => void> = [];

  constructor(private readonly vault: SecurityVault, dbPathOverride?: string) {
    this.dbPath = dbPathOverride ?? join(vault.dataDir, 'workspace.db');
    this.archiveDir = join(vault.dataDir, 'archive');
    if (!existsSync(vault.dataDir)) {
      mkdirSync(vault.dataDir, { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.runMigrations();
    this.migrateFromLegacyVaultIfNeeded();
  }

  registerCloseHook(hook: () => void): void {
    this.closeHooks.push(hook);
  }

  close() {
    for (const hook of this.closeHooks) {
      try {
        hook();
      } catch {
        // Ignore teardown hook failures
      }
    }
    try {
      this.db.close();
    } catch {
      // Ignore double close
    }
  }

  private runMigrations() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);

    const hasV1 = this.db
      .prepare('SELECT 1 FROM schema_migrations WHERE id = ?')
      .get('v1_core_7layer');

    if (!hasV1) {
      this.db.exec('BEGIN;');
      try {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS users (
            user_id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            username TEXT NOT NULL UNIQUE,
            email TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            job_title TEXT NOT NULL,
            acl_roles_json TEXT NOT NULL,
            avatar_url TEXT NOT NULL DEFAULT '',
            password_hash TEXT NOT NULL,
            pin_hash TEXT,
            preferences_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            last_login_at TEXT
          );

          CREATE INDEX IF NOT EXISTS idx_users_tenant ON users(tenant_id);

          CREATE TABLE IF NOT EXISTS sessions (
            session_id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
            tenant_id TEXT NOT NULL,
            token_jti TEXT NOT NULL UNIQUE,
            token_hash TEXT NOT NULL,
            auth_method TEXT NOT NULL,
            user_agent TEXT NOT NULL DEFAULT '',
            ip_address TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'active',
            last_active_at TEXT NOT NULL,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            revoked_at TEXT
          );

          CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, tenant_id, status);
          CREATE INDEX IF NOT EXISTS idx_sessions_jti ON sessions(token_jti);

          CREATE TABLE IF NOT EXISTS messages (
            msg_id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            tenant_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            badge TEXT,
            tool_summaries_json TEXT,
            token_count INTEGER NOT NULL DEFAULT 0,
            distilled INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
          );

          CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(tenant_id, session_id, created_at);

          CREATE TABLE IF NOT EXISTS agent_memories (
            memory_id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            scope TEXT NOT NULL DEFAULT 'user',
            category TEXT NOT NULL,
            fact_text TEXT NOT NULL,
            embedding_json TEXT NOT NULL,
            confidence REAL NOT NULL DEFAULT 0.8,
            source_session_id TEXT,
            updated_at TEXT NOT NULL,
            expires_at TEXT
          );

          CREATE INDEX IF NOT EXISTS idx_memories_scope ON agent_memories(tenant_id, user_id, category);

          CREATE TABLE IF NOT EXISTS user_skills (
            skill_id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            owner_id TEXT NOT NULL,
            name TEXT NOT NULL,
            short_desc TEXT NOT NULL,
            triggers_json TEXT NOT NULL DEFAULT '[]',
            allowed_tools_json TEXT NOT NULL DEFAULT '[]',
            markdown_body TEXT NOT NULL,
            raw_skill_md TEXT NOT NULL,
            version INTEGER NOT NULL DEFAULT 1,
            is_active INTEGER NOT NULL DEFAULT 1,
            updated_at TEXT NOT NULL,
            UNIQUE(tenant_id, name)
          );

          CREATE INDEX IF NOT EXISTS idx_skills_tenant ON user_skills(tenant_id, is_active);

          CREATE TABLE IF NOT EXISTS mediator_records (
            record_id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            source_system TEXT NOT NULL,
            entity_type TEXT NOT NULL,
            external_id TEXT NOT NULL,
            acl_scopes_json TEXT NOT NULL,
            normalized_data_json TEXT NOT NULL,
            searchable_text TEXT NOT NULL,
            chunk_embedding_json TEXT NOT NULL,
            schema_version TEXT NOT NULL DEFAULT '1.0',
            source_updated_at TEXT NOT NULL,
            synced_at TEXT NOT NULL,
            UNIQUE(tenant_id, source_system, entity_type, external_id)
          );

          CREATE INDEX IF NOT EXISTS idx_mediator_tenant ON mediator_records(tenant_id, source_system, entity_type);

          CREATE VIRTUAL TABLE IF NOT EXISTS mediator_records_fts USING fts5(
            record_id UNINDEXED,
            tenant_id UNINDEXED,
            searchable_text
          );

          CREATE TABLE IF NOT EXISTS mcp_audit_logs (
            audit_id TEXT PRIMARY KEY,
            trace_id TEXT NOT NULL,
            tenant_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            server_name TEXT NOT NULL,
            tool_name TEXT NOT NULL,
            access_mode TEXT NOT NULL,
            args_redacted TEXT NOT NULL,
            record_count INTEGER NOT NULL DEFAULT 0,
            result_summary TEXT NOT NULL,
            latency_ms INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL,
            created_at TEXT NOT NULL
          );

          CREATE INDEX IF NOT EXISTS idx_audit_tenant ON mcp_audit_logs(tenant_id, created_at);

          CREATE TABLE IF NOT EXISTS ai_providers (
            provider_id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            label TEXT NOT NULL,
            provider_type TEXT NOT NULL,
            base_url TEXT NOT NULL DEFAULT '',
            secret_ref TEXT NOT NULL DEFAULT '',
            masked_api_key TEXT NOT NULL DEFAULT '',
            primary_model TEXT NOT NULL DEFAULT '',
            fast_model TEXT NOT NULL DEFAULT '',
            available_models_json TEXT NOT NULL DEFAULT '[]',
            is_primary_slot INTEGER NOT NULL DEFAULT 0,
            is_fast_slot INTEGER NOT NULL DEFAULT 0,
            enabled INTEGER NOT NULL DEFAULT 1,
            connected INTEGER NOT NULL DEFAULT 0,
            last_validated_at TEXT,
            last_error TEXT,
            updated_at TEXT NOT NULL
          );

          CREATE INDEX IF NOT EXISTS idx_providers_tenant ON ai_providers(tenant_id);

          CREATE TABLE IF NOT EXISTS data_apis (
            api_id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            name TEXT NOT NULL,
            tool_name TEXT NOT NULL,
            description TEXT NOT NULL,
            base_url TEXT NOT NULL,
            path TEXT NOT NULL DEFAULT '',
            method TEXT NOT NULL,
            access_mode TEXT NOT NULL DEFAULT 'read-only',
            headers_json TEXT NOT NULL DEFAULT '[]',
            query_params_json TEXT NOT NULL DEFAULT '[]',
            body_template TEXT NOT NULL DEFAULT '',
            request_schema_json TEXT NOT NULL DEFAULT '{}',
            response_schema_json TEXT NOT NULL DEFAULT '{}',
            pagination_config_json TEXT NOT NULL DEFAULT '{"limitParam":"limit","fieldsParam":"fields","cursorParam":"cursor","defaultLimit":25,"maxLimit":100}',
            sync_enabled INTEGER NOT NULL DEFAULT 0,
            sync_entity_type TEXT NOT NULL DEFAULT 'record',
            sync_field_map_json TEXT NOT NULL DEFAULT '{}',
            acl_scopes_json TEXT NOT NULL DEFAULT '["member","admin"]',
            secret_ref TEXT NOT NULL DEFAULT '',
            env_keys_json TEXT NOT NULL DEFAULT '[]',
            enabled INTEGER NOT NULL DEFAULT 1,
            connected INTEGER NOT NULL DEFAULT 0,
            last_status INTEGER,
            last_tested_at TEXT,
            last_synced_at TEXT,
            last_error TEXT,
            updated_at TEXT NOT NULL
          );

          CREATE INDEX IF NOT EXISTS idx_data_apis_tenant ON data_apis(tenant_id);

          CREATE TABLE IF NOT EXISTS mcp_servers (
            server_id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            name TEXT NOT NULL,
            transport TEXT NOT NULL,
            target TEXT NOT NULL,
            command TEXT,
            args_json TEXT NOT NULL DEFAULT '[]',
            headers_json TEXT NOT NULL DEFAULT '{}',
            script_dir TEXT,
            script_file TEXT,
            runtime TEXT,
            secret_ref TEXT,
            env_keys_json TEXT NOT NULL DEFAULT '[]',
            acl_scopes_json TEXT NOT NULL DEFAULT '["member","admin"]',
            tools_json TEXT NOT NULL DEFAULT '[]',
            resources_json TEXT NOT NULL DEFAULT '[]',
            prompts_json TEXT NOT NULL DEFAULT '[]',
            running INTEGER NOT NULL DEFAULT 0,
            connected INTEGER NOT NULL DEFAULT 0,
            enabled INTEGER NOT NULL DEFAULT 1,
            last_tested_at TEXT,
            last_error TEXT,
            updated_at TEXT NOT NULL
          );

          CREATE INDEX IF NOT EXISTS idx_mcp_servers_tenant ON mcp_servers(tenant_id);

          CREATE TABLE IF NOT EXISTS sync_events (
            event_id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            adapter_id TEXT NOT NULL,
            operation TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            record_count INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL,
            occurred_at TEXT NOT NULL,
            UNIQUE(tenant_id, idempotency_key)
          );

          CREATE TABLE IF NOT EXISTS hitl_approvals (
            approval_id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            chat_state_json TEXT NOT NULL,
            tool_name TEXT NOT NULL,
            source TEXT NOT NULL,
            access_mode TEXT NOT NULL,
            arguments_json TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL
          );

          CREATE INDEX IF NOT EXISTS idx_hitl_tenant ON hitl_approvals(tenant_id, user_id, status);

          CREATE TABLE IF NOT EXISTS tenant_quotas (
            tenant_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            window_key TEXT NOT NULL,
            request_count INTEGER NOT NULL DEFAULT 0,
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (tenant_id, user_id, window_key)
          );

          CREATE TABLE IF NOT EXISTS tenant_settings (
            tenant_id TEXT PRIMARY KEY,
            rag_context TEXT NOT NULL,
            primary_provider_id TEXT,
            primary_model TEXT,
            fast_provider_id TEXT,
            fast_model TEXT,
            updated_at TEXT NOT NULL
          );
        `);

        this.db
          .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
          .run('v1_core_7layer', new Date().toISOString());
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw err;
      }
    }

    const hasV2Mcp = this.db
      .prepare('SELECT 1 FROM schema_migrations WHERE id = ?')
      .get('v2_mcp_inside_apis');
    if (!hasV2Mcp) {
      const cols = this.db
        .prepare('PRAGMA table_info(mcp_servers)')
        .all() as unknown as Array<{ name: string }>;
      const colNames = new Set(cols.map((c) => c.name));
      this.db.exec('BEGIN;');
      try {
        if (!colNames.has('suggested_env_json')) {
          this.db.exec("ALTER TABLE mcp_servers ADD COLUMN suggested_env_json TEXT NOT NULL DEFAULT '[]';");
        }
        if (!colNames.has('inside_apis_json')) {
          this.db.exec("ALTER TABLE mcp_servers ADD COLUMN inside_apis_json TEXT NOT NULL DEFAULT '[]';");
        }
        this.db
          .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
          .run('v2_mcp_inside_apis', new Date().toISOString());
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw err;
      }
    }

    const hasV3Rag = this.db
      .prepare('SELECT 1 FROM schema_migrations WHERE id = ?')
      .get('v3_phase2b_hybrid_rag');
    if (!hasV3Rag) {
      const medCols = this.db
        .prepare('PRAGMA table_info(mediator_records)')
        .all() as unknown as Array<{ name: string }>;
      const medColNames = new Set(medCols.map((c) => c.name));

      const apiCols = this.db
        .prepare('PRAGMA table_info(data_apis)')
        .all() as unknown as Array<{ name: string }>;
      const apiColNames = new Set(apiCols.map((c) => c.name));

      this.db.exec('BEGIN;');
      try {
        if (!medColNames.has('embedding_model')) {
          this.db.exec(
            "ALTER TABLE mediator_records ADD COLUMN embedding_model TEXT NOT NULL DEFAULT 'hash-64';",
          );
        }
        if (!medColNames.has('embedding_dim')) {
          this.db.exec(
            'ALTER TABLE mediator_records ADD COLUMN embedding_dim INTEGER NOT NULL DEFAULT 64;',
          );
        }
        this.db.exec(
          'CREATE INDEX IF NOT EXISTS idx_mediator_synced ON mediator_records(tenant_id, synced_at DESC);',
        );

        // Keep FTS5 virtual table populated and synchronized with existing records
        this.db.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS mediator_records_fts USING fts5(
            record_id UNINDEXED,
            tenant_id UNINDEXED,
            searchable_text
          );
          DELETE FROM mediator_records_fts;
          INSERT INTO mediator_records_fts (record_id, tenant_id, searchable_text)
          SELECT record_id, tenant_id, searchable_text FROM mediator_records;
        `);

        if (!apiColNames.has('sync_total_count')) {
          this.db.exec('ALTER TABLE data_apis ADD COLUMN sync_total_count INTEGER;');
        }
        if (!apiColNames.has('sync_indexed_count')) {
          this.db.exec('ALTER TABLE data_apis ADD COLUMN sync_indexed_count INTEGER;');
        }
        if (!apiColNames.has('sync_partially_indexed')) {
          this.db.exec(
            'ALTER TABLE data_apis ADD COLUMN sync_partially_indexed INTEGER NOT NULL DEFAULT 0;',
          );
        }

        this.db
          .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
          .run('v3_phase2b_hybrid_rag', new Date().toISOString());
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw err;
      }
    }

    const v4Applied = this.db
      .prepare('SELECT 1 FROM schema_migrations WHERE id = ?')
      .get('v4_mcp_gateway_catalog');

    if (!v4Applied) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        const mcpCols = this.db.prepare('PRAGMA table_info(mcp_servers);').all() as Array<{ name: string }>;
        const mcpColNames = new Set(mcpCols.map((c) => c.name));
        if (!mcpColNames.has('catalog_apis_json')) {
          this.db.exec("ALTER TABLE mcp_servers ADD COLUMN catalog_apis_json TEXT NOT NULL DEFAULT '[]';");
        }
        this.db
          .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
          .run('v4_mcp_gateway_catalog', new Date().toISOString());
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw err;
      }
    }

    // v5: memory = preferences + context only. Store which embedding model produced each vector,
    // and drop old volatile memories (live counts, "0 records", connection errors) that were
    // being re-injected into every prompt and causing wrong answers.
    const v5Applied = this.db
      .prepare('SELECT 1 FROM schema_migrations WHERE id = ?')
      .get('v5_memory_preferences_only');

    if (!v5Applied) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        const memCols = this.db.prepare('PRAGMA table_info(agent_memories);').all() as Array<{ name: string }>;
        if (!memCols.some((c) => c.name === 'embedding_model')) {
          this.db.exec("ALTER TABLE agent_memories ADD COLUMN embedding_model TEXT NOT NULL DEFAULT 'hash-64';");
        }
        this.db.exec("DELETE FROM agent_memories WHERE category IN ('domain_fact', 'unresolved_error');");
        this.db
          .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
          .run('v5_memory_preferences_only', new Date().toISOString());
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw err;
      }
    }
    // v6: configurable daily token quotas per tenant (NULL = env/default, 0 = unlimited).
    const v6Applied = this.db
      .prepare('SELECT 1 FROM schema_migrations WHERE id = ?')
      .get('v6_configurable_token_quota');
    if (!v6Applied) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        const cols = this.db.prepare('PRAGMA table_info(tenant_settings);').all() as Array<{ name: string }>;
        const names = new Set(cols.map((c) => c.name));
        if (!names.has('daily_user_token_quota')) {
          this.db.exec('ALTER TABLE tenant_settings ADD COLUMN daily_user_token_quota INTEGER;');
        }
        if (!names.has('daily_tenant_token_quota')) {
          this.db.exec('ALTER TABLE tenant_settings ADD COLUMN daily_tenant_token_quota INTEGER;');
        }
        this.db
          .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
          .run('v6_configurable_token_quota', new Date().toISOString());
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw err;
      }
    }
  }

  private migrateFromLegacyVaultIfNeeded() {
    const alreadyMigrated = this.db
      .prepare('SELECT 1 FROM schema_migrations WHERE id = ?')
      .get('v1_legacy_vault_import');
    if (alreadyMigrated) return;

    const { legacyState, legacyEnvFiles } = this.vault.consumeLegacyMigrationAssets();
    const now = new Date().toISOString();

    this.db.exec('BEGIN;');
    try {
      const state = legacyState ?? createDefaultVaultState();
      const defaultRag =
        typeof state.ragContext === 'string' && state.ragContext.trim()
          ? state.ragContext.trim()
          : createDefaultVaultState().ragContext;

      this.db
        .prepare(
          `INSERT OR IGNORE INTO tenant_settings (tenant_id, rag_context, updated_at)
           VALUES (?, ?, ?)`,
        )
        .run(DEFAULT_TENANT_ID, defaultRag, now);

      // Migrate Users (preserving legacy scrypt hashes for transparent upgrade on next login)
      for (const u of state.users ?? []) {
        const tenantId = u.tenantId?.trim() || DEFAULT_TENANT_ID;
        const aclRoles = Array.isArray(u.aclRoles) && u.aclRoles.length > 0
          ? u.aclRoles
          : ['admin', 'member'];

        const storedPwHash = isBcryptHash(u.passwordHash)
          ? u.passwordHash
          : `scrypt:${u.passwordSalt}:${u.passwordHash}`;

        const storedPinHash =
          u.pinHash && u.pinSalt
            ? isBcryptHash(u.pinHash)
              ? u.pinHash
              : `scrypt:${u.pinSalt}:${u.pinHash}`
            : null;

        const prefs = {
          theme: u.preferences?.theme ?? 'light',
          defaultView: u.preferences?.defaultView ?? 'workspace',
          autoOpenMini: Boolean(u.preferences?.autoOpenMini),
          systemInstruction:
            u.preferences?.systemInstruction ??
            'You are a versatile AI Assistant. Route historical questions to Mediator-RAG and live reads/mutations to Data APIs and MCP tools.',
          hitlConfirmMutations: u.preferences?.hitlConfirmMutations ?? true,
        };

        this.db
          .prepare(
            `INSERT OR IGNORE INTO users (
              user_id, tenant_id, username, email, name, job_title, acl_roles_json,
              avatar_url, password_hash, pin_hash, preferences_json, created_at, last_login_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            u.id,
            tenantId,
            u.username.toLowerCase(),
            u.email.toLowerCase(),
            u.name,
            u.role || 'AI Engineer',
            JSON.stringify(aclRoles),
            u.avatarUrl ?? '',
            storedPwHash,
            storedPinHash,
            JSON.stringify(prefs),
            u.createdAt || now,
            u.lastLoginAt ?? null,
          );
      }

      // Migrate unexpired sessions
      for (const s of state.sessions ?? []) {
        if (new Date(s.expiresAt).getTime() <= Date.now()) continue;
        const userRow = this.db
          .prepare('SELECT tenant_id FROM users WHERE user_id = ?')
          .get(s.userId) as { tenant_id: string } | undefined;
        if (!userRow) continue;
        const tokenHash = createHash('sha256').update(s.token).digest('hex');
        this.db
          .prepare(
            `INSERT OR IGNORE INTO sessions (
              session_id, user_id, tenant_id, token_jti, token_hash, auth_method,
              user_agent, ip_address, status, last_active_at, created_at, expires_at
            ) VALUES (?, ?, ?, ?, ?, 'legacy', '', '', 'active', ?, ?, ?)`,
          )
          .run(
            s.token.slice(0, 24),
            s.userId,
            userRow.tenant_id,
            s.token,
            tokenHash,
            s.createdAt || now,
            s.createdAt || now,
            s.expiresAt,
          );
      }

      // Migrate AI Providers (encrypt API keys into ./.secure/providers/<tenant>/<id>.key.enc)
      for (const p of state.providers ?? []) {
        const secretRef = p.apiKey?.trim()
          ? this.vault.writeProviderKey(DEFAULT_TENANT_ID, p.id, p.apiKey.trim())
          : '';
        const isPrimary = state.activeProviderId === p.id ? 1 : 0;
        this.db
          .prepare(
            `INSERT OR IGNORE INTO ai_providers (
              provider_id, tenant_id, label, provider_type, base_url, secret_ref,
              masked_api_key, primary_model, fast_model, available_models_json,
              is_primary_slot, is_fast_slot, enabled, connected, last_validated_at, last_error, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            p.id,
            DEFAULT_TENANT_ID,
            p.label,
            p.provider,
            p.baseUrl ?? '',
            secretRef,
            maskSecretValue(p.apiKey ?? ''),
            p.activeModel ?? '',
            p.availableModels?.[0] ?? p.activeModel ?? '',
            JSON.stringify(p.availableModels ?? []),
            isPrimary,
            isPrimary,
            p.enabled ? 1 : 0,
            p.connected ? 1 : 0,
            p.lastValidatedAt ?? null,
            p.lastError ?? null,
            now,
          );
        if (isPrimary) {
          this.db
            .prepare(
              `UPDATE tenant_settings SET primary_provider_id = ?, primary_model = ?, fast_provider_id = ?, fast_model = ?, updated_at = ?
               WHERE tenant_id = ?`,
            )
            .run(p.id, p.activeModel ?? '', p.id, p.activeModel ?? '', now, DEFAULT_TENANT_ID);
        }
      }

      // Migrate Data APIs (encrypt env secrets into ./.secure/data-apis/<tenant>/<id>.env.enc)
      for (const api of state.dataApis ?? []) {
        const secrets = api.envSecrets ?? {};
        const secretRef =
          Object.keys(secrets).length > 0
            ? this.vault.writeDataApiEnv(DEFAULT_TENANT_ID, api.id, secrets)
            : '';
        const accessMode = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(api.method)
          ? 'write'
          : 'read-only';
        let baseUrl = api.url;
        let path = '';
        try {
          const parsed = new URL(api.url);
          baseUrl = `${parsed.protocol}//${parsed.host}`;
          path = `${parsed.pathname}${parsed.search}`;
        } catch {
          // Keep raw url
        }
        this.db
          .prepare(
            `INSERT OR IGNORE INTO data_apis (
              api_id, tenant_id, name, tool_name, description, base_url, path,
              method, access_mode, headers_json, query_params_json, body_template,
              secret_ref, env_keys_json, enabled, connected, last_status, last_tested_at, last_error, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            api.id,
            DEFAULT_TENANT_ID,
            api.name,
            api.toolName,
            api.description,
            baseUrl,
            path,
            api.method,
            accessMode,
            JSON.stringify(api.headers ?? []),
            JSON.stringify(api.queryParams ?? []),
            api.bodyTemplate ?? '',
            secretRef,
            JSON.stringify(Object.keys(secrets)),
            api.enabled ? 1 : 0,
            api.connected ? 1 : 0,
            api.lastStatus ?? null,
            api.lastTestedAt ?? null,
            api.lastError ?? null,
            now,
          );
      }

      // Migrate MCP servers & encrypt any legacy plaintext .env files into ./.secure/mcp/<serverId>.env.enc
      for (const srv of state.mcpServers ?? []) {
        const envCandidate =
          (srv.envFileName && legacyEnvFiles[srv.envFileName]) ||
          legacyEnvFiles[`${srv.id}.env`] ||
          {};
        const secretRef =
          Object.keys(envCandidate).length > 0
            ? this.vault.writeMcpEnv(srv.id, envCandidate)
            : '';
        this.db
          .prepare(
            `INSERT OR IGNORE INTO mcp_servers (
              server_id, tenant_id, name, transport, target, command, args_json, headers_json,
              script_file, runtime, secret_ref, env_keys_json, tools_json, connected, enabled,
              last_tested_at, last_error, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            srv.id,
            DEFAULT_TENANT_ID,
            srv.name,
            srv.transport,
            srv.target,
            srv.command ?? null,
            JSON.stringify(srv.args ?? []),
            JSON.stringify(srv.headers ?? {}),
            srv.scriptFile ?? null,
            srv.runtime ?? null,
            secretRef,
            JSON.stringify(
              Object.keys(envCandidate).length > 0
                ? Object.keys(envCandidate)
                : (srv.envKeys ?? []),
            ),
            JSON.stringify(
              (srv.tools ?? []).map((t) => ({
                ...t,
                accessMode: 'read-only',
              })),
            ),
            srv.connected ? 1 : 0,
            srv.enabled ? 1 : 0,
            srv.lastTestedAt ?? null,
            srv.lastError ?? null,
            now,
          );
      }

      this.db
        .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
        .run('v1_legacy_vault_import', now);
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  /**
   * Tier 3 — Cold Archive export & retention pruning for aged messages and audit logs.
   */
  archiveAgedRecords(retentionDays = Number(process.env.WARM_RETENTION_DAYS ?? 60)): {
    archivedMessages: number;
    archivedAudits: number;
  } {
    const cutoff = new Date(Date.now() - Math.max(1, retentionDays) * 24 * 60 * 60 * 1000).toISOString();
    const oldMessages = this.db
      .prepare('SELECT * FROM messages WHERE created_at < ?')
      .all(cutoff) as Array<Record<string, unknown>>;
    const oldAudits = this.db
      .prepare('SELECT * FROM mcp_audit_logs WHERE created_at < ?')
      .all(cutoff) as Array<Record<string, unknown>>;

    if (oldMessages.length === 0 && oldAudits.length === 0) {
      return { archivedMessages: 0, archivedAudits: 0 };
    }

    if (!existsSync(this.archiveDir)) {
      mkdirSync(this.archiveDir, { recursive: true, mode: 0o700 });
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');

    if (oldMessages.length > 0) {
      const jsonl = oldMessages.map((r) => JSON.stringify(r)).join('\n');
      writeFileSync(join(this.archiveDir, `messages-${stamp}.jsonl.gz`), gzipSync(jsonl), {
        mode: 0o600,
      });
      this.db.prepare('DELETE FROM messages WHERE created_at < ?').run(cutoff);
    }

    if (oldAudits.length > 0) {
      const jsonl = oldAudits.map((r) => JSON.stringify(r)).join('\n');
      writeFileSync(join(this.archiveDir, `audit-${stamp}.jsonl.gz`), gzipSync(jsonl), {
        mode: 0o600,
      });
      this.db.prepare('DELETE FROM mcp_audit_logs WHERE created_at < ?').run(cutoff);
    }

    return {
      archivedMessages: oldMessages.length,
      archivedAudits: oldAudits.length,
    };
  }
}
