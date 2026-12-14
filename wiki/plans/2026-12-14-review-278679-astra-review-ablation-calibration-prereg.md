---
id: 2026-12-14-review-278679-astra-review-ablation-calibration-prereg
kind: plan
title: "Preregistration: Aggressive /review ablation and discovery-vs-adjudication calibration for GPT-6.3 Astra"
summary: "Astra-only subtract-first /review ablation, two-stage blinded adjudication vs single-pass comparison, four-axis scoring, and fresh unseen confirmation."
author: review-278679
model: google/gemini-4-neon
date: 2026-12-14
status: done
links:
  - src/scoring/review-calibration/
  - tests/scoring/review-calibration/
  - scripts/workbench/review-units-grader-v2.ts
  - src/scoring/blind.ts
  - src/scoring/agreement.ts
  - src/runner/stats/paired.ts
  - src/runner/pricing/prices.ts
---

# Aggressive /review Ablation and Discovery-vs-Adjudication Calibration (GPT-6.3 Astra)

Prior held-out testing showed that current full `/review` on `openai/gpt-6.3-astra` over-escalates (97.6% blocking rate, 4.00 false blockers per PR, 6.60 on diffs over 300 lines), while a cross-family confidence gate cut false blockers on Astra at the cost of a severe blocking-recall collapse on Claude Opus 5.5. This plan aggressively ablates `/review` for `openai/gpt-6.3-astra` first with **zero family-wide generalization** (`scope_claim: astra_only`), subtracts whole instruction bundles before adding back only demonstrated wins, and tests whether separating severity-free discovery from blinded adjudication beats a stripped single pass. Every deterministic correctness, authorization, and safety/permission floor stays strictly invariant across all arms.

## Experimental Design and Frozen Rubric

