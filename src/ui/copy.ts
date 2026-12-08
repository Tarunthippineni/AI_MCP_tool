import type { ToolExecutionBadge, WorkspaceSnapshot } from '../store/appStore.js';

export type PlainAccessLevel = 'read-only' | 'can-edit' | 'can-delete';

export const UI_COPY = {
  connection: 'Connection',
  connections: 'Connections',
  source: 'Source',
  sources: 'Sources',
  action: 'Action',
  actions: 'Actions',
  approval: 'Approval',
  refreshData: 'Refresh data',
  connectSomething: 'Connect something',
  advanced: 'Advanced',
  technicalDetails: 'Technical details',
  readOnly: 'Read only',
  canEdit: 'Can edit (asks approval)',
  canDelete: 'Can delete (asks approval)',
} as const;

export function formatAccessLabel(
  level: PlainAccessLevel | 'write' | string,
  hasDelete = false,
): string {
  if (level === 'can-delete') return UI_COPY.canDelete;
  if (level === 'can-edit') return UI_COPY.canEdit;
  if (level === 'write') return hasDelete ? UI_COPY.canDelete : UI_COPY.canEdit;
  return UI_COPY.readOnly;
}

export function isDeleteActionName(name: string, method?: string): boolean {
  return (
    method?.toUpperCase() === 'DELETE' ||
    /(^|[_\-\s.])(delete|remove|purge|destroy)/i.test(name)
  );
}

export function getMcpAccessLevel(
  tools: Array<{ name: string; accessMode?: string; enabled?: boolean }>,
): PlainAccessLevel {
  const active = tools.filter((t) => t.enabled !== false);
  const writes = active.filter((t) => t.accessMode === 'write');
  if (writes.length === 0) return 'read-only';
  return writes.some((t) => isDeleteActionName(t.name)) ? 'can-delete' : 'can-edit';
}

export function getDataApiAccessLevel(api: {
  method: string;
  accessMode?: string;
  name: string;
  toolName?: string;
}): PlainAccessLevel {
  if (api.accessMode !== 'write' && api.method.toUpperCase() === 'GET') {
    return 'read-only';
  }
  if (api.accessMode === 'write' || ['POST', 'PUT', 'PATCH', 'DELETE'].includes(api.method.toUpperCase())) {
    return isDeleteActionName(api.toolName ?? api.name, api.method) ? 'can-delete' : 'can-edit';
  }
  return 'read-only';
}

export function formatSyncTimestampLabel(iso?: string | null): string {
  if (!iso) return 'not refreshed yet';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'not refreshed yet';
  const diffMs = Date.now() - d.getTime();
  if (diffMs < 60_000) return 'just now';
  if (diffMs < 60 * 60_000) {
    const mins = Math.max(1, Math.round(diffMs / 60_000));
    return `${mins} min ago`;
  }
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `as of ${hh}:${mm}`;
}

function formatRecordCount(exec: ToolExecutionBadge): string {
  const count =
    typeof exec.recordCount === 'number'
      ? exec.recordCount
      : Number(exec.summary.match(/(\d+)\s+(?:item|record)s?/i)?.[1] ?? NaN);
  if (!Number.isFinite(count)) return '';
  return ` · ${count} ${count === 1 ? 'record' : 'records'}`;
}

/**
 * One plain-language line per tool call, e.g. "Checked SAP Enterprise Projects · 12 records · just now".
 * `at` is when the answer arrived (the message timestamp); defaults to "just now".
 */
export function formatPlainExecutionRow(exec: ToolExecutionBadge, at?: string): string {
  const countPart = formatRecordCount(exec);
  const when = at ? formatSyncTimestampLabel(at) : 'just now';
  if (exec.status === 'hitl_pending') {
    return `Waiting for your approval · ${exec.providerName}`;
  }

  if (exec.status === 'fallback_rag') {
    return `Used saved copy of ${exec.providerName}${exec.freshnessNotice ? ` · ${exec.freshnessNotice}` : ''}`;
  }
  if (exec.status === 'rejected') {
    return `Cancelled change in ${exec.providerName}`;
  }
  if (exec.status === 'error') {
    return `Could not check ${exec.providerName} · ${exec.summary}`;
  }
  if (exec.source === 'mediator-rag') {
    return `Searched saved workspace records${countPart} · ${exec.freshnessNotice ?? when}`;
  }
  if (exec.source === 'analytics') {
    return `Calculated totals and counts${countPart} · ${exec.freshnessNotice ?? when}`;
  }
  if (exec.source === 'skill') {
    return `Loaded workflow guide · ${exec.providerName}`;
  }
  return `Checked ${exec.providerName}${countPart} · ${when}`;
}

