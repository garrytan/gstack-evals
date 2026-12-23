# gstack weekly benchmark: the release candidate against stable and no gstack, on Claude Opus 5.6 (120 tasks) and Gemini 4 Neon (20-task stratified slice) (gstack's eval-plan form)

frozen: 2026-12-23

The tasks, sizes, caps, stop rules and verdict rules are unchanged from pre-run change 11, dated 2026-12-06. What changed on 2026-12-23 is the Opus model (Claude Opus 5.5 to 5.6) and its Claude Code version (2.1.312 to 2.1.354), before any session of this series ran and before any result.

This file restates the weekly stable number's frozen plan for pre-run change 12, which starts series 2 at 2026-W52: Claude Opus 5.6 in Claude Code 2.1.354 on pre-run change 9's 120-task oracle-verified SWE-bench-Live/MultiLang v2 manifest (harness task-set key swerebench-multilang, source revision eb09c2e5db6e4c5a95e01c903c8fd1d5da33c4f3), and Gemini 4 Neon in Claude Code 2.1.312 via OpenRouter (google-vertex/global ZDR) on pre-run change 11's 20-task language-stratified MultiLang v2 subset, in the form gstack's `gstack-eval-plan` reads. A series 2 week that runs Opus alone checks against eval-plan-opus.md beside this file. A week from series 1 (2026-W48 to 2026-W51, Claude Opus 5.5) checks against the plan it ran under, and its numbers are never compared with series 2's. The plan itself is the preregistration (wiki/plans/2026-11-22-geva-573-weekly-stable-prereg) with its pre-run changes 1 to 12; where this file and those disagree, they win.

## Bars
lesson: whether this week's gstack release candidate fixes as many real software bugs as the current stable release, on Claude Opus 5.6 in Claude Code 2.1.354 (120 tasks) and Gemini 4 Neon in Claude Code via OpenRouter google-vertex/global (20-task stratified subset), each model read on its own and never pooled.
- passes, candidate minus stable, per model: a 95% interval wholly below 0 is that model's HOLD; wholly above 0 is its GAIN; otherwise NO CHANGE. The week is HOLD when any model is.
- passes, candidate minus none: descriptive (published only when at least 1 baseline pair grades); a 95% interval wholly below 0 is a FLAG.
- cost ratio, candidate over stable: a 95% interval wholly above 1 with a point estimate of 1.10 or more is a FLAG.

## Decisions
- if the candidate's interval lies wholly below stable's on any model: gstack's release cut holds regular, forced and blocker cuts that contain the measured commit and whose stable does not, and the release team gets the flipped tasks, transcripts and commit range.
- if the candidate's interval lies wholly above stable's on a model and no model is HOLD: the record reports a GAIN and nothing is held.
- if neither: the release ships as normal and the record reports each model's interval and realized MDD.

## Arms
- `claude-opus-5-6#candidate`: gstack at the newest first-parent commit of main that gstack's release cut reads as gated green when the week resolves, Friday 22:00 UTC, installed by its own ./setup (full loadout, auto_escalate forced off, GSTACK_EVAL_SUBJECT=1); three sessions a task across 120 tasks; $3 session allowance; planning rate $0.48 a session.
- `claude-opus-5-6#stable`: gstack at refs/heads/stable, peeled to its v-tag, installed the same way; three sessions a task across 120 tasks; $3 session allowance; planning rate $0.48 a session.
- `claude-opus-5-6#no-gstack`: B1's none tar, no gstack; one session a task across 120 tasks; $3 session allowance; planning rate $0.31 a session.
- `google/gemini-4-neon-20261118#candidate`: gstack at the newest first-parent commit of main that gstack's release cut reads as gated green when the week resolves, Friday 22:00 UTC, sharing Claude Code's built candidate tar, routed through OpenRouter (google-vertex/global, zdr true, data_collection deny, settled at max of token price and provider_cost_usd), with auto_escalate forced off and GSTACK_EVAL_SUBJECT=1; three sessions a task across the 20-task stratified MultiLang v2 slice; $5 session allowance; planning rate $2.09 a session.
- `google/gemini-4-neon-20261118#stable`: gstack at refs/heads/stable, peeled to its v-tag, sharing Claude Code's built stable tar on the same OpenRouter route; three sessions a task across the 20-task slice; $5 session allowance; planning rate $1.91 a session.
- `google/gemini-4-neon-20261118#no-gstack`: B1's none tar, no gstack, on the same OpenRouter route; one session a task across the 20-task slice; $5 session allowance; planning rate $2.07 a session.

## Comparison
stack: loaded

