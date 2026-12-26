// Autodev kernel core.
// The invention is boring on purpose: an append-only event log, checkpoints,
// idempotent steps, quota reservation before network I/O, provider selection
// under hard gates, and fallback that restarts from the last verified
// checkpoint without duplicating side effects. Evidence or it didn't happen.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { ROLE_CHAINS, QUARANTINE_SUCCESSES } from './discovery.js';

export const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
export const nowIso = () => new Date().toISOString();

export class KernelError extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; Object.assign(this, extra); }
}
export class RateLimitError extends KernelError {
  constructor(providerId, retryAfterMs = 60_000) {
    super('rate_limited', `Provider ${providerId} rate limited`);
    this.providerId = providerId; this.retryAfterMs = retryAfterMs;
  }
}
export class TimeoutError extends KernelError {
  constructor(providerId, timeoutMs) {
    super('timeout', `Provider ${providerId} timed out after ${timeoutMs}ms`);
    this.providerId = providerId; this.timeoutMs = timeoutMs;
  }
}
export class MalformedOutputError extends KernelError {
  // usageTokens rides along when the provider reported it: a malformed
  // reply still burned quota and must be ledgered/reconciled (below).
  constructor(providerId, detail = 'unparseable model output', extra = {}) {
    super('malformed_output', `Provider ${providerId}: ${detail}`, extra);
    this.providerId = providerId;
  }
}
// Errors where another eligible provider may succeed. Anything else
// (auth, config, tool misuse) stops cleanly at the checkpoint.
// payment_required (HTTP 402, e.g. SambaNova PAYMENT_METHOD_REQUIRED):
// fall back, refund, long cooldown — $0 rule means we never add a
// payment method to clear it; registry availability gates it earlier.
export const FALLBACK_CODES = new Set(['rate_limited', 'timeout', 'malformed_output', 'quota_exhausted', 'provider_unavailable', 'payment_required']);