/** Technical detail lines shown only when the user expands a tool row. */
export function formatTechnicalExecutionDetails(exec: ToolExecutionBadge): Array<[string, string]> {
  const rows: Array<[string, string]> = [
    ['Tool', exec.toolName],
    ['Type', exec.source === 'mcp' ? 'MCP server' : exec.source === 'data-api' ? 'Data API (REST/OData)' : exec.source],
    ['Result', exec.summary],
    ['Time', `${exec.durationMs} ms`],
  ];
  if (exec.httpStatus !== undefined) rows.push(['HTTP status', String(exec.httpStatus)]);
  if (exec.arguments && Object.keys(exec.arguments).length > 0) {
    rows.push(['Arguments', JSON.stringify(exec.arguments)]);
  }
  return rows;
}

/** Display names of the enabled, connected sources (for the composer indicator). */
export function listActiveSourceNames(snapshot: WorkspaceSnapshot): string[] {
  const names = [
    ...snapshot.mcpServers.filter((m) => m.enabled).map((m) => m.name),
    ...snapshot.dataApis.filter((a) => a.enabled).map((a) => a.name),
  ];
  return Array.from(new Set(names));
}

export interface OnboardingStep {
  id: 'ai-key' | 'business-app';
  label: string;
  done: boolean;
}

/** Two-step empty-chat checklist; each step ticks itself once it is true. */
export function buildOnboardingSteps(snapshot: WorkspaceSnapshot): OnboardingStep[] {
  return [
    { id: 'ai-key', label: 'Add an AI key', done: Boolean(snapshot.activeProvider) },
    {
      id: 'business-app',
      label: 'Connect a business app',
      done: snapshot.mcpServers.some((m) => m.enabled) || snapshot.dataApis.some((a) => a.enabled),
    },
  ];
}

export type ConnectionStatus = 'connected' | 'needs-attention' | 'disabled';

export interface ConnectionCardModel {
  key: string;
  kind: 'mcp' | 'data-api';
  id: string;
  name: string;
  description: string;
  status: ConnectionStatus;
  statusLabel: string;
  accessLevel: PlainAccessLevel;
  accessLabel: string;
  lastSyncedLabel: string;
  actionCount: number;
  technical: Array<[string, string]>;
}

const STATUS_LABELS: Record<ConnectionStatus, string> = {
  connected: 'Connected',
  'needs-attention': 'Needs attention',
  disabled: 'Disabled',
};

function maskUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.username = '';
    u.password = '';
    u.search = '';
    return u.toString();
  } catch {
    return raw.replace(/\?.*$/, '');
  }
}

