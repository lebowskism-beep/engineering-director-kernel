import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Kernel, EventLog, selectProvider } from '../src/kernel.js';
import { Tools } from '../src/tools.js';
import { FakeProvider, GroqProvider, NemotronProvider, GeminiFlashLiteProvider, GeminiFlashProvider,
  livePool, GEMINI_FLASH_LITE, GEMINI_FLASH, GROQ_GPT_OSS_120B, NVIDIA_NEMOTRON } from '../src/providers.js';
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

// --- Phase 2 hardening -------------------------------------------------
const forcedFirst = (fake) => { fake.descriptor = { ...fake.descriptor, quality: { implement: 1 } }; return fake; };
const byIdOf = (...fakes) => Object.fromEntries(fakes.map(f => [f.descriptor.id, f]));
const FIX = { tool: 'apply_patch', args: {
  path: 'src/tasks.js',
  find: "  if (typeof input?.title !== 'string') return { status: 400, error: 'title required' };",
  replace: "  if (typeof input?.title !== 'string' || input.title.trim() === '') return { status: 400, error: 'title required' };",
} };
const syntheticWork = () => {
  const work = mkdtempSync(join(tmpdir(), 'autodev-test-'));
  cpSync(join(here, '../examples/synthetic'), work, { recursive: true });
  return work;
};

test('timeout falls back from checkpoint; reservation stands', async () => {
  const groq = forcedFirst(new FakeProvider(GROQ_GPT_OSS_120B, [{ timeout: true }]));
  const nemo = new FakeProvider(NVIDIA_NEMOTRON, [{ text: 'ok' }]);
  const k = new Kernel({ providers: [groq.descriptor, nemo.descriptor] });
  const t = k.createTask('x'); const cp = k.checkpoint(t, 'start', {});
  const out = await k.modelStep(t, step, (p) => byIdOf(groq, nemo)[p.id].call());
  assert.equal(out.providerId, nemo.descriptor.id);
  const fb = k.ledger(t).find(e => e.type === 'model.fallback');
  assert.equal(fb.payload.reason, 'timeout'); assert.equal(fb.payload.checkpoint, cp);
  assert.equal(k.log.quotaRow(groq.descriptor.id).reserved, step.estimatedTokens); // may have burned tokens
});

test('kernel enforces timeout on a hanging provider', async () => {
  const groq = forcedFirst(new FakeProvider(GROQ_GPT_OSS_120B, [{ hang: true }]));
  const nemo = new FakeProvider(NVIDIA_NEMOTRON, [{ text: 'ok' }]);
  const k = new Kernel({ providers: [groq.descriptor, nemo.descriptor] });
  const t = k.createTask('x'); k.checkpoint(t, 'start', {});
  const out = await k.modelStep(t, { ...step, timeoutMs: 25 }, (p, o) => byIdOf(groq, nemo)[p.id].call({}, o));
  assert.equal(out.providerId, nemo.descriptor.id);
  assert.ok(k.ledger(t).some(e => e.type === 'model.fallback' && e.payload.reason === 'timeout'));
});

test('malformed model output falls back; task still completes', async () => {
  const work = syntheticWork();
  const groq = forcedFirst(new FakeProvider(GROQ_GPT_OSS_120B, [{ malformed: true }]));
  const nemo = new FakeProvider(NVIDIA_NEMOTRON, [{ action: FIX }, { action: { tool: 'done' } }]);
  const kernel = new Kernel({ providers: [groq.descriptor, nemo.descriptor] });
  const { ok, ledger } = await runTask(kernel, new Tools(work), [groq, nemo], { goal: 'Reject empty titles' });
  assert.equal(ok, true);
  assert.ok(ledger.some(e => e.type === 'model.fallback' && e.payload.reason === 'malformed_output'));
});

test('malformed everywhere stops cleanly at checkpoint', async () => {
  const work = syntheticWork();
  const groq = new FakeProvider(GROQ_GPT_OSS_120B, [{ malformed: true }]);
  const nemo = new FakeProvider(NVIDIA_NEMOTRON, [{ malformed: true }]);
  const kernel = new Kernel({ providers: [groq.descriptor, nemo.descriptor] });
  await assert.rejects(runTask(kernel, new Tools(work), [groq, nemo], { goal: 'x' }),
    (e) => e.code === 'fallback_exhausted' && e.cause === 'malformed_output');
  assert.equal(groq.calls, 1); assert.equal(nemo.calls, 1); // never retried within a step
});

