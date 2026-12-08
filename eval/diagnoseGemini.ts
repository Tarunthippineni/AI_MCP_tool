/**
 * Quick health probe for your Gemini key: sends the same tiny "hi" to every model you list and
 * prints HTTP status + latency, so you can see which model is overloaded (503) or slow (504).
 *
 *   GEMINI_API_KEY=AQ.xxxx npm run diagnose:llm
 *   GEMINI_API_KEY=AQ.xxxx npm run diagnose:llm -- gemini-3.1-flash-lite gemini-2.5-flash
 *
 * Never prints the key. Makes 1 tiny request per model.
 */
import { ApiError, GoogleGenAI } from '@google/genai';

const key = process.env.GEMINI_API_KEY?.trim();
if (!key) {
  console.error('Set GEMINI_API_KEY first (e.g. GEMINI_API_KEY=AQ.xxxx npm run diagnose:llm).');
  process.exit(1);
}
const models = process.argv.slice(2).length > 0
  ? process.argv.slice(2)
  : ['gemini-3.1-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];

const ai = new GoogleGenAI({ apiKey: key });
console.log(`Probing ${models.length} model(s) with a 1-word prompt...\n`);

for (const model of models) {
  const t0 = Date.now();
  try {
    const res = await ai.models.generateContent({
      model,
      contents: [{ role: 'user', parts: [{ text: 'Reply with OK.' }] }],
      config: { maxOutputTokens: 64, httpOptions: { timeout: 30_000 } },
    });
    console.log(`OK    ${model.padEnd(28)} ${String(Date.now() - t0).padStart(6)} ms  -> "${(res.text ?? '').trim().slice(0, 40)}"`);
  } catch (err) {
    const status = err instanceof ApiError ? err.status : '---';
    const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 110);
    const verdict =
      status === 503 ? 'OVERLOADED (Google capacity - temporary)'
      : status === 504 ? 'DEADLINE (Google timeout)'
      : status === 429 ? 'QUOTA / RATE LIMIT'
      : status === 404 ? 'MODEL NOT AVAILABLE FOR THIS KEY'
      : status === 400 || status === 403 ? 'KEY / REQUEST PROBLEM'
      : 'ERROR';
    console.log(`FAIL  ${model.padEnd(28)} ${String(Date.now() - t0).padStart(6)} ms  HTTP ${status}  ${verdict}\n      ${msg}`);
  }
}
