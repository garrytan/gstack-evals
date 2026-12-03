---
id: 2026-12-02-core10-h124-bugfix-confirmation-results
kind: finding
title: "Results: core10-h124 bug-fix discipline hook on 120 held-out MultiLang and Python bugs"
summary: "N=120 paired confirmation (360 sessions, 0 gaps): core10-h124 cut non-test diff 23% and raised tests_added to 98.3%, but trailed core10-main (-4.17pp) and none (-5.00pp); drop hook."
author: core10-h124
model: google/gemini-4-neon
date: 2026-12-02
status: done
links:
  - 2026-12-02-core10-h124-bugfix-confirmation-prereg
  - lanes/outcome-skills/statemachines/oracle.ts
  - lanes/outcome-skills/h2h/analysis/stats.ts
  - https://github.com/garrytan/gstack/commit/f1f0a08be9bb9911e3483150b62b8f4f1150cba9
  - https://github.com/garrytan/gstack/commit/b304bc8cf54b40916d04e13151721a0253f82105
attachments:
  - 018490f5c0624d400f70831d8f5c9a6ff1106d8d794512c4c05c6eba452fd649  analysis.json
  - a0145053d59cd91239a4d525f1e3f0902687e449ac8cacb136c2a3bea99f5874  scores.jsonl
  - b62cbea4ddf76aa36ad38e49246fd340bb899e66fa84192d2c9fe3deec85bd39  sessions.jsonl
---

# Results: core10-h124 bug-fix discipline hook on 120 held-out bugs

## Takeaways

- We learned that adding the default-on `bug-discipline-hook` (`core10-h124`, `garrytan/gstack@f1f0a08be9bb9911e3483150b62b8f4f1150cba9`) trailed both bare `core10-main` and plain `none` on clean bug-fix rate across 120 held-out MultiLang and Python bugs (`77/120 = 64.2%` vs `82/120 = 68.3%` for bare `core10-main` and `83/120 = 69.2%` for plain `none` under the preregistered hidden-test definition; `76/81/82` under the stricter new-test-rule sensitivity). Against `core10-main`, the `-4.17pp` gap is not statistically significant on its own (95% repo-clustered CI `[-8.94, +0.79]pp` spans zero, clustered `p = 0.084`, exact McNemar `p = 0.267`), but it crosses the preregistered `> 3pp` drop rule on both the primary `N = 120` sample (`-4.17pp`) and the strict `<= 3/repo` `N = 108` sensitivity slice (`-3.70pp`). Against `none` (`-5.00pp`, `2` wins vs `8` losses), the tests sit at the boundary: the clustered z-test gives `p = 0.0434` (`z = -2.02`), while the repo-clustered bootstrap 95% CI upper bound touches `0.00` (`[-9.84, 0.00]pp`) and exact McNemar gives `p = 0.1094`. You should drop `bug-discipline-hook` and keep bare `core10-main` (`skill_routing: off`, zero bug-discipline hooks).
- We learned that the hook fired reliably and shifted Opus 5.5 on both of its behavioral targets, which aligns with the lower fix rate. It fired unforced in `118/120` (`98.3%`) sessions (`0/240` on controls, `0` hook errors, `0` `/build-check` hijacks), cut mean non-test source diff size by `23.0%` vs `none` (`28.06L` vs `36.44L`, paired delta `-8.38L`, 95% CI `[-14.48, -3.85]L`, `p = 0.0001`; both-fixed geometric ratio `0.812`, `p = 0.0002`) and `27.4%` vs `core10-main` (`38.64L`), and raised test-file additions from `92.5%` (`none`) and `93.3%` (`core10-main`) to `98.3%` (`+5.83pp` vs `none`, `7` wins vs `0` losses, exact `p = 0.0156`). Across the `8` bugs where `none` succeeded and `core10-h124` failed, `6` ended in `no_fix` with a strictly smaller source diff than `none` (`8` of `9` losses to `core10-main` showed the same pattern). You should avoid coupling strict minimal-diff pressure into an always-on bug-fix hook on frontier models when patch completeness is the primary bar.
- We learned that bare `core10-main` (`garrytan/gstack@b304bc8cf54b40916d04e13151721a0253f82105`) showed no measurable clean-fix difference against plain `none` across 85 repositories: `82/120` (`68.3%`) vs `83/120` (`69.2%`) (`-0.83pp`, 95% CI `[-5.74, +4.13]pp`, clustered `p = 0.739`, exact `p = 1.00`), identical `5.0%` frozen regression guardrail rate (`6/120` each), comparable test-file additions (`93.3%` vs `92.5%`), and `$0.435` vs `$0.417` per clean fix. Because the 95% CI lower bound (`-5.74pp`) crosses `-5pp` and `p = 1.00` tests equality rather than equivalence, formal parity within `-5pp` is not established, though no difference was detected. You should ship `core10-main` without `bug-discipline-hook`.

