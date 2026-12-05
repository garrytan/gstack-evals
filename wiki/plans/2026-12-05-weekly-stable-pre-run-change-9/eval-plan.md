# gstack weekly benchmark: the release candidate against stable and no gstack, on Claude Opus 5.5, GPT-6.2 Sol (high), and Gemini 4 Neon (gstack's eval-plan form)

frozen: 2026-12-05

This file restates the weekly stable number's frozen plan with pre-run change 9's oracle-verified 120-task SWE-bench-Live/MultiLang v2 manifest (harness task-set key swerebench-multilang, source revision eb09c2e5db6e4c5a95e01c903c8fd1d5da33c4f3), GPT-6.2 Sol at reasoning effort high, and the feature-flagged Gemini 4 Neon wing (off until its pilot and budget sign-off pass), in the form gstack's `gstack-eval-plan` reads, so that a three-model week's results table passes `gstack-eval-plan results --check` before its record publishes. A week that runs Opus and Sol checks against pre-run change 6's eval-plan.md; a week that runs Opus alone checks against pre-run change 2's. The plan itself is the preregistration (wiki/plans/2026-11-22-geva-573-weekly-stable-prereg) with its pre-run changes 1 to 9; where this file and those disagree, they win.

## Bars
lesson: whether this week's gstack release candidate fixes as many real software bugs as the current stable release, on Claude Opus 5.5 in Claude Code, GPT-6.2 Sol in Codex CLI 0.170.0 at effort high, and Gemini 4 Neon in Claude Code via OpenRouter (google-vertex/global), each model read on its own and never pooled.
- passes, candidate minus stable, per model: a 95% interval wholly below 0 is that model's HOLD; wholly above 0 is its GAIN; otherwise NO CHANGE. The week is HOLD when any model is.
- passes, candidate minus none: descriptive (published only when at least 1 baseline pair grades); a 95% interval wholly below 0 is a FLAG.
- cost ratio, candidate over stable: a 95% interval wholly above 1 with a point estimate of 1.10 or more is a FLAG.

## Decisions
- if the candidate's interval lies wholly below stable's on any model: gstack's release cut holds regular, forced and blocker cuts that contain the measured commit and whose stable does not, and the release team gets the flipped tasks, transcripts and commit range.
- if the candidate's interval lies wholly above stable's on a model and no model is HOLD: the record reports a GAIN and nothing is held.
- if neither: the release ships as normal and the record reports each model's interval and realized MDD.

## Arms
- `claude-opus-5-5#candidate`: gstack at the newest first-parent commit of main that gstack's release cut reads as gated green when the week resolves, Friday 22:00 UTC, installed by its own ./setup (full loadout, auto_escalate forced off, GSTACK_EVAL_SUBJECT=1); three sessions a task; planning rate $0.48 a session.
- `claude-opus-5-5#stable`: gstack at refs/heads/stable, peeled to its v-tag, installed the same way; three sessions a task; $0.48 a session.
- `claude-opus-5-5#no-gstack`: B1's none tar, no gstack; one session a task; $0.31 a session.
- `gpt-6.2-sol#candidate`: gstack at the newest first-parent commit of main that gstack's release cut reads as gated green when the week resolves, Friday 22:00 UTC, installed by its own ./setup (./setup --host codex --no-browser, no --model, auto_escalate forced off, GSTACK_EVAL_SUBJECT=1, hooks trusted with --dangerously-bypass-hook-trust), running Codex CLI 0.170.0 at reasoning effort high; three sessions a task; planning rate $0.14 a session (subject to re-pin after high-effort pilot).
- `gpt-6.2-sol#stable`: gstack at refs/heads/stable, peeled to its v-tag, installed the same way at reasoning effort high; three sessions a task; $0.14 a session.
- `gpt-6.2-sol#no-gstack`: B2's empty ~/.codex tar (cx-none), no gstack, running Codex CLI 0.170.0 at reasoning effort high; one session a task; $0.101 a session.
- `google/gemini-4-neon-20261118#candidate`: gstack at the newest first-parent commit of main that gstack's release cut reads as gated green when the week resolves, Friday 22:00 UTC, sharing Claude Code's built candidate tar, routed through OpenRouter (google-vertex/global, zdr true, data_collection deny, settled at max of token price and provider_cost_usd), with auto_escalate forced off and GSTACK_EVAL_SUBJECT=1; three sessions a task; planning rate $0.36 a session.
- `google/gemini-4-neon-20261118#stable`: gstack at refs/heads/stable, peeled to its v-tag, sharing Claude Code's built stable tar on the same OpenRouter route; three sessions a task; $0.36 a session.
- `google/gemini-4-neon-20261118#no-gstack`: B1's none tar, no gstack, on the same OpenRouter route; one session a task; $0.23 a session.

## Comparison
stack: loaded

