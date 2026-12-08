import { useEffect, useState } from 'react';
import '../styles/progress.css';

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, '0')}s`;
}

/**
 * Inline "working on it" status: spinner + plain-language message + live elapsed time, so
 * users can see that a slow step (connecting an app, installing packages, checking a key)
 * is progressing and simply wait. After `slowAfterMs` it adds a reassuring hint.
 */
export function ProgressNotice({
  message,
  startedAt,
  slowHint = 'This can take a few minutes the first time. You can keep using the app.',
  slowAfterMs = 15_000,
  tone = 'info',
}: {
  message: string;
  /** Epoch ms or ISO time when the step started; defaults to when this notice appeared. */
  startedAt?: number | string;
  slowHint?: string;
  slowAfterMs?: number;
  tone?: 'info' | 'error' | 'success';
}) {
  const [mountedAt] = useState(() => Date.now());
  const start =
    typeof startedAt === 'string' ? Date.parse(startedAt) || mountedAt : (startedAt ?? mountedAt);
  const [now, setNow] = useState(() => Date.now());
  const working = tone === 'info';

  useEffect(() => {
    if (!working) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [working]);

  const elapsed = now - start;
  return (
    <div
      className={`progress-notice is-${tone}`}
      role={tone === 'error' ? 'alert' : 'status'}
      aria-live="polite"
    >
      {working ? <span className="progress-spinner" aria-hidden="true" /> : null}
      <span className="progress-message">
        {message}
        {working ? <span className="progress-elapsed"> · {formatElapsed(elapsed)}</span> : null}
        {working && elapsed >= slowAfterMs && slowHint ? (
          <span className="progress-hint">{slowHint}</span>
        ) : null}
      </span>
    </div>
  );
}
