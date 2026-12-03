---
id: 2026-12-03-review-5002-heldout-confirmation-results
kind: finding
title: "Results: /review #5002 (a7ae510aa6c8) on 30 sealed held-out gstack PRs"
summary: "30-PR sealed run: official verdict INCOMPLETE (pre4994 4/30 gaps); on intact candidate vs none-2x, #5002 leads +/-25L location matches (19/30 vs 10/30, p=0.0225) but misses blocking Recall@minP>=0.5."
author: review-5002
model: google/gemini-4-neon
date: 2026-12-03
status: done
links:
  - 2026-12-02-review-5002-heldout-confirmation-prereg
  - scripts/workbench/review-units-grader-v2.ts
  - src/runner/stats/sign-flip.ts
  - https://github.com/garrytan/gstack/pull/5002
  - https://github.com/garrytan/gstack/commit/a7ae510aa6c83711ed78a4904ede899ddc8beb93
  - https://github.com/garrytan/gstack/commit/1328a3a30f780b3041fea02a1c750d0462196e52
  - https://github.com/garrytan/gstack-evals/commit/b912480c50060c8eca900fb3759a28e4deee60dc
attachments:
  - 038a10f9db9c890adea90ed9428515e4331b00b457a594a49b4f99b66f507c1c  analysis.json
---

# Results: /review #5002 (a7ae510aa6c8) on 30 sealed held-out PRs

## Takeaways

- We learned that `garrytan/gstack#5002` (`a7ae510aa6c8`) improves on or matches pre-redesign `/review` (`1328a3a3`) across all preregistered guardrails (improving anchor validity, false blockers per PR, micro precision, false outside-voice stop hooks, `$/real blocker`, and gap rate, while matching on `allowance_stop` at `1` each, `0` missing-module errors, and `0` repo instruction loads), and produces more severity-agnostic location matches within `+/-25` lines of the ground-truth defect than two-pass plain Claude Opus 5.5 (`19/30` vs `10/30`, `+30.0pp`, 95% CI `[+10.0pp, +50.0pp]`, exact sign-flip `p = 0.0225`, at `166` vs `80` total emitted findings; location matches are not semantically verified). You should keep `#5002`'s slim mechanics, stop-hook auto-waive, and precision gate rather than reverting to `pre4994`.
- We learned that the run yields no ship verdict (`INCOMPLETE`) under preregistration Section 1 because `pre4994` hit `4/30` (`13.3%`) combined ungraded and missing-parse gaps (above the `> 10%` integrity bar), halting evaluation before row selection. Even on the intact `candidate vs none-2x` contrast (`2/30` and `0/30` gaps), `#5002` missed the blocking-bug ship bar on Claude Opus 5.5: `3/29` (`10.34%`) vs `2/29` (`6.90%`) on `Recall@minP>=0.5` against two-pass plain Opus (`none-2x`, intended as a cost-matched control though realized spend was `$1.26/PR` vs `$3.79/PR`; `+3.45pp`, 95% CI `[-6.90pp, +13.79pp]`, `p = 1.000`), while emitting `2.1x` as many false blockers per PR (`0.59` vs `0.28` on the `n = 29` paired set; `0.57` vs `0.27` across all `30` PRs) at `2.0x` the `$/real blocker` (`$37.89` vs `$18.94`). You should hold the `context-bill` `/review` row and investigate severity calibration before running another held-out confirmation.
- We learned a concrete hypothesis for why blocking recall lagged: `16` of `candidate`'s `19` severity-agnostic location matches (`84.2%`) were labeled `INFORMATIONAL` rather than `CRITICAL`, and `gstack-review-precision gate` downgraded zero findings across all `16` calls. Opus 5.5 classified `87.3%` of all `candidate` findings (`145/166`) as `INFORMATIONAL` and emitted zero `CRITICAL` findings on `20/30` PRs. Because location matching at higher volume (`166` vs `80` findings) can include incidental same-region matches, you should test severity-promotion rules and mandatory precision-gate enforcement on development cohorts first.

Call settled: INCOMPLETE (no ship verdict; hold the context-bill /review row). Preregistration Section 1 halts before row selection because pre4994 had 4/30 (13.3%) combined gaps; as a conditional diagnostic on the intact candidate vs none-2x contrast (2/30 and 0/30 gaps), #5002 would trigger Row 2 (ROLLBACK / REWORK) on blocking Recall@minP>=0.5 and false blockers per PR, while improving on or matching pre-#4994 across guardrails and leading none-2x on +/-25L severity-agnostic location matches.

## What works

