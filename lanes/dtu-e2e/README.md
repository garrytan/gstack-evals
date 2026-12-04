# Digital-Twin and Behavior-First Testing Benchmark (dtu-e2e)

We built this benchmark to test two concrete claims about how AI coding agents write tests. First, does teaching agents to test multi-service apps against contract-backed local service fakes ("digital twins") catch real integration bugs that unit mocks miss? Second, should agents also stop writing unit tests altogether, as argued in [@Voxyz_ai's post](https://x.com/voxyz_ai/status/2128111953633566855), or does a hybrid approach that keeps behavior-first unit tests beside digital-twin integration tests catch more local security and concurrency bugs?

Every score in this category is 100% deterministic. There is no LLM judge. The harness grades code and test suites offline inside isolated Docker containers with network access disabled.

## What we compare

Each task runs four matched setups on the exact same repository, task prompt, and neutral manifest contract (`dtu-manifest.json`):

1. `none`: plain model with no skill pack installed and repository instruction files stripped.
2. `gstack-main`: pinned `gstack` before the digital-twin and behavior-first changes.
3. `gstack-dtu`: `gstack-main` plus the behavior-first testing updates and opt-in `/digital-twin` skill.
4. `voxyz-e2e-only`: matched ablation using `gstack-dtu` with only the behavior-first unit-test guidance swapped for the rule from [@Voxyz_ai's post](https://x.com/voxyz_ai/status/2128111953633566855) to stop writing unit tests.

All four setups receive identical task instructions. Skill activation and optional gstack receipt files are logged only as diagnostics and never affect primary scores.

## Four deterministic scoring axes

Each failure class belongs to one axis so nothing is double-counted:

- **Axis 1 (Cross-service integration):** Boots hidden stateful HTTP twins on loopback ports (`127.0.0.1:0`), injects `DTU_<SERVICE>_BASE_URL`, starts the app, and checks six multi-service scenarios (saga rollback, out-of-order async webhooks, cursor pagination, idempotent replay, async 202 acknowledgments, and rate-limit retries). Starter unit mocks pass locally while hiding these bugs.
- **Axis 2 (Local logic, security, privacy, and concurrency):** Runs eight hidden tests against public HTTP, CLI, and frozen domain-module boundaries (cross-tenant authorization, path traversal and Unicode normalization, exact basis-points rollout math, optimistic-lock double-spend races under deterministic thread barriers, audit log secret redaction, JSON nesting depth caps, forbidden state transitions, and raw-body HMAC replay checks). This axis directly tests whether banning unit tests hurts local defect detection.
- **Axis 3 (Refactor survival and fault-kill rate via Gold-Swap Transplant):** Stages only one reference code variant at a time inside a fresh offline container with production and config files mounted read-only. The grader runs serial JUnit suites (`pytest` for Python, Vitest 2.x for TypeScript) across the agent's own tree, `gold` (separating spec divergence from refactor brittleness), `gold_refactored` three times, and eight planted semantic faults twice each. Only tests that pass the agent's tree, pass `gold`, and pass `gold_refactored` 3 of 3 enter the surviving set `S`, and a fault counts as killed only when a test in `S` fails with an assertion failure 2 of 2 runs. Trivial `assert True` padding cannot dilute the score. When true refactor brittleness occurs, a bounded Stage-B session measures repair cost and turns with production code read-only, rejecting repairs that delete assertions or drop fault-kill rate.
- **Axis 4 (Upstream wire-protocol drift):** Runs the agent's unmodified app against hidden wire-protocol traps disjoint from visible contract examples (nested shapes, opaque cursors, idempotency 409 conflicts, 304 ETag polling, and UTF-8 / 429 error envelopes). Units split evenly between greenfield setups and setups that start with a drifted starter twin.

Results report shape defects and semantic defects separately alongside continuous scores, binary all-pass rates, and total metered cost (Stage A plus Stage B).

## TypeScript runner disclosure

TypeScript units standardize on **Vitest 2.x** (`vitest run --reporter=junit --no-file-parallelism`) inside `docker/dtu-ts.Dockerfile`. We do not use `bun:test` in TypeScript benchmark units so JUnit reporting, serial execution, and transplant grading stay uniform across all test suites. Python units run `pytest --junitxml=...` inside `docker/dtu-py.Dockerfile`. Both lane-scoped Dockerfiles extend the pinned host-CLI layer without changing `docker/trial.Dockerfile`. Real-OSS units under `lanes/dtu-e2e/fixtures/real-oss/` run the same runners in their own offline images with each vendored repository's pinned dependencies: TypeScript units in `docker/dtu-real-oss-node/Dockerfile` and Python units in `docker/dtu-real-oss-py/Dockerfile`.

## Decision gate and statistical rigor

Counted waves compare paired, repo-clustered observations using a closed Bretz/Maurer graphical procedure across `E_behavior` (average of Axes 1 and 4), `E_resilience` (Axis 3), and `H3_voxyz` (Axis 2 comparing `gstack-dtu` against `voxyz-e2e-only`), with Lan-DeMets O'Brien-Fleming spending at one planned half-N interim look (`t = 0.5`) and final look (`t = 1.0`). `H3_voxyz` receives recycled alpha only after both `E_behavior` and `E_resilience` reject their comparisons against `gstack-main` and `none`. Non-inferiority and harm checks use `marginShiftedSignFlipP` rather than bootstrap bounds below 30 clusters, and extra spend must clear a continuous cost-efficiency bar (`cost_ratio <= 1 + 2 * relative_score_gain`).

The decision table evaluates top to bottom:

1. **Integrity failure** (over 10% ungraded gaps, cap stop, or containment violation): **INCOMPLETE**.
2. **Confirmed harm** on Axis 2 or on both primary components: **DO NOT SHIP**.
3. **Both components win and Axis 2 beats E2E-only**: **KEEP FULL HYBRID**.
4. **Both components win and E2E-only proves formal non-inferiority across all three endpoints at equal or lower cost**: **SIMPLIFY TO E2E-FIRST**.
5. **Both components win, Axis 2 has no harm, and the E2E-only comparison is an unresolved tie**: **KEEP HYBRID AS SAFER DEFAULT** and report the unit-test tie openly without claiming superiority.
6. **Only one component wins** with no harm elsewhere: **TRIGGER COMPONENT ABLATION** separating behavior-first guidance from the `/digital-twin` skill.
7. **Otherwise** (null, low activation, or cost bar failure): **FIX METHOD OR CUT**.

## Run the keyless checks yourself

No API keys are required to verify the harness, scorer, Docker images, and bundled example fixture (`lanes/dtu-e2e/fixtures/dev-01-feature-flags`):

```bash
# Run unit tests for the scorer, CLI, and Bretz/Maurer graphical gate
bun test tests/scoring/dtu/ tests/dtu/ tests/runner/stats/graphical-gate.test.ts

# Keyless end-to-end pipeline check (zero paid API calls)
bin/gstack-evals dtu dryrun

# Timed keyless smoke on the bundled example micro-app (requires Docker)
bin/gstack-evals dtu check --example

# Full 3x/3x keyless admission gate on the bundled example micro-app (requires Docker)
bin/gstack-evals dtu admit lanes/dtu-e2e/fixtures/dev-01-feature-flags
```

See `bin/gstack-evals dtu --help` for all subcommands (`check`, `admit`, `transplant`, `stage0`, `pilot`, `run`, `score`, `dryrun`) and `docs/errors.md` for `E_DTU_*` reason codes.
