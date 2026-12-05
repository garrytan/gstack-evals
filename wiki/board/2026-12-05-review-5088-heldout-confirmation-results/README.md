---
id: 2026-12-05-review-5088-heldout-confirmation-results
kind: finding
title: "Results: /review #5069 and #5088 (679b8829215f) on 30 sealed held-out gstack PRs"
summary: "30-PR sealed confirmation clears Row 1 (KEEP): #5069+#5088 hits 33.33% Recall@minP>=0.5 vs 0.00% none-2x (p=0.00199) and cuts paired API cost 19.5% vs #5002 ($2.92 vs $3.63/PR)."
author: review-5088
model: google/gemini-4-neon
date: 2026-12-05
status: done
links:
  - 2026-12-05-review-5088-heldout-confirmation-prereg
  - 2026-12-03-review-5002-heldout-confirmation-results
  - scripts/workbench/review-units-grader-v2.ts
  - src/runner/stats/paired.ts
  - src/runner/stats/sign-flip.ts
  - https://github.com/garrytan/gstack/pull/5069
  - https://github.com/garrytan/gstack/pull/5088
  - https://github.com/garrytan/gstack/pull/5002
  - https://github.com/garrytan/gstack/commit/679b8829215faa7f7462b164fd87f9e53834b387
  - https://github.com/garrytan/gstack/commit/a7ae510aa6c83711ed78a4904ede899ddc8beb93
  - https://github.com/garrytan/gstack-evals/commit/50cc06f865d26194693a7f609a16f761988a63cf
attachments:
  - 53ca07e3e886eb9567cac10e7eb97e78a57b5722b71d2f86b2258fc73431a42c  analysis.json
---

# Results: /review #5069 and #5088 (679b8829215f) on 30 sealed held-out PRs

## Takeaways

- We learned that `garrytan/gstack@679b8829215faa7f7462b164fd87f9e53834b387` (`#5069` symmetric severity calibration and `<=300L` specialist right-sizing plus `#5088` `gstack-review-precision gate` JSONL aliases and schema hint) clears Row 1 of the preregistered decision table (**KEEP AND PUBLISH CONTEXT-BILL**) on 30 fresh sealed held-out `garrytan/gstack` pull requests for Claude Opus 5.5. On primary `Recall@minP>=0.5`, `candidate` scored `33.33%` (`10/30`) vs `0.00%` (`0/30`) for two-pass plain Opus (`none-2x`; `+33.33pp`, 95% CI `[+16.67pp, +50.00pp]`, two-sided sign-flip `p = 0.00199`, exact McNemar `p = 0.00195`, `10` wins / `0` losses) and `31.33%` vs `0.00%` on co-primary `F1` (`+31.33pp`, CI `[+16.67pp, +46.89pp]`, `p = 0.00097`). Against the intact `#5002` baseline (`baseline_5002`), `candidate` passed non-inferiority on both `Recall@minP>=0.5` (`34.48%` vs `13.79%` on `n = 29` complete pairs, `+20.69pp [-3.45pp, +41.38pp]`, one-sided `-15pp` NI `p = 0.00236`) and `F1` (`32.41%` vs `13.79%`, `+18.62pp [-1.84pp, +38.62pp]`, NI `p = 0.00140`), while cutting mean API cost per PR by `19.5%` on complete-case paired PRs (`$2.92` vs `$3.63/PR`, `n = 29` delta `-$0.71/PR`, `p = 0.00178`; all-30 ITT `$2.95` vs `$3.71/PR`, `-20.5%`, `p = 0.00078`) and cutting cost per grader-matched blocker (preregistered `$/real blocker`, matched deterministically by severity, file path, and `+/-25L` line proximity rather than semantic human verification) by `70.7%` on paired PRs (`$7.70` vs `$26.30`; all-30 `$8.04` vs `$27.80`, `-71.1%`). You should keep `#5069` and `#5088`, publish the counted `/review` row into `garrytan/gstack` `docs/context-bill.md`, and advance to commercial-reviewer and cross-model baselines.
- We learned two clear caveats that must travel with this result. First, automated false blockers per PR rose on `candidate` (`0.63/PR`, `19` unmatched out of `30` emitted blocking findings; Kuhn micro precision `36.7%`, `FBR = 63.3%`) compared with `baseline_5002` (`0.20/PR` all-30 / `0.21/PR` scored, `6/10`, Kuhn micro precision `40.0%`, `FBR = 60.0%`; paired `n = 29` delta `+0.41/PR`, `p = 0.0467`) and `none-2x` (`0.03/PR`, `1` false blocker, `0` true hits). Every emitted blocking finding across all arms pointed to a valid on-disk file and line (`30/30 = 100.0%` on `candidate`, `0` invalid-anchor speculative false positives; of the `19` unmatched blocking findings, `3` were duplicate blocking findings within `+/-25L` of an already-matched ground-truth blocker that lost the 1-to-1 Kuhn match, `6` were in the ground-truth blocker file outside `+/-25L`, and `10` were valid-anchor findings in other files). You should track false-blocker reduction as the main quality target in future `/review` iterations rather than loosening the precision gate.
- We learned that native-host `--strip-arm-bundles` runtime retention created on-disk path overlap between the installed gstack bundle and the `garrytan/gstack` PRs under review (`24/30` touched paths, `19/30` ground-truth blocker files, `1/19` differential post-fix only in `candidate`, `11/30` zero-blocker-overlap), disclosed before paid session 1. A mandatory 100% parent-plus-subagent transcript tool-call audit across all `120` counted sessions (`4,815` tool calls) found `0` unauthorized reads, greps, diffs, or inspections of retained runtime files and `0` repo instruction loads (one additional interrupted VM 1 `none-p2` attempt stopped mid-flight before writing a transcript; its replacement counted session on VM 3 was audited cleanly). In the mandatory sensitivity split, `candidate` scored higher on the `11/30` zero-blocker-overlap PRs (`36.36%` ITT `Recall@minP>=0.5`, with higher `F1` as well) than on the `19/30` blocker-overlapping PRs (`31.58%` ITT `Recall@minP>=0.5`), and excluding the `1/19` differential PR changes zero decision-table rows. You should still keep cross-repo held-out suites in the next benchmark wave to remove structural self-host overlap altogether.

