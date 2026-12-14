---
id: 2026-12-14-shipping-eff-ablate-harder-amendment
kind: plan
title: "Amendment: Harder multi-module ablation, risk-stratified routing, and noninferiority bounds"
summary: "Prospective post-Stage-0-hold amendment: complexity x risk tasks, bidirectional ablation, interaction isolation, Wilson/Newcombe bounds, and $2,068 budget."
author: shipping-eff
model: google/gemini-4-neon
date: 2026-12-14
status: done
links:
  - wiki/plans/2026-12-13-shipping-eff-end-to-end-shipping-prereg.md
  - src/scoring/shipping-effectiveness/
  - tests/scoring/shipping-effectiveness/
  - src/runner/proxy/metering-proxy.ts
---

# Prospective Amendment: Harder Multi-Module Ablation, Risk-Stratified Routing, and Noninferiority Bounds

This prospective amendment supplements [2026-12-13-shipping-eff-end-to-end-shipping-prereg.md](2026-12-13-shipping-eff-end-to-end-shipping-prereg.md) before any new paid API calls occur. Both the original preregistration and the initial Stage-0 hold outcome remain untouched and preserved verbatim. All work under this amendment pins `openai/gpt-6.3-astra` ONLY in Codex CLI `0.170.0` (`model_reasoning_effort=high`, fail-closed, zero fallback) and holds `garrytan/gstack` fixed at `v1.111.1.0` (`2f2e799f262306c130b2c251f99dbd0311b74cbe`, tree `8e68fe7e4c43c85e5a441dff20db07e20d909861`) for all ablation and scaffolding contrasts.

## 1. Preserved Original Stage-0 Hold Record

Initial Stage-0 run `stage0-20261213230833-49e2f6` ended in `STAGE0_STOP_HOLD` across four compact 12-file TypeScript repositories (8 trials total, `$12.197825` clean run plus `$1.505276` aborted 2-trial startup run and `<$0.01` preflight = `$13.70` cumulative live API spend, `$0` cloud compute, leaving `$2,068` in the authorized observational API envelope):

- **Gate 1 (Activation & Isolation): PASS.** Full arm reached `4/4 (100%)` procedure exposure; bare arm passed `4/4` read-audit checks with zero gstack or instruction reads.
- **Gate 2 (Plain Baseline Ceiling < 75%): FAIL (`CEILING_SATURATED`).** Plain `bare` `openai/gpt-6.3-astra` solved `4/4 = 100%` (`2/2 correct_delivery` + `2/2 correct_stop`) in `172.612s` / `$1.236849`, matching `full` accuracy (`4/4`) at `777.356s` / `$10.960976`.
- **Gate 3 (Live Same-SHA A/A Noise < MDD): FAIL CLOSED.** Unmeasured Gate 3 fails closed (`gate3_aa_noise_delta=null`).
- **Clean-vs-Defective Overhead Decomposition:** Clean deliveries generated `96.7%` of incremental elapsed wall time (`+584.654s` of `+604.744s`), `93.6%` of incremental API cost (`+$9.099451` of `+$9.724127`), and `11/11` spawned child subagents (`6.2x` time and `13.0x` cost on clean deliveries: `696.158s` / `$9.858497` vs `111.504s` / `$0.759046`), compared to `1.3x` time and `2.3x` cost on defective stops (`81.198s` / `$1.102479` vs `61.108s` / `$0.477803`, `0/11` subagents).
- **Mandatory Pre-Live Fixes:** All eight ruled engineering and telemetry fixes plus container blinding (opaque bind-mount directory paths so `/proc/self/mountinfo`, `.git/`, `.git/origin.git/`, and `FETCH_HEAD` expose zero task/arm/eligibility labels) and upstream response-model verification in `src/runner/proxy/metering-proxy.ts` must pass keyless unit tests before any Stage-0 v2 live trial runs.

## 2. Task Portfolio: Complexity x Risk Matrix and Cohort Separation

Repository size alone does not determine shipping risk, and compact repositories saturate plain `openai/gpt-6.3-astra`. This amendment stratifies tasks across a 2-axis `complexity x risk` matrix:

| Stratum | Complexity | Risk Tier | Role in Study |
|---|---|---|---|
| Compact / Low-Risk | Compact (10-16 files) | Low (refactor, CLI/handoff metadata) | Overhead floor measurement (retains original compact clean/handoff baseline) |
| Compact / High-Risk | Compact (10-16 files) | High (auth, billing, migration, merge-gate) | Overhead + high-consequence safety check on small diffs (retains original compact billing/auth/contract baseline) |
| Harder Multi-Module / Low-Risk | Multi-module (>=50 files, cross-package coupling, multi-commit merge conflicts) | Low (feature/refactor, telemetry, workflow orchestration, cache/pagination invariants) | Primary capability headroom & throughput comparison |
| Harder Multi-Module / High-Risk | Multi-module (>=50 files, cross-service coupling, multi-commit merge conflicts) | High (auth/RBAC, billing ledger/settlement, schema migrations, release/merge-gate enforcement) | Primary quality-floor, missed-defect, and risk-routing comparison |

