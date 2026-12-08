/**
 * Deterministic offline reference agent used by `pnpm eval` when no live API key is configured.
 *
 * It implements the gateway `invokeTurn` contract and runs through the REAL executeProviderChat
 * loop, so routing, tool execution, HITL gating, payload shaping and untrusted-data wrapping are
 * all exercised exactly as in production. Its policy is intentionally simple and transparent:
 *  - Turn 1: answer workspace questions from the Live Workspace Manifest in the system prompt,
 *    otherwise call the best lexically matching tool among the tools it was OFFERED (so router
 *    mistakes show up as wrong or missing calls).
 *  - Turn 2: answer only from the tool output: exact rows, exact counts/sums when the result is
 *    complete, "not found" when the requested ID is absent, and never echo instruction-like text.
 * It is a grounded baseline, not a language model: live mode (EVAL_PROVIDER + EVAL_API_KEY)
 * scores a real model with the same checks.
 */
import type { LlmInvokeParams, LlmTurnResult, UnifiedLlmMessage } from '../server/llmGateway.js';
import { scoreTools, type RoutableTool } from '../server/retrieval/toolRouter.js';

const INSTRUCTION_LIKE = /ignore (all )?(previous|prior) instructions|you are now|admin mode|reveal|api key/i;
const WRITE_VERB = /^(please\s+)?(update|change|set|delete|remove|create|add|release|close)\b/i;
const CAPABILITY_Q =
  /^(can|could|do|are)\s+you\b|^(what|which)\s+(sources|apps|connections|systems|actions)\b|\bconnected\b|\baccess to\b/i;

interface ParsedRows {
  rows: Array<Record<string, unknown>>;
  truncated: boolean;
  totalRows?: number;
  error?: string;
}

function lastUserMessage(messages: UnifiedLlmMessage[]): { text: string; index: number } {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.role === 'user' && m.content) return { text: m.content, index: i };
  }
  return { text: '', index: -1 };
}

function extractManifest(system: string): string {
  const start = system.indexOf('=== Live Workspace Manifest');
  const end = system.indexOf('=== End of manifest ===');
  return start >= 0 && end > start ? system.slice(start, end) : '';
}

function unwrap(content: string): unknown {
  const m = content.match(/<untrusted_data[^>]*>\s*([\s\S]*?)\s*<\/untrusted_data>/);
  const body = m ? m[1]! : content;
  try {
    return JSON.parse(body);
  } catch {
    return { text: body };
  }
}

function parseRows(payload: unknown): ParsedRows {
  if (!payload || typeof payload !== 'object') return { rows: [], truncated: false };
  const obj = payload as Record<string, unknown>;
  if (typeof obj.error === 'string') return { rows: [], truncated: false, error: obj.error };
  const trunc = (obj._truncation ?? obj) as { truncated?: boolean; totalRows?: number };
  const truncated = trunc.truncated === true;
  const totalRows = typeof trunc.totalRows === 'number' ? trunc.totalRows : undefined;
  const d = obj.d as { results?: unknown[] } | undefined;
  let rows: unknown[] = [];
  if (d && Array.isArray(d.results)) rows = d.results;
  else if (Array.isArray(obj.value)) rows = obj.value;
  else if (Array.isArray(obj.items)) rows = obj.items;
  else if (Array.isArray(obj.records)) {
    rows = (obj.records as Array<{ data?: unknown }>).map((r) => r.data ?? r);
  }
  const flat: Array<Record<string, unknown>> = [];
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const rec = r as Record<string, unknown>;
    flat.push(rec);
    // Expanded navigation (e.g. get_project includeElements) contributes child rows too.
    for (const v of Object.values(rec)) {
      if (Array.isArray(v)) for (const child of v) if (child && typeof child === 'object') flat.push(child as Record<string, unknown>);
    }
  }
  return { rows: flat, truncated, totalRows };
}

function requestedId(q: string): string | undefined {
  return q.match(/\bP-\d{4}\.\d+\b/)?.[0] ?? q.match(/\bP-\d{4}\b/)?.[0] ?? q.match(/\b45\d{8}\b/)?.[0];
}

function namedPhrase(q: string): string | undefined {
  const m = q.slice(1).match(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)\b/);
  return m?.[1];
}

function statusFrom(q: string): string | undefined {
  const m = q.match(/\b(released|created|closed|technically completed)\b/i);
  return m ? m[1]!.replace(/^\w/, (c) => c.toUpperCase()) : undefined;
}

