/**
 * Live Workspace Manifest: a compact, deterministic, secret-free summary of what this workspace
 * can do and which business sources are connected right now. Injected into the system prompt on
 * every turn so the model can answer "what is connected?" / "can you update a project?" from
 * facts instead of guessing.
 *
 * Guarantees:
 *  - No URLs, hosts, headers, env values or tokens (descriptions are scrubbed as well).
 *  - Deterministic ordering (by name) and fixed timestamp formatting.
 *  - Hard-capped to MANIFEST_CHAR_BUDGET (~600 tokens) with progressive compaction.
 */
import type { DatabaseSync } from 'node:sqlite';

export type ManifestAccessMode = 'read-only' | 'write' | string;

export interface ManifestMcpTool {
  name: string;
  description: string;
  accessMode: ManifestAccessMode;
  enabled: boolean;
}

export interface ManifestMcpCatalogApi {
  api_id: string;
  domain?: string;
  access?: string;
  odataVersion?: string;
  summary?: string;
  params?: string[];
}

export interface ManifestMcpServer {
  id: string;
  name: string;
  enabled: boolean;
  connected: boolean;
  lastError?: string;
  tools: ManifestMcpTool[];
  catalogApis?: ManifestMcpCatalogApi[];
}

export interface ManifestDataApi {
  id: string;
  name: string;
  method: string;
  description: string;
  accessMode: ManifestAccessMode;
  enabled: boolean;
  /** Last test/sync failed (error or HTTP >= 400). Untested APIs are not flagged. */
  needsAttention?: boolean;
  lastSyncedAt?: string;
}

export interface ManifestSyncStat {
  sourceSystem: string;
  recordCount: number;
  lastSyncedAt: string | null;
}

export interface ManifestSkill {
  name: string;
  description: string;
}

export interface WorkspaceManifestInput {
  mcpServers: ManifestMcpServer[];
  dataApis: ManifestDataApi[];
  syncStats?: ManifestSyncStat[];
  activeSkills?: ManifestSkill[];
}

/** ~4 characters per token -> ~600 tokens. */
export const MANIFEST_CHAR_BUDGET = 2400;

const FEATURES_LINE =
  'Workspace features: AI chat; Connections to business apps (MCP servers) and Data APIs ' +
  '(REST/OData); search over synced records; write actions always require the user\'s approval ' +
  '(HITL) before they run; Skills (saved playbooks); Mini Window (floating chat); Settings ' +
  '(AI keys, connections, preferences).';

/** Removes URLs, credentials and token-like strings from free text. */
export function scrubSecrets(text: string): string {
  return (text || '')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[link]')
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]')
    .replace(
      /\b(api[_-]?key|apikey|token|secret|password|passwd|pwd|client[_-]?secret|authorization|sap-client)\s*[:=]\s*\S+/gi,
      '$1=[redacted]',
    )
    .replace(/\b(sk|pk|rk|AIza|AQ\.|xox[abp]|ghp|gho)[-_A-Za-z0-9.]{12,}/g, '[redacted]')
    .replace(/[A-Za-z0-9+/=-]{32,}/g, (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) ? '[redacted]' : m))
    .replace(/\s+/g, ' ')
    .trim();
}

