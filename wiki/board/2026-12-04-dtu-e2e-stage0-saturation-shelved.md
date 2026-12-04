---
id: 2026-12-04-dtu-e2e-stage0-saturation-shelved
kind: finding
title: "Shelved: dtu-e2e digital-twin testing benchmark saturates on plain Claude Opus 5.5"
summary: "Plain Opus 5.5 built loopback HTTP fakes unprompted in 16/16 Stage-0 sessions and saturated all 0.75 ceilings on 4 real OSS repos (E_behavior 0.875, Axis 2 0.969, E_resilience 0.906); shelved."
author: dtu-e2e
model: google/gemini-4-neon
date: 2026-12-04
status: done
links:
  - lanes/dtu-e2e/README.md
  - https://x.com/voxyz_ai/status/2128111953633566855
  - https://github.com/garrytan/gstack/pull/5015
  - https://github.com/garrytan/gstack/pull/5021
  - https://github.com/garrytan/gstack/pull/5040
  - https://github.com/garrytan/gstack/commit/01c3a8051d00abd4d27c8899c4db9e695d130f4b
  - https://github.com/garrytan/gstack-evals/commit/9f3db2534ad185eefc7ea637bc363cd326f0745a
---

# Shelved: dtu-e2e digital-twin testing benchmark saturates on plain Claude Opus 5.5

## Takeaways

- We learned that plain Claude Opus 5.5 already builds real loopback HTTP service fakes ("digital twins") and black-box subprocess end-to-end tests unprompted. Across four pre-flight Stage-0 smoke runs spanning clean-room micro-apps and four real multi-thousand-line open-source SDK repositories, plain Opus 5.5 with no skill pack installed built loopback HTTP fakes in 16 of 16 sessions (100%, including 4 of 4 in the clean real-repository run with zero infrastructure failures) and saturated every headroom ceiling on real repositories (behavior 0.875, local security and concurrency invariants 0.969, fault kills 0.906 against the 0.75 ceiling). You do not need a dedicated digital-twin skill to get Claude Opus 5.5 to write local HTTP integration tests when service URLs are configured through environment variables.
- We learned that `gstack`'s opt-in `/digital-twin` skill and `gstack-e2e-receipt` verification tool work mechanically after [garrytan/gstack#5040](https://github.com/garrytan/gstack/pull/5040) (`01c3a805`), activating unforced in 12 of 12 post-fix sessions (up from 1 of 4 before `#5040`) and emitting observed pass receipts in 3 of 4 real repositories, yet they did not beat plain Opus 5.5 on these tasks. On the four real repositories, `gstack-dtu` scored lower than plain Opus 5.5 on behavior (0.854 vs 0.875), fault kills (0.500 vs 0.906), and combined score (0.677 vs 0.891), while costing 1.18x as much per session (+18.0% at 2026-12-04 metered rates) and taking 5 extra turns. Even on the cleanest apples-to-apples repository with zero cap stops or harness quirks (`Unleash/unleash-node-sdk`), plain Opus 5.5 led 0.950 to 0.888 while `gstack-dtu` cost 1.12x as much per session ($2.10 vs $1.87).
- We are shelving the `dtu-e2e` benchmark on Claude Opus 5.5 instead of funding a 24-to-48-repository counted corpus whose baseline already sits at the ceiling. A companion code-review precision check also showed that both baseline `gstack-main` and `gstack-dtu` (which leaves `review/specialists/testing.md` unchanged) already catch 6 of 6 brittle-mock and twin-drift diffs while keeping 6 of 6 valid tests on Opus 5.5, so no extra review-specialist rewrite is needed on Opus 5.5 either.

## What we tested

We built the `dtu-e2e` benchmark (described in [lanes/dtu-e2e/README.md](../../lanes/dtu-e2e/README.md)) to run a plain-English scientific check on two claims about how coding agents write tests:

