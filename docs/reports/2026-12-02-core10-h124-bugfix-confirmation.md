---
study_id: "gstack-evals-2026-12-core10-h124-bugfix-confirmation"
repo: "garrytan/gstack-evals"
status: "verified"
preregistration: "wiki/plans/2026-12-02-core10-h124-bugfix-confirmation-prereg/README.md (commit 2c8a423549b4af451d32ee42021718d09c2ffe6e)"
frozen_evidence_ref: "072f8f40fcb88a6980d2ec55bc278adc221a39cd"
prose_writer_model: "openai/gpt-6.3-astra"
non_author_verifier: "google/gemini-4-neon"
reproduction_check: "offline-verified"
date: "2026-12-14"
---

# A bug-fix hook made Claude Opus 5.5 write smaller patches but fix fewer bugs

## Plain takeaways

- **We learned that the default-on `bug-discipline-hook` lost five clean fixes against the same skills without the hook.** Opus fixed 77/120 bugs with it, 82/120 without it and 83/120 with no gstack. You should drop this hook: its 4.17 percentage point deficit against the no-hook version exceeded the prespecified 3-point limit.
- **We learned that the model changed its behavior as requested.** Compared with plain Opus, the hook cut non-test changes by 23.0% and raised test additions from 111/120 to 118/120. Yet API cost per clean fix rose from $0.417 to $0.449. You should measure completed repairs separately from how closely a patch follows instructions.
- **We learned little about whether the skills alone help.** Bare Core-10 trailed plain Opus by one fix. You should keep the plain baseline: the interval still allows a loss larger than five points.

## 1. Abstract

Does injecting four bug-fix instructions at prompt submission improve repairs over plain Claude Code? We ran Claude Opus 5.5 once per condition on each of 120 held-out bugs from 85 repositories. Each bug received the same three conditions: Core-10 with the hook (`core10-h124`), Core-10 alone (`core10-main`) and no gstack (`none`). A clean fix passed all hidden tests for the bug without breaking previously passing tests.

The hook scored 77/120 (64.2%) against 83/120 (69.2%) plain: **-5.00 percentage points (pp)**, repository-clustered 95% interval [-9.84, 0.00]. Evidence of harm depended on the test (clustered p = 0.0434; exact McNemar p = 0.1094). Against Core-10 alone (82/120), the difference was **-4.17 pp** [-8.94, +0.79]. That interval spans zero, but the prespecified decision used a point-estimate threshold as well. The deficit exceeded 3 pp both overall and under the original repository cap (-3.70 pp, 108 bugs).

**Decision: ship `core10-main` only, drop the hook.** API spend was $104.84 across 360 sessions, or $0.449, $0.435 and $0.417 per clean fix for the hook, Core-10 alone and plain Claude Code, respectively. The decision does not establish equivalence between the two controls.

