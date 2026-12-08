/**
 * CLI: `pnpm eval [--label baseline|after|<name>] [--scenario small|large] [--compare <file>] [--strict]`
 *
 * Offline + deterministic by default (no API key, no network). For a live model run set:
 *   EVAL_PROVIDER=google|openai|anthropic|groq|mistral|openrouter|ollama|custom
 *   EVAL_API_KEY=...   EVAL_MODEL=...   [EVAL_BASE_URL=...]
 *
 * Writes eval/results/<label>.json and eval/results/latest.json. When a baseline.json exists and
 * the label is not "baseline", the before/after delta is printed automatically.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AiProviderType } from '../server/securityVault.js';
import { EVAL_TARGETS, formatDelta, formatReport, runEvaluation, type EvalReport, type EvalScenario } from './harness.js';

const PROVIDERS: AiProviderType[] = ['openai', 'anthropic', 'google', 'groq', 'mistral', 'openrouter', 'ollama', 'custom'];

function argValue(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0) return process.argv[idx + 1];
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.slice(name.length + 3) : undefined;
}

function liveConfig() {
  const provider = process.env.EVAL_PROVIDER?.trim() as AiProviderType | undefined;
  const apiKey = process.env.EVAL_API_KEY?.trim();
  if (!provider && !apiKey) return undefined;
  if (!provider || !PROVIDERS.includes(provider)) {
    throw new Error(`EVAL_PROVIDER must be one of: ${PROVIDERS.join(', ')}.`);
  }
  const model = process.env.EVAL_MODEL?.trim();
  if (!model) throw new Error('EVAL_MODEL is required for a live evaluation run.');
  if (!apiKey && provider !== 'ollama') throw new Error('EVAL_API_KEY is required for a live evaluation run.');
  return { provider, apiKey: apiKey ?? '', model, baseUrl: process.env.EVAL_BASE_URL?.trim() || undefined };
}

async function main(): Promise<void> {
  const label = (argValue('label') ?? 'run').replace(/[^A-Za-z0-9_.-]/g, '_');
  const scenarioArg = argValue('scenario');
  const scenarios: EvalScenario[] | undefined =
    scenarioArg === 'small' || scenarioArg === 'large' ? [scenarioArg] : undefined;
  const live = liveConfig();

  const report = await runEvaluation({ label, scenarios, live });

  const resultsDir = join(dirname(fileURLToPath(import.meta.url)), 'results');
  mkdirSync(resultsDir, { recursive: true });
  const json = JSON.stringify(report, null, 2);
  writeFileSync(join(resultsDir, `${label}.json`), json);
  writeFileSync(join(resultsDir, 'latest.json'), json);

  console.log(formatReport(report));
  console.log(`\nJSON report: ${join('eval', 'results', `${label}.json`)}`);

  const compareArg = argValue('compare');
  const baselinePath = compareArg ? resolve(compareArg) : join(resultsDir, 'baseline.json');
  if (label !== 'baseline' && existsSync(baselinePath)) {
    const before = JSON.parse(readFileSync(baselinePath, 'utf8')) as EvalReport;
    console.log(`\n${formatDelta(before, report)}`);
  }

  if (process.argv.includes('--strict')) {
    const o = report.byScenario.overall;
    const toolSel = live ? o?.toolSelectionAgent : o?.toolSelectionRouter;
    const ok =
      o !== undefined &&
      (toolSel ?? 0) >= EVAL_TARGETS.toolSelection &&
      o.recallAt5 >= EVAL_TARGETS.recallAt5 &&
      o.groundingPassRate >= EVAL_TARGETS.grounding;
    if (!ok) {
      console.error('\nStrict mode: one or more metrics are below target.');
      process.exitCode = 1;
    }
  }
}

main().catch((err: unknown) => {
  console.error(`Evaluation failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
