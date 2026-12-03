---
id: 2026-12-02-core10-h124-bugfix-confirmation-prereg
kind: plan
title: "Preregistration: core10-h124 bug-fix discipline hook on 120 held-out MultiLang and Python bugs"
summary: "Paired 3-arm confirmation of core10-h124 vs core10-main vs none on 120 bugs disjoint from prior confirmation and tuning sets (60 MultiLang, 60 Python) for Opus 5.5."
author: core10-h124
model: google/gemini-4-neon
date: 2026-12-02
status: done
links:
  - 2026-11-15-geva-538-skill-pack-h2h-prereg
  - 2026-11-19-geva-540-skill-pack-h2h-results
  - 2026-11-21-geva-568-skill-pack-h2h-sol-particle-prereg
  - 2026-11-22-geva-573-weekly-stable-prereg
  - 2026-11-04-geva-263-r3a4-admission-results
  - https://github.com/garrytan/gstack/commit/f1f0a08be9bb9911e3483150b62b8f4f1150cba9
  - https://github.com/garrytan/gstack/commit/b304bc8cf54b40916d04e13151721a0253f82105
attachments:
  - ef8fcf053acc2fa8af1e928d4f8ce1680e4f9e201d7c306504e3c06834d45115  frame.json
  - ef59c44f2d9d0f5ce30d37d858629de82d09ec3faaa6f7a0c1675da32c4ed850  prereg.json
---

# Preregistration: core10-h124 bug-fix discipline hook on 120 held-out bugs

Question: Does `core10-h124` (`garrytan/gstack@f1f0a08be9bb9911e3483150b62b8f4f1150cba9`: Core-10 plus the standalone default-on `bug-discipline-hook`, `skill_routing: off`) improve real bug-fix outcomes for Claude Opus 5.5 in Claude Code `2.1.325` against plain `none`, and how does it compare with bare Core-10 `main` (`b304bc8cf54b40916d04e13151721a0253f82105`)?

## 1. Decision

Evaluate the integrity gate first, then rows 1 to 3 in order. Any arm with `> 10%` ungraded gaps, a ledger cap stop, or a confirmed containment hit is incomplete and yields no ship verdict.

