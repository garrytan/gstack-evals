# When do instructions help or hurt?

This project tests [gstack](https://github.com/garrytan/gstack), a set of skills and hooks for coding agents, against the same AI model without it.

**Except for the results marked "Current" just below, the gstack results on this page are out of date.** They measured versions up to v1.111.1.0, and what they tested has since been removed, switched off by default or changed. A [three-task setup check](wiki/plans/2026-12-23-weekly-stable-pre-run-change-14/README.md) of v1.113.3.0 doesn't count as a result.

**Current: the destructive-command guard in v1.115.0.0,** measured before its release tag; the script that decides is the same file in v1.114.1.0. In a replay of 254,322 commands agents had run, it caught 931 of 948 destructive ones (98.2% [97.1, 98.9]), as in November, and stopped 990 of 253,084 harmless ones (0.39%). gstack improved the guard on this same set, so this doesn't predict new commands, and 98% of the destructive ones come from one benchmark. With nobody there to answer, its questions become warnings and the command runs; only 13 refusals, 5 of them of destructive commands, still block. [Report](wiki/board/2026-12-25-geva-990-destructive-guard-v1-115-0-0/README.md).

**Current: the repaired `/review` on Claude Opus 5.6,** merged after v1.115.0.0 (gstack at 712b5085). On 19 pull requests from public projects it found 35 serious problems that running code could prove, at $1.33 and 5.5 minutes per pull request. The same model, simply asked for a review, found 25 at $0.46. Four such plain reads together found 44 at $1.84. Against those four the result is unclear: 0.47 fewer problems per pull request [-1.00, +0.11]. `/review` said it had repaired 29 of its 35, and none of those 29 showed up again when we reran the proofs. [Report](wiki/board/2026-12-26-geva-995-repaired-review-against-plain-opus/README.md). On the 11 pull requests of the last test it costs $2.77, where v1.115.0.0 cost $9.36 and one plain read $0.58; all three caught the same 7 of 11 known bugs. The old version named more other serious problems, 41 against 32, almost all of the difference in one large pull request. [How the findings were scored](wiki/board/2026-12-26-geva-995-v1-115-0-0-review-findings-scored-by-proof/README.md), [last test](wiki/board/2026-12-26-geva-991-review-v1-115-0-0-against-plain-opus/README.md).

**Current: plain Claude Opus 5.6, simply asked to ship.** We gave it 11 branches that weren't ready to ship, three times each, without gstack. It handled 9 of 11 every time and 30 of 33 sessions (10 and 31 if one close call counts as right), at about $0.16 and 46 seconds each. It found the problem in all 33. In the two clear misses it warned about it but still opened the pull request as ready. That left too little room to test whether `/gstack-ship` helps, so we stopped before running it. One team wrote the branches, in small and medium repositories. [Report](wiki/board/2026-12-26-geva-994-plain-opus-shipping-result.md).

**Still open:** does today's gstack beat the plain model by enough to justify its cost? For `/review` we saw no gain over plain reads for about the same money, but 19 pull requests can't rule one out. The other skills haven't been measured. A new skill, `whole-job`, gave Opus 5.6 [no clear gain](wiki/board/2026-12-27-geva-1004-whole-job-two-rounds-no-clear-gain.md) on the 14 public coding tasks it was written from, so we stopped before testing it on others.

## Lessons that don't depend on the gstack version

Each rests on one or two models and one set of tasks. Differences are in percentage points, with 95% intervals in brackets.

- **Score fixes before patch size.** A hook made Claude Opus 5.5 change 23% fewer non-test lines, but it fixed 77 of 120 bugs against 83 without gstack (-5.00 [-9.84, 0.00]). [Report](docs/reports/2026-12-02-core10-h124-bugfix-confirmation.md).
- **Count false alarms along with what was found.** On Opus 5.5, `/review` caught the known blocker, with at least half its blocking findings correct, on 10 of 30 pull requests. Plain Opus, run twice, did on 0. But `/review` raised 0.63 false blockers per pull request against 0.03, and on GPT-6.3 Astra 5.27 against 1.20 (incomplete comparison). Check each model before a review may block a change.
- **Compare with the same model, asked plainly.** Asked for a security audit, plain `particle-1` found 13 of 52 known problems; with `/cso` it found 7 (-11.5 [-21.6, -3.6]). Opus 5.5 was inconclusive: 12 of 51 against 8 (-7.8 [-19.6, +2.0]).
- **An easy test shows cost, not quality.** Plain Astra matched gstack's shipping workflow on 12 of 12 tasks. Use harder ones before you claim a benefit or rule one out.
- **Installed doesn't mean used, and used doesn't mean solved.** With gstack installed but not mentioned, Astra opened a skill in 0 of 123 sessions. Check that a skill ran, then score the outcome.

<a id="results-at-a-glance"></a>

## Older results, and what became of what they tested

Each study links to its full record. The last column comes from gstack's [changelog](https://github.com/garrytan/gstack/blob/v1.114.1.0/CHANGELOG.md) and source. "Plain" is the same model without gstack; "after" is a build between releases.

| Study | gstack measured | Result then | gstack today |
|---|---|---|---|
| [Bug-fixing hook][hook], Opus 5.5 | after v1.106.3.0 | 77/120 fixed vs 83/120 plain, and 82/120 for gstack without the hook (-4.17 [-8.94, +0.79]) | **Never released** |
| [`/cso`][cso] security audit | after v1.103.1.0 | Numbers above. Judged by a model, not people. | **Removed** in [v1.104.0.0](https://github.com/garrytan/gstack/pull/4833) |
| [Shipping workflow][stage], GPT-6.3 Astra | v1.111.1.0 | Same outcomes on 12/12 easy tasks, at 7.43x to 10.99x the cost and 3.85x to 5.41x the time | **Changed.** Since v1.114.0.0, no reviewer for a change its author says can be undone, two for the rest |
| [gstack installed, not mentioned][astra], GPT-6.3 Astra | after v1.110.3.0 | 53/117 passed vs 51/117 plain (+1.71 [-4.67, +8.09]). 63 of 234 sessions hit a spending limit. | **Changed.** Same ten default skills, but `/review`, `/autoplan` and `/qa` were rewritten |
| [`/review`][astra], GPT-6.3 Astra | after v1.110.3.0 | Measured as above: 2/30 vs 8/30 plain (-20.0 [-36.7, -3.3]; planned test p = 0.0703). Incomplete: 8 plain sessions read gstack's review files. | **Rewritten**, as below |
| [`/review`][calibrated], Opus 5.5 ([#5069](https://github.com/garrytan/gstack/pull/5069), [#5088](https://github.com/garrytan/gstack/pull/5088)) | after v1.108.0.0 | 10/30 vs 0/30 plain (+33.33 [+16.67, +50.00]), all on gstack's own pull requests. The earlier `/review` raised 0.20 false blockers. | **Rewritten.** v1.114.0.0 removed its specialist reviewers; v1.114.1.0 cut its instructions to about a quarter |

### Earlier independently checked results

Reruns and corrections: [review checks][checks], [claim audit][audit].

| Study | gstack measured | Result then | gstack today |
|---|---|---|---|
| [Full `/review`][full-review], Opus 5.5 | v1.94.39.0 | 42 bugs, tried twice: 22/84 caught vs 3/84 plain (+22.6 [+11.0, +33.7]), at 8.9x the cost. 41 bugs came from gstack-family reviews. [False-blocker counts withdrawn][judge-checks]. | **Rewritten**, as above |
| Skill routing, [Opus 5.5][routing], [GPT-6.1 Sol and `particle-1`][sol] | v1.93.22.0 vs v1.94.39.0 | `/investigate` opened unprompted: Opus +21.3 [+12.5, +30.0], `particle-1` +15.0 [+7.5, +22.5], Sol +8.8 [-3.8, +22.5] | **Off by default** since v1.106.4.0. `/investigate` [removed](https://github.com/garrytan/gstack/blob/v1.114.1.0/docs/cut-skills.md) in v1.97.0.0 |
| [`/investigate` description][discovery], three models | v1.91.295.0 | Skills opened: +5.9 [+1.4, +10.8], all from Sol | **Removed**, as above |
| [`/plan-ceo-review`][ceo], 84 plans | v1.94.39.0; with its gate, v1.96.0.0 | No clear gain on three models in naming the issue that decided the plan: from +3.6 [-1.2, +8.3] on Sol to -9.5 [-17.9, -1.2] on `particle-1`, not significant after correction. Judged by a model. | **Reorganized** in v1.106.5.0: a short main file, the rest read when needed |
| [`/plan-eng-review` and `/autoplan`][admission], Opus 5.5 | v1.94.39.0 | Plain solved 22/22 finished trials, so no room to improve | `/plan-eng-review` **reorganized** the same way. `/autoplan` **rewritten** in v1.114.0.0; one model from another family reads the plan since v1.114.1.0 |

Also: the [skill-pack comparison][packs] (v1.99.4.0) and its [correction][correction]; the [test-before-stopping hook][stop] (v1.98.0.0, off by default since v1.110.0.0) and its [cost correction][stop-correction]; and [weekly release comparisons][weekly]. The [findings index](docs/findings-index.md) lists every study.

## Research Journal

[Dated notes](docs/research-journal/README.md) by [date](docs/research-journal/README.md#browse-by-date), [model](docs/research-journal/README.md#browse-by-exact-model-and-version), [harness](docs/research-journal/README.md#browse-by-harness-and-version) and [question](docs/research-journal/README.md#browse-by-research-question). For comparisons of agent tools on the same model, see [g-harness-evals](https://github.com/garrytan/g-harness-evals#research-journal) ([journal](https://github.com/garrytan/g-harness-evals/blob/main/docs/research-journal/README.md), [reports](https://github.com/garrytan/g-harness-evals/blob/main/docs/reports-index.md)).

## How the tests work, and their limits

We [write down][reg] the tasks, scoring, decision rules and budget before a run, then grade with hidden tests or a set review method. The [report template](docs/report-template.md) has the full standard.

- This isn't a model leaderboard: tasks and scoring differ between studies.
- An interval that includes zero can still hide real harm.
- Scores given by a model aren't human labels. An [audit][judge] found no human check in 24 older posts.
- Held-out tasks, hidden tests and answer keys stay sealed.

<a id="run-the-keyless-checks"></a>

## Run the checks without API keys

`bun run wiki:check`, `bun run errors:check`, `bun run prices:check`, `bun run typecheck`, `bun run test:core` and `gstack-pregate sealed`. The [quickstart](docs/quickstart.md) covers setup and paid runs. The [bug-fix report](docs/reports/2026-12-02-core10-h124-bugfix-confirmation.md) shows how to recheck its numbers.

## Documentation

- **Research:** [earlier scorecards](docs/all-results.md), [reading this repo](docs/reading-this-repo.md), [why it's open](https://github.com/garrytan/gstack-evals/blob/6f24b9b2f5d125ad78b54bafe1bb95af14c538b9/wiki/board/2026-11-09-geva-422-why-this-repo-is-open.md), [exploratory replays](https://github.com/garrytan/gstack-evals/blob/6f24b9b2f5d125ad78b54bafe1bb95af14c538b9/wiki/research/2026-11-09-geva-421-jev-decision-routing/README.md). To cite a number, use its study's record and [CITATION.cff](CITATION.cff).
- **Harness:** [skill checks](docs/skill-eval.md), [rig](docs/rig.md), [budget ledger](docs/budget-ledger.md), [adapters](docs/adapters.md), [stacks](docs/stacks.md), [errors](docs/errors.md), [feature finding](docs/feature-finding.md).
- **Policies:** [contributing](CONTRIBUTING.md), [security](SECURITY.md), [MIT license](LICENSE), [notices](NOTICE.md).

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

Garry Tan / `garrytan/gstack-evals` is responsible for this research. `openai/gpt-6.3-astra` helped write this page, and `google/gemini-4-neon` checked its figures and citations on 2026-12-14. `anthropic/claude-opus-5-6` rewrote it on 2026-12-24 and added the gstack versions; no second model checked that rewrite.

`gstack`, `gbrain` and the private game repository in the exploratory decision-routing replays are Garry Tan's own projects. He runs Y Combinator, which is an investor in Particle, the maker of `particle-1`, and in T3 Chat (Ping Labs), the company of `tstack`'s author, Theo Browne. OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator.
