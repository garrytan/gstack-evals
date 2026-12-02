---
id: 2026-12-02-review-5002-heldout-confirmation-prereg
kind: plan
title: "Preregistration: /review #5002 (a7ae510aa6c8) on 30 sealed held-out gstack PRs"
summary: "Paired confirmation of /review #5002 (a7ae510aa6c8) vs pre-#4994 (1328a3a3) vs none and none-2x on 30 sealed held-out gstack PRs for Opus 5.5."
author: review-5002
model: google/gemini-4-neon
date: 2026-12-02
status: open
links:
  - scripts/workbench/review-units-grader-v2.ts
  - src/runner/stats/sign-flip.ts
  - docker/host-cli.json
  - .github/workflows/rig.yml
  - lanes/review-noloss/suites/gsta167-14pr.json
  - https://github.com/garrytan/gstack/pull/5002
  - https://github.com/garrytan/gstack/commit/a7ae510aa6c83711ed78a4904ede899ddc8beb93
  - https://github.com/garrytan/gstack/commit/1328a3a30f780b3041fea02a1c750d0462196e52
  - https://github.com/garrytan/gstack-evals/commit/b912480c50060c8eca900fb3759a28e4deee60dc
attachments:
  - 74dd42ea0c7ff402fa8028214bcfc35ef4ce02e18d9c61af958402cc58209023  prereg.json
---

# Preregistration: /review #5002 (a7ae510aa6c8) on 30 sealed held-out PRs

Question: Does `garrytan/gstack#5002` (`a7ae510aa6c83711ed78a4904ede899ddc8beb93`: slim `<2k`-token `/review`, 4-part source-anchored blocker gate, restored `>300L` specialist dispatch, stop-hook JSON preservation with `outside-voice` auto-waive, and inline Step-4 dedup and gate rules) improve deterministic blocking-bug review performance (`Recall@minP>=0.5` and `F1`) on 30 sealed held-out `garrytan/gstack` PRs for Claude Opus 5.5 against cost-matched 2-pass plain Opus (`none-2x`) and pre-redesign `/review` (`1328a3a30f780b3041fea02a1c750d0462196e52`), while reducing false blockers and `$/real blocker`?

## 1. Decision

Evaluate the integrity gate first, then rows 1 to 3 in strict top-to-bottom order. Any arm with `> 10%` ungraded or missing-parse gaps (`> 3/30`), a ledger cap stop, or a confirmed containment hit is incomplete and yields no ship verdict. Under `--cap-stops`, per-session `allowance_stop` (`$10.00`) sessions score on their partial findings per `src/trial/review/README.md` and are reported separately per arm.

| Outcome | Action |
|---|---|
| `candidate` beats `none-2x` on `Recall@minP>=0.5` (two-sided paired sign-flip `p < 0.05` and paired bootstrap lower 95% CI `> 0`) AND is non-inferior or superior to `pre4994` on `Recall@minP>=0.5` and `F1` (point estimate `>= -5pp` and `marginShiftedSignFlipP` rejects `-15pp` harm at one-sided `p < 0.05`, or beats `pre4994` with two-sided `p < 0.05` and lower 95% CI `> 0`) while reducing false blockers per PR OR `$/real blocker` vs `pre4994` | Keep and publish the counted `/review` row into `context-bill`, and advance to commercial-reviewer and cross-model baselines. |
| `candidate` trails `pre4994` by `> 10pp` on `Recall@minP>=0.5` or `F1`, OR fails to beat `none-2x` on `Recall@minP>=0.5` while raising false blockers per PR vs `none-2x` | Roll back or rework: hold the `context-bill` row and diagnose regressions on the development cohort. |
| Neither row 1 nor row 2 holds | Mark inconclusive, run one structured why-null diagnosis (exposure, task fit, headroom, power), and record `KEEP`, `FIX-METHOD`, or `CUT-CANDIDATE`. |

## 2. Stage-0 mechanical gate (passed)

The pre-preregistration development smoke check passed every mechanical and headroom gate across 8 stratified PRs (`13` ground-truth blockers) from `lanes/review-noloss/suites/gsta167-14pr.json` (`32/32` sessions on `garrytan/gstack-evals@b912480c5006`):

