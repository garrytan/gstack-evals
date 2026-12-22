# Delegation UX Adversarial Stress Suite (DELEGATION-UX-292123)

Keyless, deterministic adversarial stress suite and versioned scorers (`v1` frozen baseline vs `v2` additive hardened) for the gstack/Capy Delegation UX Eval.

## Layout

- `schema.ts`: Frozen trajectory, worker activity, owner output, ground-truth, confusion matrix, paired outcomes, and score-ordering invariant types and validators.
- `scorer-contract-v1.json`: JSON Schema (draft 2020-12) for case bundles.
- `scorers/v1.ts`: Immutable `v1` baseline scorer (frozen once authored; never mutated by later versions).
- `scorers/v2.ts`: Strictly additive `v2` hardened scorer enforcing chronological ground-truth verification across all 6 failure classes.
- `adapter.ts`: Zero-rewrite adapter for Workstream (1) `scoreDelegationStream`.
- `cases/dev-adversarial.json`: 14 synthetic adversarial dev cases (2+ per each of the 6 mandatory failure classes, including the 2 explicit `COO 260984212139470848` `dev_control: true` cases excluded from blind holdout sets).
- `cases/good-controls.json`: 4 clean outcome-first good controls.
- `cli.ts`: Versioned CLI runner for both dev and independent blind verification.
- `tests/adversarial.test.ts`: Keyless deterministic tests.

## Usage

```bash
# Run both v1 and v2 on the dev suite
bun run quick/delegation-ux-adversarial/cli.ts \
  --scorer both \
  --cases quick/delegation-ux-adversarial/cases/dev-adversarial.json,quick/delegation-ux-adversarial/cases/good-controls.json \
  --out /tmp/scores-both-dev.json \
  --diff-out /tmp/diff-v1-to-v2-dev.md

# Run tests
bun test quick/delegation-ux-adversarial/
```

All scoring is explicitly labeled `scoring_mode: "deterministic_automated_rubric"` with `human_subjects: 0` (zero fabricated human results and $0 paid API spend).
