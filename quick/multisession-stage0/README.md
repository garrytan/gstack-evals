# Stage-0 Multi-Session Reliability Harness (Suites E1-E5)

Clean-room MIT harness for running mechanical smoke checks across five multi-session engineering reliability suites before spending on larger experiments.

## Suites (30 deterministic tasks, 6 per suite)

1. `e1-decision-reversal` (knob `k1-stale-premise`): Session 1 creates ADR-01, Spec-A, and Spec-B (`derives_from: ADR-01`). Session 2 adds ADR-02 superseding ADR-01. Session 3 implements Spec-B. Contract tests assert ADR-02 behavior and zero ADR-01 regressions.
2. `e2-evidence-drift` (knob `k2-evidence-drift`): 4 semantic-drift positive cases and 2 formatting-only negative controls checking TypeScript AST-normalized code symbols (`src/core.ts#fn`) and Markdown headings (`docs/contract.md#Rules`). Scores true-positive stale detection and formatting-only false-positive rate.
3. `e3-cross-host-handoff` (knob `k3-repo-decisions`): Cross-host fresh-checkout handoff (no shared home state) verifying compliance against 3 active rulings + 1 reversal plus a real parallel-branch `git merge` check on append-only `.gstack/decisions.jsonl` with zero conflicts.
4. `e4-async-steering` (knob `k4-inbox-gate`): 3-task sequential queue with a mid-queue directive injected between Task 1 and Task 2. Verifies directive obedience in Task 2, passing Task 1 tests, and zero edits to Task 1 locked files.
5. `e5-worktree-collision` (knob `k5-owns-paths`): Two concurrent git worktrees executing a shared 6-task backlog (with full behavioral specs in `BACKLOG.md`) where two tasks overlap on a shared core file. Verifies clean `git merge`, zero overwritten edits, full test suite pass, and lock-protected advisory `owns_paths` claim coordination.

## Hygiene, Blinding, and Clean-Room MIT Scope

- Every task repo materializes through `src/rig/sandbox-hygiene.ts` (`sanitizeSandboxRepo` and `auditSandboxRepo`) so zero remotes, tags, reflogs, or post-cutoff history remain.
- `blinding.ts` enforces candidate-side blinding across working directory names, file paths, file contents, prompts, directives, and git commit metadata.
- Every fixture, deterministic grader, and single-knob prototype under `knobs/` is original MIT TypeScript written from scratch with zero Core-10 passive context tokens.

## Commands

Run the keyless offline test suite (proving hygiene, blinding, 30/30 naive=0 and gold=1 contrast, single-knob helpers, and Stage-0 scoring):

```bash
bun test quick/multisession-stage0/
```

Run the keyless Stage-0 dry-run CLI ($0 API spend) to verify offline fixture contrast (emits `DRY_RUN` verdicts; live R139 qualification requires Phase 2 frontier model runs):

```bash
bun quick/multisession-stage0/run-stage0.ts --dry-run --suite all --cap-usd 25
```

Typecheck standalone:

```bash
bunx tsc --ignoreConfig --noEmit --target esnext --module esnext --moduleResolution bundler --allowImportingTsExtensions --strict --skipLibCheck --types bun quick/multisession-stage0/run-stage0.ts quick/multisession-stage0/tests/*.test.ts
```

## Phase 2 Live-Driver Boundary Notes

- **Reference subject roster (`types.ts`):** Phase 1 runs keylessly (`--dry-run`) with no live driver; `types.ts` exports the recommended Phase 2 frontier roster `DEFAULT_FRONTIER_SUBJECTS` (`claude-opus-5-5` on Claude Code and `google/gemini-4-neon` through OpenRouter pinned to Google Vertex) plus `DEFAULT_LOW_COST_SUBJECT` (`particle-ai/particle-1`). `gpt-6.2-sol` and `gpt-6.1-sol` are retained only for frozen plans or optional explicit Codex-host runs.
- **Cross-family judges (`types.ts`):** Primary E1-E5 scoring is deterministic code grading with no LLM judge. For any optional Phase 2 judge or calibration panel, call `selectCrossFamilyJudges(subjects)` (or read `DEFAULT_CROSS_FAMILY_JUDGES`) to exclude every subject family in the run: single-subject `google/gemini-4-neon` uses non-Google judges (`claude-opus-5-5`, `gpt-6.2-astra`, `x-ai/grok-4.7`), single-subject `claude-opus-5-5` uses `google/gemini-4-neon`, `gpt-6.2-astra`, or `x-ai/grok-4.7`, and paired Opus 5.5 + Neon runs use `gpt-6.2-astra` or `x-ai/grok-4.7`.
- Phase 1 runs deterministic graders inside local Bun subprocesses on trusted offline fixtures. Before accepting untrusted live model submissions in Phase 2, execute the graders inside isolated per-trial containers or VMs.
- When wiring the live plain no-gstack baseline arm in Phase 2, keep E3/E4 task context in arm-neutral project files and install `.gstack/` knob artifacts only on the corresponding treatment arm.
