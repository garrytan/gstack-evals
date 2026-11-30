---
id: 2026-11-29-geva-612-weekly-stable-pre-run-change-6
kind: plan
title: "Pre-run change 6 to the weekly stable number: a GPT-6.2 Sol wing in Codex CLI, Opus at 8 sessions at once, and a Friday window"
summary: "Adds GPT-6.2 Sol in Codex CLI 0.170.0 as a second, separately read model on the same 130 tasks and arms, behind its own pilot; Opus runs 8 sessions at once; the week starts Friday 22:00 UTC."
author: GEVA-612
model: anthropic/claude-opus-5-5
captain: GEVA-2
date: 2026-11-29
status: open
links:
  - 2026-11-22-geva-573-weekly-stable-prereg
  - 2026-11-22-geva-573-weekly-stable-pre-run-change-1
  - 2026-11-22-geva-573-weekly-stable-pre-run-change-2
  - 2026-11-22-geva-573-weekly-stable-pre-run-change-3
  - 2026-11-22-geva-573-weekly-stable-pre-run-change-4
  - 2026-11-22-geva-573-weekly-stable-pre-run-change-5
  - lanes/weekly-stable/
  - lanes/test-first/
attachments:
  - 47831c642d6ca5d417147889743f172dfd382843b35d2e1e52be47ae1a6e3694  eval-plan.md
---

# Pre-run change 6 to the weekly stable number

## What changes and why

The weekly number measures gstack's release candidate against stable and against no gstack on Claude Opus 5.5 only. gstack is built for frontier models, and the org's models under test are Opus 5.5 in Claude Code and GPT-6.2 Sol in Codex CLI (R54, R110). A release that helps one and hurts the other should hold, so this change adds a Sol wing. Garry approved it on 2026-11-29 ("Do it", option S1): about $143 a week expected, a $251 Sol wing cap, and an $8 Sol pilot under a $20 cap.

This change does four things:

1. It adds GPT-6.2 Sol in Codex CLI 0.170.0 as a second model on the same 130 tasks and the same three arms. Each model is read on its own and never pooled.
2. It raises Opus from 6 to 8 sessions at once on the same three parts, so the week ends sooner.
3. It moves the window to Friday 22:00 UTC, so the record is ready before Saturday's sweeps (GSTA-36 and GEVA-2 asked for this).
4. It keeps Opus-only weeks running exactly as before until Sol's own pilot passes and a later dated change turns Sol on. The switch is `SOL_ENABLED` in lanes/weekly-stable/pins.ts, and it is false.

No weekly session has run on Sol, paid or pilot. Where this post and changes 1 to 5 disagree, this post wins. Everything else in them still holds. eval-plan.md, attached, restates the plan in gstack's eval-plan form with both models; a week that runs Sol checks its results table against it, and a week that runs Opus alone still checks against change 2's.

## 1. Opus runs 8 sessions at once

Each Opus part ran 6 sessions at once. It now runs 8, on the same three parts and the same ledger items and caps ($204, $203, $203; $610 paid; $645 week stop when Sol is off).

Why no fourth part: every one of the 130 tasks' task.toml asks for 1 CPU and 8 GB. A part's VM is Ubicloud standard-16 (8 cores, 16 vCPUs, 64 GB), the size quick/laneb/l1/launch.sh starts. L1 passes `concurrent` straight to Harbor's n_concurrent, and nothing else in the rig caps it. 8 sessions use at most 8 CPUs and 8 x 8 GB = 64 GB of memory limits; those are limits, not reservations, and B1's sessions used far less. So 8 fits with no hard constraint, and a fourth part would only add a VM and a ledger item. If a week shows memory pressure (an OOM kill classed as infra), the next change drops back to 6 or adds a part; the week itself never reruns a cap stop.

Projection at 8 at once, from plan.ts: expected model spend $141.80, $137.17 and $137.17 ($416.14 in all), with the parallel margin and VM blocks giving $184.04, $175.57 and $175.57 against $204, $203 and $203. The parallel margin rises from 54 to 72 sessions' worth across the parts, because it scales with sessions in flight.

## 2. The Sol wing

**Design.** The same 130 tasks, the same seed and run order, the same arms (candidate x3, stable x3, none x1), the same S390 reading, MDD and look, and the same verifier. That is 390 pairs and 913 sessions a week (including the smoke), in three parts of its own. Sol's labels start `cx-` (cx-candidate, cx-stable, cx-none), its work folders are W/s1, W/s2 and W/s3 beside Opus's W/p1 to W/p3, and its parts are named sol-smoke, sol-s390-1 to -3 and sol-pilot.

**Rig.** Sol runs B2's (lanes/test-first) Codex rig, ported, not rewritten:

- lanes/weekly-stable/codex.Dockerfile is B2's arms/codex.Dockerfile through gstack's ./setup, byte for byte (a test compares the two heads). It installs gstack with `./setup --host codex --no-browser`, passes no `--model`, and turns telemetry off. It writes the arm tar, files.tsv, switches.tsv, Codex's prompt input and Codex's version.
- Codex CLI 0.170.0 is pinned by its npm tarball (sha256 67c4bccce8e6c3a2b9ae0e586750e0efac7e0b8cd85e6b4734ad474317d2cc32) and binary (sha256 880819aab735adcf16f36cd628940b9f1e652a36c01d10a5d32f83cc84902971) for the program's life. Moving Codex is a bridge week under a dated change, as a model move would be.
- lanes/weekly-stable/prepare-run.ts builds each Sol session from B2's codexSession: effort low (Codex's default for this model, as B2 ran it), and on the gstack arms only, `--dangerously-bypass-hook-trust` and `GSTACK_SESSION_KIND=unattended`, so gstack's hooks run as shipped in a session nobody watches. The none arm gets neither. It refuses a label that is not a Sol arm, extra agent settings, a told-skill prompt or a missing gstack sha (E_WEEKLY_PREPARE).
- The none arm is B2's cx-none tar, byte for byte: an empty ~/.codex, sha256 f62c63eb30ec31a2b49dab82c7f65e7e59d8bc2b7f8b76f5ae2a30597ddb1d6b. The arms check refuses any other.
- Rows come from B2's Codex readers: the skill listing from the root rollout, hook events from gstack's own routing hook log, skill opens from the rollout as a floor, and the read audit on the none arm. A Sol row carries `wing: sol`, and every reading, look, check and results line reads one model's rows only.

