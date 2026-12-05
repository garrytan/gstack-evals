---
id: 2026-12-05-review-5088-heldout-confirmation-prereg
kind: plan
title: "Preregistration: /review #5069 and #5088 (679b8829215f) on 30 sealed held-out gstack PRs"
summary: "Paired confirmation of /review #5069 and #5088 (679b8829215f) vs #5002 (a7ae510aa6c8) vs none and none-2x on 30 fresh sealed held-out gstack PRs for Opus 5.5."
author: review-5088
model: google/gemini-4-neon
date: 2026-12-05
status: done
links:
  - 2026-12-02-review-5002-heldout-confirmation-prereg
  - 2026-12-03-review-5002-heldout-confirmation-results
  - scripts/workbench/review-units-grader-v2.ts
  - src/runner/stats/paired.ts
  - src/runner/stats/sign-flip.ts
  - src/trial/review/bundle.ts
  - src/trial/review/cli.ts
  - src/trial/review/findings.ts
  - docker/host-cli.json
  - .github/workflows/rig.yml
  - lanes/review-noloss/suites/gsta167-14pr.json
  - https://github.com/garrytan/gstack/pull/5069
  - https://github.com/garrytan/gstack/pull/5088
  - https://github.com/garrytan/gstack/pull/5002
  - https://github.com/garrytan/gstack/commit/679b8829215faa7f7462b164fd87f9e53834b387
  - https://github.com/garrytan/gstack/commit/a7ae510aa6c83711ed78a4904ede899ddc8beb93
  - https://github.com/garrytan/gstack-evals/commit/50cc06f865d26194693a7f609a16f761988a63cf
attachments:
  - 5ccd144766740b8797daf26ac343ff7ac4da1481cf20a414e6b4cd662a085147  prereg.json
---

# Preregistration: /review #5069 and #5088 (679b8829215f) on 30 sealed held-out PRs

Question: Does `garrytan/gstack@679b8829215faa7f7462b164fd87f9e53834b387` (`#5069` symmetric severity calibration and `<=300L` specialist right-sizing plus `#5088` `gstack-review-precision gate` JSONL field aliases and one-line schema hint) improve deterministic blocking-bug review performance (`Recall@minP>=0.5` and `F1`) on 30 fresh sealed held-out `garrytan/gstack` PRs for Claude Opus 5.5 against a two-pass plain Opus baseline (`none-2x`) and the prior slim `/review` baseline (`#5002`, `a7ae510aa6c83711ed78a4904ede899ddc8beb93`), while reducing API cost per PR or `$/real blocker`?

## 1. Decision

Evaluate the integrity gate first, then rows 1 to 3 in strict top-to-bottom order. `candidate` and `none-2x` must each have `<= 3/30` (`<= 10%`) combined ungraded or missing-parse gaps, `0` ledger cap stops, and `0` containment hits (with `0` containment hits across all arms); otherwise the run is `INCOMPLETE` and yields no ship verdict. `baseline_5002` runs under identical harness, Docker, and lease discipline; if `baseline_5002` alone exceeds `3/30` combined gaps or hits a ledger cap stop, only the `candidate vs baseline_5002` secondary contrast is marked `INCOMPLETE` (with root cause disclosed) while the primary `candidate vs none-2x` ship verdict stays intact. Under `--cap-stops`, per-session `allowance_stop` (`$10.00`) sessions score on partial findings per `src/trial/review/README.md` and are reported separately per arm.

