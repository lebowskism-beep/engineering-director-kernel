import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { EventLog, Kernel } from './kernel.js';
import { runTask } from './agent.js';
import { Tools } from './tools.js';
import { livePoolProbed } from './providers.js';

export function selectNextModule(curriculum, state) {
  if (Object.keys(state.pending_review ?? {}).length) return null;
  if (state.active_module_id) {
    return curriculum.modules.find((m) => m.id === state.active_module_id) ?? null;
  }
  return curriculum.modules.find((module) => {
    if (state.verified?.[module.id]) return false;
    return (module.prerequisites ?? []).every((id) => Boolean(state.verified?.[id]));
  }) ?? null;
}

function readJson(path, fallback) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback;
}

function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + '.tmp';
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(temp, path);
}

function parseFlags(argv) {
  const out = { command: argv[0] ?? 'run' };
  for (let i = 1; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith('--')) throw new Error(`unexpected argument: ${key}`);
    const name = key.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new Error(`missing value for ${key}`);
    out[name] = value;
  }
  return out;
}

export function canonicalizePath(path) {
  let cursor = resolve(path);
  const suffix = [];
  while (true) {
    let exists = false;
    try {
      lstatSync(cursor);
      exists = true;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (exists) {
      // realpath resolves every existing symlink component. A dangling
      // symlink fails closed rather than being treated as a missing folder.
      return resolve(realpathSync(cursor), ...suffix);
    }
    const parent = dirname(cursor);
    if (parent === cursor) throw new Error('Unable to resolve an existing path ancestor');
    suffix.unshift(basename(cursor));
    cursor = parent;
  }
}

export function isPathInside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function taskGoal(module) {
  return [
    'APPRENTICE ACADEMY MODULE',
    `Module: ${module.title} (${module.id})`,
    `Deliverable: ${module.deliverable}`,
    'Acceptance objectives:',
    ...module.checks.map((check) => `- ${check}`),
    '',
    `First teach the topic: create academy-notes/${module.id}.md with prerequisite concepts, precise definitions, a worked example, common failure modes, and a short explanation in your own words. Distinguish established facts from assumptions. Cite references actually consulted; if no reference access is available, say so rather than inventing citations.`,
    'Then practice: create a guided exercise with its explanation, an independent exercise, and an unseen transfer problem. Do not include the transfer solution in the student notes.',
    'Then build: implement the module deliverable as a small, testable vertical slice. Read relevant project instructions first, explain the plan, run the configured test command, diagnose failures, and repair them without weakening requirements.',
    'Operate only inside the assigned workspace. Do not use paid services, change providers or credentials, install unapproved dependencies, access secrets, modify this runner, or deploy production. Do not claim a check passed without observed output. Preserve work and stop at the last checkpoint if blocked.',
    'At completion report changed files, test commands and exit codes, source hashes, limitations, and an unseen transfer exercise. A successful task run is pending independent module approval, not automatic mastery. Learning is recorded in workspace artifacts and evidence; this process does not update model weights.'
  ].join('\n');
}

function initialState() {
  return { schema_version: 1, verified: {}, pending_review: {}, attempts: [], active_task_id: null, active_module_id: null, updated_at: null };
}

function persist(statePath, state) {
  state.updated_at = new Date().toISOString();
  writeJsonAtomic(statePath, state);
}

function testCommandFromEnv() {
  if (!process.env.APPRENTICE_TEST_COMMAND) return ['npm', ['test']];
  const parsed = JSON.parse(process.env.APPRENTICE_TEST_COMMAND);
  if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== 'string' || !Array.isArray(parsed[1]) || !parsed[1].every((x) => typeof x === 'string')) {
    throw new Error('APPRENTICE_TEST_COMMAND must be JSON [command, [args...]]');
  }
  return parsed;
}

