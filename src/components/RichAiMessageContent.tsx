import type { CSSProperties, JSX } from 'react';
import { ChartBlock } from './ChartBlock.js';

const TOKEN_PATTERN =
  /(\*\*[^*]+\*\*|`[^`]+`|\b(?:CRITICAL|Critical Alerts?|Critical|urgent|FAILED|stockouts?|stockout|Cooldown|timed out|error)\b|\b(?:WARNING|Warning Alerts?|Warning|Approve|SAP Outbox|reorder risk|Medium|Pending|risk)\b|\b(?:Healthy|covered|Ready|Live|Open Budget|Fast|Online|Success|Connected|Approved)\b|\b(?:MAT|SKU|ID|PO|SO)-[A-Z0-9-]+\b|\bPlant\s+\d+\b|\bROP\s+[0-9,]+(?:\.\d+)?(?:\s*units?)?|\$[0-9,]+(?:\.\d+)?(?:\s*USD)?|\b[0-9,]+(?:\.\d+)?\s*(?:units?|SKUs?|records?|%)\b)/gi;

function getTokenStyle(rawToken: string, isDark: boolean): { label: string; style: CSSProperties } {
  if (rawToken.startsWith('**') && rawToken.endsWith('**')) {
    return {
      label: rawToken.slice(2, -2),
      style: {
        fontWeight: 700,
        color: isDark ? '#FFFFFF' : '#0F172A',
      },
    };
  }

  if (rawToken.startsWith('`') && rawToken.endsWith('`')) {
    return {
      label: rawToken.slice(1, -1),
      style: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: '0.92em',
        fontWeight: 600,
        padding: '1px 5px',
        borderRadius: 5,
        background: isDark ? 'rgba(255,255,255,0.12)' : 'rgba(15,23,42,0.07)',
        color: isDark ? '#93C5FD' : '#1D4ED8',
      },
    };
  }

  const lower = rawToken.toLowerCase();

  if (
    lower.includes('critical') ||
    lower.includes('urgent') ||
    lower.includes('stockout') ||
    lower.includes('failed') ||
    lower.includes('cooldown') ||
    lower.includes('timed out') ||
    lower === 'error'
  ) {
    return {
      label: rawToken,
      style: { fontWeight: 700, color: isDark ? '#FCA5A5' : '#B91C1C' },
    };
  }

  if (
    lower.includes('warning') ||
    lower.includes('approve') ||
    lower.includes('outbox') ||
    lower.includes('risk') ||
    lower === 'medium' ||
    lower === 'pending'
  ) {
    return {
      label: rawToken,
      style: { fontWeight: 700, color: isDark ? '#FCD34D' : '#B45309' },
    };
  }

  if (
    lower.includes('healthy') ||
    lower.includes('covered') ||
    lower === 'ready' ||
    lower === 'live' ||
    lower === 'fast' ||
    lower === 'online' ||
    lower === 'success' ||
    lower === 'connected' ||
    lower === 'approved' ||
    lower.includes('open budget')
  ) {
    return {
      label: rawToken,
      style: { fontWeight: 700, color: isDark ? '#6EE7B7' : '#047857' },
    };
  }

  if (
    rawToken.startsWith('MAT-') ||
    rawToken.startsWith('SKU-') ||
    rawToken.startsWith('ID-') ||
    rawToken.startsWith('PO-') ||
    rawToken.startsWith('SO-') ||
    rawToken.startsWith('Plant ') ||
    rawToken.startsWith('ROP ')
  ) {
    return {
      label: rawToken,
      style: {
        fontWeight: 700,
        color: isDark ? '#93C5FD' : '#1D4ED8',
        fontVariantNumeric: 'tabular-nums',
      },
    };
  }

  return {
    label: rawToken,
    style: {
      fontWeight: 700,
      color: isDark ? '#FFFFFF' : '#0F172A',
      fontVariantNumeric: 'tabular-nums',
    },
  };
}

function renderInlineHighlighted(text: string, isDark: boolean) {
  const nodes: Array<string | JSX.Element> = [];
  let lastIndex = 0;
  TOKEN_PATTERN.lastIndex = 0;

  let match: RegExpExecArray | null = TOKEN_PATTERN.exec(text);
  while (match !== null) {
    const start = match.index;
    const token = match[0] ?? '';
    if (start > lastIndex) {
      nodes.push(text.slice(lastIndex, start));
    }
    const styled = getTokenStyle(token, isDark);
    nodes.push(
      <strong key={`${start}-${token}`} style={styled.style}>
        {styled.label}
      </strong>,
    );
    lastIndex = start + token.length;
    match = TOKEN_PATTERN.exec(text);
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

function parseTableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function isMarkdownDividerRow(line: string): boolean {
  const cells = parseTableCells(line);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

type ContentBlock =
  | { type: 'p'; content: string }
  | { type: 'li'; content: string }
  | { type: 'h'; content: string }
  | { type: 'code'; lang: string; content: string }
  | { type: 'table'; headers: string[]; rows: string[][] };

/**
 * Safely renders AI responses on frosted white glass (crisp black text in light mode)
 * with semantic keyword highlighting, fenced code blocks, Markdown tables, bold metrics, and bullet items.
 */
export function RichAiMessageContent({
  text,
  isDark = false,
}: {
  text: string;
  isDark?: boolean;
}) {
  const lines = text.split('\n');
  const blocks: ContentBlock[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? '';
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      let codeIdx = i + 1;
      while (codeIdx < lines.length) {
        const candidate = lines[codeIdx] ?? '';
        if (candidate.trim().startsWith('```')) {
          break;
        }
        codeLines.push(candidate);
        codeIdx += 1;
      }
      blocks.push({ type: 'code', lang, content: codeLines.join('\n') });
      i = codeIdx;
      continue;
    }

    // Detect Markdown table: header row with pipes followed by |---|---| separator row
    const nextLine = (lines[i + 1] ?? '').trim();
    if (trimmed.includes('|') && nextLine.includes('|') && isMarkdownDividerRow(nextLine)) {
      const headers = parseTableCells(trimmed);
      const rows: string[][] = [];
      let rowIdx = i + 2;
      while (rowIdx < lines.length) {
        const candidate = (lines[rowIdx] ?? '').trim();
        if (!candidate || !candidate.includes('|')) break;
        rows.push(parseTableCells(candidate));
        rowIdx += 1;
      }
      blocks.push({ type: 'table', headers, rows });
      i = rowIdx - 1;
      continue;
    }

    if (/^#{1,4}\s+/.test(trimmed)) {
      blocks.push({ type: 'h', content: trimmed.replace(/^#{1,4}\s+/, '') });
    } else if (/^(?:•|-|\*|\d+\.)\s+/.test(trimmed)) {
      blocks.push({ type: 'li', content: trimmed.replace(/^(?:•|-|\*|\d+\.)\s+/, '') });
    } else {
      blocks.push({ type: 'p', content: trimmed });
    }
  }

  const bulletDotColor = isDark ? '#60A5FA' : '#007AFF';

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        color: isDark ? '#F5F5F7' : '#111827',
        lineHeight: 1.52,
      }}
    >
      {blocks.map((block, idx) => {
        if (block.type === 'code' && block.lang.toLowerCase() === 'chart') {
          return <ChartBlock key={`chart-${idx}`} source={block.content} isDark={isDark} />;
        }

        if (block.type === 'code') {
          return (
            <pre
              key={`code-${idx}`}
              style={{
                margin: 0,
                padding: '10px 12px',
                borderRadius: 10,
                overflowX: 'auto',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                fontSize: 12,
                lineHeight: 1.48,
                background: isDark ? 'rgba(15, 23, 42, 0.72)' : 'rgba(15, 23, 42, 0.06)',
                border: isDark
                  ? '1px solid rgba(255, 255, 255, 0.1)'
                  : '1px solid rgba(15, 23, 42, 0.1)',
                color: isDark ? '#E2E8F0' : '#0F172A',
              }}
            >
              {block.lang ? (
                <div
                  style={{
                    fontSize: 10,
                    fontWeight: 700,
                    textTransform: 'uppercase',
                    opacity: 0.65,
                    marginBottom: 4,
                  }}
                >
                  {block.lang}
                </div>
              ) : null}
              <code>{block.content}</code>
            </pre>
          );
        }

        if (block.type === 'table') {
          return (
            <div key={`tbl-${idx}`} className="advisor-md-table-wrap">
              <table className="advisor-md-table">
                <thead>
                  <tr>
                    {block.headers.map((header, hIdx) => (
                      <th key={`th-${hIdx}`}>{renderInlineHighlighted(header, isDark)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rIdx) => (
                    <tr key={`tr-${rIdx}`}>
                      {block.headers.map((_, cIdx) => (
                        <td key={`td-${cIdx}`}>
                          {renderInlineHighlighted(row[cIdx] ?? '', isDark)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }

        if (block.type === 'li') {
          return (
            <div
              key={`li-${idx}`}
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: 8,
                paddingLeft: 2,
              }}
            >
              <span
                aria-hidden="true"
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 9999,
                  background: bulletDotColor,
                  marginTop: 7,
                  flexShrink: 0,
                }}
              />
              <span style={{ flex: 1 }}>{renderInlineHighlighted(block.content, isDark)}</span>
            </div>
          );
        }

        const isHeading = block.type === 'h' || block.content.endsWith(':');
        return (
          <div
            key={`p-${idx}`}
            style={{
              fontWeight: isHeading ? 700 : 400,
              color: isHeading ? (isDark ? '#FFFFFF' : '#0F172A') : undefined,
            }}
          >
            {renderInlineHighlighted(block.content, isDark)}
          </div>
        );
      })}
    </div>
  );
}
