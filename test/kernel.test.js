import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, appendFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Kernel, EventLog, selectProvider, chainFor } from '../src/kernel.js';
import { validateCandidate, integrateCandidate, loadRegistry, registryDescriptors,
  QUARANTINE_SUCCESSES } from '../src/discovery.js';
import { Tools } from '../src/tools.js';
import { FakeProvider, GroqProvider, NemotronProvider, GeminiFlashLiteProvider, GeminiFlashProvider,
  OllamaProvider, probeOllama, livePool, livePoolProbed, poolDescriptors,
  GEMINI_FLASH_LITE, GEMINI_FLASH, GROQ_GPT_OSS_120B, NVIDIA_NEMOTRON, OLLAMA_LOCAL } from '../src/providers.js';
import { runTask, parseActions, validateAction, GRAPHICS_SYSTEM, isGraphicsTask } from '../src/agent.js';
import { narrate } from '../src/narrate.js';
import { knowledgeFor, KNOWLEDGE_DIGEST, KNOWLEDGE_SLICES, estimateTokens } from '../src/knowledge.js';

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

test('no default model, unlisted pool member is fallback-only not excluded', () => {
  const log = new EventLog();
  const a = { ...GROQ_GPT_OSS_120B, id: 'a/model' };
  const b = { ...GROQ_GPT_OSS_120B, id: 'b/model' };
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
  const lite = new FakeProvider(GEMINI_FLASH_LITE, [{ text: 'ok' }]);
  const k = new Kernel({ providers: [groq.descriptor, lite.descriptor] });
  // Code chain puts Groq ahead of Flash-Lite; watch it fall back.
  k.providers = [groq.descriptor, lite.descriptor];
  const t = k.createTask('x'); k.checkpoint(t, 'start', {});
  const byId = { [groq.descriptor.id]: groq, [lite.descriptor.id]: lite };
  const out = await k.modelStep(t, step, (p) => byId[p.id].call());
  assert.equal(out.providerId, lite.descriptor.id);
  assert.ok(k.ledger(t).some(e => e.type === 'model.fallback' && e.payload.from === groq.descriptor.id));
});

test('tools confine paths to workspace', () => {
  const tools = new Tools(mkdtempSync(join(tmpdir(), 'k-')));
  assert.throws(() => tools.readFile('../etc/passwd'), /escapes/);
});

test('tools reject symlink traversal and directory symlink enumeration', () => {
  const work = mkdtempSync(join(tmpdir(), 'k-work-'));
  const outside = mkdtempSync(join(tmpdir(), 'k-outside-'));
  const secretPath = join(outside, 'secret.txt');
  writeFileSync(secretPath, 'outside secret');
  symlinkSync(outside, join(work, 'linked'), 'dir');
  const tools = new Tools(work);

  assert.throws(() => tools.readFile('linked/secret.txt'), /Symbolic links are not allowed/);
  assert.throws(() => tools.applyPatch('linked/secret.txt', 'outside secret', 'modified'), /Symbolic links are not allowed/);
  assert.throws(() => tools.listFiles(), /Symbolic links are not allowed/);
  assert.equal(readFileSync(secretPath, 'utf8'), 'outside secret');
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
// Code/plan/debug chains put Groq ahead of Flash-Lite.
const forcedFirst = (fake) => fake;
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
  const lite = new FakeProvider(GEMINI_FLASH_LITE, [{ text: 'ok' }]);
  const k = new Kernel({ providers: [groq.descriptor, lite.descriptor] });
  const t = k.createTask('x'); const cp = k.checkpoint(t, 'start', {});
  const out = await k.modelStep(t, step, (p) => byIdOf(groq, lite)[p.id].call());
  assert.equal(out.providerId, lite.descriptor.id);
  const fb = k.ledger(t).find(e => e.type === 'model.fallback');
  assert.equal(fb.payload.reason, 'timeout'); assert.equal(fb.payload.checkpoint, cp);
  assert.equal(k.log.quotaRow(groq.descriptor.id).reserved, step.estimatedTokens); // may have burned tokens
});

test('kernel enforces timeout on a hanging provider', async () => {
  const groq = forcedFirst(new FakeProvider(GROQ_GPT_OSS_120B, [{ hang: true }]));
  const lite = new FakeProvider(GEMINI_FLASH_LITE, [{ text: 'ok' }]);
  const k = new Kernel({ providers: [groq.descriptor, lite.descriptor] });
  const t = k.createTask('x'); k.checkpoint(t, 'start', {});
  const out = await k.modelStep(t, { ...step, timeoutMs: 25 }, (p, o) => byIdOf(groq, lite)[p.id].call({}, o));
  assert.equal(out.providerId, lite.descriptor.id);
  assert.ok(k.ledger(t).some(e => e.type === 'model.fallback' && e.payload.reason === 'timeout'));
});

test('malformed model output falls back; task still completes', async () => {
  const work = syntheticWork();
  // Two malformed replies: the original plus the one repair re-ask.
  const groq = forcedFirst(new FakeProvider(GROQ_GPT_OSS_120B, [{ malformed: true }, { malformed: true }]));
  const lite = new FakeProvider(GEMINI_FLASH_LITE, [{ action: FIX }, { action: { tool: 'done' } }]);
  const kernel = new Kernel({ providers: [groq.descriptor, lite.descriptor] });
  const { ok, ledger } = await runTask(kernel, new Tools(work), [groq, lite], { goal: 'Reject empty titles' });
  assert.equal(ok, true);
  assert.equal(groq.calls, 2); // original + exactly one repair re-ask
  assert.ok(ledger.some(e => e.type === 'model.repair_requested' && e.payload.provider === groq.descriptor.id));
  assert.ok(ledger.some(e => e.type === 'model.fallback' && e.payload.reason === 'malformed_output'));
});

test('malformed everywhere stops cleanly at checkpoint', async () => {
  const work = syntheticWork();
  const groq = new FakeProvider(GROQ_GPT_OSS_120B, [{ malformed: true }, { malformed: true }]);
  const lite = new FakeProvider(GEMINI_FLASH_LITE, [{ malformed: true }, { malformed: true }]);
  const kernel = new Kernel({ providers: [groq.descriptor, lite.descriptor] });
  await assert.rejects(runTask(kernel, new Tools(work), [groq, lite], { goal: 'x' }),
    (e) => e.code === 'fallback_exhausted' && e.cause === 'malformed_output');
  // Each provider: original + one repair re-ask, then fallback — no more.
  assert.equal(groq.calls, 2); assert.equal(lite.calls, 2);
});

test('quota exhaustion mid-task routes next step to other provider', async () => {
  const groqDesc = { ...GROQ_GPT_OSS_120B, dailyTokenLimit: 2000 };
  const groq = new FakeProvider(groqDesc, [{ text: 'a', usageTokens: 1500 }]);
  const lite = new FakeProvider(GEMINI_FLASH_LITE, [{ text: 'b' }]);
  const k = new Kernel({ providers: [groqDesc, lite.descriptor] });
  const t = k.createTask('x'); k.checkpoint(t, 'start', {});
  const call = (p) => byIdOf(groq, lite)[p.id].call();
  assert.equal((await k.modelStep(t, step, call)).providerId, groqDesc.id);
  assert.equal((await k.modelStep(t, step, call)).providerId, lite.descriptor.id); // 1500+1500 > 2000
});

