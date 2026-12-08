import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  BookOpen,
  Brain,
  CheckCircle2,
  ClipboardList,
  Edit3,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import {
  useGovernanceApi,
  useWorkspaceSnapshot,
  type AuditLogState,
  type GenAiSpanState,
  type MemoryFactState,
  type SkillState,
} from '../store/appStore.js';

type GovernanceTab = 'skills' | 'memories' | 'audit' | 'telemetry';

const STARTER_SKILL_MD = `---
name: executive-ops-brief
description: Summarize synced orders and live inventory with action items.
allowed_tools: [search_mediator_knowledge]
triggers: [executive summary, ops brief]
---

1. Query \`search_mediator_knowledge\` for recent synced records first.
2. Check live read-only tools only for items needing real-time verification.
3. Present findings in a crisp Markdown table with Next Actions.`;

export function SkillsManagerModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { refreshSnapshot } = useWorkspaceSnapshot();
  const {
    listSkills,
    saveSkill,
    toggleSkill,
    deleteSkill,
    listMemories,
    distillMemories,
    compactMemories,
    listAuditLogs,
    listTelemetry,
  } = useGovernanceApi();

  const [tab, setTab] = useState<GovernanceTab>('skills');
  const [skills, setSkills] = useState<SkillState[]>([]);
  const [memories, setMemories] = useState<MemoryFactState[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogState[]>([]);
  const [spans, setSpans] = useState<GenAiSpanState[]>([]);
  const [metrics, setMetrics] = useState<{
    totalSpans: number;
    avgOperationDurationMs: number;
    totalInputTokens: number;
    totalOutputTokens: number;
  } | null>(null);

  const [editingSkillId, setEditingSkillId] = useState<string | undefined>(undefined);
  const [skillDraft, setSkillDraft] = useState(STARTER_SKILL_MD);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const refreshTab = useCallback(
    async (targetTab: GovernanceTab) => {
      setErrorMsg('');
      try {
        if (targetTab === 'skills') {
          setSkills(await listSkills());
        } else if (targetTab === 'memories') {
          setMemories(await listMemories());
        } else if (targetTab === 'audit') {
          setAuditLogs(await listAuditLogs());
        } else {
          const tel = await listTelemetry();
          setSpans(tel.spans);
          setMetrics(tel.metrics);
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Could not load data.');
      }
    },
    [listAuditLogs, listMemories, listSkills, listTelemetry],
  );

  useEffect(() => {
    if (!open) return;
    void refreshTab(tab);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, tab, onClose, refreshTab]);

  if (!open) return null;

  const byteLen = new TextEncoder().encode(skillDraft).length;

  const handleSaveSkill = async () => {
    setErrorMsg('');
    setStatusMsg('');
    if (byteLen > 20 * 1024) {
      setErrorMsg('SKILL.md exceeds the 20 KB maximum size limit.');
      return;
    }
    setBusy(true);
    try {
      const saved = await saveSkill({ id: editingSkillId, rawSkillMd: skillDraft });
      setStatusMsg(`Saved skill "${saved.name}" (v${saved.version})`);
      setEditingSkillId(undefined);
      setSkillDraft(STARTER_SKILL_MD);
      await refreshTab('skills');
      await refreshSnapshot();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save SKILL.md.');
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
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Skills, Memory & Observability"
        className="plugins-modal-panel"
      >
        <div className="plugins-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className="advisor-badge-icon" style={{ width: 34, height: 34 }}>
              <BookOpen size={16} />
            </span>
            <div>
              <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
                Skills, Memory &amp; Telemetry Governance
              </h2>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                Progressive <code>SKILL.md</code> catalog · Async distilled memories · Compact audit &amp; OTel GenAI spans
              </div>
            </div>
          </div>

          <button
            type="button"
            className="advisor-icon-btn"
            aria-label="Close Skills modal"
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>

        <div className="plugins-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'skills'}
            className={`plugins-tab-btn${tab === 'skills' ? ' is-active' : ''}`}
            onClick={() => setTab('skills')}
          >
            <BookOpen size={14} /> Skills ({skills.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'memories'}
            className={`plugins-tab-btn${tab === 'memories' ? ' is-active' : ''}`}
            onClick={() => setTab('memories')}
          >
            <Brain size={14} /> Memories ({memories.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'audit'}
            className={`plugins-tab-btn${tab === 'audit' ? ' is-active' : ''}`}
            onClick={() => setTab('audit')}
          >
            <ClipboardList size={14} /> Audit Logs ({auditLogs.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'telemetry'}
            className={`plugins-tab-btn${tab === 'telemetry' ? ' is-active' : ''}`}
            onClick={() => setTab('telemetry')}
          >
            <Activity size={14} /> OTel Traces
          </button>
        </div>

        <div className="plugins-modal-body">
          {statusMsg ? (
            <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--no-pill-healthy-fg)' }}>
              {statusMsg}
            </div>
          ) : null}
          {errorMsg ? (
            <div style={{ fontSize: 12.5, fontWeight: 600, color: '#B91C1C' }}>
              {errorMsg}
            </div>
          ) : null}

          {tab === 'skills' ? (
            <section className="plugins-section-card" aria-label="Progressive SKILL.md Manager">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <h3 style={{ margin: 0, fontSize: 14, fontWeight: 700 }}>
                    Versioned <code>SKILL.md</code> Editor
                  </h3>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    Only a 1-line catalog is injected into prompts; full body loads on demand via <code>load_skill</code>.
                  </div>
                </div>
                <span style={{ fontSize: 11.5, color: byteLen > 20 * 1024 ? '#B91C1C' : 'var(--text-muted)' }}>
                  {(byteLen / 1024).toFixed(1)} / 20.0 KB
                </span>
              </div>

              <textarea
                aria-label="SKILL.md Markdown Content"
                rows={8}
                className="no-textarea"
                style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12 }}
                value={skillDraft}
                onChange={(e) => setSkillDraft(e.target.value)}
              />

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                {editingSkillId ? (
                  <button
                    type="button"
                    className="no-pill-btn"
                    onClick={() => {
                      setEditingSkillId(undefined);
                      setSkillDraft(STARTER_SKILL_MD);
                    }}
                  >
                    Cancel Edit
                  </button>
                ) : null}
                <button
                  type="button"
                  className="no-pill-btn no-pill-btn-vermilion"
                  disabled={busy}
                  onClick={() => void handleSaveSkill()}
                >
                  <CheckCircle2 size={14} /> {editingSkillId ? 'Update Skill' : 'Save Skill'}
                </button>
              </div>

              {skills.map((sk) => (
                <div key={sk.skill_id} className="plugins-tool-row" style={{ flexWrap: 'wrap' }}>
                  <div style={{ flex: 1, minWidth: 200 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: 13 }}>{sk.name}</strong>
                      <span className="method-badge">v{sk.version}</span>
                      {sk.allowed_tools.length > 0 ? (
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          Tools: {sk.allowed_tools.join(', ')}
                        </span>
                      ) : null}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                      {sk.description}
                    </div>
                  </div>
                  <div style={{ display: 'inline-flex', gap: 6 }}>
                    <button
                      type="button"
                      className="advisor-icon-btn"
                      aria-label={`Edit skill ${sk.name}`}
                      onClick={() => {
                        setEditingSkillId(sk.skill_id);
                        setSkillDraft(sk.rawSkillMd);
                      }}
                    >
                      <Edit3 size={13} />
                    </button>
                    <button
                      type="button"
                      className={`plugins-toggle-btn${sk.is_active ? ' is-on' : ''}`}
                      onClick={() =>
                        void toggleSkill(sk.skill_id, !sk.is_active).then(() => refreshTab('skills'))
                      }
                    >
                      {sk.is_active ? 'ON' : 'OFF'}
                    </button>
                    <button
                      type="button"
                      className="advisor-icon-btn"
                      aria-label={`Delete skill ${sk.name}`}
                      onClick={() =>
                        void deleteSkill(sk.skill_id).then(() => refreshTab('skills'))
                      }
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              ))}
            </section>
          ) : null}

          {tab === 'memories' ? (
            <section className="plugins-section-card" aria-label="Distilled Agent Memories">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <h3 style={{ margin: 0, fontSize: 14, fontWeight: 700 }}>
                    Async Distilled Long-Term Memories
                  </h3>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    Extracted asynchronously by the Lightweight Fast Model; raw transcripts stay isolated.
                  </div>
                </div>
                <div style={{ display: 'inline-flex', gap: 8 }}>
                  <button
                    type="button"
                    className="no-pill-btn"
                    style={{ padding: '5px 11px', fontSize: 12 }}
                    onClick={() =>
                      void distillMemories().then((list) => {
                        setMemories(list);
                        setStatusMsg('Memory distillation run completed.');
                      })
                    }
                  >
                    <RefreshCw size={12} /> Distill Now
                  </button>
                  <button
                    type="button"
                    className="no-pill-btn"
                    style={{ padding: '5px 11px', fontSize: 12 }}
                    onClick={() =>
                      void compactMemories().then((res) => {
                        setMemories(res.memories);
                        setStatusMsg(`Compacted: ${res.merged} merged, ${res.pruned} pruned.`);
                      })
                    }
                  >
                    Compact
                  </button>
                </div>
              </div>

              {memories.length === 0 ? (
                <div className="no-tile" style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                  No durable facts distilled yet. Chat preferences and workflows appear here asynchronously.
                </div>
              ) : (
                memories.map((m) => (
                  <div key={m.memory_id} className="plugins-tool-row">
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span className="method-badge">{m.category.toUpperCase()}</span>
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          Confidence: {Math.round(m.confidence * 100)}%
                        </span>
                      </div>
                      <div style={{ fontSize: 12.5, marginTop: 3 }}>{m.fact_text}</div>
                    </div>
                  </div>
                ))
              )}
            </section>
          ) : null}

          {tab === 'audit' ? (
            <section className="plugins-section-card" aria-label="Compact Tool Audit Logs">
              <h3 style={{ margin: 0, fontSize: 14, fontWeight: 700 }}>
                Compact MCP &amp; Data API Audit Logs (Anti-Bloat)
              </h3>
              {auditLogs.length === 0 ? (
                <div className="no-tile" style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                  No tool execution logs recorded yet.
                </div>
              ) : (
                auditLogs.map((log) => (
                  <div key={log.audit_id} className="plugins-tool-row" style={{ flexWrap: 'wrap' }}>
                    <div style={{ flex: 1, minWidth: 200 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span className="method-badge">{log.status.toUpperCase()}</span>
                        <strong style={{ fontSize: 12.5 }}>{log.tool_name}</strong>
                        <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          {log.server_name} · {log.latency_ms}ms · {log.record_count} rec(s)
                        </span>
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                        {log.result_summary} · args: <code>{log.args_redacted}</code>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </section>
          ) : null}

          {tab === 'telemetry' ? (
            <section className="plugins-section-card" aria-label="OpenTelemetry GenAI Spans">
              <h3 style={{ margin: 0, fontSize: 14, fontWeight: 700 }}>
                OpenTelemetry GenAI Distributed Spans
              </h3>
              {metrics ? (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(140px, 100%), 1fr))', gap: 8 }}>
                  <div className="no-tile" style={{ padding: 10 }}>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Total Spans</div>
                    <strong style={{ fontSize: 15 }}>{metrics.totalSpans}</strong>
                  </div>
                  <div className="no-tile" style={{ padding: 10 }}>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Avg Duration</div>
                    <strong style={{ fontSize: 15 }}>{metrics.avgOperationDurationMs} ms</strong>
                  </div>
                  <div className="no-tile" style={{ padding: 10 }}>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Input Tokens</div>
                    <strong style={{ fontSize: 15 }}>{metrics.totalInputTokens}</strong>
                  </div>
                  <div className="no-tile" style={{ padding: 10 }}>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Output Tokens</div>
                    <strong style={{ fontSize: 15 }}>{metrics.totalOutputTokens}</strong>
                  </div>
                </div>
              ) : null}

              {spans.length === 0 ? (
                <div className="no-tile" style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                  No OpenTelemetry GenAI spans emitted yet. Send a chat message to trace spans.
                </div>
              ) : (
                spans.map((sp) => (
                  <div key={sp.spanId} className="plugins-tool-row">
                    <div style={{ fontSize: 12 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span className="method-badge">{sp.name}</span>
                        <strong>{sp.model || sp.toolName || 'agent'}</strong>
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          trace: <code>{sp.traceId.slice(0, 12)}</code> · {sp.durationMs}ms
                        </span>
                      </div>
                      {sp.inputTokens !== undefined || sp.outputTokens !== undefined ? (
                        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                          tokens: in {sp.inputTokens ?? 0} / out {sp.outputTokens ?? 0} · finish: {sp.finishReason}
                        </div>
                      ) : null}
                    </div>
                  </div>
                ))
              )}
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}