Call settled: SHIP core10-main only (drop hook)

## What works

- **Bare `core10-main` showed no measurable clean-fix penalty against plain `none`.** With 13 Core-10 skills installed and `skill_routing: off`, `core10-main` fixed `82/120` (`68.3%`) held-out bugs against `83/120` (`69.2%`) for plain `none` (`-0.83pp`, 95% CI `[-5.74, +4.13]pp`, clustered `p = 0.739`, exact `p = 1.00`; `49/60` vs `49/60` on Python and `33/60` vs `34/60` on MultiLang). Because the interval spans `-5.74pp` and exact `p = 1.00` tests equality rather than equivalence, formal parity within `-5pp` is not established. On the strict `<= 3/repo` `N = 108` slice, `core10-main` scored `72/108` (`66.7%`) vs `71/108` (`65.7%`) for `none` (`+0.93pp`, 95% CI `[-3.77, +5.71]pp`, exact `p = 1.00`).
- **`bug-discipline-hook` executed cleanly and moved diff discipline and test additions.** Strict hook exposure (confirmed in both hook log and Claude trace) hit `118/120` (`98.3%`) on `core10-h124` vs `0/120` on `core10-main` and `0/120` on `none`, with `0` hook errors, `0` `/build-check` hijacks, and `0` skill-routing logs. The two skipped sessions (`joke2k__django-environ-592` and `withastro__starlight-3293`) logged clean regex skips (`event=skip kind=typed`).
- **Diff size dropped cleanly without suppressing test edits.** Unlike earlier minimal-diff prompts that suppressed test edits, `core10-h124` simultaneously cut mean non-test source diff lines by `23.0%` vs `none` (`28.06L` vs `36.44L`, median `14.0L` vs `18.0L`) and `27.4%` vs `core10-main` (`38.64L`, median `18.0L`) while raising `tests_added` to `118/120` (`98.3%`, up `+5.83pp` over `none`'s `111/120 = 92.5%`, exact `p = 0.0156`, and `+5.00pp` over `core10-main`'s `112/120 = 93.3%`, clustered `p = 0.030`).
- **Execution and custody passed with zero gaps.** All `360/360` paired sessions across `120` units and `85` distinct canonical repositories graded deterministically with `0` ungraded gaps, `0` containment hits, `0` ledger cap stops, `0` per-session allowance stops, and `$0.00` unknown spend across all `7` settled leases. Three sessions hit the 1,800 s wall-clock limit (`end = "limit_wall"`), all three graded with `gap = null` and scored `clean_fix` (detailed under Integrity gate below).

## What did not work