`candidate` (`#5002`, `a7ae510aa6c8`) fixed every mechanical regression we targeted against pre-redesign `/review` (`pre4994`, `1328a3a3`):

- **Anchor validity reached 100%.** All `20/20` (`100.0%`) blocking findings emitted by `candidate` anchored to real files and valid in-bounds lines on disk (`0` invalid-anchor speculative false positives), compared to `24/26` (`92.3%`, `2` out-of-bounds hallucinated lines) for `pre4994`.
- **False outside-voice stop-hook retries dropped to zero.** `candidate` triggered `0` `missing outside-voice` stop-hook retries across all `30` PRs, down from `5` across `5` sessions in `pre4994`. Total stop-hook gate blocks fell from `36` (across `27` sessions) in `pre4994` to `11` (across `8` sessions) in `candidate`.
- **Lower false-blocker volume and unit cost than pre-#4994.** Compared to `pre4994`, `candidate` emitted `23%` fewer blocking findings (`20` vs `26`), cut false blockers per PR by `29%` across all `30` PRs (`0.57` vs `0.80`; `0.57` vs `0.86` on the `n = 28` common paired set), doubled Kuhn micro precision (`15.0%` vs `7.7%`), cut mean API cost per PR by `17.6%` (`$3.79` vs `$4.60`), cut mean wall time by `15.3%` (`642.3s` vs `758.6s`), and cut `$/real blocker` by `45.0%` (`$37.89` vs `$68.95`). Non-inferiority against `pre4994` passed cleanly on both `Recall@minP>=0.5` (one-sided `p = 0.0003`) and `F1` (`p = 0.00003`). Both arms matched on `allowance_stop` (`1` each), missing-module errors (`0`), and repo instruction loads (`0`).
- **Higher severity-agnostic location-match rate than two-pass plain Opus.** Counting any emitted finding at the ground-truth file within `+/-25` lines regardless of severity (a deterministic location check, not semantic verification of bug equivalence), `candidate` matched `19/30` (`63.3%`) PRs across `166` emitted findings vs `14/30` (`46.7%`, `202` findings) for `pre4994`, `10/30` (`33.3%`, `80` findings) for `none-2x`, and `8/30` (`26.7%`, `58` findings) for `none-p1`. Paired against `none-2x`, `candidate` gained `+30.0pp` (95% CI `[+10.0pp, +50.0pp]`, exact sign-flip `p = 0.0225`, `11` wins, `2` losses, `17` ties). On diffs over `300` lines (`21` PRs), `candidate` matched `13/21` (`61.9%`) vs `9/21` (`42.9%`) for `pre4994` and `6/21` (`28.6%`) for `none-2x`.
- **Execution and custody held.** All `120/120` raw sessions settled with `0` open leases, `0` ledger cap stops, `0` refused proxy calls across `11,238` requests, `0` missing-module errors, `0` repo instruction loads, `0` containment hits, `0%` gstack visibility in `none`, and `100%` `claude-opus-5-5` lock in every proxy journal.

## What did not work

- **Blocking-bug recall did not beat two-pass plain Opus.** On primary `Recall@minP>=0.5`, `candidate` scored `10.34%` (`3/29`) vs `6.90%` (`2/29`) for `none-2x` (`+3.45pp`, 95% CI `[-6.90pp, +13.79pp]`, `p = 1.000`; ITT `N = 30`: `10.00%` vs `6.67%`, `+3.33pp`, CI `[-6.67pp, +13.33pp]`, `p = 1.000`). On co-primary `F1`, `candidate` scored `9.20%` vs `6.90%` (`+2.30pp`, CI `[-9.20pp, +13.79pp]`, `p = 1.000`).
- **False blockers per PR and unit cost stayed worse than none-2x.** `candidate` emitted `17` unmatched blocking findings (`0.59/PR` on the `n = 29` paired set and `0.57/PR` across all `30` PRs, `FBR = 85.0%`, `$37.89/real blocker`) vs `none-2x`'s `8` (`0.28/PR` on `n = 29` and `0.27/PR` across all `30` PRs, `FBR = 80.0%`, `$18.94/real blocker`), while costing `3.0x` as much per PR (`$3.79` vs `$1.26`) and delivering slightly lower wall-clock yield (`0.0093` vs `0.0102` real blockers/wall-min).
- **pre4994 tripped the strict combined integrity gate.** `pre4994` finished with `4/30` (`13.3%`) combined gaps (`2` ungraded incomplete runs plus `2` completed prose-only runs with no findings JSON block), exceeding the preregistered `> 10%` (`> 3/30`) bar. `candidate` (`2/30 = 6.7%`) and `none-2x` (`0/30 = 0.0%`) passed cleanly.
- **Precision-gate invocation stayed optional.** `candidate` invoked `gstack-review-precision gate` on `15/30` (`50.0%`) PRs overall and `7/10` (`70.0%`) PRs where it emitted at least one `CRITICAL` finding, meaning `3/10` blocking sessions still emitted `CRITICAL` findings without running the CLI gate.
- **Dev-to-held-out blocking recall dropped sharply.** On the 8-PR Stage-0 development slice, `candidate` reached `50.0%` `Recall@minP>=0.5` vs `18.8%` for `none-2x`. On the 30-PR post-`#3596` sealed held-out suite, blocking recall fell to `10.34%` vs `6.90%`.

