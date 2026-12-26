# Engineering Director Kernel

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

The autodev kernel: one small, boring, provable core that survives rate
limits and restarts. $0 by design. Evidence or it didn't happen.

## What it is

- **Event log + checkpoints** (SQLite, append-only): every task, step, model
  selection, fallback, and verification is in the ledger.
- **Idempotent steps**: replaying a completed step returns the recorded
  result without duplicating side effects.
- **Quota reservation before network I/O**, reconciled with actual usage.
- **Model routing**: not a ranking system. A curated table maps each task
  type to the model already proven for that work in real-world use, as a
  deterministic preferred-model chain (below). Hard gates first ($0/terms,
  privacy/data class, tool/context fit, quota/health/cooldown); fallback
  walks to the next eligible model in the chain. Ledger logs task type,
  chosen model, chain position, and gate/fallback reasons. No default
  model, no scores, no silent substitution.
- **Fallback**: on rate limit, timeout, malformed output, quota exhaustion,
  or provider outage, walk to the next eligible model in the routing chain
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
| Gemini 3.5 Flash-Lite | `GEMINI_API_KEY` | ~15 RPM / 500 RPD / 250K TPM | public only | volume summarization/classification |
| Gemini 3.8 Flash | `GEMINI_API_KEY` | ~5 RPM / 20 RPD / 250K TPM | public only | scarce: hard agentic coding, architecture |
| Groq GPT-OSS 120B | `GROQ_API_KEY` | ~10 RPM / 100 RPD / 8K TPM / 200K TPD | public, private, sensitive | reasoning/tool-calling; only sensitive-eligible member |
| Ollama (local, libre) | none | own hardware, no quota | public, private, sensitive | free gratis+libre route; dormant until reachable at `localhost:11434` |
| NVIDIA Nemotron 3.5 Lightning | `NVIDIA_API_KEY` | ~40 RPM reported (trial terms) | public, private | primary workhorse: execution + standard coding |
| SambaNova (discovered: GPT-OSS 120B, Gemma 4 31B) | `SAMBANOVA_API_KEY` | **unavailable** — see below | public | parked: no $0 route |

**SambaNova is unavailable-until-no-payment-route (402
PAYMENT_METHOD_REQUIRED).** Live calls return HTTP 402: SambaNova
requires a payment method on file even for its free tier. The $0 rule
forbids adding one, so both discovered SambaNova models are marked
`"availability": "unavailable"` in `models.json` with the reason
recorded. Selection hard-gates them (`unavailable_no_payment_route`)
even if a caller forces `dormant:false`, routing chains never append
them, and the live pool builds no adapter for them — zero wasted
calls. If a provider ever returns 402 mid-task anyway, the kernel
falls back with reason `payment_required`, refunds the quota
reservation, and parks that provider in cooldown. SambaNova rejoins
only when a genuinely no-payment route exists and the registry
availability flips back — never by adding a payment method.

Pool membership is whichever keys exist; the routing table below decides
per task type. A pool member absent from a chain is fallback-only, never
excluded. Discovered models (below) merge into the same pool from
`models.json`.

## Routing table (proven model per task type)