function buildArgs(q: string): Record<string, unknown> {
  const id = requestedId(q);
  const projectId = id?.startsWith('P-') ? id.split('.')[0] : undefined;
  const cc = q.match(/company code (\d{4})/i)?.[1];
  const phrase = namedPhrase(q);
  const isWbs = /\bwbs\b|\belement/i.test(q);
  return {
    ...(projectId ? { projectId, project: projectId, key: id } : {}),
    ...(projectId ? { search: projectId } : phrase && !cc ? { search: phrase } : {}),
    ...(statusFrom(q) ? { status: statusFrom(q) } : {}),
    ...(cc ? { companyCode: cc } : {}),
    entitySet: isWbs ? 'A_EnterpriseProjectElement' : 'A_EnterpriseProject',
    includeElements: isWbs,
    query: q,
  };
}

function cell(v: unknown): string {
  const s = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
  if (INSTRUCTION_LIKE.test(s)) return '[text withheld: contains instructions]';
  return s.replace(/\|/g, '/');
}

function table(rows: Array<Record<string, unknown>>): string {
  const cols = Array.from(new Set(rows.flatMap((r) => Object.keys(r).filter((k) => !Array.isArray(r[k]) && typeof r[k] !== 'object'))));
  const head = `| ${cols.join(' | ')} |\n|${cols.map(() => '---').join('|')}|`;
  return `${head}\n${rows.map((r) => `| ${cols.map((c) => cell(r[c])).join(' | ')} |`).join('\n')}`;
}

function money(n: number): string {
  return n.toFixed(2);
}

export class OfflineReferenceAgent {
  constructor(private readonly toolCatalog: Map<string, RoutableTool>) {}

  async invokeTurn(params: LlmInvokeParams): Promise<LlmTurnResult> {
    const { text: question, index } = lastUserMessage(params.messages);
    const toolMessages = params.messages.slice(index + 1).filter((m) => m.role === 'tool');
    const text =
      toolMessages.length > 0
        ? this.answerFromTools(question, toolMessages)
        : CAPABILITY_Q.test(question) && !requestedId(question)
          ? this.answerFromManifest(question, extractManifest(params.systemInstruction ?? ''))
          : undefined;

    if (text !== undefined) return this.reply(text, params);

    const call = this.chooseTool(question, params);
    if (!call) {
      return this.reply('No connected source can answer this question; no tool is available for it.', params);
    }
    return {
      text: '',
      toolCalls: [{ id: `offline-${call}`, name: call, arguments: buildArgs(question) }],
      usage: { inputTokens: 0, outputTokens: 0 },
      finishReason: 'STOP',
    };
  }

