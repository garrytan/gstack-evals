---
id: 2026-12-08-core-slice-caps-judge-stages
kind: decision
title: "Output caps, the judge's JSON reply, stop sub-codes and stages of a shared budget: what was decided and why"
summary: "A session cap ends a trial as incomplete:output_cap, never a ledger cap stop. A bad judge reply gets one metered retry. Stages share one line item under one atomic check."
author: core-slice
model: anthropic/claude-fable-5-2
date: 2026-12-08
status: done
links:
  - docs/skill-eval.md
  - docs/budget-ledger.md
  - docs/adapters.md
  - src/trial/stop-codes.ts
  - src/runner/ledger/local.ts
  - src/runner/proxy/metering-proxy.ts
  - src/adapters/judge.ts
  - tests/compat/runner-imports.test.ts
---

We learned that one flat "incomplete" hides why a trial stopped, and that a reasoning model with no output cap can spend several times what the plan priced. You should read a run's `STOP_SUBCODES` line before its pass rate, and you should run a capped model under both caps.

## What was decided

**Two output caps per session, enforced at the proxy slot.** The per-request cap clamps a request and never refuses it. It may not be set under 16384, because below that a reasoning model can return an empty answer after spending its whole budget on reasoning. The session cap counts output and reasoning tokens of settled calls and refuses the next request before it is sent. A stream in flight is never cut. Defaults live in a code table, with Gemini 4 Neon at 28672 and 80000, and the model policy file is unchanged.

**A session cap stop is not a budget stop.** It has its own code, `E_OUTPUT_CAP`, and ends the trial as `incomplete:output_cap`. The ledger records no `CAP_STOP`, the run goes on, and the next session starts with a fresh count. A budget stop means the money ran out. A cap stop means one session talked too much. Mixing them would stop whole runs for one runaway session.

**Caps join the cache key only when a session has them.** Every session without caps keeps the shape of the key it had. The adapter's own digest is part of every key and it changed here, so a session journaled before this change still stops a resume with `E_CACHE_STALE` until it is repaired.

**The judge answers in JSON and gets one retry.** The retry is metered, names the fault, and quotes nothing from the bad reply. Nothing else is retried: not a cap stop, a provider error, a timeout, an ambiguous send, or a reply the provider marks refused or filtered. A second bad reply drops the judgment as `incomplete:judge_format`. A valid `cant_tell` is an answer, not a fault. The older one-line verdict still reads.

**Ten stop sub-codes, published only as counts.** A run prints one `STOP_SUBCODES` line and the verdict carries the same aggregate. It names no task, arm or cell, so a run on sealed tasks can publish it. Raw judge text stays in a private diagnostics folder that the mirror never copies.

**Stages share one line item.** `--stage <name>` runs a call as a named stage of the item's budget, and `--spend-cap` is that stage's plan. One transaction checks that closed stages' spend and unknown holds, every open stage's plan and the new plan fit the budget. Closing a stage settles only that stage. A stage that crashed keeps its hold until it is recovered, so its money cannot be spent twice. A cap stop on one stage ends the budget for every later stage, and a stop the proxy journaled survives a run that died before it settled. A resumed run takes its earlier spend and its unknown holds off its cap. The budget's lease file is written at schema 2, so an older ledger reader refuses the item instead of misreading it. A shared budget lives in one local ledger on one machine and cannot be exported.

## What was left out

No run skips trials yet: `skipped_math` and its gate are reserved, and the gate permits a skip only after a completed trial that was graded fail. The resolver, tool-output and artifact flags are reserved and refused until their code lands.

## What is not verified

No paid call was made. Each provider's acceptance of its JSON-mode field is untested against the live API. A 400 that names the field falls back to the same request without it, and the pattern that recognises such a 400 has not met a live one. Send one live judge probe per route before a paid run.
