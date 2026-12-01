---
id: 2026-11-30-geva-635-review-units-r1-loop-v2
kind: plan
title: "Quick look loop review-units-r1 (v2): pre-live-run fixes, 30 sealed held-out digests, and try-1 edit proposal"
summary: "Supersedes geva-633 review-units-r1 plan with all eight preflight fixes, a hardened grader, 30 frozen held-out digests, and an evidence-backed try-1 edit to review/SKILL.md."
author: GEVA-635
model: google/gemini-4-neon
captain: GEVA-2
date: 2026-11-30
status: superseded
supersedes:
  - 2026-11-30-geva-633-review-units-r1-loop
links:
  - 2026-11-30-geva-633-review-units-r1-loop
  - scripts/workbench/review-units-grader.ts
  - tests/workbench/review-units-grader.test.ts
  - src/workbench/loop.ts
  - src/workbench/arms.ts
  - src/workbench/ops.ts
  - src/trial/review/cli.ts
  - src/trial/review/run.ts
  - lanes/review-noloss/suites/gsta167-14pr.json
  - 2026-11-01-geva-89-stacks-round-1-review-results
  - 2026-11-02-geva-175-r2-full-review-results
attachments:
  - 35f3dee5da196f900c825505f8235570993d4acd6c16140d0989d03776e4b34c  loop.json
---

# Quick look loop review-units-r1 (v2): pre-live-run fixes, 30 sealed held-out digests, and try-1 edit proposal

This post supersedes [2026-11-30-geva-633-review-units-r1-loop](../2026-11-30-geva-633-review-units-r1-loop/README.md) before any paid try runs. The original plan remains intact except for its status (`superseded`), and every rule not changed here stands as written: Claude Opus 5.5 in Claude Code on the 14 public `gsta167-14pr` dev units, $2 session allowance, $100 per-try cap ($88 worst case), 0.25 decision effect, 0.30 conservative SD, 0.225 per-try MDD, and a $200 total live proof budget across try 0 (A/A) and try 1.

## Quick look

Question: Does a candidate edit to gstack's review/SKILL.md raise deterministic blocker recall on the 14 public gsta167 dev units, against the current best and a no-gstack arm, on Claude Opus 5.5 in Claude Code?
Decision: A keep makes the edit the loop's new best and a candidate for a preregistered held-out run; a revert or an inconclusive try drops the edit and the next try starts from the current best.
Stop rule: keep if ci_low > 0
Paid cap: $100
Days: 1

## Preflight fixes resolved before try 0

A keyless code audit before try 0 found eight live-run blockers and edge cases. This revision resolves all eight in code and config before spending on any model call:

