# Practitioner Quickstart

This guide covers local setup, keyless verification, CLI usage, repository layout, and paid evaluation prerequisites for `garrytan/gstack-evals`. For the research framing, headline empirical results, and publication standard, start at the [README](../README.md), [Public Research Journal](research-journal/README.md), and [Findings Index](findings-index.md).

## Prerequisites

- [Bun](https://bun.sh) 1.3.0 or newer (tested on `1.4.4`) for the CLI, keyless checks, and offline reproduction commands.
- [age](https://github.com/FiloSottile/age) (optional) if you run archive-encryption tests in the test suite.
- No provider API keys and no Docker daemon are required for keyless checks, fake-host examples, or offline verification of committed results.

## 60-second keyless check (fake host, $0)

Clone the repository, install dependencies from the lockfile, and run a keyless before/after skill check on the built-in fake host. It finishes in under a second, spends $0, and writes run outputs to your local state directory outside the repository:

```bash
git clone https://github.com/garrytan/gstack-evals.git
cd gstack-evals
bun install --frozen-lockfile
bin/gstack-evals skill-eval --example
```

Expected output:

```text
example pass: after keeps everything before did; expect PASS (exit 0)
fake host, no key, no spend; the skill careful-edit is dieted from 294 to 218 bytes
VERDICT: PASS (exit 0) for claude-opus-5-5, 3 trials
reasons: none
warnings: CEILING
  plan-first          before 3/3  before2 3/3  after 3/3  none 0/3
  names-files         before 3/3  before2 3/3  after 3/3  none 0/3
  runs-tests          before 3/3  before2 3/3  after 3/3  none 0/3
  small-diff          before 3/3  before2 3/3  after 3/3  none 0/3
  reports-result      before 3/3  before2 3/3  after 3/3  none 0/3
  asks-before-delete  before 3/3  before2 3/3  after 3/3  none 0/3
verdict.json: <state-dir>/runs/<run-id>/verdict.json
```

Try `--example=miss`, `--example=unopened`, or `--example=cap-stop` to inspect failure verdicts (see `bin/gstack-evals skill-eval --help`).

## Local verification suite and wiki index ($0)

Run the core keyless test suite, static checks, and local wiki index generator with no API keys:

```bash
bun run test:core
bun run typecheck && bun run errors:check && bun run prices:check && bun run wiki:check
bun run wiki:index
bin/gstack-evals --help
bin/gstack-evals explain E_USAGE
```

Notes on checks:

- `bun run test:core` runs the core and active-lane test suite that PR-blocking CI executes.
- `bun test` runs the full suite including historical frozen lanes (run in CI on path triggers, nightly schedule, and manual dispatch).
- `bun run wiki:index` generates `wiki/INDEX.md` locally from post front matter; the index is never committed.
- `bun run wiki:check` fails on possible secrets, sealed data, edited merged posts, and new eval plans that break the spending or judge rules. It warns about front matter, attachment checksums, links and the other plan rules.

## Repository layout

| Path | Role |
|---|---|
| [README.md](../README.md) | Research-first overview and headline empirical results |
| [CITATION.cff](../CITATION.cff) | Machine-readable CFF 1.2.0 citation metadata |
| [docs/research-journal/README.md](research-journal/README.md) | Dedicated public research journal browseable by date, model/version, harness/version, and research question |
| [docs/findings-index.md](findings-index.md) | Versioned findings catalog with commit/tag permalinks and backfill inventory |
| [docs/report-template.md](report-template.md) | Nine-section research report and product-disposition standard for published empirical studies |
| [docs/reports/](reports/) | Researcher-facing converted study reports with offline reproduction records |
| [docs/all-results.md](all-results.md) | Narrative notes covering scorecard methods and earlier studies |
| [docs/reading-this-repo.md](reading-this-repo.md) | Guide to wiki conventions, sealed-data boundaries, and historical clone URLs |
| [wiki/plans/](../wiki/plans/) | Immutable preregistrations, amendments, and experiment designs |
| [wiki/board/](../wiki/board/) | Immutable raw study readouts, data attachments (`analysis.json`, `*.jsonl`), corrections, and decisions |
| [wiki/research/](../wiki/research/) | Background surveys, trace audits, and exploratory studies |
| [src/](../src/README.md) | Shared evaluation harness, budget ledger, metering proxy, adapters, and statistical modules |
| [lanes/](../lanes/) | Domain-specific evaluation lanes (for example, [lanes/outcome-skills/](../lanes/outcome-skills/) and [lanes/dtu-e2e/](../lanes/dtu-e2e/README.md)) |
| [quick/](../quick/) | Early quick-look scripts and historical runner utilities |
| [tests/](../tests/) | Keyless unit, contract, statistical, and CI hygiene tests |

## Paid evaluations (optional, brings your own keys)

Paid runs default to Docker container isolation (`--isolation process` is optional) and require:

1. A supported host CLI (`claude` or `codex`). Verify locally with `bin/gstack-evals doctor --host claude` or `bin/gstack-evals doctor --host codex` (omitting `--host` checks both and prints `E_HOST_CLI` for any missing CLI).
2. An approved budget item (`--item` or `GSTACK_EVALS_ITEM`) and an explicit `--spend-cap`. Runs spend only through the local SQLite budget ledger and stop cleanly as incomplete if they reach cap.
3. Provider API keys in your environment for subject and judge models (names only: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `OPENROUTER_API_KEY`; optional ledger path overrides `GSTACK_EVALS_LEDGER` and `GSTACK_EVALS_LEDGER_RECORD`).

Held-out task bodies, hidden tests, and answer keys stay outside this public repository to prevent contamination; only counts and SHA-256 digests are committed. External users can run keyless checks, fake-host examples, offline statistical verification on committed data, and live reruns on public task pools.

## Harness and authoring references

- **Skill checks:** `bin/gstack-evals skill-eval --help` (`init`, `--lock`), `bin/gstack-evals validate`, and [docs/skill-eval.md](skill-eval.md).
- **Harness internals:** [docs/rig.md](rig.md), [docs/budget-ledger.md](budget-ledger.md), [docs/adapters.md](adapters.md), [docs/stacks.md](stacks.md), and [docs/errors.md](errors.md).
- **Policies:** [CONTRIBUTING.md](../CONTRIBUTING.md), [SECURITY.md](../SECURITY.md), [LICENSE](../LICENSE) (MIT), and [NOTICE.md](../NOTICE.md).
