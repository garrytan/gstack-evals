# judge (gstack-evals panel)

`gstack-evals panel` runs the R131/R138 blind model-panel judge check. It replaces paid human labellers for model-judge calibration: the panel labels at least 100 blind outputs (or 40 for plans frozen before 2026-11-22), scores the family-weighted panel majority against the judge's labels, and checks that Cohen's kappa is at least 0.6.

## Roster and family-1.0 weighting (R138)

The roster seats four frontier models less the judge's own model: `google/gemini-4-neon`, `google/gemini-4-carbon`, `openai/gpt-6.2-astra`, and `anthropic/claude-opus-5-5`.

Under R138 (`weighting: "family-1.0"`), every seated provider family holds 1.0 vote, split equally across its seated voters as exact rationals:

| Judge | Seated voters | Weights | Total family weight | Strict majority threshold |
|---|---|---|---|---|
| `anthropic/claude-opus-5-5` | Neon, Carbon, Astra | 1/2, 1/2, 1 | 2 | > 1 (Astra + either Gemini = 1.5; Neon + Carbon alone = 1.0 = `cant_tell`) |
| `openai/gpt-6.2-astra` | Neon, Carbon, Opus | 1/2, 1/2, 1 | 2 | > 1 (Opus + either Gemini = 1.5; Neon + Carbon alone = 1.0 = `cant_tell`) |
| `google/gemini-4-neon` | Carbon, Astra, Opus | 1, 1, 1 | 3 | > 1.5 (any 2 of 3) |
| `google/gemini-4-carbon` | Neon, Astra, Opus | 1, 1, 1 | 3 | > 1.5 (any 2 of 3) |
| Third-party (e.g. Grok, Sol) | Neon, Carbon, Astra, Opus | 1/2, 1/2, 1, 1 | 3 | > 1.5 (e.g. Astra + Opus = 2.0 wins; Astra + Neon vs Opus + Carbon = 1.5 vs 1.5 = `cant_tell`) |

A label wins only when its exact rational weight strictly exceeds half of the seated family total (`2 * score > total_weight`). Ties and splits without a strict majority count as `cant_tell`.

Failed replies (`provider_error`, `empty`, `truncated`, `parse_failure`, `refusal`) and `cant_tell` abstentions contribute 0 weight to any label while the seated family total stays fixed. A missing voter never boosts its sibling's weight or shrinks the denominator, so a single family or a single surviving voter can never carry an item.

## Exact arithmetic and gates

Every threshold comparison uses exact `BigInt` integer arithmetic so IEEE-754 rounding never flips a boundary verdict:

- **Family-weighted majority:** scaled to the least common multiple of seated family sizes and tested with `2n * score > totalScaled`.
- **Kappa bar (0.6 = 3/5):** `5n * (agree * n - chance) >= 3n * (n * n - chance)`.
- **Can't-tell cap (20% = 1/5):** `5n * cantTell > total` fails the gate as `incomplete`.
- **Anchor bar (80% = 4/5):** `5n * correct < 4n * total` flags the voter in `result.json` and `judge-check.md` without dropping its votes.

## Outputs and manifests

- `receipt.json`: records `weighting: "family-1.0"`, exact `voter_weights` (`{ num, den, value, family }`), blinded item digests, minted random-byte labels, and per-voter shuffle seeds. `panel score` refuses receipts missing `weighting: "family-1.0"` or matching `voter_weights` (such as legacy pre-R138 runs) rather than silently scoring them under a different rule.
- `result.json`: records `verdict`, `weighting: "family-1.0"`, `total_family_weight`, per-voter `family`, `weight`, failure counts, anchor accuracy, pairwise agreement, per-arm counts, kappa, and spend.
- `judge-check.md`: the `## Judge check` block ready for `wiki:check`, carrying `Labels by: panel`, `Panel:`, `Panel vote: family-weighted majority`, `Panel weighting: family-1.0`, `Label notes: checked by a model panel, not people`, the voter table with weights, and the provider-family limits line.

## Modules

- `roster.ts`: panel roster, exact model matching, lab resolution, `seatVoters`, `WEIGHTING_SCHEME`, and `voterWeights`.
- `packets.ts`: manifest validation, blinding, random-byte label minting, seeded shuffling, and `receipt.json` writing.
- `live.ts`: metered live provider calls on one spend lease, reply caching keyed by output digest, voter, rubric, effort and token cap (reused only for the same blinded prompt), and route-failure fallback detection.
- `score.ts`: reply classification, `familyWeightedMajority`, exact `cohenKappa` and gate checks, `scorePanel`, and `judgeCheckBlock`.
- `cli.ts`: `gstack-evals panel check`, `packets`, and `score` commands, exclusive `--out` claiming, and durable `run.json` state.
