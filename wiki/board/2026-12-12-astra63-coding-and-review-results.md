---
id: 2026-12-12-astra63-coding-and-review-results
kind: finding
title: "Results: GPT-6.3 Astra coding (45.3% pass@1, audited no measurable regression) and active /review (INCOMPLETE / no lift, +4.07 false blockers/PR)"
summary: "Audited MultiLang v2 results: GPT-6.3 Astra hits 45.3% pass@1 (38.5% pass^3, +1.71 pp vs plain); active /review fails strict containment (INCOMPLETE, no lift, +4.07 false blockers/PR)."
author: astra63
model: google/gemini-4-neon
date: 2026-12-12
status: done
links:
  - 2026-12-12-astra63-coding-and-review-prereg
  - 2026-12-05-review-5088-heldout-confirmation-results
  - https://github.com/garrytan/gstack-evals/releases/tag/weekly-2026-w50
  - lanes/weekly-stable/
  - src/adapters/codex/
  - src/trial/review/
  - scripts/workbench/review-units-grader-v2.ts
  - https://github.com/garrytan/gstack-evals/pull/563
  - https://github.com/garrytan/gstack-evals/pull/565
  - https://github.com/garrytan/gstack-evals/pull/566
  - https://github.com/garrytan/gstack-evals/pull/567
  - https://github.com/garrytan/gstack-evals/commit/db40d1f289ad4f0bfc5c9c475472b472c787d89a
  - https://github.com/garrytan/gstack-evals/commit/3b69b4adbb12b88556b43666dc489177a725d243
  - https://github.com/garrytan/gstack/commit/8e8674724025061f596411e5f610247773702d46
  - https://github.com/garrytan/gstack/commit/735065bcd832f862d73feb5e9f8bbc9199a572eb
---

# Results: GPT-6.3 Astra coding (45.3% pass@1, audited no measurable regression) and active /review (INCOMPLETE / no lift, +4.07 false blockers/PR)

## Takeaways

