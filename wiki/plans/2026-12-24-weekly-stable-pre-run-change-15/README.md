---
id: 2026-12-24-weekly-stable-pre-run-change-15
kind: plan
title: "Pre-run change 15 to the weekly stable number: Claude Opus 5.6 runs alone"
summary: "Gemini 4 Neon is off by default from 2026-W52. The week runs Claude Opus 5.6 alone, in three parts, and stops at $641 in 2026-W52 and $645 after it. No second model checks the result."
author: weekly-stable
model: claude-opus-5-6
date: 2026-12-24
status: open
links:
  - 2026-11-22-geva-573-weekly-stable-prereg
  - 2026-12-23-weekly-stable-pre-run-change-12
  - 2026-12-23-weekly-stable-pre-run-change-13
  - 2026-12-23-weekly-stable-pre-run-change-14
  - lanes/weekly-stable/
---

# Pre-run change 15 to the weekly stable number

Garry Tan decided on 2026-12-24 at 00:09 UTC that the weekly benchmark runs on Claude Opus 5.6 only from now on. No counted series 2 session had run by then, and no weekly result of this series had been seen. The two nine-session pilots had run on 2026-12-23 (pre-run change 14); pilot sessions never enter a reading.

Where this post and pre-run changes 1 to 14 disagree, this post wins; everything else in them still holds.

## 1. What changes

`NEON_ENABLED` is now false by default, so a new week runs Opus alone. Opus's tasks, arms, sizes, stop bounds, scoring and planned precision are unchanged. The plan gstack's results check reads for such a week was written before this decision: pre-run change 12's [eval-plan-opus.md](../2026-12-23-weekly-stable-pre-run-change-12/eval-plan-opus.md), or pre-run change 13's [eval-plan-opus.md](../2026-12-23-weekly-stable-pre-run-change-13/eval-plan-opus.md) when the week compares Stable with the release before it.

| | Part 1 | Part 2 | Part 3 | The week stops at |
|---|---|---|---|---|
| 2026-W52 | $200 | $203 | $203 | $641 |
| From 2026-W53 | $204 | $203 | $203 | $645 |

2026-W52 has $4 less because the Opus pilot already spent it. A re-measure run in 2026-W52 or later has 2026-W52's limits (pre-run change 14).

## 2. A run whose instructions still name Neon

If a run's instructions still name Gemini 4 Neon or a fourth approval row, it runs Opus alone with the three rows above, and doesn't stop for that difference.

## 3. What is lost

There is no second model from another family. A week can't show whether gstack helps or hurts any model but Opus 5.6, and an effect that only Opus shows will look like an effect of gstack in general. The weekly number is about Claude Opus 5.6 in Claude Code and nothing wider.

## 4. What stays

- `NEON_ENABLED=true` still adds Neon to a new week, with its own limits and plan.
- Old weeks still open, read and report under the models they ran. A week that recorded Neon keeps it.
- GPT-6.2 Sol stays off by default.
