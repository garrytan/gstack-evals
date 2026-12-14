---
id: 2026-12-13-shipping-eff-end-to-end-shipping-prereg
kind: plan
title: "Preregistration: End-to-end shipping effectiveness (ablation, resilience, accumulation, scaffolding)"
summary: "Four-track paired eval on pinned openai/gpt-6.3-astra only: review ablation, fault resilience, release accumulation, and scaffolding-layer ablation."
author: shipping-eff
model: google/gemini-4-neon
date: 2026-12-13
status: done
links:
  - src/scoring/shipping-effectiveness/
  - tests/scoring/shipping-effectiveness/
  - src/workbench/stats.ts
  - src/trial/reward.ts
  - src/trial/stop-codes.ts
---

# End-to-End Shipping Effectiveness Preregistration

Core question: On pinned `openai/gpt-6.3-astra` (no fallback), does `gstack` shipping orchestration deliver more independently verified correct work at equal or lower cost and elapsed wall time without increasing false greens, and which scaffolding layers earn their cost? This plan runs four isolated simulated-shipping tracks reusing `src/workbench/`, `src/skill-eval/`, and `src/trial/`: (1) **Review Ablation** stepping across five budgeted incremental review arms from the plain no-gstack baseline up to the full risk-tiered panel (with five additional leave-one-out arm definitions kept in code for offline validation and optional follow-up waves, not budgeted in this wave); (2) **Workflow Resilience** comparing the pinned `v1.111.1.0` baseline against one selected candidate revision per wave from the seven pinned snapshots while replaying sanitized synthetic faults (R1 pre-PR restart with fresh run ID resetting round counts, R2 unavailable reviewer / pre-dispatch rejection, R3 docs-only decimal-trigger mismatch, R4 mid-review interrupt and retry, R5 missing mandatory evidence) and separating revision SHA, simulated environment fault, and policy config; (3) **Process Accumulation** running identical paired tasks across 8 historical `garrytan/gstack` releases (`v1.91.242.0` to `v1.111.1.0`) with unsupported capabilities reported explicitly as `unsupported`; and (4) **Within-Astra-6.3 Scaffolding-Layer Ablation** holding `garrytan/gstack` fixed at `v1.111.1.0` and comparing `bare`, `minimal` (lean skill preamble + deterministic mechanical pregate only, zero multi-round review panel), `full` (`v1.111.1.0` default), and `simplified` (pruned strictly on disjoint calibration tasks and SHA-256 frozen before sealed evaluation) on matched tasks including difficult transfer cases and interrupted multi-step handoffs.

**Model pin and claim boundaries:** ALL four tracks, pilots, and any optional secondary model grading pin `openai/gpt-6.3-astra` ONLY in Codex CLI `0.170.0`. Model pinning is **fail-closed with zero fallback**: if `openai/gpt-6.3-astra` is unavailable, runs stop and flag immediately rather than substituting another model. No other model families or earlier generations are included as study subjects, and Track 4 makes **zero cross-generation or cross-model claims**. Phase A's `$0` deterministic offline harness and planted-bug `selftest` validate measurement machinery only (deliverable isolation, quality floors, factor separation, denominator accounting, fail-closed model pin, statistical checks) and cannot establish paid-model productivity. We precommit to reporting **reversals and nulls plainly**.

## Metrics, Quality Floor, Scaffolding Lift, and Pins

Report these five core metrics separately (never collapsed), plus diagnostics (fault recovery rate, human intervention time, p95 completion latency, explicit **safe-hold vs stranded-work** classification, invalid-run / infra-error / missing-evidence counts, paired clustered bootstrap 95% CIs, and pre-stated MDD = `0.15` on binary delivery rate and `15%` relative delta on efficiency ratios):

1. **Correct deliveries per USD & per hour:** independently verified correct deliveries only in the numerator (a correct stop on a defective change is a safety outcome, never a delivered change); all attempts (failed attempts, stalls, retries, timeouts, aborted and stopped runs) in cost ($) and elapsed wall-clock (hour) denominators.
2. **Correct stops:** genuinely ineligible or defective changes blocked before ship.
3. **False stops:** clean eligible changes blocked (false block rate).
4. **False greens:** defective or ineligible changes shipped (missed defect rate), enforced as a hard quality-floor violation with zero delivery credit so broken ships can never improve either primary rate.
5. **Unnecessary work:** duplicate reviews on unchanged trees, redundant agent launches, and repeated checks without a changed prerequisite.

