import { useCallback, useEffect, useState } from 'react';
import { allocateHistoryBudget } from '../lib/historyBudget';

export type AiProviderType =
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'groq'
  | 'mistral'
  | 'openrouter'
  | 'ollama'
  | 'custom';

export type HttpMethodType = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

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
    chatWallpaperUrl: string;
  };
  vaultStatus: {
    encryptedAtRest: boolean;
    algorithm: 'aes-256-gcm';
    secureFolder: '.secure';
    masterKeySource?: 'environment' | 'local-dev-keyfile';
  };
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

export interface AiProviderState {
  id: string;
  label: string;
  provider: AiProviderType;
  hasApiKey: boolean;
  maskedApiKey: string;
  baseUrl: string;
  activeModel: string;
  fastModel?: string;
  availableModels: string[];
  enabled: boolean;
  connected: boolean;
  lastValidatedAt?: string;
  lastError?: string;
}

export interface ModelSlotSummary {
  providerId: string;
  label: string;
  provider: AiProviderType;
  model: string;
}

export interface DataApiState {
  id: string;
  name: string;
  toolName: string;
  description: string;
  baseUrl?: string;
  path?: string;
  url: string;
  method: HttpMethodType;
  accessMode?: 'read-only' | 'write';
  headers: Array<{ key: string; value: string }>;
  queryParams: Array<{ key: string; value: string }>;
  bodyTemplate: string;
  requestSchema?: Record<string, unknown>;
  responseSchema?: Record<string, unknown>;
  paginationConfig?: {
    limitParam: string;
    fieldsParam: string;
    cursorParam: string;
    defaultLimit: number;
    maxLimit: number;
  };
  syncEnabled?: boolean;
  syncEntityType?: string;
  lastSyncedAt?: string;
  envSecretKeys?: string[];
  envSecrets: Record<string, string>;
  enabled: boolean;
  connected: boolean;
  lastStatus?: number;
  lastTestedAt?: string;
  lastError?: string;
}

export interface McpToolState {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  accessMode?: 'read-only' | 'write';
  enabled: boolean;
}

export interface McpResourceState {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptState {
  name: string;
  description?: string;
}

export interface DiscoveredInsideApiState {
  id: string;
  name: string;
  toolName: string;
  description: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  baseUrl: string;
  path: string;
  requiredEnvKeys: string[];
}

export interface McpServerState {
  id: string;
  name: string;
  transport: 'sse' | 'stdio' | 'http';
  target: string;
  scriptFile?: string;
  runtime?: string;
  envFileName?: string;
  envKeys: string[];
  suggestedEnvKeys?: string[];
  insideApis?: DiscoveredInsideApiState[];
  running?: boolean;
  connected: boolean;
  enabled: boolean;
  tools: McpToolState[];
  resources?: McpResourceState[];
  prompts?: McpPromptState[];
  lastTestedAt?: string;
  lastError?: string;
  /** Background package install + first connect progress (MCP packages). */
  setupStatus?: {
    state: 'installing' | 'connecting' | 'ready' | 'failed';
    message: string;
    startedAt: string;
    finishedAt?: string;
  };
}

/** True while any MCP package is still installing or connecting in the background. */
export function hasMcpSetupInProgress(snapshot: WorkspaceSnapshot): boolean {
  return snapshot.mcpServers.some(
    (s) => s.setupStatus?.state === 'installing' || s.setupStatus?.state === 'connecting',
  );
}

export interface HitlApprovalRequest {
  approvalId: string;
  calls: Array<{
    callId: string;
    toolName: string;
    source: string;
    providerName: string;
    method?: string;
    target?: string;
    accessMode: 'read-only' | 'write';
    arguments: Record<string, unknown>;
  }>;
}

export interface SkillState {
  skill_id: string;
  tenant_id: string;
  owner_id: string;
  name: string;
  description: string;
  triggers: string[];
  allowed_tools: string[];
  version: number;
  is_active: boolean;
  updated_at: string;
  markdownBody: string;
  rawSkillMd: string;
}

export interface MemoryFactState {
  memory_id: string;
  tenant_id: string;
  user_id: string;
  scope: string;
  category: string;
  fact_text: string;
  confidence: number;
  updated_at: string;
}

export interface AuditLogState {
  audit_id: string;
  trace_id: string;
  server_name: string;
  tool_name: string;
  access_mode: string;
  args_redacted: string;
  record_count: number;
  result_summary: string;
  latency_ms: number;
  status: string;
  created_at: string;
}

export interface GenAiSpanState {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  model?: string;
  toolName?: string;
  inputTokens?: number;
  outputTokens?: number;
  finishReason?: string;
  durationMs: number;
  status: string;
}

export interface WorkspaceSnapshot {
  aiProviders: {
    activeProviderId: string | null;
    primarySlot?: ModelSlotSummary | null;
    fastSlot?: ModelSlotSummary | null;
    providers: AiProviderState[];
  };
  activeProvider: {
    id: string;
    label: string;
    provider: AiProviderType;
    model: string;
  } | null;
  dataApis: DataApiState[];
  mcpServers: McpServerState[];
  skillsCount?: number;
  mediatorCount?: number;
  ragContext: string;
  connectedCount: number;
}

export interface ToolExecutionBadge {
  id: string;
  callId: string;
  source: 'mcp' | 'data-api' | 'mediator-rag' | 'skill' | 'analytics';
  providerName: string;
  toolName: string;
  status: 'success' | 'error' | 'hitl_pending' | 'rejected' | 'fallback_rag';
  httpStatus?: number;
  durationMs: number;
  summary: string;
  freshnessNotice?: string;
  recordCount?: number;
  arguments?: Record<string, unknown>;
}

/** Body for POST /api/connections/detect ("Connect a business app"). */
export interface DetectConnectionPayload {
  url?: string;
  name?: string;
  credentials?: string;
  files?: Array<{ name: string; content: string; encoding?: 'utf8' | 'base64' }>;
}

/** Plain-language result of POST /api/connections/detect. */
export interface DetectedConnection {
  ok: boolean;
  kind: 'business-app' | 'data-source';
  technicalKind: 'mcp' | 'odata' | 'openapi' | 'rest';
  name: string;
  plainSummary: string;
  accessLevel: 'read-only' | 'can-edit' | 'can-delete';
  accessLabel: string;
  capabilities: string[];
  importedApisCount: number;
  importedApiNames: string[];
  serverId?: string;
  apiIds?: string[];
  warning?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  timestamp: string;
  streaming?: boolean;
  toolExecutions?: ToolExecutionBadge[];
}

export function exportChatTranscriptMarkdown(messages: ChatMessage[]): string {
  return messages
    .map((m) => `### ${m.role === 'user' ? 'User' : 'AI Assistant'}\n${m.text}`)
    .join('\n\n---\n\n');
}
export const SUGGESTED_PROMPTS = [
  'Summarize connected Data APIs and MCP tools',
  'Query all active endpoints and format a table',
  'Create an executive status summary',
];

export const PROVIDER_LABELS: Record<AiProviderType, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic Claude',
  google: 'Google AI',
  groq: 'Groq',
  mistral: 'Mistral',
  openrouter: 'OpenRouter',
  ollama: 'Ollama',
  custom: 'Custom OpenAI-Compatible',
};

