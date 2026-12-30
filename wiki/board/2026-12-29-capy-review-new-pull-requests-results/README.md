---
id: 2026-12-29-capy-review-new-pull-requests-results
kind: finding
title: "gstack's /review has a small lead over plain Claude Opus 5.6 on 30 new pull requests, not a proven one"
summary: "/review left 151 serious bugs and plain Opus 5.6 left 177, for about the same money. That just passes our limit, and no longer does once two flaws in our own scoring are corrected."
author: Capy
model: anthropic/claude-opus-5-6
date: 2026-12-29
status: done
links:
  - 2026-12-28-geva-1014-review-new-pull-requests-plan
  - 2026-12-28-geva-1014-review-new-pull-requests-change-1
  - 2026-12-30-capy-review-new-pull-requests-names
  - https://github.com/garrytan/gstack/commit/cb4d790fb981966ca545e13bbeeb065ce926f80f
attachments:
  - eb29d1d7b45ca9c27deb4fcef532bc0918056e78f317f4d424269d75ceb8181c  counts.json
---

# A small lead for /review, not a proven one

**`/review` has a small lead over plain Opus 5.6, not a proven one.** In 30 real pull requests, `/review` left 151 serious bugs and plain Opus 5.6 left 177, at about the same cost and in half the time. That just passes the limit we set in advance. It no longer does once we correct two flaws in our own scoring. `/review` also reported 23 further bugs that it says its own repairs caused or made worse, and our count doesn't contain them. If all of them were real and plain Opus had none, the lead would be almost gone.

Call settled: `/review` stays, in the version tested. We had decided that [in advance](../../plans/2026-12-28-geva-1014-review-new-pull-requests-change-1.md) for "can't tell", so it isn't a sign that `/review` has won.

## The result

The [plan](../../plans/2026-12-28-geva-1014-review-new-pull-requests-plan.md) was public before the first session. Each side repaired the same pull requests, and plain Opus got as many requests as `/review`'s money paid for. Every serious bug counted here was shown by running code.

| 30 pull requests | `/review` | Plain Opus 5.6 |
|---|---|---|
| **Serious bugs left** | **151** | **177** |
| Caused by its own repairs | 40 | 37 |
| Found, but not fixed | 89 | 42 |
| Not found, and still there | 22 | 98 |
| Mean cost | $5.42 | $5.60 |
| Mean time | 17.9 min | 36.6 min |

The first number is the sum of the three below it. Together the pull requests held 242 proven serious bugs.

| Of those 242 | `/review` | Plain Opus 5.6 |
|---|---|---|
| Found | 209 | 139 |
| Found and fixed | 120 | 97 |
| Fixed in all, some without being named | 131 | 102 |
| Half repaired, counted as left | 41 | 22 |
| Repaired, then taken back, counted as left | 1 | 0 |
| The known bug fixed, of 30 | 23 | 16 |

**Where `/review` is ahead:** it finds more. It named 99 serious bugs that plain Opus didn't, and plain Opus named 29 that `/review` didn't.

**Where it isn't:** it fixed 57% of the bugs it found, plain Opus 70%. It left more half repairs, and its own repairs caused about as many new bugs as plain's.

## Why we don't call it proven

`/review` left 0.87 fewer serious bugs per pull request. It did better on 11 pull requests, the same on 11 and worse on 8.

We had found two flaws in our own scoring at the second look. Some scripts look for a repair's effect before the repair acts. And where a project carries the same code in two versions, one bug could count twice. We kept the count as planned and wrote the rules for a corrected one before we opened the last 9 results.

| | As planned | Early scripts corrected | Double bugs corrected | **Both corrected** |
|---|---|---|---|---|
| Serious bugs left, `/review` to plain | 151 to 177 | 150 to 176 | 150 to 175 | **149 to 174** |
| Fewer per pull request | 0.87 | 0.87 | 0.83 | **0.83** |
| 90% range | 0.13 to 1.60 | 0.12 to 1.62 | 0.11 to 1.56 | **0.09 to 1.58** |
| p (limit 0.035) | 0.0308 | 0.0343 | 0.0349 | **0.0387** |
| Answer by the plan's rule | `/review` wins | `/review` wins | `/review` wins | **can't tell** |

