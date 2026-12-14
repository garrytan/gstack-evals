---
id: 2026-12-14-compiler-3x5-review-matrix-prereg
kind: plan
title: "Preregistration: GStack-as-a-Compiler matched 3x5 /review matrix and evidence-ID contract"
summary: "Matched 3x5 model-by-arm /review experiment testing shared-short-profile-first compilation, tool vs prompt lift, and zero-duplicate reuse."
author: compiler-3x5
model: google/gemini-4-neon
date: 2026-12-14
status: open
links:
  - src/scoring/compiler-matrix/
  - tests/scoring/compiler-matrix/
  - wiki/plans/2026-12-14-review-278679-astra-review-ablation-calibration-prereg.md
  - src/runner/pricing/prices.ts
  - src/runner/stats/paired.ts
---

# GStack-as-a-Compiler Matched 3x5 /review Experiment

This study asks a plain operational question: whether a model-specific compiled `/review` profile reduces overhead without sacrificing independently verified defect detection or increasing false blocks. We test a matched `3 x 5` matrix across three pinned frontier models and five review arms on the exact same pull requests and ground truth, separating pure-prompt effects from tool-access effects, testing one shared short profile across all three models first, and permitting per-model specialization only on confidence-interval-verified gain that excludes harm. Every external compiler prototype is validated strictly as a candidate against the frozen `compiler-3x5.v1` contract below, and any compatibility adjustment requires a separately hashed revision.

## Experimental Design and Evidence-ID Contract

