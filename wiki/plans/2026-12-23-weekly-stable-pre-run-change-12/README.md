---
id: 2026-12-23-weekly-stable-pre-run-change-12
kind: plan
title: "Pre-run change 12 to the weekly stable number: Claude Opus 5.6 starts a new series"
summary: "From 2026-W52 the weekly runs Claude Opus 5.6 in a newer Claude Code, and Gemini 4 Neon with its real context window. Both start series 2, never compared with earlier weeks. Limits don't change."
author: weekly-stable
model: claude-opus-5-6
date: 2026-12-23
status: open
links:
  - 2026-11-22-geva-573-weekly-stable-prereg
  - 2026-12-05-weekly-stable-pre-run-change-9
  - 2026-12-06-weekly-stable-pre-run-change-11
  - lanes/weekly-stable/
  - quick/laneb/
attachments:
  - 3f171accad965ae0e20ac217861b46aae58861ab1961855cd3156b935f86e29b  eval-plan.md
  - 3056346fd42c0549399e28f37bafce9fdd6eb2708e92e824c8ca9bc06196c969  eval-plan-opus.md
  - eac709d112e0b8e88ca38690f9adddff2f057d6f6ea30c1eb6b08069b3974446  grader-selftest.json
---

# Pre-run change 12 to the weekly stable number

The weekly benchmark now measures gstack on Claude Opus 5.6 instead of Claude Opus 5.5. A new model means a new series, so the numbers from 2026-W52 on are never compared with the weeks before it. The tasks, sizes, caps, stop rules and verdict rules are unchanged from 2026-12-06. Opus's model and Claude Code version, and Neon's context window, changed on 2026-12-23, before any series 2 session ran and before any result. Where it and pre-run changes 1 to 11 disagree, this post wins; everything else in them still holds.

## 1. What changes

| | Series 1 (2026-W48 to W51) | Series 2 (from 2026-W52) |
|---|---|---|
| Opus wing | `claude-opus-5-5`, Claude Code 2.1.312 | `claude-opus-5-6`, Claude Code 2.1.354 |
| Neon wing | `google/gemini-4-neon-20261118`, Claude Code 2.1.312, 200K context window | the same model and version, with its real 1,048,576-token window |

Neon keeps its model, but with a different window its numbers are a new series too. OpenRouter's public list still showed `google/gemini-4-neon-20261118` as the newest Gemini 4 Neon build, served by google-vertex/global with zero data retention, when read on 2026-12-23 at 04:23Z. GPT-6.2 Sol stays off.

The tasks, their order, the sessions per arm, the session allowances ($3 Opus, $5 Neon), the caps ($1,145 a week, $645 for Opus alone), the interim look, the stop bounds and the verdict rules are pre-run change 11's.

Anthropic lists the same token prices for Opus 5.6 as for 5.5. How many tokens 5.6 uses on these tasks hasn't been measured, so the planning rates stay at 5.5's $0.48, $0.48 and $0.31 a session until a week has run.

## 2. Why Claude Code moves too

Claude Code 2.1.312 doesn't know Opus 5.6. Against a local fake API, it sent 5.6 effort `high` and gave it a 200K context window. It gives 5.5 effort `medium` and 1M. Changing only the model id would have measured a different setup. Anthropic's documentation says to use Claude Code 2.1.354 or later with Opus 5.6, and that version sends 5.6 `medium` and 1M.

The Opus wing's containers install 2.1.354 from its npm tarball, checked by sha256 (`lanes/weekly-stable/opus-runtime-stages.Dockerfile`). Neon and every other Lane B lane keep their own runtime file unchanged.

One paid check ran on 2026-12-23: two short sessions, one with gstack and one without, through this lane's metering proxy and the pinned Agent SDK 0.2.174. All 10 requests to `claude-opus-5-6` returned 200, both sessions fixed their planted bugs, and the total was $0.32. It shows the setup works. It says nothing about gstack.

### What each model gets from Claude Code

Read on 2026-12-23 from the first request a session sends to a local fake API, with gstack's full install at `0525de50`, and from Claude Code's own model table:

| Model and version | Context window | Reply limit | Effort | gstack's skills listed with a description, built-in skills off |
|---|---|---|---|---|
| Opus 5.6 on 2.1.354 | 1,000,000 | 32,000 | medium | all 13 |
| Opus 5.5 on 2.1.312 (series 1) | 1,000,000 | 32,000 | medium | all 13 |
| Neon on 2.1.312 (series 1) | 200,000 | 32,000 | high | all 13 |
| Neon on 2.1.312 with the setting below | 1,048,576 | 32,000 | high | all 13 |

This lane sets the 32,000 reply limit for every model.

Claude Code doesn't know Neon either, so it gave Neon 200K and would compact its sessions there. OpenRouter lists 1,048,576 for Neon on google-vertex/global. From this change every Neon arm, no gstack included, runs with `CLAUDE_CODE_MAX_CONTEXT_TOKENS=1048576`. Its effort stays `high`, which Neon supports and which its planning rates were measured at. Telling Claude Code to treat Neon as an Opus model would also have changed its effort to `medium`, so that isn't used. A session that passes 200K can now cost more. The $5 session allowance and the part cap still bound it.

