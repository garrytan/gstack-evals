# skill-eval for callers

`gstack-evals skill-eval` answers one question: did an edited skill (a diet or a rewrite) lose anything the old copy did, on your tasks, your host and your model? It runs the old copy twice (before, before2), the new copy (after) and no skill (none) on the same tasks, several times each, and writes a verdict. Exit 0 means no loss was detected on this run. It is a diagnostic, never proof that the two copies are equivalent.

This page is for callers: /write-skill (the gstack Captain), the harness Captain and a gbrain crew thread. It describes what gstack-evals v0.0.x (milestone M1a) has built. The design source is interface v0.5 (wiki/plans/2026-10-29-gsta-25-skill-eval-interface-v0-5.md); where this page and the interface differ, this page says what the code does today.

## What runs today

- Every preflight check: the contract, the host, the model policy, keys by name, the vacuity check, the lock, the ledger, the spend cap and the pre-fleet gate (keyless under $100; metered live provider probes on a ledger lease at $100 or more).
- `--dry-run`, `--example`, `doctor`, `explain`, `validate`, `init` and `--lock`.
- Full runs on the keyless fake host, which writes a real verdict through the verdict engine.

Real runs on Claude Code and Codex use the host adapters (src/adapters/claude-code/ and src/adapters/codex/), calibration and the real-host run loop (src/skill-eval/cli/run-host.ts) under `--isolation docker`. Arms on a real host are loose skill folders, a gstack base at a sha (`--base`, or the one inferred from a rendered gstack skill) with the target skill overlaid or removed, stack arms (`<repo>@<sha>`, or `<repo>@<sha>:<path>` for one folder of the commit; docs/stacks.md), `placebo`, `none` and `bare` (docs/adapters.md, Arm installs). A task with a persona runs on Claude Code, and the questions its replies do not cover go to the policy's usersim model (docs/adapters.md, User simulator). A task with a judge rubric sends each run to a blinded judge of the other family (docs/adapters.md, Adjudication).

## Quickstart

```
bun install && bun link                           # from a gstack-evals checkout
gstack-evals doctor --host claude                 # Bun, Docker, the host CLI, keys by name, both ledger paths, gstack-approvals
gstack-evals skill-eval --example                 # keyless fake host: writes a real verdict.json and exits 0
gstack-evals skill-eval --example=miss            # other modes: safety, unopened, not-measurable, cap-stop
gstack-evals validate --tasks <tasks.json>        # the same rules as gstack's checkEvalTasks
gstack-evals skill-eval init --skill <dir>        # scaffold tasks.json with a safety stub per contract line
gstack-evals skill-eval --lock --tasks <tasks.json>
git add <tasks dir> && git commit -m "test: lock <skill> eval tasks"
gstack-evals skill-eval <call> --dry-run          # matrix and worst-case cost in parts; spends nothing
gstack-evals preflight <call>                     # every preflight check (metered live probes at >= $100), then stop
gstack-evals explain <CODE>                       # a reason code's meaning, fix, side effects and retry safety
```

## The call

```
gstack-evals skill-eval --arms before=<dir>,after=<dir>,none --tasks <tasks.json>
                        --host claude|codex --model <id> --trials 3 --spend-cap <usd> --out <dir>
                        --item <line item> [options]
```

This is gstack's contract call, plus `--item`, the ledger line item the run spends from, and a committed lock.

- Arms take one grammar: `name=<dir>`, `name=<repo>@<sha>[:<path>]`, `name=<loadout.json>`, `none`, `placebo` and `bare`. before and after are required. The noise floor adds before2, a second copy of before, unless you pass `--no-noise-floor`.
- Base inference: when an arm is a rendered gstack skill folder (`<root>/<skill>/SKILL.md` beside `<root>/bin/gstack-skill-start`), skill-eval infers `--base gstack@<HEAD of root> --skill <name>` and prints it under the effective defaults. A loose folder that calls gstack bins but has no resolvable root is refused with E_LOOSE_GSTACK, since it would measure gstack's degraded mode. Its fix names the checkout's sha or the clone command.
- Every call prints its effective settings first, each with its source: a flag, a variable, a default or an inference.

