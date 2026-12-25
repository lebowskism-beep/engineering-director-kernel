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
- **Fallback**: on rate limit, timeout, malformed output, quota exhaustion,
  or provider outage, pick the next eligible provider by the same scoring
  and restart from the last verified checkpoint. A provider is never
  retried within one step; unhealthy providers get a short cooldown so the
  next step doesn't reselect them. If every provider fails, the task stops
  cleanly at the checkpoint with the reason in the ledger.
- **Resume**: the SQLite ledger survives process death. Completed steps
  replay their recorded result instead of re-executing side effects, at
  both kernel and agent level (`runTask` with an existing `taskId`).
- **Providers are config**: one OpenAI-compatible adapter; Groq and NVIDIA
  Nemotron differ only in base URL, model, and env-var name for the key
  (`GROQ_API_KEY`, `NVIDIA_API_KEY`; `*_BASE_URL` / `*_MODEL` override).
  Keys are read from the environment at call time, never logged.
- **Allowlisted tools**: read, search, exact-replace patch with diff budget,
  run tests. Paths confined to the workspace. Models propose; kernel disposes.

## Run it

```sh
npm test     # 19 tests: idempotency, privacy, quota, fallback, restart-resume, adapter, e2e
npm run demo # Groq rate-limits -> Nemotron fallback -> planted defect fixed
npm run live # real acceptance vs examples/synthetic; needs GROQ_API_KEY in env
             # (NVIDIA_API_KEY optional: adds Nemotron to the fallback pool)
```

Node >= 22.5, zero dependencies.

Live mode fails cleanly (exit 2, clear message) when `GROQ_API_KEY` is
absent. Live provider acceptance is **unverified** until run with a real
key against the synthetic target; the demo and tests use scripted fake
providers and a stubbed fetch, so no network or secrets are needed.

## Boundaries

$0 spending, no paid fallback, branch-only writes and draft PRs in real
repos, secrets never reach the model or the ledger, human approval for
destructive/external actions and for any merge or production deploy.
