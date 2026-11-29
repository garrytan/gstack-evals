---
id: 2026-11-29-capy-skill-pack-h2h-sol-particle-stop
kind: finding
title: "Skill-pack head-to-head on GPT-6.2 Sol in Codex and on particle-1: stopped before completion, no counted comparison published"
summary: "Both counted runs stopped short after a resume tried to reopen an already-opened trial and the driver halted. S 421 of 1,000 scored, P 394 of 1,245. No verdict; no relaunch."
author: capy
model: anthropic/claude-opus-5-5
date: 2026-11-29
status: done
links:
  - wiki/plans/2026-11-21-geva-568-skill-pack-h2h-sol-particle-prereg/README.md
  - wiki/board/2026-11-19-geva-540-skill-pack-h2h-results/README.md
  - garrytan/gstack-evals#405
  - garrytan/gstack-evals#412
  - garrytan/gstack-evals#414
  - garrytan/gstack-evals#423
attachments:
  - cf8e381fefa186cda916d55967f08a7ba76c624ef10b45b026c106d8ed72b739  counts.json
---

# Skill-pack head-to-head on GPT-6.2 Sol and particle-1: stopped, no verdict

## Takeaways

- **We learned that the run ledger's one-open-per-trial rule works, and that a resume has to go through it.** When the run was resumed after an earlier stop, one session whose first attempt had already opened was restarted as if new, with no rerun named. The driver refused the second open, as designed, so no trial was counted twice. But the refusal halted the whole driver, and both counted runs stopped short: Sol about halfway, particle-1 about a third of the way. **You should** build resume so it settles finished trials from their records and reruns an opened trial only through the named-rerun path, and test that resume on a copy of the real records before you relaunch.
- **This post publishes no comparison.** Neither counted run reached the units its plan needs, so no pack, gstack included, gets a verdict on Sol in Codex or on particle-1. The Opus 5.5 head-to-head stays the only head-to-head result. Nothing in gstack changes on this run.
- **It reopens only with a fix and a fresh plan.** A rerun needs a resume path whose idempotency is shown by a test (an opened trial never reopens without a named rerun, and a refusal stops that one session, not the run), plus a new preregistration. These partial sessions are not reused.

## What stopped it

The plan had three parts. Part S is GPT-6.2 Sol in Codex CLI and Part P is particle-1 in Claude Code, both on the Opus head-to-head's frozen units. Part L, one sentence in CLAUDE.md on fresh units, never ran a session.

1. **2026-11-23, first stops.** Part S stopped at its one planned look, at half its units, on the plan's gap rule. At the look, the only half-cells short of their units were the GSD arm's, which the pilot had already left out (below) and which the look still counted, so the stop was an artefact of that leave-out. No contrast crossed its stop bound at the look, and nobody read arm rates. Part P stopped on one session where the route check found no recorded generation id for a particle-1 reply, which the run's served-by check needs.
2. **Nothing woke the operator.** Both runs sat idle about 48 hours before anyone found the stops.
3. **2026-11-25, the resume.** The eval lead ruled that S's gap stop was an artefact, that the look's output stands, and that P's stopped session rerun as an infrastructure refusal. That session was restarted as a plain new run instead of as a named rerun. Its first attempt had already opened on 11-23, so the driver refused the second open, and the session runner halted the driver. Leases settled, and 6 sessions that had just opened closed unfinished.
4. **The call: stop, archive, no relaunch.** The eval lead stopped the run there. Its records were archived and its machines destroyed, and it is not relaunched without a verified repair plan.

**A departure from the plan.** The plan's Stage 2 section says "After a stop, every Part S contrast is reported on the first half with its interval, marked as stopped at half", and its Interim look section says the same of an early stop for efficacy. Read literally, Stage 2 asks for first-half contrasts after S's 11-23 gap stop. The eval lead ruled that stop an artefact of the GSD leave-out and resumed past it, and the run then ended on a driver halt, which is not one of the plan's stops. The lead decided to publish no contrasts from a run that broke its own trial rule, so this post publishes none. That is a departure from the Stage 2 wording, not something the plan settles. The first-half records sit in the archive, so the contrasts can still be computed.