test('provider-reported quota exhaustion falls back and sticks', async () => {
  const groq = forcedFirst(new FakeProvider(GROQ_GPT_OSS_120B, [{ quotaExhausted: true }]));
  const lite = new FakeProvider(GEMINI_FLASH_LITE, [{ text: 'ok' }, { text: 'ok2' }]);
  const k = new Kernel({ providers: [groq.descriptor, lite.descriptor] });
  const t = k.createTask('x'); k.checkpoint(t, 'start', {});
  const call = (p) => byIdOf(groq, lite)[p.id].call();
  assert.equal((await k.modelStep(t, step, call)).providerId, lite.descriptor.id);
  assert.ok(k.ledger(t).some(e => e.type === 'model.fallback' && e.payload.reason === 'quota_exhausted'));
  assert.equal(k.log.quotaRow(groq.descriptor.id).reserved, GROQ_GPT_OSS_120B.dailyTokenLimit);
  assert.equal((await k.modelStep(t, step, call)).providerId, lite.descriptor.id); // gate keeps it out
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
    assert.equal(seen[1].body.model, 'nvidia/nemotron-3.5-lightning-30b-a3b');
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

test('selection favors flash-lite for summarization, preserves scarce flash', () => {
  const pool = [GEMINI_FLASH, GROQ_GPT_OSS_120B, NVIDIA_NEMOTRON, GEMINI_FLASH_LITE];
  const log = new EventLog();
  const routine = { ...step, taskType: 'summarize' };
  const { chosen, ranked } = selectProvider(pool, routine, log);
  assert.equal(chosen.provider.id, GEMINI_FLASH_LITE.id);
  // Scarce Flash (20 RPD) ranks below Groq fallback, not second.
  assert.deepEqual(ranked.map(r => r.provider.id),
    [GEMINI_FLASH_LITE.id, NVIDIA_NEMOTRON.id, GROQ_GPT_OSS_120B.id, GEMINI_FLASH.id]);
  // After a day of Lite use, the chain still puts Lite first
  // until its quota gate actually closes.
  log.reserveQuota(GEMINI_FLASH_LITE.id, 100_000, GEMINI_FLASH_LITE.dailyTokenLimit);
  assert.equal(selectProvider(pool, routine, log).chosen.provider.id, GEMINI_FLASH_LITE.id);
  // Descriptor limits map: effective daily budget = RPD x ~2k tokens.
  assert.equal(GEMINI_FLASH_LITE.dailyTokenLimit, GEMINI_FLASH_LITE.limits.rpd * 2000);
  assert.equal(GEMINI_FLASH.dailyTokenLimit, GEMINI_FLASH.limits.rpd * 2000);
  assert.equal(GROQ_GPT_OSS_120B.dailyTokenLimit, GROQ_GPT_OSS_120B.limits.tpd);
});

test('live pool = whichever keys exist, no default model', () => {
  const ids = (env) => livePool(env, { includeRegistry: false }).map(a => a.descriptor.id); // built-ins only; registry covered separately
  assert.deepEqual(ids({}), []);
  assert.deepEqual(ids({ GEMINI_API_KEY: 'x' }), [GEMINI_FLASH_LITE.id, GEMINI_FLASH.id]);
  assert.deepEqual(ids({ GROQ_API_KEY: 'x' }), [GROQ_GPT_OSS_120B.id]);
  assert.deepEqual(ids({ GEMINI_API_KEY: 'x', GROQ_API_KEY: 'x', NVIDIA_API_KEY: 'x' }),
    [GEMINI_FLASH_LITE.id, GEMINI_FLASH.id, GROQ_GPT_OSS_120B.id, NVIDIA_NEMOTRON.id]);
});

// --- Curated routing table: proven model per task type -----------------
const FULL_POOL = [GEMINI_FLASH_LITE, GEMINI_FLASH, GROQ_GPT_OSS_120B, NVIDIA_NEMOTRON];
const route = (taskType, extra = {}, pool = FULL_POOL, log = new EventLog()) =>
  selectProvider(pool, { ...step, taskType, ...extra }, log);

test('routing: each task type goes to its proven model', () => {
  // Hard agentic coding / terminal debug / architecture -> Gemini Flash.
  for (const t of ['plan', 'debug'])
    assert.equal(route(t).chosen.provider.id, GEMINI_FLASH.id, t);
  // Routine/standard coding -> Nemotron workhorse first, Flash escalation.
  for (const t of ['code', 'implement'])
    assert.equal(route(t).chosen.provider.id, NVIDIA_NEMOTRON.id, t);
  assert.equal(route('code').ranked[1].provider.id, GEMINI_FLASH.id);
  // Reasoning / tool-calling -> GPT-OSS 120B via Groq.
  assert.equal(route('reasoning').chosen.provider.id, GROQ_GPT_OSS_120B.id);
  // Agent execution / routine agent steps -> Nemotron Lightning first
  // (NVIDIA's proven execution-layer model for long-running agents).
  for (const t of ['execution', 'routine'])
    assert.equal(route(t).chosen.provider.id, NVIDIA_NEMOTRON.id, t);
  assert.deepEqual(route('execution').ranked.map(r => r.provider.id),
    [NVIDIA_NEMOTRON.id, GEMINI_FLASH_LITE.id, GROQ_GPT_OSS_120B.id, GEMINI_FLASH.id]);
  // Summarize / classify -> Flash-Lite volume tier.
  for (const t of ['summarize', 'classify'])
    assert.equal(route(t).chosen.provider.id, GEMINI_FLASH_LITE.id, t);
  // Nemotron is second in hard chains (escalation both ways), second in
  // summarization, last only in reasoning where Groq/Flash lead.
  for (const t of ['plan', 'debug', 'summarize'])
    assert.equal(route(t).ranked[1].provider.id, NVIDIA_NEMOTRON.id, t);
  assert.equal(route('reasoning').ranked.at(-1).provider.id, NVIDIA_NEMOTRON.id);
  // Chain position is deterministic and reported.
  assert.equal(route('plan').chosen.chainPosition, 0);
  assert.deepEqual(route('summarize').ranked.map(r => r.provider.id),
    [GEMINI_FLASH_LITE.id, NVIDIA_NEMOTRON.id, GROQ_GPT_OSS_120B.id, GEMINI_FLASH.id]);
});

test('graphics: Flash first, Nemotron second, aliases route graphics', () => {
  assert.deepEqual(route('graphics').ranked.map(r => r.provider.id),
    [GEMINI_FLASH.id, NVIDIA_NEMOTRON.id, GROQ_GPT_OSS_120B.id, GEMINI_FLASH_LITE.id]);
  for (const t of ['design', 'ui', 'visual']) {
    assert.equal(route(t).chosen.provider.id, GEMINI_FLASH.id, t);
    assert.ok(isGraphicsTask(t), t);
  }
  assert.ok(isGraphicsTask('graphics')); assert.ok(!isGraphicsTask('code'));
});

test('graphics: prompt carries house tokens + beauty gate, other tasks do not', async () => {
  for (const needle of ['#070a10', '#39ff7a', '#22d3ee', '#ffb02e', '#e879f9',
    'Space Grotesk', 'IBM Plex Mono', 'glass', 'hairline', 'ONE scroll region',
    'no overlays', 'Beauty gate', 'contrast >=4.5', 'ugly and big',
    'autodev-graphics-pack/DESIGN.md', 'autodev-graphics-pack/PROMPTS.md'])
    assert.ok(GRAPHICS_SYSTEM.includes(needle), `GRAPHICS_SYSTEM missing ${needle}`);
  const work = mkdtempSync(join(tmpdir(), 'autodev-gfx-'));
  writeFileSync(join(work, 'package.json'), '{"type":"module","scripts":{"test":"node -e \\"process.exit(0)\\""}}');
  const gfx = new FakeProvider(GEMINI_FLASH, [{ action: { tool: 'done', args: { summary: 'styled', noChange: 'Prompt-wiring test only; no file change intended here.' } } }]);
  const r = await runTask(new Kernel({ providers: [gfx.descriptor] }), new Tools(work), [gfx],
    { goal: 'Make the header stunning', taskType: 'graphics' });
  assert.equal(r.ok, true);
  assert.ok(gfx.requests[0].req.system.includes('#39ff7a'));
  assert.ok(gfx.requests[0].req.system.includes('Beauty gate'));
  assert.equal(r.ledger.find(e => e.type === 'model.selected').payload.taskType, 'graphics');
  const plain = new FakeProvider(GROQ_GPT_OSS_120B, [{ action: { tool: 'done' } }]);
  await runTask(new Kernel({ providers: [plain.descriptor] }), new Tools(work), [plain], { goal: 'x' });
  assert.ok(!plain.requests[0].req.system.includes('GRAPHICS TASK'));
});

test('routing: gates override the chain (sensitive -> Groq, quota -> next)', () => {
  // Plan chain starts at Flash, but sensitive data gates Gemini out.
  const sensitive = route('plan', { dataClass: 'sensitive' });
  assert.equal(sensitive.chosen.provider.id, GROQ_GPT_OSS_120B.id);
  assert.ok(sensitive.reasons.find(r => r.provider === GEMINI_FLASH.id).fail.includes('data_class'));
  // Private data also gates Gemini out; Groq still first eligible.
  assert.equal(route('debug', { dataClass: 'private' }).chosen.provider.id, NVIDIA_NEMOTRON.id);
  // Quota gate on the preferred model walks to next in chain.
  const log = new EventLog();
  log.reserveQuota(GEMINI_FLASH.id, GEMINI_FLASH.dailyTokenLimit, GEMINI_FLASH.dailyTokenLimit);
  assert.equal(route('plan', {}, FULL_POOL, log).chosen.provider.id, NVIDIA_NEMOTRON.id); // Flash -> Nemotron
  // Context gate: huge context need leaves only the 1M-context Geminis.
  assert.equal(route('reasoning', { contextTokens: 500_000 }).chosen.provider.id, GEMINI_FLASH.id);
});

test('routing: 429 falls to next in chain, ledger logs position + reason', async () => {
  const flash = new FakeProvider(GEMINI_FLASH, [{ rateLimit: true }]);
  const nemo = new FakeProvider(NVIDIA_NEMOTRON, [{ text: 'ok' }]);
  const k = new Kernel({ providers: [flash.descriptor, nemo.descriptor] });
  const t = k.createTask('x'); k.checkpoint(t, 'start', {});
  const out = await k.modelStep(t, { ...step, taskType: 'debug' }, (p) => byIdOf(flash, nemo)[p.id].call());
  assert.equal(out.providerId, nemo.descriptor.id);
  const selected = k.ledger(t).filter(e => e.type === 'model.selected');
  assert.equal(selected[0].payload.provider, GEMINI_FLASH.id);
  assert.equal(selected[0].payload.taskType, 'debug');
  assert.equal(selected[0].payload.chainPosition, 0);
  assert.equal(selected[1].payload.chainPosition, 1);
  const fb = k.ledger(t).find(e => e.type === 'model.fallback');
  assert.equal(fb.payload.reason, 'rate_limited'); assert.equal(fb.payload.chainPosition, 0);
});

test('routing: review goes to a different family than the author', () => {
  assert.equal(route('review', { authorFamily: 'gemini' }).chosen.provider.id, GROQ_GPT_OSS_120B.id);
  assert.equal(route('review', { authorFamily: 'gpt-oss' }).chosen.provider.id, GEMINI_FLASH.id);
  assert.equal(route('review', { authorFamily: 'nemotron' }).chosen.provider.id, GEMINI_FLASH.id);
  // Sensitive review: gates leave Groq regardless of author.
  assert.equal(route('review', { authorFamily: 'gpt-oss', dataClass: 'sensitive' }).chosen.provider.id,
    GROQ_GPT_OSS_120B.id);
});

test('escalation: malformed summarize output walks up the chain', async () => {
  const lite = new FakeProvider(GEMINI_FLASH_LITE, [{ malformed: true }]);
  const nemo = new FakeProvider(NVIDIA_NEMOTRON, [{ text: 'ok' }]);
  const k = new Kernel({ providers: [lite.descriptor, nemo.descriptor] });
  const t = k.createTask('x'); k.checkpoint(t, 'start', {});
  const out = await k.modelStep(t, { ...step, taskType: 'summarize' },
    (p) => byIdOf(lite, nemo)[p.id].call(), (o) => o.text === 'ok');
  assert.equal(out.providerId, nemo.descriptor.id); // Lite -> Nemotron, next in chain
  const esc = k.ledger(t).find(e => e.type === 'model.escalated');
  assert.equal(esc.payload.reason, 'malformed_output');
  assert.equal(esc.payload.provider, GEMINI_FLASH_LITE.id);
});

test('agent classifies steps and escalates on failed verification', async () => {
  const work = syntheticWork();
  // Claim done immediately (tests fail), then fix, then done for real.
  const fake = new FakeProvider(GROQ_GPT_OSS_120B,
    [{ action: { tool: 'done' } }, { action: FIX }, { action: { tool: 'done' } }]);
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const { ok, ledger } = await runTask(kernel, new Tools(work), [fake], { goal: 'Reject empty titles' });
  assert.equal(ok, true);
  const types = ledger.filter(e => e.type === 'model.selected').map(e => e.payload.taskType);
  assert.deepEqual(types, ['plan', 'debug', 'execution']); // plan first, debug after failed verify
  const esc = ledger.find(e => e.type === 'model.escalated');
  assert.equal(esc.payload.reason, 'verification_failed');
  assert.equal(esc.payload.to, 'debug');
});

test('agent review pass: different-family reviewer approves completion', async () => {
  const work = syntheticWork();
  // Plan routes to Flash (fix), execution routes to Nemotron (done claim),
  // review of Gemini/Nemotron-authored work routes to Groq.
  const flash = new FakeProvider(GEMINI_FLASH, [{ action: FIX }]);
  const nemo = new FakeProvider(NVIDIA_NEMOTRON, [{ action: { tool: 'done' } }]);
  const groq = new FakeProvider(GROQ_GPT_OSS_120B, [{ text: '{"approve":true}' }]);
  const kernel = new Kernel({ providers: [flash.descriptor, nemo.descriptor, groq.descriptor] });
  const { ok, ledger } = await runTask(kernel, new Tools(work), [flash, nemo, groq],
    { goal: 'Reject empty titles', review: true });
  assert.equal(ok, true);
  const reviewed = ledger.find(e => e.type === 'task.reviewed');
  assert.equal(reviewed.payload.provider, GROQ_GPT_OSS_120B.id);
  assert.equal(reviewed.payload.approve, true);
  // Execution step really went to Nemotron Lightning.
  const exec = ledger.find(e => e.type === 'model.selected' && e.payload.taskType === 'execution');
  assert.equal(exec.payload.provider, NVIDIA_NEMOTRON.id);
});

// --- Stop + rollback ---------------------------------------------------
import { existsSync } from 'node:fs';
import { rollbackTask } from '../src/agent.js';

test('stop: AbortSignal stops mid-run cleanly at checkpoint, ledger task.stopped', async () => {
  const work = syntheticWork();
  const ac = new AbortController();
  // Provider that aborts the task while "thinking", then would fix.
  const slow = { descriptor: GROQ_GPT_OSS_120B, call: async () => {
    ac.abort(); await new Promise(r => setTimeout(r, 50));
    return { action: FIX };
  } };
  const kernel = new Kernel({ providers: [slow.descriptor] });
  const res = await runTask(kernel, new Tools(work), [slow],
    { goal: 'Reject empty titles', signal: ac.signal });
  assert.equal(res.ok, false); assert.equal(res.stopped, true);
  assert.ok(res.ledger.some(e => e.type === 'task.stopped'));
  assert.ok(res.ledger.some(e => e.type === 'checkpoint' && e.payload.name === 'stopped'));
  assert.ok(!res.ledger.some(e => e.type === 'task.completed'));
  // Nothing was patched: stop landed before the action executed.
  assert.ok(!readFileSync(join(work, 'src/tasks.js'), 'utf8').includes("trim() === ''"));
});

test('rollback: restores modified file, removes created file, ledger task.rolled_back', async () => {
  const work = syntheticWork();
  const create = { tool: 'apply_patch', args: { path: 'src/extra.js', find: '', replace: 'export const x = 1;\n' } };
  const fake = new FakeProvider(GROQ_GPT_OSS_120B,
    [{ action: FIX }, { action: create }, { action: { tool: 'done' } }]);
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const tools = new Tools(work);
  const before = readFileSync(join(work, 'src/tasks.js'), 'utf8');
  const { taskId, ok } = await runTask(kernel, tools, [fake], { goal: 'Reject empty titles' });
  assert.equal(ok, true);
  assert.ok(existsSync(join(work, 'src/extra.js')));
  assert.notEqual(readFileSync(join(work, 'src/tasks.js'), 'utf8'), before);
  const rb = rollbackTask(kernel, tools, taskId);
  assert.deepEqual(rb.restored, ['src/tasks.js']);
  assert.deepEqual(rb.removed, ['src/extra.js']);
  assert.equal(readFileSync(join(work, 'src/tasks.js'), 'utf8'), before);
  assert.equal(existsSync(join(work, 'src/extra.js')), false);
  const ev = kernel.ledger(taskId).find(e => e.type === 'task.rolled_back');
  assert.deepEqual(ev.payload, { restored: ['src/tasks.js'], removed: ['src/extra.js'] });
});

test('rollback: idempotent — second rollback changes nothing', async () => {
  const work = syntheticWork();
  const fake = new FakeProvider(GROQ_GPT_OSS_120B,
    [{ action: FIX }, { action: { tool: 'done' } }]);
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const tools = new Tools(work);
  const { taskId } = await runTask(kernel, tools, [fake], { goal: 'Reject empty titles' });
  rollbackTask(kernel, tools, taskId);
  const content = readFileSync(join(work, 'src/tasks.js'), 'utf8');
  const rb2 = rollbackTask(kernel, tools, taskId);
  assert.equal(rb2.alreadyRolledBack, true);
  assert.deepEqual(rb2.restored, []); assert.deepEqual(rb2.removed, []);
  assert.equal(readFileSync(join(work, 'src/tasks.js'), 'utf8'), content);
  assert.equal(kernel.ledger(taskId).filter(e => e.type === 'task.rolled_back').length, 1);
});

// --- Delegate / subagents ------------------------------------------------
const delegateWork = () => {
  const work = mkdtempSync(join(tmpdir(), 'autodev-delegate-'));
  writeFileSync(join(work, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }));
  writeFileSync(join(work, 'a.js'), 'export const answer = 42;\n');
  return work;
};
const delegateRun = (script) => {
  const fake = new FakeProvider(GROQ_GPT_OSS_120B, script);
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const tools = new Tools(delegateWork());
  return { fake, kernel, tools, run: () => runTask(kernel, tools, [fake], { goal: 'parent goal' }) };
};

test('delegate: read-only subagent explores, returns summary + evidence, parent ledger records it', async () => {
  const { kernel, run } = delegateRun([
    { action: { tool: 'delegate', args: { goal: 'What is in a.js?' } } },
    { action: { tool: 'read_file', args: { path: 'a.js' } } },
    { action: { tool: 'done', args: { summary: 'a.js exports answer = 42' } } },
    { action: { tool: 'done', args: { summary: 'parent done' } } },
  ]);
  const res = await run();
  assert.equal(res.ok, true);
  const delegated = res.ledger.find(e => e.type === 'task.delegated');
  assert.ok(delegated); assert.equal(delegated.payload.write, false);
  const result = res.ledger.find(e => e.type === 'task.delegation_result');
  assert.equal(result.payload.ok, true);
  assert.equal(result.payload.summary, 'a.js exports answer = 42');
  assert.deepEqual(result.payload.filesRead, ['a.js']);
  assert.ok(result.payload.usageTokens > 0);
  assert.ok(result.payload.evidence.length > 0);
  // Child has its own ledger branch.
  const child = kernel.ledger(result.payload.childTaskId);
  assert.ok(child.some(e => e.type === 'task.completed' && e.payload.parentTaskId === res.taskId));
});

test('delegate: write denied by default, file untouched', async () => {
  const { kernel, tools, run } = delegateRun([
    { action: { tool: 'delegate', args: { goal: 'change a.js' } } },
    { action: { tool: 'apply_patch', args: { path: 'a.js', find: '42', replace: '43' } } },
    { action: { tool: 'done', args: { summary: 'write was denied' } } },
    { action: { tool: 'done', args: { summary: 'parent done' } } },
  ]);
  const res = await run();
  assert.equal(res.ok, true);
  assert.equal(readFileSync(join(tools.root, 'a.js'), 'utf8'), 'export const answer = 42;\n');
  const childId = res.ledger.find(e => e.type === 'task.delegation_result').payload.childTaskId;
  assert.ok(kernel.ledger(childId).some(e => e.type === 'action.failed' && e.payload.code === 'write_denied'));
});

test('delegate: depth cap 1 — subagent cannot delegate', async () => {
  const { kernel, run } = delegateRun([
    { action: { tool: 'delegate', args: { goal: 'outer' } } },
    { action: { tool: 'delegate', args: { goal: 'inner' } } },
    { action: { tool: 'done', args: { summary: 'could not delegate further' } } },
    { action: { tool: 'done', args: { summary: 'parent done' } } },
  ]);
  const res = await run();
  assert.equal(res.ok, true);
  assert.equal(res.ledger.filter(e => e.type === 'task.delegated').length, 1);
  const childId = res.ledger.find(e => e.type === 'task.delegation_result').payload.childTaskId;
  assert.ok(kernel.ledger(childId).some(e => e.type === 'action.failed' && e.payload.code === 'delegate_depth'));
  assert.ok(!kernel.ledger(childId).some(e => e.type === 'task.delegated'));
});

test('delegate: token budget cap stops subagent, parent survives', async () => {
  const { run } = delegateRun([
    { action: { tool: 'delegate', args: { goal: 'read forever', maxSteps: 8, maxTokens: 100 } } },
    { action: { tool: 'read_file', args: { path: 'a.js' } }, usageTokens: 100 },
    { action: { tool: 'done', args: { summary: 'parent done' } } },
  ]);
  const res = await run();
  assert.equal(res.ok, true);
  const result = res.ledger.find(e => e.type === 'task.delegation_result');
  assert.equal(result.payload.ok, false);
  assert.equal(result.payload.budgetExhausted, true);
  assert.match(result.payload.summary, /budget/i);
});

test('delegate: write granted patches; parent rollback deletes subagent changes', async () => {
  const { kernel, tools, run } = delegateRun([
    { action: { tool: 'delegate', args: { goal: 'bump answer', write: true } } },
    { action: { tool: 'apply_patch', args: { path: 'a.js', find: '42', replace: '43' } } },
    { action: { tool: 'done', args: { summary: 'bumped to 43' } } },
    { action: { tool: 'done', args: { summary: 'parent done' } } },
  ]);
  const res = await run();
  assert.equal(res.ok, true);
  assert.match(readFileSync(join(tools.root, 'a.js'), 'utf8'), /43/);
  const rb = rollbackTask(kernel, tools, res.taskId);
  assert.deepEqual(rb.restored, ['a.js']);
  assert.equal(readFileSync(join(tools.root, 'a.js'), 'utf8'), 'export const answer = 42;\n');
});

// --- Plain-language narration ---------------------------------------------

test('narrate: ledger events map to simple human lines, noise maps to null', () => {
  const ev = (type, payload = {}) => ({ type, payload });
  assert.equal(narrate(ev('task.created', { goal: 'Fix it' })), 'Starting: Fix it');
  assert.equal(narrate(ev('model.selected', { provider: 'nvidia/nemotron-3.5-lightning-30b-a3b' })), 'Nemotron is thinking…');
  assert.equal(narrate(ev('model.selected', { provider: 'google/gemini-3.5-flash-lite' })), 'Gemini Flash-Lite is thinking…');
  assert.equal(narrate(ev('action.proposed', { tool: 'read_file', path: 'src/tasks.js' })), 'Reading src/tasks.js');
  assert.equal(narrate(ev('action.proposed', { tool: 'delegate' })), 'Asking a helper to explore…');
  assert.equal(narrate(ev('action.failed', { code: 'patch_anchor' })), "Patch didn't fit, trying another way");
  assert.match(narrate(ev('model.fallback', { from: 'groq/gpt-oss-120b', reason: 'rate_limited' })), /GPT-OSS hit its free limit/);
  assert.equal(narrate(ev('checkpoint', { name: 'verified', state: { testsOk: true } })), 'Tests passed ✓');
  assert.equal(narrate(ev('task.stopped')), 'Stopped — nothing more will change');
  assert.equal(narrate(ev('task.rolled_back', { restored: ['a.js'], removed: ['b.js'] })), 'Rolled back 2 files — changes deleted');
  assert.equal(narrate(ev('checkpoint', { name: 'after-step-0', state: {} })), null);
  assert.equal(narrate(ev('step.completed', { stepId: 'x' })), null);
  assert.equal(narrate(null), null);
});

test('narrate: onEvent fires live, in order, while the task runs', async () => {
  const lines = [];
  const fake = new FakeProvider(GROQ_GPT_OSS_120B, [
    { action: { tool: 'read_file', args: { path: 'a.js' } } },
    { action: { tool: 'apply_patch', args: { path: 'a.js', find: '42', replace: '43' } } },
    { action: { tool: 'done', args: { summary: 'bumped' } } },
  ]);
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const tools = new Tools(delegateWork());
  let linesDuringRun = 0;
  const origCall = fake.call.bind(fake);
  fake.call = async (...a) => { linesDuringRun = lines.length; return origCall(...a); };
  const res = await runTask(kernel, tools, [fake],
    { goal: 'bump answer', onEvent: (text) => lines.push(text) });
  assert.equal(res.ok, true);
  assert.ok(linesDuringRun > 0, 'narration arrived before the task finished');
  const order = ['Starting: bump answer', 'GPT-OSS is thinking…', 'Reading a.js',
    'Editing a.js', 'Changed a.js', 'Checking the work…', 'Tests passed ✓', 'Done ✓ bumped'];
  let at = -1;
  for (const want of order) {
    const i = lines.indexOf(want, at + 1);
    assert.ok(i > at, `missing or out of order: ${want} in ${JSON.stringify(lines)}`);
    at = i;
  }
  const rbLines = [];
  rollbackTask(kernel, tools, res.taskId, (t) => rbLines.push(t));
  assert.deepEqual(rbLines, ['Rolled back 1 file — changes deleted']);
});

test('narrate: helper lines are prefixed in the parent feed', async () => {
  const lines = [];
  const fake = new FakeProvider(GROQ_GPT_OSS_120B, [
    { action: { tool: 'delegate', args: { goal: 'What is in a.js?' } } },
    { action: { tool: 'read_file', args: { path: 'a.js' } } },
    { action: { tool: 'done', args: { summary: 'answer = 42' } } },
    { action: { tool: 'done', args: { summary: 'parent done' } } },
  ]);
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const res = await runTask(kernel, new Tools(delegateWork()), [fake],
    { goal: 'parent goal', onEvent: (t) => lines.push(t) });
  assert.equal(res.ok, true);
  assert.ok(lines.includes('Asking a helper to explore…'), JSON.stringify(lines));
  assert.ok(lines.includes('Helper — reading a.js'), JSON.stringify(lines));
  assert.ok(lines.includes('Helper reported back ✓'), JSON.stringify(lines));
});

// --- Format discipline: tolerant-first salvage + repair -------------------

test('salvage: prose + think tags + fences around an action are accepted', async () => {
  const work = syntheticWork();
  const text = '<think>I should read the file first, then patch it. ' +
    '{"tool":"search","args":{"pattern":"decoy inside think block"}}</think>\n' +
    'Sure! Here is my plan: first I will fix the validation.\n```json\n' +
    JSON.stringify(FIX) + '\n```\nThat should do it, let me know!';
  const fake = new FakeProvider(GROQ_GPT_OSS_120B,
    [{ text }, { text: 'All done now. {"tool":"done","args":{"summary":"fixed"}}' }]);
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const { ok, ledger } = await runTask(kernel, new Tools(work), [fake], { goal: 'Reject empty titles' });
  assert.equal(ok, true);
  assert.equal(fake.calls, 2); // no repair, no rejection for prose
  assert.ok(!ledger.some(e => e.type === 'model.repair_requested'));
  assert.ok(!ledger.some(e => e.type === 'model.fallback'));
  // The decoy action inside the think block was stripped, never executed.
  assert.ok(!ledger.some(e => e.type === 'action.proposed' && e.payload.tool === 'search'));
});

test('salvage: multiple actions in one reply queue and execute in order, one model call', async () => {
  const work = syntheticWork();
  const bundled = 'Reading both files, then patching:\n' +
    '{"tool":"read_file","args":{"path":"src/tasks.js"}}\n' +
    '{"tool":"read_file","args":{"path":"test/tasks.test.js"}}\n' +
    JSON.stringify(FIX) + '\n' +
    '{"tool":"done","args":{"summary":"fixed"}}';
  const fake = new FakeProvider(GROQ_GPT_OSS_120B, [{ text: bundled }]);
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const { ok, ledger } = await runTask(kernel, new Tools(work), [fake], { goal: 'Reject empty titles' });
  assert.equal(ok, true);
  assert.equal(fake.calls, 1); // queued actions cost no extra model calls
  const proposed = ledger.filter(e => e.type === 'action.proposed').map(e => e.payload.tool);
  assert.deepEqual(proposed, ['read_file', 'read_file', 'apply_patch', 'done']);
  const salvaged = ledger.find(e => e.type === 'action.salvaged');
  assert.equal(salvaged.payload.count, 4); assert.equal(salvaged.payload.queued, 3);
});

test('salvage: parseActions extracts all balanced actions, skips prose objects', () => {
  const out = { text: 'note {"unrelated":true} then {"tool":"search","args":{"pattern":"a{b}c"}} ' +
    'and {"tool":"done","args":{}} trailing {broken' };
  assert.deepEqual(parseActions(out).map(a => a.tool), ['search', 'done']);
  assert.deepEqual(parseActions({ text: 'pure prose, no action at all' }), []);
  assert.equal(validateAction({ tool: 'read_file', args: { path: 'x.js' } }), null);
  assert.match(validateAction({ tool: 'apply_patch', args: { path: 'x.js' } }), /args\.find/);
  assert.match(validateAction({ tool: 'explode', args: {} }), /unknown tool "explode"/);
});

test('repair: no-action reply gets one repair re-ask to same provider, then succeeds', async () => {
  const work = syntheticWork();
  const prompts = [];
  const fake = new FakeProvider(GROQ_GPT_OSS_120B, [
    { text: 'I think the bug is in the validation logic. Let me explain at length…' },
    { action: FIX },
    { action: { tool: 'done' } },
  ]);
  const origCall = fake.call.bind(fake);
  fake.call = async (req, opts) => { prompts.push(req.prompt); return origCall(req, opts); };
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const { ok, ledger } = await runTask(kernel, new Tools(work), [fake], { goal: 'Reject empty titles' });
  assert.equal(ok, true);
  assert.equal(fake.calls, 3); // prose + repair + done; same provider throughout
  assert.match(prompts[1], /Your last reply had no valid action/);
  assert.match(prompts[1], /exactly one JSON action, no prose/);
  assert.match(prompts[1], /explain at length/); // truncated original included
  assert.ok(ledger.some(e => e.type === 'model.repair_requested'));
  assert.ok(!ledger.some(e => e.type === 'model.fallback'));
});

test('repair: repair also fails -> malformed fallback to next provider', async () => {
  const work = syntheticWork();
  const groq = new FakeProvider(GROQ_GPT_OSS_120B,
    [{ text: 'prose only' }, { text: 'still prose, sorry' }]);
  const lite = new FakeProvider(GEMINI_FLASH_LITE, [{ action: FIX }, { action: { tool: 'done' } }]);
  const kernel = new Kernel({ providers: [groq.descriptor, lite.descriptor] });
  const { ok, ledger } = await runTask(kernel, new Tools(work), [groq, lite], { goal: 'Reject empty titles' });
  assert.equal(ok, true);
  assert.equal(groq.calls, 2); // original + one repair, then fallback
  assert.ok(ledger.some(e => e.type === 'model.fallback' &&
    e.payload.reason === 'malformed_output' && e.payload.from === groq.descriptor.id));
});

test('feedback: invalid tool/args gets specific feedback, next step debug, task survives', async () => {
  const work = syntheticWork();
  const prompts = [];
  const fake = new FakeProvider(GROQ_GPT_OSS_120B, [
    { text: '{"tool":"apply_patch","args":{"path":"src/tasks.js"}}' }, // missing find/replace
    { text: '{"tool":"explode","args":{}}' }, // unknown tool
    { action: FIX },
    { action: { tool: 'done' } },
  ]);
  const origCall = fake.call.bind(fake);
  fake.call = async (req, opts) => { prompts.push(req.prompt); return origCall(req, opts); };
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const { ok, ledger } = await runTask(kernel, new Tools(work), [fake], { goal: 'Reject empty titles' });
  assert.equal(ok, true);
  assert.equal(fake.calls, 4); // feedback steps, no death, no provider fallback
  assert.ok(!ledger.some(e => e.type === 'model.fallback'));
  const invalid = ledger.filter(e => e.type === 'action.failed' && e.payload.code === 'invalid_action');
  assert.equal(invalid.length, 2);
  assert.match(invalid[0].payload.message, /apply_patch requires args\.find/);
  assert.match(invalid[1].payload.message, /unknown tool "explode"/);
  // The model saw the exact problem + valid tools/schema example.
  assert.match(prompts[1], /apply_patch requires args\.find/);
  assert.match(prompts[1], /Valid tools:/);
  assert.match(prompts[1], /\{"tool":"read_file","args":\{"path":"src\/x\.js"\}\}/);
  assert.match(prompts[2], /unknown tool "explode"/);
  // Steps after invalid actions classify as debug.
  const types = ledger.filter(e => e.type === 'model.selected').map(e => e.payload.taskType);
  assert.deepEqual(types, ['plan', 'debug', 'debug', 'execution']);
});

// --- Efficiency: fewer failed runs, fewer burned calls -------------------
import { repoMap, trimObservation, compactHistory } from '../src/efficiency.js';
const capturePrompts = (fake) => {
  const prompts = []; const orig = fake.call.bind(fake);
  fake.call = async (req, opts) => { prompts.push(req.prompt); return orig(req, opts); };
  return prompts;
};

test('efficiency: repo-map packet in first prompt only, capped, with snippets + test command', async () => {
  const work = syntheticWork();
  const packet = repoMap(new Tools(work), 'Reject empty titles in src/tasks.js', { cap: 500 });
  assert.ok(packet.length <= 520);
  assert.match(packet, /Repo map \(\d+ files, test command: npm test/);
  assert.match(packet, /src\/tasks\.js/);
  assert.match(packet, /title/); // goal-relevant snippet, no exploration needed
  const fake = new FakeProvider(GROQ_GPT_OSS_120B, [{ action: FIX }, { action: { tool: 'done' } }]);
  const prompts = capturePrompts(fake);
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const { ok } = await runTask(kernel, new Tools(work), [fake], { goal: 'Reject empty titles in src/tasks.js' });
  assert.equal(ok, true);
  assert.match(prompts[0], /Repo map/);
  assert.doesNotMatch(prompts[1], /Repo map/); // not re-sent every step
});

test('efficiency: loop detection corrects repeat, stops third identical action', async () => {
  const work = delegateWork();
  const fake = new FakeProvider(GROQ_GPT_OSS_120B, [
    { action: { tool: 'run_tests', args: {} } },
    { action: { tool: 'run_tests', args: {} } }, // repeat -> correction, not executed
    { action: { tool: 'run_tests', args: {} } }, // third -> clean loop stop
    { action: { tool: 'done' } },
  ]);
  const prompts = capturePrompts(fake);
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const res = await runTask(kernel, new Tools(work), [fake], { goal: 'loop test', maxSteps: 8 });
  assert.equal(res.ok, false); assert.equal(res.loopDetected, true);
  assert.equal(fake.calls, 3); // stopped instead of burning remaining steps
  assert.ok(res.ledger.some(e => e.type === 'action.loop_detected'));
  assert.ok(res.ledger.some(e => e.type === 'task.loop_stopped'));
  assert.match(prompts[2], /LOOP: you already did run_tests/);
});

test('efficiency: same failed patch anchor twice -> correction with exact text, third stops', async () => {
  const work = syntheticWork();
  const bad = { tool: 'apply_patch', args: { path: 'src/tasks.js', find: 'nonexistent anchor xyz', replace: 'x' } };
  const fake = new FakeProvider(GROQ_GPT_OSS_120B,
    [{ action: bad }, { action: bad }, { action: bad }, { action: { tool: 'done' } }]);
  const prompts = capturePrompts(fake);
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const res = await runTask(kernel, new Tools(work), [fake], { goal: 'patch loop', maxSteps: 8 });
  assert.equal(res.ok, false); assert.equal(res.loopDetected, true);
  assert.equal(fake.calls, 3);
  assert.match(prompts[2], /LOOP: that exact patch anchor failed 2 times/);
  assert.match(prompts[2], /createTask/); // exact current file text supplied
});

test('efficiency: dedupe cached reads + queued salvaged dupes dropped', async () => {
  const work = delegateWork();
  const bundled = '{"tool":"read_file","args":{"path":"a.js"}}\n' +
    '{"tool":"read_file","args":{"path":"a.js"}}\n' + // queued dupe: dropped
    '{"tool":"search","args":{"pattern":"answer"}}';
  const fake = new FakeProvider(GROQ_GPT_OSS_120B, [
    { text: bundled },
    { action: { tool: 'read_file', args: { path: 'a.js' } } }, // cached, not re-executed
    { action: { tool: 'done', args: { summary: 'seen it' } } },
  ]);
  const prompts = capturePrompts(fake);
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const res = await runTask(kernel, new Tools(work), [fake], { goal: 'read a.js', maxSteps: 8 });
  assert.equal(res.ok, true);
  const proposed = res.ledger.filter(e => e.type === 'action.proposed' && e.payload.tool === 'read_file');
  assert.equal(proposed.length, 2); // bundled dupe never proposed/executed
  assert.ok(res.ledger.some(e => e.type === 'action.deduped' && e.payload.source === 'queue'));
  assert.ok(res.ledger.some(e => e.type === 'action.deduped' && e.payload.source === 'cache'));
  // Queue dupe (1) + cache-served repeat (2) = hard loop correction.
  assert.match(prompts.at(-1), /HARD LOOP CORRECTION/);
});

test('efficiency: cache-served repeats escalate — hard correction at 2, loop stop at 3', async () => {
  const work = delegateWork();
  const read = { action: { tool: 'read_file', args: { path: 'a.js' } } };
  const fake = new FakeProvider(GROQ_GPT_OSS_120B, [
    read, // real read, cached
    read, // deduped repeat 1: cached observation
    read, // deduped repeat 2: hard correction + debug escalation
    read, // deduped repeat 3: clean loop stop
    { action: { tool: 'done' } },
  ]);
  const prompts = capturePrompts(fake);
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const res = await runTask(kernel, new Tools(work), [fake], { goal: 'read a.js', maxSteps: 8 });
  assert.equal(res.ok, false); assert.equal(res.loopDetected, true);
  assert.equal(fake.calls, 4); // stopped instead of re-reading for 8 steps
  const deduped = res.ledger.filter(e => e.type === 'action.deduped' && e.payload.source === 'cache');
  assert.deepEqual(deduped.map(e => e.payload.repeats), [1, 2, 3]);
  assert.ok(res.ledger.some(e => e.type === 'action.loop_detected' &&
    e.payload.source === 'cache' && e.payload.repeats === 2));
  assert.ok(res.ledger.some(e => e.type === 'task.loop_stopped' &&
    e.payload.source === 'cache' && e.payload.dedupedRepeats === 3));
  assert.match(prompts[2], /cached from step 0/); // repeat 1 still gets content
  assert.match(prompts[3], /HARD LOOP CORRECTION/); // repeat 2 escalates
  assert.match(prompts[3], /STOP re-reading/);
});

test('repair: reasoning-only reply demands immediate JSON with raised max_tokens', async () => {
  const work = syntheticWork();
  const fake = new FakeProvider(GROQ_GPT_OSS_120B, [
    { reasoningOnly: true, reasoning: 'long internal monologue…' },
    { action: FIX },
    { action: { tool: 'done' } },
  ]);
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const { ok, ledger } = await runTask(kernel, new Tools(work), [fake], { goal: 'Reject empty titles' });
  assert.equal(ok, true);
  assert.equal(fake.calls, 3); // reasoning-only + repair + done; no fallback
  const repair = ledger.find(e => e.type === 'model.repair_requested');
  assert.equal(repair.payload.reason, 'reasoning_only');
  assert.match(fake.requests[1].req.prompt, /spent its budget reasoning/);
  assert.match(fake.requests[1].req.prompt, /output the JSON action immediately/);
  assert.equal(fake.requests[1].req.maxTokens, 8192); // raised for repair
  assert.ok(!ledger.some(e => e.type === 'model.fallback'));
});

test('adapter: empty content + reasoning is reasoningOnly; max_tokens sent', async () => {
  process.env.GROQ_API_KEY = 'test-key-not-real';
  try {
    let body;
    const fetchFn = async (url, opts) => {
      body = JSON.parse(opts.body);
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({
        choices: [{ message: { content: null, reasoning_content: 'thinking…' }, finish_reason: 'length' }],
        usage: { total_tokens: 512 } }) };
    };
    const out = await new GroqProvider({ fetchFn })
      .call({ system: 's', prompt: 'p', maxTokens: 8192 });
    assert.equal(out.reasoningOnly, true);
    assert.equal(out.text, '');
    assert.equal(out.usageTokens, 512);
    assert.equal(body.max_tokens, 8192);
  } finally { delete process.env.GROQ_API_KEY; }
});

test('efficiency: observation trimming + history compaction cut prompt size', () => {
  const big = Array.from({ length: 500 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n');
  const trimmed = trimObservation('read_file', { content: big });
  assert.ok(trimmed.length <= 3100, `trimmed ${trimmed.length}`);
  assert.match(trimmed, /^1: line 0/); assert.match(trimmed, /lines omitted/);
  assert.match(trimmed, /500: line 499/); // tail kept with line numbers
  const hits = trimObservation('search', { hits: Array.from({ length: 80 }, (_, i) => ({ file: 'a.js', line: i, text: 'hit' })) });
  assert.match(hits, /\+50 more hits/);
  const history = Array.from({ length: 8 }, (_, i) => `step${i} ${'y'.repeat(2000)}\nsecond line`);
  const compact = compactHistory(history);
  assert.ok(compact.length < history.join('\n').length / 3, 'older history one line each');
  assert.match(compact, /step7/); // latest kept full
});

test('efficiency: early done-check auto-runs tests after patch, no model call spent', async () => {
  const work = syntheticWork();
  const fake = new FakeProvider(GROQ_GPT_OSS_120B, [{ action: FIX }, { action: { tool: 'done' } }]);
  const prompts = capturePrompts(fake);
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const { ok, ledger } = await runTask(kernel, new Tools(work), [fake], { goal: 'Reject empty titles' });
  assert.equal(ok, true);
  assert.equal(fake.calls, 2); // patch + done; run_tests never asked of the model
  assert.ok(ledger.some(e => e.type === 'task.auto_verified' && e.payload.testsOk === true));
  assert.match(prompts[1], /Auto-check after patch: tests PASSED/);
  assert.match(prompts[1], /Do not re-read or re-test/);
});

test('efficiency: budget guard warns at 70%, clean stop at cap, checkpoint preserved', async () => {
  const work = delegateWork();
  const fake = new FakeProvider(GROQ_GPT_OSS_120B, [
    { action: { tool: 'read_file', args: { path: 'a.js' } }, usageTokens: 800 },
    { action: { tool: 'search', args: { pattern: 'answer' } }, usageTokens: 800 },
    { action: { tool: 'done' } },
  ]);
  const prompts = capturePrompts(fake);
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const res = await runTask(kernel, new Tools(work), [fake],
    { goal: 'budget test', budgetTokens: 1000, budgetCalls: 10, maxSteps: 8 });
  assert.equal(res.ok, false); assert.equal(res.budgetExhausted, true);
  assert.equal(fake.calls, 2); // third call never burned
  assert.ok(res.ledger.some(e => e.type === 'task.budget_warning'));
  assert.ok(res.ledger.some(e => e.type === 'task.budget_exhausted'));
  assert.ok(res.ledger.some(e => e.type === 'checkpoint' && e.payload.name === 'budget-stop'));
  assert.match(prompts[1], /BUDGET WARNING: 70%/);
  assert.equal(narrate({ type: 'task.budget_warning', payload: {} }),
    'Most of the budget used — wrapping up efficiently');
  assert.equal(narrate({ type: 'task.loop_stopped', payload: {} }),
    'Stopped a loop instead of burning more calls');
});

// --- Rate awareness: warn at 50%, soft-switch at 80%, never block ---
const seedRequests = (log, id, n, at) => { for (let i = 0; i < n; i++) log.recordProviderRequest(id, at); };

test('rate: Nemotron reported ~40/min; warning at 50%, call proceeds', async () => {
  assert.equal(NVIDIA_NEMOTRON.limits.rpm, 40);
  let now = 1_000_000;
  const nemo = new FakeProvider(NVIDIA_NEMOTRON, [{ text: 'ok' }]);
  const k = new Kernel({ providers: [nemo.descriptor], now: () => now });
  seedRequests(k.log, nemo.descriptor.id, 19, now);
  const t = k.createTask('x');
  const out = await k.modelStep(t, { ...step, taskType: 'execution' }, (p) => nemo.call());
  assert.equal(out.providerId, nemo.descriptor.id); // 20th request: warned, not blocked
  const warn = k.ledger(t).find(e => e.type === 'model.rate_warning');
  assert.equal(warn.payload.threshold, 50); assert.equal(warn.payload.count, 20);
  assert.equal(warn.payload.blocking, false);
  assert.match(narrate(warn), /Nemotron at 20 of ~40 requests this minute \(50%\)/);
});

test('rate: at 80% selection switches models until the window resets', async () => {
  let now = 2_000_000;
  const nemo = new FakeProvider(NVIDIA_NEMOTRON, [{ text: 'nemo' }]);
  const lite = new FakeProvider(GEMINI_FLASH_LITE, [{ text: 'lite' }]);
  const k = new Kernel({ providers: [nemo.descriptor, lite.descriptor], now: () => now });
  seedRequests(k.log, nemo.descriptor.id, 32, now); // 32/40 = 80%
  const t = k.createTask('x');
  const call = (p) => byIdOf(nemo, lite)[p.id].call();
  // Execution chain is Nemotron-first; nearing the limit switches to Lite.
  const out = await k.modelStep(t, { ...step, taskType: 'execution' }, call);
  assert.equal(out.providerId, lite.descriptor.id);
  assert.equal(nemo.calls, 0);
  const sw = k.ledger(t).find(e => e.type === 'model.rate_switch');
  assert.equal(sw.payload.provider, nemo.descriptor.id);
  assert.equal(sw.payload.to, lite.descriptor.id);
  assert.equal(sw.payload.count, 32); assert.equal(sw.payload.rpm, 40);
  assert.equal(narrate(sw),
    'Nemotron nearing its per-minute limit — switching models until it resets');
  // Window slides past 60s: Nemotron is first choice again.
  now += 60_001;
  const out2 = await k.modelStep(t, { ...step, taskType: 'execution' }, call);
  assert.equal(out2.providerId, nemo.descriptor.id);
  assert.equal(k.quotaState().find(q => q.provider === nemo.descriptor.id).rate.count, 1);
});

test('rate: sole provider over threshold still runs, never blocked', async () => {
  let now = 3_000_000;
  const nemo = new FakeProvider(NVIDIA_NEMOTRON, [{ text: 'a' }, { text: 'b' }]);
  const k = new Kernel({ providers: [nemo.descriptor], now: () => now });
  seedRequests(k.log, nemo.descriptor.id, 40, now); // at the reported limit
  const t = k.createTask('x');
  const out = await k.modelStep(t, { ...step, taskType: 'execution' }, () => nemo.call());
  assert.equal(out.providerId, nemo.descriptor.id); // 41st request proceeds
  assert.equal(nemo.calls, 1);
  assert.ok(!k.ledger(t).some(e => e.type === 'model.rate_switch'));
  const warn = k.ledger(t).find(e => e.type === 'model.rate_warning');
  assert.equal(warn.payload.threshold, 100); assert.equal(warn.payload.count, 41);
  assert.match(narrate(warn), /past the reported ~40 — heads up, still going/);
});

test('rate: quotaState queryable per provider; window expiry frees count', () => {
  let now = 4_000_000;
  const k = new Kernel({ providers: [NVIDIA_NEMOTRON, GEMINI_FLASH_LITE, GEMINI_FLASH, GROQ_GPT_OSS_120B],
    now: () => now });
  seedRequests(k.log, NVIDIA_NEMOTRON.id, 32, now);
  seedRequests(k.log, GEMINI_FLASH.id, 2, now);
  const state = Object.fromEntries(k.quotaState().map(q => [q.provider, q]));
  assert.equal(state[NVIDIA_NEMOTRON.id].rate.count, 32);
  assert.equal(state[NVIDIA_NEMOTRON.id].rate.percent, 80);
  assert.equal(state[NVIDIA_NEMOTRON.id].rate.level, '80');
  assert.equal(state[GEMINI_FLASH_LITE.id].rate.rpm, 15);
  assert.equal(state[GEMINI_FLASH.id].rate.rpm, 5);
  assert.equal(state[GROQ_GPT_OSS_120B.id].rate.rpm, 10);
  assert.equal(state[GROQ_GPT_OSS_120B.id].dailyTokenLimit, 200_000);
  now += 60_001;
  assert.equal(k.quotaState().find(q => q.provider === NVIDIA_NEMOTRON.id).rate.count, 0);
});

test('rate: repair re-ask counts as a second real request', async () => {
  const work = syntheticWork();
  const groq = new FakeProvider(GROQ_GPT_OSS_120B,
    [{ malformed: true }, { action: FIX }, { action: { tool: 'done' } }]);
  const kernel = new Kernel({ providers: [groq.descriptor] });
  const { ok } = await runTask(kernel, new Tools(work), [groq], { goal: 'Reject empty titles' });
  assert.equal(ok, true);
  assert.equal(groq.calls, 3);
  assert.equal(kernel.quotaState()[0].rate.count, 3); // original + repair + done
});

// --- Model discovery: registry intake, hard gates, quarantine -------
const candidate = (over = {}) => ({
  id: 'acme/acme-coder-1', provider: 'acme', baseUrl: 'https://api.acme.example/v1',
  model: 'acme-coder-1', envKey: 'ACME_API_KEY', free: true,
  dataClasses: ['public', 'private'], limits: { rpm: 20, rpd: 200, tpm: 50_000, tpd: null },
  context: 128_000, tools: true, structured: true, provenRole: 'execution',
  evidenceUrl: 'https://docs.acme.example/free-tier', ...over,
});
const tempRegistry = () => join(mkdtempSync(join(tmpdir(), 'k-reg-')), 'models.json');

test('discovery: hard gates reject paid, no-evidence, http, secret, bad privacy/limits', () => {
  assert.equal(validateCandidate(candidate()).ok, true);
  const bad = [
    [{ free: false }, /free must be true/],
    [{ free: undefined }, /free must be true/],
    [{ evidenceUrl: undefined }, /evidenceUrl/],
    [{ evidenceUrl: 'http://docs.acme.example/x' }, /evidenceUrl/],
    [{ baseUrl: 'http://api.acme.example/v1' }, /baseUrl/],
    [{ baseUrl: 'https://user:pass@api.acme.example/v1' }, /baseUrl/],
    [{ apiKey: 'sk-1234567890abcdefghij' }, /secret|unknown field/],
    [{ envKey: 'nvapi-1234567890abcdef' }, /envKey|secret/],
    [{ dataClasses: ['public', 'everything'] }, /dataClasses/],
    [{ dataClasses: [] }, /dataClasses/],
    [{ limits: null }, /limits/],
    [{ limits: { rpm: null, rpd: null, tpm: null, tpd: null } }, /at least one/],
    [{ provenRole: 'best' }, /provenRole/],
    [{ context: 0 }, /context/],
  ];
  for (const [over, re] of bad) {
    const { ok, errors } = validateCandidate(candidate(over));
    assert.equal(ok, false, JSON.stringify(over));
    assert.ok(errors.some(e => re.test(e)), `${JSON.stringify(over)} -> ${errors}`);
  }
});

test('discovery: integrate writes registry, narrates, dormant without key', () => {
  const registryPath = tempRegistry();
  const log = new EventLog(); const t = 'task-discovery';
  const r = integrateCandidate(candidate(), { registryPath, env: {}, log, taskId: t });
  assert.equal(r.status, 'integrated');
  assert.equal(r.narration, 'New model joined the pool: acme/acme-coder-1');
  assert.equal(r.dormant, true); // no ACME_API_KEY: in pool, never called
  assert.deepEqual(r.chains, ['execution', 'routine']);
  const ev = log.events(t).find(e => e.type === 'model.joined_pool');
  assert.equal(ev.payload.provider, 'acme/acme-coder-1');
  assert.equal(narrate(ev), 'New model joined the pool: acme/acme-coder-1');
  // Dormant descriptor is gated out of selection, not silently used.
  const { chosen, reasons } = selectProvider([r.descriptor],
    { ...step, taskType: 'execution' }, new EventLog());
  assert.equal(chosen, null);
  assert.ok(reasons[0].fail.includes('dormant_no_key'));
  // With the key present the same registry entry is live.
  const [live] = registryDescriptors(registryPath, { ACME_API_KEY: 'x' });
  assert.equal(live.dormant, false); assert.equal(live.discovered, true);
  assert.equal(live.dailyTokenLimit, 400_000); // 200 RPD x ~2k effective
});

test('discovery: duplicate integrate is a no-op', () => {
  const registryPath = tempRegistry();
  assert.equal(integrateCandidate(candidate(), { registryPath, env: {} }).status, 'integrated');
  const again = integrateCandidate(candidate(), { registryPath, env: {} });
  assert.equal(again.status, 'duplicate'); assert.equal(again.integrated, false);
  const renamed = integrateCandidate(candidate({ id: 'acme/other-id' }), { registryPath, env: {} });
  assert.equal(renamed.status, 'duplicate'); // same provider+model
  assert.equal(loadRegistry(registryPath).models.length, 1);
});

test('discovery: registry round-trip; merged pool keeps built-ins first', () => {
  const registryPath = tempRegistry();
  integrateCandidate(candidate(), { registryPath, env: {} });
  const loaded = loadRegistry(registryPath);
  assert.equal(loaded.version, 1); assert.equal(loaded.models[0].id, 'acme/acme-coder-1');
  assert.equal(loaded.models[0].successfulCalls, 0);
  const pool = poolDescriptors({}, registryPath);
  assert.equal(pool[0].id, GEMINI_FLASH_LITE.id); // built-ins merged first
  assert.ok(pool.some(d => d.id === 'acme/acme-coder-1' && d.dormant));
  // livePool: dormant discovery gets no adapter; key present -> adapter.
  assert.ok(!livePool({}, { registryPath }).some(a => a.descriptor.id === 'acme/acme-coder-1'));
  const live = livePool({ ACME_API_KEY: 'x' }, { registryPath });
  const acme = live.find(a => a.descriptor.id === 'acme/acme-coder-1');
  assert.ok(acme); assert.equal(acme.model, 'acme-coder-1'); assert.equal(acme.apiKeyEnv, 'ACME_API_KEY');
});

test('discovery: quarantine fallback-only, promotion appends to role chain', async () => {
  const registryPath = tempRegistry();
  const { descriptor } = integrateCandidate(candidate(), { registryPath, env: { ACME_API_KEY: 'x' } });
  const acme = new FakeProvider(descriptor,
    Array.from({ length: QUARANTINE_SUCCESSES }, () => ({ text: 'ok' })));
  const nemo = new FakeProvider(NVIDIA_NEMOTRON, [{ text: 'nemo' }]);
  const k = new Kernel({ providers: [acme.descriptor, nemo.descriptor] });
  const exec = { ...step, taskType: 'execution' };
  // Quarantined: not in the execution chain, ranked after Nemotron.
  assert.ok(!chainFor(exec, k.providers, k.log).includes(descriptor.id));
  let sel = selectProvider(k.providers, exec, k.log);
  assert.equal(sel.chosen.provider.id, NVIDIA_NEMOTRON.id);
  assert.equal(sel.reasons.find(r => r.provider === descriptor.id).quarantine.active, true);
  // Earn promotion: 5 successful calls as sole provider.
  const solo = new Kernel({ log: k.log, providers: [acme.descriptor] });
  const t = solo.createTask('probation');
  for (let i = 0; i < QUARANTINE_SUCCESSES; i++)
    await solo.modelStep(t, exec, () => acme.call());
  assert.equal(acme.calls, QUARANTINE_SUCCESSES);
  const promoted = solo.ledger(t).find(e => e.type === 'model.promoted');
  assert.ok(promoted); assert.equal(promoted.payload.successfulCalls, QUARANTINE_SUCCESSES);
  assert.match(narrate(promoted), /out of quarantine/);
  const q = solo.quotaState()[0];
  assert.equal(q.successfulCalls, QUARANTINE_SUCCESSES); assert.equal(q.quarantine.active, false);
  // Promoted: appended to execution + routine chains, primaries intact.
  const chain = chainFor(exec, k.providers, k.log);
  assert.equal(chain[0], NVIDIA_NEMOTRON.id);
  assert.equal(chain.at(-1), descriptor.id);
  assert.equal(chainFor({ taskType: 'routine' }, k.providers, k.log).at(-1), descriptor.id);
  sel = selectProvider(k.providers, exec, k.log);
  assert.equal(sel.chosen.provider.id, NVIDIA_NEMOTRON.id); // never displaces primary
  assert.equal(sel.reasons.find(r => r.provider === descriptor.id).chainPosition, chain.length - 1);
});

test('discovery: CLI discover validates, integrates, reports, rejects', () => {
  const dir = mkdtempSync(join(tmpdir(), 'k-discover-'));
  const registryPath = join(dir, 'models.json');
  const file = join(dir, 'candidates.json');
  writeFileSync(file, JSON.stringify([candidate(), candidate({ id: 'acme/paid', model: 'paid', free: false })]));
  const cli = join(here, '../src/cli.js');
  const run = spawnSync(process.execPath, [cli, 'discover', file, '--registry', registryPath],
    { encoding: 'utf8', env: { ...process.env, ACME_API_KEY: '' } });
  assert.equal(run.status, 1); // one rejected
  assert.match(run.stdout, /New model joined the pool: acme\/acme-coder-1/);
  assert.match(run.stdout, /dormant until ACME_API_KEY/);
  assert.match(run.stdout, /acme\/paid rejected: free must be true/);
  assert.equal(loadRegistry(registryPath).models.length, 1);
  const again = spawnSync(process.execPath, [cli, 'discover', file, '--registry', registryPath],
    { encoding: 'utf8', env: { ...process.env, ACME_API_KEY: '' } });
  assert.match(again.stdout, /already in the pool — no-op/);
});

test('discovery: CLI discover bare form (no --registry) takes the file arg', () => {
  const dir = mkdtempSync(join(tmpdir(), 'k-discover-bare-'));
  const registryPath = join(dir, 'models.json');
  const file = join(dir, 'candidates.json');
  writeFileSync(file, JSON.stringify([candidate()]));
  const cli = join(here, '../src/cli.js');
  // Bare form: file is the only arg; AUTODEV_REGISTRY isolates the
  // default registry so the test never touches the real models.json.
  const run = spawnSync(process.execPath, [cli, 'discover', file],
    { encoding: 'utf8', env: { ...process.env, ACME_API_KEY: '', AUTODEV_REGISTRY: registryPath } });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /New model joined the pool: acme\/acme-coder-1/);
  assert.equal(loadRegistry(registryPath).models.length, 1);
});

test('knowledge: digest+slices within 1500-token budget, wired by taskType', async () => {
  for (const t of [null, 'game', 'app', 'website', 'code', 'graphics', 'ui', 'execution'])
    assert.ok(estimateTokens(knowledgeFor(t)) <= 1500, `${t} over budget`);
  assert.match(KNOWLEDGE_DIGEST, /Evidence or it didn't happen/);
  assert.match(knowledgeFor('game'), /GAME SLICE/);
  assert.match(knowledgeFor('ui'), /GRAPHICS SLICE/); // alias
  // All-branches research gates (2026-12-25) with hard numbers.
  assert.match(KNOWLEDGE_DIGEST, /LCP<=2\.5s INP<=200ms CLS<=0\.1/);
  assert.match(KNOWLEDGE_DIGEST, /JS<=170KB/);
  assert.match(KNOWLEDGE_DIGEST, /Netlify rejected/);
  assert.match(knowledgeFor('website'), /5-second test/);
  assert.match(knowledgeFor('landing'), /WEBSITE\/LANDING SLICE/);
  assert.match(knowledgeFor('app'), /6 states/);
  assert.match(knowledgeFor('app'), /192\/512/);
  assert.match(knowledgeFor('desktop'), /DPI 100\/150\/200%/);
  assert.match(knowledgeFor('code'), /Argon2id 19MiB/);
  assert.match(knowledgeFor('backend'), /Idempotency-Key/);
  assert.match(knowledgeFor('cli'), /stdout machine stderr human/);
  for (const t of ['backend', 'cli', 'desktop', 'landing', 'webapp', 'pwa'])
    assert.ok(estimateTokens(knowledgeFor(t)) <= 1500, `${t} over budget`);
  assert.equal(knowledgeFor('nope'), KNOWLEDGE_DIGEST); // unknown -> core only
  assert.deepEqual(Object.keys(KNOWLEDGE_SLICES).sort(), ['app', 'code', 'game', 'graphics', 'website']);
  // Wired: a game task's system prompt carries digest + game slice.
  const dir = mkdtempSync(join(tmpdir(), 'k-know-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }));
  writeFileSync(join(dir, 'x.test.js'), "import {test} from 'node:test'; test('ok',()=>{});\n");
  const fake = new FakeProvider(GROQ_GPT_OSS_120B, [{ action: { tool: 'done', args: { summary: 'ok', noChange: 'Prompt-wiring test only; no file change intended here.' } } }]);
  const k = new Kernel({ providers: [fake.descriptor] });
  const r = await runTask(k, new Tools(dir), [fake], { goal: 'make a game', taskType: 'game', maxSteps: 2 });
  assert.equal(r.ok, true);
  assert.match(fake.requests[0].req.system, /AUTODEV PLAYBOOK/);
  assert.match(fake.requests[0].req.system, /GAME SLICE/);
});


test('foss: ollama local libre route dormant until reachable, no key needed', async () => {
  assert.equal(OLLAMA_LOCAL.libre, true);
  assert.equal(OLLAMA_LOCAL.free, true);
  assert.equal(OLLAMA_LOCAL.dormant, true); // config-visible, never selected blind
  assert.deepEqual(OLLAMA_LOCAL.dataClasses, ['public', 'private', 'sensitive']);
  assert.ok(poolDescriptors({}).some(d => d.id === 'ollama/local' && d.dormant));
  // Dormant = ineligible even for sensitive work it could serve.
  const log = new EventLog();
  const { chosen, reasons } = selectProvider([OLLAMA_LOCAL], { ...step, dataClass: 'sensitive' }, log);
  assert.equal(chosen, null);
  assert.ok(reasons[0].fail.includes('dormant_no_key'));
  // Probe: unreachable -> stays out of live pool; reachable -> joins awake.
  const down = async () => { throw new Error('ECONNREFUSED'); };
  assert.equal(await probeOllama({ fetchFn: down }), false);
  assert.ok(!(await livePoolProbed({}, { fetchFn: down })).some(a => a.descriptor.id === 'ollama/local'));
  const up = async (url) => { assert.match(url, /localhost:11434\/api\/tags$/); return { ok: true }; };
  assert.equal(await probeOllama({ fetchFn: up }), true);
  const pool = await livePoolProbed({}, { fetchFn: up });
  const ollama = pool.find(a => a.descriptor.id === 'ollama/local');
  assert.ok(ollama && ollama.descriptor.dormant === false && ollama.apiKeyEnv === null);
  // No-auth call: no authorization header, OpenAI-compatible shape.
  let seen;
  const p = new OllamaProvider({ fetchFn: async (url, init) => { seen = { url, init };
    return { ok: true, headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content: 'hi' } }], usage: { total_tokens: 3 } }) }; } });
  assert.equal((await p.call({ system: 's', prompt: 'p' })).text, 'hi');
  assert.equal(seen.url, 'http://localhost:11434/v1/chat/completions');
  assert.equal(seen.init.headers.authorization, undefined);
  // OLLAMA_ENABLED=0 never probes.
  assert.ok(!(await livePoolProbed({ OLLAMA_ENABLED: '0' }, { fetchFn: up }))
    .some(a => a.descriptor.id === 'ollama/local'));
});

