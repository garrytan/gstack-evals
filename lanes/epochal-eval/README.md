# Epochal Time Portal Evaluation Harness

Keyless-testable TypeScript client, hard-timestamp leak-gate benchmark, and 3-mode temporal diagnostic harness for evaluating [Epochal Time Portal](https://docs.epochal.com/SKILL.md) against date-filtered Exa search and un-gated live search.

## Files

- `client.ts`: TypeScript client for `https://api.epochal.com` supporting Time Portal Search (`POST /v1/time-portal/search`), Time Portal Fetch (`POST /v1/time-portal/fetch`, `structured` and `page` formats), Live Search (`POST /v1/search`), and Live Fetch (`POST /v1/fetch`). Sends `x-api-key` and `Accept-Datetime`, validates echoed `as_of` timestamps, enforces a hard request cap (default `100`), and supports pluggable HTTP fetchers plus secret-free JSONL cassette recording and replay.
- `leak-gate.ts`: Curated 12-event hard-timestamp benchmark spanning 2024 to 2026 (4 events per year, including post-June-2026 releases and embargoed advisories). Evaluates `t_before = release_utc - 1 min` (hard temporal leak gate) and `t_after = release_utc + 24 hours` (post-release recall) across Epochal Time Portal, Exa `endPublishedDate`, and Epochal Live (positive control), reporting `leak_rate_before`, `coverage_after`, `p50/p95 latency_ms`, and `http_error_rate`.
- `three-mode.ts`: 3-mode temporal diagnostic runner comparing `no_search`, `time_gated` (Epochal `Accept-Datetime`), and `live_or_exa` with paired decomposition separating parametric model memory, clean time-gated retrieval lift, confirmed leak-attributed inflation, and live-web drift. Live runs require an explicit model solver; the built-in extractive placeholder runs only in synthetic dry-run or retrieval-only mode.
- `run-trial.ts`: Standalone CLI with `--mode dry-run` (100% keyless synthetic smoke), `--mode leak-gate` (Phase 1 live benchmark), `--mode compare` (for dry-run cassette replay or programmatic `runCli` callers supplying a solver), `--record`, `--replay`, `--out`, and `--max-requests`.

## Usage

Run the keyless synthetic dry-run (zero API keys, zero network calls):

```bash
bun run lanes/epochal-eval/run-trial.ts --mode dry-run --out ~/.capy/work/epochal-dry-run
```

Run the live leak-gate benchmark once both `EPOCHAL_API_KEY` and `EXA_API_KEY` are configured in the environment (or pass `--providers epochal_time_portal,epochal_live` to run Epochal-only without `EXA_API_KEY`), recording a sanitized JSONL cassette for deterministic replay (pass `--force` to overwrite an existing cassette):

```bash
bun run lanes/epochal-eval/run-trial.ts \
  --mode leak-gate \
  --max-requests 100 \
  --record ~/.capy/work/epochal-leak-gate.jsonl \
  --out ~/.capy/work/epochal-leak-gate
```

Replay a recorded leak-gate cassette keylessly (defaults to `--mode leak-gate` when `--mode` is omitted):

```bash
bun run lanes/epochal-eval/run-trial.ts \
  --mode leak-gate \
  --replay ~/.capy/work/epochal-leak-gate.jsonl \
  --out ~/.capy/work/epochal-replay
```

## Recommended Phase 2 subjects and judges

`three-mode.ts` accepts an operator-supplied `ThreeModeSolver` callback and does not select or iterate models on its own. When wiring live Phase 2 `--mode compare` runs, run one configured solver per subject using the recommended active frontier roster: **Claude Opus 5.5 (`claude-opus-5-5`)** and **Gemini 4 Neon (`google/gemini-4-neon`, routed through OpenRouter)**, plus **`particle-ai/particle-1`** as the low-cost primary. `gpt-6.2-sol` and `gpt-6.1-sol` are retained only for frozen plans or optional explicit Codex-host comparisons.

Whenever an LLM judge or adjudication panel scores outputs, exclude the provider family of every subject in the run: use a non-Google judge such as `claude-opus-5-5`, `gpt-6.2-astra`, or `x-ai/grok-4.7` when scoring `google/gemini-4-neon` alone (never Google judging Google), `google/gemini-4-neon` or `gpt-6.2-astra` when scoring `claude-opus-5-5` alone, and a third-family judge such as `gpt-6.2-astra` or `x-ai/grok-4.7` when scoring a paired Opus 5.5 + Gemini 4 Neon run.

## Secret hygiene and isolation

`client.ts` and `leak-gate.ts` read `EPOCHAL_API_KEY` and `EXA_API_KEY` by name only and pass `redirect: "error"` on all authenticated `fetch` calls so credentials never follow cross-origin redirects or trigger unbudgeted redirect hops. JSONL cassettes strip all authentication headers (`x-api-key`, `authorization`, `cookie`, and key/token/secret header names) and redact decoded JSON and raw text key values before writing to disk, and `leak-gate.ts`, `three-mode.ts`, and `run-trial.ts` apply credential redaction before truncation and disk writes across JSON, Markdown, and CLI outputs. `three-mode.ts` passes only a frozen `{ id, query, cutoff_iso }` prompt struct with an opaque hashed `id` (`task-<hash>`) to `ThreeModeSolver` callbacks, omitting raw task slugs, ground-truth facts, canaries, and task titles.
