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
- **Providers are config**: one OpenAI-compatible adapter; Gemini, Groq,
  and NVIDIA Nemotron differ only in base URL, model, and env-var name for
  the key (`GEMINI_API_KEY`, `GROQ_API_KEY`, `NVIDIA_API_KEY`;
  `*_BASE_URL` / `*_MODEL` override). Keys are read from the environment
  at call time, never logged.

## Provider pool ($0 free tiers, Dec 2026 approximations)

| Provider / model | Key env | Free limits | Data classes | Role |
|---|---|---|---|---|
| Gemini 3.5 Flash-Lite | `GEMINI_API_KEY` | ~15 RPM / 500 RPD / 250K TPM | public only | volume: routine steps |
| Gemini 3.8 Flash | `GEMINI_API_KEY` | ~5 RPM / 20 RPD / 250K TPM | public only | scarce: hard steps |
| Groq GPT-OSS 120B | `GROQ_API_KEY` | ~10 RPM / 100 RPD / 8K TPM / 200K TPD | public, private, sensitive | fallback; only sensitive-eligible member |
| NVIDIA Nemotron | `NVIDIA_API_KEY` | not confirmed (trial terms) | public, private | config only |

No default model: pool membership is whichever keys exist, and selection
scoring decides per step. Quota headroom is fraction-of-budget-left scaled
by log daily capacity, so Flash-Lite naturally wins routine steps and
scarce Flash is preserved.

**Privacy**: the Gemini free tier may train on submitted data, so Gemini
is gated to `public` data only — never private or sensitive. Nemotron's
trial terms bar sensitive data. Groq is the only pool member eligible for
`sensitive` steps.

**Quota mapping**: the kernel enforces daily tokens + cooldown only.
RPM/TPM are not tracked proactively; a 429 triggers cooldown and fallback
from the checkpoint. Gemini caps requests/day, not tokens/day, so its
kernel daily budget is effective: RPD x ~2k tokens per typical step
(Flash-Lite 1M, Flash 40K). Groq's budget is its real 200K TPD.
- **Allowlisted tools**: read, search, exact-replace patch with diff budget,
  run tests. Paths confined to the workspace. Models propose; kernel disposes.

## Run it

```sh
npm test     # 23 tests: idempotency, privacy, quota, fallback, restart-resume, adapter, e2e
npm run demo # Groq rate-limits -> Nemotron fallback -> planted defect fixed
npm run live # real acceptance vs examples/synthetic; pool = whichever of
             # GEMINI_API_KEY / GROQ_API_KEY / NVIDIA_API_KEY are in env
```

Node >= 22.5, zero dependencies.

Live mode fails cleanly (exit 2, message naming the missing vars) when no
provider key is present. Live provider acceptance is **unverified** until
run with a real key against the synthetic target — including the Gemini
model IDs (`gemini-3.5-flash-lite`, `gemini-3.8-flash`), which are
config-overridable via `GEMINI_LITE_MODEL` / `GEMINI_MODEL`. The demo and
tests use scripted fake providers and a stubbed fetch, so no network or
secrets are needed.

## Boundaries

$0 spending, no paid fallback, branch-only writes and draft PRs in real
repos, secrets never reach the model or the ledger, human approval for
destructive/external actions and for any merge or production deploy.
