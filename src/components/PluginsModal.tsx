import { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Cpu,
  Database,
  Edit3,
  Eye,
  EyeOff,
  FileCode,
  KeyRound,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Server,
  Square,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react';
import {
  previewKeyPrefixDetection,
  PROVIDER_LABELS,
  useWorkspaceSnapshot,
  type AiProviderType,
  type DataApiState,
  type HttpMethodType,
  type McpServerState,
} from '../store/appStore.js';
import { ProgressNotice } from './ProgressNotice.js';

type PluginTab = 'ai' | 'data-apis' | 'mcp';

const ALL_HTTP_METHODS: HttpMethodType[] = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
];

export function PluginsModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const {
    snapshot,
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
    updateRagContext,
  } = useWorkspaceSnapshot();

  const [activeTab, setActiveTab] = useState<PluginTab>('ai');

  // ---------- Tab 1: Provider-Agnostic AI Model APIs ----------
  const [aiApiKey, setAiApiKey] = useState('');
  const [aiProviderOverride, setAiProviderOverride] = useState<'auto' | AiProviderType>('auto');
  const [aiBaseUrl, setAiBaseUrl] = useState('');
  const [aiLabel, setAiLabel] = useState('');
  const [showAiKey, setShowAiKey] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiStatus, setAiStatus] = useState('');
  const [aiError, setAiError] = useState('');

  // ---------- Tab 2: Dynamic Data APIs Manager ----------
  const [editingApiId, setEditingApiId] = useState<string | undefined>(undefined);
  const [apiName, setApiName] = useState('');
  const [apiToolName, setApiToolName] = useState('');
  const [apiUrl, setApiUrl] = useState('https://api.example.com/v1/orders');
  const [apiMethod, setApiMethod] = useState<HttpMethodType>('GET');
  const [apiAccessMode, setApiAccessMode] = useState<'read-only' | 'write'>('read-only');
  const [apiDesc, setApiDesc] = useState('Fetch or mutate structured records dynamically.');
  const [apiHeaders, setApiHeaders] = useState<Array<{ key: string; value: string }>>([
    { key: 'Authorization', value: 'Bearer {{API_TOKEN}}' },
  ]);
  const [apiQueryParams, setApiQueryParams] = useState<Array<{ key: string; value: string }>>([]);
  const [apiBodyTemplate, setApiBodyTemplate] = useState('');
  const [apiRequestSchema, setApiRequestSchema] = useState('');
  const [apiResponseSchema, setApiResponseSchema] = useState('');
  const [apiLimitParam, setApiLimitParam] = useState('limit');
  const [apiFieldsParam, setApiFieldsParam] = useState('fields');
  const [apiCursorParam, setApiCursorParam] = useState('cursor');
  const [apiSyncEnabled, setApiSyncEnabled] = useState(false);
  const [apiSyncEntityType, setApiSyncEntityType] = useState('record');
  const [apiEnvText, setApiEnvText] = useState('API_TOKEN=');
  const [apiBusy, setApiBusy] = useState(false);
  const [apiStatus, setApiStatus] = useState('');
  const [apiError, setApiError] = useState('');
  const [ragDraft, setRagDraft] = useState(snapshot.ragContext);
  const [ragStatus, setRagStatus] = useState('');
  const [ragError, setRagError] = useState('');

  // ---------- Tab 3: Multi-MCP Server Manager & Drag-and-Drop ----------
  const [editingMcpId, setEditingMcpId] = useState<string | undefined>(undefined);
  const [mcpName, setMcpName] = useState('Workspace MCP');
  const [mcpTransport, setMcpTransport] = useState<'sse' | 'stdio' | 'http'>('stdio');
  const [mcpTarget, setMcpTarget] = useState('npx -y @modelcontextprotocol/server-everything');
  const [mcpEnvText, setMcpEnvText] = useState('');
  const [mcpBusy, setMcpBusy] = useState(false);
  const [mcpStatus, setMcpStatus] = useState('');
  // What the top MCP form is doing right now (shown with a live timer while busy).
  const [mcpOp, setMcpOp] = useState<{ message: string; startedAt: number } | null>(null);
  // Per-server-card progress and last result (connect / start / save .env).
  const [serverOps, setServerOps] = useState<Record<string, { message: string; startedAt: number }>>({});
  const [serverResults, setServerResults] = useState<Record<string, { text: string; isError: boolean }>>({});
  const [mcpError, setMcpError] = useState('');
  const [dragActive, setDragActive] = useState(false);
  const [envEditorServerId, setEnvEditorServerId] = useState<string | null>(null);
  const [envDraftText, setEnvDraftText] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setRagDraft(snapshot.ragContext);
  }, [snapshot.ragContext]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const detectedPreview = previewKeyPrefixDetection(aiApiKey, aiProviderOverride, aiBaseUrl);

  /**
   * Runs a slow action for ONE MCP server card (connect, start, save .env…) and shows its live
   * progress and result inside that card, instead of a generic message at the top.
   */
  const runServerAction = async (
    serverId: string,
    progressMessage: string,
    task: () => Promise<unknown>,
    successMessage: (result: unknown) => string,
    failMessage: string,
  ) => {
    setServerOps((prev) => ({ ...prev, [serverId]: { message: progressMessage, startedAt: Date.now() } }));
    setServerResults((prev) => {
      const next = { ...prev };
      delete next[serverId];
      return next;
    });
    try {
      const result = await task();
      setServerResults((prev) => ({ ...prev, [serverId]: { text: successMessage(result), isError: false } }));
    } catch (err) {
      setServerResults((prev) => ({
        ...prev,
        [serverId]: { text: err instanceof Error ? err.message : failMessage, isError: true },
      }));
    } finally {
      setServerOps((prev) => {
        const next = { ...prev };
        delete next[serverId];
        return next;
      });
    }
  };

  const runSectionAction = async (
    task: () => Promise<unknown>,
    onError: (msg: string) => void,
    fallbackMsg: string,
    onSuccess?: () => void,
  ) => {
    onError('');
    try {
      await task();
      onSuccess?.();
    } catch (err) {
      onError(err instanceof Error ? err.message : fallbackMsg);
    }
  };

  const handleDetectAndConnectAi = async () => {
    setAiError('');
    setAiStatus('');
    if (!aiApiKey.trim() && !aiBaseUrl.trim() && aiProviderOverride !== 'ollama') {
      setAiError('Paste an API key (or select Ollama / provide a custom endpoint Base URL) to detect models.');
      return;
    }
    setAiBusy(true);
    try {
      const res = await detectAndValidateProvider({
        apiKey: aiApiKey,
        ...(aiProviderOverride !== 'auto' ? { provider: aiProviderOverride } : {}),
        ...(aiBaseUrl.trim() ? { baseUrl: aiBaseUrl.trim() } : {}),
        ...(aiLabel.trim() ? { label: aiLabel.trim() } : {}),
        setActive: true,
      });
      setAiStatus(
        `Detected ${PROVIDER_LABELS[res.detectedProvider]} (${res.confidence}) · ${res.models.length} models loaded`,
      );
      setAiApiKey('');
      setAiLabel('');
    } catch (err) {
      setAiError(
        err instanceof Error
          ? err.message
          : 'Could not verify the API key. Double-check the key and endpoint URL.',
      );
    } finally {
      setAiBusy(false);
    }
  };

  const resetApiForm = () => {
    setEditingApiId(undefined);
    setApiName('');
    setApiToolName('');
    setApiUrl('https://api.example.com/v1/orders');
    setApiMethod('GET');
    setApiAccessMode('read-only');
    setApiDesc('Fetch or mutate structured records dynamically.');
    setApiHeaders([{ key: 'Authorization', value: 'Bearer {{API_TOKEN}}' }]);
    setApiQueryParams([]);
    setApiBodyTemplate('');
    setApiRequestSchema('');
    setApiResponseSchema('');
    setApiLimitParam('limit');
    setApiFieldsParam('fields');
    setApiCursorParam('cursor');
    setApiSyncEnabled(false);
    setApiSyncEntityType('record');
    setApiEnvText('API_TOKEN=');
  };

  const loadApiIntoForm = (api: DataApiState) => {
    setEditingApiId(api.id);
    setApiName(api.name);
    setApiToolName(api.toolName);
    setApiUrl(api.url);
    setApiMethod(api.method);
    setApiAccessMode(
      api.accessMode ?? (['POST', 'PUT', 'PATCH', 'DELETE'].includes(api.method) ? 'write' : 'read-only'),
    );
    setApiDesc(api.description);
    setApiHeaders(api.headers.length > 0 ? api.headers : [{ key: '', value: '' }]);
    setApiQueryParams(api.queryParams ?? []);
    setApiBodyTemplate(api.bodyTemplate ?? '');
    setApiRequestSchema(
      api.requestSchema && Object.keys(api.requestSchema).length > 0
        ? JSON.stringify(api.requestSchema, null, 2)
        : '',
    );
    setApiResponseSchema(
      api.responseSchema && Object.keys(api.responseSchema).length > 0
        ? JSON.stringify(api.responseSchema, null, 2)
        : '',
    );
    setApiLimitParam(api.paginationConfig?.limitParam ?? 'limit');
    setApiFieldsParam(api.paginationConfig?.fieldsParam ?? 'fields');
    setApiCursorParam(api.paginationConfig?.cursorParam ?? 'cursor');
    setApiSyncEnabled(Boolean(api.syncEnabled));
    setApiSyncEntityType(api.syncEntityType ?? 'record');
    const keyLines = (api.envSecretKeys ?? Object.keys(api.envSecrets ?? {}))
      .map((k) => `${k}=${api.envSecrets?.[k] ?? ''}`)
      .join('\n');
    setApiEnvText(keyLines);
    setApiError('');
    setApiStatus(`Editing "${api.name}"`);
  };

  const buildDataApiPayload = () => ({
    ...(editingApiId ? { id: editingApiId } : {}),
    name: apiName.trim() || 'Custom Data API',
    toolName: apiToolName.trim() || undefined,
    description: apiDesc.trim(),
    url: apiUrl.trim(),
    method: apiMethod,
    accessMode: apiAccessMode,
    headers: apiHeaders.filter((h) => h.key.trim().length > 0),
    queryParams: apiQueryParams.filter((q) => q.key.trim().length > 0),
    bodyTemplate: apiBodyTemplate,
    ...(apiRequestSchema.trim()
      ? { requestSchema: JSON.parse(apiRequestSchema) as Record<string, unknown> }
      : {}),
    ...(apiResponseSchema.trim()
      ? { responseSchema: JSON.parse(apiResponseSchema) as Record<string, unknown> }
      : {}),
    paginationConfig: {
      limitParam: apiLimitParam.trim() || 'limit',
      fieldsParam: apiFieldsParam.trim() || 'fields',
      cursorParam: apiCursorParam.trim() || 'cursor',
      defaultLimit: 25,
      maxLimit: 100,
    },
    syncEnabled: apiSyncEnabled,
    syncEntityType: apiSyncEntityType.trim() || 'record',
    envText: apiEnvText,
    enabled: true,
  });

  const validateDataApiForm = (): string | null => {
    if (!apiName.trim()) {
      return 'Please give this Data API a name (for example, "Orders API").';
    }
    const cleanUrl = apiUrl.trim();
    if (!cleanUrl.startsWith('http://') && !cleanUrl.startsWith('https://')) {
      return 'Endpoint URL must start with http:// or https://.';
    }
    if (apiBodyTemplate.trim()) {
      const placeholderSafe = apiBodyTemplate.replace(/\{\{\s*[A-Za-z0-9_.-]+\s*\}\}/g, '"placeholder"');
      try {
        JSON.parse(placeholderSafe);
      } catch {
        return 'Your JSON Request Body template contains a syntax error. Check quotes and braces.';
      }
    }
    if (apiRequestSchema.trim()) {
      try {
        JSON.parse(apiRequestSchema);
      } catch {
        return 'Request JSON Schema must be valid JSON.';
      }
    }
    if (apiResponseSchema.trim()) {
      try {
        JSON.parse(apiResponseSchema);
      } catch {
        return 'Response JSON Schema must be valid JSON.';
      }
    }
    return null;
  };

  const handleSaveDataApi = async () => {
    setApiError('');
    setApiStatus('');
    const validationErr = validateDataApiForm();
    if (validationErr) {
      setApiError(validationErr);
      return;
    }
    setApiBusy(true);
    try {
      await saveDataApi(buildDataApiPayload());
      setApiStatus(`Saved "${apiName.trim()}" (${apiMethod}) & synced .env vault.`);
      resetApiForm();
    } catch (err) {
      setApiError(err instanceof Error ? err.message : 'Unable to save Data API configuration.');
    } finally {
      setApiBusy(false);
    }
  };

  const handleTestDataApi = async () => {
    setApiError('');
    setApiStatus('');
    const validationErr = validateDataApiForm();
    if (validationErr) {
      setApiError(validationErr);
      return;
    }
    setApiBusy(true);
    try {
      const res = await testDataApi(buildDataApiPayload());
      setApiStatus(`HTTP ${res.status} ${res.statusText} · Verified & Saved`);
    } catch (err) {
      setApiError(
        err instanceof Error
          ? err.message
          : 'Could not reach this Data API endpoint. Check URL and headers.',
      );
    } finally {
      setApiBusy(false);
    }
  };

  const resetMcpForm = () => {
    setEditingMcpId(undefined);
    setMcpName('Workspace MCP');
    setMcpTransport('stdio');
    setMcpTarget('npx -y @modelcontextprotocol/server-everything');
    setMcpEnvText('');
  };

  const loadMcpIntoForm = (srv: McpServerState) => {
    setEditingMcpId(srv.id);
    setMcpName(srv.name);
    setMcpTransport(srv.transport);
    setMcpTarget(srv.target);
    setMcpEnvText('');
    setMcpError('');
    setMcpStatus(`Editing MCP server "${srv.name}"`);
  };

  const handleSaveMcp = async () => {
    setMcpError('');
    setMcpStatus('');
    if (!mcpTarget.trim()) {
      setMcpError('Enter an MCP server URL or startup command first.');
      return;
    }
    setMcpBusy(true);
    setMcpOp({ message: 'Saving MCP server…', startedAt: Date.now() });
    try {
      await saveMcpServer({
        ...(editingMcpId ? { id: editingMcpId } : {}),
        name: mcpName.trim() || 'MCP Server',
        transport: mcpTransport,
        target: mcpTarget.trim(),
        ...(mcpEnvText.trim() ? { envText: mcpEnvText } : {}),
      });
      setMcpStatus(editingMcpId ? 'Updated MCP server configuration.' : 'Saved MCP server configuration.');
      resetMcpForm();
    } catch (err) {
      setMcpError(err instanceof Error ? err.message : 'Could not save MCP server configuration.');
    } finally {
      setMcpBusy(false);
      setMcpOp(null);
    }
  };

  const handleVerifyMcp = async () => {
    setMcpError('');
    setMcpStatus('');
    if (!mcpTarget.trim()) {
      setMcpError('Enter an MCP server URL or startup command (such as npx/python) first.');
      return;
    }
    setMcpBusy(true);
    setMcpOp({
      message: `Connecting to ${mcpName.trim() || 'the MCP server'}… (the first start can take a while)`,
      startedAt: Date.now(),
    });
    try {
      const res = await testMcpServer({
        ...(editingMcpId ? { id: editingMcpId } : {}),
        name: mcpName.trim() || 'MCP Server',
        transport: mcpTransport,
        target: mcpTarget.trim(),
        envText: mcpEnvText,
      });
      setMcpStatus(`Connected · ${res.tools.length} tools discovered`);
      resetMcpForm();
    } catch (err) {
      setMcpError(
        err instanceof Error
          ? err.message
          : 'Could not connect to this MCP server. Check the URL or CLI command.',
      );
    } finally {
      setMcpBusy(false);
      setMcpOp(null);
    }
  };

  const arrayBufferToBase64 = (buffer: ArrayBuffer): string => {
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  };

  const handleDroppedFileList = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setMcpBusy(true);
    setMcpError('');
    setMcpStatus('');
    const names = Array.from(fileList)
      .map((f) => f.name)
      .join(', ');
    setMcpOp({ message: `Uploading and unpacking ${names}…`, startedAt: Date.now() });
    try {
      const payloadFiles: Array<{ name: string; content: string; encoding?: 'utf8' | 'base64' }> = [];
      for (const file of Array.from(fileList)) {
        // Archives are binary: send them base64-encoded so they arrive byte-for-byte.
        if (/\.(?:zip|tar|tgz|tar\.gz)$/i.test(file.name)) {
          const buf = await file.arrayBuffer();
          payloadFiles.push({
            name: file.name,
            content: arrayBufferToBase64(buf),
            encoding: 'base64',
          });
        } else {
          const content = await file.text();
          payloadFiles.push({ name: file.name, content });
        }
      }
      const res = await ingestMcpFiles(
        payloadFiles,
        undefined,
        mcpEnvText.trim() ? mcpEnvText : undefined,
      );
      setMcpStatus(res.summary.join(' · ') || 'Files imported into managed MCP workspace.');
    } catch (err) {
      setMcpError(err instanceof Error ? err.message : 'Failed to ingest dropped MCP files.');
    } finally {
      setMcpBusy(false);
      setMcpOp(null);
    }
  };

  return (
    <div
      className="plugins-modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Universal Plugins & Integrations"
        className="plugins-modal-panel"
      >
        <div className="plugins-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className="advisor-badge-icon" style={{ width: 34, height: 34 }}>
              <Plug size={16} />
            </span>
            <div>
              <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
                Universal Plugins &amp; Integrations
              </h2>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {snapshot.connectedCount} active connections · Secrets stored encrypted in <code>./.secure/</code>
              </div>
            </div>
          </div>

          <button
            type="button"
            className="advisor-icon-btn"
            aria-label="Close Plugins modal"
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>

        {/* Section Navigation Tabs */}
        <div className="plugins-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'ai'}
            className={`plugins-tab-btn${activeTab === 'ai' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('ai')}
          >
            <Cpu size={14} /> AI Model APIs ({snapshot.aiProviders.providers.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'data-apis'}
            className={`plugins-tab-btn${activeTab === 'data-apis' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('data-apis')}
          >
            <Database size={14} /> Data APIs ({snapshot.dataApis.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'mcp'}
            className={`plugins-tab-btn${activeTab === 'mcp' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('mcp')}
          >
            <Server size={14} /> MCP Servers ({snapshot.mcpServers.length})
          </button>
        </div>

        <div className="plugins-modal-body">
          {/* ==============================================================
              SECTION 1: Provider-Agnostic AI Model APIs
             ============================================================== */}
          {activeTab === 'ai' ? (
            <section className="plugins-section-card" aria-label="AI Model APIs">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <h3 style={{ margin: 0, fontSize: 14, fontWeight: 700 }}>
                    Universal AI Model Key Manager
                  </h3>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    Paste any provider key (<code>sk-</code>, <code>sk-ant-</code>, <code>AIza</code>, <code>AQ.</code>, <code>gsk_</code>, <code>sk-or-</code>) or connect Ollama to auto-detect &amp; fetch live models.
                  </div>
                </div>
                {aiApiKey.trim() || aiProviderOverride !== 'auto' || aiBaseUrl.trim() ? (
                  <span
                    className="no-status-pill"
                    style={{
                      background:
                        detectedPreview.confidence === 'unknown'
                          ? 'var(--no-pill-neutral-bg)'
                          : 'var(--no-pill-healthy-bg)',
                      color:
                        detectedPreview.confidence === 'unknown'
                          ? 'var(--no-pill-neutral-fg)'
                          : 'var(--no-pill-healthy-fg)',
                    }}
                  >
                    {detectedPreview.confidence === 'prefix'
                      ? `Auto-Detected: ${detectedPreview.label}`
                      : detectedPreview.confidence === 'base-url'
                        ? `Endpoint: ${detectedPreview.label}`
                        : detectedPreview.confidence === 'manual'
                          ? `Selected: ${detectedPreview.label}`
                          : detectedPreview.label}
                  </span>
                ) : null}
              </div>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(min(210px, 100%), 1fr))',
                  gap: 10,
                }}
              >
                <div>
                  <label htmlFor="ai-key-input" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    API Key
                  </label>
                  <div style={{ position: 'relative' }}>
                    <input
                      id="ai-key-input"
                      type={showAiKey ? 'text' : 'password'}
                      className="no-input"
                      style={{ paddingRight: 36 }}
                      placeholder="Paste sk-..., sk-ant-..., AIza..., AQ...., gsk_..., sk-or-..."
                      value={aiApiKey}
                      onChange={(e) => setAiApiKey(e.target.value)}
                    />
                    <button
                      type="button"
                      aria-label={showAiKey ? 'Hide API Key' : 'Show API Key'}
                      onClick={() => setShowAiKey((s) => !s)}
                      style={{
                        position: 'absolute',
                        right: 8,
                        top: '50%',
                        transform: 'translateY(-50%)',
                        border: 'none',
                        background: 'none',
                        color: 'var(--text-muted)',
                        cursor: 'pointer',
                      }}
                    >
                      {showAiKey ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>
                </div>

                <div>
                  <label htmlFor="ai-provider-override" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Provider Detection
                  </label>
                  <select
                    id="ai-provider-override"
                    className="no-select"
                    value={aiProviderOverride}
                    onChange={(e) => setAiProviderOverride(e.target.value as 'auto' | AiProviderType)}
                  >
                    <option value="auto">Auto-Detect from Key Prefix</option>
                    <option value="openai">OpenAI</option>
                    <option value="anthropic">Anthropic</option>
                    <option value="google">Google AI</option>
                    <option value="groq">Groq</option>
                    <option value="mistral">Mistral</option>
                    <option value="openrouter">OpenRouter</option>
                    <option value="ollama">Ollama (Local)</option>
                    <option value="custom">Custom OpenAI-Compatible</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="ai-base-url" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Custom Base URL (optional)
                  </label>
                  <input
                    id="ai-base-url"
                    type="text"
                    className="no-input"
                    placeholder="https://api.example.com/v1 or http://localhost:11434/v1"
                    value={aiBaseUrl}
                    onChange={(e) => setAiBaseUrl(e.target.value)}
                  />
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                {aiBusy ? (
                  <div style={{ flex: '1 1 260px', minWidth: 0 }}>
                    <ProgressNotice
                      message="Checking your key and which models it can use…"
                      slowAfterMs={8_000}
                      slowHint="Each model gets a tiny test request, so this takes a few seconds."
                    />
                  </div>
                ) : (
                  <span style={{ fontSize: 12, color: aiError ? '#B91C1C' : 'var(--no-pill-healthy-fg)' }}>
                    {aiError || aiStatus}
                  </span>
                )}
                <button
                  type="button"
                  className="no-pill-btn no-pill-btn-vermilion"
                  disabled={aiBusy}
                  onClick={() => void handleDetectAndConnectAi()}
                >
                  <CheckCircle2 size={14} />
                  {aiBusy ? 'Detecting & Fetching /models...' : 'Detect & Fetch Models'}
                </button>
              </div>

              {/* Tiered Model Strategy Slots (Primary + Lightweight Fast) */}
              {snapshot.aiProviders.providers.length > 0 ? (
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(min(220px, 100%), 1fr))',
                    gap: 8,
                  }}
                >
                  <div className="no-tile" style={{ padding: '10px 12px' }}>
                    <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                      Primary Model (User Orchestration &amp; Tools)
                    </div>
                    <div style={{ fontSize: 12.5, fontWeight: 700, marginTop: 3 }}>
                      {snapshot.aiProviders.primarySlot
                        ? `${snapshot.aiProviders.primarySlot.label} · ${snapshot.aiProviders.primarySlot.model}`
                        : snapshot.activeProvider
                          ? `${snapshot.activeProvider.label} · ${snapshot.activeProvider.model}`
                          : 'Not assigned'}
                    </div>
                  </div>
                  <div className="no-tile" style={{ padding: '10px 12px' }}>
                    <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                      Lightweight Fast Model (Async Memory, PII &amp; Rerank)
                    </div>
                    <div style={{ fontSize: 12.5, fontWeight: 700, marginTop: 3 }}>
                      {snapshot.aiProviders.fastSlot
                        ? `${snapshot.aiProviders.fastSlot.label} · ${snapshot.aiProviders.fastSlot.model}`
                        : snapshot.activeProvider
                          ? `${snapshot.activeProvider.label} · ${snapshot.activeProvider.model}`
                          : 'Fallback to Primary'}
                    </div>
                  </div>
                </div>
              ) : null}

              {/* Saved AI Provider Keys List */}
              {snapshot.aiProviders.providers.length === 0 ? (
                <div className="no-tile" style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                  No provider keys stored yet. Add any key above to populate models dynamically.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {snapshot.aiProviders.providers.map((prov) => {
                    const isPrimary =
                      (snapshot.aiProviders.primarySlot?.providerId ??
                        snapshot.aiProviders.activeProviderId) === prov.id;
                    const isFast = snapshot.aiProviders.fastSlot?.providerId === prov.id;
                    return (
                      <div key={prov.id} className="plugins-tool-row" style={{ flexWrap: 'wrap', gap: 10 }}>
                        <div style={{ minWidth: 180, flex: 1 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <strong style={{ fontSize: 13 }}>{prov.label}</strong>
                            <span className="method-badge">{prov.provider.toUpperCase()}</span>
                            {prov.maskedApiKey ? (
                              <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                                {prov.maskedApiKey}
                              </span>
                            ) : null}
                          </div>
                          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                            {prov.availableModels.length} discovered models
                          </div>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          {(() => {
                            // Only models returned by this provider's validated key -- never a
                            // hardcoded list.
                            const modelOptions = prov.availableModels;
                            if (!prov.connected || modelOptions.length === 0) {
                              return (
                                <span className="method-badge" title={prov.lastError ?? undefined}>
                                  No model connected
                                </span>
                              );
                            }
                            return (
                              <>
                                <select
                                  aria-label={`Select model for ${prov.label}`}
                                  className="no-select"
                                  style={{ width: 195, padding: '5px 10px', fontSize: 12 }}
                                  value={prov.activeModel}
                                  onChange={(e) =>
                                    void runSectionAction(
                                      () => updateProvider(prov.id, { activeModel: e.target.value }),
                                      setAiError,
                                      'Could not switch the active model.',
                                    )
                                  }
                                >
                                  {modelOptions.map((modelId) => (
                                    <option key={modelId} value={modelId}>
                                      Primary: {modelId}
                                    </option>
                                  ))}
                                </select>

                                <select
                                  aria-label={`Select fast model for ${prov.label}`}
                                  className="no-select"
                                  style={{ width: 185, padding: '5px 10px', fontSize: 12 }}
                                  value={prov.fastModel ?? prov.activeModel}
                                  onChange={(e) =>
                                    void runSectionAction(
                                      () => updateProvider(prov.id, { fastModel: e.target.value }),
                                      setAiError,
                                      'Could not switch the fast model.',
                                    )
                                  }
                                >
                                  {modelOptions.map((modelId) => (
                                    <option key={modelId} value={modelId}>
                                      Fast: {modelId}
                                    </option>
                                  ))}
                                </select>
                              </>
                            );
                          })()}

                          <button
                            type="button"
                            className={`plugins-toggle-btn${isPrimary ? ' is-on' : ''}`}
                            disabled={!prov.connected || prov.availableModels.length === 0}
                            onClick={() =>
                              void runSectionAction(
                                () => updateProvider(prov.id, { setSlot: 'primary' }),
                                setAiError,
                                'Could not set Primary model provider.',
                              )
                            }
                          >
                            {isPrimary ? 'PRIMARY' : 'Set Primary'}
                          </button>

                          <button
                            type="button"
                            className={`plugins-toggle-btn${isFast ? ' is-on' : ''}`}
                            disabled={!prov.connected || prov.availableModels.length === 0}
                            onClick={() =>
                              void runSectionAction(
                                () => updateProvider(prov.id, { setSlot: 'fast' }),
                                setAiError,
                                'Could not set Fast model provider.',
                              )
                            }
                          >
                            {isFast ? 'FAST' : 'Set Fast'}
                          </button>

                          <button
                            type="button"
                            aria-label={`Delete provider ${prov.label}`}
                            className="advisor-icon-btn"
                            onClick={() =>
                              void runSectionAction(
                                () => deleteProvider(prov.id),
                                setAiError,
                                'Could not remove this AI provider.',
                              )
                            }
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          ) : null}

          {/* ==============================================================
              SECTION 2: Dynamic "Data APIs" Manager (All HTTP Methods + .env)
             ============================================================== */}
          {activeTab === 'data-apis' ? (
            <section className="plugins-section-card" aria-label="Data APIs">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <h3 style={{ margin: 0, fontSize: 14, fontWeight: 700 }}>
                    Data APIs Registry (Unlimited REST Endpoints &amp; .env Secrets)
                  </h3>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    Supports <code>GET</code>, <code>POST</code>, <code>PUT</code>, <code>PATCH</code>, <code>DELETE</code>, <code>HEAD</code>, <code>OPTIONS</code>, custom headers, query params, JSON body templates, and <code>.env</code> binding.
                  </div>
                </div>
                {editingApiId ? (
                  <button type="button" className="no-pill-btn" style={{ padding: '4px 10px', fontSize: 12 }} onClick={resetApiForm}>
                    Cancel Edit
                  </button>
                ) : null}
              </div>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(min(180px, 100%), 1fr))',
                  gap: 8,
                }}
              >
                <div>
                  <label htmlFor="dapi-name" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    API Name
                  </label>
                  <input
                    id="dapi-name"
                    type="text"
                    className="no-input"
                    placeholder="Orders REST API"
                    value={apiName}
                    onChange={(e) => setApiName(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="dapi-method" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    HTTP Method
                  </label>
                  <select
                    id="dapi-method"
                    className="no-select"
                    value={apiMethod}
                    onChange={(e) => {
                      const nextMethod = e.target.value as HttpMethodType;
                      setApiMethod(nextMethod);
                      setApiAccessMode(
                        ['POST', 'PUT', 'PATCH', 'DELETE'].includes(nextMethod)
                          ? 'write'
                          : 'read-only',
                      );
                    }}
                  >
                    {ALL_HTTP_METHODS.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="dapi-tool" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    AI Function Name
                  </label>
                  <input
                    id="dapi-tool"
                    type="text"
                    className="no-input"
                    placeholder="orders_rest_api"
                    value={apiToolName}
                    onChange={(e) => setApiToolName(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="dapi-url" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Endpoint URL
                  </label>
                  <input
                    id="dapi-url"
                    type="text"
                    className="no-input"
                    value={apiUrl}
                    onChange={(e) => setApiUrl(e.target.value)}
                  />
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(180px, 100%), 1fr))', gap: 8 }}>
                <div>
                  <label htmlFor="dapi-desc" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Tool Description for AI Function Calling
                  </label>
                  <input
                    id="dapi-desc"
                    type="text"
                    className="no-input"
                    value={apiDesc}
                    onChange={(e) => setApiDesc(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="dapi-access-mode" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Access Mode
                  </label>
                  <select
                    id="dapi-access-mode"
                    className="no-select"
                    value={apiAccessMode}
                    onChange={(e) => setApiAccessMode(e.target.value as 'read-only' | 'write')}
                  >
                    <option value="read-only">Read-Only (Safe Query)</option>
                    <option value="write">Write / Mutating (HITL Gate)</option>
                  </select>
                </div>
              </div>

              {/* Pagination & Mediator-RAG Sync Settings */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(150px, 100%), 1fr))', gap: 8 }}>
                <div>
                  <label htmlFor="dapi-limit-param" style={{ display: 'block', fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 3 }}>
                    Limit Param
                  </label>
                  <input id="dapi-limit-param" type="text" className="no-input" style={{ padding: '6px 10px', fontSize: 12 }} value={apiLimitParam} onChange={(e) => setApiLimitParam(e.target.value)} />
                </div>
                <div>
                  <label htmlFor="dapi-fields-param" style={{ display: 'block', fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 3 }}>
                    Fields Param
                  </label>
                  <input id="dapi-fields-param" type="text" className="no-input" style={{ padding: '6px 10px', fontSize: 12 }} value={apiFieldsParam} onChange={(e) => setApiFieldsParam(e.target.value)} />
                </div>
                <div>
                  <label htmlFor="dapi-cursor-param" style={{ display: 'block', fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 3 }}>
                    Cursor Param
                  </label>
                  <input id="dapi-cursor-param" type="text" className="no-input" style={{ padding: '6px 10px', fontSize: 12 }} value={apiCursorParam} onChange={(e) => setApiCursorParam(e.target.value)} />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 4 }}>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600 }}>
                    <input type="checkbox" checked={apiSyncEnabled} onChange={(e) => setApiSyncEnabled(e.target.checked)} />
                    Sync to Mediator-RAG
                  </label>
                  {apiSyncEnabled ? (
                    <input
                      type="text"
                      className="no-input"
                      style={{ padding: '4px 8px', fontSize: 11.5 }}
                      placeholder="Entity type (e.g. order)"
                      value={apiSyncEntityType}
                      onChange={(e) => setApiSyncEntityType(e.target.value)}
                    />
                  ) : null}
                </div>
              </div>

              {/* Headers + Query Params */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(260px, 100%), 1fr))', gap: 10 }}>
                <div className="no-tile" style={{ padding: 10 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                    <span style={{ fontSize: 11.5, fontWeight: 700 }}>Headers</span>
                    <button
                      type="button"
                      className="plugins-toggle-btn"
                      onClick={() => setApiHeaders((prev) => [...prev, { key: '', value: '' }])}
                    >
                      <Plus size={11} /> Add Header
                    </button>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {apiHeaders.map((h, idx) => (
                      <div key={idx} style={{ display: 'flex', gap: 6 }}>
                        <input
                          type="text"
                          className="no-input"
                          style={{ padding: '5px 8px', fontSize: 12 }}
                          placeholder="Header name"
                          value={h.key}
                          onChange={(e) =>
                            setApiHeaders((prev) =>
                              prev.map((row, i) => (i === idx ? { ...row, key: e.target.value } : row)),
                            )
                          }
                        />
                        <input
                          type="text"
                          className="no-input"
                          style={{ padding: '5px 8px', fontSize: 12 }}
                          placeholder="Bearer {{API_TOKEN}}"
                          value={h.value}
                          onChange={(e) =>
                            setApiHeaders((prev) =>
                              prev.map((row, i) => (i === idx ? { ...row, value: e.target.value } : row)),
                            )
                          }
                        />
                        <button
                          type="button"
                          aria-label="Remove header row"
                          className="advisor-icon-btn"
                          onClick={() => setApiHeaders((prev) => prev.filter((_, i) => i !== idx))}
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="no-tile" style={{ padding: 10 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                    <span style={{ fontSize: 11.5, fontWeight: 700 }}>Query Parameters</span>
                    <button
                      type="button"
                      className="plugins-toggle-btn"
                      onClick={() => setApiQueryParams((prev) => [...prev, { key: '', value: '' }])}
                    >
                      <Plus size={11} /> Add Param
                    </button>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {apiQueryParams.map((q, idx) => (
                      <div key={idx} style={{ display: 'flex', gap: 6 }}>
                        <input
                          type="text"
                          className="no-input"
                          style={{ padding: '5px 8px', fontSize: 12 }}
                          placeholder="status"
                          value={q.key}
                          onChange={(e) =>
                            setApiQueryParams((prev) =>
                              prev.map((row, i) => (i === idx ? { ...row, key: e.target.value } : row)),
                            )
                          }
                        />
                        <input
                          type="text"
                          className="no-input"
                          style={{ padding: '5px 8px', fontSize: 12 }}
                          placeholder="{{status}}"
                          value={q.value}
                          onChange={(e) =>
                            setApiQueryParams((prev) =>
                              prev.map((row, i) => (i === idx ? { ...row, value: e.target.value } : row)),
                            )
                          }
                        />
                        <button
                          type="button"
                          aria-label="Remove query param row"
                          className="advisor-icon-btn"
                          onClick={() => setApiQueryParams((prev) => prev.filter((_, i) => i !== idx))}
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              {/* Body Template + .env Secret Vault Block */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(260px, 100%), 1fr))', gap: 10 }}>
                <div>
                  <label htmlFor="dapi-body" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    JSON Request Body Template (POST/PUT/PATCH/DELETE)
                  </label>
                  <textarea
                    id="dapi-body"
                    rows={3}
                    className="no-textarea"
                    style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12 }}
                    placeholder='{"status": "{{status}}", "limit": 20}'
                    value={apiBodyTemplate}
                    onChange={(e) => setApiBodyTemplate(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="dapi-env" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Bound .env Secrets (encrypted in ./.secure/data-apis/)
                  </label>
                  <textarea
                    id="dapi-env"
                    rows={3}
                    className="no-textarea"
                    style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12 }}
                    placeholder={'API_TOKEN=sk_live_...\nTENANT_ID=acme'}
                    value={apiEnvText}
                    onChange={(e) => setApiEnvText(e.target.value)}
                  />
                </div>
              </div>

              {/* Request & Response JSON Schemas */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(260px, 100%), 1fr))', gap: 10 }}>
                <div>
                  <label htmlFor="dapi-req-schema" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Request JSON Schema (optional)
                  </label>
                  <textarea
                    id="dapi-req-schema"
                    rows={2}
                    className="no-textarea"
                    style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11.5 }}
                    placeholder='{"type":"object","properties":{"status":{"type":"string"}}}'
                    value={apiRequestSchema}
                    onChange={(e) => setApiRequestSchema(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="dapi-res-schema" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Response JSON Schema (optional)
                  </label>
                  <textarea
                    id="dapi-res-schema"
                    rows={2}
                    className="no-textarea"
                    style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11.5 }}
                    placeholder='{"type":"object"}'
                    value={apiResponseSchema}
                    onChange={(e) => setApiResponseSchema(e.target.value)}
                  />
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <span style={{ fontSize: 12, color: apiError ? '#B91C1C' : 'var(--no-pill-healthy-fg)' }}>
                  {apiError || apiStatus}
                </span>
                <div style={{ display: 'inline-flex', gap: 8 }}>
                  <button
                    type="button"
                    className="no-pill-btn"
                    disabled={apiBusy}
                    onClick={() => void handleSaveDataApi()}
                  >
                    {editingApiId ? 'Update API' : 'Save API'}
                  </button>
                  <button
                    type="button"
                    className="no-pill-btn no-pill-btn-dark"
                    disabled={apiBusy}
                    onClick={() => void handleTestDataApi()}
                  >
                    <CheckCircle2 size={14} /> Test API
                  </button>
                </div>
              </div>

              {/* Dynamic Data APIs List */}
              {snapshot.dataApis.map((api) => (
                <div key={api.id} className="plugins-tool-row" style={{ flexWrap: 'wrap', gap: 8 }}>
                  <div style={{ minWidth: 180, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span className="method-badge">{api.method}</span>
                      <span
                        className="no-status-pill"
                        style={{
                          padding: '2px 7px',
                          fontSize: 10.5,
                          background:
                            api.accessMode === 'write'
                              ? 'var(--no-pill-warning-bg)'
                              : 'var(--no-pill-healthy-bg)',
                          color:
                            api.accessMode === 'write'
                              ? 'var(--no-pill-warning-fg)'
                              : 'var(--no-pill-healthy-fg)',
                        }}
                      >
                        {api.accessMode === 'write' ? 'WRITE' : 'READ-ONLY'}
                      </span>
                      <strong style={{ fontSize: 12.5 }}>{api.name}</strong>
                      <code style={{ fontSize: 11.5 }}>{api.toolName}</code>
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                      {api.url} {api.lastStatus ? `· HTTP ${api.lastStatus}` : ''}
                      {api.lastSyncedAt ? ` · Synced ${new Date(api.lastSyncedAt).toLocaleTimeString()}` : ''}
                    </div>
                  </div>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <button
                      type="button"
                      title="Sync into Mediator-RAG"
                      className="no-pill-btn"
                      style={{ padding: '4px 9px', fontSize: 11 }}
                      onClick={() =>
                        void runSectionAction(
                          () =>
                            syncDataApi(api.id).then((res) =>
                              setApiStatus(
                                `Synced ${res.ingestedCount} sanitized record(s) into Mediator-RAG`,
                              ),
                            ),
                          setApiError,
                          'Could not sync Data API into Mediator-RAG.',
                        )
                      }
                    >
                      <RefreshCw size={11} /> Sync
                    </button>
                    <button
                      type="button"
                      aria-label={`Edit Data API ${api.name}`}
                      className="advisor-icon-btn"
                      onClick={() => loadApiIntoForm(api)}
                    >
                      <Edit3 size={13} />
                    </button>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={api.enabled}
                      aria-label={`Toggle Data API ${api.name}`}
                      className={`plugins-toggle-btn${api.enabled ? ' is-on' : ''}`}
                      onClick={() =>
                        void runSectionAction(
                          () => toggleDataApi(api.id, !api.enabled),
                          setApiError,
                          'Could not toggle this Data API.',
                        )
                      }
                    >
                      {api.enabled ? 'ON' : 'OFF'}
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete Data API ${api.name}`}
                      className="advisor-icon-btn"
                      onClick={() =>
                        void runSectionAction(
                          () => deleteDataApi(api.id),
                          setApiError,
                          'Could not delete this Data API.',
                        )
                      }
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              ))}

              {/* Local Knowledge Base (RAG Context) */}
              <div style={{ borderTop: '1px solid var(--no-border)', paddingTop: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                  <label htmlFor="dapi-rag" style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)' }}>
                    Knowledge Base / Agent Instructions
                  </label>
                  <span style={{ fontSize: 11.5, color: ragError ? '#B91C1C' : 'var(--no-pill-healthy-fg)' }}>
                    {ragError || ragStatus}
                  </span>
                </div>
                <textarea
                  id="dapi-rag"
                  rows={2}
                  className="no-textarea"
                  value={ragDraft}
                  onChange={(e) => setRagDraft(e.target.value)}
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 6 }}>
                  <button
                    type="button"
                    className="no-pill-btn"
                    style={{ padding: '4px 12px', fontSize: 12 }}
                    onClick={() => {
                      setRagStatus('');
                      void runSectionAction(
                        () => updateRagContext(ragDraft),
                        setRagError,
                        'Could not save knowledge base instructions.',
                        () => setRagStatus('Saved'),
                      );
                    }}
                  >
                    Save Instructions
                  </button>
                </div>
              </div>
            </section>
          ) : null}

          {/* ==============================================================
              SECTION 3: Multi-MCP Server Manager + Drag-and-Drop Ingestion
             ============================================================== */}
          {activeTab === 'mcp' ? (
            <section className="plugins-section-card" aria-label="MCP Servers">
              <div>
                <h3 style={{ margin: 0, fontSize: 14, fontWeight: 700 }}>
                  Multi-MCP Server Manager &amp; Drag-and-Drop Ingestion
                </h3>
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  Drop <code>.zip</code> / <code>.tar</code> / <code>.tar.gz</code> MCP bundles, <code>mcp.json</code> / <code>claude_desktop_config.json</code>, server scripts (<code>.py</code>, <code>.ts</code>, <code>.js</code>, <code>.mjs</code>, <code>.java</code>), and <code>.env</code> secrets.
                </div>
              </div>

              {/* Interactive Drag-and-Drop Dropzone */}
              <div
                role="button"
                tabIndex={0}
                aria-label="MCP Drag and Drop File Dropzone"
                className={`mcp-dropzone${dragActive ? ' is-drag-active' : ''}`}
                onClick={() => fileInputRef.current?.click()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') fileInputRef.current?.click();
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragActive(true);
                }}
                onDragLeave={() => setDragActive(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragActive(false);
                  void handleDroppedFileList(e.dataTransfer.files);
                }}
              >
                <UploadCloud size={22} color="#007AFF" />
                <div style={{ fontSize: 13, fontWeight: 700 }}>
                  Drag &amp; drop MCP <code>.zip</code> or <code>.tar</code> packages, <code>.json</code>, scripts, or <code>.env</code> secrets here
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  Packages extract safely inside <code>./mcp-servers/&lt;server-id&gt;/</code> · Secrets are encrypted in <code>./.secure/mcp/</code>
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept=".zip,.tar,.tgz,.gz,.json,.py,.ts,.tsx,.js,.mjs,.cjs,.java,.env"
                  aria-label="Choose MCP files"
                  style={{ display: 'none' }}
                  onChange={(e) => void handleDroppedFileList(e.target.files)}
                />
              </div>

              {/* Manual Add MCP Server Form */}
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'minmax(140px, 180px) minmax(130px, 150px) 1fr',
                  gap: 8,
                }}
              >
                <div>
                  <label htmlFor="mcp-name" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Server Name
                  </label>
                  <input
                    id="mcp-name"
                    type="text"
                    className="no-input"
                    value={mcpName}
                    onChange={(e) => setMcpName(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="mcp-transport" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Transport
                  </label>
                  <select
                    id="mcp-transport"
                    className="no-select"
                    value={mcpTransport}
                    onChange={(e) => setMcpTransport(e.target.value as 'sse' | 'stdio' | 'http')}
                  >
                    <option value="stdio">Stdio Command</option>
                    <option value="sse">SSE URL</option>
                    <option value="http">Streamable HTTP</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="mcp-target" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Command or Endpoint URL
                  </label>
                  <input
                    id="mcp-target"
                    type="text"
                    className="no-input"
                    value={mcpTarget}
                    onChange={(e) => setMcpTarget(e.target.value)}
                  />
                </div>
              </div>

              <div>
                <label htmlFor="mcp-env" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                  Optional .env Secrets for Server
                </label>
                <textarea
                  id="mcp-env"
                  rows={2}
                  className="no-textarea"
                  style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12 }}
                  placeholder="API_KEY=..."
                  value={mcpEnvText}
                  onChange={(e) => setMcpEnvText(e.target.value)}
                />
              </div>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                {mcpBusy && mcpOp ? (
                  <div style={{ flex: '1 1 260px', minWidth: 0 }}>
                    <ProgressNotice message={mcpOp.message} startedAt={mcpOp.startedAt} />
                  </div>
                ) : (
                  <span style={{ fontSize: 12, color: mcpError ? '#B91C1C' : 'var(--no-pill-healthy-fg)' }}>
                    {mcpError || mcpStatus}
                  </span>
                )}
                <div style={{ display: 'inline-flex', gap: 8 }}>
                  {editingMcpId ? (
                    <button type="button" className="no-pill-btn" onClick={resetMcpForm}>
                      Cancel Edit
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="no-pill-btn"
                    disabled={mcpBusy}
                    onClick={() => void handleSaveMcp()}
                  >
                    {editingMcpId ? 'Update MCP' : 'Save MCP'}
                  </button>
                  <button
                    type="button"
                    className="no-pill-btn no-pill-btn-vermilion"
                    disabled={mcpBusy}
                    onClick={() => void handleVerifyMcp()}
                  >
                    <Plug size={14} /> {mcpBusy ? 'Working...' : 'Add & Verify MCP'}
                  </button>
                </div>
              </div>

              {/* Unlimited Connected MCP Servers List */}
              {snapshot.mcpServers.map((srv) => (
                <div key={srv.id} className="no-tile" style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 13 }}>{srv.name}</strong>
                        <span className="method-badge">{srv.transport.toUpperCase()}</span>
                        {srv.running ? (
                          <span className="no-status-pill" style={{ background: 'var(--no-pill-healthy-bg)', color: 'var(--no-pill-healthy-fg)' }}>
                            RUNNING
                          </span>
                        ) : null}
                        {srv.setupStatus?.state === 'installing' || srv.setupStatus?.state === 'connecting' ? (
                          <span className="no-status-pill progress-chip" style={{ background: 'var(--no-pill-neutral-bg)', color: 'var(--no-pill-neutral-fg)' }}>
                            <span className="progress-spinner" aria-hidden="true" />
                            {srv.setupStatus.state === 'installing' ? 'SETTING UP' : 'CONNECTING'}
                          </span>
                        ) : null}
                        {srv.runtime ? (
                          <span className="no-status-pill" style={{ background: 'var(--no-pill-neutral-bg)', color: 'var(--no-pill-neutral-fg)' }}>
                            <FileCode size={11} /> {srv.runtime}
                          </span>
                        ) : null}
                        {srv.envKeys.length > 0 ? (
                          <span className="no-status-pill" style={{ background: 'var(--no-pill-healthy-bg)', color: 'var(--no-pill-healthy-fg)' }}>
                            .env: {srv.envKeys.join(', ')}
                          </span>
                        ) : null}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                        {srv.target}
                      </div>
                    </div>

                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="no-pill-btn"
                        style={{ padding: '4px 9px', fontSize: 11 }}
                        title="Configure encrypted .env credentials for this MCP server"
                        onClick={() => {
                          if (envEditorServerId === srv.id) {
                            setEnvEditorServerId(null);
                            return;
                          }
                          const templateKeys = Array.from(
                            new Set([
                              ...(srv.suggestedEnvKeys?.slice(0, 6) ?? []),
                              ...(srv.envKeys ?? []),
                            ]),
                          );
                          // Only keys the server's code actually requires (or already saved) --
                          // never a made-up "API_KEY=" template.
                          setEnvDraftText(templateKeys.map((k) => `${k}=`).join('\n'));
                          setEnvEditorServerId(srv.id);
                        }}
                      >
                        <KeyRound size={11} /> Configure .env
                      </button>
                      <button
                        type="button"
                        aria-label={`Edit MCP server ${srv.name}`}
                        className="advisor-icon-btn"
                        onClick={() => loadMcpIntoForm(srv)}
                      >
                        <Edit3 size={13} />
                      </button>
                      <button
                        type="button"
                        className="no-pill-btn"
                        style={{ padding: '4px 9px', fontSize: 11 }}
                        disabled={Boolean(serverOps[srv.id]) || srv.setupStatus?.state === 'installing'}
                        onClick={() => {
                          const stopping = srv.running;
                          void runServerAction(
                            srv.id,
                            stopping ? `Stopping ${srv.name}…` : `Starting ${srv.name}… (the first start can take a while)`,
                            () => (stopping ? stopMcpServer(srv.id) : startMcpServer(srv.id)),
                            () => (stopping ? `Stopped ${srv.name}.` : `${srv.name} is running.`),
                            `Could not ${stopping ? 'stop' : 'start'} MCP server ${srv.name}.`,
                          );
                        }}
                      >
                        {srv.running ? <Square size={10} /> : <Play size={10} />}
                        {srv.running ? 'Stop' : 'Start'}
                      </button>
                      <button
                        type="button"
                        className="no-pill-btn"
                        style={{ padding: '4px 10px', fontSize: 11.5 }}
                        disabled={Boolean(serverOps[srv.id]) || srv.setupStatus?.state === 'installing'}
                        title={
                          srv.setupStatus?.state === 'installing'
                            ? 'Packages are still installing; it connects automatically when ready.'
                            : 'Connect and load this server\'s actions'
                        }
                        onClick={() => {
                          void runServerAction(
                            srv.id,
                            `Connecting to ${srv.name}… (starting the server and loading its actions)`,
                            () => testSavedMcpServer(srv.id),
                            (res) => {
                              const tools = (res as { tools?: unknown[] } | undefined)?.tools ?? [];
                              return `Connected · ${tools.length} ${tools.length === 1 ? 'action' : 'actions'} ready.`;
                            },
                            `Could not connect to MCP server ${srv.name}.`,
                          );
                        }}
                      >
                        {serverOps[srv.id] ? 'Connecting…' : 'Verify'}
                      </button>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={srv.enabled}
                        aria-label={`Toggle MCP server ${srv.name}`}
                        className={`plugins-toggle-btn${srv.enabled ? ' is-on' : ''}`}
                        onClick={() =>
                          void runSectionAction(
                            () => toggleMcpServer(srv.id, !srv.enabled),
                            setMcpError,
                            `Could not update MCP server ${srv.name}.`,
                          )
                        }
                      >
                        {srv.enabled ? 'ON' : 'OFF'}
                      </button>
                      <button
                        type="button"
                        aria-label={`Delete MCP server ${srv.name}`}
                        className="advisor-icon-btn"
                        onClick={() =>
                          void runSectionAction(
                            () => deleteMcpServer(srv.id),
                            setMcpError,
                            `Could not delete MCP server ${srv.name}.`,
                          )
                        }
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>

                  {/* Live progress / result for this server (install, connect, start, save .env). */}
                  {serverOps[srv.id] ? (
                    <ProgressNotice message={serverOps[srv.id]!.message} startedAt={serverOps[srv.id]!.startedAt} />
                  ) : srv.setupStatus?.state === 'installing' || srv.setupStatus?.state === 'connecting' ? (
                    <ProgressNotice
                      message={`Setting up ${srv.name}: ${srv.setupStatus.message}`}
                      startedAt={srv.setupStatus.startedAt}
                      slowHint="Installing packages can take a few minutes the first time. It connects automatically when ready — you can keep using the app."
                    />
                  ) : serverResults[srv.id] ? (
                    <ProgressNotice
                      tone={serverResults[srv.id]!.isError ? 'error' : 'success'}
                      message={serverResults[srv.id]!.text}
                    />
                  ) : srv.setupStatus?.state === 'failed' ? (
                    <ProgressNotice tone="error" message={srv.setupStatus.message} />
                  ) : srv.lastError ? (
                    <div
                      style={{
                        fontSize: 11.5,
                        color: '#B91C1C',
                        background: 'rgba(185, 28, 28, 0.08)',
                        padding: '6px 10px',
                        borderRadius: 8,
                      }}
                    >
                      Last connection error: {srv.lastError}
                    </div>
                  ) : null}

                  {envEditorServerId === srv.id ? (
                    <div
                      style={{
                        padding: '10px 12px',
                        borderRadius: 10,
                        background: 'var(--no-surface)',
                        border: '1px solid var(--no-border)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 8,
                      }}
                    >
                      <div style={{ fontSize: 12, fontWeight: 700 }}>
                        Encrypted <code>.env</code> Credentials for {srv.name}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        {(srv.suggestedEnvKeys?.length ?? 0) > 0
                          ? 'This server\'s code reads the settings below without a default. Fill in the ones its documentation asks for.'
                          : 'This server\'s code does not require any settings. Add KEY=value lines only if its documentation asks for them (for example backend URLs or passwords).'}
                      </div>
                      <textarea
                        rows={4}
                        aria-label={`Configure .env for ${srv.name}`}
                        className="no-textarea"
                        style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12 }}
                        value={envDraftText}
                        onChange={(e) => setEnvDraftText(e.target.value)}
                        placeholder={'KEY=value (one per line)'}
                      />
                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                        <button
                          type="button"
                          className="no-pill-btn"
                          style={{ padding: '4px 10px', fontSize: 11.5 }}
                          onClick={() => setEnvEditorServerId(null)}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          className="no-pill-btn no-pill-btn-vermilion"
                          style={{ padding: '4px 11px', fontSize: 11.5 }}
                          disabled={Boolean(serverOps[srv.id])}
                          onClick={() => {
                            void runServerAction(
                              srv.id,
                              `Saving settings securely and connecting to ${srv.name}…`,
                              async () => {
                                await bindMcpEnv(srv.id, envDraftText);
                                setEnvEditorServerId(null);
                                await startMcpServer(srv.id);
                              },
                              () => `Settings saved (encrypted) and ${srv.name} is running.`,
                              `Saved the settings, but connecting to ${srv.name} failed. Check the values and click Verify.`,
                            );
                          }}
                        >
                          {serverOps[srv.id] ? 'Connecting…' : 'Save .env & Connect'}
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {srv.insideApis && srv.insideApis.length > 0 ? (
                    <div
                      style={{
                        padding: '8px 10px',
                        borderRadius: 10,
                        border: '1px solid var(--no-border)',
                        background: 'var(--no-surface)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                        <div style={{ fontSize: 12, fontWeight: 700 }}>
                          Inside REST / OData APIs ({srv.insideApis.length} discovered)
                        </div>
                        <button
                          type="button"
                          className="no-pill-btn"
                          style={{ padding: '4px 10px', fontSize: 11.5 }}
                          onClick={() => {
                            setMcpStatus('');
                            void runSectionAction(
                              () =>
                                importMcpInsideApis(srv.id).then((res) => {
                                  setMcpStatus(
                                    `Imported ${res.importedCount} API(s) into Data APIs (${res.importedNames.join(', ')}).`,
                                  );
                                }),
                              setMcpError,
                              `Could not import inside APIs from ${srv.name}.`,
                            );
                          }}
                        >
                          <Database size={12} /> Import Inside APIs to Data APIs
                        </button>
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, fontSize: 11 }}>
                        {srv.insideApis.map((ia) => (
                          <span key={ia.id} className="method-badge">
                            {ia.method} {ia.path}
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {srv.tools.length > 0 ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {srv.tools.map((tool) => (
                        <div key={tool.name} className="plugins-tool-row">
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              <span style={{ fontSize: 12.5, fontWeight: 700 }}>{tool.name}</span>
                              <button
                                type="button"
                                title="Click to toggle Read-Only vs Write least-privilege mode"
                                className="no-status-pill"
                                style={{
                                  border: 'none',
                                  cursor: 'pointer',
                                  padding: '2px 7px',
                                  fontSize: 10,
                                  background:
                                    tool.accessMode === 'write'
                                      ? 'var(--no-pill-warning-bg)'
                                      : 'var(--no-pill-healthy-bg)',
                                  color:
                                    tool.accessMode === 'write'
                                      ? 'var(--no-pill-warning-fg)'
                                      : 'var(--no-pill-healthy-fg)',
                                }}
                                onClick={() =>
                                  void runSectionAction(
                                    () =>
                                      toggleMcpTool(
                                        srv.id,
                                        tool.name,
                                        tool.enabled,
                                        tool.accessMode === 'write' ? 'read-only' : 'write',
                                      ),
                                    setMcpError,
                                    `Could not update access mode for ${tool.name}.`,
                                  )
                                }
                              >
                                {tool.accessMode === 'write' ? 'WRITE' : 'READ-ONLY'}
                              </button>
                            </div>
                            <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                              {tool.description}
                            </div>
                          </div>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={tool.enabled}
                            aria-label={`Toggle MCP tool ${tool.name}`}
                            className={`plugins-toggle-btn${tool.enabled ? ' is-on' : ''}`}
                            onClick={() =>
                              void runSectionAction(
                                () => toggleMcpTool(srv.id, tool.name, !tool.enabled),
                                setMcpError,
                                `Could not update MCP tool ${tool.name}.`,
                              )
                            }
                          >
                            {tool.enabled ? 'ON' : 'OFF'}
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : null}

                  {(srv.resources && srv.resources.length > 0) || (srv.prompts && srv.prompts.length > 0) ? (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, fontSize: 11, color: 'var(--text-muted)' }}>
                      {srv.resources && srv.resources.length > 0 ? (
                        <span className="no-status-pill" style={{ background: 'var(--no-pill-neutral-bg)', color: 'var(--no-pill-neutral-fg)' }}>
                          Resources ({srv.resources.length}): {srv.resources.map((r) => r.name).join(', ')}
                        </span>
                      ) : null}
                      {srv.prompts && srv.prompts.length > 0 ? (
                        <span className="no-status-pill" style={{ background: 'var(--no-pill-neutral-bg)', color: 'var(--no-pill-neutral-fg)' }}>
                          Prompts ({srv.prompts.length}): {srv.prompts.map((p) => p.name).join(', ')}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ))}
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}
