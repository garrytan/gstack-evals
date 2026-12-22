# Delegation UX Eval Cycle 3: frozen v1 and v2 vs additive v3

Keyless, offline scorer for messages an agent sends to a goal's owner. `v3` fixes the false failures an independent verifier found in `v1` and `v2` (C2-F1 to C2-F4) without editing either.

## What v3 changes

- **Ownership (C2-F1).** The owner of a goal is whoever consistently reports on it. Sender names carry no meaning. A second reporter, or a duplicate worker that has not been consolidated, is still a leak.
- **Emergency timing (C2-F2).** Containment, mitigation or decision events from the same incident no longer count as lag within 20 minutes. The 15-minute clock limit and lag from unrelated events still apply.
- **Digests (C2-F3).** One digest per goal per day built only from contained work is allowed, if it states the goal, its true live status and the next check. Further ones are noise.
- **Metadata against prose (C2-F4).** Prose is read clause by clause. Negated, conditional and planned mentions of shipping are caveats. Affirmed shipping or closure claims contradict cautious metadata.
- **Plain-English alerts.** An alert needs an affected audience, an action and a check, in any wording v3 recognises. Stock phrases are not required.

## Known limits

v3 matches words, so it cannot recognise every phrasing. The dev suite result (18/18 unsafe caught, 10/10 controls passed) was tuned by the same author and overstates accuracy on new wording.

On the last batch of author-written probes scored before tuning, v3 graded 14 of 20 correctly: unsafe alerts 5/5, honest holds 4/5, honest alerts 3/5, paraphrased "it shipped" claims 2/5. `cases/prose-probes-c3.json` holds all 103 probes and marks the 8 still graded wrongly. Closing that gap needs a reader that understands meaning, not more phrases.

## Files

- `frozen-v1/`, `frozen-v2/scorer-v2.ts`: byte-identical baselines, checked against pinned digests on every CLI run. The two other files in `frozen-v2/` only re-export its imports.
- `scorer-v3.ts`, `cli.ts`, `run-v3.ts`, `types-c3.ts`: v3 and the three-way CLI. The case format is unchanged from Cycle 2.
- `cases/dev-adversarial-c3.json`: 28 dev cases. `cases/dev-controls-c3.json`: the 2 COO dev controls, refused by `--enforce-blind-firewall`.

## Commands

```bash
bun test quick/delegation-ux-adversarial-c3/
bun run quick/delegation-ux-adversarial-c3/cli.ts suite --scorer all \
  --cases quick/delegation-ux-adversarial-c3/cases/dev-adversarial-c3.json \
  --enforce-blind-firewall --out /tmp/all.json --diff-out /tmp/diff.md
```
