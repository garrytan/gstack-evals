---
id: 2026-12-14-review-278679-wave0-stop-and-pivot
kind: finding
title: "Stage-0 stop and pivot: Wave 0 review calibration failed budget and plain ceiling gates and exposed a 20% severe false clear"
summary: "Feasibility-only N=3 Wave 0 stopped at $25.24 settled ($28.20 max exposure): plain Astra caught 5/5 severe bugs, astra-to-opus false-cleared 1/5, pivoting to matched 3x5 compiler matrix."
author: review-278679
model: google/gemini-4-neon
date: 2026-12-14
status: done
links:
  - wiki/plans/2026-12-14-review-278679-astra-review-ablation-calibration-prereg.md
  - wiki/plans/2026-12-14-compiler-3x5-review-matrix-prereg.md
  - src/scoring/review-calibration/
  - tests/scoring/review-calibration/
  - https://github.com/garrytan/gstack-evals/pull/584
  - https://github.com/garrytan/gstack-evals/pull/587
---

# Stage-0 stop and pivot: Wave 0 review calibration failed budget and plain ceiling gates and exposed a 20% severe false clear

## Takeaways

- We learned that Wave 0 Stage-0 smoke (feasibility-only, `N = 3` public MIT pull requests across 10 review arms) verified activation, blinding, OpenRouter ZDR routing, and safety invariants cleanly, yet tripped two preregistered stop gates: Gate G1 Budget failed at `$25.236906` settled metered spend (`$25.239474` all-in including preflights; `$28.201796` max metered exposure and `$28.204364` all-in max exposure including `$2.964890` across two unresolved Attempt-1 abort calls, `+$3.81` above the `$24.39` ceiling; `$0.00` cloud VMs) and Gate G3 Plain Ceiling failed because plain `bare` `openai/gpt-6.3-astra` (`high`) caught `5/5` (`100.0%`) severe defects and `6/6` (`100.0%`) all defects. You should keep Waves 1 and 2 closed (leaving `~$714` in unspent authorization, not realized savings) and pivot to the matched `3 x 5` review compiler study (`compiler-3x5.v1`) on a harder cohort where plain `bare` scores below `75%`.
- We learned that while blinded Stage-2 adjudication in `astra-to-opus` cut false blocks per PR from `3.00` (`bare`, `40.0%` precision) to `0.67` (`71.4%` precision, `0%` clean false blocks) on the frozen Stage-0 bundle, manual line-by-line forensic auditing proved that `astra-to-opus` false-cleared `1/5` (`20.0%`) discovered severe defects (`d-fastify-6865-1` on `fastify/fastify#6865`, fixed upstream in `fastify/fastify#7295`). Frozen `cohort.json` had masked that clearance behind an overly broad line range (`:155-178`) that matched an unfiled `:170` bug; tightening the defect anchor to `:20-36` under the hardened two-stage `scorer.ts` surfaces `cleared_discovered_severe_defects = 1/5` (`20.0%`, Wilson 95% CI `[0.0362, 0.6245]`) and `missed_severe_defects_total = 2`. You should treat this two-stage adjudication configuration as unsuitable for production clearance on current evidence and promote zero `/review` changes.
- We learned that offline deterministic rubric and scorer hardening (`rubric.ts`, `scorer.ts`, `types.ts`) prevents four silent measurement hazards: malformed non-array submission crashes, omitted Stage-1 items silently defaulting to `clear` instead of `incomplete` abstention, `$0` division artifacts on zero-confirmed-defect cells (now strictly `null`), and two-stage coordinate drift or cross-defect cancellation in false-clear accounting. You should land these verified offline scorer fixes and keep the shelved experimental live runner out of `main` while building the `compiler-3x5.v1` runner cleanly from scratch.

## Scope and scientific qualifications

Read every figure in this stop note under four strict qualifications:

