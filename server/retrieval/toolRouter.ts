/**
 * Tool routing: decides which tool declarations are handed to the LLM for one chat turn.
 *
 * Rules (see Phase 1.1):
 *  - Trivial greeting / thanks with zero domain or app intent -> no tools (cheap, fast reply).
 *  - Small toolset (<= SMALL_TOOLSET_THRESHOLD enabled tools, core tools included) -> ALL tools,
 *    so the model is never blinded by a keyword miss.
 *  - Large toolset -> core tools (knowledge search / analytics / skill loader) are always kept,
 *    plus the top-K business tools ranked by weighted lexical matching (tool name, provider,
 *    description, parameter names) with enterprise synonym expansion and IDF weighting.
 *  - Never returns zero tools when business tools exist, unless the message is a trivial greeting.
 *
 * Pure and deterministic: no I/O, so it is unit-testable and reused by the HITL resume path.
 */

import {
  computeHashEmbedding,
  cosineSimilarity,
  type EmbeddingProvider,
} from './embeddings.js';

export type RoutableToolSource = 'mcp' | 'data-api' | 'mediator-rag' | 'skill' | 'analytics';

export interface RoutableTool {
  name: string;
  description: string;
  providerName: string;
  source: RoutableToolSource;
  accessMode: 'read-only' | 'write' | string;
  parameters?: Record<string, unknown>;
}

export interface RoutableSkill {
  name: string;
  description: string;
  triggers: string[];
}

export interface ToolRoutingInput {
  message: string;
  tools: RoutableTool[];
  /** Active skills; `load_skill` is only offered when at least one exists. */
  activeSkills: RoutableSkill[];
  /** True when any data source is connected or any synced record exists. */
  hasKnowledge: boolean;
  /** Skip greeting short-circuit (e.g. HITL resume, where the model must finish a tool flow). */
  forceTools?: boolean;
  /**
   * Registry names of tools that belong to a connected enterprise API gateway (servers exposing
   * search_apis + execute_api). When the message is an enterprise business-data question, ONLY these
   * tools (plus load_skill) are offered, so the model cannot wander into empty RAG/analytics.
   */
  gatewayToolNames?: string[];
  /**
   * False when no real synced records exist (MCP write-through caches excluded). Knowledge search
   * and analytics are then not offered at all, because they can only return empty results.
   * Undefined keeps the previous behaviour (driven by hasKnowledge).
   */
  hasSyncedRecords?: boolean;
  smallToolsetThreshold?: number;
  maxTools?: number;
}

export type ToolRoutingMode = 'greeting' | 'gateway' | 'all' | 'ranked' | 'fallback' | 'empty';

export interface ToolRoutingResult {
  mode: ToolRoutingMode;
  /** Selected tool names, in the order they should be declared. */
  selected: string[];
  /** Ranking scores for business tools (large-toolset mode only), for telemetry/debugging. */
  scores: Array<{ name: string; score: number }>;
}

export const SMALL_TOOLSET_THRESHOLD = 24;
export const DEFAULT_MAX_TOOLS = 20;

/** Core tools that are never ranked away when available. */
export const CORE_TOOL_NAMES = ['search_mediator_knowledge', 'analyze_records', 'load_skill'] as const;
const CORE_SET = new Set<string>(CORE_TOOL_NAMES);

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'these', 'those', 'are', 'was', 'were',
  'what', 'which', 'who', 'whom', 'how', 'can', 'could', 'would', 'should', 'please', 'show',
  'give', 'tell', 'about', 'into', 'all', 'any', 'some', 'have', 'has', 'had', 'you', 'your',
  'our', 'their', 'there', 'here', 'get', 'got', 'let', 'want', 'need', 'like', 'just', 'also',
  'its', 'out', 'per', 'via', 'use', 'using', 'tool', 'tools', 'api', 'apis', 'data', 'list',
  'find', 'fetch', 'retrieve', 'return', 'returns', 'me', 'my', 'is', 'of', 'to', 'in', 'on', 'a',
  'an', 'or', 'by', 'at', 'it', 'be', 'do', 'does', 'did', 'than', 'then', 'them', 'they',
]);

/**
 * Enterprise synonym groups. Every token in a group expands to the whole group, so
 * "supplier" finds a tool described as "vendor master", "PO" finds "purchase order", etc.
 */
