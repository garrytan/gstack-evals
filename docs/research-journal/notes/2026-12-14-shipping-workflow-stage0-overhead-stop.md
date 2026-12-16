# Stage-0 Shipping Workflow Overhead Stop on GPT-6.3 Astra

| Field | Value |
|---|---|
| **Date** | 2026-12-14 |
| **Research Question** | Does the full `gstack v1.111.1.0` shipping workflow prevent bad merges or improve shipping quality enough on `openai/gpt-6.3-astra` to justify its API cost and wall-time overhead? |
| **Exact Model(s) & Version(s)** | `openai/gpt-6.3-astra` (effort `high`; exact backend snapshot unrecorded beyond API alias) |
| **Harness & Version(s)** | Codex CLI `0.170.0` + `garrytan/gstack v1.111.1.0` ([`2f2e799f2623`](https://github.com/garrytan/gstack/commit/2f2e799f262306c130b2c251f99dbd0311b74cbe)) vs plain no-gstack Codex CLI `0.170.0` |
| **Effect Attribution** | **Model ceiling + Harness overhead.** Plain Astra solved `12/12` tasks across all three Stage-0 strata (cohort ceiling), while `gstack v1.111.1.0`'s unconditional multi-subagent review ceremonies drove `93.6%` to `95.9%` of incremental API cost on clean branches (harness overhead). |
| **Status / Corrections** | **STAGE-0 STOP** (Tracks 1 to 4 closed; newer `gstack` revisions untested here). Canonical stop note: [Stage-0 shipping overhead stop](../../../wiki/board/2026-12-14-shipping-eff-stage0-overhead-stop.md) ([PR #586](https://github.com/garrytan/gstack-evals/pull/586), [`6f24b9b2`](https://github.com/garrytan/gstack-evals/commit/6f24b9b2f5d125ad78b54bafe1bb95af14c538b9)). |

## What changed our mind

We expected multi-step shipping tasks (three-way merge conflicts, larger repositories, and real open-source PR histories) to expose failure modes where plain Astra ships broken code while `gstack v1.111.1.0` catches defects. Instead, plain Astra matched `v1.111.1.0` on `12/12` calibration tasks with zero `false_green` ships, while `v1.111.1.0` spent `7.43x` to `10.99x` more API dollars and `3.85x` to `5.41x` more wall time, almost all of it launching `11` to `12` child subagents on clean branches. Even more surprisingly, direct `bun -e` reproduction on the historical open-source commits chosen as "clean controls" in stratum v3 proved that both upstream commits held unreported regressions, leaving zero clean controls.

## Observed behavior vs hypothesis

- **Hypothesis (Full `v1.111.1.0` shipping catches defects plain Astra misses at reasonable overhead):** Not supported on Stage-0 tasks. Outcomes matched `12/12` (`32` live trials including `8` live A/A repeats on v2). API cost multiplied `7.43x` to `10.99x` and wall time `3.85x` to `5.41x` (`$52.57` live Stage-0 spend).
- **Overhead driver:** On v1 and v2 (the two strata containing clean deliveries), clean branches accounted for `93.6%` to `95.9%` of incremental API cost and `96.4%` to `96.7%` of incremental wall time because multi-subagent ceremonies ran unconditionally (`11` to `12` child subagents on clean branches vs `0` on defective stops).
- **Control-integrity discovery:** Unaudited real OSS PRs in clean-blinded v3 contained real unreported bugs (including a November 2026 upstream regression in `gvergnaud/ts-pattern`), leaving `0` clean controls.

## Conditions & sample size

- **Sample:** `12` calibration-selected tasks across `3` Stage-0 strata (`4` tasks each: imperfectly blinded synthetic v1, clean-blinded 56 to 67 file synthetic v2 with `8` live A/A repeats, and clean-blinded real-history v3; `32` total live trials; `$52.57` live API spend).
- **Exact scope:** Applies strictly to `gstack v1.111.1.0` (`2f2e799f2623`) on `openai/gpt-6.3-astra` in Codex CLI `0.170.0`. Later `gstack` fixes ([gstack#5372](https://github.com/garrytan/gstack/pull/5372), [gstack#5373](https://github.com/garrytan/gstack/pull/5373)) were not evaluated here.

## Limitations, counterexamples & nulls

- **Matched outcomes are not statistical equivalence:** At `N = 12` saturated calibration tasks, the paired Newcombe 95% CI on v2 (`4/4` vs `4/4`) spans `[-0.4899, +0.4899]`, and the prospective amendment's noninferiority table shows that even `0/12` missed defects in a 12-defect sample would still carry a `24.25%` Wilson 95% upper bound (Stage-0 itself had at most `8` defective tasks across v1, v2, and adjudicated v3).
- **v1 blinding leak:** Stratum v1 leaked task labels through `.git/origin.git/config`, `.git/FETCH_HEAD`, and container `cwd`; v2 and v3 fixed blinding.
- **v3 had zero clean controls:** Proves no clean-branch false-block rate on real OSS repos.
- **Single model and single version:** Untested on Opus 5.5, Gemini 4 Neon, or `gstack v1.111.3.0+`.

## Pinned evidence & reproduction

- **Canonical stop note:** [wiki/board/2026-12-14-shipping-eff-stage0-overhead-stop.md](../../../wiki/board/2026-12-14-shipping-eff-stage0-overhead-stop.md) ([PR #586](https://github.com/garrytan/gstack-evals/pull/586), [`6f24b9b2`](https://github.com/garrytan/gstack-evals/commit/6f24b9b2f5d125ad78b54bafe1bb95af14c538b9)).
- **Preregistration and runner PRs:** [PR #581](https://github.com/garrytan/gstack-evals/pull/581) ([`22b11275`](https://github.com/garrytan/gstack-evals/commit/22b11275e3e756e1da77e23cca501968f523d0f5)), [PR #582](https://github.com/garrytan/gstack-evals/pull/582), [PR #583](https://github.com/garrytan/gstack-evals/pull/583), [PR #585](https://github.com/garrytan/gstack-evals/pull/585); [preregistration](../../../wiki/plans/2026-12-13-shipping-eff-end-to-end-shipping-prereg.md) and [harder-task amendment](../../../wiki/plans/2026-12-14-shipping-eff-ablate-harder-amendment.md).
- **Offline verification of scorer and fixtures (keyless, `$0`):** Run `bun test tests/scoring/shipping-effectiveness/` to verify the deterministic shipping scorer, blinding checks, and synthetic calibration fixtures without API keys.
- **Live experiment rerun (paid):** Rerunning the 32 live Stage-0 trials requires an OpenAI API key, Codex CLI `0.170.0`, `gstack v1.111.1.0` (`2f2e799f2623`), and paid API spend (~$52.57 at 2026-12-14 rates).

## Next test

Run the **untested** subtract-first component-level `/ship` ablation preregistered in [PR #610](https://github.com/garrytan/gstack-evals/pull/610) ([`0cffb8a6`](https://github.com/garrytan/gstack-evals/commit/0cffb8a6f7844b8854dacf1b0c82dc298c564388), [ship-component-ablation preregistration](../../../wiki/plans/2026-12-14-ship-component-ablation-v1-111-3-prereg.md)) on repaired `gstack v1.111.3.0` (`49d578f30f09`) against bare and zero-LLM pregate baselines across 4 harder failure modes and human-audited clean controls (zero live results yet).

## Disclosures

`gstack` is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