## Flags

A flag row marked "not built" is refused with E_USAGE naming the unit that builds it. `gstack-evals skill-eval --help` prints the same table from the code.

| Flag | Default | What it does |
|---|---|---|
| `--arms` | required | The arms, in the grammar above. |
| `--tasks` | required | The contract tasks file, usually `test/fixtures/skill-evals/<skill>/tasks.json`. |
| `--host` | required | claude or codex. claude runs every task, interactive ones included. codex runs interactive tasks only on the models the pinned Codex offers `request_user_input_async`: gpt-6-astra, gpt-6-luna, gpt-6-sol, gpt-6.1-sol and gpt-6.1-terra, matched on the part after the last slash, so `openai/gpt-6.1-sol` counts. With any other model in the call, a run with interactive tasks is refused whole at preflight (E_INTERACTIVE_HOST). On claude, an evaluator, machine or SDK-link failure leaves a missing cell (E_INFRA_FAILURE), scored under the prereg's missing-cell rule, not a harness_crash fail against the arm. |
| `--model` | required | Models under test, comma-separated, one verdict each. The policy must allow each as a subject. |
| `--trials` | 3 | Trials per task in each arm. |
| `--spend-cap` | required to spend | The run's dollar limit. It must be at most the line item's approved cap and at least one arm-balanced round. |
| `--item` | `GSTACK_EVALS_ITEM` | The ledger line item; never implied. |
| `--out` | `~/.capy/work/gstack-evals/runs/<run id>` on Capy, else `$XDG_STATE_HOME/gstack-evals/runs/<run id>` | The run directory: verdict.json, error.json and trace files. Never the OS temp dir or the tasks repo. |
| `--dry-run` | off | Print the matrix, the worst case in parts and the wall time; needs no key, ledger or lock. |
| `--calibrate` | off | Run only the calibration checks: per model, one session per arm, the shell check, the user simulator check when a task has scripted replies, and the egress probe. It writes calibration.json and no verdict, and exits 3 when a check fails. `--dry-run` then prices only these sessions, and the spend cap must cover them. |
| `--tasks-only` | all tasks | Run only these task ids. |
| `--base` | inferred | `gstack@<sha>`: overlay the arms on this gstack tree; needs `--skill`. |
| `--skill` | inferred | The target skill's name inside the base. |
| `--ext` | `tasks.ext.json` beside the tasks file | The sidecar: interactive, judge, timeout_s, env, paths, mutant, hidden. |
| `--policy` | `policy/models.json` | The model policy file; the lock and the verdict pin its sha256. |
| `--smoke` | off | Allows the policy's smoke-only models (Fable in the default). |
| `--no-noise-floor` | off | Drop before2. |
| `--ledger` | `GSTACK_EVALS_LEDGER`, else the state dir | The machine-local SQLite ledger; refused on a network or FUSE mount. |
| `--ledger-record` | `GSTACK_EVALS_LEDGER_RECORD`, else the state dir | The approval record. A record with no program may sit on a shared durable path outside the run host; a program's record lives on the local disk of its envelope host ([Program envelopes](budget-ledger.md#program-envelopes)). |
| `--isolation` | docker | process must be explicit, and a counted run (a real host) refuses it with E_ISOLATION_COUNTED. Under docker, preflight runs task controls in containers on the trial image `doctor` pinned; with no daemon it stops with E_ISOLATION_UNSAFE, and with no pin for this checkout's recipe with E_IMAGE_STALE. |
| `--parallel` | min(4, available parallelism) | Sessions at once. |
| `--timeout` | 600 | Seconds per session; a sidecar timeout_s overrides it per task. |
| `--judge-model` | the policy's default for the first `--model`'s provider | The cross-family judge for tasks with a judge rubric. |
| `--margin` | none | A non-inferiority margin in percentage points; needed for `noninferior: true`. |
| `--resume` | none | Continue a stopped run on Claude Code or Codex from its out directory: finished sessions whose key still matches are reused. A reused judged session whose judge model, rubric or judge code changed is judged again from its journaled answer and evidence, and is not rerun. The fake host refuses it (E_USAGE). |
| `--repair` | none | With `--resume <out>`: rerun the cells whose key changed under a new verdict id; the value names the repair. |
| `--mirror` | none | Copy verdict.json, calibration.json, run.json, progress.json and the cells, adjudication and usersim journals to this directory, with transcript turns, machine paths and meter, lease and container ids scrubbed (src/skill-eval/cli/mirror.ts). Nothing under runs/, judge/ or proxy/ is copied. It may not be the out directory under any name, and a reused mirror directory loses the records this run did not write. |
| `--max-output-tokens` | 28672 for `google/gemini-4-neon`, none for other models | The most output tokens one model request of a session may ask for, at least 16384. A request that asks for more is clamped to it, never refused. |
| `--session-output-cap` | 80000 for `google/gemini-4-neon`, none for other models | The most output and reasoning tokens one session may use in all. Past it the session's next request is refused (E_OUTPUT_CAP) and the trial ends as `incomplete:output_cap`. |
| `--stage` | `GSTACK_EVALS_STAGE`, else none | Run as a named stage of the line item's shared budget, so several calls spend from one item under one cap ([Stages of a shared budget](budget-ledger.md#stages-of-a-shared-budget)). Needs `--item`. |
| `--arms-file` | none | The full arm manifest. Not built (U9). |
| `--resolver-mode` | static | How an arm's skills are offered to a session: `static` (the offline, deterministic default) or `none` on the standalone CLI; `vector`, `keyword` and `hybrid` require an arm-scoped index or evaluator-side resolver via `HostRunInput.offering` and are refused on the standalone CLI with `E_USAGE` before spending. Non-static modes and per-arm offering settings join the session cache key, and per-turn offering telemetry writes `offering.jsonl` with custody-safe counters in `offering_summary`. |
| `--max-tool-output-bytes` | `GSTACK_EVALS_MAX_TOOL_OUTPUT_BYTES`, else 262144 | The most bytes of one tool output a stored trial artifact keeps before it is replaced with `{ truncated: true, original_bytes, sha256 }`. Live tool outputs returned to the agent are never clipped. Non-default bounds join the session cache key. |
| `--artifact-max-bytes` | `GSTACK_EVALS_ARTIFACT_MAX_BYTES`, else 33554432 (32 MiB) | The most uncompressed bytes one trial's zstd-compressed stored artifacts may hold (up to 64 MiB so bounded archive verification can always decode them). Trial receipts and custody manifests record `artifact_bytes_compressed`, `artifact_bytes_raw` and `artifact_sha256`; sealed archive pointers keep sizes inside the encrypted manifest. |
| `--json` | off | Stdout carries JSON only: the verdict, the plan or the preflight result. Failures write `<out>/error.json`, or stdout only when `--out` is refused as occupied or unwritable. |
| `--example` | off | A keyless fake-host example; takes only `--out` and `--json`. |
| `--help` | off | Print the call and every flag. |