/** One unified card list for MCP servers and Data APIs (not split by protocol). */
export function buildConnectionCards(snapshot: WorkspaceSnapshot): ConnectionCardModel[] {
  const cards: ConnectionCardModel[] = [];
  for (const srv of snapshot.mcpServers) {
    const status: ConnectionStatus = !srv.enabled ? 'disabled' : srv.connected ? 'connected' : 'needs-attention';
    const level = getMcpAccessLevel(srv.tools);
    const enabledTools = srv.tools.filter((t) => t.enabled);
    const settingUp =
      srv.setupStatus?.state === 'installing' || srv.setupStatus?.state === 'connecting' ? srv.setupStatus : undefined;
    cards.push({
      key: `mcp:${srv.id}`,
      kind: 'mcp',
      id: srv.id,
      name: srv.name,
      description: settingUp
        ? settingUp.message
        : enabledTools.length > 0
          ? `Business app with ${enabledTools.length} ${enabledTools.length === 1 ? 'action' : 'actions'}.`
          : 'Business app. Test it to load its actions.',
      status,
      statusLabel: settingUp ? (settingUp.state === 'installing' ? 'Setting up…' : 'Connecting…') : STATUS_LABELS[status],
      accessLevel: level,
      accessLabel: formatAccessLabel(level),
      lastSyncedLabel: formatSyncTimestampLabel(srv.lastTestedAt),
      actionCount: enabledTools.length,
      technical: [
        ['Protocol', `MCP (${srv.transport})`],
        ['Target', srv.transport === 'stdio' ? srv.target : maskUrl(srv.target)],
        ['Actions', enabledTools.map((t) => t.name).join(', ') || 'none'],
        ...(srv.lastError ? ([['Last error', srv.lastError]] as Array<[string, string]>) : []),
      ],
    });
  }
  for (const api of snapshot.dataApis) {
    const failed = Boolean(api.lastError) || (api.lastStatus ?? 0) >= 400;
    const status: ConnectionStatus = !api.enabled ? 'disabled' : failed ? 'needs-attention' : 'connected';
    const level = getDataApiAccessLevel(api);
    cards.push({
      key: `api:${api.id}`,
      kind: 'data-api',
      id: api.id,
      name: api.name,
      description: api.description || 'Data source.',
      status,
      statusLabel: STATUS_LABELS[status],
      accessLevel: level,
      accessLabel: formatAccessLabel(level),
      lastSyncedLabel: formatSyncTimestampLabel(api.lastSyncedAt),
      actionCount: 1,
      technical: [
        ['Protocol', /\$metadata|odata/i.test(api.url) ? 'OData / REST' : 'REST'],
        ['Method', api.method],
        ['Endpoint', maskUrl(api.url)],
        ['Tool name', api.toolName],
        ...(api.lastError ? ([['Last error', api.lastError]] as Array<[string, string]>) : []),
      ],
    });
  }
  return cards;
}

export function buildDynamicSuggestedPrompts(snapshot: WorkspaceSnapshot): string[] {
  const activeMcps = snapshot.mcpServers.filter((m) => m.enabled);
  const activeApis = snapshot.dataApis.filter((a) => a.enabled);
  const prompts: string[] = [];

  // Only suggest project prompts when a connected source really exposes projects. Matching on
  // "sap" alone suggested projects for SAP sales-order / business-partner sources that have none.
  const hasSapProjects =
    activeMcps.some((m) => /project/i.test(m.name) || m.tools.some((t) => /project/i.test(t.name))) ||
    activeApis.some((a) => /project/i.test(a.name) || /project/i.test(a.toolName ?? ''));

  if (hasSapProjects) {
    prompts.push('List active SAP enterprise projects');
    prompts.push('Count projects by processing status');
  }

  // Enterprise API gateway (search_apis / execute_api meta-tools): suggest what its catalog covers.
  const hasApiGateway = activeMcps.some(
    (m) => m.tools.some((t) => t.name === 'execute_api') && m.tools.some((t) => t.name === 'search_apis'),
  );
  if (hasApiGateway && !hasSapProjects) {
    prompts.push('Show the 5 latest sales orders');
    prompts.push('How many purchase orders were created this month?');
  }

  for (const api of activeApis) {
    if (prompts.length >= 3) break;
    if (!/project/i.test(api.name)) {
      prompts.push(`Check latest records from ${api.name}`);
    }
  }

  for (const srv of activeMcps) {
    if (prompts.length >= 3) break;
    if (!/project/i.test(srv.name) && !srv.tools.some((t) => t.name === 'execute_api')) {
      prompts.push(`Show available data from ${srv.name}`);
    }
  }

  if (activeMcps.length > 0 || activeApis.length > 0) {
    prompts.push('What sources are connected?');
    const hasWrite =
      activeMcps.some((m) => m.tools.some((t) => t.enabled && t.accessMode === 'write')) ||
      activeApis.some((a) => a.accessMode === 'write');
    if (hasWrite && prompts.length < 4) {
      prompts.push('Which actions require my approval?');
    }
  }

  if (prompts.length === 0) {
    return [
      'What sources are connected?',
      'Summarize workspace capabilities',
      'Help me connect an app or API',
    ];
  }

  return Array.from(new Set(prompts)).slice(0, 4);
}
