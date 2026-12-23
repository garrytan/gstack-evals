# gstack weekly benchmark: the current Stable release against the one before it and no gstack, on Claude Opus 5.6 alone (120 tasks) (gstack's eval-plan form)

frozen: 2026-12-23

Nothing about the tasks, sizes, caps, stop rules, scoring, models or Claude Code versions changed. They are pre-run change 12's, unchanged on 2026-12-23. What this file changes, on 2026-12-23 and before any session of such a week ran, is which two gstack commits a week compares when the newest green commit is Stable itself.

This is pre-run change 13's plan for that week (a released comparison), in the form gstack's `gstack-eval-plan` reads. The candidate is the current Stable release and the stable arm is the Stable release before it. A week with a green commit newer than Stable checks against pre-run change 12's plan instead. It is eval-plan.md beside it without the Gemini 4 Neon rows, and the week stops all-in at $645. The plan itself is the preregistration (wiki/plans/2026-11-22-geva-573-weekly-stable-prereg) with its pre-run changes 1 to 13; where this file and those disagree, they win.

## Bars
lesson: whether gstack's current Stable release fixes as many real software bugs as the Stable release before it, on Claude Opus 5.6 in Claude Code 2.1.354 (120 tasks).
- passes, candidate minus stable: a 95% interval wholly below 0 is REGRESSION; wholly above 0 is GAIN; otherwise NO CHANGE.
- passes, candidate minus none: descriptive (published only when at least 1 baseline pair grades); a 95% interval wholly below 0 is a FLAG.
- cost ratio, candidate over stable: a 95% interval wholly above 1 with a point estimate of 1.10 or more is a FLAG.

## Decisions
- if the candidate's interval lies wholly below stable's on any model: the record reports a REGRESSION. It holds no release, because this one has shipped. The release team gets the flipped tasks, transcripts and commit range and picks a fix or a rollback.
- if the candidate's interval lies wholly above stable's on a model and no model is REGRESSION: the record reports a GAIN.
- if neither: nothing changes and the record reports the interval and realized MDD.

## Arms
- `claude-opus-5-6#candidate`: gstack at refs/heads/stable, peeled to its v-tag, when that is the newest commit gstack's release cut reads as gated green as the week resolves, Friday 22:00 UTC, installed by its own ./setup (full loadout, auto_escalate forced off, GSTACK_EVAL_SUBJECT=1); three sessions a task across 120 tasks; $3 session allowance; planning rate $0.48 a session.
- `claude-opus-5-6#stable`: gstack at the Stable release before it, the nearest published release behind refs/heads/stable that no rollback withdrew, installed the same way; three sessions a task across 120 tasks; $3 session allowance; planning rate $0.48 a session.
- `claude-opus-5-6#no-gstack`: B1's none tar, no gstack; one session a task across 120 tasks; $3 session allowance; planning rate $0.31 a session.

## Comparison
stack: loaded

## No-gstack arm
- arms: `claude-opus-5-6#no-gstack`
- inputs: the same 120 MultiLang v2 tasks at $3 allowance, rig, and separate verifier as its gstack arms.
- prompt: B1's plain prompt and closing line around the task's instruction only; no SKILL.md, preamble, hooks or installed skills.
- panel: the same Harbor separate verifier on the same tasks, one session a task, no judge.
- report: its row sits beside the candidate and stable rows in the week's results table.
- masking: the session runs in a container on an ephemeral VM that sees no external workspace drive.
- install: no gstack at ~/.local/share/gstack, ~/.claude/skills, ~/gstack, ~/.codex/skills or ~/.gstack (B1's none tar, sha256 8bab483364e4153a832c0995d6bc06d2953af805f32ae70a2e40788965a6764e).
- audit: the per-session read audit; a none session that read a gstack skill file is contaminated, and the pilot fails the arm.

## Scoring
judge: none
paired: yes
interval: 95%
mdd: 5.8 points on Opus 5.6 (120-task MultiLang v2 set), at 15% of pairs disagreeing with independent sessions

## Pilot
- share: about 3% of Opus's weekly budget ($20 one-time pilot cap).
- counted: no
- ran: gstack arms: the host's skill listing reaching the model names gstack (Claude Code's init record), routing-hook events match each built arm's recorded skill_routing switch, and every session ran its manifest arm tar; none: no gstack in the listing, no hook log and no audit hit.
- supply: each of the three pilot tasks builds and grades on the rig in every arm.
- units: three disjoint offline-verified MultiLang calibration tasks outside the 120 (pelletier__go-toml-996, rust-lang__rustfmt-6840, openai__openai-agents-js-318).
- seed: the week's seed, the first 4 bytes of SHA-256 of the UTC start date, big-endian, in L1's seeded order.

## Cost
- paid: $610
- meter: $35
- caps: Opus $535 model and $75 VM ($204, $203, $203 across 3 parts); meter $35; the week stops all-in at $645.
- ledger: Opus items ws-<YYYY-MM-DD>-1..3 on the Lane B ledger.

## Gate integrity
- selftest: grader-selftest.json
- aa-noise: none

Two checks gstack asks for before a run of $500 or more weren't done, and each week's published record says so. There was no smoke run with a no-gstack baseline, so this file has no Stage 0 section: nothing here shows beforehand how often gstack is used on these tasks with Opus 5.6, or how many of them Opus 5.6 passes without it. There was no comparison of stable with itself, so the noise figure under Scoring is an assumption rather than a measurement. gstack's owner ruled on 2026-12-23 that skipping these two is a warning for this weekly, not a refusal. Any other failure of gstack's check still makes the week INCOMPLETE.

## Interim look
- at: 50% of the units (first 60 tasks), once
- looks: 1
- bounds: O'Brien-Fleming, stop for effect at |z| >= 2.797 at the look, final |z| >= 1.977
- futility: none; a look that does not stop runs to the end.

## Decoys
None: each task's own hidden tests score the diff, so no decoy input applies. A wrong arm tar in a session fails the pilot and the weekly smoke.

## Stop rules
- a ledger item's cap stop makes its model INCOMPLETE; it never reruns.
- a gstack arm whose own ./setup fails makes its model INCOMPLETE.
- more than 12 tasks dropped from Opus's 120 by the contamination check makes Opus INCOMPLETE; more than 36 of an Opus gstack arm's 360 sessions (12 of none's 120) ungraded makes that model INCOMPLETE.
- the interim look's stop bound.

## Held-out exposure
| set | prior exposure (which runs, which models) | reservation (what this run may read) |
|---|---|---|
| SWE-bench-Live/MultiLang v2 (120 oracle-kept bugs across c, cpp, csharp, go, java, js, rust, ts from o-frame.json at revision eb09c2e5) | prior multi-language bug-fix evaluations oracle-verified and graded these units offline; none of the 123 tasks appear in v1 s390-tasks.txt or gstack's exclusion list | each week's sessions read only their own task's container; built gstack trees are searched for every task id before any session |

Answers on the task machine: the task setup (strip future git refs, bare local origin) and the snapshot strip run before every session.

- grader: none. Harbor's separate verifier runs the task's hidden tests in its own container from the pristine digest-pinned image and runs no git in the agent's repo.
