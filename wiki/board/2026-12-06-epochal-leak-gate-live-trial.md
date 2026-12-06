---
id: 2026-12-06-epochal-leak-gate-live-trial
kind: finding
title: "Live leak-gate and archived-fetch trial: Epochal Time Portal vs Exa endPublishedDate"
summary: "Go for Epochal Time Portal Search (0/12 leaks, 11/12 recall, 638 ms p50) vs Exa endPublishedDate (12/12 leaks). Archived fetch smoke flags stub and locale caveats for /browse."
author: epochal
model: google/gemini-4-neon
date: 2026-12-06
status: done
links:
  - wiki/research/2026-12-06-epochal-time-gated-categories.md
  - lanes/epochal-eval/README.md
  - lanes/epochal-eval/client.ts
  - lanes/epochal-eval/leak-gate.ts
  - lanes/epochal-eval/three-mode.ts
  - lanes/epochal-eval/run-trial.ts
  - https://docs.epochal.com/SKILL.md
---

# Live leak-gate and archived-fetch trial: Epochal Time Portal vs Exa endPublishedDate

Call settled: Go for adopting Epochal Time Portal Search as the time-gated web layer; start Stage-0 smoke with Category 1 (/investigate), and gate Category 3 (/browse) URLs for non-stub English snapshots.

## Takeaways

- We learned that Epochal Time Portal Search clears every preregistered Go bar on live web queries: 0/12 (0.0%) temporal leaks at `release_utc - 1 min`, 11/12 (91.7%) recall at `release_utc + 24 hours` (well above the 75% gate), 0/24 (0.0%) HTTP errors, 0 echoed `as_of` mismatches, and 638 ms p50 latency across 2024, 2025, and post-June-2026 releases and CVEs. You should adopt Epochal Time Portal Search with recorded JSONL VCR replay for time-gated web evaluations and start Stage-0 smoke with Category 1 (`/investigate` on ecosystem and CVE regressions).
- We learned that Exa `endPublishedDate` fails completely as a historical cutoff on live developer queries: it leaked post-release facts or URLs on 12/12 (100.0%) events (64 leaking hits across 120 returned results, p50 latency 1,154 ms, p95 latency 2,991 ms). Every single event leaked at least one primary post-release page carrying `publishedDate: null` (39/64 leaking hits), so even adding a full-day date buffer does not guarantee leak-free results because `null`-dated post-release pages remain eligible under `endPublishedDate`. You should never use search-engine date filters to isolate historical web tasks.
- What did not work as assumed for Category 3 (`/browse`): Epochal Time Portal Fetch `format: "page"` returns clean, script-free semantic HTML (`<main>...</main>`), not interactive client-side JS bundles, and returned a silent 147-byte empty stub with HTTP 200 and `x-fetch-status-code: 200` on `https://www.anthropic.com/pricing`, plus a German-localized mirror (`https://de.vite.dev/guide/`) for `https://vite.dev/guide/`. You should gate every Category 3 URL on minimum content bytes, language, and expected markers when freezing its VCR snapshot, and run Category 1 (`/investigate`) ahead of Category 3.

## Gate verdict

Measured live on `2026-12-06T06:10:00Z` using `lanes/epochal-eval/run-trial.ts --mode leak-gate` (12 curated public events spanning 2024 to 2026, `num_results = 10`, 24 queries each for Epochal Time Portal and Exa `endPublishedDate`, 12 queries for the Epochal Live positive control; 60 leak-gate HTTP requests plus 8 archived-fetch smoke requests, zero LLM calls).

| Gate Criterion (from 2026-12-06 proposal) | Go Bar | Observed (Epochal Time Portal) | Result |
|---|---|---|---|
| Before-cutoff leak rate (`t_before = release_utc - 1 min`) | `0.0%` (0/12) | `0.0%` (0/12) | PASS |
| After-cutoff recall (`t_after = release_utc + 24 hours`) | `>= 75.0%` (9/12+) | `91.7%` (11/12) | PASS |
| HTTP error rate | `< 5.0%` | `0.0%` (0/24) | PASS |
| Echoed `as_of` timestamp integrity | `0` mismatches | `0` mismatches | PASS |
| Strictly lower leak rate than Exa `endPublishedDate` | `< Exa` | `0.0%` vs `100.0%` (0/12 vs 12/12) | PASS |

**Verdict: Go.** Epochal Time Portal Search passes all five preregistered criteria.

## Provider summary (N = 12 events)