test('quota exhaustion mid-task routes next step to other provider', async () => {
  const groqDesc = { ...GROQ_GPT_OSS_120B, dailyTokenLimit: 2000, quality: { implement: 1 } };
  const groq = new FakeProvider(groqDesc, [{ text: 'a', usageTokens: 1500 }]);
  const nemo = new FakeProvider(NVIDIA_NEMOTRON, [{ text: 'b' }]);
  const k = new Kernel({ providers: [groqDesc, nemo.descriptor] });
  const t = k.createTask('x'); k.checkpoint(t, 'start', {});
  const call = (p) => byIdOf(groq, nemo)[p.id].call();
  assert.equal((await k.modelStep(t, step, call)).providerId, groqDesc.id);
  assert.equal((await k.modelStep(t, step, call)).providerId, nemo.descriptor.id); // 1500+1500 > 2000
});

test('provider-reported quota exhaustion falls back and sticks', async () => {
  const groq = forcedFirst(new FakeProvider(GROQ_GPT_OSS_120B, [{ quotaExhausted: true }]));
  const nemo = new FakeProvider(NVIDIA_NEMOTRON, [{ text: 'ok' }, { text: 'ok2' }]);
  const k = new Kernel({ providers: [groq.descriptor, nemo.descriptor] });
  const t = k.createTask('x'); k.checkpoint(t, 'start', {});
  const call = (p) => byIdOf(groq, nemo)[p.id].call();
  assert.equal((await k.modelStep(t, step, call)).providerId, nemo.descriptor.id);
  assert.ok(k.ledger(t).some(e => e.type === 'model.fallback' && e.payload.reason === 'quota_exhausted'));
  assert.equal(k.log.quotaRow(groq.descriptor.id).reserved, GROQ_GPT_OSS_120B.dailyTokenLimit);
  assert.equal((await k.modelStep(t, step, call)).providerId, nemo.descriptor.id); // gate keeps it out
  assert.equal(groq.calls, 1);
});

test('all quota exhausted: clean stop, checkpoint preserved', async () => {
  const a = { ...GROQ_GPT_OSS_120B, dailyTokenLimit: 100 };
  const b = { ...NVIDIA_NEMOTRON, dailyTokenLimit: 100 };
  const k = new Kernel({ providers: [a, b] });
  const t = k.createTask('x'); const cp = k.checkpoint(t, 'start', {});
  await assert.rejects(k.modelStep(t, step, async () => ({ text: 'never' })),
    (e) => e.code === 'no_eligible_provider');
  assert.equal(k.lastCheckpoint(t).id, cp);
  assert.ok(k.ledger(t).some(e => e.type === 'model.no_eligible_provider'));
});

test('resume after process restart: completed steps never re-execute', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'autodev-restart-'));
  const db = join(dir, 'ledger.db'); const counter = join(dir, 'counter.txt');
  writeFileSync(counter, '');
  const sideEffect = async () => { appendFileSync(counter, 'x'); return { n: readFileSync(counter, 'utf8').length }; };

  const k1 = new Kernel({ log: new EventLog(db) });
  const t = k1.createTask('restart me'); k1.checkpoint(t, 'start', {});
  const first = await k1.runStep(t, 's1', { v: 1 }, sideEffect);
  k1.log.putStep('deadbeef', t, 's2', 'running'); // crashed mid-step
  k1.log.close(); // process "dies"

  const k2 = new Kernel({ log: new EventLog(db) }); // new process, same ledger
  const replay = await k2.runStep(t, 's1', { v: 1 }, sideEffect);
  assert.equal(first.replayed, false); assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, { n: 1 });
  assert.equal(readFileSync(counter, 'utf8'), 'x'); // side effect ran exactly once
  assert.equal(k2.lastCheckpoint(t).name, 'start');
  assert.ok(k2.ledger(t).some(e => e.type === 'step.replayed'));
  k2.log.close();
});

test('agent resume after restart replays patch instead of re-applying', async () => {
  const work = syntheticWork(); const db = join(work, 'ledger.db');
  const fake1 = new FakeProvider(GROQ_GPT_OSS_120B, [{ action: FIX }]);
  const k1 = new Kernel({ log: new EventLog(db), providers: [fake1.descriptor] });
  const r1 = await runTask(k1, new Tools(work), [fake1], { goal: 'Reject empty titles', maxSteps: 1 });
  assert.equal(r1.ok, false); // budget exhausted right after the patch
  k1.log.close();

  // Restarted process, model proposes the same patch again: re-applying
  // would fail the anchor check, so success proves ledger replay.
  const fake2 = new FakeProvider(GROQ_GPT_OSS_120B, [{ action: FIX }, { action: { tool: 'done' } }]);
  const k2 = new Kernel({ log: new EventLog(db), providers: [fake2.descriptor] });
  const r2 = await runTask(k2, new Tools(work), [fake2], { goal: 'Reject empty titles', taskId: r1.taskId });
  assert.equal(r2.ok, true);
  assert.ok(r2.ledger.some(e => e.type === 'task.resumed'));
  assert.ok(r2.ledger.some(e => e.type === 'step.replayed'));
  assert.equal(readFileSync(join(work, 'src/tasks.js'), 'utf8').match(/trim\(\) === ''/g).length, 1);
  k2.log.close();
});

