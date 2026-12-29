#!/usr/bin/env node
// demo: fake provider rate-limits, kernel falls back, fixes planted defect.
// live: real acceptance against examples/synthetic. Pool = whichever of
// GEMINI_API_KEY / GROQ_API_KEY / NVIDIA_API_KEY exist in the environment;
// no default model, kernel selection decides per step. Keys are never
// printed or logged. $0 free tiers only.
import { cpSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Kernel, EventLog } from './kernel.js';
import { Tools } from './tools.js';
import { FakeProvider, livePoolProbed, GROQ_GPT_OSS_120B, GEMINI_FLASH_LITE } from './providers.js';
import { runTask } from './agent.js';
import { integrateCandidate, DEFAULT_REGISTRY_PATH } from './discovery.js';
import { runAcademy } from './academy.js';

const GOAL = 'Fix POST /tasks validation in src/tasks.js so empty and whitespace-only titles are rejected with status 400; existing tests must pass.';
const here = dirname(fileURLToPath(import.meta.url));
const mode = process.argv[2] ?? 'demo';

function freshWork(label) {
  const work = mkdtempSync(join(tmpdir(), `autodev-${label}-`));
  cpSync(join(here, '../examples/synthetic'), work, { recursive: true });
  return work;
}
function report(ok, ledger, passMsg) {
  for (const e of ledger) console.log(`${e.seq}. ${e.type}`, JSON.stringify(e.payload));
  console.log(ok ? `\n${passMsg}` : '\nFAIL: see ledger above; state preserved at last checkpoint.');
  process.exit(ok ? 0 : 1);
}

if (mode === 'demo') {
  const work = freshWork('demo');
  const fix = { tool: 'apply_patch', args: {
    path: 'src/tasks.js',
    find: "  if (typeof input?.title !== 'string') return { status: 400, error: 'title required' };",
    replace: "  if (typeof input?.title !== 'string' || input.title.trim() === '') return { status: 400, error: 'title required' };",
  } };
  const groq = new FakeProvider(GROQ_GPT_OSS_120B, [{ rateLimit: true, retryAfterMs: 60_000 }]);
  const lite = new FakeProvider(GEMINI_FLASH_LITE, [{ action: fix }, { action: { tool: 'done' } }]);
  const kernel = new Kernel({ log: new EventLog(join(work, 'ledger.db')), providers: [groq.descriptor, lite.descriptor] });
  const { ok, ledger } = await runTask(kernel, new Tools(work), [groq, lite], { goal: GOAL, onEvent: (t) => console.log(`› ${t}`) });
  report(ok, ledger, 'DEMO PASS: fallback + checkpoint restart + planted defect fixed + tests green.');
} else if (mode === 'live') {
  const adapters = await livePoolProbed(); // + local Ollama when reachable (no key, libre)
  if (!adapters.length) {
    console.error('live mode needs a provider: a free-tier key, or local Ollama running (no key):');
    console.error('  Ollama        local libre route, http://localhost:11434 (OLLAMA_MODEL to pick)');
    console.error('  GEMINI_API_KEY  Google Gemini free tier (Flash-Lite + Flash)');
    console.error('  GROQ_API_KEY    Groq free tier (GPT-OSS 120B)');
    console.error('  NVIDIA_API_KEY  NVIDIA Nemotron Lightning (execution layer, trial terms)');
    console.error('Example: GEMINI_API_KEY=... npm run live');
    process.exit(2);
  }
  const work = freshWork('live');
  console.log(`Live acceptance: synthetic target copied to ${work}`);
  console.log(`Pool: ${adapters.map(a => `${a.descriptor.id} (${a.model})`).join(', ')} — no default; kernel selects per step.`);
  const kernel = new Kernel({ log: new EventLog(join(work, 'ledger.db')), providers: adapters.map(a => a.descriptor) });
  try {
    const { ok, ledger } = await runTask(kernel, new Tools(work), adapters, { goal: GOAL, maxSteps: 12, onEvent: (t) => console.log(`› ${t}`) });
    console.log(`Ledger DB: ${join(work, 'ledger.db')}`);
    report(ok, ledger, 'LIVE PASS: real provider fixed the planted defect; tests green; ledger above is the evidence.');
  } catch (err) {
    console.error(`LIVE STOPPED: ${err.code ?? 'error'}: ${err.message}`);
    console.error(`State preserved. Ledger DB: ${join(work, 'ledger.db')}`);
    process.exit(1);
  }
} else if (mode === 'academy') {
  // Run one resumable Academy module: academy run|status|approve.
  process.exit(await runAcademy(process.argv.slice(3)));
} else if (mode === 'discover') {
  // node src/cli.js discover <candidates.json> [--registry <path>]
  // Validates + integrates discovery candidates into models.json.
  // Candidates come from official provider docs only; $0/terms/privacy
  // hard gates in discovery.js; keys via secure entry into env — a
  // model without its key joins dormant. Report per candidate.
  const args = process.argv.slice(3);
  const regIdx = args.indexOf('--registry');
  const registryPath = regIdx !== -1 ? args[regIdx + 1]
    : process.env.AUTODEV_REGISTRY || DEFAULT_REGISTRY_PATH;
  const file = args.find((a, i) => !a.startsWith('--') && !(regIdx !== -1 && i === regIdx + 1));
  if (!file || !registryPath) { console.error('Usage: node src/cli.js discover <candidates.json> [--registry <path>]'); process.exit(2); }
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8')); }
  catch (err) { console.error(`Cannot read candidates: ${err.message}`); process.exit(2); }
  const candidates = Array.isArray(data) ? data : data.candidates ?? [data];
  let rejected = 0;
  for (const c of candidates) {
    const r = integrateCandidate(c, { registryPath });
    if (r.status === 'integrated')
      console.log(`› ${r.narration} — role ${r.entry.provenRole} (chains: ${r.chains.join(', ')}), `
        + `quarantine: fallback-only for first 5 successful calls, `
        + (r.dormant ? `dormant until ${r.entry.envKey} is set (secure entry)` : 'key present, live'));
    else if (r.status === 'duplicate')
      console.log(`= ${r.id} already in the pool — no-op`);
    else { rejected++; console.log(`✗ ${c?.id ?? '(no id)'} rejected: ${r.errors.join('; ')}`); }
  }
  console.log(`Registry: ${registryPath}`);
  process.exit(rejected ? 1 : 0);
} else {
  console.error(`Unknown mode "${mode}". Use: demo | live | discover | academy`);
  process.exit(2);
}