test('foss: discovery libre/open-weight preference in quarantine ordering', () => {
  const base = { discovered: true, free: true, dataClasses: ['public'], tools: true, structured: true,
    contextTokens: 131072, dailyTokenLimit: null, limits: { rpm: 10 }, provenRole: 'code',
    successfulCalls: 0, quarantineRequired: 5 };
  const prop = { ...base, id: 'acme/prop-1', family: 'acme', libre: false, openWeight: false };
  const libre = { ...base, id: 'acme/libre-1', family: 'acme', libre: true, openWeight: true, license: 'Apache-2.0' };
  const log = new EventLog();
  // Both quarantined (fallback-only): libre orders first.
  const { ranked } = selectProvider([prop, libre], step, log);
  assert.deepEqual(ranked.map(r => r.provider.id), ['acme/libre-1', 'acme/prop-1']);
  // Promoted (quarantine served): appended chain position, libre first,
  // primaries never displaced.
  const promoted = [prop, libre].map(d => ({ ...d, successfulCalls: 5 }));
  const chain = chainFor(step, promoted, null);
  assert.ok(chain.indexOf('acme/libre-1') < chain.indexOf('acme/prop-1'));
  assert.equal(chain[0], NVIDIA_NEMOTRON.id);
  // Candidate gates accept + preserve the FOSS fields, reject junk.
  const c = candidate({ libre: true, openWeight: true, license: 'MIT' });
  assert.equal(validateCandidate(c).ok, true, JSON.stringify(validateCandidate(c).errors));
  assert.equal(validateCandidate(candidate({ libre: 'yes' })).ok, false);
  assert.equal(validateCandidate(candidate({ license: 42 })).ok, false);
  // Digest carries the FOSS-first rule within budget.
  assert.match(KNOWLEDGE_DIGEST, /FOSS-first \(gratis\+libre\)/);
  assert.match(KNOWLEDGE_DIGEST, /check license BEFORE adding/);
  for (const t of ['game', 'app', 'website', 'code', 'graphics'])
    assert.ok(estimateTokens(knowledgeFor(t)) <= 1500, `${t} over budget`);
});