## No-gstack arm
- arms: `claude-opus-5-5#no-gstack`, `gpt-6.2-sol#no-gstack`, `google/gemini-4-neon-20261118#no-gstack`
- inputs: the same task set (v1 130 Python tasks or v2 120 MultiLang tasks), rig, separate verifier and $3 allowance as the gstack arms.
- prompt: B1's plain prompt and closing line around the task's instruction only; no SKILL.md, preamble, hooks or installed skills.
- panel: the same Harbor separate verifier on the same tasks, one session a task, no judge.
- report: its row sits beside the candidate and stable rows in the week's results table.
- masking: the session runs in a container on an ephemeral VM that sees no external workspace drive.
- install: no gstack at ~/.local/share/gstack, ~/.claude/skills, ~/gstack, ~/.codex/skills or ~/.gstack (Opus and Neon: B1's none tar, sha256 8bab483364e4153a832c0995d6bc06d2953af805f32ae70a2e40788965a6764e; Sol: B2's empty ~/.codex tar, sha256 f62c63eb30ec31a2b49dab82c7f65e7e59d8bc2b7f8b76f5ae2a30597ddb1d6b).
- audit: the per-session read audit; a none session that read a gstack skill file is contaminated, and the pilot fails the arm.

## Scoring
judge: none
paired: yes
interval: 95%
mdd: 5.8 points on the 120-task MultiLang v2 set (5.5 points on v1 130 tasks) at 15% of pairs disagreeing with independent sessions

## Pilot
- share: about 3% of each model's weekly budget (Opus, Sol and Neon each under a $20 one-time pilot cap).
- counted: no
- ran: gstack arms: the host's skill listing reaching the model names gstack (Claude Code's init record; Codex's skills list in the root rollout), routing-hook events match each built arm's recorded skill_routing switch, and every session ran its manifest arm tar; none: no gstack in the listing, no hook log and no audit hit. On Sol the row rests on the listing and the hook's own log, never on skill-open counts, which are a floor (#471).
- supply: each of the three pilot tasks builds and grades on the rig in every arm.
- units: for v2, three disjoint offline-verified MultiLang calibration tasks outside the 120 (pelletier__go-toml-996, rust-lang__rustfmt-6840, openai__openai-agents-js-318); for v1, the three Python calibration tasks (psd-tools__psd-tools-593, BerriAI__litellm-16526, schemathesis__schemathesis-3195).
- seed: the week's seed, the first 4 bytes of SHA-256 of the UTC start date, big-endian, in L1's seeded order.

## Cost
- paid: $1,321
- meter: $75
- caps: Opus $535 model and $75 VM ($204, $203, $203), Sol $196 model and $35 VM ($77 x 3), Neon $405 model and $75 VM ($160 x 3); meter $35 Opus + $20 Sol + $20 Neon; the week stops all-in at $1,396 ($896 while NEON_ENABLED is false).
- ledger: Opus items ws-<YYYY-MM-DD>-1..3, Sol items ws-<YYYY-MM-DD>-sol-1..3, and Neon items ws-<YYYY-MM-DD>-neon-1..3 on the Lane B ledger.

## Interim look
- at: 50% of the units (first 60 tasks on v2, first 65 tasks on v1), once per model
- looks: 1
- bounds: O'Brien-Fleming, stop for effect at |z| >= 2.797 at the look, final |z| >= 1.977
- futility: none; a look that does not stop runs to the end.

## Decoys
None: each task's own hidden tests score the diff, so no decoy input applies. A wrong arm tar in a session fails the pilot and the weekly smoke.

## Stop rules
- a ledger item's cap stop makes its model INCOMPLETE; it never reruns.
- a gstack arm whose own ./setup fails makes its model INCOMPLETE.
- more than 12 tasks dropped by the contamination check on v2 (13 on v1) makes every model INCOMPLETE; more than 36 of a gstack arm's 360 sessions (12 of none's 120) ungraded on v2 (39 and 13 on v1) makes that model INCOMPLETE.
- each model's interim look's stop bound, for that model.
- the week is INCOMPLETE only when every model is; one model's INCOMPLETE leaves the other models' verdicts standing.

## Held-out exposure
| set | prior exposure (which runs, which models) | reservation (what this run may read) |
|---|---|---|
| SWE-bench-Live/MultiLang v2 (120 oracle-kept bugs across c, cpp, csharp, go, java, js, rust, ts from o-frame.json at revision eb09c2e5, 88 repos measured / 90 with 3 pilots, 0 overlap with v1 s390-tasks.txt) | prior multi-language bug-fix evaluations (skill-pack head-to-head and core10-h124 bug-fix confirmation) oracle-verified and graded these units offline; none of the 123 tasks appear in v1 s390-tasks.txt or gstack's exclusion list | each week's sessions read only their own task's container; built gstack trees are searched for every task id before any session |

Answers on the task machine: the task setup (strip future git refs, bare local origin, plus Codex 0.170.0 for Sol) and the snapshot strip run before every session.

- grader: none. Harbor's separate verifier runs the task's hidden tests in its own container from the pristine digest-pinned image and runs no git in the agent's repo.
