---
id: 2026-12-07-w2e5-design-taste-30brief-prereg
kind: plan
title: "Preregistration: /design-taste and gstack-design-measure on 30 held-out Track-2 briefs"
summary: "Paired unpooled 30-brief Track-2 design benchmark of gstack@180f3d54 vs plain models across Claude Opus 5.5, Gemini 4 Neon, and particle-1, judged blind by GPT-6.2 Astra."
author: w2e5
model: google/gemini-4-neon
date: 2026-12-07
status: open
links:
  - https://github.com/garrytan/gstack/commit/180f3d54ffc0f952f32f9248763782df87f3bccc
  - https://github.com/garrytan/gstack/pull/5159
  - src/runner/pricing/prices.ts
  - src/runner/stats/paired.ts
attachments:
  - c3a2857ef0f6efab64a55ac58bc50d13e49d55fcf39525c952c959ecf15651bb  eval-plan.md
  - bbc75f63c446b6509528a785cf4d9df855478b16eda09e9ebfccbcb7a2f2a1c2  prereg.json
  - feb23dde19478a7fab2314487b853b5ac9b740e78a32622bd5be52898120a667  stage0-run.json
---

# Preregistration: /design-taste and gstack-design-measure on 30 held-out Track-2 briefs

This plan tests whether `garrytan/gstack@180f3d54ffc0` (`/design-taste`, `gstack-design-measure` with `inkRoles` `body_ink`/`muted_ink` from `garrytan/gstack#5159`, and `gstack-design-lint --render`) improves blind visual craft and deterministic reference conformance over plain models across **30 fresh held-out full-page Track-2 briefs**, reported strictly unpooled across **Claude Opus 5.5**, **Gemini 4 Neon**, and **`particle-1`**. Merging this plan authorizes **$0 paid API spend**; execution waits for explicit budget sign-off.

**Track-1 scope boundary:** Track 1 (`gstack-design-lint --before/--kept` redesign preservation) is excluded from this counted wave. In Stage-0 (`stage0-run.json`), single-page legacy forms hit a 3/3 frontier E2E ceiling (Opus 5.5 3/3, Neon 3/3) and chasing strict lint rules visually regressed Gemini 4 Neon (0-3 blind preference). Track 1 returns in a separate preregistration with harder multi-view stateful redesign briefs once post-`#5159` rules are re-checked.

## Decision

Evaluate each model strictly unpooled in fixed order (**FIX-METHOD -> WIN -> LOSS -> NULL**):

| Outcome (per model) | Action |
|---|---|
| **FIX-METHOD:** Preflight, pilot, interim, or counted waves fail truncation (> 0), grader lock/selftest/aa-noise, calibration, Arm-1 activation (< 80%), or R124 human check contradicts a significant Astra win | Halt affected runs, fix harness or judge, and publish any observed counted-wave activation and arm rates transparently (never withhold observed data). |
| **WIN:** Both primaries pass (Tier-1 independent `pass^3` `exactMcNemar` p < 0.05 and delta > 0 AND Tier-2 overall blind Astra `clusteredPairedDelta` p < 0.05 and net > 0) with R124 human confirmation (5 non-cant_tell pairs per winning model: non-tie majority agrees, >= 2 Arm-1 picks, 0 Arm-0 majority) | Keep `/design-taste` + `gstack-design-measure` recommended for Track-2 reference-style work on that model. |
| **LOSS:** Either primary significantly regresses under Bonferroni control (`exactMcNemar` p < 0.025 and delta < 0 OR `clusteredPairedDelta` p < 0.025 and net < 0), or interim N=15 halts on net harm (net Tier-1 `pass^3` delta <= -3 briefs) | Hold workflow recommendation for that model and open a fix or cut candidate. |
| **NULL:** All other clean outcomes (including split outcomes where one primary is significant and the other is null, both p >= 0.05, or interim N=15 dual-endpoint futility halt) with Arm-1 activation >= 80% | Report control rate, both deltas/CIs/p-values, and 26-34pp exact McNemar MDD plainly, run one Why-null pass, and do not ship as a win. |

## Stage-0 evidence, models, arms, and suite

