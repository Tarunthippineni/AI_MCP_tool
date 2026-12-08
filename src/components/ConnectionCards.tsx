import { useState } from 'react';
import { useWorkspaceSnapshot } from '../store/appStore.js';
import { UI_COPY, buildConnectionCards, type ConnectionCardModel, type ConnectionStatus } from '../ui/copy.js';

const STATUS_STYLE: Record<ConnectionStatus, { background: string; color: string }> = {
  connected: { background: 'var(--no-pill-healthy-bg)', color: 'var(--no-pill-healthy-fg)' },
  'needs-attention': { background: 'var(--no-pill-warning-bg, #fff4e5)', color: 'var(--no-pill-warning-fg, #8a4b00)' },
  disabled: { background: 'var(--no-pill-neutral-bg)', color: 'var(--no-pill-neutral-fg)' },
};

/**
 * Unified Connection Cards for business apps (MCP) and data sources (Data APIs) in plain
 * language. Protocol details stay inside a collapsed "Technical details" section.
 */
export function ConnectionCards() {
  const {
    snapshot,
    testSavedMcpServer,
    retestDataApi,
    syncDataApi,
    toggleMcpServer,
    toggleDataApi,
    deleteMcpServer,
    deleteDataApi,
  } = useWorkspaceSnapshot();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ key: string; text: string; isError: boolean } | null>(null);

  const cards = buildConnectionCards(snapshot);
  if (cards.length === 0) {
    return (
      <div className="no-tile" style={{ fontSize: 13, color: 'var(--text-muted)' }}>
        No connections yet. Use <strong>{UI_COPY.connectSomething}</strong> to add a business app or data source.
      </div>
    );
  }

  const run = async (card: ConnectionCardModel, label: string, action: () => Promise<string>) => {
    setBusyKey(card.key);
    setNotice(null);
    try {
      const text = await action();
      setNotice({ key: card.key, text, isError: false });
    } catch (err) {
      setNotice({ key: card.key, text: err instanceof Error ? err.message : `${label} failed.`, isError: true });
    } finally {
      setBusyKey(null);
    }
  };

  const testCard = (card: ConnectionCardModel) =>
    run(card, 'Test', async () => {
      if (card.kind === 'mcp') {
        const res = await testSavedMcpServer(card.id);
        return res.connected ? `${card.name} is connected.` : `${card.name} could not be reached.`;
      }
      const res = await retestDataApi(card.id);
      return res.connected ? `${card.name} answered (HTTP ${res.status}).` : `${card.name} answered with HTTP ${res.status}.`;
    });

  const refreshCard = (card: ConnectionCardModel) =>
    run(card, UI_COPY.refreshData, async () => {
      if (card.kind === 'mcp') {
        const res = await testSavedMcpServer(card.id);
        return res.connected ? `Reloaded the actions of ${card.name}.` : `${card.name} could not be reached.`;
      }
      const res = await syncDataApi(card.id, true);
      return `Refreshed ${res.ingestedCount} ${res.ingestedCount === 1 ? 'record' : 'records'} from ${card.name}.`;
    });

  const toggleCard = (card: ConnectionCardModel) =>
    run(card, 'Disable', async () => {
      const enable = card.status === 'disabled';
      if (card.kind === 'mcp') await toggleMcpServer(card.id, enable);
      else await toggleDataApi(card.id, enable);
      return enable ? `${card.name} is enabled.` : `${card.name} is disabled.`;
    });

  const removeCard = (card: ConnectionCardModel) => {
    if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
      if (!window.confirm(`Remove "${card.name}"? The AI will no longer use it.`)) return;
    }
    void run(card, 'Remove', async () => {
      if (card.kind === 'mcp') await deleteMcpServer(card.id);
      else await deleteDataApi(card.id);
      return `${card.name} was removed.`;
    });
  };

  return (
    <ul aria-label="Connection cards" style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 10 }}>
      {cards.map((card) => {
        const busy = busyKey === card.key;
        return (
          <li key={card.key} className="no-tile" aria-label={`Connection ${card.name}`} style={{ display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
              <div style={{ minWidth: 200, flex: 1 }}>
                <strong style={{ fontSize: 13.5 }}>{card.name}</strong>
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{card.description}</div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                  Last updated: {card.lastSyncedLabel}
                </div>
              </div>
              <div style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
                <span className="no-status-pill" data-status={card.status} style={STATUS_STYLE[card.status]}>
                  {card.statusLabel}
                </span>
                <span className="no-status-pill" data-access={card.accessLevel}>
                  {card.accessLabel}
                </span>
              </div>
            </div>

            <div style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
              <button type="button" className="no-pill-btn" disabled={busy} aria-label={`Test ${card.name}`} onClick={() => void testCard(card)}>
                Test
              </button>
              <button type="button" className="no-pill-btn" disabled={busy || card.status === 'disabled'} aria-label={`${UI_COPY.refreshData} for ${card.name}`} onClick={() => void refreshCard(card)}>
                {UI_COPY.refreshData}
              </button>
              <button type="button" className="no-pill-btn" disabled={busy} aria-label={`${card.status === 'disabled' ? 'Enable' : 'Disable'} ${card.name}`} onClick={() => void toggleCard(card)}>
                {card.status === 'disabled' ? 'Enable' : 'Disable'}
              </button>
              <button type="button" className="no-pill-btn" disabled={busy} aria-label={`Remove ${card.name}`} onClick={() => removeCard(card)}>
                Remove
              </button>
            </div>

            {notice?.key === card.key ? (
              <div role={notice.isError ? 'alert' : 'status'} style={{ fontSize: 12, color: notice.isError ? 'var(--no-pill-danger-fg, #b42318)' : 'var(--text-muted)' }}>
                {notice.text}
              </div>
            ) : null}

            <details>
              <summary style={{ fontSize: 12, cursor: 'pointer' }}>{UI_COPY.technicalDetails}</summary>
              <dl style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '2px 10px', fontSize: 12, margin: '6px 0 0' }}>
                {card.technical.map(([label, value]) => (
                  <div key={label} style={{ display: 'contents' }}>
                    <dt style={{ color: 'var(--text-muted)' }}>{label}</dt>
                    <dd style={{ margin: 0, wordBreak: 'break-all' }}>{value}</dd>
                  </div>
                ))}
              </dl>
            </details>
          </li>
        );
      })}
    </ul>
  );
}
