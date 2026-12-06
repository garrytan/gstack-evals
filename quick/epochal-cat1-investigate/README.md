# Epochal Category 1: Time-Gated Historical Regression Tasks

This quick look builds 6 self-contained TypeScript and Bun historical regression tasks anchored to real 2025 and 2026 upstream releases and security advisories (including 2 post-June-2026 events), along with deterministic code graders, sandbox hygiene checks, an offline VCR replay proxy, and a keyless Stage-0 smoke runner.

## Three-line quick-look plan

- **Question:** Do 6 curated historical dependency-upgrade and security-advisory regression tasks clear the R139 Stage-0 mechanical smoke bar (<75% plain baseline ceiling, >=50% unforced root-cause procedure activation, 0/6 temporal leaks) under time-gated offline VCR replay?
- **Decision changed:** If the upcoming <$25 Phase 2 frontier smoke passes all three gates, write a one-page preregistration for a counted debugging evaluation using fresh held-out tasks outside this public repo; if the plain baseline clears 75% after one anti-saturation hardening pass, shelve the task set.
- **Stop rule:** Phase 1 stays strictly keyless for LLMs (0 paid LLM calls, 0 VMs, <=40 live Epochal capture requests); Phase 2 enforces a hard `--cap-usd 25` ceiling.

## Public Stage-0 fixture boundary

These 6 tasks, acceptance checks, and reference patches are public Stage-0 mechanical smoke fixtures committed so anyone can verify the keyless harness offline (6/6 empty=0, 6/6 naive=0, 6/6 gold=1). They must never be reused as a counted held-out evaluation set. Any counted wave following a Stage-0 GO must author fresh held-out tasks stored outside this public repository and commit only counts and digests.

## Caveat for Phase 2: /investigate status in gstack v1.109.0.0

`gstack v1.109.0.0` removed `/investigate` on 2026-11-07 after the earlier R3c experiment (see `docs/cut-skills.md` in the gstack repository). `run-stage0.ts` checks `--skill-path` before starting any paid Phase 2 session so the Phase 2 operator must explicitly pass a skill file (for example a newly drafted time-gated `/investigate` variant, a pinned pre-cut skill file, or an active gstack skill) rather than assuming `v1.109.0.0` installs `/investigate`.

## Task inventory

| Task ID | Ticket | Category | Era | Cutoff UTC | Upstream Event |
|---|---|---|---|---|---|
| `vite8-rolldown-migration` | `INC-4102` | `dependency_upgrade` | `2026_h1` | `2026-03-14T16:00:00Z` | Vite 8.0.0 Rolldown and Oxc migration |
| `ts6-compiler-defaults-migration` | `INC-4187` | `dependency_upgrade` | `2026_h1` | `2026-03-25T18:00:00Z` | TypeScript 6.0.2 compiler defaults and deprecations |
| `bun14-rust-runtime-migration` | `INC-5094` | `dependency_upgrade` | `post_june_2026` | `2026-08-22T15:00:00Z` | Bun v1.4.0 Rust rewrite capability matrix |
| `nginx-http2-window-underflow` | `SEC-6120` | `security_advisory` | `post_june_2026` | `2026-11-19T18:00:00Z` | NGINX HTTP/2 CVE-2026-123007 flow-control underflow |
| `rsc-flight-deserialization-guard` | `SEC-5401` | `security_advisory` | `2025` | `2025-12-04T20:00:00Z` | React Server Components CVE-2025-55182 Flight guard |
| `nextjs-middleware-header-smuggling` | `SEC-3915` | `security_advisory` | `2025` | `2025-03-23T18:00:00Z` | Next.js CVE-2025-29927 middleware header smuggling |

## Running keyless verification

```bash
# Run all colocated keyless unit tests
bun test quick/epochal-cat1-investigate/

# Run the keyless Stage-0 dry-run ($0 API) against the synthetic cassette
bun quick/epochal-cat1-investigate/run-stage0.ts --dry-run --cap-usd 25

# Replay-audit any recorded JSONL cassette with no API keys
EPOCHAL_API_KEY= bun quick/epochal-cat1-investigate/capture-vcr.ts \
  --replay quick/epochal-cat1-investigate/tests/fixtures/synthetic-cassette.jsonl
```

## Phase 2 reference subjects and judges

Phase 1 runs keylessly (`--dry-run`) without invoking a live model driver. `types.ts` exports the recommended Phase 2 reference roster and cross-family judge selector for upcoming live drivers:

- **Recommended frontier subjects:** `claude-opus-5-5` (Claude Code) and `google/gemini-4-neon` (through OpenRouter pinned to Google Vertex), exported as `DEFAULT_FRONTIER_SUBJECTS`.
- **Low-cost primary subject:** `particle-ai/particle-1` (`DEFAULT_LOW_COST_SUBJECT`). `gpt-6.2-sol` and `gpt-6.1-sol` are retained only for frozen plans or optional explicit Codex-host runs.
- **Grading and cross-family judges:** Primary task grading is 100% deterministic code grading with no LLM judge. For any optional Phase 2 LLM judge or calibration panel, call `selectCrossFamilyJudges(subjects)` (or read `DEFAULT_CROSS_FAMILY_JUDGES`) so every subject family in the run is excluded: single-subject `google/gemini-4-neon` uses non-Google judges (`claude-opus-5-5`, `gpt-6.2-astra`, `x-ai/grok-4.7`), single-subject `claude-opus-5-5` uses `google/gemini-4-neon`, `gpt-6.2-astra`, or `x-ai/grok-4.7`, and paired Opus 5.5 + Neon runs use `gpt-6.2-astra` or `x-ai/grok-4.7`.

## Module layout

- `tasks/`: 6 task definitions with blinded candidate repos, failing reproduction tests, grader-side acceptance tests, naive symptom-masking patches, and reference root-cause patches.
- `blinding.ts`: candidate-side blinding audit rejecting forbidden evaluation terms across prompts, commit messages, and candidate files.
- `materialize.ts`: materializes isolated git repos through `src/rig/sandbox-hygiene.ts` (`sanitizeSandboxRepo` and `auditSandboxRepo`) and runs deterministic grading with JUnit XML + preload verification and an isolated temp `HOME` / minimal environment. Note: local Stage-0 grading sets `NO_NETWORK=1` as an environment marker on the host; Phase 2 execution and grading of untrusted model patches must run inside a `--network none` container to enforce zero outbound internet at the OS level per R149.
- `vcr-proxy.ts`: offline VCR replay store and loopback HTTP proxy serving only recorded pre-cutoff hits with zero outbound network calls and stub/locale filtering.
- `capture-vcr.ts`: bounded Epochal Time Portal recorder (`<=40` requests) and keyless cassette auditor.
- `score.ts` and `run-stage0.ts`: deterministic Stage-0 scorer reusing `src/runner/stats/reliability.ts` plus dry-run and cap-guarded CLI runner.
