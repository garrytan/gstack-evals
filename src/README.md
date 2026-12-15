# src/

The layout from plan v3.2, "Repository layout and reuse". Each folder names the build unit that fills it, from the v1.0 build breakdown. An empty folder holds a `.gitkeep` until its first file lands.

| Path | What | Unit |
|---|---|---|
| cli.ts | The command table and dispatcher behind `bin/gstack-evals` | U1 |
| types.ts | Interfaces that more than one unit codes against | U1 |
| errors/ | The reason-code registry and the docs/errors.md generator | U1; each code's text belongs to its owner |
| skill-eval/ | Lane A: contract reader, `validate`, the answer predicate and preflight's vacuity check (contract/, U5), the lock (lock/, U5), the verdict engine (verdict/, U6), the CLI, `doctor`, preflight and `explain` (cli/, U7) | U5, U6, U7 |
| adapters/claude-code/ | Claude Code on the Agent SDK | U10 |
| adapters/codex/ | Codex through `codex exec --json`, resumed for each answer to a question | U10 |
| adapters/_fake/ | The keyless fake host | U7 |
| arms/ | Arm resolution: overlays, placebo, loadouts; stack installs (install.ts), the pstack and tstack kinds (stacks.ts) and per-cell settings (cells.ts) | not assigned; the arm-spec grammar (U7) is its first user |
| usersim/ | The user simulator; classifier.ts is U5's | U10 |
| persona-sim/ | A simulated person who holds facts an assistant must draw out: one checked person turn (sim.ts) and the two-auditor turn audit (audit.ts), with the caller's rules and model call; the office-hours founder eval is its first user | GEVA-418 |
| grade/ | Scoring and blinded adjudication | U10 |
| judge/ | `gstack-evals panel`: the R131/R138 blind multi-family judge check (`>=3` provider families weighted 1.0 per family with automatic backup backfill from Grok 4.7, DeepSeek V4 Pro, and Muse Spark 1.3, >15% `cant_tell` calibration cap, exact BigInt rational scoring, metered live calls, and subagent packet fallback) | Workbench step 2, GST-4294 |
| scoring/ | Scoring readers shared by lanes: rater agreement (agreement.ts), blind packets (blind.ts), judge reply JSON (reply-json.ts), refused or cut-off replies (stop.ts), evidence quotes (quote.ts), judge journal spend (journal-spend.ts), the dtu-e2e scorer (dtu/: admission, transplant, Stage B, drift, exposure, sandbox runner, Stage-0 runner and H3 receipt verifier), the 4-track end-to-end shipping effectiveness harness, scorer, 16-check planted-bug selftest, Stage-0 calibration tasks, and pinned Codex CLI 0.170.0 live runner behind `gstack-evals shipping-eff` (shipping-effectiveness/; run keyless checks via `bun test tests/scoring/shipping-effectiveness/`), the offline Astra /review ablation and discovery-vs-adjudication calibration contract, deterministic blinding sanitizer, four-axis scorer, marginal USD quote calculator, and 20-check planted-bug selftest (review-calibration/; run keyless checks via `bun test tests/scoring/review-calibration/`), plus the Codex transcript reader and B2's regression-test reader | GST-3226; codex-transcript.ts and regression-test.ts from the B2 prereg; shipping-effectiveness/ from the end-to-end shipping prereg; review-calibration/ from the Astra /review ablation calibration prereg |
| scoring/compiler-matrix/ | Matched 3x5 /review compiler contract, evidence-ID reuse validator, quote calculator, deterministic selector, 20-check selftest, positive-allowlist read-only workspace tools, and bounded program-budget live runner (contract.ts, types.ts, reuse.ts, selector.ts, quote.ts, selftest.ts, readonly-tools.ts, live-runner.ts; run keyless checks via `bun test tests/scoring/compiler-matrix/`) | compiler-3x5 |
| scoring/fastci-replay/ | Keyless empirical baseline and candidate CI replay comparator (`index.ts`; run keyless checks via `bun test tests/scoring/fastci-replay/`) | fastci replay |
| scoring/ship-ablation/ | Offline component-level /ship ablation contract (pinned gstack v1.111.3.0), exact marginal USD quote calculator over src/runner/pricing/prices.ts, and fail-closed Stage-0 gate verifier (index.ts; keyless tests in tests/scoring/ship-ablation/index.test.ts) | v1.111.3.0 /ship component ablation prereg |
| scoring/simplify-eval/ | Offline /gstack-simplify evaluation contract, candidate manifest validator, standalone USD quote calculator, fail-closed Stage-0 pilot gate, and Stage-0 offline/dry-run driver (index.ts, stage0-driver.ts; reuses code-size.ts, runner-tripwire.ts, and prices.ts; run keyless tests via `bun test tests/scoring/simplify-eval/`) | /gstack-simplify evaluation prereg |
| runner/budget/ | Bounded research program budgets: immutable program authorization, single cumulative pre-dispatch SQLite ceiling across restarts and crashes, and optional authenticated HTTP coordinator for cross-machine workers (program-budget.ts; keyless replay tests in tests/runner/budget/program-budget.test.ts) | program-budget |
| runner/proxy/ | The metering proxy, vendored from harness-evals | U3 |
| runner/ledger/ | The budget ledger, written new: write-once approvals and leases, local SQLite reservations, settle and reconcile | U4 |
| runner/prereg/ | The preregistration checker, vendored, and the prereg.json format and its checks | U2 |
| runner/stats/ | The statistics kit, vendored, with two fixes, and the outcome-per-skill scorer for the G family (build step O4) | U2 |
| runner/pricing/ | The price table the proxy and preflight read, vendored with the proxy | U3 |
| runner/spend.ts | The one spend call new code uses over the ledger: admit a worst case or refuse with a cap stop (exit 10), settle only from a metered journal (the proxy's local ledger, a batch journal or an L1 ledger), and close late batches through reconcile | Workbench step 1 |
| runner/compare.ts | The `gstack-evals compare` command | Workbench step 1 |
| runner/reasoning-bounds.ts | Timeout and output-token bounds for model calls: reasoning models need a timeout of at least 300 s and a token cap of at least 1,025, and Gemini 4 Neon and Carbon caps clamp to 24,576; the panel's live calls use it | not assigned |
| workbench/ | The R132 loop behind compare: loop checks and frozen MDD (loop.ts), numeric plan lines (plan.ts), the hash-chained attempt log (log.ts), arm runners over review units, the L1 launcher (arms.ts), and head-to-head bug-fix units (arms.ts) with the arm cache, statistics and graduation sizing (stats.ts), a local archive (archive.ts), the operations (ops.ts), and loop templates (templates/review-units.loop.json, templates/review-false-blocker-hillclimb.loop.json, templates/h2h-bugfix.loop.json) | Workbench step 1 |
| smoke/ | `gstack-evals smoke`: tier 0 keyless checks on every non-frozen lane's arms, exposure, grader and judge, and on open workbench loops, against a fake upstream (target.ts, lanes.ts, loops.ts, upstream.ts, select.ts), and tier 1, one loop's real-model smoke inside its try cap (tier1.ts) | Workbench step 6, GST-3227 |
| rig/ | The rig proof behind `gstack-evals rig` (docs/rig.md), the pre-fleet gate behind `gstack-evals preflight-gate` (preflight-gate.ts), and passive unattended harness diagnostics plus opt-in elapsed-time clock pacing (harness-diagnostics.ts) | U20 |
| trial/ | The trial module: isolation, images, network, env allowlist, state root, grading delta, cache, Docker resource limits with OOM checks (sandbox.ts), infra-error versus model-failure classification (stop-codes.ts), and separate deliverable staging with reward.json and grading.json bundles (reward.ts) | U9 |
| trial/review/ | Review units as trials: unit repos and trees, the told prompt, the findings parser, cost.tsv from the proxy journal, the run loop and the review-units command | U9 |
| waste/ | The gstack-evals waste crew-log reader behind `gstack-evals waste`: Capy thread exports, /ship receipts and per-PR replay data, counts and digests only | waste baseline |

Vendored files keep their upstream copyright line in the file header and get an entry in [NOTICE.md](../NOTICE.md).
