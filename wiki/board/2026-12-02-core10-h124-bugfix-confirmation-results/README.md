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
  - eba738a35c3edc7785e31d7803589eda60060feff78a3931af3ff7ca323ecf64  analysis.json
  - a0145053d59cd91239a4d525f1e3f0902687e449ac8cacb136c2a3bea99f5874  scores.jsonl
  - b62cbea4ddf76aa36ad38e49246fd340bb899e66fa84192d2c9fe3deec85bd39  sessions.jsonl
---

# Results: core10-h124 bug-fix discipline hook on 120 held-out bugs

## Takeaways

- We learned that adding the default-on `bug-discipline-hook` (`core10-h124`, `garrytan/gstack@f1f0a08be9bb9911e3483150b62b8f4f1150cba9`) reduced clean bug-fix rate on Claude Opus 5.5 across 120 held-out MultiLang and Python bugs (`76/120 = 63.3%` vs `81/120 = 67.5%` for bare `core10-main` and `82/120 = 68.3%` for plain `none`). Against `core10-main`, `core10-h124` trailed by `-4.17pp` (95% repo-clustered CI `[-8.94, +0.79]pp`, clustered `p = 0.084`, exact McNemar `p = 0.267`), crossing the preregistered `> 3pp` drop rule on both the primary `N = 120` sample and the strict `<= 3/repo` `N = 108` sensitivity slice (`-3.70pp`). Against `none`, `core10-h124` trailed by `-5.00pp` (`2` wins vs `8` losses; 95% CI `[-9.84, 0.00]pp`, clustered `z = -2.02`, clustered `p = 0.0434`, exact `p = 0.1094`). You should drop `bug-discipline-hook` and keep bare `core10-main` (`skill_routing: off`, zero bug-discipline hooks), which matched plain `none` (`-0.83pp`, 95% CI `[-5.74, +4.13]pp`, exact `p = 1.00`).
- We learned that the hook worked reliably and shifted Opus 5.5 on both of its behavioral targets, which explains the accuracy trade-off. It fired unforced in `118/120` (`98.3%`) sessions (`0/240` on controls, `0` hook errors, `0` `/build-check` hijacks), cut mean non-test source diff size by `23.0%` vs `none` (`28.06L` vs `36.44L`, paired delta `-8.38L`, 95% CI `[-14.48, -3.85]L`, `p = 0.0001`; both-fixed geometric ratio `0.809`, `p = 0.0004`) and `27.4%` vs `core10-main` (`38.64L`), and lifted regression test writing from `92.5%` (`none`) and `93.3%` (`core10-main`) to `98.3%` (`+5.83pp` vs `none`, `7` wins vs `0` losses, exact `p = 0.0156`). Across the `8` bugs where `none` succeeded and `core10-h124` failed, `6` ended in `no_fix` with a strictly smaller source diff than `none` (`8` of `9` losses to `core10-main` showed the same pattern). You should avoid coupling strict "minimal diff" pressure into an always-on bug-fix hook on frontier models when patch completeness is the primary bar.
- We learned that bare `core10-main` (`garrytan/gstack@b304bc8cf54b40916d04e13151721a0253f82105`) imposed no measurable bug-fix penalty on Claude Opus 5.5 across 85 repositories: `81/120` (`67.5%`) vs `82/120` (`68.3%`) for plain `none` (`-0.83pp`, exact `p = 1.00`), identical `5.0%` regression rate (`6/120` each), comparable test writing (`93.3%` vs `92.5%`), and `$0.441` vs `$0.422` per clean fix. You should ship `core10-main` without `bug-discipline-hook`.

Call settled: SHIP core10-main only (drop hook)

## What works

