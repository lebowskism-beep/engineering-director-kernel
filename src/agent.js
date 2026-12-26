// The boring loop: checkpoint -> model proposes one action -> kernel executes
// it through allowlisted tools -> observation feeds the next prompt ->
// checkpoint -> repeat -> tests are ground truth.
import { KernelError } from './kernel.js';

const SYSTEM = `You are an autonomous coding agent. Reply with exactly one JSON action, no markdown, no prose:
{"tool":"read_file","args":{"path":"src/x.js"}}
{"tool":"search","args":{"pattern":"text"}}
{"tool":"apply_patch","args":{"path":"src/x.js","find":"exact existing text","replace":"new text"}}
{"tool":"run_tests","args":{}}
{"tool":"done","args":{}}
apply_patch find must match the file exactly once. Read files before patching. Say done only when tests pass.`;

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

export async function runTask(kernel, tools, adapters, { goal, dataClass = 'public', maxSteps = 8, taskId = null, timeoutMs = 60_000, review = false, signal = null }) {
  if (taskId == null) { taskId = kernel.createTask(goal); kernel.checkpoint(taskId, 'start', { goal }); }
  else if (!kernel.ledger(taskId).length) { kernel.log.append(taskId, 'task.created', { goal }); kernel.checkpoint(taskId, 'start', { goal }); }
  else kernel.log.append(taskId, 'task.resumed', { checkpoint: kernel.lastCheckpoint(taskId)?.id ?? null });
  const byId = new Map(adapters.map(a => [a.descriptor.id, a]));
  const history = [];
  let authorFamily = null;
  // Step classification state (routing table decides the model): first
  // step plans, failures turn the next step into debug, routine
  // read/patch steps are execution-layer work (Nemotron's proven role).
  let failures = 0, pendingDebug = false, reviews = 0;

  try {
  for (let i = 0; i < maxSteps; i++) {
    if (signal?.aborted) throw new KernelError('task_stopped', 'Task stopped by user');
    const classification = i === 0 && !history.length
      ? { taskType: 'plan' }
      : pendingDebug ? { taskType: 'debug' } : { taskType: 'execution' };
    const prompt = `Goal: ${goal}\nFiles: ${tools.listFiles().join(', ')}` +
      (history.length ? `\n\nWhat happened so far:\n${history.join('\n')}` : '') +
      '\n\nNext action (one JSON object only):';
    const step = { ...classification, dataClass, needsTools: true, needsStructured: true,
      contextTokens: Math.ceil(prompt.length / 4) + 2000, estimatedTokens: 2000,
      authorFamily, timeoutMs, signal };
    // Malformed model output is a provider failure: validate() makes the
    // kernel walk up the routing chain from the checkpoint.
    const out = await kernel.modelStep(taskId, step,
      (p, opts) => byId.get(p.id).call({ system: SYSTEM, prompt }, opts),
      (o) => parseAction(o) != null);
    const action = parseAction(out);
    // Author = who wrote the code (apply_patch), for review diversity.
    if (action.tool === 'apply_patch')
      authorFamily = kernel.providers.find(p => p.id === out.providerId)?.family ?? authorFamily;
    kernel.log.append(taskId, 'action.proposed', { tool: action.tool, provider: out.providerId });

    if (action.tool === 'done') {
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
      kernel.log.append(taskId, 'task.completed', { testsOk: true });
      return { taskId, ok: true, ledger: kernel.ledger(taskId) };
    }
    const exec = {
      read_file: () => ({ content: tools.readFile(action.args.path) }),
      search: () => ({ hits: tools.search(action.args.pattern) }),
      apply_patch: () => tools.applyPatch(action.args.path, action.args.find, action.args.replace),
      run_tests: () => tools.runTests(),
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
  return { taskId, ok: false, ledger: kernel.ledger(taskId) };
  } catch (err) {
    if (err.code !== 'task_stopped') throw err;
    // Clean stop at the last checkpoint; changes stay until rollbackTask.
    const cp = kernel.checkpoint(taskId, 'stopped', {});
    kernel.log.append(taskId, 'task.stopped', { checkpoint: cp });
    return { taskId, ok: false, stopped: true, ledger: kernel.ledger(taskId) };
  }
}

/** Delete exactly the changes a task made: restore modified files to
 *  their ledger-recorded before-content, remove files it created.
 *  Idempotent — a second rollback changes nothing. */
export function rollbackTask(kernel, tools, taskId) {
  const events = kernel.ledger(taskId);
  const lastRollback = events.map(e => e.type).lastIndexOf('task.rolled_back');
  const changes = [];
  events.forEach((e, i) => {
    if (e.type === 'file.changed' && i > lastRollback && !changes.some(c => c.path === e.payload.path))
      changes.push({ path: e.payload.path, before: e.payload.before });
  });
  if (!changes.length)
    return { taskId, restored: [], removed: [], alreadyRolledBack: lastRollback >= 0 };
  const { restored, removed } = tools.rollback(changes);
  kernel.log.append(taskId, 'task.rolled_back', { restored, removed });
  return { taskId, restored, removed, alreadyRolledBack: false };
}
export function parseVerdict(out) {
  if (typeof out?.action?.approve === 'boolean') return out.action;
  const text = String(out?.text ?? '').replace(/^\s*```(?:json)?|```\s*$/g, '').trim();
  try { const v = JSON.parse(text); return typeof v?.approve === 'boolean' ? v : null; } catch { return null; }
}
const clip = (s, n = 3000) => s.length > n ? `${s.slice(0, n)}…[clipped]` : s;
const tail = (r) => clip(`${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim(), 2000);