| Outcome | Action |
|---|---|
| `core10-h124` does not trail `core10-main` on `clean_fix` by `> 3pp` (and 95% CI for `core10-h124 - core10-main` is not wholly below `0`), AND either (a) beats `none` on `clean_fix` (final two-sided `p < 0.049` under O'Brien-Fleming spending, or exploratory practical bar `>= +3pp` with lower 95% CI `> -3pp`) OR (b) holds parity with `none` (lower 95% CI `>= -5pp`) while reducing mean non-test diff lines and total regression rate below `none` without dropping `tests_added` by `> 5pp` and keeping `$/clean_fix <= none` | Ship `core10-h124` to `garrytan/gstack` `main`. |
| `core10-h124` trails `core10-main` on `clean_fix` by `> 3pp` (or with 95% CI wholly below `0`), OR drops `tests_added` by `> 5pp` without meeting the `clean_fix` gain bar over `none` | Ship `core10-main` only and drop `bug-discipline-hook`. |
| Neither ship condition holds | Hold the hook, run one structured why-null diagnosis (exposure, task fit, headroom, power), and record a keep, fix-method, or cut-candidate verdict. |

## 2. Stage-0 mechanical gate (passed)

The pre-preregistration mechanical smoke check passed every gate before freezing this plan:

- **Live hook firing:** `4/4` unforced `bug-discipline-hook` fires on `core10-h124` in Claude Code `2.1.325`, `0/1` on `core10-main`, `0` hook errors, `0` `/build-check` hijacks, and `+272` turn-1 prompt tokens (`+775` wire bytes).
- **Keyless replay and containment:** `167/168` (`99.4%`) wrapped Python prompt replay (`145/168` bare) across the 80-task-excluded Python pool, `18/18` development-slice bug fires (`0/2` feature false fires), and `0/8` object-level containment hits.
- **Headroom and supply yield:** Plain Opus 5.5 baseline `clean_fix` rates sit at `61.6%` (`61/99`) on MultiLang and `64.5%` (`129/200`) on Python, both well below the `75%` ceiling. Keyless fresh-pool 3x/3x oracle yields reached `7/8` (`87.5%`, `6/6` Pool 1 named) on MultiLang and `6/8` (`75.0%`, `0/6` flakiness) on Python.

## 3. Arms and frozen pins

| Arm | Source commit | Installed surface | Home tree sha256 |
|---|---|---|---|
| `core10-h124` | `garrytan/gstack@f1f0a08be9bb9911e3483150b62b8f4f1150cba9` | 13 Core-10 skills, 1 `UserPromptSubmit` `bug-discipline-hook`, `skill_routing: off` | `e93d59c27593710fd59aa0020351b5f0940662dbe4ff506f6ef3ef236101304f` |
| `core10-main` | `garrytan/gstack@b304bc8cf54b40916d04e13151721a0253f82105` | 13 Core-10 skills, 0 `UserPromptSubmit` hooks, `skill_routing: off` | `f96783f054e660090efa1d2bb7fde96a175f3a6b326a9456b9e54ef2c2527d1b` |
| `none` | Bare Claude Code `2.1.325` | Plain control, zero gstack or drive files visible | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |

All three arms run `anthropic/claude-opus-5-5` in Claude Code `2.1.325` on Harbor `0.25.0` (`f3a5a923f6d7`), `claude-agent-sdk 0.2.174`, runtime volume `h2h-runtimes-705a2f6fa2888b8c`, `perSessionAllowanceUsd = 5.00`, `cacheAwareReserve = true`, `timeout = 1800s`, `GSTACK_EVAL_SUBJECT=1`, and `auto_escalate: off` (subject arms never swap models).

## 4. Fresh frame and sample size

The counted sample is **N = 120 paired units (360 sessions)** split evenly into **60 MultiLang + 60 Python**, with **10 reserves per stratum**, at most **3 accepted units per canonical repository**, permissive licenses only, and **zero overlap** with four named prior confirmation and tuning inventories: the prior 100-unit MultiLang head-to-head (all 112 Stage-1 and Stage-2 ordinary units, including its 20-unit development slice), the weekly-stable Python suite (all 130+3 tasks and 60 routing fixtures), and the 70-task prior Opus Python set. Held-out here means disjoint from those four inventories and never used to tune `core10-h124`; task creation dates (`2025-02` to `2026-07`) largely precede Opus 5.5's cutoff and some candidates appeared in unrelated earlier routing or harness diagnostics. Transferred repository aliases are canonicalized via GitHub GraphQL before repo capping and clustering (dropping duplicate alias `jmcgeheeiv__pyfakefs-1286` in favor of `pytest-dev__pyfakefs-1286`). Exact candidate IDs, canonical repos, license proofs, and exclusion digests live in `frame.json`.

- **MultiLang (`148` raw bug candidates across `86` canonical repos, `112` max under `<= 3/repo`, 100% permissive):** `l-frame.json` Pool 1 named (`6`) plus Pool 1 missing windows (`44` bugs across 7 windows), Pool 2 `entry == "bug"` rows (`51`), and `o-order.json` tail `[589..641]` `entry == "bug"` rows (`47`).
- **Python (`118` permissive candidates across `78` canonical repos, `103` max under `<= 3/repo`):** Starts from the 168-task Stage-0 pool, further excludes the 38 expanded weekly-stable `s390` tasks (130 remaining), drops 11 non-permissive tasks across 4 repos, and deduplicates 1 transferred-owner alias. Primary Tier 1 draws strictly from non-`_interface` `quick/laneb/tasks/swerebench-r3a4.json` tasks (`95` raw across `60` canonical repos, `81` max capped: `87` GraphQL SPDX plus `8` verified `HEAD:LICENSE` permissive tasks from 4 repos). Tier 2 admits permissive `_interface` tasks (`23` raw, `22` additional capped) only as an explicit fallback if Tier 1 yields fewer than `60 + 10` oracle-clean units. If Tier 1 plus Tier 2 yields `60..69` clean units, proceed with `60` primary units and available reserves; if `< 60`, pause before paid sessions and amend the frame rather than running unbalanced.
- **Minted seeds (`prereg.json`):** `draw_seed = 2343114571` sorts each candidate bucket via `sha256(draw_seed:bucket:id)` using bucket strings `multilang`, `python-primary`, and `python-fallback-interface` (`frame.json`) before uniform 3x/3x oracle and `leak.ts` screening; `order_seed = 3832075497` sets execution order and balances arm order per unit; `bootstrap_seed = 1464357388` drives the primary bootstrap.

## 5. Judge check

Judge: none

Scoring uses 100% deterministic hidden fail-to-pass and pass-to-pass tests inside fresh containers (`clean_fix`, `fix_broke`, `no_fix_broke`, `no_fix`), with zero LLM judge. Unit snapshots strip repository instruction files (`CLAUDE.md`, `AGENTS.md`, `.claude/`) before arm installation and pass `containHome` and strict `leak.ts` checks.

- **Primary contrast and power:** Paired `core10-h124 - none` on `clean_fix`, evaluated with a `canonical_repo`-clustered bootstrap 95% CI (`B = 10,000`, `bootstrap_seed = 1464357388`) plus exact and repo-clustered McNemar p-values. At `N = 120` (80% power, two-sided `alpha = 0.05`), the pre-stated minimum detectable difference is `9.6pp` at `p_disc = 0.14` and `10.5pp` at `p_disc = 0.17`, powered for gains near the development-slice bug-fix estimate (`+8.33pp`, 95% CI `[-16.67, +30.56]pp`, well below its `+30.6pp` upper bound).
- **Co-primary guardrails:** Total regression rate (`fix_broke + no_fix_broke`), mean non-test source diff lines (added plus deleted lines outside test files), `tests_added` rate (sessions adding at least one test function or test line), `$/clean_fix` (arm API USD divided by `clean_fix` count), and strict hook exposure (`>= 50%` unforced `bug-discipline-hook` fires verified in log and trace on `core10-h124`, `0%` on controls).
- **Prespecified descriptive strata:** `core10-h124 - core10-main`, `core10-main - none`, MultiLang (`n = 60`) vs Python (`n = 60`), and per-language breakdowns.

## 6. Pilots

Before scaling past the first 12 order-seeded units (`6` MultiLang + `6` Python = `36` sessions, `<= $36` API), every arm runs a `<= 10%` stratified pilot. Clean pilot units remain units `1..12` of the counted run if zero arm or harness edits are needed.

| Arm | Budget | Pilot cap | Part ran | Judge check | Supply |
|---|---|---|---|---|---|
| core10-h124 | $120 | $12 | `bug-discipline-hook` fires unforced in `>= 80%` (`>= 10/12`) pilot sessions, `0` hook errors, `0` `/build-check` hijacks | none | 12 paired units (6 MultiLang + 6 Python) convert, pass 3x/3x oracle and leak checks, run at `CONCURRENCY=4`, and grade at `SCORE_K=2` with `<= 1` drop |
| core10-main | $120 | $12 | `0%` (`0/12`) hook fires, Core-10 home digest verified, `0` containment hits | none | 12 paired units (6 MultiLang + 6 Python) convert, pass 3x/3x oracle and leak checks, run at `CONCURRENCY=4`, and grade at `SCORE_K=2` with `<= 1` drop |
| none | $120 | $12 | `0%` (`0/12`) hook fires, empty control home with zero gstack or drive files loaded, `0` containment hits | none | 12 paired units (6 MultiLang + 6 Python) convert, pass 3x/3x oracle and leak checks, run at `CONCURRENCY=4`, and grade at `SCORE_K=2` with `<= 1` drop |

## 7. Interim look

Planned paid spend: $216
At: half the units (Wave 1 pauses at N = 60: 30 MultiLang + 30 Python in order-seeded mix before dispatching Wave 2)
Stop bounds: two-sided O'Brien-Fleming p < 0.003 (|z| >= 2.968; final nominal alpha = 0.049) on primary clean_fix contrast evaluates Rule 1 at N = 60; harm (<= -10pp with p < 0.05) triggers Rule 2/3; hook exposure < 50% or ungraded gap rate > 10% halts as incomplete; else dispatch Wave 2 to N = 120
Other looks: none

Expected paid spend is `~$216` (`~$205` API plus `~$11` VM) under a hard reserve-inclusive cap of `$360` (`$120` per arm). Execution shards across 3 Ubicloud `standard-16` (320 GiB) VMs (two 30-unit MultiLang shards and one 60-unit Python shard, `CONCURRENCY=4`, `SCORE_K=2`, `UBI_IDLE_TIMEOUT=0`, `UBI_RUN_TIMEOUT=28800`), with 4 separate OS processes per VM for `oracleUnit` preflight, immediate per-unit Docker image and volume eviction plus `docker volume/image/builder prune -f` every 4 units, and sha256-verified encrypted off-host archive backup before VM teardown.