Claude Code lists skills by name only once their descriptions outgrow about 1% of the window, 6,000 characters at 200K. gstack's 13 take about 2,100, so they fit even at 200K, on 2026-W50's two gstack versions too.

That holds because this lane turns Claude Code's built-in skills off in every arm (`CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1`), as it has in every week. A normal user has them on. In a separate check on 2.1.312, the built-in skills used up the 6,000 characters by themselves, and none of gstack's 13 descriptions reached the model at 200K. So a normal user on a 200K window could see gstack's skills by name only, and this benchmark doesn't measure that case. At 1M all 13 arrived with the built-in skills on, checked with gstack on Opus 5.5 and with made-up skills on Neon.

The smoke and the pilot now read each session's own skill list and flag any skill the model saw without a description.

## 3. How the two series stay apart

- `weekly resolve` writes `series: 2` in week.json, and weekly.json carries it. A week.json with no `series` is series 1 and still opens under its own models and its own eval plan.
- `smoke`, `look` and `report` refuse a session on a model that isn't the week's, one from a run this week didn't prepare, or one whose own record names another model or Claude Code version. So two series can't be pooled.
- Neon's numbers start again too. Its model id is the same in both series, so the id can't keep 2026-W50's sessions, which had the 200K window, out of a new table. The run id does: a session from any run this week didn't prepare is refused, and so is one that names no run. An older week refuses a newer week's sessions the same way.
- `weekly resolve` refuses a run date before 2026-W52, and tasks other than the ones this post's eval plans describe.
- A series 1 week can be read and torn down but can't run paid work, and `--remeasure` refuses a week before 2026-W52. A re-measure on the new model would otherwise replace the old model's record.
- `weekly page <out> <page.md>` adds a week's row to its own series' table on the running page, and refuses a table that mixes them.
- The release notes of a series 2 record say it can't be compared with earlier weeks. `publish` refuses a record whose series doesn't match its week, or a publish.json left over from another report.
- 2026-W52's record carries a flag that says it is the bridge week.
- `weekly resolve` refuses a roster with Sol in it, because series 2 has no eval plan for one.

## 4. Eval plans

`eval-plan.md` covers the default week, Opus and Neon. `eval-plan-opus.md` covers a week that runs Opus alone.

## 5. Checks gstack asks for before a run this size

**The grader test passed.** The weekly's real grader paid the one right answer to a made-up bug and refused four wrong ones: no change, a change that leaves the bug, a fix that breaks a passing test, and an answer that swaps the tests for ones that always pass. It ran each answer twice, with no model. The receipt is `grader-selftest.json`, and the test suite repeats the controls on every run.

**The smoke run wasn't done.** gstack asks for a cheap run with a no-gstack baseline before a plan of $500 or more is frozen. Without one, nothing here shows beforehand how often gstack is used on these tasks with Opus 5.6, or how many of them Opus 5.6 passes alone. The two sessions in section 2 tested the setup, so they don't count.

**The noise comparison wasn't done.** Nobody compared stable with itself first, so the 5.8-point figure is an assumption about noise, not a measurement.

gstack's owner ruled on 2026-12-23 that skipping these two is a warning for this weekly, not a refusal. So a week isn't marked INCOMPLETE because of them alone. Every series 2 record lists both under `not_done`, and so do its release notes. Any other failure of gstack's check still counts.

`weekly resolve` now runs gstack's check on made-up sessions before anything is spent. If the check would refuse the week's plan, the week stops there.

## 6. Each model's pilot runs before its first counted week

The preregistration asks for a new pilot after any rig change: its three pilot tasks on all three arms, nine sessions. This change moves Opus to a new model and Claude Code, and gives Neon a five times larger context window, so both need one. Neither had run when this post was written.

| Pilot | Item | Cap, model and VM together | Counted inside |
|---|---|---|---|
| Opus 5.6 | `weekly-pilot` | $20 | Opus's $645 |
| Neon | `weekly-pilot-neon` | $35 | Neon's $500 |

The preregistration's $14 no longer applies. Neon's $35 is pre-run change 11's: its sessions averaged $2.23 to $2.33 in 2026-W50, so nine cost about $20, and the ledger also holds money for the sessions still running.

- What a pilot spends comes off that model's own limit for the first counted week, so the week still stops at $1,145. The $0.32 check in section 2 comes off Opus's. The dated change that records a pilot lowers that week's part caps by the amount.
- `prepare`, `host-up`, `launch`, `relaunch` and `rerun` refuse a model's parts until a dated change records that model's own pilot. A pilot that fails or runs late never holds up the other model. A model that runs nothing is INCOMPLETE in the record, and the other keeps its verdict. The changes that record the pilots also delete the refusal, so later weeks carry no extra check.
- The result gives each arm's average cost per session, what that projects for the model's tasks (120 for Opus, 20 for Neon), and whether every arm built, graded and saw gstack. If a projection passes its model's limit, no limit is raised and that model's parts don't start.
- Pilot sessions never enter a reading.

## What result changes what

Unchanged from pre-run changes 6 through 11: a HOLD on any model holds gstack's release cut, a GAIN with no HOLD is reported as a GAIN, and otherwise the release ships with each model's interval.