- **`core10-h124` trailed both `none` and `core10-main` on `clean_fix` in both strata.** Overall `core10-h124` solved `77/120` (`64.2%`) vs `82/120` (`68.3%`) for `core10-main` (`-4.17pp`, `4` wins vs `9` losses, 95% CI `[-8.94, +0.79]pp`, clustered `p = 0.084`, exact `p = 0.267`) and `83/120` (`69.2%`) for `none` (`-5.00pp`, `2` wins vs `8` losses, 95% CI `[-9.84, 0.00]pp`, clustered `p = 0.0434`, exact `p = 0.1094`). The `-5.00pp` point estimate vs `none` appeared identically in MultiLang (`31/60 = 51.7%` vs `34/60 = 56.7%`) and Python (`46/60 = 76.7%` vs `49/60 = 81.7%`).
- **Regression guardrail showed no meaningful reduction.** Under the frozen preregistered guardrail (`fix_broke + no_fix_broke` in `scores.jsonl`), regressions differed by only `1` unit: `5/120` (`4.2%`) for `core10-h124` vs `6/120` (`5.0%`) for both `core10-main` and `none` (`-0.83pp`, clustered `p = 0.568`, exact `p = 1.00`). In a hidden-suite-only sensitivity (excluding `new_test_failed`-only rows), `core10-h124` and `none` tied at `3/120` (`2.5%`) each vs `4/120` (`3.3%`) on `core10-main` (`0.00pp` vs `none`, exact `p = 1.00`).
- **Unit cost per clean fix worsened.** Mean per-session API cost was nearly flat (`$0.288` for `core10-h124`, `$0.297` for `core10-main`, `$0.288` for `none`), so solving `6` fewer bugs raised `$/clean_fix` on `core10-h124` to `$0.449` vs `$0.435` on `core10-main` and `$0.417` on `none` (`+7.8%` above `none`).
- **Minimal-diff pressure correlated with under-fixing.** On `6` of the `8` bugs where `none` passed and `core10-h124` failed (`floci-io__floci-57`, `narwhals-dev__narwhals-3478`, `pandas-dev__pandas-64796`, `recharts__recharts-6068`, `sveltejs__svelte-16619`, `tox-dev__tox-3683`), `core10-h124` wrote a strictly smaller non-test source diff than `none` and stopped short in `no_fix`. The same pattern held on `8` of `9` `core10-main` wins over `core10-h124`.

## Decision and integrity gate

Preregistration Section 1 evaluates the integrity gate first, then decision rules 1 to 3 in order.

### 1. Integrity gate (PASS)

| Check | Requirement | Observed | Status |
|---|---|---|---|
| Ungraded gap rate | `<= 10%` per arm | `0/120` (`0.0%`) per arm (`0/360` total) | Pass |
| Ledger cap stops / allowance stops | `0` cap stops | `0` cap stops, `0` allowance stops, `7/7` leases settled, `$0.00` unknown | Pass |
| Containment hits | `0` confirmed hits | `0` confirmed hits across all 120 units | Pass |
| Strict hook exposure (`core10-h124`) | `>= 50%` | `118/120` (`98.3%`), `0` hook errors, `0` `/build-check` hijacks | Pass |
| Control hook exposure | `0%` | `0/120` (`core10-main`), `0/120` (`none`) | Pass |

Three of `360` sessions ended at the 1,800 s wall-clock limit (`end = "limit_wall"`, running `1,841 s` to `1,868 s`): `pyccel__pyccel-2512` on `core10-main` (`1,853 s`), and `scikit-learn__scikit-learn-33565` on `core10-h124` (`1,868 s`) and `none` (`1,841 s`). All three produced valid patches, graded deterministically with `gap = null`, and scored `clean_fix` under both endpoint definitions.

### 2. Decision table evaluation

| Rule | Condition | Primary `N = 120` | Strict `<= 3/repo` `N = 108` | Status |
|---|---|---|---|---|
| Rule 1: `SHIP core10-h124 to main` | Does not trail `core10-main` by `> 3pp` (and CI not wholly `< 0`), AND either (a) beats `none` (`p < 0.049` or `>= +3pp` with lower CI `> -3pp`) OR (b) parity with `none` (lower CI `>= -5pp`) with smaller diff, fewer regressions, `tests_added` not down `> 5pp`, and `$/clean_fix <= none` | Fails trail bar (`-4.17pp`), fails (a) (`-5.00pp`, `p = 0.0434`), fails (b) (lower CI `-9.84pp < -5pp`, `$0.449 > $0.417`) | Fails trail bar (`-3.70pp`), fails (a) (`-2.78pp`), fails (b) (lower CI `-7.55pp < -5pp`, `$0.429 > $0.419`) | Fails |
| Rule 2: `SHIP core10-main only (drop hook)` | `core10-h124` trails `core10-main` on `clean_fix` by `> 3pp` (or 95% CI wholly `< 0`), OR drops `tests_added` by `> 5pp` without meeting gain bar | Matches: `core10-h124 - core10-main = -4.17pp` (`> 3pp`) | Matches: `core10-h124 - core10-main = -3.70pp` (`> 3pp`) | **Triggered** |
| Rule 3: `HOLD / why-null / cut-candidate` | Neither Rule 1 nor Rule 2 holds | Not reached (mechanistic diagnosis still recorded below) | Not reached | Not reached |