test('self-review: reject -> one repair round -> different-family approve', async () => {
  const work = syntheticWork();
  // Flash authors fix, Nemotron claims done, Groq (diff family) rejects,
  // author repairs (comment patch), claims done, Groq approves.
  const flash = new FakeProvider(GEMINI_FLASH, [{ action: FIX },
    { action: { tool: 'apply_patch', args: { path: 'src/tasks.js',
      find: "input.title.trim() === ''", replace: "input.title.trim().length === 0" } } }]);
  const nemo = new FakeProvider(NVIDIA_NEMOTRON, [
    { action: { tool: 'done' } }, { action: { tool: 'done' } }]);
  const groq = new FakeProvider(GROQ_GPT_OSS_120B, [
    { text: '{"approve":false,"reason":"trim check is opaque"}' },
    { text: '{"approve":true}' }]);
  const kernel = new Kernel({ providers: [flash.descriptor, nemo.descriptor, groq.descriptor] });
  const { ok, ledger } = await runTask(kernel, new Tools(work), [flash, nemo, groq],
    { goal: 'Reject empty titles' }); // review default ON
  assert.equal(ok, true);
  const reviews = ledger.filter(e => e.type === 'task.reviewed');
  assert.equal(reviews.length, 2);
  assert.equal(reviews[0].payload.approve, false);
  assert.equal(reviews[1].payload.approve, true);
  assert.ok(reviews.every(e => e.payload.differentFamily));
  assert.ok(ledger.some(e => e.type === 'task.review_requested' && e.payload.diffBytes > 0));
  // Reviewer actually saw the diff.
  assert.match(groq.requests[0].req.prompt, /Diff \(before -> after\)/);
  assert.match(groq.requests[0].req.prompt, /src\/tasks\.js/);
});