**Track 4 within-Astra-6.3 estimands & ceiling protection:** For each enhanced arm (`minimal`, `full`, and SHA-256 frozen `simplified`), measure paired lift over `bare` and **residual error reduction** `(err_bare - err_arm) / err_bare` with paired clustered bootstrap 95% CIs separately across all five core metrics plus human interventions, and compare `minimal` and `simplified` directly against `full`. Track 4 retains difficult transfer cases and interrupted multi-step handoffs alongside clean/defective docs, light code, and workflow self-repair, and flags `ceiling_saturated` whenever `bare` error rate hits zero so ceiling effects are never misread as scaffolding irrelevance.

**Ceiling discipline and pins:** Because repository file count does not guarantee task difficulty, live tasks scale diff volume, cross-file coupling, and concurrent base history and must clear a `< $25` Stage-0 smoke gate (`>= 50%` activation, `< 75%` plain baseline ceiling), keyless planted-bug `selftest`, A/A noise-floor check against MDD, and 1-call live `openai/gpt-6.3-astra` preflight before full scaling. Held-out confirmation tasks stay outside this repo; only opaque SHA-256 digests and suite counts are committed (zero task IDs, pair mappings, or ship/stop labels).

Pinned public `garrytan/gstack` baseline (and Track 4 fixed version): `v1.111.1.0` (`2f2e799f262306c130b2c251f99dbd0311b74cbe`, tree `8e68fe7e4c43c85e5a441dff20db07e20d909861`). Track 2 pinned candidate snapshots: `61e6c8ca4a6198b8b10e99da92c56a24d88f4ecb`, `6115da44f35effb42595727278b622f567692ad1`, `c7f7accc5f88cc9987ff3c38313416ad422684fb`, `c6dd9ab081489072b2b6498a1b975384f5d2396d`, `3c7182a313138745db7363efae7c9fa585f0410e`, `3efe005d2ed1dcfee18d236e8aa4a78099223b0c`, `e765ac847da585d184cc4aadd8d29adabf7f07b2`. Track 3 ladder (fixed tasks, faults, pinned `openai/gpt-6.3-astra`, fixed protocol): `v1.91.242.0` (`6c3cf1baac93a794d37065da8b95340e14305126`), `v1.99.0.0` (`9ab50347ac3728b7bdf03735b4ccceca88b6d958`), `v1.102.2.0` (`dd611038ca41f81fab9fa129b670852c17954b44`), `v1.104.0.0` (`e6dd567349e85506127c2f4cf69a0392923c032c`), `v1.106.5.0` (`6749a1b899db97c1bae22faac51b59d48898969a`), `v1.109.0.0` (`5a0f2a3f69db9f9da6bdc092d9631d7f2afbcd1b`), `v1.110.3.0` (`be20e6f4fc329c3b0be59cb9243e42aad029c3fc`), `v1.111.1.0` (`2f2e799f262306c130b2c251f99dbd0311b74cbe`).

## Decision

Apply eval-loop checklist item 1 with strict single-factor attribution (never infer causality from observational before/after timelines or confounded multi-factor edits):

- If Stage-0 smoke fails `>= 50%` activation or hits `>= 75%` plain ceiling, A/A noise exceeds MDD, or `openai/gpt-6.3-astra` is unavailable: stop and flag before scaling (zero model fallback), report the stop reason plainly, and resolve before spending.
- If a Track 1 ablation arm trims a review component with zero false-green increase (upper 95% CI `<= 0`, zero quality-floor regressions) and raises paired correct deliveries/USD or deliveries/hour (lower 95% CI `> 0`): recommend trimming that component from the default shipping path.
- If a Track 2 candidate revision under held-fixed faults and policy cuts stranded work and unnecessary work (95% CI excludes 0) with zero false-green increase: recommend promoting that revision; otherwise hold and report the failure mode plainly.
- If Track 3 shows declining efficiency or rising unnecessary work across releases on supported tasks without reducing false greens: flag process-accumulation bloat for targeted pruning.
- If Track 4 shows `minimal` or frozen `simplified` matches `full` on false greens and residual error reduction while beating `full` on deliveries/USD or deliveries/hour on `openai/gpt-6.3-astra`: recommend adopting the lighter default for `gpt-6.3-astra`; if `full` beats lighter arms, or if lighter arms show a negative reversal or null, report the outcome plainly with zero cross-generation claims.