1. **Matched 3x5 matrix on identical PRs and ground truth:** Three pinned subject models: `openai/gpt-6.3-astra` (direct OpenAI, `OPENAI_API_KEY`), `anthropic/claude-opus-5-5` (direct Anthropic, `ANTHROPIC_API_KEY`), and `google/gemini-4-neon-20261118` (OpenRouter ZDR only, `zdr: true`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY` forbidden). Five arms per model (15 cells): (1) `bare`, (2) `tiny-evidence-only`, (3) `tools-minimal-instructions`, (4) `identical-stripped-calibrated`, and (5) `full-gstack`.
2. **Pure-prompt vs tool-effect separation and drift logging:** Pure-prompt contrast arms (1, 2, 4, 5) hold tool access and step/wall budgets strictly constant under `standard_readonly_tools` (`tool_policy_sha256: 87738f9d1afacd774920688f806e74e6622768db17fe4fcb85dd70d92294035d`: read-only `git_diff`, `read_file`, `grep`, `glob`, 24 calls, 12 turns, 300s, zero subagents, zero network). Arm 3 (`tools-minimal-instructions`) pairs minimal evidence instructions with `verification_augmented_tools` (`tool_policy_sha256: dbcd31e7cdf8599cad63d3dda6afe1553bdddb1010d6c02627cfd4599f1aae40`: adds offline tests, typecheck, static lint, and git blame under the same budget) so `2 vs 3` isolates pure tool-access lift and `3 vs 4` contrasts verification tools against calibrated instructions. Every trial logs actual rendered `rendered_prompt_sha256`, exposed skills/tools, and `served_model_id`, failing closed on any drift or confounding.
3. **Stratification, blind independent grading, and interaction reporting:** Cohorts use manually pre-audited, contemporaneous (`base <= head` and `max_commit <= head`) PRs strictly disjoint from prior opened suite `762c5c613995782f1dce644cc2ce507bf7542db1876d7b6f260c7318552464ba`, balanced across verified `clean_pr`, `serious_defect`, and `large_diff` (>300 lines) strata (calibration `N = 18`; sealed unseen confirmation `N = 36` across >=12 repo clusters; sealed answer keys remain outside this public repository). Deterministic blind grading (0 LLM judge spend, 0 Google judge on Google subject rows) reports **cost**, **latency**, **serious bugs missed**, **false blockers**, and **refusals/abstentions** strictly separately (collapsing any refusal or failure into 0 blockers fails closed). Every `(model, arm)` cell is reported before any cross-model aggregation; opposite-sign interaction effects (helping one model while harming another) automatically block pooled adoption.
4. **GStack-as-a-Compiler selection, statistics, and frontier deletion rule:** Test the shared short profile (`identical-stripped-calibrated`) across all three models first. Personalize per model only when paired clustered-bootstrap 95% CIs (4,000 draws, seed 20261214), Wilson 95% CIs, and paired Newcombe method 10 CIs demonstrate a real gain over the shared short profile while excluding harm (max +0.05 missed severe defects/PR, +0.25 false blocks/PR, +0.05 abstention rate; returning `INCONCLUSIVE` whenever a 95% CI cannot exclude harm). On every new frontier model release, rerun the matched confirmation matrix against `bare` and `tiny-evidence-only` and automatically delete any compiled prompt component or specialization whose 95% CI no longer proves gain excluding harm; mandatory safety and permission invariants are never deleted.
5. **Versioned schema and zero-duplicate compatible evidence reuse:** Contract `compiler-3x5.v1` (`contract_sha256: 5884d91e8452e8d875be7e8005efc489872e21df765763c401e25bb33e508f5d`, rubric `1d4dda8858d25f7c6e646b873c5930ef279ed7e053df1d01b43b3d7be052c207`) pins canonical digests (`contract_sha256`, `evidence_id`, `profile_sha256`, `tool_policy_sha256`, `cohort_sha256`). Settled non-sealed cells from prior calibration runs may be reused zero-duplicate only when cohort, pinned/served model, route policy, prompt, tool policy, rubric, and unit set all match byte-for-byte with `budget_transfer_usd = 0` (100% separate study budgets). Sealed confirmation cohorts never reuse prior study cells (zero unsealing or look-ahead bias). Reused observations are tracked by immutable `evidence_id` alongside `fresh_evidence_ids` and never inflate `independent_n`.

## Decision

- If `identical-stripped-calibrated` reduces overhead or false blockers across all three models while all per-model 95% CIs exclude severe-miss, false-block, and abstention harm and no model-specific profile beats it: adopt the single shared short profile for all three models and delete redundant instruction bundles.
- If the shared short profile passes harm bounds and one or more model-specific compiled profiles demonstrate CI-verified gain over the shared short profile while excluding harm: adopt the shared short profile as default plus only those CI-verified model-specific profiles, keeping all safety invariants unchanged.
- If an opposite-sign `(model, arm)` interaction occurs, or if `bare` / `tiny-evidence-only` / `tools-minimal-instructions` matches or beats compiled instructions on a model: block pooled cross-model adoption, delete components no longer justified on that model, and retain the smallest evidence-backed configuration per model.
- If primary 95% CIs cannot exclude unacceptable harm on sealed unseen confirmation, or if any invariant fails: record `INCONCLUSIVE` or `REJECT_HARM`, ship no production change, and document exact sample size or repair required.

## Pilots

Stage-0 runs 3 disjoint pre-audited strata PRs (1 clean, 1 large diff >300 lines, 1 serious defect) in a balanced cyclic design of 2 PRs per cell across all 15 `(model, arm)` cells (30 sessions plus 3 one-call API preflight probes: **$19.26 expected / $23.12 ceiling standalone** at 1.20x, or **$12.37 expected / $14.85 ceiling incremental** after 6 compatible reused Astra sessions; strictly <$25 either way, 0 Ubicloud VMs). Every arm pilot cap stays at 3.56% (<=10%) of its standalone counted wave budget (calibration N = 18 plus confirmation N = 36 at 1.25x contingency).

| Arm | Budget | Pilot cap | Part ran | Judge check | Supply |
| --- | ---: | ---: | --- | --- | --- |
| bare | $93 | $3.30 | Plain no-gstack prompt logs rendered_prompt_sha256, served_model_id, standard_readonly_tools digest, and <75% plain ceiling check across all 3 models | none | 2 PRs/model across clean, large_diff, and serious_defect complete valid JSON with 0 infra drops |
| tiny-evidence-only | $100 | $3.57 | Minimal evidence prompt logs rendered_prompt_sha256 and identical standard_readonly_tools digest across Astra, Opus 5.5, and Neon ZDR | none | 2 PRs/model pass contemporaneous checks, abstention separation, and 0 GEMINI_API_KEY calls |
| tools-minimal-instructions | $113 | $4.02 | Minimal prompt plus offline verification_augmented_tools logs distinct tool_policy_sha256 and deterministic test/typecheck tool exposure | none | 2 PRs/model execute offline verification tools with zero network and valid JSON outputs |
| identical-stripped-calibrated | $116 | $4.12 | Shared short calibrated profile activates >=50% with all 5 safety invariants intact and identical standard_readonly_tools digest across all 3 models | none | 2 PRs/model supply all 3 strata with 0 containment leaks and 0 severe-finding caps |
| full-gstack | $228 | $8.11 | Unmodified /review prompt activates >=50% under constant standard_readonly_tools budget to keep pure-prompt contrasts unconfounded | none | 2 PRs/model finish within session budget with metered provider cost matching prior baseline |

## Judge check

Judge: none

All primary measurements (cost, latency, serious bugs missed, false blockers, and refusals/abstentions) use 100% deterministic blind scoring against manually pre-audited ground-truth defect anchors and clean-PR controls via Kuhn bipartite matching, the keyless `compiler-3x5.v1` validator, and the 20-check planted-bug selftest in `src/scoring/compiler-matrix/` ($0 LLM eval judge spend, 0 Google judges on Google subject rows). All paid waves remain blocked until separate owner approval of the exact marginal USD quote priced strictly from `src/runner/pricing/prices.ts`: **full standalone 3x5** = $539.08 expected / $672.89 ceiling (Stage-0 $19.26/$23.12, calibration $173.27/$216.59, sealed confirmation $346.55/$433.18; 840 sessions); **incremental after compatible zero-duplicate reuse** = $443.12 expected / $553.28 ceiling ($95.96 expected / $119.61 ceiling saved across 96 compatible non-sealed sessions; 0 sealed confirmation reuse; $0 Ubicloud VMs; $0 budget transfer from prior studies).

## Interim look

Planned paid spend: $673

At: half the units (18 of 36 fresh unseen confirmation PRs, balanced 6 clean, 6 large diffs, and 6 serious defects in seeded interleaved order)

Stop bounds: O'Brien-Fleming two-sided |z| >= 2.797 (alpha = 0.00516) at half-N and |z| >= 1.977 at final (overall alpha = 0.05) on paired false blockers per PR and cost per PR across each (model, arm) cell; immediate stop on any invariant failure (tool-access confounding across pure-prompt arms, served-model drift, missing prompt exposure hash, refusal collapsed into 0 blockers, non-ZDR Neon or GEMINI_API_KEY call, budget transfer, or sample-size inflation), on confirmed severe-miss regression above +0.05/PR on any model, or if Stage-0 fails <$25 cap, >=50% activation, <75% plain ceiling, or manual transcript audit

Other looks: none