test('self-review: second rejection exhausts the one repair round, not-ok', async () => {
  const work = syntheticWork();
  const flash = new FakeProvider(GEMINI_FLASH, [{ action: FIX }, { action: { tool: 'done' } }]);
  const nemo = new FakeProvider(NVIDIA_NEMOTRON, [{ action: { tool: 'done' } }]);
  const groq = new FakeProvider(GROQ_GPT_OSS_120B, [
    { text: '{"approve":false,"reason":"nope"}' },
    { text: '{"approve":false,"reason":"still nope"}' }]);
  const kernel = new Kernel({ providers: [flash.descriptor, nemo.descriptor, groq.descriptor] });
  const r = await runTask(kernel, new Tools(work), [flash, nemo, groq], { goal: 'Reject empty titles' });
  assert.equal(r.ok, false);
  assert.equal(r.reviewRejected, true);
  assert.ok(r.ledger.some(e => e.type === 'task.review_repair_exhausted'));
});

test('self-review: no different family in pool -> skipped, ledgered, task completes', async () => {
  const work = syntheticWork();
  const fake = new FakeProvider(GROQ_GPT_OSS_120B, [{ action: FIX }, { action: { tool: 'done' } }]);
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const { ok, ledger } = await runTask(kernel, new Tools(work), [fake], { goal: 'Reject empty titles' });
  assert.equal(ok, true);
  assert.ok(ledger.some(e => e.type === 'task.review_skipped'));
  assert.ok(!ledger.some(e => e.type === 'task.reviewed'));
  assert.match(KNOWLEDGE_DIGEST, /Self-review\/visual-QA pre-done/);
});

