# Viral State-Machine Prompts and pstack Model-First Checks vs Plain Test Requests

| Field | Value |
|---|---|
| **Date** | 2026-11-17 |
| **Research Question** | Do viral implicit-state-machine restructuring prompts or `pstack`'s model-first formal verification chain beat a plain request to write a bug-catching test on real state bugs? |
| **Exact Model(s) & Version(s)** | `anthropic/claude-opus-5-5`, `openai/gpt-6.1-sol`, `particle-ai/particle-1` (exact dated backend snapshots unrecorded beyond rolling aliases) |
| **Harness & Version(s)** | Claude Code `2.1.312` + `pstack` model-first chain (`/create-formal-verification-skill` -> `/statechart`) vs plain test request ("Write a test that catches the bug in this bug report"); and implicit state machines restructuring prompt vs untouched tree / plain restructuring prompt |
| **Effect Attribution** | **`pstack`: Skill / Prompt negative effect** (`-37.9 pp` vs a single plain test request across all three models). **State-machines prompt: General restructuring cost, null lens effect** (the 2026-11-17 correction proved a plain restructuring prompt broke existing tests at least as often; the isolated state-machines lens read `0.0 pp` on Opus and `-0.7 pp` on `particle-1` on the next fix). |
| **Status / Corrections** | **`pstack` checks: `CUT-CANDIDATE` (reversal). State-machines prompt: null / no gain.** Canonical posts: [`pstack` checks results](../../../wiki/board/2026-11-17-geva-521-pstack-checks-results/README.md) ([PR #358](https://github.com/garrytan/gstack-evals/pull/358), [`06e67848`](https://github.com/garrytan/gstack-evals/commit/06e67848a18cbadf5593432b10fc40f28b0b2909)); [state machines prompt results](../../../wiki/board/2026-11-17-geva-520-state-machines-prompt-results/README.md) ([PR #360](https://github.com/garrytan/gstack-evals/pull/360)), superseded by [2026-11-17 break-rates correction](../../../wiki/board/2026-11-17-geva-551-state-machines-break-rates-correction.md) and [session read](../../../wiki/board/2026-11-17-geva-550-state-machines-session-read.md). |

## What changed our mind

Two widely circulated claims argued that asking coding agents to formalize implicit state machines before coding or testing catches more real state bugs and makes subsequent fixes easier. Paired experiments across three frontier/low-cost models flipped both claims: a single direct sentence asking for a bug-catching test caught `69%` to `72%` of real state bugs on every model, whereas `pstack`'s multi-step model-first formal chain dropped catch rates to `30%` to `33%`. Meanwhile, restructuring real repositories before a bug fix broke previously passing tests and left the next real bug slightly less likely to be fixed, and the 2026-11-17 control correction proved a plain "restructure this" prompt broke tests at least as often, attributing the breakage to unrequested restructuring in general rather than to the state-machines lens specifically.

## Observed behavior vs hypothesis

- **`pstack` model-first checks vs plain test request ([PR #358](https://github.com/garrytan/gstack-evals/pull/358)):** On `29` scored real state bugs (`30` total, `270` sessions across `3` models), a plain test request caught `70.1%` pooled (`21/29` Opus 5.5, `20/29` GPT-6.1 Sol, `20/29` `particle-1`), while `pstack`'s model-first chain caught `31.1%` (`-37.9 pp`, paired 95% CI `[-50.0, -26.1]`; `39` pairs worse, `6` better across `87` pairs).
- **Implicit state machines restructuring prompt ([PR #360](https://github.com/garrytan/gstack-evals/pull/360)):** On `54` real 2026 bugs across `39` public repos, a fresh agent fixed the next bug less often on restructured trees than untouched trees across all three models: Opus 5.5 `-7.1 pp [-13.7, -0.7]`, GPT-6.1 Sol `-5.6 pp [-11.4, -0.7]` (incomplete cell), `particle-1` `-3.8 pp [-12.2, +3.8]` (no preregistered `HURTS` verdict; zero gain).
- **2026-11-17 break-rates correction:** Added the second preregistered reading of first-stage test breaks (viral prompt `4/52`, `5/49`, `7/54`; plain restructuring `7/52`, `10/49`, `7/52`), showing that a plain restructuring prompt broke existing tests at least as often; no verdicts changed.

## Conditions & sample size

- **`pstack` checks:** `30` real state bugs (`29` scored, `270` sessions, `87` paired comparisons across `3` models), graded deterministically (fails pre-fix, passes post-fix, still fails on harmless edit).
- **State-machines prompt:** `54` real 2026 bug fixes across `39` public repositories (`32` before / `20` after Opus 5.5's June 2026 cutoff).

## Limitations, counterexamples & nulls

- **Sol state-machines prompt cell incomplete:** Prevents a formal Sol verdict on the restructuring prompt; Opus and `particle-1` read `NO MEASURABLE DIFFERENCE`.
- **Judge checks failed on code-checked labels in state-machines prompt:** Both model judges failed against code-set labels in the state-machines prompt eval, so conclusions rely on deterministic test pass/fail outcomes.
- **Subsequent state-modeling follow-ups stopped on supply:** Both the State Machines review specialist (2026-11-25) and design-time state modeling eval 1 (2026-11-28) stopped for scarce state-bug supply ([2026-11-28 stops note](2026-11-28-weekly-stable-and-stage0-stops.md)).

## Pinned evidence & reproduction

- **`pstack` checks:** [2026-11-17 `pstack` checks results](../../../wiki/board/2026-11-17-geva-521-pstack-checks-results/README.md) ([PR #358](https://github.com/garrytan/gstack-evals/pull/358), [`06e67848`](https://github.com/garrytan/gstack-evals/commit/06e67848a18cbadf5593432b10fc40f28b0b2909)), with attached `analysis-rescore.json` and rescoring scripts.
- **State-machines prompt & corrections:** [original results](../../../wiki/board/2026-11-17-geva-520-state-machines-prompt-results/README.md) ([PR #360](https://github.com/garrytan/gstack-evals/pull/360)), [2026-11-17 break-rates correction](../../../wiki/board/2026-11-17-geva-551-state-machines-break-rates-correction.md), [session read](../../../wiki/board/2026-11-17-geva-550-state-machines-session-read.md), and [background evaluation survey](../../../wiki/research/2026-11-24-geva-586-state-machines-formal-verification-evals.md).
- **Offline verification of archived results (keyless, `$0`):** Recount `pstack` check rates from committed `analysis-rescore.json` and bundle scripts (`bun run wiki:check` verifies attachment digests).
- **Live experiment rerun (paid):** Rerunning `270` `pstack` sessions or `54`-repo state-machine restructurings requires Anthropic, OpenAI, and OpenRouter API keys, Claude Code `2.1.312`, Docker repos, and paid API spend.

## Next test

Do not adopt model-first formal-verification chains or blind state-machine restructuring prompts for bug-catching. Reopen design-time state modeling only if a purpose-built state-bug benchmark exceeds the `48`-unit supply floor.

## Disclosures

`gstack` is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes `particle-1`. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
