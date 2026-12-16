# Astra /review Ablation Preregistration and Wave 0 Stop and Pivot

| Field | Value |
|---|---|
| **Date** | 2026-12-14 |
| **Research Question** | Can subtracting over-escalating `/review` bundles or separating severity-free discovery from blinded Stage-2 adjudication cut false blockers on `openai/gpt-6.3-astra` without missing severe defects? |
| **Exact Model(s) & Version(s)** | `openai/gpt-6.3-astra` (effort `high`, direct OpenAI; exact backend snapshot unrecorded beyond API alias), `anthropic/claude-opus-5-5` (direct Anthropic; exact snapshot unrecorded), `google/gemini-4-neon-20261118` (OpenRouter ZDR pinned to `google-vertex/global`) |
| **Harness & Version(s)** | Codex CLI `0.170.0` + `gstack v1.111.1.0` (`current-full` and stripped/rebuilt candidate bundles pinned by digest), plain `bare` Codex control, minimal `tiny-evidence-only` control, and two-stage blinded adjudication harness (`review-278679.v1`) |
| **Effect Attribution** | **Harness / Method + Model calibration interaction.** Plain `bare` Astra saturated the 3-PR Stage-0 cohort (cohort ceiling), while Stage-2 Opus 5.5 adjudication false-cleared a real severe defect discovered by Stage-1 Astra (cross-model adjudication loss). Loose frozen defect line anchors and scorer gaps masked that clearance until manual forensic audit and `#595` scorer hardening. |
| **Status / Corrections** | **Feasibility-only Stage-0 STOP and pivot** (Waves 1 and 2 closed; zero `/review` production changes promoted). Original preregistration and initial scorer: [PR #584](https://github.com/garrytan/gstack-evals/pull/584) ([`dc8c83a5`](https://github.com/garrytan/gstack-evals/commit/dc8c83a5a65fe4c08df11d895675427c8a71ba0d)). Scorer hardening, forensic correction, and canonical stop note: [PR #595](https://github.com/garrytan/gstack-evals/pull/595) ([`bd72bd33`](https://github.com/garrytan/gstack-evals/commit/bd72bd33cc4085453957aef058e15b2f67e0d1b3)), [Wave 0 stop and pivot](../../../wiki/board/2026-12-14-review-278679-wave0-stop-and-pivot.md). |

## What changed our mind

Before Wave 0, our working hypothesis was that keeping Astra's high bug-discovery recall while offloading blocking decisions to a blinded Stage-2 adjudicator (Claude Opus 5.5 or Gemini 4 Neon) could eliminate Astra's false-blocker flood without sacrificing severe-defect safety. Wave 0 overturned that assumption on two fronts.

First, plain `bare` Astra caught `5/5` severe defects and `6/6` total defects across the `3` Stage-0 pull requests, failing the preregistered `< 75%` plain-ceiling gate and proving the smoke cohort had zero headroom to measure discovery lift. Second, manual line-by-line forensic auditing proved that `astra-to-opus` false-cleared `1/5` (`20.0%`) discovered severe defects (`d-fastify-6865-1` on `fastify/fastify#6865`, fixed upstream in `fastify/fastify#7295`), which frozen `cohort.json` had masked behind an overly broad line range (`:155-178`). We closed Waves 1 and 2, promoted zero `/review` changes, landed deterministic offline scorer hardening in `#595`, and pivoted to an **untested** compact-checklist / matched `3 x 5` review compiler design (`compiler-3x5.v1`).

## Observed behavior vs hypothesis

### Original `#584` preregistration and frozen Wave 0 feasibility observation

- **Stage-0 gates (`WAVE0_STOP_HOLD`):** Plumbing gates passed (`G2` activation `3/3` on `current-full` with `0` `bare` leaks; `G4` `0` blinding leaks, `100%` byte-identical Stage-2 discovery packets, `0` `GEMINI_API_KEY` calls, `100%` OpenRouter `google-vertex/global` ZDR enforcement, `0` abstention collapses across `41` metered sessions). Two stop gates failed:
  - **`G1` Budget failed:** Settled metered proxy spend reached `$25.236906` (`$25.239474` all-in including preflights; `$28.201796` max metered exposure and `$28.204364` all-in max exposure including `$2.964890` across two unresolved Attempt-1 abort calls, `+$3.81` above the `$24.39` ceiling; `$0.00` cloud VMs).
  - **`G3` Plain ceiling failed:** Plain `bare` Astra (`high`) caught `5/5` (`100.0%`) severe defects and `6/6` (`100.0%`) total defects at `3.00` false blockers/PR (`40.0%` precision).
- **Initial frozen-bundle reading of `astra-to-opus` (before forensic anchor fix):** On unmodified frozen `cohort.json` (which erroneously included `lib/content-type.js:155-178` alongside `:20-36` in `d-fastify-6865-1`), frozen `scorecards.json` showed `astra-to-opus` reducing false blocks from `3.00/PR` (`bare`) to `0.67/PR` (`71.4%` precision, `0/1` clean false blocks on `ky#873`, `5/6` verified defects caught, `0/5` cleared severe defects, `1` missed severe defect from an `investigate` mark on `immer#1184`).

### `#595` forensic audit, tightened anchor, and scorer hardening (correction)

- **Forensic false-clear exposure:** Line-by-line review of `fastify/fastify#6865` showed Stage-1 Astra emitted three candidates covering the real defect at lines `:25` and `:36` (`f-9bz95n`, `f-fb4cqq`, `f-eb6abb`) plus one unfiled `toString()` quote-escaping candidate at `:170` (`f-9xqgng`). Stage-2 Opus 5.5 cleared all three `:25`/`:36` candidates and blocked only `:170`. Because frozen `cohort.json` included `:155-178`, the original scorer credited `:170` as catching `d-fastify-6865-1`.
- **Corrected `astra-to-opus` scorecard under tightened `:20-36` anchor and hardened `scorer.ts`:** Keeping the frozen off-repo custody bundle intact and re-scoring in memory with `d-fastify-6865-1` anchored strictly to `lib/content-type.js:20-36` changes the outcome to **`1/5` (`20.0%`, Wilson 95% CI `[0.0362, 0.6245]`) cleared discovered severe defects**, `2` missed severe defects total (`1` false clear on `fastify#6865` + `1` `investigate` on `immer#1184`), `4/6` verified defects caught, `1.00` false blocks/PR (`3/3`), `57.1%` (`4/7`) blocking precision, and `50.0%` (`1/2`) useful recall (`minP >= 0.5`). Pairwise blocker agreement between `astra-to-astra` and `astra-to-opus` on 5 jointly adjudicated candidates was `40.0%` (Cohen's `kappa = 0.118`).
- **Five deterministic scorer/rubric fixes landed in `#595`:** Fail-closed validation for malformed submissions and blank `route_policy.model_id`, failing closed with `E_ADJUDICATION_INCOMPLETE` when Stage 2 omits a Stage-1 `item_id` instead of defaulting to `clear`, symmetric `block`/`investigate` checks, strict `null` (never `$0`) unit economics when `verified_defects_caught === 0`, and 3-layer unit-capacity max-flow two-stage false-clear anchoring by `item_id`.

## Conditions & sample size

- **Explicit PR and defect denominators (verified from canonical stop note):** Wave 0 ran on **`N = 3` disjoint public MIT pull requests** across `10` review arms (`41` metered proxy sessions, `351` requests, `0` Ubicloud VMs, `0` LLM judge calls):
  1. `sindresorhus/ky#873` (`125` lines): pre-run audited clean PR with **`0` defects**.
  2. `fastify/fastify#6865` (`111` lines): focused serious-defect PR with **`1` severe defect** (fixed upstream in `fastify/fastify#7295`).
  3. `immerjs/immer#1184` (`2,174` lines): large multi-defect PR with **`4` severe defects + `1` moderate defect** (`5` defects total).
- **Why the two-stage severe denominator is `5`:** Summing across the `3` PRs gives **`6` total ground-truth defects** (`0 + 1 + 5`), consisting of **`5` severe defects** (`0 + 1 + 4`) and **`1` moderate defect** (on `immer#1184`). Stage-1 Astra discovery found all `5/5` severe defects, setting the Stage-2 severe false-clear denominator strictly to **`5` discovered severe defects** (while overall defect catch counts use the denominator **`6`** across all `5` severe + `1` moderate defects).
- **Custody separation:** Stage-0 cohort (`suite_sha256: 0cc868027ef0dbcf360a61d62d21a8f67531d9350b166d674ec46d0e3a339a9f`) is strictly disjoint from the locked prior held-out suite (`762c5c613995782f1dce644cc2ce507bf7542db1876d7b6f260c7318552464ba`), which was never opened.
- **Frozen rubric and contract:** `review-278679.v1` (`contract_sha256: fdb6d79e869f1e3afb966e29ccc1315b03d4c75b062846c08b59f8f6b4f9174b`, `frozen_rubric_sha256: 1d4dda8858d25f7c6e646b873c5930ef279ed7e053df1d01b43b3d7be052c207`).

## Limitations, counterexamples & nulls

- **Feasibility-only (`N = 3` PRs, `5` severe defects):** Tests plumbing, blinding, ZDR routing, and ceiling gates only. Cannot establish incremental yield, noninferiority, or arm ranking; Wilson 95% CIs span tens of percentage points.
- **Incomplete cells under wave lease cap:** `10` sessions across `astra-to-astra`, `astra-to-neon`, `opus-to-opus`, `neon-to-neon`, and `neon-current-full` hit the `$26.00` wave cap and recorded honest `incomplete` abstentions; `current-full` and `neon-to-neon` also hit the `$2.20` per-session slot allowance on `immer#1184`.
- **Unspent authorization is not realized savings:** Closing Waves 1 and 2 left `~$714` unspent against the preregistered `$739.19` ceiling (`~$711` against max exposure); `$0` transferred to follow-up studies.
- **Single-family scope:** `scope_claim: astra_only`; proves no family-wide generalization.

## Pinned evidence & reproduction

- **Original preregistration & initial scorer:** [PR #584](https://github.com/garrytan/gstack-evals/pull/584) ([`dc8c83a5`](https://github.com/garrytan/gstack-evals/commit/dc8c83a5a65fe4c08df11d895675427c8a71ba0d)), [Astra ablation preregistration](../../../wiki/plans/2026-12-14-review-278679-astra-review-ablation-calibration-prereg.md), `src/scoring/review-calibration/`.
- **Scorer hardening, forensic correction, and canonical stop note (full 10-arm scorecard):** [PR #595](https://github.com/garrytan/gstack-evals/pull/595) ([`bd72bd33`](https://github.com/garrytan/gstack-evals/commit/bd72bd33cc4085453957aef058e15b2f67e0d1b3)), [Wave 0 stop and pivot](../../../wiki/board/2026-12-14-review-278679-wave0-stop-and-pivot.md).
- **Offline verification of scorer and selftests (keyless, `$0`):** Run `bun test tests/scoring/review-calibration/` to verify the blinding contract, rubric validator, hardened two-stage max-flow false-clear scorer, null-safe unit economics, and 20-check planted-bug selftest without any API key. Note that this verifies the scoring implementation and fixtures; full Wave 0 custody bundles (`SHA256SUMS: e2e56677ef665c6d85a190037ceb29caf00e4e50f543288597284c0150d614c2`) remain off-repo.
- **Live experiment rerun (paid):** Rerunning the 10-arm Wave 0 smoke against live models is not included in the keyless suite; it requires OpenAI, Anthropic, and OpenRouter ZDR API keys, paid spend (~$25 to $28 across 41 sessions), and the off-repo Wave 0 cohort bundle (`suite_sha256: 0cc86802...`).

## Next test

Pivot to the **untested** compact-checklist / shared-short-profile matched `3 x 5` review compiler design preregistered in [PR #587](https://github.com/garrytan/gstack-evals/pull/587) ([`ca3b52fb`](https://github.com/garrytan/gstack-evals/commit/ca3b52fb2b6969a5876acac2ed22bef50e60470c), [compiler-3x5 preregistration](../../../wiki/plans/2026-12-14-compiler-3x5-review-matrix-prereg.md)). That pivoted design has **zero live results yet** and must pass Stage-0 (`< $23.12`, plain `bare < 75%` severe recall on a harder cohort with pre-audited tight line anchors) before any counted confirmation or production `/review` change.

## Disclosures

`gstack` is Garry Tan's own project. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
