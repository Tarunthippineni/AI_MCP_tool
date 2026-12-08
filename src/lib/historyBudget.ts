/**
 * Conversation history budget allocator, shared by the browser store and the server.
 *
 * Replaces fixed per-message 700-character slicing (which cut recent MCP/Data API tables and IDs
 * mid-row) with a total character budget:
 *  - keep at most `maxTurns` recent turns;
 *  - walk newest -> oldest, keeping each turn intact while it fits;
 *  - a turn that no longer fits is trimmed (head kept, clearly marked) if a useful amount of
 *    budget is left, otherwise it and everything older is dropped;
 *  - a single huge turn is capped at `maxPerTurnChars` so it cannot starve the rest.
 * Pure function: no DOM or Node APIs, safe to import from both `src/` and `server/`.
 */

export interface HistoryTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface HistoryBudgetOptions {
  maxTurns?: number;
  maxChars?: number;
  maxPerTurnChars?: number;
  minTrimmedChars?: number;
}

export const HISTORY_DEFAULTS = {
  maxTurns: 6,
  maxChars: 10_000,
  maxPerTurnChars: 6_000,
  minTrimmedChars: 400,
} as const;

function trimTurn(content: string, allowed: number): string {
  const marker = `\n… [${content.length - allowed} earlier characters of this message omitted]`;
  const keep = Math.max(0, allowed - marker.length);
  const head = content.slice(0, keep);
  // Prefer to cut at a line boundary so Markdown table rows / IDs are not split mid-row.
  const lastNewline = head.lastIndexOf('\n');
  const clean = lastNewline > keep * 0.6 ? head.slice(0, lastNewline) : head;
  return `${clean}${marker}`;
}

export function allocateHistoryBudget(
  turns: HistoryTurn[],
  options: HistoryBudgetOptions = {},
): HistoryTurn[] {
  const maxTurns = options.maxTurns ?? HISTORY_DEFAULTS.maxTurns;
  const maxChars = options.maxChars ?? HISTORY_DEFAULTS.maxChars;
  const maxPerTurn = options.maxPerTurnChars ?? HISTORY_DEFAULTS.maxPerTurnChars;
  const minTrimmed = options.minTrimmedChars ?? HISTORY_DEFAULTS.minTrimmedChars;

  const recent = turns.filter((t) => t.content.trim().length > 0).slice(-maxTurns);
  const out: HistoryTurn[] = [];
  let remaining = maxChars;

  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const turn = recent[i]!;
    const allowed = Math.min(maxPerTurn, remaining);
    if (turn.content.length <= allowed) {
      out.unshift({ role: turn.role, content: turn.content });
      remaining -= turn.content.length;
      continue;
    }
    if (allowed >= minTrimmed) {
      const trimmed = trimTurn(turn.content, allowed);
      out.unshift({ role: turn.role, content: trimmed });
      remaining -= trimmed.length;
      continue;
    }
    break;
  }
  return out;
}