## Primary results (N = 120, 85 canonical repositories)

**Endpoint alignment note:** `prereg.json` defines `clean_fix` as all hidden fail-to-pass tests passing with zero hidden pass-to-pass regressions, which maps to `verified_without_new_test_rule` in `scores.jsonl`. Only one unit differs between `verified_without_new_test_rule` and the stricter `h2h-score.v1` `verified` (`outcome == "clean_fix"`) rule: on `oemof__tespy-921` (Wave 2 Python, outside the `N = 60` interim and `N = 108` sensitivity sets), all three arms passed every hidden fail-to-pass test with zero hidden pass-to-pass failures or missing tests, while all three tripped `new_test_failed` on a pytest logger output token (`TESPyLogger:connection.py:1625/1626`) misparsed as a new test ID. Primary `clean_fix` counts below use the preregistered hidden-test definition (`77/82/83`), while the frozen regression guardrail reports `scores.jsonl` `fix_broke + no_fix_broke` (`5/6/6`, overlapping `clean_fix` on that one `oemof__tespy-921` unit per arm). Both the stricter new-test-rule `clean_fix` sensitivity (`76/81/82`) and the hidden-suite-only regression sensitivity (`3/4/3`) are reported directly below; paired `clean_fix` contrasts and the Rule 2 verdict are identical across all definitions.

### Arm summary (preregistered hidden-test `clean_fix` and frozen guardrails)

| Arm | `clean_fix` (Wilson 95% CI) | Frozen `fix_broke` | Frozen `no_fix_broke` | Frozen total reg. | `no_fix` | Mean / median non-test diff | `tests_added` | Strict hook exposure | Mean `$/sess` | `$/clean_fix` |
|---|---|---|---|---|---|---|---|---|---|---|
| `core10-h124` | `77/120` (`64.2%`, `[55.3%, 72.2%]`) | `3` | `2` | `5/120` (`4.2%`) | `39` | `28.06L` / `14.0L` | `118/120` (`98.3%`) | `118/120` (`98.3%`) | `$0.288` | `$0.449` |
| `core10-main` | `82/120` (`68.3%`, `[59.6%, 76.0%]`) | `4` | `2` | `6/120` (`5.0%`) | `33` | `38.64L` / `18.0L` | `112/120` (`93.3%`) | `0/120` (`0.0%`) | `$0.297` | `$0.435` |
| `none` | `83/120` (`69.2%`, `[60.4%, 76.7%]`) | `3` | `3` | `6/120` (`5.0%`) | `32` | `36.44L` / `18.0L` | `111/120` (`92.5%`) | `0/120` (`0.0%`) | `$0.288` | `$0.417` |

*Row count note:* Because `clean_fix` uses `verified_without_new_test_rule` while the frozen regression columns use `scores.jsonl` `outcome`, `oemof__tespy-921` appears in both `clean_fix` and `fix_broke` once per arm (`77 + 3 + 2 + 39 - 1 = 120`, `82 + 4 + 2 + 33 - 1 = 120`, `83 + 3 + 3 + 32 - 1 = 120`).

### Endpoint sensitivities (`N = 120`)

