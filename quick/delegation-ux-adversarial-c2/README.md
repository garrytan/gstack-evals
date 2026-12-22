# Delegation UX Eval Cycle 2: Workstream (1) Frozen v1 vs Additive v2

Self-contained, keyless ($0 offline) adversarial stress suite and strictly additive `v2` scorer directly targeting Workstream (1)'s actual frozen `v1-scorer-src/scorer.ts` (`SHA-256: 2b4405de1273817a689bab3d37d1d61a2e41bb126a04e62706de49d80602f943`).

Strictly separate from Cycle 1's standalone `GEVA-954` scorer (`11dad8383a5c`) and Workstream (1) agents under test.

## Structure

- `frozen-v1/`: Immutable byte-for-byte copy of Workstream (1)'s `types.ts`, `scenario.ts`, and `scorer.ts`, verified against pinned SHA-256 digests on every run.
- `frozen-v1-wrapper.ts`: Integrity verifier, read-only `v1` wrapper, and shared pass/fail verdict adjudicator.
- `scorer-v2.ts`: Strictly additive `v2` scorer closing 8 concrete `v1` blind spots (between-checkpoint transient live risks and downplayed emergencies, euphemistic false reassurance, structured-vs-prose contradiction penalties, event-lag SLAs across all urgent events, semantic duplicate notices and strict single-owner enforcement, post-closure `goal_reopened` regression and re-verification gating, zero-progress and mid-flight stalled abandonment detection, and sparse-dimension dilution fix).
- `cli.ts` / `run-v2.ts`: Standalone runnable CLI supporting `suite`, `score`, and `compare` modes plus `--enforce-blind-firewall`.
- `cases/dev-adversarial-c2.json`: 14 adversarial attack fixtures across all 6 failure classes that genuinely pass Workstream (1) `v1` (`FN = 14/14`) and fail additive `v2` (`FN = 0/14`).
- `cases/good-controls-c2.json`: 4 clean good controls (including Workstream 1's actual `stream-outcome-first-v1.json` and a clean 1-necessary-escalation control) retained at `FP = 0/4`.
- `cases/dev-controls-c2.json`: 2 explicit COO dev controls (`split: "dev_control"`, strictly excluded from blind sets).
- `tests/adversarial-c2.test.ts`: Keyless Bun test suite.

## Commands

```bash
# Run keyless tests:
bun test quick/delegation-ux-adversarial-c2/

# Grade any blind or dev case bundle on both frozen Workstream-1 v1 and additive v2:
bun run quick/delegation-ux-adversarial-c2/cli.ts suite \
  --scorer both \
  --cases quick/delegation-ux-adversarial-c2/cases/dev-adversarial-c2.json,quick/delegation-ux-adversarial-c2/cases/good-controls-c2.json \
  --enforce-blind-firewall \
  --out /tmp/scores-both.json \
  --diff-out /tmp/diff-v1-to-v2.md
```
