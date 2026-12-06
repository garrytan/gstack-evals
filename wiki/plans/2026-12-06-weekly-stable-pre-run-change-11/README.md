---
id: 2026-12-06-weekly-stable-pre-run-change-11
kind: plan
title: "Pre-run change 11 to the weekly stable number: switch default wings to Opus 120 and Neon 20-task stratified MultiLang v2 slice at $1,145/wk"
summary: "Turns Sol off by default and enables OpenRouter Neon on a frozen 20-task stratified MultiLang v2 slice (3+3+1, $5 allowance, 1 part, $500/wk) beside 120-task Opus ($645/wk) at $1,145/wk total."
author: weekly-stable
model: google/gemini-4-neon
date: 2026-12-06
status: open
links:
  - 2026-11-22-geva-573-weekly-stable-prereg
  - 2026-11-29-geva-612-weekly-stable-pre-run-change-6
  - 2026-11-30-geva-629-weekly-stable-pre-run-change-7
  - 2026-12-05-weekly-stable-pre-run-change-9
  - 2026-12-06-weekly-stable-pre-run-change-10
  - lanes/weekly-stable/
  - quick/laneb/
attachments:
  - 4716ecc86922a8e4eb98bbb629c496d6669ab6e7c4d281c3e4d34b8985380e6d  eval-plan.md
  - 8d8611619a964640773c23bf4a0b4219e60f6eb1dd7a2421537f5d33cb4b2db7  neon-20-slice.py
  - ed2c90eae9a6a85b44b1d25488f791fd5e6f02ef0ba9e3b27e4ca33e410751de  task-set-v2-neon-20.json
---

# Pre-run change 11 to the weekly stable number

## What changes and why

Post-change-10 piloting of Gemini 4 Neon on OpenRouter (`google/gemini-4-neon-20261118` via `google-vertex/global` ZDR) restored solve rate to 4 of 7 graded sessions (57.1%) with 93.2% prompt-cache hit rate, while measuring $2.01/session pooled mean ($2.0845 candidate, $1.9058 stable, $2.0676 none) because output and reasoning tokens dominated spend ($15/MTok). Six of eight sessions still hit the $3 session allowance once context grew, so untruncated Neon runs need a $5 session allowance. At $2.01+/session, a 40-task 3+3+1 Neon slice (283 sessions) exceeds the $500/wk Neon stop.

Pre-run change 11 switches the default weekly roster to Claude Opus 5.5 on all 120 MultiLang v2 tasks ($645/wk stop) plus OpenRouter Gemini 4 Neon on a frozen 20-task language-stratified MultiLang v2 subset at full 3+3+1 replication ($500/wk stop, $1,145/wk combined stop), and turns GPT-6.2 Sol off by default. Where this post and pre-run changes 1 to 10 disagree, this post wins. Everything else in them still holds.

## 1. Default weekly wings and backward compatibility

- `lanes/weekly-stable/pins.ts` sets `SOL_ENABLED = false` and `NEON_ENABLED = true`, with both `SOL_ENABLED` and `NEON_ENABLED` environment overrides preserved (`solEnabled()`, `neonEnabled()`). Default `weekModels()` returns `["opus", "neon"]`.
- Existing resolved weeks carrying `sol` or `v1` keep their recorded `models` and `task_set` unchanged; `SOL_ENABLED=true` re-enables Sol explicitly whenever needed. Zero counted weeks ran Neon prior to this change (only the 9-session pilot), so no historical 3-part Neon week exists.
- `weekly.json` omits the Opus-only pending-Sol notice (`SOL_LINE`) on Opus+Neon weeks (preserving it only on Opus-alone weeks), since Neon is the active second wing.
- `resultsCheck()` selects this bundle's `eval-plan.md` (6 arms: Opus + Neon) when a week runs `["opus", "neon"]`, preserving pre-run change 9 for 3-model weeks, pre-run change 6 for Opus+Sol, and pre-run change 2 for Opus alone.

## 2. Frozen 20-task language-stratified MultiLang v2 slice for Neon