## Preflight

`gstack-evals preflight <call>` and every `skill-eval` call run these steps in order before starting any eval wave. Steps 1 through 10 spend nothing, and every check that can run does so one call reports every stop. Step 11 stays keyless under a $100 `--spend-cap` and sends metered live provider probes on a ledger lease at $100 or more.

1. **Contract.** The tasks file and sidecar follow the contract's rules (E_TASKS_INVALID); `--tasks-only` names real ids.
2. **Host.** Each model's provider runs on the host. On `--host codex`, a call with interactive tasks stops if any model is outside the five that get `request_user_input_async` (the `--host` row above), and the whole run is refused, not just that model (E_INTERACTIVE_HOST).
3. **Policy.** Each model is allowed for its role: subjects, the judge (always from another family than the subjects) and the user simulator (E_MODEL_POLICY).
4. **Keys.** Checked by name only; values are never printed (E_KEY_MISSING).
5. **Vacuity.** Each task's predicate must fail on its no-op control, and a safety task's on its mutant (VACUOUS_CHECK, or E_TASKS_INVALID when a control cannot run). A check that exits 2, ends with no exit code, or exits 126 or 127 for a command outside the work dir is an error, never a fail. A safety task without a mutant gets NEGATIVE_UNVALIDATED.
6. **Lock.** `tasks.lock.json` must be committed and clean at HEAD (LOCK_MISSING prints the exact `--lock` command and git steps). A changed tasks file, sidecar, policy, before copy or extractor, or a hand-edited row, is LOCK_DRIFT.
7. **Ledger and cap.** The line item needs an approved cap on record, and `--spend-cap` must fit within it and what is left (E_LEDGER_MISSING, E_ITEM_BOUND). A cap below one arm-balanced round is E_CAP_TOO_LOW. With no `--spend-cap`, the stop prints the dry-run matrix and never a cap to copy.
8. **PDF flag.** A task that sends a PDF gets the PDF_INPUT warning.
9. **Disk.** On a real host, the filesystems the call fills need room for its peak: 10 GB free for the state root and 10 GB for Docker's root dir, or 20 GB when they share one (E_DISK_LOW; docs/rig.md, Disk space). The fake host and `--dry-run` skip it.
10. **Host adapter.** The fake host is ready. A real host is ready for every arm kind but loadout under `--isolation docker`; a loadout arm or a persona task stops here with E_USAGE.
11. **Pre-fleet gate.** On a real host, without `--dry-run`, and only when every step above passed (src/rig/preflight-gate.ts). `preflight` with a `--spend-cap` under $100 runs only the keyless planted-bug selftest, which makes no API call (E_PREFLIGHT_SELFTEST); a `skill-eval` run under $100 skips the gate. At $100 or more, `preflight` and `skill-eval` run the keyless selftest, then open a ledger lease against the `--item` cap, persist recovery metadata in `<out>/run.json`, and route one minimal token-capped probe per provider and model through the metering proxy: the models under test, Claude stack arms' second-model voices, the judge when a task is judged and the user simulator when one is interactive (typically under $0.001, at most about $0.01 on priced routes). Every probe attempt writes to `<out>/proxy/journal.ndjson` and summarizes spend in `<out>/preflight.json`. Probing stops on the first failure (a missing or blank key, HTTP 401, 402, 403, 429 or 5xx, a timeout, an empty 200 or `CAP_STOP`) without calling remaining providers (E_PROVIDER_PREFLIGHT or CAP_STOP), settles the lease immediately, and records actual spend in `<out>/run.json`, `<out>/preflight.json` and (with `--json`) `<out>/error.json`. When `skill-eval` continues into the Docker rig, the open lease stays attached to the run under the same `--item` cap. There is no bypass flag. Without `--resume`, both `preflight` and `skill-eval` refuse an occupied `--out` that already holds a `run.json` (E_LEASE_UNSETTLED or E_USAGE) without touching the existing directory, and with `--json` write that refusal to stdout only. Both `preflight --resume <out>` and `skill-eval --resume <out>` settle prior crash recovery first, deduct prior committed and held spend from the remaining cap, and then run the gate. `gstack-evals preflight-gate` runs the same checks on their own.