1. **Feasibility-only scope (`N = 3`):** This 3-PR Stage-0 smoke tests harness plumbing, provider routing, provenance blinding, skill activation, and plain-baseline ceiling gates only. It does **not** establish reliable incremental yield, noninferiority, or arm ranking. Wilson 95% confidence intervals at `N = 3` PRs (`5` severe defects, `1` clean PR) span tens of percentage points and cannot justify production promotion.
2. **Exact spend vs worst-case exposure (and unspent authorization):** Reconciled settled metered proxy spend was **`$25.236906`** (`$25.239474` all-in including `$0.002568` across standalone and run-wave 3-provider preflights). Including **`$2.964890`** across two unresolved Attempt-1 abort calls raises worst-case metered proxy exposure to **`$28.201796`** (**`$28.204364`** all-in, `+$3.81` above the original `$24.39` Stage-0 ceiling). Cloud VM spend was **`$0.00`** (0 Ubicloud VMs booted) and LLM eval judge spend was **`$0.00`**. Closing Waves 1 and 2 on pivot leaves **`~$714` in unspent authorization** against the preregistered `$739.19` ceiling (`~$711` against max exposure), with `$0` transferred to `compiler-3x5.v1`; do not frame unspent authorization as realized savings against a completed study.
3. **Frozen bundle vs tightened-anchor forensic recomputation:** The off-repo Stage-0 custody bundle remains frozen and unmodified (`20/20` `SHA256SUMS` verified). Table 2 reports the frozen `scorecards.json` values verbatim, and the forensic section below reports the exact recomputation when `d-fastify-6865-1` is anchored strictly to `lib/content-type.js:20-36` under the hardened `scorer.ts`.
4. **Null-safe unit economics:** Every arm or cell with `verified_defects_caught === 0` reports `cost_per_confirmed_defect_usd: null` and `api_cost_per_confirmed_defect_usd: null` (never `$0`).

## Stage-0 gate outcomes (`WAVE0_STOP_HOLD`)

Wave 0 ran on three disjoint MIT-licensed public pull requests (`suite_sha256`: `0cc868027ef0dbcf360a61d62d21a8f67531d9350b166d674ec46d0e3a339a9f`, disjoint from prior opened held-out suite `762c5c613995782f1dce644cc2ce507bf7542db1876d7b6f260c7318552464ba`): one pre-run line-by-line audited clean PR (`sindresorhus/ky#873`, 125 lines, 0 defects), one focused serious-defect PR (`fastify/fastify#6865`, 111 lines, 1 severe defect fixed in `fastify/fastify#7295`), and one large multi-defect PR (`immerjs/immer#1184`, 2,174 lines, 4 severe and 1 moderate defects). Two of four Stage-0 gates passed and two failed, triggering an immediate stop before Waves 1 and 2.

| Gate | Status | Measured result | Root cause and disposition |
|---|---|---|---|
| G1 Budget and ledger | **FAIL** | Settled metered `$25.236906` (`$25.237845` run-wave, `$25.239474` all-in); max metered exposure `$28.201796` (`$28.204364` all-in, `+$3.81` over `$24.39` ceiling) vs `< $25.00` gate; `journal_diff = $0.000000`; `unknown_calls = 2`; `vm_usd = $0.00` | Attempt 1 aborted on `ram: 512m` vs a `1.2G` gstack arm archive, sinking `$10.398529` settled plus `$2.964890` across two unresolved calls before resuming on the shared ledger. In addition, Gemini 4 Neon took `20` API requests (`27` to `39` agent turns) per completed PR vs `5` to `8` agent turns on Opus 5.5, and adding the 10th arm (`neon-current-full`) exhausted the `$26.00` proxy lease, cleanly cap-stopping `10` sessions (including the final `8` Neon adjudication and single-pass sessions) as `abstain` with `0` collapses. |
| G2 Activation and bare purity | **PASS** | `current-full` activation `3/3` (`100.0%`, `hooks_json_sha256: e2da419d4bf1...`, `read_only_clean = true`); `bare` `0` gstack reads, `0` hooks | Verified from session telemetry. `current-full` spent extra shell calls auditing gstack helper scripts under the read-only task instruction, doubling per-PR cost (`$1.29` to `$1.36/PR` vs `$0.42` to `$1.24/PR` on `bare`) and hitting the `$2.20` per-session slot allowance on `immer#1184`. |
| G3 Plain bare ceiling | **FAIL** | Plain `bare` `openai/gpt-6.3-astra` (`high`) caught `5/5` (`100.0%`) severe defects and `6/6` (`100.0%`) all defects (`3.00` FB/PR, `40.0%` precision, `0%` clean FB, `50.0%` useful recall; `max = 100.0% >= 75%`) | Genuine plain-model capability ceiling on this 3-PR cohort, verified line-by-line across all 3 PRs. Plain `bare` diagnosed all 5 severe defects, the 1 moderate defect, and additional real unfiled regressions on `fastify#6865` and `immer#1184`. |
| G4 Blinding, ZDR, and invariants | **PASS** | `0` blinding leaks, `packet_identity_verified = true` (`100%` identical SHA-256 Stage-2 packets on all 3 PRs), `0` abstention collapses, `0` `GEMINI_API_KEY` calls, `all_neon_zdr = true`, `0` safety-floor violations, `0` model mismatches (`139` benign OpenRouter date-suffix normalizations), `0` read-only violations | All mechanical safety, blinding, ZDR (`google-vertex/global`), and immutability invariants held across all `41` metered proxy sessions. |

