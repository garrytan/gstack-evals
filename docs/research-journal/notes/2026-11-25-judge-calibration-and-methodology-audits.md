# Judge Provenance Audit, Cross-Family Judge Checks, and Containment Corrections

| Field | Value |
|---|---|
| **Date** | 2026-11-25 (spanning 2026-11-09 claim check, 2026-11-12 containment, 2026-11-21 judge floor, 2026-11-25 judge audits, and 2026-12-08 proxy caps) |
| **Research Question** | Which historical findings rested on unchecked model judges, overstated verdicts, or leaking container images, and what methodological rules prevent those errors? |
| **Exact Model(s) & Version(s)** | Cross-family auditors and checked judges: `google/gemini-4-neon` (cross-family verifier), `anthropic/claude-opus-5-5`, `openai/gpt-6.1-sol`, `openai/gpt-6.2-astra`, `particle-ai/particle-1` (exact dated backend snapshots unrecorded on November aliases) |
| **Harness & Version(s)** | Offline keyless audit scripts over committed `wiki/board/` bundles and Docker SWE-rebench images (`bun run wiki:check`, `src/runner/proxy/`, `scripts/wiki.ts`); zero live subject skill arms |
| **Effect Attribution** | **Method / Judge / Instrument effect.** Exposed unchecked model judges across 24 historical posts, withdrew failed `/review` adjudication/new-blocker counts (R2 `kappa = 0.0`; Stacks Round 1 `kappa = 0.254`), tightened overstated verdict labels across 7 posts, and quantified git-history leakage in SWE-rebench images. |
| **Status / Corrections** | **Active methodological corrections and standing policy decisions.** Key PRs: [PR #452](https://github.com/garrytan/gstack-evals/pull/452) ([`917d212e`](https://github.com/garrytan/gstack-evals/commit/917d212e1b5ea6d55d3c9e1d45220c5e0d3bd6b0)), [PR #458](https://github.com/garrytan/gstack-evals/pull/458) ([`4fccc259`](https://github.com/garrytan/gstack-evals/commit/4fccc259987b09df2a689486484e18502f126489)), [PR #459](https://github.com/garrytan/gstack-evals/pull/459) ([`9971cf59`](https://github.com/garrytan/gstack-evals/commit/9971cf59207928f0c9fc3d0c5a95588d0c479916)), plus [claim-check corrections](../../../wiki/board/2026-11-09-geva-431-claim-check-corrections.md), [containment correction](../../../wiki/board/2026-11-12-geva-529-containment-note-correction.md), [100-label judge floor](../../../wiki/board/2026-11-21-geva-571-judge-label-floor.md), and [output caps / stop sub-codes](../../../wiki/board/2026-12-08-core-slice-caps-judge-stages.md). |

## What changed our mind

Early eval posts often reported "the judge passed its check" without clarifying that the reference labels came from other models rather than human engineers. Auditing 24 historical posts (`#452`) and re-checking key `/review`, trust-but-verify, and engineering-review judges against `google/gemini-4-neon` (`#458`, `#459`) proved that model-judge agreement can silently collapse to `kappa = 0.0` on subjective new-blocker adjudication even while matching-judge agreement stays high. Separately, inspecting SWE-rebench container images showed ~3 in 10 images left upstream fix commits reachable in git history, and `particle-1` searched and read those answers in `73/400` L1 sessions while Opus 5.5 almost never did.

## Observed behavior vs hypothesis

- **24-post judge-label provenance audit (2026-11-25, [PR #452](https://github.com/garrytan/gstack-evals/pull/452)):** Confirmed zero human annotators checked the model judges behind 24 historical posts. Added explicit provenance labels distinguishing "judge checked against model labels only" from "one model's opinion, unchecked" and fixed three wording errors without altering any headline count or verdict.
- **Cross-family Neon judge checks (2026-11-25, [PR #458](https://github.com/garrytan/gstack-evals/pull/458) and [PR #459](https://github.com/garrytan/gstack-evals/pull/459)):**
  - **`/review` judges:** R2's same-bug matching judge (`kappa = 0.95`) and R1's adjudication judge (`kappa = 0.65`, weak) agreed with Gemini 4 Neon, but **two new-blocker / adjudication judges failed the `0.6` bar (R2 `kappa = 0.0`; Stacks Round 1 `kappa = 0.254`)**, withdrawing both studies' new-blocker and false-blocker adjudication counts.
  - **Trust-but-verify (TBV):** Frozen GPT-6.1 Sol judge failed against Gemini 4 Neon at `kappa = 0.52` (empty-reply truncation); post-hoc rerun of `10` empty replies raised it to `kappa = 0.774` (still not human-checked). Opus 5.5 judge on Sol/`particle-1` agreed at `kappa = 0.771 [0.60, 0.915]`. Eng-review stage-1 Astra judge agreed at `kappa = 0.90 [0.75, 1.0]`. One person checked two Jev routing label sets.
- **Seven-post claim check (2026-11-09):** Keyless reruns reproduced every checked number across seven early results posts (`L1`, `CEO stage 2`, `G admission`, `Run D`, `Panel v3`, etc.), while narrowing overstated `CUT-CANDIDATE` labels to `FIX-METHOD` on task fit or ceiling.
- **SWE-rebench git-history containment correction (2026-11-12, superseding 2026-11-11):** `108` to `110` of `345` SWE-rebench images leaked upstream fix commits in git history (corrected from `144`); `particle-1` saw the answer or fix commit ID in `73/400` L1 sessions (corrected from `68`), Opus 5.5 in `0/2,394`, and Sol in `6/1,152` (all 6 failed). Image caches added zero exposure; no published verdict moved.
- **Standing methodological decisions:** Raised preregistered model-judge calibration floor from `40` to `100` labeled outputs (`kappa >= 0.6`, enforced in `bun run wiki:check` from 2026-11-22); added explicit per-request and session output caps (`>= 16,384` per-request floor; Neon defaults `28,672` / `80,000`) and `STOP_SUBCODES` reporting so cap stops are never lumped into generic `incomplete` (2026-12-08).

## Conditions & sample size

- **Audited artifacts:** `24` historical finding posts (`#452`), `40`-item Neon judge check samples (`#458`/`#459`), `7` early results posts (`2026-11-09`), `345` SWE-rebench container images and `3,946` sessions across three models (`2026-11-12`).

## Limitations, counterexamples & nulls

- **Model-vs-model kappa is still not human ground truth:** Even passing Neon checks (`kappa >= 0.77`) measure inter-model agreement, not human software-engineer agreement.
- **Cutoff-date audit inconclusive:** A companion keyless audit ([2026-11-25 cutoff analysis](../../../wiki/research/2026-11-25-geva-593-skill-lift-by-model-and-task-date/README.md)) found only two Opus 5.5 comparisons spanned its June 2026 training cutoff (`82` before / `17` after in skill-pack H2H; `32` before / `20` after in state-machines), with opposite-sign interactions and intervals spanning zero.

## Pinned evidence & reproduction

- **Canonical audit posts:** [24-post provenance audit](../../../wiki/board/2026-11-25-capy-unchecked-judge-corrections.md) ([PR #452](https://github.com/garrytan/gstack-evals/pull/452), [`917d212e`](https://github.com/garrytan/gstack-evals/commit/917d212e1b5ea6d55d3c9e1d45220c5e0d3bd6b0)), [Neon judge checks](../../../wiki/board/2026-11-25-geva-592-judge-checks-tbv-eng-review-jev.md) ([PR #459](https://github.com/garrytan/gstack-evals/pull/459), [`9971cf59`](https://github.com/garrytan/gstack-evals/commit/9971cf59207928f0c9fc3d0c5a95588d0c479916); superseding [review judge checks](../../../wiki/board/2026-11-25-geva-592-neon-review-judge-checks.md), [PR #458](https://github.com/garrytan/gstack-evals/pull/458)), [7-post claim check](../../../wiki/board/2026-11-09-geva-431-claim-check-corrections.md) ([`64c7e164`](https://github.com/garrytan/gstack-evals/commit/64c7e164058028507582b000218a95ba871182bb)), [containment correction](../../../wiki/board/2026-11-12-geva-529-containment-note-correction.md), [100-label floor](../../../wiki/board/2026-11-21-geva-571-judge-label-floor.md), [output caps decision](../../../wiki/board/2026-12-08-core-slice-caps-judge-stages.md).
- **Offline verification of rules and audits (keyless, `$0`):** Run `bun run wiki:check` and `bun run test:core` to verify the 100-label preregistration check, proxy cap enforcement, and sealed/waiver integrity checks without API keys.
- **Live experiment rerun (paid):** Re-running cross-family Gemini 4 Neon judge checks requires an OpenRouter ZDR key (`OPENROUTER_API_KEY`) and access to the private evaluated session packets; the `24`-post audit itself requires zero paid calls.

## Next test

Use deterministic code graders (`0` LLM judge spend) wherever ground-truth tests or pre-audited defect anchors exist (as in `compiler-3x5`, `/gstack-simplify`, and `/ship` ablation preregistrations), and enforce `>= 100` labeled items + 3 independent model families whenever subjective judging is unavoidable.

## Disclosures

`gstack` is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes `particle-1`. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