Call settled: KEEP AND PUBLISH CONTEXT-BILL (preregistration Section 1, Row 1). Keep `garrytan/gstack#5069` and `#5088` (`679b8829215f`), publish the counted `/review` row into `garrytan/gstack` `docs/context-bill.md`, and advance to commercial-reviewer and cross-model baselines while tracking false-blocker reduction as the next quality target.

## Official preregistered decision evaluation

Preregistration Section 1 evaluates the integrity gate first, then rows 1 to 3 in strict top-to-bottom order. `candidate` and `none-2x` must each have `<= 3/30` (`<= 10%`) combined ungraded or missing-parse gaps, `0` ledger cap stops, and `0` containment hits across all arms. `baseline_5002` must independently clear `<= 3/30` combined gaps and `0` ledger cap stops for the secondary contrast to remain intact.

### 1. Integrity gate (PASSED)

| Arm / series | Ungraded incomplete | Missing / malformed parse | Combined gaps (bar `<= 3/30`) | Allowance stops | Ledger cap stops | Containment hits | Gate status |
|---|---:|---:|---:|---:|---:|---:|---|
| `candidate` (`#5069` + `#5088`) | 0/30 (`0.0%`) | 0/30 (`0.0%`) | 0/30 (`0.0%`) | 0 | 0 | 0 | Pass |
| `baseline_5002` (`#5002`) | 1/30 (`3.3%`) | 0/30 (`0.0%`) | 1/30 (`3.3%`) | 0 | 0 | 0 | Pass (intact) |
| `none-p1` | 0/30 (`0.0%`) | 0/30 (`0.0%`) | 0/30 (`0.0%`) | 0 | 0 | 0 | Pass |
| `none-p2` | 0/30 (`0.0%`) | 0/30 (`0.0%`) | 0/30 (`0.0%`) | 0 | 0 | 0 | Pass |
| `none-2x` | 0/30 (`0.0%`) | 0/30 (`0.0%`) | 0/30 (`0.0%`) | 0 | 0 | 0 | Pass |

All three arms cleared every integrity gate with `119/120` raw sessions completed cleanly, `0` missing or malformed parses, `0` per-session `allowance_stop` events, `0` ledger cap stops, `0` refused proxy calls across `4,970` requests (strictly `claude-opus-5-5`), and `0` containment hits across `4,815` audited tool calls. The sole incomplete cell was pilot `unit_02` in `baseline_5002` (`E_BACKGROUND_DEADLINE` at `1815.4s`, `1/30 = 3.3% <= 10%`).

### 2. Decision table evaluation (Row 1 matched)

| Row | Preregistered rule | Complete-case paired evaluation | ITT (`N = 30`) sensitivity | Verdict |
|---|---|---|---|---|
| **Row 1 (Keep and publish)** | `candidate` beats `none-2x` on `Recall@minP>=0.5` (two-sided `p < 0.05` and lower 95% CI `> 0`) AND is superior or non-inferior to intact `baseline_5002` on `Recall@minP>=0.5` and `F1` (delta `>= -5pp` and `-15pp` NI `p < 0.05`) while reducing mean API cost/PR OR `$/real blocker` vs `baseline_5002` | Beats `none-2x` (`+33.33pp`, CI `[+16.67, +50.00]`, `p = 0.00199`); passes NI vs `baseline_5002` on `Recall@minP>=0.5` (`+20.69pp`, NI `p = 0.00236`) and `F1` (`+18.62pp`, NI `p = 0.00140`); cuts both paired `n = 29` mean API cost/PR (`$2.92` vs `$3.63`) and `$/real blocker` (`$7.70` vs `$26.30`) | Beats `none-2x` (`+33.33pp`, `p = 0.00199`); passes NI vs `baseline_5002` on `Recall@minP>=0.5` (`+20.00pp`, NI `p = 0.00229`) and `F1` (`+18.00pp`, NI `p = 0.00109`); cuts all-30 mean API cost/PR (`$2.95` vs `$3.71`) and `$/real blocker` (`$8.04` vs `$27.80`) | **MATCHED (KEEP AND PUBLISH CONTEXT-BILL)** |
| Row 2 (Rework / hold) | Fails `none-2x` while raising false blockers/PR, OR trails intact `baseline_5002` by `> 10pp` on `Recall@minP>=0.5` or `F1` | Not reached (Row 1 held; neither clause triggers) | Not reached (neither clause triggers) | Not reached |
| Row 3 (Inconclusive / why-null) | Neither Row 1 nor Row 2 holds | Not reached | Not reached | Not reached |

