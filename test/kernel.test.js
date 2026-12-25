import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Kernel, EventLog, selectProvider } from '../src/kernel.js';
import { Tools } from '../src/tools.js';
import { FakeProvider, GROQ_GPT_OSS_120B, NVIDIA_NEMOTRON } from '../src/providers.js';
import { runTask } from '../src/agent.js';

const here = dirname(fileURLToPath(import.meta.url));
const step = { taskType: 'implement', dataClass: 'public', needsTools: true, needsStructured: true, contextTokens: 4000, estimatedTokens: 1500 };

test('idempotent step replays without duplicating side effects', async () => {
  const k = new Kernel({}); const t = k.createTask('x'); let n = 0;
  const a = await k.runStep(t, 's1', { v: 1 }, async () => ++n);
  const b = await k.runStep(t, 's1', { v: 1 }, async () => ++n);
  assert.equal(n, 1); assert.equal(a.replayed, false); assert.equal(b.replayed, true); assert.equal(b.result, 1);
});

test('privacy gate: sensitive data never selects Nemotron trial route', () => {
  const log = new EventLog();
  const { chosen, reasons } = selectProvider([NVIDIA_NEMOTRON, GROQ_GPT_OSS_120B], { ...step, dataClass: 'sensitive' }, log);
  assert.equal(chosen.provider.id, GROQ_GPT_OSS_120B.id);
  assert.ok(reasons.find(r => r.provider === NVIDIA_NEMOTRON.id).fail.includes('data_class'));
});

test('no default model, unknown quality is neutral not excluded', () => {
  const log = new EventLog();
  const a = { ...GROQ_GPT_OSS_120B, id: 'a/model', quality: {} };
  const b = { ...GROQ_GPT_OSS_120B, id: 'b/model', quality: {} };
  const { ranked } = selectProvider([b, a], step, log);
  assert.equal(ranked.length, 2);
});

test('quota reservation blocks over-limit provider', () => {
  const log = new EventLog();
  log.reserveQuota(GROQ_GPT_OSS_120B.id, 199_500, 200_000);
  const { chosen } = selectProvider([GROQ_GPT_OSS_120B], step, log);
  assert.equal(chosen, null);
});

test('rate limit falls back and restarts from checkpoint', async () => {
  const groq = new FakeProvider(GROQ_GPT_OSS_120B, [{ rateLimit: true }]);
  const nemo = new FakeProvider(NVIDIA_NEMOTRON, [{ text: 'ok' }]);
  const k = new Kernel({ providers: [groq.descriptor, nemo.descriptor] });
  // Force Groq first via quality, then watch it fall back.
  groq.descriptor = { ...groq.descriptor, quality: { implement: 1 } };
  k.providers = [groq.descriptor, nemo.descriptor];
  const t = k.createTask('x'); k.checkpoint(t, 'start', {});
  const byId = { [groq.descriptor.id]: groq, [nemo.descriptor.id]: nemo };
  const out = await k.modelStep(t, step, (p) => byId[p.id].call());
  assert.equal(out.providerId, nemo.descriptor.id);
  assert.ok(k.ledger(t).some(e => e.type === 'model.fallback' && e.payload.from === groq.descriptor.id));
});

test('tools confine paths to workspace', () => {
  const tools = new Tools(mkdtempSync(join(tmpdir(), 'k-')));
  assert.throws(() => tools.readFile('../etc/passwd'), /escapes/);
});

test('end-to-end: planted defect fixed, tests green, ledger complete', async () => {
  const work = mkdtempSync(join(tmpdir(), 'autodev-e2e-'));
  cpSync(join(here, '../examples/synthetic'), work, { recursive: true });
  const fix = { tool: 'apply_patch', args: {
    path: 'src/tasks.js',
    find: "  if (typeof input?.title !== 'string') return { status: 400, error: 'title required' };",
    replace: "  if (typeof input?.title !== 'string' || input.title.trim() === '') return { status: 400, error: 'title required' };",
  } };
  const fake = new FakeProvider(GROQ_GPT_OSS_120B, [{ action: fix }, { action: { tool: 'done' } }]);
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const { ok, ledger } = await runTask(kernel, new Tools(work), [fake], { goal: 'Reject empty titles' });
  assert.equal(ok, true);
  for (const type of ['task.created', 'checkpoint', 'model.selected', 'step.completed', 'task.completed'])
    assert.ok(ledger.some(e => e.type === type), `ledger missing ${type}`);
});
