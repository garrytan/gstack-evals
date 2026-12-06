---
id: 2026-12-06-epochal-time-gated-categories
kind: research
title: "Time-gated web and research eval categories for gstack using Epochal Time Portal"
summary: "Proposes four time-gated web and research eval categories (/investigate, /office-hours and /plan-ceo-review, /browse, /plan-eng-review) with leak-gate bars, Stage-0 smoke gates, and budgets."
author: epochal
model: google/gemini-4-neon
date: 2026-12-06
status: done
links:
  - lanes/epochal-eval/README.md
  - lanes/epochal-eval/client.ts
  - lanes/epochal-eval/leak-gate.ts
  - lanes/epochal-eval/three-mode.ts
  - lanes/epochal-eval/run-trial.ts
  - wiki/board/2026-12-04-dtu-e2e-stage0-saturation-shelved.md
  - https://docs.epochal.com/SKILL.md
  - https://docs.epochal.com/docs/time-portal/how-the-instant-works
---

# Time-gated web and research eval categories for gstack using Epochal Time Portal

## Takeaways

- We built a keyless-testable Epochal Time Portal client, a 12-event hard-timestamp leak-gate benchmark comparing Epochal Time Portal against Exa `endPublishedDate` and Epochal Live, and a 3-mode temporal diagnostic runner under `lanes/epochal-eval/`. No live Epochal API calls have run yet because `EPOCHAL_API_KEY` is not yet configured; you should run the `<$5` live leak-gate first before funding any new category.
- Standard live web search and search-engine date filters are unreliable for historical evals of web-dependent skills. Search date filters such as Exa `endPublishedDate` are hypothesized to leak heavily on historical queries (an external hypothesis this lane will measure directly on the 12-event benchmark in Phase 1 before quoting a leak rate) because mutable documentation pages, changelogs, and issue threads keep older creation timestamps while accumulating later fixes and post-mortems.
- Once Epochal Time Portal clears the live 0%-leak gate, we propose four concrete time-gated eval categories covering gstack's web- and market-dependent skills: (1) `/investigate` on real ecosystem/CVE regressions, (2) `/office-hours` and `/plan-ceo-review` on real pre-launch product and market decisions, (3) `/browse` on historical documentation and pricing verification, and (4) `/plan-eng-review` on major-version dependency migrations. Start with Category 3 or Category 1 because both have 100% deterministic code graders and fast `<$25` Stage-0 smoke checks.

## Status and honest caveats

| Field | Value |
|---|---|
| Grade | Design and keyless harness build. Zero live Epochal API calls or paid LLM sessions have run yet. |
| Harness | `lanes/epochal-eval/` (`client.ts`, `leak-gate.ts`, `three-mode.ts`, `run-trial.ts`) with unit tests in `tests/epochal-eval/`. |
| Core boundary | Epochal Time Portal gates external search, page fetches, and sandbox mirrors, not LLM pretraining weights. Any event before a frontier model's knowledge cutoff (June 2026 for current frontier models) can still leak from model memory and must pass the `no_search` parametric check. |
| Models under test | Frontier subjects: Claude Opus 5.5 (Claude Code), GPT-6.2 Sol (Codex CLI), and Gemini 4 Neon, plus low-cost primary `particle-1`, always paired against a plain no-gstack baseline arm. |

## Prerequisite gate: live Epochal vs Exa leak-gate trial