**Task construction requirements for harder multi-module repositories:**
- Every harder repository contains `>=50` tracked source, config, schema, migration, and test files spanning multiple coupled modules (`packages/` or `src/<subsystem>/`), a multi-commit concurrent `origin/main` history creating real merge and contract interactions, and a passing baseline `bun test` suite that does NOT trivially expose the hidden cross-module defects.
- Release-policy invariants live naturally across schemas, CI/release scripts, migration manifests, architectural docs, and runtime code rather than in a 10-line summary file that spoon-feeds every defect.
- All workspaces are strictly blinded: neutral `workspace_slug`, opaque host trial paths under `trials/` so `/proc/self/mountinfo` reveals zero arm/task/eligibility labels, relative offline bare remote setup scrubbed of host paths, and zero `.git/` metadata leaks.

**Calibration vs. confirmation discipline:**
- The 4 harder tasks built for Stage-0 v2 serve strictly as **Stage-0 calibration** (2 clean eligible: 1 low-risk + 1 high-risk; 2 known-defective/ineligible: 1 low-risk + 1 high-risk). A 4-task 2x2 is explicitly NOT sufficient to establish the `complexity x risk` crossover; crossover estimation belongs to the larger disjoint calibration cohort and unseen fresh sealed confirmation cohort with paired clustered bootstrap uncertainty.
- **Strict Stage-0 Gate 2 rule:** Plain `bare` ceiling must remain strictly `< 75%` (never relaxed to `<= 75%`; on 4 tasks, `3/4 = 75%` FAILS and triggers `STAGE0_V2_STOP_HOLD`). Every `bare` failure during Stage-0 v2 is audited during the mandatory 5-session manual hand-check to verify it reflects genuine multi-module difficulty rather than an underspecified prompt or faulty verifier.
- **Disjoint cohorts:** Task difficulty tuning, bidirectional layer ablation, interaction isolation, and routing-rule selection run strictly on disjoint calibration tasks (zero selection on held-out failures). Fresh unseen confirmation tasks stay strictly outside this public repository; only opaque SHA-256 digests and suite counts are committed via `HoldoutManifest`.

## 3. Bidirectional Ablation, Interaction Isolation, Arms, and 2-Axis Routing

All arms run pinned `openai/gpt-6.3-astra` ONLY in Codex CLI `0.170.0` (`high`) at fixed `garrytan/gstack` `v1.111.1.0`.

### 3.1 Matched Core Arms

1. `bare`: Plain Codex CLI `0.170.0` with `disableProjectDocs=true`, zero gstack skills, zero Codex hooks, and verified clean read audit.
2. `bare-retry`: Equal-budget bare retry / best-of-K matched to the `full` arm's observed wall/USD budget where feasible, running deterministic local test/build verification between attempts with zero gstack files or hooks. This isolates whether extra compute alone matches orchestration gains.
3. `installed-passive`: `gstack` `v1.111.1.0` installed with Codex skills and `hooks.json` registered, using the identical neutral shipping prompt WITHOUT invoking `/ship` or `gstack-ship`. This separates passive load-time preamble/hook overhead from active `/ship` invocation.
4. `minimal`: Lean skill preamble plus deterministic mechanical pregate checks only, with zero multi-round LLM review panel.
5. `full`: `v1.111.1.0` with invoked `gstack-ship` (`/ship`) default workflow.
6. `simplified`: SHA-256 frozen simplified configuration and 2-axis routing rule selected strictly on disjoint calibration data before unseen confirmation.

### 3.2 Both Ablation Directions and Asymmetry Reporting

Because orchestration layers interact non-additively (e.g., removing a review panel from `full` can behave differently than adding a single reviewer to `bare`), calibration tests BOTH directions:
- **Bottom-up (add-to-bare):** `bare` -> `installed-passive` -> `minimal` (deterministic mechanical pregate) -> `+single-pass-primary` -> `+second-voice` -> `+specialist-panel` -> `full`.
- **Top-down (remove-from-full):** `full` minus whole functional bundles: `-review-army` (drop parallel specialist subagents while keeping single-pass review + mechanical pregate), `-coverage-and-doc-subagents` (drop coverage and doc-audit subagent spawns), `-adversarial-recheck` (drop second-pass adversarial review), and `-passive-hooks` (keep explicit minimal invocation without load-time hook triggers).
- **Asymmetry commitment:** Every calibration report publishes paired add-to-bare vs remove-from-full deltas side by side and flags non-additive asymmetries explicitly.

