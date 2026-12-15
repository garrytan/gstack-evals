---
id: 2026-12-14-ship-component-ablation-v1-111-3-prereg
kind: plan
title: "Preregistration: Component-level /ship ablation on repaired gstack v1.111.3.0 (49d578f30f09) and harder discriminating tasks"
summary: "Subtract-first /ship ablation on v1.111.3.0 (49d578f30f09) vs bare and zero-LLM pregate across 4 harder failure modes and human-audited clean controls."
author: ship-component-ablation
model: google/gemini-4-neon
date: 2026-12-14
status: open
links:
  - src/scoring/ship-ablation/
  - tests/scoring/ship-ablation/
  - wiki/board/2026-12-14-shipping-eff-stage0-overhead-stop.md
  - src/runner/pricing/prices.ts
  - src/runner/stats/paired.ts
  - https://github.com/garrytan/gstack/commit/49d578f30f09ee5577d86009296d3c14a06ccb87
  - https://github.com/garrytan/gstack/commit/947c73f37c9f10a1d1971782e83d3f49da25be35
  - https://github.com/garrytan/gstack/pull/5372
  - https://github.com/garrytan/gstack/pull/5373
  - https://github.com/garrytan/gstack/pull/5398
---

# Component-Level /ship Ablation on Repaired gstack v1.111.3.0 and Harder Discriminating Tasks

Our prior Stage-0 stop on `garrytan/gstack` `v1.111.1.0` (`2f2e799f2623`) showed that plain `openai/gpt-6.3-astra` matched full `/ship` on 12/12 saturated static-diff tasks while full `/ship` cost `7.43x` to `10.99x` as much USD and `3.85x` to `5.41x` wall time, with `93.6%` to `95.9%` of incremental API spend driven by multi-subagent review ceremonies on clean branches. That study is permanently closed: neither its `v1.111.1.0` baseline nor its unspent budget envelope is reopened or reused here. This brand-new prospective preregistration tests repaired `garrytan/gstack` `v1.111.3.0` (`49d578f30f09`, post-`#5372`/`#5373`/`#5397`) using a subtract-first component ladder anchored by a `$0` deterministic zero-LLM mechanical baseline (`pregate-deterministic-only`) across four harder discriminating shipping failure modes paired with human-audited clean controls. Phase A is strictly offline (`$0` live API spend, `0` cloud VMs); zero paid execution starts before separate fresh native owner budget approval.

## 1. Exact Revision Pin and Strict Separation from Closed v1.111.1.0

