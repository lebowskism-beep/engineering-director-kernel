// Plain-language narration: ledger event -> one simple human line, or
// null for bookkeeping noise (checkpoints, step records). This is the
// "show me what it's doing in simple terms while it's doing it" layer;
// the ledger stays the evidence, narration is just its translation.

export function friendlyModel(id = '') {
  const s = String(id).toLowerCase();
  if (s.includes('nemotron')) return 'Nemotron';
  if (s.includes('flash-lite')) return 'Gemini Flash-Lite';
  if (s.includes('gemini') && s.includes('flash')) return 'Gemini Flash';
  if (s.includes('gpt-oss')) return 'GPT-OSS';
  return String(id).split('/').at(-1) || 'The model';
}

const clip = (s, n = 80) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n)}…` : s; };

const FALLBACK_LINES = {
  rate_limited: (m) => `${m} hit its free limit — switching to the next model`,
  timeout: (m) => `${m} took too long — switching to the next model`,
  malformed_output: (m) => `${m}'s reply didn't make sense — asking another model`,
  quota_exhausted: (m) => `${m} is out of free quota today — switching models`,
  provider_unavailable: (m) => `${m} isn't answering — switching to the next model`,
  payment_required: (m) => `${m} wants a payment method — not adding one, switching models`,
};

const FAILURE_LINES = {
  patch_anchor: "Patch didn't fit, trying another way",
  write_denied: 'Helper tried to edit a file but it is read-only — blocked',
  delegate_depth: 'Helper tried to ask its own helper — not allowed, carrying on',
  delegate_concurrency: 'Too many helpers already — carrying on without one',
  path_escape: 'Blocked a file path outside the workspace',
  diff_too_large: 'That change was too big — asking for a smaller one',
  tool_not_allowed: 'Blocked a tool that is not on the allowlist',
  invalid_action: 'That instruction was garbled — explaining the format and retrying',
};

export function narrate(event) {
  if (!event?.type) return null;
  const p = event.payload ?? {};
  switch (event.type) {
    case 'task.created': return p.goal ? `Starting: ${clip(p.goal)}` : 'Starting…';
    case 'task.resumed': return 'Picking up where it left off';
    case 'model.selected': return `${friendlyModel(p.provider)} is thinking…`;
    case 'model.fallback': return (FALLBACK_LINES[p.reason] ?? ((m) => `${m} stumbled — switching models`))(friendlyModel(p.from));
    case 'model.rate_warning': {
      const m = friendlyModel(p.provider);
      return p.count >= p.rpm
        ? `${m} at ${p.count} requests this minute, past the reported ~${p.rpm} — heads up, still going`
        : `${m} at ${p.count} of ~${p.rpm} requests this minute (${p.percent}%) — heads up, still going`;
    }
    case 'model.rate_switch':
      return `${friendlyModel(p.provider)} nearing its per-minute limit — switching models until it resets`;
    case 'model.no_eligible_provider': return 'No model available right now — paused safely, nothing lost';
    case 'model.joined_pool': return `New model joined the pool: ${p.provider}`;
    case 'model.promoted': return `${friendlyModel(p.provider)} earned its spot — out of quarantine after ${p.successfulCalls} good calls`;
    case 'model.repair_requested': return `${friendlyModel(p.provider)} answered in prose — asking it again for one clear action`;
    case 'action.salvaged': return `Got ${p.count} actions in one reply — working through them in order`;
    case 'action.proposed':
      switch (p.tool) {
        case 'read_file': return `Reading ${p.path ?? 'a file'}`;
        case 'search': return `Searching for "${clip(p.pattern ?? '', 40)}"`;
        case 'apply_patch': return `Editing ${p.path ?? 'a file'}`;
        case 'run_tests': return 'Running the tests…';
        case 'delegate': return 'Asking a helper to explore…';
        case 'done': return 'Checking the work…';
        default: return null;
      }
    case 'action.failed': return FAILURE_LINES[p.code] ?? 'That step hit a snag — trying another way';
    case 'file.changed': return p.created ? `Created ${p.path}` : `Changed ${p.path}`;
    case 'checkpoint':
      if (p.name === 'verified') return p.state?.testsOk ? 'Tests passed ✓' : "Tests didn't pass yet — figuring out why";
      return null;
    case 'task.failed_verification': return null; // checkpoint line already said it
    case 'task.review_requested': return 'A different model is reviewing the work…';
    case 'task.reviewed': return p.approve ? 'Reviewer approved ✓' : 'Reviewer sent it back for fixes';
    case 'task.review_repair_exhausted': return 'Reviewer still not satisfied after fixes — stopping with work preserved';
    case 'task.review_skipped': return null;
    case 'task.delegation_result': return p.ok ? 'Helper reported back ✓' : "Helper couldn't finish — carrying on";
    case 'task.completed': return p.summary && p.summary !== 'done' ? `Done ✓ ${clip(p.summary)}` : 'Done ✓';
    case 'task.stopped': return 'Stopped — nothing more will change';
    case 'task.rolled_back': {
      const n = (p.restored?.length ?? 0) + (p.removed?.length ?? 0);
      return `Rolled back ${n} file${n === 1 ? '' : 's'} — changes deleted`;
    }
    case 'task.budget_warning': return 'Most of the budget used — wrapping up efficiently';
    case 'task.budget_exhausted': return 'Budget cap reached — stopped cleanly, work preserved';
    case 'action.loop_detected': return 'Caught it repeating itself — redirecting';
    case 'task.loop_stopped': return 'Stopped a loop instead of burning more calls';
    case 'action.deduped': return null; // silent saving
    case 'task.auto_verified': return p.testsOk ? 'Tests passed ✓' : "Tests didn't pass yet — figuring out why";
    case 'task.step_budget_exhausted': return 'Ran out of steps — stopping here';
    default: return null; // checkpoints, step.*, model.responded/escalated, task.delegated…
  }
}