1. **Isolated failures no longer discard a paid grid (`--allow-coverage-gaps`).** On code units without `--allow-coverage-gaps`, a single `timeout`, `E_ALLOWANCE`, `UPSTREAM`, `E_BACKGROUND_DEADLINE`, `arm_failure`, or malformed JSON cell added `E_COVERAGE_GAP` to `stops`, causing `review-units` to exit 2 and `compare` to throw away all 42 paid sessions without scoring or caching clean arms. `review-units` now accepts `--allow-coverage-gaps` (code units only, forwarded by `reviewUnitsRunner`), which still records `coverage_gaps` in `arm.json` and logs `GAPS`, while exiting 0 unless a real `CAP_STOP` (exit 10) or `E_CACHE_STALE` / infrastructure failure (exit 2) occurred. `--cap-stops` stays omitted so per-session allowance stops remain missing/upstream cells instead of locking the loop as `CAP_STOP`.
2. **Unit build test command and smoke unit (`runner.tests` and `#3596` first).** `review-units` defaults `--test` to `bun test`, which fails 282 tests (including Chromium tests absent from `docker/trial.Dockerfile`) and takes over 18 minutes on `#3593`. `ReviewUnitsRunnerConfig` now supports `tests?: string[]` (validated in `checkLoop`, pinned in `armKey`, forwarded as `--test`), and [loop.json](loop.json) sets `"tests": ["garrytan/gstack=true"]`, matching Stacks R1 and R2. We also place `garrytan/gstack#3596@0be7c3d44339` (347 diff lines, 14 files, zero contamination flags in Stacks R1, triggers Review Army and Red Team) at `dev_slice.tasks[0]` for Tier 1 smoke instead of the 2,617-line `#3593` diff; all 14 units and `dev_slice_digest` remain unchanged.
3. **gstack checkout leakage on dev and held-out units.** `buildUnitRepo` isolates `/work/<task>` to unit ancestry, while `candidate` and `best` arms necessarily install the full `~/.local/share/gstack` tree at base `4f96df4d`. Because `#3516` modifies `review/SKILL.md` and `#3578` modifies `lib/redact-patterns.ts` (loaded by gstack itself), no container pruning can remove them from a gstack arm; more broadly, for any gstack PR whose escaped defect was fixed at or before `4f96df4d`, the installed tree contains the fixed source files on the gstack arms and not on `none`, which leaves the `candidate`-vs-`best` keep decision unaffected (both share the tree) while requiring fix-date checks before interpreting the `gstack`-vs-`none` contrast or graduating to a public held-out claim. We carry the Stacks R1 contamination caveat for `gstack` vs `none`, exclude every `review/**` diff from the sealed held-out suite, and run a post-run read audit (`noloss flag-scan`) as a descriptive check.
4. **Codex second-model voice disabled on Claude Code (`--no-voice`).** Without `--no-voice`, `dockerRig` enabled `voice: true` on Claude Code code units and bound `openai:gpt-6.1-sol` with `OPENAI_API_KEY` on `candidate` and `best` arms only. `review-units` now accepts `--no-voice` (recorded in `run.json` and checked on `--resume`), `ReviewUnitsRunnerConfig` adds `voice?: boolean` (default `false`), and `reviewUnitsRunner` passes `--no-voice` whenever `voice !== true`, keeping Opus 5.5 runs single-model and clean.
5. **Local clone forwarding (`E_STACK_SOURCE`) and cached arm artifact checks.** `dockerRig` now accepts `sources` and forwards `--source` clones into `stackSources` ahead of `~/.local/share/gstack`, so `installArms` resolves local candidate commits and base `4f96df4d` from the full `--source` clone without requiring manual copies under `<state>/sources/`. In `src/workbench/ops.ts`, `compare try` now verifies before `--dry-run`, `plan` logging, or lease admission that every file and transcript referenced by a cached arm still exists on disk, failing fast with `E_TRY_PIN` instead of spending a grid before failing at grading.
6. **Deterministic grader, `checkLoop`, and exposure regex hardening.** `scripts/workbench/review-units-grader.ts` now scopes `/work/<task>/` stripping to the session's own task directory (from `units.json` or the unit's `{repo, pr, head}`), strips surrounding brackets/parens/markdown markers in `isBlocking` (`[CRITICAL]`, `**CRITICAL**`) while keeping `INVESTIGATE` non-blocking, and validates JSON shapes with `E_REVIEW_UNITS_GRADER_INPUT` (exit 2) instead of throwing `TypeError`. `checkLoop` rejects unfilled `FILL:` strings and malformed `<owner/repo>=<val>` pairs in `runner.sources`, `runner.tests`, `runner.suite`, and `runner.sealed_root`. The exposure `procedure_pattern` now requires a `Read` tool call targeting an installed skill path (`(?:skills|\.local/share)/(?:gstack/)?review/sections/review-army\.md`), rejecting `Edit`/`Write` and rejecting reads of `/work/<task>/review/sections/review-army.md` on `#3516`. (A raw transcript regex still cannot join a `tool_use` line with a later `tool_result` `is_error` flag; a failed `Read` to an installed skill path remains a known regex caveat.)
7. **Tier 0 synthetic smoke.** `src/smoke/loops.ts` passes synthetic sessions with `files: []`, which the deterministic command grader rejects by design; live Tier 1 smoke uses real `review-units` sessions with `cells.ndjson` and `units.json`.
8. **Wiki immutability.** Rather than modifying the merged `2026-11-30-geva-633-review-units-r1-loop` post, this superseding post carries the updated [loop.json](loop.json) and marks the earlier post `superseded`.