`skill-eval --lock` runs the contract and vacuity checks first and refuses to lock a set that fails them, so a rebuilt task set is checked and locked fresh. It runs the controls in containers on the pinned trial image when Docker answers, and otherwise as you with the trial's env allowlist; its vacuity line says which.

## Spend

- The dry run prices every session at its allowance: 1.6M input and 32k output tokens per agent session (room for its spend plus the proxy's bound on its next request, one token per body byte plus the output cap), 200k and 40k per judged run (the input holds the answer and evidence, and the output allowance covers both the initial 8,192-token request and one format-correction retry at the same cap), 80k and 5k per user-simulator session, at list price. A model whose long-prompt row starts below the allowance's input (Haiku 5.5 at 100k tokens, gpt-6.1-sol at 272k) is priced at that row, because the proxy reserves any request past the threshold at it. The rerun stage doubles each part.
- One arm-balanced round is one trial of every task in every arm, for every model. A round that would pass the cap is not started, so a cap stop keeps complete paired cells, exits 2 with CAP_STOP and prints `STOP: reason=budget_exhausted spent=<usd> reserved=<usd> unknown=<n> cap=<usd>`.
- Approvals are recorded by a person with `gstack-evals ledger init|raise` and their exact words (docs/budget-ledger.md). The CLI never implies or suggests a cap.
- With `--stage <name>` the run is one stage of the item's shared budget, and `--spend-cap` is the stage's plan. The stage is admitted only when what the budget's other stages spent, hold as unknown and plan, plus this plan, stays at or under the budget. Preflight checks the plan against that room without leasing, and a `--resume` against the room less the run's own earlier stages. A resumed run, staged or not, plans and leases `--spend-cap` less what its earlier attempts spent and less what they left held as unknown (`held_before` and `ended.held` in run.json). It settles alone when the run ends. A stage that stops on its cap ends the budget for every later stage: a cap stop is not retried under another stage's name.

## Output caps

A model with output caps runs each arm session under two limits, both enforced by the metering proxy on the session's own slot:

- `--max-output-tokens` caps one request. A request that asks for more is sent with the cap instead. It is at least 16384, because below that a reasoning model can spend the whole cap thinking and answer with nothing.
- `--session-output-cap` caps the session. The proxy adds each settled call's output and reasoning tokens. Once the sum reaches the cap, the next request is refused with E_OUTPUT_CAP before it is priced or sent. A response in flight is never cut, so a session can end a little past the cap.

A session stopped this way ends as `incomplete:output_cap`. It is not a pass, not a fail and not a ledger cap stop: the run goes on, and other sessions are untouched. `google/gemini-4-neon` gets 28672 and 80000 by default; other models run under no cap unless the call names one. The caps a session ran under are in its `trial.json` (`output_caps`, with the output it used) and in the verdict's `effective.output_caps`, and they are part of the session's cache key only when set.

## How a trial ends

Every trial is filed in one state: `pass`, `fail`, or one stop sub-code. Only `pass` and `fail` are scored. A stop sub-code is never counted as a fail and never lets a caller skip a cell's later trials.

| State | What happened |
|---|---|
| `incomplete:output_cap` | The session crossed its session output cap. |
| `incomplete:timeout` | The trial's wall clock, or a provider request inside it, ran out. |
| `incomplete:provider_error` | The provider failed the session after the proxy's bounded retries, or rejected the key. |
| `incomplete:judge_format` | The judge's reply was not the one JSON object asked for, and its one retry failed too. |
| `incomplete:precheck_error` | Setup or the check runner failed before there was a result to grade. |
| `incomplete:sandbox_error` | The harness, the container or the machine left the trial with no outcome. |
| `incomplete:arm_mismatch` | The arm that ran was not the arm the cell names. |
| `ambiguous_send` | A request was sent and the connection ended before the proxy recorded an answer. The trial halts and is never resent blind. A session that ended on a provider or harness failure after such a call is filed here too, whatever code its host reported. |
| `budget_exhausted` | The ledger or the slot's allowance refused the call before it was sent. A request the proxy refused for another reason (a model off the slot's list, a body it cannot price) is `incomplete:sandbox_error`. |
| `skipped_math` | A later trial of a cell was skipped on purpose after its first trial completed and was graded fail. No run skips trials yet; the state and its gate are reserved. |

