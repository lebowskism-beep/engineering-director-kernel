// The boring loop: checkpoint -> model proposes one action -> kernel executes
// it through allowlisted tools -> observation feeds the next prompt ->
// checkpoint -> repeat -> tests are ground truth.
import { KernelError } from './kernel.js';
import { narrate } from './narrate.js';
export { narrate } from './narrate.js';

const SYSTEM = `You are an autonomous coding agent. Reply with exactly one JSON action, no markdown, no prose:
{"tool":"read_file","args":{"path":"src/x.js"}}
{"tool":"search","args":{"pattern":"text"}}
{"tool":"apply_patch","args":{"path":"src/x.js","find":"exact existing text","replace":"new text"}}
{"tool":"run_tests","args":{}}
{"tool":"delegate","args":{"goal":"bounded sub-task","taskType":"execution","maxSteps":4,"maxTokens":10000,"write":false}}
{"tool":"done","args":{"summary":"what you found or did"}}
apply_patch find must match the file exactly once. Read files before patching. Say done only when tests pass.
delegate spawns a bounded subagent (read-only unless write:true; it cannot delegate further). Use it for parallel-style exploration, review, or isolated failure — not sequential coding steps.`;

export function parseAction(out) {
  if (out?.action?.tool) return out.action;
  const text = String(out?.text ?? '').replace(/^\s*```(?:json)?|```\s*$/g, '').trim();
  try { const a = JSON.parse(text); return a?.tool ? a : null; } catch { /* fall through */ }
  // Reasoning models sometimes wrap the action in prose/think tags:
  // extract the first balanced {...} object that parses with a tool.
  for (let i = text.indexOf('{'); i >= 0; i = text.indexOf('{', i + 1)) {
    let depth = 0, inStr = false, esc = false;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === '"') inStr = !inStr;
      else if (!inStr && c === '{') depth++;
      else if (!inStr && c === '}' && --depth === 0) {
        try { const a = JSON.parse(text.slice(i, j + 1)); if (a?.tool) return a; } catch { /* keep scanning */ }
        break;
      }
    }
  }
  return null;
}

const activeDelegates = new WeakMap(); // kernel -> in-flight delegate count (cap 3)

/** Run a task. `onEvent(text, event)` (optional) receives plain-language
 *  narration live, as each ledger event happens — "Reading src/x.js",
 *  "Nemotron is thinking…", "Tests passed ✓". Helper (delegate) lines
 *  are prefixed so the feed stays readable. */
export async function runTask(kernel, tools, adapters, opts) {
  const { goal, onEvent = null, depth = 0 } = opts;
  let { taskId = null } = opts;
  if (!onEvent) return runTaskInner(kernel, tools, adapters, opts);
  const fresh = taskId == null;
  if (fresh) taskId = kernel.createTask(goal);
  const emit = (event) => {
    const text = narrate(event);
    if (text) onEvent(depth > 0 ? `Helper — ${text[0].toLowerCase()}${text.slice(1)}` : text, event);
  };
  if (fresh) emit({ type: 'task.created', payload: { goal } });
  const unsubscribe = kernel.log.subscribe((e) => { if (e.taskId === taskId) emit(e); });
  try { return await runTaskInner(kernel, tools, adapters, { ...opts, taskId }); }
  finally { unsubscribe(); }
}

