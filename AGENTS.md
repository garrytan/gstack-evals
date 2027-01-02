# Agents working on gstack-evals

gstack-evals measures whether gstack's skills help, on which models, and at what cost. It is open source and earnest: it steers gstack's research, it does not market gstack, and it reports losses plainly.

## The wiki rule

Plans, designs, research, decisions, findings, handoffs and reports worth keeping go into [wiki/](wiki/README.md) as posts, through a pull request.

- Run `bun run wiki:index`, then read wiki/INDEX.md to see what is open and what has been decided. The index is generated and never committed.
- A merged post is immutable except for its `status`. To change one, write a new post that supersedes it. The only exception is an owner-directed edit with a matching waiver row in `wiki/edits/<name>.tsv` (see wiki/README.md).
- Run `bun run wiki:check` before you push.
- A drive or scratch folder is the inbox; wiki/ is the record.

## Never commit

- Secrets, keys or tokens.
- Sealed task bodies, hidden tests or answer keys. Held-out material stays outside this repo; commit only counts and digests.
- Code, text or transcripts copied verbatim from private repos or sessions.

A pre-push hook (`bun run blind:check` runs the same rule by hand) refuses a blind, held-out or sealed case ID beside its answer. `bun install` and Capy's machine setup install it. Never push with `--no-verify`. If you push some other way than `git push`, run the command first, because a push to this public repo can't be undone.

The repo will be public, so commit only what is safe to publish.

## Shared registries

Several build units share these files. Edit only the lines your unit owns.

- `src/cli.ts` holds the command table behind `bin/gstack-evals`. A command runs once its module exists at the path in its row and exports `main(argv)`; until then it exits 2 with E_USAGE "not built yet".
- `src/errors/codes.ts` holds every reason code, one object per code. Add new codes there; never rename or remove one. Edit only the codes your unit owns, then run `bun run errors:doc`. Every error line on stderr starts with its code.
- `src/types.ts` holds the interfaces more than one unit codes against. Change one only with the units that use it.
- Vendored code keeps its upstream copyright line in each file header and gets its row in NOTICE.md marked vendored, with the source commit.
- `.gstack/pregate.json` has a sealed config. Run `gstack-pregate sealed` (from gstack) before every push.

## Write plainly

Short paragraphs, active verbs, no marketing words, no em dashes.

## Serious findings and blocking checks

- A serious finding closes in only two ways: a test that fails with the bug and passes with the fix, at the exact commit, or Garry Tan accepting the risk in his own words. To show that a finding is wrong, give a test or run where the bug does not happen.
- The author never deletes, leaves out or downgrades a serious finding.
- A new check may block only if it names the permanent harm it prevents, such as leaked data, lost data or unapproved spending. Otherwise it warns. Tests, type checks and builds still block.
- Fix titles, wording and formatting once, before the pull request opens. After that they never hold it up.

## Checks

`bun run test:core`, `bun run typecheck`, `bun run errors:check` and `bun run wiki:check` run without keys, and PR-blocking CI (`ci.yml`) runs them on every pull request. `bun test` runs the full suite including historical frozen lanes, which `ci-frozen.yml` runs on path touches, nightly and manual dispatch. A pull request into main that changes only human-facing docs skips the test suite and `bun run typecheck`; scripts/docs-only.ts holds the rule. A change to text that no program names runs only the tests in scripts/text-tests.txt, and a push to main runs no test when its pull request tested the same files; scripts/ci-plan.cjs holds both rules. Every test runs on main once a day, and while that run is red, every push to main runs every test. A new test that lists wiki/ or docs/ folders needs a line in scripts/text-tests.txt. Tests live under tests/; a quick look under quick/ keeps its keyless tests beside its code.

This guide does not authorise pushing, merging, spending or publishing; follow the current task's instructions for those.
