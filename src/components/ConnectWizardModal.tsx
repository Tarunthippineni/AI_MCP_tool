import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Building2, KeyRound, Plug, X } from 'lucide-react';
import {
  PROVIDER_LABELS,
  useWorkspaceSnapshot,
  type DetectConnectionPayload,
  type DetectedConnection,
} from '../store/appStore.js';
import { UI_COPY } from '../ui/copy.js';
import { ProgressNotice } from './ProgressNotice.js';

export type ConnectWizardStep = 'choose' | 'ai-key' | 'business-app';

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function readFilesForUpload(list: FileList): Promise<NonNullable<DetectConnectionPayload['files']>> {
  const out: NonNullable<DetectConnectionPayload['files']> = [];
  for (const file of Array.from(list)) {
    if (/\.(zip|tar|tgz|gz|jar|whl)$/i.test(file.name)) {
      out.push({ name: file.name, content: arrayBufferToBase64(await file.arrayBuffer()), encoding: 'base64' });
    } else {
      out.push({ name: file.name, content: await file.text(), encoding: 'utf8' });
    }
  }
  return out;
}

/**
 * "Connect something": two plain-language paths for non-technical users.
 *  1. Add an AI Key -> auto-detects the provider (/api/providers/detect-validate).
 *  2. Connect a Business App -> paste a link (+ optional sign-in) or drop an app package;
 *     the server auto-detects MCP / OData / OpenAPI / REST (/api/connections/detect).
 * Power users reach the full Plugins modal through "Advanced".
 */