test('visualqa: contrast, overflow, targets, viewport gates', async () => {
  const { auditHtml, visualQaGate, contrastRatio, parseColor, SCREENSHOT_SPEC } =
    await import('../src/visualqa.js');
  assert.equal(contrastRatio('#000', '#fff'), 21);
  assert.ok(contrastRatio('#39ff7a', '#070a10') >= 4.5);
  assert.deepEqual(parseColor('rgb(57,255,122)'), [57, 255, 122]);
  assert.equal(contrastRatio('banana', '#fff'), null);
  const bad = `<html><head><style>
    .card{width:600px;color:#777777;background:#888888}
    button{height:30px} input{font-size:12px}
    </style></head><body><img src="x.png"><button>Go</button></body></html>`;
  const r = auditHtml(bad);
  assert.equal(r.ok, false);
  for (const code of ['viewport', 'overflow', 'contrast', 'target', 'input-zoom'])
    assert.ok(r.issues.some(i => i.code === code && i.severity === 'fail'), code);
  const good = `<meta name="viewport" content="width=device-width, initial-scale=1">
    <style>body{background:#070a10;color:#f2f7fb}.btn{min-height:48px;color:#070a10;background:#39ff7a}
    input{font-size:16px}</style><img src="x.png" alt="x"><button class="btn">Go</button>`;
  assert.equal(visualQaGate(good).ok, true, JSON.stringify(auditHtml(good).issues));
  assert.equal(SCREENSHOT_SPEC.viewports[0].width, 390);
});

