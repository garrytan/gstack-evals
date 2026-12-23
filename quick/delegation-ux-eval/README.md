# Delegation UX eval: scorer v4 beside frozen v1, v2 and v3

This scores the messages an agent sends to the person who owns a goal. It runs offline, with no keys and no model calls. v4 is additive: v1, v2 and v3 are byte-identical copies, checked against pinned digests on every CLI run.

## What v4 changes

v3 could pass a live alert that never said what was going wrong, because the label "Actual impact:" counted as the harm (finding C3-F2).

v4 removes headings, labels, table headers and bullets, then reads the sentences that are left. A live alert must say who is affected and how, what is being done, and what will be checked next. Labels earn nothing and are never required. A heading can still count against a message, for example "Status: complete" on work that is not live.

Timing, ownership, duplicates, digests and score weights follow v3.

## Advisory only

**Do not use v4 to gate or rank messages, or to fix them automatically.** No more wording rules are planned after v4. An independent verifier graded all four versions once on 45 cases that were unseen at the time (answers since made public, so those cases are retired for good):

| | v1 | v2 | v3 | v4 |
| --- | --- | --- | --- | --- |
| Correct (of 45) | 24 | 24 | 26 | 33 |
| Bad messages missed (of 23) | 0 | 0 | 1 | 0 |
| Good messages rejected (of 22) | 21 | 21 | 18 | 12 |

Failing every message would score 23. v4 rejected 7 of the 10 good real messages. It also caught three bad ones for the wrong reason, so zero misses overstates it. The full result is in [the wiki post](../../wiki/board/2026-12-22-geva-960-delegation-ux-scorer-v4/README.md).

## How well it reads new wording

The dev suites are written by the scorer's author, and v4 was tuned until it passed them. Their 100% is a regression check, not accuracy.

The author also scored v4 on fresh messages before tuning on them. The same author wrote these, so they are not blind, and the blind result above is the one to trust.

| Batch | v3 | v4 |
| --- | --- | --- |
| 5 | 12/44 | 25/44 |
| 6 | 23/56 | 39/56 |
| 7 | 16/48 | 33/48 |
| 8 | 22/48 | 39/48 |
| 9 | 18/43 | 38/43 |
| 10 | 22/40 | 30/40 |
| 11 (final, never tuned on) | 21/41 | 37/41 |

v4 is a fixed reader of words and grammar, not a language model. It fails an honest alert when it cannot read the harm, and it misses a false "it shipped" claim worded in a way it does not know. It can also take a possible harm for a real one: "Subscribers could be charged twice if the job runs tonight" passes as a live alert. `cases/prose-probes-c4.json` holds all 423 messages and marks the 6 that v4 still gets wrong.

## Known gaps in v4

Pre-merge review found these after the blind run. v4 stays as graded, so they are recorded here and not fixed.

- **Labels that contain "goal", "objective", "purpose" or "mission" hide their sentence.** "Goal status: complete" on work that is not live passes, while "Status: complete" fails.
- **Decision recommendations are matched too loosely.** "I do not recommend option A" and "Recommendation: none yet" both count as recommending A, and "I would pick A" does not.
- **Fenced code and multi-line HTML comments count as prose,** while a full sentence in bold on its own line is treated as a heading and ignored.
- **A setback that affects live users can be reported without naming the harm.** "We hit a problem. We are investigating and will check the error rate at 10:20. Not live." scores PASS 100, because v4 never asks who is harmed or how when it checks a setback. It does ask for emergencies and live bugs.
- **Timestamps are compared as text.** The command line tool therefore refuses any timestamp that is not whole UTC seconds. Code that calls the scorer directly must check this itself.

## Files

- `scorer-v4.ts`: v4. Its digest is pinned in the tests, so any later edit fails them.
- `frozen-v1/`, `frozen-v2/`, `frozen-v3/`: the frozen scorers. The other small files in `frozen-v2/` and `frozen-v3/` only re-export their imports.
- `frozen-baselines.ts`: the pinned digests and the pass gate every version shares.
- `cases/dev-tuning-c4.json`: 33 cases in 12 pairs and 9 singles, built by `cases/build-dev-suite.ts`. Five use sanitized public text from gstack-evals#626, gstack-evals#627, gstack-evals#628 and gstack-evals#629.
- `cases/dev-carried-over-c4.json`: the 28 dev cases from Cycles 2 and 3.
- `cases/dev-controls-c4.json`: two dev controls that must never enter a blind set. `--enforce-blind-firewall` catches them by ID, label or exact messages. A copy with new labels and edited messages still gets through.

## Commands

```bash
bun test quick/delegation-ux-eval/
bun run quick/delegation-ux-eval/cli.ts suite --scorer all \
  --cases quick/delegation-ux-eval/cases/dev-tuning-c4.json \
  --enforce-blind-firewall --out /tmp/all.json --diff-out /tmp/diff.md
```

One test replays a scripted week and is skipped unless `DELEGATION_UX_WEEK_DIR` names the folder that holds its inputs. No real agents or people produced those messages. The test shows only that every version keeps its recorded verdicts, not that either message policy is better.