export async function runAcademy(argv = process.argv.slice(3)) {
  try {
    const args = parseFlags(argv);
    const workspace = canonicalizePath(args.workspace ?? process.cwd());
    const curriculumPath = canonicalizePath(args.curriculum ?? join(process.cwd(), 'training/apprentice-academy/curriculum.json'));
    const stateDir = canonicalizePath(args.stateDir ?? join(homedir(), '.apprentice-academy'));
    if (!existsSync(workspace)) throw new Error(`workspace does not exist: ${workspace}`);
    if (!existsSync(curriculumPath)) throw new Error(`curriculum not found: ${curriculumPath}`);
    if (isPathInside(workspace, stateDir)) throw new Error('state directory must be outside the agent workspace');
    if (isPathInside(workspace, curriculumPath)) throw new Error('curriculum must be outside the agent workspace and read-only');
    const statePath = join(stateDir, 'progress.json');
    const ledgerPath = join(stateDir, 'ledger.sqlite');
    const curriculum = readJson(curriculumPath, null);
    const state = readJson(statePath, initialState());
    if (curriculum?.schema_version !== 1 || !Array.isArray(curriculum.modules)) throw new Error('unsupported curriculum schema');
    if (state?.schema_version !== 1 || !state.verified || !state.pending_review || !Array.isArray(state.attempts)) throw new Error('unsupported progress state');

    if (args.command === 'status') {
      console.log(JSON.stringify({
        verified: Object.keys(state.verified).length,
        pending_review: Object.keys(state.pending_review),
        active_module: state.active_module_id,
        attempts: state.attempts.length,
        next: selectNextModule(curriculum, state)?.id ?? null
      }, null, 2));
      return 0;
    }

    if (args.command === 'approve') {
      if (!args.module || !args.evidence) throw new Error('approve requires --module and --evidence');
      if (!state.pending_review[args.module]) throw new Error(`module is not awaiting review: ${args.module}`);
      const module = curriculum.modules.find((m) => m.id === args.module);
      if (!module) throw new Error(`unknown module: ${args.module}`);
      const missing = (module.prerequisites ?? []).filter((id) => !state.verified[id]);
      if (missing.length) throw new Error(`prerequisites not verified: ${missing.join(', ')}`);
      const evidencePath = resolve(args.evidence);
      if (inside(workspace, evidencePath)) throw new Error('approval evidence must be outside the agent workspace');
      if (!existsSync(evidencePath)) throw new Error(`evidence not found: ${evidencePath}`);
      const { createHash } = await import('node:crypto');
      const evidenceHash = createHash('sha256').update(readFileSync(evidencePath)).digest('hex');
      state.verified[args.module] = { evidence: evidencePath, sha256: evidenceHash, approved_at: new Date().toISOString(), reviewer: 'operator' };
      delete state.pending_review[args.module];
      persist(statePath, state);
      console.log(`APPROVED ${args.module}; evidence SHA-256 ${evidenceHash}`);
      return 0;
    }

    if (args.command !== 'run') throw new Error('command must be run, status, or approve');

    const module = selectNextModule(curriculum, state);
    if (!module) {
      if (Object.keys(state.pending_review).length) {
        console.log('PAUSED: module awaiting independent approval: ' + Object.keys(state.pending_review).join(', '));
        return 0;
      }
      console.log('No eligible modules remain.');
      return 0;
    }

    const adapters = await livePoolProbed();
    if (!adapters.length) {
      console.error('BLOCKED: no eligible free provider or reachable local Ollama instance. No paid fallback attempted.');
      return 2;
    }

    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const log = new EventLog(ledgerPath);
    const kernel = new Kernel({ log, providers: adapters.map((adapter) => adapter.descriptor) });
    const taskId = state.active_task_id ?? kernel.createTask(taskGoal(module));
    state.active_task_id = taskId;
    state.active_module_id = module.id;
    persist(statePath, state);

    const boundedInt = (raw, fallback, min, max, label) => {
      const value = raw === undefined ? fallback : Number(raw);
      if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${label} must be an integer from ${min} to ${max}`);
      return value;
    };
    const maxSteps = boundedInt(args.maxSteps, 8, 1, 20, 'max-steps');
    const budgetTokens = boundedInt(args.budgetTokens, 12000, 1000, 50000, 'budget-tokens');
    const budgetCalls = boundedInt(args.budgetCalls, 10, 1, 30, 'budget-calls');
    const testCommand = testCommandFromEnv();
    console.log(`Apprentice Academy: ${module.id} | task ${taskId}`);
    console.log(`Workspace: ${workspace}`);
    console.log(`Provider pool: ${adapters.map((a) => a.descriptor.id).join(', ')}`);

    try {
      const existingEvents = kernel.ledger(taskId);
      const alreadyCompleted = existingEvents.find((event) => event.type === 'task.completed');
      let result;
      if (alreadyCompleted) {
        // Recover the narrow crash window after the kernel committed task.completed
        // but before the Academy state file recorded the pending review.
        result = { ok: true, summary: alreadyCompleted.payload.summary ?? 'completed (recovered from durable ledger)', ledger: existingEvents };
      } else {
        const tools = new Tools(workspace, { testCommand });
        // Rehydrate the diff baseline from durable file.changed events. Without
        // this, a resumed process would lose the prior patch set and the
        // kernel's fake-done/self-review gates would see an empty diff.
        for (const event of existingEvents) {
          if (event.type === 'file.changed' && !tools.changes.has(event.payload.path)) {
            tools.changes.set(event.payload.path, event.payload.before ?? null);
          }
        }
        result = await runTask(kernel, tools, adapters, {
          goal: taskGoal(module), taskId, taskType: 'code', maxSteps,
          budgetTokens, budgetCalls, review: true, requireChange: true,
          onEvent: (message) => console.log(message)
        });
      }
      const reportDir = join(stateDir, 'reports');
      mkdirSync(reportDir, { recursive: true, mode: 0o700 });
      const reportPath = join(reportDir, `${taskId}.json`);
      writeJsonAtomic(reportPath, {
        schema_version: 1, module: module.id, task_id: taskId,
        ok: result.ok, summary: result.summary ?? null,
        usage_tokens: result.usageTokens ?? null, model_calls: result.modelCalls ?? null,
        ledger: result.ledger ?? [], recorded_at: new Date().toISOString()
      });
      state.attempts.push({ module: module.id, task_id: taskId, ok: result.ok, report: reportPath, recorded_at: new Date().toISOString() });
      if (result.ok) {
        state.pending_review[module.id] = reportPath;
        state.active_task_id = null;
        state.active_module_id = null;
        console.log(`TASK COMPLETE, PENDING INDEPENDENT APPROVAL: ${reportPath}`);
      } else {
        console.log(`TASK NOT COMPLETE. Checkpoint retained; rerun the same command to resume. Report: ${reportPath}`);
      }
      persist(statePath, state);
      return result.ok ? 0 : 1;
    } finally {
      log.close();
    }
  } catch (error) {
    console.error(`ACADEMY ERROR: ${error.message}`);
    return 2;
  }
}