[Preregistration, 2026-12-02](https://github.com/garrytan/gstack-evals/blob/2c8a423549b4af451d32ee42021718d09c2ffe6e/wiki/plans/2026-12-02-core10-h124-bugfix-confirmation-prereg/README.md) · [Frozen results and data, completed 2026-12-03 05:16:35 UTC](https://github.com/garrytan/gstack-evals/blob/072f8f40fcb88a6980d2ec55bc278adc221a39cd/wiki/board/2026-12-02-core10-h124-bugfix-confirmation-results/README.md)

## 2. Related Work

**Following instructions and solving tasks are different outcomes.** Gloaguen et al. (2026) found that agents generally followed repository context files, yet success tended to fall and average inference cost rose by over 20%. Lulla et al. (2026) found lower median runtime and fewer output tokens with `AGENTS.md` across 124 pull requests, with comparable completion behavior. Here we changed a prompt-time instruction, not repository documentation, and measured the cost of a *successful* repair as well as the cost of an attempt.

**Skill effects vary by task and configuration.** Li et al. (2026) reported a mean gain of 16.6 pp from curated skills across eight domains in SkillsBench. Han et al. (2026) found no statistically significant effect for 92 of 98 software engineering skills in SWE-Skills-Bench. Neither average answers whether adding a specific hook helps when the same skills are already installed. The active control here addresses that narrower question.

**Why bundle these instructions?** In our November 19 head-to-head, Opus fixed 58/100 ordinary bugs and features with gstack versus 61/99 without a pack (paired difference -4.0 pp [-11.0, +2.2]). The November 20 correction documented a tradeoff: a one-sentence minimal-diff prompt cut non-test lines by 56%, but test-file edits fell to 28/100 versus 79/100. This confirmation tests a bundle that asks for verification as well as small changes. It uses different bugs and measures test *additions*, not every edit.

**Tasks and inference.** We follow the execution-based evaluation of Jimenez et al. (2024) with Python tasks from SWE-rebench (Badertdinov et al., 2025) and MultiLang tasks from SWE-bench-Live (Zhang et al., 2025). We distinguish Wilson (1927) intervals for single-arm proportions from paired contrasts accounting for repository clusters (Obuchowski, 1998). The planned interim look follows O'Brien and Fleming (1979).

### Checked references

1. Thibaud Gloaguen, Niels Mündler-Sasahara, Mark Niklas Müller, Veselin Raychev, Martin Vechev (2026). [Evaluating AGENTS.md: Are Repository-Level Context Files Helpful for Coding Agents?](https://arxiv.org/abs/2602.11988) arXiv:2602.11988v3 (submitted 2026-02-12, revised 2026-09-29).
2. Jai Lal Lulla, Seyedmoein Mohsenimofidi, Matthias Galster, Jie M. Zhang, Sebastian Baltes, Christoph Treude (2026). [On the Impact of AGENTS.md Files on the Efficiency of AI Coding Agents](https://arxiv.org/abs/2601.20404). arXiv:2601.20404v2 (submitted 2026-01-28, revised 2026-03-30).
3. Xiangyi Li et al. (Xiangyi Li, Yimin Liu, Wenbo Chen, ..., Dawn Song) (2026). [SkillsBench: Benchmarking How Well Agent Skills Work Across Diverse Tasks](https://arxiv.org/abs/2602.12670). arXiv:2602.12670v4 (submitted 2026-02-13, revised 2026-06-14).
4. Tingxu Han, Yi Zhang, Wei Song, Ye Shang, Chunrong Fang, Zhenyu Chen, Youcheng Sun, Lijie Hu (2026). [SWE-Skills-Bench: Do Agent Skills Actually Help in Real-World Software Engineering?](https://arxiv.org/abs/2603.15401) arXiv:2603.15401v2 (submitted 2026-03-16, revised 2026-10-27).
5. Carlos E. Jimenez, John Yang, Alexander Wettig, Shunyu Yao, Kexin Pei, Ofir Press, Karthik Narasimhan (2024). [SWE-bench: Can Language Models Resolve Real-World GitHub Issues?](https://arxiv.org/abs/2310.06770) International Conference on Learning Representations (ICLR 2024); arXiv:2310.06770.
6. Ibragim Badertdinov, Alexander Golubev, Maksim Nekrashevich, Anton Shevtsov, Simon Karasik, Andrei Andriushchenko, Maria Trofimova, Daria Litvintseva, Boris Yangel (2025). [SWE-rebench: An Automated Pipeline for Task Collection and Decontaminated Evaluation of Software Engineering Agents](https://arxiv.org/abs/2505.20411). NeurIPS 2025 Datasets and Benchmarks Track; arXiv:2505.20411v2.
7. Linghao Zhang, Shilin He, Chaoyun Zhang, Yu Kang, Bowen Li, Chengxing Xie, Junhao Wang, Maoquan Wang, Yufan Huang, Shengyu Fu, Elsie Nallipogu, Qingwei Lin, Yingnong Dang, Saravan Rajmohan, Dongmei Zhang (2025). [SWE-bench Goes Live!](https://arxiv.org/abs/2505.23419) NeurIPS 2025 Datasets and Benchmarks Track; arXiv:2505.23419v2.
8. Nancy A. Obuchowski (1998). [On the comparison of correlated proportions for clustered data](https://doi.org/10.1002/(SICI)1097-0258(19980715)17:13%3C1495::AID-SIM863%3E3.0.CO;2-I). Statistics in Medicine, 17(13):1495-1507.
9. Peter C. O'Brien, Thomas R. Fleming (1979). [A Multiple Testing Procedure for Clinical Trials](https://doi.org/10.2307/2530245). Biometrics, 35(3):549-556.
10. Edwin B. Wilson (1927). [Probable Inference, the Law of Succession, and Statistical Inference](https://doi.org/10.1080/01621459.1927.10502953). Journal of the American Statistical Association, 22(158):209-212.
11. Garry Tan / garrytan/gstack-evals (2026). [Skill-pack head-to-head on 100 ordinary GitHub bugs and features (and minimal-diff prompt correction)](https://github.com/garrytan/gstack-evals/blob/01976f7f8686e899adf607c19353f53222073411/wiki/board/2026-11-19-geva-540-skill-pack-h2h-results/README.md). garrytan/gstack-evals commit 01976f7f. [Correction, 2026-11-20](https://github.com/garrytan/gstack-evals/blob/01976f7f8686e899adf607c19353f53222073411/wiki/board/2026-11-20-geva-565-skill-pack-h2h-correction/README.md).

## 3. Methodology

### Preregistered design and arms

The [plan](https://github.com/garrytan/gstack-evals/blob/2c8a423549b4af451d32ee42021718d09c2ffe6e/wiki/plans/2026-12-02-core10-h124-bugfix-confirmation-prereg/README.md) froze one paired comparison per bug, with one fresh session per arm (120 bugs, 360 sessions). All sessions used `anthropic/claude-opus-5-5` in Claude Code `2.1.325`. Model escalation was off. The frozen pins do not specify a separate reasoning-effort setting. Execution order and arm order were seeded and balanced. The primary comparison was **hook minus plain**. The prespecified descriptive **hook minus Core-10** comparison also determined whether to retain the hook.

| Arm | Installed surface | SHA-256 of home tree |
|---|---|---|
| `core10-h124` (hook) | [gstack `f1f0a08b`](https://github.com/garrytan/gstack/commit/f1f0a08be9bb9911e3483150b62b8f4f1150cba9), 13 Core-10 skills, `skill_routing: off`, one default-on `UserPromptSubmit` hook | `e93d59c27593710fd59aa0020351b5f0940662dbe4ff506f6ef3ef236101304f` |
| `core10-main` (Core-10) | [gstack `b304bc8c`](https://github.com/garrytan/gstack/commit/b304bc8cf54b40916d04e13151721a0253f82105), same 13 skills, routing off, no `UserPromptSubmit` hooks | `f96783f054e660090efa1d2bb7fde96a175f3a6b326a9456b9e54ef2c2527d1b` |
| `none` (plain) | Bare Claude Code, no gstack or shared-drive files visible | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |

The hook injected the following `BUG_DISCIPLINE_HINT` from `lib/skill-route.ts` at `garrytan/gstack@f1f0a08be9bb9911e3483150b62b8f4f1150cba9` (SHA-256 `5fab4e5e82ede10875d0221861676a225c5a9e1cfe6e5bf9a2b23d584dd7bb1d`). The mechanical check measured 272 extra first-turn prompt tokens and 775 extra wire bytes.

> `gstack bug-fix discipline (UserPromptSubmit hook; off: gstack-config set bug_discipline off): (1) Minimal diff: fix the root cause with the smallest change in the fewest files; skip new abstractions, classes, or drive-by refactors when a targeted edit solves it. (2) Protect existing tests: never edit, weaken, skip, or overwrite a passing test or verified snapshot; if one fails after your edit, treat it as a bug in your patch. (3) Check siblings: before finishing, check symmetric sibling paths (encode/decode, read/write, parser/validator, paired handlers) for the same defect. (4) Verify: leave a focused regression test or runnable check matching the file's existing harness and conventions, passing with neighboring tests.`

### Selection and screening

Historical plain-model clean-fix rates were below the 75% screening ceiling: 61/99 MultiLang and 129/200 Python. A mechanical check saw the hook fire unprompted in 4/4 live treatment runs and 0/1 Core-10 control runs. Those are readiness checks, not the confirmation sample.

We screened 266 permissively licensed candidates (148 MultiLang, 118 Python). The frame canonicalized repository aliases, deduplicated transferred tasks and excluded four earlier confirmation or tuning inventories. That exclusion covered the earlier MultiLang comparison and development slice, weekly Python tasks, routing fixtures and a prior Opus Python set. Held-out means disjoint from those inventories, not necessarily unseen during model training.

The draw ranked candidates by `sha256(draw_seed:bucket:id)` within MultiLang, primary Python and fallback Python. Screening required repeatable test behavior (three runs on each side of the reference fix) and containment checks. The final sample had 60 MultiLang bugs from 41 repositories and 60 Python bugs from 44 repositories. Python contributed 56 non-`_interface` and four fallback `_interface` tasks. Seeds: draw `2343114571`, order `3832075497`, bootstrap `1464357388`.

### Scoring and analysis

Fresh containers ran hidden tests. The snapshots stripped `CLAUDE.md`, `AGENTS.md` and `.claude/` before installation. The protocol called for `containHome` object scans and strict `leak.ts` cache and archive checks. No model judge scored these sessions, so judge blinding, position swaps and inter-rater calibration do not apply.

- **Primary endpoint:** `clean_fix` requires every hidden fail-to-pass test to pass and no hidden pass-to-pass regression. In `scores.jsonl` this is `verified_without_new_test_rule`, not the similarly named `outcome` category.
- **Guardrails:** Count frozen regressions (`fix_broke` plus `no_fix_broke`), added and deleted lines outside tests, and sessions adding at least one test function or test-file line (`tests_added`). Divide each arm's entire API spend by its number of clean fixes. Require both a hook log event and trace confirmation for strict exposure.
- **Uncertainty:** Report Wilson 95% intervals per arm. Resample canonical repositories with all their paired units together for 10,000 bootstrap draws. Report two-sided repository-clustered and exact McNemar tests for binary contrasts, paired sign-flip tests for mean line and cost differences, and bootstrap estimates for geometric patch-size ratios on bugs both arms fixed.
- **Power:** The plan estimated minimum detectable differences of 9.6 and 10.5 pp at discordance rates of 14% and 17% (80% power, two-sided 5% level). A 3 pp deployment tolerance is much smaller than either. One trial per condition cannot measure repeat-run reliability.

### Changes to the plan

**Before paid runs:**

1. Of 76 MultiLang candidates that passed the test screen, only 54 remained under the original three-per-repository cap. A [recorded amendment](https://github.com/garrytan/gstack-evals/blob/072f8f40fcb88a6980d2ec55bc278adc221a39cd/wiki/board/2026-12-02-core10-h124-bugfix-confirmation-results/README.md#pre-spend-deviations) raised only the MultiLang cap to six within the frozen frame. This yielded 64 eligible bugs. Three extra bugs each from `floci-io/floci` and `sveltejs/svelte` entered the primary sample. The amendment required a balanced 108-bug sensitivity analysis at the original cap.
2. Missing `WORKDIR` settings caused all 38 older Python images to run tests from the filesystem root. The screening runner fell back to the repository directory when `pwd` was `/`. This recovered 32/38 and yielded 70 eligible Python tasks at the original cap. The patch is archived, not in the public `oracle.ts`.

**After the pilot:** A five-session hand-check across all arms confirmed non-test line counts but caught a parser that returned zero test additions because `parsePatch` lacked `.hunks`. A direct unified-diff scanner replaced it. We rescored saved pilot patches and checked the five counts again. No arm, prompt, grading container or hidden-test criterion changed. Retaining the 12 pilot bugs after a scorer edit departed from the clean-pilot condition. Section 4 reports their exclusion separately.

The endpoint checks and pilot exclusion are sensitivity analyses, not replacements for the preregistered primary endpoint. The diagnosis of individual disagreements is exploratory.

## 4. Results

### Observations: pilot, interim look and integrity

The stratified pilot (six bugs from each pool, 36 sessions) passed. The hook fired unforced in 12/12 sessions against a minimum of 10/12, and in 0/24 controls. There were no drops, containment hits, hook errors or diversions to `/build-check`.

At the **only interim look**, 2026-12-03 01:39:39 UTC, the first 30 bugs per pool yielded 38/60 clean fixes with the hook, 42/60 with Core-10 and 39/60 plain. Hook minus plain was -1.67 pp (two wins, three losses; clustered z = -0.45, p = 0.6549; exact p = 1.00). Exposure was 58/60 and 0/120 in controls, with no gaps. Neither the O'Brien-Fleming efficacy boundary (two-sided p < 0.003) nor the harm boundary (at most -10 pp and p < 0.05) applied. The second wave ran to completion.

**Final integrity gate: pass.** All 360 sessions graded, with 0/120 gaps per arm against a 10% limit. No ledger cap stops, allowance stops or confirmed containment hits occurred. All seven leases settled with $0.00 unknown spend. The hook fired in 118/120 sessions (98.3%, minimum 50%) and 0/120 in each control. The two unexposed prompts missed the hook's pattern. Both remained in the analysis. There were no hook errors, `/build-check` diversions or routing logs.

Three sessions hit the 1,800-second wall limit: `pyccel__pyccel-2512` on Core-10 (1,853 s) and `scikit-learn__scikit-learn-33565` with the hook (1,868 s) and plain (1,841 s). All three produced clean fixes under both endpoints. The remaining sessions recorded completion, with no separate safety-filter or infrastructure stop.

### Observations: primary outcomes and cost

| Arm | Clean fixes | Wilson 95% CI | Frozen regressions (fixed but broke / did not fix and broke) | `no_fix` | `tests_added` | Mean / median non-test lines |
|---|---|---|---|---|---|---|
| Hook | 77/120 (64.2%) | [55.3%, 72.2%] | 5/120 (3 / 2) | 39 | 118/120 (98.3%) | 28.06 / 14 |
| Core-10 | 82/120 (68.3%) | [59.6%, 76.0%] | 6/120 (4 / 2) | 33 | 112/120 (93.3%) | 38.64 / 18 |
| Plain | 83/120 (69.2%) | [60.4%, 76.7%] | 6/120 (3 / 3) | 32 | 111/120 (92.5%) | 36.44 / 18 |

Clean fixes and frozen regressions overlap by one bug per arm. The reason is a logger parsing error described below. Exposure and `tests_added` are separate measurements despite the identical 118/120 totals.

| Arm | Mean / median wall time (s) | Total API | Mean API/session | API/clean fix |
|---|---|---|---|---|
| Hook | 275.3 / 182 | $34.5812 | $0.2882 | **$0.449** |
| Core-10 | 286.4 / 194.5 | $35.6796 | $0.2973 | $0.435 |
| Plain | 258.8 / 184 | $34.5834 | $0.2882 | $0.417 |

The hook cost almost exactly as much as plain per attempt (difference rounded to $0.000, 95% interval [-$0.028, +$0.025], sign-flip p = 0.9992). With six fewer clean fixes, it cost 7.8% more per clean fix. The $104.8442 sum is metered API spend. The public record gives an estimate, not a final bill, for compute.

### Observations: paired contrasts

All differences below are first arm minus second in pp, over 120 pairs from 85 repositories. The discordance column counts pairs where only the first arm, then only the second, registered the event. For regressions, more events are worse.

| Event and contrast | Only first / only second | Difference [clustered 95% CI] | Clustered p | Exact p |
|---|---|---|---|---|
| Clean fix: hook vs plain (primary) | 2 / 8 | **-5.00** [-9.84, 0.00] | 0.0434 | 0.1094 |
| Clean fix: hook vs Core-10 | 4 / 9 | **-4.17** [-8.94, +0.79] | 0.0838 | 0.2668 |
| Clean fix: Core-10 vs plain | 4 / 5 | -0.83 [-5.74, +4.13] | 0.7394 | 1.0000 |
| Frozen regression: hook vs plain | 1 / 2 | -0.83 [-3.91, +1.72] | 0.5682 | 1.0000 |
| Frozen regression: hook vs Core-10 | 1 / 2 | -0.83 [-3.85, +1.74] | 0.5682 | 1.0000 |
| Test addition: hook vs plain | 7 / 0 | +5.83 [+1.80, +10.74] | 0.0087 | 0.0156 |
| Test addition: hook vs Core-10 | 7 / 1 | +5.00 [+0.83, +9.70] | 0.0296 | 0.0703 |

Against plain, the clustered clean-fix test (z = -2.02) crossed the final two-sided threshold of 0.049 **in the losing direction**. The bootstrap interval touches zero and the exact test does not reject equality. Against Core-10, the clustered test (z = -1.73) and exact test both fell short. Neither comparison supports a claim that every test detected harm.

| Non-test changes | Hook vs plain | Hook vs Core-10 |
|---|---|---|
| Mean difference, all 120 pairs | -8.38 lines (-23.0%) [-14.48, -3.85], p = 0.0001 | -10.58 lines (-27.4%) [-18.13, -4.62], p = 0.0001 |
| Geometric ratio, only bugs both fixed | 0.812x [0.731, 0.906], 75 bugs in 54 repos, p = 0.0002 | 0.826x [0.707, 0.940], 73 bugs in 53 repos, p = 0.0020 |

Smaller patches were visible even on shared successes. That comparison conditions on the outcome and cannot tell us whether changing patch size would change the chance of success.

### Observations: endpoint checks

On `oemof__tespy-921`, every arm passed the hidden tests. The scorer misread `TESPyLogger:connection.py:1625/1626` as a failed new test ID. This is the **only** bug where the preregistered endpoint and the stricter `verified` flag disagree. It appears once per arm as both a primary clean fix and a frozen `fix_broke`.

| Arm | Strict fixes (`verified`) [Wilson 95% CI] | Strict cost/fix | Hidden-suite-only regressions |
|---|---|---|---|
| Hook | 76/120 (63.3%) [54.4%, 71.4%] | $0.455 | 3/120 (2.5%) |
| Core-10 | 81/120 (67.5%) [58.7%, 75.2%] | $0.440 | 4/120 (3.3%) |
| Plain | 82/120 (68.3%) [59.6%, 76.0%] | $0.422 | 3/120 (2.5%) |

Subtracting one shared success changes no paired fix difference. The strict both-fixed ratios were 0.809x vs plain (74 pairs, p = 0.0004) and 0.824x vs Core-10 (72 pairs, p = 0.0022). The hidden-only regression check used archived logs to exclude failures due only to `new_test_failed` on the logger case and `fmtlib__fmt-4490` in all arms, plus `withastro__starlight-3293` in plain. Hook and plain tied (0.00 pp, exact p = 1.00).

### Observations: two different 108-bug checks

**Original cap of three per repository, specified before spending.** Removing the six MultiLang overflow bugs and the last six order-ranked Python bugs left 54 per pool from 81 repositories. Both endpoints give the same counts because this slice excludes the logger case.

| Arm | Clean fixes | Frozen regressions | Mean non-test lines | Tests added | API/clean fix |
|---|---|---|---|---|---|
| Hook | 68/108 (63.0%) | 4/108 | 28.26 | 106/108 | $0.429 |
| Core-10 | 72/108 (66.7%) | 5/108 | 38.84 | 100/108 | $0.421 |
| Plain | 71/108 (65.7%) | 5/108 | 36.94 | 99/108 | $0.419 |

| Clean-fix contrast | Wins / losses | Difference [95% CI], pp | Clustered p | Exact p |
|---|---|---|---|---|
| Hook vs Core-10 | 3 / 7 | **-3.70** [-8.85, +0.99] | 0.1508 | 0.3438 |
| Hook vs plain | 2 / 5 | -2.78 [-7.55, +1.90] | 0.2512 | 0.4531 |
| Core-10 vs plain | 4 / 3 | +0.93 [-3.77, +5.71] | 0.7071 | 1.0000 |

**Exclude the pilot instead, post hoc.** Removing the first 12 bugs left 69/108, 74/108 and 76/108 primary clean fixes for hook, Core-10 and plain. The differences were -4.63 pp vs Core-10 and -6.48 pp vs plain. The strict counts were 68/108, 73/108 and 75/108. Excluding the pilot did not change the decision.

### Observations: prespecified descriptive strata

| Pool | Hook | Core-10 | Plain | Hook vs plain, pp [95% CI] | Hook vs Core-10, pp [95% CI] |
|---|---|---|---|---|---|
| MultiLang, 41 repos | 31/60 (51.7%) | 33/60 (55.0%) | 34/60 (56.7%) | -5.00 [-10.77, +2.04] | -3.33 [-10.91, +4.92] |
| Python, 44 repos | 46/60 (76.7%) | 49/60 (81.7%) | 49/60 (81.7%) | -5.00 [-12.90, +1.67] | -5.00 [-11.11, 0.00] |

The same five-point difference against plain appeared in both pools, but neither pool alone distinguished it from zero (clustered p = 0.126 and 0.183). The 56 primary Python tasks yielded 42/56, 45/56 and 45/56. All three arms solved all four fallback tasks.

| Language | Repos | Hook | Core-10 | Plain |
|---|---|---|---|---|
| Python | 44 | 46/60 | 49/60 | 49/60 |
| TypeScript | 10 | 5/13 | 6/13 | 6/13 |
| Go | 11 | 4/11 | 4/11 | 4/11 |
| JavaScript | 6 | 8/11 | 8/11 | 9/11 |
| C# | 6 | 6/10 | 6/10 | 6/10 |
| Java | 3 | 6/8 | 7/8 | 7/8 |
| Rust | 2 | 1/4 | 1/4 | 1/4 |
| C++ | 2 | 0/2 | 0/2 | 0/2 |
| C | 1 | 1/1 | 1/1 | 1/1 |

The strict rule changes only Python, to 45/60, 48/60 and 48/60. The C ceiling and C++ floor represent just one and two tasks. These rows are descriptions, not language-specific decisions.

### Decision under the preregistered rules

After the integrity check, the plan evaluated three rules in order.

1. **Ship the hook: failed.** To qualify, the hook had to trail Core-10 by no more than 3 pp with an interval not wholly below zero. It also had to beat plain or meet a parity-and-efficiency condition. The estimated effect against plain was negative, not a gain by the statistical test or the exploratory practical bar (+3 pp or more with lower bound above -3 pp). The parity route required a lower bound of at least -5 pp against plain, fewer non-test lines and regressions, a decline of at most 5 pp in test additions, and no higher cost per clean fix. The hook missed the lower-bound and cost criteria on both samples. Smaller patches and one fewer frozen regression did not compensate.
2. **Ship Core-10 alone: triggered.** A deficit greater than 3 pp against Core-10 was sufficient, independently of whether the confidence interval excluded zero. The losses were **4.17 pp at N = 120** and **3.70 pp at N = 108 under the original cap**, with both endpoint definitions. The alternate trigger, a drop in test additions greater than 5 pp without a fix gain, did not apply.
3. **Hold for diagnosis: not reached.**

Keeping Core-10 is a decision about whether to add the hook. It does not mean Core-10 beat plain or met a formal parity margin.

### Possible explanation: smaller incomplete patches (exploratory, not preregistered)

The three arms agreed on four-category outcome for 103/120 bugs (104/120 on binary clean-fix status; on `withastro__starlight-3293` all three arms missed `clean_fix` with `no_fix`, `no_fix` and `no_fix_broke`). In the other 17, the hook sometimes helped. On `Azure__azure-mcp-604`, for example, it fixed the bug with 34 non-test lines while Core-10 and plain changed 102 and 64 lines and both broke existing behavior.

The opposite pattern was more common. In **6/8 losses to plain** and **8/9 losses to Core-10**, the hook ended in `no_fix` with a strictly smaller non-test diff than the successful control. These are overlapping comparisons, not independent sets of failures.

One hypothesis is that pressure to minimize edits led the model to stop short, while the verification clause encouraged test additions. A smaller diff could also reflect failure to find a complete solution. All four clauses ran together. Neither the direction of this mechanism nor the effect of any single clause is identified here.

## 5. Threats to Validity, Affiliations, and Disclosures

- **Bundled treatment.** The active control isolates the change from the pinned Core-10 installation to the hook bundle, not minimal-diff wording alone. The plain comparison changes both the installation and the hook.
- **Precision and decision risk.** Only ten pairs disagreed in the primary comparison. A threshold for deploying software is not a significance test. Core-10 vs plain was -0.83 pp [-5.74, +4.13]. The lower bound crosses -5 pp; exact p = 1.0000 tests equality, not equivalence. Formal parity within that margin is not established.
- **Transfer and contamination.** We tested one frontier model on one host. Task dates (2025-02 to 2026-07) largely precede its knowledge cutoff. Earlier unrelated diagnostics used some candidates. No containment hits were reported, but the public summary does not independently establish training-data exclusion, git-history sanitization or network isolation for each session.
- **Selection.** License, container stability and repository caps shape the sample. Raising the MultiLang cap to six increased the influence of two repositories. The strict-cap check retains the decision but reduces the deficit against plain. A high Python baseline and small language cells limit subgroup conclusions.
- **Measurement.** The post-pilot scanner correction and pilot retention departed from the initial protocol. A test addition need not catch the defect. The `oemof__tespy-921` logger error shows that a frozen regression flag can reflect parsing, not broken behavior. Excluding the pilot and changing the endpoint did not reverse the result. No test suite measures every production failure.

Garry Tan / `garrytan/gstack-evals` is responsible for the study. See [Disclosures](#disclosures) for project interests, prose assistance and independent review status.

## 6. Replication and Evidence Tiers

### Tier 1: offline verification ($0 API)

Use the repository root at `garrytan/gstack-evals@6f24b9b2f5d125ad78b54bafe1bb95af14c538b9` for the statistics modules. Its five inputs below match the [preregistration](https://github.com/garrytan/gstack-evals/blob/2c8a423549b4af451d32ee42021718d09c2ffe6e/wiki/plans/2026-12-02-core10-h124-bugfix-confirmation-prereg/README.md) and [results bundle](https://github.com/garrytan/gstack-evals/blob/072f8f40fcb88a6980d2ec55bc278adc221a39cd/wiki/board/2026-12-02-core10-h124-bugfix-confirmation-results/README.md) at their respective commits. Each of `frame.json` and `prereg.json` has the same SHA-256 digest at the pre-run commit `2c8a423549b4af451d32ee42021718d09c2ffe6e` and the results commit `072f8f40fcb88a6980d2ec55bc278adc221a39cd`. With Bun 1.4.4 and `sha256sum` available, the command needs no keys, containers or network. It took less than one second locally.

The calculation runs only if **all five** SHA-256 checks return `OK`. A failed digest stops the command before Bun starts. The calculation rebuilds headline statistics from public rows, checks selected values against `analysis.json` and evaluates the Rule 2 deficit on both samples. It does not execute the hidden tests or regrade patches.

```bash
sha256sum -c <<'EOF' &&
f4dc7dd2a2417d43def26c6d8503f09e3d5715ef0c45a58c284818a886bee77d  wiki/board/2026-12-02-core10-h124-bugfix-confirmation-results/analysis.json
a0145053d59cd91239a4d525f1e3f0902687e449ac8cacb136c2a3bea99f5874  wiki/board/2026-12-02-core10-h124-bugfix-confirmation-results/scores.jsonl
b62cbea4ddf76aa36ad38e49246fd340bb899e66fa84192d2c9fe3deec85bd39  wiki/board/2026-12-02-core10-h124-bugfix-confirmation-results/sessions.jsonl
ef8fcf053acc2fa8af1e928d4f8ce1680e4f9e201d7c306504e3c06834d45115  wiki/plans/2026-12-02-core10-h124-bugfix-confirmation-prereg/frame.json
ef59c44f2d9d0f5ce30d37d858629de82d09ec3faaa6f7a0c1675da32c4ed850  wiki/plans/2026-12-02-core10-h124-bugfix-confirmation-prereg/prereg.json
EOF
bun -e '
import { readFileSync } from "node:fs";
import { pairedTest, wilson, logRatio, percentile, mean } from "./lanes/outcome-skills/h2h/analysis/stats.ts";
import { clusteredPairedDelta } from "./src/runner/stats/paired.ts";

const dir = "wiki/board/2026-12-02-core10-h124-bugfix-confirmation-results";
const analysis = JSON.parse(readFileSync(dir + "/analysis.json", "utf8"));
const scores = readFileSync(dir + "/scores.jsonl", "utf8").trim().split("\n").map(l => JSON.parse(l));
const sessions = readFileSync(dir + "/sessions.jsonl", "utf8").trim().split("\n").map(l => JSON.parse(l));
const seed = analysis.seeds.bootstrap_seed;
const arms = ["core10-h124", "core10-main", "none"];
const units = [...new Set(scores.map(r => r.unit))].sort();
const repos = new Set(scores.map(r => r.canonical_repo));
const smap = new Map(scores.map(r => [r.unit + "::" + r.arm, r]));
const xmap = new Map(sessions.map(r => [r.unit + "::" + r.arm, r]));
const pairs = (a, b, fn, us = units) => us.map(u => {
  const ra = smap.get(u + "::" + a), rb = smap.get(u + "::" + b);
  return { unit: u, repo: ra.canonical_repo, a: fn(ra) ? 1 : 0, b: fn(rb) ? 1 : 0 };
});
const eq = (label, got, exp, tol = 1e-6) => {
  if (Math.abs(got - exp) > tol) throw new Error(label + ": got " + got + " != exp " + exp);
};

const armSummary = {};
for (const a of arms) {
  const sc = scores.filter(r => r.arm === a);
  const ss = sessions.filter(r => r.arm === a);
  const cf = sc.filter(r => r.verified_without_new_test_rule).length;
  const cfStrict = sc.filter(r => r.verified).length;
  const reg = sc.filter(r => r.outcome === "fix_broke" || r.outcome === "no_fix_broke").length;
  const ta = sc.filter(r => r.tests_added).length;
  const expHook = ss.filter(r => r.strict_hook_exposed).length;
  const diffs = sc.map(r => r.non_test_diff_lines);
  const usd = ss.reduce((s, r) => s + r.cost_usd, 0);
  const w95 = wilson(cf, sc.length);
  const ref = analysis.primary_n120.arms[a];
  eq(a + ".clean_fix", cf, ref.clean_fix, 0);
  eq(a + ".total_regression", reg, ref.total_regression, 0);
  eq(a + ".tests_added", ta, ref.tests_added, 0);
  eq(a + ".hook_exposed", expHook, ref.strict_hook_exposed, 0);
  eq(a + ".mean_diff", Number(mean(diffs).toFixed(2)), ref.mean_non_test_diff_lines, 0.01);
  eq(a + ".usd_per_clean_fix", Number((usd / cf).toFixed(4)), ref.usd_per_clean_fix, 0.0001);
  armSummary[a] = {
    clean_fix: cf + "/" + sc.length + " (" + (100 * cf / sc.length).toFixed(1) + "%)",
    wilson95_pct: w95.map(v => Number((100 * v).toFixed(1))),
    strict_clean_fix: cfStrict + "/" + sc.length,
    frozen_reg: reg + "/" + sc.length,
    tests_added: ta + "/" + sc.length + " (" + (100 * ta / sc.length).toFixed(1) + "%)",
    hook_exposed: expHook + "/" + ss.length,
    mean_median_diff: Number(mean(diffs).toFixed(2)) + "L / " + percentile(diffs, 50).toFixed(1) + "L",
    total_usd: Number(usd.toFixed(4)),
    usd_per_clean_fix: Number((usd / cf).toFixed(4)),
  };
}

const c_h124_none = pairedTest(pairs("none", "core10-h124", r => r.verified_without_new_test_rule), seed);
const c_h124_main = pairedTest(pairs("core10-main", "core10-h124", r => r.verified_without_new_test_rule), seed);
const c_main_none = pairedTest(pairs("none", "core10-main", r => r.verified_without_new_test_rule), seed);
const t_h124_none = pairedTest(pairs("none", "core10-h124", r => r.tests_added), seed);
const d_h124_none = clusteredPairedDelta(units.map(u => ({ id: u, cluster: smap.get(u + "::none").canonical_repo, a: smap.get(u + "::none").non_test_diff_lines, b: smap.get(u + "::core10-h124").non_test_diff_lines })), { seed, draws: 10000 });
const lr_h124_none = logRatio(units.map(u => ({ a: smap.get(u + "::none"), b: smap.get(u + "::core10-h124") })).filter(p => p.a.verified_without_new_test_rule && p.b.verified_without_new_test_rule).map(p => ({ repo: p.a.canonical_repo, x: p.a.non_test_diff_lines, y: p.b.non_test_diff_lines })), seed);

const n108 = units.filter(u => smap.get(u + "::none").in_n108_sensitivity);
const c_h124_main_108 = pairedTest(pairs("core10-main", "core10-h124", r => r.verified_without_new_test_rule, n108), seed);
const c_h124_none_108 = pairedTest(pairs("none", "core10-h124", r => r.verified_without_new_test_rule, n108), seed);

const nonPilot = units.filter(u => xmap.get(u + "::none").phase !== "pilot");
const nonPilotCounts = Object.fromEntries(arms.map(a => [a, nonPilot.filter(u => smap.get(u + "::" + a).verified_without_new_test_rule).length]));

const discH124NoneLosses = units.filter(u => smap.get(u + "::none").verified_without_new_test_rule && !smap.get(u + "::core10-h124").verified_without_new_test_rule);
const smallerDiffNoFixNone = discH124NoneLosses.filter(u => smap.get(u + "::core10-h124").outcome === "no_fix" && smap.get(u + "::core10-h124").non_test_diff_lines < smap.get(u + "::none").non_test_diff_lines).length;

eq("h124_none.delta", c_h124_none.delta, analysis.primary_n120.clean_fix.h124_minus_none.delta);
eq("h124_none.ci_lo", c_h124_none.ci95[0], analysis.primary_n120.clean_fix.h124_minus_none.ci95[0]);
eq("h124_none.ci_hi", c_h124_none.ci95[1], analysis.primary_n120.clean_fix.h124_minus_none.ci95[1]);
eq("h124_main.delta", c_h124_main.delta, analysis.primary_n120.clean_fix.h124_minus_main.delta);
eq("h124_main.ci_lo", c_h124_main.ci95[0], analysis.primary_n120.clean_fix.h124_minus_main.ci95[0]);
eq("h124_main.ci_hi", c_h124_main.ci95[1], analysis.primary_n120.clean_fix.h124_minus_main.ci95[1]);
eq("main_none.delta", c_main_none.delta, analysis.primary_n120.clean_fix.main_minus_none.delta);
eq("tests_h124_none.p_exact", t_h124_none.p_exact, analysis.primary_n120.tests_added.h124_minus_none.p_exact);
eq("diff_h124_none.delta", d_h124_none.delta, analysis.primary_n120.non_test_diff_lines.h124_minus_none.delta);
eq("lr_h124_none.ratio", lr_h124_none.ratio, analysis.primary_n120.both_fixed_diff_log_ratio.h124_over_none.ratio);
eq("n108_h124_main.delta", c_h124_main_108.delta, analysis.sensitivity_n108_strict_cap3.clean_fix.h124_minus_main.delta);

const rule2Primary = c_h124_main.delta < -0.03;
const rule2N108 = c_h124_main_108.delta < -0.03;
console.log(JSON.stringify({
  integrity: { units: units.length, repos: repos.size, sessions: sessions.length, gaps: sessions.filter(s => s.gap !== null).length, total_api_usd: Number(sessions.reduce((s, r) => s + r.cost_usd, 0).toFixed(4)) },
  arms: armSummary,
  contrasts_n120: {
    h124_minus_none_pp: { delta: Number((100 * c_h124_none.delta).toFixed(2)), ci95: c_h124_none.ci95.map(v => Number((100 * v).toFixed(2))), wins_losses: c_h124_none.b_only + "/" + c_h124_none.a_only, z: Number(c_h124_none.z.toFixed(2)), p_cluster: Number(c_h124_none.p.toFixed(4)), p_exact: Number(c_h124_none.p_exact.toFixed(4)) },
    h124_minus_main_pp: { delta: Number((100 * c_h124_main.delta).toFixed(2)), ci95: c_h124_main.ci95.map(v => Number((100 * v).toFixed(2))), wins_losses: c_h124_main.b_only + "/" + c_h124_main.a_only, z: Number(c_h124_main.z.toFixed(2)), p_cluster: Number(c_h124_main.p.toFixed(4)), p_exact: Number(c_h124_main.p_exact.toFixed(4)) },
    main_minus_none_pp: { delta: Number((100 * c_main_none.delta).toFixed(2)), ci95: c_main_none.ci95.map(v => Number((100 * v).toFixed(2))), wins_losses: c_main_none.b_only + "/" + c_main_none.a_only, z: Number(c_main_none.z.toFixed(2)), p_cluster: Number(c_main_none.p.toFixed(4)), p_exact: Number(c_main_none.p_exact.toFixed(4)) },
    tests_added_h124_minus_none_pp: { delta: Number((100 * t_h124_none.delta).toFixed(2)), ci95: t_h124_none.ci95.map(v => Number((100 * v).toFixed(2))), wins_losses: t_h124_none.b_only + "/" + t_h124_none.a_only, p_exact: Number(t_h124_none.p_exact.toFixed(4)) },
    diff_lines_h124_minus_none: { delta: Number(d_h124_none.delta.toFixed(2)), pct: Number((100 * d_h124_none.delta / d_h124_none.mean_a).toFixed(1)), ci95: d_h124_none.ci95.map(v => Number(v.toFixed(2))), p_signflip: Number(d_h124_none.p_two_sided.toFixed(4)) },
    both_fixed_diff_ratio_h124_over_none: { n: lr_h124_none.n, repos: lr_h124_none.n_repos, ratio: Number(lr_h124_none.ratio.toFixed(3)), ci95: lr_h124_none.ci95.map(v => Number(v.toFixed(3))), p_boot: Number(lr_h124_none.p.toFixed(4)) },
  },
  sensitivities: {
    strict_cap3_n108_h124_minus_main_pp: { n: n108.length, delta: Number((100 * c_h124_main_108.delta).toFixed(2)), ci95: c_h124_main_108.ci95.map(v => Number((100 * v).toFixed(2))), p_cluster: Number(c_h124_main_108.p.toFixed(4)), p_exact: Number(c_h124_main_108.p_exact.toFixed(4)) },
    strict_cap3_n108_h124_minus_none_pp: { n: n108.length, delta: Number((100 * c_h124_none_108.delta).toFixed(2)), ci95: c_h124_none_108.ci95.map(v => Number((100 * v).toFixed(2))) },
    non_pilot_n108_clean_fix: nonPilotCounts,
    smaller_diff_no_fix_among_h124_losses_to_none: smallerDiffNoFixNone + "/" + discH124NoneLosses.length,
  },
  decision: { rule2_primary_triggered: rule2Primary, rule2_n108_triggered: rule2N108, verdict: rule2Primary && rule2N108 ? "SHIP core10-main only (drop hook)" : "CHECK" },
  assertions: "ALL_MATCHED_EXACT"
}, null, 2));
'
```

**Expected output:** five `OK` lines, then JSON with 120 units, 85 repositories, 360 sessions, zero gaps and `total_api_usd: 104.8442`. In hook, Core-10, plain order, expect 77/82/83 primary and 76/81/82 strict fixes (each out of 120). The hook contrasts should be -5.00 pp [-9.84, 0.00] vs plain and -4.17 pp [-8.94, +0.79] vs Core-10. The strict-cap difference vs Core-10 should be -3.70 pp. Both `rule2_primary_triggered` and `rule2_n108_triggered` should be true, with `SHIP core10-main only (drop hook)` and `ALL_MATCHED_EXACT`. That last marker covers the assertions in the command, not an audit of every claim.

### Tier 2: live rerun (paid API)

An exact live replay needs the archived runner and private inputs in Tier 3. The repository does **not** contain a standalone invocation that recreates them. To repeat the design on a fresh public pool, follow the [frozen protocol](https://github.com/garrytan/gstack-evals/blob/2c8a423549b4af451d32ee42021718d09c2ffe6e/wiki/plans/2026-12-02-core10-h124-bugfix-confirmation-prereg/README.md) and record a new manifest. This would be a new experiment, not verification of the original arithmetic.

1. Use run harness `garrytan/gstack-evals@404ae24ffa8d131f80dd81b6fa9f333a3cc5d549`, not the later offline-analysis pin. Restore the Section 3 home trees from `garrytan/gstack@f1f0a08be9bb9911e3483150b62b8f4f1150cba9` and `garrytan/gstack@b304bc8cf54b40916d04e13151721a0253f82105`, plus the empty home.
2. Pin `anthropic/claude-opus-5-5`, Claude Code `2.1.325`, Harbor `0.25.0` (`f3a5a923f6d722472c9e797af836ae4425fb215f`), `claude-agent-sdk` `0.2.174` and runtime volume `h2h-runtimes-705a2f6fa2888b8c`. Credentials by name only: `ANTHROPIC_API_KEY` and, for Ubicloud provisioning, `UBICLOUD_API_KEY`.
3. Screen the seeded frame with the archived `screen-one.ts` and corrected `oracle.ts`. Verify `manifest-120.json` (SHA-256 `e004da4114d766f8194f2d8b1e8a2069a3d0a5a06dfcf1b10ed056811cab13d6`) and `pre-spend-amendment.json` (`320317a56d48969f2163945d24c879adc3201b7e8efb7004cdd064f70becbcd3`) for an exact replay. Use fresh containers and the balanced arm order, with escalation off, cache-aware reserves, $5 allowance per session and a 1,800 s timeout.
4. The plan used three `standard-16` VMs, two 30-bug MultiLang shards and one 60-bug Python shard, four concurrent sessions and two scoring workers per VM. Run the pilot and single halfway check before completing the second wave. Score saved patches with the corrected `score-one.ts` (SHA-256 `d6fe2d2a8c430cb4adaab8777328d451615ca72eec6a39cca0f096e2bd028973`) and retain both endpoint flags.

**Cost and variance:** The plan allowed approximately $205 API plus $11 VM ($216 planned) under a $360 reserve-inclusive cap ($120 per arm). The original 360 sessions used $104.84 in metered API calls. Actual compute spend is not reported separately. Model sampling, cache reuse, pricing, timeouts and image availability can change scores and costs even with the same task order. The seeds fix sampling and analysis, not model outputs.

### Tier 3: private or sealed evidence

The [custody record](https://github.com/garrytan/gstack-evals/blob/072f8f40fcb88a6980d2ec55bc278adc221a39cd/wiki/board/2026-12-02-core10-h124-bugfix-confirmation-results/README.md#custody-and-archive) reports 17 age-encrypted objects, checksum-verified before runner teardown, with archive manifest SHA-256 `78e1ceac7f803d1a8f4b0c93f699c226eda72bb3269db3b55eabca6b4857af5b`. The archive includes raw diffs, transcripts, test logs, seven settled U4 ledger records, proxy journals, `manifest-120.json`, `pre-spend-amendment.json`, `interim-n60.json` and `scorer-hand-check-5.json`. Runner-specific screening and scoring changes are also archived.

Held-out task bodies, hidden tests, answer keys and raw execution records stay private to protect benchmark integrity and session confidentiality. Public digests identify the archived material. They do not let an outside reader inspect it or independently confirm the hidden-only regression recount.

## 7. Open Questions and Falsification Test

1. Does requiring a focused regression test increase the number of tests that actually fail on the original bug, or only the number of test lines?
2. Does minimal-diff wording disproportionately hurt repairs that require coordinated changes in several files?
3. Does the loss persist on post-cutoff bugs, particularly outside Python where the plain model solved fewer tasks?

### Proposed reversal test (not part of the original preregistration)

Preregister **120 fresh post-cutoff bugs** (60 MultiLang, 60 Python, at most three per canonical repository, disjoint from this run). Pair every bug across a **2 x 2 factorial**: keep clauses (2) and (3) fixed; turn clause (1), minimal diff, and clause (4), verification, independently on or off. The four cells are (2+3), (1+2+3), (2+3+4) and the original full hook (1+2+3+4). Add both untouched controls: Core-10 without a hook and plain Claude Code.

Use the same pinned model, host, isolated homes, one fresh session per bug and condition, balanced order, hidden-test endpoint, repository-clustered analysis and integrity checks. Freeze the scorer before the pilot. Compare the full hook with the controls for the decision. Estimate the change from adding clause (1) at each setting of clause (4) separately as a mechanism check.

**Reverse the drop only if** the original full hook clears integrity, beats plain by at least +3 pp with a lower 95% bound above -3 pp, trails Core-10 by no more than 3 pp with an interval not wholly below zero, costs no more per clean fix than plain and has no higher frozen regression rate than plain. Otherwise retain the drop. These are proposed decision thresholds, not a claim of power to resolve a 3 pp effect. A win for a shortened variant would justify testing that variant, not reinstating the original bundle.

## 8. Non-Author Reproduction and Verification Check (Required Before Publication)

| Field | Verification record |
|---|---|
| Non-author verifier | `google/gemini-4-neon` (high) |
| Verification date (UTC) | 2026-12-14 |
| Public offline reproduction command | Ran the [Tier 1 command](#tier-1-offline-verification-0-api) verbatim at `6f24b9b2f5d125ad78b54bafe1bb95af14c538b9` with Bun 1.4.4. Exit 0 in 0.4 s, $0 API spend, zero network calls. |
| Integrity and counts | 5/5 `sha256sum -c` lines returned `OK`. Matched 120 units, 85 repositories, 360 sessions, zero gaps and `total_api_usd: 104.8442`. Hook, Core-10 and plain: 77/82/83 primary and 76/81/82 strict fixes, each out of 120. |
| Paired contrasts | Hook vs plain: -5.00 pp [-9.84, 0.00] (`p_cluster = 0.0434`, `p_exact = 0.1094`). Hook vs Core-10: -4.17 pp [-8.94, +0.79] (`p_cluster = 0.0838`); strict-cap N = 108: -3.70 pp. |
| Decision | `rule2_primary_triggered: true`, `rule2_n108_triggered: true`, `verdict: "SHIP core10-main only (drop hook)"`, `assertions: "ALL_MATCHED_EXACT"` |
| Intervention | The quoted `BUG_DISCIPLINE_HINT` matched byte for byte: SHA-256 `5fab4e5e82ede10875d0221861676a225c5a9e1cfe6e5bf9a2b23d584dd7bb1d`. |
| Result | **PASS** (offline reproduction and all four corrections verified on 2026-12-14). |

The initial independent audit identified four defects. We corrected the distinction between agreement on four outcomes (103/120) and binary clean-fix status (104/120), the section count in the [quickstart](../quickstart.md), the missing publisher links for references 8 to 10 and the missing statement in Section 9 that routine pull requests face no extra gate.

The product maintainers supplied verification of the external `garrytan/gstack` commits [947c73f37c9f][product-pin] and [49d578f30f09][release-stamp]. The offline verifier did not fetch them.

## 9. Product Disposition and Follow-Through

This disposition standard applies only to published empirical studies and never imposes a paper or extra shipping gate on routine engineering pull requests.

**`disposition`: `DELETE`.** Reject the default-on `bug-discipline-hook` before merge and ship bare `core10-main` skills only. The hook cut non-test lines by 23.0% versus plain and reached 98.3% on `tests_added`, but it fixed fewer bugs than either control and cost more per clean fix ($0.449 vs $0.435 for Core-10 and $0.417 plain). The decision applies to the hook. All historical evidence stays untouched.

The maintainer audit at [947c73f37c9f][product-pin] for [v1.111.3.0][release-stamp] found zero matches for the rejected hook in shipped code, hooks or skills. The historical note recording the rejection remains intact. There were no default-on `UserPromptSubmit` hooks targeting proxy metrics, no blocking gates based on those metrics and no trace of any of the seven previously shelved patterns in the defaults.

Three sets of thresholds remain on a watchlist. None blocks a change: diff-size thresholds for estimating effort (`<50L`, `<100L`, `200+L`, `>300L`), advisory cyclomatic complexity (`CC>10`) and Step 7 test-coverage caps (`2 passes / 5 tests / 30 paths`).

| Field | Record |
|---|---|
| `finding_id` | `gstack-evals-2026-12-core10-h124-bugfix-confirmation` |
| `validation_utc` | `2026-12-03T05:16:35Z` (run completion). Independent offline recalculation of the frozen results on 2026-12-14 is separate from review of this report and verification of product impact. |
| `evidence` | [Frozen board record][board-record] at `garrytan/gstack-evals@072f8f40fcb88a6980d2ec55bc278adc221a39cd`: 120 paired held-out bugs, 360 sessions, zero gaps. Hook 77/120 vs Core-10 82/120 (-4.17 pp, 95% CI [-8.94, +0.79]) and plain 83/120 (-5.00 pp, 95% CI [-9.84, 0.00]). |
| `product_owner` and tracking reference | [garrytan/gstack](https://github.com/garrytan/gstack) maintainers. Default behavior checked on 2026-12-14 at [commit `947c73f37c9f10a1d1971782e83d3f49da25be35`][product-pin]. |
| `next_action` and `deadline` | Keep zero default hooks that optimize proxy metrics, monitor the three non-blocking thresholds and complete independent non-author confirmation of shipped `v1.111.3.0` by **2026-12-15**. |
| `measurable_acceptance_metric` | Zero default-on bug-discipline hooks in [`lib/skill-route.ts`][router] and [`hosts/claude/hooks/`][hooks]. Before shipping, any future default bug-fix hook must pass a preregistered paired confirmation: `clean_fix` trails neither bare control by more than 3 pp and all Section 7 reversal criteria hold. |
| `rollback` | None needed for a rejected pre-merge hook. Immediately disable or remove any successor from the defaults if it trails a bare control by more than 3 pp on hidden-test clean fixes or costs more per clean fix without reducing hidden-test regressions. |
| `independent_verifier` | The `garrytan/gstack-evals` independent evaluation suite, with non-author verification separate from the product maintainers. |
| Revisit triggers | Reopen only if the Section 7 test meets every numerical reversal criterion: 120 fresh post-cutoff bugs, a 2 x 2 factorial separating minimal-diff pressure (1) from regression-test verification (4), and both bare controls. |

| Lifecycle state | Status | Evidence as of 2026-12-14 |
|---|---|---|
| `published` | yes | 2026-12-03: [frozen board record][board-record], converted here into a research report. |
| `decided` | yes | 2026-12-03: [drop the hook][board-record] under Rule 2. |
| `landed` | yes | 2026-12-14: the hook never merged. The maintainer audit at [947c73f37c9f][product-pin] (v1.111.3.0 stamp [49d578f30f09][release-stamp]) confirmed 0 default proxy hooks, 0 blocking proxy gates and 7/7 shelved patterns absent. |
| `deployed` | yes | 2026-12-14: the hook is absent from `v1.111.2.0` and [v1.111.3.0][release-stamp] default installs. Three non-blocking scoping thresholds remain under observation. |
| `independently_verified` | no | Independent non-author confirmation on shipped [v1.111.3.0][release-stamp] is due 2026-12-15. [Section 8](#8-non-author-reproduction-and-verification-check-required-before-publication) verifies the original study's arithmetic, not a post-change product win. |

The translation metric reports median days from `validation_utc` to `independently_verified` product improvement (here **N/A**, 0/1 verified), alongside the exact numerator and denominator, ages of open findings, regressions and nulls; decisions alone never count as wins.

[board-record]: https://github.com/garrytan/gstack-evals/blob/072f8f40fcb88a6980d2ec55bc278adc221a39cd/wiki/board/2026-12-02-core10-h124-bugfix-confirmation-results/README.md
[product-pin]: https://github.com/garrytan/gstack/commit/947c73f37c9f10a1d1971782e83d3f49da25be35
[release-stamp]: https://github.com/garrytan/gstack/commit/49d578f30f09ee5577d86009296d3c14a06ccb87
[router]: https://github.com/garrytan/gstack/blob/947c73f37c9f10a1d1971782e83d3f49da25be35/lib/skill-route.ts
[hooks]: https://github.com/garrytan/gstack/tree/947c73f37c9f10a1d1971782e83d3f49da25be35/hosts/claude/hooks

## Disclosures

Responsible researcher and project: Garry Tan / `garrytan/gstack-evals`. `openai/gpt-6.3-astra` assisted with drafting and revising the prose from frozen public evidence. An independent non-author verifier (`google/gemini-4-neon`) checked the figures, citations and offline reproduction on 2026-12-14.

gstack is Garry Tan's own project.