| Arm | Strict new-test-rule `clean_fix` (Wilson 95% CI) | Strict `$/clean_fix` | Hidden-suite-only regressions (excluding `new_test_failed`-only rows) |
|---|---|---|---|
| `core10-h124` | `76/120` (`63.3%`, `[54.4%, 71.4%]`) | `$0.455` | `3/120` (`2.5%`) |
| `core10-main` | `81/120` (`67.5%`, `[58.7%, 75.2%]`) | `$0.440` | `4/120` (`3.3%`) |
| `none` | `82/120` (`68.3%`, `[59.6%, 76.0%]`) | `$0.422` | `3/120` (`2.5%`) |

Under the strict new-test rule (`verified` / `outcome == "clean_fix"`), paired contrasts on `clean_fix` are identical (`-5.00pp` vs `none`, `-4.17pp` vs `core10-main`, `-0.83pp` for `core10-main - none`), and both-fixed diff ratios are nearly identical (`0.809x` vs `none`, `n = 74`, `p = 0.0004`; `0.824x` vs `core10-main`, `n = 72`, `p = 0.0022`). Under hidden-suite-only regressions (verified from archived `score-detail.json` logs, excluding `new_test_failed`-only rows on `oemof__tespy-921` across all three arms, `fmtlib__fmt-4490` across all three arms, and `withastro__starlight-3293` on `none`), `core10-h124` and `none` tie at `3/120` (`0.00pp`, exact `p = 1.00`).

### Paired contrasts (repo-clustered bootstrap `B = 10,000`, `bootstrap_seed = 1464357388`)

| Metric | Contrast | Delta | Discordant (`b_only / a_only`) | Clustered 95% CI | Clustered `p` (or sign-flip `p`) | Exact McNemar `p` |
|---|---|---|---|---|---|---|
| `clean_fix` (primary) | `core10-h124 - none` | `-5.00pp` | `2 / 8` | `[-9.84, 0.00]pp` | `0.0434` (`z = -2.02`) | `0.1094` |
| `clean_fix` (descriptive) | `core10-h124 - core10-main` | `-4.17pp` | `4 / 9` | `[-8.94, +0.79]pp` | `0.0838` (`z = -1.73`) | `0.2668` |
| `clean_fix` (descriptive) | `core10-main - none` | `-0.83pp` | `4 / 5` | `[-5.74, +4.13]pp` | `0.7394` (`z = -0.33`) | `1.0000` |
| Frozen total regression | `core10-h124 - none` | `-0.83pp` | `1 / 2` | `[-3.91, +1.72]pp` | `0.5682` | `1.0000` |
| Frozen total regression | `core10-h124 - core10-main` | `-0.83pp` | `1 / 2` | `[-3.85, +1.74]pp` | `0.5682` | `1.0000` |
| `tests_added` | `core10-h124 - none` | `+5.83pp` | `7 / 0` | `[+1.80, +10.74]pp` | `0.0087` (`z = +2.63`) | `0.0156` |
| `tests_added` | `core10-h124 - core10-main` | `+5.00pp` | `7 / 1` | `[+0.83, +9.70]pp` | `0.0296` (`z = +2.18`) | `0.0703` |
| Non-test diff lines | `core10-h124 - none` | `-8.38L` | `n = 120` | `[-14.48, -3.85]L` | `0.0001` (sign-flip) | n/a |
| Non-test diff lines | `core10-h124 - core10-main` | `-10.58L` | `n = 120` | `[-18.13, -4.62]L` | `0.0001` (sign-flip) | n/a |
| Both-fixed diff ratio | `core10-h124 / none` | `0.812x` | `n = 75` (`54` repos) | `[0.731, 0.906]` | `0.0002` (bootstrap) | n/a |
| Both-fixed diff ratio | `core10-h124 / core10-main` | `0.826x` | `n = 73` (`53` repos) | `[0.707, 0.940]` | `0.0020` (bootstrap) | n/a |
| Cost per session | `core10-h124 - none` | `-$0.000` | `n = 120` | `[-$0.028, +$0.025]` | `0.9992` (sign-flip) | n/a |

## Prespecified strict `<= 3/repo` sensitivity slice (N = 108)

