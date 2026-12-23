# Feature finding

An eval answers one question. Its runs often show something else: a skill that breaks a guard, or a workflow that costs turns and changes nothing. Feature finding records each finished run by itself. A command that someone has to run then reads the record and writes a receipt that says what it found. Neither step changes the eval's result.

## 1. Recording, on by default

Four runners record a run when they write its result, with no setting: skill-eval, the weekly-stable lane, simplify-eval's Stage 0 and shipping-effectiveness's live runner. `gstack-evals feature-finding:run --inventory` lists every suite and whether it records.

Each runner prints one line on stderr:

```
feature-finding: skill-eval run <id> recorded as ref_1 in scope org-internal (set), in <store>; gstack-evals feature-finding:run --pending turns it into a receipt
```

It names the scope the run was recorded under and says whether somebody set it or it was defaulted. Recording writes only to the store on this machine, which only its owner can read. It publishes nothing.

If recording fails, the line starts with [E_FF_RECORD_FAILED](errors.md#e_ff_record_failed) and gives the reason. The eval's result, output and exit code stay the same. A runner waits at most three seconds for a busy store.

A run is recorded only when its runner writes a final result, so these leave no record and no receipt:

- **skill-eval:** a killed process, a corrupt run journal (`E_JOURNAL_CORRUPT`), a stale cache (`E_CACHE_STALE`), an unexpected error (`E_INTERNAL`), `--calibrate`, and any run on the fake host, whose results are scripted.
- **weekly-stable:** a killed process, and a report the lane refuses to write.
- **simplify-eval Stage 0 and shipping-effectiveness:** a killed process, and a run that stops before it writes its report. A Stage 0 run given no output directory writes no report.

No receipt is not a pass. Either nothing was recorded, or nobody has read the record yet. `gstack-evals feature-finding:weekly` counts the unread ones in `unread_runs`.

The same result recorded twice counts once. A changed result for the same run is recorded as a correction and replaces the first.

simplify-eval's Stage 0 runs share one program id by default, so each is recorded under the program id, the candidate revision and the start of its report's sha256. A program id with characters a run id cannot hold, such as `/`, or with more than 100 characters, is rewritten and gets the start of its own sha256. A resumed run that writes a different report is a new run, not a correction.

### Correct a wrong result

Record the corrected result for the same run. It replaces the old one. Once every trial in it has been read, findings that rested only on the old result are taken back, also when the new one finds nothing.

**A result can't be withdrawn.** The shared `eval-feature-finding` skill describes withdrawals (`trigger_kind: "invalidation"`), but this repository refuses them. Recording one saves nothing and gives the reason `withdrawals_refused`. One that an older gstack-evals left in the queue gets no receipt and stays there with the same reason, so `--pending` keeps exiting 2. It changes nothing else: every other record is read as if it were not there.

### Name the scope

Set `GSTACK_EVALS_FEATURE_FINDING_SCOPE` to say who a run is for. A run recorded without it goes to `org-internal`, and because nobody said who may read it, everything others see leaves its details out:

- **Shown:** `outcome`, `eval_state`, a known verdict word, `evidence`, counts, the kinds of its findings, its runner and its `ref_id`. A failed run still says it failed.
- **Left out:** its run ID, reasons, task names, repositories, paths and finding texts. A `details_withheld` line says so and says where its owner can read them.

Setting the scope, even to `org-internal`, shows the details. Recording the same result again with the scope set opens a run that was recorded without one. A correction with a scope shows its own details, never those of the result it corrects. A cluster takes its text only from runs whose scope was set.

A scope that is set but empty, malformed or `unknown` is not used. The run is not recorded, and the line starts with `E_FF_RECORD_FAILED`.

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

A run's details are shown only when its producer is listed now and its receipt was written for every named audience. Removing a producer or an audience from the policy hides the runs already read too. What is left out is counted in `receipts_withheld` and `waiting_withheld`, without a name.

The command exits 0 when every recorded run has a receipt, and 2 when one is still waiting. Each waiting run this reader may see prints [E_FF_PENDING_LEFT](errors.md#e_ff_pending_left) with its reason, and one more line counts the others. A run recorded or corrected while the command works counts as waiting, so run it again.

A record from a producer the policy does not list stays waiting. It never gets a receipt, even after its result file expires.

A new record keeps the audiences that every earlier receipt about its run was written for, less anyone the policy no longer lists. So does the same result file recorded under another run name. Another audience cannot read it and leaves it waiting. If no audience is on every one of those receipts, it waits until a newer result replaces it.

Once a run has a receipt, an older gstack-evals cannot open the store, because it would not follow this rule. Update every machine that uses the store. The other way round, a store that an older version already read runs from is refused with `E_USAGE`, and left as it is, because that version did not keep who each result is for. Move that file and its `.history.jsonl` file away and the next run starts a new one. The runs' own result files stay where they are.

`--verdict` and `--stage1-dir` print what one result shows and save nothing to a store. Name `--scope` there, or the result leaves its details out. With `--store` they are refused with `E_USAGE`: only `--pending` reads runs into the store.

### What a receipt says

Every receipt starts with the same five fields: `outcome`, `eval_state`, `eval_verdict`, `evidence` and `outcome_reason`. It also holds its `scope` and a `scope_source`, which is `set` or `defaulted`.

`outcome` is the answer. The first row that applies wins:

| `outcome` | Meaning |
|---|---|
| `evaluation_failed` | The eval did not pass. It failed, was held, was stopped or never reached a decision, or its result file disagrees with its runner. Any findings are still listed. |
| `findings` | The receipt has at least one finding. |
| `no_evidence` | Not every trial was listed and read, or the result file of an eval that passed is gone. Nothing is known about the run. This is not a clean result. |
| `no_findings` | The eval passed, every trial was read and nothing was found. |

The other four fields say what the outcome rests on:

- **`eval_verdict`:** the runner's own verdict word, as it wrote it, or null when it recorded none.
- **`eval_state`:** how the eval ended.
  - `passed`, `failed` or `held`.
  - `undecided`: the eval was incomplete or invalid, or its hand check is still pending.
  - `unknown`: there is no word, it is not in the table, or it says the eval passed when it did not and nothing recorded explains why. It never counts as a pass.
- **`evidence`:** `full` when every trial was read, `insufficient` when some were not, `expired` when the result file was gone or had changed before anyone read it.
- **`outcome_reason`:** why the outcome is `evaluation_failed` or `no_evidence`, else null.

| What happened | `outcome` | `eval_state` | `evidence` |
|---|---|---|---|
| Failed | `evaluation_failed` | `failed` | any |
| Held | `evaluation_failed` | `held` | any |
| Held, and its file expired | `evaluation_failed` | `held` | `expired` |
| Passed, and its file expired | `no_evidence` | `passed` | `expired` |
| Passed, not enough was read | `no_evidence`, or `findings` if the part that was read shows one | `passed` | `insufficient` |
| Passed and fully evaluated | `findings` or `no_findings` | `passed` | `full` |

`eval_state` explains the outcome and never decides it. It never says `passed` when the outcome is `evaluation_failed`. If one model gained and another was held, `eval_verdict` can say `GAIN`, `eval_state` says `held`, the worst among the models, and `outcome_reason` names the model.

Only skill-eval's trials are read today. A run from one of the other three runners always has `insufficient` evidence, or `expired`.

A Stage 1 directory does not say whether its eval passed. Its result has an `eval_verdict_unknown` line and says `findings` or `no_evidence`, never `no_findings`.

The runner decides whether its eval passed and records that decision with the run. Anything but an explicit pass counts as not passed: a verdict nobody knows, a model without one, a record with no decision, or a result file that says something else than the runner did, in which case the line shows both. A shipping-effectiveness Stage 0 run never counts as passed, because a person still has to check its sessions.

### The weekly summary

`gstack-evals feature-finding:weekly` lists `runs`: every run that has a receipt and that this audience may see, with the five fields its receipt has. Runs that did not pass come first.

- **Unread runs** are not listed. `unread_runs` gives how many there are and how many of them did not pass. Nobody has said yet who may read them, so the summary gives no ID, runner or verdict.
- **Runs this audience may not see** are counted in `evidence_gaps`, with how many did not pass: one line for those cleared only for another audience, one for those from a producer the policy does not list. A cluster that rests on such a run is left out and counted too.
- **Runs recorded without a scope** are listed with `run_id: "withheld"` and their `ref_id`.
- **A result printed with `--verdict` or `--stage1-dir`** is not a recorded run, so it is not listed.

It reports for one `--audience` at a time, and more than one is an error. The command exits 0 even when a run did not pass, so read the list.

### Limits

**An arm with no results is not a clean result.** If skill-eval's file lists an arm with nothing in it, or only one of its two arms, those trials count as not read and the run is `no_evidence`.

**Cost is not checked for skill-eval.** Its result holds one total cost and one average turn count per arm, not one of each per task. A new skill that costs five times as much gets the same receipt as one that costs the same, so each skill-eval receipt has a `cost_not_checked` line. Read the costs in `verdict.json`.

`--out` and `--store` may not name a file the command reads, and no input may be the store's own `.tmp`, `.history.jsonl` or `.lockdb` file. It stops with [E_FF_OUTPUT_IS_INPUT](errors.md#e_ff_output_is_input) before it writes anything. The message names only the path you typed.

Every `--out` file is readable by its owner only, also when it replaces a file others could read. `--inventory --out` writes new files only: it needs no policy, so it cannot look up which files the store protects.

`gstack-evals feature-finding:reconcile` is meant to add runs that were missed when they finished. It is not ready and is switched off: it exits 2 with [E_FF_RECONCILE_OFF](errors.md#e_ff_reconcile_off) and opens no store. Until it works, a missed skill-eval run can be printed with `--verdict`, but no missed run can be added to the store.

## Settings

| Setting | Effect |
|---|---|
| `GSTACK_EVALS_FEATURE_FINDING_STORE` | The store file. The default is `feature-finding/store.json` in gstack-evals' state directory: `$XDG_STATE_HOME/gstack-evals`, else `~/.capy/work/gstack-evals` on Capy, else `~/.local/state/gstack-evals`. |
| `GSTACK_EVALS_FEATURE_FINDING_CONSUMER_DISABLED` | The off switch. With `1`, runs are still recorded and none is read. The store remembers it until a run or the command sees `0`. |
| `GSTACK_EVALS_FEATURE_FINDING_SCOPE` | The scope runs are recorded under. Without it, runs go to `org-internal` and are shown without their details. See [Name the scope](#name-the-scope). |
| `GSTACK_EVALS_FEATURE_FINDING_AUTH_POLICY` | The policy file, in place of `--auth-policy`. |

A store written while this feature was still in review has receipts without these fields. Delete that store and its `.history.jsonl` file, and do not reuse them.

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