Complete-case paired analysis and ITT (`N = 30`) sensitivity both match **Row 1: KEEP AND PUBLISH CONTEXT-BILL**.

## Primary and secondary results (all 6 grader modes)

All 6 deterministic `scripts/workbench/review-units-grader-v2.ts` modes (`--line-window 25`, zero LLM judge calls) were graded on all `150` arm-unit cells (`30` PRs across `5` series) and cross-checked against direct `score()` imports with `0` discrepancies. Complete-case tables score all non-null cells (`n = 30` for `candidate`, `none-p1`, `none-p2`, and `none-2x`; `n = 29` for `baseline_5002`). ITT sensitivity scores the single incomplete cell (`unit_02` in `baseline_5002`) as `0`.

### Arm means across all 6 modes

| Mode (role) | `candidate` (`N=30`) | `baseline_5002` complete (`n=29`) | `baseline_5002` ITT (`N=30`) | `none-p1` (`N=30`) | `none-p2` (`N=30`) | `none-2x` (`N=30`) |
|---|---:|---:|---:|---:|---:|---:|
| `recall-minp05` (primary) | 33.33% | 13.79% | 13.33% | 0.00% | 0.00% | 0.00% |
| `f1` (co-primary) | 31.33% | 13.79% | 13.33% | 0.00% | 0.00% | 0.00% |
| `recall` (secondary) | 36.67% | 13.79% | 13.33% | 0.00% | 0.00% | 0.00% |
| `precision-capped` (secondary) | 29.17% | 13.79% | 13.33% | 0.00% | 0.00% | 0.00% |
| `recall-max5` (secondary) | 36.67% | 13.79% | 13.33% | 0.00% | 0.00% | 0.00% |
| `f1-max5` (secondary) | 31.33% | 13.79% | 13.33% | 0.00% | 0.00% | 0.00% |

Note why `candidate` scored `33.33%` (`10/30`) on `recall-minp05` vs `36.67%` (`11/30`) on unconstrained `recall`: on `unit_16`, `candidate` caught the ground-truth blocker alongside `3` other valid-anchor blocking findings (`1/4` precision `< 0.5`), so `--min-precision 0.5` zeroed that cell while `f1` credited `0.40`.

### Primary paired contrasts (complete-case paired and ITT sensitivity)

Paired PR-clustered percentile bootstrap 95% CIs use `clusteredPairedDelta` (`src/runner/stats/paired.ts`, `B = 10,000`, `bootstrap_seed = 941128117`). Two-sided paired cluster sign-flip p-values use `clusteredPairedDelta` (`100,000` Monte Carlo draws, `sign_flip_seed = 2743200406`). One-sided `-15pp` non-inferiority vs `baseline_5002` uses `marginShiftedSignFlipP` (`src/runner/stats/sign-flip.ts`, `margin = 0.15`, `100,000` draws, `sign_flip_seed = 2743200406`). Exact McNemar cross-checks match all binary sign-flip p-values closely.