function clip(text: string, max: number): string {
  const clean = scrubSecrets(text);
  if (max <= 0) return '';
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** Fixed, timezone-independent format: "2026-12-04 07:40 UTC". */
export function formatManifestTime(iso: string | null | undefined): string {
  if (!iso) return 'never';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'never';
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function isDeleteAction(name: string, method?: string): boolean {
  return method?.toUpperCase() === 'DELETE' || /(^|[_\-\s.])(delete|remove|purge|destroy)/i.test(name);
}

function toolAccessLabel(name: string, accessMode: ManifestAccessMode, method?: string): string {
  if (accessMode !== 'write') return 'read only';
  return isDeleteAction(name, method) ? 'can delete, asks approval' : 'can edit, asks approval';
}

function serverAccessSummary(tools: ManifestMcpTool[]): string {
  const writes = tools.filter((t) => t.accessMode === 'write');
  if (writes.length === 0) return 'Read only';
  const canDelete = writes.some((t) => isDeleteAction(t.name));
  return canDelete ? 'Can edit and delete (asks approval)' : 'Can edit (asks approval)';
}

function byName<T extends { name: string }>(a: T, b: T): number {
  return a.name.localeCompare(b.name) || 0;
}

interface RenderLevel {
  toolDescChars: number;
  maxToolsPerServer: number;
  apiDescChars: number;
  includeApiSyncMeta: boolean;
  skillDescChars: number;
  maxCatalogApisPerServer: number;
  catalogSummaryChars: number;
}

const LEVELS: RenderLevel[] = [
  { toolDescChars: 70, maxToolsPerServer: 12, apiDescChars: 90, includeApiSyncMeta: true, skillDescChars: 70, maxCatalogApisPerServer: 20, catalogSummaryChars: 55 },
  { toolDescChars: 40, maxToolsPerServer: 10, apiDescChars: 60, includeApiSyncMeta: true, skillDescChars: 40, maxCatalogApisPerServer: 15, catalogSummaryChars: 35 },
  { toolDescChars: 0, maxToolsPerServer: 10, apiDescChars: 0, includeApiSyncMeta: true, skillDescChars: 0, maxCatalogApisPerServer: 15, catalogSummaryChars: 0 },
  { toolDescChars: 0, maxToolsPerServer: 10, apiDescChars: 0, includeApiSyncMeta: false, skillDescChars: 0, maxCatalogApisPerServer: 13, catalogSummaryChars: 0 },
  { toolDescChars: 0, maxToolsPerServer: 6, apiDescChars: 0, includeApiSyncMeta: false, skillDescChars: 0, maxCatalogApisPerServer: 8, catalogSummaryChars: 0 },
];

function render(input: WorkspaceManifestInput, level: RenderLevel): string {
  const stats = new Map((input.syncStats ?? []).map((s) => [s.sourceSystem, s]));
  const lines: string[] = [FEATURES_LINE];

  const servers = [...input.mcpServers].filter((s) => s.enabled).sort(byName);
  const disabledServers = input.mcpServers.filter((s) => !s.enabled).length;
  if (servers.length === 0) {
    lines.push('Connected business apps (MCP servers): none.');
  } else {
    lines.push('Connected business apps (MCP servers):');
    for (const srv of servers) {
      const status = srv.connected
        ? 'Connected'
        : srv.lastError
          ? 'Needs attention (last connection attempt failed)'
          : 'Not checked yet';
      const tools = srv.tools.filter((t) => t.enabled);
      // Never drop approval-gated write actions before read-only actions when compacting.
      const prioritized = [...tools].sort((a, b) => {
        const aw = a.accessMode === 'write' ? 0 : 1;
        const bw = b.accessMode === 'write' ? 0 : 1;
        return aw - bw || a.name.localeCompare(b.name);
      });
      const shownTools = prioritized.slice(0, level.maxToolsPerServer).sort((a, b) => a.name.localeCompare(b.name));
      const shown = shownTools.map((t) => {
        const desc = level.toolDescChars > 0 ? clip(t.description, level.toolDescChars) : '';
        return `${t.name} (${toolAccessLabel(t.name, t.accessMode)})${desc ? `: ${desc}` : ''}`;
      });
      const more = tools.length > shown.length ? `; +${tools.length - shown.length} more actions` : '';
      const cache = stats.get(`mcp:${srv.id}`);
      const cacheNote = cache && cache.recordCount > 0
        ? ` Cached records: ${cache.recordCount} (as of ${formatManifestTime(cache.lastSyncedAt)}).`
        : '';
      lines.push(
        `- ${clip(srv.name, 60)} [${status}; ${serverAccessSummary(tools)}] actions: ` +
          `${shown.join('; ') || 'none enabled'}${more}.${cacheNote}`,
      );
      const catalog = srv.catalogApis ?? [];
      if (catalog.length > 0 && level.maxCatalogApisPerServer > 0) {
        const shownCatalog = catalog.slice(0, level.maxCatalogApisPerServer).map((api) => {
          const metaParts = [
            api.domain ? clip(api.domain, 24) : '',
            api.access ? clip(api.access, 16) : '',
            api.odataVersion ? clip(api.odataVersion, 12) : '',
          ].filter(Boolean);
          const paramsPart =
            api.params && api.params.length > 0
              ? `params: ${api.params.slice(0, 5).map((p) => clip(p, 24)).join(',')}`
              : '';
          const summaryPart =
            level.catalogSummaryChars > 0 && api.summary
              ? `: ${clip(api.summary, level.catalogSummaryChars)}`
              : '';
          const metaStr = metaParts.length > 0 ? `[${metaParts.join(',')}]` : '';
          const pStr = paramsPart ? ` (${paramsPart})` : '';
          return `${clip(api.api_id, 40)}${metaStr}${summaryPart}${pStr}`;
        });
        const moreCatalog =
          catalog.length > shownCatalog.length
            ? `; +${catalog.length - shownCatalog.length} more APIs`
            : '';
        lines.push(`  Gateway API catalog (${catalog.length}): ${shownCatalog.join('; ')}${moreCatalog}.`);
      }
    }
  }
  if (disabledServers > 0) lines.push(`(${disabledServers} business app connection(s) disabled by the user.)`);

  const apis = [...input.dataApis].filter((a) => a.enabled).sort(byName);
  const disabledApis = input.dataApis.filter((a) => !a.enabled).length;
  if (apis.length === 0) {
    lines.push('Data APIs: none.');
  } else {
    lines.push('Data APIs:');
    for (const api of apis) {
      const stat = stats.get(api.id);
      const recordCount = stat?.recordCount ?? 0;
      const lastSynced = formatManifestTime(stat?.lastSyncedAt ?? api.lastSyncedAt);
      const desc = level.apiDescChars > 0 ? clip(api.description, level.apiDescChars) : '';
      const status = api.needsAttention ? '; Needs attention (last call failed)' : '';
      const syncMeta =
        level.includeApiSyncMeta || recordCount > 0 || lastSynced !== 'never'
          ? ` Synced records: ${recordCount}; last synced: ${lastSynced}.`
          : '';
      lines.push(
        `- ${clip(api.name, 60)} [${api.method.toUpperCase()}; ${toolAccessLabel(api.name, api.accessMode, api.method)}${status}]` +
          `${desc ? ` ${desc}.` : ''}${syncMeta}`,
      );
    }
  }
  if (disabledApis > 0) lines.push(`(${disabledApis} Data API(s) disabled by the user.)`);

  const totalSynced = (input.syncStats ?? []).reduce((sum, s) => sum + s.recordCount, 0);
  lines.push(`Synced knowledge: ${totalSynced} record(s) searchable via search_mediator_knowledge.`);

  const skills = [...(input.activeSkills ?? [])].sort(byName);
  if (skills.length > 0) {
    const shown = skills.slice(0, 8).map((s) => {
      const d = level.skillDescChars > 0 ? clip(s.description, level.skillDescChars) : '';
      return d ? `${clip(s.name, 40)} (${d})` : clip(s.name, 40);
    });
    lines.push(`Active skills: ${shown.join('; ')}${skills.length > 8 ? `; +${skills.length - 8} more` : ''}.`);
  } else {
    lines.push('Active skills: none.');
  }
  return lines.join('\n');
}

export function buildWorkspaceManifest(input: WorkspaceManifestInput): string {
  for (const level of LEVELS) {
    const out = render(input, level);
    if (out.length <= MANIFEST_CHAR_BUDGET) return out;
  }
  const suffix = '\n(Manifest truncated: more sources are connected than fit here.)';
  const last = render(input, LEVELS[LEVELS.length - 1]!);
  const cut = last.slice(0, MANIFEST_CHAR_BUDGET - suffix.length);
  const lineEnd = cut.lastIndexOf('\n');
  return `${lineEnd > 0 ? cut.slice(0, lineEnd) : cut}${suffix}`;
}

/** Per-source synced record counts from mediator_records (tenant-scoped). */
export function collectSyncStats(db: DatabaseSync, tenantId: string): ManifestSyncStat[] {
  const rows = db
    .prepare(
      `SELECT source_system AS sourceSystem, COUNT(*) AS recordCount, MAX(synced_at) AS lastSyncedAt
       FROM mediator_records WHERE tenant_id = ? GROUP BY source_system ORDER BY source_system`,
    )
    .all(tenantId) as unknown as Array<{ sourceSystem: string; recordCount: number; lastSyncedAt: string | null }>;
  return rows.map((r) => ({
    sourceSystem: String(r.sourceSystem),
    recordCount: Number(r.recordCount) || 0,
    lastSyncedAt: r.lastSyncedAt ?? null,
  }));
}