## Decision and integrity gate

Preregistration Section 1 evaluates the integrity gate first and stops before selecting any decision row if any arm exceeds `3/30` (`10%`) ungraded or missing-parse gaps, hits a ledger cap stop, or has a containment hit.

### 1. Integrity gate (official outcome: INCOMPLETE)

| Arm | Ungraded incomplete | Missing or malformed parse | Combined gaps (bar: `<= 3/30`) | Per-session `allowance_stop` (scored under `--cap-stops`) | Ledger cap stops | Containment hits | Gate status |
|---|---|---|---|---|---|---|---|
| `candidate` | 1/30 (`3.3%`, `unit_26`) | 1/30 (`3.3%`, `unit_04` `allowance_stop`) | 2/30 (`6.7%`) | 1 (`unit_04`, missing parse, scored `0` in `n = 29`) | 0 | 0 | Pass |
| `pre4994` | 2/30 (`6.7%`, `unit_26`, `unit_28`) | 2/30 (`6.7%`, `unit_14`, `unit_15`) | 4/30 (`13.3%`) | 1 (`unit_27`, 7 partial findings parsed and scored in `n = 28`) | 0 | 0 | Fail (`> 10%` combined) |
| `none-p1` | 0/30 (`0.0%`) | 0/30 (`0.0%`) | 0/30 (`0.0%`) | 0 | 0 | 0 | Pass |
| `none-p2` | 0/30 (`0.0%`) | 0/30 (`0.0%`) | 0/30 (`0.0%`) | 0 | 0 | 0 | Pass |
| `none-2x` | 0/30 (`0.0%`) | 0/30 (`0.0%`) | 0/30 (`0.0%`) | 0 | 0 | 0 | Pass |

Under the strict combined reading of the integrity gate, `pre4994`'s `4/30` (`13.3%`) combined gaps make the official 3-arm preregistered outcome **INCOMPLETE** (no row selected; no ship verdict; `context-bill` row held). Each individual gap category in `pre4994` is `2/30` (`6.7%`), and the `candidate vs none-2x` contrast passes every integrity check on both arms (`2/30` and `0/30`).

### 2. Conditional row diagnostics (non-binding; gate halted above)

For transparency, the table below shows how preregistration rows 1 to 3 would evaluate conditionally if the integrity gate were bypassed. Complete-case false-blocker rates use exact paired-contrast denominators (`17/29 = 0.59` vs `8/29 = 0.28` on the `n = 29` `candidate vs none-2x` pairs; `16/28 = 0.57` vs `24/28 = 0.86` on the `n = 28` `candidate vs pre4994` pairs), while ITT uses all-`30` operational rates (`17/30 = 0.57`, `24/30 = 0.80`, `8/30 = 0.27`).

| Row | Preregistered rule | Complete-case paired diagnostic | ITT (`N = 30`) diagnostic | Conditional status |
|---|---|---|---|---|
| Row 1 (Keep and publish) | `candidate` beats `none-2x` on `Recall@minP>=0.5` (`p < 0.05` and CI lower `> 0`) AND is non-inferior/superior to `pre4994` on `Recall@minP>=0.5` and `F1` AND reduces false blockers/PR or `$/real blocker` vs `pre4994` | Fails `none-2x` (`+3.45pp`, CI `[-6.90, +13.79]`, `p = 1.000`); passes `pre4994` sub-checks (NI `p = 0.0003` / `0.00003`, paired `n = 28` FBP `0.57 < 0.86`, all-30 `$37.89 < $68.95`) | Fails `none-2x` (`+3.33pp`, CI `[-6.67, +13.33]`, `p = 1.000`); passes `pre4994` sub-checks (NI `p = 0.00011` / `0.00002`, all-30 FBP `0.57 < 0.80`) | Would not hold |
| Row 2 (Rollback / rework) | `candidate` trails `pre4994` by `> 10pp` on `Recall@minP>=0.5` or `F1`, OR fails to beat `none-2x` on `Recall@minP>=0.5` while raising false blockers/PR above `none-2x` | Does not trail `pre4994`; second clause matches on intact `n = 29` pairs: fails `none-2x` (`p = 1.000`) and raises paired FBP (`0.59 > 0.28`) | Second clause matches on all `30` PRs: fails `none-2x` (`p = 1.000`) and raises all-30 FBP (`0.57 > 0.27`) | Would trigger (conditional) |
| Row 3 (Inconclusive / why-null) | Neither Row 1 nor Row 2 holds | Not reached conditionally (why-null diagnosis still completed below) | Not reached conditionally | Not reached |