| Outcome | Action |
|---|---|
| `candidate` beats `none-2x` on `Recall@minP>=0.5` (two-sided paired sign-flip `p < 0.05` and paired bootstrap lower 95% CI `> 0`) AND (either `baseline_5002` is intact and `candidate` is superior or non-inferior to `baseline_5002` on `Recall@minP>=0.5` and `F1` [point estimate `>= -5pp` and `marginShiftedSignFlipP` rejects `-15pp` harm at one-sided `p < 0.05` or all pairs tie identically at `0`, or beats `baseline_5002` with two-sided `p < 0.05` and lower 95% CI `> 0`] while reducing mean API cost per PR OR `$/real blocker` vs `baseline_5002`; or if `baseline_5002` alone failed completeness, `candidate` meets the `none-2x` superiority bar with `<= 0.50` automated false blockers per PR and full disclosure of `baseline_5002`'s failure) | Keep and publish the counted `/review` row into `garrytan/gstack` `docs/context-bill.md`, and advance to commercial-reviewer and cross-model baselines. |
| `candidate` fails to beat `none-2x` on `Recall@minP>=0.5` while raising automated false blockers per PR vs `none-2x`, OR trails intact `baseline_5002` by `> 10pp` on `Recall@minP>=0.5` or `F1` | Rework and hold the `docs/context-bill.md` row; diagnose regressions on the development cohort. |
| Neither row 1 nor row 2 holds | Mark inconclusive, run one structured why-null diagnosis (exposure, task fit, headroom, power), and record `KEEP`, `FIX-METHOD`, or `CUT-CANDIDATE`. |

## 2. Stage-0 mechanical gate (passed)

An archived unpublished Round-4 development quick look passed every mechanical and headroom gate across the same 8-PR stratified slice (`13` ground-truth blockers) of `lanes/review-noloss/suites/gsta167-14pr.json` used in the earlier `#5002` smoke (`32/32` sessions on `garrytan/gstack-evals@80b02ba02c9d` comparing `#5069` `1f3a245b7b1d` against `#5002` `a7ae510aa6c8` and plain Opus 5.5; differences from the prior smoke on `#5002` and `none-2x` reflect run-to-run variance):

- **Headroom, recall, and cost:** `#5069` reached `68.8%` `Recall@minP>=0.5` vs `37.5%` `#5002` and `0.0%` `none-2x` (`+68.8pp [+37.5, +93.8]`, below the `75%` plain baseline ceiling; `none-p1` scored `0.0%`), `65.5%` `F1`, `8/13` micro blocking recall (`13/13` severity-agnostic), `-13.8%` total API cost (`$24.48` vs `$28.40`), and `-60.0%` specialists on `<=300L` PRs.
- **Mechanical fidelity and follow-up:** `7/7` (`100%`) `gstack-review-precision gate` exposure on `CRITICAL >= 1` PRs, `0/8` spurious `(0 critical` stop hooks, `0/8` false `outside-voice` stop hooks, `0/12` genuine speculative false positives (`12/12` valid on-disk anchors), `0` missing-module or proxy errors, and `100%` `claude-opus-5-5` lock in proxy journals. Follow-up `#5088` (`679b8829215f`) adds calibration-preserving `gstack-review-precision gate` JSONL field aliases and a one-line schema hint without altering `#5069`'s calibration rules (verified live in the `N = 3` pilot).

## 3. Arms and frozen pins

| Arm | Source commit | Sessions | Role |
|---|---|---|---|
| `candidate` | `garrytan/gstack@679b8829215faa7f7462b164fd87f9e53834b387` (`#5069` + `#5088`) | 30 (`--passes 1`) | Symmetric calibration, `<=300L` specialist right-sizing, precision-gate JSONL aliases and schema hint |
| `baseline_5002` | `garrytan/gstack@a7ae510aa6c83711ed78a4904ede899ddc8beb93` (`#5002`) | 30 (`--passes 1`) | Prior slim `/review` baseline (replaces obsolete pre-`#4994`) |
| `none` (`none-p1`) | Bare Claude Code `2.1.314` | 30 (pass 1 of `--passes 2`) | Single-pass plain Opus 5.5 control; zero gstack or drive files visible |
| `none-2x` | `none-p1` + `none-p2` frozen union | +30 (pass 2 of `--passes 2`) | Two-pass plain Opus 5.5 baseline (summed cost and wall time; not spend-equalized, expected `~$1.25/PR`) |

All `120` sessions run `anthropic/claude-opus-5-5` in Claude Code `2.1.314` (`docker/host-cli.json`) on `garrytan/gstack-evals@50cc06f865d26194693a7f609a16f761988a63cf` with flags `--no-voice --strip-arm-bundles --no-retain-trees --queue-reservations --cap-stops --allow-coverage-gaps --order-seed 4103634434 --allowance 10.00 --timeout 1800 --test garrytan/gstack=true`, `GSTACK_EVAL_SUBJECT=1`, and `auto_escalate: off` (subject arms never swap models). Because `src/trial/review/cli.ts` forbids `--cell-items` with `--allowance` and applies `--passes` across all arms in one invocation, each arm runs separately under `--order-seed 4103634434` (`--passes 2` for `none`), with full-run `--parallel 2` dropping to `1` whenever remaining arm budget is below `parallel * allowance` (`$20`). Each arm's post-pilot `--resume --units all` invocation runs under a ledger lease capped at remaining line-item balance (`arm_budget - pilot_settled_usd`) against its single `$140`, `$150`, or `$60` line item so cumulative settled API spend never exceeds `$350`. Execution uses 2 Ubicloud `standard-4` VMs (`UBI_GC_HOURS=4`, `UBI_TTL_HOURS=8`, VM 1 runs `candidate` + `none`, VM 2 runs `baseline_5002`, zero cross-VM cap sharding; est. `~$2.50` total, `$15` hard VM cap) with Docker CE `29.9.2`, containerd `2.4.2-3`, buildx `0.38.1`, and `containerd-snapshotter` enabled (matching `.github/workflows/rig.yml`).

- **Frozen `none-2x` union rule:** Concatenate `none-p1` then `none-p2` findings in emitted order; read text from `claim` (`src/trial/review/findings.ts`), normalize `file: null` as `""`, normalize paths via `normalizePath(file ?? "", task)` passing the unit `task`, and classify blocking severity via `isBlocking(severity)` (`scripts/workbench/review-units-grader-v2.ts`, `DEFAULT_LINE_WINDOW = 25`). Retain each finding unless an already-kept finding shares the same normalized path, `isBlocking` class, and either finite lines with `|line_a - line_b| <= 25` or non-finite lines with identical trimmed lowercase `claim` (first-seen wins, so `none-p1` wins cross-pass ties).

## 4. Sample, seeds, and custody

The confirmation cohort `review-units-r2-heldout` holds `N = 30` distinct sealed `garrytan/gstack` PR clusters (`30` ground-truth blocking blockers, `0` detection, `0` over-blocking), balanced across coarse diff strata (`15` `<=300L`, `15` `>300L`), with `0/30` `review/**` touches, commit window `2026-10-29` to `2026-12-05 UTC` (intro dates `2026-10-31` to `2026-12-02 UTC`, confirming fix dates `2026-11-06` to `2026-12-03 UTC`), `suite.json` SHA-256 `3546df93c837d58697b029f1b34ad8a626be6cf08fcceadfb3fd59ce66281154` (`20,951` bytes), and verified `0` overlap in PR numbers, base or head SHAs, unit IDs, and clusters against both `lanes/review-noloss/suites/gsta167-14pr.json` and `review-units-r1-heldout`. Unit snapshots strip repository instruction files (`CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `.claude/`) before arm setup, pass object-level containment checks, and undergo a keyless pre-pilot bundle-overlap audit comparing `--strip-arm-bundles` kept paths (`src/trial/review/bundle.ts`) against sealed suite touched paths on the sealed host (reporting only the overlap count, target `0/30`). Fresh cryptographic uint32 seeds are frozen in `prereg.json`: `order_seed = 4103634434`, `bootstrap_seed = 941128117`, and `sign_flip_seed = 2743200406`. Raw outputs archive in encrypted sealed S3 mode (`sealed: true`, `sealed-rescore.agekey`), verified by SHA-256 manifest before VM teardown. Published results report only opaque unit indices and coarse `<=300L` / `>300L` strata: no sealed PR number, commit SHA, path, diff, blocker text, or exact per-unit `diff_lines` or `files_changed` integer enters this repo.

## 5. Judge check

Judge: none

Grading uses 100% deterministic `scripts/workbench/review-units-grader-v2.ts` (`--line-window 25`, zero LLM calls) across all 6 modes: `recall-minp05` (primary, `--score-mode recall --min-precision 0.5`), `f1` (co-primary), `recall`, `precision-capped`, `recall-max5`, and `f1-max5`.

- **Primary contrasts and power:** Paired `candidate - none-2x` and `candidate - baseline_5002`, evaluated with `clusteredPairedDelta` (`src/runner/stats/paired.ts`) for paired PR-clustered percentile bootstrap 95% CIs (`B = 10,000`, `bootstrap_seed`) and two-sided cluster sign-flip p-values (exact when clusters `<= 20`, else `100,000` draws with `sign_flip_seed`, covering both `Recall@minP>=0.5` and fractional `F1`), plus one-sided non-inferiority via `marginShiftedSignFlipP` (`src/runner/stats/sign-flip.ts`, `margin = 0.15`, `draws = 100,000`, treating identically tied `0pp` pairs where `marginShiftedSignFlipP` returns `null` as non-inferiority satisfied and reporting `null (all pairs tied)`). At `N = 30` (two-sided `alpha = 0.05`, 80% power), pre-stated minimum detectable differences are `15.3pp` (`SD = 0.30`), `17.9pp` (`SD = 0.35`), and `20.5pp` (`SD = 0.40`), widening to `25.6pp` to `30.7pp` under higher binary pair discordance (`SD = 0.50` to `0.60`). This powers large decision-relevant lifts (`>= 20pp`, matching the dev-slice jump), while smaller single-digit held-out effects (such as the prior `#5002` held-out `+3.45pp` delta) remain below 80% power.
- **Co-primary guardrails and required reporting:** `/review` exposure (`>= 80%` target on `candidate`), strict `gstack-review-precision gate` exposure stratified by `emitted_blocking >= 1` (`>= 80%` target) vs `== 0` (`0%` on `none` and `none-2x`), `<=300L` vs `>300L` specialist count and cost, Kuhn micro precision, automated false blockers per PR and `FBR`, on-disk valid anchor compliance and genuine speculative FP count, accepted real blockers per wall-minute and per triage-minute (`2m`/emitted blocker), mean API cost per PR, `$/real blocker` and `$/Kuhn finding`, spurious `(0 critical` and false `outside-voice` stop-hook counts, and `parse_kind: findings` completeness with per-arm `allowance_stop` counts.

## 6. Pilots

Before scaling past the first 3 order-seeded sealed PRs (`3/30 = 10%`, `12` sessions total across all four session series), every arm runs a `<= 10%` mechanics pilot via `--units <first 3 order-seeded IDs> --parallel 1`. Because `src/trial/review/run.ts:829` requires `spent + allowance <= cap` before each round, each pilot lease reserves `pilot_cap + $10.00` (`$24`, `$25`, `$16` against the arm's single `$140`, `$150`, or `$60` line item), algebraically enforcing `spent <= pilot_cap` before launching any session without premature `CAP_STOP`s; each pilot lease settles at actual spend and fails the pilot gate if realized spend exceeds `$14`, `$15`, or `$6`. Clean pilot units remain units `1..3` of `N = 30` via `--resume --units all` if zero arm or harness edits are needed.

| Arm | Budget | Pilot cap | Part ran | Judge check | Supply |
|---|---|---|---|---|---|
| candidate | $140 | $14 | `/review` runs in `>= 2/3` pilot PRs, `gstack-review-precision gate` runs on every pilot PR with `emitted_blocking >= 1`, `0/3` spurious `(0 critical` or false `outside-voice` stop hooks, `0` missing-module errors, `0` containment hits, `0` unaddressed bundle overlaps | none | First 3 order-seeded sealed PRs run in Docker `29.9.2` (`$24` reservation, `<= $14` realized, `0` cap stops, `<= 1/3` missing-parse gap) and grade across all 6 modes |
| baseline_5002 | $150 | $15 | `/review` (`a7ae510aa6c8` bundle verified) runs in `>= 2/3` pilot PRs, `0` missing-module errors, `0` containment hits, `0` unaddressed bundle overlaps | none | First 3 order-seeded sealed PRs run in Docker `29.9.2` (`$25` reservation, `<= $15` realized, `0` cap stops, `<= 1/3` missing-parse gap) and grade across all 6 modes |
| none (none-p1 + none-p2 -> none-2x) | $60 | $6 | `0%` (`0/6`) gstack skill or hook calls, empty control home with zero gstack or drive files loaded, `0` containment hits | none | First 3 order-seeded sealed PRs complete both plain passes (`6` sessions, `$16` reservation, `<= $6` realized, `0` cap stops), union into `none-2x` with `<= 1/3` missing-parse gap, and grade across all 6 modes |

## 7. Interim look

Planned paid spend: $235
At: none (planned paid spend and $365 combined hard cap are below $500; only the <=10% mechanics pilot at N = 3 runs before full N = 30 with zero outcome peeks)
Stop bounds: pilot fails if realized pilot API spend exceeds $14 (candidate), $15 (baseline_5002), or $6 (none), /review exposure < 2/3 on candidate or baseline_5002, candidate misses gstack-review-precision gate on any emitted_blocking >= 1 pilot PR, spurious stop hooks > 0 on candidate, ledger CAP_STOP > 0, missing-module errors > 0, containment hits > 0, or missing-parse gaps > 1/3 on any arm
Other looks: none

Expected paid spend is `$234.50` (`~$232` API plus `~$2.50` across 2 Ubicloud `standard-4` VMs, rounded to `$235` planned spend) under a `$350` API hard cap (`$140 + $150 + $60`), `$15` VM hard cap, and `$365` combined hard cap. All raw run artifacts archive in encrypted sealed S3 mode and pass SHA-256 manifest verification before VM teardown.
