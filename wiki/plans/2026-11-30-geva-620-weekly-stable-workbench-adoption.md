---
id: 2026-11-30-geva-620-weekly-stable-workbench-adoption
kind: plan
title: How the weekly stable number adopts the shared eval workbench
summary: "The weekly stable lane moves to the workbench's dated pricing, spend call and raw-output archive at its next pre-run change, between weeks, with its scorer frozen."
author: GEVA-620
model: anthropic/claude-opus-5-5
captain: GEVA-2
date: 2026-11-30
status: open
links:
  - 2026-11-22-geva-573-weekly-stable-prereg
  - 2026-11-29-geva-612-weekly-stable-pre-run-change-6
  - https://github.com/garrytan/gstack-evals/pull/485
---

# How the weekly stable number adopts the shared eval workbench

The weekly stable number (lanes/weekly-stable) moves onto the workbench's shared pricing, spend call and raw-output archive at its next planned pre-run change, and not before. Its scorer stays frozen, so every week's verdict reads the same way before and after the move and the week-to-week series stays comparable.

This note is the plan for that change (workbench plan v2, approval a-e15ecb9ef31f, section 5 step 6). The change itself is a dated pre-run change in wiki/plans, written and reviewed like pre-run changes 1 to 6, and it lands between weeks, never during one.

## What moves

**Pricing.** Today the lane plans each item from per-session rates in lanes/weekly-stable/pins.ts, and its metering proxy prices each call from src/runner/pricing/prices.ts. The per-session rates are planning numbers, not price rows, and they stay in the plan. Once dated price rows land in prices.ts (workbench step 3, not merged yet), the proxy prices each call at the row in force when the call was made, and a price change that falls inside a week shows up in that week's spend without anyone editing the lane.

**Spend.** Today each part opens and closes its own L1 ledger file through lanes/weekly-stable/plan.ts (approve, the launch guard, done). After the change, each part's lease goes through src/runner/spend.ts: admit at the part's worst case on its item, with the l1-ledger route pointing at that part's ledger file, and settle only from that file. The rules do not change: no session before the item's approval row, a cap stop is never rerun, and unknown spend counts at its reservation. The $645 week stop and each part's cap keep their values, so the launch guard still refuses the same launches.

**Archive.** Today step 10 copies each week's run records to the crew's private run store with sha256 manifests. After the change, step 10 runs `bun src/archive/cli.ts put` on each part's folder instead, so every transcript, diff and meter journal is encrypted to the archive's recipients and kept in the archive bucket with a manifest of digests. A failed upload fails the close step, never silently.

**Smoke.** `gstack-evals smoke --lanes weekly-stable` already runs on the lane's three arms keylessly (each arm's launcher spec and gstack setup, the paired reading over session rows). The change adds it to the steps before part 1's launch.

## What stays frozen

The reading does not move: lanes/weekly-stable/read.ts (the session rows, pairsOf, the clustered statistic, the look, the verdict and FLAG rules), the 130 frozen tasks, the arms and their tars, the models and allowances, and weekly.json's fields. The change touches only where money is admitted and settled, how calls are priced and where raw outputs are stored. A pre-run change that also edits the reading is a different change and starts a new series.

## How we check that the series is unbroken

Before the change merges, it re-reads the two newest stored week tables (the pilot's table counts while fewer than two weeks are published) with the new code and shows that report.txt, results.md and weekly.json come out byte-identical to the published ones. It also opens and settles one lease per part on a temporary ledger in a keyless dry run, as the lane's earlier pre-run changes did. If any output differs, the change does not merge.

## When

At the lane's next planned pre-run change after dated price rows land. If that change is due before step 3 merges, it takes the spend call and the archive then, and pricing follows at the next one.