const SYNONYM_GROUPS: string[][] = [
  ['project', 'projects', 'proj', 'enterpriseproject', 'wbs', 'psp', 'milestone'],
  ['wbs', 'wbselement', 'element', 'workbreakdown'],
  ['order', 'orders', 'salesorder', 'purchaseorder', 'po', 'so'],
  ['purchase', 'procurement', 'purchasing', 'po', 'buy'],
  ['sales', 'sell', 'selling', 'so', 'revenue'],
  ['material', 'materials', 'product', 'products', 'item', 'items', 'sku', 'article'],
  ['customer', 'customers', 'client', 'clients', 'businesspartner', 'partner', 'account', 'bp'],
  ['vendor', 'vendors', 'supplier', 'suppliers', 'businesspartner', 'partner', 'bp'],
  ['invoice', 'invoices', 'billing', 'bill', 'payable', 'receivable'],
  ['employee', 'employees', 'staff', 'worker', 'workforce', 'personnel', 'headcount'],
  ['cost', 'costs', 'budget', 'spend', 'expense', 'expenses', 'actuals'],
  ['delivery', 'deliveries', 'shipment', 'shipping', 'outbound', 'inbound'],
  ['stock', 'inventory', 'warehouse', 'plant', 'storage'],
  ['company', 'companycode', 'bukrs', 'entity'],
  ['status', 'state', 'phase', 'stage', 'released', 'closed', 'open'],
  ['ticket', 'tickets', 'incident', 'incidents', 'issue', 'issues', 'case', 'cases'],
  ['weather', 'temperature', 'sensor', 'sensors', 'reading', 'readings', 'forecast'],
  ['knowledge', 'synced', 'history', 'historical', 'cached', 'archive', 'search'],
  ['count', 'total', 'sum', 'average', 'avg', 'group', 'aggregate', 'breakdown'],
];

const WRITE_INTENT = /\b(create|add|insert|new|update|change|modify|edit|set|patch|delete|remove|cancel|close|release|approve|post|submit)\b/i;

