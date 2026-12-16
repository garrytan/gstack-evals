# Research Journal Update Convention

This journal tracks public empirical findings in `garrytan/gstack-evals` without duplicating canonical records or adding new CI gates. Follow these ten plain rules when adding or correcting a result.

1. **One canonical note per study or research arc.** Add one dated synthesis note under `docs/research-journal/notes/YYYY-MM-DD-<slug>.md` using the seven-part schema below. Keep raw trial tables, attachments, and full appendices in the immutable `wiki/board/` or `wiki/research/` record (or the converted nine-section report under `docs/reports/`) and link to them directly.
2. **Never edit merged `wiki/` posts.** Merged posts in `wiki/` are immutable except for their `status` field (see [wiki/README.md](../../wiki/README.md)). Publish corrections as new posts and link them directly beside the original entry in [Browse by Date](README.md#browse-by-date) and in the note's `Status / Corrections` metadata row. When a scorer or analysis correction changes a headline number, separate the original observation from the corrected result explicitly.
3. **Record exact versions, explicit denominators, and gaps.** List exact model identifiers, dated snapshot tags, host CLI versions, pinned `gstack` tags or commit SHAs, and exact `k/n` denominators (explaining any difference between total tasks/defects and the active subgroup denominator). When a historical study logged only a rolling model alias or omitted a CLI version, mark that explicitly as an unrecorded gap rather than guessing.
4. **Separate model effects from harness effects.** Every note must assign an explicit `Effect Attribution` (`Model`, `Harness / Skill / Hook`, `Method / Judge / Instrument`, or a stated combination) and name the paired plain no-gstack or placebo control.
5. **Use two-tier reproduction clarity in every note.** Always separate **(a) Offline verification of analysis, checksums, or selftests from archived/committed results (keyless, `$0`)** from **(b) Live rerun of the underlying model experiment (requires provider API credentials, paid spend, and public/unsealed task inputs)** so readers never confuse offline recounting with repeating inference.
6. **Update the four browse views and inventory in the same PR.** Add the new canonical note to [docs/research-journal/README.md](README.md) across all four views (Date, Exact Model & Version, Harness & Version, Research Question) and the public inventory table, and keep [docs/findings-index.md](../findings-index.md) synchronized for merged empirical studies.
7. **Cross-link sibling harness benchmarks instead of copying them.** Studies comparing agent harnesses with the model held fixed live in [garrytan/g-harness-evals](https://github.com/garrytan/g-harness-evals/blob/main/docs/research-journal/README.md). Link to them rather than repeating their tables here.
8. **Link upcoming evaluations only after results are frozen.** Pending or preregistered studies whose counted runs have not landed enter the dated journal only after public results are frozen and merged, never before. Label any pivoted or preregistered follow-up design explicitly as **untested** (no live results yet). Never commit pre-result spoilers or unpublished outcomes.
9. **Keep every entry strictly public-safe and include Disclosures.** Never commit secrets, keys, tokens, sealed task bodies, hidden tests, answer keys, unpublished session transcripts, private repository excerpts, or internal tracking codes. Write plain prose with active verbs, short paragraphs, and no marketing words or em dashes, and end every published summary with the standard closing Disclosures section used in [README.md](../../README.md#disclosures).
10. **Zero new CI gate.** This convention relies on normal pull-request review and existing repo checks (`bun run wiki:check`, `bun run errors:check`, `bun run prices:check`, `bun run test:core`, `bun run typecheck`, and `gstack-pregate sealed`). Do not add a new CI gate or mandatory pre-commit blocker for journal formatting.

## Dated note schema

```markdown
# <Plain-English Title>

| Field | Value |
|---|---|
| **Date** | YYYY-MM-DD |
| **Research Question** | Single testable question |
| **Exact Model(s) & Version(s)** | Exact IDs/snapshots (mark unrecorded snapshots explicitly) |
| **Harness & Version(s)** | Host CLI version + gstack tag/SHA + plain/placebo controls |
| **Effect Attribution** | Model vs Harness / Skill / Hook vs Method / Judge / Instrument |
| **Status / Corrections** | Active / Stopped / Superseded + direct links to canonical post and any corrections |

## What changed our mind
## Observed behavior vs hypothesis
## Conditions & sample size
## Limitations, counterexamples & nulls
## Pinned evidence & reproduction
- **Offline verification (keyless, $0):** ...
- **Live experiment rerun (paid):** ...
## Next test
## Disclosures
```

## Disclosures

Garry Tan and `garrytan/gstack-evals` are responsible for this repository. `gstack` and `gbrain` are Garry Tan's own projects. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle (maker of `particle-1`) and T3 Chat (Ping Labs, company of `tstack`'s author, Theo Browne). OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