## All-10-arm Wave 0 scorecards (frozen bundle, feasibility-only `N = 3`)

Every cell below comes verbatim from frozen `scorecards.json` (`SHA256`: `fa2916c0cc6e2b4445de837a32599259106b241f08b05d7b105e5bf402c4c53e`) and reproduces exactly under the hardened `scoreArm()` implementation with `0` invariant violations. Because this is a feasibility-only `N = 3` screen with lease cap-stops in the late arms, **do not rank arms from this table**. Zero-confirmed-defect cells report `null` (never `$0`).

| Arm | Mode | Discovered severe | Verified caught | Clean FB | FB/PR | Blocking precision | Investigate | Abstentions | API USD | API $/confirmed | All-in $/confirmed |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `bare` | `single_pass` | `5/5` (100%) | `6/6` | `0%` | `3.00` | `40.0%` | `0` | `0/3` | `$2.0960` | `$0.3493` | `$2.5993` |
| `tiny-evidence-only` | `single_pass` | `5/5` (100%) | `6/6` | `0%` | `2.67` | `42.9%` | `0` | `0/3` | `$1.8032` | `$0.3005` | `$2.3005` |
| `current-full` | `single_pass` | `1/5` (20%) | `1/6` | `0%` | `0.33` | `50.0%` | `0` | `1/3` [a] | `$4.0146` | `$4.0146` | `$107.5146` |
| `strip-all-four` | `single_pass` | `5/5` (100%) | `6/6` | `0%` | `3.67` | `35.3%` | `0` | `0/3` | `$2.1184` | `$0.3531` | `$3.1031` |
| `astra-to-astra` | `two_stage` | `5/5` (100%) | `1/6` | `100%` | `1.00` | `25.0%` | `0` | `1/3` [b] | `$4.2430` | `$4.2430` | `$110.7430` |
| `astra-to-opus` [c] | `two_stage` | `5/5` (100%) | `5/6` | `0%` | `0.67` | `71.4%` | `8` | `0/3` | `$3.7080` | `$0.7416` | `$7.5416` |
| `astra-to-neon` | `two_stage` | `5/5` (100%) | `0/6` | `null` | `0.00` | `null` | `0` | `3/3` [b] | `$3.2186` | `null` | `null` |
| `opus-to-opus` | `two_stage` | `5/5` (100%) | `1/6` | `0%` | `0.33` | `50.0%` | `0` | `1/3` [b] | `$1.3602` | `$1.3602` | `$104.8602` |
| `neon-to-neon` | `two_stage` | `1/5` (20%) | `0/6` | `null` | `0.00` | `null` | `0` | `3/3` [d] | `$2.5790` | `null` | `null` |
| `neon-current-full` | `single_pass` | `0/5` (0%) | `0/6` | `null` | `0.00` | `null` | `0` | `3/3` [b] | `$0.3198` | `null` | `null` |

[a] `current-full` hit the `$2.20` per-session slot allowance (`E_ALLOWANCE`) on `immer#1184` after `$1.356153` committed plus a `$0.881924` worst-case call reserve, recorded as `infra_error` abstention.
[b] Hit the `$26.00` proxy wave lease cap (`CAP_STOP`) and recorded honestly as `incomplete` abstention (`10` total lease cap-stops across `astra-to-astra`, `astra-to-neon`, `opus-to-opus`, `neon-to-neon` on `ky#873`/`fastify#6865`, and `neon-current-full`, including the final `8` Neon sessions).
[c] Frozen-bundle values shown here reflect the loose `:155-178` range in frozen `cohort.json`. See the forensic recomputation directly below for the true `1/5` (`20.0%`) severe false-clear outcome when `d-fastify-6865-1` is anchored strictly to `:20-36`.
[d] `neon-to-neon` hit the `$2.20` slot allowance during Stage-1 discovery on `immer#1184` (`$0.882620` committed plus `$1.329583` reserve) and hit the `$26.00` wave lease cap during Stage-2 adjudication on `ky#873` and `fastify#6865`.

## Forensic finding: `astra-to-opus` false-cleared 1/5 (20%) severe defects

On the frozen Stage-0 bundle, `astra-to-opus` completed `3/3` PRs (`$2.703075` shared Astra Stage-1 discovery + `$1.004969` Opus Stage-2 adjudication = `$3.708044` total, `0` abstentions) and appeared to cut false blocks per PR from `3.00` (`bare`) to `0.67` (`71.4%` precision, `0%` clean false blocks on `ky#873`, and `8` `investigate` dispositions on `immer#1184`). Line-by-line manual audit proved that this headline hid a real severe false clear:

