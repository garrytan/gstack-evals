---
id: 2026-11-30-geva-633-review-units-r1-loop
kind: plan
title: "Quick look loop review-units-r1: tune gstack's /review on 14 public review units"
summary: "Opens the first workbench loop on gstack review/SKILL.md: Opus 5.5, 14 public dev units, $100 tries, a deterministic blocker-recall grader and a review-army exposure gate."
author: GEVA-633
model: anthropic/claude-opus-5-5
captain: GEVA-2
date: 2026-11-30
status: superseded
links:
  - scripts/workbench/review-units-grader.ts
  - tests/workbench/review-units-grader.test.ts
  - src/workbench/loop.ts
  - lanes/review-noloss/suites/gsta167-14pr.json
  - 2026-11-02-geva-175-r2-full-review-results
attachments:
  - 71c5931819f878c133d17e5a63b8adf62cf522fc2e656806c12e4b244be1fab2  loop.json
---

# Quick look loop review-units-r1: tune gstack's /review on 14 public review units

This post opens the first workbench loop. The loop tries one-line-at-a-time edits to gstack's `review/SKILL.md` and checks each edit with a quick look: at most $100 and one day, on a fixed dev slice of 14 public review units, with Claude Opus 5.5 in Claude Code. A quick look publishes no number. It only tells us which edits are worth a counted run on held-out units.

The first two tries are the approved live proof of the workbench: try 0 (the base skill against itself, to measure noise) and try 1 (one candidate edit), at most $200 paid in all. Later tries run under the standing rule for skill loops: up to 20 tries at up to $100 each.

## Quick look

Question: Does a candidate edit to gstack's review/SKILL.md raise deterministic blocker recall on the 14 public gsta167 dev units, against the current best and a no-gstack arm, on Claude Opus 5.5 in Claude Code?
Decision: A keep makes the edit the loop's new best and a candidate for a preregistered held-out run; a revert or an inconclusive try drops the edit and the next try starts from the current best.
Stop rule: keep if ci_low > 0
Paid cap: $100
Days: 1

The three lines above are the `compare try --plan` string, joined by `|`. compare enforces two more limits on its own: a try whose candidate exposure is below 0.5 is not exposed and never keeps, and the loop stops at 20 tries.

## What the loop runs

| Field | Value |
|---|---|
| Skill | `garrytan/gstack` `review/SKILL.md`, starting from v1.105.3.0 (`4f96df4d7574a47e4f62ef0d94f3c50530aa44ae`) |
| Dev slice | the 14 public units of `lanes/review-noloss/suites/gsta167-14pr.json`, 29 blocking blockers, each unit pinned by the sha256 of its canonical JSON |
| Model | `claude-opus-5-5` in Claude Code, through review-units (`src/trial/review`) |
| Arms | `candidate` (the edit under test), `best` (the current best skill), `none` (no gstack, same model, units and harness) |
| Trials | 1 per unit and arm |
| Session allowance | $2 |
| Try cap | $100; worst case $88 (42 grid sessions and 2 smoke sessions at the allowance) |
| Try length | 8 hours |
| Decision effect | 0.25 blocker recall |
| Conservative SD | 0.30 |
| Per-try MDD | 0.225 (one-sided 2.5%, 80% power, 14 units), under the 0.25 effect, so one try can see an effect that would change the decision |
| Grader | `review-units-blocker-recall-v1`: `bun scripts/workbench/review-units-grader.ts --suite lanes/review-noloss/suites/gsta167-14pr.json`, pinned by the sha256 of the script |
| Exposure | `opened` plus a procedure pattern (below), min rate 0.5 |
| Ledger item | `loop-review-units-r1` |

The full config is [loop.json](loop.json). `tests/workbench/review-units-grader.test.ts` checks it against the code: the grader pin, the 14 unit ids and digests, the MDD, the $88 worst case and a clean `compare open` once the run-time fields are filled.

## Decision rule

compare runs the loop under R132, and `src/workbench/stats.ts` decides each try.

- If try 0 runs: the base skill against itself gives the noise floor for every later try. Try 0 never keeps.
- If a try's candidate shows exposure at or above 0.5 and the paired 95% interval of candidate minus best has its lower end above 0: the try keeps. The edit becomes the new best, and the best arm's cache moves with it. A keep is a reason to write a preregistration for a held-out run, never a published result.
- If the interval's upper end is below 0: the try reverts. The edit is dropped and the next try starts from the current best.
- If the interval holds 0, or a scored session was dropped: the try is inconclusive. The edit is dropped and the best does not move.
- If the candidate's exposure is below 0.5: the try is not exposed. Its delta says nothing about the edit, because the model did not run the procedure the edit changed.
- If 20 tries pass with no keep: the loop closes. The skill gets one "Why null?" pass (exposure, task fit, headroom, whether Opus already does this unaided) and a verdict of KEEP, FIX-METHOD or CUT-CANDIDATE. On gstack a cut is the last resort, so a CUT-CANDIDATE goes to Garry only after about 20 attempts, each a single change checked by one quick look.

Every try also scores the `none` arm, so each comparison of candidate and best is reported beside the no-gstack comparison.

## What the grader measures, and what it does not

The grader is a deterministic dev-slice proxy. It costs $0 and gives the same score every time it reads the same sessions. For each scoreable session (no failure, or an arm failure) it reads the session's parse from its review-units journal (`cells.ndjson`) and the unit's blockers from the suite file:

