# When do instructions help or hurt?

- **We learned that smaller patches can fix fewer bugs.** A default-on [gstack](https://github.com/garrytan/gstack) hook cut non-test changes by 23% versus plain Claude Opus 5.5, but fixed 77/120 bugs versus 83/120. You should [score fixes before patch size](docs/reports/2026-12-02-core10-h124-bugfix-confirmation.md). We dropped the hook.
- **We learned that a cheaper audit can miss more known problems.** On `particle-1`, `/cso` trailed a plain audit (7/52 vs 13/52 advisories, -11.5 pp [-21.6, -3.6]). On Opus 5.5 the estimate was lower but inconclusive (8/51 vs 12/51, -7.8 pp [-19.6, +2.0]). You should compare against the same model without the skill. We [removed `/cso` in v1.104.0.0](https://github.com/garrytan/gstack/pull/4833).
- **We learned that better recall can come with more false alarms.** Calibrated `/review` caught a blocker at 50% or better precision on 10/30 sealed PRs versus 0/30 for two-pass plain Opus, but flagged 0.63 false blockers per PR. Active review on GPT-6.3 Astra flagged 5.27 per PR in an incomplete comparison. You should check severity calibration on each model before letting it block a change.
- **We learned that an easy test can measure overhead but tell us little about quality.** Plain Astra matched the v1.111.1.0 shipping workflow on 12/12 calibration tasks. You should test harder cases before inferring a benefit or ruling one out.

## Research Journal

Browse the dedicated [Public Research Journal](docs/research-journal/README.md) by [date](docs/research-journal/README.md#browse-by-date), [exact model and version](docs/research-journal/README.md#browse-by-exact-model-and-version), [harness and version](docs/research-journal/README.md#browse-by-harness-and-version), and [research question](docs/research-journal/README.md#browse-by-research-question), with one canonical dated note per research arc, explicit corrections linked beside originals, and a structured public inventory of major studies, stops, active preregistrations, and research surfaces with gaps noted. For versioned commit-permalink metadata and report conversion status, see the [Findings Index](docs/findings-index.md).

**Sibling harness-evals repository:** Fixed-model comparisons across agent harnesses (Claude Code, Codex, Pi, OpenClaw, Hermes, QM) live in [garrytan/g-harness-evals Research Journal](https://github.com/garrytan/g-harness-evals#research-journal) ([Journal Hub](https://github.com/garrytan/g-harness-evals/blob/main/docs/research-journal/README.md), [Versioned Reports Index](https://github.com/garrytan/g-harness-evals/blob/main/docs/reports-index.md)).

## Results at a glance

Each study links to its frozen record. Differences are in percentage points (pp), with 95% intervals in brackets. In the two recent review studies, recall counts a known blocker only if at least half the blocking findings on that PR match the grading key.

| Study | Outcome against the stated control | Cost | Decision and limit |
|---|---|---|---|
| [Bug-discipline hook][hook] (`core10-h124`), Opus 5.5 | 77/120 clean fixes vs 82/120 without the hook, **-4.17** [-8.94, +0.79]; vs 83/120 plain, **-5.00** [-9.84, 0.00] | $0.449 vs $0.435 vs $0.417 per fix | **Drop hook.** The loss vs bare Core-10 exceeded the 3 pp decision threshold, even though its interval includes zero. |
| [`/cso`][cso], 52 advisories | Opus 5.5: 8/51 vs 12/51, **-7.8** [-19.6, +2.0]; `particle-1`: 7/52 vs 13/52, **-11.5** [-21.6, -3.6] | Opus $1.24 vs $3.90; `particle-1` $0.17 vs $1.51 per session | **Deleted.** Opus inconclusive; `particle-1` behind. GPT-6.2 Astra judge checked against Grok 4.7 labels, not human judgments. |
| [Shipping, Stage 0][stage], GPT-6.3 Astra, **v1.111.1.0 only** | 12/12 matched outcomes, 32 live trials across three saturated samples; no genuinely clean historical controls left in the third | 7.43x to 10.99x API cost, 3.85x to 5.41x wall time vs plain; $52.57 total | **Stop.** Calibration-selected tasks, not statistical equivalence. Later revisions untested here. |
| [Passive coding install][astra], GPT-6.3 Astra | 39 graded tasks: 53/117 vs 51/117 trials passed, **+1.71** [-4.67, +8.09]; 0/123 voluntary skill reads | 1.032x | **No change detected.** 63/234 graded sessions hit the session reserve limit. |
| [Active `/review`][astra], GPT-6.3 Astra | 2/30 vs 8/30 PRs, **-20.0** [-36.7, -3.3] bootstrap; prespecified sign-flip p = 0.0703. False blockers: 5.27 vs 1.20/PR | 1.56x per PR | **Incomplete.** 8/30 plain sessions browsed repository review files. No lift claim. |
| [Calibrated `/review`][calibrated], Opus 5.5 ([#5069](https://github.com/garrytan/gstack/pull/5069) + [#5088](https://github.com/garrytan/gstack/pull/5088)) | 10/30 vs 0/30 sealed gstack PRs with two-pass plain Opus, **+33.33** [+16.67, +50.00] | $2.92 vs $3.63/PR for the **prior skill**, 29 complete pairs | **Keep.** 0.63 false blockers/PR vs 0.20 for the prior skill and 0.03 plain. |

### Earlier independently checked results

These studies measured different things. Opening a skill is evidence of use, not a solved task. See the [review checks][checks] and [claim audit][audit] for the reruns and corrections.

| Study | Result [95% interval] | Cost | Decision and limit |
|---|---|---|---|
| [Full `/review`][full-review], Opus 5.5 | 42 blockers tested twice: 22/84 vs 3/84 plain, **+22.6** [+11.0, +33.7] | 8.9x per session | **Keep on home ground.** 41/42 bugs came from gstack-family reviews. Same-bug judge checked against Gemini 4 Neon, not people; [adjudication new/false-blocker counts withdrawn at kappa 0.0][judge-checks]. |
| Routing overhaul, [Opus 5.5][routing], [GPT-6.1 Sol and particle-1][sol] | Unprompted opens after vs before: Opus 17/80 vs 0/80, **+21.3** [+12.5, +30.0]; Sol 59/80 vs 52/80, **+8.8** [-3.8, +22.5]; `particle-1` 12/80 vs 0/80, **+15.0** [+7.5, +22.5] (FIX-METHOD from published records alone) | Author-reported, outside check ($353.34 Opus; $412.95 Sol and `particle-1`) | **Keep for Opus opens only.** `particle-1` waiting on lost probe-L audit labels; no Sol verdict. |
| [Run D: `/investigate` description][discovery] | 37 Terminal-Bench 2 tasks, three models: pooled opens **+5.9** [+1.4, +10.8]. All from Sol (10/37 vs 7/74, exploratory). | $83.68 metered | **Keep for discovery.** Opus and `particle-1` opened no skills in 363 eligible trials. |
| [`/plan-ceo-review`][ceo] | Deciding issue in top three, 84 plans: Opus enforced **+0.0** [-6.0, +6.0]; Sol standalone **+0.0** [-6.0, +6.0] / enforced **+3.6** [-1.2, +8.3]; `particle-1` standalone **-9.5** [-17.9, -1.2] / enforced **-1.2** [-10.7, +8.3] | $519.72 paid | **No demonstrated gain.** The standalone `particle-1` loss missed the Holm threshold. Model-judged, no human check; FIX-METHOD (task fit). |
| [`/plan-eng-review` and `autoplan` admission][admission], Opus 5.5 | Plain solved 22/22 finished trials [84.6%, 100%] on 11/12 tasks; 22/24 counting two cap stops | $690.03 admission total | **No headroom.** Procedure detected in 0/18 and 0/23 scored trials when requested. |

Also in the [findings index](docs/findings-index.md): the [skill-pack comparison][packs] and [correction][correction], [test-stop hook][stop] and [cost correction][stop-correction], and [weekly release comparisons][weekly].

## How experiments and research reports work

`gstack-evals` tests a specific instruction, skill or workflow against the same model without gstack. We [preregister][reg] the sample, scoring, decision rules, interim checks and hard budget cap. We pair runs by task, verify that the intervention actually ran, and grade with hidden tests or a study-specific review protocol. A cap stop can leave a study incomplete.

The [report template](docs/report-template.md) separates observations from possible explanations and public recalculation from paid reruns and sealed evidence. A non-author checks the numbers, citations and reproduction before publication. Each study records a product disposition, tracking publication, decision, landing, deployment and independent post-change verification separately. See the [bug-fix report](docs/reports/2026-12-02-core10-h124-bugfix-confirmation.md), [findings index](docs/findings-index.md) and [citation metadata](CITATION.cff).

This standard governs published empirical studies. It **never imposes a paper or extra shipping gate on routine engineering pull requests**.

## Limitations and non-goals

- This is not a model leaderboard. Hosts, task pools, baselines and scoring rules differ. An interval spanning zero can still include meaningful harm.
- Model-judged results are not human labels. The [judge audit][judge] found no human annotation check in 24 historical posts.
- Held-out task bodies, hidden tests and answer keys stay sealed. Public scores can support a recount without enabling an exact live replay.

<a id="run-the-keyless-checks"></a>

## Quickstart and keyless verification

Keyless checks: `bun run wiki:check`, `bun run errors:check`, `bun run prices:check`, `bun run typecheck`, `bun run test:core`, and `gstack-pregate sealed`.

[docs/quickstart.md](docs/quickstart.md) covers installation, the free example, local checks and paid-run prerequisites. To verify an empirical result without provider keys, run the offline command in the [bug-fix report](docs/reports/2026-12-02-core10-h124-bugfix-confirmation.md).

## Documentation and citation

- **Research:** [Research journal](docs/research-journal/README.md), [findings index](docs/findings-index.md), [report template](docs/report-template.md), [earlier scorecards](docs/all-results.md), [reading this repo](docs/reading-this-repo.md), [why this repo is open](https://github.com/garrytan/gstack-evals/blob/6f24b9b2f5d125ad78b54bafe1bb95af14c538b9/wiki/board/2026-11-09-geva-422-why-this-repo-is-open.md), [exploratory replays](https://github.com/garrytan/gstack-evals/blob/6f24b9b2f5d125ad78b54bafe1bb95af14c538b9/wiki/research/2026-11-09-geva-421-jev-decision-routing/README.md).
- **Citation:** Use [CITATION.cff](CITATION.cff) for the project and cite the study's pinned record for a particular estimate.
- **Harness:** [Quickstart](docs/quickstart.md), [skill checks](docs/skill-eval.md), [rig](docs/rig.md), [budget ledger](docs/budget-ledger.md), [adapters](docs/adapters.md), [stacks](docs/stacks.md), [errors](docs/errors.md).
- **Policies:** [Contributing](CONTRIBUTING.md), [security](SECURITY.md), [MIT license](LICENSE), [notices](NOTICE.md).

[hook]: https://github.com/garrytan/gstack-evals/blob/072f8f40fcb88a6980d2ec55bc278adc221a39cd/wiki/board/2026-12-02-core10-h124-bugfix-confirmation-results/README.md
[cso]: https://github.com/garrytan/gstack-evals/blob/152d41c21c7c69c5a35f7ba659730c39a1a5b51b/wiki/board/2026-11-25-geva-589-cso-longlist-results/README.md
[stage]: https://github.com/garrytan/gstack-evals/blob/6f24b9b2f5d125ad78b54bafe1bb95af14c538b9/wiki/board/2026-12-14-shipping-eff-stage0-overhead-stop.md
[astra]: https://github.com/garrytan/gstack-evals/blob/7bbc62e58fa9baabd2c2e45e039815c6f22d6e65/wiki/board/2026-12-12-astra63-coding-and-review-results.md
[calibrated]: https://github.com/garrytan/gstack-evals/blob/fe84a7ba84aa23536609fe30ac16c8a4c0ba2889/wiki/board/2026-12-05-review-5088-heldout-confirmation-results/README.md
[full-review]: https://github.com/garrytan/gstack-evals/blob/917d212e1b5ea6d55d3c9e1d45220c5e0d3bd6b0/wiki/board/2026-11-04-geva-281-r2-after-pin-results-home-field.md
[checks]: https://github.com/garrytan/gstack-evals/blob/ecff9353a6a4865e4e5216e3cba260e8c9825593/wiki/board/2026-11-09-geva-421-r2-independent-checks.md
[routing]: https://github.com/garrytan/gstack-evals/blob/278568456775cdd2440dd5c05919f15e1adc9b89/wiki/board/2026-11-06-geva-350-l1-overhaul-results/README.md
[sol]: https://github.com/garrytan/gstack-evals/blob/64c7e164058028507582b000218a95ba871182bb/wiki/board/2026-11-08-geva-353-l1-sol-particle-results/README.md
[discovery]: https://github.com/garrytan/gstack-evals/blob/64c7e164058028507582b000218a95ba871182bb/wiki/board/2026-11-02-geva-153-run-d-discovery-results/README.md
[ceo]: https://github.com/garrytan/gstack-evals/blob/278568456775cdd2440dd5c05919f15e1adc9b89/wiki/board/2026-11-08-geva-402-ceo-stage-2-results/README.md
[admission]: https://github.com/garrytan/gstack-evals/blob/278568456775cdd2440dd5c05919f15e1adc9b89/wiki/board/2026-11-06-geva-364-g-admission-results/README.md
[audit]: https://github.com/garrytan/gstack-evals/blob/64c7e164058028507582b000218a95ba871182bb/wiki/board/2026-11-09-geva-431-claim-check-corrections.md
[judge]: https://github.com/garrytan/gstack-evals/blob/917d212e1b5ea6d55d3c9e1d45220c5e0d3bd6b0/wiki/board/2026-11-25-capy-unchecked-judge-corrections.md
[judge-checks]: https://github.com/garrytan/gstack-evals/blob/9971cf59207928f0c9fc3d0c5a95588d0c479916/wiki/board/2026-11-25-geva-592-judge-checks-tbv-eng-review-jev.md
[packs]: https://github.com/garrytan/gstack-evals/blob/01976f7f8686e899adf607c19353f53222073411/wiki/board/2026-11-19-geva-540-skill-pack-h2h-results/README.md
[correction]: https://github.com/garrytan/gstack-evals/blob/01976f7f8686e899adf607c19353f53222073411/wiki/board/2026-11-20-geva-565-skill-pack-h2h-correction/README.md
[stop]: https://github.com/garrytan/gstack-evals/blob/4092680693805c5ebd11ee454e82e0da49685437/wiki/board/2026-11-15-geva-503-harness-mechanics-results/README.md
[stop-correction]: https://github.com/garrytan/gstack-evals/blob/4092680693805c5ebd11ee454e82e0da49685437/wiki/board/2026-11-15-geva-542-harness-mechanics-correction.md
[weekly]: https://github.com/garrytan/gstack-evals/releases/tag/weekly-2026-w48
[reg]: https://github.com/garrytan/gstack-evals/blob/2c8a423549b4af451d32ee42021718d09c2ffe6e/wiki/plans/2026-12-02-core10-h124-bugfix-confirmation-prereg/README.md

## Disclosures

Garry Tan / `garrytan/gstack-evals` is responsible for this research. `openai/gpt-6.3-astra` assisted with drafting and revising the prose from frozen public evidence. An independent non-author verifier (`google/gemini-4-neon`) checked the figures, citations and offline reproduction on 2026-12-14.

`gstack`, `gbrain`, and the private game repository referenced in exploratory decision-routing replays are Garry Tan's own projects. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes `particle-1`. Disclosure: Y Combinator, which Garry Tan runs, is an investor in T3 Chat (Ping Labs), the company of `tstack`'s author, Theo Browne. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