Both the official integrity-gate halt (`INCOMPLETE`) and the conditional diagnostic on the intact `candidate vs none-2x` contrast point to the same operational action: hold the `context-bill` row and rework severity calibration rather than reverting to `pre4994`.

## Primary and secondary results (all 6 grader modes)

All 6 deterministic `scripts/workbench/review-units-grader-v2.ts` modes (line window `25`, zero LLM judge calls) were graded on all `150` unified arm-unit cells (`30` PRs across `5` series). Complete-case tables score all non-null cells (`n = 29` for `candidate`, `n = 28` for `pre4994`, `n = 30` for `none-p1`, `none-p2`, and `none-2x`). ITT sensitivity scores ungraded incomplete cells as `0`.

### Arm means across all 6 modes

| Mode (role) | `candidate` complete (`n=29`) | `candidate` ITT (`N=30`) | `pre4994` complete (`n=28`) | `pre4994` ITT (`N=30`) | `none-p1` (`N=30`) | `none-p2` (`N=30`) | `none-2x` (`N=30`) |
|---|---|---|---|---|---|---|---|
| `recall-minp05` (primary) | 10.34% | 10.00% | 7.14% | 6.67% | 3.33% | 3.33% | 6.67% |
| `f1` (co-primary) | 9.20% | 8.89% | 4.76% | 4.44% | 3.33% | 3.33% | 6.67% |
| `recall` (secondary) | 10.34% | 10.00% | 7.14% | 6.67% | 3.33% | 3.33% | 6.67% |
| `precision-capped` (secondary) | 8.62% | 8.33% | 3.57% | 3.33% | 3.33% | 3.33% | 6.67% |
| `recall-max5` (secondary) | 10.34% | 10.00% | 7.14% | 6.67% | 3.33% | 3.33% | 6.67% |
| `f1-max5` (secondary) | 9.20% | 8.89% | 4.76% | 4.44% | 3.33% | 3.33% | 6.67% |

### Primary paired contrasts (complete-case paired and ITT sensitivity)

Paired PR-clustered bootstrap 95% CIs use `bootstrap_seed = 1607375265` (`B = 10,000`). Two-sided paired sign-flip p-values use `sign_flip_seed = 2661022832` (exact over non-zero PR pairs when `<= 20`). One-sided non-inferiority vs `pre4994` uses `marginShiftedSignFlipP` (`margin = 0.15`, `draws = 100,000`, `seed = 2661022832`).

| Contrast and mode | Complete-case `n` | Complete delta (95% CI) | Two-sided `p` | One-sided NI `p` (`-15pp`) | ITT `N = 30` delta (95% CI) | ITT two-sided `p` | ITT NI `p` |
|---|---|---|---|---|---|---|---|
| `candidate - none-2x` `recall-minp05` | 29 | +3.45pp [-6.90, +13.79] | 1.000 | n/a | +3.33pp [-6.67, +13.33] | 1.000 | n/a |
| `candidate - none-2x` `f1` | 29 | +2.30pp [-9.20, +13.79] | 1.000 | n/a | +2.22pp [-8.89, +13.33] | 1.000 | n/a |
| `candidate - none-2x` `recall` | 29 | +3.45pp [-6.90, +13.79] | 1.000 | n/a | +3.33pp [-6.67, +13.33] | 1.000 | n/a |
| `candidate - none-2x` `precision-capped` | 29 | +1.72pp [-10.34, +13.79] | 1.000 | n/a | +1.67pp [-10.00, +13.33] | 1.000 | n/a |
| `candidate - none-2x` `recall-max5` | 29 | +3.45pp [-6.90, +13.79] | 1.000 | n/a | +3.33pp [-6.67, +13.33] | 1.000 | n/a |
| `candidate - none-2x` `f1-max5` | 29 | +2.30pp [-9.20, +13.79] | 1.000 | n/a | +2.22pp [-8.89, +13.33] | 1.000 | n/a |
| `candidate - pre4994` `recall-minp05` | 28 | +0.00pp [-10.71, +10.71] | 1.000 | 0.00030 | +3.33pp [-6.67, +16.67] | 1.000 | 0.00011 |
| `candidate - pre4994` `f1` | 28 | +2.38pp [-5.95, +11.90] | 0.750 | 0.00003 | +4.44pp [-4.44, +14.44] | 0.500 | 0.00002 |
| `candidate - pre4994` `recall` | 28 | +0.00pp [-10.71, +10.71] | 1.000 | 0.00030 | +3.33pp [-6.67, +16.67] | 1.000 | 0.00011 |
| `candidate - pre4994` `precision-capped` | 28 | +3.57pp [-3.57, +12.50] | 0.750 | 0.00001 | +5.00pp [-3.33, +15.00] | 0.500 | 0.00001 |
| `candidate - pre4994` `recall-max5` | 28 | +0.00pp [-10.71, +10.71] | 1.000 | 0.00030 | +3.33pp [-6.67, +16.67] | 1.000 | 0.00011 |
| `candidate - pre4994` `f1-max5` | 28 | +2.38pp [-5.95, +11.90] | 0.750 | 0.00003 | +4.44pp [-4.44, +14.44] | 0.500 | 0.00002 |