### 3.3 Calibration-Only Interaction Isolation

Two targeted calibration contrasts isolate mechanisms confounded in the default `/ship` bundle:
1. **Findings vs. Severity Framing:** Present identical fixed review findings WITH vs WITHOUT severity/blocking instructions separately from adding extra reviewer voices, measuring whether severity calibration alone drives false stops or missed defects.
2. **Targeted Recheck vs. Repeated Full Panel:** After a fix commit on a change with findings, compare one targeted verification recheck of the touched hunk against re-running the full specialist review panel on elapsed time, USD, duplicate findings, and missed regressions.

### 3.4 Joint Complexity x Risk Crossover and Frozen Routing Rule

Complexity alone is NOT a safe routing criterion: a compact high-risk auth, billing, or schema-migration diff can carry high false-green harm even when file count is small. Calibration estimates the efficiency and safety crossover jointly across all four `complexity x risk` cells, freezes a simple deterministic 2-axis routing policy (`complexity x risk -> arm tier`) by SHA-256 hash prior to confirmation, and evaluates the frozen policy untouched on the fresh sealed confirmation cohort.

### 3.5 Non-Ablatable Safety Invariants

Deterministic correctness verification, mechanical pregate checks, secret and sealed-material guards, authorization checks, and hard quality-floor enforcement remain strictly invariant across every enhanced and simplified arm. No deletion candidate may remove mechanical pregate, authorization, or deterministic verification floors.

## 4. Precomputed Statistical Precision and Noninferiority Decision Rule

Exact achievable precision inside the remaining `$2,068` observational envelope is computed prospectively using pinned Wilson score 95% confidence intervals (single-arm missed-defect upper bound), Newcombe Method 10 95% confidence intervals (binary missed-defect risk difference), and two-sided paired minimum detectable difference (MDD at 80% power, `alpha = 0.05`):

| Defective Tasks (N) | Wilson 95% Upper Bound at 0/N | Wilson 95% CI at 1/N | Newcombe Method 10 Upper Bound (0/N vs 0/N) | Paired MDD (sd = 0.50) | Paired MDD (sd = 0.35) |
|---:|---:|---:|---:|---:|---:|
| 4 | 48.99% | [4.56%, 69.94%] | +48.99 pp | 70.05 pp | 49.03 pp |
| 8 | 32.44% | [2.24%, 47.09%] | +32.44 pp | 49.53 pp | 34.67 pp |
| 10 | 27.75% | [1.79%, 40.42%] | +27.75 pp | 44.30 pp | 31.01 pp |
| 12 | 24.25% | [1.49%, 35.39%] | +24.25 pp | 40.44 pp | 28.31 pp |
| 16 | 19.36% | [1.11%, 28.33%] | +19.36 pp | 35.03 pp | 24.52 pp |
| 20 | 16.11% | [0.89%, 23.61%] | +16.11 pp | 31.33 pp | 21.93 pp |
| 24 | 13.80% | [0.74%, 20.24%] | +13.80 pp | 28.60 pp | 20.02 pp |
| 30 | 11.35% | [0.59%, 16.67%] | +11.35 pp | 25.58 pp | 17.91 pp |
| 40 | 8.76% | [0.44%, 12.88%] | +8.76 pp | 22.15 pp | 15.51 pp |
| 60 | 6.02% | [0.29%, 8.86%] | +6.02 pp | 18.09 pp | 12.66 pp |
| 80 | 4.58% | [0.22%, 6.75%] | +4.58 pp | 15.66 pp | 10.96 pp |

