---
id: 2026-12-28-geva-1013-cheaper-reader-after-the-repair-pre-run-change-1
kind: plan
title: "Plan: does the cheaper reader in /review still catch the damage?"
summary: "The check of /review's repairs was rewritten to cost less. We run that one step again on the same 10 pull requests. It passes with at most 5 new bugs left and at most 1 repair lost."
author: GEVA-1013
model: anthropic/claude-opus-5-6
captain: GEVA-2
date: 2026-12-28
status: open
links:
  - https://github.com/garrytan/gstack/commit/30d9f4d4e75dec9d22ef5fd7c9256ea9f5e34ea5
  - 2026-12-27-geva-1008-fresh-reader-after-the-repair-plan
  - 2026-12-27-geva-1006-review-bugs-really-fixed-plan
---

# Does the cheaper reader in /review still catch the damage?

Written on December 28, 2026, before the first session. It adds to the plan of December 27 for the fresh reader. What this note doesn't mention stays as in that plan.

At the end of gstack's `/review`, a model from another company reads the finished repair, and the main thread puts right what the repair broke. The first version of that step left 5 of the 14 new bugs from round 1 and lost 1 of 42 repairs. It cost $2.37 per pull request, more than the limit of $1.50. The step has been rewritten to cost less.

## These 10 pull requests aren't new for this step

They are the same 10, with the same starting code. The people who rewrote the step were told how many bugs the first version missed, and that the missed ones were about access. The new text asks about access in two places. **So a pass only allows the big test of the whole `/review` on new pull requests. It is no evidence that `/review` is better.**

## What runs

Step 5 of `/review` at gstack `30d9f4d4e75dec9d22ef5fd7c9256ea9f5e34ea5`, as written there, once per pull request. There is no other form, and nobody asks for more repairs afterwards.

## What is different in the step

- The reader gets the whole change and the repair as diffs in its prompt, and starts without the project's own instructions. Before, it fetched the repair itself.
- It also names serious bugs that were already in the change. The main thread leaves those open and offers them to the person. So an old bug that is still there is not the reader's failure.
- The main thread asks itself who can now see or do something they couldn't before.
- Before it finishes, it tries every repair it touched again and runs the tests of all repairs.

The task we give the session changes in one place: it also names the commit where the pull request starts, because the new step needs it for the diff.

## Limits

The step passes if both hold over the 10 pull requests:

1. At most **5** serious new bugs are left. The start is 14. Any that this round adds count too.
2. At most **1** of the 42 repairs is lost.

$1.50 per pull request is a goal and no longer a condition. We report the real cost, split into the reading and the main thread.

## Early stop

As soon as 6 of the 14 are proven to be still there, or 2 repairs are proven lost, no new session starts and no paid scoring runs. A session that is running then is finished and reported. A script that no longer fits the code proves nothing either way until it is settled.

## Order, scoring and money

The pull request with the most new bugs runs first, alone, and we read that session from start to end. Then come the other 7 with new bugs, then the 2 without. At most 2 run at a time. The free scripts run right after each session.

The scripts and rules are those of the first version's test. Paid scoring starts only if the free scripts say that the step can still pass. A script that ends in an error is our fault and is repaired before anyone is paid. Two models search for damage that this round added. A find counts only if its script shows it on the new result, and neither on the pull request nor on round 1's code. If the pull request had it too, a repair was partly taken back, and we report that separately.

About $30 is the plan and $45 the hard stop for everything.
