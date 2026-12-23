# judge (gstack-evals panel)

`gstack-evals panel` runs the R131/R138 blind model-panel judge check. It replaces paid human labellers for model-judge calibration: the panel labels at least 100 blind outputs (or 40 for plans frozen before 2026-11-22), scores the family-weighted panel majority against the judge's labels, reports Cohen's kappa with its Fleiss-Cohen-Everitt (1969) large-sample 95% confidence interval, and checks that kappa is at least 0.6 with at most 15% dropped as `cant_tell`.

## Roster, family exclusion, and 4th-family seating (amended R138)

The core roster holds four frontier models across three provider families: `google/gemini-4-neon`, `google/gemini-4-carbon`, `openai/gpt-6.3-astra`, and `anthropic/claude-opus-5-6` (plans frozen or created before 2026-12-11 retain `openai/gpt-6.2-astra`, and those before 2026-12-24 retain `anthropic/claude-opus-5-5`; a new panel is a new series, so its scores are never pooled with an older panel's).

`seatVoters()` excludes the judge's entire provider family (`labOf(judge)`) plus any extra panel provider families passed through `--exclude-family <lab>` (repeatable or comma-separated; valid values are the panel families `google`, `openai`, `anthropic`, `x-ai`, `deepseek`, and `meta`; omit labs outside the panel since they have no panel voter to exclude). Whenever exclusions leave fewer than three distinct provider families, `seatVoters()` automatically backfills from independent backup families in deterministic priority order (`x-ai/grok-4.7`, `deepseek/deepseek-v4-pro`, `meta/muse-spark-1.3`) at weight 1.0 until at least three distinct provider families sit on the panel (total weight at least 3.0). Plans frozen before 2026-12-01 (`--frozen < 2026-12-01`) with no `--exclude-family` keep the pre-amendment core roster and 20% `cant_tell` cap. If fewer than three distinct provider families remain available under amended R138, seating refuses.

Under R138 (`weighting: "family-1.0"`), every seated provider family holds 1.0 vote, split equally across its seated voters as exact rationals:

| Judge (and optional `--exclude-family`) | Seated voters | Weights | Total family weight | Strict majority threshold |
|---|---|---|---|---|
| `openai/gpt-6.3-astra` | Neon, Carbon, Opus, Grok 4.7 | 1/2, 1/2, 1, 1 | 3 | > 1.5 (any two families; e.g. Opus + Grok = 2.0) |
| `anthropic/claude-opus-5-6` | Neon, Carbon, Astra, Grok 4.7 | 1/2, 1/2, 1, 1 | 3 | > 1.5 (any two families; e.g. Astra + Grok = 2.0) |
| `google/gemini-4-neon` or `google/gemini-4-carbon` | Astra, Opus, Grok 4.7 (Google excluded) | 1, 1, 1 | 3 | > 1.5 (any 2 of 3) |
| `x-ai/grok-4.7` | Neon, Carbon, Astra, Opus | 1/2, 1/2, 1, 1 | 3 | > 1.5 (any two families) |
| `openai/gpt-6.3-astra` + `--exclude-family anthropic` | Neon, Carbon, Grok 4.7, DeepSeek V4 Pro | 1/2, 1/2, 1, 1 | 3 | > 1.5 (any two families) |
| `google/gemini-4-neon` + `--exclude-family anthropic,openai` | Grok 4.7, DeepSeek V4 Pro, Muse Spark 1.3 | 1, 1, 1 | 3 | > 1.5 (any 2 of 3) |

A label wins only when its exact rational weight strictly exceeds half of the seated family total (`2 * score > total_weight`). Ties and splits without a strict majority count as `cant_tell`.

## Exact BigInt boundaries and 95% CI

All gate thresholds use exact integer (`BigInt`) rational arithmetic so boundary values never drift in binary floating point:

- **Strict family majority:** `2n * scaledScore > totalFamilies * commonDen`. Failed replies (`provider_error`, `empty`, `truncated`, `parse_failure`, `refusal`) and `cant_tell` abstentions contribute 0 weight while keeping their family's seated share in the denominator, so failures never let one family carry a vote alone.
- **Kappa bar (0.6 = 3/5):** `5n * (agree * n - chance) >= 3n * (n * n - chance)`.
- **Kappa 95% CI:** `cohenKappaCi95()` computes the Fleiss, Cohen, and Everitt (1969) large-sample asymptotic standard error and two-sided 95% confidence interval clamped to `[-1, 1]`, reported as `kappa_ci95` in `result.json` and in `judge-check.md`.
- **Can't-tell cap (15% = 3/20):** `20n * cantTell > 3n * total` fails calibration as `incomplete`.
- **Anchor bar (80% = 4/5):** `5n * correct < 4n * total` flags the voter in `result.json` and `judge-check.md` without dropping its votes.

## Blinding

`blindText()` strips URLs, manifest blind terms (including slash-to-underscore `<lab>_<model>` folder names), arm ids, model and vendor family names (including bare `fable` and `google`), and all absolute filesystem paths, home paths, harness dotdirs, non-source `runs/` or `tries/` paths, or `[redacted]`-bearing paths (including inside compact Markdown tables). Ordinary relative repository source paths such as `src/auth.ts`, `src/runs/index.ts`, and `lib/foo.py` remain intact so code and review voters can read them.

## Outputs and manifests

- `receipt.json`: records `regime` (`"amended"` or `"legacy"`), `weighting: "family-1.0"`, exact `voter_weights` (`{ num, den, value, family }`), optional `excluded_families`, blinded item digests, minted random-byte labels, and per-voter shuffle seeds. `panel score` refuses receipts with missing or invalid `frozen`/`created_at`/`regime`, missing `weighting: "family-1.0"`, mismatched `voter_weights`, duplicate bare-model voters, or any voter list that does not match the expected roster for its judge and regime.
- `result.json`: records `verdict`, `weighting: "family-1.0"`, `total_family_weight`, per-voter `family`, `weight`, failure counts, anchor accuracy, pairwise agreement, per-arm counts, `cant_tell`, `cant_tell_rate`, `cant_tell_cap`, `kappa`, `kappa_ci95`, and spend.
- `judge-check.md`: the `## Judge check` block ready for `wiki:check`, carrying `Labels by: panel`, `Panel:`, optional `Panel exclude:`, `Panel vote: family-weighted majority`, `Panel weighting: family-1.0`, `Label notes: checked by a model panel, not people`, the kappa 95% CI and `cant_tell` rate summary, the voter table with weights, and the provider-family limits line.

## Modules

- `roster.ts`: core roster, backup independent-family roster, family normalization, `seatVoters`, `WEIGHTING_SCHEME`, and `voterWeights`.
- `packets.ts`: manifest validation, blinding, random-byte label minting, seeded shuffling, and `receipt.json` writing.
- `live.ts`: metered live provider calls on one spend lease, reply caching keyed by output digest, voter, rubric, effort and effective token cap (reused only for the same blinded prompt), per-voter reasoning-model bounds from `src/runner/reasoning-bounds.ts` (reasoning voters need a call timeout of at least 300 s and a token cap of at least 1,025, and `--max-tokens` above 24,576 clamped to 24,576 for Gemini 4 Neon and Carbon), and route-failure fallback detection.
- `score.ts`: reply classification, `familyWeightedMajority`, exact `cohenKappa`, `cohenKappaCi95`, gate checks, `scorePanel`, and `judgeCheckBlock`.
- `cli.ts`: `gstack-evals panel check`, `packets`, and `score` commands, `--exclude-family` flag handling, exclusive `--out` claiming, and durable `run.json` state.