async function runTaskInner(kernel, tools, adapters, { goal, dataClass = 'public', maxSteps = 8, taskId = null, timeoutMs = 60_000, review = false, signal = null, depth = 0, write = true, budgetTokens = null, taskType = null, parentTaskId = null, onEvent = null }) {
  if (taskId == null) { taskId = kernel.createTask(goal); kernel.checkpoint(taskId, 'start', { goal }); }
  else if (!kernel.ledger(taskId).some(e => e.type === 'checkpoint')) { if (!kernel.ledger(taskId).length) kernel.log.append(taskId, 'task.created', { goal, parentTaskId, depth }); kernel.checkpoint(taskId, 'start', { goal }); }
  else kernel.log.append(taskId, 'task.resumed', { checkpoint: kernel.lastCheckpoint(taskId)?.id ?? null });
  const byId = new Map(adapters.map(a => [a.descriptor.id, a]));
  const history = [];
  let authorFamily = null;
  // Step classification state (routing table decides the model): first
  // step plans, failures turn the next step into debug, routine
  // read/patch steps are execution-layer work (Nemotron's proven role).
  let failures = 0, pendingDebug = false, reviews = 0, usageTokens = 0;
  const filesRead = [];
  const system = SYSTEM + (depth >= 1 ? '\nYou are a subagent: delegate is unavailable to you.' : '') + (!write ? '\nYou are READ-ONLY: apply_patch will be denied. Explore and report via done summary.' : '');

  // Bounded subagent: own task/ledger branch, step+token budget, read-only
  // unless write granted, depth cap 1, max 3 concurrent (execution here is
  // sequential, so the cap is a hard guard), quota/routing inherited via
  // kernel.modelStep, AbortSignal propagates. Failure is isolated: the
  // parent gets an evidence-bearing result, not a dead task.
  async function delegate(args) {
    if (depth >= 1) throw new KernelError('delegate_depth', 'Subagents cannot delegate (depth cap 1)');
    if (!args.goal || typeof args.goal !== 'string') throw new KernelError('delegate_args', 'delegate requires args.goal (string)');
    const active = activeDelegates.get(kernel) ?? 0;
    if (active >= 3) throw new KernelError('delegate_concurrency', 'Delegate concurrency cap (3) reached');
    const childTaskId = kernel.createTask(args.goal);
    const grant = { childTaskId, goal: args.goal, taskType: args.taskType ?? 'execution',
      maxSteps: Math.max(1, Math.min(8, args.maxSteps ?? 4)),
      maxTokens: Math.max(1, args.maxTokens ?? 10_000), write: args.write === true };
    kernel.log.append(taskId, 'task.delegated', grant);
    activeDelegates.set(kernel, active + 1);
    try {
      const r = await runTask(kernel, tools, adapters, { goal: args.goal, dataClass,
        maxSteps: grant.maxSteps, taskId: childTaskId, timeoutMs, signal,
        depth: depth + 1, write: grant.write, budgetTokens: grant.maxTokens,
        taskType: grant.taskType, parentTaskId: taskId, onEvent });
      // Parent rollback must delete subagent changes too: mirror the
      // child's file.changed evidence into the parent ledger.
      for (const e of kernel.ledger(childTaskId))
        if (e.type === 'file.changed' && !kernel.ledger(taskId).some(x => x.type === 'file.changed' && x.payload.path === e.payload.path))
          kernel.log.append(taskId, 'file.changed', { ...e.payload, viaDelegate: childTaskId });
      const result = { childTaskId, ok: r.ok, stopped: r.stopped ?? false,
        budgetExhausted: r.budgetExhausted ?? false, summary: r.summary ?? null,
        usageTokens: r.usageTokens ?? 0, filesRead: r.filesRead ?? [],
        evidence: kernel.ledger(childTaskId).map(e => e.seq) };
      kernel.log.append(taskId, 'task.delegation_result', result);
      return result;
    } catch (err) {
      if (err.code === 'task_stopped') throw err;
      const result = { childTaskId, ok: false, error: err.code ?? 'error', message: err.message,
        summary: `Subagent failed (${err.code ?? 'error'}): ${err.message}`, usageTokens: 0,
        filesRead: [], evidence: kernel.ledger(childTaskId).map(e => e.seq) };
      kernel.log.append(taskId, 'task.delegation_result', result);
      return result;
    } finally { activeDelegates.set(kernel, (activeDelegates.get(kernel) ?? 1) - 1); }
  }

  try {
  for (let i = 0; i < maxSteps; i++) {
    if (signal?.aborted) throw new KernelError('task_stopped', 'Task stopped by user');
    if (budgetTokens != null && usageTokens >= budgetTokens) {
      kernel.log.append(taskId, 'task.budget_exhausted', { budgetTokens, usageTokens, step: i });
      return { taskId, ok: false, budgetExhausted: true, usageTokens, filesRead,
        summary: `Token budget exhausted (${usageTokens}/${budgetTokens}) before finishing. ${history.at(-1) ?? ''}`.trim(),
        ledger: kernel.ledger(taskId) };
    }
    const classification = pendingDebug ? { taskType: 'debug' }
      : i === 0 && !history.length ? { taskType: taskType ?? 'plan' } : { taskType: 'execution' };
    const prompt = `Goal: ${goal}\nFiles: ${tools.listFiles().join(', ')}` +
      (history.length ? `\n\nWhat happened so far:\n${history.join('\n')}` : '') +
      '\n\nNext action (one JSON object only):';
    const step = { ...classification, dataClass, needsTools: true, needsStructured: true,
      contextTokens: Math.ceil(prompt.length / 4) + 2000,
      estimatedTokens: budgetTokens == null ? 2000 : Math.max(1, Math.min(2000, budgetTokens - usageTokens)),
      authorFamily, timeoutMs, signal };
    // Malformed model output is a provider failure: validate() makes the
    // kernel walk up the routing chain from the checkpoint.
    const out = await kernel.modelStep(taskId, step,
      (p, opts) => byId.get(p.id).call({ system, prompt }, opts),
      (o) => parseAction(o) != null);
    usageTokens += out.usageTokens ?? step.estimatedTokens;
    const action = parseAction(out);
    // Author = who wrote the code (apply_patch), for review diversity.
    if (action.tool === 'apply_patch')
      authorFamily = kernel.providers.find(p => p.id === out.providerId)?.family ?? authorFamily;
    kernel.log.append(taskId, 'action.proposed', { tool: action.tool, provider: out.providerId,
      path: action.args?.path ?? null, pattern: action.args?.pattern ?? null });

    if (action.tool === 'done') {
      const summary = action.args?.summary ?? 'done';
      if (!write) { // read-only (sub)agent: nothing to verify, report is the product
        kernel.log.append(taskId, 'task.completed', { testsOk: null, summary, depth, parentTaskId });
        return { taskId, ok: true, summary, usageTokens, filesRead, ledger: kernel.ledger(taskId) };
      }
      const tests = await kernel.runStep(taskId, `verify-${i}`, { tool: 'run_tests', at: i }, () => tools.runTests());
      kernel.checkpoint(taskId, 'verified', { testsOk: tests.result.ok });
      if (!tests.result.ok) {
        // Failed verification escalates: next step reclassifies as debug,
        // whose chain starts at the stronger proven model (e.g. Lite ->
        // Flash). Bounded by maxSteps; logged with reason.
        kernel.log.append(taskId, 'task.failed_verification', { testsOk: false, step: i });
        kernel.log.append(taskId, 'model.escalated', { from: classification.taskType, to: 'debug', reason: 'verification_failed', provider: out.providerId, checkpoint: kernel.lastCheckpoint(taskId)?.id ?? null });
        failures++; pendingDebug = true;
        history.push(`done claimed but tests FAILED:\n${tail(tests.result)}`);
        continue;
      }
      if (review && reviews < 2) {
        // Adversarial review: routing chain starts with a different
        // family than the author when an eligible one exists.
        reviews++;
        const verdict = await kernel.modelStep(taskId,
          { taskType: 'review', dataClass, needsStructured: true,
            contextTokens: step.contextTokens, estimatedTokens: 1000, authorFamily, timeoutMs, signal },
          (p, opts) => byId.get(p.id).call({ system: 'You are an adversarial reviewer. Reply with exactly one JSON object: {"approve":true} or {"approve":false,"reason":"..."}', prompt: `Goal: ${goal}\nHistory:\n${history.join('\n')}\nTests pass. Approve completion?` }, opts),
          (o) => parseVerdict(o) != null);
        const v = parseVerdict(verdict);
        kernel.log.append(taskId, 'task.reviewed', { provider: verdict.providerId, authorFamily, approve: v.approve, reason: v.reason ?? null });
        if (!v.approve) {
          failures++; pendingDebug = true;
          history.push(`reviewer (${verdict.providerId}) rejected completion: ${v.reason ?? 'no reason given'}`);
          continue;
        }
      }
      kernel.log.append(taskId, 'task.completed', { testsOk: true, summary, depth, parentTaskId });
      return { taskId, ok: true, summary, usageTokens, filesRead, ledger: kernel.ledger(taskId) };
    }
    const exec = {
      read_file: () => { filesRead.push(action.args.path); return { content: tools.readFile(action.args.path) }; },
      search: () => ({ hits: tools.search(action.args.pattern) }),
      apply_patch: () => { if (!write) throw new KernelError('write_denied', 'Read-only subagent: apply_patch denied (parent must grant write:true)'); return tools.applyPatch(action.args.path, action.args.find, action.args.replace); },
      run_tests: () => tools.runTests(),
      delegate: () => delegate(action.args ?? {}),
    }[action.tool];
    if (!exec) throw new KernelError('tool_not_allowed', `Tool not allowlisted: ${action.tool}`);
    try {
      const { result, replayed } = await kernel.runStep(taskId, `step-${i}-${action.tool}`, action, exec);
      if (action.tool === 'apply_patch' && !replayed) {
        // Record before-content in the ledger (first touch wins) so
        // rollbackTask can undo exactly this task's changes, even after
        // a process restart. before=null means the task created the file.
        const ch = tools.changesList().find(c => c.path === action.args.path);
        const already = kernel.ledger(taskId).some(e => e.type === 'file.changed' && e.payload.path === action.args.path);
        if (ch && !already) kernel.log.append(taskId, 'file.changed', { path: ch.path, before: ch.before, created: ch.before === null });
      }
      pendingDebug = false;
      history.push(`${action.tool} ${JSON.stringify(action.args)} -> ${replayed ? '(replayed from ledger, not re-executed) ' : ''}${clip(JSON.stringify(result))}`);
    } catch (err) {
      // Tool errors are observations, not task death: the model can correct.
      // Tool errors reclassify the next step as debug (stronger chain).
      kernel.log.append(taskId, 'action.failed', { tool: action.tool, code: err.code ?? 'error', message: err.message });
      failures++; pendingDebug = true;
      history.push(`${action.tool} ${JSON.stringify(action.args)} -> ERROR ${err.code ?? ''}: ${err.message}`);
    }
    kernel.checkpoint(taskId, `after-step-${i}`, { tool: action.tool });
  }
  kernel.log.append(taskId, 'task.step_budget_exhausted', { maxSteps });
  return { taskId, ok: false, usageTokens, filesRead, summary: `Step budget exhausted (${maxSteps}). ${history.at(-1) ?? ''}`.trim(), ledger: kernel.ledger(taskId) };
  } catch (err) {
    if (err.code !== 'task_stopped') throw err;
    // Clean stop at the last checkpoint; changes stay until rollbackTask.
    const cp = kernel.checkpoint(taskId, 'stopped', {});
    kernel.log.append(taskId, 'task.stopped', { checkpoint: cp });
    return { taskId, ok: false, stopped: true, usageTokens, filesRead, summary: 'Stopped by user', ledger: kernel.ledger(taskId) };
  }
}

