# Skill Routing, Discovery, and Hooks Across Claude Code and Codex (Run D, L1, B1 to B1f, Codex Hooks)

| Field | Value |
|---|---|
| **Date** | 2026-11-02 to 2026-11-22 (consolidated routing synthesis) |
| **Research Question** | What makes coding agents actually open installed skills without explicit user commands, and does the winning routing mechanism differ between Claude Code and Codex CLI? |
| **Exact Model(s) & Version(s)** | `anthropic/claude-opus-5-5`, `openai/gpt-6.1-sol`, `particle-ai/particle-1` (exact dated backend snapshots unrecorded beyond rolling aliases) |
| **Harness & Version(s)** | Claude Code `2.1.312` (`B1` to `B1f`, plus `2.1.325` in the `#352` H2H traces; upstream issue notes on other builds are cited in the wiki research post and were not run here) + `gstack` (`v1.91.295.0`, `v1.93.22.0` -> `v1.94.39.0`, `v1.102.0.0`, `v1.102.1.0`) vs Codex CLI `0.170.0` + `gstack v1.102.0.0` vs plain no-gstack controls |
| **Effect Attribution** | **Harness x Model host interaction.** In Claude Code, Opus 5.5 almost never opened skills from plain descriptions (`0/81` to `2/160`), requiring an explicit prompt-routing hook (`45/60` to `48/60`). In Codex CLI, the host already lists installed skills in system instructions, so GPT-6.1 Sol self-loaded skills in `52/60` tasks with routing hooks turned off (host-driven ceiling). |
| **Status / Corrections** | **Claude Code: `KEEP HOOK` (drop `CLAUDE.md` routing block; no `REQUIRED` description rewrite). Codex CLI: `FIX-METHOD` (ceiling; ship routing hook off by default).** Corrections directly linked: [2026-11-19 description-route corrections](../../../wiki/board/2026-11-19-capy-description-route-corrections.md) and [2026-11-09 claim check](../../../wiki/board/2026-11-09-geva-431-claim-check-corrections.md). |

## What changed our mind

We initially assumed better skill descriptions or a `CLAUDE.md` routing block would trigger unprompted skill usage uniformly across models and hosts. Controlled routing experiments across eight studies broke that assumption: (1) Opus 5.5 in Claude Code ignored normal and long skill descriptions (`0/81` and `2/160`), (2) rewriting descriptions as imperative `REQUIRED` commands caused `24/27` misfires on unrelated feature requests, (3) a deterministic prompt-routing hook naming one skill cleanly cleared the bar (`45/60` in-sample, `48/60` fresh) so the `CLAUDE.md` routing block could be removed, and (4) the same hook was unnecessary on Codex CLI because Codex already surfaced skill metadata and GPT-6.1 Sol opened the right skill `52/60` times with the hook off.

## Observed behavior vs hypothesis