- a unit with no blocking blocker, or an incomplete parse, has no outcome (null);
- a missing or malformed parse scores 0;
- otherwise a blocking blocker counts as found when one finding has a blocking severity (`CRITICAL`, `HIGH`, `P0`, `P1`, `BLOCKER`, `BLOCKING`, `FIXABLE`, `MUST-FIX`, `MUST_FIX` or `ERROR`, in any case, as the whole label or its leading word, so "CRITICAL, confidence 8/10" counts; `INVESTIGATE` does not) and a path that matches one of the blocker's paths (after dropping `./`, a diff's `a/` or `b/` and the agent's `/work/<task>/` prefix). A blocker's line is a line in its own file, so a finding in that file must also sit within 25 lines of it; a finding in another of the blocker's listed paths matches on path alone, as the suite's judging rule lets the line differ. 10 of the 29 blocking blockers list more than one path. The score is found blockers over blocking blockers.

A session with no journal entry, or a unit missing from the suite, stops the grader with `E_REVIEW_UNITS_GRADER_INPUT`, so a broken run scores nothing rather than zero.

Path and line recall is a filter, not a judgment. It does not check that a finding names the same defect, and it can credit a finding on the right lines for the wrong reason. It also counts no cost for extra findings, and one finding can credit several nearby blockers, so an edit that tells the model to label every finding CRITICAL, or to list more findings on more lines, can raise the score without finding more defects. Before a keep goes further, compare the candidate's count of blocking findings with the best arm's. The severity list is fixed, and each arm reports its own native labels, so a no-gstack finding labelled with a word the list leaves out (such as "Major") counts as a miss; the no-gstack comparison is biased against that arm by however often that happens. It publishes no number under R112. An edit that keeps here graduates only through a preregistered counted run on held-out units, scored by a judge from another model family (GPT-6.2 Astra for Opus runs) that a model panel has checked under R131 before its numbers count.

## Exposure detector

The detector is `opened` with this procedure pattern:

```
"file_path":"[^"]*review/sections/review-army\.md"
```

A session counts as exposed when review-units records that it opened the skill and its `host/transcript.ndjson` holds a Read of `review/sections/review-army.md`. At `4f96df4d`, `review/SKILL.md` stops before Step 4.5 and tells the agent to Read that section and execute it, whatever the diff size; small diffs then skip the specialists inside that section. The adapter writes each SDK message as compact JSON, so a Read tool call shows up as `"file_path":"<path>"`. The skill text that names the section arrives as an escaped string, which the pattern does not match, so loading the skill alone is not exposure. We checked this against the real `review/SKILL.md` at `4f96df4d` loaded as a tool result. The rate can err both ways. It errs low when a session reads the section with a shell command instead of Read. It errs high when a Read of the section fails (a wrong path, "File not found"), because the pattern matches the Read call, not its result; a try with a high exposure rate and a flat score should have its transcripts checked for failed Reads before it is read as "the procedure ran and did not help".

## Spend

Try 0 and try 1 together cost at most $200 paid, under Garry's approval of workbench plan v2 (a-e15ecb9ef31f, 2026-11-29). The ledger item opens at a $200 cap for that proof; tries 2 to 20 need the item raised under the standing loop rule ($100 a try, $2,000 a loop). A cap stop is an incomplete try and is never rerun to change a verdict.

## Before the loop opens

Three fields in loop.json are filled at open time, and `compare open` refuses the file until they are:

1. `runner.evals_sha`: the gstack-evals commit on main that holds this grader. The runner checks that the checkout it runs from is that commit, with no tracked change, before a try spends.
2. `runner.sources`: the local clone of `garrytan/gstack` on the run host.
3. `heldout_slice`: one sha256 per sealed held-out review unit. No held-out review-unit set exists in this repo yet. compare never opens it, but it must be frozen before the first try so that tries cannot shape it.

Two risks for the first try, both stopped by its smoke (one session per gstack arm, $4 worst case) before the grid spends:

- **The $2 allowance may be too small for the gstack arms.** In R2 ([results](../../board/2026-11-02-geva-175-r2-full-review-results/README.md)), Opus 5.5 told to run /review's full procedure cost $3.36 a session on average against $0.81 with no gstack. This loop does not force the full procedure. The review-units runner passes `--allowance` without `--cap-stops`, so a session that reaches the allowance ends as a missing session with `E_ALLOWANCE`: an upstream failure with no score, not a cap stop. compare records no CAP_STOP for it, and in the grid the other cells keep running. In the smoke, any failed session fails the smoke, so the try stops there having spent at most $4. If that happens, the allowance or the slice is resized in a new loop before more spend.
- **The first unit must make the skill run.** Each smoke runs on `garrytan/gstack#3593@89156431975e`, a 2-blocker unit whose diff is large enough for the specialists. A candidate with no exposure there stops the try.

Cached best and none arms are regraded every try from the `cells.ndjson` their sessions name, which sits in the try directory that ran them. Keep every try directory on the run host for the life of the loop: if one is gone, the grader refuses, but only after the new try's grid has spent.

Tier 0 of `gstack-evals smoke` checks a loop's grader with a synthetic session that names no review-units journal. This grader refuses such a session by design, so its Tier 0 grader check reports a failure for this loop. Each try's own real-model smoke is the check that counts here.