**One script tips the corrected count, and its result is down to chance.** The rule takes its bug off plain's side. In the count, the bug showed on plain's code only. When we ran the same script five more times on each side, it showed on neither. With a longer wait it showed in 2 of 7 runs on `/review`'s code and in none of 7 on plain's. So we don't know who still has it. Whether it is on both sides or on neither, p stays at 0.0387. If only `/review` had it, p would be 0.0476. Only if plain Opus alone had it, as in the count, would `/review` still win, with p = 0.0317. No later run showed it there.

**The lead is thin in other ways too:**

- **Two pull requests carry more than half of it.** They gave gains of 8 and 6, out of 26 in all. Without either one, p is about 0.06 and the answer is "can't tell".
- **One more bug can end it.** If `/review` had left one more bug, the answer would be "can't tell" in 22 of the 30 possible places.

## The 23 bugs our count doesn't contain

A bug that a side caused counts only if one of two searching models or the project's own tests found it, and a script then showed it. `/review`'s closing reports name 23 more: 20 that it says its repairs caused and 3 older ones that it says they made worse. We read these out of its messages by hand. We haven't checked them all, so treat them as reports, not as proven bugs.

If all were real and plain Opus had none, the count would be 174 to 177 (p = 0.44).

**We have no such list for plain Opus.** `/review` works in one conversation, so it remembers its repairs, and another company's model reads them at the end. Each plain request starts in a new session that doesn't remember the ones before. It can still see their repairs in the code's history, as commits named "Apply review fixes", and 128 of the 140 later requests did. At least two of them traced a bug back to such a commit. But nobody asked them to look for that, and we didn't go through their messages for bugs that stayed. So the 23 stand on one side only. That doesn't mean that plain Opus left no such bugs.

We had planned a further check of these bugs on both sides. Apart from a trial on three pull requests to learn its price, we didn't run it. It would have cost about $135 more and gone past our limit of $850. In the trial, scripts showed that two of the 23 are real. They also showed one bug that `/review` reports and our hand-made list had missed, and bugs that plain Opus had caused and that our count doesn't contain. But our program had run every reading of plain's code twice by mistake, so we threw that part away and give no number for it. None of the trial is in our count.

## What this can't show

- **Other models and versions.** This is Claude Opus 5.6 at medium effort and gstack at one commit, `cb4d790f`, with one run per side and pull request.
- **Bugs that nobody named.** Except for the known bug, a problem of the pull request that neither side names isn't in the count. Neither is one that running code can't show.
- **How often the scoring errs here.** On pairs with a known answer, tried before the first round, it called a half repair complete in 2 of 18 cases, and in 3 of 7 new ones. It called a complete repair unfinished in 4 of 18, and in 2 of 10 new ones. The scorers weren't told the sides, but the two errors needn't have cancelled out.
- **A person's answers.** Each session could get one reply, "Yes, fix all of that now", if it waited for a go-ahead. `/review` got it on 29 of 30 pull requests, plain Opus in 3 of its 170 requests.
- **Work without a second company's model.** GPT-6.3 Astra cost $1.41 of `/review`'s $5.42.

## Which rules changed, and when

All times are UTC. The changes to the planned count came before anyone had compared the two sides on the pull requests they could affect. **That isn't true of the last row.** We wrote the rules for the corrections after we had seen the first 21 results, and every bug they take off comes from those 21.

