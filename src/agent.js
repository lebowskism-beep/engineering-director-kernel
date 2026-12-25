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
  try { const a = JSON.parse(text); return a?.tool ? a : null; } catch { return null; }
}

export async function runTask(kernel, tools, adapters, { goal, dataClass = 'public', maxSteps = 8, taskId = null, timeoutMs = 60_000 }) {
  if (taskId == null) { taskId = kernel.createTask(goal); kernel.checkpoint(taskId, 'start', { goal }); }
  else if (!kernel.ledger(taskId).length) { kernel.log.append(taskId, 'task.created', { goal }); kernel.checkpoint(taskId, 'start', { goal }); }
  else kernel.log.append(taskId, 'task.resumed', { checkpoint: kernel.lastCheckpoint(taskId)?.id ?? null });
  const byId = new Map(adapters.map(a => [a.descriptor.id, a]));
  const history = [];
  let authorFamily = null;

  for (let i = 0; i < maxSteps; i++) {
    const step = { taskType: 'implement', dataClass, needsTools: true, needsStructured: true,
      contextTokens: 8000, estimatedTokens: 2000, authorFamily, timeoutMs };
    const prompt = `Goal: ${goal}\nFiles: ${tools.listFiles().join(', ')}` +
      (history.length ? `\n\nWhat happened so far:\n${history.join('\n')}` : '') +
      '\n\nNext action (one JSON object only):';
    // Malformed model output is a provider failure: validate() makes the
    // kernel fall back to the next eligible provider from the checkpoint.
    const out = await kernel.modelStep(taskId, step,
      (p, opts) => byId.get(p.id).call({ system: SYSTEM, prompt }, opts),
      (o) => parseAction(o) != null);
    authorFamily = kernel.providers.find(p => p.id === out.providerId)?.family ?? authorFamily;
    const action = parseAction(out);
    kernel.log.append(taskId, 'action.proposed', { tool: action.tool, provider: out.providerId });

    if (action.tool === 'done') {
      const tests = await kernel.runStep(taskId, `verify-${i}`, { tool: 'run_tests', at: i }, () => tools.runTests());
      kernel.checkpoint(taskId, 'verified', { testsOk: tests.result.ok });
      if (tests.result.ok) {
        kernel.log.append(taskId, 'task.completed', { testsOk: true });
        return { taskId, ok: true, ledger: kernel.ledger(taskId) };
      }
      kernel.log.append(taskId, 'task.failed_verification', { testsOk: false, step: i });
      history.push(`done claimed but tests FAILED:\n${tail(tests.result)}`);
      continue;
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
      history.push(`${action.tool} ${JSON.stringify(action.args)} -> ${replayed ? '(replayed from ledger, not re-executed) ' : ''}${clip(JSON.stringify(result))}`);
    } catch (err) {
      // Tool errors are observations, not task death: the model can correct.
      kernel.log.append(taskId, 'action.failed', { tool: action.tool, code: err.code ?? 'error', message: err.message });
      history.push(`${action.tool} ${JSON.stringify(action.args)} -> ERROR ${err.code ?? ''}: ${err.message}`);
    }
    kernel.checkpoint(taskId, `after-step-${i}`, { tool: action.tool });
  }
  kernel.log.append(taskId, 'task.step_budget_exhausted', { maxSteps });
  return { taskId, ok: false, ledger: kernel.ledger(taskId) };
}
const clip = (s, n = 3000) => s.length > n ? `${s.slice(0, n)}…[clipped]` : s;
const tail = (r) => clip(`${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim(), 2000);