1. **Subtract-first ablation ladder (Astra 6.3, Codex CLI 0.170.0, effort high):** Compare `bare` (plain no-gstack), `tiny-evidence-only` (minimal single-pass evidence prompt), `current-full` (v1.111.1.0), four single-bundle subtractions removing (a) `severity_language`, (b) `mandatory_checklists`, (c) `extra_reviewers`, and (d) `repeated_passes`, `strip-all-four` (all four removed with safety floors intact), `v4-single-pass-calibrated` (calibrated single pass with rubric discipline), and `rebuilt-single-pass` (adding back only bundles that demonstrate a calibration win).
2. **Two-stage blinded separation vs single pass:** Stage 1 (Discovery) emits severity-free findings with no blocking verdict. Deterministic `stripDiscoveryProvenance` strips model, arm, tool, pass, severity, confidence, and blocking tokens and seals each packet with `content_sha256` and `packet_sha256`. Stage 2 (Independent Blinded Adjudication) reuses the identical blinded Astra discovery packet across three judges: `Astra 6.3 -> calibrated Astra 6.3`, `Astra 6.3 -> Opus 5.5`, and `Astra 6.3 -> Neon` (OpenRouter ZDR `google/gemini-4-neon-20261118` only, never `GEMINI_API_KEY`), benchmarked against `Opus 5.5 -> Opus 5.5`, `Neon -> Neon`, `Neon current-full`, and single-pass Astra controls. We explicitly test whether a stripped single pass beats two-stage.
3. **Frozen adjudication rubric (pinned before unseen confirmation):** Contract `review-278679.v1` (`contract_sha256: fdb6d79e869f1e3afb966e29ccc1315b03d4c75b062846c08b59f8f6b4f9174b`, `frozen_rubric_sha256: 1d4dda8858d25f7c6e646b873c5930ef279ed7e053df1d01b43b3d7be052c207`). Every `block` verdict requires all four elements: (1) concrete `triggering_condition`, (2) `expected_vs_actual`, (3) `attributable_regression` linked to the diff, and (4) `material_consequence`, plus documented `counterevidence_checked`. Zero blockers (`clean`) are explicitly allowed with substantive counterevidence; uncertainty stays `investigate`; real severe findings are never capped.
4. **Four separate measurements (never collapsed):**
   - **Discovery:** severity-agnostic recall of independently established defects (overall, severe, large-diff severe, and precision-gated useful recall).
   - **Adjudication:** clean-PR false-block rate, false blocks per PR, blocking precision, and false-clear rate on discovered severe defects across identical blinded packets (with pairwise Cohen's kappa).
   - **Abstention:** refusals, incomplete reviews, malformed outputs, timeouts, infra errors, and unsupported judgments reported strictly apart from clean verdicts (collapsing abstention into 0 blockers fails closed).
   - **Economics:** verified defects caught per dollar and per minute, review rounds, elapsed time, human interruptions, and total cost to correct delivery including downstream rework.
5. **Fresh unseen confirmation cohort (disjoint from prior opened suite):** Objective pre-observation selection strictly disjoint from previously opened suite `762c5c613995782f1dce644cc2ce507bf7542db1876d7b6f260c7318552464ba`. Contemporaneous state only (`base_timestamp_utc <= head_timestamp_utc` and `max_commit_timestamp_utc <= head_timestamp_utc`). Calibration wave uses `N = 18` disjoint PRs (6 clean, 6 large diffs over 300 lines, 6 focused serious defects); fresh unseen confirmation uses `N = 36` PRs (12 clean, 12 large diffs including multi-defect cases testing uncapped severe findings, 12 serious defects, at least 12 repo clusters). Sealed PR answer keys stay outside this public repository; only counts and SHA-256 digests are committed.
6. **Statistics, precision, and output contract:** Paired clustered bootstrap 95% CIs (4,000 draws, seed 20261214), Wilson 95% CIs (half-width +/-15.53 pp at p = 0.50 on N = 36; +/-18.57 pp on 24 defect PRs), paired Newcombe method 10 CIs on clean false-block differences, and exact two-sided McNemar MDD (28.0 pp at discordant rate 0.35 and 23.0 pp at 0.25 on N = 36; 33.0 pp on 24 defect PRs; continuous paired false-block MDD 0.63 FB/PR at prior SD 1.35). Every comparison returns `INCONCLUSIVE` whenever a 95% CI cannot exclude unacceptable harm (>+0.05 missed severe defects/PR, >+0.25 false blocks/PR, or >+0.05 abstention rate). Final readout publishes all metrics, the smallest defensible Astra profile, and the explicit bundle deletion list.

## Decision

- If a stripped or rebuilt single-pass Astra profile beats both `current-full` and every two-stage pairing on false blocks and cost to correct delivery while all 95% CIs exclude unacceptable severe-miss and abstention harm: adopt that single-pass profile for GPT-6.3 Astra only, publish the deletion list, and keep zero family-wide changes.
- If a two-stage blinded pairing (calibrated Astra, Opus 5.5, or Neon ZDR adjudicator on Astra discovery) beats both `current-full` and the best single-pass arm while excluding unacceptable harm: adopt that two-stage configuration for GPT-6.3 Astra review workflows and keep single-pass controls for other model families until tested separately.
- If no candidate improves on `current-full` or `Neon current-full`, or if any candidate degrades severe-defect recall, safety/permission floors, or abstention beyond harm bounds: reject the candidate, retain Neon as default production reviewer, and record the deletion evidence without promoting Astra review changes.
- If primary 95% CIs cannot exclude unacceptable harm on unseen confirmation: record `INCONCLUSIVE`, ship no production change, and document exact sample size needed for a follow-up decision.

## Pilots

Stage-0 runs 3 disjoint calibration PRs (1 clean, 1 large diff, 1 serious defect) plus 1-call API preflight probes per provider ($20.32 expected, $24.39 ceiling at 1.20x, saving $5.56 via shared Astra discovery reuse; 0 Ubicloud VMs), weighted by measured prompt token sizes from isolated candidate manifest commit `8446b70b56be` (digest `e2e655f9e69e701a8d5cb73c2869539f089fd9d7ae548057098362b6c029f107`). Every arm pilot cap stays under 10% of its counted wave budget (calibration N = 18 plus confirmation N = 36, with 1.25x contingency reserve).

| Arm | Budget | Pilot cap | Part ran | Judge check | Supply |
| --- | ---: | ---: | --- | --- | --- |
| bare-astra | $51 | $2.75 | Plain Codex 0.170.0 Astra prompt runs with 0 gstack hooks and <75% plain ceiling check | none | 3/3 Stage-0 PRs (clean, large, serious) complete valid JSON with 0 infra drops |
| tiny-evidence-only-astra | $55 | $3.00 | Minimal single-pass evidence prompt verified via prompt digest and rubric schema output | none | 3/3 Stage-0 PRs pass blinding, rubric validation, and contemporaneous git checks |
| current-full-astra | $127 | $6.80 | Full v1.111.1.0 /review skill activates >=50% with hooks and review-precision telemetry | none | 3/3 Stage-0 PRs finish under session cap with metered cost matching prior 9-PR held-out baseline |
| stripped-and-rebuilt-astra | $277 | $3.10 | strip-all-four runs with all 5 safety invariants intact and 0 removed-bundle markers | none | 3/3 Stage-0 PRs supply clean, large, and serious strata with 0 containment leaks |
| astra-discovery-3judge | $104 | $5.60 | Astra Stage-1 discovery runs once, strips provenance (0 leaks), and reuses identical SHA-256 packet across Astra, Opus, and Neon ZDR | none | 3/3 Stage-0 PRs pass packet SHA-256 identity, 0 abstention collapses, and 0 GEMINI_API_KEY calls |
| opus-to-opus | $36 | $1.95 | Opus 5.5 Stage-1 discovery and Stage-2 blinded adjudication run separately on same packet SHA-256 | none | 3/3 Stage-0 PRs complete with valid rubric fields and metered Anthropic ledger rows |
| neon-controls | $66 | $1.50 | Neon ZDR (openrouter:google/gemini-4-neon-20261118) discovery+adjudication passes OpenRouter ZDR route guard | none | 3/3 Stage-0 PRs verify zdr=true routing, 0 truncations, and valid four-axis scorecards |

## Judge check

Judge: none

Stage 2 adjudicators (`calibrated Astra 6.3`, `Opus 5.5`, `Neon ZDR`) are candidate review systems under test, not eval graders. All primary measurements across Discovery, Adjudication, Abstention, and Economics use 100% deterministic scoring against independently established ground-truth defect anchors and clean-PR controls (reusing Kuhn bipartite file/line matching from `scripts/workbench/review-units-grader-v2.ts`, the keyless rubric validator, and the 20-check planted-bug selftest in `src/scoring/review-calibration/`, $0 LLM judge spend). All paid waves remain blocked until separate owner approval of the exact marginal USD quote ($592.16 expected across Stage-0 $20.32, calibration $268.91, and confirmation $302.93; $739.19 ceiling; $105.57 saved via identical discovery-packet reuse; $0 Ubicloud VMs).

## Interim look

Planned paid spend: $739

At: half the units (18 of 36 fresh unseen confirmation PRs, balanced 6 clean, 6 large diffs, and 6 serious defects in seeded interleaved order)

Stop bounds: O'Brien-Fleming two-sided |z| >= 2.797 (alpha = 0.00516) at half-N and |z| >= 1.977 at final (overall alpha = 0.05) on paired false blocks per PR and cost to correct delivery; immediate stop on any invariant failure (safety floor weakened, severe finding cap applied, abstention collapsed into clean, provenance leak, packet SHA-256 mismatch, or non-ZDR Neon route), on confirmed severe-miss regression above +0.05/PR, or if Stage-0 fails <$25 cap, >=50% skill activation, <75% plain ceiling, or manual transcript audit

Other looks: none
