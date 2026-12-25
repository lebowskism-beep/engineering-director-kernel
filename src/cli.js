#!/usr/bin/env node
// demo: fake provider rate-limits, kernel falls back, fixes planted defect.
// live: real acceptance against examples/synthetic. Needs GROQ_API_KEY in
// the environment (NVIDIA_API_KEY optional, adds Nemotron as fallback pool
// member). Keys are never printed or logged. $0 free tiers only.
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Kernel, EventLog } from './kernel.js';
import { Tools } from './tools.js';
import { FakeProvider, GroqProvider, NemotronProvider, GROQ_GPT_OSS_120B, NVIDIA_NEMOTRON } from './providers.js';
import { runTask } from './agent.js';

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
  const nemotron = new FakeProvider(NVIDIA_NEMOTRON, [{ action: fix }, { action: { tool: 'done' } }]);
  const kernel = new Kernel({ log: new EventLog(join(work, 'ledger.db')), providers: [groq.descriptor, nemotron.descriptor] });
  const { ok, ledger } = await runTask(kernel, new Tools(work), [groq, nemotron], { goal: GOAL });
  report(ok, ledger, 'DEMO PASS: fallback + checkpoint restart + planted defect fixed + tests green.');
} else if (mode === 'live') {
  if (!process.env.GROQ_API_KEY) {
    console.error('live mode needs GROQ_API_KEY set in the environment (free Groq tier).');
    console.error('Optional: NVIDIA_API_KEY adds Nemotron to the fallback pool; GROQ_MODEL / NVIDIA_MODEL override models.');
    console.error('Example: GROQ_API_KEY=... npm run live');
    process.exit(2);
  }
  const adapters = [new GroqProvider()];
  if (process.env.NVIDIA_API_KEY) adapters.push(new NemotronProvider());
  const work = freshWork('live');
  console.log(`Live acceptance: synthetic target copied to ${work}`);
  console.log(`Pool: ${adapters.map(a => `${a.descriptor.id} (${a.model})`).join(', ')} — no default; kernel selects per step.`);
  const kernel = new Kernel({ log: new EventLog(join(work, 'ledger.db')), providers: adapters.map(a => a.descriptor) });
  try {
    const { ok, ledger } = await runTask(kernel, new Tools(work), adapters, { goal: GOAL, maxSteps: 12 });
    console.log(`Ledger DB: ${join(work, 'ledger.db')}`);
    report(ok, ledger, 'LIVE PASS: real provider fixed the planted defect; tests green; ledger above is the evidence.');
  } catch (err) {
    console.error(`LIVE STOPPED: ${err.code ?? 'error'}: ${err.message}`);
    console.error(`State preserved. Ledger DB: ${join(work, 'ledger.db')}`);
    process.exit(1);
  }
} else {
  console.error(`Unknown mode "${mode}". Use: demo | live`);
  process.exit(2);
}
