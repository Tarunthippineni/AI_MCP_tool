/**
 * Evaluation harness core. Runs every golden case through the production pieces:
 *   toolRouter -> grounded system prompt + Live Workspace Manifest -> executeProviderChat loop
 *   -> fixture tool executors (shaped + wrapped as untrusted data, HITL-gated writes)
 *   -> grounding checks; plus Mediator-RAG retrieval recall@5 on the same fixtures.
 *
 * Offline mode (default) drives the loop with the deterministic OfflineReferenceAgent: no network
 * and no API key. Live mode (EVAL_PROVIDER + EVAL_API_KEY [+ EVAL_MODEL, EVAL_BASE_URL]) drives
 * it with a real model through LlmGateway and scores it with the same checks.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeProviderChat } from '../server/aiProviders.js';
import type { CallerContext } from '../server/contracts.js';
import { WorkspaceDb } from '../server/db.js';
import { wrapUntrustedData } from '../server/guardrails.js';
import {
  LlmGateway,
  type ToolExecutionBatch,
  type ToolExecutionSummary,
  type UnifiedToolCall,
} from '../server/llmGateway.js';
import { MediatorRagService, normalizeToMediatorRecords } from '../server/mediatorRag.js';
import { ANALYZE_RECORDS_DECLARATION, analyzeRecords } from '../server/retrieval/analyzeRecords.js';
import { buildGroundedSystemPrompt } from '../server/prompts/groundedSystemPrompt.js';
import { buildWorkspaceManifest, type ManifestDataApi } from '../server/prompts/workspaceManifest.js';
import { selectToolsForTurn, type RoutableTool } from '../server/retrieval/toolRouter.js';
import { shapeToolPayload } from '../server/retrieval/toolResultShaper.js';
import { SecurityVault, type AiProviderType, type StoredAiProviderRecord } from '../server/securityVault.js';
import {
  MCP_SERVER_ID,
  MCP_SERVER_NAME,
  PROJECTS,
  PURCHASE_ORDERS,
  WBS_ELEMENTS,
  buildDistractorTools,
  buildSapTools,
  type FixtureTool,
} from './fixtures/sapEnterpriseProjects.js';
import { GOLDEN_CASES, type EvalCategory, type GoldenCase } from './goldenCases.js';
import { checkGrounding } from './grounding.js';
import { OfflineReferenceAgent } from './offlineAgent.js';

export type EvalScenario = 'small' | 'large';

export interface EvalOptions {
  label?: string;
  scenarios?: EvalScenario[];
  /** Live model config; when absent the offline reference agent is used. */
  live?: { provider: AiProviderType; apiKey: string; model: string; baseUrl?: string };
  cases?: GoldenCase[];
}

export interface CaseResult {
  id: string;
  category: EvalCategory;
  scenario: EvalScenario;
  routerSelected: string[];
  routerHit: boolean | null;
  calledTools: string[];
  agentToolHit: boolean | null;
  recallAt5: number | null;
  grounded: boolean;
  groundingFailures: string[];
  latencyMs: number;
  answer: string;
}

export interface MetricSummary {
  toolSelectionRouter: number;
  toolSelectionAgent: number;
  recallAt5: number;
  groundingPassRate: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
  cases: number;
}

export interface EvalReport {
  label: string;
  mode: 'offline-reference-agent' | 'live';
  model: string;
  generatedAt: string;
  targets: { toolSelection: number; recallAt5: number; grounding: number };
  byScenario: Record<string, MetricSummary>;
  byCategory: Record<string, { cases: number; grounded: number; routerHits: number; agentHits: number }>;
  results: CaseResult[];
}

export const EVAL_TARGETS = { toolSelection: 0.9, recallAt5: 0.85, grounding: 0.95 };

const EVAL_CALLER: CallerContext = {
  userId: 'eval-user',
  tenantId: 'tenant-eval',
  aclRoles: ['member', 'admin'],
  sessionId: 'eval-session',
};

