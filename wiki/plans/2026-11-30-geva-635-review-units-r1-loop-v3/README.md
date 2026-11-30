---
id: 2026-11-30-geva-635-review-units-r1-loop-v3
kind: plan
title: "Quick look loop review-units-r1 (v3): $5.50 session allowance and per-arm baseline seeding after v2 live smoke"
summary: "Supersedes v2 after $1.55 smoke hit E_ALLOWANCE at $0.76-$0.79; raises session_allowance_usd to $5.50 with per-arm baseline seeding under the $100 cap."
author: GEVA-635
model: google/gemini-4-neon
captain: GEVA-2
date: 2026-11-30
status: open
supersedes:
  - 2026-11-30-geva-635-review-units-r1-loop-v2
links:
  - 2026-11-30-geva-635-review-units-r1-loop-v2
  - 2026-11-30-geva-633-review-units-r1-loop
  - scripts/workbench/review-units-grader.ts
  - tests/workbench/review-units-grader.test.ts
  - src/workbench/loop.ts
  - src/workbench/ops.ts
  - src/workbench/arms.ts
  - lanes/review-noloss/suites/gsta167-14pr.json
  - 2026-11-01-geva-89-stacks-round-1-review-results
  - 2026-11-02-geva-175-r2-full-review-results
attachments:
  - b47675b65d0c94f29b1f17ed3791f36a66ac7ac005dbd67a74a499c69190f361  loop.json
---

# Quick look loop review-units-r1 (v3): $5.50 session allowance and per-arm baseline seeding after v2 live smoke

This post supersedes [2026-11-30-geva-635-review-units-r1-loop-v2](../2026-11-30-geva-635-review-units-r1-loop-v2/README.md) after the v2 live smoke gate stopped try 0 before the 14-unit grid spent anything. All v2 preflight fixes, the 14 public `gsta167-14pr` dev units (`#3596` first), the 30 frozen sealed held-out digests, the hardened deterministic `review-units-grader.ts`, the tightened `review-army.md` `Read` exposure regex, the try-1 four-line `review/SKILL.md` candidate edit, and the approved $200 paid cap (`a-e15ecb9ef31f`, $198.45 remaining) carry over unchanged.

## Quick look

Question: Does a candidate edit to gstack's review/SKILL.md raise deterministic blocker recall on the 14 public gsta167 dev units, against the current best and a no-gstack arm, on Claude Opus 5.5 in Claude Code?
Decision: A keep makes the edit the loop's new best and a candidate for a preregistered held-out run; a revert or an inconclusive try drops the edit and the next try starts from the current best.
Stop rule: keep if ci_low > 0
Paid cap: $100
Days: 1

## Why v2 stopped at live smoke ($1.55 spent, $0 grid spend)

On clean `main@605f745e230e0d649d7710a946615bf03d048450` (lease `loop-review-units-r1.0002.ffecd0`, $4.00 reserved, $1.547941 settled, 0 unknown calls), both live smoke sessions (`candidate` and `best` at `garrytan/gstack@4f96df4d` on `garrytan/gstack#3596@0be7c3d44339`, Claude Opus 5.5 in `claude 2.1.314`, `--no-voice`, `--test garrytan/gstack=true`) stopped with HTTP 402 `E_ALLOWANCE`:

| Arm | Requests | Turns | Wall s | Committed USD | Refused call worst-case | Reason |
|---|---|---|---|---|---|---|
| `candidate` | 8 | 10 | 75.5 | $0.792708 | $1.240875 | `$0.792708 + $1.240875 = $2.0336 > $2.00` |
| `best` | 11 | 13 | 65.7 | $0.755233 | $1.245535 | `$0.755233 + $1.245535 = $2.0008 > $2.00` |

At `4f96df4d`, `review/SKILL.md` (985 lines plus 65 installed skill descriptions) sends 70,806 input tokens on Turn 1 ($1.0168 worst-case reservation: $0.3614 at $5/MTok cache write plus $0.6554 for `DEFAULT_MAX_OUTPUT_TOKENS = 32,768` at $20/MTok) and grows to ~114k input tokens ($1.24+ single-call worst-case reservation) by turns 9 to 12. Under a $2.00 slot allowance, actual spend caps at ~$0.75 per session, killing both sessions in Step 1 before Step 2 (`checklist.md`) or Step 4.5 (`review-army.md`). `compare try` caught the failure at the smoke gate (`E_TRY_SMOKE`) and spent $0.00 on the grid.

