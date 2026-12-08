// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  buildGatewayCatalogBlock,
  buildSapGatewayRules,
  isGatewayToolSet,
} from '../../server/prompts/gatewayPrompt.js';
import { isSapDataQuestion, selectToolsForTurn, type RoutableTool } from '../../server/retrieval/toolRouter.js';
import {
  AnswerCache,
  canonicalToolArgs,
  isCacheableQuestion,
  normalizeQuestion,
  questionAnchors,
} from '../../server/answerCache.js';
import { filterDurableFacts, isVolatileFact } from '../../server/memoryWorker.js';
import { parseAndValidateSkillMd } from '../../server/skillsManager.js';
import { CHARTS_SKILL_MD, CHARTS_SKILL_NAME } from '../../server/builtInSkills.js';
import { parseChartSpec } from '../components/ChartBlock.js';

const catalog = [
  { api_id: 'list_sales_orders', domain: 'sales', access: 'read', odataVersion: 'OData V2', summary: 'List sales orders', params: ['$top', '$filter'] },
  { api_id: 'create_purchase_order', domain: 'procurement', access: 'read/write', odataVersion: 'OData V4', summary: 'Create a PO' },
];

describe('Step 1 + 2: gateway catalog and SAP rules', () => {
  it('detects a gateway and builds the prefetched catalog block', () => {
    expect(isGatewayToolSet(['list_domains', 'search_apis', 'describe_api', 'execute_api'])).toBe(true);
    expect(isGatewayToolSet(['list_projects'])).toBe(false);
    const block = buildGatewayCatalogBlock([{ id: 'g', name: 'SAP gateway', toolNames: [], catalogApis: catalog }]);
    expect(block).toContain('PREFETCHED API CATALOG');
    expect(block).toContain('`list_sales_orders` [sales, read, OData V2]');
    expect(block).toContain('params: $top, $filter');
    expect(buildGatewayCatalogBlock([{ id: 'g', name: 'x', toolNames: [], catalogApis: [] }])).toBe('');
  });

  it('adds SAP rules with aggregate guidance only when aggregate_api exists', () => {
    const withAgg = buildSapGatewayRules({ hasCatalog: true, hasAggregate: true });
    expect(withAgg).toContain('DIRECTLY on your first step');
    expect(withAgg).toContain("datetime'2026-11-01T00:00:00'");
    expect(withAgg).toContain('CreationDate desc,SalesOrder desc');
    expect(withAgg).toContain('aggregate_api(api_id="list_sales_orders", metric="count"');
    const noAgg = buildSapGatewayRules({ hasCatalog: false, hasAggregate: false });
    expect(noAgg).toContain('search_apis');
    expect(noAgg).not.toContain('aggregate_api(');
  });
});

describe('Step 3: tool routing', () => {
  const tool = (name: string, source: RoutableTool['source'] = 'mcp'): RoutableTool => ({
    name,
    description: name,
    providerName: 'p',
    source,
    accessMode: 'read-only',
  });
  const tools = [
    tool('list_domains'), tool('search_apis'), tool('describe_api'), tool('execute_api'), tool('aggregate_api'),
    tool('search_mediator_knowledge', 'mediator-rag'), tool('analyze_records', 'analytics'), tool('load_skill', 'skill'),
    tool('query_a_salesorder', 'data-api'),
  ];
  const gatewayToolNames = ['list_domains', 'search_apis', 'describe_api', 'execute_api', 'aggregate_api'];

  it('recognises SAP data questions', () => {
    expect(isSapDataQuestion('Show the 5 latest sales orders')).toBe(true);
    expect(isSapDataQuestion('how many purchase orders this month?')).toBe(true);
    expect(isSapDataQuestion('so what can you do?')).toBe(false);
    expect(isSapDataQuestion('summarize workspace capabilities')).toBe(false);
  });

  it('offers only gateway tools (+ skill loader) for SAP questions', () => {
    const out = selectToolsForTurn({
      message: 'Show the 5 latest sales orders',
      tools,
      activeSkills: [{ name: 'charts-and-analytics', description: 'charts', triggers: [] }],
      hasKnowledge: true,
      gatewayToolNames,
      hasSyncedRecords: false,
    });
    expect(out.mode).toBe('gateway');
    expect(out.selected).toEqual([...gatewayToolNames, 'load_skill']);
  });

  it('drops knowledge search and analytics when nothing is synced', () => {
    const out = selectToolsForTurn({
      message: 'what sources are connected',
      tools,
      activeSkills: [],
      hasKnowledge: true,
      gatewayToolNames,
      hasSyncedRecords: false,
    });
    expect(out.selected).not.toContain('search_mediator_knowledge');
    expect(out.selected).not.toContain('analyze_records');
  });
});

