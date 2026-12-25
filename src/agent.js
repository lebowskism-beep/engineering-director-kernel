// The boring loop: checkpoint -> model proposes one action -> kernel executes
// it through allowlisted tools -> checkpoint -> repeat -> tests are ground truth.
import { KernelError } from './kernel.js';

export async function runTask(kernel, tools, adapters, { goal, dataClass = 'public', maxSteps = 8 }) {
  const taskId = kernel.createTask(goal);
  kernel.checkpoint(taskId, 'start', { goal });
  const byId = new Map(adapters.map(a => [a.descriptor.id, a]));
  let authorFamily = null;

  for (let i = 0; i < maxSteps; i++) {
    const files = tools.listFiles();
    const step = {
      taskType: 'implement', dataClass, needsTools: true, needsStructured: true,
      contextTokens: 4000, estimatedTokens: 1500, authorFamily,
    };
    const out = await kernel.modelStep(taskId, step, (p) =>
      byId.get(p.id).call({
        system: 'You are an autonomous coding agent. Reply with one JSON action: {"tool":"read_file|search|apply_patch|run_tests|done","args":{...}}',
        prompt: `Goal: ${goal}\nFiles: ${files.join(', ')}`,
      }));
    authorFamily = kernel.providers.find(p => p.id === out.providerId)?.family ?? authorFamily;
    const action = out.action ?? safeParse(out.text);
    if (!action?.tool) throw new KernelError('bad_action', 'Model returned no valid action');
    kernel.log.append(taskId, 'action.proposed', { tool: action.tool, provider: out.providerId });

    if (action.tool === 'done') {
      const tests = await kernel.runStep(taskId, `verify-${i}`, { tool: 'run_tests' }, () => tools.runTests());
      kernel.checkpoint(taskId, 'verified', { testsOk: tests.result.ok });
      kernel.log.append(taskId, tests.result.ok ? 'task.completed' : 'task.failed_verification', { testsOk: tests.result.ok });
      return { taskId, ok: tests.result.ok, ledger: kernel.ledger(taskId) };
    }
    const exec = {
      read_file: () => ({ content: tools.readFile(action.args.path) }),
      search: () => ({ hits: tools.search(action.args.pattern) }),
      apply_patch: () => tools.applyPatch(action.args.path, action.args.find, action.args.replace),
      run_tests: () => tools.runTests(),
    }[action.tool];
    if (!exec) throw new KernelError('tool_not_allowed', `Tool not allowlisted: ${action.tool}`);
    await kernel.runStep(taskId, `step-${i}-${action.tool}`, action, exec);
    kernel.checkpoint(taskId, `after-step-${i}`, { tool: action.tool });
  }
  kernel.log.append(taskId, 'task.step_budget_exhausted', { maxSteps });
  return { taskId, ok: false, ledger: kernel.ledger(taskId) };
}
function safeParse(text) { try { return JSON.parse(text); } catch { return null; } }
