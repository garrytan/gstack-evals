# Test-First (prove-it) Bug-Fix Confirmation Across Three Models (B2)

| Field | Value |
|---|---|
| **Date** | 2026-11-22 |
| **Research Question** | When coding agents reliably follow test-first steps (write a failing test, confirm failure, fix bug, confirm pass), do they fix more real bugs than agents left to work normally? |
| **Exact Model(s) & Version(s)** | `anthropic/claude-opus-5-5`, `openai/gpt-6.2-sol`, `particle-ai/particle-1` (exact dated backend snapshots unrecorded beyond rolling aliases) |
| **Harness & Version(s)** | Claude Code `2.1.312` (Opus 5.5 and `particle-1`) and Codex CLI `0.170.0` (GPT-6.2 Sol) + `gstack v1.102.1.0` (`29bff55dd8a1`) vs test-first `prove-it` skill vs plain no-gstack control |
| **Effect Attribution** | **Model baseline capability + Null/Negative skill effect.** The prompt/routing reliably forced procedure adherence (`80%` vs `3%`), yet models already shipped tests with `88%` to `90%` of passing fixes unprompted, so forcing test-first ordering added zero measurable bug-fix lift. |
| **Status / Corrections** | **CUT-CANDIDATE** (owner decided to cut both test-first routing-hook rule and `CLAUDE.md` clause; cut itself not separately re-tested in B2). Original post: [B2 test-first results](../../../wiki/board/2026-11-22-capy-b2-test-first-results/README.md) ([PR #426](https://github.com/garrytan/gstack-evals/pull/426)). Superseding correction: [B2 test-first correction](../../../wiki/board/2026-11-22-geva-569-b2-test-first-correction/README.md) ([PR #434](https://github.com/garrytan/gstack-evals/pull/434), [`71115331`](https://github.com/garrytan/gstack-evals/commit/7111533157b311e94ec9d9571d685b561b81f3c1)). |

## What changed our mind

Earlier routing experiments had solved how to make Opus 5.5 load a test-first bug-fix skill reliably ([2026-11-21 routing note](2026-11-21-skill-routing-hooks-claude-and-codex.md)). B2 asked the harder outcome question: once the agent actually follows test-first steps, does it fix more real bugs? Across `183` SWE-rebench Python bugs and `2,196` sessions on three models, the answer was no. Agents complied (`80%` vs `3%`), yet solved slightly fewer bugs overall because plain models already wrote tests alongside `88%` to `90%` of their passing fixes without being forced into a rigid sequence.

## Observed behavior vs hypothesis

- **Compliance (matched manipulation check):** Agents followed the full test-first sequence in `80%` of `prove-it` sessions vs `3%` with `gstack` alone.
- **Primary bug-fix outcome (failed hypothesis):** Pooled across Opus 5.5, GPT-6.2 Sol, and `particle-1`, test-first bug passes shifted `-1.5 pp` (`95% CI [-3.8, +0.9]`) and passes-with-a-test shifted `+1.6 pp` (`95% CI [-1.0, +4.3]`), neither distinguished from zero.
- **Baseline test habit:** Without any instruction, `90%` of Opus 5.5's passing fixes and `88%` of `particle-1`'s already included a test file.
- **Correction ([PR #434](https://github.com/garrytan/gstack-evals/pull/434), 2026-11-22):** Preserved every count and interval while clarifying three reporting points: (1) the bug-report-only split was skipped rather than impossible, (2) B2 tested adding/following `prove-it` rather than directly testing removal of the cut pieces, and (3) attached explicit `refusals.tsv` data for `11` Codex refusals.

## Conditions & sample size

- **Sample:** `183` SWE-rebench Python bug tasks across `3` models (`2,196` total sessions).
- **Grading:** Deterministic upstream hidden test suites (`0` LLM judge).

## Limitations, counterexamples & nulls

- **Python SWE-rebench only:** Does not test multi-language repos, greenfield features, or UI workflows.
- **Removal itself untested in B2:** As the correction notes, B2 compared test-first arms against controls rather than running a before/after deletion test on `gstack`.
- **Independent converted 9-section report pending:** Queued as Tier 2 in [docs/findings-index.md](../../findings-index.md).

## Pinned evidence & reproduction

- **Original results bundle:** [wiki/board/2026-11-22-capy-b2-test-first-results/README.md](../../../wiki/board/2026-11-22-capy-b2-test-first-results/README.md) ([PR #426](https://github.com/garrytan/gstack-evals/pull/426)), with attached `sessions.jsonl`, `look.json`, and `end-report.txt`.
- **Superseding correction:** [2026-11-22 B2 test-first correction](../../../wiki/board/2026-11-22-geva-569-b2-test-first-correction/README.md) ([PR #434](https://github.com/garrytan/gstack-evals/pull/434), [`71115331`](https://github.com/garrytan/gstack-evals/commit/7111533157b311e94ec9d9571d685b561b81f3c1)), with `refusals.tsv`.
- **Offline verification of archived results (keyless, `$0`):** Recount every primary rate and confidence interval directly from the SHA-256-verified public `sessions.jsonl` and `refusals.tsv` attachments in `wiki/board/` (`bun run wiki:check` verifies attachment digests).
- **Live experiment rerun (paid):** Rerunning `2,196` live sessions across three models requires Anthropic, OpenAI, and OpenRouter API keys, Claude Code `2.1.312`, Codex CLI `0.170.0`, SWE-rebench Docker images, and substantial paid spend.

## Next test

Evaluated a narrower bug-discipline hook (`core10-h124`) on `120` MultiLang + Python bugs ([2026-12-02 note](2026-12-02-core10-h124-bugfix-discipline-hook.md)), which also hurt clean fix rate and was dropped.

## Disclosures

`gstack` is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes `particle-1`. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