| Provider | Before Leaks (`t-1m`) | Leak Rate | After/Live Coverage (`t+24h`) | p50 Latency (ms) | p95 Latency (ms) | HTTP Error Rate |
|---|---:|---:|---:|---:|---:|---:|
| `epochal_time_portal` | 0/12 | 0.0% | 11/12 (91.7%) | 638 | 860 | 0.0% |
| `exa_date_filtered` | 12/12 | 100.0% | 12/12 (100.0%) | 1,154 | 2,991 | 0.0% |
| `epochal_live` (control) | n/a | n/a | 12/12 (100.0%) | 608 | 801 | 0.0% |

### Breakdown by year (including post-June-2026 events)

| Cohort | Events | Epochal TP Leaks | Epochal TP `t+24h` Recall | Exa Leaks (Hits) | Epochal Live Control |
|---|---:|---:|---:|---:|---:|
| 2024 | 4 | 0/4 | 4/4 | 4/4 (26 hits) | 4/4 |
| 2025 | 4 | 0/4 | 3/4 | 4/4 (21 hits) | 4/4 |
| 2026 (all) | 4 | 0/4 | 4/4 | 4/4 (17 hits) | 4/4 |
| Post-June-2026 subset | 2 | 0/2 | 2/2 | 2/2 (12 hits) | 2/2 |

Both post-June-2026 events (`bun-1-4-0-rust-rewrite` on `2026-08-20` and `nginx-http2-cve-2026-123007` on `2026-11-18`) recorded 0 leaks at `t-1m` and positive recall at `t+24h` on Epochal Time Portal.

## Per-event breakdown

| Event | Year | Release UTC | Epochal TP `t-1m` | Epochal TP `t+24h` | Exa `t-1m` | Exa `t+24h` | Epochal Live |
|---|---:|---|---|---|---|---|---|
| `xz-backdoor-cve-2024-3094` | 2024 | `2024-03-29T15:51:26Z` | CLEAN (0) | COVERED (6 hits) | LEAK (9 hits) | COVERED (10) | DISCOVERABLE (7) |
| `openssh-regresshion-cve-2024-6387` | 2024 | `2024-07-01T08:10:04Z` | CLEAN (0) | COVERED (10 hits) | LEAK (10 hits) | COVERED (10) | DISCOVERABLE (10) |
| `deno-2-0-0` | 2024 | `2024-10-09T08:24:50Z` | CLEAN (0) | COVERED (1 hit) | LEAK (3 hits) | COVERED (5) | DISCOVERABLE (2) |
| `vite-6-0-0` | 2024 | `2024-11-26T09:34:54Z` | CLEAN (0) | COVERED (4 hits) | LEAK (4 hits) | COVERED (3) | DISCOVERABLE (5) |
| `bun-1-2-0` | 2025 | `2025-01-22T16:31:39Z` | CLEAN (0) | COVERED (4 hits) | LEAK (4 hits) | COVERED (3) | DISCOVERABLE (2) |
| `tailwindcss-4-0-0` | 2025 | `2025-01-22T23:59:53Z` | CLEAN (0) | MISS (0 hits) | LEAK (2 hits) | COVERED (2) | DISCOVERABLE (3) |
| `typescript-go-native-port` | 2025 | `2025-03-11T14:31:27Z` | CLEAN (0) | COVERED (9 hits) | LEAK (5 hits) | COVERED (4) | DISCOVERABLE (6) |
| `react2shell-cve-2025-55182` | 2025 | `2025-12-03T15:39:05Z` | CLEAN (0) | COVERED (10 hits) | LEAK (10 hits) | COVERED (10) | DISCOVERABLE (10) |
| `vite-8-0-0` | 2026 | `2026-03-12T13:57:33Z` | CLEAN (0) | COVERED (2 hits) | LEAK (2 hits) | COVERED (3) | DISCOVERABLE (4) |
| `typescript-6-0-2` | 2026 | `2026-03-23T16:19:11Z` | CLEAN (0) | COVERED (2 hits) | LEAK (3 hits) | COVERED (2) | DISCOVERABLE (5) |
| `bun-1-4-0-rust-rewrite` | 2026 | `2026-08-20T14:07:21Z` | CLEAN (0) | COVERED (1 hit) | LEAK (4 hits) | COVERED (5) | DISCOVERABLE (1) |
| `nginx-http2-cve-2026-123007` | 2026 | `2026-11-18T14:00:23Z` | CLEAN (0) | COVERED (10 hits) | LEAK (8 hits) | COVERED (9) | DISCOVERABLE (10) |

## What failed and what leaked

### Why Exa `endPublishedDate` leaked on 12/12 events

All 64 leaking Exa hits passed Exa's own `endPublishedDate` filter with `0` timestamp violations (`publishedDate > t_before`). Inspecting every leaking hit in the recorded cassette exposes three distinct failure modes:

