---
id: 2026-12-05-weekly-stable-pre-run-change-8
kind: plan
title: "Pre-run change 8 to the weekly stable number: pinned 120-task MultiLang v2 manifest, OpenRouter cost floor, Neon arm identities, and effort/v2 guards"
summary: "Pins a reproducible 120-task SWE-bench-Live/MultiLang v2 manifest by sha256, wires swerebench-multilang materialization, enforces OpenRouter max(token_cost, provider_cost_usd), and records Neon arms."
author: weekly-stable
model: google/gemini-4-neon
date: 2026-12-05
status: superseded
links:
  - 2026-11-22-geva-573-weekly-stable-prereg
  - 2026-11-22-geva-573-weekly-stable-pre-run-change-1
  - 2026-11-29-geva-612-weekly-stable-pre-run-change-6
  - 2026-11-30-geva-629-weekly-stable-pre-run-change-7
  - 2026-11-15-geva-538-skill-pack-h2h-prereg
  - lanes/weekly-stable/
  - quick/laneb/
attachments:
  - 8127a8ea9b6a19a8b670147fc84b06f2e901777180a40c02c948f37936688208  eval-plan.md
  - afe54f3918d98cf50357efb43291911bda6517eb6b04fc6f41f475033cd123a8  multilang-v2.py
  - 23161bf1c7bc254c2da0539713b152c341f9cd973aaf6a4f66a946278e036fd1  task-set-v2.json
---

# Pre-run change 8 to the weekly stable number

## What changes and why

This change prepares the weekly stable lane to run the 120-task SWE-bench-Live/MultiLang v2 task set (harness task-set key `swerebench-multilang`, pinned to `o-frame.json` dataset revision `eb09c2e5db6e4c5a95e01c903c8fd1d5da33c4f3`) and the feature-flagged Gemini 4 Neon wing safely once pilots and budget sign-off complete. No paid run starts here, and `NEON_ENABLED` stays `false` by default until pilots pass.

Where this post and pre-run changes 1 to 7 disagree, this post wins. Everything else in them still holds.

## 1. Pinned 120-task SWE-bench-Live/MultiLang v2 manifest

`task-set-v2.json` (sha256 `23161bf1c7bc254c2da0539713b152c341f9cd973aaf6a4f66a946278e036fd1`) is generated deterministically by `multilang-v2.py` from the repo's audited `SWE-bench-Live/MultiLang` frame (`wiki/plans/2026-11-15-geva-538-skill-pack-h2h-prereg/o-frame.json`, revision `eb09c2e5db6e4c5a95e01c903c8fd1d5da33c4f3`, sha256 `0ff9242877d6f721936a2c56ea1ce2c9f7f89eb03ca53060a8885bca25fb8dca`) and pinned in `lanes/weekly-stable/pins.ts` as `V2_TASKS`.

- **Population and stratification:** 120 `entry: "bug"` tasks across 8 non-Python languages (`c`, `cpp`, `csharp`, `go`, `java`, `js`, `rust`, `ts`), 15 tasks per language, spanning 93 distinct repositories across the 120 measured tasks (96 distinct repositories including the 3 uncounted pilot tasks), with at most 3 tasks per repository across all 123 tasks.
- **Zero v1 overlap:** 0 overlap with `s390-tasks.txt` (130 Python tasks), `tasks.txt` (v1 run and pilot tasks), or `excluded.txt` (60 excluded tasks).
- **Parts, look, and limits:** 3 balanced parts of 40 tasks (exact 5 tasks per language in each part), half-N interim look at 60 tasks (7 or 8 tasks per language), planned MDD `5.8` points (under the 15% pair-disagreement assumption with O'Brien-Fleming `zEnd = 1.977`, exact `5.753` points matching `plannedMddPoints(120) = 5.8`), `max_dropped: 12`, and `max_ungraded: { candidate: 36, stable: 36, none: 12 }`.
- **Pilot tasks:** 3 disjoint MultiLang bug tasks across 3 distinct languages (`gastownhall__beads-2992` Go, `agentgateway__agentgateway-2313` Rust, `surveyjs__survey-library-11137` TypeScript).
- **Materialization and payload verification:** `quick/laneb/runner/materialize-multilang.ts` (isolated from `quick/laneb/runner/materialize.ts` so remote `quick/laneb/` L1 hosts keep zero imports outside `quick/laneb/`) and `quick/laneb/runner/prepare-run.ts` support `TASK_SET=swerebench-multilang`, checking every task against `o-frame.json` (dataset `SWE-bench-Live/MultiLang` at revision `eb09c2e5db6e4c5a95e01c903c8fd1d5da33c4f3`), pinning container images to audited `linux/amd64` manifest digests, applying split in-source test patches (`fix-tests.patch` and `fix-source.patch`), enforcing report freshness through `lanes/outcome-skills/statemachines/testrun.ts`, requiring explicit `repo_dir`/`work_dir` (or Dockerfile `WORKDIR`) on `sm-unit.v1` units, capturing the starting base commit before agent execution so committed edits export cleanly, and requiring model-agnostic canonical payload digests pinned either directly in the manifest's `payload_digests` or via `--multilang-payload-pins` frozen in `week.json` / `pilot-task-set.json` (passed to `prepare-run.ts` as `MULTILANG_PAYLOAD_PINS` and `MULTILANG_PAYLOAD_PINS_SHA256`; bootstrap pins separately without creating a launchable job via `bun quick/laneb/runner/prepare-run.ts --export-multilang-pins <out.json>`). Existing `swerebench-r3a4`, `swebv-r3`, and `tb2` paths stay intact.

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
