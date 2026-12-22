<!--
Outside contributors: we read your pull request as text. We never check out or run an outside branch on our own machines, and we never merge one. GitHub's CI runs it with a read-only token and no secrets.
If the change is worth having, the crew rebuilds it on current main and credits you. If not, we close it with a short note. See CONTRIBUTING.md.
-->

## What this changes

## Why

<!-- The bug or question it answers. For a fix: the repro on current main (commit sha) or the failing test you wrote first, and the consequence for users. -->

## Risk

- Worst harm if this change is wrong:
- Serious findings, each with the test that closes it, or "none":

## Checks

- [ ] The keyless checks pass: `bun test`, `bun run typecheck`, `bun run errors:check`, `bun run wiki:check`.
- [ ] No secrets, held-out task material or text copied from private sources.
- [ ] Any network call, secret or environment read, permission change, CI or install-script edit, or new dependency is named here.