test('openai-compatible adapter: groq and nemotron are pure config', async () => {
  const seen = [];
  const fetchFn = async (url, opts) => {
    seen.push({ url, auth: opts.headers.authorization, body: JSON.parse(opts.body) });
    return { ok: true, status: 200, headers: new Headers(),
      json: async () => ({ choices: [{ message: { content: '{"tool":"done","args":{}}' } }], usage: { total_tokens: 42 } }) };
  };
  process.env.GROQ_API_KEY = 'test-groq-key'; process.env.NVIDIA_API_KEY = 'test-nvidia-key';
  try {
    const g = await new GroqProvider({ fetchFn }).call({ system: 's', prompt: 'p' });
    const n = await new NemotronProvider({ fetchFn }).call({ system: 's', prompt: 'p' });
    assert.equal(g.usageTokens, 42); assert.equal(n.usageTokens, 42);
    assert.equal(seen[0].url, 'https://api.groq.com/openai/v1/chat/completions');
    assert.equal(seen[0].body.model, 'openai/gpt-oss-120b');
    assert.equal(seen[0].auth, 'Bearer test-groq-key');
    assert.equal(seen[1].url, 'https://integrate.api.nvidia.com/v1/chat/completions');
    assert.equal(seen[1].body.model, 'nvidia/nemotron-3.5-lightning');
    assert.equal(seen[1].auth, 'Bearer test-nvidia-key');
  } finally { delete process.env.GROQ_API_KEY; delete process.env.NVIDIA_API_KEY; }
});

test('adapter error mapping: 429, auth, 5xx, malformed body, missing key', async () => {
  process.env.GROQ_API_KEY = 'test-key';
  const mk = (fetchFn) => new GroqProvider({ fetchFn });
  const resp = (status, json) => async () => ({ ok: status < 300, status, headers: new Headers({ 'retry-after': '7' }), json });
  try {
    await assert.rejects(mk(resp(429)).call({ system: 's', prompt: 'p' }),
      (e) => e.code === 'rate_limited' && e.retryAfterMs === 7000);
    await assert.rejects(mk(resp(401)).call({ system: 's', prompt: 'p' }), (e) => e.code === 'provider_auth');
    await assert.rejects(mk(resp(503)).call({ system: 's', prompt: 'p' }), (e) => e.code === 'provider_unavailable');
    await assert.rejects(mk(resp(200, async () => { throw new Error('bad json'); })).call({ system: 's', prompt: 'p' }),
      (e) => e.code === 'malformed_output');
    await assert.rejects(mk(resp(200, async () => ({ choices: [] }))).call({ system: 's', prompt: 'p' }),
      (e) => e.code === 'malformed_output');
  } finally { delete process.env.GROQ_API_KEY; }
  await assert.rejects(new GroqProvider({ fetchFn: async () => { throw new Error('must not fetch'); } })
    .call({ system: 's', prompt: 'p' }), (e) => e.code === 'missing_credentials' && /GROQ_API_KEY/.test(e.message));
});

test('cli live mode fails cleanly with no provider keys', () => {
  const env = { ...process.env };
  delete env.GEMINI_API_KEY; delete env.GROQ_API_KEY; delete env.NVIDIA_API_KEY;
  const r = spawnSync(process.execPath, [join(here, '../src/cli.js'), 'live'], { env, encoding: 'utf8' });
  assert.equal(r.status, 2);
  for (const v of ['GEMINI_API_KEY', 'GROQ_API_KEY', 'NVIDIA_API_KEY']) assert.match(r.stderr, new RegExp(v));
});

