# Skill-Pack Head-to-Head (Six Packs) and Minimal-Diff Sentence Tradeoff

| Field | Value |
|---|---|
| **Date** | 2026-11-19 (correction 2026-11-20; Sol/particle-1 driver stop 2026-11-29) |
| **Research Question** | Does installing `gstack` or competing skill packs beat no pack on ordinary GitHub bugs and features, and what happens when a single minimal-diff sentence is appended? |
| **Exact Model(s) & Version(s)** | `anthropic/claude-opus-5-5` (completed counted run; exact backend snapshot unrecorded). Planned `openai/gpt-6.2-sol` and `particle-ai/particle-1` wings stopped incomplete on driver resume halt (`421/1,000` Sol, `394/1,245` `particle-1`). |
| **Harness & Version(s)** | Claude Code `2.1.325` + `gstack@3805969159bc` (`v1.102.1.0` on halted follow-up) vs five competing skill packs vs plain no-pack control vs single minimal-diff sentence appended to task text |
| **Effect Attribution** | **Null / Negative everyday skill-pack effect + Prompt placement side effect.** `gstack` showed no solve-rate gain on ordinary tasks at higher cost per fix; 7 of 10 other-pack contrasts never exercised their skills; appending the minimal-diff sentence to the task text cut code volume `56%` while sharply suppressing test edits. |
| **Status / Corrections** | **CUT-CANDIDATE (everyday coding claim).** Original post: [skill-pack H2H results](../../../wiki/board/2026-11-19-geva-540-skill-pack-h2h-results/README.md) ([PR #352](https://github.com/garrytan/gstack-evals/pull/352)). Superseding correction: [2026-11-20 H2H correction](../../../wiki/board/2026-11-20-geva-565-skill-pack-h2h-correction/README.md) ([PR #387](https://github.com/garrytan/gstack-evals/pull/387), [`01976f7f`](https://github.com/garrytan/gstack-evals/commit/01976f7f8686e899adf607c19353f53222073411)). Halted Sol/`particle-1` companion: [2026-11-29 stop note](../../../wiki/board/2026-11-29-capy-skill-pack-h2h-sol-particle-stop/README.md) ([`a81fe408`](https://github.com/garrytan/gstack-evals/commit/a81fe4083f67f6bda3d4fcbd7d3176acb8998298)). |

## What changed our mind

Before this head-to-head, a common assumption was that installing a general engineering skill pack passively lifts solve rates on everyday repository issues. On `100` ordinary GitHub bugs and features (`1,320` Opus 5.5 sessions), `gstack` trailed no pack slightly while costing more per verified fix, and most competing packs were never even opened by the model. The follow-up correction (`#387`) delivered an equally sharp lesson: the viral one-sentence minimal-diff instruction had been appended to the end of the task message (not `CLAUDE.md`) and achieved its `56%` line reduction partly by stopping Opus from editing test files (`28/100` vs `79/100` with `gstack`).

## Observed behavior vs hypothesis

- **General skill packs vs no pack (failed hypothesis):** `gstack` solved `58/100` vs `61/99` for no pack (`-4.0 pp [-11.0, +2.2]`) at higher USD per verified fix. Across competing packs, `7` of `10` contrasts were unexercised (skills rarely loaded unprompted).
- **Minimal-diff sentence (refined by 2026-11-20 correction):** Cut non-test lines changed by `56%`, but dropped test-file edits from `79/100` (`gstack`) to `28/100`. No headline count, interval, or verdict changed in the correction; placement was corrected from `CLAUDE.md` to end-of-task-prompt.
- **Cross-model replication (2026-11-29 halt):** Resume tried to reopen an already-opened trial; the run ledger correctly refused double-counting and halted the driver (`421/1,000` Sol, `394/1,245` `particle-1`), publishing zero cross-model comparison.

## Conditions & sample size

- **Sample:** `100` ordinary GitHub bugs and features (`1,320` sessions on Opus 5.5; `61/99` scored plain control). Session data and diffs committed in [session data bundle](../../../wiki/board/2026-11-19-geva-540-skill-pack-h2h-session-data/README.md).
- **Cutoff composition:** `82` tasks before and `17` after Opus 5.5's June 2026 training cutoff (`73`/`16` bugs alone; see [2026-11-25 cutoff analysis](../../../wiki/research/2026-11-25-geva-593-skill-lift-by-model-and-task-date/README.md)).

## Limitations, counterexamples & nulls

- **Single completed model family:** Cross-model Sol and `particle-1` cells remain missing due to the 2026-11-29 driver halt.
- **Unexercised pack contrasts:** `7/10` competing-pack contrasts lacked passive invocation, measuring passive install overhead rather than active invoked skill quality.
- **Converted nine-section report pending:** Queued as Tier 1 in [docs/findings-index.md](../../findings-index.md).

## Pinned evidence & reproduction

- **Original results & session data:** [2026-11-19 skill-pack head-to-head results](../../../wiki/board/2026-11-19-geva-540-skill-pack-h2h-results/README.md) ([PR #352](https://github.com/garrytan/gstack-evals/pull/352)), [session data](../../../wiki/board/2026-11-19-geva-540-skill-pack-h2h-session-data/README.md).
- **Superseding correction:** [2026-11-20 skill-pack head-to-head correction](../../../wiki/board/2026-11-20-geva-565-skill-pack-h2h-correction/README.md) ([PR #387](https://github.com/garrytan/gstack-evals/pull/387), [`01976f7f`](https://github.com/garrytan/gstack-evals/commit/01976f7f8686e899adf607c19353f53222073411)).
- **Halted follow-up:** [wiki/board/2026-11-29-capy-skill-pack-h2h-sol-particle-stop/README.md](../../../wiki/board/2026-11-29-capy-skill-pack-h2h-sol-particle-stop/README.md) ([`a81fe408`](https://github.com/garrytan/gstack-evals/commit/a81fe4083f67f6bda3d4fcbd7d3176acb8998298)).
- **Offline verification of archived results (keyless, `$0`):** Public session data, diffs, and recount scripts (`kit/s2-tables.py.txt`, `lanes/outcome-skills/h2h/analysis/stats.ts`) are committed in the board bundles and verify offline at `$0` (`bun run wiki:check` verifies attachment hashes).
- **Live experiment rerun (paid):** Rerunning `1,320` live Claude Opus 5.5 sessions (or restarting the halted Sol/`particle-1` matrix) requires provider API keys, Docker task containers, and paid API spend.

## Next test

Followed up by isolating the minimal-diff + test-keeping instruction in `core10-h124` ([2026-12-02 note](2026-12-02-core10-h124-bugfix-discipline-hook.md)), which kept tests at `98.3%` yet still lost clean bug fixes and was dropped.

## Disclosures

`gstack` is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes `particle-1`. Disclosure: Y Combinator, which Garry Tan runs, is an investor in T3 Chat (Ping Labs), the company of `tstack`'s author, Theo Browne. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