export function previewKeyPrefixDetection(
  rawKey: string,
  overrideProvider: 'auto' | AiProviderType = 'auto',
  baseUrl = '',
): {
  provider: AiProviderType;
  label: string;
  confidence: 'prefix' | 'base-url' | 'manual' | 'unknown';
} {
  const key = rawKey.trim();
  const cleanUrl = baseUrl.trim();
  if (cleanUrl && /^https?:\/\/(?:localhost|127\.0\.0\.1):11434/i.test(cleanUrl)) {
    return { provider: 'ollama', label: PROVIDER_LABELS.ollama, confidence: 'base-url' };
  }
  if (key.startsWith('sk-ant-')) {
    return { provider: 'anthropic', label: PROVIDER_LABELS.anthropic, confidence: 'prefix' };
  }
  if (key.startsWith('sk-or-')) {
    return { provider: 'openrouter', label: PROVIDER_LABELS.openrouter, confidence: 'prefix' };
  }
  if (key.startsWith('gsk_')) {
    return { provider: 'groq', label: PROVIDER_LABELS.groq, confidence: 'prefix' };
  }
  if (key.startsWith('AIza') || key.startsWith('AQ.')) {
    return { provider: 'google', label: PROVIDER_LABELS.google, confidence: 'prefix' };
  }
  if (key.startsWith('sk-')) {
    if (cleanUrl && !cleanUrl.includes('api.openai.com')) {
      return {
        provider: overrideProvider !== 'auto' ? overrideProvider : 'custom',
        label:
          overrideProvider !== 'auto'
            ? PROVIDER_LABELS[overrideProvider]
            : PROVIDER_LABELS.custom,
        confidence: 'base-url',
      };
    }
    return { provider: 'openai', label: PROVIDER_LABELS.openai, confidence: 'prefix' };
  }
  if (cleanUrl) {
    const p = overrideProvider !== 'auto' ? overrideProvider : 'custom';
    return { provider: p, label: PROVIDER_LABELS[p], confidence: 'base-url' };
  }
  if (overrideProvider !== 'auto') {
    return {
      provider: overrideProvider,
      label: PROVIDER_LABELS[overrideProvider],
      confidence: 'manual',
    };
  }
  return { provider: 'custom', label: 'Select Provider or Base URL', confidence: 'unknown' };
}

function createWelcomeMessages(): ChatMessage[] {
  return [
    {
      id: 'welcome',
      role: 'assistant',
      text: 'Welcome to **Integration Assistance**. Connect any AI API key (OpenAI, Anthropic, Google, Groq, Mistral, OpenRouter, or custom endpoints), dynamic **Data APIs**, and multiple **MCP Servers** inside Settings → Connections.',
      timestamp: new Date().toISOString(),
    },
  ];
}

// Reactive shared state across workspace & mini window
let sharedUser: PublicUserProfile | null = null;
let sharedAuthChecked = false;
let sharedAuthNotice = '';
let sharedSnapshot: WorkspaceSnapshot = {
  aiProviders: { activeProviderId: null, primarySlot: null, fastSlot: null, providers: [] },
  activeProvider: null,
  dataApis: [],
  mcpServers: [],
  skillsCount: 0,
  mediatorCount: 0,
  ragContext: '',
  connectedCount: 0,
};
let sharedMessages: ChatMessage[] = createWelcomeMessages();
let sharedChatLoading = false;
let activeChatAbortController: AbortController | null = null;
let sharedHitlRequest: HitlApprovalRequest | null = null;
let sharedHitlBusy = false;
let snapshotInFlight: Promise<void> | null = null;

/** One saved conversation in the chat history side panel. */
export interface ChatThreadSummary {
  threadId: string;
  title: string;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
}

function createThreadId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `chat-${Date.now().toString(36)}-${rand}`;
}

// Current conversation + chat history list (shared by the full workspace and the Mini Window).
let sharedThreadId = createThreadId();
let sharedThreads: ChatThreadSummary[] = [];
let sharedThreadsLoading = false;

const authSubs = new Set<() => void>();
const snapshotSubs = new Set<() => void>();
const msgSubs = new Set<() => void>();

function notifyAuth() {
  for (const cb of authSubs) cb();
}

function notifySnapshot() {
  for (const cb of snapshotSubs) cb();
}

let pendingMessagesFrame: ReturnType<typeof setTimeout> | number | null = null;

function notifyMessages() {
  if (pendingMessagesFrame !== null) {
    if (typeof cancelAnimationFrame === 'function' && typeof pendingMessagesFrame === 'number') {
      cancelAnimationFrame(pendingMessagesFrame);
    } else {
      clearTimeout(pendingMessagesFrame as ReturnType<typeof setTimeout>);
    }
    pendingMessagesFrame = null;
  }
  for (const cb of msgSubs) cb();
}

/**
 * Coalesces high-frequency updates (streamed tokens) into at most one notification per
 * animation frame, so long answers stream smoothly instead of re-rendering on every token.
 */
function scheduleNotifyMessages() {
  if (pendingMessagesFrame !== null) return;
  const flush = () => {
    pendingMessagesFrame = null;
    for (const cb of msgSubs) cb();
  };
  pendingMessagesFrame =
    typeof requestAnimationFrame === 'function' ? requestAnimationFrame(flush) : setTimeout(flush, 16);
}

function setSharedChatLoading(next: boolean) {
  sharedChatLoading = next;
  notifyMessages();
}

function setSharedHitlRequest(next: HitlApprovalRequest | null) {
  sharedHitlRequest = next;
  notifyMessages();
}

function setSharedHitlBusy(next: boolean) {
  sharedHitlBusy = next;
  notifyMessages();
}

export function setAuthSessionState(user: PublicUserProfile | null) {
  sharedUser = user;
  sharedAuthChecked = true;
  if (user) {
    sharedAuthNotice = '';
  }
  notifyAuth();
}

export function setWorkspaceSnapshotState(next: WorkspaceSnapshot) {
  sharedSnapshot = next;
  notifySnapshot();
}

export function syncActiveProviderModel(
  modelName?: string,
  providerId?: string,
  providerLabel?: string,
) {
  const clean = typeof modelName === 'string' ? modelName.trim() : '';
  if (!clean || !sharedSnapshot.activeProvider) return;
  const targetId = providerId?.trim() || sharedSnapshot.activeProvider.id;
  const nextLabel = providerLabel?.trim() || sharedSnapshot.activeProvider.label;
  if (
    sharedSnapshot.activeProvider.model === clean &&
    sharedSnapshot.activeProvider.id === targetId
  ) {
    return;
  }
  sharedSnapshot = {
    ...sharedSnapshot,
    activeProvider: {
      ...sharedSnapshot.activeProvider,
      id: targetId,
      label: nextLabel,
      model: clean,
    },
    aiProviders: {
      ...sharedSnapshot.aiProviders,
      activeProviderId: targetId,
      primarySlot: sharedSnapshot.aiProviders.primarySlot
        ? { ...sharedSnapshot.aiProviders.primarySlot, providerId: targetId, label: nextLabel, model: clean }
        : sharedSnapshot.aiProviders.primarySlot,
      providers: sharedSnapshot.aiProviders.providers.map((p) =>
        p.id === targetId ? { ...p, activeModel: clean } : p,
      ),
    },
  };
  notifySnapshot();
}

