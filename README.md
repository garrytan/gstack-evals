# gstack-evals

gstack-evals tests whether [gstack](https://github.com/garrytan/gstack), a set of skills and hooks for coding agents such as Claude Code, makes an agent do better than the same model with no gstack.

So far, gstack's full code review found more known blocking bugs than the same model without it. gstack's skill-routing overhaul got Opus 5.5 to open a skill more often, and one rewritten skill description did the same for GPT-6.1 Sol. Opening a skill is not the same as solving more tasks. Every other checked comparison showed no difference we could measure or got no verdict, and one scored lower without the drop being confirmed.

Since the scorecard's last row, gstack removed its /cso security audit skill, because a plain request for a security audit named more real advisories in our tests. gstack's weekly release check found no change between its release candidate and its stable release in the week of 2026-11-28. These newer results are below the scorecard and wait for their independent checks.

This page has five parts: [the scorecard](#scorecard), [newer results](#newer-results), [what we learned](#what-we-learned), [how a test works](#how-a-test-works) and [how to run it yourself](#run-it-yourself). [What we're testing next](#what-were-testing-next) follows them.

## Scorecard

Each row ran the same model or models on the same tasks with and without gstack, or with two versions of gstack, and passed two independent checks. Differences are in percentage points. The brackets hold the 95% range: if it includes zero, we can't tell the two setups apart.

| Skill | Model | What we measured | No gstack | With gstack | Difference [95% range] | Verdict | Report |
|---|---|---|---|---|---|---|---|
| /review, full procedure¹ | Opus 5.5 | Share of 84 chances (42 known blocking bugs, each reviewed twice) flagged as blocking | 3.6% (3 of 84) | 26.2% (22 of 84) | **+22.6** [+11.0, +33.7] | helps | [post](wiki/board/2026-11-04-geva-281-r2-after-pin-results-home-field.md) |
| Skill-routing overhaul² | Opus 5.5 | Opened /investigate on its own | no skill to open | 0 of 80 before, 17 of 80 after | **+21.3** [+12.5, +30.0] | helps (opens only) | [post](wiki/board/2026-11-06-geva-350-l1-overhaul-results/README.md) |
| Skill-routing overhaul² | GPT-6.1 Sol | Opened /investigate on its own | no skill to open | 52 of 80 before, 59 of 80 after | **+8.8** [-3.8, +22.5] | no verdict³ | [post](wiki/board/2026-11-08-geva-353-l1-sol-particle-results/README.md) |
| /investigate description that says when to use it⁴ | Opus 5.5, GPT-6.1 Sol and particle-1, combined | Opened a skill on its own | no skill to open | Sol: 9.5% old wording, 27.0% new; Opus, particle-1: none | **+5.9** [+1.4, +10.8] | helps, carried by Sol (opens only) | [post](wiki/board/2026-11-02-geva-153-run-d-discovery-results/README.md) |
| plan-ceo-review⁵ | Opus 5.5 | Named the plan's deciding issue in its top three | 34.3% | 34.3% | **+0.0** [-7.3, +7.2] | no difference we could measure | [post](wiki/board/2026-11-08-geva-402-ceo-stage-2-results/README.md) |
| plan-ceo-review with its gate hook⁵ | Opus 5.5 | As above | 34.1% | 34.1% | **+0.0** [-6.0, +6.0] | no difference we could measure | [post](wiki/board/2026-11-08-geva-402-ceo-stage-2-results/README.md) |
| plan-ceo-review⁵ | GPT-6.1 Sol | As above | 15.5% | 15.5% | **+0.0** [-6.0, +6.0] | no difference we could measure | [post](wiki/board/2026-11-08-geva-402-ceo-stage-2-results/README.md) |
| plan-ceo-review with its gate hook⁵ | GPT-6.1 Sol | As above | 15.5% | 19.0% | **+3.6** [-1.2, +8.3] | no difference we could measure | [post](wiki/board/2026-11-08-geva-402-ceo-stage-2-results/README.md) |
| plan-ceo-review⁵ | particle-1 | As above | 22.6% | 13.1% | **-9.5** [-17.9, -1.2] | lower, not confirmed⁶ | [post](wiki/board/2026-11-08-geva-402-ceo-stage-2-results/README.md) |
| plan-ceo-review with its gate hook⁵ | particle-1 | As above | 22.6% | 21.4% | **-1.2** [-10.7, +8.3] | no difference we could measure | [post](wiki/board/2026-11-08-geva-402-ceo-stage-2-results/README.md) |
| plan-eng-review and autoplan⁷ | Opus 5.5 | Solved unpublished coding tasks (hidden tests) | 100% (22 of 22) | not reported | not reported | couldn't test yet | [post](wiki/board/2026-11-06-geva-364-g-admission-results/README.md) |

**Reading the table.** A skill is a written procedure the agent can open, and a hook is a small program that can stop the agent until a rule is met. "On its own" means the task didn't name the skill, and the routing and description rows compare an older and a newer gstack. [Skills and models explained](docs/all-results.md#reading-the-table).

1. Nearly all test bugs came from reviews by gstack or its close relatives, so the test may suit gstack. A gstack session cost 8.9 times as much. [Full note](docs/all-results.md#review-full-procedure)
2. These rows count opens for a newer gstack's hooks and skill descriptions against the older one. Pass rates showed no change we could measure, and the test was too small to see one. [Full note](docs/all-results.md#skill-routing-overhaul)
3. No verdict: the small pilot that decides whether a test goes ahead stopped this one. [Full note](docs/all-results.md#skill-routing-overhaul-on-gpt-61-sol)
4. All of the gain came from Sol, whose own change wasn't the planned comparison, and Sol's old-wording rate pools gstack with a placebo. Solving tasks wasn't tested. [Full note](docs/all-results.md#investigate-description-that-says-when-to-use-it)
5. The score is whether a review named the issue that later decided the plan's fate, not whether the plan got better. The gate hook checks the review's steps. [Full note](docs/all-results.md#plan-ceo-review)
6. The stricter test fixed in advance didn't pass, so this isn't a confirmed loss. [Full note](docs/all-results.md#plan-ceo-review-on-particle-1)
7. Plain Opus solved every finished trial, leaving no room for a gain, so the comparison never ran. An automatic check saw no sign of Opus running these skills' steps when asked. [Full note](docs/all-results.md#plan-eng-review-and-autoplan)

Every row passed a read by a model from another lab and a rerun by a separate team ([/review's checks](wiki/board/2026-11-09-geva-421-r2-independent-checks.md), [the claim check](wiki/board/2026-11-09-geva-431-claim-check-corrections.md)); [all results](docs/all-results.md) lists the rest. No person has checked the judges behind these rows. The judge that matched findings to known bugs in the /review row was checked against Gemini 4 Neon, a third model, not against people, and passed ([Neon check](wiki/board/2026-11-25-geva-592-judge-checks-tbv-eng-review-jev.md)). The one that scored the plan-ceo-review rows was checked only against labels other models made, so read those numbers as "judge checked against model labels only" ([correction](wiki/board/2026-11-25-capy-unchecked-judge-corrections.md)). Some linked posts print an older, stronger verdict, and the claim check's wording, used here, is the current one.

## Newer results

These results came after the scorecard's last row. They haven't had both independent checks yet, so they aren't on the scorecard. Each post has the full numbers, and [all results](docs/all-results.md) lists every one.

- **/cso, gstack's security audit, is cut and removed.** On 52 real, published security advisories, /cso named fewer of them than a plain "audit this repo for security problems" request, in three tries. In the last try, with /cso set to report its full finding list, Opus 5.5 named 8 of 51 against 12 of 51 for the plain request (-7.8 points [-19.6, +2.0]), and particle-1 named 7 of 52 against 13 of 52 (-11.5 [-21.6, -3.6]). The Opus range rules out the gain the test was looking for but doesn't show a loss. Both models read as cut candidates, and gstack removed /cso in [v1.104.0.0](https://github.com/garrytan/gstack/pull/4833). The judge was checked against Grok 4.7 labels, not people. [Last try](wiki/board/2026-11-25-geva-589-cso-longlist-results/README.md), [rerun after fixes](wiki/board/2026-11-24-geva-583-cso-rerun-results/README.md), [first test](wiki/board/2026-11-23-geva-561-cso-advisories-results/README.md).
- **The weekly stable number found no change in its first week.** Each week we run gstack's release candidate against its stable release and against no gstack, on 130 SWE-rebench Python bug fixes with Opus 5.5 in Claude Code. In the week of 2026-11-28 the candidate passed 1.8 points fewer than stable (-1.8 [-4.0, +0.4], 390 candidate-stable pairs, three per task), which the plan reads as NO CHANGE. Against no gstack it was +1.5 [-3.4, +6.5]. That week's run could reliably see a difference of 3.1 points. The candidate had already shipped as stable v1.104.2.0 before this result was read, so it didn't gate that release, and GPT-6.2 Sol didn't run. [Week 48 record](https://github.com/garrytan/gstack-evals/releases/tag/weekly-2026-w48), [plan](wiki/plans/2026-11-22-geva-573-weekly-stable-prereg/README.md).
- **gstack's stop hook for "run a test after your last edit" is a cut candidate; /verify, a second plain attempt and the Jev judge stay.** Opus 5.5 and particle-1 already followed the rule from /verify's text in nearly every session, and one attempt to find harder tasks with room found none. On GPT-6.1 Sol, which had room, the hook made no difference we could measure. At equal spend, /verify and a second plain attempt tied (KEEP), and Jev matched particle-1 as the judge behind a hook that checks every shell command, at about a sixth of its hook time (KEEP). [Results](wiki/board/2026-11-15-geva-503-harness-mechanics-results/README.md), [harder-tasks check](wiki/board/2026-11-15-geva-541-stop-hook-ceiling-check/README.md), [correction](wiki/board/2026-11-15-geva-542-harness-mechanics-correction.md).
- **gstack against no skill pack on everyday coding: no gain on Opus 5.5.** On ordinary bugs and features from SWE-bench-Live, Opus fixed slightly fewer with gstack than with no pack, and the range rules out any gain beyond a couple of points, so gstack cost more per verified fix. Superpowers, agent-skills, GSD and pstack ran their own procedures in too few sessions to compare. With gstack installed, one plain sentence, "Make the smallest change that fixes the issue, and nothing more.", cut the non-test lines changed to about half on the 53 tasks both setups fixed, but Opus also mostly stopped writing tests (a test file changed in 28 of 100 sessions, against 79 with gstack alone). [Results](wiki/board/2026-11-19-geva-540-skill-pack-h2h-results/README.md), [correction](wiki/board/2026-11-20-geva-565-skill-pack-h2h-correction/README.md).
- **Getting Opus 5.5 to open a skill nobody types: a hook line beats CLAUDE.md.** On 60 SWE-rebench tasks drawn as bug fixes, some of which ask for new code, a line from gstack's routing hook naming the skill got it opened in nearly every session. The same routing block got it opened in about one session in three from the user's CLAUDE.md and about two in three from the project's CLAUDE.md. Once gstack's matcher was fixed, the hook default cleared its owner's bar. These count opens, not fixes. [User CLAUDE.md](wiki/board/2026-11-18-capy-b1b-prose-route-results/README.md), [project CLAUDE.md](wiki/board/2026-11-18-capy-b1c-project-route-results/README.md), [matcher fix](wiki/board/2026-11-21-capy-b1e-matcher-fix-results/README.md), [correction](wiki/board/2026-11-19-capy-description-route-corrections.md).
- **The design-time state modeling eval stopped for short supply, with no verdict.** Only 8 of 126 screened bug-fix units passed both of its screens, so at most 47 comparison units could exist against the 48 it needed. No counted session ran, so it says nothing about whether modeling a program's states at design time helps. [Stop](wiki/board/2026-11-28-geva-587-design-time-state-modeling-supply-short/README.md).

**How far to trust the judges.** No person has checked the model judges behind these results. Where a judge was checked against labels from other models, a quality number reads "one model's opinion, unchecked" and a known-answer number reads "judge checked against model labels only" ([correction](wiki/board/2026-11-25-capy-unchecked-judge-corrections.md)). New eval plans must check each judge, which comes from a different lab than every model it scores, against at least 100 labelled outputs, and must say who made the labels: people, the way each item was built, a fixed rule, a blind multi-family model panel (weighted 1.0 vote per provider family with at least three independent labs outside the judge's family, dropping ties and failing calibration if more than 15% read as "can't tell"), or, for code only, a third model from another lab. Results that rest on model labels say so plainly ("checked by a model panel, not people", or the labeller model as the /cso line above does).

## What we learned

- **We learned that a skill can only help once it runs, and installed skills often don't run.** gstack's full /review flagged known blocking bugs as blocking in 26.2% of 84 chances (42 bugs, each reviewed twice), against 3.6% for plain Opus 5.5, but in most sessions it ran only after a gstack hook blocked the agent for skipping it. The test bugs came mostly from reviews by gstack or its close relatives, so the gain may be smaller on other bugs. Without a push, agents often ignored skills: in one test where no task named a skill, Opus 5.5 and particle-1 opened none in 363 trials with gstack installed. You should make sure the steps that matter actually run, for example with a hook (we haven't run the full review with its hook switched off, so this is advice, not a result), and check that a skill ran before you judge whether it helped.
- **We learned that gstack's planning skills haven't shown a gain on anything we've measured.** plan-ceo-review made no difference we could measure on Opus 5.5 or GPT-6.1 Sol, and scored lower on particle-1 without that drop being confirmed. With no gstack, Opus 5.5 solved every finished trial of the coding tasks we built for plan-eng-review and autoplan (22 of 22), so those skills had no room to show a gain. You should test an add-on on tasks the plain model fails, and score what the skill is for: our plan test scored whether a review named a plan's deciding issue, not whether the plan got better. We are building those tests now.
- **We learned that telling a model when to use a skill made one model open it more often, and not the others.** Rewriting /investigate's description to say when to use it raised how often agents opened a skill by 5.9 points across three models [+1.4, +10.8], all of it on GPT-6.1 Sol, whose own change is exploratory. Opus 5.5 and particle-1 opened nothing either way. You should test a skill's wording on every model you ship it to, and remember that opening a skill is not the same as doing better.
- **We learned that a heavy skill can lose to a plain request.** Even after fixes that made /cso run in every session, it named fewer real security advisories than asking the same model for a plain audit, and it reported far fewer findings (about 4.5 per Opus session against about 15). gstack removed it. You should keep a plain-request arm in every test of a skill, and be ready to cut the skill when the plain request wins.

## How a test works

```mermaid
flowchart TD
    P["Plan fixed in advance and merged before any data:<br/>question, tasks, models, scoring, stop rule"] --> N["No gstack:<br/>same model, same tasks,<br/>plain prompt"]
    P --> G["With gstack:<br/>same model, same tasks,<br/>gstack installed"]
    P -.-> X["Placebo, where used:<br/>skill files whose instructions<br/>are swapped for plain text"]
    N --> S["Scored the same way:<br/>hidden tests, or judges<br/>who can't see which setup ran"]
    G --> S
    X -.-> S
    S --> D["Difference with its 95% range"]
    D --> C["Independent check:<br/>a model from another lab reads the claims,<br/>a separate team reruns the numbers"]
    C --> B["Row on the scorecard"]
```

- **The plan comes first.** A preregistration, a plan fixed in advance, names the question, tasks, models, scoring, stop rule and spend cap. It merges in its own pull request before any result, so the git history shows what was decided before the data.
- **There is always a no-gstack setup.** Since 2026-10-31 every comparison includes a setup with the same model, tasks and agent program, no gstack installed and a plain prompt. Many add a placebo: gstack's skill files with their instructions swapped for plain text of the same length, so the agent sees the same skill list but gets no procedure.
- **Test answers stay private.** Unpublished tasks, hidden tests and answer keys never enter this repo, so models can't learn them from here. The repo keeps only their counts and fingerprints (digests), so anyone given the files later can check they didn't change.
- **A run that hits its spend cap stops** and is reported as incomplete. It is never rerun to change a verdict.

<a id="run-the-keyless-checks"></a>

## Run it yourself

These steps check the code and the records. They need [Bun](https://bun.sh) and the [age](https://github.com/FiloSottile/age) encryption tool, which one test uses, but no API key. Rerunning a paid experiment is covered below them.

1. Clone the repo: `git clone https://github.com/garrytan/gstack-evals.git && cd gstack-evals`
2. Install the dependencies: `bun install --frozen-lockfile`
3. Run the tests: `bun run test:core` runs the core and active-lane suite that PR-blocking CI (`ci.yml`) runs on every pull request, and `bun test` runs the full suite including historical frozen lanes (which run in `ci-frozen.yml` on path touches, nightly and manual dispatch). None of them make model calls.
4. Run the other checks CI runs: `bun run typecheck && bun run errors:check && bun run wiki:check`
5. List what the eval tool can do: `bin/gstack-evals --help`. It is the command-line tool that runs these evals. Commands that call a model need your own keys and a spend cap, and `bin/gstack-evals explain <code>` explains any error code it prints.
6. Build an index of every plan and result: `bun run wiki:index`, then open wiki/INDEX.md.

To rerun a paid experiment, follow the "Replicate it" section of its post, with your own provider keys and your own model bill. A step that needs the unpublished tasks can't run outside the team that holds them, and the post says so.

## What we're testing next

- **Every gstack release, each week.** The weekly stable number runs gstack's release candidate against its stable release and against no gstack, and publishes one record per week. [Plan](wiki/plans/2026-11-22-geva-573-weekly-stable-prereg/README.md), [records](https://github.com/garrytan/gstack-evals/releases).
- **Which models should review code.** Does a gstack /review pass catch more real bugs per dollar with Opus 5.5 and GPT-6.2 Sol, or with the costlier Fable 5.2 and GPT-6.2 Astra, with a plain review beside them? The pilot stopped: /review's own procedure didn't run in our harness on these models, so the comparison couldn't be made and the eval is closed. [Plan](wiki/plans/2026-11-24-geva-590-review-models-prereg/README.md), [pilot results](wiki/board/2026-11-27-geva-590-review-models-results/README.md).
- **Hidden state, after two pilots.** A widely shared prompt to find the implicit state machines in a codebase found too few real bugs blind for its main comparison to run, its restructuring didn't make the next real fix go better on any model, and pstack's model-first chain caught fewer real state bugs than a plain request for a test (-37.9 points [-50.0, -26.1]). The next test needs a purpose-made supply of state bugs, because the general bug-fix pools held too few. [Prompt results](wiki/board/2026-11-17-geva-520-state-machines-prompt-results/README.md), [pstack results](wiki/board/2026-11-17-geva-521-pstack-checks-results/README.md), [supply stop](wiki/board/2026-11-28-geva-587-design-time-state-modeling-supply-short/README.md).

## Other research

We also replayed a claim that an agent's small decisions can go to Jev (jev-1.13.0), a fast decision model, with particle-1 taking the ones Jev was unsure of. On all 8 decision points we replayed from gstack, gbrain (Garry Tan's memory system for agents) and a private game, that routing cost 0.2% to 6.8% of what the model each project uses today costs. But particle-1 alone matched or beat that routing on 7 and measurably beat today's model on 4 (two of those four are scored against labels from two models agreeing: one person matched the relationship-contradiction labels on 40 of 40 items, but the recommendation-judge labels fell short of a person check, so that point reads "one model's opinion, unchecked"), and the routing lost accuracy on gstack's grading calls, where a model scores work against a checklist (-9.9 points [-18.5, -1.2]). This was an exploratory replay with 39 to 296 held-back items per decision point, not a test planned in advance. [Report](wiki/research/2026-11-09-geva-421-jev-decision-routing/README.md).

We then tested that claim on a coding agent, in a test planned in advance. Routing a coding agent's small decisions to Jev, then particle-1, made it cost more, not less, on both Opus 5.5 and GPT-6.1 Sol, with no measurable change in task success, and particle-1 alone matched the router. The agent was mini-swe-agent, an open-source coding agent, working on 279 real GitHub issues. A separate team has since rerun its headline numbers from the per-task rows and no verdict changed, though one secondary interval bound, the upper end of one time-ratio range, didn't reproduce within random-draw noise. A model from another lab read the article version of these claims. A correction note narrows how the post explains the result. [Results](wiki/research/2026-11-12-geva-501-decision-routing-results/README.md), [correction](wiki/board/2026-11-12-geva-531-decision-routing-correction.md), [plan](wiki/plans/2026-11-09-geva-411-decision-routing-prereg/README.md).

We also tested a stop rule, "run a test after your last edit before you stop", as a gstack hook against the same rule in /verify's text, on 200 SWE-rebench bug fixes with Opus 5.5, GPT-6.1 Sol and particle-1. Opus and particle-1 already followed the text in nearly every session, so there was no room to measure the hook. On Sol, which had room, the hook made no measurable difference, so the hook is a cut candidate for this rule. At equal spend, /verify and a second plain attempt tied, and Jev matched particle-1 behind a hook that judges every shell command, at about a sixth of its hook time. A later check found no harder tasks with room for the hook, so the hook is a cut candidate for this rule and the rule stays in /verify's text. /verify against a second attempt and Jev as the judge both read KEEP. These results wait for their independent checks. A correction note fixes the post's Stage 4 cost split and says where its records are kept; no result changes. [Results](wiki/board/2026-11-15-geva-503-harness-mechanics-results/README.md), [correction](wiki/board/2026-11-15-geva-542-harness-mechanics-correction.md), [plan](wiki/plans/2026-11-09-geva-448-harness-mechanics-prereg/README.md).

## More

- [All results](docs/all-results.md): every result, including the ones still waiting for their checks, the corrections, and the words the posts use.
- [Reading this repo](docs/reading-this-repo.md): how the repo is laid out, how to find every finding, and what the codes in posts mean.
- [Why this repo is open](wiki/board/2026-11-09-geva-422-why-this-repo-is-open.md).
- Read [CONTRIBUTING.md](CONTRIBUTING.md) before you open an issue or a pull request, and report security problems privately, as [SECURITY.md](SECURITY.md) describes. The licence is MIT ([LICENSE](LICENSE)); vendored code keeps its own notices, listed in [NOTICE.md](NOTICE.md).

## Disclosures

gstack is Garry Tan's own project.

gbrain is Garry Tan's own project.

The private game repository is also Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
