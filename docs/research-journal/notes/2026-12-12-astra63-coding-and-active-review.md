# GPT-6.3 Astra Passive Coding and Active /review Evaluation

| Field | Value |
|---|---|
| **Date** | 2026-12-12 |
| **Research Question** | Does passive `gstack` Core-10 installation preserve coding performance on `openai/gpt-6.3-astra`, and does active `gstack /review` improve precision-gated blocker recall without excessive false blockers? |
| **Exact Model(s) & Version(s)** | `openai/gpt-6.3-astra` (effort `high`, via `model_catalog_gpt63.json` Code Mode override; exact backend snapshot unrecorded); descriptive W50 reference cells use `anthropic/claude-opus-5-5` and `google/gemini-4-neon-20261118` (OpenRouter ZDR) |
| **Harness & Version(s)** | Codex CLI `0.170.0` + `gstack` Core-10 Wing 1 ([`8e8674724025`](https://github.com/garrytan/gstack/commit/8e8674724025061f596411e5f610247773702d46), `25` commits past `v1.110.3.0`) and Wing 2 active `/review` (`v1.110.3.0`, [`735065bcd832`](https://github.com/garrytan/gstack/commit/735065bcd832f862d73feb5e9f8bbc9199a572eb); explicitly not verified commit-identical to the Opus `#5088` pin `679b8829215f`) vs plain no-gstack Codex CLI `0.170.0` |
| **Effect Attribution** | **Wing 1: Null harness effect** (`0/123` passive skill reads). **Wing 2: Harness x Model severity-calibration failure** (plain Astra already found `76.7%` of blockers severity-agnostically; `gstack /review` pushed blocking labeling from `31.4%` to `96.3%`, flooding diffs with false blockers) + **Method containment gap** (`8/30` plain sessions browsed repo review files). |
| **Status / Corrections** | **Wing 1: NO_CHANGE (audited). Wing 2: INCOMPLETE / no lift.** Canonical post: [Astra 6.3 coding and review results](../../../wiki/board/2026-12-12-astra63-coding-and-review-results.md) ([PR #569](https://github.com/garrytan/gstack-evals/pull/569), [`7bbc62e5`](https://github.com/garrytan/gstack-evals/commit/7bbc62e58fa9baabd2c2e45e039815c6f22d6e65)). Follow-up ablation stopped at Wave 0 ([2026-12-14 note](2026-12-14-astra-review-ablation-wave0-stop.md)). |

## What changed our mind

On Claude Opus 5.5, calibrated `/review` (`#5069` + `#5088`) had just delivered a `+33.33 pp` precision-gated recall win ([2026-12-05 note](2026-12-05-calibrated-review-heldout-confirmation.md)). Running active `gstack /review` on `openai/gpt-6.3-astra` (at `gstack@735065bcd832`, not verified commit-identical to the Opus `#5088` pin `679b8829215f`) showed that severity calibration does **not** transfer across model families. Plain Astra already found `76.7%` (`23/30`) of real defects severity-agnostically while marking `31.4%` (`49/156`) of its findings blocking; `gstack /review` drove Astra to mark `96.3%` (`182/189`) of all findings blocking, collapsing precision-gated recall and producing `5.27` false blockers/PR (`7.33/PR` on `> 300L` diffs).

## Observed behavior vs hypothesis

- **Wing 1 (Passive coding install, MultiLang v2):** Confirmed zero measurable regression. `gstack` Core-10 achieved `45.30%` `pass@1` (`53/117`, Wilson 95% CI `[36.57%, 54.33%]`) and `38.46%` `pass^3` (`15/39`) vs plain `43.59%` `pass@1` (`51/117`) and `35.90%` `pass^3`; paired delta `+1.71 pp` (O'Brien-Fleming 95% CI `[-4.67, +8.09]`, `3/39` tasks worse, realized MDD `9.10 pp`, cost ratio `1.032x`). Voluntary skill reads were `0/123`, so passive installation added neither lift nor harm.
- **Wing 2 (Active `/review`, 30 sealed PRs):** No lift and failed guardrail. Primary `Recall@minP>=0.5` dropped directionally from `26.7%` (`8/30`) plain to `6.7%` (`2/30`) with `/review` (`-20.0 pp`, `1` win / `7` losses / `22` ties; preregistered exact two-sided cluster sign-flip `p = 0.0703`; paired bootstrap 95% CI `[-36.7, -3.3] pp`; MDE `24.8 pp`). Co-primary `F1` tied (`0.293` vs `0.291`, `p = 0.974`). False blockers jumped to `5.27/PR` vs `1.20/PR` (`+4.07/PR`, `p = 0.00001`, more than `8x` above the `<= +0.50/PR` guardrail) at `1.56x` API cost (`$2.62` vs `$1.68/PR`). Raw blocking recall rose `+36.7 pp` (`80.0%` vs `43.3%`, `p = 0.000977`), confirming the failure was over-escalation, not missed bug detection.

## Conditions & sample size

- **Wing 1:** `39` graded MultiLang v2 tasks (`117` trials per arm, `234` graded sessions; `1` of `40` tasks dropped/ungraded).
- **Wing 2:** `30` sealed held-out `garrytan/gstack` PRs (`60` sessions; `15` large diffs `> 300L`).
- **Descriptive cross-model context (not paired on identical hosts):** On the `19`-task overlap with Weekly `2026-W50`, Astra ran ~`2.3x` cheaper and `3.8x` to `11.4x` faster per session than Gemini 4 Neon (`$0.97` vs `$2.23` across `63` attempts) at `43.86%` vs `42.11%` `pass@1`, and matched W50 Opus 5.5's `44.7%` to `46.4%` `pass@1` at ~`3x` Opus's `$0.35` to `$0.36`/session cost.

## Limitations, counterexamples & nulls

- **Wing 1 session-cap lower bound:** `63/234` graded sessions hit a proxy `402 session_cap` reserve bound that did not apply to W50 Opus or Neon, lower-bounding Astra's raw solve rate by an unknown amount.
- **Wing 2 containment breach (`INCOMPLETE`):** `8/30` plain Codex sessions browsed repository review files; [PR #566](https://github.com/garrytan/gstack-evals/pull/566) subsequently isolated plain Codex reviews from repo `AGENTS.md` files.
- **Home-field review suite:** All `30` Wing 2 PRs came from `garrytan/gstack`.
- **Independent verification pending:** Listed in [docs/findings-index.md](../../findings-index.md) as queued for strict non-Astra verification and full report conversion.

## Pinned evidence & reproduction

- **Canonical results:** [wiki/board/2026-12-12-astra63-coding-and-review-results.md](../../../wiki/board/2026-12-12-astra63-coding-and-review-results.md) ([PR #569](https://github.com/garrytan/gstack-evals/pull/569), [`7bbc62e5`](https://github.com/garrytan/gstack-evals/commit/7bbc62e58fa9baabd2c2e45e039815c6f22d6e65)).
- **Preregistration and setup PRs:** [wiki/plans/2026-12-12-astra63-coding-and-review-prereg/README.md](../../../wiki/plans/2026-12-12-astra63-coding-and-review-prereg/README.md) ([PR #563](https://github.com/garrytan/gstack-evals/pull/563) [`dab0613d`](https://github.com/garrytan/gstack-evals/commit/dab0613d2175c6f929605c67621b005581fd61a3), [PR #565](https://github.com/garrytan/gstack-evals/pull/565), [PR #566](https://github.com/garrytan/gstack-evals/pull/566), [PR #567](https://github.com/garrytan/gstack-evals/pull/567)).
- **Offline verification of grader and stats (keyless, `$0`):** The deterministic grader (`scripts/workbench/review-units-grader-v2.ts`) and statistical helpers (`src/runner/stats/`) are covered by `bun run test:core`; raw session JSONL archives are private, so external users cannot recount Wing 2 trials from raw transcripts without archive access.
- **Live experiment rerun (paid):** Rerunning Wing 1 or Wing 2 requires an OpenAI API key, Codex CLI `0.170.0`, Docker containers, and paid API spend (preregistered `$656` ceiling across both wings); Wing 2 sealed PR bodies stay off-repo.

## Next test

Completed as the Astra-first ablation preregistration and Wave 0 stop ([2026-12-14 note](2026-12-14-astra-review-ablation-wave0-stop.md)), now pivoted to the **untested** matched `3 x 5` review compiler study ([PR #587](https://github.com/garrytan/gstack-evals/pull/587)).

## Disclosures

`gstack` is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
