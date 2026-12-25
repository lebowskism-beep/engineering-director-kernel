// Autodev kernel core.
// The invention is boring on purpose: an append-only event log, checkpoints,
// idempotent steps, quota reservation before network I/O, provider selection
// under hard gates, and fallback that restarts from the last verified
// checkpoint without duplicating side effects. Evidence or it didn't happen.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';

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
    `);
  }
  append(taskId, type, payload = {}) {
    const ts = nowIso();
    this.db.prepare('INSERT INTO events(ts,task_id,type,payload) VALUES(?,?,?,?)')
      .run(ts, taskId, type, JSON.stringify(payload));
    return { ts, taskId, type, payload };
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
  close() { this.db.close(); }
}

/**
 * Provider descriptor:
 * { id, family, free:true, dataClasses:['public','private','sensitive'],
 *   tools:bool, structured:bool, contextTokens, dailyTokenLimit, quality:{taskType:0..1} }
 * No default model. No proven-model/benchmark gate: unknown quality = neutral.
 */
export function selectProvider(providers, step, log, currentProviderId = null) {
  const reasons = [];
  const eligible = [];
  for (const p of providers) {
    const fail = [];
    if (!p.free) fail.push('not_free');
    if (!p.dataClasses.includes(step.dataClass)) fail.push('data_class');
    if (step.needsTools && !p.tools) fail.push('tools');
    if (step.needsStructured && !p.structured) fail.push('structured');
    if (step.contextTokens > p.contextTokens) fail.push('context');
    const q = log.quotaRow(p.id);
    if (Date.now() < q.cooldown_until) fail.push('cooldown');
    if (p.dailyTokenLimit != null && q.reserved + step.estimatedTokens > p.dailyTokenLimit) fail.push('quota');
    if (fail.length) { reasons.push({ provider: p.id, eligible: false, fail }); continue; }
    const quality = p.quality?.[step.taskType] ?? 0.5; // neutral prior, never exclusion
    const headroom = p.dailyTokenLimit ? 1 - (q.reserved / p.dailyTokenLimit) : 0.5;
    const contextFit = Math.min(1, p.contextTokens / Math.max(1, step.contextTokens * 2));
    const diversity = step.taskType === 'review' && step.authorFamily && p.family !== step.authorFamily ? 0.1 : 0;
    const stickiness = p.id === currentProviderId ? 0.05 : 0;
    const score = quality * 0.5 + headroom * 0.25 + contextFit * 0.15 + diversity + stickiness;
    eligible.push({ provider: p, score, breakdown: { quality, headroom, contextFit, diversity, stickiness } });
    reasons.push({ provider: p.id, eligible: true, score });
  }
  eligible.sort((a, b) => b.score - a.score || a.provider.id.localeCompare(b.provider.id));
  return { chosen: eligible[0] ?? null, ranked: eligible, reasons };
}

export class Kernel {
  constructor({ log = new EventLog(), providers = [], maxFallbacks = 3 } = {}) {
    this.log = log; this.providers = providers; this.maxFallbacks = maxFallbacks;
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
   * Ask a model for one step, with selection, quota reservation, and
   * rate-limit fallback: cool the provider down, pick the next eligible one
   * by the same scoring, restart from the last verified checkpoint.
   * `call(provider)` performs the actual provider request.
   */
  async modelStep(taskId, step, call) {
    let current = null;
    for (let attempt = 0; attempt <= this.maxFallbacks; attempt++) {
      const { chosen, reasons } = selectProvider(this.providers, step, this.log, current);
      if (!chosen) {
        this.log.append(taskId, 'model.no_eligible_provider', { step: step.taskType, reasons });
        throw new KernelError('no_eligible_provider', 'No eligible free provider; state preserved at checkpoint', { reasons });
      }
      const p = chosen.provider; current = p.id;
      this.log.append(taskId, 'model.selected', { provider: p.id, score: chosen.score, breakdown: chosen.breakdown, attempt });
      this.log.reserveQuota(p.id, step.estimatedTokens, p.dailyTokenLimit);
      try {
        const out = await call(p);
        if (out?.usageTokens != null) this.log.reconcileQuota(p.id, out.usageTokens - step.estimatedTokens);
        this.log.append(taskId, 'model.responded', { provider: p.id, usageTokens: out?.usageTokens ?? null });
        return { ...out, providerId: p.id };
      } catch (err) {
        if (err.code === 'rate_limited') {
          this.log.reconcileQuota(p.id, -step.estimatedTokens); // refund: no work was done
          this.log.setCooldown(p.id, err.retryAfterMs ?? 60_000);
          const cp = this.lastCheckpoint(taskId);
          this.log.append(taskId, 'model.fallback', { from: p.id, reason: 'rate_limited', checkpoint: cp?.id ?? null, attempt });
          continue;
        }
        throw err;
      }
    }
    throw new KernelError('fallback_exhausted', 'All eligible providers rate limited; state preserved at checkpoint');
  }
  ledger(taskId) { return this.log.events(taskId); }
}