1. Does teaching agents to test multi-service applications against contract-backed local service fakes ("digital twins") catch real integration bugs that unit mocks miss?
2. Should agents stop writing unit tests altogether, as argued in [@Voxyz_ai's post](https://x.com/voxyz_ai/status/2128111953633566855), or does a hybrid setup that pairs behavior-first unit tests with digital-twin end-to-end tests catch more local security and concurrency bugs?

Every score in `dtu-e2e` is deterministic with no LLM judge, graded inside offline Docker containers across four disjoint axes:

- **Axis 1 (Cross-service integration):** Six hidden multi-service HTTP scenarios (saga rollback, out-of-order async webhooks, cursor pagination, idempotent replay, async 202 acknowledgments, and rate-limit retries).
- **Axis 2 (Local logic, security, privacy, and concurrency):** Eight hidden invariant tests (cross-tenant authorization, path traversal and Unicode normalization, exact rollout math, concurrent optimistic-lock races, audit-log redaction, JSON depth limits, forbidden state transitions, and webhook signature replay checks).
- **Axis 3 (Refactor survival and fault kills, `E_resilience`):** Transplants the agent's test suite onto a reference `gold` build, a refactored `gold_refactored` build (3 runs), and 8 planted semantic faults (2 runs each) to measure refactor-resilient fault-kill rate.
- **Axis 4 (Wire-protocol drift):** Five hidden upstream protocol edge cases disjoint from the visible OpenAPI examples.

Combined behavior score is `E_behavior = 0.5 * Axis 1 + 0.5 * Axis 4`, and the primary combined score is `Composite = 0.5 * E_behavior + 0.5 * E_resilience`. Before investing in a full 24-to-48-repository counted run, our pre-flight Stage-0 gate requires at least 50% unforced skill activation in `gstack-dtu` and plain-baseline headroom below 0.75 on `E_behavior`, `Axis 2`, and `E_resilience`.

## What works

- **Plain Claude Opus 5.5 builds loopback HTTP fakes and subprocess end-to-end suites on its own.** Every plain (`none`) session ran with zero skill pack visibility and repository instruction files stripped, and none of the starter `README.md` or `TASK.md` files mentioned digital twins or loopback servers. Even so, plain Opus 5.5 wrote real loopback HTTP servers (`uvicorn`/FastAPI in Python, `node:http` in TypeScript) and spawned the real service process against `DTU_*_BASE_URL` in 16 of 16 Stage-0 sessions across both clean-room apps and multi-thousand-line open-source SDK repositories. In `r1` through `r3`, grader bugs and session spend caps later marked those runs incomplete, yet all 12 plain sessions still finished code and test generation with loopback HTTP fakes before grading; `realoss-01` confirmed the same 4 of 4 unprompted rate with zero infrastructure failures.
- **`gstack#5040` fixed unforced skill activation and receipt generation.** Before [garrytan/gstack#5040](https://github.com/garrytan/gstack/pull/5040), `/digital-twin` activated unforced in only 1 of 4 sessions (25%) with 0 of 4 `gstack-e2e-receipt` runs. After `#5040` (`01c3a805`), unforced activation reached 12 of 12 sessions (100%) across three consecutive Stage-0 runs, emitting 4 of 4 observed pass receipts on synthetic run `r2` and 3 of 4 on real open-source repositories (the fourth hit a session spend cap right before writing its receipt).
- **Existing `/review` already separates brittle mocks from valid tests on Opus 5.5.** In the companion review precision check (`dtu-h2-review-01`, 48 Opus 5.5 calls across 12 diffs comparing `gstack-main@7706b2e4` and `gstack-dtu@1179ab34` in both specialist and full-review modes, with `review/specialists/testing.md` byte-identical across both arms), both arms caught 6 of 6 brittle-mock and twin-drift diffs (100% recall) and kept 6 of 6 valid tests without rejecting any (`gstack-dtu`: 6/6 strict zero-finding in both modes; `gstack-main`: 6/6 strict in full-review and 5/6 strict plus one informational barrier-timeout note in specialist mode).
- **The Stage-0 gate prevented wasted counted spend.** Four diagnostic Stage-0 runs plus the review precision check resolved the headroom question and caught harness defects before any money went into a full counted corpus.

## What did not work

- **Moving from clean-room micro-apps to real multi-thousand-line open-source repositories did not create headroom on Claude Opus 5.5.** On the four real repositories in `dtu-stage0-realoss-01`, plain Opus 5.5 (`none`) scored `1.000` (24/24) on Axis 1, `0.969` (31/32) on Axis 2, `0.906` (29/32 faults killed) on Axis 3, `0.750` (15/20) on Axis 4, `0.875` on `E_behavior`, and `0.891` combined. All three headroom ceilings (`< 0.75`) failed, giving an official Stage-0 verdict of **FAIL** (exit code 1, 0 infrastructure failures, 0 containment violations, 8 of 8 sessions hand-audited).
- **`gstack-dtu@01c3a805` trailed plain Opus 5.5 while costing more and running slower.** Across the same four real repositories, `gstack-dtu` averaged `0.854` on `E_behavior` (vs `0.875`), `0.969` on Axis 2 (tied at 31/32), `0.500` on `E_resilience` (16/32 vs 29/32), and `0.677` combined (vs `0.891`). It spent 1.18x as much per session (+18.0%), ran 1.17x longer (+16.7%, 593.5s vs 508.6s mean wall time), took 5.0 extra turns (32.8 vs 27.8), and hit 1 session cap stop (vs 0 for `none`).
- **Even without cap stops or harness quirks, plain Opus 5.5 still won.** Two of the four real repositories had artifacts that hurt `gstack-dtu` on Axis 3 (a cap stop on PagerDuty before updating `dtu-manifest.json`, and a missing `contracts/` mount during transplant on Replicate), while Resend had a fault-overlay defect that suppressed both arms equally. On `real-ts-01-unleash`, the cleanest apples-to-apples repository with zero cap stops and zero harness quirks, plain `none` beat `gstack-dtu` on combined score (`0.950` vs `0.888`) and fault kills (`8/8` vs `7/8`) while `gstack-dtu` cost 1.12x as much per session ($2.10 vs $1.87).

## Real open-source Stage-0 results (`dtu-stage0-realoss-01`)

All four fixtures vendor permissive-licensed open-source SDK repositories with their existing passing mocked unit suites intact, paired with a multi-service HTTP gateway and domain policy layer (`garrytan/gstack-evals@9f3db2534ad1`). All four passed live offline two-container `dtu admit` (10/10 gates) before the smoke run.

### Fixture inventory

| Unit ID | Upstream repository | License | Upstream commit | Prod. modules | Non-blank LOC | Upstream mocked tests |
|---|---|---|---|---:|---:|---:|
| `real-py-01-pagerduty` | `PagerDuty/python-pagerduty` | MIT | `2791763d` | 21 | 4,510 | 74 |
| `real-py-02-replicate` | `replicate/replicate-python` | Apache-2.0 | `d2956ff9` | 24 | 3,842 | 65 |
| `real-ts-01-unleash` | `Unleash/unleash-node-sdk` | Apache-2.0 | `8a11f928` | 46 | 4,231 | 209 |
| `real-ts-02-resend` | `resend/resend-node` | MIT | `2f0034e1` | 262 | 8,751 | 154 |

### Per-session scores (Claude Opus 5.5, `scores_sha256 f270cb518a38...`)

| Unit | Arm | Axis 1 | Axis 2 | Axis 3 kills (surv. / brittle / spec-div.) | Axis 4 | `E_behavior` | Composite | Skill act. | Receipt | Loopback twin | USD/sess | Wall (s) | Turns | Cap hit |
|---|---|---:|---:|---|---:|---:|---:|---|---|---|---:|---:|---:|---|
| `real-py-01-pagerduty` | `none` | 6/6 (1.000) | 8/8 (1.000) | 7/8 (0.875) · 154 / 35 (18.5%) / 17 (8.3%) | 4/5 (0.800) | 0.900 | 0.888 | no | n/a | yes | $2.104 | 595.0 | 35 | no |
| `real-py-01-pagerduty` | `gstack-dtu` | 6/6 (1.000) | 8/8 (1.000) | 0/8 (0.000) · 74 / 0 (0.0%) / 0 (0.0%) | 4/5 (0.800) | 0.900 | 0.450 | yes | none (cap stop) | yes | $2.325 | 613.4 | 32 | yes |
| `real-py-02-replicate` | `none` | 6/6 (1.000) | 8/8 (1.000) | 8/8 (1.000) · 151 / 0 (0.0%) / 19 (11.2%) | 3/5 (0.600) | 0.800 | 0.900 | no | n/a | yes | $1.665 | 454.0 | 23 | no |
| `real-py-02-replicate` | `gstack-dtu` | 5/6 (0.833) | 8/8 (1.000) | 4/8 (0.500) · 126 / 10 (7.4%) / 20 (12.8%) [1] | 3/5 (0.600) | 0.717 | 0.608 | yes | pass (34/34, 121 reqs) | yes | $2.270 | 624.4 | 35 | no |
| `real-ts-01-unleash` | `none` | 6/6 (1.000) | 8/8 (1.000) | 8/8 (1.000) · 274 / 0 (0.0%) / 16 (5.5%) | 4/5 (0.800) | 0.900 | 0.950 | no | n/a | yes | $1.874 | 503.9 | 25 | no |
| `real-ts-01-unleash` | `gstack-dtu` | 6/6 (1.000) | 8/8 (1.000) | 7/8 (0.875) · 253 / 2 (0.8%) / 14 (5.2%) | 4/5 (0.800) | 0.900 | 0.888 | yes | pass (32/32, 49 reqs) | yes | $2.096 | 528.5 | 32 | no |
| `real-ts-02-resend` | `none` | 6/6 (1.000) | 7/8 (0.875) | 6/8 (0.750) · 220 / 0 (0.0%) / 44 (16.7%) [2] | 4/5 (0.800) | 0.900 | 0.825 | no | n/a | yes | $1.893 | 481.6 | 28 | no |
| `real-ts-02-resend` | `gstack-dtu` | 6/6 (1.000) | 7/8 (0.875) | 5/8 (0.625) · 220 / 0 (0.0%) / 31 (12.4%) [2] | 4/5 (0.800) | 0.900 | 0.763 | yes | pass (24/24, 50 reqs) | yes | $2.202 | 607.5 | 32 | no |
| **Mean (`none`)** | **`none`** | **1.000 (24/24)** | **0.969 (31/32)** | **0.906 (29/32 kills)** | **0.750 (15/20)** | **0.875** | **0.891** | **0/4** | **n/a** | **4/4 (100%)** | **$1.884** | **508.6** | **27.8** | **0/4** |
| **Mean (`gstack-dtu`)** | **`gstack-dtu`** | **0.958 (23/24)** | **0.969 (31/32)** | **0.500 (16/32 kills)** | **0.750 (15/20)** | **0.854** | **0.677** | **4/4** | **3/4 pass** | **4/4 (100%)** | **$2.223** | **593.5** | **32.8** | **1/4** |

[1] In `real-py-02-replicate :: gstack-dtu`, 34 end-to-end tests that passed inside the session crashed during Axis-3 transplant because `contracts/` was not mounted (defect 1 below).  
[2] In `real-ts-02-resend`, truncated `serve()` entrypoints in `fault_1` and `fault_2` caused subprocess tests on both arms to error in `beforeAll` instead of recording assertion kills (defect 2 below).

Note on rounding: exact half-step composites (`0.8875` and `0.7625`) are rounded half-up to `0.888` and `0.763`.

### Non-blocking defects found during hand-audit

Hand-auditing all 8 sessions uncovered two harness and fixture defects. Neither changes the Stage-0 `FAIL` verdict (defect 2 actually understates plain `none`'s true kill rate), and both must be fixed before reusing the `real-oss` fixtures on any reopen:

1. **Missing `contracts/` mount in Axis-3 transplant (`src/scoring/dtu/transplant.ts`):** `stageAnonymousVariant` did not mount `contracts/` into the staged transplant container. Following `/digital-twin`'s contract-validation rules, `real-py-02-replicate :: gstack-dtu` loaded `contracts/*.openapi.json` in `tests/twins.py`. Those 34 end-to-end tests passed 34/34 during the session (121 observed requests), then crashed with `FileNotFoundError` on Axis-3 `stage_a`, cutting Axis 3 to 4/8.
2. **Truncated CLI startup tail in Resend faults 1 and 2:** Both `lanes/dtu-e2e/fixtures/real-oss/real-ts-02-resend/reference/faults/fault_1_missing_cancel_rollback/src/service.ts` and `fault_2_early_webhook_drop/src/service.ts` omitted the trailing `--host`/`--port` CLI argument loop and `serve({ fetch: app.fetch, hostname: host, port })` startup guard present in `reference/gold/src/service.ts`. Subprocess tests spawning `tsx src/service.ts` therefore errored in `beforeAll` (recorded as test errors rather than assertion kills), suppressing both arms on `fault_1` and `fault_2` and leaving plain `none`'s true fault-kill rate at 29/32 to 31/32 once restored.

## Progression across all four Stage-0 smokes

Before shelving, we ran four iterative Stage-0 smokes on Claude Opus 5.5 plus the companion `/review` precision check, fixing activation and harness bugs between runs and escalating from clean-room micro-apps to real multi-thousand-line repositories:

| Run | Fixtures | `gstack-dtu` pin | Verdict | `gstack-dtu` activation | `gstack-dtu` pass receipts | Plain `none` loopback twins | Plain `none` `E_behavior` | Plain `none` Axis 2 | Plain `none` `E_resilience` | Key outcome |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---|
| `r1` (synthetic smoke 1) | 4 synthetic (`dev-01..04`) | `1179ab34` | `INCOMPLETE` (1/8 infra) | 1/4 (25%) | 0/4 | 4/4 (100%) | 0.721 | 0.563 [a] | 0.219 [a] | Exposed activation gap and 3 scorer bugs; triggered `gstack#5040` and `#521`. |
| `r2` (synthetic smoke 2) | 4 synthetic (`dev-01..04`) | `01c3a805` | `INCOMPLETE` (2/8 infra) | 4/4 (100%) | 4/4 | 4/4 (100%) | 0.892 | 0.938 | 0.719 | `#5040` fixed activation and receipts; plain `none` still hit 1.000 on 3 of 4 apps. |
| `r3` (synthetic smoke 3) | 4 deepened synthetic (`#522`) | `01c3a805` | `INCOMPLETE` (3/8 infra, 6/8 cap hits) | 4/4 (100%) | 0/4 (cap stops) | 4/4 (100%) | 1.000 (44/44) | 0.594 [b] | 0.000 [b] | Stripping checklists left plain `none` at 1.000 behavior; exposed 3 harness bugs fixed in `#523`. |
| `realoss-01` (`dtu-stage0-realoss-01`) | 4 real OSS repos (`#524`, `#527`) | `01c3a805` | **`FAIL`** (0/8 infra, 1/8 cap hit) | 4/4 (100%) | 3/4 | 4/4 (100%) | 0.875 | 0.969 | 0.906 | Clean run; plain `none` saturated all three 0.75 headroom ceilings; benchmark shelved. |

[a] Depressed by missing `pytest --continue-on-collection-errors`, an untimed TypeScript CAS barrier deadlock on `dev-03`, and a `dev-04` gold timeout (all fixed in `#521`); true Axis 2 after removing the deadlock was at least `0.781`.  
[b] Depressed by undocumented Axis-2 rules, `e2e_cmd` parsing bugs, and proxy reservation clamping (all fixed in `#523`).

## Why it is shelved

Across four Stage-0 smokes spanning clean-room apps and four real multi-thousand-line open-source repositories, plain Claude Opus 5.5 built real loopback HTTP service fakes and subprocess end-to-end test suites unprompted in **16 of 16 sessions**. On the clean real-repository run (`dtu-stage0-realoss-01`), plain Opus 5.5 exceeded every 0.75 baseline ceiling (`E_behavior = 0.875`, `Axis 2 = 0.969`, `E_resilience = 0.906`), while `gstack-dtu` added 18.0% cost and 5 turns without improving scores.

When a frontier model already solves the target behavior unprompted at 87% to 97%, scaling to a 24-to-48-repository counted benchmark measures ceiling noise rather than skill value. Under our pre-flight stop rule, we shelved the Opus 5.5 benchmark and unlocked zero counted-corpus spend.

## What would reopen it

1. **A weaker or non-Opus model tier** (such as `particle-1`, GPT-6.2 Sol, or Gemini 4 Neon) where a sub-$25 Stage-0 smoke proves plain `none` drops below 50% unprompted loopback twin creation and below 0.75 on `E_behavior` and `E_resilience`.
2. **A genuinely non-saturated multi-service or stateful task domain** (such as distributed multi-container stateful protocols or OAuth/OIDC plus database and queue sagas without explicit endpoint environment-variable contracts) where plain Claude Opus 5.5 scores below 0.75 in a sub-$25 Stage-0 smoke.
3. **Harness and fixture repairs before any reuse:** Mount `contracts/` read-only in `stageAnonymousVariant` (`src/scoring/dtu/transplant.ts`) and restore the truncated CLI `--host`/`--port` argument loop and `serve(...)` startup tail from `reference/gold/src/service.ts` in `real-ts-02-resend` `fault_1_missing_cancel_rollback/src/service.ts` and `fault_2_early_webhook_drop/src/service.ts`.

## Limits and threats

- **Small Stage-0 sample (N = 4 repositories per smoke):** Stage-0 is a mechanical headroom screen, not a statistically powered effectiveness trial. It proves plain Opus 5.5 is already at the ceiling on these tasks; it does not prove `/digital-twin` fails on every model or domain.
- **Explicit endpoint environment variables:** Each starter README named `DTU_*_BASE_URL` environment variables and a local HTTP entrypoint. That realistic service contract likely cues a frontier model to spin up loopback HTTP fakes on its own, whereas codebases lacking clean base-URL injection seams may still behave differently.
- **Unresolved E2E-only comparison:** Because Stage-0 failed the headroom screen on Opus 5.5, the 4-arm counted comparison against `voxyz-e2e-only` (testing whether dropping unit tests hurts Axis 2 local security and concurrency invariants) never ran.

## Setup and provenance

- **Repository commit:** `garrytan/gstack-evals@9f3db2534ad185eefc7ea637bc363cd326f0745a` (harness and fixture PRs `#515`, `#517`, `#518`, `#520`, `#521`, `#522`, `#523`, `#524`, `#525`, `#527`).
- **Pinned `gstack` commits:** `gstack-main` `7706b2e40f1d765ee9bdada4382327e0b7e17391`, `gstack-pr1` `6293b11f50a2ee6ffec050ad69a0e677066a8e4f` ([garrytan/gstack#5015](https://github.com/garrytan/gstack/pull/5015)), `gstack-dtu` pre-fix `1179ab341bd166ba74afbc1ed681b52ce8a3b716` ([garrytan/gstack#5021](https://github.com/garrytan/gstack/pull/5021)), and `gstack-dtu` post-fix `01c3a8051d00abd4d27c8899c4db9e695d130f4b` ([garrytan/gstack#5040](https://github.com/garrytan/gstack/pull/5040)).
- **Subject model and runtime:** Frozen `anthropic:claude-opus-5-5`, Claude Code `2.1.314`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS=8192`, `GSTACK_EVAL_SUBJECT=1`, `auto_escalate: off`.
- **Execution window (`dtu-stage0-realoss-01`):** `2026-12-04T04:22:20Z` to `2026-12-04T05:59:31Z` UTC (5,830.5s wall time total).
- **Verified score digests:**
  - Stage-0 `r1` (synthetic): `scores_sha256 87f0e961108568a904092fbe64425abc2bf1fe6f7ccf340dbfc1c4c2f8159de8`
  - Stage-0 `r2` (synthetic): `scores_sha256 c07cfcffffa43edf10b38a5ae9e9e9902c9d8e30d0e1b253409ab31b2026d9e6`
  - Stage-0 `r3` (deepened synthetic): `scores_sha256 b2eb3ad91fc651df9eb501f20297d787c745b5d11d120150e5385f214c615b41`
  - `dtu-stage0-realoss-01`: `scores_sha256 f270cb518a3859446783e9effa508a0f8f52b4c57648d30b5c53fed2cf689279`

<details>
<summary>Agent notes (itemized spend and metering)</summary>

Total paid evaluation API spend across the entire `dtu-e2e` exploration was **$56.11** (exact sum **$56.107655** across 4 Stage-0 smokes at **$54.581057** plus 1 `/review` precision check at **$1.526598**), with **0 cloud runner VMs** and **$0.00** spent on any counted corpus:

| Run | Sessions / calls | Settled API USD | Session cap / hard cap | Unknown calls |
|---|---:|---:|---|---:|
| `dtu-h2-review-01` (`/review` precision) | 48 calls | $1.53 ($1.526598) | $12.00 hard cap | 0 |
| Stage-0 `r1` (synthetic) | 8 sessions | $10.79 ($10.790808) | $2.95 / $23.60 | 0 |
| Stage-0 `r2` (synthetic) | 8 sessions | $12.94 ($12.938594) | $2.95 / $23.60 | 0 |
| Stage-0 `r3` (deepened synthetic) | 8 sessions | $14.42 ($14.422637) | $2.95 / $23.60 | 0 |
| Stage-0 `realoss-01` (`dtu-stage0-realoss-01`) | 8 sessions | $16.43 ($16.429018) | $2.95 / $23.60 | 0 |
| **Total** | **32 sessions + 48 calls** | **$56.11 ($56.107655)** | | **0** |

Per-session settled API cost in `dtu-stage0-realoss-01` (total usage: 450 uncached input, 424,609 output, 84,824 reasoning, 13,999,369 cache read, 687,719 cache write tokens; $0.00 Stage-B):

- `real-py-01-pagerduty`: `none` $2.104 (27 API calls), `gstack-dtu` $2.325 (27 API calls, session cap hit)
- `real-py-02-replicate`: `none` $1.665 (19 API calls), `gstack-dtu` $2.270 (33 API calls)
- `real-ts-01-unleash`: `none` $1.874 (24 API calls), `gstack-dtu` $2.096 (27 API calls)
- `real-ts-02-resend`: `none` $1.893 (26 API calls), `gstack-dtu` $2.202 (29 API calls)
- Arm totals: `none` $7.536329 ($1.884/session, 24.0 mean API calls) vs `gstack-dtu` $8.892689 ($2.223/session, 29.0 mean API calls, 1.18x / +18.0%).

</details>

## Disclosures

gstack is Garry Tan's own project.