| Task type | Chain (preferred first) | Why |
|---|---|---|
| `plan`, `debug` (hard agentic/long-horizon coding, terminal debugging, architecture) | Gemini 3.8 Flash → Nemotron → Groq → Flash-Lite | Flash is Google's proven workhorse for long-horizon SWE/agents: 90.8% Terminal-Bench 2.1, 61.6% SWE-Bench Pro, 73.7% DeepSWE ([kie.ai comparison](https://kie.ai/blog/gemini-3-8-flash-vs-claude)); independent workload eval strong on Python + terminal debugging (discuss.ai.google.dev, Dec 2026). Scarce (20 RPD), so reserved for hard steps. |
| `code` (routine/standard coding), `execution`, `routine` (tool calls, validation, structured output, delegation) | Nemotron Lightning → Flash-Lite → Groq → Flash (`code`: Nemotron → Flash → Groq → Flash-Lite) | Lightning is NVIDIA's proven execution-layer model for long-running agents: high-volume tool calls, result validation, subagent delegation, harness-optimized training ([NVIDIA developer blog, Aug 2026](https://developer.nvidia.com/blog/nvidia-nemotron-3-5-lightning-delivers-fast-accurate-specialized-task-execution-for-long-running-agents/)). Primary workhorse where that role fits. |
| `reasoning` (reasoning-heavy, tool/function-calling, private/sensitive) | Groq GPT-OSS 120B → Flash → Flash-Lite → Nemotron | GPT-OSS 120B proven near o4-mini parity on core reasoning with strong tool use/function calling ([OpenAI, Introducing gpt-oss](https://openai.com/index/introducing-gpt-oss/)). Only sensitive-eligible member; privacy gate enforces it regardless of chain. |
| `summarize` (summarization/classification, high-volume small steps) | Flash-Lite → Nemotron → Groq → Flash | Flash-Lite's proven volume/cost tier (500 RPD free); preserves scarce Flash/Groq budget. |
| `review` | different family than the author first (Flash reviews GPT-OSS-authored, Groq reviews Gemini-authored), then chain fallback | Adversarial check shouldn't share the author's blind spots. |
| `graphics` (aliases `design`/`ui`/`visual`: UI, CSS, canvas, visual polish) | Gemini 3.8 Flash → Nemotron → Groq → Flash-Lite | Flash is the pool's strongest visual+code model; Nemotron executes second. Every graphics step (not just planning) stays on this chain, and the agent prompt injects the house design system — near-black `#070a10`, green `#39ff7a`, cyan/amber/magenta, Space Grotesk + IBM Plex Mono, small stylized type, glass/hairline/glow, one scroll region, no overlays, beauty gate — distilled from `autodev-graphics-pack/DESIGN.md` + `PROMPTS.md`. Graphics parity = identical tokens/templates/gate Frink codes from; the model executes, taste is never improvised. |

**Nemotron, honestly**: Lightning is the execution tier (30B MoE, 3B
active) — the heavy coding numbers belong to its family: Nemotron 3.5
Super at SWE-bench Verified 71.1 / Terminal-Bench 2.1 66.7
([NVIDIA model card](https://build.nvidia.com/nvidia/nemotron-3.5-super-vl-120b-a12b/modelcard),
NVIDIA-reported), Cascade-3 agentic coding at SWE Verified 75.7 /
Terminal-Bench 2.1 85.3 (NVIDIA-reported). Lightning's own proven role
is execution, which is exactly where routing puts it first. The model ID
is env-configurable (`NVIDIA_MODEL`), so the strongest free NIM variant
available can be swapped in without code changes. Trial terms still
exclude sensitive data — the privacy gate is unchanged.

**Escalation**: failed verification reclassifies the next step as `debug`
(Flash-first chain); malformed output walks up the current chain to the
next eligible model. Bounded, logged with reason. Simple rules, no score.

**Privacy**: the Gemini free tier may train on submitted data, so Gemini
is gated to `public` data only — never private or sensitive. Nemotron's
trial terms bar sensitive data. Groq is the only pool member eligible for
`sensitive` steps.

**Quota mapping + rate awareness**: the kernel enforces daily tokens +
cooldown. Per-minute rates are tracked in a sliding 60s window per
provider (actual requests, repair re-asks included): a ledger +
plain-language warning fires at 50% of the reported limit (Nemotron
20 of ~40/min), and at 80% (32/min) selection soft-switches to the
next model in the routing chain until the window drops back below the
threshold — narration says so. It is never a hard cap and never
blocks a task: if the near-limit provider is the only eligible one
(or all are), it still runs. `kernel.quotaState()` exposes per-provider
daily reservation, cooldown, and current req/min for terminal display.
A real 429 still triggers cooldown and fallback from the checkpoint.
**Usage accounting**: every real model call writes a `model.usage`
ledger event — success, malformed, reasoning-only, and repair
re-asks included. Repair/reasoning-only sub-calls are kind-tagged
components (`reasoning_only` / `malformed_no_action` / `repair`);
each attempt closes with one `kind:"attempt_total"` event (sum those
only). Quota reconciles to actual reported usage even when the reply
was garbage; unknown usage is recorded as `null` and the reservation
stands. Failed-attempt burn counts toward the agent's token budget.
Gemini caps requests/day, not tokens/day, so its
kernel daily budget is effective: RPD x ~2k tokens per typical step
(Flash-Lite 1M, Flash 40K). Groq's budget is its real 200K TPD.
- **Allowlisted tools**: read, search, exact-replace patch with diff budget,
  run tests. Paths confined to the workspace. Models propose; kernel disposes.
- **Format discipline, tolerant-first**: prompt demands one JSON action,
  parser forgives prose/think tags/code fences and salvages every action
  in a bundled reply into an execution queue (no extra model calls). A
  reply with zero salvageable actions gets one repair re-ask to the same
  provider before malformed-output fallback (empty content with
  reasoning present counts as reasoning-only malformed: repair demands
  immediate JSON with minimal reasoning and raised `max_tokens`); invalid tool/args returns
  specific schema feedback as a debug-step observation, never task death.

## Run it

```sh
npm test     # 90 tests: routing, gates, quota, fallback, discovery, e2e
npm run demo # Groq rate-limits -> Nemotron fallback -> planted defect fixed
npm run live # real acceptance vs examples/synthetic; pool = whichever of
             # GEMINI_API_KEY / GROQ_API_KEY / NVIDIA_API_KEY are in env,
             # plus discovered registry models whose keys exist
node src/cli.js discover candidates.json  # validate + integrate new models
```

Node >= 22.5, zero dependencies.

Live mode fails cleanly (exit 2, message naming the missing vars) when no
provider key is present. Live provider acceptance is **unverified** until
run with a real key against the synthetic target — including the Gemini
model IDs (`gemini-3.5-flash-lite`, `gemini-3.8-flash`), which are
config-overridable via `GEMINI_LITE_MODEL` / `GEMINI_MODEL`. The demo and
tests use scripted fake providers and a stubbed fetch, so no network or
secrets are needed.

## Model discovery + auto-integration

The pool grows itself, under guardrails. A scheduled discovery search
(Frink's cron) regularly looks for new free models and **only proposes
candidates from official provider docs** — it never integrates anything
directly. Candidates are data, intake-shaped:

```json
{ "id": "acme/acme-coder-1", "provider": "acme",
  "baseUrl": "https://api.acme.example/v1", "model": "acme-coder-1",
  "envKey": "ACME_API_KEY", "free": true,
  "dataClasses": ["public", "private"],
  "limits": { "rpm": 20, "rpd": 200, "tpm": 50000, "tpd": null },
  "context": 128000, "tools": true, "structured": true,
  "provenRole": "execution",
  "evidenceUrl": "https://docs.acme.example/free-tier" }
```

`node src/cli.js discover candidates.json` validates each candidate
under hard gates (`src/discovery.js`) and integrates the survivors
into `models.json` (the registry: data, not code; pool descriptors
load from it merged with the built-ins, built-ins win id clashes).
Duplicates are a no-op; rejections name every failed gate.

Guardrails, non-negotiable:

- **$0 + terms + privacy gates**: `free` must be literally true (paid
  or unknown never joins), `baseUrl`/`evidenceUrl` must be https
  (evidence = official provider docs), `dataClasses` must be an
  explicit subset of public/private/sensitive and is enforced again
  at selection time, and real free-tier `limits` must be stated.
- **Keys via secure entry only**: `envKey` is the NAME of the env var;
  secret material anywhere in a candidate is rejected. A model whose
  key is absent stays **dormant** in the pool — listed, never called —
  and goes live seamlessly when the key appears in env.
- **Quarantine**: a new model is fallback-only for its first **5
  successful calls** (tracked in quota state + persisted back to the
  registry), then promoted to its proven-role chain position —
  **appended** after the proven primaries, never displacing them
  without evidence. Joining and promotion are ledger events with
  plain narration: "New model joined the pool: …".

## Boundaries

$0 spending, no paid fallback, branch-only writes and draft PRs in real
repos, secrets never reach the model or the ledger, human approval for
destructive/external actions and for any merge or production deploy.

## Stop + rollback

`runTask(..., { signal })` takes an `AbortSignal`: aborting stops the task
cleanly at the last checkpoint (`task.stopped` in the ledger, result
`{ ok:false, stopped:true }`). Every `apply_patch` records the file's
before-content in the ledger (`file.changed`, `before:null` = task created
it; `find:""` creates a new file). `rollbackTask(kernel, tools, taskId)`
deletes exactly that task's changes — modified files restored, created
files removed — and logs `task.rolled_back` with the file lists. Rollback
is idempotent and works from the ledger after a restart.

## Delegate / subagents

The agent tool `delegate {goal, taskType?, maxSteps?, maxTokens?, write?}`
spawns a bounded subagent: its own task id and ledger branch, step budget
(default 4, max 8) and token budget (default 10k), **read-only by default**
(`apply_patch` denied unless the parent explicitly grants `write:true`),
**depth cap 1** (subagents cannot delegate), max 3 concurrent (execution is
sequential; the cap is a hard guard). Routing/quota are inherited through the
same proven-role table — no ranking — and the parent's `AbortSignal`
propagates, so stop stops the subagent too. It returns
`{childTaskId, ok, summary, usageTokens, filesRead, evidence:[ledger seqs]}`;
the parent ledger records `task.delegated` + `task.delegation_result`, and a
subagent failure is isolated as a result, not parent death. A
successful **write** delegation auto-verifies once (deterministic
`run_tests`, no model call): green completes the parent task `done`
immediately (`task.completed` with `viaDelegation`, queued
`run_tests` discarded) instead of looping re-verification; red feeds
back as a debug observation. Read-only delegation never auto-dones —
the parent decides the next step. Write-granted
subagent changes are mirrored into the parent ledger (`file.changed` with
`viaDelegate`), so parent rollback deletes them too. Earns its quota for
exploration, review, and isolated failure — not sequential coding steps.

## Plain-language narration

`runTask(..., { onEvent })` calls `onEvent(text, event)` live as each
ledger event happens, translated to simple terms by `narrate(event)`
(`src/narrate.js`): "Reading src/tasks.js", "Nemotron is thinking…",
"Patch didn't fit, trying another way", "Tests passed ✓", "Stopped —
nothing more will change", "Rolled back 2 files — changes deleted".
Bookkeeping events (checkpoints, step records) narrate to `null` and are
skipped; helper (delegate) lines are prefixed `Helper — …`.
`rollbackTask(kernel, tools, taskId, onEvent)` narrates too. The CLI
demo/live modes print the feed with a `›` prefix.

## Efficiency: fewer failed runs, fewer burned calls

Deterministic layer (`src/efficiency.js` + agent loop), measured with
scripted fake providers:

- **Repo-map packet** (first prompt only, capped 4k chars): file tree,
  test command, goal-keyword snippets, named-file contents. The model
  starts oriented instead of spending 1–3 exploration calls and
  hallucinating imports; later prompts don't re-send the file list.
- **Loop detection**: identical action repeated → specific correction
  + debug step; third repeat → clean loop stop with narration. Same
  failed patch anchor twice → correction with the file's exact current
  text; third attempt never executes. A looping run now dies in ~3
  calls instead of burning the whole step budget.
- **Dedupe**: identical read/search served from cache (invalidated on
  patch); duplicate salvaged actions in a bundled reply dropped before
  execution — zero steps, zero calls. But deduped repeats still count
  toward loop detection (each cache-served repeat burned a model call
  to propose): 2nd deduped repeat → hard correction + debug step,
  3rd → clean loop stop.
- **Trimming + compaction**: observations head/tail-trimmed with line
  numbers (≤3k chars), search capped at 30 hits, history older than
  the last 2 steps compacted to one line each — prompt tokens stop
  growing linearly (measured >3x smaller history at 8 steps).
- **Early done-check**: tests run deterministically after every patch
  (no model call asking for `run_tests`); green prompts done directly,
  red feeds the exact failure as debug. Done reuses the cached result
  when nothing changed since.
- **Budget guard**: per-task caps (default 40k tokens / maxSteps+4
  calls; delegate passes its own), narration + prompt warning at 70%,
  clean stop at cap with checkpoint preserved; queued salvaged actions
  drain free at cap.

## Knowledge digest

Every task prompt carries the distilled AutoDev playbook (`src/knowledge.js`, core + task-type slice for game/app/website/code/graphics, <=1500 tokens): evidence-or-it-didnt-happen, small verified steps, architecture, APIs/quota, security, mobile-first UI, games, deployment, pitfalls with fixes. Full reference: `autodev-knowledge/PLAYBOOK.md` + `checklists.md` (preflight/beauty/security/ship gates) + `ROADMAP.md` (next buildable categories + capability upgrades). Self-review loop (default on, `review:false` opts out): after tests pass a different-family model critiques the actual diff vs goal/gates, one repair round max, second rejection ends not-ok with evidence preserved; no different family in pool = ledgered skip. Visual QA (`src/visualqa.js`): pure overflow/contrast/target/viewport assertions over generated HTML + screenshot spec (390x844, 1280x800) for headless runs.

## License — free as in gratis, free as in libre

MIT (see `LICENSE`). Use, copy, modify, publish, sell — keep the
copyright + permission notice. AutoDev is FOSS-first: libre
dependencies/tools/models preferred (local Ollama/llama.cpp, open
weights), license checked before anything is added, no copyleft that
conflicts with MIT output, attribution kept, proprietary edges labeled
with their libre alternative. Full audit + migration path:
`autodev-knowledge/FOSS.md`.

## Fake-done gate + provider error detail (2026-12-25)

Build tasks (`graphics/design/ui/visual/code/execution/game/app/website/mobile/windows/feature/fix/build`, or `requireChange:true`) cannot claim `done` with an empty net diff: verification rejects it (`task.fake_done_rejected`) and feeds back exact correction. The only no-diff exit is an explicit `done.args.noChange` justification, ledgered as `task.no_change_justified`. Patch-then-revert is still empty diff. Provider failures ledger `errorDetail` + `status` on `model.fallback`/`model.usage` — no more status-0 mystery `provider_unavailable`. Gemini Flash observed hanging >120s on trivial prompts while Flash-Lite answered ~1s on same endpoint/key (scarce-quota hang, not model-id/endpoint); bridge bounds Flash to 45s/2048 tokens and falls back fast. Graphics tasks are scaffold-first in the bridge: house-token `index.html` pre-created with one marked edit section, model patches only inside markers.