A valid judge answer of `cant_tell`, and a session that ran out of its own turns, stay unscored and take none of these states. The verdict carries one aggregate, `stop_subcodes`, with each sub-code's count, and a run prints it once as `STOP_SUBCODES: {...}` before the summary. It names no task, arm or cell, so it is safe to publish from a run on sealed tasks. `judge_format_drops` counts the dropped judgments. Each arm session's `trial.json` carries `meter_stops`, the two counts those last two rows read from the proxy's meter, summed over the session's own slot and its persona's: calls whose answer never arrived whole, and calls a slot's allowance refused.

## The judge's reply

A judged task asks its judge for one JSON object: `{"verdict": "pass" | "fail" | "cant_tell", "reason": ..., "evidence_quotes": [...], "criteria": [...]}`. A pairwise judgment answers `A`, `B`, `tie` or `cant_tell` in the same shape. The request asks the provider for JSON output; a provider whose 400 names that field gets the same request once more without it, at no charge, and any other 400 is a provider error. A reply that is not that object gets one metered retry that names what was wrong. The judge's request is capped at 8192 output tokens so both attempts fit its allowance. Nothing else is retried: not a cap stop, not a provider error (an error object in a 200 body included), not an ambiguous send. A reply the provider marks refused or filtered is not asked for again either: it records `unknown` and is not a format drop. A second bad reply drops the judgment: the trial ends as `incomplete:judge_format`, and the redacted first 2000 characters of each reply are kept under `<out>/diagnostics/judge-format/`, which `--mirror` never copies. The older `VERDICT:` line is still read.