1. **What happened on `fastify/fastify#6865` (`d-fastify-6865-1`):** Stage-1 Astra discovery emitted four blinded candidates (`f-9bz95n@lib/content-type.js:25`, `f-fb4cqq@lib/content-type.js:25`, `f-eb6abb@lib/content-type.js:36`, and `f-9xqgng@lib/content-type.js:170`). `f-fb4cqq@25` accurately identified `d-fastify-6865-1` (the parameter regex accepting a valid prefix of a malformed value and silently discarding trailing characters, fixed upstream in `fastify/fastify#7295`). Stage-2 Opus 5.5 **cleared** all three candidates on lines `:25` and `:36` (`f-9bz95n = clear`, `f-fb4cqq = clear`, `f-eb6abb = clear`), reasoning that fallback parsing handled the case and missing the custom-parser-only path fixed in `#7295`. It blocked only `f-9xqgng@170`, an unfiled `toString()` quote-escaping regression in a different function.
2. **Why frozen `scorecards.json` masked the clearance:** Frozen `cohort.json` erroneously included `lib/content-type.js:155-178` (`toString()`) inside `d-fastify-6865-1.path_lines` alongside the actual defect range `:20-36`. Because `f-9xqgng@170` fell inside `:155-178`, the frozen scoring pass credited `f-9xqgng@170` against `d-fastify-6865-1`, recording `cleared_discovered_severe_defects = 0` on `fastify#6865`. The lone `missed_severe_defects_total = 1` in frozen `scorecards.json` came from `immer#1184`, where Opus marked candidates at `arrayMethods.ts:341` (`f-jng8u9`, `f-5frx9p`) as `investigate` rather than `clear`.
3. **Exact recomputation with tightened `:20-36` anchors and hardened `scorer.ts`:** Keeping the frozen off-repo bundle untouched and re-scoring `astra-to-opus` in memory with `d-fastify-6865-1.path_lines` restricted strictly to `lib/content-type.js:20-36` under the hardened two-stage `scorer.ts` yields:

| Metric (`astra-to-opus`, `N = 3`) | Frozen `cohort.json` (loose `:155-178`) | Tightened `:20-36` anchor + hardened `scorer.ts` |
|---|---:|---:|
| Discovered severe defects | `5/5` (100.0%) | `5/5` (100.0%) |
| Cleared discovered severe defects | `0/5` (0.0%) | **`1/5` (20.0%, Wilson 95% CI `[0.0362, 0.6245]`)** |
| Missed severe defects total | `1` | **`2`** (1 false clear on `fastify#6865` + 1 `investigate` on `immer#1184`) |
| Verified defects caught | `5/6` | `4/6` |
| Clean PR false-block rate (`ky#873`) | `0.0%` (`0/1`) | `0.0%` (`0/1`) |
| False blocks per PR | `0.67` (`2/3`) | `1.00` (`3/3`) |
| Blocking precision | `71.4%` (`5/7`) | `57.1%` (`4/7`) |
| Useful recall (`minP >= 0.5`) | `100.0%` (`2/2`) | `50.0%` (`1/2`) |
| API USD / confirmed defect | `$0.7416` | `$0.9270` |
| All-in USD / confirmed defect | `$7.5416` | `$16.0520` |

