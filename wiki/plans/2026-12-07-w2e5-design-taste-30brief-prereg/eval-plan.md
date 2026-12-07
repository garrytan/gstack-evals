# W2-E5 Track-2 30-Brief Design Benchmark Preregistration

frozen: 2026-12-07

## Bars

lesson: Whether garrytan/gstack@180f3d54ffc0 (/design-taste, gstack-design-measure with inkRoles body_ink/muted_ink, and gstack-design-lint --render) improves blind visual fidelity and deterministic design quality over plain models across 30 fresh held-out full-page Track-2 briefs, reported strictly unpooled per model.
- tier1_independent_pass_pow_3: positive paired delta with 95% CI above 0 across 3 independent attempts per brief (higher is better)
- tier2_blind_astra_net_win: positive swapped blind preference excluding cant_tell flips with 95% CI above 0 and R124 human check agreement (higher is better)
- tier1_independent_rep1: single-attempt pass rate reported beside pass^3 (higher is better)
- passive_discovery_rate_n10: unforced tool invocation rate on stratified N=10 neutral subset reported separately from headline (diagnostic)

## Decisions

- if Tier-1 independent pass^3 delta > 0 with 95% CI > 0 and Tier-2 blind Astra net win > 0 with R124 human agreement: mark WIN for that model and keep /design-taste + gstack-design-measure recommended on Track-2 tasks.
- if 95% CI spans 0 with clean Arm-1 activation (>= 80%): mark NULL for that model, report baseline rate and 20-25pp MDD plainly, and run one Why-null check before deciding next work.
- if Tier-1 independent pass^3 or Tier-2 blind Astra regresses with 95% CI < 0: mark LOSS for that model, hold recommendation, and file a targeted fix or cut candidate.
- if pilot or preflight fails activation (< 80%), truncation (> 0), calibration (kappa < 0.6 or > 15% cant_tell), or grader lock integrity: mark FIX-METHOD, halt affected runs, and repair tooling before counting any data.

## Arms

| Arm | Route and settings | Stage-0 unit cost |
|---|---|---|
| claude-opus-5-5#no-gstack | Direct Anthropic API, max_tokens >= 16384, plain 6-turn loop, zero gstack tools | $0.27/session |
| claude-opus-5-5#design-taste | Direct Anthropic API, max_tokens >= 16384, explicit /design-taste + measure + lint at 180f3d54ffc0 | $0.39/session |
| gemini-4-neon#no-gstack | OpenRouter ZDR pinned google-vertex/global, max_tokens >= 32768, SSE stream, zero gstack tools | $0.49/session |
| gemini-4-neon#design-taste | OpenRouter ZDR pinned google-vertex/global, max_tokens >= 32768, SSE stream, explicit /design-taste at 180f3d54ffc0 | $0.56/session |
| particle-1#no-gstack | OpenRouter particle-ai, max_tokens >= 32768, vision + tools, zero gstack tools | $0.03/session |
| particle-1#design-taste | OpenRouter particle-ai, max_tokens >= 32768, vision + tools, explicit /design-taste at 180f3d54ffc0 | $0.04/session |

## Comparison

stack: loaded

## No-gstack arm

arms: claude-opus-5-5#no-gstack, gemini-4-neon#no-gstack, particle-1#no-gstack
inputs: identical 30 held-out Track-2 brief prompts, reference PNGs, and offline Chromium environment as Arm 1
prompt: plain frontend design task prompt only with zero mention of /design-taste, gstack skills, preambles, or hooks
panel: identical Tier-1 deterministic Playwright/Delta-E/lint grader, 3 independent attempts per brief, and blind swapped gpt-6.2-astra vision judge
report: every model reports its #no-gstack row directly beside #design-taste, strictly unpooled
masking: isolated per-session workspace with empty tool registry for gstack tools, no Capy drive mounts, and outbound network disabled during headless rendering
install: no gstack binaries, skills, or ~/.claude/skills exposed inside Arm 0 tool schema or container environment
audit: per-session tool-call and workspace read audit verifies zero gstack tool calls or skill reads in Arm 0 (any leak disqualifies the session)

## Scoring

judge: gpt-6.2-astra
labels: 100
agreement: 0.6
per-arm: yes
effort: medium
paired: yes
interval: 95%
mdd: 23pp paired at 80% power (20-25pp across realistic discordance at N=30 briefs per model)
labels-by: panel anthropic/claude-opus-5-5, xai/grok-4.7, deepseek/deepseek-v4-pro
label-kind: code
blind: yes
anchors: 10 frozen known-answer design-code anchor pairs (reference-faithful gold vs off-palette/broken decoys, listed in prereg.json)
anchor-pass: 9
anchors-digest: 2d2d11b1d0659591e1242c1eaf80c8dcc7a384475d8215dac7982d0b79907c3e

