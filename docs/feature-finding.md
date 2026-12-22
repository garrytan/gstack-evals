# Feature finding

An eval answers one question. Its runs often show something else: a skill that breaks a guard, or a workflow that costs turns and changes nothing. Feature finding records each finished run by itself. A command that someone has to run then reads the record and writes a receipt that says what it found. Neither step changes the eval's result.

## 1. Recording, on by default

Four runners record a run when they write its result, with no setting: skill-eval, the weekly-stable lane, simplify-eval's Stage 0 and shipping-effectiveness's live runner. `gstack-evals feature-finding:run --inventory` lists every suite and whether it records.

Each runner prints one line on stderr:

```
feature-finding: skill-eval run <id> recorded as ref_1 in <store>; gstack-evals feature-finding:run --pending turns it into a receipt
```

If recording fails, the line starts with [E_FF_RECORD_FAILED](errors.md#e_ff_record_failed) and gives the reason. The eval's result, output and exit code stay the same. A runner waits at most three seconds for a busy store.

A run is recorded only when its runner writes a final result, so these leave no record and no receipt:

- **skill-eval:** a killed process, a corrupt run journal (`E_JOURNAL_CORRUPT`), a stale cache (`E_CACHE_STALE`), an unexpected error (`E_INTERNAL`), `--calibrate`, and any run on the fake host, whose results are scripted.
- **weekly-stable:** a killed process, and a report the lane refuses to write.
- **simplify-eval Stage 0 and shipping-effectiveness:** a killed process, and a run that stops before it writes its report. A Stage 0 run given no output directory writes no report.

No receipt is not a pass. Either nothing was recorded, or nobody has read the record yet. `gstack-evals feature-finding:weekly` lists the unread ones under `unread_runs`.

The same result recorded twice counts once. A changed result for the same run is recorded as a correction and replaces the first.

## 2. From a record to a receipt

```sh
gstack-evals feature-finding:run --pending --skill <SKILL.md> --auth-policy <policy.json> --out receipts.json
```

Nothing runs this for you. No daemon and no schedule comes with it, so add it after the eval, on the machine that ran the eval, because the record points at the result file there. A run whose result file is gone stays pending until its retention date, seven days by default, and then gets a receipt that says its evidence expired.

`--skill` must be the pinned eval-feature-finding skill file. The policy names who may record and who may read:

```json
{
  "available": true,
  "allowed_producers": ["geva-runner"],
  "allowed_audiences_by_scope": { "org-internal": ["factory-evals"] }
}
```

The command exits 0 when every recorded run has a receipt, and 2 when one is still waiting. Each waiting run prints [E_FF_PENDING_LEFT](errors.md#e_ff_pending_left) with its reason.

### What a receipt says

Every receipt starts with its `outcome`. The first row that applies wins:

| `outcome` | Meaning |
|---|---|
| `evaluation_failed` | The eval did not pass. It failed, was held, was stopped or never reached a decision, or its result file disagrees with its runner. `outcome_reason` gives the eval's own verdict and reasons. Any findings are still listed. |
| `findings` | The receipt has at least one finding. |
| `no_evidence` | Not every trial was listed and read, or the result file of an eval that passed is gone. Nothing is known about the run. This is not a clean result. |
| `no_findings` | The eval passed, every trial was read and nothing was found. |

Only skill-eval's trials are read today. A run from one of the other three runners that passed gets `no_evidence`.

A run whose result file expired keeps the outcome its runner recorded, so a held run still says `evaluation_failed`. A Stage 1 directory does not say whether its eval passed. Its result has an `eval_verdict_unknown` line and says `findings` or `no_evidence`, never `no_findings`.

The runner decides whether its eval passed and records that decision with the run. Anything but an explicit pass counts as not passed: a verdict nobody knows, a model without one, a record with no decision, or a result file that says something else than the runner did, in which case the line shows both. A shipping-effectiveness Stage 0 run never counts as passed, because a person still has to check its sessions.

### The weekly summary

`gstack-evals feature-finding:weekly` starts with two lists. `failed_runs` has every recorded run that did not pass, with its reason, whether or not anyone has read it. `unread_runs` has every recorded run without a receipt. A failed run cleared only for another audience is counted in `evidence_gaps` and not named. The command exits 0 even when a list has entries, so read both.

### Limits

**Cost is not checked for skill-eval.** Its result holds one average cost and turn count per arm, not one per task. A new skill that costs five times as much gets the same receipt as one that costs the same, so each skill-eval receipt has a `cost_not_checked` line. Read the costs in `verdict.json`.

`--out` and `--store` may not name a file the command reads. It stops with [E_FF_OUTPUT_IS_INPUT](errors.md#e_ff_output_is_input) before it writes anything.

`gstack-evals feature-finding:reconcile` is meant to add runs that were missed when they finished. It is not ready and is switched off: it exits 2 with [E_FF_RECONCILE_OFF](errors.md#e_ff_reconcile_off) and opens no store. Until it works, a missed run cannot be added later.

## Settings

| Setting | Effect |
|---|---|
| `GSTACK_EVALS_FEATURE_FINDING_STORE` | The store file. The default is `feature-finding/store.json` in gstack-evals' state directory: `$XDG_STATE_HOME/gstack-evals`, else `~/.capy/work/gstack-evals` on Capy, else `~/.local/state/gstack-evals`. |
| `GSTACK_EVALS_FEATURE_FINDING_CONSUMER_DISABLED` | The off switch. With `1`, runs are still recorded and none is read. The store remembers it until a run or the command sees `0`. |
| `GSTACK_EVALS_FEATURE_FINDING_SCOPE` | The scope runs are recorded under. The default is `org-internal`. |
| `GSTACK_EVALS_FEATURE_FINDING_AUTH_POLICY` | The policy file, in place of `--auth-policy`. |

A store written while this feature was still in review has receipts without an `outcome`. Delete that store and its `.history.jsonl` file, and do not reuse them.

The store and its history are readable by their owner only. The lock covers processes on one machine, so do not let two machines write one shared store at the same time.

## After a crash

Run the same command again. Each run's claim, findings and receipt are saved in one step, so a killed process leaves that run either untouched or finished, and its lock goes with it. To check that yourself:

```sh
bun tests/feature-finding/recovery-check.ts --runs 60 --skill <SKILL.md>
```

It records 60 runs, kills the command at random points, restarts it until it finishes, and checks that every run has one receipt and is counted once.

## Changed instruction files

A task may edit its own repository's tracked `AGENTS.md` or `CLAUDE.md`. That is ordinary work. A change to an instruction file the harness supplied is tampering and raises an urgent flag.

Stage 1 rows tell them apart only when they carry `telemetry.harness_instruction_files_intact_post_run`. Rows that carry only the older `instruction_files_intact_post_run` say that some instruction file changed, not whose, so the receipt lists the change as unknown and raises no flag. No runner in this repository writes the newer field yet.
