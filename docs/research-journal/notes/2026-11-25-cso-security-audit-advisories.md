# /cso Security Audit vs Plain Audit on 52 Real Security Advisories

| Field | Value |
|---|---|
| **Date** | 2026-11-25 (following 2026-11-23 initial + exposure correction and 2026-11-24 rerun) |
| **Research Question** | Does `gstack`'s `/cso` security audit skill find more real disclosed vulnerabilities than a plain security audit request on the same model? |
| **Exact Model(s) & Version(s)** | `anthropic/claude-opus-5-5` (exact snapshot unrecorded), `particle-ai/particle-1` (via OpenRouter; rolling alias). Judge: `openai/gpt-6.2-astra` checked against `xai/grok-4.7` labels (not human annotators). |
| **Harness & Version(s)** | Claude Code `2.1.325` + `gstack` long-list `/cso` (`a1af71d5`, [gstack#4788](https://github.com/garrytan/gstack/pull/4788); earlier rounds `5afef04e` and `a3ecfd53`) vs plain no-gstack security audit request on the same model |
| **Effect Attribution** | **Harness / Skill negative effect.** Even after fixing symlink aborts and removing report-length truncation so `/cso` ran in `104/104` sessions, the skill's structured workflow cost less per session yet named fewer real advisories than a plain audit on both models. |
| **Status / Corrections** | **CUT-CANDIDATE (`DELETE` executed: `/cso` removed in [gstack#4833](https://github.com/garrytan/gstack/pull/4833), `v1.104.0.0`).** Final canonical post: [long-list `/cso` results](../../../wiki/board/2026-11-25-geva-589-cso-longlist-results/README.md) ([PR #462](https://github.com/garrytan/gstack-evals/pull/462), [`152d41c2`](https://github.com/garrytan/gstack-evals/commit/152d41c21c7c69c5a35f7ba659730c39a1a5b51b)). Earlier superseded rounds: [2026-11-23 initial](../../../wiki/board/2026-11-23-geva-561-cso-advisories-results/README.md), [2026-11-23 exposure correction](../../../wiki/board/2026-11-23-geva-581-cso-exposure-correction/README.md), [2026-11-24 rerun](../../../wiki/board/2026-11-24-geva-583-cso-rerun-results/README.md), and [judge provenance audit](../../../wiki/board/2026-11-25-capy-unchecked-judge-corrections.md) ([PR #452](https://github.com/garrytan/gstack-evals/pull/452)). |

## What changed our mind

`/cso` was designed to replace ad-hoc security audits with a repeatable Chief Security Officer checklist. Across three successive iterations, we fixed every plausible implementation defect: first removing a start-helper symlink refusal that blocked `12/52` Opus sessions, then removing findings-list truncation so `/cso` reported its full list. Even at `100%` procedure execution (`104/104` sessions) and full list output, `/cso` still trailed a plain audit request on both models. Cheaper sessions did not compensate for missing known vulnerabilities, so `gstack` deleted `/cso` in `v1.104.0.0`.

## Observed behavior vs hypothesis

- **Round 1 (2026-11-23 + exposure correction):** Opus `/cso` named `3/51` vs `12/51` plain (`-17.6 pp [-31.1, -5.9]`), with `12` Opus sessions halted by a symlink refusal (`40/52` ran after correction; `52/52` on `particle-1`, reading `CUT-CANDIDATE`).
- **Round 2 (2026-11-24 rerun after fixes, `a3ecfd53`):** Procedure ran in `100%` of sessions, yet `/cso` still trailed plain on Opus (`4/51` vs `12/51`, `-15.7 pp [-28.6, -4.1]`) and `particle-1` (`7/52` vs `13/52`, `-11.5 pp [-23.1, -2.0]`).
- **Round 3 (2026-11-25 long-list final test, `a1af71d5`):** Full-list `/cso` raised Opus catches from `4/51` to `8/51`, but still trailed plain on both models:
  - **Claude Opus 5.5:** `8/51` vs `12/51` plain (`-7.8 pp [-19.6, +2.0]`, lower but inconclusive; `$1.24` vs `$3.90`/session).
  - **`particle-1`:** `7/52` vs `13/52` plain (`-11.5 pp [-21.6, -3.6]`, statistically worse; `$0.17` vs `$1.51`/session).

## Conditions & sample size

- **Sample:** `52` real security advisories (`104` `/cso` sessions paired against reused plain-audit controls; `206` scored paired sessions; `51` scored Opus pairs and `52` scored `particle-1` pairs).
- **Post-cutoff framing:** As noted in [2026-11-25 cutoff audit](../../../wiki/research/2026-11-25-geva-593-skill-lift-by-model-and-task-date/README.md), all `51` Opus advisory pairs sit after Opus 5.5's June 2026 training cutoff.

## Limitations, counterexamples & nulls

- **Model judge, not human annotators:** Matching advisories used a `gpt-6.2-astra` judge checked against `xai/grok-4.7` labels, not human security engineers (explicitly flagged in [PR #452](https://github.com/garrytan/gstack-evals/pull/452)).
- **Opus 95% CI spans zero:** On Round 3 Opus (`-7.8 pp [-19.6, +2.0]`), the point estimate is negative but inconclusive on its own; `particle-1`'s CI lies wholly below zero.
- **Control reuse across rounds:** Rounds 2 and 3 paired fresh `/cso` runs against the Round 1 plain-audit control sessions on the same 52 advisories.
- **Untested on GPT-6.3 Astra or Gemini 4 Neon.**

## Pinned evidence & reproduction

- **Canonical final post & public bundle:** [2026-11-25 long-list `/cso` results](../../../wiki/board/2026-11-25-geva-589-cso-longlist-results/README.md) ([PR #462](https://github.com/garrytan/gstack-evals/pull/462), [`152d41c2`](https://github.com/garrytan/gstack-evals/commit/152d41c21c7c69c5a35f7ba659730c39a1a5b51b)), with attached `longlist-analysis.json`, `longlist-scores.jsonl`, `longlist-sessions.tsv`, and `kit/` scripts.
- **Product deletion:** [garrytan/gstack#4833](https://github.com/garrytan/gstack/pull/4833) (`v1.104.0.0`).
- **Offline verification of archived results (keyless, `$0`):** All SHA-256-pinned score, session, and analysis files (`longlist-analysis.json`, `longlist-scores.jsonl`, `longlist-sessions.tsv`) sit in the public board bundle and can be recounted offline at `$0` without API keys (`bun run wiki:check` verifies attachment integrity).
- **Live experiment rerun (paid):** Rerunning `/cso` vs plain audits across 52 advisories requires Anthropic, OpenRouter, and OpenAI (judge) API keys, Claude Code `2.1.325`, and paid spend (~$1.24 to $3.90/session on Opus; ~$0.17 to $1.51/session on `particle-1`).

## Next test

None for `/cso` (deleted). Any future security-audit skill must beat a plain security audit prompt on matched real advisories with human-checked grading before shipping.

## Disclosures

`gstack` is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes `particle-1`. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