- **Bare `core10-main` held parity with plain `none`.** With 13 Core-10 skills installed and `skill_routing: off`, `core10-main` fixed `81/120` (`67.5%`) held-out bugs against `82/120` (`68.3%`) for plain `none` (`-0.83pp`, 95% CI `[-5.74, +4.13]pp`, clustered `p = 0.739`, exact `p = 1.00`; `48/60` vs `48/60` on Python and `33/60` vs `34/60` on MultiLang). On the strict `<= 3/repo` `N = 108` slice, `core10-main` scored `72/108` (`66.7%`) vs `71/108` (`65.7%`) for `none` (`+0.93pp`, exact `p = 1.00`).
- **`bug-discipline-hook` executed cleanly and moved diff discipline and test writing.** Strict hook exposure (confirmed in both hook log and Claude trace) hit `118/120` (`98.3%`) on `core10-h124` vs `0/120` on `core10-main` and `0/120` on `none`, with `0` hook errors, `0` `/build-check` hijacks, and `0` skill-routing logs. The two skipped sessions (`joke2k__django-environ-592` and `withastro__starlight-3293`) logged clean regex skips (`event=skip kind=typed`).
- **Diff size dropped cleanly without sacrificing test authoring.** Unlike earlier minimal-diff prompts that suppressed test edits, `core10-h124` simultaneously cut mean non-test source diff lines by `23.0%` vs `none` (`28.06L` vs `36.44L`, median `14.0L` vs `18.0L`) and `27.4%` vs `core10-main` (`38.64L`, median `18.0L`) while raising `tests_added` to `118/120` (`98.3%`, up `+5.83pp` over `none`'s `111/120 = 92.5%`, exact `p = 0.0156`, and `+5.00pp` over `core10-main`'s `112/120 = 93.3%`, clustered `p = 0.030`).
- **Execution and custody passed with zero gaps.** All `360/360` paired sessions across `120` units and `85` distinct canonical repositories graded deterministically with `0` ungraded gaps, `0` containment hits, `0` ledger cap stops, `0` per-session allowance stops, and `$0.00` unknown spend across all `7` settled leases.

## What did not work

- **`core10-h124` lost `clean_fix` against both `none` and `core10-main` in both strata.** Overall `core10-h124` solved `76/120` (`63.3%`) vs `81/120` (`67.5%`) for `core10-main` (`-4.17pp`, `4` wins vs `9` losses) and `82/120` (`68.3%`) for `none` (`-5.00pp`, `2` wins vs `8` losses, clustered `p = 0.0434`, exact `p = 0.1094`). The `-5.00pp` drop vs `none` appeared identically in MultiLang (`31/60 = 51.7%` vs `34/60 = 56.7%`) and Python (`45/60 = 75.0%` vs `48/60 = 80.0%`).
- **Regression savings were too small to offset the `clean_fix` drop.** Total regressions (`fix_broke + no_fix_broke`) edged down by only `1` unit: `5/120` (`4.17%`) for `core10-h124` vs `6/120` (`5.00%`) for both `core10-main` and `none` (`-0.83pp`, clustered `p = 0.568`, exact `p = 1.00`).
- **Unit cost per clean fix worsened.** Mean per-session API cost was nearly flat (`$0.288` for `core10-h124`, `$0.297` for `core10-main`, `$0.288` for `none`), so solving `6` fewer bugs raised `$/clean_fix` on `core10-h124` to `$0.455` vs `$0.441` on `core10-main` and `$0.422` on `none` (`+7.9%` above `none`).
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

### 2. Decision table evaluation

| Rule | Condition | Primary `N = 120` | Strict `<= 3/repo` `N = 108` | Status |
|---|---|---|---|---|
| Rule 1: `SHIP core10-h124 to main` | Does not trail `core10-main` by `> 3pp` (and CI not wholly `< 0`), AND either (a) beats `none` (`p < 0.049` or `>= +3pp` with lower CI `> -3pp`) OR (b) parity with `none` (lower CI `>= -5pp`) with smaller diff, fewer regressions, `tests_added` not down `> 5pp`, and `$/clean_fix <= none` | Fails trail bar (`-4.17pp`), fails (a) (`-5.00pp`, `p = 0.0434`), fails (b) (lower CI `-9.84pp < -5pp`, `$0.455 > $0.422`) | Fails trail bar (`-3.70pp`), fails (a) (`-2.78pp`), fails (b) (lower CI `-7.55pp < -5pp`, `$0.429 > $0.419`) | Fails |
| Rule 2: `SHIP core10-main only (drop hook)` | `core10-h124` trails `core10-main` on `clean_fix` by `> 3pp` (or 95% CI wholly `< 0`), OR drops `tests_added` by `> 5pp` without meeting gain bar | Matches: `core10-h124 - core10-main = -4.17pp` (`> 3pp`) | Matches: `core10-h124 - core10-main = -3.70pp` (`> 3pp`) | **Triggered** |
| Rule 3: `HOLD / why-null / cut-candidate` | Neither Rule 1 nor Rule 2 holds | Not reached (mechanistic diagnosis still recorded below) | Not reached | Not reached |

## Primary results (N = 120, 85 canonical repositories)

### Arm summary