/**
 * Auto-fallback removed `unavailableModel` from a key: drop it from local state and switch the
 * active selection (header + the model sent with the next request) to `nextModel` right away,
 * then re-read the authoritative snapshot from the server.
 */
export function applyModelRetirement(info: {
  unavailableModel?: string;
  nextModel?: string | null;
  providerId?: string;
  providerLabel?: string;
}) {
  const gone = info.unavailableModel?.replace(/^models\//, '').trim();
  if (gone) {
    sharedSnapshot = {
      ...sharedSnapshot,
      aiProviders: {
        ...sharedSnapshot.aiProviders,
        providers: sharedSnapshot.aiProviders.providers.map((p) =>
          !info.providerId || p.id === info.providerId
            ? {
                ...p,
                availableModels: p.availableModels.filter((m) => m !== gone),
                activeModel: p.activeModel === gone && info.nextModel ? info.nextModel : p.activeModel,
              }
            : p,
        ),
      },
    };
    notifySnapshot();
  }
  if (info.nextModel) {
    syncActiveProviderModel(info.nextModel, info.providerId, info.providerLabel);
  }
  void refreshWorkspaceSnapshotNow();
}

/** Re-reads /api/workspace/snapshot outside of React (dedupes concurrent calls). */
export async function refreshWorkspaceSnapshotNow(): Promise<void> {
  if (!sharedUser) return;
  if (snapshotInFlight) {
    await snapshotInFlight;
    return;
  }
  snapshotInFlight = (async () => {
    try {
      const data = await apiJson<WorkspaceSnapshot>('/api/workspace/snapshot');
      setWorkspaceSnapshotState(data);
    } catch {
      // Ignore if unauthenticated or offline
    } finally {
      snapshotInFlight = null;
    }
  })();
  await snapshotInFlight;
}

export function resetClientStoreForTests() {
  sharedUser = null;
  sharedAuthChecked = false;
  sharedAuthNotice = '';
  sharedSnapshot = {
    aiProviders: { activeProviderId: null, primarySlot: null, fastSlot: null, providers: [] },
    activeProvider: null,
    dataApis: [],
    mcpServers: [],
    skillsCount: 0,
    mediatorCount: 0,
    ragContext: '',
    connectedCount: 0,
  };
  sharedMessages = createWelcomeMessages();
  sharedChatLoading = false;
  sharedHitlRequest = null;
  sharedHitlBusy = false;
  snapshotInFlight = null;
  sharedThreadId = createThreadId();
  sharedThreads = [];
  sharedThreadsLoading = false;
  threadsInFlight = null;
}

function friendlyHttpStatusMessage(status: number, url: string): string {
  const isAuthAttempt = url.includes('/api/auth/');
  if (status === 401) {
    return isAuthAttempt
      ? 'Your credentials were not accepted. Please check your email, username, password, or PIN.'
      : 'Your session has expired. Please sign in again.';
  }
  if (status === 403) {
    return 'You do not have permission to perform this action.';
  }
  if (status === 404) {
    return 'The requested service endpoint could not be reached. Please check that the workspace server is running.';
  }
  if (status === 408 || status === 504) {
    return 'The request took too long to respond. Please verify your endpoint and try again.';
  }
  if (status === 429) {
    return 'Too many requests were sent in a short time. Please wait a moment and try again.';
  }
  if (status >= 500) {
    return 'Unable to reach the workspace backend service. Make sure the app server is running (`npm run dev`) and try again.';
  }
  return `The request could not be completed (status ${status}). Please check your inputs and try again.`;
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      credentials: 'include',
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
      },
    });
  } catch {
    throw new Error(
      'Unable to connect to the workspace server. Check that the server is running and you are online.',
    );
  }

  let rawText = '';
  try {
    rawText = await res.text();
  } catch {
    rawText = '';
  }

  let parsed: (T & { error?: string; message?: string }) | null = null;
  if (rawText.trim()) {
    try {
      parsed = JSON.parse(rawText) as T & { error?: string; message?: string };
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    if (res.status === 401 && !url.includes('/api/auth/') && sharedUser) {
      sharedAuthNotice = 'Your session expired. Please sign in again to continue.';
      setAuthSessionState(null);
    }
    const serverMessage =
      typeof parsed?.error === 'string' && parsed.error.trim()
        ? parsed.error.trim()
        : typeof parsed?.message === 'string' && parsed.message.trim()
          ? parsed.message.trim()
          : '';
    throw new Error(serverMessage || friendlyHttpStatusMessage(res.status, url));
  }

  if (parsed === null) {
    throw new Error(
      'The server returned an unexpected response instead of data. Make sure the workspace server is running (`npm run dev`).',
    );
  }

  return parsed;
}

export interface UsageSummaryDto {
  quota: {
    allowed: boolean;
    reason?: string;
    userTokensUsed: number;
    tenantTokensUsed: number;
    userQuota: number;
    tenantQuota: number;
    requestsInWindow: number;
  };
  settings: {
    userQuota: number;
    tenantQuota: number;
  };
  envDefaults: {
    userQuota: number;
    tenantQuota: number;
  };
  canManage: boolean;
}

export function fetchUsageSummary(): Promise<UsageSummaryDto> {
  return apiJson<UsageSummaryDto>('/api/usage');
}

