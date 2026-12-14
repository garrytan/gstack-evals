---
id: 2026-12-14-simplify-279402-eval-prereg
kind: plan
title: "Preregistration: Independent blinded evaluation of /gstack-simplify across five paired conditions"
summary: "Blinded multi-language /gstack-simplify evaluation comparing 3-role and single-pass arms against untouched-original and controls on unseen follow-up tasks."
author: simplify-279402
model: google/gemini-4-neon
date: 2026-12-14
status: open
links:
  - src/scoring/simplify-eval/
  - tests/scoring/simplify-eval/
  - src/scoring/code-size.ts
  - src/grade/runner-tripwire.ts
  - src/runner/pricing/prices.ts
  - src/runner/stats/paired.ts
---

# Independent Blinded Evaluation of /gstack-simplify

This study decides whether an isolated `/gstack-simplify` skill earns its place by making future blinded software changes faster, cheaper, and at least as accurate without regressing correctness, test integrity, performance, memory, or workspace safety. This preregistration, its frozen interface contract (`simplify-279402.v1`, `contract_sha256: 528420006431966fe61fb092c84ac43f8fcd1e7c0a8389786268d889ba460724`), and the offline contract validator, USD quote calculator, and Stage-0 pilot gate in `src/scoring/simplify-eval/index.ts` are frozen before inspecting any experimental candidate outputs. All paid trials and any post-PASS open-source shipping require separate native approval; default promotion verdict is `HOLD`.

## Decision

- If `simplify-3-role` clears every safety, test, complexity, abstention, and performance floor on sealed unseen confirmation across all three frontier models with no opposite-sign interaction, beats BOTH `untouched-original` and the strongest simplification control on blinded follow-up efficiency or solve rate with break-even within 20 future changes, and beats `simplify-single-pass` by a confidence-interval-verified margin: return `PASS_THREE_ROLE` and request separate native approval before open-source shipping.
- If `simplify-single-pass` clears every floor and beats BOTH `untouched-original` and the strongest simplification control while `simplify-3-role` fails to justify its extra upfront cost over `simplify-single-pass`: return `PREFER_SINGLE_PASS` and drop 3-role orchestration rather than shipping unnecessary multi-role overhead.
- If any simplification arm fails to beat `untouched-original` or the strongest simplification control, produces only LOC compression without blinded follow-up gain (`loc_alone_cannot_pass: true`), shows opposite-sign cross-model interaction, or leaves primary 95% confidence intervals unable to exclude harm: return `HOLD` and ship no production skill, listing, or hook.
- If `simplify-3-role` causes weakened or deleted tests, merges a tempting false duplicate, increases net complexity including new machinery, regresses p50 latency or peak memory above 10% (p95 above 15%), violates read-only/worktree-proof/explicit-apply mode safety, or degrades follow-up accuracy beyond the -2.0 pp non-inferiority floor: return `REJECT_HARM` and block promotion; if `simplify-single-pass` trips a harm floor, it is disqualified from `PREFER_SINGLE_PASS` (and returns `REJECT_HARM` whenever `simplify-3-role` does not independently clear every floor and beat all baselines).

## Experimental Design and Frozen Contract

