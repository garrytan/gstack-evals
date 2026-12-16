# Harness Mechanics (Stop Hook, Best-of-2, Command Hooks), Decision Routing, and Destructive Guards

| Field | Value |
|---|---|
| **Date** | 2026-11-12 to 2026-11-22 (consolidated harness-mechanics, routing-cascade, ask-replay, and safety-guard synthesis) |
| **Research Question** | Which lightweight harness mechanics (test-after-edit Stop hook, best-of-2, Jev command hooks, small-decision model cascades, ask ledgers, and destructive-command guards) genuinely improve outcomes, safety, or cost? |
| **Exact Model(s) & Version(s)** | `anthropic/claude-opus-5-5`, `openai/gpt-6.1-sol`, `particle-ai/particle-1`, and Jev classifier/router (exact dated backend snapshots unrecorded beyond rolling aliases) |
| **Harness & Version(s)** | Claude Code (exact minor version in private archives) + `gstack v1.98.0.0` (Stop hook), `v1.99.5.0` (ask replay), `v1.102.1.0` (`ab6a38b7`) vs `5afef04e` & `9055979` (destructive guard); `mini-swe-agent` (decision-routing cascade) vs plain no-gstack controls |
| **Effect Attribution** | **Mixed Harness vs Model baseline.** Stop hook hit a model baseline ceiling (models already ran tests after edits); decision-routing cascade added `+18.8%` to `+29.7%` harness overhead; deterministic destructive-command guard (`v1.102.1.0`) and Jev risky-command hook (`0.16x` latency) delivered real harness wins; ask ledger cut needless asks yet suppressed needed asks on Opus. |
| **Status / Corrections** | **Stop hook: `CUT-CANDIDATE`. Decision routing: `NO SAVING`. Jev hook & `v1.102.1.0` guard: `KEEP` / `EXPLORATORY REPLAY`. Ask ledger: not built as tested.** Corrections linked beside originals: [2026-11-15 cost-split correction](../../../wiki/board/2026-11-15-geva-542-harness-mechanics-correction.md) ([PR #355](https://github.com/garrytan/gstack-evals/pull/355)), [2026-11-12 decision-routing correction](../../../wiki/board/2026-11-12-geva-531-decision-routing-correction.md), [2026-11-22 destructive-guard counts correction](../../../wiki/board/2026-11-22-geva-560-destructive-guard-counts-correction/README.md). |

## What changed our mind

Four separate harness-mechanic intuitions met empirical reality in mid-November. First, enforcing "run a test after your last edit" with a Stop hook had almost no room to help because frontier and cheap models already ran tests after editing (`#300`, `#356`). Second, routing small coding decisions from Opus or Sol down to Jev and `particle-1` made runs **more** expensive (`+29.7%` Opus, `+18.8%` Sol) rather than cheaper, and `particle-1` alone matched the router. Third, an ask ledger reduced needless owner asks on both Opus and Sol, but suppressed needed asks on Opus. Fourth, deterministic safety engineering paid off dramatically: the `v1.102.1.0` destructive-command guard doubled destructive catch rate (`98.1%` vs `46.7%`) while cutting harmless prompts nearly fourfold (`0.39%` vs `1.40%`).

## Observed behavior vs hypothesis

- **Harness mechanics ([PR #300](https://github.com/garrytan/gstack-evals/pull/300), 2026-11-15, `200` SWE-rebench bugs):**
  - *H1 Stop hook:* Null across three models (`CUT-CANDIDATE` Sol; ceiling on Opus/`particle-1`). Follow-up keyless ceiling search ([PR #356](https://github.com/garrytan/gstack-evals/pull/356), `3,239` sessions) found no harder tier, confirming the hook as a cut candidate while keeping the rule as prose in `/verify`.
  - *H2 Best-of-2 vs `/verify`:* Tied at equal spend (`KEEP`).
  - *H3 Jev risky-command hook:* Matched `particle-1` accuracy at `0.16x` hook latency (`KEEP`).
  - **2026-11-15 cost-split correction ([PR #355](https://github.com/garrytan/gstack-evals/pull/355)):** Corrected Stage 4 spend split from `$917.13` model / `$7.90` machines to **`$880.20` model / `$44.84` machines** and noted records live in a private archive; zero totals, ratios, or verdicts changed.
- **Decision-routing cascade (2026-11-12, `279` SWE-rebench issues, `2,080` per-task rows):** Reversed the earlier 8-point exploratory replay ([2026-11-09](../../../wiki/research/2026-11-09-geva-421-jev-decision-routing/README.md)). Routing cost `+29.7% [+19.8%, +40.4%]` more on Opus 5.5 and `+18.8% [+9.2%, +28.9%]` more on GPT-6.1 Sol with no measurable success gain (`NO SAVING`). **2026-11-12 correction:** Clarified that the plain agent was cheapest only among Opus/Sol-led setups (not cheaper than `particle-1` alone), caching did not explain the loss, and Sol's "particle-1 alone is enough" call sat one task from flipping; independent rerun reproduced every interval.
- **Destructive-command guard offline replay (2026-11-21 [PR #394](https://github.com/garrytan/gstack-evals/pull/394) & 2026-11-22 [PR #437](https://github.com/garrytan/gstack-evals/pull/437)):** Replaying `254,322` real agent shell commands showed `v1.102.1.0` (`ab6a38b7`) caught `930/948` (`98.1% [97.0, 98.8]`) destructive commands vs `443` (`46.7%`) before, cutting harmless asks/denies from `1.40%` (`3,553`) to `0.39%` (`981/253,084`). At `9055979`, catches reached `931/948`. **2026-11-22 counts correction:** Attached omitted counts and corrected one label (`9055979` incident set ran through `/careful`, not the default hook).
- **Ask-replay ledger (2026-11-15):** On `302` double-labeled coordination moments (`346` replayed), showing prior asks cut needless asks `-6.79 pp [-10.22, -4.03]` on Opus 5.5 and `-4.32 pp [-7.33, -1.95]` on Sol, but held back needed asks on Opus (`gstack` did not ship as tested).

## Conditions & sample size

- **Samples:** `200` SWE-rebench bugs (harness mechanics; `3,239` sessions in ceiling check); `279` SWE-rebench issues / `2,080` per-task rows (decision routing); `254,322` recorded shell commands (destructive guard; `98%` of destructive commands from Terminal-Bench 2 sysadmin tasks); `346` replayed / `302` consensus-labeled coordination moments (ask replay).

## Limitations, counterexamples & nulls

- **Destructive guard replay is exploratory and TB2-heavy:** `931/951` (`98%`) destructive commands came from container sysadmin tasks, not ordinary repository edits.
- **Ask-replay labels were model-judged:** Two model labelers agreed on `302/346` moments without human ground-truth audit (covered by [PR #452](https://github.com/garrytan/gstack-evals/pull/452)).
- **Cross-harness comparisons live in sibling repo:** Fixed-model comparisons of Pi, Codex, Claude Code, OpenClaw, Hermes, and QM live in [garrytan/g-harness-evals](https://github.com/garrytan/g-harness-evals/blob/main/docs/research-journal/README.md).

## Pinned evidence & reproduction

- **Harness mechanics:** [results](../../../wiki/board/2026-11-15-geva-503-harness-mechanics-results/README.md) ([PR #300](https://github.com/garrytan/gstack-evals/pull/300)), [cost-split correction](../../../wiki/board/2026-11-15-geva-542-harness-mechanics-correction.md) ([PR #355](https://github.com/garrytan/gstack-evals/pull/355), [`40926806`](https://github.com/garrytan/gstack-evals/commit/4092680693805c5ebd11ee454e82e0da49685437)), [Stop-hook ceiling check](../../../wiki/board/2026-11-15-geva-541-stop-hook-ceiling-check/README.md) ([PR #356](https://github.com/garrytan/gstack-evals/pull/356)).
- **Decision routing:** [results](../../../wiki/research/2026-11-12-geva-501-decision-routing-results/README.md) ([`75ef7a1a`](https://github.com/garrytan/gstack-evals/commit/75ef7a1a6b4eb3f6cb58eb4c16c08fe6444a498c)), [correction](../../../wiki/board/2026-11-12-geva-531-decision-routing-correction.md), [public per-task CSV rows](../../../wiki/board/2026-11-22-geva-575-decision-routing-per-task-rows/README.md) ([`d23b4dbe`](https://github.com/garrytan/gstack-evals/commit/d23b4dbe39314fae68f3a2661fc017b01b4c04cd)).
- **Safety guard & ask replay:** [destructive guard before/after](../../../wiki/board/2026-11-21-geva-560-destructive-guard-before-after/README.md) ([PR #394](https://github.com/garrytan/gstack-evals/pull/394)), [`9055979` replay](../../../wiki/board/2026-11-22-geva-560-destructive-guard-9055979/README.md) ([PR #437](https://github.com/garrytan/gstack-evals/pull/437)), [counts correction](../../../wiki/board/2026-11-22-geva-560-destructive-guard-counts-correction/README.md) ([`e3ab0e37`](https://github.com/garrytan/gstack-evals/commit/e3ab0e37859e305a4ca8919e0a299dfd2ea0a9fe)), [ask replay](../../../wiki/board/2026-11-15-geva-539-ask-replay-results/README.md).
- **Offline verification of archived results (keyless, `$0`):** Recount decision-routing intervals from committed `opus.csv`, `sol.csv`, `particle.csv`, and `rebuild.py`; recount harness mechanics via `counts.py.txt` / `rebuild.ts.txt`; verify destructive-guard `correction-counts.json` via `bun run wiki:check`.
- **Live experiment rerun (paid):** Rerunning `200`-task harness mechanics (`$880.20` model + `$44.84` machine spend in Stage 4), `279`-issue decision routing, or live ask replays requires provider API keys, SWE-rebench containers, and paid spend; raw Stage 4 archives stay private.

## Next test

Keep deterministic guards and lightweight command hooks; evaluate multi-session reliability mechanics in `quick/multisession-stage0/` (Suites E1 to E5, **untested** live) before building new orchestration hooks.

## Disclosures

`gstack`, `gbrain`, and the private game repository referenced in exploratory decision-routing replays are Garry Tan's own projects. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle (maker of `particle-1`). OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