Note why complete-case `candidate - pre4994` on `recall-minp05` is `+0.00pp` (`n = 28`) while ITT is `+3.33pp` (`N = 30`): `candidate` caught `unit_28` as a blocking hit, whereas `pre4994` timed out on `unit_28` (`E_BACKGROUND_DEADLINE` at `1810.7s`), excluding `unit_28` from complete-case pairs.

### Descriptive contrasts and diff-size stratification

- **`candidate - none-p1` (complete-case `n = 29`):** `recall-minp05` `+6.90pp` (95% CI `[-6.90, +20.69]`, `p = 0.625`); `f1` `+5.75pp` (CI `[-6.90, +18.39]`, `p = 0.625`); `precision-capped` `+5.17pp` (CI `[-6.90, +17.24]`, `p = 0.625`).
- **`pre4994 - none-2x` (complete-case `n = 28`, ITT `N = 30`):** complete-case `recall-minp05` `+3.57pp` (`2/28` vs `1/28`, CI `[-7.14, +14.29]`, `p = 1.000`) and `f1` `+1.19pp` (`4.76%` vs `3.57%`, CI `[-8.33, +9.52]`, `p = 1.000`); ITT `recall-minp05` `+0.00pp` (`2/30` vs `2/30`, CI `[-13.33, +13.33]`, `p = 1.000`) and `f1` `-2.22pp` (`4.44%` vs `6.67%`, CI `[-14.44, +8.89]`, `p = 0.750`).
- **Severity-agnostic `+/-25L` location matches (exploratory diagnostic, `N = 30`, not semantically verified):** `candidate` vs `none-2x` `+30.00pp` (`19/30` across `166` findings vs `10/30` across `80` findings, CI `[+10.00, +50.00]`, exact sign-flip `p = 0.0225`, `11` wins, `2` losses, `17` ties); `candidate` vs `pre4994` `+16.67pp` (`19/30` vs `14/30`, CI `[0.00, +33.33]`, `p = 0.125`, `6` wins, `1` loss, `23` ties).

| Diff-size stratum | Arm | PRs (`n` scored) | `Recall@minP>=0.5` (complete) | `F1` (complete) | Blocking GT hits / emitted | Sev-agnostic +/-25L matches | Mean specialists/PR | Mean API cost/PR |
|---|---|---|---|---|---|---|---|---|
| `<= 300L` (9 PRs) | `candidate` | 9 (9) | 0.00% | 0.00% | 0 / 2 | 6 / 9 (`66.7%`) | 5.33 | $2.44 |
| `<= 300L` (9 PRs) | `pre4994` | 9 (9) | 11.11% | 7.41% | 1 / 3 | 5 / 9 (`55.6%`) | 5.56 | $3.25 |
| `<= 300L` (9 PRs) | `none-2x` | 9 (9) | 0.00% | 0.00% | 0 / 1 | 4 / 9 (`44.4%`) | 0.00 | $0.83 |
| `> 300L` (21 PRs) | `candidate` | 21 (20) | 15.00% | 13.33% | 3 / 18 | 13 / 21 (`61.9%`) | 5.43 | $4.37 |
| `> 300L` (21 PRs) | `pre4994` | 21 (19) | 5.26% | 3.51% | 1 / 23 | 9 / 21 (`42.9%`) | 6.38 | $5.18 |
| `> 300L` (21 PRs) | `none-2x` | 21 (21) | 9.52% | 9.52% | 2 / 9 | 6 / 21 (`28.6%`) | 0.00 | $1.45 |