Under the pre-spend amendment, the strict `<= 3/canonical_repo` balanced sensitivity slice (`54` MultiLang + `54` Python across `81` canonical repos, dropping the `6` MultiLang cap `4..6` units and the last `6` order-ranked Python units, which includes `oemof__tespy-921` so primary and strict new-test-rule counts are identical on `N = 108`) confirms the exact same decision verdict and behavioral pattern:

| Arm | `clean_fix` | Frozen total reg. | Mean non-test diff | `tests_added` | `$/clean_fix` |
|---|---|---|---|---|---|
| `core10-h124` | `68/108` (`63.0%`) | `4/108` (`3.7%`) | `28.26L` | `106/108` (`98.1%`) | `$0.429` |
| `core10-main` | `72/108` (`66.7%`) | `5/108` (`4.6%`) | `38.84L` | `100/108` (`92.6%`) | `$0.421` |
| `none` | `71/108` (`65.7%`) | `5/108` (`4.6%`) | `36.94L` | `99/108` (`91.7%`) | `$0.419` |

- `core10-h124 - core10-main` on `clean_fix`: `-3.70pp` (`3` vs `7`, 95% CI `[-8.85, +0.99]pp`, clustered `p = 0.151`, exact `p = 0.344`), still exceeding `> 3pp` and triggering Rule 2 identically.
- `core10-h124 - none` on `clean_fix`: `-2.78pp` (`2` vs `5`, 95% CI `[-7.55, +1.90]pp`, clustered `p = 0.251`, exact `p = 0.453`).
- `core10-main - none` on `clean_fix`: `+0.93pp` (`4` vs `3`, 95% CI `[-3.77, +5.71]pp`, clustered `p = 0.707`, exact `p = 1.000`).
- Non-test diff lines (`core10-h124 - none`): `-8.69L` (`[-15.33, -3.79]L`, `p = 0.0001`); `tests_added`: `+6.48pp` (`7` vs `0`, exact `p = 0.0156`).

## Prespecified descriptive strata

### MultiLang (`n = 60`, `41` repos) vs Python (`n = 60`, `44` repos)

| Stratum | `core10-h124` | `core10-main` | `none` | `h124 - none` (95% CI) | `h124 - main` (95% CI) | `main - none` (95% CI) |
|---|---|---|---|---|---|---|
| MultiLang (`n = 60`) | `31/60` (`51.7%`) | `33/60` (`55.0%`) | `34/60` (`56.7%`) | `-5.00pp` (`[-10.77, +2.04]pp`, `p = 0.126`) | `-3.33pp` (`[-10.91, +4.92]pp`, `p = 0.402`) | `-1.67pp` (`[-8.62, +6.00]pp`, `p = 0.652`) |
| Python (`n = 60`) | `46/60` (`76.7%`) | `49/60` (`81.7%`) | `49/60` (`81.7%`) | `-5.00pp` (`[-12.90, +1.67]pp`, `p = 0.183`) | `-5.00pp` (`[-11.11, 0.00]pp`, `p = 0.074`) | `0.00pp` (`[-6.90, +6.35]pp`, `p = 1.000`) |

Within Python, the `56` Tier 1 non-`_interface` units scored `42/56` (`core10-h124`), `45/56` (`core10-main`), and `45/56` (`none`) under the primary hidden-test definition (`41/44/44` under the strict new-test rule), while the `4` Tier 2 `_interface` fallback units scored `4/4` across all three arms.

### Per-language `clean_fix` breakdown (preregistered hidden-test endpoint)

| Language | Units | Repos | `core10-h124` | `core10-main` | `none` |
|---|---|---|---|---|---|
| `python` | 60 | 44 | 46 (76.7%) | 49 (81.7%) | 49 (81.7%) |
| `ts` | 13 | 10 | 5 (38.5%) | 6 (46.2%) | 6 (46.2%) |
| `go` | 11 | 11 | 4 (36.4%) | 4 (36.4%) | 4 (36.4%) |
| `js` | 11 | 6 | 8 (72.7%) | 8 (72.7%) | 9 (81.8%) |
| `csharp` | 10 | 6 | 6 (60.0%) | 6 (60.0%) | 6 (60.0%) |
| `java` | 8 | 3 | 6 (75.0%) | 7 (87.5%) | 7 (87.5%) |
| `rust` | 4 | 2 | 1 (25.0%) | 1 (25.0%) | 1 (25.0%) |
| `cpp` | 2 | 2 | 0 (0.0%) | 0 (0.0%) | 0 (0.0%) |
| `c` | 1 | 1 | 1 (100.0%) | 1 (100.0%) | 1 (100.0%) |

