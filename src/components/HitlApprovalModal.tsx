import { AlertTriangle, Check, ShieldAlert, X } from 'lucide-react';
import type { HitlApprovalRequest } from '../store/appStore.js';

export function HitlApprovalModal({
  request,
  busy,
  onDecision,
}: {
  request: HitlApprovalRequest | null;
  busy: boolean;
  onDecision: (approvalId: string, decision: 'approve' | 'reject') => void;
}) {
  if (!request) return null;

  return (
    <div
      className="plugins-modal-backdrop"
      role="presentation"
      style={{ zIndex: 250 }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Human-in-the-Loop Action Approval"
        className="plugins-modal-panel"
        style={{ width: 'min(620px, 100%)' }}
      >
        <div className="plugins-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span
              className="advisor-badge-icon"
              style={{ width: 34, height: 34, background: '#C26D00' }}
            >
              <ShieldAlert size={16} />
            </span>
            <div>
              <h2 style={{ margin: 0, fontSize: 15.5, fontWeight: 700 }}>
                Approval Required for State-Changing Action
              </h2>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                HITL Consent Gate · Review exact validated arguments before execution
              </div>
            </div>
          </div>

          <button
            type="button"
            className="advisor-icon-btn"
            aria-label="Reject and close approval modal"
            disabled={busy}
            onClick={() => onDecision(request.approvalId, 'reject')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="plugins-modal-body" style={{ gap: 12 }}>
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 12,
              background: 'var(--no-pill-warning-bg)',
              color: 'var(--no-pill-warning-fg)',
              fontSize: 12.5,
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
            }}
          >
            <AlertTriangle size={15} />
            This operation writes or mutates external state. Confirm only if the parameters below match your intent.
          </div>

          {request.calls.map((call) => (
            <div key={call.callId} className="no-tile" style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span className="method-badge">
                  {call.method || call.source.toUpperCase()}
                </span>
                <strong style={{ fontSize: 13 }}>{call.providerName}</strong>
                <code style={{ fontSize: 12 }}>{call.toolName}</code>
                <span
                  className="no-status-pill"
                  style={{
                    background: 'var(--no-pill-warning-bg)',
                    color: 'var(--no-pill-warning-fg)',
                  }}
                >
                  {call.accessMode.toUpperCase()}
                </span>
              </div>

              {call.target ? (
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  Target: <code>{call.target}</code>
                </div>
              ) : null}

              <div>
                <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 4 }}>
                  Validated Arguments
                </div>
                <pre
                  style={{
                    margin: 0,
                    padding: '8px 10px',
                    borderRadius: 10,
                    background: 'var(--no-surface)',
                    border: '1px solid var(--no-border)',
                    fontSize: 11.5,
                    overflowX: 'auto',
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                  }}
                >
                  {JSON.stringify(call.arguments, null, 2)}
                </pre>
              </div>
            </div>
          ))}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, paddingTop: 4 }}>
            <button
              type="button"
              className="no-pill-btn"
              disabled={busy}
              onClick={() => onDecision(request.approvalId, 'reject')}
            >
              <X size={14} /> Reject
            </button>
            <button
              type="button"
              className="no-pill-btn no-pill-btn-vermilion"
              disabled={busy}
              onClick={() => onDecision(request.approvalId, 'approve')}
            >
              <Check size={14} /> {busy ? 'Executing...' : 'Approve & Execute'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