describe('Memory: preferences and context only', () => {
  it('rejects live data and errors, keeps preferences', () => {
    expect(isVolatileFact('There are currently 0 sales orders available in the system.')).toBe(true);
    expect(isVolatileFact('The SAP A_SalesOrder (Query) API is inaccessible due to a missing service URL')).toBe(true);
    expect(isVolatileFact('The workspace currently contains zero synced records.')).toBe(true);
    expect(isVolatileFact('User prefers answers as tables with a short summary.')).toBe(false);
    expect(isVolatileFact('User works in procurement for company code 1010.')).toBe(false);
    const kept = filterDurableFacts([
      { category: 'preference', fact_text: 'User prefers charts for trends.', confidence: 0.9 },
      { category: 'unresolved_error', fact_text: 'Gateway timed out.', confidence: 0.9 },
      { category: 'domain_fact', fact_text: 'There are 12 open purchase orders.', confidence: 0.9 },
    ]);
    expect(kept.map((k) => k.category)).toEqual(['preference']);
  });
});

describe('Answer cache', () => {
  it('only caches standalone read questions', () => {
    expect(isCacheableQuestion('Show the 5 latest sales orders')).toBe(true);
    expect(isCacheableQuestion('create a purchase order for supplier 1000')).toBe(false);
    expect(isCacheableQuestion('show more of those')).toBe(false);
    expect(isCacheableQuestion('refresh the sales orders list')).toBe(false);
    expect(normalizeQuestion('  Show  Sales Orders?? ')).toBe('show sales orders');
    expect(questionAnchors('top 5 customers in 2026')).toBe('2026|5');
    expect(canonicalToolArgs({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  it('matches exact questions, and semantic ones only with the same numbers', () => {
    process.env.ANSWER_CACHE = 'true';
    const cache = new AnswerCache();
    const scope = AnswerCache.scope('t1', 'u1');
    const payload = { text: 'Top 5 customers ...', model: 'm', providerLabel: 'Google AI', toolNames: ['aggregate_api'] };
    cache.store(scope, 'Top 5 customers by net amount', [1, 0, 0], 'emb', payload);
    expect(cache.lookup(scope, 'top 5 customers by net amount?', null, null)?.similarity).toBe(1);
    expect(cache.lookup(scope, 'Best 5 customers by net amount', [0.99, 0.05, 0], 'other-model')).toBeNull();
    expect(cache.lookup(scope, 'Best 5 customers by net amount', [0.99, 0.05, 0], 'emb')).not.toBeNull();
    expect(cache.lookup(scope, 'Top 10 customers by net amount', [0.99, 0.05, 0], 'emb')).toBeNull();
    expect(cache.lookup(AnswerCache.scope('t1', 'other-user'), 'Top 5 customers by net amount', null, null)).toBeNull();
    cache.invalidateTenant('t1');
    expect(cache.lookup(scope, 'Top 5 customers by net amount', null, null)).toBeNull();
    delete process.env.ANSWER_CACHE;
  });
});

describe('Charts', () => {
  it('ships a valid built-in SKILL.md', () => {
    const parsed = parseAndValidateSkillMd(CHARTS_SKILL_MD);
    expect(parsed.name).toBe(CHARTS_SKILL_NAME);
    expect(parsed.allowedTools).toContain('aggregate_api');
    expect(parsed.markdownBody).toContain('```chart');
  });

  it('parses valid chart blocks and rejects broken ones', () => {
    const ok = parseChartSpec('{"type":"bar","title":"T","x":["A","B"],"series":[{"name":"N","values":[1,"2,000"]}]}');
    expect(ok.spec?.series[0]!.values).toEqual([1, 2000]);
    expect(parseChartSpec('{"type":"bar","x":["A"').error).toBe('incomplete');
    expect(parseChartSpec('{"type":"bar","x":["A","B"],"series":[{"name":"N","values":[1]}]}').spec).toBeNull();
    expect(parseChartSpec('{"type":"pie","x":["A","B"],"series":[{"name":"N","values":[1,-2]}]}').spec).toBeNull();
    expect(parseChartSpec('{"type":"radar","x":["A"],"series":[{"name":"N","values":[1]}]}').spec).toBeNull();
  });
});