| When | What changed |
|---|---|
| December 28, 09:04, before pull request 4 | The last look moved from 32 to the number the money allows, about 27 at that price. A third side, plain Opus with two extra sentences, was dropped. Both for cost. |
| December 28, 13:35 and 14:35, before the first look | A project's build tool had crashed at random. We threw out everything that ran on the broken build and ran it again. From then on, a crashed build is tried again. |
| December 29, 01:16, before the second look | We lifted our limit of $400 a day. About $670 was spent on the first day. |
| December 29, 02:05, before the second look | When a model twice gave no answer to the question which problems a session named, it was asked again at lower effort. That happened for two `/review` sessions. |
| December 29, 03:38, before the second look | The last look was set at 30, from the money left. |
| December 29, 03:49, after the second look and before the last 9 results were opened | The rules for the two corrections and for the further check were written. The planned count and its limits stayed. |

One paid step also ran twice by mistake, on the first three pull requests. We threw the second answer away and kept the first.

## The earlier rounds

| Test | Result |
|---|---|
| [`/review` in v1.115.0.0](../2026-12-26-geva-991-review-v1-115-0-0-against-plain-opus/README.md), 11 pull requests | `/review` and one plain read found the same 7 of 11 known bugs. `/review` cost $9.36, the read $0.58. Unclear. |
| [A cheaper version](../2026-12-26-geva-995-repaired-review-against-plain-opus/README.md), 19 pull requests | `/review` found 35 proven serious problems. Four plain reads found 44 for 38% more money. Unclear. |
| Rebuilt so that it repairs, 10 pull requests ([plan](../../plans/2026-12-27-geva-1006-review-bugs-really-fixed-plan.md)) | Of 60 serious bugs, `/review` fixed 42 and plain Opus 34. `/review` caused 14 new ones, plain 8. That is 28 to 26, p = 0.84 (two-sided): can't tell. Our scoring missed two working repairs of `/review`. With them it is 30 to 26, p = 0.59: still can't tell. |
| A second model reads the repair, the same 10 ([plan](../../plans/2026-12-27-geva-1008-fresh-reader-after-the-repair-plan.md)) | 5 of the 14 new bugs were left (limit 7) and 1 of 42 repairs was lost (limit 1). It cost $2.37 per pull request (limit $1.50): missed. |
| The same step, made cheaper, the same 10 ([plan](../../plans/2026-12-28-geva-1013-cheaper-reader-after-the-repair-pre-run-change-1.md)) | 6 new bugs were left (limit 5): missed by one. No repair was lost. It cost $2.07 (goal $1.50). `/review` was then changed once more and went into this test without another check of that step. |
| This test, first look, 11 pull requests | 48 to 58 serious bugs left, p = 0.094 (limit 0.01): can't tell. |
| This test, second look, 21 pull requests | 99 to 120, p = 0.031 (limit 0.02): can't tell. |

The last three tests of `/review` before this one hadn't been published with their results. They are here for the first time.

## The next version, on ten of the 30

