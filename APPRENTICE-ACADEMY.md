# Apprentice Academy Runner

This kernel branch adds a resumable Academy command using the existing task engine, provider pool, quota gates, event ledger, checkpoints, test runner, and adversarial review.

## Requirements

- Node.js 22.5 or newer.
- The existing kernel dependencies already installed.
- An existing Apprentice workspace.
- The Academy curriculum JSON from the Engineering Director repository branch.
- Existing $0 provider pool credentials or reachable local Ollama. No paid fallback is attempted.

## Run one module

From the kernel repository root:

~~~bash
npm run academy -- run \
  --workspace /absolute/path/to/apprentice-workspace \
  --curriculum /absolute/path/to/engineering-director/training/apprentice-academy/curriculum.json
~~~

The persistent state and SQLite event ledger default to ~/.apprentice-academy, outside the agent workspace. Override with --state-dir only if it remains outside the workspace.

Set APPRENTICE_TEST_COMMAND to a JSON array when the workspace does not use npm test. Example for a Lean source file:

~~~bash
APPRENTICE_TEST_COMMAND='["lake",["env","lean","ApprenticeSubmission.lean"]]' npm run academy -- run --workspace /path/to/lean-project --curriculum /path/to/curriculum.json
~~~

The command runs one module at a time through the existing kernel. Provider fallback, quota checks, bounded calls/tokens, checkpoints, tests, and independent model-family review remain active.

## Resume

Repeat the same run command. An interrupted task resumes using its persisted task ID and SQLite ledger. Completed module tasks pause for operator approval rather than automatically claiming mastery.

## Review and approve

Inspect the generated report under ~/.apprentice-academy/reports/. Perform any module-specific and unseen transfer checks. Save the independent review evidence, then approve:

~~~bash
npm run academy -- approve --module math-discrete --evidence /absolute/path/to/independent-review.json
~~~

Then run the next module. View progress with:

~~~bash
npm run academy -- status --workspace /path/to/apprentice-workspace --curriculum /path/to/curriculum.json
~~~

## Boundaries

- The runner never marks a module verified merely because the model says it is done.
- A successful task must pass workspace tests and the kernel's review gate, then waits for independent operator approval.
- State and SQLite ledger must stay outside the agent workspace.
- The curriculum must be supplied by the operator and should be treated as read-only.
- No credentials, provider configuration, production settings, or deployment behavior are changed.
- Do not merge or deploy this branch without explicit authorization.