| Arm | `clean_fix` (Wilson 95% CI) | `fix_broke` | `no_fix_broke` | Total reg. | `no_fix` | Mean / median non-test diff | `tests_added` | Strict hook exposure | Mean `$/sess` | `$/clean_fix` |
|---|---|---|---|---|---|---|---|---|---|---|
| `core10-h124` | `76/120` (`63.3%`, `[54.4%, 71.4%]`) | `3` | `2` | `5/120` (`4.2%`) | `39` | `28.06L` / `14.0L` | `118/120` (`98.3%`) | `118/120` (`98.3%`) | `$0.288` | `$0.455` |
| `core10-main` | `81/120` (`67.5%`, `[58.7%, 75.2%]`) | `4` | `2` | `6/120` (`5.0%`) | `33` | `38.64L` / `18.0L` | `112/120` (`93.3%`) | `0/120` (`0.0%`) | `$0.297` | `$0.441` |
| `none` | `82/120` (`68.3%`, `[59.6%, 76.0%]`) | `3` | `3` | `6/120` (`5.0%`) | `32` | `36.44L` / `18.0L` | `111/120` (`92.5%`) | `0/120` (`0.0%`) | `$0.288` | `$0.422` |

### Paired contrasts (repo-clustered bootstrap `B = 10,000`, `bootstrap_seed = 1464357388`)

| Metric | Contrast | Delta | Discordant (`b_only / a_only`) | Clustered 95% CI | Clustered `p` (or sign-flip `p`) | Exact McNemar `p` |
|---|---|---|---|---|---|---|
| `clean_fix` (primary) | `core10-h124 - none` | `-5.00pp` | `2 / 8` | `[-9.84, 0.00]pp` | `0.0434` (`z = -2.02`) | `0.1094` |
| `clean_fix` (descriptive) | `core10-h124 - core10-main` | `-4.17pp` | `4 / 9` | `[-8.94, +0.79]pp` | `0.0838` (`z = -1.73`) | `0.2668` |
| `clean_fix` (descriptive) | `core10-main - none` | `-0.83pp` | `4 / 5` | `[-5.74, +4.13]pp` | `0.7394` (`z = -0.33`) | `1.0000` |
| Total regression | `core10-h124 - none` | `-0.83pp` | `1 / 2` | `[-3.91, +1.72]pp` | `0.5682` | `1.0000` |
| Total regression | `core10-h124 - core10-main` | `-0.83pp` | `1 / 2` | `[-3.85, +1.74]pp` | `0.5682` | `1.0000` |
| `tests_added` | `core10-h124 - none` | `+5.83pp` | `7 / 0` | `[+1.80, +10.74]pp` | `0.0087` (`z = +2.63`) | `0.0156` |
| `tests_added` | `core10-h124 - core10-main` | `+5.00pp` | `7 / 1` | `[+0.83, +9.70]pp` | `0.0296` (`z = +2.18`) | `0.0703` |
| Non-test diff lines | `core10-h124 - none` | `-8.38L` | `n = 120` | `[-14.48, -3.85]L` | `0.0001` (sign-flip) | n/a |
| Non-test diff lines | `core10-h124 - core10-main` | `-10.58L` | `n = 120` | `[-18.13, -4.62]L` | `0.0001` (sign-flip) | n/a |
| Both-fixed diff ratio | `core10-h124 / none` | `0.809x` | `n = 74` (`53` repos) | `[0.727, 0.906]` | `0.0004` (bootstrap) | n/a |
| Both-fixed diff ratio | `core10-h124 / core10-main` | `0.824x` | `n = 72` (`52` repos) | `[0.708, 0.940]` | `0.0022` (bootstrap) | n/a |
| Cost per session | `core10-h124 - none` | `-$0.000` | `n = 120` | `[-$0.028, +$0.025]` | `0.9992` (sign-flip) | n/a |

## Prespecified strict `<= 3/repo` sensitivity slice (N = 108)

Under the pre-spend amendment, the strict `<= 3/canonical_repo` balanced sensitivity slice (`54` MultiLang + `54` Python across `81` canonical repos, dropping the `6` MultiLang cap `4..6` units and the last `6` order-ranked Python units) confirms the exact same decision verdict and behavioral pattern:

| Arm | `clean_fix` | Total reg. | Mean non-test diff | `tests_added` | `$/clean_fix` |
|---|---|---|---|---|---|
| `core10-h124` | `68/108` (`63.0%`) | `4/108` (`3.7%`) | `28.26L` | `106/108` (`98.1%`) | `$0.429` |
| `core10-main` | `72/108` (`66.7%`) | `5/108` (`4.6%`) | `38.84L` | `100/108` (`92.6%`) | `$0.421` |
| `none` | `71/108` (`65.7%`) | `5/108` (`4.6%`) | `36.94L` | `99/108` (`91.7%`) | `$0.419` |