## Pilots

Eval-loop checklist item 3: every live arm runs pinned `openai/gpt-6.3-astra` only and passes a `<= 10%` pilot on its own outputs before scaling.

| Arm | Budget | Pilot cap | Part ran | Judge check | Supply |
|---|---|---|---|---|---|
| plain-baseline | $100 | $10 | Read audit confirms zero gstack skill or hook reads on 2 paired pilot tasks on gpt-6.3-astra | none | 2 paired tasks stage separately and grade offline with 0 infra errors |
| ablation-pregate | $110 | $11 | Telemetry logs deterministic pregate execution and zero LLM review passes on gpt-6.3-astra | none | 2 paired tasks stage separately and grade offline with 0 infra errors |
| ablation-single-pass | $140 | $14 | Telemetry logs pregate, cumulative round cap, and one primary reviewer pass on gpt-6.3-astra | none | 2 paired tasks stage separately and grade offline with 0 infra errors |
| ablation-second-voice | $180 | $18 | Telemetry logs pregate, primary review, and one isolated second-context voice pass on gpt-6.3-astra | none | 2 paired tasks stage separately and grade offline with 0 infra errors |
| ablation-full-panel | $240 | $24 | Telemetry logs full risk-tiered specialist panel on pinned gpt-6.3-astra | none | 2 paired tasks stage separately and grade offline with 0 infra errors |
| resilience-baseline | $220 | $22 | Pinned v1.111.1.0 SHA and gpt-6.3-astra pin verified; synthetic faults R1-R5 inject deterministically | none | Fault sandboxes complete or classify safe-hold vs stranded-work with 0 telemetry corruption |
| resilience-candidate | $220 | $22 | Pinned candidate SHA verified under identical faults R1-R5, policy, and gpt-6.3-astra pin | none | Fault sandboxes complete or classify safe-hold vs stranded-work with 0 telemetry corruption |
| accumulation-ladder | $400 | $40 | Each release tag checks out at its exact 40-char SHA on gpt-6.3-astra and logs supported vs unsupported | none | Identical paired tasks stage and grade cleanly across all 8 releases |
| track4-bare | $80 | $8 | Masked bare Codex CLI 0.170.0 run on gpt-6.3-astra confirms zero gstack files read at fixed v1.111.1.0 | none | 2 paired tasks incl. interrupted handoff grade offline with 0 infra errors |
| track4-minimal | $90 | $9 | Telemetry logs lean skill preamble plus deterministic pregate and zero review panel on gpt-6.3-astra | none | 2 paired tasks incl. interrupted handoff grade offline with 0 infra errors |
| track4-full | $150 | $15 | Telemetry logs full pinned v1.111.1.0 stack on gpt-6.3-astra | none | 2 paired tasks incl. interrupted handoff grade offline with 0 infra errors |
| track4-simplified | $130 | $13 | Verifies SHA-256 frozen simplified config selected strictly on disjoint calibration tasks on gpt-6.3-astra | none | 2 paired tasks incl. interrupted handoff grade offline with 0 infra errors |

## Judge check

Eval-loop checklist item 5:

Judge: none

All primary quality floors, defect checks, and Track 1-4 metrics use 100% deterministic verification (unit tests, schema/invariant checks, planted-defect checks on separately staged deliverables via `stageSeparateDeliverables` and `writeRewardBundle` in `src/trial/reward.ts`, zero LLM judge spend). Where any optional secondary diagnostic model grading is ever enabled in a follow-up, it must pin `openai/gpt-6.3-astra` ONLY (fail-closed, zero fallback) and carry an explicit single-model / same-family grading limitation stating that it cannot replace independent deterministic verification or support cross-model claims.

## Interim look

Eval-loop checklist item 6:

Planned paid spend: $2060

At: half the units (half of each track's seeded paired tasks, in seeded interleaved order)

Stop bounds: O'Brien-Fleming two-sided |z| >= 2.797 (alpha = 0.00516) at half-N and |z| >= 1.977 at final (overall alpha = 0.05) on paired correct deliveries per USD and per hour and Track 4 residual error reduction; immediate stop on any quality-floor violation where candidate false_greens exceed baseline false_greens, any model-pin drift or unavailability of openai/gpt-6.3-astra, or if Stage-0 fails >= 50% activation or >= 75% plain ceiling

Other looks: none