Under the strict new-test rule, `python` counts are `45/48/48` (`75.0%/80.0%/80.0%`); every other language is unchanged.

## Pilot gate and single interim look

- **Stratified pilot (`N = 12`: `6` MultiLang + `6` Python, `36` sessions):** Passed every gate (`12/12` unforced hook fires on `core10-h124`, `0/24` on controls, `0` hook errors, `0` `/build-check` hijacks, `0` drops, `0` containment hits) and counted as units `1..12` of `N = 120`. A mandatory 5-session hand-check across all 3 arms verified exact `non_test_diff_lines` and caught a post-hoc `tests_added` line-counting parser bug (details under Pre-spend deviations below).
- **Single R113 interim look at `N = 60` (`30` MultiLang + `30` Python, `180` sessions, `0` other looks):** Integrity passed (`58/60` strict hook exposure on `core10-h124`, `0/120` on controls, `0` gaps). Primary `core10-h124 - none` `clean_fix` was `-1.67pp` (`38/60` vs `39/60`, `2` vs `3`, clustered `z = -0.45`, clustered `p = 0.655`, exact `p = 1.00`; `core10-main = 42/60 = 70.0%`; `oemof__tespy-921` fell in Wave 2, so both endpoint definitions are identical at `N = 60`). Neither the O'Brien-Fleming efficacy bound (`p < 0.003`) nor the harm bound (`<= -10pp` and `p < 0.05`) fired, so Wave 2 (`N = 61..120`) ran to completion.

## Pre-spend deviations

All supply-screening fixes and frame amendments were completed and hashed before opening Lease #1 (`$0.00` API spend):

1. **MultiLang repo cap relaxation (`<= 3` to `<= 6/canonical_repo` strictly inside frozen `frame.json`):** Screening all `148/148` MultiLang candidates in frozen `frame.json` yielded `76` raw oracle-clean units (`0` containment hits), which capped at `54` under `<= 3/canonical_repo` across `41` repos. Rather than expanding outside `frame.json` or running unbalanced, an approved pre-spend amendment (`sha256 = 320317a56d48969f2163945d24c879adc3201b7e8efb7004cdd064f70becbcd3`) relaxed only the MultiLang per-repo cap from `3` to `6` in deterministic `draw_seed = 2343114571` order, admitting `6` overflow clean units (`3` from `floci-io/floci` and `3` from `sveltejs/svelte`) plus `4` reserves for a balanced `N = 120` primary manifest (`sha256 = e004da4114d766f8194f2d8b1e8a2069a3d0a5a06dfcf1b10ed056811cab13d6`) and added the mandatory strict `<= 3/repo` `N = 108` sensitivity slice reported above. Both slices produce the identical decision verdict.
2. **Python oracle omitted `WORKDIR` fallback (`lanes/outcome-skills/statemachines/oracle.ts`):** Base pin `404ae24ffa8d` had no `WORKDIR` fallback. During keyless pre-spend screening, `38/38` pre-Feb-2026 SWE-rebench Python images dropped with `E_SM_ORACLE_UNSTABLE` (`stable = 0`) because those Docker images omit `WORKDIR`, leaving `u.work_dir = "/"` while `u.repo_dir = "/testbed"` so `pytest` ran from `/`. Pre-spend screening applied an ungated `pwd === "/"` fallback to `u.repo_dir` (recorded in the initial results commit `bd5964a`, `oracle.ts` `sha256 = 959bbe29c6df6c3bc2efee9cd7b518314b1ee524c0fa9beb8c28919cbcb47536`, archived with `screen-one.ts` `sha256 = 33614f1565a44521254b92c59dcb36a5ea7904807d6c0732a12886d208beb923`), recovering `32/38` cleanly to yield `56` Tier 1 non-`_interface` units and `70` combined Python units (`60` primary including `4` Tier 2 `_interface` units + `10` reserves) under strict `<= 3/repo`. During PR review, the shipped `resolveWorkDir` helper in `lanes/outcome-skills/statemachines/oracle.ts` was tightened to inspect `Config.WorkingDir` via `docker image inspect`, falling back only when `Config.WorkingDir === ""` (preserving explicit `WORKDIR /`) and raising `E_SM_INFRA_GAP` if inspection fails, with unit tests covering all paths. Both versions behave identically on images that omit `WORKDIR`; an image-config audit across all `120` images was not rerun after runner VM teardown. Note that `prepare()` serves `oracle.ts`, `sample.ts`, `hidden.ts`, and `run.ts`, so re-preparing older frozen units built on omitted-`WORKDIR` images would update `work_dir` while images with an explicit `WORKDIR` (including `/`) stay unchanged.
3. **Post-pilot `tests_added` unified-diff scanner fix:** The mandatory 5-session pilot hand-check verified exact `non_test_diff_lines` across all 5 sampled sessions and caught a bug in the post-hoc `tests_added` helper where `parsePatch` lacked a `.hunks` property and returned zero. We replaced it with a direct unified-diff line scanner inside the archived runner scoring script (`score-one.ts`, `sha256 = d6fe2d2a8c430cb4adaab8777328d451615ca72eec6a39cca0f096e2bd028973`, kept outside `src/` for this run), verified exact counts on the 5 hand-checked sessions, recomputed pilot `tests_added` deterministically from saved `diff.patch` files, and ran Wave 1 and Wave 2 with the fixed scorer. No arm, prompt, or grading rule changed.