const GREETING_PATTERN =
  /^(hi|hii+|hello|hey|heya|yo|hola|namaste|good\s+(morning|afternoon|evening|night)|thanks|thank\s+you|thx|ty|ok|okay|cool|great|nice|bye|goodbye|see\s+you|cheers|sup|what'?s\s+up|how\s+are\s+you(\s+doing)?)$/i;

const DOMAIN_TOKENS = new Set(
  SYNONYM_GROUPS.flat().concat([
    'sap', 'erp', 'crm', 'mcp', 'odata', 'rest', 'endpoint', 'source', 'sources', 'connection',
    'connections', 'connected', 'skill', 'skills', 'record', 'records', 'report', 'workspace',
  ]),
);

function stem(word: string): string {
  if (word.length > 5 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 5 && word.endsWith('ing')) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith('ed')) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('es') && /(ss|x|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

/** Splits camelCase / snake_case / kebab-case identifiers and free text into lowercase words. */
export function splitWords(text: string): string[] {
  return (text || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function tokenize(text: string): string[] {
  const out = new Set<string>();
  for (const w of splitWords(text)) {
    if (w.length < 2 || STOPWORDS.has(w)) continue;
    out.add(w);
    out.add(stem(w));
  }
  return Array.from(out);
}

const SYNONYM_INDEX: Map<string, Set<string>> = (() => {
  const idx = new Map<string, Set<string>>();
  for (const group of SYNONYM_GROUPS) {
    const stems = group.flatMap((g) => [g, stem(g)]);
    for (const term of stems) {
      const set = idx.get(term) ?? new Set<string>();
      for (const s of stems) set.add(s);
      idx.set(term, set);
    }
  }
  return idx;
})();

function expandQueryTokens(tokens: string[]): Map<string, number> {
  // token -> weight (1 for literal tokens, 0.35 for synonym expansions)
  const weights = new Map<string, number>();
  for (const t of tokens) weights.set(t, 1);
  for (const t of tokens) {
    for (const syn of SYNONYM_INDEX.get(t) ?? []) {
      if (!weights.has(syn)) weights.set(syn, 0.35);
    }
  }
  return weights;
}

export function isTrivialGreeting(message: string): boolean {
  const normalized = (message || '')
    .trim()
    .toLowerCase()
    .replace(/[!?.,;:~\s]+$/g, '')
    .replace(/^[\s!?.,]+/, '')
    .replace(/\s+/g, ' ');
  if (!normalized) return true;
  if (normalized.split(' ').length > 5) return false;
  const withoutTrailingName = normalized.replace(/\s+(there|team|all|everyone|claude|assistant|bot|ai)$/, '');
  if (!GREETING_PATTERN.test(withoutTrailingName)) return false;
  return !splitWords(normalized).some((w) => DOMAIN_TOKENS.has(w) || DOMAIN_TOKENS.has(stem(w)));
}

function collectParameterText(parameters: Record<string, unknown> | undefined): string {
  const props = (parameters?.properties ?? {}) as Record<string, { description?: unknown }>;
  return Object.entries(props)
    .map(([k, v]) => `${k} ${typeof v?.description === 'string' ? v.description : ''}`)
    .join(' ');
}

interface IndexedTool {
  tool: RoutableTool;
  fields: Array<{ tokens: Set<string>; weight: number }>;
}

function indexTool(tool: RoutableTool): IndexedTool {
  return {
    tool,
    fields: [
      { tokens: new Set(tokenize(tool.name)), weight: 3 },
      { tokens: new Set(tokenize(tool.providerName)), weight: 2 },
      { tokens: new Set(tokenize(tool.description)), weight: 1.5 },
      { tokens: new Set(tokenize(collectParameterText(tool.parameters))), weight: 1 },
    ],
  };
}

const SAP_PROJECT_ID_RE = /\bP-\d{3,}\b/i;
const SAP_WBS_ID_RE = /\bP-\d{3,}\.\d+\b/i;
const SAP_PO_ID_RE = /\b45\d{7,}\b/;

/** Scores business tools against the user message. Higher is more relevant; 0 = no match. */
export function scoreTools(message: string, tools: RoutableTool[]): Array<{ name: string; score: number }> {
  const baseTokens = tokenize(message);
  const queryWeights = expandQueryTokens(baseTokens);

  const hasWbsId = SAP_WBS_ID_RE.test(message);
  const hasProjectId = SAP_PROJECT_ID_RE.test(message);
  const hasPoId = SAP_PO_ID_RE.test(message);
  const wantsPo = /\bpurchase\s*orders?\b|\bsuppliers?\b/i.test(message) || hasPoId;

  if (hasWbsId) {
    for (const t of ['wbs', 'element', 'elements', 'wbselement', 'project', 'projects']) {
      queryWeights.set(t, Math.max(queryWeights.get(t) ?? 0, 1.35));
    }
  } else if (hasProjectId && !wantsPo) {
    for (const t of ['project', 'projects', 'enterpriseproject']) {
      queryWeights.set(t, Math.max(queryWeights.get(t) ?? 0, 1.25));
    }
  }
  if (wantsPo) {
    for (const t of ['purchase', 'order', 'purchaseorder']) {
      queryWeights.set(t, Math.max(queryWeights.get(t) ?? 0, 1.35));
    }
  }

  if (queryWeights.size === 0 || tools.length === 0) {
    return tools.map((t) => ({ name: t.name, score: 0 }));
  }
  const indexed = tools.map(indexTool);
  const messageVec = computeHashEmbedding(message);

  // Inverse document frequency across tools: tokens shared by every tool (e.g. "api") count less.
  const df = new Map<string, number>();
  for (const it of indexed) {
    const all = new Set<string>();
    for (const f of it.fields) for (const t of f.tokens) all.add(t);
    for (const t of all) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const n = indexed.length;
  const idf = (t: string) => Math.log(1 + n / (df.get(t) ?? n));

  const wantsWrite = WRITE_INTENT.test(message);
  return indexed.map((it) => {
    let score = 0;
    for (const [qt, qw] of queryWeights) {
      let best = 0;
      for (const f of it.fields) if (f.tokens.has(qt)) best = Math.max(best, f.weight);
      if (best > 0) score += best * qw * idf(qt);
    }

    // Sharpen exact structural identifier matching for Enterprise Project / WBS / PO IDs
    const haystack = `${it.tool.name} ${it.tool.description}`.toLowerCase();
    if (wantsPo && /purchase.?order/i.test(haystack)) {
      score += 7.0;
    } else if (hasWbsId) {
      if (/\bwbs\b|\belement\b|list_project_elements/i.test(haystack)) score += 6.5;
      else if (/\bget_project\b|\bread_entities\b|\blist_projects\b/i.test(it.tool.name)) score += 3.5;
    } else if (hasProjectId && !wantsPo) {
      if (/\b(get_project|list_projects|read_entities|list_project_elements)\b/i.test(it.tool.name)) {
        score += 5.5;
      } else if (/\bproject\b/i.test(it.tool.name)) {
        score += 3.0;
      }
    }

    if (score > 0) {
      const toolVec = computeHashEmbedding(`${it.tool.name} ${it.tool.providerName} ${it.tool.description}`);
      score += cosineSimilarity(messageVec, toolVec) * 1.25;

      const isWrite = it.tool.accessMode === 'write';
      if (wantsWrite && isWrite) score *= 1.25;
      if (!wantsWrite && isWrite) score *= 0.85;
    }
    return { name: it.tool.name, score: Math.round(score * 1000) / 1000 };
  });
}

/**
 * Optional dense EmbeddingProvider scorer for semantic / multilingual tool routing on the server.
 */
export async function rankToolsWithEmbeddingProvider(
  provider: EmbeddingProvider,
  message: string,
  tools: RoutableTool[],
): Promise<Array<{ name: string; score: number }>> {
  const lexical = scoreTools(message, tools);
  if (tools.length === 0) return lexical;
  try {
    const toolTexts = tools.map((t) => `${t.name.replace(/_/g, ' ')}: ${t.providerName} — ${t.description}`);
    const [msgVec, ...toolVecs] = await provider.embed([message, ...toolTexts]);
    if (!msgVec) return lexical;
    const lexByName = new Map(lexical.map((l) => [l.name, l.score]));
    return tools.map((t, idx) => {
      const sem = toolVecs[idx] ? cosineSimilarity(msgVec, toolVecs[idx]!) : 0;
      const base = lexByName.get(t.name) ?? 0;
      return {
        name: t.name,
        score: Math.round((base + sem * 4.0) * 1000) / 1000,
      };
    });
  } catch {
    return lexical;
  }
}

/** Business objects the enterprise API gateway serves; used to route a question to the gateway tools. */
const SAP_DATA_PATTERN = new RegExp(
  [
    '\\bsales\\s*orders?\\b', '\\bpurchase\\s*orders?\\b', '\\bpos?\\b', '\\borders?\\b',
    '\\bbilling\\b', '\\binvoices?\\b', '\\bbills?\\b', '\\bproducts?\\b', '\\bmaterials?\\b',
    '\\bbusiness\\s*partners?\\b', '\\bsuppliers?\\b', '\\bvendors?\\b', '\\bcustomers?\\b',
    '\\bsold[-\\s]?to\\b', '\\bnet\\s*amount\\b', '\\brevenue\\b', '\\bsap\\b', '\\bs/?4\\s*hana\\b', '\\bodata\\b',
    '\\b45\\d{6,}\\b',
  ].join('|'),
  'i',
);

/** True when the message asks about enterprise business data that a connected gateway can answer live. */
export function isSapDataQuestion(message: string): boolean {
  return SAP_DATA_PATTERN.test(message || '');
}

export function selectToolsForTurn(input: ToolRoutingInput): ToolRoutingResult {
  const threshold = input.smallToolsetThreshold ?? SMALL_TOOLSET_THRESHOLD;
  const maxTools = Math.max(1, input.maxTools ?? DEFAULT_MAX_TOOLS);

  const available = input.tools.filter((t) => {
    if (t.name === 'load_skill') return input.activeSkills.length > 0;
    if (t.name === 'search_mediator_knowledge' || t.name === 'analyze_records') {
      return input.hasKnowledge && input.hasSyncedRecords !== false;
    }
    return true;
  });
  const core = available.filter((t) => CORE_SET.has(t.name));
  const business = available.filter((t) => !CORE_SET.has(t.name));

  if (available.length === 0) return { mode: 'empty', selected: [], scores: [] };

  if (!input.forceTools && isTrivialGreeting(input.message)) {
    return { mode: 'greeting', selected: [], scores: [] };
  }

  // Enterprise business-data question + a connected gateway: offer only the gateway tools (and the
  // skill loader, so e.g. a charts skill can still be used). Live data beats synced copies.
  const gatewayNames = new Set(input.gatewayToolNames ?? []);
  if (gatewayNames.size > 0 && isSapDataQuestion(input.message)) {
    const gatewayTools = available.filter((t) => gatewayNames.has(t.name)).map((t) => t.name);
    if (gatewayTools.length > 0) {
      const skillLoader = available.some((t) => t.name === 'load_skill') ? ['load_skill'] : [];
      return { mode: 'gateway', selected: [...gatewayTools, ...skillLoader], scores: [] };
    }
  }

  if (available.length <= threshold) {
    return { mode: 'all', selected: available.map((t) => t.name), scores: [] };
  }

  const coreOrdered = CORE_TOOL_NAMES.filter((n) => core.some((t) => t.name === n));
  const businessBudget = Math.max(1, maxTools - coreOrdered.length);
  const scores = scoreTools(input.message, business);
  const ranked = scores
    .map((s, idx) => ({ ...s, idx }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx);

  if (ranked.length > 0) {
    return {
      mode: 'ranked',
      selected: [...coreOrdered, ...ranked.slice(0, businessBudget).map((r) => r.name)],
      scores,
    };
  }

  // Nothing matched lexically: never blind the model. Offer a deterministic, source-balanced
  // slice of business tools (read-only first) alongside the core tools.
  const fallback = [...business]
    .map((t, idx) => ({ t, idx }))
    .sort((a, b) => {
      const aw = a.t.accessMode === 'write' ? 1 : 0;
      const bw = b.t.accessMode === 'write' ? 1 : 0;
      return aw - bw || a.idx - b.idx;
    })
    .slice(0, businessBudget)
    .map((x) => x.t.name);
  return { mode: 'fallback', selected: [...coreOrdered, ...fallback], scores };
}
