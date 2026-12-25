# Engineering Director Kernel

The autodev kernel: one small, boring, provable core that survives rate
limits and restarts. $0 by design. Evidence or it didn't happen.

## What it is

- **Event log + checkpoints** (SQLite, append-only): every task, step, model
  selection, fallback, and verification is in the ledger.
- **Idempotent steps**: replaying a completed step returns the recorded
  result without duplicating side effects.
- **Quota reservation before network I/O**, reconciled with actual usage.
- **Provider selection**: no default model, no proven-model/benchmark gate.
  Hard eligibility gates first ($0/terms, privacy/data class, tool/context
  fit, quota/health), then scoring on observed quality (unknown = neutral),
  quota headroom, context fit, latency, reviewer diversity, stickiness.
  Every decision and score breakdown is logged. No silent substitution.
- **Fallback**: on rate limit, cool the provider down, pick the next eligible
  one by the same scoring, restart from the last verified checkpoint.
- **Allowlisted tools**: read, search, exact-replace patch with diff budget,
  run tests. Paths confined to the workspace. Models propose; kernel disposes.

## Run it

```sh
npm test     # 7 tests: idempotency, privacy gate, quota, fallback, e2e
npm run demo # Groq rate-limits -> Nemotron fallback -> planted defect fixed
```

Node >= 22.5, zero dependencies.

Live Groq calls need `GROQ_API_KEY` in the environment (never commit it).
Live provider acceptance is **unverified** until run with a real key against
the synthetic target; the demo and tests use scripted fake providers.

## Boundaries

$0 spending, no paid fallback, branch-only writes and draft PRs in real
repos, secrets never reach the model or the ledger, human approval for
destructive/external actions and for any merge or production deploy.