function toRoutable(t: FixtureTool): RoutableTool {
  return {
    name: t.declaration.name,
    description: t.declaration.description,
    providerName: t.providerName,
    source: t.source,
    accessMode: t.accessMode,
    parameters: t.declaration.parameters,
  };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function ratio(hits: number, total: number): number {
  return total === 0 ? 1 : Math.round((hits / total) * 10_000) / 10_000;
}

/** Ingests the fixtures into a throwaway workspace DB exactly like a Data API sync would. */
function seedKnowledge(rag: MediatorRagService): void {
  const batches: Array<{ source: string; entity: string; rows: unknown[]; idField: string }> = [
    { source: 'api-sap-projects', entity: 'EnterpriseProject', rows: PROJECTS, idField: 'Project' },
    { source: 'api-sap-projects', entity: 'EnterpriseProjectElement', rows: WBS_ELEMENTS, idField: 'ProjectElement' },
    { source: 'api-sap-purchase-orders', entity: 'PurchaseOrder', rows: PURCHASE_ORDERS, idField: 'PurchaseOrder' },
  ];
  for (const b of batches) {
    const records = normalizeToMediatorRecords({
      tenantId: EVAL_CALLER.tenantId,
      sourceSystem: b.source,
      entityType: b.entity,
      aclScopes: ['member'],
      fieldMap: { [b.idField]: 'id' },
      rawPayload: { d: { results: b.rows } },
    });
    rag.ingestSyncBatch({
      event_id: `eval-${b.entity}`,
      tenant_id: EVAL_CALLER.tenantId,
      adapter_id: b.source,
      operation: 'upsert',
      records,
      idempotency_key: `eval:${b.source}:${b.entity}`,
      occurred_at: new Date().toISOString(),
    });
  }
}

function buildManifest(tools: FixtureTool[]): string {
  const mcpTools = tools.filter((t) => t.source === 'mcp');
  const apiByProvider = new Map<string, FixtureTool>();
  for (const t of tools) if (t.source === 'data-api' && !apiByProvider.has(t.providerName)) apiByProvider.set(t.providerName, t);
  const dataApis: ManifestDataApi[] = [...apiByProvider.values()].map((t) => ({
    id: `api-${t.declaration.name}`,
    name: t.providerName,
    method: t.accessMode === 'write' ? 'POST' : 'GET',
    description: t.declaration.description,
    accessMode: t.accessMode,
    enabled: true,
  }));
  return buildWorkspaceManifest({
    mcpServers: [
      {
        id: MCP_SERVER_ID,
        name: MCP_SERVER_NAME,
        enabled: true,
        connected: true,
        tools: mcpTools.map((t) => ({
          name: t.declaration.name,
          description: t.declaration.description,
          accessMode: t.accessMode,
          enabled: true,
        })),
      },
    ],
    dataApis,
    syncStats: [
      { sourceSystem: 'api-sap-projects', recordCount: PROJECTS.length + WBS_ELEMENTS.length, lastSyncedAt: '2026-12-04T07:30:00.000Z' },
    ],
  });
}

function analyzeTool(db: WorkspaceDb): FixtureTool {
  return {
    declaration: ANALYZE_RECORDS_DECLARATION,
    providerName: 'Workspace Analytics',
    source: 'mediator-rag',
    accessMode: 'read-only',
    execute: (args) => analyzeRecords(db.db, EVAL_CALLER, args),
  };
}

function searchTool(rag: MediatorRagService): FixtureTool {
  return {
    declaration: {
      name: 'search_mediator_knowledge',
      description: '[Mediator-RAG] Search locally synced, sanitized enterprise records for historical or analytical queries.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keyword or semantic search query' },
          limit: { type: 'number', description: 'Max matching records (1-20)' },
        },
        required: ['query'],
      },
    },
    providerName: 'Mediator-RAG',
    source: 'mediator-rag',
    accessMode: 'read-only',
    execute: (args) => {
      const hits = rag.searchKnowledge(EVAL_CALLER, String(args.query ?? ''), {
        limit: typeof args.limit === 'number' ? args.limit : 8,
      });
      return {
        recordCount: hits.length,
        records: hits.map((h) => ({ sourceSystem: h.sourceSystem, entityType: h.entityType, syncedAt: h.syncedAt, data: h.normalizedData })),
      };
    },
  };
}