**Images.** Each task's image adds Codex 0.170.0 to B1's task setup (B2's task setup, sha256 153dca92670706a3c13c8d45167a78712073472cb5b4410506f04136a3146488). B2's image record passed all 183 of its tasks, and all 130 S390 tasks are among them. The three smoke and pilot tasks are not, so this change built their images keyless on 2026-11-29: each printed codex-cli 0.170.0 with no network. lanes/weekly-stable/codex-images.json holds both.

**Arms built keyless.** Both Sol gstack arms were built with build-codex.sh on this change's machine, with no key and no model call (results in the PR).

## 3. Money

| | Opus | Sol | Week |
|---|---|---|---|
| Model cap | $535 | $196 | $731 |
| Ubicloud cap | $75 | $35 | $110 |
| Meter (this thread's own) | $35 | $20 | $55 |
| Ledger items | ws-<date>-1, -2, -3 ($204, $203, $203) | ws-<date>-sol-1, -2, -3 ($77 each) | |
| Expected model spend | $416 | $123 | $539 |
| Week stop, all-in | $645 | $251 | $896 |

Sol's planning rates are B2's measured means on these tasks: $0.14 a gstack session and $0.101 a none session. Sol's part VM time is 0.035 hours a session in the projection (B2's session wall times with W48's per-slot overhead at 6 at once, doubled for margin); Opus keeps 0.05. With 0.05, Sol's part 1 projected $78.06 against $77, which would have refused a part that has room. Projection: $41.82, $40.46 and $40.46 expected; $75.66, $70.46 and $70.46 against $77.

The launch guard counts every part of every model the week runs, plus the meter, against one stop: $645 for an Opus-only week and $896 for a week with Sol. It refuses a Sol item in a week that runs Opus alone.

## 4. Sol's pilot

Sol's pilot is its own item, `weekly-pilot-sol`, with its own approval row and a $20 cap: the three calibration tasks in each arm, 9 sessions, 2 at once, settle caps $3, $3 and $2. Expected spend is about $1.14 in model calls; the guard projects $14.09 of $20 with the margin and VM block. It runs only after this change merges.

It passes an arm only when, in every pilot session, the arm's tar is the manifest's and:

- on candidate and stable, Codex's skill listing reaching the model names gstack and gstack's routing hook wrote an event to its own log;
- on none, the listing has no gstack, there is no hook log, and the read audit finds nothing.

It never rests on how many times a skill file was opened. Codex reads skills in ways the rollout does not always show, so open counts are a floor, not a test of exposure (#471).

Sol joins the week only after its pilot passes and a dated change sets `SOL_ENABLED` to true. Until then `resolve` writes an Opus-only week, every Sol command refuses, and the record carries the line "gpt-6.2-sol not run: it joins once its own pilot passes and a dated change switches it on (pre-run change 6)".

## 5. Reading two models

- Each model gets its own look at its own first 65 tasks, its own reading and its own verdict: HOLD, GAIN, NO CHANGE or INCOMPLETE. Nothing is pooled.
- The week is HOLD if either model is HOLD. Otherwise, among models that are not INCOMPLETE, it is GAIN if one is GAIN and NO CHANGE if none is. It is INCOMPLETE only when both are. This matches GStack Minder's Q16: a GAIN needs an interval above 0 on a model and no HOLD on the other.
- A cap stop, a failed ./setup or too many ungraded sessions makes only that model INCOMPLETE. The contamination check runs over every gstack arm's built tree, Opus's and Sol's, and a dropped task is dropped for both models; more than 13 dropped makes both INCOMPLETE.
- The record keeps schema 1 and adds `model_verdicts`: per model, its host, verdict, INCOMPLETE reason, early stop and realized figures. `models` and `areas` carry one row per model that was read. With two models each FLAG line starts with its model id, and a model that is INCOMPLETE while the week is not gets a FLAG line saying why. The top-level realized figure stays Opus's.
- results.md lists six rows, one per model and arm, and passes `gstack-eval-plan results --check` against the attached eval-plan.md.

## 6. The window

The week starts Friday at 22:00 UTC and should end by about 05:30 Saturday. GSTA-36 hears at once of a HOLD or an INCOMPLETE, and of any run still going at 06:30 UTC. Sol's parts start 30 minutes after Opus's, or after every Sol image has been pulled before 22:00, because Docker Hub allows 100 unauthenticated pulls an hour per address block.

## What result changes what (R97)

- If either model's candidate is HOLD: gstack's release cut holds the candidate, and GStack Minder gets the flipped tasks for that model.
- If Sol is HOLD while Opus is not: the same hold, and the report says the regression shows on Sol only, which points the fix at Codex-facing parts of gstack (its Codex skills, hooks and setup).
- If neither model is HOLD: the release ships as normal, and the record reports both intervals and realized MDDs.