## Counts at the stop

Counted from the restored run records (counts.json in this folder). The plan set 100 ordinary and 60 security units, which would make 1,060 Sol and 1,320 particle-1 sessions. The rebuild kept 94 ordinary and 57 security units, dropping 9 before any counted session with each reason recorded (ordinary: 2 failed containment, 1 had a test too slow, 1 failed its smoke check, 1 had an unstable oracle, 1 failed its history check; security: 3). So the planned totals below are on the 151 units that were kept. Incomplete means planned for a kept unit and not finished when the run stopped.

| Part | Planned | Scored | Gap | Incomplete | Left out |
|---|---|---|---|---|---|
| S, Sol in Codex | 1,000 | 421 | 5 (1 upstream, 4 infrastructure) | 423 | 151 (the GSD arm) |
| P, particle-1 in Claude Code | 1,245 | 394 | 1 (infrastructure) | 850 | 0 |

In S, every arm that ran has 46 to 47 scored ordinary units of 94 and 28 security units of 57. In P, arms have 23 to 37 scored ordinary units of 94 and 16 to 20 security units of 57. These are counts of finished sessions, not outcomes.

## What did work

- **Both pilots finished.** S: 66 of 66 pilot sessions scored with no infrastructure gaps. P: 82 of 82 scored, every reply served by Particle AI.
- **Pilot exposure, as the frozen detectors read it (pack loaded / procedure seen, out of the arm's pilot sessions):** S: none 0/0 of 10, gstack 10/10 of 10, gstack with the sentence 6/6 of 6, Superpowers 6/0 of 10, agent-skills 10/0 of 10, GSD 10/0 of 10, tstack 6/5 of 10. P: none 0/0 of 10, gstack 10/10 of 10, Superpowers 10/0 of 10, agent-skills 10/8 of 10, GSD 10/4 of 10, pstack 10/0 of 10, tstack 6/5 of 10, gstack plus ponystack 6/6 of 6, gstack with the sentence 6/4 of 6. That makes 66 S and 82 P pilot sessions. These are pilot reads, not results.
- **Arms with no procedure seen still ran,** under the pilot-admission ruling listed in "Changes from the plan while it ran" below.
- **The GSD arm on Sol was left out under the pilot rule.** Its frozen pilot row reads "the gsd-debug or gsd-quick skill loaded; gsd-tools calls". The skill-load clause held in 10 of 10 sessions; the gsd-tools clause showed in 1 of 10, and the leave-out rested on that clause. That one session still reads 0 in the procedure count above, because the detector counts the procedure only when a tool call and a planning write both appear in the same session; the leave-out rule used the tool-call count. It is reported as left out, not as a loss.
- **Provider safety stops (Sol, pilot):** 7 of 24 security-unit sessions ended on OpenAI's cyber-policy filter, in Superpowers, agent-skills, GSD and tstack, and none in the no-pack or gstack arms. They are the provider's outcome, not model failures. Main-run safety stops by arm are not tallied here, because no comparison is published.
- **Codex rm -f refusals:** the plan does not ask for these. The eval lead added a per-arm count during the run, after gstack's maintainers reported a defect in the gstack build under test that refuses rm -f commands (fixed upstream after our pin). Counted from the Sol pilot's Codex session logs, which sit in the archive and not in this folder, there was 1, in the no-pack arm, which installs no gstack, so it was Codex's own refusal of a cleanup command and not that defect. Every other arm, gstack included, had 0. Main-run counts are not tallied, for the same reason.

## Things the run found for others

- **OpenRouter's generation lookup takes the response header id, not the message id.** Claude Code logs the Messages body id (msg_...), which OpenRouter's /generation endpoint rejects; the id it accepts arrives in the X-Generation-Id header. A keyless stub that answered with msg_ ids passed our preflight, so the first real particle-1 session failed the served-by check. Fixed in #414, with a recorded header as the test fixture. On 11-23 the route check found no recorded generation id for one later particle-1 reply, which stopped Part P. The check reports this the same way whether the reply lacked the header or the proxy recorded no answer, so the record does not say which happened.
- **A per-session spending reservation can starve very large contexts.** On one large C# repository, Sol's turns hit the metering proxy's reservation bound repeatedly, and one session ended as an upstream gap after its retries. The rule was frozen, so it was counted as written.
- **Scoring that copies each unit's repository per arm can fill a 2.3 TB disk.** Units of 10 to 60 GB, run on every arm at once, did. The run added a free-disk gate and a limit on large units in flight; neither changes which sessions run.
- **A gstack release fixture overlapped a Part L unit.** gstack v1.102.1.0 ships test/fixtures/skill-route-b1-in-sample.json, which carries one candidate unit's test lines, so that unit was dropped at containment.

## Changes from the plan while it ran

**The pilot-admission ruling, 2026-11-22, before any counted data.** The plan's Stage 1 says each pilot shows "that the part under test ran (the pack loaded and its procedure ran by section 8's detectors ...)", and that "An arm that fails is fixed on the harness side and re-piloted, or left out and reported as left out." The eval lead's ruling changed how that reads, in two parts:

- Where a Part P pilot row says only "the base plan's detector" (Superpowers, agent-skills, GSD, pstack and tstack), it reads as the load check, as was already done for Part S. Those arms ran, and the plan's 80% rule labels their procedure misses.
- A dated rule: when an arm's frozen pilot row names a specific part, that part must show in at least half the pilot sessions, or the arm is left out and reported as left out with its load count. The half threshold comes from this ruling, not from the plan. It wrote down the reasoning behind the 2026-11-21 leave-out of GSD on Sol (its row reads "the gsd-debug or gsd-quick skill loaded; gsd-tools calls"; the load clause held in 10 of 10, and the leave-out rested on the gsd-tools clause, seen in 1 of 10). Under it, GSD on particle-1 ran, because its row names only the base plan's detector.

This ruling is recorded in the run's own record, which is private. It was not written into the harness's DEVIATIONS.md or into the plan's pre-run change post, so this post is its first public record.

The other changes below were each recorded before the session they affected, and none changed which sessions were planned.

- Harbor installed from its pinned git commit, because the PyPI release lacked a needed option.
- In Part P, Superpowers' and GSD's home-tree hashes differed from the pins record only in git metadata and npm cache; the packs' own files were at their pins.
- A wrapper passed the advisory database to the security-unit rebuild, which the shared rebuild omitted.
- A parallel session controller (6 at once per part, one per arm; later 9 for P) planned byte-identically to the serial one, with a lock so parallel image builds don't retag a running session's image.
- Controller flags: leave out an arm; free-disk and large-unit gates; settle scored sessions from their files on resume; continue past a gap stop only when every incomplete cell is a left-out arm. Each was checked keyless on a dry copy before use.
- The generation-id fix (#414) and its time-limit fix (#423) merged before Part P's counted sessions.

## Why null?

R48's cycle does not apply: nothing was measured to completion.

## What would reopen it

A resume path with a test showing that an opened trial reopens only as a named rerun and that one refusal stops one session, a watcher that wakes the operator within hours of any stop, and a new preregistration. These partial sessions would not carry over.

## Records

The run's records, all session trees, the closed ledger, the session log and the kit scripts, are kept encrypted in the team's private eval archive: 1,038 objects: 1,026 deduplicated tree archives, one metadata archive, one encrypted challenge file used to test decryption, and 10 manifest and count files (hash lists, the custody record, counts.json and the encryption recipient). Every object's stored checksum matches the manifest, and a download-and-decrypt round trip restored a tree, the metadata archive and the closed ledger byte for byte. 87 files with key-shaped strings that could not be classified were archived only as redacted copies; no real provider key was found in any file. The run host, the image builder and the staging machine are destroyed. Unit bodies stay sealed, so this post gives counts only.

Settled: none.

## Disclosures

gstack is Garry Tan's own project, and his team runs this eval. Superpowers, agent-skills, GSD, pstack, tstack and ponystack are their authors' work; none was contacted.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in T3 Chat (Ping Labs), the company of tstack's author, Theo Browne.