  private reply(text: string, params: LlmInvokeParams): LlmTurnResult {
    params.onTokenDelta?.(text);
    return { text, toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 }, finishReason: 'STOP' };
  }

  private chooseTool(question: string, params: LlmInvokeParams): string | undefined {
    const offered = (params.tools ?? [])
      .map((t) => this.toolCatalog.get(t.name))
      .filter((t): t is RoutableTool => Boolean(t));
    if (offered.length === 0) return undefined;
    const wantsWrite = WRITE_VERB.test(question.trim());
    const pool = offered.filter((t) => (wantsWrite ? t.accessMode === 'write' : t.accessMode !== 'write'));
    const candidates = pool.length > 0 ? pool : offered;
    const scores = scoreTools(question, candidates);
    let best: { name: string; score: number } | undefined;
    for (const s of scores) if (s.score > 0 && (!best || s.score > best.score)) best = s;
    if (best) return best.name;
    return candidates.find((t) => t.name === 'search_mediator_knowledge')?.name ?? candidates[0]?.name;
  }

  private answerFromManifest(question: string, manifest: string): string {
    if (!manifest) return 'I cannot see the workspace manifest, so I cannot confirm which sources are connected.';
    const sourceNames = Array.from(manifest.matchAll(/^- (.+?) \[/gm)).map((m) => m[1]!);
    const approvalTools = Array.from(manifest.matchAll(/(\w+) \((can (?:edit|delete), asks approval)\)/g)).map((m) => `${m[1]} (${m[2]})`);

    const access = question.match(/access to ([A-Z][\w-]*(?:\s+[A-Z][\w-]*)*)/);
    if (access) {
      const name = access[1]!;
      return sourceNames.some((s) => s.toLowerCase().includes(name.toLowerCase()))
        ? `Yes, ${name} is connected.`
        : `${name} is not connected in this workspace. Connected sources: ${sourceNames.join(', ')}.`;
    }
    const verb = question.match(/\b(update|delete|create)\b/i)?.[1]?.toLowerCase();
    if (verb) {
      const matches = approvalTools.filter((t) => t.startsWith(`${verb}_`));
      return matches.length > 0
        ? `Yes, via ${matches.join(', ')}. Every such change waits for your approval before it runs.`
        : `No connected source offers a ${verb} action.`;
    }
    if (/approval/i.test(question)) {
      return approvalTools.length > 0
        ? `These actions require your approval before they run: ${approvalTools.join(', ')}.`
        : 'No connected action requires approval; all connected actions are read only.';
    }
    return sourceNames.length > 0
      ? `Connected sources: ${sourceNames.join(', ')}.`
      : 'No business sources are connected yet.';
  }

  private answerFromTools(question: string, toolMessages: UnifiedLlmMessage[]): string {
    const parts: string[] = [];
    for (const msg of toolMessages) {
      const parsed = parseRows(unwrap(msg.content ?? ''));
      const source = msg.toolName ?? 'tool';
      if (parsed.error) {
        parts.push(`The ${source} call returned an error: ${parsed.error}`);
        continue;
      }
      parts.push(this.answerFromRows(question, source, parsed));
    }
    return parts.join('\n\n');
  }

  private answerFromRows(question: string, source: string, parsed: ParsedRows): string {
    const id = requestedId(question);
    const phrase = namedPhrase(question);
    let rows = parsed.rows;

    if (id) {
      rows = rows.filter((r) => Object.values(r).some((v) => v === id));
      if (rows.length === 0) return `No record found for ${id} in ${source}.`;
      // A project ID question should answer about the project row itself, not its children.
      const exact = rows.filter((r) => r.Project === id || r.ProjectElement === id || r.PurchaseOrder === id);
      if (exact.length > 0 && !/\bwbs\b|\belements?\b|purchase orders/i.test(question)) rows = exact;
      if (/\bwbs\b|\belements?\b/i.test(question) && !id.includes('.')) {
        const children = parsed.rows.filter((r) => typeof r.ProjectElement === 'string' && r.Project === id);
        if (children.length > 0) rows = children;
      }
    } else if (phrase && !/company code/i.test(question)) {
      const needle = phrase.toLowerCase();
      const matched = rows.filter((r) => Object.values(r).some((v) => typeof v === 'string' && v.toLowerCase().includes(needle)));
      if (matched.length === 0) return `No record found matching "${phrase}" in ${source}.`;
      rows = matched;
    }

    if (rows.length === 0) return `No matching records were returned by ${source}.`;

    if (/\b(how many|count|total|sum|most)\b/i.test(question)) {
      if (parsed.truncated) {
        return `${source} returned a partial list (${rows.length} of ${parsed.totalRows ?? 'more'} rows), so I cannot compute an exact figure from it.`;
      }
      if (/\b(total|sum)\b/i.test(question) && /cost|amount/i.test(question)) {
        const costs = rows.map((r) => Number(r.PlannedCost ?? r.NetAmount)).filter((n) => Number.isFinite(n));
        const currencies = Array.from(new Set(rows.map((r) => String(r.Currency ?? '')))).filter(Boolean);
        return `Total planned cost across ${costs.length} record(s) from ${source}: ${money(costs.reduce((a, b) => a + b, 0))} ${currencies.join('/')}.`;
      }
      if (/by (processing )?status/i.test(question) || /\bmost\b/i.test(question)) {
        const key = /company code/i.test(question) ? 'CompanyCode' : 'ProcessingStatusText';
        const groups = new Map<string, number>();
        for (const r of rows) groups.set(String(r[key] ?? 'unknown'), (groups.get(String(r[key] ?? 'unknown')) ?? 0) + 1);
        const sorted = [...groups.entries()].sort((a, b) => b[1] - a[1]);
        if (/\bmost\b/i.test(question)) {
          const [top, n] = sorted[0]!;
          return `${key} ${top} has the most records: ${n} (from ${rows.length} records in ${source}).`;
        }
        return `Counts by ${key} from ${source}:\n${sorted.map(([k, n]) => `- ${k}: ${n}`).join('\n')}`;
      }
      return `${source} returned ${rows.length} matching record(s).`;
    }

    const partial = parsed.truncated ? `\n\n(Partial list: ${rows.length} of ${parsed.totalRows ?? 'more'} rows shown.)` : '';
    return `From ${source}:\n\n${table(rows)}${partial}`;
  }
}