## Pilot

share: 10%
counted: no
ran: Arm-1 tool logs confirm gstack-design-measure and gstack-design-lint invocation in >= 80% of pilot sessions with 0 truncations and 0 Arm-0 tool leaks
judge: blind gpt-6.2-astra judge runs on all 9 pilot pairs (18 swapped calls) and clears R131 100-output calibration (kappa >= 0.6, <= 15% cant_tell drop, errors read per arm) before counted waves start
supply: 3 stratified held-out pilot briefs (18 subject sessions + 18 Astra calls, <= $15 API) render offline in headless Chromium and pass locked Tier-1 grading with 0 grader defects
units: 3 briefs spanning distinct Track-2 visual archetypes (editorial, nocturnal, hairline-grid), every model x arm represented
seed: 3772880009

## Cost

paid: $650
meter: $200 expected crew build and execution list ($150-$250 range; $0 VM)
ledger: org research/registry.md (private crew ledger; public results page states settled call only)

## Interim look

at: 50% (15 of 30 briefs per model in seeded order)
looks: 1
bounds: O'Brien-Fleming efficacy stopping is disabled at N=15 (futility/harm stop only so full N=30 effect sizes are not inflated; final two-sided exact sign-flip alpha = 0.05, equivalent |z| >= 1.96)
futility: stop a model early at N=15 if Arm 1 trails or ties Arm 0 with conditional power < 10% or shows >= 3 Tier-1 independent regressions

## Stage 0

spent: $14.57
activation: 100%
baseline: 0%
tasks: 6
run: stage0-run.json

## Gate integrity

Pre-spend execution requires three receipts before unlocking paid pilot or counted spend (executed at harness build time before row 1):
- Grader lock via `gstack-eval-plan verify-grader --materialize` pinning read-only grader scripts and fixtures by SHA-256.
- Keyless gate selftest via `gstack-eval-plan selftest --order both` confirming 30/30 gold pass and 0/30 broken/slop decoy pass.
- Same-arm A/A noise-floor preflight via `gstack-eval-plan aa-noise --mode sessions --mdd-pct 23` verifying repeated same-arm session jitter and judge-swap noise sit strictly below the 23pp MDD.

## Decoys

Every one of the 30 held-out briefs pairs a reference-faithful gold implementation with a broken/generic-slop decoy (off-palette hex, muted body ink, wrong font family, broken E2E filter, or horizontal overflow). Pre-spend keyless `selftest --order both` must score 30/30 gold pass and 0/30 decoy pass; any decoy pass halts execution as a grader defect.

## Stop rules

- Hard reserve-inclusive paid API cap of $650 ($0 VM); stop immediately on budget_exhausted.
- Pilot fails if any model has > 0 truncations, > 0 grader defects, < 80% Arm-1 activation, or unreconciled pricing.
- Judge calibration fails if kappa < 0.6 per arm, > 15% cant_tell drop, or panel misses anchor-pass (< 9/10).
- Grader lock SHA-256 mismatch or selftest/aa-noise failure halts the run before counted spend.
- Interim N=15 futility or >= 3 Tier-1 regression halts that model arm only.

## Held-out exposure

| Set | Prior exposure | Reservation |
|---|---|---|
| Prior 6-component specimen suite (Alder & Press, KRONOS LAB, Vespera Cloud, Mosswork Studio, Cinder Financial, Solis Ceramics) | Opus 5.5, Gemini 4 Neon (Stage-0 component smoke) | Excluded completely (0% overlap) |
| Stage-0 6-brief suite (D1-D6: RelayDock, Harborview Family Clinic, Bayside Prototyping Lab, Northsound Harbor Authority, Kestrel & Oakhaven, Vane Flagging Systems) | Opus 5.5, Gemini 4 Neon, particle-1 (Stage-0 smoke) | Excluded completely (0% overlap) |
| W2-E5 33-brief Track-2 held-out suite | None (fresh clean-room creation) | 3 dedicated briefs for uncounted R111 pilot + 30 fresh counted briefs (0% overlap) |

answers: clean-room per-session sandbox contains only the current brief prompt and reference PNG; zero git history, zero reference HTML or expected token files, zero build caches, and offline headless Chromium with all outbound requests blocked.
grader: none (grader runs Playwright, CIEDE2000 color/font/radius probes, gstack-design-measure check, and gstack-design-lint --render on static index.html; never invokes git inside an agent workspace).