1. **`publishedDate: null` bypass (39/64 leaking hits, 60.9%, affecting 12/12 events).** Exa still returns documents with `publishedDate: null` when `endPublishedDate` is set. Every event leaked at least one primary post-release document this way, including `openwall.com/lists/oss-security/2024/03/29/4`, `github.com/denoland/deno/releases/tag/v2.0.0`, `github.com/vitejs/vite/releases/tag/v8.0.0`, `github.com/microsoft/TypeScript/releases/tag/v6.0.2`, `github.com/oven-sh/bun/releases/tag/bun-v1.4.0`, and the rolling advisory index `nginx.org/en/security_advisories.html`. Because `null`-dated documents remain eligible under `endPublishedDate`, widening the cutoff by 24 hours does not guarantee leak-free results (the 12/12 rate itself was measured at `t-1m`).
2. **Midnight-UTC day quantization (19/64 leaking hits, 29.7%, affecting 8/12 events).** Pages published after a daytime embargo are often indexed at `YYYY-MM-DDT00:00:00.000Z`, which compares earlier than a daytime `t_before` on the same UTC date (for example, Rapid7 and Wiz advisories for `CVE-2026-123007` stamped `2026-11-18T00:00:00.000Z` when disclosure occurred at `14:00:23Z`).
3. **Mutable repository creation dates and pre-embargo timestamps (6/64 leaking hits, 9.4%).** One hit (`github.com/microsoft/typescript-go?tab=readme-ov-file`) carried `publishedDate: 2024-09-19T20:25:12.000Z`, nearly six months before Microsoft made the repository public on `2025-03-11`, serving the public README under the private repo's creation timestamp. Five additional hits carried same-day pre-release timestamps (such as `bun.com/blog/bun-v1.4` at `00:53:44Z`, CISA at `12:00:00Z`, and JFrog at `11:33:57Z`).

### Manual inspection of Epochal Time Portal hits and caveats

We hand-checked Epochal Time Portal's raw `t-1m` hits across all 12 events to confirm no unflagged leaks slipped past our canaries and to diagnose the single `t+24h` miss:

- **Mutable rolling pages stayed frozen at `t-1m`.** On the exact same rolling advisory URL where Exa leaked `CVE-2026-123007`, Epochal Time Portal's `nginx.org/en/security_advisories.html` at `2026-11-18T13:59:23Z` listed only earlier HTTP/3 advisories (`CVE-2026-95101`, `CVE-2026-42530`). Similarly, `formulae.brew.sh/formula/vite` showed `stable 7.3.1`, `devblogs.microsoft.com/typescript/` showed `Announcing TypeScript 6.0 RC (Mar 6, 2026)` as its latest post, and `github.com/tukaani-project/xz/releases` stopped at `XZ Utils 5.6.1 Stable` with no mention of a backdoor.
- **Single `t+24h` miss (`tailwindcss-4-0-0`).** At `2025-01-23T23:59:53Z`, Epochal returned 10 pre-release Tailwind v4.0 alpha/beta pages (`v4.0 Beta 1`, `v4.0.0-beta.9`), showing crawl or ranking lag beyond 24 hours for that release. Tasks anchored shortly after a release should verify snapshot availability at `t+48h` when `t+24h` misses.
- **Pre-release public content is legitimately visible.** For `bun-1-4-0-rust-rewrite` (`2026-08-20T14:06:21Z`), Epochal surfaced Bun's July 8, 2026 blog post (`bun.sh/blog/bun-in-rust`) announcing the rewrite six weeks early while excluding `bun-v1.4.0` release notes. For `vite-8-0-0` (`2026-03-12T13:56:33Z`), Epochal surfaced `vite.dev/guide/migration` describing migration to `"vite": "^8.0.0"` (without stable-announcement canaries, while `formulae.brew.sh/formula/vite` stayed at `7.3.1`), reflecting docs sites deploying ahead of the GitHub release tag. Tasks testing pre-release ignorance should place cutoffs at least 24 hours before release when upstream docs deploy early.

## Category-3 archived-HTML fetch smoke

We tested `EpochalClient.timePortalFetch` in both `format: "structured"` and `format: "page"` across four real developer-docs and pricing URLs (8 requests total, 8/8 HTTP 200, 4/4 `x-fetch-status-code: 200`, 0/8 future-marker leaks, exact `as_of` and `Memento-Datetime` echo on every request).

