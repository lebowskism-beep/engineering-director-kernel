// The boring loop: checkpoint -> model proposes one action -> kernel executes
// it through allowlisted tools -> observation feeds the next prompt ->
// checkpoint -> repeat -> tests are ground truth.
import { KernelError } from './kernel.js';
import { narrate } from './narrate.js';
import { repoMap, trimObservation, compactHistory, actionKey } from './efficiency.js';
import { knowledgeFor } from './knowledge.js';
export { knowledgeFor, KNOWLEDGE_DIGEST, KNOWLEDGE_SLICES } from './knowledge.js';
export { repoMap, trimObservation, compactHistory } from './efficiency.js';
export { narrate } from './narrate.js';
export { auditHtml, visualQaGate, contrastRatio, SCREENSHOT_SPEC } from './visualqa.js';

const SYSTEM = `You are an autonomous coding agent. Reply with exactly one JSON action, no markdown, no prose:
{"tool":"read_file","args":{"path":"src/x.js"}}
{"tool":"search","args":{"pattern":"text"}}
{"tool":"apply_patch","args":{"path":"src/x.js","find":"exact existing text","replace":"new text"}}
{"tool":"run_tests","args":{}}
{"tool":"delegate","args":{"goal":"bounded sub-task","taskType":"execution","maxSteps":4,"maxTokens":10000,"write":false}}
{"tool":"done","args":{"summary":"what you did"}}
Build tasks: done requires a real file change. If no change is genuinely correct, say so explicitly: {"tool":"done","args":{"summary":"...","noChange":"why no file change is the correct outcome"}} — done with empty diff and no justification is rejected as fake-done.
apply_patch find must match the file exactly once. Read files before patching. Say done only when tests pass.
delegate spawns a bounded subagent (read-only unless write:true; it cannot delegate further). Use it for parallel-style exploration, review, or isolated failure — not sequential coding steps.`;

// Graphics parity: a graphics task codes from the identical house
// design system Frink uses — same tokens, templates, beauty gate —
// distilled from autodev-graphics-pack/DESIGN.md + PROMPTS.md (read
// those files when present in the workspace; this summary is the
// always-on floor so taste is never improvised).
export const GRAPHICS_SYSTEM = `
GRAPHICS TASK — code graphics the house way, identically every time:
Tokens: bg near-black #070a10 (never pure black), surface #0c1119/#111826, ink #f2f7fb, muted #93a7ba, green #39ff7a leads, cyan #22d3ee, amber #ffb02e sparingly, magenta #e879f9, red #ff5c7a danger only, hairline borders rgba(147,167,186,.16) 1px. Bright text on near-black; one accent leads per view, vivid not neon soup.
Type: Space Grotesk display + IBM Plex Mono UI (Fraunces+Inter for websites). Small stylized compact — ui 12px, body 13.5, micro-labels 10-11 uppercase letterspaced; inputs 16px anti-zoom only. Nothing default-sized, nothing big and clumsy. Gradient title white->green->cyan.
Surfaces: layered gradient + soft deep shadow + inner top highlight + hairline; glass backdrop blur(14px) saturate(1.4) on sticky headers/docks. Radius 8/14/20/pill. Glow = colored shadow 0 0 24px rgba(accent,.35), canvas shadowBlur+additive particles; glow only on the important thing.
Layout: flex column, ONE scroll region (transcript/content flex:1 min-height:0 overflow auto), header/quota/dock in-flow flex:none — no overlays ever, composer dock reserved space visible above Android keyboard (visualViewport/dvh, safe-area). Mobile-first 390px.
Motion: 140/240/480ms easeOutCubic, easeOutBack pops, 55ms card stagger, press-scale .97, sequentially pulsing ellipsis while working, prefers-reduced-motion -> static.
Beauty gate before done: contrast >=4.5 body / >=3 large; no overlap or clipped text at 390px and desktop; type small/stylized; surfaces layered not flat gray; empty/loading/error states designed; a stranger would call it clean and compact, never ugly and big. If any item fails, fix that exact item — never generic prettier. Full system: autodev-graphics-pack/DESIGN.md, decomposition + visual QA: autodev-graphics-pack/PROMPTS.md.`;
export const isGraphicsTask = (taskType) => ['graphics', 'design', 'ui', 'visual'].includes(taskType);
// Build tasks must produce a real diff to claim done (fake-done gate).
// Investigation/read-only work is exempt; any build task may instead
// give an explicit noChange justification, ledgered for audit.
export const BUILD_TASK_TYPES = new Set(['graphics','design','ui','visual','code','execution','game','app','website','mobile','windows','feature','fix','build']);
export const isBuildTask = (taskType, opts = {}) =>
  opts.requireChange === true || BUILD_TASK_TYPES.has(taskType);
