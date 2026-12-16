# Weekly Stable Release Tracking (W48 to W50) and Pre-Spend Stage-0 Stops

| Field | Value |
|---|---|
| **Date** | 2026-11-28 to 2026-12-06 (covering W48, W49, W50, Epochal leak-gate, `dtu-e2e`, and November supply/pilot stops) |
| **Research Question** | Do weekly `gstack` release candidates regress baseline coding solve rates, and which proposed evaluation lanes pass Stage-0 headroom, supply, and leak-gate checks before counted spend? |
| **Exact Model(s) & Version(s)** | `anthropic/claude-opus-5-5` (W48, W49, W50, `dtu-e2e`, review-models pilot), `openai/gpt-6.2-sol` (W49), `google/gemini-4-neon` via OpenRouter `google-vertex/global` ZDR (W50), `anthropic/claude-fable-5-2` + `gpt-6.2-sol` / `gpt-6.2-astra` voices (review-models pilot); exact dated backend snapshots unrecorded on rolling Opus/Sol aliases |
| **Harness & Version(s)** | Claude Code (exact minor versions logged in release/archive metadata; `2.1.314` on supply/pilot stops) + `gstack` release candidates vs stable (`778934c0` vs `v1.104.1.0` in W48; `2ea5d6d8` vs `v1.107.0.0` in W49; `72dfe61a` vs `v1.110.3.0` in W50); Codex CLI `0.170.0` (W49 Sol, supply/pilot stops); Epochal Time Portal Search + VCR proxy vs Exa `endPublishedDate` |
| **Effect Attribution** | **Weekly releases: Null harness delta (`NO_CHANGE`). Stage-0 stops: Model ceiling (`dtu-e2e`), Task-supply scarcity (state modeling & State Machines specialist), Instrument/harness execution gap (review-models pilot), and Infrastructure leak-gate pass (Epochal).** |
| **Status / Corrections** | **Weekly W48/W49/W50: `NO_CHANGE` (W50 Opus incomplete). `dtu-e2e`: `SHELVED`. Epochal: `GO`. Review-models & supply checks: `PILOT STOP` / `SUPPLY STOP`.** Releases: [`weekly-2026-w48`](https://github.com/garrytan/gstack-evals/releases/tag/weekly-2026-w48), [`weekly-2026-w49`](https://github.com/garrytan/gstack-evals/releases/tag/weekly-2026-w49), [`weekly-2026-w50`](https://github.com/garrytan/gstack-evals/releases/tag/weekly-2026-w50). Board stops linked below. |

## What changed our mind

Running strict pre-spend Stage-0 gates saved thousands of dollars of wasted counted evaluations across four lanes in late November and early December. Plain Claude Opus 5.5 already wrote real loopback HTTP fakes and black-box end-to-end tests in `16/16` sessions (`dtu-e2e`), leaving zero headroom for a digital-twin skill. Mining general bug pools produced far too few buildable state-machine bugs (`8/126` screened units in design-time state modeling; `3/36` detector hits in the State Machines review specialist). Meanwhile, live leak-gate testing proved Exa's `endPublishedDate` leaked post-cutoff facts on `12/12` time-gated queries while Epochal Time Portal leaked `0/12`.

## Observed behavior vs hypothesis

- **Weekly Stable release checks (`NO_CHANGE` across W48 to W50):**
  - `weekly-2026-w48` (2026-11-28, `778934c0` vs `v1.104.1.0`, Opus 5.5, `130` SWE-rebench Python bugs, `390` paired trials): candidate vs stable `-1.8 pp [-4.0, +0.4]` (`NO_CHANGE`).
  - `weekly-2026-w49` (2026-12-05, `2ea5d6d8` vs `v1.107.0.0`, Opus 5.5 + GPT-6.2 Sol, `130` SWE-rebench Python tasks/model): both wings `NO_CHANGE`.
  - `weekly-2026-w50` (2026-12-12, `72dfe61a` vs `v1.110.3.0`, MultiLang v2 cohort): Opus 5.5 wing `INCOMPLETE`; Gemini 4 Neon (OpenRouter `google-vertex/global`) `NO_CHANGE`; combined `NO_CHANGE`.
- **Epochal Time Portal vs Exa temporal leak-gate (2026-12-06, `GO`):** Epochal achieved `0/12` (`0.0%`) temporal leaks at `release_utc - 1 min`, `11/12` (`91.7%`) recall at `+24h`, `0/24` HTTP errors, and `638 ms` p50 latency vs Exa `endPublishedDate` `12/12` leaks.
- **Digital-twin E2E (`dtu-e2e`) saturation stop (2026-12-04, `SHELVED`):** Plain Opus 5.5 built loopback HTTP fakes unprompted in `16/16` sessions (`4/4` clean real-OSS run) and saturated every `0.75` headroom ceiling (behavior `0.875`, security/concurrency `0.969`, fault kills `0.906`); `gstack-dtu` scored lower (`0.677` vs `0.891`) at `1.18x` cost.
- **Supply and pilot stops (no effectiveness verdicts claimed):**
  - Design-time state modeling (2026-11-28, [PR #467](https://github.com/garrytan/gstack-evals/pull/467)): `8/126` screened units passed both screens; max `47` units fell below the `48`-unit floor (`$143.48` pilot spend; `SUPPLY SHORT`).
  - `/review` pass model matrix pilot (2026-11-27): frozen reader observed `/review` execute in `1/40` reviews (`0/20` Opus, `<= 7/10` Fable vs `9/10` bar); closed without ranking models (`PILOT STOP`).
  - State Machines review specialist (2026-11-25): specialist detector triggered on `3/36` confirmed state bugs (`8% [3%, 22%]`) and `6/222` candidates; projected `19` units under the `20`-unit floor; stopped at `$0` paid calls (`SUPPLY STOP`).

## Conditions & sample size

- **Weekly cohorts:** `130` SWE-rebench Python tasks/model in W48 and W49; MultiLang v2 cohort in W50.
- **Stage-0 and supply checks:** `24` live queries across `12` events (Epochal); `16` sessions including `4` real OSS SDKs (`dtu-e2e`); `126` screened units (design-time state modeling); `40` pilot reviews (review-models); `222` candidates / `36` confirmed state bugs (State Machines specialist).

## Limitations, counterexamples & nulls

- **W50 Opus incomplete:** W50 cannot rule out an Opus 5.5 regression on the MultiLang v2 cohort alone.
- **No skill effectiveness verdict from supply or pilot stops:** Stopping on supply, ceiling, or execution failure means the underlying skill hypothesis remains untested on harder or better-sourced cohorts, not disproven.
- **`dtu-e2e` tested Opus 5.5 only:** Untested on weaker or smaller models where digital-twin scaffolding might still show headroom.

## Pinned evidence & reproduction

- **Weekly releases:** [`weekly-2026-w50`](https://github.com/garrytan/gstack-evals/releases/tag/weekly-2026-w50), [`weekly-2026-w49`](https://github.com/garrytan/gstack-evals/releases/tag/weekly-2026-w49), [`weekly-2026-w48`](https://github.com/garrytan/gstack-evals/releases/tag/weekly-2026-w48) (`weekly.json`, schema 1).
- **Canonical Stage-0 and supply posts:** [Epochal trial](../../../wiki/board/2026-12-06-epochal-leak-gate-live-trial.md) ([PR #540](https://github.com/garrytan/gstack-evals/pull/540), [`38bb715e`](https://github.com/garrytan/gstack-evals/commit/38bb715ebc9ec0122c18743e918dfcdb2dedb870)), [`dtu-e2e` shelved](../../../wiki/board/2026-12-04-dtu-e2e-stage0-saturation-shelved.md) ([PR #528](https://github.com/garrytan/gstack-evals/pull/528), [`80b02ba0`](https://github.com/garrytan/gstack-evals/commit/80b02ba02c9d4e4e6c31268151817ef74f4d3f29)), [design-time state modeling supply stop](../../../wiki/board/2026-11-28-geva-587-design-time-state-modeling-supply-short/README.md) ([PR #467](https://github.com/garrytan/gstack-evals/pull/467), [`9bffdcae`](https://github.com/garrytan/gstack-evals/commit/9bffdcae6e45ff12b93fe03df3b4bde77800b5e2)), [review-models pilot stop](../../../wiki/board/2026-11-27-geva-590-review-models-results/README.md) ([`6e107d72`](https://github.com/garrytan/gstack-evals/commit/6e107d7274a22e97e38e7ed5c7dc5ee4322d9320)), [State Machines specialist supply stop](../../../wiki/board/2026-11-25-geva-588-state-machines-review-supply-stop.md) ([`5d977a3b`](https://github.com/garrytan/gstack-evals/commit/5d977a3b032d50c0204719d55d9f64296f1110c1)).
- **Offline verification of archived results and harnesses (keyless, `$0`):** Inspect `weekly.json` attached to each GitHub release, verify `pilot-cells.tsv` via `bun run wiki:check`, and run keyless tests for `lanes/dtu-e2e/`, `lanes/epochal-eval/`, and `quick/epochal-cat1-investigate/` via `bun run test:core`.
- **Live experiment rerun (paid):** Rerunning weekly release cohorts, Epochal live search checks, or `dtu-e2e` sessions requires provider API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, or `EPOCHAL_API_KEY`), Docker containers where applicable, and paid spend; sealed task archives stay off-repo.

## Next test

Continue weekly MultiLang v2 tracking across Opus 5.5 and OpenRouter ZDR Gemini 4 Neon, and execute the **untested** Epochal Category 1 time-gated `/investigate` quick look (`quick/epochal-cat1-investigate/`, zero live model results yet) before expanding time-gated web benchmarks.

## Disclosures

`gstack` is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes `particle-1`. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