/** Delete exactly the changes a task made: restore modified files to
 *  their ledger-recorded before-content, remove files it created.
 *  Idempotent — a second rollback changes nothing. */
export function rollbackTask(kernel, tools, taskId, onEvent = null) {
  const events = kernel.ledger(taskId);
  const lastRollback = events.map(e => e.type).lastIndexOf('task.rolled_back');
  const changes = [];
  events.forEach((e, i) => {
    if (e.type === 'file.changed' && i > lastRollback && !changes.some(c => c.path === e.payload.path))
      changes.push({ path: e.payload.path, before: e.payload.before });
  });
  if (!changes.length) {
    onEvent?.('Nothing to roll back — no changes to delete', null);
    return { taskId, restored: [], removed: [], alreadyRolledBack: lastRollback >= 0 };
  }
  const { restored, removed } = tools.rollback(changes);
  const event = kernel.log.append(taskId, 'task.rolled_back', { restored, removed });
  onEvent?.(narrate(event), event);
  return { taskId, restored, removed, alreadyRolledBack: false };
}
export function parseVerdict(out) {
  if (typeof out?.action?.approve === 'boolean') return out.action;
  const text = String(out?.text ?? '').replace(/^\s*```(?:json)?|```\s*$/g, '').trim();
  try { const v = JSON.parse(text); return typeof v?.approve === 'boolean' ? v : null; } catch { return null; }
}
const clip = (s, n = 3000) => s.length > n ? `${s.slice(0, n)}…[clipped]` : s;
const tail = (r) => clip(`${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim(), 2000);