/** Real diff = a changed file whose current content differs from before. */
export function hasRealDiff(tools) {
  for (const { path, before } of tools.changesList()) {
    let after = null;
    try { after = tools.readFile(path); } catch { after = null; }
    if (after !== before) return true;
  }
  return false;
}

// Format discipline, tolerant-first. The prompt stays strict (one JSON
// action, no prose) but the parser is forgiving: reasoning models narrate,
// wrap actions in think tags/code fences, and bundle several actions in
// one reply. Prose is never a rejection reason when a valid action can be
// salvaged — every balanced JSON action object is extracted in order and
// queued, so bundled actions execute across steps with no extra model
// calls. Only a reply with ZERO salvageable actions earns one repair
// re-ask (same provider), and only then malformed-output fallback.
export function parseActions(out) {
  if (out?.action?.tool) return [out.action];
  const text = String(out?.text ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ') // paired think blocks
    .replace(/<\/?think>/gi, ' ') // stray think tags
    .replace(/```(?:json)?/gi, ' '); // code fences anywhere
  const actions = [];
  for (let i = text.indexOf('{'); i >= 0;) {
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === '"') inStr = !inStr;
      else if (!inStr && c === '{') depth++;
      else if (!inStr && c === '}' && --depth === 0) { end = j; break; }
    }
    if (end === -1) break; // unbalanced tail: nothing salvageable after it
    try {
      const a = JSON.parse(text.slice(i, end + 1));
      if (typeof a?.tool === 'string') actions.push(a);
      i = text.indexOf('{', end + 1); // parsed object: skip past it (no nested dupes)
    } catch { i = text.indexOf('{', i + 1); } // unparseable: an inner object may still parse
  }
  return actions;
}
export function parseAction(out) { return parseActions(out)[0] ?? null; }

// Valid tools + required args. An invalid tool/args is specific feedback
// for the next (debug) step, not task death.
export const TOOL_SCHEMAS = {
  read_file: { path: 'string (non-empty)' },
  search: { pattern: 'string' },
  apply_patch: { path: 'string (non-empty)', find: 'string', replace: 'string' },
  run_tests: {},
  delegate: { goal: 'string (non-empty)' },
  done: {},
};
const schemaHint = () => 'Valid tools: ' + Object.entries(TOOL_SCHEMAS)
  .map(([t, req]) => `${t}(${Object.entries(req).map(([k, v]) => `${k}: ${v}`).join(', ')})`).join('; ') +
  '. Example: {"tool":"read_file","args":{"path":"src/x.js"}}';
/** Returns null when the action is executable, else the exact problem. */
export function validateAction(action) {
  if (!action || typeof action.tool !== 'string') return 'action has no string "tool"';
  const req = TOOL_SCHEMAS[action.tool];
  if (!req) return `unknown tool "${action.tool}"`;
  const args = action.args ?? {};
  if (typeof args !== 'object' || Array.isArray(args)) return `${action.tool} args must be an object`;
  for (const [key, kind] of Object.entries(req)) {
    if (typeof args[key] !== 'string') return `${action.tool} requires args.${key} (${kind}), got ${args[key] === undefined ? 'missing' : typeof args[key]}`;
    if (kind.includes('non-empty') && args[key] === '') return `${action.tool} requires args.${key} (${kind}), got empty string`;
  }
  if (action.tool === 'done' && args.summary !== undefined && typeof args.summary !== 'string')
    return `done args.summary must be a string, got ${typeof args.summary}`;
  if (action.tool === 'done' && args.noChange !== undefined &&
      (typeof args.noChange !== 'string' || args.noChange.trim().length < 10))
    return 'done args.noChange must be an explicit justification string (>=10 chars)';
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

async function runTaskInner(kernel, tools, adapters, { goal, dataClass = 'public', maxSteps = 8, taskId = null, timeoutMs = 60_000, review = true, signal = null, depth = 0, write = true, budgetTokens = null, budgetCalls = null, taskType = null, parentTaskId = null, onEvent = null, requireChange = null }) {
  // Budget guard: soft caps per task (delegate passes its own token cap).
  // Warning at 70%, clean stop at cap, checkpoint preserved. Queued
  // salvaged actions drain free even at cap — they cost no calls.
  budgetTokens ??= 40_000; budgetCalls ??= maxSteps + 4;
  if (taskId == null) { taskId = kernel.createTask(goal); kernel.checkpoint(taskId, 'start', { goal }); }
  else if (!kernel.ledger(taskId).some(e => e.type === 'checkpoint')) { if (!kernel.ledger(taskId).length) kernel.log.append(taskId, 'task.created', { goal, parentTaskId, depth }); kernel.checkpoint(taskId, 'start', { goal }); }
  else kernel.log.append(taskId, 'task.resumed', { checkpoint: kernel.lastCheckpoint(taskId)?.id ?? null });
  const byId = new Map(adapters.map(a => [a.descriptor.id, a]));
  const history = [];
  let authorFamily = null;
  // Step classification state (routing table decides the model): first
  // step plans, failures turn the next step into debug, routine
  // read/patch steps are execution-layer work (Nemotron's proven role).
  let failures = 0, pendingDebug = false, reviews = 0, reviewSkipLogged = false, usageTokens = 0;
  let modelCalls = 0, warned70 = false, packet = null, changeCount = 0, lastTest = null;
  const seenActions = new Map(); // actionKey -> count (loop detection)
  const dedupedRepeats = new Map(); // actionKey -> deduped/cache-served repeats
  const failedAnchors = new Map(); // path+find -> count
  const obsCache = new Map(); // read/search actionKey -> {step, text} (dedupe)
  const budgetStop = (i) => {
    kernel.checkpoint(taskId, 'budget-stop', { modelCalls, usageTokens });
    kernel.log.append(taskId, 'task.budget_exhausted', { budgetTokens, budgetCalls, usageTokens, modelCalls, step: i });
    return { taskId, ok: false, budgetExhausted: true, usageTokens, modelCalls, filesRead,
      summary: `Budget cap reached (${modelCalls} calls, ${usageTokens} tokens) — stopped cleanly at checkpoint. ${history.at(-1)?.split('\n')[0] ?? ''}`.trim(),
      ledger: kernel.ledger(taskId) };
  };
  const queue = []; // salvaged extra actions from a bundled reply, in order
  const filesRead = [];
  const system = SYSTEM + knowledgeFor(taskType) + (isGraphicsTask(taskType) ? GRAPHICS_SYSTEM : '') + (depth >= 1 ? '\nYou are a subagent: delegate is unavailable to you.' : '') + (!write ? '\nYou are READ-ONLY: apply_patch will be denied. Explore and report via done summary.' : '');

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
      const result = { childTaskId, ok: r.ok, write: grant.write, stopped: r.stopped ?? false,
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
    let action, providerId, classification, stepContextTokens = 4000;
    if (queue.length) {
      // Salvaged from an earlier bundled reply: execute in order with no
      // extra model call. Still one step of budget per action.
      ({ action, providerId } = queue.shift());
      classification = { taskType: 'execution' };
    } else {
      if (usageTokens >= budgetTokens || modelCalls >= budgetCalls) return budgetStop(i);
      // Graphics tasks stay on the graphics chain every step (visual
      // judgment throughout, not just planning); failures still debug.
      classification = pendingDebug ? { taskType: 'debug' }
        : isGraphicsTask(taskType) ? { taskType: 'graphics' }
        : i === 0 && !history.length ? { taskType: taskType ?? 'plan' } : { taskType: 'execution' };
      // Repo-map packet on the first model prompt only; later prompts
      // carry compacted history instead of re-sending the file list.
      packet ??= repoMap(tools, goal);
      const prompt = `Goal: ${goal}` +
        (modelCalls === 0 ? `\n${packet}` : '') +
        (history.length ? `\n\nWhat happened so far:\n${compactHistory(history)}` : '') +
        '\n\nNext action (one JSON object only):';
      const step = { ...classification, dataClass, needsTools: true, needsStructured: true,
        contextTokens: Math.ceil(prompt.length / 4) + 2000,
        estimatedTokens: Math.max(1, Math.min(2000, budgetTokens - usageTokens)),
        authorFamily, timeoutMs, signal };
      stepContextTokens = step.contextTokens;
      // Tolerant-first: salvage every action in the reply (prose/think
      // tags/fences stripped). Zero salvageable actions earns ONE repair
      // re-ask to the same provider; only if that also yields nothing is
      // it malformed_output, and validate() walks the routing chain.
      const callWithRepair = async (p, opts) => {
        modelCalls++;
        const first = await byId.get(p.id).call({ system, prompt }, opts);
        const salvaged = parseActions(first);
        if (salvaged.length) return { ...first, actions: salvaged };
        // Reasoning models can burn the whole budget thinking and return
        // empty content: that is malformed, but repairable — demand the
        // JSON immediately with minimal reasoning, and raise max_tokens
        // so content has room after whatever thinking still happens.
        const reasoningOnly = first?.reasoningOnly === true ||
          (!String(first?.text ?? '').trim() && Boolean(first?.reasoning));
        // First call burned tokens even though it produced no action
        // (reasoning-only / malformed): ledger it as a usage subcall.
        opts?.noteUsage?.({ kind: reasoningOnly ? 'reasoning_only' : 'malformed_no_action',
          usageTokens: first?.usageTokens ?? null });
        kernel.log.append(taskId, 'model.repair_requested', { provider: p.id,
          reason: reasoningOnly ? 'reasoning_only' : 'no_action',
          original: clip(String(first?.text ?? ''), 500) });
        const repairPrompt = `${prompt}\n\nYour last reply had no valid action. ` +
          (reasoningOnly
            ? 'It spent its budget reasoning and produced no content. Do NOT reason at length this time — keep thinking minimal and output the JSON action immediately as your first tokens. '
            : 'Keep reasoning minimal and output the JSON action immediately. ') +
          'Reply with exactly one JSON action, no prose: {"tool":"...","args":{...}}\n' +
          `${schemaHint()}\nYour last reply (truncated): ${clip(String(first?.text ?? ''), 1000)}`;
        modelCalls++;
        opts?.noteRequest?.(); // repair is a second real request: count it for rate awareness
        let second;
        try {
          second = await byId.get(p.id).call(
            { system, prompt: repairPrompt, maxTokens: reasoningOnly ? 8192 : 4096 }, opts);
        } catch (err) {
          // Repair call failed too: its usage (if reported) still counts.
          opts?.noteUsage?.({ kind: 'repair', usageTokens: err.usageTokens ?? null });
          throw err;
        }
        opts?.noteUsage?.({ kind: 'repair', usageTokens: second?.usageTokens ?? null });
        const usage = (first?.usageTokens ?? 0) + (second?.usageTokens ?? 0);
        return { ...second, actions: parseActions(second),
          usageTokens: usage || second?.usageTokens };
      };
      const out = await kernel.modelStep(taskId, step, callWithRepair,
        (o) => o.actions?.length > 0);
      usageTokens += out.usageTokens ?? step.estimatedTokens;
      if (!warned70 && (usageTokens >= budgetTokens * 0.7 || modelCalls >= budgetCalls * 0.7)) {
        warned70 = true;
        kernel.log.append(taskId, 'task.budget_warning', { budgetTokens, budgetCalls, usageTokens, modelCalls });
        history.push('BUDGET WARNING: 70% of call/token budget used — finish efficiently, no exploration.');
      }
      providerId = out.providerId;
      action = out.actions[0];
      // Dedupe queued salvaged actions: identical read/search already
      // queued/cached/current is dropped, never executed twice.
      const queuedKeys = new Set([actionKey(action), ...queue.map(q => actionKey(q.action))]);
      let deduped = 0;
      for (const a of out.actions.slice(1)) {
        const k = actionKey(a);
        if ((a.tool === 'read_file' || a.tool === 'search') && (queuedKeys.has(k) || obsCache.has(k))) {
          deduped++;
          // Queue dedupes cost no call, but they still count toward the
          // loop counter: a model bundling the same read repeatedly is
          // looping, and its next cache-served repeat must escalate.
          const repeats = (dedupedRepeats.get(k) ?? 0) + 1;
          dedupedRepeats.set(k, repeats);
          if (repeats === 2) {
            kernel.log.append(taskId, 'action.loop_detected', { tool: a.tool, source: 'queue', repeats });
            failures++; pendingDebug = true;
            history.push(`HARD LOOP CORRECTION: you keep proposing ${a.tool} ${JSON.stringify(a.args)} — it is already done/cached and repeating it changes nothing. Do a DIFFERENT next step (patch, test, or done), do not re-read.`);
          }
          continue;
        }
        queuedKeys.add(k); queue.push({ action: a, providerId });
      }
      if (deduped) kernel.log.append(taskId, 'action.deduped', { count: deduped, source: 'queue' });
      if (out.actions.length > 1)
        kernel.log.append(taskId, 'action.salvaged', { provider: providerId,
          count: out.actions.length, queued: queue.length,
          tools: out.actions.map(a => a.tool) });
    }
    // Author = who wrote the code (apply_patch), for review diversity.
    if (action.tool === 'apply_patch')
      authorFamily = kernel.providers.find(p => p.id === providerId)?.family ?? authorFamily;
    kernel.log.append(taskId, 'action.proposed', { tool: action.tool, provider: providerId,
      path: action.args?.path ?? null, pattern: action.args?.pattern ?? null,
      queued: queue.length });
    // Invalid tool/args: specific feedback, next model step is debug.
    // Never task death, never a provider rejection.
    const problem = validateAction(action);
    if (problem) {
      kernel.log.append(taskId, 'action.failed', { tool: action.tool, code: 'invalid_action', message: problem });
      failures++; pendingDebug = true;
      history.push(`Invalid action ${clip(JSON.stringify(action), 500)} -> ${problem}. ${schemaHint()}`);
      kernel.checkpoint(taskId, `after-step-${i}`, { tool: action.tool, invalid: true });
      continue;
    }

    // Loop detection + dedupe. Identical read/search: cached observation,
    // no re-execution — but each cache-served repeat still burned a model
    // call to propose, so deduped repeats count toward loop escalation:
    // 2nd deduped repeat -> hard correction + debug step, 3rd -> clean
    // loop stop. (Live finding: re-reading the same files for 8 steps,
    // dedupe free, loop never stopped.) Identical other action:
    // correction once, clean stop on the third repeat. apply_patch is
    // exempt here — failed anchors get their own counter below.
    const key = actionKey(action);
    const seen = seenActions.get(key) ?? 0;
    seenActions.set(key, seen + 1);
    if ((action.tool === 'read_file' || action.tool === 'search') && obsCache.has(key)) {
      const repeats = (dedupedRepeats.get(key) ?? 0) + 1;
      dedupedRepeats.set(key, repeats);
      kernel.log.append(taskId, 'action.deduped', { tool: action.tool, source: 'cache', step: i, repeats });
      if (repeats >= 3) {
        kernel.log.append(taskId, 'task.loop_stopped', { tool: action.tool, source: 'cache', repeats, dedupedRepeats: repeats });
        kernel.checkpoint(taskId, 'loop-stop', { tool: action.tool, deduped: true });
        return { taskId, ok: false, loopDetected: true, usageTokens, modelCalls, filesRead,
          summary: `Loop stopped: ${action.tool} ${JSON.stringify(action.args)} was cache-served ${repeats} times — each repeat burned a model call. Not burning more.`,
          ledger: kernel.ledger(taskId) };
      }
      if (repeats === 2) {
        kernel.log.append(taskId, 'action.loop_detected', { tool: action.tool, source: 'cache', repeats });
        failures++; pendingDebug = true;
        history.push(`HARD LOOP CORRECTION: you have now proposed ${action.tool} ${JSON.stringify(action.args)} ${seen + 1} times; the last ${repeats} were served from cache unchanged. STOP re-reading. You already have this content — your next action must be different: apply_patch, run_tests, or done.`);
      } else {
        history.push(`${action.tool} ${JSON.stringify(action.args)} -> (cached from step ${obsCache.get(key).step}, unchanged — you already have this, do the next step)\n${obsCache.get(key).text}`);
      }
      kernel.checkpoint(taskId, `after-step-${i}`, { tool: action.tool, deduped: true, repeats });
      continue;
    }
    if (action.tool === 'apply_patch' && (failedAnchors.get(key) ?? 0) >= 2) {
      kernel.log.append(taskId, 'task.loop_stopped', { tool: action.tool, path: action.args.path, repeats: seen + 1 });
      kernel.checkpoint(taskId, 'loop-stop', { tool: action.tool });
      return { taskId, ok: false, loopDetected: true, usageTokens, modelCalls, filesRead,
        summary: `Loop stopped: same patch anchor failed twice in ${action.args.path} — not burning more calls. Re-read the file and use exact current text.`,
        ledger: kernel.ledger(taskId) };
    }
    if (seen >= 1 && action.tool !== 'apply_patch' && action.tool !== 'done') {
      if (seen >= 2) {
        kernel.log.append(taskId, 'task.loop_stopped', { tool: action.tool, repeats: seen + 1 });
        kernel.checkpoint(taskId, 'loop-stop', { tool: action.tool });
        return { taskId, ok: false, loopDetected: true, usageTokens, modelCalls, filesRead,
          summary: `Loop stopped: ${action.tool} repeated ${seen + 1} times with identical args — not burning more calls.`,
          ledger: kernel.ledger(taskId) };
      }
      kernel.log.append(taskId, 'action.loop_detected', { tool: action.tool, repeats: seen + 1 });
      failures++; pendingDebug = true;
      history.push(`LOOP: you already did ${action.tool} ${JSON.stringify(action.args)} — repeating it changes nothing. Choose a different next step.`);
      kernel.checkpoint(taskId, `after-step-${i}`, { tool: action.tool, loop: true });
      continue;
    }

    if (action.tool === 'done') {
      const summary = action.args?.summary ?? 'done';
      if (!write) { // read-only (sub)agent: nothing to verify, report is the product
        kernel.log.append(taskId, 'task.completed', { testsOk: null, summary, depth, parentTaskId });
        return { taskId, ok: true, summary, usageTokens, filesRead, ledger: kernel.ledger(taskId) };
      }
      const tests = lastTest && lastTest.changeCount === changeCount
        ? { result: lastTest.result, replayed: true }
        : await kernel.runStep(taskId, `verify-${i}`, { tool: 'run_tests', at: i }, () => tools.runTests());
      lastTest = { result: tests.result, changeCount };
      kernel.checkpoint(taskId, 'verified', { testsOk: tests.result.ok });
      if (!tests.result.ok) {
        // Failed verification escalates: next step reclassifies as debug,
        // whose chain starts at the stronger proven model (e.g. Lite ->
        // Flash). Bounded by maxSteps; logged with reason.
        kernel.log.append(taskId, 'task.failed_verification', { testsOk: false, step: i });
        kernel.log.append(taskId, 'model.escalated', { from: classification.taskType, to: 'debug', reason: 'verification_failed', provider: providerId, checkpoint: kernel.lastCheckpoint(taskId)?.id ?? null });
        failures++; pendingDebug = true;
        history.push(`done claimed but tests FAILED:\n${tail(tests.result)}`);
        continue;
      }
      // Fake-done gate: build task + tests green + empty diff = not done.
      // Explicit noChange justification is the only no-diff exit, ledgered.
      if (isBuildTask(taskType, { requireChange }) && !hasRealDiff(tools)) {
        const justification = action.args?.noChange?.trim();
        if (!justification) {
          kernel.log.append(taskId, 'task.fake_done_rejected', { step: i, taskType, changeCount,
            reason: 'build task claimed done with empty diff and no noChange justification' });
          failures++; pendingDebug = true;
          history.push('FAKE-DONE REJECTED: tests pass but you changed nothing (empty diff). A build task must apply_patch a real change, or reply done with args.noChange explicitly justifying why no file change is correct.');
          continue;
        }
        kernel.log.append(taskId, 'task.no_change_justified', { step: i, taskType, justification });
      }
      // Self-review loop (default on, review:false opts out): a
      // different-family model critiques the actual diff against the
      // goal + gates. One repair round max: reject -> author fixes ->
      // re-review; a second rejection ends the task not-ok with the
      // evidence preserved (never an infinite critique loop, never
      // same-family rubber-stamp — no different family in pool = skip,
      // ledgered). Delegates skip: the parent review covers their diff.
      if (review && depth === 0 && changeCount > 0 && reviews < 2) {
        const reviewerPool = kernel.providers.filter(p => !p.dormant && p.family && p.family !== authorFamily);
        if (!reviewerPool.length) {
          if (!reviewSkipLogged) { reviewSkipLogged = true;
            kernel.log.append(taskId, 'task.review_skipped', { reason: 'no_different_family_provider', authorFamily }); }
        } else {
          reviews++;
          const diff = buildDiff(tools);
          kernel.log.append(taskId, 'task.review_requested', { authorFamily, round: reviews,
            repairRound: reviews - 1, diffBytes: diff.length, files: tools.changesList().map(c => c.path) });
          let verdict;
          try { verdict = await kernel.modelStep(taskId,
            { taskType: 'review', dataClass, needsStructured: true,
              contextTokens: stepContextTokens + Math.ceil(diff.length / 4), estimatedTokens: 1000, authorFamily, timeoutMs, signal },
            (p, opts) => { modelCalls++; return byId.get(p.id).call({ system: 'You are an adversarial reviewer from a different model family than the author. Critique the diff against the goal and gates: correctness, missing requirements, broken states, security, visual/layout (overflow, contrast >=4.5, targets >=44px, one scroll region), fake-done. Approve only if it truly meets the goal. Reply with exactly one JSON object: {"approve":true} or {"approve":false,"reason":"specific fixable defect"}', prompt: `Goal: ${goal}\nTask type: ${taskType ?? 'code'}\nDiff (before -> after):\n${diff}\nFinal state of changed files (pre-existing scaffold counts toward the goal — judge the FINAL artifact, not diff size):\n${tools.changesList().map(c=>{try{return `--- ${c.path} (final)\n${clip(tools.readFile(c.path),3000)}`}catch{return `--- ${c.path} (deleted)`}}).join('\n')}\nHistory:\n${compactHistory(history)}\nTests pass. Approve completion?` }, opts); },
            (o) => parseVerdict(o) != null); }
          catch (err) { if (err.code === 'task_stopped') throw err;
            kernel.log.append(taskId, 'task.review_failed', { code: err.code ?? 'error', message: err.message, round: reviews });
            verdict = null; }
          if (!verdict) { /* reviewer unavailable: tests are ground truth, complete labeled */ }
          else { const v = parseVerdict(verdict);
          const reviewerFamily = kernel.providers.find(p => p.id === verdict.providerId)?.family ?? null;
          kernel.log.append(taskId, 'task.reviewed', { provider: verdict.providerId, authorFamily,
            reviewerFamily, differentFamily: reviewerFamily !== authorFamily,
            approve: v.approve, reason: v.reason ?? null, round: reviews });
          if (!v.approve) {
            if (reviews >= 2) { // the one repair round is spent
              kernel.log.append(taskId, 'task.review_repair_exhausted', { reason: v.reason ?? null, rounds: reviews });
              kernel.checkpoint(taskId, 'review-rejected', { reason: v.reason ?? null });
              return { taskId, ok: false, reviewRejected: true, usageTokens, filesRead,
                summary: `Self-review rejected after one repair round: ${v.reason ?? 'no reason given'} — changes preserved for inspection/rollback.`,
                ledger: kernel.ledger(taskId) };
            }
            failures++; pendingDebug = true;
            history.push(`SELF-REVIEW repair round (reviewer ${verdict.providerId}, different family) rejected completion: ${v.reason ?? 'no reason given'}. Fix exactly this defect, re-verify, then done. One repair round only.`);
            continue;
          } }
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
      const obs = trimObservation(action.tool, result);
      if (action.tool === 'read_file' || action.tool === 'search')
        obsCache.set(key, { step: i, text: obs });
      if (action.tool === 'run_tests') lastTest = { result, changeCount };
      history.push(`${action.tool} ${JSON.stringify(action.args)} -> ${replayed ? '(replayed from ledger, not re-executed) ' : ''}${obs}`);
      if (action.tool === 'apply_patch' && write && !replayed) {
        changeCount++;
        obsCache.clear(); // file changed: cached reads/searches are stale
        // Early done-check: tests run deterministically right after a
        // patch — no model call spent asking for run_tests. Green ->
        // next prompt says say done; red -> exact failure, debug next.
        const t = await kernel.runStep(taskId, `auto-verify-${i}`, { tool: 'run_tests', auto: true, at: i }, () => tools.runTests());
        lastTest = { result: t.result, changeCount };
        kernel.log.append(taskId, 'task.auto_verified', { testsOk: t.result.ok, step: i });
        if (t.result.ok) history.push('Auto-check after patch: tests PASSED ✓ — if the goal is met, reply {"tool":"done","args":{"summary":"..."}} now. Do not re-read or re-test.');
        else { pendingDebug = true; history.push(`Auto-check after patch: tests FAILED:\n${trimObservation('run_tests', t.result)}`); }
      }
      // Loop-stop: a successful WRITE delegation is the work done, not
      // a prompt to re-verify forever. Verify deterministically once;
      // green -> task completes done right here (queued run_tests
      // actions are discarded, no extra model call). Red -> debug
      // observation as usual. Read-only delegation is exploration:
      // the parent still decides the next step, never auto-done.
      if (action.tool === 'delegate' && result?.ok && result.write && write && !replayed && hasRealDiff(tools)) {
        const t = await kernel.runStep(taskId, `auto-verify-delegate-${i}`,
          { tool: 'run_tests', auto: true, via: 'delegation', at: i }, () => tools.runTests());
        lastTest = { result: t.result, changeCount };
        kernel.log.append(taskId, 'task.auto_verified',
          { testsOk: t.result.ok, step: i, via: 'delegation', childTaskId: result.childTaskId });
        if (t.result.ok) {
          const summary = result.summary ?? 'Delegated work complete; tests pass.';
          kernel.checkpoint(taskId, 'verified', { testsOk: true, via: 'delegation' });
          kernel.log.append(taskId, 'task.completed', { testsOk: true, summary,
            depth, parentTaskId, viaDelegation: result.childTaskId });
          return { taskId, ok: true, summary, usageTokens, modelCalls, filesRead,
            ledger: kernel.ledger(taskId) };
        }
        pendingDebug = true;
        history.push(`Delegation reported ok but auto-check tests FAILED:\n${trimObservation('run_tests', t.result)}`);
      }
    } catch (err) {
      // Tool errors are observations, not task death: the model can correct.
      // Tool errors reclassify the next step as debug (stronger chain).
      kernel.log.append(taskId, 'action.failed', { tool: action.tool, code: err.code ?? 'error', message: err.message });
      failures++; pendingDebug = true;
      history.push(`${action.tool} ${JSON.stringify(action.args)} -> ERROR ${err.code ?? ''}: ${err.message}`);
      if (err.code === 'patch_anchor') {
        const n = (failedAnchors.get(key) ?? 0) + 1;
        failedAnchors.set(key, n);
        if (n >= 2) {
          kernel.log.append(taskId, 'action.loop_detected', { tool: action.tool, code: 'patch_anchor', repeats: n });
          let current = '';
          try { current = trimObservation('read_file', { content: tools.readFile(action.args.path) }); } catch { /* gone */ }
          history.push(`LOOP: that exact patch anchor failed ${n} times in ${action.args.path}. Do NOT retry it. Current exact file text:\n${current}\nCopy find verbatim from above (without line numbers) or choose a different edit.`);
        }
      }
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
/** Compact before->after diff of everything this task changed, for the
 *  reviewer. Line-set based (added/removed), clipped — evidence, not art. */
export function buildDiff(tools, maxChars = 6000) {
  const parts = [];
  for (const { path, before } of tools.changesList()) {
    let after = null;
    try { after = tools.readFile(path); } catch { /* deleted */ }
    const beforeLines = new Set((before ?? '').split('\n'));
    const afterLines = new Set((after ?? '').split('\n'));
    const removed = [...beforeLines].filter(l => !afterLines.has(l)).slice(0, 40);
    const added = [...afterLines].filter(l => !beforeLines.has(l)).slice(0, 40);
    parts.push(`--- ${path}${before === null ? ' (created)' : ''}${after === null ? ' (deleted)' : ''}\n` +
      removed.map(l => `- ${l}`).join('\n') + (removed.length && added.length ? '\n' : '') +
      added.map(l => `+ ${l}`).join('\n'));
  }
  const diff = parts.join('\n\n') || '(no file changes)';
  return diff.length > maxChars ? `${diff.slice(0, maxChars)}\n…[diff clipped]` : diff;
}
export function parseVerdict(out) {
  if (typeof out?.action?.approve === 'boolean') return out.action;
  const text = String(out?.text ?? '').replace(/^\s*```(?:json)?|```\s*$/g, '').trim();
  try { const v = JSON.parse(text); return typeof v?.approve === 'boolean' ? v : null; } catch { return null; }
}
const clip = (s, n = 3000) => s.length > n ? `${s.slice(0, n)}…[clipped]` : s;
const tail = (r) => clip(`${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim(), 2000);