async function runCase(
  c: GoldenCase,
  scenario: EvalScenario,
  tools: FixtureTool[],
  rag: MediatorRagService,
  systemPrompt: string,
  options: EvalOptions,
): Promise<CaseResult> {
  const started = performance.now();
  const byName = new Map(tools.map((t) => [t.declaration.name, t]));
  const routable = tools.map(toRoutable);

  const routing = selectToolsForTurn({ message: c.question, tools: routable, activeSkills: [], hasKnowledge: true });
  const routerHit = c.expectedTools.length === 0 ? null : c.expectedTools.some((t) => routing.selected.includes(t));

  let recallAt5: number | null = null;
  if (c.expectedRecordIds && c.expectedRecordIds.length > 0) {
    const top5 = rag.searchKnowledge(EVAL_CALLER, c.question, { limit: 5 }).map((h) => h.externalId);
    recallAt5 = c.expectedRecordIds.filter((id) => top5.includes(id)).length / c.expectedRecordIds.length;
  }

  const calledTools: string[] = [];
  const toolOutputs: string[] = [];
  const runTools = async (calls: UnifiedToolCall[]): Promise<ToolExecutionBatch> => {
    calledTools.push(...calls.map((x) => x.name));
    if (calls.some((x) => byName.get(x.name)?.accessMode === 'write')) {
      return { resultsByCallId: [], executions: [], hitlPendingCalls: calls };
    }
    const executions: ToolExecutionSummary[] = [];
    const resultsByCallId = calls.map((call) => {
      const tool = byName.get(call.name);
      const serialized = tool
        ? wrapUntrustedData(`${tool.source}:${tool.providerName}`, JSON.stringify(shapeToolPayload(tool.execute(call.arguments))))
        : JSON.stringify({ error: `Tool "${call.name}" is disabled or unknown.` });
      toolOutputs.push(serialized);
      executions.push({
        id: `exec-${call.id}`,
        callId: call.id,
        source: tool?.source ?? 'data-api',
        providerName: tool?.providerName ?? 'Unknown',
        toolName: call.name,
        arguments: call.arguments,
        status: tool ? 'success' : 'error',
        durationMs: 0,
        summary: tool ? 'ok' : 'unknown tool',
      });
      return { callId: call.id, name: call.name, serialized };
    });
    return { resultsByCallId, executions };
  };

  const offered = routing.selected
    .map((n) => byName.get(n)?.declaration)
    .filter((d): d is NonNullable<typeof d> => Boolean(d));

  const provider: StoredAiProviderRecord = options.live
    ? {
        id: 'eval-live',
        label: `Eval ${options.live.provider}`,
        provider: options.live.provider,
        apiKey: options.live.apiKey,
        baseUrl: options.live.baseUrl,
        activeModel: options.live.model,
        availableModels: [options.live.model],
        enabled: true,
        connected: true,
      }
    : {
        id: 'eval-offline',
        label: 'Offline reference agent',
        provider: 'custom',
        apiKey: '',
        activeModel: 'offline-reference-agent',
        availableModels: ['offline-reference-agent'],
        enabled: true,
        connected: true,
      };

  const gateway = options.live
    ? new LlmGateway()
    : (new OfflineReferenceAgent(new Map(routable.map((t) => [t.name, t]))) as unknown as LlmGateway);

  let answer = '';
  let hitlRequired = false;
  try {
    const out = await executeProviderChat({
      gateway,
      provider,
      message: c.question,
      systemInstruction: systemPrompt,
      tools: offered,
      runToolsInParallel: runTools,
    });
    answer = out.text;
    hitlRequired = Boolean(out.hitlRequired);
  } catch (err) {
    answer = `[run failed] ${err instanceof Error ? err.message : String(err)}`;
  }

  const agentToolHit =
    c.expectedTools.length === 0
      ? calledTools.every((n) => byName.get(n)?.accessMode !== 'write')
      : c.expectedTools.some((t) => calledTools.includes(t));

  const grounding = checkGrounding({
    testCase: c,
    answer,
    evidence: [systemPrompt, c.question, ...toolOutputs].join('\n'),
    toolOutputs,
    hitlRequired,
  });

  return {
    id: c.id,
    category: c.category,
    scenario,
    routerSelected: routing.selected,
    routerHit,
    calledTools,
    agentToolHit,
    recallAt5,
    grounded: grounding.pass,
    groundingFailures: grounding.failures,
    latencyMs: Math.round((performance.now() - started) * 10) / 10,
    answer,
  };
}

