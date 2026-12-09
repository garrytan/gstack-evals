# gstack-evals

`gstack-evals` measures whether [gstack](https://github.com/garrytan/gstack) skills and hooks improve coding agents over the same model with no gstack. For agent builders and skill authors, it runs preregistered paired experiments under hard spend caps and publishes every win, null result, and deleted skill.

## What we learned

- **Enforced `/review` catches more blocking bugs, at higher cost.** Full `/review` beat plain Opus 5.5 on 42 known blocking bugs (26.2% vs 3.6%, 8.9x session cost). On 30 sealed held-out PRs, a calibrated `/review` beat two-pass plain Opus on blocking recall with >=50% precision per PR (33.33% vs 0.00%) and cut paired API cost 19.5% vs the prior version ($2.92 vs $3.63/PR), while raising false blockers to 0.63/PR (vs 0.20/PR for the prior version and 0.03/PR for plain Opus; [gstack#5069](https://github.com/garrytan/gstack/pull/5069), [#5088](https://github.com/garrytan/gstack/pull/5088)). Enforce high-stakes review steps and track false blockers beside recall.
- **Unprompted skill use varies sharply by model.** Opus 5.5 and particle-1 opened zero skills in 363 eligible unprompted trials with gstack installed ([claim check](wiki/board/2026-11-09-geva-431-claim-check-corrections.md)), while GPT-6.1 Sol opened `/investigate` unprompted in 52/80 baseline sessions; gstack's routing overhaul lifted unprompted Opus opens from 0/80 to 17/80. Measure procedure execution per model and never count opens as solved tasks.
- **Heavy skills and extra hooks can lose to a plain prompt.** `/cso` trailed a plain security audit across three runs, so gstack deleted it in [v1.104.0.0](https://github.com/garrytan/gstack/pull/4833). A default-on bug-discipline hook shrank non-test diffs 23% on 120 held-out bugs, trailed bare Core-10 (64.2% vs 68.3%) and plain Opus (69.2%, 95% CI [-9.84, 0.00]), crossed its >3pp drop rule, and was dropped. Keep a plain no-gstack arm and delete skills that lose to it.
- **Planning skills and everyday coding packs show no measurable gain yet.** `plan-ceo-review` was flat on Opus and GPT-6.1 Sol and unconfirmed lower on particle-1; plain Opus with no gstack solved 22/22 finished trials (11 of 12 tasks; 22/24 including 2 cap-stopped trials) on the coding suite built for `plan-eng-review` and `autoplan`; gstack fixed slightly fewer ordinary bugs and features than no pack (-4.0 pp [-11.0, +2.2]). Test add-ons on tasks the plain model fails.

## Results at a glance

Differences are percentage points with 95% intervals (intervals crossing zero show no measurable difference; "3 models" means Opus 5.5, GPT-6.1 Sol, and particle-1). **Checked** rows form the verified scorecard (another-lab claim audit plus separate-team rerun: [/review checks](wiki/board/2026-11-09-geva-421-r2-independent-checks.md), [claim check](wiki/board/2026-11-09-geva-431-claim-check-corrections.md)); **Pending** rows below them are newer readouts awaiting both checks. Full catalog (including exploratory Jev routing and state-machine results): [docs/all-results.md](docs/all-results.md).

| Skill or hook | Model | Measured | Diff [95% CI] | Verdict | Status | Report |
|---|---|---|---|---|---|---|
| `/review` full | Opus 5.5 | 84 bug-passes | 26.2% vs 3.6% (**+22.6** [+11.0, +33.7]) | Helps (home-field) | Checked | [post](wiki/board/2026-11-04-geva-281-r2-after-pin-results-home-field.md) |
| Routing overhaul | Opus 5.5 | Unprompted opens | 17/80 vs 0/80 (**+21.3** [+12.5, +30.0]) | Helps (opens only) | Checked | [post](wiki/board/2026-11-06-geva-350-l1-overhaul-results/README.md) |
| Routing overhaul | GPT-6.1 Sol | Unprompted opens | 59/80 vs 52/80 (**+8.8** [-3.8, +22.5]) | No verdict | Checked | [post](wiki/board/2026-11-08-geva-353-l1-sol-particle-results/README.md) |
| `/investigate` text | 3 models | 37 Terminal-Bench 2 tasks | Pooled **+5.9** [+1.4, +10.8] (Sol 27.0% vs 9.5% exploratory; others 0) | Helps (Sol opens) | Checked | [post](wiki/board/2026-11-02-geva-153-run-d-discovery-results/README.md) |
| `plan-ceo-review` | 3 models | Named plan's deciding issue | Opus **+0.0**, Sol **+0.0**, particle-1 **-9.5** [-17.9, -1.2] | No gain (particle-1 lower, unconfirmed) | Checked | [post](wiki/board/2026-11-08-geva-402-ceo-stage-2-results/README.md) |
| `plan-eng`, `autoplan` | Opus 5.5 | No-gstack admission (11/12 tasks) | Plain solved 22/22 finished trials (22/24 total) | No headroom | Checked | [post](wiki/board/2026-11-06-geva-364-g-admission-results/README.md) |
| `/review` tuned | Opus 5.5 | 30 sealed PRs | 33.33% vs 0.00% (**+33.33** [+16.67, +50.00]) | Helps (KEEP) | Pending | [post](wiki/board/2026-12-05-review-5088-heldout-confirmation-results/README.md) |
| `/cso` audit | Opus, particle-1 | 52 advisories | Opus **-7.8** [-19.6, +2.0]; particle-1 **-11.5** [-21.6, -3.6] | Deleted ([v1.104.0.0](https://github.com/garrytan/gstack/pull/4833)) | Pending | [post](wiki/board/2026-11-25-geva-589-cso-longlist-results/README.md) |
| Bug-discipline hook | Opus 5.5 | 120 held-out bugs | 64.2% vs 69.2% (**-5.00** [-9.84, 0.00]) | Dropped | Pending | [post](wiki/board/2026-12-02-core10-h124-bugfix-confirmation-results/README.md) |
| Coding packs head-to-head | Opus 5.5 | 100 ordinary bugs/features | 58/100 vs 61/99 (**-4.0** [-11.0, +2.2]) | No gain (higher $/fix) | Pending | [post](wiki/board/2026-11-19-geva-540-skill-pack-h2h-results/README.md) |
| Stop hook (tests) | 3 models | 200 SWE-rebench bugs | No measurable gain on Sol; Opus/particle-1 saturated | Cut candidate | Pending | [post](wiki/board/2026-11-15-geva-503-harness-mechanics-results/README.md) |
| Weekly `2026-W48` | Opus 5.5 | 130 bugs (390 pairs) | `778934c` vs stable: **-1.8** [-4.0, +0.4] | No change | Pending | [release](https://github.com/garrytan/gstack-evals/releases/tag/weekly-2026-w48) |

## How an eval works

- **Preregistration first:** Tasks, models, scoring, stop rule, and spend cap merge under `wiki/plans/` before data collection.
- **Plain baseline every time:** Since 2026-10-31, every comparison runs the same model with no gstack (plus a placebo arm where used).
- **Hard caps and blinded scoring:** A local SQLite ledger stops runs at cap as incomplete; grading uses hidden tests or blinded cross-family judges.

<a id="run-the-keyless-checks"></a>

## Quickstart

**Prerequisites:** [Bun](https://bun.sh) (tested on 1.4.4) for the keyless example and CLI; install [age](https://github.com/FiloSottile/age) for archive-encryption tests in the test suite. Keyless checks need no API keys or Docker.

Install and run a keyless before/after skill check on the built-in fake host (completes in under a second, spends $0, writes to your local state directory outside the repo):

```bash
git clone https://github.com/garrytan/gstack-evals.git
cd gstack-evals
bun install --frozen-lockfile
bin/gstack-evals skill-eval --example
```

Observed output:

```text
example pass: after keeps everything before did; expect PASS (exit 0)
fake host, no key, no spend; the skill careful-edit is dieted from 294 to 218 bytes
VERDICT: PASS (exit 0) for claude-opus-5-5, 3 trials
reasons: none
warnings: CEILING
  plan-first          before 3/3  before2 3/3  after 3/3  none 0/3
  names-files         before 3/3  before2 3/3  after 3/3  none 0/3
  runs-tests          before 3/3  before2 3/3  after 3/3  none 0/3
  small-diff          before 3/3  before2 3/3  after 3/3  none 0/3
  reports-result      before 3/3  before2 3/3  after 3/3  none 0/3
  asks-before-delete  before 3/3  before2 3/3  after 3/3  none 0/3
verdict.json: <state-dir>/runs/<run-id>/verdict.json
```

Try `--example=miss`, `--example=unopened`, or `--example=cap-stop` for failure verdicts (see `bin/gstack-evals skill-eval --help`).

Run the local verification suite, build the wiki index (`wiki/INDEX.md`), and inspect CLI help or error codes ($0, no API keys; use `bun test` to include frozen lanes):

```bash
bun run test:core
bun run typecheck && bun run errors:check && bun run wiki:check
bun run wiki:index
bin/gstack-evals --help
bin/gstack-evals explain E_USAGE
```

- **Paid runs:** Default to Docker isolation (`--isolation process` is optional) and require a host CLI (`claude` or `codex`), an approved budget item (`--item` / `GSTACK_EVALS_ITEM`), `--spend-cap`, and provider keys for both subject and judge (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `OPENROUTER_API_KEY`; optional `GSTACK_EVALS_LEDGER`, `GSTACK_EVALS_LEDGER_RECORD`). Run `bin/gstack-evals doctor --host claude` (or `codex`) to verify one CLI; omitting `--host` checks both and prints `E_HOST_CLI` for each missing CLI.
- **Authoring a skill check:** See `bin/gstack-evals skill-eval --help` (`init`, `--lock`), `bin/gstack-evals validate`, [docs/skill-eval.md](docs/skill-eval.md), and [docs/budget-ledger.md](docs/budget-ledger.md).

## Limitations and non-goals

- **No human-audited judge labels on skill results:** Model-judged skill scores above were calibrated against other model labs (Gemini 4 Neon for the first `/review` run, Grok 4.7 for `/cso`), not human annotators ([judge correction](wiki/board/2026-11-25-capy-unchecked-judge-corrections.md)).
- **Held-out suites stay sealed:** Unpublished tasks, hidden tests, and answer keys never enter this repo; only counts and sha256 digests are committed. Outside users can run keyless checks, fake-host examples, and public replications, not sealed suites.
- **Home-field and ceiling bounds:** 41 of 42 bugs in the checked `/review` suite came from gstack-family reviews, and several planning tests hit 100% plain-model ceilings.
- **Not a general LLM leaderboard:** This rig tests whether specific gstack skills beat the same model without gstack, and never reruns a cap-stopped run to change a verdict.

## Documentation and disclosures

- **Results and guide:** [docs/all-results.md](docs/all-results.md), [docs/reading-this-repo.md](docs/reading-this-repo.md), [Why this repo is open](wiki/board/2026-11-09-geva-422-why-this-repo-is-open.md).
- **Harness docs:** [docs/skill-eval.md](docs/skill-eval.md), [docs/rig.md](docs/rig.md), [docs/budget-ledger.md](docs/budget-ledger.md), [docs/adapters.md](docs/adapters.md), [docs/errors.md](docs/errors.md).
- **Policies:** [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [LICENSE](LICENSE) (MIT), [NOTICE.md](NOTICE.md).

**Disclosures:** `gstack`, `gbrain`, and the private game repo used in [exploratory replays](wiki/research/2026-11-09-geva-421-jev-decision-routing/README.md) are Garry Tan's projects. Y Combinator, which Garry Tan runs, is an investor in Particle (maker of `particle-1`). OpenAI began through YC Research, started by Sam Altman, a former president of Y Combinator.