export function ConnectWizardModal({
  open,
  initialStep = 'choose',
  onClose,
  onOpenAdvanced,
}: {
  open: boolean;
  initialStep?: ConnectWizardStep;
  onClose: () => void;
  onOpenAdvanced: () => void;
}) {
  const { detectAndValidateProvider, detectConnection } = useWorkspaceSnapshot();
  const [step, setStep] = useState<ConnectWizardStep>(initialStep);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [apiKey, setApiKey] = useState('');
  const [aiResult, setAiResult] = useState('');

  const [url, setUrl] = useState('');
  const [credentials, setCredentials] = useState('');
  const [appName, setAppName] = useState('');
  const [files, setFiles] = useState<FileList | null>(null);
  const [appResult, setAppResult] = useState<DetectedConnection | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setStep(initialStep);
    setError('');
    setAiResult('');
    setAppResult(null);
  }, [open, initialStep]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const submitAiKey = async (e: FormEvent) => {
    e.preventDefault();
    if (!apiKey.trim()) {
      setError('Paste an API key first.');
      return;
    }
    setBusy(true);
    setError('');
    setAiResult('');
    try {
      const res = await detectAndValidateProvider({ apiKey: apiKey.trim(), setActive: true });
      const label = PROVIDER_LABELS[res.detectedProvider] ?? res.detectedProvider;
      setAiResult(
        res.connected
          ? `Connected ${label} · ${res.models.length} ${res.models.length === 1 ? 'model' : 'models'} ready.`
          : `${label} key saved, but it could not be verified yet.`,
      );
      setApiKey('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That key could not be verified.');
    } finally {
      setBusy(false);
    }
  };

  const submitBusinessApp = async (e: FormEvent) => {
    e.preventDefault();
    if (!url.trim() && (!files || files.length === 0)) {
      setError('Paste a web link, or drop the app package file.');
      return;
    }
    setBusy(true);
    setError('');
    setAppResult(null);
    try {
      const payload: DetectConnectionPayload = {
        ...(url.trim() ? { url: url.trim() } : {}),
        ...(appName.trim() ? { name: appName.trim() } : {}),
        ...(credentials.trim() ? { credentials: credentials.trim() } : {}),
        ...(files && files.length > 0 ? { files: await readFilesForUpload(files) } : {}),
      };
      const result = await detectConnection(payload);
      setAppResult(result);
      setCredentials('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That app could not be connected.');
    } finally {
      setBusy(false);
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
      <div role="dialog" aria-modal="true" aria-label={UI_COPY.connectSomething} className="plugins-modal-panel" style={{ maxWidth: 620 }}>
        <div className="plugins-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className="advisor-badge-icon" style={{ width: 34, height: 34 }}>
              <Plug size={16} />
            </span>
            <div>
              <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>{UI_COPY.connectSomething}</h2>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                Keys and passwords are stored encrypted on the server and never shown again.
              </div>
            </div>
          </div>
          <button type="button" className="advisor-icon-btn" aria-label="Close connect wizard" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="plugins-modal-body" style={{ display: 'grid', gap: 14 }}>
          {step === 'choose' ? (
            <div style={{ display: 'grid', gap: 10 }}>
              <button type="button" className="no-tile" style={{ textAlign: 'left', cursor: 'pointer' }} onClick={() => setStep('ai-key')}>
                <strong style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <KeyRound size={15} /> Add an AI Key
                </strong>
                <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                  Paste a key from Google AI, OpenAI, Anthropic, Groq, Mistral or OpenRouter. We detect which one it is.
                </span>
              </button>
              <button type="button" className="no-tile" style={{ textAlign: 'left', cursor: 'pointer' }} onClick={() => setStep('business-app')}>
                <strong style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Building2 size={15} /> Connect a Business App
                </strong>
                <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                  Paste the app's web link (for example your enterprise API or MCP service), or drop its package file. We figure out the rest.
                </span>
              </button>
            </div>
          ) : null}

          {step === 'ai-key' ? (
            <form onSubmit={(e) => void submitAiKey(e)} style={{ display: 'grid', gap: 10 }}>
              <label style={{ display: 'grid', gap: 4, fontSize: 13 }}>
                AI key
                <input
                  type="password"
                  autoComplete="off"
                  className="no-input"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="Paste your AI key"
                />
              </label>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button type="submit" className="no-pill-btn no-pill-btn-dark" disabled={busy}>
                  {busy ? 'Checking...' : 'Connect AI key'}
                </button>
                <button type="button" className="no-pill-btn" onClick={() => setStep('choose')}>
                  Back
                </button>
              </div>
              {busy ? (
                <ProgressNotice
                  message="Checking your key and finding a model that works with it…"
                  slowAfterMs={8_000}
                  slowHint="Each model gets a tiny test request, so this takes a few seconds."
                />
              ) : null}
              {aiResult ? <div role="status" style={{ fontSize: 13 }}>{aiResult}</div> : null}
            </form>
          ) : null}

          {step === 'business-app' ? (
            <form onSubmit={(e) => void submitBusinessApp(e)} style={{ display: 'grid', gap: 10 }}>
              <label style={{ display: 'grid', gap: 4, fontSize: 13 }}>
                App web link
                <input
                  type="url"
                  className="no-input"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://api.your-company.example.com/v1/enterprise-service"
                />
              </label>
              <label style={{ display: 'grid', gap: 4, fontSize: 13 }}>
                Sign-in details (optional)
                <input
                  type="password"
                  autoComplete="off"
                  className="no-input"
                  value={credentials}
                  onChange={(e) => setCredentials(e.target.value)}
                  placeholder="API key, token, or username:password"
                />
              </label>
              <label style={{ display: 'grid', gap: 4, fontSize: 13 }}>
                Name (optional)
                <input type="text" className="no-input" value={appName} onChange={(e) => setAppName(e.target.value)} placeholder="Enterprise Projects API" />
              </label>
              <label style={{ display: 'grid', gap: 4, fontSize: 13 }}>
                Or drop the app package (.zip, .tar, .tar.gz, script, config or .env)
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept=".zip,.tar,.tgz,.gz,.json,.js,.mjs,.ts,.py,.java,.env,.yaml,.yml,.txt"
                  onChange={(e) => setFiles(e.target.files)}
                />
              </label>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button type="submit" className="no-pill-btn no-pill-btn-dark" disabled={busy}>
                  {busy ? 'Detecting...' : 'Detect and connect'}
                </button>
                <button type="button" className="no-pill-btn" onClick={() => setStep('choose')}>
                  Back
                </button>
              </div>

              {busy ? (
                <ProgressNotice
                  message={
                    files && files.length > 0
                      ? 'Uploading and unpacking the app package…'
                      : 'Detecting the app: trying MCP, then OData, OpenAPI and REST…'
                  }
                  slowAfterMs={10_000}
                  slowHint="Slow or remote services can take up to a minute to answer."
                />
              ) : null}
              {appResult ? (
                <section aria-label="Connection result" className="no-tile" style={{ display: 'grid', gap: 6 }}>
                  <strong>{appResult.name}</strong>
                  <div style={{ fontSize: 13 }}>{appResult.plainSummary}</div>
                  <div>
                    <span className="no-status-pill" data-access={appResult.accessLevel}>
                      {appResult.accessLabel}
                    </span>
                  </div>
                  {appResult.capabilities.length > 0 ? (
                    <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                      {UI_COPY.actions}: {appResult.capabilities.join(', ')}
                    </div>
                  ) : null}
                  {appResult.importedApisCount > 0 ? (
                    <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                      Also added {appResult.importedApisCount} data {appResult.importedApisCount === 1 ? 'source' : 'sources'}:{' '}
                      {appResult.importedApiNames.join(', ')}
                    </div>
                  ) : null}
                  {appResult.warning ? <div style={{ fontSize: 12 }}>{appResult.warning}</div> : null}
                  <details>
                    <summary style={{ fontSize: 12, cursor: 'pointer' }}>{UI_COPY.technicalDetails}</summary>
                    <div style={{ fontSize: 12, marginTop: 4 }}>
                      Detected as: {appResult.technicalKind.toUpperCase()}
                      {appResult.serverId ? ` · server ${appResult.serverId}` : ''}
                      {appResult.apiIds && appResult.apiIds.length > 0 ? ` · ${appResult.apiIds.length} Data API(s)` : ''}
                    </div>
                  </details>
                </section>
              ) : null}
            </form>
          ) : null}

          {error ? (
            <div role="alert" style={{ fontSize: 13, color: 'var(--no-pill-danger-fg, #b42318)' }}>
              {error}
            </div>
          ) : null}

          <div style={{ borderTop: '1px solid var(--border-subtle, rgba(0,0,0,0.08))', paddingTop: 10, fontSize: 12.5, color: 'var(--text-muted)' }}>
            Need custom headers, HTTP methods, MCP transports or .env files?{' '}
            <button
              type="button"
              className="no-pill-btn"
              onClick={() => {
                onClose();
                onOpenAdvanced();
              }}
            >
              {UI_COPY.advanced}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