## Frozen sealed held-out slice

The held-out graduation slice is frozen outside this repository in private Drive (`project-user-gstack-evals-garry-tan/review-units-r1-heldout/suite.json`, SHA-256 `fee4c9de0319756b96c562d35c39a004efcae2208403ca461dcb2356478fe2b5`). Only counts and canonical per-unit SHA-256 digests appear in [loop.json](loop.json); unit bodies, PR numbers, commits, file paths, and answer keys stay out of this public repository.

| Metric | Value |
|---|---|
| Held-out units | 30 distinct merged `garrytan/gstack` PRs (30 clusters, 30 blocking blockers) |
| Mining rule | Escaped-defect PRs merged strictly after `#3596` through base `4f96df4d`, blamed to executable lines in the introducing diff, excluding `review/**` diffs |
| Overlap with `gsta167-14pr` | 0 PRs, 0 digests |
| Graduation power (`graduationSize(0.25, sd, 30)`) | SD 0.30: MDD 0.153 (fits, needed 12); SD 0.35: MDD 0.179 (fits, needed 16); SD 0.40: MDD 0.205 (fits, needed 21) |

## Proposed try-1 candidate edit to `garrytan/gstack` `review/SKILL.md`

In Stacks round 1 (`2026-11-01-geva-89-stacks-round-1-review-results`), Opus 5.5 with gstack found 28.6% of real blockers at any severity (and reached 26.2% blocking recall under the judges' impact rating, against 23.8% for none), yet gstack labeled only 9.5% as `CRITICAL`, downgrading roughly two thirds of the real defects it spotted to `INFORMATIONAL` while emitting only 0.02 false blockers per PR. In `review/SKILL.md` at base `4f96df4d`, `checklist.md` lists only six narrow categories under Pass 1 (`CRITICAL`), and Step 4 never instructs the reviewer to promote verified blocking bugs found under Pass 2 or specialists to `CRITICAL`.

Try 1 tests one targeted four-line addition to `garrytan/gstack` `review/SKILL.md.tmpl` (lines 184-187, regenerated into `review/SKILL.md` via `bun run gen:skill-docs`, directly after the Step 4 blocking-floor paragraph at line 492):

```diff
 Apply both checklist passes in order: CRITICAL, then INFORMATIONAL. Respect its suppressions.
 CRITICAL is the blocking floor (docs/review-policy.md): a finding that would fail a
 test, break production, or lose data or secrets. Everything else is INFORMATIONAL and
 never earns another pass. `NO FINDINGS` is a complete result from any reviewer.
+Rate severity by impact, not checklist heading: any traced defect in changed code
+(wrong branch or condition, fail-open guard, broken CLI/flag/exit path, silent drop,
+or broken contract on a real input) that meets the blocking floor is CRITICAL even if
+found in Pass 2 or a specialist; never downgrade a verified blocking bug to INFORMATIONAL.
```

Hypothesis: promoting traced defects that already meet the blocking floor raises blocking recall on `gsta167-14pr` by recovering defects gstack previously downgraded to `INFORMATIONAL`, without loosening the traced-evidence bar or inflating false blockers.

## Before running try 0

Only two run-time fields remain as `FILL:` in [loop.json](loop.json):

1. `runner.evals_sha`: set to the merged commit on `garrytan/gstack-evals` `main` once this PR lands.
2. `runner.sources[0]`: set to `garrytan/gstack=<absolute path to a local full clone of garrytan/gstack>` on the runner machine (containing base `4f96df4d` and the local try-1 candidate commit).

No live paid run executes until this PR merges and the Captain gives explicit go-ahead with the merged `evals_sha`.