- `neon-20-slice.py` deterministically draws 20 tasks strictly from pre-run change 9's pinned 120-task `task-set-v2.json` (sha256 `de85339f50f612d3d9131e9c9fb5bfef6329812694b78eb0e01a86e5c8f71c8a`), deduplicating on canonical repository identity via the frozen `o-licences.json` `name_with_owner` table so renamed organizations never collide, covering all 8 non-Python languages (`c: 1`, `cpp: 1`, `rust: 2`, `js: 2`, `ts: 2`, `java: 3`, `csharp: 4`, `go: 5`) across 20 distinct canonical repositories with zero overlap with the 3 pilot tasks.
- The first 10 tasks form a balanced half-N interim look (`c: 1`, `cpp: 0`, `rust: 1`, `js: 1`, `ts: 1`, `java: 2`, `csharp: 2`, `go: 2`). Because every slice task is a member of pre-run change 9's 120-task manifest, existing MultiLang unit tarballs and `multilang-payload-pins.json` digests work unchanged with zero task rebuilds.
- Proportional integrity gates pinned in `task-set-v2-neon-20.json` (sha256 `ed2c90eae9a6a85b44b1d25488f791fd5e6f02ef0ba9e3b27e4ca33e410751de`): `parts: 1`, `look_tasks: 10`, `max_dropped: 2`, `max_ungraded: { candidate: 6, stable: 6, none: 2 }`, `mdd_points: 14.2` (scaled from v2's 5.8 points; Change 1's direct formula gives 14.1), preserving full `pass^3` reliability reporting.

## 3. Neon execution bounds, 1-host layout, and cap sizing ($500/wk)

- `MODELS.neon` and `quick/laneb/config/cells.weekly-neon.json` raise `allowanceUsd` / `session_cap_usd` to `5`, set `concurrent: 4` (1 `standard-4` host, $20 max open-session reserve), and pin measured pilot arm rates `{ candidate: 2.09, stable: 1.91, none: 2.07 }`.
- Neon runs as **1 host item** (`ws-<date>-neon-1`, work dir `n1`, `PART_CAPS.neon = [480]`, `WEEK_CAPS.neon = { model: 465, ubicloud: 15, meter: 20 }`), split inside that single host and ledger into three sequentially launchable parts: `neon-smoke` (3 pilot candidate sessions), `neon-s390-1` (first 10 tasks = 70 sessions, exact half-N look), and `neon-s390-2` (remaining 10 tasks = 70 sessions). `paidGate` blocks launching `neon-s390-2` until `weekly look --model neon` records `CONTINUE`, so an O'Brien-Fleming `STOP` halts before spending the second half while still avoiding a second host's $20 parallel reserve and pooling variance under one $480 cap.
- Budget math (143 sessions = 3 smoke + 70 first half + 70 second half):
  - Central expected model spend: $287.67 at rounded planning rates ($287.03 at raw pilot means).
  - Launcher projection: $287.67 model + $20.00 parallel reserve + $14.88 VM/host reserve ($2.40 smoke + $2.40 first half + $2.40 second half + $7.68 host TTL) = $322.55 against the $480 paid cap ($157.45 headroom).
  - Sizing check (`1.35x model + parallel reserve + VM + meter`): `1.35 * 287.67 + 20 + 15 + 20 = $443.35 <= $500` ($442.49 at raw pilot means), leaving $56.65 to $57.51 of buffer for untruncated session uplift under the $5 allowance.
  - Combined weekly stop: Opus $645 ($610 paid + $35 meter) + Neon $500 ($480 paid + $20 meter) = **$1,145/wk**.
- `NEON_PILOT` updates to `capUsd: 35` and `settleCaps: { candidate: 9, stable: 9, none: 9 }` (keeping `concurrent: 2`). At `allowanceUsd = 5`, L1's pilot launch guard projects $14.16 (7 expected sessions) + $10.00 (last pair at $5) + $2.40 (VM block) + $4.80 (host TTL) = $31.36, so $35 passes the launch guard cleanly and completes all 9 sessions without hitting the batch cap.

## 4. Per-model task-slice wiring

- `weekly resolve` archives `task-set-neon.json` beside `task-set.json` and records `model_task_sets.neon` in `week.json` whenever Neon runs on pre-run change 9's pinned v2 manifest (or an explicit 1-part `--neon-task-set-file`). With `NEON_ENABLED=true`, `weekly resolve` fails closed on `v1` or on un-sliced custom `v2` manifests so Neon never projects a full base list into its single $480 part (set `NEON_ENABLED=false` to resolve `v1`).
- `taskSetForModel()` supplies Opus's 120-task spec (`p1..p3`) and Neon's 20-task spec (`n1`) independently across `plan`, `guard`, `prepare`, `smoke`, `look`, `report`, and `paidGate`, evaluating contamination drops against each model's own run list so Opus-only drops never falsely block Neon.

## What result changes what

Unchanged from pre-run changes 6 through 10:

- If any model's candidate is HOLD, gstack's release cut holds the candidate and receives the flipped tasks for that model.
- If no model is HOLD and at least one model is GAIN, the record reports GAIN and the release ships.
- Otherwise the release ships as normal with per-model intervals and realized MDDs.