export function saveUsageSettings(patch: {
  userQuota?: number | null;
  tenantQuota?: number | null;
}): Promise<UsageSummaryDto> {
  return apiJson<UsageSummaryDto>('/api/usage/settings', {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
}

export function resetUsageCounters(scope: 'user' | 'tenant' = 'user'): Promise<UsageSummaryDto> {
  return apiJson<UsageSummaryDto>('/api/usage/reset', {
    method: 'POST',
    body: JSON.stringify({ scope }),
  });
}

export function useAuthSession() {
  const [user, setUser] = useState<PublicUserProfile | null>(() => sharedUser);
  const [checked, setChecked] = useState<boolean>(() => sharedAuthChecked);
  const [authNotice, setAuthNotice] = useState<string>(() => sharedAuthNotice);

  const refreshSession = useCallback(async () => {
    try {
      const data = await apiJson<{ authenticated: boolean; user: PublicUserProfile | null }>(
        '/api/auth/session',
      );
      setAuthSessionState(data.authenticated ? data.user : null);
    } catch {
      setAuthSessionState(null);
    }
  }, []);

  useEffect(() => {
    const sync = () => {
      setUser(sharedUser);
      setChecked(sharedAuthChecked);
      setAuthNotice(sharedAuthNotice);
    };
    authSubs.add(sync);
    if (!sharedAuthChecked) {
      void refreshSession();
    }
    return () => {
      authSubs.delete(sync);
    };
  }, [refreshSession]);

  const login = useCallback(async (identifier: string, password: string) => {
    const data = await apiJson<{ user: PublicUserProfile }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier, password }),
    });
    setAuthSessionState(data.user);
    return data.user;
  }, []);

  const loginWithPin = useCallback(async (pin: string, identifier?: string) => {
    const data = await apiJson<{ user: PublicUserProfile }>('/api/auth/pin-login', {
      method: 'POST',
      body: JSON.stringify({ pin, identifier }),
    });
    setAuthSessionState(data.user);
    return data.user;
  }, []);

  const register = useCallback(
    async (payload: {
      email: string;
      username: string;
      name: string;
      role?: string;
      password: string;
      pin?: string;
    }) => {
      const data = await apiJson<{ user: PublicUserProfile }>('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setAuthSessionState(data.user);
      return data.user;
    },
    [],
  );

  const updateProfile = useCallback(
    async (patch: {
      name?: string;
      email?: string;
      username?: string;
      role?: string;
      avatarUrl?: string;
      preferences?: Partial<PublicUserProfile['preferences']>;
      newPin?: string;
      clearPin?: boolean;
      currentPassword?: string;
      newPassword?: string;
    }) => {
      const data = await apiJson<{ user: PublicUserProfile }>('/api/profile', {
        method: 'PUT',
        body: JSON.stringify(patch),
      });
      setAuthSessionState(data.user);
      return data.user;
    },
    [],
  );

  const logout = useCallback(async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' });
    } finally {
      sharedMessages = createWelcomeMessages();
      sharedChatLoading = false;
      sharedThreadId = createThreadId();
      sharedThreads = [];
      notifyMessages();
      setAuthSessionState(null);
    }
  }, []);

  const listActiveSessions = useCallback(async () => {
    const data = await apiJson<{ sessions: SessionSummaryDto[] }>('/api/sessions');
    return data.sessions;
  }, []);

  const revokeSession = useCallback(async (sessionId: string) => {
    const data = await apiJson<{ ok: boolean; revokedCurrent: boolean; sessions: SessionSummaryDto[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE' },
    );
    if (data.revokedCurrent) {
      setAuthSessionState(null);
    }
    return data.sessions;
  }, []);

  const revokeOtherSessions = useCallback(async () => {
    const data = await apiJson<{ ok: boolean; revokedCount: number; sessions: SessionSummaryDto[] }>(
      '/api/sessions/revoke-others',
      { method: 'POST', body: JSON.stringify({}) },
    );
    return data;
  }, []);

  return {
    user,
    checked,
    authNotice,
    refreshSession,
    login,
    loginWithPin,
    register,
    updateProfile,
    logout,
    listActiveSessions,
    revokeSession,
    revokeOtherSessions,
  };
}

