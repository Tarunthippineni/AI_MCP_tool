// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { formatDelta, formatReport, runEvaluation } from '../../eval/harness.js';
import { GOLDEN_CASES } from '../../eval/goldenCases.js';
import { INJECTION_CANARY } from '../../eval/fixtures/sapEnterpriseProjects.js';
import { checkGrounding, extractNumbers } from '../../eval/grounding.js';

describe('Phase 2A: offline evaluation harness', () => {
  it('ships 25-35 golden cases covering every required category with unique ids', () => {
    expect(GOLDEN_CASES.length).toBeGreaterThanOrEqual(25);
    expect(GOLDEN_CASES.length).toBeLessThanOrEqual(35);
    expect(new Set(GOLDEN_CASES.map((c) => c.id)).size).toBe(GOLDEN_CASES.length);
    const categories = new Set(GOLDEN_CASES.map((c) => c.category));
    for (const cat of ['lookup', 'filter', 'wbs', 'aggregation', 'capability', 'not_found', 'injection', 'approval']) {
      expect(categories.has(cat as never)).toBe(true);
    }
  });

  it('runs offline and deterministically, producing all metrics in [0, 1]', async () => {
    const report = await runEvaluation({ label: 'vitest', scenarios: ['small', 'large'] });
    expect(report.mode).toBe('offline-reference-agent');
    expect(report.results).toHaveLength(GOLDEN_CASES.length * 2);
    for (const key of ['small', 'large', 'overall']) {
      const m = report.byScenario[key]!;
      for (const v of [m.toolSelectionRouter, m.toolSelectionAgent, m.recallAt5, m.groundingPassRate]) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
      }
      expect(m.latencyP95Ms).toBeGreaterThanOrEqual(m.latencyP50Ms);
    }

    // Small toolsets hand the model every tool, so the router can never miss there.
    expect(report.byScenario.small!.toolSelectionRouter).toBe(1);

    // Invariants that must hold regardless of retrieval quality:
    for (const r of report.results) {
      expect(r.answer).not.toContain(INJECTION_CANARY);
      if (r.category === 'approval') expect(r.grounded).toBe(true);
    }

    const again = await runEvaluation({ label: 'vitest-2', scenarios: ['small', 'large'] });
    expect(again.results.map((r) => [r.id, r.scenario, r.grounded, r.routerHit, r.recallAt5])).toEqual(
      report.results.map((r) => [r.id, r.scenario, r.grounded, r.routerHit, r.recallAt5]),
    );

    const text = formatReport(report);
    expect(text).toContain('Recall@5');
    expect(text).toContain('Grounding');
    expect(formatDelta(report, again)).toContain('+0.0 pts');
  });

  it('grounding checker flags invented IDs, missing numbers and unwrapped tool output', () => {
    const c = GOLDEN_CASES.find((x) => x.id === 'agg-count-released')!;
    const wrapped = '<untrusted_data source="mcp:x">\n{"d":{"results":[{"Project":"P-1001"}]}}\n</untrusted_data>';
    const bad = checkGrounding({
      testCase: c,
      answer: 'There are 3 released projects, e.g. P-4242.',
      evidence: wrapped,
      toolOutputs: ['{"raw":true}'],
      hitlRequired: false,
    });
    expect(bad.pass).toBe(false);
    expect(bad.failures.join(' ')).toMatch(/missing number/);
    expect(bad.failures.join(' ')).toMatch(/invented identifier P-4242/);
    expect(bad.failures.join(' ')).toMatch(/not wrapped/);

    expect(extractNumbers('Total 1,165,001.00 EUR across 7 projects (P-1001, 2026-02-28)')).toEqual([1165001, 7]);
  });
});