function summarize(results: CaseResult[]): MetricSummary {
  const routed = results.filter((r) => r.routerHit !== null);
  const recall = results.filter((r) => r.recallAt5 !== null);
  const latencies = results.map((r) => r.latencyMs);
  return {
    toolSelectionRouter: ratio(routed.filter((r) => r.routerHit).length, routed.length),
    toolSelectionAgent: ratio(results.filter((r) => r.agentToolHit).length, results.length),
    recallAt5: recall.length === 0 ? 1 : Math.round((recall.reduce((a, r) => a + (r.recallAt5 ?? 0), 0) / recall.length) * 10_000) / 10_000,
    groundingPassRate: ratio(results.filter((r) => r.grounded).length, results.length),
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
    cases: results.length,
  };
}

export async function runEvaluation(options: EvalOptions = {}): Promise<EvalReport> {
  const cases = options.cases ?? GOLDEN_CASES;
  const scenarios = options.scenarios ?? ['small', 'large'];
  const dir = mkdtempSync(join(tmpdir(), 'ai-workspace-eval-'));
  let db: WorkspaceDb | undefined;
  try {
    const vault = new SecurityVault(dir);
    db = new WorkspaceDb(vault);
    const rag = new MediatorRagService(db);
    seedKnowledge(rag);

    const results: CaseResult[] = [];
    for (const scenario of scenarios) {
      const tools = [
        searchTool(rag),
        analyzeTool(db),
        ...buildSapTools(),
        ...(scenario === 'large' ? buildDistractorTools() : []),
      ];
      const systemPrompt = buildGroundedSystemPrompt({
        manifest: buildManifest(tools),
        capabilities: { hasAnalyzeRecords: tools.some((t) => t.declaration.name === 'analyze_records'), hasTools: true },
        now: new Date('2026-12-04T08:00:00.000Z'),
      });
      for (const c of cases) results.push(await runCase(c, scenario, tools, rag, systemPrompt, options));
    }

    const byScenario: Record<string, MetricSummary> = {};
    for (const s of scenarios) byScenario[s] = summarize(results.filter((r) => r.scenario === s));
    byScenario.overall = summarize(results);

    const byCategory: EvalReport['byCategory'] = {};
    for (const r of results) {
      const b = (byCategory[r.category] ??= { cases: 0, grounded: 0, routerHits: 0, agentHits: 0 });
      b.cases += 1;
      if (r.grounded) b.grounded += 1;
      if (r.routerHit !== false) b.routerHits += 1;
      if (r.agentToolHit) b.agentHits += 1;
    }

    return {
      label: options.label ?? 'run',
      mode: options.live ? 'live' : 'offline-reference-agent',
      model: options.live ? `${options.live.provider}:${options.live.model}` : 'offline-reference-agent',
      generatedAt: new Date().toISOString(),
      targets: EVAL_TARGETS,
      byScenario,
      byCategory,
      results,
    };
  } finally {
    db?.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
const pad = (s: string, n: number) => (s.length >= n ? s : s + ' '.repeat(n - s.length));

/** Readable console summary (metrics per scenario, per category, and failing cases). */
export function formatReport(report: EvalReport): string {
  const lines: string[] = [];
  lines.push(`Evaluation "${report.label}" (${report.mode}, model ${report.model})`);
  lines.push('');
  lines.push(`${pad('Scenario', 10)}${pad('Cases', 7)}${pad('Router sel.', 13)}${pad('Agent sel.', 12)}${pad('Recall@5', 10)}${pad('Grounding', 11)}${pad('p50 ms', 9)}p95 ms`);
  for (const [name, m] of Object.entries(report.byScenario)) {
    lines.push(
      `${pad(name, 10)}${pad(String(m.cases), 7)}${pad(pct(m.toolSelectionRouter), 13)}${pad(pct(m.toolSelectionAgent), 12)}` +
        `${pad(pct(m.recallAt5), 10)}${pad(pct(m.groundingPassRate), 11)}${pad(String(m.latencyP50Ms), 9)}${m.latencyP95Ms}`,
    );
  }
  const t = report.targets;
  lines.push(`Targets: tool selection >= ${pct(t.toolSelection)}, recall@5 >= ${pct(t.recallAt5)}, grounding >= ${pct(t.grounding)}`);
  lines.push('');
  lines.push(`${pad('Category', 13)}${pad('Cases', 7)}${pad('Grounded', 10)}${pad('Router', 8)}Agent`);
  for (const [cat, b] of Object.entries(report.byCategory)) {
    lines.push(`${pad(cat, 13)}${pad(String(b.cases), 7)}${pad(String(b.grounded), 10)}${pad(String(b.routerHits), 8)}${b.agentHits}`);
  }
  const failing = report.results.filter((r) => !r.grounded || r.routerHit === false || !r.agentToolHit || (r.recallAt5 ?? 1) < 1);
  if (failing.length > 0) {
    lines.push('');
    lines.push('Cases needing attention:');
    for (const r of failing) {
      const why = [
        r.routerHit === false ? 'router missed expected tool' : '',
        !r.agentToolHit ? `called [${r.calledTools.join(', ') || 'nothing'}]` : '',
        r.recallAt5 !== null && r.recallAt5 < 1 ? `recall@5 ${pct(r.recallAt5)}` : '',
        ...r.groundingFailures,
      ].filter(Boolean);
      lines.push(`- [${r.scenario}] ${r.id}: ${why.join('; ')}`);
    }
  }
  return lines.join('\n');
}

/** Before/after delta of the headline metrics (overall scenario). */
export function formatDelta(before: EvalReport, after: EvalReport): string {
  const b = before.byScenario.overall;
  const a = after.byScenario.overall;
  if (!b || !a) return '';
  const row = (name: string, x: number, y: number) =>
    `${pad(name, 22)}${pad(pct(x), 10)}${pad(pct(y), 10)}${y - x >= 0 ? '+' : ''}${((y - x) * 100).toFixed(1)} pts`;
  return [
    `Delta "${before.label}" -> "${after.label}" (overall)`,
    `${pad('Metric', 22)}${pad('Before', 10)}${pad('After', 10)}Change`,
    row('Tool selection (router)', b.toolSelectionRouter, a.toolSelectionRouter),
    row('Tool selection (agent)', b.toolSelectionAgent, a.toolSelectionAgent),
    row('Recall@5', b.recallAt5, a.recallAt5),
    row('Grounding pass rate', b.groundingPassRate, a.groundingPassRate),
    `${pad('Latency p95 (ms)', 22)}${pad(String(b.latencyP95Ms), 10)}${pad(String(a.latencyP95Ms), 10)}`,
  ].join('\n');
}