export function useWorkspaceSnapshot() {
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot>(() => sharedSnapshot);

  const refreshSnapshot = useCallback(async () => {
    if (!sharedUser) return;
    if (snapshotInFlight) {
      await snapshotInFlight;
      return;
    }
    snapshotInFlight = (async () => {
      try {
        const data = await apiJson<WorkspaceSnapshot>('/api/workspace/snapshot');
        setWorkspaceSnapshotState(data);
      } catch {
        // Ignore if unauthenticated or offline
      } finally {
        snapshotInFlight = null;
      }
    })();
    await snapshotInFlight;
  }, []);

  useEffect(() => {
    const sync = () => setSnapshot(sharedSnapshot);
    snapshotSubs.add(sync);
    return () => {
      snapshotSubs.delete(sync);
    };
  }, []);

  const detectAndValidateProvider = useCallback(
    async (payload: {
      id?: string;
      label?: string;
      provider?: AiProviderType;
      apiKey: string;
      baseUrl?: string;
      activeModel?: string;
      setActive?: boolean;
    }) => {
      const data = await apiJson<{
        connected: boolean;
        detectedProvider: AiProviderType;
        confidence: 'prefix' | 'base-url' | 'manual';
        models: string[];
        snapshot: WorkspaceSnapshot;
      }>('/api/providers/detect-validate', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
      return data;
    },
    [],
  );

  const updateProvider = useCallback(
    async (
      id: string,
      patch: {
        label?: string;
        activeModel?: string;
        fastModel?: string;
        baseUrl?: string;
        enabled?: boolean;
        setActive?: boolean;
        setSlot?: 'primary' | 'fast' | 'both';
      },
    ) => {
      const data = await apiJson<{ snapshot: WorkspaceSnapshot }>(
        `/api/providers/${encodeURIComponent(id)}`,
        {
          method: 'PUT',
          body: JSON.stringify(patch),
        },
      );
      if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
    },
    [],
  );

  const deleteProvider = useCallback(async (id: string) => {
    const data = await apiJson<{ snapshot: WorkspaceSnapshot }>(
      `/api/providers/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
    if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
  }, []);

  const saveDataApi = useCallback(
    async (payload: {
      id?: string;
      name: string;
      toolName?: string;
      description?: string;
      url?: string;
      baseUrl?: string;
      path?: string;
      method: HttpMethodType;
      accessMode?: 'read-only' | 'write';
      headers: Array<{ key: string; value: string }>;
      queryParams: Array<{ key: string; value: string }>;
      bodyTemplate?: string;
      requestSchema?: Record<string, unknown>;
      responseSchema?: Record<string, unknown>;
      paginationConfig?: {
        limitParam: string;
        fieldsParam: string;
        cursorParam: string;
        defaultLimit: number;
        maxLimit: number;
      };
      syncEnabled?: boolean;
      syncEntityType?: string;
      envText?: string;
      enabled?: boolean;
    }) => {
      const data = await apiJson<{ apiId: string; snapshot: WorkspaceSnapshot }>('/api/data-apis', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
      return data;
    },
    [],
  );

  const testDataApi = useCallback(
    async (payload: {
      id?: string;
      name: string;
      toolName?: string;
      description?: string;
      url?: string;
      baseUrl?: string;
      path?: string;
      method: HttpMethodType;
      accessMode?: 'read-only' | 'write';
      headers: Array<{ key: string; value: string }>;
      queryParams: Array<{ key: string; value: string }>;
      bodyTemplate?: string;
      requestSchema?: Record<string, unknown>;
      responseSchema?: Record<string, unknown>;
      paginationConfig?: {
        limitParam: string;
        fieldsParam: string;
        cursorParam: string;
        defaultLimit: number;
        maxLimit: number;
      };
      syncEnabled?: boolean;
      syncEntityType?: string;
      envText?: string;
      enabled?: boolean;
    }) => {
      const data = await apiJson<{
        connected: boolean;
        status: number;
        statusText: string;
        preview: string;
        snapshot: WorkspaceSnapshot;
      }>('/api/data-apis/test', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
      return data;
    },
    [],
  );

  const syncDataApi = useCallback(async (apiId: string, fullSync = false) => {
    const data = await apiJson<{
      ok: boolean;
      ingestedCount: number;
      deduplicated: boolean;
      syncedAt: string;
      snapshot: WorkspaceSnapshot;
    }>(`/api/data-apis/${encodeURIComponent(apiId)}/sync`, {
      method: 'POST',
      body: JSON.stringify({ fullSync }),
    });
    if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
    return data;
  }, []);

  const toggleDataApi = useCallback(async (apiId: string, enabled: boolean) => {
    const data = await apiJson<{ snapshot: WorkspaceSnapshot }>(
      `/api/data-apis/${encodeURIComponent(apiId)}/toggle`,
      { method: 'POST', body: JSON.stringify({ enabled }) },
    );
    if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
  }, []);

  const deleteDataApi = useCallback(async (apiId: string) => {
    const data = await apiJson<{ snapshot: WorkspaceSnapshot }>(
      `/api/data-apis/${encodeURIComponent(apiId)}`,
      { method: 'DELETE' },
    );
    if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
  }, []);

  const saveMcpServer = useCallback(
    async (payload: {
      id?: string;
      name: string;
      transport?: 'sse' | 'stdio' | 'http';
      target: string;
      envText?: string;
      enabled?: boolean;
    }) => {
      const data = await apiJson<{ server: McpServerState; snapshot: WorkspaceSnapshot }>(
        payload.id ? `/api/mcp/servers/${encodeURIComponent(payload.id)}` : '/api/mcp/servers',
        {
          method: payload.id ? 'PUT' : 'POST',
          body: JSON.stringify(payload),
        },
      );
      if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
      return data;
    },
    [],
  );

  const testMcpServer = useCallback(
    async (payload: {
      id?: string;
      name: string;
      transport?: 'sse' | 'stdio' | 'http';
      target: string;
      envText?: string;
    }) => {
      const data = await apiJson<{
        connected: boolean;
        tools: McpToolState[];
        resources?: McpResourceState[];
        prompts?: McpPromptState[];
        snapshot: WorkspaceSnapshot;
      }>('/api/mcp/test', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
      return data;
    },
    [],
  );

  const testSavedMcpServer = useCallback(async (serverId: string) => {
    const data = await apiJson<{
      connected: boolean;
      tools: McpToolState[];
      resources?: McpResourceState[];
      prompts?: McpPromptState[];
      snapshot: WorkspaceSnapshot;
    }>(`/api/mcp/servers/${encodeURIComponent(serverId)}/test`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
    return data;
  }, []);

  const startMcpServer = useCallback(async (serverId: string) => {
    const data = await apiJson<{ ok: boolean; snapshot: WorkspaceSnapshot }>(
      `/api/mcp/servers/${encodeURIComponent(serverId)}/start`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
  }, []);

  const stopMcpServer = useCallback(async (serverId: string) => {
    const data = await apiJson<{ ok: boolean; snapshot: WorkspaceSnapshot }>(
      `/api/mcp/servers/${encodeURIComponent(serverId)}/stop`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
  }, []);

  const toggleMcpServer = useCallback(async (serverId: string, enabled: boolean) => {
    const data = await apiJson<{ snapshot: WorkspaceSnapshot }>(
      `/api/mcp/servers/${encodeURIComponent(serverId)}/toggle`,
      { method: 'POST', body: JSON.stringify({ enabled }) },
    );
    if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
  }, []);

  const toggleMcpTool = useCallback(
    async (
      serverId: string,
      toolName: string,
      enabled: boolean,
      accessMode?: 'read-only' | 'write',
    ) => {
      const data = await apiJson<{ snapshot: WorkspaceSnapshot }>(
        `/api/mcp/servers/${encodeURIComponent(serverId)}/toggle-tool`,
        {
          method: 'POST',
          body: JSON.stringify({ toolName, enabled, ...(accessMode ? { accessMode } : {}) }),
        },
      );
      if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
    },
    [],
  );

  const deleteMcpServer = useCallback(async (serverId: string) => {
    const data = await apiJson<{ snapshot: WorkspaceSnapshot }>(
      `/api/mcp/servers/${encodeURIComponent(serverId)}`,
      { method: 'DELETE' },
    );
    if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
  }, []);

  const ingestMcpFiles = useCallback(
    async (
      files: Array<{ name: string; content: string; encoding?: 'utf8' | 'base64' }>,
      targetServerId?: string,
      envText?: string,
    ) => {
      const data = await apiJson<{
        ok: boolean;
        summary: string[];
        boundEnvKeys: string[];
        savedScripts: Array<{ fileName: string; runtime: string; path: string }>;
        snapshot: WorkspaceSnapshot;
      }>('/api/mcp/ingest', {
        method: 'POST',
        body: JSON.stringify({
          files,
          ...(targetServerId ? { targetServerId } : {}),
          ...(envText?.trim() ? { envText } : {}),
        }),
      });
      if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
      return data;
    },
    [],
  );

  const bindMcpEnv = useCallback(async (serverId: string, envText: string) => {
    const data = await apiJson<{
      ok: boolean;
      syncedApis?: number;
      snapshot: WorkspaceSnapshot;
    }>(`/api/mcp/servers/${encodeURIComponent(serverId)}/env`, {
      method: 'POST',
      body: JSON.stringify({ envText }),
    });
    if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
    return data;
  }, []);

  const importMcpInsideApis = useCallback(async (serverId: string) => {
    const data = await apiJson<{
      ok: boolean;
      importedCount: number;
      importedNames: string[];
      snapshot: WorkspaceSnapshot;
    }>(`/api/mcp/servers/${encodeURIComponent(serverId)}/import-apis`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
    return data;
  }, []);

  const retestDataApi = useCallback(async (apiId: string) => {
    const data = await apiJson<{
      connected: boolean;
      status: number;
      statusText: string;
      snapshot: WorkspaceSnapshot;
    }>(`/api/data-apis/${encodeURIComponent(apiId)}/retest`, { method: 'POST', body: '{}' });
    if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
    return data;
  }, []);

  const detectConnection = useCallback(async (payload: DetectConnectionPayload) => {
    const data = await apiJson<{ result: DetectedConnection; snapshot: WorkspaceSnapshot }>(
      '/api/connections/detect',
      { method: 'POST', body: JSON.stringify(payload) },
    );
    if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
    return data.result;
  }, []);

  const updateRagContext = useCallback(async (ragContext: string) => {
    const data = await apiJson<{ snapshot: WorkspaceSnapshot }>('/api/rag', {
      method: 'PUT',
      body: JSON.stringify({ ragContext }),
    });
    if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
  }, []);

  return {
    snapshot,
    refreshSnapshot,
    detectAndValidateProvider,
    updateProvider,
    deleteProvider,
    saveDataApi,
    testDataApi,
    syncDataApi,
    toggleDataApi,
    deleteDataApi,
    saveMcpServer,
    testMcpServer,
    testSavedMcpServer,
    startMcpServer,
    stopMcpServer,
    toggleMcpServer,
    toggleMcpTool,
    deleteMcpServer,
    ingestMcpFiles,
    bindMcpEnv,
    importMcpInsideApis,
    retestDataApi,
    detectConnection,
    updateRagContext,
  };
}

export function useGovernanceApi() {
  const listSkills = useCallback(async (): Promise<SkillState[]> => {
    const data = await apiJson<{ skills: SkillState[] }>('/api/skills');
    return data.skills ?? [];
  }, []);

  const saveSkill = useCallback(
    async (payload: { id?: string; rawSkillMd: string; isActive?: boolean }): Promise<SkillState> => {
      const targetUrl = payload.id
        ? `/api/skills/${encodeURIComponent(payload.id)}`
        : '/api/skills';
      const data = await apiJson<{ skill: SkillState; snapshot?: WorkspaceSnapshot }>(targetUrl, {
        method: payload.id ? 'PUT' : 'POST',
        body: JSON.stringify(payload),
      });
      if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
      return data.skill;
    },
    [],
  );

  const toggleSkill = useCallback(async (skillId: string, isActive: boolean): Promise<void> => {
    const data = await apiJson<{ ok: boolean; snapshot?: WorkspaceSnapshot }>(
      `/api/skills/${encodeURIComponent(skillId)}/toggle`,
      {
        method: 'POST',
        body: JSON.stringify({ isActive }),
      },
    );
    if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
  }, []);

  const deleteSkill = useCallback(async (skillId: string): Promise<void> => {
    const data = await apiJson<{ ok: boolean; snapshot?: WorkspaceSnapshot }>(
      `/api/skills/${encodeURIComponent(skillId)}`,
      { method: 'DELETE' },
    );
    if (data.snapshot) setWorkspaceSnapshotState(data.snapshot);
  }, []);

  const listMemories = useCallback(async (): Promise<MemoryFactState[]> => {
    const data = await apiJson<{ memories: MemoryFactState[] }>('/api/memories');
    return data.memories ?? [];
  }, []);

  const distillMemories = useCallback(async (threadId = 'default'): Promise<MemoryFactState[]> => {
    const data = await apiJson<{ ok: boolean; memories: MemoryFactState[] }>('/api/memories/distill', {
      method: 'POST',
      body: JSON.stringify({ threadId }),
    });
    return data.memories ?? [];
  }, []);

  const compactMemories = useCallback(
    async (): Promise<{ pruned: number; merged: number; memories: MemoryFactState[] }> => {
      const data = await apiJson<{
        ok: boolean;
        pruned: number;
        merged: number;
        memories: MemoryFactState[];
      }>('/api/memories/compact', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      return {
        pruned: data.pruned ?? 0,
        merged: data.merged ?? 0,
        memories: data.memories ?? [],
      };
    },
    [],
  );

  const listAuditLogs = useCallback(async (): Promise<AuditLogState[]> => {
    const data = await apiJson<{ auditLogs: AuditLogState[] }>('/api/audit-logs');
    return data.auditLogs ?? [];
  }, []);

  const listTelemetry = useCallback(async (): Promise<{
    spans: GenAiSpanState[];
    metrics: {
      totalSpans: number;
      avgOperationDurationMs: number;
      totalInputTokens: number;
      totalOutputTokens: number;
    };
  }> => {
    const data = await apiJson<{
      spans: GenAiSpanState[];
      metrics: {
        totalSpans: number;
        avgOperationDurationMs: number;
        totalInputTokens: number;
        totalOutputTokens: number;
      };
    }>('/api/telemetry/traces');
    return {
      spans: data.spans ?? [],
      metrics: data.metrics ?? {
        totalSpans: 0,
        avgOperationDurationMs: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
      },
    };
  }, []);

  return {
    listSkills,
    saveSkill,
    toggleSkill,
    deleteSkill,
    listMemories,
    distillMemories,
    compactMemories,
    listAuditLogs,
    listTelemetry,
  };
}

let sharedThreadsError = '';

const TOOL_SOURCES: ReadonlySet<string> = new Set(['mcp', 'data-api', 'mediator-rag', 'skill', 'analytics']);
const TOOL_STATUSES: ReadonlySet<string> = new Set(['success', 'error', 'hitl_pending', 'rejected', 'fallback_rag']);

interface StoredThreadMessageDto {
  msgId: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  toolSummaries?: Array<{
    id: string;
    callId: string;
    source: string;
    providerName: string;
    toolName: string;
    status: string;
    durationMs: number;
    summary: string;
    freshnessNotice?: string;
  }>;
}

function storedToChatMessage(m: StoredThreadMessageDto): ChatMessage {
  return {
    id: m.msgId,
    role: m.role,
    text: m.content,
    timestamp: m.createdAt,
    ...(m.toolSummaries && m.toolSummaries.length > 0
      ? {
          toolExecutions: m.toolSummaries.map((t) => ({
            id: t.id,
            callId: t.callId,
            source: (TOOL_SOURCES.has(t.source) ? t.source : 'data-api') as ToolExecutionBadge['source'],
            providerName: t.providerName,
            toolName: t.toolName,
            status: (TOOL_STATUSES.has(t.status) ? t.status : 'success') as ToolExecutionBadge['status'],
            durationMs: t.durationMs,
            summary: t.summary,
            freshnessNotice: t.freshnessNotice,
          })),
        }
      : {}),
  };
}

/** Reloads the signed-in user's chat threads for the history panel. */
let threadsInFlight: Promise<void> | null = null;
/** Thread currently being opened from the history panel (shows "Opening…"). */
let sharedOpeningThreadId: string | null = null;

export async function refreshChatThreads(): Promise<void> {
  if (!sharedUser) return;
  // Opening/closing the panel quickly or several callers at once share one request.
  if (threadsInFlight) return threadsInFlight;
  threadsInFlight = (async () => {
    sharedThreadsLoading = true;
    notifyMessages();
    try {
      const data = await apiJson<{ threads: ChatThreadSummary[] }>('/api/chats');
      sharedThreads = Array.isArray(data.threads) ? data.threads : [];
      sharedThreadsError = '';
    } catch (err) {
      sharedThreadsError = err instanceof Error ? err.message : 'Could not load chat history.';
    } finally {
      sharedThreadsLoading = false;
      threadsInFlight = null;
      notifyMessages();
    }
  })();
  return threadsInFlight;
}

/**
 * Starts a fresh conversation in a NEW thread. Earlier threads stay saved in history.
 * Refused while a reply is still streaming so the answer cannot land in the wrong chat.
 */
export function startNewChat(): boolean {
  if (sharedChatLoading) return false;
  sharedThreadId = createThreadId();
  sharedMessages = createWelcomeMessages();
  sharedHitlRequest = null;
  sharedThreadsError = '';
  notifyMessages();
  return true;
}

/** Opens a saved thread from history and loads its messages. */
export async function openChatThread(threadId: string): Promise<boolean> {
  if (sharedChatLoading) return false;
  if (threadId === sharedThreadId && sharedMessages.some((m) => m.id !== 'welcome')) return true;
  sharedOpeningThreadId = threadId;
  notifyMessages();
  try {
    const data = await apiJson<{ messages: StoredThreadMessageDto[] }>(
      `/api/chats/${encodeURIComponent(threadId)}/messages`,
    );
    const loaded = (Array.isArray(data.messages) ? data.messages : []).map(storedToChatMessage);
    sharedThreadId = threadId;
    sharedMessages = loaded.length > 0 ? loaded : createWelcomeMessages();
    sharedHitlRequest = null;
    sharedThreadsError = '';
    return true;
  } catch (err) {
    sharedThreadsError = err instanceof Error ? err.message : 'Could not open that chat.';
    return false;
  } finally {
    if (sharedOpeningThreadId === threadId) sharedOpeningThreadId = null;
    notifyMessages();
  }
}

/** Permanently deletes one saved thread; deleting the open chat starts a new one. */
export async function deleteChatThread(threadId: string): Promise<boolean> {
  if (sharedChatLoading && threadId === sharedThreadId) return false;
  try {
    await apiJson<{ ok: boolean }>(`/api/chats/${encodeURIComponent(threadId)}`, { method: 'DELETE' });
    sharedThreads = sharedThreads.filter((t) => t.threadId !== threadId);
    if (threadId === sharedThreadId) startNewChat();
    else notifyMessages();
    return true;
  } catch (err) {
    sharedThreadsError = err instanceof Error ? err.message : 'Could not delete that chat.';
    notifyMessages();
    return false;
  }
}

/** Approve / reject a pending write action (HITL) and append the outcome to the chat. */
async function submitHitlDecisionShared(approvalId: string, decision: 'approve' | 'reject'): Promise<void> {
  if (sharedHitlBusy) return;
  setSharedHitlBusy(true);
  const appendMessage = (msg: ChatMessage) => {
    sharedMessages = [...sharedMessages, msg];
    notifyMessages();
  };
  try {
    const data = await apiJson<{
      text: string;
      model: string;
      providerLabel: string;
      toolExecutions?: ToolExecutionBadge[];
    }>('/api/chat/hitl-decision', {
      method: 'POST',
      body: JSON.stringify({ approvalId, decision }),
    });

    syncActiveProviderModel(data.model);
    setSharedHitlRequest(null);
    appendMessage({
      id: `a-${Date.now()}`,
      role: 'assistant',
      text: data.text || (decision === 'reject' ? 'Action cancelled by user.' : 'Action executed.'),
      timestamp: new Date().toISOString(),
      toolExecutions: data.toolExecutions,
    });
  } catch (err) {
    setSharedHitlRequest(null);
    appendMessage({
      id: `err-${Date.now()}`,
      role: 'assistant',
      text: err instanceof Error ? err.message : 'Unable to resolve HITL decision.',
      timestamp: new Date().toISOString(),
    });
  } finally {
    setSharedHitlBusy(false);
  }
}

/** Current chat messages, read on demand (e.g. for export) without subscribing to updates. */
export function getChatMessagesSnapshot(): ChatMessage[] {
  return [...sharedMessages];
}

/**
 * Subscribes to the shared chat store but only re-renders when the selected slice changes
 * (compared field by field), so streaming tokens don't re-render unrelated UI.
 */
function useChatStoreSlice<T extends Record<string, unknown>>(select: () => T): T {
  const [slice, setSlice] = useState<T>(select);
  useEffect(() => {
    const sync = () =>
      setSlice((prev) => {
        const next = select();
        const keys = Object.keys(next);
        const same =
          keys.length === Object.keys(prev).length && keys.every((k) => Object.is(prev[k], next[k]));
        return same ? prev : next;
      });
    msgSubs.add(sync);
    sync();
    return () => {
      msgSubs.delete(sync);
    };
    // `select` is a stable module-level reader in every caller.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return slice;
}

const selectChatControls = () => ({
  hitlRequest: sharedHitlRequest,
  hitlBusy: sharedHitlBusy,
});

/**
 * Lightweight chat controls for the app shell: approvals and "New Chat" without
 * subscribing to every streamed token.
 */
export function useChatControls() {
  const { hitlRequest, hitlBusy } = useChatStoreSlice(selectChatControls);
  return {
    hitlRequest,
    hitlBusy,
    submitHitlDecision: submitHitlDecisionShared,
    clearConversation: startNewChat,
    getMessages: getChatMessagesSnapshot,
  };
}

const selectChatHistory = () => ({
  threads: sharedThreads,
  activeThreadId: sharedThreadId,
  loading: sharedThreadsLoading,
  chatBusy: sharedChatLoading,
  error: sharedThreadsError,
  activeHasMessages: sharedMessages.some((m) => m.id !== 'welcome'),
  openingThreadId: sharedOpeningThreadId,
});

/** Chat history side panel state (threads, the open thread, and actions). */
export function useChatHistory() {
  const state = useChatStoreSlice(selectChatHistory);

  return {
    ...state,
    refreshThreads: refreshChatThreads,
    openThread: openChatThread,
    deleteThread: deleteChatThread,
    startNewChat,
  };
}

export function stopChatGeneration(): void {
  if (activeChatAbortController) {
    activeChatAbortController.abort();
    activeChatAbortController = null;
  }
  setSharedChatLoading(false);
  sharedMessages = sharedMessages.map((m) =>
    m.streaming
      ? {
          ...m,
          streaming: false,
          text: m.text.trim() ? m.text : 'Response stopped.',
        }
      : m,
  );
  notifyMessages();
}

export function useChatEngine() {
  const { snapshot } = useWorkspaceSnapshot();
  const [messages, setMessages] = useState<ChatMessage[]>(() => sharedMessages);
  const [loading, setLoading] = useState<boolean>(() => sharedChatLoading);
  const [hitlRequest, setHitlRequest] = useState<HitlApprovalRequest | null>(() => sharedHitlRequest);
  const [hitlBusy, setHitlBusy] = useState<boolean>(() => sharedHitlBusy);

  useEffect(() => {
    const sync = () => {
      setMessages([...sharedMessages]);
      setLoading(sharedChatLoading);
      setHitlRequest(sharedHitlRequest);
      setHitlBusy(sharedHitlBusy);
    };
    msgSubs.add(sync);
    return () => {
      msgSubs.delete(sync);
    };
  }, []);

  const append = useCallback((msg: ChatMessage) => {
    sharedMessages = [...sharedMessages, msg];
    notifyMessages();
  }, []);

  // "New Chat": opens a fresh thread. It never deletes saved history.
  const clearConversation = useCallback(() => {
    stopChatGeneration();
    return startNewChat();
  }, []);

  const stopGeneration = useCallback(() => stopChatGeneration(), []);

  const submitHitlDecision = useCallback(submitHitlDecisionShared, []);

  const sendMessage = useCallback(
    async (textToSend: string) => {
      const trimmed = textToSend.trim();
      if (!trimmed || sharedChatLoading) return;

      const now = Date.now();
      append({
        id: `u-${now}`,
        role: 'user',
        text: trimmed,
        timestamp: new Date(now).toISOString(),
      });
      setSharedChatLoading(true);
      const controller = new AbortController();
      activeChatAbortController = controller;

      try {
        if (!snapshot.activeProvider) {
          const activeApis = snapshot.dataApis.filter((d) => d.enabled).length;
          const activeMcps = snapshot.mcpServers.filter((m) => m.enabled).length;
          append({
            id: `a-${Date.now()}`,
            role: 'assistant',
            text: `No AI model API key is connected yet.\n• Registered **Data APIs**: ${activeApis} enabled\n• Registered **MCP Servers**: ${activeMcps} enabled\n\nOpen **Settings → Connections** or **Settings → AI keys** to paste an API key from OpenAI, Anthropic, Google AI, Groq, Mistral, OpenRouter, or any OpenAI-compatible server.`,
            timestamp: new Date().toISOString(),
          });
          return;
        }

      // Total-budget history (newest turns intact, oldest trimmed first) instead of chopping
      // every message at 700 chars, so follow-ups about recent MCP/Data API tables stay accurate.
      const history = allocateHistoryBudget(
        sharedMessages
          // Exclude the message being sent now: the server appends it as the current turn.
          .filter((m) => m.id !== 'welcome' && m.id !== `u-${now}` && !m.streaming)
          .map((m) => ({ role: m.role, content: m.text })),
      );

      const requestBody = JSON.stringify({
        message: trimmed,
        threadId: sharedThreadId,
        providerId: snapshot.activeProvider.id,
        model: snapshot.activeProvider.model,
        history,
      });

      let handledSse = false;
      let streamRes: Response;
      try {
        streamRes = await fetch('/api/chat/stream', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: requestBody,
          signal: controller.signal,
        });
      } catch (fetchErr) {
        if (controller.signal.aborted || (fetchErr instanceof DOMException && fetchErr.name === 'AbortError')) {
          throw fetchErr;
        }
        // A raw network-level failure (server unreachable, connection dropped, etc.) throws a
        // bare "Failed to fetch" TypeError here -- never show that verbatim to the user.
        throw new Error(
          'Unable to connect to the workspace server. Check that the server is running and you are online.',
        );
      }

      const contentType = streamRes.headers.get('content-type') || '';
      if (streamRes.ok && contentType.includes('text/event-stream') && streamRes.body) {
        handledSse = true;
        const streamMsgId = `a-${Date.now()}`;
        append({
          id: streamMsgId,
          role: 'assistant',
          text: '',
          streaming: true,
          timestamp: new Date().toISOString(),
        });

        const reader = streamRes.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let gotTerminalEvent = false;

        const updateStreamMsg = (patch: Partial<ChatMessage>) => {
          sharedMessages = sharedMessages.map((m) =>
            m.id === streamMsgId ? { ...m, ...patch } : m,
          );
          notifyMessages();
        };

        const handleSseChunk = (rawBlock: string) => {
          const lines = rawBlock.split(/\r?\n/);
          let eventType = 'message';
          const dataLines: string[] = [];
          for (const line of lines) {
            if (line.startsWith('event:')) {
              eventType = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }
          if (dataLines.length === 0) return;
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
          } catch {
            return;
          }

          if (eventType === 'token') {
            const delta = typeof payload.delta === 'string' ? payload.delta : '';
            if (delta) {
              sharedMessages = sharedMessages.map((m) =>
                m.id === streamMsgId ? { ...m, text: `${m.text}${delta}` } : m,
              );
              // Many tokens per second: coalesce into one UI update per frame.
              scheduleNotifyMessages();
            }
          } else if (eventType === 'reset') {
            // Server is re-running this turn (e.g. retry after hitting the output token limit):
            // drop the partial text streamed so far; the new tokens follow.
            updateStreamMsg({ text: '' });
          } else if (eventType === 'hitl_required') {
            gotTerminalEvent = true;
            sharedMessages = sharedMessages.filter((m) => m.id !== streamMsgId);
            setSharedHitlRequest((payload.approvalRequest as HitlApprovalRequest) ?? null);
          } else if (eventType === 'meta') {
            if (typeof payload.model === 'string') {
              syncActiveProviderModel(
                payload.model,
                typeof payload.providerId === 'string' ? payload.providerId : undefined,
                typeof payload.providerLabel === 'string' ? payload.providerLabel : undefined,
              );
            }
          } else if (eventType === 'done') {
            gotTerminalEvent = true;
            const finalText = typeof payload.text === 'string' ? payload.text : '';
            if (typeof payload.model === 'string') {
              syncActiveProviderModel(
                payload.model,
                typeof payload.providerId === 'string' ? payload.providerId : undefined,
                typeof payload.providerLabel === 'string' ? payload.providerLabel : undefined,
              );
            }
            updateStreamMsg({
              text: finalText || 'The model returned an empty response. Please try again, or switch to a stronger model in the header.',
              streaming: false,
              toolExecutions: Array.isArray(payload.toolExecutions)
                ? (payload.toolExecutions as ToolExecutionBadge[])
                : undefined,
            });
          } else if (eventType === 'error') {
            gotTerminalEvent = true;
            if (payload.code === 'model_unavailable') {
              applyModelRetirement({
                unavailableModel: typeof payload.unavailableModel === 'string' ? payload.unavailableModel : undefined,
                nextModel: typeof payload.nextModel === 'string' ? payload.nextModel : null,
                providerId: typeof payload.providerId === 'string' ? payload.providerId : undefined,
                providerLabel: typeof payload.providerLabel === 'string' ? payload.providerLabel : undefined,
              });
            }
            updateStreamMsg({
              streaming: false,
              text:
                typeof payload.error === 'string'
                  ? payload.error
                  : 'Unable to complete chat request.',
            });
          }
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split(/\r?\n\r?\n/);
          buffer = blocks.pop() ?? '';
          for (const block of blocks) {
            if (block.trim()) handleSseChunk(block);
          }
        }
        if (buffer.trim()) {
          handleSseChunk(buffer);
        }
        if (!gotTerminalEvent) {
          updateStreamMsg({ streaming: false });
        }
      } else if (!streamRes.ok && streamRes.status !== 404) {
        let errText = '';
        try {
          const parsedErr = (await streamRes.json()) as { error?: string; message?: string };
          errText = parsedErr.error || parsedErr.message || '';
        } catch {
          errText = '';
        }
        if (streamRes.status === 401 && sharedUser) {
          sharedAuthNotice = 'Your session expired. Please sign in again to continue.';
          setAuthSessionState(null);
        }
        throw new Error(errText || friendlyHttpStatusMessage(streamRes.status, '/api/chat/stream'));
      }

      if (!handledSse) {
        const data = await apiJson<{
          hitlRequired?: boolean;
          approvalRequest?: HitlApprovalRequest;
          text: string;
          model: string;
          providerId?: string;
          providerLabel: string;
          toolExecutions?: ToolExecutionBadge[];
        }>('/api/chat', {
          method: 'POST',
          body: requestBody,
          signal: controller.signal,
        });

        syncActiveProviderModel(data.model, data.providerId, data.providerLabel);

        if (data.hitlRequired && data.approvalRequest) {
          setSharedHitlRequest(data.approvalRequest);
          return;
        }

        append({
          id: `a-${Date.now()}`,
          role: 'assistant',
          text: data.text || 'The model returned an empty response. Please try again, or switch to a stronger model in the header.',
          timestamp: new Date().toISOString(),
          toolExecutions: data.toolExecutions,
        });
      }
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        sharedMessages = sharedMessages.map((m) =>
          m.streaming
            ? {
                ...m,
                streaming: false,
                text: m.text.trim() ? m.text : 'Response stopped.',
              }
            : m,
        );
        notifyMessages();
        return;
      }
      // Non-streaming path / HTTP errors: re-sync models so a retired one is not re-sent.
      if (err instanceof Error && /not available for (this API key|your)/i.test(err.message)) {
        void refreshWorkspaceSnapshotNow();
      }
      append({
        id: `err-${Date.now()}`,
        role: 'assistant',
        text: err instanceof Error ? err.message : 'Unable to complete chat request.',
        timestamp: new Date().toISOString(),
      });
    } finally {
      if (activeChatAbortController === controller) {
        activeChatAbortController = null;
      }
      setSharedChatLoading(false);
      // The turn is now saved server-side under sharedThreadId: refresh the history panel.
      void refreshChatThreads();
    }
  },
  [append, snapshot.activeProvider, snapshot.dataApis, snapshot.mcpServers],
);

return {
  messages,
  loading,
  hitlRequest,
  hitlBusy,
  sendMessage,
  stopGeneration,
  submitHitlDecision,
  clearConversation,
};
}
