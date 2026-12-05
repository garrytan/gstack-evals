---
id: 2026-12-05-weekly-stable-pre-run-change-8
kind: plan
title: "Pre-run change 8 to the weekly stable number: pinned 120-task MultiLang v2 manifest, OpenRouter cost floor, Neon arm identities, and effort/v2 guards"
summary: "Pins a reproducible 120-task SWE-rebench MultiLang v2 manifest by sha256, wires swerebench-multilang materialization, enforces OpenRouter max(token_cost, provider_cost_usd), and records Neon arms."
author: weekly-stable
model: google/gemini-4-neon
date: 2026-12-05
status: open
links:
  - 2026-11-22-geva-573-weekly-stable-prereg
  - 2026-11-22-geva-573-weekly-stable-pre-run-change-1
  - 2026-11-29-geva-612-weekly-stable-pre-run-change-6
  - 2026-11-30-geva-629-weekly-stable-pre-run-change-7
  - 2026-11-15-geva-538-skill-pack-h2h-prereg
  - lanes/weekly-stable/
  - quick/laneb/
attachments:
  - fdaf9db19457b8bcaf632ad572b84e602029c8678075af99b360d7820e1068e8  eval-plan.md
  - 7f0556816e53262d7dd3dc075b54f01815de731a00d0ac9c4a6bfa7f6f4c3605  multilang-v2.py
  - a0daf8603e6f71fe8d631d2eea7c8e78560f6203980acfd0585da15d2f8d4b2c  task-set-v2.json
---

# Pre-run change 8 to the weekly stable number

## What changes and why

This change prepares the weekly stable lane to run the 120-task SWE-rebench MultiLang v2 task set and the feature-flagged Gemini 4 Neon wing safely once pilots and budget sign-off complete. No paid run starts here, and `NEON_ENABLED` stays `false` by default until pilots pass.

Where this post and pre-run changes 1 to 7 disagree, this post wins. Everything else in them still holds.

## 1. Pinned 120-task SWE-rebench MultiLang v2 manifest

`task-set-v2.json` (sha256 `a0daf8603e6f71fe8d631d2eea7c8e78560f6203980acfd0585da15d2f8d4b2c`) is generated deterministically by `multilang-v2.py` from the repo's audited MultiLang frame (`wiki/plans/2026-11-15-geva-538-skill-pack-h2h-prereg/o-frame.json`, sha256 `0ff9242877d6f721936a2c56ea1ce2c9f7f89eb03ca53060a8885bca25fb8dca`) and pinned in `lanes/weekly-stable/pins.ts` as `V2_TASKS`.

- **Population and stratification:** 120 `entry: "bug"` tasks across 8 non-Python languages (`c`, `cpp`, `csharp`, `go`, `java`, `js`, `rust`, `ts`), 15 tasks per language, across 96 unique repositories with at most 3 tasks per repository across all 123 tasks (120 run plus 3 pilot).
- **Zero v1 overlap:** 0 overlap with `s390-tasks.txt` (130 Python tasks), `tasks.txt` (v1 run and pilot tasks), or `excluded.txt` (60 excluded tasks).
- **Parts, look, and limits:** 3 balanced parts of 40 tasks (exact 5 tasks per language in each part), half-N interim look at 60 tasks (7 or 8 tasks per language), planned MDD `5.7` points (under the 15% pair-disagreement assumption; O'Brien-Fleming `zEnd = 1.977` yields 5.75 points, so 5.7 points is the conservative warning threshold), `max_dropped: 12`, and `max_ungraded: { candidate: 36, stable: 36, none: 12 }`.
- **Pilot tasks:** 3 disjoint MultiLang bug tasks across 3 distinct languages (`gastownhall__beads-2992` Go, `agentgateway__agentgateway-2313` Rust, `surveyjs__survey-library-11137` TypeScript).
- **Materialization:** `quick/laneb/runner/materialize.ts` and `quick/laneb/runner/prepare-run.ts` support `TASK_SET=swerebench-multilang`, checking every task against `o-frame.json` and pinning every container base image to its audited `linux/amd64` manifest digest. Existing `swerebench-r3a4`, `swebv-r3`, and `tb2` paths stay intact.

## 2. Gemini 4 Neon arm identities and OpenRouter settlement floor

Before `NEON_ENABLED` flips to `true`, this change pins the Neon wing's arm identities in `eval-plan.md` and closes the OpenRouter settlement gap in `quick/laneb/runner/proxy.ts`:

- **Arm identities:** `google/gemini-4-neon-20261118#candidate`, `google/gemini-4-neon-20261118#stable`, and `google/gemini-4-neon-20261118#no-gstack`, routed through OpenRouter (`google-vertex/global`, `zdr: true`, `data_collection: "deny"`) in Claude Code, sharing Claude Code's built arm tars and unpinned eval-subject-immune agent (`laneb_weekly.py`).
- **Settlement floor:** On OpenRouter routes, `quick/laneb/runner/proxy.ts` now settles every request at `max(token_cost, provider_cost_usd)` (and raises incomplete-request worst-case charges when a reported `provider_cost_usd` exceeds the worst-case bound), matching the workbench metering proxy so upstream OpenRouter pricing drift or provider surcharges cannot under-record spend. Non-OpenRouter routes stay unchanged.
- **Default state:** `NEON_ENABLED` remains `false` in `lanes/weekly-stable/pins.ts` until W50 pilots and budget sign-off pass.

## 3. Effort and v2 manifest guards

- `tableGate` validates graded Sol row efforts against the week's pinned `sol_effort` before `look()` or `report()` accepts a table, and `weekly table --week` refuses configs whose `expectedEffort` conflicts with `week.json`.
- `reading()` requires an explicit `effort` field on graded Sol rows for high-effort weeks while preserving backwards compatibility for historical low-effort weeks, and `owed()` threads week-bound `sol_effort` so historical low-effort retries verify against `low`.
- `loadTaskSetFile()` accepts pool-validated `tb2` slugs and `_interface` ids, caps `max_dropped` so at least 3 tasks remain across the 3 parts, `weekRecord()` publishes `vs_none` only when at least 1 baseline pair grades, and `pilot-report --work` cross-checks `plan.inputs["week:task_set"]` and `plan.inputs["week:task_set_sha256"]` even when `pilot-task-set.json` was not written before a crash.

## What result changes what (R97)

Unchanged from pre-run changes 6 and 7:

- If any model's candidate is HOLD, gstack's release cut holds the candidate and receives the flipped tasks for that model.
- If no model is HOLD and at least one model is GAIN, the record reports GAIN and the release ships.
- Otherwise the release ships as normal with per-model intervals and realized MDDs.