Under the original single-lease try-0 check in `src/workbench/loop.ts` (`(2 + 3 * 14) * allowance <= $100`), 14 tasks capped `session_allowance_usd` at $2.27 (~$1.02 actual headroom), while shrinking tasks to admit a $5.00+ allowance broke the 0.25 per-try MDD check.

## Changes in v3 (Option B at $5.50 session allowance)

1. **`session_allowance_usd: 5.5` and `smoke_session_usd: 3.5`.** After the ~$1.25 per-call proxy reservation, $5.50 provides ~$4.25 of real spend headroom per session, above Stacks R1's $1.02 mean ($2.90 max) and R2's $3.36 mean ($3.18 median).
2. **`baseline_seeding: "per-arm"` in [loop.json](loop.json).** `src/workbench/loop.ts` and `src/workbench/ops.ts` split only try 0 (the uncached A/A baseline-seeding try) into sequential per-arm steps while enforcing strict R112 ($100) total-try sizing on every non-A/A try:
   - Steady-state tries 1 to 20 (`1 smoke + 14 candidate`): `15 * $5.50 = $82.50 <= $100.00` (any non-A/A try with >1 uncached arm refuses before spending with `E_LOOP_TRY_CAP`).
   - Uncached try 0 smoke (`candidate` + `best` on `#3596`): `2 * $5.50 = $11.00 <= $100.00`.
   - Uncached try 0 grid arms (`none`, `best`, `candidate` sequentially, each in its own step directory `grid-claude-<arm>` under its own settled lease): `14 * $5.50 = $77.00 <= $100.00` each (frozen seeding lease sum `$242.00`, expected seeding spend `$154.00` checked at `compare open` against the ledger's remaining balance).
3. **Budget headroom inside the existing $200 cap ($198.45 left).** Counting the standalone Tier 1 smoke first (2 gstack sessions, $11.00 lease, ~$6.72 at R2's $3.36 mean) plus try 0 (2 smoke + 28 gstack grid sessions at ~$3.36 plus 14 plain Opus `none` sessions at ~$0.38 = ~$106.12), combined spend before try 1 is ~$112.84, leaving ~$85.61 on `loop-review-units-r1`. Try 1's $5.50 smoke lease (~$3.36 actual) then leaves ~$82.25, admitting try 1's $77.00 candidate grid lease (~$47.04 actual) with ~$35 spare. Because try 1's grid lease needs $77.00 left after try 1 smoke (so total spend across standalone smoke, try 0, and try 1 smoke must stay at or under $121.45, about $3.52 per gstack session at $0.38 for `none`), if standalone smoke or try 0 settles leaving under $82.50 before try 1, stop cleanly before starting try 1 and report to the owner rather than triggering a cap stop mid-try.
4. **Live verification order after merge.** Run live `#3596` smoke first at the $11.00 lease (`gstack-evals smoke --tier 1 --loop <dir> --run`) to verify completed single-session cost, clean JSON parse, `opened: true`, and `review-army.md` exposure before running try 0 and try 1.

## Carried-over frozen items

- **Dev slice (14 units, `gsta167-14pr`):** identical tasks and digests to v2 (`#3596` first; MDD 0.225 at SD 0.30, below the 0.25 decision effect).
- **Sealed held-out slice (30 units):** identical 30 SHA-256 digests in [loop.json](loop.json), 0 overlap with `gsta167-14pr`, bodies frozen solely in private Drive (SHA-256 `fee4c9de0319756b96c562d35c39a004efcae2208403ca461dcb2356478fe2b5`).
- **Deterministic grader:** `scripts/workbench/review-units-grader.ts` pinned at SHA-256 `9ab8b1f9ec03d97df793a8b33859470d16ab67d9a420cc431d95319d3d426e0d`.
- **Try-1 candidate edit:** the same four-line severity-promotion edit in `garrytan/gstack` `review/SKILL.md.tmpl` (regenerated into `review/SKILL.md`, local clone only, never pushed).

## Before running live smoke and try 0

Only two run-time fields remain as `FILL:` in [loop.json](loop.json):

1. `runner.evals_sha`: set to the merged commit on `garrytan/gstack-evals` `main` once this PR lands.
2. `runner.sources[0]`: set to `garrytan/gstack=<absolute path to the local full clone>`.

No paid session runs until this PR merges and the Captain gives go-ahead with the merged `evals_sha`.