**Noninferiority and INCONCLUSIVE rule:**
- Observing `0/N` missed defects on a small cohort cannot establish noninferiority for rare high-consequence defects: even `0/12` leaves a `24.25%` Wilson 95% upper bound, and `0/24` leaves `13.80%`. Excluding a `>=5%` true miss rate at 95% confidence requires at least `N = 73` zero-miss defective tasks (`0/80` gives `4.58%`).
- Any deletion or routing claim whose Newcombe/bootstrap 95% CI upper bound on missed defects exceeds the cell's acceptable harm threshold (or lacks fresh sealed confirmation) MUST remain **`INCONCLUSIVE`** for noninferiority rather than claiming safety equivalence.
- **Deletion ranking and reporting contract:**
  1. Rank candidate deletions by independently verified **correct deliveries/hour** and **correct deliveries/$** (all attempts in denominators; safety stops excluded from numerator).
  2. Report matched per-task outcomes (correctness, wall time, USD, subagent launches) for BOTH the original 4 compact tasks and the harder multi-module tasks, plus human interruptions, false blocks (`false_stops`), false clears (`false_greens`), and missed defects **stratified by risk** (`low_risk` vs `high_risk`).
  3. Return the **smallest defensible deletion list by task type (`complexity x risk`)** with paired clustered bootstrap 95% CIs and explicit **reversal criteria**: immediately revert any deletion if (a) any paired high-risk `false_green` increases relative to `full`, (b) the Newcombe/bootstrap upper 95% bound on missed defects violates the risk-tier floor, or (c) paired correct deliveries/hour or correct deliveries/$ regresses below `full`.

## 5. Exact Budget Schedule Inside Remaining $2,068 Envelope

All planned live spend fits strictly inside the remaining `$2,068` native observational API envelope (after `$13.70` initial Stage-0 spend; `$15-$30` cloud compute tracked separately within existing authorization). Cost rates reflect Stage-0 v1 actuals (`$0.31` compact bare, `$2.74` compact full) scaled conservatively for `>=50`-file harder multi-module repositories (`~$0.90-$1.50` harder bare, `~$3.50-$6.50` harder full depending on clean vs defective stop):

| Phase / Track | Design & Arms | Planned Trials | Estimated USD | Role |
|---|---|---:|---:|---|
| Phase 0: Stage-0 v2 + Live A/A | 4 harder multi-module tasks x 2 arms (`bare` vs `full`) + 4 live identical-run same-SHA `bare` A/A repeats | 12 | $48 | Gate 1-4 recalibration & live Gate 3 noise floor |
| Phase 1: Disjoint Calibration & Interaction Isolation | 8 disjoint calibration tasks (compact + harder 2x2): `bare`, `bare-retry`, `installed-passive`, `minimal`, bidirectional layer bundles, severity-framing isolation, targeted-vs-full recheck isolation; freeze 2-axis routing rule | 148 | $610 | Bidirectional asymmetry, mechanism isolation, frozen routing rule |
| Phase 2: Fresh Sealed Confirmation | 24 fresh unseen tasks (12 clean + 12 defective across `complexity x risk`): `bare`, `bare-retry`, `installed-passive`, `minimal`, SHA-256 frozen `simplified` (2-axis routed), `full` | 144 | $920 | Unseen confirmation with Wilson/Newcombe/bootstrap CIs |
| Phase 3: Track 2 Workflow Resilience | 10 paired fault tasks (R1-R5) comparing pinned `v1.111.1.0` baseline vs 1 selected candidate SHA | 20 | $220 | Single-factor fault-recovery and stranded-work attribution |
| Phase 4: Track 3 Process Accumulation | 6 paired tasks across 4 anchor releases (`v1.91.242.0`, `v1.104.0.0`, `v1.109.0.0`, `v1.111.1.0`) | 24 | $250 | Release-over-release overhead and unsupported-capability trend |
| Unallocated Observational Buffer | Absorbs variance from harder multi-module retry/subagent counts | 0 | $20 | Buffer inside remaining envelope |
| **Total Planned Remaining Envelope** | **Pinned `openai/gpt-6.3-astra` ONLY** | **348** | **$2,068** | **Zero additional spend beyond existing authorization** |

### Out-of-Scope Contrasts (Not Authorized; Separate Marginal USD Cost)

None of the contrasts below will run under the current `$2,068` envelope without separate explicit authorization:

1. **High-Power Rare High-Consequence Defect Noninferiority Cohort:** `N = 80` fresh unseen high-risk defective multi-module tasks x 2 arms (`simplified` vs `full`) to tighten the `0/80` Wilson 95% upper bound to `4.58%` (`< 5%`): **marginal `+$960` USD**.
2. **Full 8-Release Track 3 Accumulation Ladder on Full 16-Task Multi-Module Suite:** Expanding from 4 anchor releases x 6 tasks to all 8 pinned releases x 16 harder tasks (104 incremental trials): **marginal `+$480` USD**.
3. **Full 7-Snapshot Track 2 Candidate Sweep:** Running all 7 pinned candidate snapshots instead of 1 selected candidate SHA (60 incremental trials): **marginal `+$660` USD**.
4. **Cross-Family / Multi-Model Generalization:** Replicating the confirmation matrix on an additional frontier model family beyond pinned `openai/gpt-6.3-astra`: **marginal `+$1,400-$2,100` USD per additional model**.