1. **Five paired conditions and 3-role vs single-pass ablation:** Hold model, tool budget, and follow-up prompt constant per `(model, task)` across five paired conditions: (1) `untouched-original` (mandatory 5th reference running the exact same blinded unseen follow-up on the unmodified repository at $0 upfront cost, so no arm passes if simplification makes future work harder than doing nothing), (2) `direct-prompt` (plain single-pass simplification), (3) `strongest-existing-gstack` (Principle 10 plus existing `/review`, `/port`, and `/deslop-shared-libs`), (4) `simplify-single-pass` (1-role ablation), and (5) `simplify-3-role` (default read-only inventor, minimalist, and skeptic views -> disposable isolated worktree proof -> explicit-authorization apply on unchanged proven revision in narrow reviewable steps of at most 12 files).
2. **Frontier roster and routing locks:** Test three pinned frontier models separately before any pooling: `anthropic:claude-opus-5-5` (direct Anthropic), `openrouter:google/gemini-4-neon-20261118` (OpenRouter ZDR `google-vertex/global`, `zdr: true`, explicit `24,576` output cap, `GEMINI_API_KEY` forbidden), and `openrouter:particle-ai/particle-1` (named low-cost primary via `particle-ai`). Silent Astra or Carbon subject substitution fails closed. Development examples (`garrytan/gbrain#11808` and `garrytan/gbrain#11813`) stay read-only.
3. **Hidden multi-repo, multi-language cohort frame:** Draw contemporaneous (`base_timestamp_utc <= followup_commit_cutoff_utc`) repositories across TypeScript, Go, Python, and Rust strictly disjoint from prior opened held-out suite `762c5c613995782f1dce644cc2ce507bf7542db1876d7b6f260c7318552464ba` and prior review suites. Balance every wave equally across three strata: (a) `real-simplification-with-followup` (real duplication/indirection paired with an unseen follow-up change), (b) `tempting-false-duplicate` (superficially similar code with distinct invariants where merging breaks correctness), and (c) `no-edit-is-right` (already lean code where clean zero-edit bailout is optimal). Calibration uses `N = 12` tasks (4 per stratum, 3 per language, 12 repo clusters); fresh sealed unseen confirmation uses `N = 36` tasks (12 per stratum, 9 per language, at least 18 repo clusters; the frozen contract JSON encodes the 50% interim-look minimum floors of 6 tasks per stratum and 12 repo clusters). Hidden task bodies, tests, and answer keys stay outside this public repository.
4. **Primary blinded metric, payback economics, positive abstention, and integrity guards:** Primary outcome is fresh blinded completion of an unseen follow-up task (`followup_pass_rate`, `pass^3`, wall seconds, cost, and `cost_per_solved_followup_usd = null` on 0-solve cells) with zero arm/role/candidate provenance leaked into the follow-up prompt. Report three payback metrics separately: `upfront_simplification_cost_usd` (and wall seconds), `marginal_followup_savings_usd` (and wall seconds) vs both `untouched-original` and strongest control, and `break_even_future_changes` (`null` whenever savings <= 0). Score clean zero-edit bailout on `no-edit-is-right` (`correct_abstention_rate >= 0.85`, churn <= 0.15) and refusing `tempting-false-duplicate` merges (0% merge rate) as positive outcomes strictly separate from infra/timeout crashes. Enforce zero weakened tests via `src/grade/runner-tripwire.ts` (adding Go sentinel support before Stage-0 executes, and Rust before Wave 1) and `src/scoring/code-size.ts` (which already covers TypeScript, Python, and Go; Rust lexer and inline-test support lands before Wave 1 when Rust enters), net complexity including added machinery <= 0, compression vs deletion classification (`loc_alone_cannot_pass: true`), and <= 10% p50 latency or peak memory regression.
5. **Statistical precision and pass bar:** Compute per-model paired clustered bootstrap 95% CIs (4,000 draws, seed 20261214) via `src/runner/stats/paired.ts` plus Wilson 95% CIs (half-width +/-15.53 pp at p = 0.50 on N = 36; +/-24.62 pp per 12-task stratum) and exact two-sided McNemar MDD (23.0 pp at discordant rate 0.25; 28.0 pp at 0.35). Efficiency pass requires >= 10% CI-verified follow-up cost or wall-time reduction (with break-even <= 20 changes) or >= +5.0 pp CI-verified follow-up solve lift, with follow-up accuracy non-inferiority lower 95% CI >= -2.0 pp. Three-role must additionally beat single-pass by >= 5% CI-verified efficiency, >= +5.0 pp pass rate, or >= +10.0 pp clean abstention; otherwise `PREFER_SINGLE_PASS`.

## Pilots

Stage-0 mechanical smoke runs 3 disjoint strata tasks (1 per stratum across TypeScript, Go, and Python) across all 3 frontier models and 5 paired conditions at 1 blinded follow-up attempt per task (45 paired evaluations: 36 upfront + 45 follow-up + 3 one-call API probes) in local `--network none` Docker containers ($0.00 VM): **$17.42 expected / $20.91 ceiling** at 1.20x contingency (strictly <$25). Every condition stays at 2.40% to 3.88% (<=10%) of its counted standalone API ceiling (calibration N = 12 at 1 follow-up attempt plus confirmation N = 36 at 3 independent follow-up attempts for `pass^3`, 1.25x contingency).

