# Calibrated /review Held-Out Confirmation on Claude Opus 5.5 (#5002 to #5069 + #5088)

| Field | Value |
|---|---|
| **Date** | 2026-12-05 (following 2026-12-03 `#5002` run) |
| **Research Question** | Does calibrating severity promotion and right-sizing specialists in `gstack /review` lift precision-gated blocking recall over two-pass plain Claude Opus 5.5 on fresh sealed PRs while lowering cost? |
| **Exact Model(s) & Version(s)** | `anthropic/claude-opus-5-5` (exact backend snapshot unrecorded; single model family) |
| **Harness & Version(s)** | Claude Code (exact minor version in private archive; unrecorded in summary header) + `gstack@679b8829215f` ([gstack#5069](https://github.com/garrytan/gstack/pull/5069) + [gstack#5088](https://github.com/garrytan/gstack/pull/5088)) vs prior redesign `gstack@a7ae510aa6c8` ([gstack#5002](https://github.com/garrytan/gstack/pull/5002)), `pre4994` (`1328a3a3`), and two-pass plain Opus (`none-2x`) |
| **Effect Attribution** | **Harness / Skill calibration effect.** Holding Opus 5.5 fixed, `#5002` found locations (`19/30`) but labeled `87.3%` informational; adding symmetric severity calibration and precision-gate schema fixes in `#5069 + #5088` lifted `Recall@minP>=0.5` to `10/30` vs `0/30` plain while cutting cost `19.5%` vs `#5002`. |
| **Status / Corrections** | **KEEP (Row 1)** for Opus 5.5 on `gstack` PRs, with explicit `0.63` false blockers/PR caveat. Canonical results: [`#5069+#5088` confirmation](../../../wiki/board/2026-12-05-review-5088-heldout-confirmation-results/README.md) ([PR #535](https://github.com/garrytan/gstack-evals/pull/535), [`fe84a7ba`](https://github.com/garrytan/gstack-evals/commit/fe84a7ba84aa23536609fe30ac16c8a4c0ba2889)); prior run: [`#5002` incomplete run](../../../wiki/board/2026-12-03-review-5002-heldout-confirmation-results/README.md) ([PR #516](https://github.com/garrytan/gstack-evals/pull/516), [`53980329`](https://github.com/garrytan/gstack-evals/commit/53980329b7deb26fe15130f0afc3e1eeaa959de5)). |

## What changed our mind

Two days before this win, the `#5002` `/review` redesign had missed the blocking-bug bar on Opus 5.5 (`3/29` vs `2/29` plain `none-2x`, `p = 1.000`; official `INCOMPLETE` because `pre4994` hit `4/30` gaps). Inspecting `#5002`'s outputs showed why: Opus matched the defect region within `+/-25` lines on `19/30` PRs vs `10/30` plain (`p = 0.0225`), yet labeled `16/19` (`84.2%`) of those matches `INFORMATIONAL` and emitted zero `CRITICAL` findings on `20/30` PRs. Adding symmetric severity calibration, `<= 300L` specialist right-sizing (`#5069`), and `gstack-review-precision gate` JSONL alias/schema fixes (`#5088`) converted those suppressed detections into `10/30` precision-gated catches vs `0/30` for two-pass plain Opus while cutting paired API cost by `19.5%`.

## Observed behavior vs hypothesis

- **2026-12-03 (`#5002` redesign):** Official `INCOMPLETE` (`pre4994` `4/30` gaps `> 10%`). Intact `candidate` vs `none-2x` scored `3/29` (`10.34%`) vs `2/29` (`6.90%`) `Recall@minP>=0.5` (`+3.45 pp [-6.90, +13.79]`, `p = 1.00`), with `19/30` vs `10/30` severity-agnostic `+/-25L` location matches (`p = 0.0225`).
- **2026-12-05 (`#5069 + #5088` calibrated confirmation):** Cleared Row 1 (**KEEP**). `Recall@minP>=0.5` reached `33.33%` (`10/30`) vs `0.00%` (`0/30`) for `none-2x` (`+33.33 pp [+16.67, +50.00]`, two-sided sign-flip `p = 0.00199`, exact McNemar `p = 0.00195`, `10` wins / `0` losses). Co-primary `F1` hit `31.33%` vs `0.00%` (`p = 0.00097`).
- **Paired economics vs `#5002`:** Passed `-15 pp` non-inferiority on `Recall@minP>=0.5` (`34.48%` vs `13.79%`, `n = 29` complete pairs, `p = 0.00236`) while reducing mean API cost `19.5%` (`$2.92` vs `$3.63/PR`, `p = 0.00178`; all-30 ITT `$2.95` vs `$3.71/PR`, `-20.5%`) and cost per grader-matched blocker `70.7%` (`$7.70` vs `$26.30`).
- **False-blocker tradeoff:** Automated false blockers rose to `0.63/PR` (`19/30` unmatched blocking findings; Kuhn micro precision `36.7%`) vs `0.20/PR` for `#5002` (paired delta `+0.41/PR`, `p = 0.0467`) and `0.03/PR` for `none-2x`.

## Conditions & sample size

- **Sample:** `30` fresh sealed held-out `garrytan/gstack` pull requests per study (`120` sessions and `4,815` audited tool calls in `#5088`; `n = 29` complete pairs vs `baseline_5002`).
- **Grader:** Deterministic Kuhn bipartite matching by severity, file path, and `+/-25L` line proximity (`scripts/workbench/review-units-grader-v2.ts`, zero LLM judge).

## Limitations, counterexamples & nulls

- **Home-field repository:** All `30` held-out PRs came from `garrytan/gstack`; cross-repository generalization is unverified here.
- **Deterministic proximity matching, not human semantic verification:** `+/-25L` path/severity matching can credit incidental same-region findings or mark valid unfiled issues as false blockers.
- **Single-model calibration does not transfer:** Running active `gstack /review` on GPT-6.3 Astra seven days later (at `gstack@735065bcd832` in Codex CLI, explicitly not verified commit-identical to `679b8829215f`) failed on false blockers (`5.27` vs `1.20/PR`; [2026-12-12 note](2026-12-12-astra63-coding-and-active-review.md)).
- **Independent non-author report conversion pending:** Queued as Tier 1 in [docs/findings-index.md](../../findings-index.md).

## Pinned evidence & reproduction

- **Canonical `#5069 + #5088` confirmation:** [wiki/board/2026-12-05-review-5088-heldout-confirmation-results/README.md](../../../wiki/board/2026-12-05-review-5088-heldout-confirmation-results/README.md) ([PR #535](https://github.com/garrytan/gstack-evals/pull/535), [`fe84a7ba`](https://github.com/garrytan/gstack-evals/commit/fe84a7ba84aa23536609fe30ac16c8a4c0ba2889)), [preregistration](../../../wiki/plans/2026-12-05-review-5088-heldout-confirmation-prereg/README.md).
- **Prior `#5002` confirmation:** [wiki/board/2026-12-03-review-5002-heldout-confirmation-results/README.md](../../../wiki/board/2026-12-03-review-5002-heldout-confirmation-results/README.md) ([PR #516](https://github.com/garrytan/gstack-evals/pull/516), [`53980329`](https://github.com/garrytan/gstack-evals/commit/53980329b7deb26fe15130f0afc3e1eeaa959de5)), [preregistration](../../../wiki/plans/2026-12-02-review-5002-heldout-confirmation-prereg/README.md).
- **Offline verification of archived results (keyless, `$0`):** Both board bundles attach SHA-256-verified `analysis.json` files (`bun run wiki:check` verifies attachment hashes, and `bun run test:core` tests the Kuhn grader and sign-flip statistics without API keys).
- **Live experiment rerun (paid):** Repeating the 120 live Claude Opus 5.5 review sessions requires an Anthropic API key, Claude Code, paid API spend (~$2.92 to $3.71/PR per arm), and a fresh public PR cohort because the 30 sealed `gstack` PR bodies and answer keys remain off-repo.

## Next test

Test cross-model and cross-repository `/review` generalization (Opus 5.5, GPT-6.3 Astra, Gemini 4 Neon) under the **untested** matched `3 x 5` review compiler preregistration ([PR #587](https://github.com/garrytan/gstack-evals/pull/587)).

## Disclosures

`gstack` is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