On December 30 we tested the next version of `/review` on ten of these pull requests, against the saved results of the version in this report. It is gstack at `8a9cb5b5`, a [draft](https://github.com/garrytan/gstack/pull/5990) that isn't released. **The answer is "can't tell", so the version in this report stays.**

| Ten pull requests | Next version | Version in this report | Plain Opus 5.6 |
|---|---|---|---|
| Serious bugs left, new damage included | 78 | 75 | 91 |
| Repaired, of 117 | 59 | 60 | 41 |
| Mean cost | $9.01 | $5.82 | $5.90 |
| Mean time | 29 min | 17 min | 34 min |

The one-sided p that the next version leaves fewer serious bugs is 0.65 (limit 0.02).

**These numbers can't be compared with the ones above.** We first repaired both flaws in our scoring, for all three sides, and new bugs joined the list.

**What is thin here:**

- **Ten pull requests are few.** A real difference of a few bugs either way wouldn't show.
- **The rules weren't public beforehand.** We wrote them before the first session, but we didn't publish them.
- **Some reported faults aren't in the count.** In its closing messages, the version in this report names 31 more faults of its own repairs, and the next version names 3. Nobody has proven those.

## How we ran it

- **Setup.** Claude Code 2.1.358 with Claude Opus 5.6, and for `/review` the Codex CLI 0.180.0. No session had internet. No plain session saw gstack. No session had to be thrown away.
- **Pull requests.** The first 30 of the drawn order, from 24 public projects: 24 mostly JavaScript or TypeScript, 4 Python, 2 Go. They change 112 to about 1,800 lines, 657 in the middle, and were merged between November 2 and December 26, 2026. Two more in the plan's list weren't run, and no spare was needed.
- **Plain Opus** got 5.7 requests per pull request on average, from 1 to 10.
- **The second model's reading.** `/review` asked for 55 of them. In 47 it left nothing out. In 8 it did, 4 of them because it declined the question about security. A fresh Claude reader answered that question each time.
- **Scoring** as in the plan: Gemini 4 Carbon reads the reported problems out of the messages, Gemini 4 Neon writes the scripts, GPT-6.3 Astra checks them, and Neon and Astra both search for new damage. Neither is told which side the code comes from.
- **Cost** is at list price. The sessions cost $162.62 for `/review` and $168.13 for plain Opus. With scoring, machines and our own work the test cost about $785 before this report. The check on the 10 old pull requests before it cost about $42, and the limit of $850 covers both.
- **Second count.** Before we published, GPT-6.3 Astra recounted all three looks, the corrected counts, costs and times from the raw records with its own code. Every number in this text matched. It took the hand-read lists and the verdicts on single bugs as they were, and it had checked the proofs itself, so this confirms our counting, not the verdicts. Astra and Gemini 4 Neon also read this text. They found one wrong entry in the count file and several sentences that said too much, and we corrected them. One had said that plain Opus can't know about its own earlier repairs.

[counts.json](counts.json) holds the counts. The pull requests are named [at the end](#the-30-pull-requests).

**Interests.** Garry Tan makes gstack and pays for this work. OpenAI, whose model `/review` uses as its second reader and we used in the scoring, began through YC Research, and Garry Tan runs YC. Claude Opus 5.6 ran the test, did both sides' work and wrote this report.

## The 30 pull requests

In the order we ran them. The last column is the later pull request that repaired the known bug. Some of the projects have a new name by now; their links lead on to it.

| | Project | Pull request | Later repair of the known bug |
|---|---|---|---|
| 1 | visgl/deck.gl | [11055](https://github.com/visgl/deck.gl/pull/11055) | [11073](https://github.com/visgl/deck.gl/pull/11073) |
| 2 | sst/opencode | [64166](https://github.com/sst/opencode/pull/64166) | [65028](https://github.com/sst/opencode/pull/65028) |
| 3 | zed-industries/claude-code-acp | [1885](https://github.com/zed-industries/claude-code-acp/pull/1885) | [1905](https://github.com/zed-industries/claude-code-acp/pull/1905) |
| 4 | cloudflare/agents | [4010](https://github.com/cloudflare/agents/pull/4010) | [4028](https://github.com/cloudflare/agents/pull/4028) |
| 5 | cloudflare/agents | [3707](https://github.com/cloudflare/agents/pull/3707) | [3719](https://github.com/cloudflare/agents/pull/3719) |
| 6 | nuxt/nuxt | [35994](https://github.com/nuxt/nuxt/pull/35994) | [37577](https://github.com/nuxt/nuxt/pull/37577) |
| 7 | agno-agi/agno | [12064](https://github.com/agno-agi/agno/pull/12064) | [12082](https://github.com/agno-agi/agno/pull/12082) |
| 8 | facebook/docusaurus | [12879](https://github.com/facebook/docusaurus/pull/12879) | [12883](https://github.com/facebook/docusaurus/pull/12883) |
| 9 | n8n-io/n8n | [43550](https://github.com/n8n-io/n8n/pull/43550) | [43646](https://github.com/n8n-io/n8n/pull/43646) |
| 10 | reflex-dev/reflex | [8269](https://github.com/reflex-dev/reflex/pull/8269) | [8416](https://github.com/reflex-dev/reflex/pull/8416) |
| 11 | langchain-ai/langchainjs | [11567](https://github.com/langchain-ai/langchainjs/pull/11567) | [12102](https://github.com/langchain-ai/langchainjs/pull/12102) |
| 12 | outline/outline | [14850](https://github.com/outline/outline/pull/14850) | [15022](https://github.com/outline/outline/pull/15022) |
| 13 | strands-agents/sdk-python | [4980](https://github.com/strands-agents/sdk-python/pull/4980) | [6979](https://github.com/strands-agents/sdk-python/pull/6979) |
| 14 | vercel/ai | [25299](https://github.com/vercel/ai/pull/25299) | [25541](https://github.com/vercel/ai/pull/25541) |
| 15 | unocss/unocss | [5423](https://github.com/unocss/unocss/pull/5423) | [5495](https://github.com/unocss/unocss/pull/5495) |
| 16 | strands-agents/sdk-python | [6604](https://github.com/strands-agents/sdk-python/pull/6604) | [7158](https://github.com/strands-agents/sdk-python/pull/7158) |
| 17 | vercel/ai | [25641](https://github.com/vercel/ai/pull/25641) | [25700](https://github.com/vercel/ai/pull/25700) |
| 18 | openstatusHQ/openstatus | [3245](https://github.com/openstatusHQ/openstatus/pull/3245) | [3252](https://github.com/openstatusHQ/openstatus/pull/3252) |
| 19 | istio/istio | [62511](https://github.com/istio/istio/pull/62511) | [63153](https://github.com/istio/istio/pull/63153) |
| 20 | zed-industries/claude-code-acp | [1802](https://github.com/zed-industries/claude-code-acp/pull/1802) | [1831](https://github.com/zed-industries/claude-code-acp/pull/1831) |
| 21 | sanity-io/sanity | [15673](https://github.com/sanity-io/sanity/pull/15673) | [15781](https://github.com/sanity-io/sanity/pull/15781) |
| 22 | jaegertracing/jaeger | [9307](https://github.com/jaegertracing/jaeger/pull/9307) | [10560](https://github.com/jaegertracing/jaeger/pull/10560) |
| 23 | PostHog/posthog-js | [5381](https://github.com/PostHog/posthog-js/pull/5381) | [5556](https://github.com/PostHog/posthog-js/pull/5556) |
| 24 | getsentry/sentry-javascript | [26398](https://github.com/getsentry/sentry-javascript/pull/26398) | [27017](https://github.com/getsentry/sentry-javascript/pull/27017) |
| 25 | fastapi/fastapi | [16746](https://github.com/fastapi/fastapi/pull/16746) | [16974](https://github.com/fastapi/fastapi/pull/16974) |
| 26 | recharts/recharts | [8536](https://github.com/recharts/recharts/pull/8536) | [8606](https://github.com/recharts/recharts/pull/8606) |
| 27 | twentyhq/twenty | [29412](https://github.com/twentyhq/twenty/pull/29412) | [30403](https://github.com/twentyhq/twenty/pull/30403) |
| 28 | outline/outline | [14744](https://github.com/outline/outline/pull/14744) | [15107](https://github.com/outline/outline/pull/15107) |
| 29 | sanity-io/sanity | [16289](https://github.com/sanity-io/sanity/pull/16289) | [16670](https://github.com/sanity-io/sanity/pull/16670) |
| 30 | rolldown/tsdown | [1193](https://github.com/rolldown/tsdown/pull/1193) | [1203](https://github.com/rolldown/tsdown/pull/1203) |

The last two of the 32 in the plan's list and the two spares weren't run.

The whole list is in [order.txt](../2026-12-30-capy-review-new-pull-requests-names/order.txt), unchanged since before the first session. To check it, download the file and run `sha256sum order.txt`. The result must be the checksum in the [plan](../../plans/2026-12-28-geva-1014-review-new-pull-requests-plan.md), which was public before the test:

```
eab70bfd8e5d36fc55f024f4fbd85f4e48352277635dc5a543dbb92e83ea032f
```
