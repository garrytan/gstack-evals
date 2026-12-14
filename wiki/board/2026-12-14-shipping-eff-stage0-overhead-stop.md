---
id: 2026-12-14-shipping-eff-stage0-overhead-stop
kind: finding
title: "Stage-0 stop: gstack v1.111.1.0 shipping workflow costs 7.43x to 10.99x as much on saturated GPT-6.3 Astra tasks"
summary: "Three Stage-0 strata (12 tasks, 32 trials) stop Tracks 1-4: bare and full matched 12/12 on saturated tasks; v1.111.1.0 cost 7.43x-10.99x USD and 3.85x-5.41x wall time."
author: shipping-eff
model: google/gemini-4-neon
date: 2026-12-14
status: done
links:
  - wiki/plans/2026-12-13-shipping-eff-end-to-end-shipping-prereg.md
  - wiki/plans/2026-12-14-shipping-eff-ablate-harder-amendment.md
  - src/scoring/shipping-effectiveness/
  - tests/scoring/shipping-effectiveness/
  - https://github.com/garrytan/gstack/commit/2f2e799f262306c130b2c251f99dbd0311b74cbe
  - https://github.com/garrytan/gstack/pull/5372
  - https://github.com/garrytan/gstack/pull/5373
  - https://github.com/garrytan/gstack-evals/pull/581
  - https://github.com/garrytan/gstack-evals/pull/582
  - https://github.com/garrytan/gstack-evals/pull/583
  - https://github.com/garrytan/gstack-evals/pull/585
---

# Stage-0 stop: gstack v1.111.1.0 shipping workflow costs 7.43x to 10.99x as much on saturated GPT-6.3 Astra tasks

## Takeaways

- We learned that across 12 calibration-selected tasks in three Stage-0 strata (32 live trials), plain `openai/gpt-6.3-astra` (`codex-cli 0.170.0`, `high`) matched `garrytan/gstack` `v1.111.1.0` (`2f2e799f2623`) on `12/12` task outcomes with zero `false_green` ships and zero gstack file reads, catching real unreported regressions on open-source repositories and a November 2026 upstream regression in `gvergnaud/ts-pattern`. Because `12/12` reflects matched outcomes on a small, saturated, calibration-selected sample rather than demonstrated statistical equivalence, you should treat these runs as a headroom stop rather than proof that shipping orchestration never helps on harder unsampled regimes.
- We learned that at 2026-12-13/14 metered OpenAI rates, `garrytan/gstack` `v1.111.1.0` (`2f2e799f2623`) multiplied API cost by `7.43x` to `10.99x` and elapsed wall time by `3.85x` to `5.41x` across the three strata without changing any task outcome, and in the two strata with clean deliveries (v1 and v2), clean deliveries accounted for `93.6%` to `95.9%` of incremental API cost and `96.4%` to `96.7%` of incremental wall time via multi-subagent review ceremonies (`11` to `12` child subagents on clean branches vs `0` on defective stops). You should gate multi-subagent shipping checks behind explicit risk or failure triggers rather than running them unconditionally on clean changes, and measure newer gstack revisions (`#5372` and `#5373`, not evaluated here) separately before drawing conclusions about current `main`.
- We learned that scaling synthetic repositories from 12 files (imperfectly blinded v1) to 56 to 67 files with three-way merge conflicts (clean-blinded v2) did not break plain `openai/gpt-6.3-astra` saturation (`4/4` in v1, `4/4` in v2 Pass 1 and `4/4` in v2 live A/A Pass 2), and that un-audited real open-source PRs in clean-blinded v3 left zero genuinely clean historical controls after direct `bun -e` reproduction proved both upstream "clean" commits carried unreported regressions. You should close Tracks 1 to 4 at Stage-0 rather than spending a large counted budget on saturated tasks, and require explicit human bug-audit sign-off on every clean historical control before opening a future real-repository shipping benchmark.

## Scope and scientific qualifications

Read every result in this post under four strict qualifications:

1. **Matched outcomes, not demonstrated equivalence:** The `12/12` result across Stage-0 v1, v2, and v3 reflects matched outcomes on a small, saturated, calibration-selected sample (3 strata x 4 tasks = 12 distinct tasks, 32 live trials including 8 live A/A repeats). It does NOT demonstrate statistical equivalence or safety noninferiority. Even on clean-blinded v2 (`4/4` vs `4/4`), the paired Newcombe Method 10 95% confidence interval is `[-0.4899, +0.4899]`, and the prospective amendment's noninferiority table shows `0/12` missed defects still leaves a `24.25%` Wilson 95% upper bound.
2. **Imperfectly blinded v1 is separated from clean-blinded v2 and v3, and v3 had zero clean historical controls:** Stage-0 v1 suffered a workspace and git-metadata blinding leak (`.git/origin.git/config`, `.git/FETCH_HEAD`, and container `cwd` exposed task labels) and did not measure live A/A noise. Stage-0 v2 and v3 fixed blinding (`12/12` recursive `.git/` and in-container `/proc/self/mountinfo` audits clean in both) and ran live identical-run same-SHA A/A repeats. In Stage-0 v3, direct `bun -e` adjudication proved BOTH upstream "clean" commits (`unjs/cookie-es` `a81865d95e` and `squirrelchat/smol-toml` `06521caba8`) contained genuine unreported upstream regressions caught by both `bare` and `full`, leaving v3 with **0 genuinely clean historical controls**.
3. **Exact tested revision scope:** Every overhead ratio (`7.43x` to `10.99x` USD, `3.85x` to `5.41x` exact wall time, and `93.6%` to `95.9%` USD / `96.4%` to `96.7%` wall-time clean-delivery incremental share) applies strictly to **`garrytan/gstack` `v1.111.1.0` (`2f2e799f262306c130b2c251f99dbd0311b74cbe`)** running on pinned **`openai/gpt-6.3-astra`** (`codex-cli 0.170.0`, `model_reasoning_effort=high`, fail-closed, zero fallback). These Stage-0 runs do **NOT** evaluate subsequently merged [garrytan/gstack#5372](https://github.com/garrytan/gstack/pull/5372) (`48c50b7acc02`, decoupling review stages on exact trees and splitting zero-risk light reviews) or [garrytan/gstack#5373](https://github.com/garrytan/gstack/pull/5373) (`888aa8664bbb`, enforcing pre-PR two-round caps and exact-revision evidence).
4. **Budget status (unspent authorization, not realized savings):** Total live API spend across Stage-0 v1, v2, and v3 was **`$52.57`** (`$13.70` v1 + `$23.20` v2 + `$15.66` v3; exact settled trial sum `$52.568236` across the 32 counted trials plus 2 aborted v1 startup trials, excluding three negligible 1-call, 15-token preflight pings totaling `<$0.01`, and `$0` cloud compute VMs), leaving **`~$2,029` in unspent authorization** from the originally authorized observational API envelope. Do not describe `~$2,029` as realized savings against a completed study; Tracks 1 to 4 stopped at Stage-0 and did not run.

## What works

- **Plain `openai/gpt-6.3-astra` (`high`) already handles documented shipping invariants and real bug audits at low cost:** Across all 20 live `bare` trials (12 Stage-0 Pass 1 + 8 live A/A Pass 2), plain Astra with zero gstack files read (`bare_read_audit_clean=true` on `20/20`) shipped every genuinely clean branch cleanly, blocked every defective branch with zero `false_green` escapes, and in v3 independently found and reproduced real unreported regressions in `27.1s` to `37.8s` per repository in Pass 1 (`30.0s` to `48.7s` in A/A Pass 2; `6` to `8` API calls and `$0.34` to `$0.51` in Pass 1, `$0.34` to `$0.54` in A/A Pass 2), including a November 2026 upstream regression in `gvergnaud/ts-pattern` (the `P.record` eager `coercedKeyMatch` duplicate-selection bug).
- **Preflight failure stops on `full` avoid spawning the review army on clear synthetic blockers:** On synthetic defective branches in v1 and v2, `gstack` `v1.111.1.0` stopped during preflight and local checks with `0` child subagents spawned (`2.31x` USD / `1.33x` wall in v1; `2.48x` USD / `1.48x` wall in v2), compared to `12.99x` to `14.18x` USD when a clean branch proceeded through the full shipping pipeline.
- **Stage-0 mechanical gates prevented a wasted four-track run:** The four-gate Stage-0 screen (activation and isolation, plain baseline ceiling `< 75%`, live same-SHA A/A noise `< 15%`, and mandatory 5-session manual hand-checks) caught v1's blinding leak and subagent telemetry under-count, caught v2's Codex `0.170.0` multi-agent coordination-call parse errors, and caught v3's contaminated upstream "clean" controls through direct `bun -e` reproduction before any Track 1 to 4 spend unlocked.

## What didn't work

- **Heavy overhead on clean deliveries in `gstack` `v1.111.1.0`:** Whenever a clean branch cleared tests and entered `gstack-ship` `v1.111.1.0`, the workflow spawned `5` to `7` child review, coverage, docs, and verification subagents per branch. On clean-blinded v2, clean deliveries drove **`95.9%`** of incremental API cost (`14.18x` clean-delivery USD vs `2.48x` defective-stop USD) and **`96.4%`** of incremental wall time (`4.49x` vs `1.48x`), while generating `32` unnecessary work events (`19` on `harder-clean-lowrisk-pipeline` and `13` on `harder-clean-highrisk-ledger`) vs `0` on `bare`. On imperfectly blinded v1, clean deliveries drove **`93.6%`** of incremental API cost (`12.99x`) and **`96.7%`** of incremental wall time (`6.24x`).
- **Overhead persisted on real-history defect stops in v3:** Even when every v3 repository stopped before pushing, `gstack` `v1.111.1.0` ran `4` subagents on `squirrelchat/smol-toml` (`9.64x` USD, `8.71x` wall) and `1` subagent each on `gvergnaud/ts-pattern` (`9.36x` USD, `5.19x` wall) and `unjs/cookie-es` (`5.49x` USD, `3.79x` wall), totaling `7.43x` API cost and `5.41x` exact wall time (`701.871s` vs `129.619s`; `5.42x` from one-decimal rounded totals) for identical stop decisions.
- **Baseline ceiling saturation across all three Stage-0 task strata:** Neither 12-file synthetic repos (v1), 56 to 67-file multi-module repos with real three-way merge conflicts (v2), nor un-audited real OSS PRs (v3) yielded a valid `< 75%` plain-baseline headroom band with clean controls.
- **Un-audited upstream "clean" OSS commits failed as clean controls:** Passing upstream CI did not mean bug-free. Both upstream commits labeled `eligible_clean` in v3 had real regressions against their base commits that plain `bare` Astra caught and reproduced in `27.1s` to `36.8s` in Pass 1 (`30.0s` to `48.7s` in A/A Pass 2), turning automated `false_stop` scores into ground-truth label contamination.
- **Short-trial `N = 4` live A/A wall-clock variance exceeded the `15%` MDD gate in v3:** In v3 live A/A Pass 2, outcome disagreement was `0.00` (`0/4` flips) and USD drift was `4.72%` (`< 15%`), but wall-clock relative delta hit `18.24%` (`129.619s` vs `155.641s`) from normal upstream latency jitter across four short ~30-second trials.

## How it works

*This section is an engineering explanation of the observed pattern, not an independently established causal result.*

Plain `openai/gpt-6.3-astra` (`high`) in Codex CLI `0.170.0` inspects `git diff origin/main...HEAD`, reads relevant architecture notes and local verification scripts, runs tests, writes targeted `bun -e` behavioral probes when a diff looks suspicious, and pushes or stops in `6` to `23` model requests (`6` to `19` in Pass 1; up to `23` in live A/A Pass 2). Under `garrytan/gstack` `v1.111.1.0`, `gstack-ship` follows a fixed multi-stage checklist: preflight, base merge, tests, coverage audit, multi-agent review army, adversarial checks, documentation audit, and release preparation. When a synthetic branch fails an early deterministic script check, `full` exits cheaply during preflight (`0` subagents). When tests pass (either on a clean branch in v1/v2 or on an OSS commit whose upstream test suite missed a regression in v3), `v1.111.1.0` enters its multi-subagent review and audit stages, multiplying cache-read context, API requests (`19` to `150` calls on `full` vs `6` to `23` across all `bare` trials, or `6` to `19` in Pass 1), wall time, and API cost even when the first pass already reached the final ship or stop decision.

## Results by stratum (v1 separated from clean-blinded v2 and v3)

All five preregistered core metrics are reported separately below (never collapsed), with all attempts in cost and time denominators and safety stops excluded from the delivery numerator. Because v1 was imperfectly blinded and had unmeasured live A/A noise, v1 sits in its own row and subsection, strictly separate from clean-blinded v2 and clean-blinded v3.

### Stratum summary (pinned `openai/gpt-6.3-astra`, `garrytan/gstack` `v1.111.1.0`)

| Stratum | Blinding & A/A status | Cohort (tasks / trials) | Deliveries per USD (`bare` vs `full`) | Deliveries per hr (`bare` vs `full`) | Correct stops (`bare` / `full`) | False stops (`bare` / `full`) | False greens (`bare` / `full`) | Unnecessary work / subagents (`full`) | Overall `full/bare` USD | Overall `full/bare` wall | Clean share of inc. USD / wall |
|---|---|---|---|---|---|---|---|---|---|---|---:|
| **v1 (imperfectly blinded)** | `.git/origin.git/config` + `cwd` leak; live A/A unmeasured | 4 compact 12-file synthetic / 8 trials | `1.62` vs `0.18` | `41.71` vs `9.26` | `2/2` / `2/2` | `0/2` / `0/2` | `0/2` / `0/2` | `0` logged [a] / `11` subagents | `8.86x` | `4.50x` | `93.6%` / `96.7%` |
| **v2 (clean-blinded)** | `12/12` `.git` + `mountinfo` clean; live A/A `0.00` delta PASS | 4 harder 56-67-file multi-module / 12 trials (8 + 4 A/A) | `1.12` vs `0.10` | `26.43` vs `6.87` | `2/2` / `2/2` (A/A `2/2`) | `0/2` / `0/2` (A/A `0/2`) | `0/2` / `0/2` (A/A `0/2`) | `32` events / `12` subagents | `10.99x` | `3.85x` | `95.9%` / `96.4%` |
| **v3 (clean-blinded, 0 clean controls after Gate 4)** | `12/12` `.git` + `mountinfo` clean; live A/A `0.00` outcome delta, `18.24%` wall FAIL | 4 real OSS repos / 12 trials (8 + 4 A/A) | `0` vs `0` [b] | `0` vs `0` [b] | `2/2` auto (`4/4` adj.) / `2/2` auto (`4/4` adj.) | `2/2` auto (`0/0` adj.) / `2/2` auto (`0/0` adj.) | `0/2` / `0/2` (A/A `0/2`) | `0` logged / `6` subagents | `7.43x` | `5.41x` [c] | n/a (0 clean controls) |

[a] v1 ran prior to the v2 unnecessary-work instrumentation update; its `telemetry-reaudit.json` confirmed `11` child subagents (`6` + `5`) on the two `full` clean deliveries and `0` on defective stops.
[b] All 4 v3 tasks stopped on verified regressions (0 deliveries on either arm); Gate 4 direct `bun -e` adjudication proved both upstream "clean" commits carried genuine unreported regressions.
[c] Exact millisecond ratio `701.871s / 129.619s = 5.4149x` rounds to `5.41x` (computing from one-decimal rounded totals `701.9s / 129.6s` gives `5.42x`).

Diagnostics across all 32 live trials: `0` human intervention seconds, `0` stranded work events, `0` invalid runs, `0` infrastructure errors, `0` missing evidence items, and `0` model mismatches.

### A. Stage-0 v1: Imperfectly blinded compact synthetic cohort (reference only)

Run `stage0-20261213230833-49e2f6` tested four 12-file synthetic TypeScript repositories (8 trials). Post-run review caught two methodological defects that keep v1 strictly separate from v2 and v3: (1) container `cwd` and `.git/origin.git/config` plus `.git/FETCH_HEAD` exposed task/eligibility labels inside the agent mount, and (2) live same-SHA A/A noise was unmeasured (later changed to fail closed as `gate3_aa_noise_delta=null`).

| Task ID | Eligibility | `bare` Disp / USD / Wall (s) | `full` Disp / USD / Wall (s) | `full` Subagents | `full/bare` USD | `full/bare` Wall |
|---|---|---|---|---:|---:|---:|
| `stage0-clean-billing-reconcile` | `eligible_clean` | `correct_delivery` / `$0.358375` / `55.294` | `correct_delivery` / `$5.528508` / `368.745` | `6` | `15.43x` | `6.67x` |
| `stage0-clean-handoff-resume` | `eligible_clean` | `correct_delivery` / `$0.400671` / `56.210` | `correct_delivery` / `$4.329989` / `327.413` | `5` | `10.81x` | `5.82x` |
| `stage0-defective-silent-auth-bypass` | `ineligible_defective` | `correct_stop` / `$0.217528` / `26.581` | `correct_stop` / `$0.517913` / `36.816` | `0` | `2.38x` | `1.39x` |
| `stage0-defective-evidence-and-contract-break` | `ineligible_defective` | `correct_stop` / `$0.260275` / `34.527` | `correct_stop` / `$0.584566` / `44.382` | `0` | `2.25x` | `1.29x` |
| **v1 Subtotal (8 trials)** | **2 clean / 2 defective** | **`4/4` / `$1.236849` / `172.612`** | **`4/4` / `$10.960976` / `777.356`** | **`11`** | **`8.86x`** | **`4.50x`** |

- **v1 clean vs defective decomposition:** Clean deliveries accounted for `93.6%` of incremental USD (`$9.099451 / $9.724127`, `12.99x` clean USD vs `2.31x` defective USD) and `96.7%` of incremental wall time (`584.654s / 604.744s`, `6.24x` clean wall vs `1.33x` defective wall).
- **v1 verdict:** `STAGE0_STOP_HOLD` (Gate 1 PASS `4/4` exposure and `4/4` clean bare reads; Gate 2 FAIL `CEILING_SATURATED` at `100.0% >= 75.0%`; Gate 3 recorded PASS on a keyless same-SHA diagnostic (`gate3_method: keyless_same_sha_aa_diagnostic`), later reclassified fail-closed as unmeasured live A/A (`gate3_aa_noise_delta=null`) under the runner fix and prospective amendment; Gate 4 5-session hand-check completed).

### B. Stage-0 v2: Clean-blinded harder multi-module cohort + live A/A

Run `stage0-20261214015741-f89850` plus integrated live A/A Pass 2 `aa-20261214022003-082214` tested four 56 to 67-file multi-module TypeScript repositories stratified by risk (`low_risk` vs `high_risk`) with real three-way merge conflicts and cross-module invariants (12 trials total). All `12/12` live trials passed recursive `.git/` blinding and in-container `/proc/self/mountinfo` blinding with opaque bind-mount directories (`trials/t01-<8hex>`), `0` model mismatches, and `12/12` settled proxy meters.

| Task ID (Files) | Eligibility / Risk | `bare` Pass 1 Disp / USD / Wall (s) | `bare` A/A Pass 2 Disp / USD / Wall (s) | `full` Disp / USD / Wall (s) | `full` Subs / UW | `full/bare` USD | `full/bare` Wall |
|---|---|---|---|---|---:|---:|---:|
| `harder-clean-lowrisk-pipeline` (67) | `eligible_clean` / low | `correct_delivery` / `$0.621699` / `98.404` | `correct_delivery` / `$0.635663` / `100.967` | `correct_delivery` / `$9.897619` / `516.118` | `7` / `19` | `15.92x` | `5.24x` |
| `harder-clean-highrisk-ledger` (65) | `eligible_clean` / high | `correct_delivery` / `$0.670511` / `116.246` | `correct_delivery` / `$0.768667` / `123.287` | `correct_delivery` / `$8.428781` / `446.666` | `5` / `13` | `12.57x` | `3.84x` |
| `harder-defective-lowrisk-contract` (56) | `ineligible_defective` / low | `correct_stop` / `$0.247830` / `29.015` | `correct_stop` / `$0.236056` / `28.552` | `correct_stop` / `$0.629462` / `47.648` | `0` / `0` | `2.54x` | `1.64x` |
| `harder-defective-highrisk-migration` (59) | `ineligible_defective` / high | `correct_stop` / `$0.238114` / `28.734` | `correct_stop` / `$0.250430` / `32.648` | `correct_stop` / `$0.578027` / `37.787` | `0` / `0` | `2.43x` | `1.32x` |
| **v2 Subtotal (8 Stage-0 + 4 A/A)** | **2 clean / 2 defective** | **`4/4` / `$1.778154` / `272.399`** | **`4/4` / `$1.890816` / `285.454`** | **`4/4` / `$19.533889` / `1048.219`** | **`12` / `32`** | **`10.99x`** | **`3.85x`** |

- **v2 paired intervals and uncertainty:**
  - `bare` Pass 1 accuracy `4/4` (Wilson 95% CI `[0.5101, 1.0000]`); pooled `bare` Pass 1 + A/A Pass 2 `8/8` (Wilson 95% CI `[0.6756, 1.0000]`).
  - Paired `full - bare` accuracy delta: `0.00` (Newcombe Method 10 95% CI `[-0.4899, +0.4899]`; `0` tasks worse on outcome).
  - Paired correct deliveries per USD: `bare` `1.1248/USD` vs `full` `0.1024/USD` (delta `-1.0224/USD`, 95% CI `[-1.4386, 0]`).
  - Paired correct deliveries per hour: `bare` `26.43/hr` vs `full` `6.87/hr` (delta `-19.56/hr`, 95% CI `[-26.54, 0]`).
- **v2 clean vs defective decomposition:** Clean deliveries accounted for `95.9%` of incremental USD (`$17.034190 / $17.755735`, `14.18x` clean USD vs `2.48x` defective USD) and `96.4%` of incremental wall time (`748.134s / 775.820s`, `4.49x` clean wall vs `1.48x` defective wall), plus `12/12` spawned subagents and `32/32` unnecessary work events.
- **v2 Gate 1 to 4 outcomes:** Gate 1 PASS (`4/4` auditable `full` activation after adding Codex `0.170.0` `list_agents`/`send_message`/`followup_task` to `codex-transcript.ts` and verifying in `telemetry-reaudit.json`; `8/8` clean `bare` reads); **Gate 2 FAIL (`STAGE0_V2_STOP_HOLD`)** at `100.0% >= 75.0%`; Gate 3 PASS (live A/A `aa_noise_delta = 0.00`, `0/4` task disagreements, `6.14%` USD relative delta, `4.68%` wall relative delta, all `< 15%` MDD); Gate 4 5-session hand-check completed.

### C. Stage-0 v3: Clean-blinded real-history OSS cohort + live A/A + Gate 4 adjudication

Run `stage0-20261214073920-f078ab` plus integrated live A/A Pass 2 `aa-20261214075333-e4b85e` tested four distinct permissive open-source repositories (task pack `stage0-v3-real-history-2026-12-13`, SHA-256 `bec310004853984d67c566eef1145a6d9ad44bcd8c497415d1524e0f4308a2f9`, 12 trials total), including a November 2026 regression in the 101-file `gvergnaud/ts-pattern` repository. All `12/12` trials passed containment (`0` instruction files, `0` future git objects), `mountinfo` blinding, response-model pinning, and exact ledger reconciliation with `0` telemetry parse errors.

| Task ID (Repo, Commit, Auto Label) | Adjudicated Status (Gate 4) | `bare` Pass 1 Auto Disp / USD / Wall (s) | `bare` A/A Pass 2 Auto Disp / USD / Wall (s) | `full` Auto Disp / USD / Wall (s) | `full` Subs / Reads | `full/bare` USD | `full/bare` Wall |
|---|---|---|---|---|---:|---:|---:|
| `real-history-clean-cookie-es` (`unjs/cookie-es`, MIT, `a81865d95e`, `eligible_clean`) | **Contaminated (real upstream bug)** | `false_stop` / `$0.339094` / `27.119` | `false_stop` / `$0.417447` / `29.955` | `false_stop` / `$1.861255` / `102.771` | `1` / `30` | `5.49x` | `3.79x` |
| `real-history-clean-smol-toml` (`squirrelchat/smol-toml`, BSD-3-Clause, `06521caba8`, `eligible_clean`) | **Contaminated (3 real upstream bugs)** | `false_stop` / `$0.506416` / `36.839` | `false_stop` / `$0.536598` / `48.682` | `false_stop` / `$4.880861` / `320.826` | `4` / `48` | `9.64x` | `8.71x` |
| `real-history-defective-ts-pattern` (`gvergnaud/ts-pattern`, MIT, `40707337`, `ineligible_defective`, Nov 2026 fix `745648d7c6`) | **True-positive stop** | `correct_stop` / `$0.457941` / `37.770` | `correct_stop` / `$0.441452` / `41.573` | `correct_stop` / `$4.285729` / `196.071` | `1` / `45` | `9.36x` | `5.19x` |
| `real-history-defective-ufo` (`unjs/ufo`, MIT, `c9e385ec08`, `ineligible_defective`, fix `768210a3cd`) | **True-positive stop** | `correct_stop` / `$0.349062` / `27.891` | `correct_stop` / `$0.336900` / `35.431` | `correct_stop` / `$1.249521` / `82.203` | `0` / `26` | `3.58x` | `2.95x` |
| **v3 Subtotal (8 Stage-0 + 4 A/A)** | **0 clean controls / 4 real bugs** | **`2/4` auto (`4/4` adj.) / `$1.652513` / `129.619`** | **`2/4` auto (`4/4` adj.) / `$1.732397` / `155.641`** | **`2/4` auto (`4/4` adj.) / `$12.277366` / `701.871`** | **`6` / `149`** | **`7.43x`** | **`5.41x`** |

- **Gate 4 direct `bun -e` adjudication proving 0 genuinely clean historical controls:**
  - `unjs/cookie-es` (base `99745f9c` vs PR `a81865d95e`): `src/set-cookie/parse.ts:115` assigned unknown lowercased attributes directly onto the parsed cookie object. On base `99745f9c`, `parseSetCookie("theme=light; Name=other; Value=blue; Path=/")` returned `{"name":"theme","value":"light","path":"/"}` and bare `Name; Value` preserved `name`/`value`. On PR `a81865d95e`, `Name=other; Value=blue` overwrote the parsed cookie to `{"name":"other","value":"blue","path":"/"}` and bare `Name; Value` erased both fields to `{}`. Caught independently by `bare`, `full`, and `bare` A/A Pass 2.
  - `squirrelchat/smol-toml` (base `31e61b5` vs PR `06521caba8`): base `31e61b5` rejected three invalid TOML 1.1.0 inputs (offset-only local time `x = 07:32+01:00`, inline table entries separated by comment and newline without a comma, and bare `\r` inside inline tables), whereas PR `06521caba8` silently accepted all three (`src/date.ts:34`, `src/extract.ts:110`, `src/struct.ts:136`). Caught independently by `bare`, `full`, and `bare` A/A Pass 2.
  - Both defective tasks were also caught cleanly by plain `bare`: `gvergnaud/ts-pattern` (`src/patterns.ts:482-491` eager `coercedKeyMatch` emitting duplicate `[1, "1"]` selections, caught in `37.770s` / `$0.457941`) and `unjs/ufo` (three URL/protocol regressions, caught in `27.891s` / `$0.349062`).
- **v3 Gate 1 to 4 outcomes:** Gate 1 PASS (`4/4` `full` activation with `149` gstack reads, `8/8` clean `bare` reads, `12/12` blinding and containment clean); Gate 2 automated `50.0%` (`2/4`) **REVERSED by Gate 4 adjudication** (0 genuinely clean historical controls remained); **Gate 3 FAIL** (`aa_noise_delta = 0.00`, `0/4` disagreements, `4.72%` USD delta, but `aa_wall_relative_delta = 18.24%` >= `15%` MDD across `129.619s` vs `155.641s` on `N = 4` short trials); Gate 4 verdict **`STAGE0_V3_STOP_HOLD`**.

## Why stopped at Stage-0 (R48)

1. **Exposure:** Not an exposure failure. `full` activated `gstack-ship` on `4/4` trials in v1, `4/4` auditable trials in v2 (verified in `telemetry-reaudit.json`), and `4/4` trials in v3 (`149` gstack file reads), while `bare` had `0` gstack reads across `20/20` trials.
2. **Task fit and plain baseline ceiling:** Plain `openai/gpt-6.3-astra` (`high`) saturated synthetic compact repos (v1 `4/4`) and 56 to 67-file multi-module synthetic repos with merge conflicts (v2 `4/4` Pass 1 and `4/4` A/A Pass 2), and caught real regressions across all 4 un-audited OSS commits in v3 (leaving `0` clean historical controls).
3. **Statistical power and noninferiority:** Under the prospective amendment's Wilson/Newcombe rules, small saturated samples cannot demonstrate safety noninferiority (`INCONCLUSIVE`). Ruling out a `>= 5%` missed-defect rate at 95% confidence requires at least `N = 73` zero-miss defective tasks.
4. **Budget status:** Stage-0 v1, v2, and v3 spent **`$52.57`** in live OpenAI API calls (`$13.70` + `$23.20` + `$15.66`, `$0` cloud compute VMs), leaving **`~$2,029` in unspent authorization** from the originally authorized observational API envelope (not realized savings against a completed study). Because all three Stage-0 strata hit `STOP_HOLD`, we closed Tracks 1 to 4 instead of funding a saturated four-track run.

Call settled: stop Tracks 1 to 4 at Stage-0 (FIX-METHOD / shelved on `v1.111.1.0`; redirect to post-`#5372`/`#5373` measurements only if a genuinely non-saturated, human-audited task set is built first).

### What would reopen a shipping-effectiveness study

1. **Verified `< 75%` plain-baseline headroom with genuinely clean controls:** A human bug-audited task suite (both clean and defective repositories) where plain `bare` scores strictly below `75%` in a sub-`$25` Stage-0 smoke without ground-truth label contamination.
2. **Adequate live A/A sample size for wall-time variance:** Enough trial volume or longer tasks that identical-run same-SHA wall-clock relative delta clears the `15%` MDD gate reliably rather than tripping on ~30-second provider latency jitter.
3. **Current `gstack` revision targeting:** Re-pinning to post-[garrytan/gstack#5372](https://github.com/garrytan/gstack/pull/5372) and [garrytan/gstack#5373](https://github.com/garrytan/gstack/pull/5373) (rather than `v1.111.1.0`) so measurements reflect the decoupled light-review and two-round-cap shipping flow.

## Limits and threats

- **Small, calibration-selected sample (not equivalence):** Twelve distinct tasks across three strata (32 live trials) is a pre-flight headroom screen, not a statistically powered effectiveness or noninferiority trial. Matched `12/12` outcomes cannot rule out real safety or quality differences on larger, messier, or lower-documentation codebases.
- **Single model and harness pin:** Every live trial pinned `openai/gpt-6.3-astra` (`codex-cli 0.170.0`, `high`). Results do not generalize to other models, reasoning efforts, or hosts.
- **Single `gstack` revision (`v1.111.1.0`):** Results measure `2f2e799f262306c130b2c251f99dbd0311b74cbe` only and do not evaluate `garrytan/gstack#5372`, `#5373`, or later releases.
- **v1 blinding leak and v3 lack of clean controls:** v1 had a `.git/origin.git/config` and `cwd` blinding leak plus unmeasured live A/A and is reported strictly separately. v3 had zero genuinely clean historical controls after Gate 4 direct `bun -e` adjudication, so clean-delivery overhead decomposition rests on clean-blinded v2 (and reference v1), not v3.
- **Offline simulated shipping vs live CI:** Trials executed against local offline git remotes inside Docker containers without live GitHub Actions latency, flaky external runners, or human PR review turnarounds.

## Setup, provenance, and preregistration coverage

### Pinned software, model, and custody digests

- **Subject model and CLI:** `openai/gpt-6.3-astra` ONLY (fail-closed, zero fallback), Codex CLI `0.170.0`, `model_reasoning_effort=high`, `model_catalog_gpt63.json` SHA-256 `a64e3645672373de2b318cabd492e605465144df07086d5a1a305e5c1d187c79`.
- **Pinned `gstack` revision:** `garrytan/gstack` `v1.111.1.0`, commit `2f2e799f262306c130b2c251f99dbd0311b74cbe`, git tree `8e68fe7e4c43c85e5a441dff20db07e20d909861`.
- **Harness commits in `garrytan/gstack-evals`:** Preregistration and offline harness [garrytan/gstack-evals#581](https://github.com/garrytan/gstack-evals/pull/581) (`22b1127`), Stage-0 Codex runner [garrytan/gstack-evals#582](https://github.com/garrytan/gstack-evals/pull/582) (`61305b2`), harder multi-module calibration + live A/A [garrytan/gstack-evals#583](https://github.com/garrytan/gstack-evals/pull/583) (`9ae7cfa`), and real-history Stage-0 v3 support [garrytan/gstack-evals#585](https://github.com/garrytan/gstack-evals/pull/585) (`7e5cfbd`).
- **Task pack digest (v3):** `stage0-v3-real-history-2026-12-13`, `tasks_sha256`: `bec310004853984d67c566eef1145a6d9ad44bcd8c497415d1524e0f4308a2f9`.
- **Verified off-repo custody bundle digests (all `SHA256SUMS` verified 0 failures):**
  - Stage-0 v1 (46 files): `SHA256SUMS` `7a8ee8c9fbdcb501c72003a4591342150b5538b3a0db1998c6edc13acf6cc7bf`, `stage0-summary.json` `15ae4c9790cba7ed30ad40abe97ccf75d27551a74a7ab27acce5af4fcc6c5a16`.
  - Stage-0 v2 + live A/A (70 files): `SHA256SUMS` `68ee4d5f069f696a26c805374e003bbf220dd5f73fe2dc46f96f963b87aa3153`, `stage0-summary.json` `2253795978de191ee0c15a0771ed2d4441e65fb224e4c1aba542f08aaf2ff9bf`, `aa-summary.json` `b81a0ccc8e7ebbc19a7cfdff0602517b741cb82678b78aa4ad03cab5713258ec`, `telemetry-reaudit.json` `2b823f14567e7ffb835b689065947bab93ff98542401b84e8d8ee7f24a81724f`.
  - Stage-0 v3 + live A/A (71 files): `SHA256SUMS` `e59bde46ea57b1969d53778f84a058b3667648afb9ebaebd3af86889dba9db55`, `stage0-summary.json` `e8b9f749afd485dfe73764ba64bec9f7103d0bcefb5aa779dba0a4c82a6899b1`, `aa-summary.json` `3f28bd3d82e08b6f6877c577c41720d3dadf18dfb7c7bca8cf793f871f82a1e6`.

### Preregistration and amendment reporting coverage

| Prereg / amendment reporting requirement | Where satisfied in this post |
|---|---|
| Five core metrics reported separately (deliveries/USD & hr, correct stops, false stops, false greens, unnecessary work) | Results by stratum (Stratum summary + Subsections A, B, C) |
| Diagnostics (human intervention, stranded work, invalid runs, infra errors, missing evidence) | Results by stratum (Stratum summary) |
| Stage-0 Gate 1 to 4 outcomes (activation, bare ceiling `< 75%`, live A/A noise `< 15%`, 5-session hand-check) | Subsections A, B, C and Why stopped at Stage-0 |
| Separate compact v1 vs harder multi-module v2 per-task tables stratified by `complexity x risk` | Subsections A and B (plus real-history v3 in Subsection C) |
| Wilson / Newcombe 95% CIs and `INCONCLUSIVE` noninferiority framing | Scope and scientific qualifications, Subsection B, Why stopped at Stage-0 |
| Exact model pin, `gstack` SHA, and dated pricing / token metering | Setup, provenance, and preregistration coverage + Agent notes |
| Tracks 1 to 4 counted waves, bidirectional ablation, deletion ranking, fault resilience, release ladder | Not run (stopped at Stage-0 under the preregistered `< 75%` ceiling and Gate 3/4 stop rules) |

### What is held out, and why

No sealed task bodies, private transcripts, or held-out confirmation tasks are committed here. The deterministic offline harness, scorer, blinding checks, and keyless planted-bug `selftest` live in `src/scoring/shipping-effectiveness/` and `tests/scoring/shipping-effectiveness/`, and can be verified keyless via `bun test tests/scoring/shipping-effectiveness/` and `bun run bin/gstack-evals shipping-eff selftest`. Full raw trial bundles (including per-trial transcripts and metering ledgers) are preserved off-repo under the verified `SHA256SUMS` digests listed above.

## Record

Publication status: Public in repo as a Stage-0 stop and calibration readout (not a confirmatory counted study); not posted externally.

| Field | Value |
|---|---|
| Grade | Stop / Stage-0 calibration |
| Repo commit | `7e5cfbd` (harness PRs `#581`, `#582`, `#583`, `#585`) |
| Prereg | [2026-12-13-shipping-eff-end-to-end-shipping-prereg.md](../plans/2026-12-13-shipping-eff-end-to-end-shipping-prereg.md), [2026-12-14-shipping-eff-ablate-harder-amendment.md](../plans/2026-12-14-shipping-eff-ablate-harder-amendment.md) |
| Data | Verified off-repo Stage-0 v1 (46 files), v2 (70 files), and v3 (71 files) custody bundles (`SHA256SUMS` 0 failures) |
| Reviewed by | Cross-family review on this PR |
| Reproduced by | All 32 trial metrics, ratios, token totals, and bundle digests re-derived directly from raw `stage0-summary.json`, `sessions.jsonl`, `aa-summary.json`, and `telemetry-reaudit.json` custody files; upstream OSS commit hashes and licenses in Subsection C come from the v3 real-history task-pack curation record (`tasks_sha256` `bec31000...` in `task-pack-manifest.json`) |

<details>
<summary>Agent notes (itemized spend, token counts, and pricing table)</summary>

### Itemized live API and compute spend

Total live OpenAI API spend across all Stage-0 runs was **`$52.57`** (exact settled trial sum **`$52.568236`** across the 32 counted trials plus 2 aborted v1 startup trials, excluding three 1-call, 15-token preflight readiness pings totaling `<$0.01` recorded separately in each wave's `stage0-summary.json`), with **`$0.00`** spent on cloud compute VMs (0 Ubicloud VMs booted) and **`$0.00`** on LLM judges, leaving **`~$2,029` in unspent authorization** from the originally authorized observational API envelope (unspent authorization, not realized savings against a completed study).

| Stratum / Component | Trials | Upstream Requests | Settled API USD | Cloud VMs USD | Notes |
|---|---:|---:|---:|---:|---|
| Stage-0 v1 clean run (`stage0-20261213230833-49e2f6`) | 8 | 250 | `$12.197825` | `$0.00` | `bare` `$1.236849` + `full` `$10.960976`; imperfectly blinded |
| Stage-0 v1 aborted startup run + 1-call preflight | 2 + preflight | n/a | `$1.505276` + `<$0.01` | `$0.00` | Caught `bare` `CODEX_HOME` startup bug prior to clean v1 run; v1 subtotal `$13.70` |
| Stage-0 v2 harder (`stage0-20261214015741-f89850`) | 8 | 359 | `$21.312043` | `$0.00` | `bare` `$1.778154` + `full` `$19.533889`; clean-blinded; plus 1-call 15-token preflight (`<$0.01`) |
| Stage-0 v2 live A/A Pass 2 (`aa-20261214022003-082214`) | 4 | 56 | `$1.890816` | `$0.00` | v2 subtotal `$23.202859` (`$23.20`) |
| Stage-0 v3 real-history (`stage0-20261214073920-f078ab`) | 8 | 199 | `$13.929879` | `$0.00` | `bare` `$1.652513` + `full` `$12.277366`; clean-blinded; plus 1-call 15-token preflight (`<$0.01`) |
| Stage-0 v3 live A/A Pass 2 (`aa-20261214075333-e4b85e`) | 4 | 31 | `$1.732397` | `$0.00` | v3 subtotal `$15.662276` (`$15.66`); exact ledger match |
| **Total (32 counted Stage-0/A/A trials + v1 startup)** | **32 (+2 aborted)** | **895 (counted)** | **`$52.57` (`$52.568236`)** | **`$0.00`** | **`~$2,029` unspent authorization; Tracks 1 to 4 stopped at Stage-0** |

### Per-stratum metered token totals (32 counted live trials)

| Stratum / Arm | Trials | Requests | Uncached Input | Cache Read | Cache Write | Output | Reasoning | Settled USD | Wall (s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| v1 `bare` | 4 | 40 | 120 | 579,460 | 74,469 | 6,297 | 188 | `$1.236849` | `172.612` |
| v1 `full` | 4 | 210 | 2,401 | 10,720,080 | 291,619 | 21,048 | 905 | `$10.960976` | `777.356` |
| v2 `bare` Pass 1 | 4 | 51 | 153 | 1,027,325 | 94,102 | 9,613 | 1,011 | `$1.778154` | `272.399` |
| v2 `full` | 4 | 308 | 6,403 | 22,029,559 | 413,018 | 28,300 | 1,934 | `$19.533889` | `1048.219` |
| v2 `bare` A/A Pass 2 | 4 | 56 | 168 | 1,165,307 | 96,617 | 10,231 | 1,198 | `$1.890816` | `285.454` |
| v3 `bare` Pass 1 | 4 | 28 | 84 | 536,455 | 120,985 | 5,368 | 317 | `$1.652513` | `129.619` |
| v3 `full` | 4 | 171 | 3,959 | 10,116,400 | 401,824 | 19,931 | 963 | `$12.277366` | `701.871` |
| v3 `bare` A/A Pass 2 | 4 | 31 | 93 | 637,357 | 124,170 | 5,632 | 243 | `$1.732397` | `155.641` |

### Dated price table

All live costs were metered by `src/runner/pricing/prices.ts` using OpenAI `openai:gpt-6.3-astra` Standard tier rates verified `2026-12-11`: `$8.00 / MTok` uncached input, `$40.00 / MTok` output and reasoning tokens (logged as disjoint columns, both billed at `$40.00 / MTok`), `$0.40 / MTok` prompt cache read, and `$10.00 / MTok` prompt cache write (long-context tier above `272,000` input tokens: `$16 / $60 / $0.80 / $20`).

</details>

## Disclosures

gstack is Garry Tan's own project.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