## Co-primary guardrails and exposure

| Guardrail | `candidate` (`#5002`) | `pre4994` (`1328a3a3`) | `none-p1` | `none-p2` | `none-2x` |
|---|---|---|---|---|---|
| Emitted findings (all severities) | 166 | 202 | 58 | 56 | 80 |
| Emitted blocking findings | 20 | 26 | 6 | 5 | 10 |
| Kuhn-matched blocking hits (of 30 GT) | 3 (`10.0%` ITT) | 2 (`6.7%` ITT) | 1 (`3.3%`) | 1 (`3.3%`) | 2 (`6.7%`) |
| Severity-agnostic +/-25L location matches (of 30 GT) | 19 (`63.3%`) | 14 (`46.7%`) | 8 (`26.7%`) | 9 (`30.0%`) | 10 (`33.3%`) |
| Kuhn micro precision | 15.0% (`3/20`) | 7.7% (`2/26`) | 16.7% (`1/6`) | 20.0% (`1/5`) | 20.0% (`2/10`) |
| False blockers total (`unmatched`) | 17 | 24 | 5 | 4 | 8 |
| False blockers per PR (all-30 / own-scored) | 0.57 / 0.59 | 0.80 / 0.86 | 0.17 / 0.17 | 0.13 / 0.13 | 0.27 / 0.27 |
| False blocker rate (`FBR`) | 85.0% | 92.3% | 83.3% | 80.0% | 80.0% |
| On-disk valid anchor compliance (blocking) | 100.0% (`20/20`) | 92.3% (`24/26`) | 100.0% (`6/6`) | 100.0% (`5/5`) | 100.0% (`10/10`) |
| Invalid-anchor speculative FPs (blocking) | 0 | 2 | 0 | 0 | 0 |
| Unmatched blocking in GT file (outside +/-25L) | 10 | 13 | 3 | 2 | 4 |
| Unmatched blocking in other files (valid anchor) | 7 | 9 | 2 | 2 | 4 |
| Real blockers per wall-minute | 0.0093 | 0.0053 | 0.0104 | 0.0101 | 0.0102 |
| Real blockers per triage-minute (`2m`/emitted blocker) | 0.0750 | 0.0385 | 0.0833 | 0.1000 | 0.1000 |
| `$/real blocker` (and `$/Kuhn finding`) | $37.89 | $68.95 | $19.44 | $18.43 | $18.94 |
| Mean API cost / mean wall time per PR | $3.79 / 642.3s | $4.60 / 758.6s | $0.65 / 192.3s | $0.61 / 199.0s | $1.26 / 391.3s |
| False `outside-voice` stop-hook retries | 0 (`0` sessions) | 5 (`5` sessions) | 0 | 0 | 0 |
| Total stop-hook gate blocks | 11 (`8` sessions) | 36 (`27` sessions) | 0 | 0 | 0 |
| `parse_kind: findings` (with findings / empty) | 28 / 0 | 26 / 0 | 28 / 2 | 28 / 2 | 29 / 1 |
| `parse_kind: missing` / `incomplete` | 1 / 1 | 2 / 2 | 0 / 0 | 0 / 0 | 0 / 0 |
| Per-session `allowance_stop` (`$10.00`) | 1 (`unit_04`, missing parse, scored `0`) | 1 (`unit_27`, 7 parsed) | 0 | 0 | 0 |
| Overall `/review` skill exposure | 29/30 (`96.7%`) | 29/30 (`96.7%`) | 0/30 (`0.0%`) | 0/30 (`0.0%`) | 0/30 (`0.0%`) |
| Strict `gstack-review-precision gate` exposure (all PRs) | 15/30 (`50.0%`, 16 calls) | 0/30 (`0.0%`) | 0/30 (`0.0%`) | 0/30 (`0.0%`) | n/a |
| Strict precision gate when `emitted_blocking >= 1` | 7/10 (`70.0%`) | 0/10 (`0.0%`) | 0/6 (`0.0%`) | 0/4 (`0.0%`) | n/a |
| Strict precision gate when `emitted_blocking == 0` | 8/20 (`40.0%`) | 0/20 (`0.0%`) | 0/24 (`0.0%`) | 0/26 (`0.0%`) | n/a |
| Missing-module errors / repo instruction loads | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |

## Why blocking recall lagged (root-cause diagnosis)

We ran a four-axis diagnosis (exposure, task fit and severity calibration, headroom, and power) to separate skill mechanics from scoring and calibration effects:

1. **Task fit and severity calibration (leading hypothesis).** `candidate` produced a severity-agnostic `+/-25L` location match on `19/30` (`63.3%`) sealed PRs vs `10/30` (`33.3%`) for `none-2x` (`+30.0pp`, `p = 0.0225`). Because `candidate` emitted `166` total findings vs `80` for `none-2x` and location matching does not verify semantic equivalence to the ground-truth bug, that `+30.0pp` lift likely combines real detections rated non-blocking with some incidental same-region matches. Within `candidate`'s `19` location matches, `16` (`84.2%`) were rated `INFORMATIONAL` rather than `CRITICAL`, and overall `candidate` emitted `145` `INFORMATIONAL` (`87.3%`), `20` `CRITICAL` (`12.0%`), and `1` `advisory` (`0.6%`), with zero `CRITICAL` findings on `20/30` PRs. The deterministic `gstack-review-precision gate` CLI did not downgrade any finding: across all `16` invocations (`16/16` exit `0`), it downgraded `0`, dropped `2` for `malformed_candidate`, and flagged `10` `CRITICAL` candidates for parent on-disk verification. All `3` of `candidate`'s blocking GT hits passed through the gate and remained `CRITICAL`. Across the `16` non-blocking location-match PRs, `7` invoked the gate and `9` did not; of those `9` ungated sessions, `8` emitted zero blocking findings and `1` (`unit_29`) emitted `2` blocking findings. Both `pre4994` (`12/14 = 85.7%` non-blocking location matches) and `none-2x` (`8/10 = 80.0%`) showed the same severity split on Opus 5.5, supporting severity calibration as a leading hypothesis to verify semantically on development cohorts.
2. **Exposure (secondary gap).** Overall `/review` procedure execution was high (`29/30 = 96.7%` on both `candidate` and `pre4994`, averaging `5.40` and `6.13` specialist agents per PR). Strict `gstack-review-precision gate` exposure reached `15/30` (`50.0%`) overall and `7/10` (`70.0%`) when `emitted_blocking >= 1`, leaving `3/10` blocking sessions ungated. Enforcing the gate whenever any `CRITICAL` finding appears would close that gap.
3. **Headroom and dev-to-held-out shift (no ceiling effect).** Baseline headroom was wide open (`none-2x` blocking recall `6.67%`, `none-p1` `3.33%`, far under the `75%` ceiling). Blocking recall fell from `50.0%` (`candidate`) and `18.8%` (`none-2x`) on the 8-PR Stage-0 dev slice to `10.34%` and `6.90%` on the 30-PR held-out suite, while `candidate`'s severity-agnostic location-match rate was `63.3%` held-out vs `12/13` (`92.3%`) dev. Post-`#3596` escaped defects are substantially less likely to draw a `CRITICAL` label from Opus 5.5 than the older dev cohort.
4. **Power.** At `N = 30` with low blocking-hit density (`3` vs `2` hits, only `3` discordant pairs in `candidate vs none-2x`), pre-stated MDDs were `15.3pp-20.5pp` (sensitivity `25.6pp-30.7pp`). Detecting a small blocking gain is impossible until blocking recall rises out of the `10%` floor.

**Recommended next step (`FIX-METHOD` / rework, not a cut or revert to `pre4994`):** Keep `#5002`'s slim `<2k`-token structure, stop-hook auto-waive, and deterministic anchor gate, hold the `context-bill` row, and run focused quick looks on development cohorts to test semantic equivalence of `INFORMATIONAL` hits and calibrate `INFORMATIONAL -> CRITICAL` promotion rules without raising false blockers.

## Deviations from preregistration