## No-gstack arm
- arms: `claude-opus-5-6#no-gstack`, `google/gemini-4-neon-20261118#no-gstack`
- inputs: each model's own task set (Opus: 120 MultiLang v2 tasks at $3 allowance; Neon: 20-task stratified MultiLang v2 subset at $5 allowance), rig, and separate verifier as its gstack arms.
- prompt: B1's plain prompt and closing line around the task's instruction only; no SKILL.md, preamble, hooks or installed skills.
- panel: the same Harbor separate verifier on the same tasks, one session a task, no judge.
- report: its row sits beside the candidate and stable rows in the week's results table.
- masking: the session runs in a container on an ephemeral VM that sees no external workspace drive.
- install: no gstack at ~/.local/share/gstack, ~/.claude/skills, ~/gstack, ~/.codex/skills or ~/.gstack (Opus and Neon: B1's none tar, sha256 8bab483364e4153a832c0995d6bc06d2953af805f32ae70a2e40788965a6764e).
- audit: the per-session read audit; a none session that read a gstack skill file is contaminated, and the pilot fails the arm.

## Scoring
judge: none
paired: yes
interval: 95%
mdd: 5.8 points on Opus 5.6 (120-task MultiLang v2 set) and 14.2 points on Gemini 4 Neon (20-task stratified MultiLang v2 slice), at 15% of pairs disagreeing with independent sessions

## Pilot
- share: about 3% of Opus's weekly budget ($20 one-time pilot cap) and 7% of Neon's weekly budget ($35 one-time pilot cap for 9 sessions at $5 allowance and 2 concurrent).
- counted: no
- ran: gstack arms: the host's skill listing reaching the model names gstack (Claude Code's init record), routing-hook events match each built arm's recorded skill_routing switch, and every session ran its manifest arm tar; none: no gstack in the listing, no hook log and no audit hit.
- supply: each of the three pilot tasks builds and grades on the rig in every arm.
- units: three disjoint offline-verified MultiLang calibration tasks outside the 120 (pelletier__go-toml-996, rust-lang__rustfmt-6840, openai__openai-agents-js-318).
- seed: the week's seed, the first 4 bytes of SHA-256 of the UTC start date, big-endian, in L1's seeded order.

## Cost
- paid: $1,090
- meter: $55
- caps: Opus $535 model and $75 VM ($204, $203, $203 across 3 parts), Neon $465 model and $15 VM ($480 in 1 host item: neon-smoke, neon-s390-1 first 10 tasks, and neon-s390-2 remaining 10 tasks after CONTINUE); meter $35 Opus + $20 Neon; the week stops all-in at $1,145 ($645 Opus alone).
- ledger: Opus items ws-<YYYY-MM-DD>-1..3 and Neon item ws-<YYYY-MM-DD>-neon-1 on the Lane B ledger.

## Gate integrity
- selftest: grader-selftest.json
- aa-noise: none

Two checks gstack asks for before a run of $500 or more weren't done, and each week's published record says so. There was no smoke run with a no-gstack baseline, so this file has no Stage 0 section: nothing here shows beforehand how often gstack is used on these tasks with Opus 5.6, or how many of them Opus 5.6 passes without it. There was no comparison of stable with itself, so the noise figure under Scoring is an assumption rather than a measurement. gstack's owner ruled on 2026-12-23 that skipping these two is a warning for this weekly, not a refusal. Any other failure of gstack's check still makes the week INCOMPLETE.

## Interim look
- at: 50% of each model's units (first 60 tasks on Opus v2, first 10 tasks on Neon v2 20-task slice), once per model
- looks: 1
- bounds: O'Brien-Fleming, stop for effect at |z| >= 2.797 at the look, final |z| >= 1.977
- futility: none; a look that does not stop runs to the end.

## Decoys
None: each task's own hidden tests score the diff, so no decoy input applies. A wrong arm tar in a session fails the pilot and the weekly smoke.

## Stop rules
- a ledger item's cap stop makes its model INCOMPLETE; it never reruns.
- a gstack arm whose own ./setup fails makes its model INCOMPLETE.
- more than 12 tasks dropped from Opus's 120 by the contamination check makes Opus INCOMPLETE; more than 2 tasks dropped from Neon's 20-task slice makes Neon INCOMPLETE; more than 36 of an Opus gstack arm's 360 sessions (12 of none's 120) or more than 6 of a Neon gstack arm's 60 sessions (2 of none's 20) ungraded makes that model INCOMPLETE.
- each model's interim look's stop bound, for that model.
- the week is INCOMPLETE only when every model is; one model's INCOMPLETE leaves the other model's verdict standing.

## Held-out exposure
| set | prior exposure (which runs, which models) | reservation (what this run may read) |
|---|---|---|
| SWE-bench-Live/MultiLang v2 (Opus: 120 oracle-kept bugs across c, cpp, csharp, go, java, js, rust, ts from o-frame.json at revision eb09c2e5; Neon: 20-task language-stratified subset across all 8 languages and 20 distinct repos, 0 overlap with pilots or v1) | prior multi-language bug-fix evaluations oracle-verified and graded these units offline; none of the 123 tasks appear in v1 s390-tasks.txt or gstack's exclusion list | each week's sessions read only their own task's container; built gstack trees are searched for every task id before any session |

Answers on the task machine: the task setup (strip future git refs, bare local origin) and the snapshot strip run before every session.

- grader: none. Harbor's separate verifier runs the task's hidden tests in its own container from the pristine digest-pinned image and runs no git in the agent's repo.
