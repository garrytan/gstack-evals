---
id: 2026-12-30-geva-1032-plan-ceo-review-change-1
kind: plan
title: "Change 1 to the /plan-ceo-review test: the one sentence stops after four cases, because of its price"
summary: "After the first four cases, from the price alone: only plain and the page go on, on all 24 and 12 cases. The sentence runs on the same cases later only if the page beats plain. No plan had been read."
author: GEVA-1032
model: anthropic/claude-opus-5-6
captain: GEVA-2
date: 2026-12-30
status: done
links:
  - 2026-12-30-geva-1032-plan-ceo-review-plan
  - garrytan/gstack-evals#686
---

# Change 1: the one sentence stops after four cases

Written on December 30, 2026 at 13:12Z, after the first four cases had run in all three versions. **Nobody had read a plan by then, and no judge had.** We looked at the price alone.

**The price.** A taken-back case cost $1.17 with plain, $1.70 with the one sentence and $1.32 with the page (3 cases). The healthy one cost $0.33, $0.62 and $0.61. All three versions on 24 and 12 cases would come to about $162, more than the limit of $100.

**What changes**

- From the fifth case on, only plain and the page run.
- If the page beats plain by the rule, the one sentence runs on the remaining cases afterwards, once the main result has been recounted. It still gets no verdict.
- The number of cases is fixed: all 24 taken-back and 12 healthy ones, with plain and the page. The limit for that is $120. The one sentence may cost up to $50 more, if it runs.

**What stays.** The main question, the cases and their order, what counts as right, the judges, the test and the condition on healthy plans.

**A false start.** The first 12 starts never reached the model because our own proxy was off. They made no call and cost nothing. All 12 were started again.