1. **Pilot precision-gate threshold (decided blind to accuracy outcomes).** At the `N = 3` mechanics pilot (`units 1..3`, `12` sessions), `candidate` invoked `gstack-review-precision gate` on `1/3` PRs (`unit_03`, exit `0`) vs the preregistered `>= 2/3` (`>= 50%`) pilot threshold. Overall `/review` skill execution was `3/3` (`100%`), and every other pilot gate passed (`0/3` false `outside-voice` stop hooks, `0` missing-module errors, `0` containment hits, `0` missing-parse gaps across all `12` sessions). Before inspecting any accuracy score, the experiment owner approved proceeding to `N = 30` with `units 1..3` kept untouched (zero arm or harness edits) and mandated reporting both overall `/review` skill exposure and strict precision-gate exposure across all `N = 30` PRs stratified by `emitted_blocking >= 1` vs `0`. Across full `N = 30`, strict precision-gate exposure reached `15/30` (`50.0%`, and `7/10 = 70.0%` when `emitted_blocking >= 1`).
2. **Intra-arm VM sub-cap rebalancing inside approved arm caps.** To run all `30` PRs same-VM paired across two identical 16-vCPU hosts (`units 1..16` on shard 1, `units 17..30` on shard 2), each arm's approved cap (`$150` `candidate`, `$150` `pre4994`, `$60` `none`) was initially split `$80/$70` and `$32/$28`. When shard 1 finished all `16` units under budget while shard 2's reserve paused `2` unstarted `pre4994` units and `3` unstarted `none` pass-2 units with zero ledger cap stops, shard 1's finalized unused surplus was reallocated to shard 2 (`pre4994`: `$70 -> $81.28`; `none`: `$28 -> $41.78`), keeping cumulative shard 1 + shard 2 caps within the preregistered `$150 / $150 / $60` ceilings. All `5` remaining sessions completed and settled cleanly with `0` ledger cap stops.
3. **Session anomalies and accounting disclosures.**
   - `unit_26` terminated with `arm_failure: harness_crash` in both `candidate` (`974.8s`) and `pre4994` (`1214.1s`) while running a long (`480s`) shell tool command; both `none` passes completed cleanly on `unit_26`.
   - `unit_28` in `pre4994` hit `E_BACKGROUND_DEADLINE` at `1810.7s` (just past the `1800s` session timeout).
   - `unit_14` and `unit_15` in `pre4994` completed normally (`376.9s` and `342.1s`) with prose-only final summaries lacking a findings JSON block (`parse_kind: missing`).
   - Two sessions hit the `$10.00` per-session `allowance_stop` under `--cap-stops`: `unit_04` in `candidate` (stopped before emitting JSON -> `missing` parse, scored `0`) and `unit_27` in `pre4994` (emitted `7` parseable partial findings, scored normally).
   - One API call on shard 1 `candidate` lease 4 settled as `unknown_calls = 1` in the ledger (`$1.03` worst-case upper bound included in `candidate`'s unit cost; `0` refused calls across `11,238` proxy requests).

## Method, pins, and sealed custody

- **Preregistration:** `2026-12-02-review-5002-heldout-confirmation-prereg` (commit `379a557e3cec7b5b0d31e0efadcf178c493bc6c9`).
- **Harness and code pin:** `garrytan/gstack-evals@b912480c50060c8eca900fb3759a28e4deee60dc`, Claude Code `2.1.314`, Docker CE `29.9.2`, `containerd 2.4.2-3`, `buildx 0.38.1`, Bun `1.4.4`.
- **Subject model lock:** `anthropic/claude-opus-5-5` with `GSTACK_EVAL_SUBJECT=1` and `auto_escalate: off`. Proxy journals recorded strictly `["claude-opus-5-5"]` across `11,238` requests (`0` refusals).
- **Sealed suite and seeds:** `review-units-r1-heldout` (`30` distinct PRs, `30` blockers, SHA-256 `fee4c9de0319756b96c562d35c39a004efcae2208403ca461dcb2356478fe2b5`), `order_seed = 4019272618`, `bootstrap_seed = 1607375265`, `sign_flip_seed = 2661022832`.
- **Frozen `none-2x` union helper:** SHA-256 `3cb934df534ec05fefc71d814e5e1a39ea29e4f2fe7044519c9546194a388b49`. Combined `58` (`none-p1`) + `56` (`none-p2`) = `114` raw findings into `80` merged findings (`34` exact/near duplicates collapsed).
- **Encrypted sealed archive:** All raw outputs, transcripts, proxy journals, ledger records, graded files, and manifests were encrypted and uploaded in sealed S3 mode and verified in memory with `sealed-rescore.agekey` before VM teardown (`manifest_sha256: 5d67b521897932a10e178ac14ea34ad728d01fff61bcbb33622fc35637f96382`, `20` files / `17` unique encrypted objects, `0` plaintext leftovers in `/dev/shm`, verified at `2026-12-03T00:03:41.883Z`).
- **Anonymized per-unit record:** Attached [analysis.json](analysis.json) carries only opaque `unit_01` through `unit_30` rows and coarse `diff_stratum` (`<=300L` vs `>300L`), omitting exact diff lengths, changed-file counts, PR numbers, commit SHAs, repository paths, diffs, and blocker text. Sealed PR numbers, commit SHAs, repository paths, diffs, and blocker text stayed exclusively in the encrypted sealed archive; an earlier pre-merge draft commit on the PR branch briefly included per-unit diff line and changed-file counts before they were removed prior to squash-merge.

## Disclosures

gstack is Garry Tan's own project.
