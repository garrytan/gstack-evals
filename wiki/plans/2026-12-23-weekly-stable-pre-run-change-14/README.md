---
id: 2026-12-23-weekly-stable-pre-run-change-14
kind: plan
title: "Pre-run change 14 to the weekly stable number: both pilots passed, and 2026-W52 pays for them"
summary: "Both nine-session pilots passed, so both models run from 2026-W52. Their cost comes off that week's limits. A full week should cost about $332 for Opus and $390 for Neon."
author: weekly-stable
model: claude-opus-5-6
date: 2026-12-23
status: open
links:
  - 2026-11-22-geva-573-weekly-stable-prereg
  - 2026-12-23-weekly-stable-pre-run-change-12
  - 2026-12-23-weekly-stable-pre-run-change-13
  - lanes/weekly-stable/
---

# Pre-run change 14 to the weekly stable number

Pre-run change 12 held each model's paid parts until its own pilot was recorded. Both pilots ran on 2026-12-23 and passed, so this post records them and lifts the hold. It was written before any counted series 2 session. The arms, tasks, sizes, stop bounds, scoring and models are unchanged. Where this post and pre-run changes 1 to 13 disagree, this post wins; everything else in them still holds.

## 1. The pilots

Each ran the pinned v2 task set's three pilot tasks (pre-run change 9) once on each arm: gstack main at `540a00c7`, stable v1.113.3.0 (`6c637c8b`) and no gstack.

| | Claude Opus 5.6, Claude Code 2.1.354 | Gemini 4 Neon, Claude Code 2.1.312 |
|---|---|---|
| Sessions graded | 9 of 9 | 9 of 9 |
| Average cost a session: main, stable, none | $0.36, $0.34, $0.27 | $2.61, $2.72, $2.38 |
| Planned cost a session: main, stable, none | $0.48, $0.48, $0.31 | $2.09, $1.91, $2.07 |
| Sessions stopped by their allowance | 0 | 1, on main |
| Sessions whose conversation was shortened | 0 | 0 |
| Largest prompt in a session | 63,035 tokens | 196,016 tokens |
| Spent, machines included | $3.13 | $24.14 |

- **Every arm built and graded.** Both gstack arms listed all of gstack's skills with their descriptions, and the no-gstack arm listed none. The containment checks found nothing.
- **No session opened a skill,** on either model. The pilots pass on the skill list the model saw, never on whether it opened one. So on these tasks the weekly compares gstack as installed, not gstack's procedures at work.
- **Neon's larger window is in use.** Its prompts passed 167,000 tokens, where Claude Code used to shorten them, and none was shortened.
- **The one stop** was on gstack main at $3.60 of its $5 allowance. The proxy refuses a request that could pass the allowance, and the next one could have. Stable and no gstack ran the same task to the end for $3.53 and $3.41. One stop is too few to show a tilt between arms. The weekly record already counts these stops for each arm.
- Pilot sessions never enter a reading.

## 2. What a full week should cost

Each arm's pilot average, times the sessions a week plans. The smoke is included.

| | Sessions | Model | With machines | Limit for 2026-W52's parts |
|---|---|---|---|---|
| Opus | 843 | $285 | $332 | $606 |
| Neon | 143 | $375 | $390 | $455 |

Three tasks are a rough guide. Neon stays inside its limit up to an average of about $2.94 a session. Past that, the ledger stops the part and Neon has no verdict that week. The planning rates in the code stay as they are until a week has run.

## 3. 2026-W52 pays for the pilots

The pilots count inside 2026-W52's limits, as pre-run change 12 said, and so does the $0.32 check before Opus's. Each amount is rounded up to a whole dollar.

| | Usual limit | Spent already | 2026-W52's limit |
|---|---|---|---|
| Opus part 1 | $204 | $4 ($3.45) | $200 |
| Opus parts 2 and 3 | $203 each | | $203 each |
| Neon's one part | $480 | $25 ($24.14) | $455 |
| The week, all in | $1,145 | $29 | $1,116 |

So the week and its pilots together stay inside $1,145. Later weeks go back to the usual limits by themselves.

A re-measure run in 2026-W52 or later has the same lower limits. Its ledger item names the day it runs, not the week it measures, so the code can't tell a late re-measure of 2026-W52 from one of a later week. Taking the amount off every time can only lower a limit.

The refusal that waited for the pilots is deleted.

## 4. A correction to pre-run change 12

Pre-run change 12 says Claude Code 2.1.354 gives Opus 5.6 a 1,000,000-token window. That is the size its results name. It works in 400,000, and shortens the conversation at 367,000. Its own report of the space in use, read on 2026-12-23 against a local fake API, says so. Every Opus arm gets the same, no Opus pilot prompt passed a fifth of that, and it is what a user of that version gets, so nothing changes in the setup.