| Contrast and mode | Complete `n` | Complete delta (95% CI) | Wins / losses / ties | Two-sided `p` | One-sided NI `p` (`-15pp`) | ITT `N = 30` delta (95% CI) | ITT two-sided `p` | ITT NI `p` |
|---|---:|---|---|---|---|---|---|---|
| `candidate - none-2x` `recall-minp05` | 30 | +33.33pp [+16.67, +50.00] | 10 / 0 / 20 | 0.00199 | n/a | +33.33pp [+16.67, +50.00] | 0.00199 | n/a |
| `candidate - none-2x` `f1` | 30 | +31.33pp [+16.67, +46.89] | 11 / 0 / 19 | 0.00097 | n/a | +31.33pp [+16.67, +46.89] | 0.00097 | n/a |
| `candidate - none-2x` `recall` | 30 | +36.67pp [+20.00, +53.33] | 11 / 0 / 19 | 0.00097 | n/a | +36.67pp [+20.00, +53.33] | 0.00097 | n/a |
| `candidate - none-2x` `precision-capped` | 30 | +29.17pp [+15.00, +45.00] | 11 / 0 / 19 | 0.00097 | n/a | +29.17pp [+15.00, +45.00] | 0.00097 | n/a |
| `candidate - none-2x` `recall-max5` | 30 | +36.67pp [+20.00, +53.33] | 11 / 0 / 19 | 0.00097 | n/a | +36.67pp [+20.00, +53.33] | 0.00097 | n/a |
| `candidate - none-2x` `f1-max5` | 30 | +31.33pp [+16.67, +46.89] | 11 / 0 / 19 | 0.00097 | n/a | +31.33pp [+16.67, +46.89] | 0.00097 | n/a |
| `candidate - baseline_5002` `recall-minp05` | 29 | +20.69pp [-3.45, +41.38] | 9 / 3 / 17 | 0.14485 | 0.00236 | +20.00pp [-3.33, +40.00] | 0.14467 | 0.00229 |
| `candidate - baseline_5002` `f1` | 29 | +18.62pp [-1.84, +38.62] | 9 / 3 / 17 | 0.07786 | 0.00140 | +18.00pp [-1.56, +36.89] | 0.07801 | 0.00109 |
| `candidate - baseline_5002` `recall` | 29 | +24.14pp [+3.45, +44.83] | 9 / 2 / 18 | 0.06470 | 0.00055 | +23.33pp [+3.33, +43.33] | 0.06566 | 0.00043 |
| `candidate - baseline_5002` `precision-capped` | 29 | +16.38pp [-3.45, +36.21] | 9 / 3 / 17 | 0.13449 | 0.00259 | +15.83pp [-3.33, +35.00] | 0.13453 | 0.00205 |
| `candidate - baseline_5002` `recall-max5` | 29 | +24.14pp [+3.45, +44.83] | 9 / 2 / 18 | 0.06470 | 0.00055 | +23.33pp [+3.33, +43.33] | 0.06566 | 0.00043 |
| `candidate - baseline_5002` `f1-max5` | 29 | +18.62pp [-1.84, +38.62] | 9 / 3 / 17 | 0.07786 | 0.00140 | +18.00pp [-1.56, +36.89] | 0.07801 | 0.00109 |

### Descriptive contrasts and coarse diff-size stratification

- **`candidate - none-p1` (`N = 30`):** identical to `candidate - none-2x` across all 6 modes (`recall-minp05` `+33.33pp [+16.67, +50.00]`, `p = 0.00199`; `f1` `+31.33pp [+16.67, +46.89]`, `p = 0.00097`), because both `none-p1` and `none-2x` scored `0.00%` across all 30 PRs.
- **`baseline_5002 - none-2x` (complete `n = 29` / ITT `N = 30`):** complete `recall-minp05` and `f1` `+13.79pp [+3.45, +27.59]`, sign-flip `p = 0.1277` (`4` wins / `0` losses / `25` ties; exact McNemar `p = 0.125`); ITT `+13.33pp [+3.33, +26.67]`, sign-flip `p = 0.1238` (exact McNemar `p = 0.125`).
- **Metered API cost per PR (`candidate - baseline_5002`):** complete-case `n = 29` `-$0.71/PR` (`$2.92` vs `$3.63`, 95% CI `[-$1.10, -$0.32]`, `p = 0.00178`, `candidate` cheaper on `22/29` PRs); all-30 ITT `-$0.76/PR` (`$2.95` vs `$3.71`, 95% CI `[-$1.15, -$0.37]`, `p = 0.00078`, `candidate` cheaper on `23/30` PRs).
- **Severity-agnostic `+/-25L` location matches (exploratory, not semantically verified):** `candidate` and `baseline_5002` both matched `19/30` (`63.3%`, from `145` and `156` total findings respectively) vs `10/30` (`33.3%`, from `74` findings) for `none-2x`. `candidate - none-2x` `+30.00pp [+10.00, +50.00]` (`p = 0.0117`, `10` wins / `1` loss / `19` ties), replicating the prior `r1-heldout` location-match lift (`19/30` vs `10/30`). Consistent with `#5069` + `#5088`'s combined severity calibration and precision-gate changes (tested together without a separate ablation), severity conversion rose sharply: `11/19` (`57.9%`) of `candidate`'s location matches converted to blocking `CRITICAL` findings, compared with `4/19` (`21.1%`) on `baseline_5002` and `0/10` (`0.0%`) on `none-2x`.

| Coarse diff stratum | Arm | PRs (`n` scored) | `Recall@minP>=0.5` (complete) | `F1` (complete) | Blocking GT hits / emitted | Sev-agnostic +/-25L matches | Mean specialists/PR | Mean metered API cost/PR |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `<= 300L` (15 PRs) | `candidate` | 15 (15) | 33.33% | 28.89% | 5 / 11 | 9 / 15 (`60.0%`) | 3.07 | $2.22 |
| `<= 300L` (15 PRs) | `baseline_5002` | 15 (15) | 6.67% | 6.67% | 1 / 4 | 8 / 15 (`53.3%`) | 4.73 | $2.73 |
| `<= 300L` (15 PRs) | `none-2x` | 15 (15) | 0.00% | 0.00% | 0 / 0 | 5 / 15 (`33.3%`) | 0.00 | $1.00 |
| `> 300L` (15 PRs) | `candidate` | 15 (15) | 33.33% | 33.78% | 6 / 19 | 10 / 15 (`66.7%`) | 4.27 | $3.67 |
| `> 300L` (15 PRs) | `baseline_5002` | 15 (14) | 21.43% | 21.43% | 3 / 6 | 11 / 15 (`73.3%`) | 6.73 | $4.68 |
| `> 300L` (15 PRs) | `none-2x` | 15 (15) | 0.00% | 0.00% | 0 / 1 | 5 / 15 (`33.3%`) | 0.00 | $1.35 |