**Stage-0 basis (`stage0-run.json`):** Stage-0 ran on pre-`#5159` `garrytan/gstack@05475958` at **$14.57 API** ($0 VM, 294 reconciled calls) across 6 briefs: 100% workflow-guided Arm-1 activation on all three models, **0% strict Tier-1 composite baseline**, and **0/3 Track-2 independent baseline** on all three models (overall Track-1+2 independent baseline: 50.0% Opus 5.5, 50.0% Gemini 4 Neon, 16.7% `particle-1`). Arm 1 lifted Track-2 independent pass to 3/3 on Neon (mean Delta-E 0.00), 2/3 on `particle-1`, and 1/3 (2/3 hand-verified, 3/3 `measure check`) on Opus 5.5, while blind swapped Astra preferred Arm 1 on every model with 0 flips (2-1 Opus 5.5, 2-1 overall / 3-0 fidelity Neon, 3-0 `particle-1`). A neutral Turn-1 passive-trigger probe on Track-2 D4 fired 0/1 on Opus 5.5 vs 1/1 on Neon and `particle-1`, so Arm 1 tests explicit workflow guidance while passive discovery is tracked separately; the pilot re-verifies activation on post-`#5159` `180f3d54` before counted spend.

**Models (strictly unpooled; pinned `max_tokens` identical across Arm 0 and Arm 1):**
- **Claude Opus 5.5** (`claude-opus-5-5`, direct Anthropic API, pinned `max_tokens = 16384`).
- **Gemini 4 Neon** (`google/gemini-4-neon`, OpenRouter pinned ZDR `google-vertex/global`, pinned `max_tokens = 32768` + SSE streaming; never `GEMINI_API_KEY`).
- **`particle-1`** (`particle-ai/particle-1`, OpenRouter `particle-ai`, pinned `max_tokens = 32768`, vision and tool use verified live).

**Arms and exposure hygiene:**
- **Arm 0 (`plain_baseline`):** Bounded 6-turn loop (`read_file`, `write_file`, `render_preview`) in offline headless Chromium (zero external CDN requests), zero gstack tools or skill text.
- **Arm 1 (`gstack_design_taste_explicit`):** Same 6-turn offline loop plus explicit `/design-taste` workflow with `bin/gstack-design-measure.ts` and `bin/gstack-design-lint --render` at `garrytan/gstack@180f3d54ffc0`.
- **Secondary passive-discovery probe (separate from headline):** 10 stratified briefs (30 sessions, seed `3321758900`) using Arm-0 neutral prompt with gstack tools listed neutrally (no mention of `/design-taste`) to measure unforced invocation rate per model.

**Suite (33 fresh disjoint Track-2 briefs: 3 pilot + 30 counted):** Non-Tailwind full-page interactive apps rendered with local system fonts only across 6 stratified visual archetypes (5 counted briefs each: editorial warm serif, operational nocturnal, Swiss precision mono, tactile studio light, hairline enterprise ledger, civic/scientific telemetry). 100% disjoint in brands, domains, palettes, and workflows from the prior 6-component specimen suite and 6-brief Stage-0 suite (`prereg.json` lists all excluded names and fresh cryptographic uint32 seeds). Before pilot row 1, the harness commits a SHA-256 manifest pinning all 33 briefs, reference PNGs, gold pages, decoys, and the materialized grader.

## Grading, preflight, and anti-tamper

