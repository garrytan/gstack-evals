# Feature finding

An eval answers one question. Its runs often show something else: a skill that breaks a guard, or a workflow that costs turns and changes nothing. Feature finding records each finished run, reads it later, and writes a receipt that says what it found. It never changes the eval's result.

There are two steps. Recording is automatic. Reading is a command someone has to run.

## 1. Recording, on by default

Four runners record a run when they write its result, with no setting: skill-eval, the weekly-stable lane, simplify-eval's Stage 0 and shipping-effectiveness's live runner. `gstack-evals feature-finding:run --inventory` lists every suite and whether it records.

Each runner prints one line on stderr:

```
feature-finding: skill-eval run <id> recorded as ref_1 in <store>; gstack-evals feature-finding:run --pending turns it into a receipt
```

If recording fails, the line starts with [E_FF_RECORD_FAILED](errors.md#e_ff_record_failed) and gives the reason. The eval's result, output and exit code stay the same. A runner waits at most three seconds for a busy store.

A run on the fake host is not recorded, because its results are scripted. A Stage 0 run that stops before it writes a report is not recorded, because there is no result file.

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

Only skill-eval's verdict file lists its trials. The other three runners' result files hold aggregates, so their receipts say `no_evidence`: the run was seen, no trial was read, and nothing is known about it. That is not a clean result.

A run that was missed can be recorded later with `gstack-evals feature-finding:reconcile --manifests <list.json> --auth-policy <policy.json>`. Give each entry its `runner` and `verdict_path`. An entry without them is recorded, but it cannot be read, so it waits until its retention date.

## Settings

| Setting | Effect |
|---|---|
| `GSTACK_EVALS_FEATURE_FINDING_STORE` | The store file. The default is `feature-finding/store.json` in gstack-evals' state directory: `$XDG_STATE_HOME/gstack-evals`, else `~/.capy/work/gstack-evals` on Capy, else `~/.local/state/gstack-evals`. |
| `GSTACK_EVALS_FEATURE_FINDING_CONSUMER_DISABLED` | The off switch. With `1`, runs are still recorded and none is read. The store remembers it until a run or the command sees `0`. |
| `GSTACK_EVALS_FEATURE_FINDING_SCOPE` | The scope runs are recorded under. The default is `org-internal`. |
| `GSTACK_EVALS_FEATURE_FINDING_AUTH_POLICY` | The policy file, in place of `--auth-policy`. |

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