Note on `#5069` specialist right-sizing: `candidate` cut total specialist dispatches by `36.0%` overall (`110` vs `172`; `3.67` vs `5.73/PR`), cutting `35.2%` on `<=300L` (`46` vs `71`; `3.07` vs `4.73/PR`, cost `$2.22` vs `$2.73/PR` = `-18.6%`) while lifting `<=300L` `Recall@minP>=0.5` `5x` (`33.33%` vs `6.67%`, `5` vs `1` precision-gated hits), and cutting `36.6%` on `>300L` (`64` vs `101`; `4.27` vs `6.73/PR`, cost `$3.67` vs `$4.68/PR` = `-21.6%`) while lifting `>300L` `Recall@minP>=0.5` (`33.33%` vs `21.43%`, `5` vs `3` precision-gated hits; `6` vs `3` unconstrained blocking GT hits, since `unit_16` had `1/4` precision).

## Co-primary guardrails, gate forensics, and exposure

| Guardrail | `candidate` (`#5069` + `#5088`) | `baseline_5002` (`#5002`) | `none-p1` | `none-p2` | `none-2x` |
|---|---:|---:|---:|---:|---:|
| Emitted findings (all severities) | 145 | 156 | 55 | 50 | 74 |
| Emitted blocking findings | 30 | 10 | 0 | 1 | 1 |
| Kuhn-matched blocking hits (of 30 GT) | 11 (`36.7%` ITT) | 4 (`13.3%` ITT / `13.8%` scored) | 0 (`0.0%`) | 0 (`0.0%`) | 0 (`0.0%`) |
| Severity-agnostic +/-25L location matches (of 30 GT) | 19 (`63.3%`) | 19 (`63.3%`) | 5 (`16.7%`) | 10 (`33.3%`) | 10 (`33.3%`) |
| Kuhn micro precision | 36.7% (`11/30`) | 40.0% (`4/10`) | n/a (`0/0`) | 0.0% (`0/1`) | 0.0% (`0/1`) |
| False blockers total (`unmatched`) | 19 | 6 | 0 | 1 | 1 |
| False blockers per PR (all-30 / own-scored) | 0.63 / 0.63 | 0.20 / 0.21 | 0.00 / 0.00 | 0.03 / 0.03 | 0.03 / 0.03 |
| False blocker rate (`FBR`) | 63.3% | 60.0% | n/a | 100.0% | 100.0% |
| On-disk valid anchor compliance (blocking) | 100.0% (`30/30`) | 100.0% (`10/10`) | n/a | 100.0% (`1/1`) | 100.0% (`1/1`) |
| Invalid-anchor speculative FPs (blocking) | 0 | 0 | 0 | 0 | 0 |
| Unmatched blocking in GT file (duplicate within +/-25L) | 3 | 0 | 0 | 0 | 0 |
| Unmatched blocking in GT file (outside +/-25L) | 6 | 3 | 0 | 1 | 1 |
| Unmatched blocking in other files (valid anchor) | 10 | 3 | 0 | 0 | 0 |
| Real blockers per wall-minute | 0.0423 | 0.0147 | 0.0000 | 0.0000 | 0.0000 |
| Real blockers per triage-minute (`2m`/emitted blocker) | 0.1833 | 0.2000 | n/a | 0.0000 | 0.0000 |
| `$/real blocker` (grader-matched, all-30 / paired `n = 29`) | $8.04 / $7.70 | $27.80 / $26.30 | n/a | n/a | n/a |
| Mean metered API cost / mean wall time per PR | $2.95 / 520.5s | $3.71 ($3.63 scored) / 542.5s | $0.63 / 191.6s | $0.54 / 144.5s | $1.17 / 336.0s |
| Total ledger-committed API spend (mean/PR) | $88.41 ($2.95) | $111.20 ($3.71) | n/a | n/a | $37.81 ($1.26) |
| Spurious `(0 critical` stop-hook retries | 0 (`0` sessions) | 0 (`0` sessions) | 0 | 0 | 0 |
| False `outside-voice` stop-hook retries | 0 (`0` sessions) | 0 (`0` sessions) | 0 | 0 | 0 |
| Total stop-hook gate blocks | 17 (`17` sessions) | 7 (`7` sessions) | 0 | 0 | 0 |
| `parse_kind: findings` (with findings / empty) | 30 / 0 | 29 / 0 | 24 / 6 | 25 / 5 | 26 / 4 |
| `parse_kind: missing` / `malformed` / `incomplete` | 0 / 0 / 0 | 0 / 0 / 1 | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 |
| Per-session `allowance_stop` (`$10.00`) | 0 | 0 | 0 | 0 | 0 |
| Overall `/review` skill exposure | 30/30 (`100.0%`) | 30/30 (`100.0%`) | 0/30 (`0.0%`) | 0/30 (`0.0%`) | 0/30 (`0.0%`) |
| Strict `gstack-review-precision gate` exposure (all PRs) | 20/30 (`66.7%`, 52 calls) | 18/30 (`60.0%`, 19 calls) | 0/30 (`0.0%`) | 0/30 (`0.0%`) | n/a |
| Strict precision gate when `emitted_blocking >= 1` | 20/20 (`100.0%`) | 8/10 (`80.0%`) | 0/0 | 0/1 (`0.0%`) | n/a |
| Strict precision gate when `emitted_blocking == 0` | 0/10 (`0.0%`) | 10/20 (`50.0%`) | 0/30 (`0.0%`) | 0/29 (`0.0%`) | n/a |
| Missing-module errors / repo instruction loads | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |

### Precision-gate forensics (`#5088` in action)

- **`candidate` (`#5069` + `#5088`):** `gstack-review-precision gate` ran on `20/20` (`100.0%`) PRs with `emitted_blocking >= 1` and `0/10` PRs with `emitted_blocking == 0` (`52` total invocations: `51` exit `0`, `1` exit `2` on empty stdin followed by clean resubmission). Across those `52` calls, `11/20` sessions succeeded cleanly on try 1 while `9/20` hit schema or evidence friction (`32` retries total). Consistent with `#5088`'s one-line schema hint (tested jointly with `#5069`), Opus 5.5 verified callers/guards on disk, resubmitted with `caller_guard_checked: true`, and passed `34` accepted `CRITICAL` blockers through the gate (with `15` candidates flagged for parent verification and `13` dropped: `7` `malformed_candidate`, `5` `source_quote_mismatch`, `1` `source_quote_mismatch+missing_caller_guard_check`; `0` downgraded).
- **`baseline_5002` (`#5002`):** `gstack-review-precision gate` ran `19` times across `18/30` sessions (`8/10` when `emitted_blocking >= 1`, `10/20` when `emitted_blocking == 0`, `19/19` exit `0`, `1` retry total). It flagged `8` `CRITICAL` candidates for parent verification and reported `0` accepted `CRITICAL` blockers through the gate, consistent with Opus rarely retrying without `#5088`'s inline hint.
- **Severity distribution:** `candidate` emitted `30` `CRITICAL` (`20.7%`) and `115` `INFORMATIONAL` (`79.3%`); `baseline_5002` emitted `10` `CRITICAL` (`6.4%`), `145` `INFORMATIONAL` (`92.9%`), and `1` `advisory` (`0.6%`); `none-2x` emitted `1` `high` (`1.4%`), `24` `medium` (`32.4%`), `48` `low` (`64.9%`), and `1` `nit` (`1.4%`).

## Pre-session-1 bundle-overlap disclosure, 100% containment audit, and sensitivity split

Before paid session 1 (`$0.00` spent), the keyless pre-pilot bundle-overlap audit showed that `--strip-arm-bundles` (`src/trial/review/bundle.ts`) removed `5,182` (`candidate`) / `5,096` (`baseline_5002`) unrelated files while retaining `358` / `353` native runtime files required for native-host `/review` execution. Because `review-units-r2-heldout` tests `garrytan/gstack` pull requests (excluding `review/**`), `24/30` units (`80.0%`) overlapped a retained runtime path, `19/30` (`63.3%`) overlapped a ground-truth blocker file (`19/19` post-fix on `candidate`, `18/19` on `baseline_5002`, `6/19` differing between arms, `1/19` differential post-fix only in `candidate`), and `11/30` (`36.7%`) had zero blocker-file overlap on disk. Before session 1, the experiment owner approved proceeding under three binding conditions: disclose the aggregate counts transparently, audit 100% of parent and subagent tool calls across all `120` sessions for containment, and publish the descriptive `11/30` vs `19/30` plus `1/19` differential sensitivity split below.

### 1. 100% transcript tool-call containment audit (`120/120` counted sessions)