// --- Gemini primary pool member ---------------------------------------
test('gemini adapters are pure config; trailing slash handled', async () => {
  const seen = [];
  const fetchFn = async (url, opts) => {
    seen.push({ url, auth: opts.headers.authorization, body: JSON.parse(opts.body) });
    return { ok: true, status: 200, headers: new Headers(),
      json: async () => ({ choices: [{ message: { content: '{"tool":"done","args":{}}' } }], usage: { total_tokens: 7 } }) };
  };
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  try {
    await new GeminiFlashLiteProvider({ fetchFn }).call({ system: 's', prompt: 'p' });
    await new GeminiFlashProvider({ fetchFn }).call({ system: 's', prompt: 'p' });
    // Base URL ends /openai/ — exactly one slash before chat/completions.
    assert.equal(seen[0].url, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
    assert.equal(seen[1].url, seen[0].url);
    assert.equal(seen[0].body.model, 'gemini-3.5-flash-lite');
    assert.equal(seen[1].body.model, 'gemini-3.8-flash');
    assert.equal(seen[0].auth, 'Bearer test-gemini-key');
    // Env overrides for base URL (trailing slashes) and models.
    process.env.GEMINI_BASE_URL = 'https://example.test/v1///';
    process.env.GEMINI_LITE_MODEL = 'custom-lite'; process.env.GEMINI_MODEL = 'custom-flash';
    await new GeminiFlashLiteProvider({ fetchFn }).call({ system: 's', prompt: 'p' });
    await new GeminiFlashProvider({ fetchFn }).call({ system: 's', prompt: 'p' });
    assert.equal(seen[2].url, 'https://example.test/v1/chat/completions');
    assert.equal(seen[2].body.model, 'custom-lite');
    assert.equal(seen[3].body.model, 'custom-flash');
  } finally {
    delete process.env.GEMINI_API_KEY; delete process.env.GEMINI_BASE_URL;
    delete process.env.GEMINI_LITE_MODEL; delete process.env.GEMINI_MODEL;
  }
  await assert.rejects(new GeminiFlashLiteProvider({ fetchFn: async () => { throw new Error('must not fetch'); } })
    .call({ system: 's', prompt: 'p' }), (e) => e.code === 'missing_credentials' && /GEMINI_API_KEY/.test(e.message));
});

test('privacy gate: gemini free tier is public/synthetic only', () => {
  const pool = [GEMINI_FLASH_LITE, GEMINI_FLASH, GROQ_GPT_OSS_120B, NVIDIA_NEMOTRON];
  for (const dataClass of ['private', 'sensitive']) {
    const { chosen, reasons } = selectProvider(pool, { ...step, dataClass }, new EventLog());
    assert.ok(!chosen.provider.id.startsWith('google/'), `${dataClass} must never select Gemini`);
    for (const id of [GEMINI_FLASH_LITE.id, GEMINI_FLASH.id])
      assert.ok(reasons.find(r => r.provider === id).fail.includes('data_class'));
  }
  // Sensitive: Groq is the only eligible member of the whole pool.
  const { ranked } = selectProvider(pool, { ...step, dataClass: 'sensitive' }, new EventLog());
  assert.deepEqual(ranked.map(r => r.provider.id), [GROQ_GPT_OSS_120B.id]);
});

test('selection favors flash-lite for routine steps, preserves scarce flash', () => {
  const pool = [GEMINI_FLASH, GROQ_GPT_OSS_120B, NVIDIA_NEMOTRON, GEMINI_FLASH_LITE];
  const log = new EventLog();
  const { chosen, ranked } = selectProvider(pool, step, log);
  assert.equal(chosen.provider.id, GEMINI_FLASH_LITE.id);
  // Scarce Flash (20 RPD) ranks below Groq fallback, not second.
  assert.deepEqual(ranked.map(r => r.provider.id),
    [GEMINI_FLASH_LITE.id, GROQ_GPT_OSS_120B.id, GEMINI_FLASH.id, NVIDIA_NEMOTRON.id]);
  // After a day of routine Lite use, headroom still keeps Lite first
  // until its effective budget is genuinely dented.
  log.reserveQuota(GEMINI_FLASH_LITE.id, 100_000, GEMINI_FLASH_LITE.dailyTokenLimit);
  assert.equal(selectProvider(pool, step, log).chosen.provider.id, GEMINI_FLASH_LITE.id);
  // Descriptor limits map: effective daily budget = RPD x ~2k tokens.
  assert.equal(GEMINI_FLASH_LITE.dailyTokenLimit, GEMINI_FLASH_LITE.limits.rpd * 2000);
  assert.equal(GEMINI_FLASH.dailyTokenLimit, GEMINI_FLASH.limits.rpd * 2000);
  assert.equal(GROQ_GPT_OSS_120B.dailyTokenLimit, GROQ_GPT_OSS_120B.limits.tpd);
});

test('live pool = whichever keys exist, no default model', () => {
  const ids = (env) => livePool(env).map(a => a.descriptor.id);
  assert.deepEqual(ids({}), []);
  assert.deepEqual(ids({ GEMINI_API_KEY: 'x' }), [GEMINI_FLASH_LITE.id, GEMINI_FLASH.id]);
  assert.deepEqual(ids({ GROQ_API_KEY: 'x' }), [GROQ_GPT_OSS_120B.id]);
  assert.deepEqual(ids({ GEMINI_API_KEY: 'x', GROQ_API_KEY: 'x', NVIDIA_API_KEY: 'x' }),
    [GEMINI_FLASH_LITE.id, GEMINI_FLASH.id, GROQ_GPT_OSS_120B.id, NVIDIA_NEMOTRON.id]);
});