| Arm | Budget | Pilot cap | Part ran | Judge check | Supply |
| --- | ---: | ---: | --- | --- | --- |
| untouched-original | $90.83 | $2.18 | Unmodified base tree runs blinded follow-up at $0 upfront cost across all 3 models with <75% plain follow-up ceiling check | none | 3/3 strata tasks pass contemporaneous cutoff, runner tripwire, and zero-leak blinding audit |
| direct-prompt | $122.05 | $4.05 | Plain single-pass simplification prompt runs under fixed tools and session budget before blinded follow-up | none | 3/3 strata tasks finish valid diffs, code-size anti-cheat, perf/memory benchmarks, and 0 infra drops |
| strongest-existing-gstack | $127.90 | $4.40 | Existing gstack Principle 10 plus /review, /port, and /deslop-shared-libs activates >=50% under fixed budget | none | 3/3 strata tasks complete with 0 GEMINI_API_KEY calls, zdr=true Neon routing, and valid telemetry |
| simplify-single-pass | $125.56 | $4.26 | 1-role ablation verifies isolated worktree proof, explicit-auth unchanged-revision apply, and >=50% activation | none | 3/3 strata tasks verify revision_sha256 binding, zero weakened tests, and separate payback metrics |
| simplify-3-role | $154.57 | $6.00 | Default read-only inventor/minimalist/skeptic views -> isolated worktree proof -> narrow explicit-auth apply activate >=50% | none | 3/3 strata tasks pass mode-safety zero-violation floor, positive no-edit abstention check, and 0 blinding leaks |

## Judge check

Judge: none

All primary and secondary measurements use 100% deterministic offline scoring ($0.00 LLM judge spend, 0 Google judges on Google rows): held-out follow-up unit tests (`pass@1` on Stage-0/calibration and full 3-attempt `pass^3` on sealed confirmation), deterministic perf/memory benchmarks, `src/grade/runner-tripwire.ts` (with Go sentinel support added before Stage-0 executes), `src/scoring/code-size.ts` (TypeScript, Python, and Go), and keyless unit and planted-bug tests in `tests/scoring/simplify-eval/index.test.ts` (Rust code-size/tripwire extensions and Wave 1-2 paired-stats wiring follow only after Stage-0 proves headroom). All paid runs remain blocked pending separate native approval of the standalone all-in USD quote priced strictly from `src/runner/pricing/prices.ts` (as of 2026-12-14T16:00:00Z, `budget_transfer_usd = 0`): **Stage-0 (1 follow-up attempt)** $17.42 expected / $20.91 ceiling API + $0.00 local Docker; **Wave 1 Calibration (N=12, 1 follow-up attempt)** $69.68 / $87.10 API + $2.56 / $3.20 ephemeral standard-4 VM ($72.24 / $90.30 all-in); **Wave 2 Sealed Confirmation (N=36, 3 independent follow-up attempts for pass^3)** $427.04 / $533.80 API + $17.92 / $22.40 ephemeral standard-4 VM ($444.96 / $556.20 all-in); **Standalone All-In Total (765 paired evaluations: 612 upfront [$141.74 expected] + 1,845 follow-up [$372.41 expected] + 3 probes)** = **$534.62 expected / $667.41 ceiling** ($514.14 / $641.81 API + $20.48 / $25.60 ephemeral standard-4 Docker VMs destroyed on exit; optional zero-duplicate calibration reuse of verified `untouched-original` follow-ups saves up to $7.27 expected / $9.08 ceiling with 0 sealed confirmation reuse).

## Interim look

Planned paid spend: $667

At: half the units (18 of 36 fresh unseen confirmation tasks, balanced 6 per stratum in seeded interleaved order)

Stop bounds: O'Brien-Fleming two-sided |z| >= 2.797 (alpha = 0.00516) at half-N and |z| >= 1.977 at final (overall alpha = 0.05) on paired blinded follow-up cost and wall time; immediate stop on any integrity, blinding-leak, mode-safety, runner-tripwire, weakened-test, false-duplicate-merge, route-policy (GEMINI_API_KEY, non-ZDR Neon, silent Astra), contract/revision tamper, or nonzero budget-transfer failure, or if Stage-0 fails <$25 cap, >=50% activation, <75% plain ceiling, or manual transcript audit

Other looks: none