// --- Blockers: delegation loop-stop, usage accounting, 402 gate -----
test('delegate: write delegation ok + tests pass completes done, no run_tests loop', async () => {
  const { fake, run } = delegateRun([
    { action: { tool: 'delegate', args: { goal: 'bump answer', write: true } } },
    { action: { tool: 'apply_patch', args: { path: 'a.js', find: '42', replace: '43' } } },
    { action: { tool: 'done', args: { summary: 'bumped to 43' } } },
    // Parent would loop run_tests forever if asked again — never reached.
    { action: { tool: 'run_tests', args: {} } },
    { action: { tool: 'run_tests', args: {} } },
    { action: { tool: 'run_tests', args: {} } },
  ]);
  const res = await run();
  assert.equal(res.ok, true);
  assert.equal(fake.calls, 3); // delegate + child patch + child done; no parent re-ask
  assert.ok(!res.ledger.some(e => e.type === 'action.proposed' && e.payload.tool === 'run_tests'));
  const auto = res.ledger.find(e => e.type === 'task.auto_verified' && e.payload.via === 'delegation');
  assert.ok(auto); assert.equal(auto.payload.testsOk, true);
  const done = res.ledger.find(e => e.type === 'task.completed');
  assert.equal(done.payload.testsOk, true);
  assert.ok(done.payload.viaDelegation);
  assert.equal(res.summary, 'bumped to 43');
});

test('delegate: read-only delegation ok does NOT auto-complete parent', async () => {
  const { fake, run } = delegateRun([
    { action: { tool: 'delegate', args: { goal: 'What is in a.js?' } } },
    { action: { tool: 'read_file', args: { path: 'a.js' } } },
    { action: { tool: 'done', args: { summary: 'answer = 42' } } },
    { action: { tool: 'done', args: { summary: 'parent decided done' } } },
  ]);
  const res = await run();
  assert.equal(res.ok, true);
  assert.equal(fake.calls, 4); // parent still got its own step after exploration
  assert.equal(res.summary, 'parent decided done');
  assert.ok(!res.ledger.some(e => e.type === 'task.completed' && e.payload.viaDelegation));
});