- **Headroom and performance:** `candidate` reached `50.0%` `F1` and `50.0%` `Recall@minP>=0.5` (`85.7%` Kuhn micro precision, `0` genuine speculative false blockers) vs `none-2x` at `20.8%` `F1` and `18.8%` `Recall@minP>=0.5` (well below the `75%` plain baseline ceiling; `none-p1` scored `0.0%`).
- **Mechanical fidelity:** `0/8` false `outside-voice` stop-hook fires on `candidate`, `7/8` (`87.5% >= 50%`) `gstack-review-precision gate` runs, `8/8` valid `parse_kind: findings` parses on `candidate` and `none-2x`, `0` missing-module errors, `0` unknown or refused proxy calls, and `100%` `claude-opus-5-5` lock verified in proxy journals.

## 3. Arms and frozen pins

| Arm | Source commit | Sessions | Role |
|---|---|---|---|
| `candidate` | `garrytan/gstack@a7ae510aa6c83711ed78a4904ede899ddc8beb93` (`#5002`) | 30 (`--passes 1`) | Slim `<2k`-token `/review`, 4-part blocker gate, restored `>300L` dispatch, stop-hook auto-waive |
| `pre4994` | `garrytan/gstack@1328a3a30f780b3041fea02a1c750d0462196e52` (`#4992`) | 30 (`--passes 1`) | Pre-redesign `/review` baseline |
| `none` (`none-p1`) | Bare Claude Code `2.1.314` | 30 (pass 1 of `--passes 2`) | Single-pass plain Opus 5.5 control; zero gstack or drive files visible |
| `none-2x` | `none-p1` + `none-p2` frozen union | +30 (pass 2 of `--passes 2`) | Cost-matched two-pass plain Opus 5.5 baseline (summed two-pass cost and wall time) |

All `120` sessions run `anthropic/claude-opus-5-5` in Claude Code `2.1.314` (`docker/host-cli.json`) on `garrytan/gstack-evals@b912480c50060c8eca900fb3759a28e4deee60dc` with flags `--no-voice --strip-arm-bundles --no-retain-trees --queue-reservations --cap-stops --allow-coverage-gaps --order-seed 4019272618 --allowance 10.00 --timeout 1800 --test garrytan/gstack=true`, `GSTACK_EVAL_SUBJECT=1`, and `auto_escalate: off` (subject arms never swap models). Because `src/trial/review/cli.ts` forbids `--cell-items` alongside `--allowance` and shares `--passes` across arms in one invocation, each arm runs as its own invocation under `--order-seed 4019272618` with its per-arm `--spend-cap` (`$150`, `$150`, `$60`; `--passes 2` for `none`), dropping `--parallel` to `1` whenever remaining arm budget is below `parallel * allowance`. Execution uses Ubicloud VMs with Docker CE `29.9.2`, containerd `2.4.2-3`, buildx `0.38.1`, and `containerd-snapshotter` enabled (matching `.github/workflows/rig.yml`).

- **Frozen `none-2x` union rule:** Concatenate `none-p1` findings in emitted order followed by `none-p2` findings in emitted order; normalize paths with `normalizePath(file, task)` and blocking class with `isBlocking(severity)` from `scripts/workbench/review-units-grader-v2.ts`. Retain each finding unless an already-kept finding shares the same normalized path, same `isBlocking` class, and either finite lines within `|line_a - line_b| <= 25` (`DEFAULT_LINE_WINDOW`) or non-finite lines with identical trimmed lowercase title (first-seen representative wins, so `none-p1` wins cross-pass ties).

## 4. Sample, seeds, and custody