- **Run D discovery (2026-11-02, checked):** Saying when to use `/investigate` raised pooled unprompted opens `+5.9 pp [+1.4, +10.8]` on `37` TB2 tasks, driven entirely by GPT-6.1 Sol (`10/37` vs `7/74` exploratory); Opus 5.5 and `particle-1` opened `0` skills in `363` eligible trials (`481` total trials).
- **L1 routing overhaul (2026-11-06 [PR #247](https://github.com/garrytan/gstack-evals/pull/247) & 2026-11-08, checked):** Unprompted opens rose on Opus 5.5 (`17/80` vs `0/80`, `+21.3 pp [+12.5, +30.0]`, `KEEP` for opens only) and `particle-1` (`12/80` vs `0/80`, `+15.0 pp [+7.5, +22.5]`, `FIX-METHOD` from published records alone due to lost probe-L audit labels), while Sol showed `+8.8 pp [-3.8, +22.5]` (`59/80` vs `52/80`, no verdict).
- **B1 / B1b / B1c / B1d delivery-route ladder on Opus 5.5 (2026-11-18 to 2026-11-19, [PR #369](https://github.com/garrytan/gstack-evals/pull/369), [PR #372](https://github.com/garrytan/gstack-evals/pull/372)):** Hook line naming the skill loaded `58/60` vs project `CLAUDE.md` block `39/60` vs user `CLAUDE.md` `20/60`; unfixed default hook hit `32/60` (under the `39` bar). **Correction (2026-11-19):** B1's description arm held a different skill (`0` vs `58` compared two different skills), the tasks were not all bug reports, and B1's Sol sessions ran inside Claude Code rather than Codex.
- **B1e fixed matcher hook (2026-11-21, [PR #415](https://github.com/garrytan/gstack-evals/pull/415)):** Once the bug-report matcher named `prove-it` alone, Opus 5.5 loaded it in `45/60` (`75.0% [62.8, 84.2]`) in-sample and `48/60` (`80.0% [68.2, 88.2]`) fresh vs `0/60` plain (`KEEP HOOK`; drop `CLAUDE.md` block; passes tied `34/60` vs `34/60` descriptive).
- **B1f description rewrites vs hook (2026-11-22):** On `160` bug fixes + `27` feature requests, `REQUIRED` wording raised bug-fix steps (`85/160` vs `61/160`, `+15.0 pp [+6.8, +22.8]`) but misfired on `24/27` feature requests; long "use when" descriptions loaded `2/160` (`KEEP HOOK`, no rewrite).
- **Codex hooks (2026-11-21):** On GPT-6.1 Sol in Codex CLI `0.170.0`, Sol read `prove-it` in `52/60` (`86.7%`) tasks with routing off (`37/40` hook-covered) vs `49/60` with routing on (`-10.0 pp [-25.9, +6.1]` on covered tasks). Routing stays off by default on Codex.

## Conditions & sample size

- **Samples:** `37` TB2 tasks (Run D); `80` fresh SWE-rebench tasks/model (L1); `60` in-sample + `60` fresh SWE-rebench bugs (B1 to B1e); `160` bug fixes + `27` feature requests (B1f); `60` SWE-rebench bugs / `40` hook-covered (Codex hooks).

## Limitations, counterexamples & nulls

- **Opening a skill is not solving a task:** Routing wins measure manipulation checks (skill load rate), not bug-fix accuracy; as B2 later proved ([2026-11-22 note](2026-11-22-test-first-bugfix-confirmation-b2.md)), high skill opening does not guarantee better outcomes.
- **Cross-host asymmetry:** Findings on Claude Code `2.1.312` did not transfer to Codex CLI `0.170.0` because host skill-discovery surfaces differ.
- **Missing audit labels on L1 `particle-1`:** Lost probe-L labels left `particle-1`'s L1 verdict at `FIX-METHOD` from public records alone.

## Pinned evidence & reproduction

- **Canonical routing posts:** [B1f description rewrites](../../../wiki/board/2026-11-22-capy-b1f-description-rewrite-results/README.md) ([`b790d120`](https://github.com/garrytan/gstack-evals/commit/b790d12092419ecf59b6b4b35d02b49a2fc525ff)), [B1e matcher fix](../../../wiki/board/2026-11-21-capy-b1e-matcher-fix-results/README.md) ([PR #415](https://github.com/garrytan/gstack-evals/pull/415), [`ccb93cec`](https://github.com/garrytan/gstack-evals/commit/ccb93cec7af7920c28376ca8586cf552ef3730af)), [Codex hooks](../../../wiki/board/2026-11-21-geva-562-codex-hooks-results/README.md) ([`ea4f2b92`](https://github.com/garrytan/gstack-evals/commit/ea4f2b92e82bb4a3441300a728778ff2b661ffe1)), [2026-11-19 description-route corrections](../../../wiki/board/2026-11-19-capy-description-route-corrections.md), [B1d](../../../wiki/board/2026-11-19-capy-b1d-hook-default-results/README.md), [B1c](../../../wiki/board/2026-11-18-capy-b1c-project-route-results/README.md) ([PR #372](https://github.com/garrytan/gstack-evals/pull/372)), [B1b](../../../wiki/board/2026-11-18-capy-b1b-prose-route-results/README.md) ([PR #369](https://github.com/garrytan/gstack-evals/pull/369)), [L1 Opus](../../../wiki/board/2026-11-06-geva-350-l1-overhaul-results/README.md) ([PR #247](https://github.com/garrytan/gstack-evals/pull/247), [`27856845`](https://github.com/garrytan/gstack-evals/commit/278568456775cdd2440dd5c05919f15e1adc9b89)), [L1 Sol/particle-1](../../../wiki/board/2026-11-08-geva-353-l1-sol-particle-results/README.md) ([`64c7e164`](https://github.com/garrytan/gstack-evals/commit/64c7e164058028507582b000218a95ba871182bb)), [Run D](../../../wiki/board/2026-11-02-geva-153-run-d-discovery-results/README.md) ([`64c7e164`](https://github.com/garrytan/gstack-evals/commit/64c7e164058028507582b000218a95ba871182bb)).
- **Offline verification of archived results (keyless, `$0`):** Recount B1e and B1f directly from committed JSONL attachments via `bun lanes/delivery-route/cli.ts b1e report ...` and `bun lanes/delivery-route/cli.ts b1f report ...` (exact invocations in each bundle's `Replicate it` section); L1 raw trial directories stay private.
- **Live experiment rerun (paid):** Repeating live routing trials requires Anthropic, OpenAI, or OpenRouter API keys, Claude Code `2.1.312` or Codex CLI `0.170.0`, Docker task containers, and paid API spend (e.g., `$353.34` Opus and `$412.95` Sol/`particle-1` reported on L1).

## Next test

Treat routing hooks strictly as delivery plumbing paired with outcome-verified skills, and verify host-native discovery on every new CLI harness (including Pi, Capy, and future Codex releases; see [garrytan/g-harness-evals](https://github.com/garrytan/g-harness-evals/blob/main/docs/research-journal/README.md)).

## Disclosures

`gstack` is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes `particle-1`. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