/** Append-only event log + derived state, in SQLite. The ledger is the truth. */
export class EventLog {
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events(
        seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, task_id TEXT NOT NULL,
        type TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS steps(
        idempotency_key TEXT PRIMARY KEY, task_id TEXT NOT NULL, step_id TEXT NOT NULL,
        status TEXT NOT NULL, result TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS quota(
        provider_id TEXT PRIMARY KEY, day TEXT NOT NULL, reserved INTEGER NOT NULL DEFAULT 0,
        cooldown_until INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS provider_requests(
        provider_id TEXT NOT NULL, ts_ms INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS provider_requests_window
        ON provider_requests(provider_id, ts_ms);
      CREATE TABLE IF NOT EXISTS provider_successes(
        provider_id TEXT PRIMARY KEY, successful_calls INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL);
    `);
  }
  append(taskId, type, payload = {}) {
    const ts = nowIso();
    this.db.prepare('INSERT INTO events(ts,task_id,type,payload) VALUES(?,?,?,?)')
      .run(ts, taskId, type, JSON.stringify(payload));
    const event = { ts, taskId, type, payload };
    // Live listeners (narration/UI) see events as they happen; a broken
    // listener must never break the ledger.
    for (const fn of this.listeners ?? []) { try { fn(event); } catch { /* ignore */ } }
    return event;
  }
  /** Subscribe to events as they are appended. Returns unsubscribe. */
  subscribe(fn) {
    (this.listeners ??= new Set()).add(fn);
    return () => this.listeners.delete(fn);
  }
  events(taskId) {
    return this.db.prepare('SELECT seq,ts,type,payload FROM events WHERE task_id=? ORDER BY seq')
      .all(taskId).map(r => ({ seq: r.seq, ts: r.ts, type: r.type, payload: JSON.parse(r.payload) }));
  }
  getStep(key) {
    const r = this.db.prepare('SELECT * FROM steps WHERE idempotency_key=?').get(key);
    return r ? { ...r, result: r.result ? JSON.parse(r.result) : null } : null;
  }
  putStep(key, taskId, stepId, status, result = null) {
    this.db.prepare(`INSERT INTO steps(idempotency_key,task_id,step_id,status,result,updated_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(idempotency_key) DO UPDATE SET status=excluded.status,
      result=excluded.result, updated_at=excluded.updated_at`)
      .run(key, taskId, stepId, status, result === null ? null : JSON.stringify(result), nowIso());
  }
  quotaRow(providerId) {
    const day = nowIso().slice(0, 10);
    let r = this.db.prepare('SELECT * FROM quota WHERE provider_id=?').get(providerId);
    if (!r) { this.db.prepare('INSERT INTO quota(provider_id,day) VALUES(?,?)').run(providerId, day); r = { provider_id: providerId, day, reserved: 0, cooldown_until: 0 }; }
    if (r.day !== day) { this.db.prepare('UPDATE quota SET day=?,reserved=0 WHERE provider_id=?').run(day, providerId); r = { ...r, day, reserved: 0 }; }
    return r;
  }
  reserveQuota(providerId, tokens, dailyLimit) {
    const r = this.quotaRow(providerId);
    if (Date.now() < r.cooldown_until) throw new RateLimitError(providerId, r.cooldown_until - Date.now());
    if (dailyLimit != null && r.reserved + tokens > dailyLimit)
      throw new KernelError('quota_exhausted', `${providerId} daily quota would be exceeded`, { providerId });
    this.db.prepare('UPDATE quota SET reserved=reserved+? WHERE provider_id=?').run(tokens, providerId);
    return r.reserved + tokens;
  }
  reconcileQuota(providerId, delta) {
    this.db.prepare('UPDATE quota SET reserved=MAX(0,reserved+?) WHERE provider_id=?').run(delta, providerId);
  }
  setCooldown(providerId, ms) {
    this.quotaRow(providerId);
    this.db.prepare('UPDATE quota SET cooldown_until=? WHERE provider_id=?').run(Date.now() + ms, providerId);
  }
  /** Provider reported its quota gone: make selection see it that way. */
  exhaustQuota(providerId, dailyLimit) {
    this.quotaRow(providerId);
    if (dailyLimit != null)
      this.db.prepare('UPDATE quota SET reserved=MAX(reserved,?) WHERE provider_id=?').run(dailyLimit, providerId);
    else this.setCooldown(providerId, 60 * 60_000);
  }
  /**
   * Per-minute rate awareness (Andrew: stay aware, don't cap; switch
   * models as a limit approaches, until the window resets).
   * Sliding 60s window of actual request timestamps per provider.
   * This layer only counts; selection decides the soft switch. It
   * never blocks a task: a sole provider is always still used. The
   * existing daily quota, cooldown, and 429 fallback are unchanged.
   */
  recordProviderRequest(providerId, at = Date.now()) {
    this.db.prepare('INSERT INTO provider_requests(provider_id,ts_ms) VALUES(?,?)').run(providerId, at);
    return this.providerRate(providerId, null, at).count;
  }
  providerRate(providerId, rpm = null, at = Date.now()) {
    const windowMs = 60_000;
    this.db.prepare('DELETE FROM provider_requests WHERE provider_id=? AND ts_ms<=?')
      .run(providerId, at - windowMs);
    const rows = this.db.prepare(
      'SELECT ts_ms FROM provider_requests WHERE provider_id=? AND ts_ms>? AND ts_ms<=? ORDER BY ts_ms')
      .all(providerId, at - windowMs, at);
    const count = rows.length;
    const percent = rpm ? Math.round((count / rpm) * 100) : null;
    const level = !rpm ? 'unknown'
      : count >= rpm ? 'over' : percent >= 90 ? '90' : percent >= 80 ? '80'
      : percent >= 50 ? '50' : 'ok';
    return { provider: providerId, count, rpm: rpm ?? null, windowMs, percent, level,
      // When the oldest in-window request ages out (display only).
      windowFreesInMs: count ? Math.max(0, rows[0].ts_ms + windowMs - at) : 0 };
  }
  /**
   * Successful-call count per provider: the quarantine ledger for
   * discovered models. Seeded from the registry descriptor so a fresh
   * ledger DB does not reset a model's probation.
   */
  providerSuccesses(providerId, seed = 0) {
    const r = this.db.prepare('SELECT successful_calls FROM provider_successes WHERE provider_id=?').get(providerId);
    if (!r) {
      this.db.prepare('INSERT INTO provider_successes(provider_id,successful_calls,updated_at) VALUES(?,?,?)')
        .run(providerId, seed, nowIso());
      return seed;
    }
    if (seed > r.successful_calls) {
      this.db.prepare('UPDATE provider_successes SET successful_calls=?,updated_at=? WHERE provider_id=?')
        .run(seed, nowIso(), providerId);
      return seed;
    }
    return r.successful_calls;
  }
  recordProviderSuccess(providerId, seed = 0) {
    const next = this.providerSuccesses(providerId, seed) + 1;
    this.db.prepare('UPDATE provider_successes SET successful_calls=?,updated_at=? WHERE provider_id=?')
      .run(next, nowIso(), providerId);
    return next;
  }
  close() { this.db.close(); }
}

/**
 * Provider descriptor:
 * { id, family, free:true, dataClasses:['public','private','sensitive'],
 *   tools:bool, structured:bool, contextTokens, dailyTokenLimit,
 *   limits?:{rpm,rpd,tpm,tpd} (rpm: sliding-window awareness — warn
 *   at 50%, soft-switch to the next chain model at 80% until the
 *   window drops; never blocks a task, sole provider still runs.
 *   dailyTokenLimit + cooldown are the enforced quota) }
 *
 * Model choice is NOT a ranking system. It is a curated routing table:
 * each task type maps to the model already proven for that work in
 * real-world use (evidence in README), as a deterministic preferred-model
 * chain. Hard gates (free/terms, privacy/data class, tool/context fit,
 * quota/health/cooldown) filter the chain; fallback walks to the next
 * eligible model in the chain. No scores, no priors, no default model:
 * a pool member absent from a chain is fallback-only, never excluded.
 */
const FLASH = 'google/gemini-3.8-flash';
const LITE = 'google/gemini-3.5-flash-lite';
const GROQ = 'groq/gpt-oss-120b';
const NEMOTRON = 'nvidia/nemotron-3.5-lightning-30b-a3b';
export const ROUTING = {
  // Agentic/long-horizon coding, terminal debugging, architecture:
  // Gemini 3.8 Flash proven workhorse (Terminal-Bench/SWE-Bench), then
  // Nemotron Lightning (harness-optimized agent execution), then Groq.
  plan: [FLASH, NEMOTRON, GROQ, LITE],
  debug: [FLASH, NEMOTRON, GROQ, LITE],
  // Routine/standard coding: Nemotron is the primary workhorse;
  // Flash is the escalation target on failure (and vice versa above).
  code: [NEMOTRON, FLASH, GROQ, LITE],
  // Agent execution layer — high-volume tool calls, result validation,
  // structured output, subagent delegation, routine agent steps:
  // Nemotron 3.5 Lightning is NVIDIA's proven model for exactly this.
  execution: [NEMOTRON, LITE, GROQ, FLASH],
  routine: [NEMOTRON, LITE, GROQ, FLASH],
  // Reasoning-heavy, tool/function-calling, private/sensitive data:
  // GPT-OSS 120B proven near o4-mini reasoning + strong tool use;
  // also the only sensitive-eligible member (gates enforce that anyway;
  // Nemotron trial terms exclude sensitive data).
  reasoning: [GROQ, FLASH, LITE, NEMOTRON],
  // Summarization/classification: Flash-Lite's proven volume/cost role.
  summarize: [LITE, NEMOTRON, GROQ, FLASH],
  // Graphics/UI/visual code: Flash first — strongest visual+code model
  // in the pool for layout/CSS/canvas judgment; Nemotron executes the
  // house design system (agent.js GRAPHICS_SYSTEM) second. Graphics
  // parity = same tokens/templates/beauty gate Frink codes from
  // (autodev-graphics-pack DESIGN.md/PROMPTS.md), model executes.
  graphics: [FLASH, NEMOTRON, GROQ, LITE],
  // Review is author-relative; see reviewChain().
};
export function reviewChain(authorFamily) {
  if (authorFamily === 'gemini') return [GROQ, NEMOTRON, FLASH, LITE];
  if (authorFamily === 'gpt-oss') return [FLASH, LITE, NEMOTRON, GROQ];
  if (authorFamily === 'nemotron') return [FLASH, GROQ, LITE, NEMOTRON];
  return [FLASH, GROQ, LITE, NEMOTRON];
}
const TASK_ALIASES = { implement: 'code', architect: 'plan', 'test-write': 'code', classify: 'summarize', compact: 'summarize', design: 'graphics', ui: 'graphics', visual: 'graphics' };

/** Normalize a step's classification. Unknown data class defaults to
 *  sensitive (safest gate); unknown task type routes as routine. */
export function classifyStep(step = {}) {
  const taskType = TASK_ALIASES[step.taskType] ?? step.taskType ?? 'routine';
  return {
    taskType: ROUTING[taskType] || taskType === 'review' ? taskType : 'routine',
    dataClass: step.dataClass ?? 'sensitive',
    contextTokens: step.contextTokens ?? 4000,
    estimatedTokens: step.estimatedTokens ?? 2000,
    needsTools: step.needsTools ?? false,
    needsStructured: step.needsStructured ?? false,
    authorFamily: step.authorFamily ?? null,
    timeoutMs: step.timeoutMs,
  };
}
/** Quarantine state for a discovered model (fallback-only probation). */
export function quarantineState(p, log) {
  if (!p.discovered) return null;
  const required = p.quarantineRequired ?? QUARANTINE_SUCCESSES;
  const successfulCalls = log.providerSuccesses(p.id, p.successfulCalls ?? 0);
  return { active: successfulCalls < required, successfulCalls, required,
    remaining: Math.max(0, required - successfulCalls) };
}

/**
 * Effective chain: the curated proven chain, with promoted discovered
 * models appended by proven role (never displacing primaries).
 * Quarantined discoveries are NOT in the chain — fallback-only until
 * their first QUARANTINE_SUCCESSES successful calls.
 */
export function chainFor(step, providers = [], log = null) {
  const c = classifyStep(step);
  const base = c.taskType === 'review' ? reviewChain(c.authorFamily) : ROUTING[c.taskType];
  const appended = providers.filter(p => p.discovered && !p.unavailable && !base.includes(p.id)
    && (ROLE_CHAINS[p.provenRole] ?? []).includes(c.taskType)
    && !(log && quarantineState(p, log).active)
    && !(!log && (p.successfulCalls ?? 0) < (p.quarantineRequired ?? QUARANTINE_SUCCESSES)))
    // FOSS preference: libre/open-weight discoveries first, stable
    // within tier; primaries are never displaced either way.
    .sort((a, b) => ((b.libre || b.openWeight) ? 1 : 0) - ((a.libre || a.openWeight) ? 1 : 0))
    .map(p => p.id);
  return [...base, ...appended];
}

export function selectProvider(providers, rawStep, log, now = Date.now()) {
  const step = classifyStep(rawStep);
  const chain = chainFor(step, providers, log);
  const quarantine = new Map(providers.map(p => [p.id, quarantineState(p, log)]));
  const position = (p) => {
    const i = chain.indexOf(p.id);
    if (i !== -1) return i;
    // Unlisted = fallback-only; quarantined discoveries go last of
    // all. Within each tier libre/open-weight models order first
    // (FOSS preference in quarantine ordering).
    const tier = (quarantine.get(p.id)?.active ? 2 : 0) + ((p.libre || p.openWeight) ? 0 : 1);
    return chain.length + tier * (providers.length + 1) + providers.indexOf(p);
  };
  const reasons = [];
  const eligible = [];
  for (const p of providers) {
    const fail = [];
    if (!p.free) fail.push('not_free');
    // Unavailable (e.g. 402 payment-method-required, no $0 route):
    // hard gate even if dormant was forced false by a caller — routing
    // skips it fast, zero wasted calls.
    if (p.unavailable) fail.push('unavailable_no_payment_route');
    if (p.dormant) fail.push('dormant_no_key');
    if (!p.dataClasses.includes(step.dataClass)) fail.push('data_class');
    if (step.needsTools && !p.tools) fail.push('tools');
    if (step.needsStructured && !p.structured) fail.push('structured');
    if (step.contextTokens > p.contextTokens) fail.push('context');
    const q = log.quotaRow(p.id);
    if (Date.now() < q.cooldown_until) fail.push('cooldown');
    if (p.dailyTokenLimit != null && q.reserved + step.estimatedTokens > p.dailyTokenLimit) fail.push('quota');
    // Rate awareness: at >=80% of the reported per-minute limit the
    // provider is soft-skipped in favour of the next chain model
    // until its sliding window drops back below the threshold. It is
    // NOT a fail condition: if every eligible provider is nearing its
    // limit (or it is the only one), the chain order decides and the
    // task proceeds — rpm never blocks work.
    const rate = log.providerRate(p.id, p.limits?.rpm ?? null, now);
    const rateSkip = rate.rpm != null && rate.count >= Math.ceil(rate.rpm * 0.8);
    const qz = quarantine.get(p.id);
    if (fail.length) { reasons.push({ provider: p.id, eligible: false, fail, chainPosition: position(p), rate, quarantine: qz }); continue; }
    eligible.push({ provider: p, chainPosition: position(p), rate, rateSkip, quarantine: qz });
    reasons.push({ provider: p.id, eligible: true, chainPosition: position(p), rate, rateSkip, quarantine: qz });
  }
  eligible.sort((a, b) => a.chainPosition - b.chainPosition);
  const fresh = eligible.filter(e => !e.rateSkip);
  const ranked = fresh.length ? [...fresh, ...eligible.filter(e => e.rateSkip)] : eligible;
  const chosen = ranked[0] ?? null;
  // Providers passed over purely for rate, ahead of the chosen one:
  // the modelStep ledgers/narrates the switch from these.
  const rateSwitchedFrom = chosen && fresh.length
    ? eligible.filter(e => e.rateSkip && e.chainPosition < chosen.chainPosition)
        .map(e => ({ provider: e.provider.id, count: e.rate.count, rpm: e.rate.rpm,
          percent: e.rate.percent, windowFreesInMs: e.rate.windowFreesInMs }))
    : [];
  return { chosen, ranked, reasons, classification: step, chain, rateSwitchedFrom };
}

export class Kernel {
  constructor({ log = new EventLog(), providers = [], maxFallbacks = 3, now = () => Date.now() } = {}) {
    this.log = log; this.providers = providers; this.maxFallbacks = maxFallbacks; this.now = now;
  }
  /**
   * Record one actual provider request in the sliding window and warn
   * (ledger + narration) when it crosses 50/80/90/100% of the reported
   * per-minute limit (50% heads-up; 80%+ also, for sole-provider
   * runs selection couldn't switch away from). Always returns.
   * Extra requests inside one modelStep (repair re-ask) report through
   * the noteRequest callback modelStep hands to call().
   */
  noteProviderRequest(taskId, provider, at = this.now()) {
    const p = typeof provider === 'string'
      ? this.providers.find(x => x.id === provider) ?? { id: provider } : provider;
    const before = this.log.providerRate(p.id, p.limits?.rpm ?? null, at).count;
    this.log.recordProviderRequest(p.id, at);
    const rate = this.log.providerRate(p.id, p.limits?.rpm ?? null, at);
    if (rate.rpm) {
      const crossed = [50, 80, 90, 100]
        .filter(pct => before < Math.ceil(rate.rpm * pct / 100) && rate.count >= Math.ceil(rate.rpm * pct / 100));
      if (rate.count > rate.rpm && !crossed.includes(100)) crossed.push(100); // past reported limit: keep warning
      if (crossed.length)
        this.log.append(taskId, 'model.rate_warning', { provider: p.id, count: rate.count,
          rpm: rate.rpm, percent: rate.percent, threshold: Math.max(...crossed),
          windowMs: rate.windowMs, blocking: false });
    }
    return rate;
  }
  /** Queryable quota + rate state per provider, for terminal display. */
  quotaState(at = this.now()) {
    return this.providers.map(p => {
      const q = this.log.quotaRow(p.id);
      return { provider: p.id, family: p.family ?? null,
        dailyReservedTokens: q.reserved, dailyTokenLimit: p.dailyTokenLimit ?? null,
        cooldownUntil: q.cooldown_until || null,
        rate: this.log.providerRate(p.id, p.limits?.rpm ?? null, at),
        successfulCalls: this.log.providerSuccesses(p.id, p.successfulCalls ?? 0),
        quarantine: quarantineState(p, this.log), dormant: p.dormant ?? false,
        unavailable: p.unavailable ?? false,
        unavailableReason: p.unavailableReason ?? null };
    });
  }
  createTask(goal) {
    const taskId = randomUUID();
    this.log.append(taskId, 'task.created', { goal });
    return taskId;
  }
  checkpoint(taskId, name, state = {}) {
    const id = `${name}:${sha256(JSON.stringify(state)).slice(0, 12)}`;
    this.log.append(taskId, 'checkpoint', { id, name, state });
    return id;
  }
  lastCheckpoint(taskId) {
    const evs = this.log.events(taskId).filter(e => e.type === 'checkpoint');
    return evs.length ? evs[evs.length - 1].payload : null;
  }
  /**
   * Run one idempotent step. If the same idempotency key already completed,
   * return the recorded result without re-executing side effects.
   */
  async runStep(taskId, stepId, request, fn) {
    const key = sha256(`${taskId}|${stepId}|${JSON.stringify(request)}`);
    const prior = this.log.getStep(key);
    if (prior?.status === 'completed') {
      this.log.append(taskId, 'step.replayed', { stepId, key });
      return { result: prior.result, replayed: true, key };
    }
    this.log.putStep(key, taskId, stepId, 'running');
    this.log.append(taskId, 'step.started', { stepId, key });
    try {
      const result = await fn();
      this.log.putStep(key, taskId, stepId, 'completed', result ?? null);
      this.log.append(taskId, 'step.completed', { stepId, key });
      return { result, replayed: false, key };
    } catch (err) {
      this.log.putStep(key, taskId, stepId, 'failed');
      this.log.append(taskId, 'step.failed', { stepId, key, code: err.code ?? 'error', message: err.message });
      throw err;
    }
  }
  /**
   * Ask a model for one step, with selection, quota reservation, timeout,
   * output validation, and fallback: on a transient provider failure
   * (rate limit, timeout, malformed output, quota gone, provider down)
   * walk to the next eligible model in the task's routing chain and restart from
   * the last verified checkpoint. A provider is never retried within one
   * step. `call(provider, {signal})` performs the request;
   * `validate(out)` returning false marks the output malformed.
   */
  async modelStep(taskId, rawStep, call, validate = null) {
    const userSignal = rawStep?.signal ?? null;
    if (userSignal?.aborted) throw new KernelError('task_stopped', 'Task stopped by user; state preserved at checkpoint');
    const tried = new Set(); let lastErr = null;
    let priorUsageTokens = 0; // actual usage burned by failed attempts
    let step = classifyStep(rawStep);
    for (let attempt = 0; attempt <= this.maxFallbacks; attempt++) {
      const pool = this.providers.filter(p => !tried.has(p.id));
      const { chosen, reasons, classification, chain, rateSwitchedFrom } =
        selectProvider(pool, step, this.log, this.now());
      if (!chosen) {
        this.log.append(taskId, 'model.no_eligible_provider', { step: step.taskType, classification, reasons, tried: [...tried] });
        if (lastErr) throw new KernelError('fallback_exhausted',
          `All eligible providers failed (${lastErr.code}); state preserved at checkpoint`, { reasons, cause: lastErr.code });
        throw new KernelError('no_eligible_provider', 'No eligible free provider; state preserved at checkpoint', { reasons });
      }
      const p = chosen.provider; tried.add(p.id);
      // Quota accounting: every real call gets a model.usage ledger
      // event — success, malformed, reasoning-only, repair sub-calls,
      // thrown errors carrying usage. Sub-calls report via noteUsage
      // (kind-tagged components); each attempt closes with one
      // kind:'attempt_total' event. Sum attempt_total events only.
      const subUsage = [];
      const noteUsage = (u = {}) => {
        const tokens = typeof u.usageTokens === 'number' ? u.usageTokens : null;
        subUsage.push({ kind: u.kind ?? 'subcall', usageTokens: tokens });
        this.log.append(taskId, 'model.usage', { provider: p.id,
          kind: u.kind ?? 'subcall', usageTokens: tokens, subcall: true,
          estimatedTokens: step.estimatedTokens, attempt });
      };
      const attemptUsage = (reported) => {
        if (subUsage.length) {
          const known = subUsage.filter(u => u.usageTokens != null);
          return known.length ? known.reduce((a, u) => a + u.usageTokens, 0) : null;
        }
        return typeof reported === 'number' ? reported : null;
      };
      let callAttempted = false;
      for (const from of rateSwitchedFrom)
        this.log.append(taskId, 'model.rate_switch', { ...from, to: p.id,
          threshold: 80, windowMs: 60_000, blocking: false });
      this.log.append(taskId, 'model.selected', { provider: p.id, taskType: step.taskType,
        chainPosition: chosen.chainPosition, chain, classification, attempt,
        gateReasons: reasons.filter(r => !r.eligible) });
      let reserved = false;
      try {
        this.log.reserveQuota(p.id, step.estimatedTokens, p.dailyTokenLimit); reserved = true;
        // Awareness: count the request before network I/O (a failed
        // call still hit the provider). Warns at thresholds; the call
        // proceeds — selection already soft-switched if it could.
        this.noteProviderRequest(taskId, p);
        const timeoutMs = step.timeoutMs ?? 60_000;
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const signal = userSignal ? AbortSignal.any([timeoutSignal, userSignal]) : timeoutSignal;
        callAttempted = true;
        const pending = Promise.resolve().then(() => call(p, { signal,
          noteRequest: () => this.noteProviderRequest(taskId, p), noteUsage }));
        pending.catch(() => {}); // a timed-out/stopped call may still settle later
        const out = await Promise.race([pending, new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(userSignal?.aborted
            ? new KernelError('task_stopped', 'Task stopped by user; state preserved at checkpoint')
            : new TimeoutError(p.id, timeoutMs)), { once: true }))]);
        if (validate && !validate(out))
          throw new MalformedOutputError(p.id, 'output failed validation',
            { usageTokens: attemptUsage(out?.usageTokens) });
        const actualUsage = attemptUsage(out?.usageTokens);
        if (actualUsage != null) this.log.reconcileQuota(p.id, actualUsage - step.estimatedTokens);
        this.log.append(taskId, 'model.usage', { provider: p.id, kind: 'attempt_total',
          usageTokens: actualUsage, outcome: 'ok', subcalls: subUsage,
          estimatedTokens: step.estimatedTokens, attempt });
        this.log.append(taskId, 'model.responded', { provider: p.id, usageTokens: actualUsage,
          rate: this.log.providerRate(p.id, p.limits?.rpm ?? null, this.now()) });
        // Quarantine ledger: count the successful call; at the
        // threshold a discovered model is promoted to its proven-role
        // chain position (appended, primaries untouched).
        const successes = this.log.recordProviderSuccess(p.id, p.successfulCalls ?? 0);
        p.successfulCalls = successes;
        try { p.onSuccessfulCall?.(successes); } catch { /* registry persistence is best-effort */ }
        if (p.discovered && successes === (p.quarantineRequired ?? QUARANTINE_SUCCESSES))
          this.log.append(taskId, 'model.promoted', { provider: p.id, provenRole: p.provenRole,
            successfulCalls: successes, chains: ROLE_CHAINS[p.provenRole] ?? [] });
        // usageTokens returned = this attempt + failed attempts before
        // it, so the agent budget counts malformed/repair burn too.
        return { ...out, providerId: p.id, classification: step,
          providerUsageTokens: actualUsage, priorUsageTokens,
          usageTokens: (actualUsage ?? 0) + priorUsageTokens || out?.usageTokens || null };
      } catch (err) {
        // Ledger + reconcile usage even when the call failed: malformed
        // and reasoning-only replies burned real tokens. Unknown usage
        // is recorded as null (reservation stands, see below).
        const actualUsage = callAttempted ? attemptUsage(err.usageTokens) : null;
        if (callAttempted)
          this.log.append(taskId, 'model.usage', { provider: p.id, kind: 'attempt_total',
            usageTokens: actualUsage, outcome: err.code ?? 'error', subcalls: subUsage,
            errorDetail: String(err.message ?? '').slice(0, 500), status: err.status ?? null,
            estimatedTokens: step.estimatedTokens, attempt });
        if (reserved && actualUsage != null)
          this.log.reconcileQuota(p.id, actualUsage - step.estimatedTokens);
        priorUsageTokens += actualUsage ?? 0;
        if (!FALLBACK_CODES.has(err.code)) throw err;
        lastErr = err;
        // Malformed output escalates: the retry walks up the chain to
        // the next (stronger, for routine chains) eligible model from
        // the checkpoint. Simple rule, bounded by maxFallbacks.
        if (err.code === 'malformed_output')
          this.log.append(taskId, 'model.escalated', { reason: err.code, provider: p.id,
            taskType: step.taskType, checkpoint: this.lastCheckpoint(taskId)?.id ?? null, attempt });
        // Refund only when no work could have been billed. Timeout and
        // malformed output may have burned tokens: reservation stands.
        if (reserved && actualUsage == null && ['rate_limited', 'quota_exhausted', 'provider_unavailable', 'payment_required'].includes(err.code))
          this.log.reconcileQuota(p.id, -step.estimatedTokens);
        if (err.code === 'rate_limited') this.log.setCooldown(p.id, err.retryAfterMs ?? 60_000);
        if (err.code === 'quota_exhausted') this.log.exhaustQuota(p.id, p.dailyTokenLimit);
        // 402: no payment route under $0 — park it for a day in this
        // ledger; persistent exclusion lives in registry availability.
        if (err.code === 'payment_required') this.log.setCooldown(p.id, err.retryAfterMs ?? 24 * 60 * 60_000);
        // Health gate: don't immediately reselect a provider that just
        // timed out, garbled, or went down on the very next step.
        if (['timeout', 'malformed_output', 'provider_unavailable'].includes(err.code))
          this.log.setCooldown(p.id, err.retryAfterMs ?? 30_000);
        const cp = this.lastCheckpoint(taskId);
        this.log.append(taskId, 'model.fallback', { from: p.id, reason: err.code, taskType: step.taskType, chainPosition: chosen.chainPosition, checkpoint: cp?.id ?? null, attempt,
          errorDetail: String(err.message ?? '').slice(0, 500), status: err.status ?? null });
      }
    }
    throw new KernelError('fallback_exhausted', 'Fallback budget exhausted; state preserved at checkpoint', { cause: lastErr?.code });
  }
  ledger(taskId) { return this.log.events(taskId); }
}