test('quota: malformed + repair usage ledgered and reconciled, fallback counts burn', async () => {
  const work = syntheticWork();
  const groq = new FakeProvider(GROQ_GPT_OSS_120B,
    [{ malformed: true, usageTokens: 111 }, { malformed: true, usageTokens: 222 }]);
  const lite = new FakeProvider(GEMINI_FLASH_LITE,
    [{ action: FIX, usageTokens: 50 }, { action: { tool: 'done' }, usageTokens: 60 }]);
  const kernel = new Kernel({ providers: [groq.descriptor, lite.descriptor] });
  const res = await runTask(kernel, new Tools(work), [groq, lite], { goal: 'Reject empty titles' });
  assert.equal(res.ok, true);
  const usage = res.ledger.filter(e => e.type === 'model.usage');
  const subcalls = usage.filter(e => e.payload.subcall);
  assert.deepEqual(subcalls.map(e => [e.payload.kind, e.payload.usageTokens]),
    [['malformed_no_action', 111], ['repair', 222]]);
  const groqTotal = usage.find(e => e.payload.kind === 'attempt_total'
    && e.payload.provider === groq.descriptor.id);
  assert.equal(groqTotal.payload.usageTokens, 333);
  assert.equal(groqTotal.payload.outcome, 'malformed_output');
  // Quota reconciled to actual burn, not the 2000-token reservation.
  assert.equal(kernel.log.quotaRow(groq.descriptor.id).reserved, 333);
  // Agent budget total includes the failed provider's burn.
  assert.equal(res.usageTokens, 333 + 50 + 60);
});

test('quota: reasoning-only + repair usage ledgered as subcalls', async () => {
  const work = syntheticWork();
  const fake = new FakeProvider(GROQ_GPT_OSS_120B, [
    { reasoningOnly: true, usageTokens: 321 },
    { action: FIX, usageTokens: 123 },
    { action: { tool: 'done' }, usageTokens: 10 },
  ]);
  const kernel = new Kernel({ providers: [fake.descriptor] });
  const res = await runTask(kernel, new Tools(work), [fake], { goal: 'Reject empty titles' });
  assert.equal(res.ok, true);
  const usage = res.ledger.filter(e => e.type === 'model.usage');
  assert.deepEqual(usage.filter(e => e.payload.subcall)
    .map(e => [e.payload.kind, e.payload.usageTokens]),
    [['reasoning_only', 321], ['repair', 123]]);
  const totals = usage.filter(e => e.payload.kind === 'attempt_total');
  assert.deepEqual(totals.map(e => e.payload.usageTokens), [444, 10]);
  assert.equal(kernel.log.quotaRow(fake.descriptor.id).reserved, 454);
});

test('quota: thrown malformed carrying usage is ledgered + reconciled', async () => {
  const groq = new FakeProvider(GROQ_GPT_OSS_120B, [{ malformedThrow: true, usageTokens: 77 }]);
  const lite = new FakeProvider(GEMINI_FLASH_LITE, [{ text: 'ok', usageTokens: 5 }]);
  const k = new Kernel({ providers: [groq.descriptor, lite.descriptor] });
  const t = k.createTask('x'); k.checkpoint(t, 'start', {});
  const out = await k.modelStep(t, step, (p) => byIdOf(groq, lite)[p.id].call());
  assert.equal(out.providerId, lite.descriptor.id);
  assert.equal(out.usageTokens, 82); // 77 burned malformed + 5 ok
  const total = k.ledger(t).find(e => e.type === 'model.usage'
    && e.payload.provider === groq.descriptor.id);
  assert.equal(total.payload.usageTokens, 77);
  assert.equal(total.payload.outcome, 'malformed_output');
  assert.equal(k.log.quotaRow(groq.descriptor.id).reserved, 77);
});

test('402: payment_required falls back, refunds reservation, parks provider', async () => {
  const groq = new FakeProvider(GROQ_GPT_OSS_120B, [{ paymentRequired: true }]);
  const lite = new FakeProvider(GEMINI_FLASH_LITE, [{ text: 'ok' }]);
  const k = new Kernel({ providers: [groq.descriptor, lite.descriptor] });
  const t = k.createTask('x'); k.checkpoint(t, 'start', {});
  const out = await k.modelStep(t, step, (p) => byIdOf(groq, lite)[p.id].call());
  assert.equal(out.providerId, lite.descriptor.id);
  assert.ok(k.ledger(t).some(e => e.type === 'model.fallback'
    && e.payload.reason === 'payment_required' && e.payload.from === groq.descriptor.id));
  assert.equal(k.log.quotaRow(groq.descriptor.id).reserved, 0); // refunded: nothing billed
  assert.ok(k.log.quotaRow(groq.descriptor.id).cooldown_until > Date.now() + 60 * 60_000);
  assert.match(narrate(k.ledger(t).find(e => e.type === 'model.fallback')),
    /wants a payment method/);
});

test('402: adapter maps HTTP 402 to payment_required; empty content keeps usage', async () => {
  process.env.GROQ_API_KEY = 'test-key-not-a-secret';
  try {
    const fetch402 = async () => ({ ok: false, status: 402, headers: new Headers(),
      json: async () => ({}) });
    await assert.rejects(new GroqProvider({ fetchFn: fetch402 })
      .call({ system: 's', prompt: 'p' }),
      (e) => e.code === 'payment_required' && e.status === 402);
    const fetchEmpty = async () => ({ ok: true, status: 200, headers: new Headers(),
      json: async () => ({ choices: [{ message: { content: null }, finish_reason: 'stop' }],
        usage: { total_tokens: 512 } }) });
    await assert.rejects(new GroqProvider({ fetchFn: fetchEmpty })
      .call({ system: 's', prompt: 'p' }),
      (e) => e.code === 'malformed_output' && e.usageTokens === 512);
  } finally { delete process.env.GROQ_API_KEY; }
});

test('sambanova: registry marks unavailable; selection skips fast even with key', () => {
  const descriptors = registryDescriptors(
    join(here, '../models.json'), { SAMBANOVA_API_KEY: 'present', GROQ_API_KEY: 'present' });
  const samba = descriptors.filter(d => d.provider === 'sambanova');
  assert.equal(samba.length, 2);
  for (const d of samba) {
    assert.equal(d.unavailable, true);
    assert.equal(d.dormant, true);
    assert.match(d.unavailableReason, /402 PAYMENT_METHOD_REQUIRED/);
  }
  // Even if a caller forces dormant:false, the hard gate skips them.
  const forced = samba.map(d => ({ ...d, dormant: false }));
  const log = new EventLog();
  const { chosen, ranked, reasons } = selectProvider(
    [...forced, GROQ_GPT_OSS_120B], { ...step, taskType: 'reasoning' }, log);
  assert.equal(chosen.provider.id, GROQ_GPT_OSS_120B.id);
  assert.ok(ranked.every(r => r.provider.provider !== 'sambanova'));
  for (const d of samba)
    assert.ok(reasons.find(r => r.provider === d.id).fail
      .includes('unavailable_no_payment_route'));
  assert.ok(!chainFor({ taskType: 'reasoning' }, [...forced, GROQ_GPT_OSS_120B], log)
    .some(id => id.startsWith('sambanova/')));
  // Live pool builds no SambaNova adapter, key or not.
  const adapters = livePool({ SAMBANOVA_API_KEY: 'present' },
    { registryPath: join(here, '../models.json') });
  assert.ok(adapters.every(a => a.descriptor.provider !== 'sambanova'));
  // Registry validation: unavailable needs a reason; bogus value rejected.
  assert.equal(validateCandidate(candidate({ availability: 'unavailable' })).ok, false);
  assert.equal(validateCandidate(candidate({ availability: 'maybe' })).ok, false);
  assert.equal(validateCandidate(candidate({ availability: 'unavailable',
    unavailableReason: '402 PAYMENT_METHOD_REQUIRED; no $0 route' })).ok, true);
});

test('fake-done: build task done with empty diff rejected, then patch completes', async () => {
  const work = mkdtempSync(join(tmpdir(), 'autodev-fakedone-'));
  writeFileSync(join(work, 'package.json'), '{"type":"module","scripts":{"test":"node -e \\"process.exit(0)\\""}}');
  writeFileSync(join(work, 'index.html'), '<h1>old</h1>\n');
  const fake = new FakeProvider(GEMINI_FLASH, [
    { action: { tool: 'done', args: { summary: 'styled (lying)' } } },
    { action: { tool: 'apply_patch', args: { path: 'index.html', find: 'old', replace: 'new' } } },
    { action: { tool: 'done', args: { summary: 'styled for real' } } },
  ]);
  const r = await runTask(new Kernel({ providers: [fake.descriptor] }), new Tools(work), [fake],
    { goal: 'Restyle header', taskType: 'graphics', review: false });
  assert.equal(r.ok, true);
  assert.ok(r.ledger.some(e => e.type === 'task.fake_done_rejected'));
  assert.match(readFileSync(join(work, 'index.html'), 'utf8'), /new/);
});

test('fake-done: explicit noChange justification is the only no-diff exit, ledgered', async () => {
  const work = mkdtempSync(join(tmpdir(), 'autodev-nochange-'));
  writeFileSync(join(work, 'package.json'), '{"type":"module","scripts":{"test":"node -e \\"process.exit(0)\\""}}');
  const fake = new FakeProvider(GROQ_GPT_OSS_120B, [
    { action: { tool: 'done', args: { summary: 'already correct',
      noChange: 'Existing implementation already meets the goal; verified by tests.' } } },
  ]);
  const r = await runTask(new Kernel({ providers: [fake.descriptor] }), new Tools(work), [fake],
    { goal: 'Fix it', taskType: 'code', review: false });
  assert.equal(r.ok, true);
  assert.ok(r.ledger.some(e => e.type === 'task.no_change_justified'));
  assert.ok(!r.ledger.some(e => e.type === 'task.fake_done_rejected'));
});

test('fake-done: patch-then-revert (empty net diff) still rejected', async () => {
  const work = mkdtempSync(join(tmpdir(), 'autodev-revert-'));
  writeFileSync(join(work, 'package.json'), '{"type":"module","scripts":{"test":"node -e \\"process.exit(0)\\""}}');
  writeFileSync(join(work, 'a.js'), 'export const x = 1;\n');
  const fake = new FakeProvider(GROQ_GPT_OSS_120B, [
    { action: { tool: 'apply_patch', args: { path: 'a.js', find: 'x = 1', replace: 'x = 2' } } },
    { action: { tool: 'apply_patch', args: { path: 'a.js', find: 'x = 2', replace: 'x = 1' } } },
    { action: { tool: 'done', args: { summary: 'changed it (net zero)' } } },
    { action: { tool: 'done', args: { summary: 'ok fine',
      noChange: 'Reverted after inspection; original was already correct.' } } },
  ]);
  const r = await runTask(new Kernel({ providers: [fake.descriptor] }), new Tools(work), [fake],
    { goal: 'Change x', taskType: 'code', review: false });
  assert.equal(r.ok, true);
  assert.ok(r.ledger.some(e => e.type === 'task.fake_done_rejected'));
});

test('ledger: provider failure detail + status recorded on fallback', async () => {
  const flash = new FakeProvider(GEMINI_FLASH, [{ unavailable: true }]);
  const lite = new FakeProvider(GEMINI_FLASH_LITE, [{ text: 'ok' }]);
  const k = new Kernel({ providers: [flash.descriptor, lite.descriptor] });
  const t = k.createTask('x'); k.checkpoint(t, 'start', {});
  const out = await k.modelStep(t, { ...step, taskType: 'graphics' },
    (p) => byIdOf(flash, lite)[p.id].call());
  assert.equal(out.providerId, lite.descriptor.id);
  const fb = k.ledger(t).find(e => e.type === 'model.fallback');
  assert.equal(fb.payload.reason, 'provider_unavailable');
  assert.match(fb.payload.errorDetail, /unavailable/);
  assert.ok('status' in fb.payload);
});