- `core10-h124 - core10-main` on `clean_fix`: `-3.70pp` (`3` vs `7`, 95% CI `[-8.85, +0.99]pp`, clustered `p = 0.151`, exact `p = 0.344`) -> still exceeds `> 3pp`, triggering Rule 2 identically.
- `core10-h124 - none` on `clean_fix`: `-2.78pp` (`2` vs `5`, 95% CI `[-7.55, +1.90]pp`, clustered `p = 0.251`, exact `p = 0.453`).
- `core10-main - none` on `clean_fix`: `+0.93pp` (`4` vs `3`, 95% CI `[-3.77, +5.71]pp`, clustered `p = 0.707`, exact `p = 1.000`).
- Non-test diff lines (`core10-h124 - none`): `-8.69L` (`[-15.33, -3.79]L`, `p = 0.0001`); `tests_added`: `+6.48pp` (`7` vs `0`, exact `p = 0.0156`).

## Prespecified descriptive strata

### MultiLang (`n = 60`, `41` repos) vs Python (`n = 60`, `44` repos)

| Stratum | `core10-h124` | `core10-main` | `none` | `h124 - none` (95% CI) | `h124 - main` (95% CI) | `main - none` (95% CI) |
|---|---|---|---|---|---|---|
| MultiLang (`n = 60`) | `31/60` (`51.7%`) | `33/60` (`55.0%`) | `34/60` (`56.7%`) | `-5.00pp` (`[-10.77, +2.04]pp`, `p = 0.126`) | `-3.33pp` (`[-10.91, +4.92]pp`, `p = 0.402`) | `-1.67pp` (`[-8.62, +6.00]pp`, `p = 0.652`) |
| Python (`n = 60`) | `45/60` (`75.0%`) | `48/60` (`80.0%`) | `48/60` (`80.0%`) | `-5.00pp` (`[-12.90, +1.67]pp`, `p = 0.183`) | `-5.00pp` (`[-11.11, 0.00]pp`, `p = 0.074`) | `0.00pp` (`[-6.90, +6.35]pp`, `p = 1.000`) |

Within Python, the `56` Tier 1 non-`_interface` units scored `41/56` (`core10-h124`), `44/56` (`core10-main`), and `44/56` (`none`), while the `4` Tier 2 `_interface` fallback units scored `4/4` across all three arms.

### Per-language `clean_fix` breakdown

| Language | Units | Repos | `core10-h124` | `core10-main` | `none` |
|---|---|---|---|---|---|
| `python` | 60 | 44 | 45 (75.0%) | 48 (80.0%) | 48 (80.0%) |
| `ts` | 13 | 10 | 5 (38.5%) | 6 (46.2%) | 6 (46.2%) |
| `go` | 11 | 11 | 4 (36.4%) | 4 (36.4%) | 4 (36.4%) |
| `js` | 11 | 6 | 8 (72.7%) | 8 (72.7%) | 9 (81.8%) |
| `csharp` | 10 | 6 | 6 (60.0%) | 6 (60.0%) | 6 (60.0%) |
| `java` | 8 | 3 | 6 (75.0%) | 7 (87.5%) | 7 (87.5%) |
| `rust` | 4 | 2 | 1 (25.0%) | 1 (25.0%) | 1 (25.0%) |
| `cpp` | 2 | 2 | 0 (0.0%) | 0 (0.0%) | 0 (0.0%) |
| `c` | 1 | 1 | 1 (100.0%) | 1 (100.0%) | 1 (100.0%) |

## Pilot gate and single interim look

- **Stratified pilot (`N = 12`: `6` MultiLang + `6` Python, `36` sessions):** Passed every gate (`12/12` unforced hook fires on `core10-h124`, `0/24` on controls, `0` hook errors, `0` `/build-check` hijacks, `0` drops, `0` containment hits) and counted as units `1..12` of `N = 120`. A mandatory 5-session hand-check across all 3 arms verified exact `non_test_diff_lines` and caught a post-hoc `tests_added` line-counting parser bug (details under Pre-spend deviations below).
- **Single R113 interim look at `N = 60` (`30` MultiLang + `30` Python, `180` sessions, `0` other looks):** Integrity passed (`58/60` strict hook exposure on `core10-h124`, `0/120` on controls, `0` gaps). Primary `core10-h124 - none` `clean_fix` was `-1.67pp` (`38/60` vs `39/60`, `2` vs `3`, clustered `z = -0.45`, clustered `p = 0.655`, exact `p = 1.00`; `core10-main = 42/60 = 70.0%`). Neither the O'Brien-Fleming efficacy bound (`p < 0.003`) nor the harm bound (`<= -10pp` and `p < 0.05`) fired, so Wave 2 (`N = 61..120`) ran to completion.