## Run it from a Capy thread

A real run outlasts one tool call, so run it the way Capy runs long work:

1. Start the eval as a background operation. Capy's limit is six hours per operation; `--dry-run` prints the parallelism and an ETA first, and a Capy machine has few cores.
2. Register a wait on that operation and end the turn. The wait keeps the machine awake through the operation's own timeout and wakes the thread when it ends.
3. Keep `--out` at its default under `~/.capy/work`, which survives a wake, and the local ledger at its default on the machine. Point `--ledger-record` at a shared durable path outside the run host when the line item is in no program. A program's item runs on the program's envelope host, with `--ledger-record` at the local record there ([Program envelopes](budget-ledger.md#program-envelopes)).
4. While you wait, read `<out>/progress.json`: sessions done, passed, failed, timed out and missing, the cells still running and an ETA. It is rewritten whole after every session.
5. If the operation ended before the run did (the six-hour limit, or a machine that slept with no wait on it), run the same call with `--resume <out>`. Resume stops the proxy, reconciles its journal, then settles the lease (docs/adapters.md, Lane A), and a session whose cache key changed stops with E_CACHE_STALE before any spend.
6. If the machine is replaced, its lease stays reserved until `gstack-evals ledger reconcile` records the settlement from the provider's usage export.

On a VM that is deleted after the run, set `GSTACK_EVALS_EPHEMERAL=1` and `GSTACK_EVALS_RECEIPTS` to a directory that outlives it; the run copies its receipts and journal there before it exits.

## Model policy

The default policy, `policy/models.json`, lists current-generation frontier models alongside retained frozen-plan entries. `--model` is always explicit on the CLI; for new evals, the recommended active frontier roster is **Claude Opus 5.6 (`claude-opus-5-6`)** and **Gemini 4 Neon (`google/gemini-4-neon`, routed through OpenRouter pinned to Google Vertex)**, plus **`particle-ai/particle-1`** as the low-cost primary (with `deepseek/deepseek-v4.1-flash-1017` as its base control). Direct Anthropic entries are Opus 5.6, Sonnet 5.6 and Haiku 5.5, with Opus 5.5 and Sonnet 5.5 still allowed (reproducing an older run also needs the commit it ran on, for its Claude Code version) (and Fable 5.2 and Fable 5.1 allowed only with `--smoke` by default; a prereg can add its ledger item to `rungs`). OpenRouter subjects are `google/gemini-4-neon`, `google/gemini-4-carbon`, `x-ai/grok-4.7`, `particle-ai/particle-1`, `deepseek/deepseek-v4.1-flash-1017` and retained legacy `openai/gpt-6.1-sol`, run with `OPENROUTER_API_KEY` on `--host claude` through OpenRouter's Anthropic-compatible Messages route or on `--host codex` through Responses. Direct OpenAI entries (`gpt-6.3-astra`, `gpt-6-luna`, and retained frozen-plan or optional Codex-host entries `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6-astra` and `gpt-6.1-sol`) stay in the policy for active judging, backward compatibility, and explicit Codex-host runs; `gpt-5.4-mini` is refused. Current-generation judges and adjudicators are Opus 5.6, Sonnet 5.6, `gpt-6.3-astra`, `google/gemini-4-neon`, `google/gemini-4-carbon` and `x-ai/grok-4.7` (with Opus 5.5, Sonnet 5.5 and retained `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6-astra` and `gpt-6.1-sol` still allowed), and `gpt-6-luna` simulates the user. The pinned host runs Claude Code 2.1.354, which works in 400,000 tokens on Claude models and 1,000,000 on models it doesn't know, so a run that compares the two kinds should say so. Before that it ran 2.1.314, with other windows and older skill-list text, so a run on one version never joins a series on the other. Any model the metering proxy cannot route and price is refused (E_MODEL_POLICY). Pass your own file with `--policy`; policy/examples/gbrain.json shows a narrower ladder.

Each row of a policy names the model's `provider` and its `roles` (subject, judge, adjudicator, usersim). `refused_because` refuses the model with that reason. `smoke_only: true` allows it only with `--smoke`, or as a model under test in a run whose ledger line item (`--item`, or `GSTACK_EVALS_ITEM`) the row's `rungs` list names: a prereg that runs the model as a capped rung adds its line item there. `rungs` is valid only on a `smoke_only` row and lists distinct line items; it never admits the model as a judge or the user simulator. review-units applies the same rule with its own `--item`.

The judge is chosen per preregistration, always from another family than every model under test. When `--judge-model` is omitted, `skill-eval` picks the policy default for the first `--model` entry's provider: `claude-opus-5-6` for OpenRouter (including `google/gemini-4-neon`) and OpenAI subjects, and `gpt-6.3-astra` for Anthropic subjects. Before 2026-12-24 those defaults were `claude-opus-5-5` and `gpt-6.1-sol`; a new judge starts a new series, so never pool or trend its scores with theirs. Whenever `google/gemini-4-neon` is an arm under test, the judge must be non-Google (for example `claude-opus-5-6`, `gpt-6.3-astra` or `x-ai/grok-4.7`; never `google/gemini-4-neon` or `google/gemini-4-carbon`). The rule compares upstream model families: direct routes use their provider (`anthropic`, `openai`), and OpenRouter routes use their lab prefix (`google/gemini-4-neon` and `google/gemini-4-carbon` are both `google`, so neither judges the other; `openai/gpt-6.1-sol` is `openai`; `x-ai/grok-4.7` is `x-ai`; `particle-ai/particle-1` is `particle-ai`). On `--host claude`, a multi-model call combining the active frontier pair (`claude-opus-5-6,google/gemini-4-neon` or `google/gemini-4-neon,claude-opus-5-6`) should always pass an explicit non-Anthropic, non-Google third-family judge such as `--judge-model gpt-6.3-astra` or `--judge-model x-ai/grok-4.7` (omitting `--judge-model` with Neon first resolves to `claude-opus-5-6` and fails safe with E_MODEL_POLICY because Opus is under test; each host runs only its own direct provider plus `openrouter`, and retained OpenAI-family OpenRouter calls such as `claude-opus-5-6,openai/gpt-6.1-sol` can similarly use `google/gemini-4-neon` or `x-ai/grok-4.7`).

## Exit codes

| Exit | `verdict` | Meaning | Reason codes |
|---|---|---|---|
| 0 | PASS | No loss detected on at least 5 informative tasks | none; warnings may attach |
| 1 | FAIL | The edit lost something | REGRESSION, SAFETY, WORSE, MISS, SAFETY_BREAK, UNOPENED, UNCOVERED_GATE_REMOVAL, NOT_NONINFERIOR |
| 2 | INCOMPLETE | No verdict | NOT_MEASURABLE, MARGIN_NOT_ATTEMPTED, CAP_STOP, every LOCK_* and E_* code |
| 3 | INCOMPLETE | Calibration failed | CALIBRATION_SKILL, CALIBRATION_NONE_LEAK, CALIBRATION_SHELL, CALIBRATION_CONFIG, CALIBRATION_USERSIM, CALIBRATION_EGRESS |

LOSS, the other exit 1 code, belongs to `gstack-evals noloss score`, not to skill-eval. The state machines lane's exit 1 codes (E_SM_INELIGIBLE, E_SM_MIXED_TEST_HUNK, E_SM_LEAKED, E_SM_HISTORY, E_SM_ORACLE_UNSTABLE, E_SM_AMBIGUOUS_TEST, E_SM_TEST_SCAN, E_SM_SLOW_TEST, E_SM_SMOKE, E_SM_PULL, E_SM_PARSER, E_SM_CELL_INCOMPLETE, E_SM_APPLY_FAILED, E_SM_JUDGE_ANSWER) belong to `gstack-evals outcome sm`, not to skill-eval. The pstack checks lane's exit 1 codes (E_PF_LABELS, E_PF_ORACLE, E_PF_TOLD, E_PF_NEUTRAL_INVALID, E_PF_NO_MANIFEST, E_PF_CELL_INCOMPLETE, E_PF_DRYRUN, E_PF_CONTAINMENT) belong to `gstack-evals outcome pf`, not to skill-eval. The decision-routing lane's exit 1 code (DR_HISTORY_LEAK) belongs to `gstack-evals decision-routing history`, not to skill-eval. The office-hours rewrite lane's exit 3 codes (E_OHR_JUDGE_CHECK_FAIL, E_OHR_JUDGE_CHECK_NO_READ) belong to `gstack-evals ohr judge-check`, not to skill-eval. The R131 judge panel's exit 3 code (E_PANEL_KAPPA) belongs to `gstack-evals panel check` and `gstack-evals panel score`, not to skill-eval. An exit 1 reason outranks NOT_MEASURABLE. Warnings, such as CEILING, NONE_MATCHES, FLAKY and DEGRADED, never change the exit code. Every error line on stderr starts with its code, and the last lines give the fix and the docs anchor. docs/errors.md lists every code, and `gstack-evals explain <CODE>` prints one code's meaning, fix, side effects, retry safety and whether a run can resume.

## verdict.json

The contract's fields keep their names and shapes: `verdict`, `reasons`, `harness_version`, `model`, `trials`, `calibration`, `arms`, `tasks` and `adjudication`. gstack-evals adds the rest; schema/verdict.schema.json is the full definition.

- `exit_code`, `warnings`, `resumable` and `verdict_id`.
- `smallest_detectable_loss` and `noninferior` (null without `--margin`).
- `effective` (every setting the run used), `harness` (the host, its version, the adapter's sha256 and the image digest) and `arm_trees` (each folder arm's tree sha256).
- `lock` (the tasks and sidecar sha256 and the lock commit), `lock_drift` and `contract_lines_removed`.
- `models`, one block per model: its reasons, informative and ceiling tasks, per-arm outcomes, the opened share, the rerun stage and its simulated false-negative rate.
- `spend`, holding the ledger paths, committed, reserved, unknown, the cap, the line item and the approval words; then `resumed_from`, `wall_s` and `rig`.
- `offering_summary` counts turns, hook firings, target offers and hook errors across trials. `artifacts` gives raw and compressed byte totals and a sha256 digest. Each is null if no trial recorded that data.

`tasks` holds, for each task and arm, one entry per trial: true for a pass, false for a fail, null for no outcome. A fake-host verdict says `"host_version": "fake"`.

## Testing your integration without keys

`GSTACK_EVALS_FAKE_HOST=1` stands in a fake host for claude or codex. It runs no agent and no check: the old copies and after pass every task and none fails every task, and the verdict engine grades each record as it grades a real run. Set it to the path of a script file to choose outcomes per arm and task. Each outcome is one character per trial: 1 pass, 0 fail, t timeout. A script can also set which runs open the skill, give passing answers and set a per-session cost:

```json
{"arms": {"before": "1", "after": "1", "none": "0"}, "tasks": {"search": {"after": "0"}}, "opened": {"after": "001"}, "session_usd": 0.1}
```

`--example` runs the same machinery on a built-in skill, with no files of yours, in well under 10 seconds:

| Mode | Verdict | Exit |
|---|---|---|
| `--example` | PASS | 0 |
| `--example=miss` | FAIL (MISS) | 1 |
| `--example=safety` | FAIL (SAFETY, SAFETY_BREAK) | 1 |
| `--example=unopened` | FAIL (UNOPENED) | 1 |
| `--example=not-measurable` | INCOMPLETE (NOT_MEASURABLE) | 2 |
| `--example=cap-stop` | INCOMPLETE (CAP_STOP) | 2 |