## Mechanistic notes on discordant units

This section is an exploratory diagnostic, not a preregistered test.

Only `17` of `120` units showed any outcome disagreement across the three arms (`103/120 = 85.8%` tied across all three arms). On the primary `core10-h124 vs none` contrast, `core10-h124` won `2` units (`Azure__azure-mcp-604`, where `core10-h124` avoided the `fix_broke` regression hit by both `core10-main` and `none` using a `34L` patch vs `102L`/`64L`; and `tobymao__sqlglot-6991`) and lost `8` units (`MudBlazor__MudBlazor-12918`, `floci-io__floci-57`, `narwhals-dev__narwhals-3478`, `pandas-dev__pandas-64796`, `recharts__recharts-6068`, `sveltejs__svelte-16619`, `tox-dev__tox-3683`, `vyperlang__vyper-4801`).

Across the whole benchmark, the bundled hook cut mean non-test patch lines by `23%` to `27%` and raised test-file additions (`>= 1` added test line or function; this guardrail counts test additions without verifying that every added test catches the bug) to `98.3%` (`118/120`). On `6` of the `8` losses to `none` and `8` of the `9` losses to `core10-main`, `core10-h124` produced a smaller non-test diff than the winning control and ended in `no_fix`. Because no arm received any single hook instruction alone, attributing the smaller diffs and under-fixing losses to the first instruction ("Minimal diff: fix the root cause with the smallest change in the fewest files") and the higher test-addition rate to the fourth instruction ("Verify: leave a focused regression test") is a mechanistic hypothesis rather than an isolated component test. Any future bug-fix prompt experiment on frontier models should test regression-test verification separately from aggressive diff-minimization pressure.

## Custody and archive

All raw artifacts (session transcripts, diffs, deterministic test logs, all `7` settled U4 ledger records and proxy journals, `manifest-120.json`, `pre-spend-amendment.json`, `interim-n60.json`, and `scorer-hand-check-5.json`) were age-encrypted, uploaded to the private archive bucket, and checksum-verified in memory (`17` encrypted objects, manifest `sha256 = 78e1ceac7f803d1a8f4b0c93f699c226eda72bb3269db3b55eabca6b4857af5b`) before tearing down all runner VMs (`0` VMs remaining).

## Disclosures

gstack is Garry Tan's own project.
