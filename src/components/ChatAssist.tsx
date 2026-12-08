import { Check, Circle, Plug } from 'lucide-react';
import type { ToolExecutionBadge, WorkspaceSnapshot } from '../store/appStore.js';
import {
  UI_COPY,
  buildOnboardingSteps,
  formatPlainExecutionRow,
  formatTechnicalExecutionDetails,
  listActiveSourceNames,
} from '../ui/copy.js';

function technicalSourceLabel(exec: ToolExecutionBadge): string {
  if (exec.source === 'mcp') return 'MCP';
  if (exec.source === 'mediator-rag') return 'Mediator-RAG';
  if (exec.source === 'skill') return 'Skill';
  if (exec.source === 'analytics') return 'Analytics';
  return 'Data API';
}

/**
 * Plain-language tool rows ("Checked SAP Enterprise Projects · 12 records · just now").
 * Clicking a row expands the technical details: tool name, arguments, latency, raw summary.
 */
export function ToolExecutionRows({
  executions,
  at,
}: {
  executions: ToolExecutionBadge[];
  at?: string;
}) {
  if (executions.length === 0) return null;
  return (
    <div className="msg-tool-badges" aria-label="Executed Plugin Tools" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
      {executions.map((exec) => (
        <details
          key={exec.id}
          className={`msg-tool-badge ${exec.status === 'error' ? 'is-error' : exec.source === 'mcp' ? 'is-mcp' : 'is-api'}`}
          style={{ display: 'block' }}
        >
          <summary style={{ cursor: 'pointer', listStyle: 'revert' }}>{formatPlainExecutionRow(exec, at)}</summary>
          <div style={{ marginTop: 6, fontSize: 11.5, display: 'grid', gap: 2 }}>
            <span>
              {technicalSourceLabel(exec)} · {exec.toolName} · {exec.summary}
            </span>
            {formatTechnicalExecutionDetails(exec)
              .filter(([label]) => label !== 'Tool' && label !== 'Result')
              .map(([label, value]) => (
                <span key={label} style={{ wordBreak: 'break-word' }}>
                  <strong>{label}:</strong> {value}
                </span>
              ))}
          </div>
        </details>
      ))}
    </div>
  );
}

/** Compact "Connected sources: ..." line shown near the composer. */
export function ActiveSourcesIndicator({ snapshot }: { snapshot: WorkspaceSnapshot }) {
  const names = listActiveSourceNames(snapshot);
  const shown = names.slice(0, 3).join(', ');
  const more = names.length > 3 ? ` +${names.length - 3} more` : '';
  return (
    <div
      role="status"
      aria-label="Active sources"
      style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--apple-label-secondary)', padding: '0 4px 6px' }}
    >
      <Plug size={12} aria-hidden="true" />
      {names.length > 0 ? `Connected ${UI_COPY.sources.toLowerCase()}: ${shown}${more}` : 'No sources connected yet'}
    </div>
  );
}

/** Two-step checklist for an empty chat; steps tick themselves as they are completed. */
export function ChatOnboardingChecklist({
  snapshot,
  onAddAiKey,
  onConnectApp,
}: {
  snapshot: WorkspaceSnapshot;
  onAddAiKey?: () => void;
  onConnectApp?: () => void;
}) {
  const steps = buildOnboardingSteps(snapshot);
  if (steps.every((s) => s.done)) return null;
  return (
    <section
      aria-label="Get started checklist"
      className="msg-assistant"
      style={{ display: 'grid', gap: 8, maxWidth: 'min(560px, 92%)' }}
    >
      <strong style={{ fontSize: 13.5 }}>Get started in 2 steps</strong>
      <ol style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }}>
        {steps.map((step, idx) => {
          const handler = step.id === 'ai-key' ? onAddAiKey : onConnectApp;
          return (
            <li key={step.id} data-done={step.done ? 'true' : 'false'} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
              {step.done ? <Check size={14} aria-label="Done" /> : <Circle size={14} aria-label="To do" />}
              <span style={{ textDecoration: step.done ? 'line-through' : 'none', flex: 1 }}>
                {idx + 1}. {step.label}
              </span>
              {!step.done && handler ? (
                <button type="button" className="advisor-chip" onClick={handler}>
                  {step.label}
                </button>
              ) : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