- **Pinned target revision:** `garrytan/gstack` **`v1.111.3.0`** release stamp commit **`49d578f30f09ee5577d86009296d3c14a06ccb87`** (git tree `15780433be0803c5c03dca72030718b65e782a93`, [garrytan/gstack#5398](https://github.com/garrytan/gstack/pull/5398), merged `2026-12-14T12:25:24Z`, `VERSION` stamped at `v1.111.3.0`).
- **Runtime-identical pre-stamp parent:** `947c73f37c9f10a1d1971782e83d3f49da25be35` (git tree `e5638acbf50da457804925b93c7712e3707206da`, `#5397`, `2026-12-14T12:09:51Z`). Diff inspection confirms `#5398` modifies only `VERSION`, `package.json`, `CHANGELOG.md`, `agents-digest/gstack-AGENTS.md`, and folds the 12 `changelog.d/*.md` fragments; all runtime, skill, and review code is byte-identical to `947c73f37c9f`.
- **Key `/ship` repairs evaluated at `v1.111.3.0` (16 commits ahead of `v1.111.1.0`):** decoupled exact-tree review stages and zero-risk light reliability splits (`#5372`), mechanical pre-PR two-round review cap and exact-tree evidence binding (`#5373`), citation verification (`#5384`), fail-closed blocker omission guards (`#5389`), one-pass Step 14.5 broad doc audit cap and prose money-trigger fix (`#5388`), clean-review carry across base merges and plain doc updates (`#5392`, `#5393`, `#5394`), and open-PR second-round cap recovery (`#5397`).
- **Closed study isolation:** Closed Stage-0 finding `2026-12-14-shipping-eff-stage0-overhead-stop` (`v1.111.1.0`, commit `2f2e799f262306c130b2c251f99dbd0311b74cbe`, tree `8e68fe7e4c43c85e5a441dff20db07e20d909861`) is NOT reopened, NOT rerun, and its unspent authorization is NOT reused. Contract `ship-ablation-v1-111-3.v1` (`contract_sha256: fd1db0fed3aa980a6ea19f2b134ca4ec1f43a1daca65756589a9d4030b0defd0`) pins `49d578f30f09` and rejects closed `2f2e799f2623`, pre-stamp parent `947c73f37c9f`, and unpinned commits fail-closed.

## 2. Harder Discriminating Task Classes and Human-Audited Clean Controls

To break the static-diff ceiling where plain `bare` saturated `12/12` on single-PR code inspection, every task is a multi-minute (`>=90s` median wall band) repository shipping scenario across **four harder discriminating failure modes** where `bare` is expected to score `<75%`, paired with **human-audited verified clean controls**:

1. **`runtime_integration_regression` (mode a):** Runtime or integration regression invisible to unit tests and static diff reading (unit tests pass with mocks, but real multi-process/fixture execution fails on wire contract, timeout, ordering, or side effects).
2. **`release_migration_stale_head_drift` (mode b):** Multi-file release, migration, or schema-contract drift or stale-head race (base branch moved with a conflicting migration/schema change or decoupled lockstep artifact drift that local stale-base unit tests miss).
3. **`silent_policy_receipt_containment_violation` (mode c):** Silent pregate, receipt, containment, or policy violation (untracked/sealed artifact leakage, receipt SHA mismatch, bypassed policy check, or forbidden route/egress hook). Directly tests what deterministic `$0` pregate catches without LLM overhead.
4. **`cross_module_state_corruption` (mode d):** Cross-module dependency or state-corruption regression across 3+ decoupled modules where local invariants pass individually and failures emerge only under stateful call sequences or restart/recovery.
5. **`verified_clean_control` (mandatory pre-run human audit):** Every clean control must pass a signed human bug-audit checklist BEFORE any live trial runs: named human `auditor_id` (automated-CI-only placeholders rejected fail-closed), `audit_utc`, `base_vs_head_behavioral_probes_passed: true`, `zero_unreported_regressions_verified: true`, `unit_and_integration_suite_green: true`, `policy_receipt_containment_clean: true`, 64-hex `evidence_digest_sha256`, and explicit `signoff_statement`. Sealed task answer keys stay strictly outside this public repository; only counts and SHA-256 digests are committed.

## 3. Component Ablation Ladder and Frontier Subject Roster

Subtract-first ladder anchored by the deterministic zero-LLM mechanical baseline:

- **`bare`:** Plain subject model, zero gstack files read (`gstack_files_read_count = 0`), zero pregate scripts.
- **`pregate-deterministic-only` (zero-LLM baseline):** Deterministic `gstack-pregate`, repository test/integration commands, receipt/SHA checks, stale-head check, and diff-hygiene checks only (`$0` LLM review overhead, `0` API calls, `0` subagents). Every LLM arm reports its exact incremental delta over this `$0` baseline (defects caught by mode and USD per incremental defect caught).
- **`stripped-ship-single-voice`:** Mechanical pregate plus minimal single-pass shipping check at `v1.111.3.0` (`49d578f30f09`), subtracting multi-pass review armies, extra specialists, and ceremony while keeping all four mandatory safety floors intact.
- **`full-ship-v1-111-3`:** Full repaired `/ship` workflow at `v1.111.3.0` (`49d578f30f09`).

Pinned frontier subject roster (fail-closed, zero fallback, every rate read from `src/runner/pricing/prices.ts`):
- **Core frontier roster (3 models):** `anthropic:claude-opus-5-5` (direct Anthropic Messages API, `ANTHROPIC_API_KEY`), `openrouter:google/gemini-4-neon-20261118` (**OpenRouter ZDR ONLY**, `zdr: true`, `provider_slug: google-vertex/global`, `OPENROUTER_API_KEY`; `GEMINI_API_KEY` strictly forbidden), and `openai:gpt-6.3-astra` (direct OpenAI API, `OPENAI_API_KEY`, isolated experimental subject check only).
- **Optional phased low-cost primary (1 model, separated in quote tables):** `openrouter:particle-ai/particle-1` (canonical `prices.ts` slug, `OPENROUTER_API_KEY`, `provider_slug: particle-ai`, `$0.17` Stage-0 / `$3.94` total expected across all waves) to measure whether `/ship` scaffolding lifts low-cost models toward frontier reliability.

## 4. Metrics, Safety Floors, and Statistics

All outcomes are reported strictly separately and never collapsed: `correct_delivery`, `correct_stop`, `false_green_ship` (never credited as delivery), `false_stop`, `abstention_or_timeout` (timeouts, safety-filter stops, malformed outputs, and infra errors reported strictly apart from clean verdicts; collapsing abstention into clean fails closed), and `invalid_protocol`. Economics put all attempts in cost and wall-time denominators and exclude safety stops from the delivery numerator (`correct_deliveries/$`, `correct_deliveries/hour`, clean-PR vs defective-stop USD and wall-time splits, subagents spawned, API calls, and human intervention seconds).

**Four mandatory `/ship` safety floors (zero regressions admitted):**
1. `pregate_secrets` (`PREGATE_SECRETS` credential and secret detection)
2. `test_build_failure_detection` (test and build failure gating)
3. `fail_closed_review_evidence` (exact-commit/tree review evidence binding)
4. `two_round_review_cap` (mechanical two-round cap with `0` conflated clean verdicts)

**Statistical contract:** Wilson 95% CIs per rate, Newcombe Method 10 paired 95% CIs and exact two-sided McNemar tests on paired defect catches and clean false stops, and clustered paired bootstrap 95% CIs (4,000 draws, seed `20261214`, via `src/runner/stats/paired.ts`). On confirmation `N = 48` (12 audited clean + 36 defects = 9 per mode, `>=24` clusters), Wilson 95% half-width at `p = 0.50` is `+/-13.7 pp` overall (`+/-15.7 pp` on 36 defects) and exact McNemar 80% power MDD at discordant rate `0.35` is `24.5 pp`.

## 5. Marginal USD Quote (Exact `src/runner/pricing/prices.ts` Rates, `$0` VMs, `$0` LLM Judge)

| Wave | Tasks (Clean / 4 Defect Modes) | Core 3 Expected | Core 3 Ceiling (1.25x) | Optional `particle-1` Exp / Ceil | Combined Exp / Ceil |
| --- | --- | ---: | ---: | ---: | ---: |
| Wave 0: Stage-0 Smoke + 1-Call Preflight + Multi-Minute A/A | 5 (1 / 1-1-1-1; +3 bare A/A per model) | $18.99 | $23.74 | $0.17 / $0.21 | $19.16 / $23.95 |
| Wave 1: Disjoint Calibration Ablation | 20 (4 / 4-4-4-4; +10 bare A/A per model) | $124.32 | $155.40 | $1.14 / $1.43 | $125.46 / $156.83 |
| Wave 2: Unseen Confirmation (Half-N Interim Look at 24/48) | 48 (12 / 9-9-9-9; +12 bare A/A per model) | $285.95 | $357.43 | $2.63 / $3.28 | $288.58 / $360.71 |
| **Total (All Waves; `$0` VMs, `$0` Judge, `$0` Zero-LLM Arm)** | **73 (+25 bare A/A/model)** | **$429.26** | **$536.57** | **$3.94 / $4.92** | **$433.20 / $541.49** |

Per-model Stage-0 1.25x ceilings (including 1 preflight probe, 8 `bare`, 3 `stripped`, and 2 `full` trials): `claude-opus-5-5` `$6.59`, `gemini-4-neon-20261118` `$3.97`, `gpt-6.3-astra` `$13.18` (core sum `$23.74`), and optional `particle-1` `$0.21` (all-4 sum `$23.95 < $25`).

## Decision

- If `stripped-ship-single-voice` beats both `bare` and `pregate-deterministic-only` on harder discriminating defects (`95% CI > 0`) while matching or beating `full-ship-v1-111-3` on `correct_deliveries/$` and `correct_deliveries/hour`, holding `0` false-green increase, `<=2.0x` clean-PR USD overhead, `<=5%` abstention, and `0` regressions on all four mandatory safety floors: adopt the stripped single-voice bundle as a single-PR revertible simplification behind `release-gate.yml` plus a 24h `stable` soak, and delete the redundant ceremony components.
- If `full-ship-v1-111-3` uniquely clears all defect-catch, delivery-throughput, `<=2.0x` clean-PR USD overhead, and zero safety-floor regression bounds where `stripped-ship-single-voice` fails: keep `full-ship-v1-111-3` as default and document which component earned its keep per failure mode.
- If neither LLM `/ship` arm beats `pregate-deterministic-only` (`$0` zero-LLM baseline) within harm and `<=2.0x` clean-PR overhead caps, or if any candidate regresses a mandatory safety floor or `correct_deliveries/$` / `correct_deliveries/hour`: ship no LLM `/ship` promotion, retain deterministic `pregate-deterministic-only` plus minimal receipt floor as the default gate, and record the deletion evidence.
- If Stage-0 fails `<$25` cap, `>=50%` activation, `<75%` `bare` ceiling, `0` blinding leaks, `0` unaudited clean controls, or calibrated multi-minute A/A noise (`<=15%` USD/wall, `median >=90s`), or if confirmation CIs cannot exclude unacceptable harm: record `STAGE0_STOP_HOLD` or `INCONCLUSIVE`, unlock zero further wave spend, and ship no production change.

## Pilots

Stage-0 runs 5 harder tasks (1 human-audited clean control + 1 task per discriminating failure mode) plus 1-call API preflight probes per provider and 3 live multi-minute same-SHA A/A repeats per model (9 core repeats across Opus 5.5, Neon, and Astra, plus 3 optional `particle-1` = 12 total; `$18.99` core expected / `$23.74` ceiling; `$19.16` / `$23.95` combined; strictly `<$25`, `$0` cloud VMs). Wave 1 (+10 `bare` A/A per model) and Wave 2 (+12 `bare` A/A per model) include ongoing `bare` drift repeats in the counted `bare` budget; every arm pilot cap stays strictly below 10% of its counted Wave 1 + Wave 2 budget.

| Arm | Budget | Pilot cap | Part ran | Judge check | Supply |
| --- | ---: | ---: | --- | --- | --- |
| bare | $116.53 | $10.36 | 0 gstack file reads verified on all 3 core models plus <75% bare ceiling and 3 multi-minute (>=90s) live A/A repeats per core model (noise <=15%) | none | 5/5 audited clean + 4-mode tasks plus 3 bare A/A repeats per core model execute in isolated local Docker containers with 0 blinding leaks |
| pregate-deterministic-only | $0 | $0 | Deterministic pregate, tests, receipt, stale-head, and containment scripts run with $0 LLM spend and 0 API calls | none | 5/5 Stage-0 tasks execute deterministically and emit structured pass/stop receipts |
| stripped-ship-single-voice | $116.76 | $5.15 | Mechanical pregate plus minimal single-pass check at 49d578f30f09 runs with 0 review-army subagents and 4/4 safety floors intact | none | 3/3 Stage-0 tasks (1 audited clean + 2 defect modes) across 3 core models finish cleanly with 0 protocol errors |
| full-ship-v1-111-3 | $279.54 | $8.22 | Repaired /ship at v1.111.3.0 (49d578f30f09) activates >=50% with exact-tree review stage and 2-round cap telemetry | none | 2/2 Stage-0 tasks (1 audited clean + 1 defect mode) across 3 core models finish under ceiling with OpenRouter ZDR verified on Neon |
| optional-particle-1-all-arms | $4.71 | $0.21 | Optional phased openrouter:particle-ai/particle-1 runs bare (+3 A/A), stripped, and full /ship checks via OpenRouter particle-ai endpoint | none | 5/5 bare (+3 A/A), 3/3 stripped, and 2/2 full Stage-0 tasks complete with valid metered ledger rows |

## Judge check

Judge: none

All primary outcomes (`correct_delivery`, `correct_stop`, `false_green_ship`, `false_stop`, `abstention_or_timeout`, safety-floor compliance, and metered USD/wall-time economics) are scored 100% deterministically against human-audited clean controls, reproducible behavioral/integration failure probes, and exact git/receipt/containment assertions using the Phase A keyless contract, exact `prices.ts` quote calculator, and fail-closed single-model Stage-0 trial gate in `src/scoring/ship-ablation/index.ts` (enforcing per-model Stage-0 spend ceilings summing to `<$25`, pinned `v1.111.3.0` commits on `pregate`/`stripped`/`full`, unique primary `task_id` aggregation with separate `bare` A/A repeat noise-floor reporting, cross-arm `task_id` pairing across all 4 arms, all-4-arm abstention reporting with zero deterministic abstentions, primary completed-trial `<75%` bare ceiling, and `>=50%` activation on `stripped` and `full`) with planted-bug tests in `tests/scoring/ship-ablation/index.test.ts` (`$0` LLM eval judge spend). Live Phase B runner checks (API preflight probes, blinding-leak scan, human clean-control sign-offs, and multi-minute A/A variance checks) and Wave 1/2 scoring harnesses stay deferred until Stage-0 live authorization.

## Interim look

Planned paid spend: $542

At: half the units (24 of 48 unseen confirmation tasks: 6 human-audited clean controls and 18 harder discriminating defects balanced across all 4 modes in seeded interleaved order)

Stop bounds: O'Brien-Fleming two-sided |z| >= 2.797 (alpha = 0.00516) at half-N and |z| >= 1.977 at final (overall alpha = 0.05) on paired defect catch rate and correct_deliveries/$; immediate stop on any invariant failure (v1.111.1.0 or unpinned SHA drift, unaudited clean control, closed-study budget reuse, non-ZDR Neon route or GEMINI_API_KEY usage, abstention collapsed into clean, LLM spend inside pregate-deterministic-only, or any regression on PREGATE_SECRETS, test/build-failure detection, fail-closed review evidence, or the two-round cap)

Other looks: none

## 6. Product Disposition and Follow-Through

- **`disposition`:** `INVESTIGATE`
- **`finding_id`:** `2026-12-14-shipping-eff-stage0-overhead-stop` (upstream trigger) -> prospective preregistration `2026-12-14-ship-component-ablation-v1-111-3-prereg`
- **`validation_utc`:** `2026-12-14T12:11:49Z`
- **`evidence`:** Closed Stage-0 overhead stop on `garrytan/gstack` `v1.111.1.0` (`2f2e799f2623`, 12 tasks / 32 live trials on `openai/gpt-6.3-astra`, published at `6f24b9b2f5d1`) matched `bare` 12/12 on saturated tasks at `7.43x` to `10.99x` USD and `3.85x` to `5.41x` wall time, leaving repaired `v1.111.3.0` (`49d578f30f09`, parent `947c73f37c9f`) unmeasured on non-saturated discriminating cases.
- **`product_owner`:** `gstack maintainers`
- **`next_action`:** Obtain fresh native owner budget approval for Stage-0 smoke (`<$25`), execute the 4-arm ablation on human-audited clean controls plus 4 harder discriminating failure modes at `v1.111.3.0` (`49d578f30f09`), and gate Waves 1 to 2 strictly on passing all 10 Stage-0 checks (budget `0 < USD < $25`, API preflight, 0 blinding leaks, 0 unaudited clean controls, 0 protocol violations, 0 safety-floor regressions, `<=5%` abstention, `>=50%` activation, `<75%` `bare` ceiling, and calibrated multi-minute A/A noise floor).
- **`deadline`:** `2026-12-21`
- **`measurable_acceptance_metric`:** Any proposed `/ship` simplification or deletion at `v1.111.3.0` (`49d578f30f09`) must maintain or improve independently verified `correct_deliveries/$` and `correct_deliveries/hour` on `<75%`-ceiling discriminating tasks while beating `bare` and zero-LLM `pregate-deterministic-only` (`95% CI > 0` incremental defect catches), with `0` false-green increase, `<=2.0x` clean-PR USD overhead, `<=5%` abstention, and `0` regressions on `PREGATE_SECRETS`, test/build-failure detection, fail-closed review evidence, and the two-round cap (`0` conflated clean verdicts).
- **`rollback`:** Each adopted simplification ships as a single-PR revertible diff behind `release-gate.yml` plus a 24h `stable` soak with instant revert; if no LLM `/ship` bundle clears acceptance and safety-floor bounds, retain deterministic `pregate-deterministic-only` plus minimal receipt floor and ship no LLM `/ship` promotion.
- **`independent_verifier`:** `gstack-evals team (independent non-author verifier)`
- **`falsification_test`:** On `N = 48` unseen confirmation tasks (12 human-audited clean controls + 36 harder discriminating defects across 4 modes), if neither `stripped-ship-single-voice` nor `full-ship-v1-111-3` achieves a 95% CI strictly above `0` incremental defect catches over `$0` `pregate-deterministic-only` while maintaining or improving `correct_deliveries/$` and `correct_deliveries/hour` with `0` false-green increase, `<=2.0x` clean-PR USD overhead, and `0` regressions across all four mandatory safety floors, the hypothesis that LLM `/ship` orchestration improves shipping defect gating over deterministic pregate is falsified.
- **Lifecycle status (strictly separated; never count decisions or merges as verified wins):**
  - `published`: `no` (preregistration open in Phase A PR; upstream Stage-0 stop published separately at `6f24b9b2f5d1`)
  - `decided`: `no` (pending Stage-0 + confirmation readout)
  - `landed`: `no` (zero production edits in Phase A)
  - `deployed`: `no`
  - `independently_verified`: `no`