- **Tier 1 primary (standalone reference conformance, locked):** Read-only locked via `gstack-eval-plan verify-grader --materialize`. Primary `tier1_independent_pass_pow_3` scores strictly standalone checks (Playwright E2E interactivity, zero console/page errors, zero desktop/mobile overflow, and independent CIEDE2000 Delta-E, font-family, border-radius, and `body_ink` role checks without importing `gstack-design-measure` or `gstack-design-lint`). Because Arm 1 can query reference tokens during generation, Tier 1 proves deterministic spec conformance while Tier 2 blind Astra (+ human check) is required to prove visual craft. Reports **rep 1** and **`pass^3`** (**540 counted subject sessions** = 30 briefs x 3 models x 2 arms x 3 attempts); `gstack-design-measure check` and `gstack-design-lint --render` blocking counts are non-gating diagnostics.
- **Tier 2 primary (cross-family blind vision judge):** `openai/gpt-6.2-astra` (`/v1/responses`, direct `OPENAI_API_KEY`, priced via `src/runner/pricing/prices.ts` `usageCost()` including `cache_write_tokens`) running `--bineval` binary YES/NO rubric with automatic `(A,B)`/`(B,A)` swap (flips collapse to `"can't tell"`) on desktop `1280x800` renders (**540 judge calls** = 270 pairs x 2 orders). **Primary axis:** `overall` preference; **secondary diagnostic axes:** `visual_hierarchy` and `reference_fidelity`.
- **Pre-spend gate integrity lock and hand-check:** No paid pilot or counted row starts until the 33-brief SHA-256 manifest, keyless `gstack-eval-plan selftest --order both` (33/33 gold pass, 0/33 broken/slop decoy pass), and same-arm A/A noise-floor preflight (`gstack-eval-plan aa-noise --mode sessions --mdd 0.26` on 0/1 binary brief scores, 26pp absolute) emit passing receipts. Before scaling past the pilot, manually audit 5 real pilot sessions across arms/models against Tier-1 grader verdicts to catch false negatives.
- **Human ground-truth sanity check:** Before publishing any taste WIN, sample **5 non-cant_tell blind desktop pairs per winning model** (sub-seeds from `4013584718`) via `blind-ab-picker` (`<choice-id>: 1A 2T 3B 4A 5B`).

## Judge check

Judge: openai/gpt-6.2-astra scores anthropic/claude-opus-5-5, google/gemini-4-neon, particle-ai/particle-1
Labelled outputs: 102
Kappa at least: 0.6
Errors read: per arm
Labels by: panel
Panel exclude: google
Panel: claude-opus-5-5, grok-4.7, deepseek-v4-pro
Panel vote: family-weighted majority
Label notes: 102 blind 1280x800 PNG pairs built before counted row 1 with $0 extra LLM subject spend (18 completed Stage-0 pairs + 9 pilot pairs + 75 keyless rendered corpus perturbation pairs, 34/model); both Astra and the panel inspect identical desktop PNG pairs. Kappa >= 0.6 required overall with directional errors audited per arm (Arm 0 vs Arm 1) and per model. Excludes OpenAI (judge family) and Google (strict no-Google-on-Neon rule) via deterministic R138 backup order (1.0 vote/family: Anthropic, x-ai, DeepSeek; within-model Arm-0-vs-Arm-1 comparisons cancel subject-family style bias; `meta/muse-spark-1.3` sensitivity check if per-model errors show bias). Fails if > 15% drop as "can't tell" or panel scores < 9/10 frozen anchors (`eval-plan.md`). Results report "judge checked against a model panel (claude-opus-5-5, grok-4.7, deepseek-v4-pro), one vote per provider family, not against people".

## Pilots

3 dedicated uncounted briefs (seed `3772880009`, 10% share: 18 subject sessions + 18 swapped Astra calls, **binding joint pilot cap $15 API**) re-verify pinned `180f3d54` for 0 truncations, 0 grader defects, >= 80% Arm-1 activation, 5-session hand-check parity, and reconciled costs before unlocking counted waves. Individual arm ledger caps below derive proportionally from Stage-0 rates ($530 across 6 arms + $120 calibration = $650 binding total cap; each arm pilot cap is <= 10% of its arm budget while the $15 joint pilot cap binds first):