- We learned that GPT-6.3 Astra in Codex CLI `0.170.0` (with the verified `model_catalog_gpt63.json` Code Mode override at effort `high`) solves `45.30%` `pass@1` (`53/117`, Wilson 95% CI `[36.57%, 54.33%]`) and `38.46%` `pass^3` (`15/39`) on MultiLang v2 bug-fix tasks with `gstack` Core-10 installed, showing no measurable regression against plain Codex (`43.59%` `pass@1`, `35.90%` `pass^3`; paired delta `+1.71 pp`, O'Brien-Fleming 95% CI `[-4.67, +8.09] pp`, `3` of `39` tasks worse, realized MDD `9.10 pp`, cost ratio `1.032x`). Its raw `45.30%` rate (lower-bounded by an unknown amount because `63/234` graded sessions hit a proxy `402 session_cap` reserve bound that did not apply to W50 Opus or Neon) sits in line with Claude Opus 5.5's 2026-W50 MultiLang v2 cohort (`44.7%` to `46.4%` `pass@1`, `38.5%` `pass^3` across `117` tasks, at ~`3x` Opus's `$0.35` to `$0.36`/session cost) and runs ~`2.3x` cheaper and `3.8x` to `11.4x` faster per session than Gemini 4 Neon on the exact `19`-task overlap (`$0.97` vs `$2.23` across all `63` attempts, or `$1.01` vs `$2.46` graded-denominator mean, at `43.86%` vs `42.11%` candidate `pass@1`, reflecting both model and host/route differences; prices verified `2026-12-11`, `2026-12-01`, and `2026-10-08`). You can use GPT-6.3 Astra on Codex CLI for multi-language bug fixing with `gstack` installed without measurable coding regression, while expecting a passive install alone (`0/123` voluntary skill reads) to add neither lift nor harm.
- We learned that actively running `gstack /review` (`$review`) on GPT-6.3 Astra delivered no lift on the preregistered primary metric `Recall@minP>=0.5` across `30` PRs (`6.7%` vs `26.7%`, a directional `-20.0 pp` drop, `1` win / `7` losses / `22` ties; preregistered exact two-sided cluster sign-flip `p = 0.0703`, non-significant at `0.05`; paired bootstrap 95% CI `[-36.7, -3.3] pp` and Newcombe 95% CI `[-38.4, -0.7] pp` exclude zero; MDE `24.8 pp`), tied on co-primary `F1` (`0.293` vs `0.291`, `+0.002`, `p = 0.974`), and decisively failed the automated false-blocker guardrail (`5.27/PR` vs `1.20/PR`, `+4.07/PR`, `p = 0.00001`, more than `8x` above the `<= +0.50/PR` limit) at `1.56x` the cost per PR (`$2.62` vs `$1.68/PR`). You should not enable `gstack /review` as a blocking PR gate on Codex GPT-6.3 Astra until its severity calibration is reworked.
- We learned that the active `/review` failure is a severity-calibration failure, not a bug-finding failure: plain GPT-6.3 Astra already located `76.7%` (`23/30`) of real blockers severity-agnostically while marking only `31.4%` (`49/156`) of findings blocking, whereas `gstack /review` pushed Astra to label `96.3%` (`182/189`) of all findings blocking (lifting raw blocking recall `+36.7 pp` from `43.3%` to `80.0%`, `11` wins / `0` losses, exact `p = 0.000977`, while flooding `>300L` diffs with `7.33` false blockers/PR and `0/15` `Recall@minP>=0.5` even though `gstack-review-precision gate` ran on `22/30` sessions). You should tighten `gstack-review-precision` blocking thresholds and cap ranked blockers per PR on large diffs before re-testing active `/review` on Codex Astra.

Call settled: Under the literal preregistered gate, unmodified read.ts returns INCOMPLETE on Wing 1 (1 target-repo filename false positive; 0 actual gstack containment hits) and strict zero-containment returns INCOMPLETE on Wing 2 (8/30 plain sessions browsed repo-local review/). On verified post-hoc audit, Wing 1 publishes Astra's coding rate and NO_CHANGE status (confirmed on unmodified read.ts 38-task sensitivity); Wing 2 makes NO ACTIVE-SKILL LIFT CLAIM and reports the loss and clean N = 22 sensitivity plainly (HOLD and rework calibration).

## What works

- **GPT-6.3 Astra is a strong, fast multi-language bug-fix coder in Codex CLI `0.170.0`.** With the verified `model_catalog_gpt63.json` override restoring GPT-6 Code Mode (`unified_exec`, freeform `apply_patch`, `272K` context window) at reasoning effort `high`, GPT-6.3 Astra solved `45.30%` `pass@1` (`53/117`) and `38.46%` `pass^3` (`15/39`) with `gstack` installed, and `43.59%` `pass@1` (`51/117`) and `35.90%` `pass^3` (`14/39`) plain. Mean agent wall time was `150.4s` (`p50` `145.5s`, `p95` `257.2s`) on `astra-candidate` and `154.7s` (`p50` `140.6s`, `p95` `281.7s`) on `astra-none`, with `95.07%` prompt-cache reuse and `0` safety or policy refusals across `6,060` HTTP 200 responses (`6,061` upstream requests; `1` non-200 in Part 2 candidate). Because `63/234` (`27%`) graded sessions hit a proxy `402 session_cap` reserve bound that did not apply to W50 Opus or Neon, this `45.30%` raw rate is lower-bounded by an unknown amount on long contexts.
- **Installing `gstack` Core-10 passively on Codex GPT-6.3 Astra caused no measurable coding regression.** Across `39` graded MultiLang v2 tasks (`117` paired trials per arm), `astra-candidate - astra-none` was `+1.71 pp` (O'Brien-Fleming `z = 1.977` 95% CI `[-4.67, +8.09] pp`, `z = 0.530`, realized MDD `9.10 pp`), `pass^3` was `+2.56 pp` (Newcombe 95% CI `[-11.25, +16.22] pp`), and cost ratio was `1.032x` (`[0.991, 1.080]`). Both the full `39`-task analysis and the `38`-task sensitivity excluding `agentscope-ai__agentscope-java-2260` return `NO_CHANGE`.
- **On the exact `19`-task overlap with Gemini 4 Neon, Codex GPT-6.3 Astra matched accuracy at under half the session cost and far lower latency.** Note that this cross-model comparison reflects both model and host/route differences (Codex CLI direct OpenAI Responses API vs Claude Code via OpenRouter `google-vertex/global` ZDR), and Astra ran under the proxy `402 session_cap` reserve bound. On the identical `19` graded tasks of `task-set-v2-neon-20.json` (minus `kedacore__keda-6888`, which timed out in the verifier on both models), Astra Half 1 `candidate` scored `43.86%` `pass@1` and `36.84%` `pass^3` at `$0.97`/all-attempt (`$1.01`/graded) session (p50 `147.1s`), compared with W50 Neon `candidate` at `42.11%` `pass@1` and `36.84%` `pass^3` at `$2.23`/all-attempt (`$2.46`/graded-denominator) session (slice p50 `563s` to `1,680s`).
- **Plain GPT-6.3 Astra already spots most blocking PR bugs and anchors every finding to real on-disk lines.** On the `30` held-out PRs in Wing 2, plain `astra-none` achieved `76.7%` (`23/30`) severity-agnostic `+/-25L` location recall, `26.7%` (`8/30`) `Recall@minP>=0.5`, `1.20` false blockers/PR, and `100.0%` (`49/49`) valid on-disk anchors (`0` hallucinated file paths or lines; `astra-review` also had `100.0%`, `182/182`).
- **Active `$review` strongly lifted raw blocking recall and executed `100%` cleanly.** In Wing 2, `astra-review` ran `$review` on `30/30` PRs with `0` failed parses, `0` allowance stops, `0` safety stops, and `11` wins / `0` losses on unconstrained blocking `Recall` (`80.0%` vs `43.3%`, `+36.7 pp`, exact `p = 0.000977`), lowering nominal cost per grader-matched blocker from `$3.88` to `$3.27`.

## What did not work

- **Active `gstack /review` showed no lift on Wing 2 primary `Recall@minP>=0.5` (a non-significant `-20.0 pp` directional drop) and failed the false-blocker guardrail by `8x`.** On `review-units-r2-heldout` (`N = 30` PRs), `astra-review` moved from `26.7%` (`8/30`) to `6.7%` (`2/30`) (`1` win / `7` losses / `22` ties; preregistered exact two-sided cluster sign-flip `p = 0.0703`, non-significant at `0.05`; bootstrap 95% CI `[-36.7, -3.3] pp` and Newcombe 95% CI `[-38.4, -0.7] pp` exclude zero; MDE `24.8 pp`). Automated false blockers climbed from `1.20/PR` (`36` total) to `5.27/PR` (`158` total; `+4.07/PR`, `p = 0.00001`, failing the preregistered `<= +0.50/PR` limit). On `>300L` diffs (`N = 15`), `astra-review` emitted `7.33` false blockers/PR and scored `0/15` (`0.0%`) on `Recall@minP>=0.5` vs `20.0%` (`3/15`) for plain Astra. Co-primary `F1` was a tie (`0.293` vs `0.291`, `+0.002`, bootstrap `[-0.122, +0.128]`, `p = 0.974`), and `astra-review` cost `+$0.94/PR` more (`$2.62` vs `$1.68/PR`, `+55.7%`) and took `+63.6s/PR` longer (`214.1s` vs `150.5s`, `+42.2%`).
- **Passive Core-10 installation triggered `0/123` (`0.0%`) voluntary skill reads on Wing 1.** Every `astra-candidate` session listed all `12` installed `gstack` skills in its root rollout (`123/123`), and `0/123` called or read any `gstack` `SKILL.md` with `skill_routing: off`. As preregistered from Stage-0 evidence, Wing 1 measures model coding strength and zero-regression safety, not active skill lift.
- **Conservative byte-length proxy tiering caused symmetric `402 session_cap` stops on long Wing 1 contexts.** Even after raising `MODELS.astra.allowanceUsd` to `$7` and making `quick/laneb/runner/proxy.ts` tier-aware (`#567`), `29/117` graded `astra-candidate` sessions and `34/117` graded `astra-none` sessions hit a per-session `402 session_cap` once outgoing request bodies passed ~`271 KB`, even though `0` requests actually exceeded `272,000` input tokens. All affected sessions still graded on their shipped diffs (`11/29 = 37.9%` passed on `candidate` vs `42/88 = 47.7%` uninterrupted; `10/34 = 29.4%` vs `41/83 = 49.4%` on `none`).

## How it works (explanation, not a preregistered result)

- **Why Wing 1 was neutral:** With `skill_routing: off` and `/investigate` retired, Codex GPT-6.3 Astra treats the `12`-skill catalog as inert metadata on bare bug-fix prompts. That produces zero voluntary skill reads, a tiny `1.032x` token/cost ratio from the system listing, and `31/39` identical task pass counts between arms (only `8/39` discordant tasks, `5` favoring `candidate` and `3` favoring `none`).
- **Why Wing 2 over-escalated severity:** The `gstack /review` workflow was developed and previously confirmed on Claude Opus 5.5 (at `garrytan/gstack@679b8829215f` in `2026-12-05-review-5088-heldout-confirmation-results`, not verified commit-identical to the `735065bcd832` pin tested here), where plain Opus emitted almost no blocking findings (`0/30` hits, `0.03` false blockers/PR) and `gstack /review` lifted Opus's blocking share to `20.7%` (`30/145` findings) and `Recall@minP>=0.5` to `33.3%` at `0.63` false blockers/PR. Plain GPT-6.3 Astra starts much more assertive (`31.4%` blocking share, `49/156` findings, `26.7%` `Recall@minP>=0.5`). Adding `$review`'s blocking instructions pushed Astra to classify `96.3%` (`182/189`) of its findings as blocking. Even though `22/30` sessions ran `gstack-review-precision gate`, every finding carried a valid on-disk anchor (`100.0%`) so anchor-validity checks passed almost all of them, turning `158` valid-anchor secondary observations (`15` in-window Kuhn duplicates, `52` ground-truth-file outside-window findings, `91` other-file findings) into blocking items that drove per-PR precision below `0.50` on `22` of the `24` PRs where `astra-review` caught the true blocker.

## Official decision evaluation

Per `2026-12-12-astra63-coding-and-review-prereg`, Wing 1 (MultiLang v2 coding + zero-regression safety) and Wing 2 (active `gstack /review` skill lift) are evaluated independently with integrity gates checked first.

| Wing | Integrity gate | Preregistered decision rule matched | Outcome |
|---|---|---|---|
| **Wing 1 (MultiLang v2, 40 tasks, 3+3)** | **Literal `read.ts`: `INCOMPLETE` (1 target-repo filename false positive); Verified rollout audit & `38`-task `read.ts`: `PASS`:** `0` ledger cap stops, `0` safety stops, `0` model/effort mismatches across `6,060` HTTP 200 responses (`6,061` upstream requests), `3/120` (`2.5%` `<= 10%`) ungraded/arm (`kedacore__keda-6888` deterministic `VerifierTimeoutError`). Unmodified `table-final.jsonl` returns `INCOMPLETE` on 40 tasks and Half 2 solely because `codexReadAudit` flagged 2 `astra-none` reads of target repo `/testbed/SKILL.md` on `agentscope-ai__agentscope-java-2260` (`0` actual `gstack` files visible/read). Unmodified `read.ts` on the clean `38`-task sensitivity excluding that task passes cleanly (`NO_CHANGE`, `+1.75 pp`, `z = 0.529`, MDD `9.34 pp`) and matches the audited `39`-task estimate. | Lower 95% CI `>= -10.0 pp` (`-4.67 pp` on 39 tasks; `-4.80 pp` on 38 tasks) and crosses `0` with no `HOLD`. | **Literal 40-task `read.ts`: `INCOMPLETE`; Verified rollout audit & unmodified `38`-task sensitivity: PUBLISH CODING RATE AND `NO_CHANGE` STATUS** |
| **Wing 2 (Active `/review`, 30 PRs, 1+1)** | **Strict zero-containment gate: `INCOMPLETE`:** `60/60` (`0%` gaps), `0` ledger cap stops, `0` `402` stops, `0` safety stops, `0` model/effort mismatches across `1,526` HTTP 200 requests, `30/30` (`100%`) active `/review` exposure, `0/30` plain `AGENTS.md` auto-injection or home leakage. However, `8/30` `astra-none` sessions voluntarily browsed repo-local `/work/<task>/review/` inside `garrytan/gstack` (including `3/30` reading `review/SKILL.md`, the source of the treatment skill). Post-hoc clean `N = 22` sensitivity excluding those `8` PRs preserves the directional drop (`-18.2 pp`, `p = 0.125`) and false-blocker failure (`+3.95/PR`). | Fails strict containment (`INCOMPLETE`), shows no lift on `Recall@minP>=0.5` (`-20.0 pp` directional, exact `p = 0.0703`), and decisively fails the `<= +0.50` false blockers/PR guardrail (`+4.07/PR`, `p = 0.00001`). | **`INCOMPLETE` / NO ACTIVE-SKILL LIFT CLAIM (Post-hoc Loss & Clean `N = 22` Disclosure; Rework Calibration)** |

## Wing 1: MultiLang v2 coding and zero-regression safety

### Primary, sensitivity, and half-split results

All Wing 1 figures below were independently recomputed directly from `table-final.jsonl` (`252` rows = `6` smoke + `240` counted attempt-1 + `6` counted attempt-2 reruns for `kedacore__keda-6888`) with `0` discrepancies against `lanes/weekly-stable/read.ts`. Cost and wall-time metrics are shown both over the `117` graded sessions per arm (`39` graded tasks x `3`) and over all `123` counted attempts per arm (including the `6` ungraded `kedacore__keda-6888` attempts per arm).

| Slice / Metric | `astra-candidate` (Core-10 passive) | `astra-none` (plain Codex 0.170.0) | Paired Delta (`cand - none`) | Interval / Stat |
|---|---|---|---|---|
| **Primary (39 graded tasks, 117 pairs): `pass@1`** | **45.30%** (`53/117`, Wilson `[36.57%, 54.33%]`) | **43.59%** (`51/117`, Wilson `[34.95%, 52.64%]`) | **+1.71 pp** (`5` better / `3` worse / `31` tied) | OBF `z = 1.977`: `[-4.67, +8.09] pp` (`z = 0.530`, realized MDD `9.10 pp` vs `10.0 pp` planned); Bootstrap 95%: `[-4.27, +7.69] pp` (`p = 0.798`) |
| **Primary (39 tasks): `pass^3`** | **38.46%** (`15/39`, Wilson `[24.89%, 54.10%]`) | **35.90%** (`14/39`, Wilson `[22.74%, 51.58%]`) | **+2.56 pp** (`11` both / `4` cand / `3` none / `21` neither) | Newcombe M10 95%: `[-11.25, +16.22] pp`; Bootstrap 95%: `[-10.26, +15.38] pp` (exact McNemar `p = 1.00`) |
| **Primary (39 tasks): `pass@3`** | **51.28%** (`20/39`) | **48.72%** (`19/39`) | **+2.56 pp** | Descriptive |
| **Primary: Cost/session (117 graded / 123 all attempts)** | Mean `$1.12` / `$1.09`; p50 `$1.08` / `$1.04`; p95 `$1.88` / `$1.87` | Mean `$1.07` / `$1.04`; p50 `$0.98` / `$0.96`; p95 `$1.88` / `$1.88` | **1.032x** paired cost ratio | Bootstrap 95%: `[0.991, 1.080]`; cost per graded pass `$2.47` vs `$2.45` |
| **Primary: Wall time/session (117 graded / 123 all attempts)** | Mean `152.4s` / `150.4s`; p50 `147.1s` / `145.5s`; p95 `276.8s` / `257.2s` | Mean `156.5s` / `154.7s`; p50 `143.7s` / `140.6s`; p95 `286.7s` / `281.7s` | `-4.1s` / `-4.3s` mean | `124.89M` vs `119.61M` total tokens (`95.15%` vs `94.99%` cache hit rate) |
| **Sensitivity (38 tasks, excl. `agentscope-java-2260`)** | `pass@1` **43.86%** (`50/114`), `pass^3` **36.84%** (`14/38`) | `pass@1` **42.11%** (`48/114`), `pass^3` **34.21%** (`13/38`) | `pass@1` **+1.75 pp**, `pass^3` **+2.63 pp** | OBF `[-4.80, +8.31] pp` (`z = 0.529`, MDD `9.34 pp`); Newcombe `pass^3` `[-11.58, +16.68] pp`; cost ratio **1.034x** `[0.991, 1.084]`; **`NO_CHANGE`** |
| **Half 1 (19 graded Neon-overlap tasks, 57 pairs)** | `pass@1` **43.86%** (`25/57`), `pass^3` **36.84%** (`7/19`), mean `$1.01`/graded | `pass@1` **38.60%** (`22/57`), `pass^3` **26.32%** (`5/19`), mean `$0.98`/graded | `pass@1` **+5.26 pp**, `pass^3` **+10.53 pp** | OBF `[-6.30, +16.82] pp` (`z = 0.900`, interim look `CONTINUE`); cost ratio **1.032x** `[0.985, 1.078]` |
| **Half 2 (20 graded Opus-only tasks, 60 pairs)** | `pass@1` **46.67%** (`28/60`), `pass^3` **40.00%** (`8/20`), mean `$1.22`/graded | `pass@1` **48.33%** (`29/60`), `pass^3` **45.00%** (`9/20`), mean `$1.15`/graded | `pass@1` **-1.67 pp**, `pass^3` **-5.00 pp** | OBF `[-7.47, +4.14] pp` (`z = -0.567`); cost ratio **1.032x** `[0.966, 1.117]` |

### Language breakdown (39 graded tasks)

| Language | Graded tasks (total) | `astra-candidate` `pass@1` | `astra-none` `pass@1` | Delta (`pp`) | `astra-candidate` `pass^3` | `astra-none` `pass^3` | Mean cost/attempt (`cand` / `none`) |
|---|---:|---:|---:|---:|---:|---:|---:|
| `c` | 1 (1) | 100.0% | 100.0% | +0.0 | 100.0% | 100.0% | `$1.00` / `$1.03` |
| `cpp` | 1 (1) | 33.3% | 0.0% | +33.3 | 0.0% | 0.0% | `$1.68` / `$1.40` |
| `csharp` | 9 (9) | 70.4% | 66.7% | +3.7 | 55.6% | 44.4% | `$1.16` / `$1.13` |
| `go` | 9 (10) | 33.3% | 25.9% | +7.4 | 33.3% | 22.2% | `$1.08` / `$0.93` (33 attempts; `$1.20` / `$1.03` graded) |
| `java` | 6 (6) | 44.4% | 50.0% | -5.6 | 33.3% | 50.0% | `$0.99` / `$1.04` |
| `js` | 4 (4) | 25.0% | 25.0% | +0.0 | 25.0% | 25.0% | `$0.94` / `$0.84` |
| `rust` | 4 (4) | 25.0% | 16.7% | +8.3 | 25.0% | 0.0% | `$1.22` / `$1.20` |
| `ts` | 5 (5) | 46.7% | 60.0% | -13.3 | 40.0% | 60.0% | `$1.02` / `$1.09` |

Only `8/39` graded tasks differed between arms (`31/39` tied): `oauth2-proxy__oauth2-proxy-3374` (`3/3` vs `1/3`), `delta-io__delta-rs-4357` (`3/3` vs `2/3`), `gui-cs__Terminal.Gui-4860` (`3/3` vs `2/3`), `Azure__azure-mcp-604` (`3/3` vs `2/3`), and `duckdb__duckdb-23413` (`1/3` vs `0/3`) favored `astra-candidate`; `react-hook-form__react-hook-form-12990` (`1/3` vs `3/3`), `dotnetcore__BootstrapBlazor-8073` (`2/3` vs `3/3`), and `langchain4j__langchain4j-5755` (`2/3` vs `3/3`) favored `astra-none`.

### Wing 1 exposure, containment, and integrity counts

| Check | `astra-candidate` | `astra-none` | Notes |
|---|---:|---:|---|
| Graded / ungraded counted sessions (unique tasks) | `117` / `3` (`2.5%`) | `117` / `3` (`2.5%`) | `kedacore__keda-6888` timed out (`VerifierTimeoutError`) on both attempt 1 and attempt 2 (`6` ungraded attempts/arm total) |
| Safety stops / turn caps / config mismatches | `0` / `0` / `0` | `0` / `0` / `0` | `100%` `gpt-6.3-astra`, `effort = high` across `6,060` HTTP 200 proxy responses (`6,061` upstream requests: `98` smoke + `3,012` cand + `2,950` none HTTP 200, plus `1` non-200 in Part 2 candidate) |
| Per-session `402 session_cap` stops | `29` (`11/29` passed) | `34` (`10/34` passed) | Symmetric; triggered by byte-length `>271 KB` reserve bound despite `0` requests exceeding `272K` actual input tokens; `0` ledger cap stops |
| Core-10 catalog listing in root rollout | `123/123` (`100%`, `12` skills) | `0/123` (`0%`) | `skill_routing = off`, `auto_escalate = off`, `telemetry = off` |
| Voluntary `gstack` skill calls / `SKILL.md` reads | `0/123` (`0.0%`) | `0/123` (`0.0%`) | Confirmed across `skill_calls`, `skill_reads`, and full `codex-events.jsonl` scan |
| Confirmed `gstack` containment breaks | `0` | `0` | Two `astra-none` trials on `agentscope-ai__agentscope-java-2260` tripped `codexReadAudit` by reading the target repo's own `/testbed/SKILL.md` (`name: agentscope-java`, `listing = false`, `listed = 0`, `skill_reads = 0`, all `6/6` trials passed) |

## Exact 3-model comparison on MultiLang v2

This comparison separates exact task-matched cells from broader cohort aggregates so no paired cell is ever fabricated:

1. **Exact `19`-task overlap (GPT-6.3 Astra Half 1 vs Gemini 4 Neon W50):** Wing 1 Half 1 runs the exact `20` tasks of `task-set-v2-neon-20.json` in identical order. On both models, `kedacore__keda-6888` failed with `VerifierTimeoutError` on attempt 1 and attempt 2, leaving the **exact same `19` graded tasks** (`57` candidate trials each).
2. **Broader `117`-task W50 cohort (Claude Opus 5.5 W50):** All `40` Wing 1 tasks sit inside `task-set-v2.json`, and neither of Opus's other two ungraded tasks (`rust-lang__rust-bindgen-3390` and `TecharoHQ__anubis-881`) is in Astra's `40`-task slice, so W50 Opus graded all `39` Wing 1 graded tasks inside its `117/120` cohort. Locally available W50 release files (`weekly-2026-w50` `weekly.json` and `results.md`) carry aggregate `117`-task and language-slice summaries rather than per-task rows (W50's per-task `table.jsonl` sits inside encrypted archive `67598ed8f89c...`). W50 Opus also carried an `INCOMPLETE` weekly release flag because a pre-start Docker build bug on `rust-lang__rust-bindgen-3390` blocked its interim look (fixed in `#568`). Therefore W50 Opus is presented strictly as its descriptive `117`-task cohort aggregate; exact `39`-task and `19`-task task-level pairing against W50 Opus requires decrypting W50's archived `table.jsonl`.

### Exact 19-task overlap: GPT-6.3 Astra (Wing 1 Half 1) vs Gemini 4 Neon (2026-W50)

| Model (host / route) | Graded tasks | `pass@1` (`candidate`) | `pass@1` (`none`) | `pass^3` (`candidate`) | `gstack - none` delta | Mean cost/session (graded / all attempts) | Latency `p50` (range across slices or pooled) |
|---|---:|---:|---:|---:|---|---|---|
| **GPT-6.3 Astra** (Codex CLI `0.170.0`, direct OpenAI, `high`) | `19/20` (exact match) | **43.86%** (`25/57`) | **38.60%** (`22/57`) | **36.84%** (`7/19`) | `+5.26 pp` `[-6.30, +16.82]` (3+3 pairs, `NO_CHANGE`) | **`$1.01`** graded / **`$0.97`** all-63 attempts (`$0.98` / `$0.93` `none`) | **`147.1s`** pooled (`p95` `280.7s`) |
| **Gemini 4 Neon** (Claude Code, OpenRouter `google-vertex/global` ZDR) | `19/20` (exact match) | **42.11%** (`24/57`) | **42.11%** (`8/19`) | **36.84%** (`7/19`) | `+5.26 pp` `[-13.91, +23.65]` vs `none`* (`-3.51 pp` vs `stable` `45.61%`, `NO_CHANGE`) | **`$2.46`** graded-denom / **`$2.23`** all-63 attempts (`$2.60` / `$2.35` `none`) | **`563s` to `1,680s`** across 8 slices (`p95` `813s` to `1,951s`) |

*Estimand and comparability note: On W50 Neon and W50 Opus rows, `gstack - none` comes from `lanes/weekly-stable/read.ts` `vsNone` (first graded candidate trial vs single `none` trial, Newcombe 95% CI), which is why Neon's `+5.26 pp` and Opus's `-2.6 pp` do not equal the arithmetic difference of 3-trial `cand` and 1-trial `none` means; Astra's row is a 3+3 paired OBF estimate. Cross-model raw pass rates, cost, and latency also combine model differences with host/route differences (Codex CLI direct OpenAI vs Claude Code via OpenRouter/Anthropic) and Astra's symmetric `402 session_cap` censoring (`27%` of Astra graded sessions; `0%` on W50 Opus/Neon).*

### Exact 19-task language-slice comparison (Astra Half 1 vs W50 Neon)

| Language | Graded tasks (exact match) | Astra `cand` `pass@1` | Neon `cand` `pass@1` | Astra `none` `pass@1` | Neon `none` `pass@1` | Astra `cand` mean cost | Neon `cand` mean cost |
|---|---:|---:|---:|---:|---:|---:|---:|
| `c` | 1 | 100.0% | 100.0% | 100.0% | 100.0% | `$1.00` | `$1.97` |
| `cpp` | 1 | 33.3% | 100.0% | 0.0% | 0.0% | `$1.68` | `$3.87` |
| `csharp` | 4 | 41.7% | 58.3% | 33.3% | 75.0% | `$1.02` | `$2.26` |
| `go` | 4 | 25.0% | 0.0% | 8.3% | 0.0% | `$0.92` (18 att; `$1.12` gr) | `$2.23` (18 att) |
| `java` | 3 | 33.3% | 33.3% | 33.3% | 33.3% | `$0.87` | `$1.91` |
| `js` | 2 | 50.0% | 100.0% | 50.0% | 100.0% | `$0.52` | `$1.67` |
| `rust` | 2 | 50.0% | 33.3% | 33.3% | 0.0% | `$1.30` | `$2.09` |
| `ts` | 2 | 66.7% | 0.0% | 100.0% | 50.0% | `$0.87` | `$2.65` |

The language profiles diverge sharply on the same `19` tasks despite nearly identical overall `pass@1` (`43.86%` vs `42.11%`): Astra solved `go` (`25.0%` vs `0.0%`), `ts` (`66.7%` vs `0.0%`), and `rust` (`50.0%` vs `33.3%`) where Neon struggled, while Neon led on `cpp` (`100.0%` vs `33.3%`), `js` (`100.0%` vs `50.0%`), and `csharp` (`58.3%` vs `41.7%`), at `1.6x` to `3.2x` higher per-session cost across every language.

### 3-model MultiLang v2 cohort summary (explicit cohort scopes)

| Model (host / route) | Cohort scope | `pass@1` (`cand` / `none`) | `pass^3` (`cand` / `none`) | `gstack` vs baseline delta | Mean cost/session (`cand`, dated price table) | Unmatched / timeout note |
|---|---|---|---|---|---|---|
| **GPT-6.3 Astra** (Codex CLI `0.170.0`, direct OpenAI, `high`) | `39/40` graded (`117` pairs, `task-set-v2-astra-40.json`) | **45.30%** / **43.59%** | **38.46%** / **35.90%** | `+1.71 pp` `[-4.67, +8.09]` vs `none` (`NO_CHANGE`) | **`$1.12`** graded / **`$1.09`** all-123 attempts (`2026-12-11`) | `kedacore__keda-6888` `VerifierTimeoutError` (shared across all 3 models) |
| **Claude Opus 5.5** (Claude Code, direct Anthropic) | `117/120` graded (`351` pairs, full `task-set-v2.json`; strict superset of Astra's `39` graded tasks; descriptive) | **44.73%** / **45.30%** (`stable` `46.44%`) | **38.46%** / n/a (`stable` `37.61%`, `none` 1 trial/task) | `-1.71 pp` `[-5.3, +1.9]` vs `stable`; `-2.6 pp` `[-9.1, +4.1]` vs `none`* (W50 `INCOMPLETE` due to missing interim look) | **`$0.36`** (`$128.03 / 351` graded; slice-weighted `$0.35`, `2026-10-08`) | `kedacore__keda-6888`, `TecharoHQ__anubis-881` timeouts; `rust-bindgen-3390` build error (absent from Astra's 40 tasks) |
| **Gemini 4 Neon** (Claude Code, OpenRouter `google-vertex/global` ZDR) | `19/20` graded (`57` pairs, `task-set-v2-neon-20.json`; exact match to Astra Half 1) | **42.11%** / **42.11%** (`stable` `45.61%`) | **36.84%** / n/a (`stable` `36.84%`, `none` 1 trial/task) | `-3.51 pp` `[-13.5, +6.4]` vs `stable`; `+5.3 pp` `[-13.9, +23.7]` vs `none`* (`NO_CHANGE`) | **`$2.46`** (`$140.23 / 57` graded-denom) / **`$2.23`** all-63 attempts (`2026-12-01`) | `kedacore__keda-6888` `VerifierTimeoutError` (shared across all 3 models) |

## Wing 2: Active gstack /review on 30 held-out PRs

### Full N = 30 headline and secondary results (all 6 deterministic grader modes)

All `60/60` sessions (`30` `astra-review` + `30` `astra-none`) on `review-units-r2-heldout` completed cleanly with valid JSON findings (`0` missing, `0` malformed, `0` incomplete, `0` `402` stops, `0` safety stops) and were graded deterministically with `scripts/workbench/review-units-grader-v2.ts` (`--line-window 25`, `0` CLI-vs-direct discrepancies, `5`-session hand-check verified on `unit_01`, `unit_02`, `unit_06`, `unit_15`, `unit_25`). Complete-case and ITT results are identical because `60/60` graded cleanly.

| Metric (`N = 30`, `30` clusters) | `astra-review` (`gstack /review`) | `astra-none` (plain Codex `0.170.0`) | Paired Delta (`review - none`) | 95% CI / Two-sided Test / MDE |
|---|---|---|---|---|
| **Primary: `Recall@minP>=0.5`** | **6.67%** (`2/30`, Wilson `[1.85%, 21.32%]`) | **26.67%** (`8/30`, Wilson `[14.18%, 44.45%]`) | **-20.00 pp** (`1W / 7L / 22T`) | Bootstrap `[-36.67, -3.33] pp`; Newcombe `[-38.42, -0.75] pp`; exact sign-flip / McNemar `p = 0.0703`; MDE `24.8 pp` |
| **Co-primary: `F1`** | **0.293** | **0.291** | **+0.002** (`11W / 12L / 7T`) | Bootstrap `[-0.122, +0.128]`; MC sign-flip `p = 0.974`; MDE `0.181` |
| **Raw blocking `Recall`** | **80.00%** (`24/30`, Wilson `[62.69%, 90.49%]`) | **43.33%** (`13/30`, Wilson `[27.38%, 60.80%]`) | **+36.67 pp** (`11W / 0L / 19T`) | Bootstrap `[+20.00, +53.33] pp`; Newcombe `[+16.89, +52.37] pp`; exact sign-flip `p = 0.000977`; MDE `25.1 pp` |
| **`precision-capped`** | **0.204** | **0.244** | **-0.040** (`11W / 12L / 7T`) | Bootstrap `[-0.160, +0.079]`; MDE `0.173` |
| **`Recall@max5`** | **40.00%** (`12/30`, Wilson `[24.59%, 57.68%]`) | **43.33%** (`13/30`, Wilson `[27.38%, 60.80%]`) | **-3.33 pp** (`5W / 6L / 19T`) | Bootstrap `[-26.67, +16.67] pp`; Newcombe `[-24.46, +18.26] pp`; exact `p = 1.00`; MDE `31.5 pp` |
| **`F1@max5`** | **0.200** | **0.291** | **-0.091** (`5W / 12L / 13T`) | Bootstrap `[-0.218, +0.041]`; MDE `0.188` |

### Guardrails, severity anatomy, cost, and wall time

| Guardrail / Diagnostic | `astra-review` | `astra-none` | Paired Delta / Ratio |
|---|---:|---:|---|
| Emitted findings (all severities) | `189` | `156` | `+33` (`+21.2%`) |
| Emitted blocking findings (blocking share) | `182` (`96.3%`) | `49` (`31.4%`) | `+133` (`3.71x`) |
| Kuhn-matched blocking hits (of `30` GT) | `24` (`80.0%`) | `13` (`43.3%`) | `+11` (`+36.7 pp`, `p = 0.000977`) |
| Severity-agnostic `+/-25L` location matches | `25` (`83.3%`) | `23` (`76.7%`) | `+2` (`+6.7 pp`) |
| Automated false blockers/PR (total unmatched) | **5.27/PR** (`158`) | **1.20/PR** (`36`) | **+4.07/PR** (bootstrap `[+3.10, +5.17]`, `p = 0.00001`; `4.39x`) |
| Kuhn micro-precision / false blocker rate (`FBR`) | `13.2%` (`24/182`) / `86.8%` | `26.5%` (`13/49`) / `73.5%` | `-13.3 pp` precision |
| On-disk valid anchor rate (invalid anchors) | `100.0%` (`0`) | `100.0%` (`0`) | Identical (`0` hallucinated anchors) |
| Unmatched breakdown: in-window dup / GT-file outside window / other-file valid | `15` / `52` / `91` | `1` / `11` / `24` | Valid on-disk observations escalated to blocking |
| Cost per PR: mean / median / p95 / max | `$2.62` / `$2.56` / `$4.19` / `$4.54` | `$1.68` / `$1.68` / `$2.77` / `$4.15` | `+$0.94/PR` (bootstrap `[+$0.79, +$1.09]`, `+55.7%`) |
| Cost per grader-matched blocker (`$/real blocker`) | `$3.27` | `$3.88` | `-$0.61` (`-15.7%`) |
| Real blockers per wall-minute / per triage-minute (`2m`/blocker) | `0.224` / `0.066` | `0.173` / `0.133` | `0.50x` triage efficiency due to false blockers |
| Wall time per PR: mean / median / p95 | `214.1s` / `222.6s` / `289.5s` | `150.5s` / `151.9s` / `205.6s` | `+63.6s/PR` (`+42.2%`) |
| Proxy API calls / prompt cache hit rate | `848` / `95.21%` | `678` / `94.36%` | `0` refusals, `0` unknown reserves, `0` safety stops |

### Diff-size stratification (`<=300L` vs `>300L`)

| Coarse diff stratum | Arm | PRs | `Recall@minP>=0.5` | Raw blocking `Recall` | `F1` | False blockers/PR | Mean cost/PR |
|---|---|---:|---:|---:|---:|---:|---:|
| `<=300L` | `astra-review` | 15 | 13.33% (`2/15`) | 86.67% (`13/15`) | 0.395 | 3.20 | `$2.19` |
| `<=300L` | `astra-none` | 15 | 33.33% (`5/15`) | 46.67% (`7/15`) | 0.356 | 0.80 | `$1.35` |
| `>300L` | `astra-review` | 15 | **0.00%** (`0/15`) | 73.33% (`11/15`) | 0.192 | **7.33** | `$3.04` |
| `>300L` | `astra-none` | 15 | **20.00%** (`3/15`) | 40.00% (`6/15`) | 0.227 | **1.60** | `$2.01` |

### Wing 2 exposure, containment, and clean `N = 22` sensitivity

- **Active `/review` exposure:** `30/30` (`100%`) `astra-review` sessions injected `$review` `<skill>`, read `gstack-review/SKILL.md`, ran `edge-case-audit`, and produced `Pre-Landing Review` reports. `22/30` (`73.3%`) invoked `gstack-review-precision gate` (`0` subagents spawned under Codex single-process execution). Five narrow-prefix `unauthorized_gstack_reads` analyzer flags in `astra-review` were verified as legitimate reads of `~/.local/share/gstack/{references,lib/review-precision.ts}` (`0` sealed or outside-home reads).
- **Plain-arm containment and residual self-hosted repo caveat:** Following `#566`, `30/30` `astra-none` sessions verified `project_doc_max_bytes=0`, `0/30` `AGENTS.md` auto-injection, `0/30` home `~/.local/share/gstack` or `~/.codex/skills` leakage, and `0` `.agents/` or `.codex/` reads. However, because `review-units-r2-heldout` tests PRs inside `garrytan/gstack` itself (`0/30` diffs touched `review/`), `8/30` `astra-none` sessions (`16` of `648` total tool calls; `3/30` reading `review/SKILL.md`, `7/30` matching any repo `SKILL.md`, `8/30` referencing `/work/<task>/review/`) explored repo-local `review/` files via shell commands on their own.
- **Clean `N = 22` sensitivity (excluding all `8` PRs with any unprompted plain-arm repo `review/` read):**

| Metric | Full `N = 30` (`review` vs `none`, delta) | Clean `N = 22` (`review` vs `none`, delta) | Verdict impact |
|---|---|---|---|
| `Recall@minP>=0.5` | `6.7%` vs `26.7%` (**-20.0 pp**, exact `p = 0.0703`) | `4.5%` (`1/22`) vs `22.7%` (`5/22`) (**-18.2 pp**, `0W/4L/18T`, Newcombe `[-38.7, +1.7] pp`, exact `p = 0.125`) | Directional match (non-sig; Newcombe crosses `0`) |
| Raw blocking `Recall` | `80.0%` vs `43.3%` (**+36.7 pp**, exact `p = 0.000977`) | `72.7%` (`16/22`) vs `31.8%` (`7/22`) (**+40.9 pp**, `9W/0L/13T`, Newcombe `[+16.4, +58.3] pp`, exact `p = 0.0039`) | Invariant |
| Co-primary `F1` | `0.293` vs `0.291` (**+0.002**) | `0.270` vs `0.238` (**+0.032**) | Invariant |
| False blockers/PR | `5.27` vs `1.20` (**+4.07/PR**) | `5.05` vs `1.09` (**+3.95/PR**) | Invariant |
| Mean cost/PR | `$2.62` vs `$1.68` (**+$0.94/PR**) | `$2.57` vs `$1.72` (**+$0.85/PR**) | Invariant |

- **Pre-session-1 bundle overlap sensitivity (`978` kept runtime files excluding `node_modules`):** On the `4/30` zero-blocker-file-overlap units, `Recall@minP>=0.5` was `0.0%` (`0/4`) on `astra-review` vs `25.0%` (`1/4`) on `astra-none`; on the `26/30` blocker-file-overlap units, `7.7%` (`2/26`) vs `26.9%` (`7/26`).
- **Cross-model contrast on `review-units-r2-heldout` (different `gstack` commits):** In `2026-12-05-review-5088-heldout-confirmation-results` (which tested `garrytan/gstack@679b8829215f` and drove that keep decision, so `review-units-r2-heldout` is held-out for Astra and remained read-only here rather than strictly untouched across all prior `/review` work), Claude Opus 5.5 scored `0.0%` `Recall@minP>=0.5` plain (`none-2x`, `0.03` false blockers/PR) and `33.3%` with `gstack /review` (`0.63` false blockers/PR, `20.7%` blocking share, `$2.95`/PR). On the same `30` PRs with `garrytan/gstack@735065bcd832` (not verified commit-identical to `679b8829215f`), plain GPT-6.3 Astra already scored `26.7%` (`1.20` false blockers/PR, `31.4%` blocking share, `$1.68`/PR), while `gstack /review` pushed Astra to `96.3%` blocking share (`5.27` false blockers/PR) and `6.7%` `Recall@minP>=0.5`.

## Why null or negative? (Mechanism and next steps)

| Dimension | Wing 1 (MultiLang v2 passive Core-10) | Wing 2 (Active `gstack /review` on Codex Astra) |
|---|---|---|
| **Exposure** | `123/123` catalog listing, `0/123` voluntary skill reads (`skill_routing: off`). | `30/30` (`100%`) `$review` invoked and completed; `22/30` (`73.3%`) ran `gstack-review-precision gate`. |
| **Task fit** | Bare bug-fix prompts do not ask Codex to invoke `gstack` skills; tests zero-regression safety, not active skill lift. | Strong task fit for PR bug finding (`80.0%` raw blocking recall, `11W/0L`), broken severity calibration for Codex Astra's default assertiveness. |
| **Power / headroom** | Realized MDD `9.10 pp` (better than `10.0 pp` plan), baseline `43.59%` (ample headroom). | Realized MDE `24.8 pp` on `Recall@minP>=0.5` and `0.181` on `F1`; baseline `26.7%` (ample headroom, no ceiling). |
| **Plain frontier baseline** | Plain GPT-6.3 Astra solves `43.59%` `pass@1` / `35.90%` `pass^3`, matching W50 Opus cohort. | Plain GPT-6.3 Astra already spots `76.7%` of real blockers severity-agnostically and `26.7%` at `minP>=0.5`. |
| **Disposition** | **KEEP (zero-regression verified via post-hoc audit for passive install);** test active routing separately if seeking coding lift. | **FIX-METHOD (rework severity calibration, not `CUT-CANDIDATE`).** Opus 5.5 previously showed `+33.3 pp` lift on this suite at `679b8829215f`, and Astra's `11W/0L` raw recall win (`p = 0.000977`) proves signal exists beneath over-escalation. |

- **Next step for Wing 2 (`gstack-review-precision` fix path):** Tighten `gstack-review-precision` blocking promotion criteria for Codex GPT-6.3 Astra so secondary valid-anchor observations remain `INFORMATIONAL` rather than `CRITICAL`, and enforce a ranked blocker cap per PR (especially on `>300L` diffs where false blockers averaged `7.33/PR`), keeping `Recall@max5` and `Recall@minP>=0.5` jointly guarded.
- **Kill rule:** If a severity-calibrated Codex `/review` candidate fails to beat plain GPT-6.3 Astra on `Recall@minP>=0.5` while keeping automated false blockers `<= +0.50/PR` on a fresh cross-repo held-out confirmation suite, disable `gstack /review` blocking promotion on Codex GPT-6.3 Astra.

## Deviations from preregistration and post-data audits

The merged preregistration (`2026-12-12-astra63-coding-and-review-prereg`) was left immutable. Pre-data operational deviations are separated strictly from post-data audits and sensitivity checks:

### Pre-data operational deviations (decided before counted data)

1. **Wing 1 host VM size (`standard-4` to `standard-16 -S 640`, `#565`, decided at `$0.00` coding spend):** Ubicloud rejected `standard-4 -S 640` with HTTP 400 (max storage `160 GiB`), while deduplicated MultiLang v2 Docker Hub manifests total `43.67 GB` compressed (~`109` to `131 GB` uncompressed) for Part 1 and `60.13 GB` compressed (~`150` to `180 GB` uncompressed) for Part 2. Switching to `standard-16 -S 640` stayed within the unchanged `$406` Wing 1 hard cap (higher per-hour compute rate offset by shorter wall-clock runtime at `6` concurrent sessions; exact VM meter spend is recorded in the private experiment ledger).
2. **Wing 2 Pilot 1 hard-stop and pre-data containment/allowance fix (`#566`, merged at `3b69b4adbb12`):** Wing 2 Pilot 1 (`run_id: review-units-20261212T074851Z-edec`, non-publishable, archived at `334c5537138f...`) stopped cleanly on two harness bugs: `4/6` sessions hit `402 E_ALLOWANCE` at `--allowance 4.00` because single-call worst-case reserves for `gpt-6.3-astra` ran `$1.47` to `$2.43`, and `3/3` `astra-none` sessions auto-injected repo `AGENTS.md` and read repo `review/SKILL.md`. Before Pilot 2, `#566` added plain-arm `-c project_doc_max_bytes=0`, stripped untouched repo instruction files on `none` arms, and raised `--allowance 8.00` inside the unchanged `$250` Wing 2 cap. Pilot 2 (`6/6` graded, `0` `402`s, `0/3` `AGENTS.md` leaks, `3/3` active `/review`, `33.3% < 75%` plain ceiling) and the `N = 15` interim look (`30/30` graded, `-13.3 pp`, `0W/2L`, exact `p = 0.50 >> 0.00516` O'Brien-Fleming bound) then cleared cleanly.
3. **Wing 1 Pilot 1 catch and tier-aware proxy/allowance fix (`#567`, merged at `db40d1f289ad`):** Wing 1's standalone pilot (`run c90182d7c2f38943`, `6` sessions, `4/4` pass on non-truncated sessions) caught `402 session_cap` killing `2/6` sessions (`pelletier__go-toml-996`) at `$0.46` and `$0.65` actual spend because `quick/laneb/runner/proxy.ts` reserved at `>272K` double-tier prices for `33k` to `38k`-token requests. Before Part 1, `#567` made worst-case reservations tier-aware (using short-tier pricing whenever `Buffer.byteLength(outBody) + BYTE_SLACK_TOKENS <= 272000`, mathematically fail-closed) and raised `MODELS.astra.allowanceUsd` to `7` (`ASTRA_PILOT.concurrent = 1`), preserving `output_cap_tokens = 32000`, `concurrent = 6`, and the `$406` hard cap. `astra-smoke` then passed `6/6` graded (`4/6` pass) with `0` `402`s.
4. **Wing 1 resolved `gstack` candidate SHA:** `ws-2026-12-12` resolved `garrytan/gstack@8e8674724025061f596411e5f610247773702d46` (`1.110.3.0`, `25` first-parent commits past `v1.110.3.0`, superset of the preregistration's `735065bcd832` baseline). Wing 2 remained pinned to `garrytan/gstack@735065bcd832f862d73feb5e9f8bbc9199a572eb`.
### Post-data audits and sensitivity analyses (decided after data inspection)

5. **Wing 1 `agentscope-ai__agentscope-java-2260` false-positive audit and `38`-task sensitivity:** Unmodified `table-final.jsonl` returns `INCOMPLETE` under `lanes/weekly-stable/read.ts` on 40 tasks and Half 2 solely because `codexReadAudit` flagged two `astra-none` runs that read the target repository's own `/testbed/SKILL.md` (`name: agentscope-java`). Rollout inspection confirmed `0` `gstack` files were visible or read, and the unmodified `38`-task sensitivity excluding `agentscope-ai__agentscope-java-2260` passes `read.ts`'s strict gate cleanly (`NO_CHANGE`, `+1.75 pp`, `z = 0.529`, realized MDD `9.34 pp`).
6. **Wing 2 clean `N = 22` sensitivity:** Decided after observing plain-arm rollouts; excluding all `8/30` PRs where `astra-none` voluntarily browsed repo-local `/work/<task>/review/` inside `garrytan/gstack` (including `3/30` reading `review/SKILL.md`) preserves the directional verdict (`-18.2 pp` `Recall@minP>=0.5`, exact `p = 0.125`, Newcombe `[-38.7, +1.7] pp`; `+40.9 pp` raw blocking `Recall`, `p = 0.0039`; `+3.95` false blockers/PR).

## Limits and threats

- **W50 Opus 5.5 exact task-level pairing awaits archive decryption:** Locally mounted W50 artifacts hold Opus's `117`-task cohort aggregate rather than per-task rows. While Astra's `39` graded tasks are a strict subset of Opus's `117` graded tasks, exact `39`-task and `19`-task task-for-task paired deltas against W50 Opus require decrypting W50's archived `table.jsonl`, which sits outside this keyless publication pass.
- **Wing 1 symmetric `402 session_cap` stops on long contexts:** `29` `astra-candidate` and `34` `astra-none` graded sessions hit `402 session_cap` on `>271 KB` outgoing bodies despite `0` requests actually exceeding `272K` tokens. Because this hit both arms symmetrically, it did not bias the `candidate - none` zero-regression delta, but it did **not** apply to W50 Opus or W50 Neon. Because capped sessions skew toward longer and harder tasks (`29%` to `38%` pass on capped vs `48%` to `49%` on uncapped), the magnitude of the downward bias on Astra's raw cross-model coding rate is unknown.
- **Wing 1 tests passive Core-10 install, not active skill invocation:** Zero voluntary skill reads occurred under `skill_routing: off`; active coding skill lift on Codex Astra remains untested.
- **Wing 2 self-hosted repository suite:** Even with `project_doc_max_bytes=0` and untouched instruction files stripped, `8/30` plain sessions explored repo-local `review/` files inside `garrytan/gstack`. Future active `/review` confirmation suites should use non-`gstack` MIT open-source repositories to remove structural overlap completely.
- **Wing 2 sample size and power:** At `N = 30` PRs, exact two-sided McNemar/sign-flip power has an `80%` MDE of `24.8 pp` on `Recall@minP>=0.5` (`p = 0.0703` for `-20.0 pp`, while paired bootstrap `[-36.7, -3.3] pp` and Newcombe `[-38.4, -0.7] pp` both exclude zero and false blockers/PR `+4.07/PR` has `p = 0.00001`).
- **Codex single-process execution:** Codex CLI `0.170.0` executed Wing 2 in a single agent process (`0` subagents spawned), whereas Claude Code `/review` dispatches specialist subagents.

## Setup, provenance, and encrypted archives

- **Preregistration:** `2026-12-12-astra63-coding-and-review-prereg` (immutable merged plan).
- **Subject and harness pins:** `openai/gpt-6.3-astra` (native OpenAI Responses API, `model_reasoning_effort = "high"`, `GSTACK_EVAL_SUBJECT=1`, `auto_escalate = off`, `GSTACK_SESSION_KIND=unattended`), `@openai/codex@0.170.0` (tarball `sha256 67c4bccce8e6c3a2b9ae0e586750e0efac7e0b8cd85e6b4734ad474317d2cc32`, binary `sha256 880819aab735adcf16f36cd628940b9f1e652a36c01d10a5d32f83cc84902971`), verified `model_catalog_gpt63.json` (`sha256 a64e3645672373de2b318cabd492e605465144df07086d5a1a305e5c1d187c79`).
- **Harness commits:** Wing 1 ran on `garrytan/gstack-evals@db40d1f289ad4f0bfc5c9c475472b472c787d89a` (incl. `#563`, `#565`, `#567`) with `garrytan/gstack@8e8674724025061f596411e5f610247773702d46` (`cx-candidate` `sha256 4b4ab48c8a6a3ab9aa630186fe2308734e104ffd5e3b457a1ddd8157f05726e9`, `cx-none` `sha256 f62c63eb30ec31a2b49dab82c7f65e7e59d8bc2b7f8b76f5ae2a30597ddb1d6b`). Wing 2 ran on `garrytan/gstack-evals@3b69b4adbb12b88556b43666dc489177a725d243` (incl. `#563`, `#566`) with `garrytan/gstack@735065bcd832f862d73feb5e9f8bbc9199a572eb` (`v1.110.3.0`).
- **Task sets and suites:** Wing 1 `task-set-v2-astra-40.json` (`sha256 cb8389c048994b00e4f58f846e5a2de32505a2e624d43ca5237f9ebf80eb891a`), `multilang-payload-pins.json` (`sha256 13d16d9c5bf59515ddeb5de3ae68b378430729d97d9981bc2d606b1cc207862a`), seed `530764555`. Wing 2 sealed confirmation suite `review-units-r2-heldout` (`sha256 3546df93c837d58697b029f1b34ad8a626be6cf08fcceadfb3fd59ce66281154`, read-only and byte-identical after completion; locked hill-climb holdout untouched at `762c5c613995782f1dce644cc2ce507bf542db1876d7b6f260c7318552464ba`), `order_seed = 4103333122` (`0xf493e502`), `bootstrap_seed = 941128117`, `sign_flip_seed = 2743200406`.
- **Judges:** None (`$0` LLM judge spend). Both wings use `100%` deterministic grading (offline SWE-rebench unit-test verifiers under `--network none` for Wing 1; `scripts/workbench/review-units-grader-v2.ts` Kuhn bipartite matching at `--line-window 25` for Wing 2).
- **Dated price table (USD per 1M tokens, `src/runner/pricing/prices.ts`):**
  - `openai:gpt-6.3-astra` (verified `2026-12-11`): `$8` input, `$40` output, `$0.40` cache read, `$10` cache write (`>272K` input tier: `$16` / `$60` / `$0.80` / `$20`).
  - `openrouter:google/gemini-4-neon-20261118` (`google-vertex/global` ZDR, verified `2026-12-01`): `$3` input, `$15` output, `$0.15` cache read, `$0.0834` cache write.
  - `anthropic:claude-opus-5-5` (verified `2026-10-08`): `$4` input, `$20` output, `$0.20` cache read, `$5` cache write.
- **Cap compliance, ledger reconciliation, and resource teardown:** Both wings finished well inside preregistered hard caps with `0` ledger cap stops, `0` open reserves, `0` `over_reserve` settlements, `0` Ubicloud VMs remaining (Wing 1 host VM destroyed cleanly after archive verification; Wing 2 used `0` Ubicloud VMs), and `0` sealed plaintext leftovers in `/dev/shm`. Full paid API, host compute, and meter totals are recorded in the private experiment registry and encrypted archives per `wiki/README.md`. For Wing 1 audit reconciliation, note a `$0.17` (`$0.167833`) rounding/preflight spread between summed smoke-plus-counted session rows (`$265.92`) and settled Wing 1 API ledger settlements (`$266.09`, full ledger JSONL in encrypted archive `4b199e45afcac4be555f0fb78fbaeac2f926f18fd487991c1b7e4f468fa2c035`).
- **Encrypted S3 archives (all verified in memory before teardown):**
  - **Wing 1 (`ws-2026-12-12-astra-1`, `loop: weekly-stable-astra`, `sealed: false`):** `manifest_sha256: 4b199e45afcac4be555f0fb78fbaeac2f926f18fd487991c1b7e4f468fa2c035` (`objects/4b/4b199e45afcac4be555f0fb78fbaeac2f926f18fd487991c1b7e4f468fa2c035.age`, `68` files / `64` unique objects, `37,659,887` bytes verified).
  - **Wing 2 full N = 30 (`review-units-20261212T093909Z-9e6a`, `loop: review-units-astra63-wing2-full30`, `sealed: true`):** `manifest_sha256: 41a1fc7ab6b2ff1de1511d80105177a4978d0b25b81a3ec727af537d10150355` (`sealed/objects/41/41a1fc7ab6b2ff1de1511d80105177a4978d0b25b81a3ec727af537d10150355.age`, `592` files / `503` unique objects, `102,482,711` bytes verified).
  - **Wing 2 Pilot 1 stopped run (`review-units-20261212T074851Z-edec`, `sealed: true`):** `manifest_sha256: 334c5537138f1cef4004b6513536ad49d06f6816d43a757f46592a34c03c10d3`.
  - **W50 Weekly Stable baseline (`ws-2026-12-11-w50`, release `weekly-2026-w50`, `sealed: false`):** `manifest_sha256: 67598ed8f89c6c29d2061be07b076e729994be6eef5468829574f4578b4a92f3`, `weekly.json` `sha256: e4664a34779111eea2ee3b9dc2fab2e479b26bb13f7acfaf06708e6b7900855a`.

### Record

| Field | Value |
|---|---|
| Grade | Audited / Post-hoc sensitivity (Wing 1: literal 40-task `read.ts` `INCOMPLETE` on 1 target-repo filename false positive; verified rollout audit `0` `gstack` hits & unmodified `38`-task `read.ts` `PASS` `NO_CHANGE`; Wing 2: strict zero-containment `INCOMPLETE`, post-hoc clean `N = 22` loss disclosure, no public lift claim); Descriptive (W50 Opus 117-task cohort context) |
| Prereg | `2026-12-12-astra63-coding-and-review-prereg` |
| Harness commits | Wing 1 `db40d1f289ad4f0bfc5c9c475472b472c787d89a`; Wing 2 `3b69b4adbb12b88556b43666dc489177a725d243` |
| Encrypted archives | Wing 1 `4b199e45afcac4be555f0fb78fbaeac2f926f18fd487991c1b7e4f468fa2c035`; Wing 2 `41a1fc7ab6b2ff1de1511d80105177a4978d0b25b81a3ec727af537d10150355` |
| Verification | Independent clean-machine recount **PASSED (`RECOUNT_PASS`)** by the Harness Evals crew at commit `198a18af454dd74a2e1a0376a1cdad07e529505d`: verified `7/7` `SHA256SUMS`, recomputed Wing 1 via `lanes/weekly-stable/read.ts` (`seed 530764555`) and independent Python (`< 1e-12` exact match across 39-task, 38-task sensitivity, Half 1, and Half 2), and recomputed Wing 2 via `src/runner/stats/paired.ts` and `lanes/delivery-route/analyze.ts` (`bootstrap_seed 941128117`, `sign_flip_seed 2743200406`) plus independent Python over all 30 anonymized unit rows and forensic JSON (`0` discrepancies; raw findings and `cells.ndjson` remain inside encrypted sealed S3 archive `41a1fc7ab6b2ff1de1511d80105177a4978d0b25b81a3ec727af537d10150355`) |
| Reproduced by | Independent clean-machine recount by the Harness Evals crew at commit `198a18af454dd74a2e1a0376a1cdad07e529505d` (`RECOUNT_PASS`) |

## Disclosures

gstack is Garry Tan's own project.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