The confirmation set holds `N = 30` distinct sealed `garrytan/gstack` PR clusters (`30` blockers) from the sealed held-out suite (SHA-256 `fee4c9de0319756b96c562d35c39a004efcae2208403ca461dcb2356478fe2b5`), mined from commits strictly after `#3596` through `4f96df4d7574a47e4f62ef0d94f3c50530aa44ae` excluding `review/**` diffs, with zero overlap against `lanes/review-noloss/suites/gsta167-14pr.json`. Unit snapshots strip repository instruction files (`CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `.claude/`) before arm setup and pass object-level containment checks. Fresh cryptographic uint32 seeds are frozen in `prereg.json`: `order_seed = 4019272618` (passed via `--order-seed`), `bootstrap_seed = 1607375265` (`B = 10,000` paired PR-clustered bootstrap resamples), and `sign_flip_seed = 2661022832` (`100,000` sign-flip draws when non-zero clusters exceed `20`). Raw outputs archive in encrypted sealed S3 mode (`sealed: true`, recipient matching `sealed-rescore.agekey`), verified by SHA-256 manifest before VM teardown; no PR number, commit SHA, path, diff, or blocker text from the sealed suite enters this repo.

## 5. Judge check

Judge: none

Grading uses 100% deterministic `scripts/workbench/review-units-grader-v2.ts` (line window `25`, zero LLM calls) across all 6 modes: `recall-minp05` (primary, `--score-mode recall --min-precision 0.5`), `f1` (co-primary), `recall`, `precision-capped`, `recall-max5`, and `f1-max5`.

- **Primary contrasts and power:** Paired `candidate - none-2x` and `candidate - pre4994`, evaluated with paired PR-clustered bootstrap 95% CIs (`B = 10,000`), paired two-sided sign-flip p-values (exact when non-zero PR pairs `<= 20`, else `100,000` seeded draws), and one-sided non-inferiority via `marginShiftedSignFlipP` (`src/runner/stats/sign-flip.ts`, `margin = 0.15`, `draws = 100,000`). At `N = 30` (two-sided `alpha = 0.05`, 80% power), pre-stated minimum detectable differences are `15.3pp` (`SD = 0.30`), `17.9pp` (`SD = 0.35`), and `20.5pp` (`SD = 0.40`); on 1-blocker/PR binary outcomes under higher pair discordance (`SD = 0.50` to `0.60`), the sensitivity MDD widens to `25.6pp` to `30.7pp`.
- **Co-primary guardrails:** Kuhn micro precision, false blockers per PR and false blocker rate (`FBR`), on-disk valid anchor compliance and speculative FP count, accepted real blockers per wall-minute and per triage-minute (`2m`/emitted blocker), `$/real blocker` and `$/Kuhn finding`, false `outside-voice` stop-hook fire count, `parse_kind: findings` completeness and per-arm `allowance_stop` counts, and strict precision-gate exposure (`>= 50%` on `candidate`, `0%` on `none` and `none-2x`).

## 6. Pilots

Before scaling past the first 3 order-seeded sealed PRs (`3/30 = 10%`, `12` sessions total across all four session series), every arm runs a `<= 10%` mechanics pilot via its own `--spend-cap` invocation. Clean pilot units remain units `1..3` of `N = 30` if zero arm or harness edits are needed.

| Arm | Budget | Pilot cap | Part ran | Judge check | Supply |
|---|---|---|---|---|---|
| candidate | $150 | $15 | `gstack-review-precision gate` runs in `>= 50%` (`>= 2/3`) pilot PRs, `0/3` false `outside-voice` stop hooks, `0` missing-module errors, `0` containment hits | none | First 3 order-seeded sealed PRs run in Docker `29.9.2` with `<= 1/3` missing-parse gap and grade across all 6 modes |
| pre4994 | $150 | $15 | Pre-redesign `/review` runs in `>= 50%` (`>= 2/3`) pilot PRs (`1328a3a3` bundle verified), `0` missing-module errors, `0` containment hits | none | First 3 order-seeded sealed PRs run in Docker `29.9.2` with `<= 1/3` missing-parse gap and grade across all 6 modes |
| none (none-p1 + none-p2 -> none-2x) | $60 | $6 | `0%` (`0/6`) gstack skill or hook calls, empty control home with zero gstack or drive files loaded, `0` containment hits | none | First 3 order-seeded sealed PRs complete both plain passes (`6` sessions), union into `none-2x` with `<= 1/3` missing-parse gap, and grade across all 6 modes |

## 7. Interim look

Planned paid spend: $253
At: none (planned paid spend and $375 combined hard cap are below $500; only the <=10% mechanics pilot at N = 3 runs before full N = 30 with zero outcome peeks)
Stop bounds: pilot fails if exposure < 50% on candidate or pre4994, missing-module errors > 0, containment hits > 0, or missing-parse gaps > 1/3 on any arm
Other looks: none

Expected paid spend is `~$253` (`~$245` API plus `~$8` Ubicloud VM) under a `$360` API hard cap (`$375` combined cap). All raw run artifacts archive in encrypted sealed S3 mode and pass SHA-256 manifest verification before VM teardown.
