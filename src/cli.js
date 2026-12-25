#!/usr/bin/env node
// Demo: fake provider rate-limits once, kernel falls back, restarts from
// checkpoint, fixes the planted defect in a temp copy, tests verify.
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Kernel, EventLog } from './kernel.js';
import { Tools } from './tools.js';
import { FakeProvider, GROQ_GPT_OSS_120B, NVIDIA_NEMOTRON } from './providers.js';
import { runTask } from './agent.js';

const here = dirname(fileURLToPath(import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'autodev-demo-'));
cpSync(join(here, '../examples/synthetic'), work, { recursive: true });

const fix = { tool: 'apply_patch', args: {
  path: 'src/tasks.js',
  find: "  if (typeof input?.title !== 'string') return { status: 400, error: 'title required' };",
  replace: "  if (typeof input?.title !== 'string' || input.title.trim() === '') return { status: 400, error: 'title required' };",
} };
const groq = new FakeProvider(GROQ_GPT_OSS_120B, [{ rateLimit: true, retryAfterMs: 60_000 }]);
const nemotron = new FakeProvider(NVIDIA_NEMOTRON, [{ action: fix }, { action: { tool: 'done' } }]);
const kernel = new Kernel({ log: new EventLog(join(work, 'ledger.db')), providers: [groq.descriptor, nemotron.descriptor] });
const tools = new Tools(work);

const { ok, ledger } = await runTask(kernel, tools, [groq, nemotron],
  { goal: 'Fix POST /tasks validation so empty titles are rejected; tests must pass.' });
for (const e of ledger) console.log(`${e.seq}. ${e.type}`, JSON.stringify(e.payload));
console.log(ok ? '\nDEMO PASS: fallback + checkpoint restart + planted defect fixed + tests green.' : '\nDEMO FAIL');
process.exit(ok ? 0 : 1);