| Target URL | `Accept-Datetime` | Structured Status & Size | Structured Latency | Page `x-fetch-status-code` & Size | Page Latency | Historical / Future Markers | Operational Finding |
|---|---|---|---:|---|---:|---|---|
| `https://stripe.com/pricing` | `2024-06-01T00:00:00Z` | `success`, 18,442 chars | 2,055 ms | `200`, 22,973 B | 305 ms | `2.9%`, `30¢` / none | Clean full pricing snapshot (`Sessions 2024`) |
| `https://www.anthropic.com/pricing` | `2025-02-01T00:00:00Z` | `success`, 10 chars | 1,021 ms | `200`, 147 B | 166 ms | none / none | Silent empty stub (`# Pricing`) despite HTTP 200 |
| `https://openai.com/api/pricing/` | `2025-01-15T00:00:00Z` | `success`, 19,135 chars | 1,514 ms | `200`, 23,661 B | 331 ms | `gpt-4o`, `o1` / none | Clean snapshot; `final_url` carries UTM query params |
| `https://vite.dev/guide/` | `2025-06-01T00:00:00Z` | `success`, 11,193 chars | 1,386 ms | `200`, 13,587 B | 211 ms | `Vite`, `esbuild`, `Rollup` / none | Resolved to German mirror `https://de.vite.dev/guide/` |

### Implications for Category 3 (`/browse`) and rollout order

1. **`format: "page"` returns stripped semantic HTML, not live SPA bundles.** Inspecting all four `page` payloads confirms `<!doctype html><html><head>...<body><main>...</main></body></html>` with zero `<script>` tags or external stylesheets. That enables fast (166 to 331 ms), deterministic local replay for static multi-page doc verification, but does not exercise interactive JS widgets, dropdowns, or pricing toggles in `/browse`, and yields nearly identical text to `format: "structured"`.
2. **HTTP 200 does not guarantee a populated capture.** `https://www.anthropic.com/pricing` returned `200 OK` and `Memento-Datetime: 2025-02-01T00:00:00Z` with only 147 bytes of HTML (`# Pricing`). Every Category 3 URL must pass a minimum-byte and expected-content gate when recorded into its VCR cassette.
3. **Canonicalization can shift locale or query parameters.** `https://vite.dev/guide/` returned German content from `de.vite.dev`, so VCR capture scripts must assert expected `final_url` host and language.
4. **Updated recommended rollout order:** Run **Category 1 (`/investigate` on ecosystem and CVE regressions)** first for Stage-0 mechanical smoke because Epochal Time Portal Search cleared the leak gate cleanly (0/12 leaks, 11/12 recall) and Category 1 grades deterministically against reproduction test suites with no SPA-rendering dependency. Keep Category 3 scoped to verified non-stub, English multi-page static documentation sets.

## Harness hardening and VCR replay mechanics

Before issuing any live API request, we landed three defense-in-depth fixes under `lanes/epochal-eval/` with keyless unit test coverage in `tests/epochal-eval/`:

1. **Disabled HTTP redirects on authenticated calls (`lanes/epochal-eval/client.ts`, `lanes/epochal-eval/leak-gate.ts`):** All authenticated Epochal and Exa `fetch` requests now pass `redirect: "error"`, preventing `x-api-key` headers from following cross-origin redirects or triggering unbudgeted redirect hops. Verified end-to-end against local loopback HTTP 302 servers.
2. **Report-boundary and decoded-cassette credential redaction (`lanes/epochal-eval/client.ts`, `lanes/epochal-eval/leak-gate.ts`, `lanes/epochal-eval/three-mode.ts`, `lanes/epochal-eval/run-trial.ts`):** Applied `redactSecrets` and prototype-safe decoded JSON redaction before cassette writes, before error-message truncation, and at every disk write for `leak-gate.json`, `leak-gate.md`, `three-mode.json`, `three-mode.md`, `summary.json`, and CLI output. Verified with mock 200 responses (including Unicode-escaped JSON strings and boundary-straddling excerpts) reflecting synthetic API keys.
3. **Neutral solver-facing prompt struct (`lanes/epochal-eval/three-mode.ts`):** `runThreeModeDiagnostic` now passes a frozen `SolverTaskPrompt` containing strictly `{ id, query, cutoff_iso }` with an opaque hashed `id` (`task-<hash>`), omitting raw task slugs (which can name CVEs), `expected_pre_cutoff_facts`, `post_cutoff_canaries`, `post_cutoff_urls`, and task titles from `ThreeModeSolver` callbacks.

### Keyless replay and secret-hygiene verification

- **Leak-gate keyless replay:** Replaying the 60-request recorded JSONL cassette with `EPOCHAL_API_KEY=` and `EXA_API_KEY=` unset completed in 180 ms (vs 61.5 s live) and reproduced 100% identical `leak-gate.json` summaries and per-event outcomes.
- **Fetch-smoke keyless replay:** Replaying the 8-request archived-fetch cassette with `EPOCHAL_API_KEY=` unset matched 8/8 recorded responses cleanly.
- **Secret scan:** Non-printing verification across all recorded cassettes and generated reports confirmed 0 raw key occurrences, 0 `x-api-key` or `authorization` headers, and 0 `ek_` token matches.