| Arm | Budget | Pilot cap | Part ran | Judge check | Supply |
|---|---|---|---|---|---|
| claude-opus-5-5#no-gstack | $70 | $7 | Tool audit confirms 0 gstack tool calls and 0 skill reads across 3 pilot sessions | 3 pilot pairs scored by Astra; 102-pair PNG calibration passes (errors audited per arm/model) | 3 offline Chromium briefs render, grade, and reconcile with 0 truncations |
| claude-opus-5-5#design-taste | $110 | $11 | Tool logs on 180f3d54 confirm >= 80% measure and lint invocation with 0 truncations | 3 pilot pairs scored by Astra; 102-pair PNG calibration passes (errors audited per arm/model) | 3 offline Chromium briefs render, grade, and pass 5-session hand-check |
| gemini-4-neon#no-gstack | $120 | $12 | Tool audit confirms 0 gstack tool calls and 0 skill reads across 3 pilot sessions | 3 pilot pairs scored by Astra; 102-pair PNG calibration passes (errors audited per arm/model) | 3 offline Chromium briefs render via ZDR SSE with 0 truncations |
| gemini-4-neon#design-taste | $160 | $16 | Tool logs on 180f3d54 confirm >= 80% measure and lint invocation with 0 truncations | 3 pilot pairs scored by Astra; 102-pair PNG calibration passes (errors audited per arm/model) | 3 offline Chromium briefs render via ZDR SSE and pass 5-session hand-check |
| particle-1#no-gstack | $30 | $3 | Tool audit confirms 0 gstack tool calls and 0 skill reads across 3 pilot sessions | 3 pilot pairs scored by Astra; 102-pair PNG calibration passes (errors audited per arm/model) | 3 offline Chromium briefs render via OpenRouter with 0 truncations |
| particle-1#design-taste | $40 | $4 | Tool logs on 180f3d54 confirm >= 80% measure and lint invocation with 0 truncations | 3 pilot pairs scored by Astra; 102-pair PNG calibration passes (errors audited per arm/model) | 3 offline Chromium briefs render via OpenRouter and pass 5-session hand-check |

## Interim look

Planned paid spend: $650
At: half the units, 15 of 30 briefs per model in seeded order
Stop bounds: Futility and net-harm stop only per model (halt early as LOSS if net Tier-1 independent pass^3 delta <= -3 briefs, Arm-0-only minus Arm-1-only >= 3; halt early as NULL if Arm 1 trails or ties Arm 0 on BOTH primary endpoints with conditional power < 10% on each under normal approximation at the 26pp MDD over remaining 15 briefs; no early efficacy stopping; final alpha = 0.05)
Other looks: none

**Statistical plan:** Paired brief cluster (`N = 30` briefs per model, strictly unpooled). Primary tests use `exactMcNemar` for brief-level binary Tier-1 independent `pass^3` and `clusteredPairedDelta` (two-sided cluster sign-flip, seed `2761949298`) for Tier-2 overall blind Astra net win rate excluding `"can't tell"` flips, alongside 10,000 paired bootstrap 95% CIs (seed `3249189509`), all in `src/runner/stats/paired.ts`. Two-sided p-values decide boundary ties with bootstrap CIs; ITT flip sensitivity is reported alongside. Exact two-sided McNemar MDD at `N = 30` and 80% power is **26-34pp** across 0-5% opposing discordance (**26pp** floor at 0%, **31pp** at 3%, **34pp** at 5%).

## Budget

Calibrated from Stage-0 observed unit costs (Opus 5.5 $0.34/sess, Gemini 4 Neon $0.53/sess, `particle-1` $0.032/sess, `gpt-6.2-astra` $0.09/call); binding paid caps are **$15** for the joint pilot and **$650** total paid API:

| Line item | Expected API | Reserve / cap | Notes |
|---|---:|---:|---|
| Uncounted pilot (3 briefs x 3 models x 2 arms + 18 Astra calls) | $12 | $15 | Binding pilot cap; unlocks counted waves only on clean pass |
| Judge calibration (102 pre-counted PNG pairs, 34/model, panel + Astra) | $95 | $120 | $0 extra subject spend (18 Stage-0 + 9 pilot + 75 rendered pairs) |
| Counted `pass^3` subjects (540 sessions across 3 models) | $165 | $250 | 1.5x reserve over Stage-0 rates |
| Secondary passive-trigger probe (30 sessions, N=10 subset) | $12 | $18 | Separate from primary headline |
| Counted Tier-2 blind swapped Astra judge (540 calls, 3 reps) | $50 | $75 | 270 pairs x 2 swap orders; 1.5x reserve |
| Unallocated contingency and retry buffer | $0 | $172 | Reconciles to $530 across 6 arm caps + $120 calibration |
| **Total paid API (binding reserve-inclusive cap)** | **$334** | **$650** | **$320-$360 expected; $0 VM; $150-$250 crew list; ~$500-$900 all-in** |

## Disclosures

gstack is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