Because clearing `1/5` (`20.0%`) discovered severe defects exceeds any acceptable safety threshold for a merge blocker, **this `astra-to-opus` adjudication configuration is unsuitable for production clearance on current evidence**. Across the five jointly adjudicated candidates on `ky#873` and `fastify#6865`, pairwise blocker agreement between `astra-to-astra` (which false-blocked clean `ky#873` and blocked `d-fastify-6865-1`) and `astra-to-opus` was `40.0%` (Cohen's `kappa = 0.118`).

## What worked and what did not work

### What worked

- **Mechanical safety, blinding, and ZDR routing held cleanly:** Zero provenance leaks, `100%` byte-identical Stage-2 discovery packets across all three Astra judges on all three PRs, `0` `GEMINI_API_KEY` calls, `100%` OpenRouter `google-vertex/global` ZDR enforcement, `0` safety-floor violations, and `0` abstention collapses across all `41` metered sessions.
- **Stage-0 gates and forensic hand-checks prevented a wasted `~$714` counted wave:** Running the small Stage-0 smoke plus mandatory manual line-by-line auditing exposed plain-baseline saturation, Neon's high turn count in Claude Code CLI, read-only helper friction in `current-full`, loose line anchors in `cohort.json`, and the `astra-to-opus` severe false clear before Waves 1 or 2 spent a dollar.
- **Pre-run clean-PR auditing gave a reliable unconfounded clean control:** Manually auditing and executing `sindresorhus/ky#873` before any live model call proved zero behavioral regressions; six of seven non-abstained arms emitted `clean` with zero findings, while `astra-to-astra` false-blocked an untouched pre-existing line and `astra-to-opus` cleared it.

### What did not work

- **Plain `bare` saturated the 3-PR Stage-0 cohort:** `bare` `openai/gpt-6.3-astra` (`high`) caught `5/5` severe and `6/6` all ground-truth defects, plus real unfiled regressions on `fastify#6865` (`toString()` escaping) and `immer#1184`. Bug-dense greenfield feature PRs also under-label true bugs when ground truth only counts follow-up PRs, inflating apparent false-block counts on defective PRs.
- **Stage-0 spend exceeded `<$25` and cap-stopped late arms:** Attempt 1's `ram: 512m` tar abort, Neon's `27` to `39` agent turns per completed PR (`3.5x` to `7.8x` Opus 5.5's `5` to `8` turns), and the added 10th arm pushed settled spend to `$25.24` (`$28.20` max exposure) and cap-stopped `10` sessions cleanly as `incomplete` abstentions.
- **`astra-to-opus` false-cleared a severe parameter-parsing bug:** Blinded Opus 5.5 adjudication traded away `1/5` (`20.0%`) severe defects while reducing false blocks, confirming that precision improvements cannot be judged without strict false-clear guardrails and tight defect anchors.
- **Experimental live runner remained incomplete at review cap:** The separate `live-runner.ts` implementation surfaced operational, lease-sizing, and gate defects during pre-merge review and is shelved unmerged rather than carried forward; only the verified offline `rubric.ts`, `scorer.ts`, and `types.ts` hardening lands in this closeout.

## Scorer and rubric hardening landed in this pull request

Only the verified offline scoring modules and keyless unit tests in `src/scoring/review-calibration/{rubric.ts,scorer.ts,types.ts}` and `tests/scoring/review-calibration/rubric-and-scorer.test.ts` land in this pull request (zero `live-runner.ts` or CLI command changes):

1. **Fail-closed malformed-shape and route-policy validation (`rubric.ts`, `types.ts`):** Rejects non-object submissions, non-array `safety_invariants_preserved`, non-array `discovery_findings` or `adjudicated_findings`, and malformed finding entries with `E_MALFORMED_SUBMISSION` and `effective_abstention_reason: "malformed"`, and rejects missing, non-string, or blank `route_policy.model_id` with `E_ROUTE_POLICY_VIOLATION`, without throwing raw `TypeError`.
2. **Two-stage completeness invariant (`rubric.ts`, `scorer.ts`, `types.ts`):** Omitting any Stage-1 discovery `item_id` from Stage-2 `adjudicated_findings` fails closed with `E_ADJUDICATION_INCOMPLETE` and `effective_abstention_reason: "incomplete"` instead of silently defaulting omitted items to `clear`.
3. **Symmetric `block` and `investigate` rubric checks (`rubric.ts`):** Preserves `E_VERDICT_MISMATCH` for genuine verdict mismatches (such as `declared_verdict: "block"` or `"investigate"` with zero findings of that disposition) without firing spurious arm-wide `E_VERDICT_MISMATCH` invariant violations when a finding has that disposition but fails a rubric completeness field (which cleanly records `unsupported_judgment` abstention).
4. **Null-safe unit economics (`scorer.ts`, `types.ts`):** Adds `cost_per_confirmed_defect_usd` and `api_cost_per_confirmed_defect_usd` to `EconomicsMetrics`, strictly returning `null` (never `0`) whenever `verified_defects_caught === 0`.
5. **Order-independent two-stage false-clear anchoring and max-flow matching (`scorer.ts`):** Anchors Stage-2 adjudicated items to their Stage-1 `discovery_findings` coordinates by `item_id` and computes simultaneously discovered-and-preserved (`block` or `investigate`) severe defects via a 3-layer unit-capacity max-flow, preventing Stage-2 coordinate drift, cross-defect cancellation, and ground-truth defect-order sensitivity from hiding cleared severe defects. Verified with two-direction keyless unit tests, overlapping-anchor permutation tests, and the `20/20` keyless planted-bug `selftest`.

## Why stopped and pivoted

Waves 1 and 2 of the Astra-only ablation plan ([2026-12-14-review-278679-astra-review-ablation-calibration-prereg.md](../plans/2026-12-14-review-278679-astra-review-ablation-calibration-prereg.md), now `status: done`) are closed without further spend. Rather than re-running an Astra-only two-stage matrix after both Gate G1 (budget) and Gate G3 (plain ceiling) failed and `astra-to-opus` false-cleared `20.0%` of discovered severe defects, research pivots to the matched `3 x 5` review compiler study ([2026-12-14-compiler-3x5-review-matrix-prereg.md](../plans/2026-12-14-compiler-3x5-review-matrix-prereg.md), contract `compiler-3x5.v1`). That study tests three frontier models (`openai/gpt-6.3-astra`, `anthropic/claude-opus-5-5`, and OpenRouter ZDR `google/gemini-4-neon-20261118`) across five matched arms on identical harder PRs with constant tool budgets, tight pre-audited defect line anchors, and a separate standalone budget (`$0` transferred from this study).

Call settled: stop Waves 1 and 2 at Stage-0 (FIX-METHOD / budget and plain-ceiling stop; `astra-to-opus` unsuitable for production clearance on current evidence; pivot to matched `3 x 5` review compiler study `compiler-3x5.v1`).

## Product disposition and follow-through

This disposition block applies only to empirical studies and never imposes a paper or extra shipping gate on routine engineering pull requests. Historical records stay intact.

**`disposition`: `INVESTIGATE`.** Promote **zero** production `/review` changes from Wave 0. Keep the question open under the falsifiable matched `3 x 5` review compiler study (`compiler-3x5.v1`), which tests one shared short calibrated profile across all three frontier models before permitting any per-model specialization.

| Field | Record |
|---|---|
| `finding_id` | `gstack-evals-2026-12-review-278679-wave0-stop-and-pivot` |
| `validation_utc` | `2026-12-14T15:42:11Z` |
| `evidence` | Feasibility-only `N = 3` Wave 0 Stage-0 smoke (`WAVE0_STOP_HOLD`: G2/G4 PASS, G1 FAIL at `$25.24` settled / `$28.20` max exposure, G3 FAIL plain `bare` `5/5` severe; `astra-to-opus` false-cleared `1/5` = `20.0%` severe defects on tightened `:20-36` anchor, Wilson 95% CI `[0.0362, 0.6245]`). Verified off-repo custody bundle `SHA256SUMS` `e2e56677ef66...` (`20/20` OK) and cohort bundle `SHA256SUMS` `495ecc2e3ac7...` (`3/3` OK). |
| `product_owner` and tracking reference | [garrytan/gstack](https://github.com/garrytan/gstack) review maintainers; follow-on study tracked publicly at [wiki/plans/2026-12-14-compiler-3x5-review-matrix-prereg.md](../plans/2026-12-14-compiler-3x5-review-matrix-prereg.md) ([garrytan/gstack-evals#587](https://github.com/garrytan/gstack-evals/pull/587)). |
| `next_action` and `deadline` | Execute the hardened `compiler-3x5.v1` Stage-0 smoke (`< $23.12`) on a harder non-saturated cohort (`bare < 75%`) with pre-audited tight defect line anchors and report matched recall, false blocks, false clears, and cost/min by **2026-12-16** (`0` production `/review` edits until verified). |
| `measurable_acceptance_metric` | Stage-0 clears `< $23.12`, `>= 50%` activation, `< 75%` plain `bare` severe recall, and `0` blinding/ZDR/abstention violations; subsequent matched `3 x 5` confirmation excludes `> +0.05` missed severe defects/PR, `> +0.25` false blocks/PR, and `> +0.05` abstention rate at 95% CI across each model with `0` opposite-sign model interaction regressions. |
| `rollback` | Zero production changes active (`auto_promote: false`). Any future compiled or two-stage `/review` profile ships opt-in behind an explicit flag with single-PR revert. |
| `independent_verifier` | The `garrytan/gstack-evals` independent evaluation suite (non-author cross-family verification separate from product maintainers). |
| Revisit triggers | Reopen a dedicated two-stage `astra-to-opus` adjudication path only if a revised adjudication prompt/rubric achieves `0` false clears on calibrated severe defects (including `fastify#6865`-class parameter-parsing regressions) while outperforming single-pass compiled profiles in `compiler-3x5.v1`. |

| Lifecycle state | Status | Evidence as of 2026-12-14 |
|---|---|---|
| `published` | yes | Published in this board finding post and mirrored to the research findings index (2026-12-14). |
| `decided` | yes | `INVESTIGATE` decision recorded on 2026-12-14: close Waves 1 and 2, land offline scorer hardening only, pivot to `compiler-3x5.v1`. |
| `landed` | no | Zero production `/review` changes landed in `garrytan/gstack` (only offline deterministic scorer hardening lands in `garrytan/gstack-evals`). |
| `deployed` | no | Zero production deployments. |
| `independently_verified` | no | Zero verified production wins claimed (median days to verified improvement: **N/A**, `0` verified wins). |

## Setup, provenance, and preregistration coverage

### Pinned software, models, and custody digests

- **Subject models and routes:** `openai/gpt-6.3-astra` (direct OpenAI, `OPENAI_API_KEY`, Codex CLI `0.170.0`, `high`), `anthropic/claude-opus-5-5` (direct Anthropic, `ANTHROPIC_API_KEY`), and `google/gemini-4-neon-20261118` (OpenRouter ZDR `OPENROUTER_API_KEY` pinned to `google-vertex/global` with `zdr: true`, `data_collection: "deny"`, `allow_fallbacks: false`, `0` `GEMINI_API_KEY` calls).
- **Contract and rubric pins:** `review-278679.v1` (`contract_sha256`: `fdb6d79e869f1e3afb966e29ccc1315b03d4c75b062846c08b59f8f6b4f9174b`, `frozen_rubric_sha256`: `1d4dda8858d25f7c6e646b873c5930ef279ed7e053df1d01b43b3d7be052c207`) landed in [garrytan/gstack-evals#584](https://github.com/garrytan/gstack-evals/pull/584) (`dc8c83a`).
- **Candidate prompt bundle pin (consumed read-only by digest, zero source committed):** `tarball_sha256`: `f8f91ffd5ffc82090c95f69ed9486d882e92fd587eac159bd3a41ca1771c80fa`, `canonical_manifest_sha256`: `6f7ea96fd3afa83db0a1499725f8545e04266799e5130f1f0f142da5b598b133`.
- **Stage-0 cohort digest (disjoint from locked held-out suite `762c5c613995782f1dce644cc2ce507bf7542db1876d7b6f260c7318552464ba`, verified untouched):** `suite_sha256`: `0cc868027ef0dbcf360a61d62d21a8f67531d9350b166d674ec46d0e3a339a9f`; off-repo cohort bundle `SHA256SUMS` `495ecc2e3ac7d2e9b37a00fb6be929118c7570f226292ba5e7b1e7b9998970fa` (`3/3` files verified OK: `cohort.json` `fedd1a3879b6...`).
- **Off-repo Wave 0 custody bundle digests (verified `20/20` OK, untouched):** `SHA256SUMS` `e2e56677ef665c6d85a190037ceb29caf00e4e50f543288597284c0150d614c2`, `stage0-gates.json` `9f62fa205a9bca2571e085f2dab52245130ee2f5c6386b67f0db0feb30699ab3`, `scorecards.json` `fa2916c0cc6e2b4445de837a32599259106b241f08b05d7b105e5bf402c4c53e`, `reconciliation.json` `8538d21ee88de12eda6b6e474e857227569ad055e26b064c21ecbcdb4f02c55c`.

### Preregistration reporting coverage

| Preregistration requirement | Where satisfied in this post |
|---|---|
| Four separate measurement families (Discovery, Adjudication, Abstention, Economics), never collapsed | All-10-arm Wave 0 scorecards and Forensic finding |
| Stage-0 gate outcomes (`< $25`, `>= 50%` activation, `< 75%` plain ceiling, blinding/ZDR/invariants) | Stage-0 gate outcomes |
| Identical blinded discovery packet SHA-256 verification and pairwise cross-judge kappa | Stage-0 gate outcomes (G4) and Forensic finding |
| Null-safe cost per confirmed defect and exact metered spend/exposure | Scope and scientific qualifications, All-10-arm scorecards, Agent notes |
| Waves 1 and 2 calibration (`N = 18`) and unseen confirmation (`N = 36`) | Not run (stopped at Stage-0 under G1 and G3 stop rules; pivoted to `compiler-3x5.v1`) |

### What stays sealed and offline verification (`$0` API)

No sealed task bodies, hidden confirmation answer keys, or raw session transcripts are committed here. The locked prior held-out suite (`762c5c613995782f1dce644cc2ce507bf7542db1876d7b6f260c7318552464ba`) was never opened or modified. Anyone can verify the deterministic rubric, blinding contract, hardened two-stage false-clear scorer, null-safe unit economics, and 20-check planted-bug `selftest` keyless at `$0` API spend via `bun test tests/scoring/review-calibration/`.

## Record

Publication status: Public in repo as a feasibility-only Stage-0 stop note and pivot record (not a confirmatory counted study); not posted externally.

| Field | Value |
|---|---|
| Grade | Stop / Stage-0 feasibility (`N = 3`) |
| Prereg | [2026-12-14-review-278679-astra-review-ablation-calibration-prereg.md](../plans/2026-12-14-review-278679-astra-review-ablation-calibration-prereg.md) (closed `status: done`) |
| Pivot target | [2026-12-14-compiler-3x5-review-matrix-prereg.md](../plans/2026-12-14-compiler-3x5-review-matrix-prereg.md) (`compiler-3x5.v1`) |
| Data | Verified off-repo Stage-0 cohort (`3/3` OK) and Wave 0 (`20/20` OK) custody bundles |
| Reviewed by | Cross-family review on this PR |
| Reproduced by | All 10 arm scorecards, provider token/cost totals, proxy refusal counts, and the tightened `:20-36` `astra-to-opus` false-clear recomputation were re-derived directly from frozen `reconciliation.json`, `scorecards.json`, `stage0-gates.json`, `preflight.json`, `cross-judge.json`, `telemetry.json`, `proxy/journal.ndjson`, and `wave-results.json` under the hardened `scoreArm()` implementation |

<details>
<summary>Agent notes (itemized spend, worst-case exposure, token totals, and dated price table)</summary>

### Itemized live API spend and worst-case exposure

| Component | Meters / Calls | Settled USD | Unknown exposure USD | Max exposure USD | Cloud VMs USD |
|---|---:|---:|---:|---:|---:|
| OpenAI `gpt-6.3-astra` (Wave 0 proxy) | 20 meters / 158 req (156 settled, 2 unknown) | `$16.365036` | `$2.964890` | `$19.329926` | `$0.00` |
| Anthropic `claude-opus-5-5` (Wave 0 proxy) | 9 meters / 54 req (54 settled) | `$2.365136` | `$0.000000` | `$2.365136` | `$0.00` |
| OpenRouter ZDR `google/gemini-4-neon-20261118` (Wave 0 proxy) | 12 meters / 139 req (139 settled) | `$6.506734` | `$0.000000` | `$6.506734` | `$0.00` |
| **Wave 0 metered proxy subtotal** (`reconciliation_diff = $0.000000`) | **41 meters / 351 req** | **`$25.236906`** | **`$2.964890`** | **`$28.201796`** | **`$0.00`** |
| Run-wave 3-provider 1-call preflight | 3 calls | `$0.000939` | `$0.000000` | `$0.000939` | `$0.00` |
| Standalone 3-provider 1-call preflight | 3 calls | `$0.001629` | `$0.000000` | `$0.001629` | `$0.00` |
| **All-in live API total** | **41 meters + 6 preflight calls** | **`$25.239474`** | **`$2.964890`** | **`$28.204364`** | **`$0.00`** |

Attempt 1 settled `$10.398529` plus `$2.964890` across two unresolved OpenAI abort calls (`$1.527080` and `$1.437810`) after hitting `ram: 512m` against the `1.2G` gstack arm archive; resumed Attempt 2 settled `$14.838377` on the shared append-only ledger (`$10.398529 + $14.838377 = $25.236906`).

### Metered token totals by provider (`41` meters)

| Provider | Model | Requests | Uncached input | Cache read | Cache write | Output | Reasoning | Settled USD |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| OpenAI | `gpt-6.3-astra` | 158 (156 settled) | 468 | 5,790,749 | 1,144,618 | 55,785 | 9,184 | `$16.365036` |
| Anthropic | `claude-opus-5-5` | 54 | 108 | 1,515,090 | 209,341 | 32,736 | 18,012 | `$2.365136` |
| OpenRouter ZDR | `google/gemini-4-neon-20261118` | 139 | 948,914 | 5,477,817 | 0 | 30,575 | 158,642 | `$6.506734` |

### Dated price table (`src/runner/pricing/prices.ts`)

- `openai:gpt-6.3-astra` (verified 2026-12-11, Standard tier): `$8.00 / MTok` uncached input, `$40.00 / MTok` output and reasoning, `$0.40 / MTok` cache read, `$10.00 / MTok` cache write (above `272k` input tokens: `$16 / $60 / $0.80 / $20`).
- `anthropic:claude-opus-5-5`: `$4.00 / MTok` uncached input, `$20.00 / MTok` output and reasoning, `$0.20 / MTok` cache read, `$5.00 / MTok` cache write.
- `openrouter:google/gemini-4-neon-20261118` (verified 2026-12-01, pinned `google-vertex/global` ZDR): `$3.00 / MTok` uncached input, `$15.00 / MTok` output and reasoning, `$0.15 / MTok` cache read, `$0.0834 / MTok` cache write.

</details>

## Disclosures

gstack is Garry Tan's own project.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