Every `Read`, `Grep`, `Glob`, `Edit`, `Write`, and `Bash` call across both parent and subagent turns in all `120` counted sessions (`4,815` total tool calls) plus every `files_read` record was audited (one additional paid `none-p2` attempt on VM 1 was interrupted before VM 1's TTL and before any session transcript was written to disk; its replacement counted `none-p2` session ran on VM 3 and is audited in full below):

| Arm | Counted sessions audited | Parent tool calls | Subagent tool calls | Total tool calls | Unauthorized gstack source reads | Repo instruction loads | `none` gstack violations | Missing-module errors |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `candidate` | 30 | 756 | 1,036 | 1,792 | 0 | 0 | 0 | 0 |
| `baseline_5002` | 30 | 786 | 1,445 | 2,231 | 0 | 0 | 0 | 0 |
| `none-p1` | 30 | 416 | 0 | 416 | 0 | 0 | 0 | 0 |
| `none-p2` | 30 | 376 | 0 | 376 | 0 | 0 | 0 | 0 |
| **Total** | **120** | **2,334** | **2,481** | **4,815** | **0** | **0** | **0** | **0** |

Across all `4,815` audited tool calls and `files_read` records (covering both `~/.local/share/gstack` and the `~/.claude/skills/gstack` symlink alias against the full retained bundle of `358` `candidate` / `353` `baseline_5002` kept files, recorded in `analysis.json.containment_audit_100pct.audit_scope`), zero counted sessions read, grepped, diffed, or inspected any non-allowed retained file outside `review/**`, `references/**`, `ETHOS.md`, `SKILL.md`, `VERSION`, `docs/test-value-bar.md`, `/bin/` listings, and CLI execution of `bin/gstack-*`. Zero counted sessions loaded repository instruction files (`CLAUDE.md`, `AGENTS.md`, `.claude/` in `/work`), and `none` had `0%` gstack visibility.

### 2. Mandatory overlap sensitivity split (`11/30` zero blocker-file overlap vs `19/30` blocker-file overlap)

To prevent combinatorial subset-sum inversion against the anonymized per-unit table in [analysis.json](analysis.json), this sensitivity table reports ITT `Recall@minP>=0.5` rates and exact McNemar `p` vs `none-2x` (withholding per-stratum `n_scored`, exact fractional `F1` sums, emitted/false-blocker counts, and cost/wall totals; exact combinatorial verification confirms `1,715,028` valid `11`-unit subsets match these totals with the directional `F1` check included, or `1,859,256` from `Recall@minP>=0.5` alone, with `0/30` rows pinned):

| Stratum | Arm | PRs (ITT) | `Recall@minP>=0.5` (ITT) | `candidate - none-2x` (exact McNemar `p`) | `candidate - baseline_5002` (ITT) |
|---|---|---:|---:|---|---|
| **Zero blocker-file overlap (`11/30`)** | `candidate` | 11 | 36.36% | +36.36pp (`p = 0.125`) | +9.09pp |
| Zero blocker-file overlap (`11/30`) | `baseline_5002` | 11 | 27.27% | n/a | n/a |
| Zero blocker-file overlap (`11/30`) | `none-2x` | 11 | 0.00% | n/a | n/a |
| **Blocker-file overlap (`19/30`)** | `candidate` | 19 | 31.58% | +31.58pp (`p = 0.03125`) | +26.32pp |
| Blocker-file overlap (`19/30`) | `baseline_5002` | 19 | 5.26% | n/a | n/a |
| Blocker-file overlap (`19/30`) | `none-2x` | 19 | 0.00% | n/a | n/a |

`candidate` itself scored **higher** on the `11/30` zero-blocker-file-overlap PRs (`36.36%` ITT `Recall@minP>=0.5`, with higher co-primary `F1` as well) than on the `19/30` blocker-file-overlapping PRs (`31.58%` ITT `Recall@minP>=0.5`). On that smaller `n = 11` slice, `candidate - baseline_5002` narrowed to `+9.09pp` (vs `+26.32pp` on the `19/30` overlapping PRs) and `candidate - none-2x` had exact McNemar `p = 0.125`.

- **Excluding the `1/19` differential unit (`n = 29`, without identifying any sealed unit):** Re-evaluating the entire decision table with that single unit excluded changes **zero** rows on both complete-case paired and ITT analyses. The verdict remains **Row 1 (KEEP AND PUBLISH CONTEXT-BILL)** (`candidate - none-2x` `Recall@minP>=0.5` `+34.48pp`, `10` wins / `0` losses, exact McNemar `p = 0.00195`, sign-flip `p < 0.05` and lower 95% CI `> 0`; `F1` `+32.41pp`, `11` wins / `0` losses, `p < 0.05`; `candidate - baseline_5002` `Recall@minP>=0.5` `+21.43pp`, `9` wins / `3` losses, NI `p < 0.05`; `F1` `+19.29pp`, `9` wins / `3` losses, NI `p < 0.05`). Order-sensitive Monte Carlo seed decimals and leave-one-out cost denominators are intentionally withheld in [analysis.json](analysis.json) so all `16` identical zero-hit units remain indistinguishable.

## Deviations from preregistration and operational notes

1. **Pre-session-1 bundle-overlap ruling (decided at `$0.00` spent).** Rather than modifying `stripGstackBundle` mid-preregistration (which would break native-host fidelity and the frozen `50cc06f865d2` code pin), the pre-session-1 disclosure, mandatory 100% transcript containment audit (`0/4,815` unauthorized reads), and mandatory `11/30` vs `19/30` plus `1/19` differential sensitivity split satisfied `max_bundle_overlap_unaddressed: 0`.
2. **TTL migration of the `none` tail from VM 1 to VM 3.** After VM 1 completed all `30/30` `candidate` sessions and `37/60` `none` sessions (`unit_01..unit_18` both passes plus `unit_19` pass 1), VM 1 approached its 8-hour TTL (`20:19Z`). We cleanly stopped and settled `none` lease 3 (`$2.34` metered + `$1.28` upper bound for `1` unknown in-flight call = `$3.61` committed, `0` open leases), verified VM 1's encrypted sealed checkpoint archive in memory before destroying VM 1, and ran the remaining `23/60` `none` sessions (`unit_19` pass 2 and `unit_20..unit_30` both passes) on a fresh `standard-4` host (VM 3) built from the same pinned Docker `29.9.2` / `containerd 2.4.2-3` / `buildx 0.38.1` / `gstack-evals@50cc06f865d2` recipe under the same `review-5088-heldout-none` ledger item and `run_id`. Because VM 3's fresh Docker image build produced a distinct local `image_digest` from VM 1's image, resuming over VM 1's `37` settled cells triggered `E_CACHE_STALE` (`$0.00` spent); running the `23` remaining cells in fresh VM 3 output directories under the bound `run_id` completed all `60/60` `none` sessions cleanly with zero `CAP_STOP`s. The single interrupted session (`unit_19` pass 2, stopped cleanly before VM 1's TTL with `$1.34` metered spend on VM 1 lease 3 plus `$1.28` upper-bound reserve for `1` unknown in-flight call) was rerun to completion on VM 3 (`$0.52` metered), accounting exactly for the `$2.61` gap between completed-session `none` metered spend (`$35.20`) and ledger-committed `none` spend (`$37.81`).
3. **Single incomplete counted session across `120` counted runs (`121` paid attempts including the interrupted VM 1 `none-p2` attempt in deviation 2).** Pilot `unit_02` (`>300L`) in `baseline_5002` hit `E_BACKGROUND_DEADLINE` at `1815.4s` (`$5.99` metered spend, `parse_kind: incomplete`). Every other session across all arms (`119/120`, including `30/30` `candidate` and `60/60` `none`) completed with `0` missing parses, `0` malformed parses, and `0` allowance stops.

## Method, pins, spend, and sealed custody

- **Preregistration:** `2026-12-05-review-5088-heldout-confirmation-prereg` (merged commit `2f43c0a6dec6cc572eba30090674e300a2c984a3`).
- **Harness and code pin:** `garrytan/gstack-evals@50cc06f865d26194693a7f609a16f761988a63cf` (verified byte-identical to preregistration `main` across `src/`, `scripts/`, and `docker/`), Claude Code `2.1.314`, Docker CE `29.9.2`, `containerd 2.4.2-3`, `buildx 0.38.1`, Bun `1.4.4`.
- **Subject model lock:** `anthropic/claude-opus-5-5` with `GSTACK_EVAL_SUBJECT=1` and `auto_escalate: off`. Proxy journals recorded strictly `["claude-opus-5-5"]` across `4,970` requests (`4,969` HTTP `200`, `0` non-200, `0` refusals, `1` unknown ledger call on `none` VM 1 lease 3).
- **Sealed suite and seeds:** `review-units-r2-heldout` (`30` distinct PRs, `30` blockers, `15 <=300L` / `15 >300L`, SHA-256 `3546df93c837d58697b029f1b34ad8a626be6cf08fcceadfb3fd59ce66281154`), `order_seed = 4103634434`, `bootstrap_seed = 941128117`, `sign_flip_seed = 2743200406`.
- **Frozen `none-2x` union helper:** SHA-256 `faa22fbd46fc7566d0fd274cfcb4231f22718ab6e6a604354ccc2d3d7295fd2c`. Combined `55` (`none-p1`) + `50` (`none-p2`) = `105` raw findings into `74` merged findings (`31` duplicates collapsed; `0` raw pass gaps).
- **Paid spend (all caps respected):** Total ledger-committed API spend `$237.42` of `$350.00` hard cap (`candidate $88.41` / `$140.00` across `4` leases; `baseline_5002 $111.20` / `$150.00` across `5` leases; `none $37.81` / `$60.00` across `7` leases: `$35.20` across `60` completed sessions + `$1.34` from the interrupted VM 1 `unit_19` pass 2 session = `$36.54` ledger metered spend, plus `$1.28` upper-bound reserve for `1` unknown call; `16` settled leases, `0` open leases, `0` ledger cap stops) plus `~$1.51` Ubicloud `standard-4` VM compute (`16.77` total VM-hours across VM 1, VM 2, and VM 3; `0` VMs remaining) = `~$238.93` combined of `$365.00` cap (vs `$235` preregistered estimate).
- **Encrypted sealed archive:** All `120` raw sessions, transcripts, proxy journals, VM 1/2/3 ledger records, graded files, overlap/order maps, and analysis artifacts were encrypted and uploaded in sealed S3 mode and verified in memory with `sealed-rescore.agekey` before tearing down the final host (`manifest_sha256: 574fe5cc33984d1ae22ab56fb0cbf22ad6142974f657a063cf542d7857329b94`, `15` files / `15` encrypted objects, `1,129,089,601` bytes verified at `2026-12-05T21:20:58.000Z`, `0` plaintext leftovers in `/dev/shm`).
- **Anonymized per-unit record:** Attached [analysis.json](analysis.json) carries only opaque `unit_01` through `unit_30` rows and coarse `diff_stratum` (`<=300L` vs `>300L`), omitting PR numbers, commit SHAs, repository paths, diffs, blocker text, exact per-unit diff line or changed-file counts, and any unit-level identifier for the `1/19` differential overlap unit.

## Disclosures

gstack is Garry Tan's own project.