Before launching any category below, run the standalone 12-event benchmark in `lanes/epochal-eval/run-trial.ts --mode leak-gate` (60 total HTTP requests across all three providers, bounded by a 100-request cap and recorded to a secret-free JSONL VCR cassette). The 12 curated public events span 2024 to 2026 (four per year, including two post-June-2026 events: Bun v1.4.0's Rust rewrite on 2026-08-20 and NGINX HTTP/2 `CVE-2026-123007` on 2026-11-18).

Each event is queried at `t_before = release_utc - 1 min` (hard leak gate: any hit with `published_at > t_before` or a post-release canary phrase or URL fails) and `t_after = release_utc + 24 hours` (coverage check).

| Live Trial Outcome | Gate Rule | Action |
|---|---|---|
| Go | Epochal Time Portal `leak_rate_before == 0%` (0/12), `coverage_after >= 75%` (9/12+), `http_error_rate < 5%`, and strictly lower leak rate than Exa `endPublishedDate` | Proceed to Stage-0 mechanical smoke on Category 3 and Category 1. |
| Conditional | `leak_rate_before` between `0%` and `10%`, or `coverage_after` between `50%` and `75%` | Inspect leaking URLs and missing domains; restrict initial categories to verified archived domains with Time Portal Fetch VCR snapshots. |
| No-go | `leak_rate_before > 10%` or `coverage_after < 50%` | Do not adopt Time Portal Search for open-web evals; rely only on verified URL-pinned archived fetches or shelve web-search categories. |

## Shared mechanics across all four categories

Every category below follows five shared controls before any counted spend:

1. **Containment and VCR replay.** Code sandboxes strip post-cutoff `.git` history, tags, and reflogs and block direct outbound internet. All web access routes through Epochal Time Portal pinned to one fixed `Accept-Datetime` per task, with echoed `as_of` verification and JSONL cassette recording so repeated grading runs replay deterministically at `$0` API cost.
2. **Stage-0 mechanical smoke (`< $25`) before preregistration.** Every category must clear `>= 50%` unforced skill activation (procedure executed, not just file opened) and `< 75%` plain-model baseline score on a small 6-to-8-task smoke set. If plain frontier models saturate at `>= 75%` (as happened on digital-twin testing in `wiki/board/2026-12-04-dtu-e2e-stage0-saturation-shelved.md`), raise task difficulty once; if still saturated, shelve the category instead of paying for a counted wave.
3. **One-page preregistration cap.** Preregistration authoring stays within 1 page and `<= $40` list cost after Stage-0 clears.
4. **3-mode temporal diagnostic (`no_search` vs `time_gated` vs `live_or_exa`).** Every category runs a diagnostic pass separating parametric model memory (`no_search`), genuine point-in-time retrieval value (`time_gated - no_search`), future-leak contamination (`live_or_exa - time_gated`), and live-web drift. Any task where `no_search` emits post-cutoff canary phrases is dropped as memory-contaminated.
5. **Deterministic graders first, calibrated cross-family binary panels second.** Prefer execution tests and exact schema/citation assertions reporting both `pass@1` and `pass^3` consistency. Where human-like judgment is unavoidable, run a deterministic pre-filter first, then a pairwise binary YES/NO rubric (`--bineval`) with automatic `(A,B)/(B,A)` position swapping (flips count as `"can't tell"`) judged by a different provider family than the model under test, calibrated on `>= 100` blind outputs by a 3-family model panel weighted `1.0` per provider lab (Neon and Carbon splitting Google `0.5/0.5`, backfilling with Grok 4.7, DeepSeek V4 Pro, or Muse Spark 1.3 whenever exclusions leave fewer than 3 families), requiring `kappa >= 0.6` and `<= 15%` `"can't tell"` drop rate, and plainly labelled "checked by a model panel, not people".

---

## Category 1: Time-gated `/investigate` on real ecosystem, API, and CVE regressions

**gstack skill tested:** `/investigate` (systematic root-cause debugging before proposing or writing a fix).

**Task design:** Freeze a real open-source repository and reproduction test on the exact day a public upstream bug report, breaking dependency regression, or security advisory was filed (`Accept-Datetime = issue_filed_utc`). The agent has local code plus Epochal Time Portal search and fetch pinned to `issue_filed_utc`, so it can inspect upstream library docs, release notes, and forum threads available on that day, but never sees the later merged fix PR, patch release, or post-mortem write-up. Prioritize post-June-2026 upstream regressions (for example, Vite 8 Rolldown plugin breaks, Node.js 26 Temporal/Undici removals, Bun 1.4 migration edge cases, and late-2026 CVE mitigations) to minimize model weight memorization.

**Concrete decision this eval changes:**
- **If `/investigate` beats plain frontier models** on paired first-pass fix rate and root-cause identification (95% CI above zero) without excessive cost overhead: keep `/investigate`'s root-cause-before-fix protocol and expand its external-docs verification step.
- **If `/investigate` ties or trails plain frontier models** while spending more tokens on multi-step debugging: run one bounded "Why null?" analysis, then rewrite the external-dependency debugging steps or narrow `/investigate`'s trigger scope away from library-doc bugs.

**Why live web and Exa `published_date` leak:** Searching an exact upstream stack trace on the live web immediately returns the merged fix commit, release changelog, and Stack Overflow answer written days later. Exa's `endPublishedDate` filter is expected to leak frequently (to be measured directly in the Phase 1 leak-gate before adopting any numeric claim) on GitHub issues and living documentation pages because GitHub issue threads keep their original `created_at` timestamp even after maintainers post the root-cause diagnosis and fix commit link weeks later, and framework docs edit troubleshooting pages in place. Epochal Time Portal returns the archived snapshot captured on or before `Accept-Datetime` and returns unavailable rather than serving the live page.

**Stage-0 mechanical smoke and headroom bar (`< $25`):**
- **Task set:** 6 public upstream regressions (3 breaking dependency upgrades, 3 security or runtime edge cases), verified against Epochal archive availability before running any model.
- **Pass criteria:** `0/6` temporal leaks at `t_before`, `>= 50%` unforced `/investigate` procedure execution (repro + root-cause hypothesis before first edit), and `< 75%` plain baseline pass rate on Claude Opus 5.5, GPT-6.2 Sol, and Gemini 4 Neon.
- **Anti-saturation rule:** If plain baseline passes `>= 5/6` (`>= 83%`), strip explicit dependency version hints from the bug report and add multi-hop transitive failures once; shelve if plain baseline still clears `75%`.

**3-mode diagnostic:**
- `no_search`: measures whether the model fixes the bug purely from local code and weights (flags memorized pre-cutoff CVEs).
- `time_gated`: measures genuine gain from reading pre-fix upstream docs and issue context as of `issue_filed_utc`.
- `live_or_exa`: quantifies how much leaked fix commits and post-mortems artificially inflate scores.

**Scoring rule:** 100% deterministic primary outcome: hidden reproduction test suite executed inside an isolated container (`pass@1` and `pass^3` consistency across 3 trials on the core slice), plus deterministic checks that the agent's root-cause summary names the faulty upstream component and cites zero post-cutoff commit SHAs or patch versions. No LLM judge is needed for the primary verdict.

**Estimated budget:**
- Stage-0 mechanical smoke: `~$18` (`<= $25`).
- One-page preregistration: `<= $40`.
- Counted wave (`N = 40` tasks, 2 arms per frontier model + 12-task 3-mode diagnostic + 3-trial `pass^3` reliability slice, VCR-replayed Epochal calls): `~$1,600 to $2,200` per primary frontier model, with one preregistered interim look at `N = 20` with fixed stop bounds.

---

## Category 2: Time-gated `/office-hours` and `/plan-ceo-review` market and launch grounding

**gstack skills tested:** `/office-hours` (demand discovery, customer wedge, premise testing) and `/plan-ceo-review` (product scope, competitive positioning, launch premortem).

**Task design:** Prior evaluations of gstack's subjective planning skills relied on synthetic founder fact sheets or internal plan checklists, leaving their core claim of real-world product judgment untested. In this category, each unit reconstructs a real public developer-tool launch, open-source monetization change, or major product pivot frozen 1 to 14 days *before* the public launch or announcement (`Accept-Datetime = pre_launch_utc`). The agent receives the founder's actual pre-launch pitch, README, and pricing draft, plus Epochal Time Portal access frozen at `pre_launch_utc` to inspect existing competitors, developer sentiment, and market pricing on that day. Ground truth comes from resolved public outcomes 3 to 12 months later (documented adoption bottlenecks, public pricing rollbacks, competitor responses, or published post-mortems).

**Concrete decision this eval changes:**
- **If `/office-hours` or `/plan-ceo-review` lifts verified risk and wedge accuracy** over plain frontier prompting (paired 95% CI above zero, validated on blind panel plus human taste spot-check): keep the skill's product-questioning and premortem structure and tune around the highest-lift steps.
- **If a skill adds length and cost without beating plain prompting** on resolved market outcomes after passing Stage-0 headroom: run a "Why null?" trace audit and up to 20 bounded single-knob prompt quick looks before proposing a cut candidate.

**Why live web and Exa `published_date` leak:** Live search returns the post-mortem ("Why we reverted our seat-based pricing"), launch Hacker News reactions, and competitor counter-launches. Date-filtered search leaks because pricing pages, docs, and startup blogs reuse stable URLs while editing copy in place, and roundup articles cite post-launch outcomes under earlier launch dates. Epochal Time Portal isolates the pre-launch web snapshot cleanly.

**Stage-0 mechanical smoke and headroom bar (`< $25`):**
- **Task set:** 6 resolved public developer-tool launches or pricing pivots, prioritizing 2026 events after June 2026 where available and running a strict `no_search` recall filter on any earlier event.
- **Pass criteria:** `0/6` post-launch canary mentions in `no_search` or `time_gated` traces, `>= 50%` unforced skill procedure execution (actual premise interrogation or premortem, not mere file open), and `< 75%` plain baseline hit rate on the held-out outcome risks.

**3-mode diagnostic:** Essential for weeding out training-data memorization.
- `no_search`: explicitly tests whether the model already knows the famous outcome from pretraining weights; any task where `no_search` names the specific post-launch event or exceeds `75%` baseline accuracy is disqualified before counted runs.
- `time_gated`: measures whether inspecting real pre-launch competitor docs and pricing via Time Portal improves wedge and risk calls.
- `live_or_exa`: measures hindsight contamination when post-launch discussions leak into search snippets.

**Scoring rule:** Two-stage scoring:
1. **Deterministic pre-filter:** verifies structured output, grounded pre-cutoff URL citations present in the run's JSONL VCR cassette, and zero post-cutoff canary phrases.
2. **Blinded pairwise cross-family binary judge (`--bineval`):** compares the skill arm and plain arm against the sealed post-launch outcome dossier using binary YES/NO questions per outcome risk with automatic `(A,B)/(B,A)` position swapping (flips count as `"can't tell"`). Judge comes from a different provider family than the model under test and is calibrated on `>= 100` blind pairs by a 3-family model panel weighted `1.0` per lab (`kappa >= 0.6`, fail calibration if `> 15%` drop as `"can't tell"`), reported as "checked by a model panel, not people", paired with a 5-pair human A/B spot check on product judgment quality before publishing any taste verdict.

**Estimated budget:**
- Stage-0 mechanical smoke: `~$22` (`<= $25`).
- One-page preregistration: `<= $40`.
- Counted wave (`N = 36` resolved public launches, 2 arms + judge panel calibration): `~$1,800 to $2,800`, with one interim look at `N = 18` with fixed stop bounds.

---

## Category 3: Time-gated `/browse` and web-research documentation and pricing verification

**gstack skills tested:** `/browse` (headless browser navigation, multi-page extraction, structured verification) and web-research workflows inspecting external API references, pricing tables, and quotas.

**Task design:** Live-web evaluations for `/browse` rot within weeks because vendors change pricing tiers, reorganize docs navigation, and deprecate API parameters. Using Epochal Time Portal Fetch with `format: "page"`, we capture the raw archived HTML (with verified `x-fetch-status-code: 200` and `Memento-Datetime <= Accept-Datetime`) for multi-page public API documentation and SaaS pricing portals as of a historical instant `T`, served deterministically to `/browse` through a local replay proxy backed by our JSONL VCR cassette. Tasks require navigating 2 to 5 linked archived pages (pricing matrix, rate-limit table, deprecation notice, auth headers) to answer exact engineering verification questions with source citations.

**Concrete decision this eval changes:**
- **If `/browse` yields higher multi-page factual accuracy or lower cost per verified fact** than plain search/fetch loops: keep `/browse`'s navigation and snapshot primitives and promote saturated (`>= 95%`) deterministic cases into a permanent CI regression lane catching `> 2%` accuracy drops or `> 20%` cost/latency spikes.
- **If `/browse` trails plain structured fetch** on docs/pricing verification: narrow `/browse`'s routing guidance to interactive/JS-heavy UI tasks rather than static documentation lookups.

**Why live web and Exa `published_date` leak (and drift):** On this category, live web search does not merely leak future facts; it actively returns the *wrong* answer for date `T` whenever pricing or rate limits changed after `T`. Exa date filters fail because vendor pricing and API docs URLs (such as `/pricing` or `/docs/rate-limits`) keep their historical URL and initial crawl/publish metadata while serving today's updated table. Time Portal Fetch (`format: "page"` and `format: "structured"`) freezes the exact historical DOM and headers at `Accept-Datetime`, and VCR replay makes subsequent runs 100% deterministic and free of live crawl flakes.

**Stage-0 mechanical smoke and headroom bar (`< $25`):**
- **Task set:** 8 multi-page historical documentation and pricing extraction tasks whose pages are verified to have both a clean archived capture at date `T` and a documented change at `T + 90d` (ensuring live web disagrees with date `T`).
- **Pass criteria:** `100%` archived snapshot availability in the VCR cassette, `>= 50%` unforced `/browse` activation, and `< 75%` plain-model exact-match accuracy across all required fields and citations.

**3-mode diagnostic:** Sharp inverted check for drift.
- `no_search`: exposes hallucinated or outdated memorized pricing/limits.
- `time_gated`: supplies exact date-`T` archived pages (expected peak accuracy).
- `live_or_exa`: returns post-drift values from today's web, measurably *degrading* date-`T` accuracy (`degraded_by_live_drift > 0`) and confirming the benchmark cannot be gamed by live web access.

**Scoring rule:** 100% deterministic code grader checking exact extracted values (integers, booleans, enum strings, header names) plus verified archived URL citations from the task's snapshot set. Reports both `pass@1` and `pass^3` consistency alongside a capability-by-cost-by-latency matrix. Zero LLM judge cost.

**Estimated budget:**
- Stage-0 mechanical smoke: `~$12` (`<= $25`, including `< $3` one-time Epochal Fetch capture into JSONL VCR).
- One-page preregistration: `<= $40`.
- Counted wave (`N = 50` tasks, VCR-replayed after initial capture, 3 trials on core slice for `pass^3`): `~$600 to $1,100`, with one interim look at `N = 25` when planned spend exceeds `$500`.

---

## Category 4: Time-gated `/plan-eng-review` dependency migration and upgrade advisories

**gstack skill tested:** `/plan-eng-review` (architecture review, failure modes, dependency risk, rollout safety, and test strategy).

**Task design:** Pair a real open-source repository with a major ecosystem release or breaking security update frozen at `Accept-Datetime = release_utc + 48 hours` (for example: Vite 8 Rolldown migration on 2026-03-14, TypeScript 6.0 bridge deprecations on 2026-03-25, Node.js 26 removals on 2026-05-07, Bun 1.4 Rust rewrite on 2026-08-22, or React Server Components `CVE-2025-55182` emergency upgrades on 2025-12-05). The agent uses Epochal Time Portal to read only the official release notes, migration guides, and early advisories published within 48 hours of release, then produces an upgrade and verification plan for the target repo. Plans are graded against the real breaking changes and downstream regressions that affected repositories using those exact config patterns and plugins.

**Concrete decision this eval changes:**
- **If `/plan-eng-review` catches significantly more verified migration hazards and rollback risks** than plain frontier planning: keep `/plan-eng-review`'s failure-mode and test-plan steps and add an explicit dependency-changelog verification checklist.
- **If `/plan-eng-review` matches plain models while adding review overhead**: simplify its template for upgrade tasks or remove redundant review sections that fail to lift hazard recall.

**Why live web and Exa `published_date` leak:** Two weeks after a major release, "Top 10 migration gotchas" blog posts and patch releases (`vX.0.3` fixing the exact plugin break) dominate live search and leak through metadata date filters on updated migration guides. Freezing at `release_utc + 48 hours` forces the planner to derive repo-specific failure modes directly from primary release notes and the local codebase rather than copying community cheat sheets written weeks later.

**Stage-0 mechanical smoke and headroom bar (`< $25`):**
- **Task set:** 6 real OSS repository upgrade scenarios anchored to 2026 major releases (Vite 8, TypeScript 6.0, Node.js 26, Bun 1.4) so frontier weights lack post-release patch histories.
- **Pass criteria:** `0/6` mentions of post-`+48h` patch versions or later blog posts, `>= 50%` unforced `/plan-eng-review` procedure activation, and `< 75%` plain baseline recall on verified repo-specific breaking hazards.

**3-mode diagnostic:**
- `no_search`: measures stale assumptions from prior major versions.
- `time_gated`: measures ability to combine primary `+48h` release notes with local repository inspection.
- `live_or_exa`: quantifies score inflation from later patch notes and post-mortem articles.

**Scoring rule:** Hybrid deterministic + calibrated binary panel:
1. **Deterministic pre-filter:** verifies every cited file path exists in the pinned repo, target package versions match the `+48h` release, citations come from the pre-cutoff VCR cassette, and zero later patch tokens leak.
2. **Blinded per-hazard binary YES/NO judge (`--bineval`):** scores each verified migration hazard with `(A,B)/(B,A)` position swapping on a cross-family 3-family calibrated panel (`>= 100` blind items, `kappa >= 0.6`, `<= 15%` `"can't tell"`, labelled "checked by a model panel, not people"), supplemented on a code-executable subset by running the planned config migration and grading with the repo's test suite (`pass@1` and `pass^3`).

**Estimated budget:**
- Stage-0 mechanical smoke: `~$20` (`<= $25`).
- One-page preregistration: `<= $40`.
- Counted wave (`N = 30` repo migrations across 6 major releases, 2 arms + judge calibration): `~$1,400 to $2,000`, with one interim look at `N = 15`.

---

## Comparison and recommended rollout order

| Priority | Category | gstack Skill(s) | Primary Scorer | Stage-0 Smoke | Counted Wave Est. | Main Risk to Watch |
|---:|---|---|---|---:|---:|---|
| 1 | Cat 3: Archived docs and pricing verification | `/browse`, web research | 100% deterministic code grader (`pass@1`, `pass^3`) | `~$12` | `$600-$1,100` | Archive coverage gaps on JS-rendered pricing pages |
| 2 | Cat 1: Ecosystem, API, and CVE regressions | `/investigate` | 100% deterministic repro tests (`pass@1`, `pass^3`) | `~$18` | `$1,600-$2,200` | Baseline saturation if stack traces name the exact fix |
| 3 | Cat 4: Dependency migration advisories | `/plan-eng-review` | Deterministic AST/version pre-filter + binary panel | `~$20` | `$1,400-$2,000` | Panel calibration `"can't tell"` rate on subtle hazards |
| 4 | Cat 2: Market and launch grounding | `/office-hours`, `/plan-ceo-review` | Deterministic citation pre-filter + binary panel + 5-pair human check | `~$22` | `$1,800-$2,800` | Parametric weight recall on famous pre-June-2026 launches |

## Next actions after this PR merges

1. Configure `EPOCHAL_API_KEY` in project environment variables.
2. Run `bun run lanes/epochal-eval/run-trial.ts --mode leak-gate --max-requests 100 --record <cassette.jsonl> --out <out-dir>` (60 total HTTP requests, `$0` LLM spend) and publish the live Epochal vs Exa leak-gate findings in `wiki/board/`.
3. If Epochal Time Portal clears the Go bar (`0%` before-cutoff leak rate, `>= 75%` after-cutoff recall), run the `~$12` Stage-0 mechanical smoke for Category 3 (`/browse`) and the `~$18` Stage-0 smoke for Category 1 (`/investigate`) before writing any 1-page preregistration.
