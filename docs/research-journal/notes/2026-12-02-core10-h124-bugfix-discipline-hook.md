# Default-On Bug-Discipline Hook (core10-h124) Confirmation on Claude Opus 5.5

| Field | Value |
|---|---|
| **Date** | 2026-12-02 |
| **Research Question** | Does adding a default-on bug-discipline hook (`core10-h124`) to bare `gstack` Core-10 improve clean bug-fix pass rate and diff discipline on held-out multi-language bugs? |
| **Exact Model(s) & Version(s)** | `anthropic/claude-opus-5-5` (exact backend snapshot unrecorded; single model tested) |
| **Harness & Version(s)** | Claude Code (exact minor version recorded in converted report) + `gstack@f1f0a08be9bb` (`core10-h124` with default-on hook) vs bare `gstack@b304bc8cf54b` (`core10-main`) vs plain no-gstack (`none`) |
| **Effect Attribution** | **Harness / Hook negative effect.** Holding Opus 5.5 fixed, the hook triggered on `98.3%` of tasks, shrank non-test patches by `23.0%`, and raised test-file additions, yet lowered clean bug-fix pass rate below both bare Core-10 and plain Opus. |
| **Status / Corrections** | **DROP HOOK (DELETE; ship bare `core10-main` only).** Verified full nine-section report: [docs/reports/2026-12-02-core10-h124-bugfix-confirmation.md](../../reports/2026-12-02-core10-h124-bugfix-confirmation.md) ([PR #591](https://github.com/garrytan/gstack-evals/pull/591), [`36689434`](https://github.com/garrytan/gstack-evals/commit/3668943455a6f4377b297aa0d879abd3ac83a3b8)). Immutable primary bundle: [core10-h124 results](../../../wiki/board/2026-12-02-core10-h124-bugfix-confirmation-results/README.md) ([PR #519](https://github.com/garrytan/gstack-evals/pull/519), [`072f8f40`](https://github.com/garrytan/gstack-evals/commit/072f8f40fcb88a6980d2ec55bc278adc221a39cd)). |

## What changed our mind

Earlier skill-pack testing showed that a minimal-diff reminder cut patch size by more than half ([2026-11-19 note](2026-11-19-skill-pack-head-to-head-and-minimal-diff.md)), prompting a dedicated bug-discipline hook that kept test writing intact while shrinking diffs. Confirmation on `120` held-out bugs proved that smaller patches and higher test-addition rates can still hurt actual fix accuracy: the hook met both proxy targets (`-23.0%` non-test diff lines, `98.3%` `tests_added`) while fixing fewer bugs than both bare `core10-main` and plain Opus. We dropped the hook and learned to score bug fixes ahead of patch size.

## Observed behavior vs hypothesis

- **Proxy behavior (matched hypothesis):** Hook fired in `118/120` (`98.3%`) sessions, cut mean non-test diff by `23.0%` vs plain `none` (`28.06L` vs `36.44L`, `p = 0.0001`), and raised `tests_added` to `98.3%` (`+5.83 pp`, `p = 0.0156`).
- **Primary bug-fix outcome (reversed hypothesis):** Clean fixes dropped to `77/120` (`64.2%`) vs `82/120` (`68.3%`) for bare `core10-main` (`-4.17 pp`, repo-clustered 95% CI `[-8.94, +0.79]`, clustered `p = 0.084`, exact McNemar `p = 0.267`, crossing the preregistered `> 3 pp` drop threshold) and vs `83/120` (`69.2%`) for plain `none` (`-5.00 pp`, 95% CI `[-9.84, 0.00]`, clustered `p = 0.0434`).
- **Unit economics:** Cost per verified fix was `$0.449` (`core10-h124`) vs `$0.435` (`core10-main`) vs `$0.417` (`none`).

## Conditions & sample size

- **Sample:** `N = 120` paired held-out bugs (`60` MultiLang, `60` Python) across `85` repositories (`360` total sessions, `0` gaps). Strict `<= 3/repo` sensitivity slice (`N = 108`) preserved the `-3.70 pp` drop against `core10-main`.
- **Verification:** Independently checked by a non-author verifier (`google/gemini-4-neon`) on 2026-12-14 in the converted nine-section report (see [docs/reports/2026-12-02-core10-h124-bugfix-confirmation.md](../../reports/2026-12-02-core10-h124-bugfix-confirmation.md) for all full tables without duplication here).

## Limitations, counterexamples & nulls

- **Confidence interval vs `core10-main` includes zero:** The `-4.17 pp` difference against bare Core-10 triggered the preregistered `> 3 pp` decision threshold, though its 95% CI `[-8.94, +0.79]` crosses zero.
- **Single model family:** Tested on Claude Opus 5.5 only; untested on GPT-6.3 Astra, Gemini 4 Neon, or `particle-1`.
- **Sealed hidden tests:** Offline recount reproduces every statistic from public `scores.jsonl` and `sessions.jsonl`, while hidden task bodies and encrypted transcripts stay private.

## Pinned evidence & reproduction

- **Converted verified report (canonical narrative + full tables + exact offline recount script):** [docs/reports/2026-12-02-core10-h124-bugfix-confirmation.md](../../reports/2026-12-02-core10-h124-bugfix-confirmation.md) ([PR #591](https://github.com/garrytan/gstack-evals/pull/591), [`36689434`](https://github.com/garrytan/gstack-evals/commit/3668943455a6f4377b297aa0d879abd3ac83a3b8)).
- **Immutable data bundle and preregistration:** [wiki/board/2026-12-02-core10-h124-bugfix-confirmation-results/README.md](../../../wiki/board/2026-12-02-core10-h124-bugfix-confirmation-results/README.md) ([PR #519](https://github.com/garrytan/gstack-evals/pull/519), [`072f8f40`](https://github.com/garrytan/gstack-evals/commit/072f8f40fcb88a6980d2ec55bc278adc221a39cd)) and [preregistration](../../../wiki/plans/2026-12-02-core10-h124-bugfix-confirmation-prereg/README.md) ([`2c8a4235`](https://github.com/garrytan/gstack-evals/commit/2c8a423549b4af451d32ee42021718d09c2ffe6e)).
- **Offline verification of archived results (keyless, `$0`):** Run the SHA-256 verification and `bun -e` statistical recount script printed verbatim in [docs/reports/2026-12-02-core10-h124-bugfix-confirmation.md](../../reports/2026-12-02-core10-h124-bugfix-confirmation.md) over the committed `scores.jsonl` and `sessions.jsonl` bundle.
- **Live experiment rerun (paid):** Rerunning 360 live Claude Opus 5.5 bug-fix sessions requires an Anthropic API key, Claude Code, Docker containers, paid API spend, and a fresh public bug pool (the held-out task bodies and hidden tests remain sealed off-repo).

## Next test

Monitor bare `core10-main` against future releases through Weekly Stable cohorts (`weekly-2026-w48` onward) and avoid shipping default-on diff-shrinking hooks without paired bug-fix confirmation.

## Disclosures

`gstack` is Garry Tan's own project. Garry Tan runs Y Combinator.
