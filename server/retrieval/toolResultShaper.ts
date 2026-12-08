/**
 * Defensive shaping of MCP / Data API tool results before they are serialized back to the LLM.
 *
 * - Caps oversized arrays (top-level, `value`, `d.results`, `items`, ... at any depth up to 4)
 *   to `maxRows`, replacing them with the kept rows plus explicit `totalRows / shownRows /
 *   truncated` metadata so the model knows it is looking at a partial list.
 * - Trims very long free-text string values, but never identifier-like fields (ids, codes,
 *   keys, numbers, dates, statuses) so IDs and amounts survive verbatim.
 * - Keeps the overall serialized payload under a character budget by lowering the row cap.
 */

export interface ShapeOptions {
  maxRows?: number;
  maxStringChars?: number;
  maxTotalChars?: number;
}

export const DEFAULT_MAX_TOOL_RESULT_ROWS = 40;
const DEFAULT_MAX_STRING_CHARS = 600;
const DEFAULT_MAX_TOTAL_CHARS = 24_000;
const MAX_DEPTH = 4;

const IDENTIFIER_KEY = /(^id$|_id$|Id$|ID$|uuid|guid|key$|Key$|code$|Code$|number$|Number$|^no$|_no$|date|Date|time|Time|status|Status|currency|Currency|amount|Amount|quantity|Quantity|wbs|WBS|project|Project)/;

export interface TruncationNote {
  path: string;
  totalRows: number;
  shownRows: number;
}

function trimString(key: string, value: string, maxChars: number): string {
  if (value.length <= maxChars || IDENTIFIER_KEY.test(key)) return value;
  return `${value.slice(0, maxChars)}… [${value.length - maxChars} more characters trimmed]`;
}

function shapeValue(
  value: unknown,
  key: string,
  path: string,
  depth: number,
  opts: Required<ShapeOptions>,
  notes: TruncationNote[],
): unknown {
  if (typeof value === 'string') return trimString(key, value, opts.maxStringChars);
  if (depth > MAX_DEPTH || value === null || typeof value !== 'object') return value;

  if (Array.isArray(value)) {
    const kept = value.slice(0, opts.maxRows).map((v, i) => shapeValue(v, key, `${path}[${i}]`, depth + 1, opts, notes));
    if (value.length > opts.maxRows) {
      notes.push({ path: path || '$', totalRows: value.length, shownRows: opts.maxRows });
    }
    return kept;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = shapeValue(v, k, path ? `${path}.${k}` : k, depth + 1, opts, notes);
  }
  return out;
}

function shapeOnce(payload: unknown, opts: Required<ShapeOptions>): unknown {
  const notes: TruncationNote[] = [];
  const shaped = shapeValue(payload, '', '', 0, opts, notes);
  if (notes.length === 0) return shaped;

  const primary = notes.reduce((a, b) => (b.totalRows > a.totalRows ? b : a));
  const meta = {
    truncated: true,
    totalRows: primary.totalRows,
    shownRows: primary.shownRows,
    note:
      `Showing ${primary.shownRows} of ${primary.totalRows} rows. Do not compute totals or counts ` +
      `from the shown rows alone; state that the list is partial or use an aggregation tool.`,
    ...(notes.length > 1 ? { truncatedPaths: notes.map((n) => `${n.path} (${n.shownRows}/${n.totalRows})`) } : {}),
  };
  if (Array.isArray(shaped)) return { items: shaped, ...meta };
  return { ...(shaped as Record<string, unknown>), _truncation: meta };
}

export function shapeToolPayload(payload: unknown, options: ShapeOptions = {}): unknown {
  const opts: Required<ShapeOptions> = {
    maxRows: options.maxRows ?? DEFAULT_MAX_TOOL_RESULT_ROWS,
    maxStringChars: options.maxStringChars ?? DEFAULT_MAX_STRING_CHARS,
    maxTotalChars: options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS,
  };
  let shaped = shapeOnce(payload, opts);
  // Lower the row cap until the payload fits the overall budget (never below 5 rows).
  while (JSON.stringify(shaped ?? null).length > opts.maxTotalChars && opts.maxRows > 5) {
    opts.maxRows = Math.max(5, Math.floor(opts.maxRows / 2));
    shaped = shapeOnce(payload, opts);
  }
  return shaped;
}