## Pre-spend deviations

All supply-screening fixes and frame amendments were completed and hashed before opening Lease #1 (`$0.00` API spend):

1. **MultiLang repo cap relaxation (`<= 3` to `<= 6/canonical_repo` strictly inside frozen `frame.json`):** Screening all `148/148` MultiLang candidates in frozen `frame.json` yielded `76` raw oracle-clean units (`0` containment hits), which capped at `54` under `<= 3/canonical_repo` across `41` repos. Rather than expanding outside `frame.json` or running unbalanced, an approved pre-spend amendment (`sha256 = 320317a56d48969f2163945d24c879adc3201b7e8efb7004cdd064f70becbcd3`) relaxed only the MultiLang per-repo cap from `3` to `6` in deterministic `draw_seed = 2343114571` order, admitting `6` overflow clean units (`3` from `floci-io/floci` and `3` from `sveltejs/svelte`) plus `4` reserves for a balanced `N = 120` primary manifest (`sha256 = e004da4114d766f8194f2d8b1e8a2069a3d0a5a06dfcf1b10ed056811cab13d6`) and added the mandatory strict `<= 3/repo` `N = 108` sensitivity slice reported above. Both slices produce the identical decision verdict.
2. **Python oracle `WORKDIR /` fallback (`lanes/outcome-skills/statemachines/oracle.ts`):** During keyless screening, `38/38` pre-Feb-2026 SWE-rebench Python images dropped with `E_SM_ORACLE_UNSTABLE` (`stable = 0`) because those Docker images omit `WORKDIR`, leaving `u.work_dir = "/"` while `u.repo_dir = "/testbed"` so `pytest` ran from `/`. Adding the one-line `resolveWorkDir` fallback to `u.repo_dir` (shipped with a two-way unit test in this pull request) recovered `32/38` cleanly, yielding `56` Tier 1 non-`_interface` units and `70` combined Python units (`60` primary including `4` Tier 2 `_interface` units + `10` reserves) under strict `<= 3/repo`.
3. **Post-pilot `tests_added` unified-diff scanner fix:** The mandatory 5-session pilot hand-check verified exact `non_test_diff_lines` across all 5 sampled sessions and caught a bug in the post-hoc `tests_added` helper where `parsePatch` lacked a `.hunks` property and returned zero. We replaced it with a direct unified-diff line scanner, verified exact counts on the 5 hand-checked sessions, recomputed pilot `tests_added` deterministically from saved `diff.patch` files, and ran Wave 1 and Wave 2 with the fixed scorer. No arm, prompt, or grading rule changed.

## Mechanistic notes on discordant units

This section is an exploratory diagnostic, not a preregistered test.

Only `17` of `120` units showed any outcome disagreement across the three arms (`103/120 = 85.8%` tied across all three arms). On the primary `core10-h124 vs none` contrast, `core10-h124` won `2` units (`Azure__azure-mcp-604`, where `core10-h124` avoided the `fix_broke` regression hit by both `core10-main` and `none` using a `34L` patch vs `102L`/`64L`; and `tobymao__sqlglot-6991`) and lost `8` units (`MudBlazor__MudBlazor-12918`, `floci-io__floci-57`, `narwhals-dev__narwhals-3478`, `pandas-dev__pandas-64796`, `recharts__recharts-6068`, `sveltejs__svelte-16619`, `tox-dev__tox-3683`, `vyperlang__vyper-4801`).

The hook's first instruction ("Minimal diff: fix the root cause with the smallest change in the fewest files") drove a `23%` to `27%` drop in non-test patch lines across the whole benchmark. On `6` of the `8` losses to `none` and `8` of the `9` losses to `core10-main`, `core10-h124` produced a smaller non-test diff than the winning control and ended in `no_fix`. The hook's fourth instruction ("Verify: leave a focused regression test") worked cleanly in isolation, raising test writing to `98.3%` (`118/120`). Any future bug-fix prompt experiment on frontier models should decouple regression-test verification from aggressive diff-minimization pressure.

## Custody and archive

All raw artifacts (session transcripts, diffs, deterministic test logs, all `7` settled U4 ledger records and proxy journals, `manifest-120.json`, `pre-spend-amendment.json`, `interim-n60.json`, and `scorer-hand-check-5.json`) were age-encrypted, uploaded to the private archive bucket, and checksum-verified in memory (`17` encrypted objects, manifest `sha256 = 78e1ceac7f803d1a8f4b0c93f699c226eda72bb3269db3b55eabca6b4857af5b`) before tearing down all runner VMs (`0` VMs remaining).

## Disclosures

gstack is Garry Tan's own project.
