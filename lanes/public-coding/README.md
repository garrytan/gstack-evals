# public-coding: two public tests where plain Opus 5.6 still fails

This lane runs and grades two public coding tests, so we can later check whether a skill helps plain Claude Opus 5.6 on tasks it doesn't yet do well.

- **Senior SWE-Bench v2026.06** (Snorkel, 50 tasks from 12 projects). An attempt counts when it is solved and good enough to merge.
- **MergeReady-Bench** (RELAI, 10 public tasks). The second check, with fixes from September to November 2026.

No task text, patch or test is stored here. `pins.ts` names the exact versions, and both tests are fetched on the machine that runs them. `published.json` holds each Senior task's name, kind and Snorkel's published pass counts, which the split and the power estimate use.

## Files

| File | What it does |
|---|---|
| `pins.ts` | Pinned versions, the graders' models, the package registries, the merge rule |
| `run.ts` | Runs one task in a container and grades it with the test's own scripts |
| `proxy.ts` | The only two ways out of a container: one to the model, one to package registries |
| `score.ts` | Turns the grading files into "solved" and "good enough to merge" |
| `split.ts` | Splits the Senior tasks once, by whole project |
| `power.ts` | Estimates how often each comparison would show a real gain |

## Run it

It needs Docker, Bun, about 400 GB of disk and `ANTHROPIC_API_KEY`. `DIR` is a work folder outside the repo.

```
git clone https://github.com/snorkel-ai/senior-swe-bench-v2026.06 DIR/ssb      # then check out the commit in pins.ts
hf download relai-ai/mergeready-bench --repo-type dataset --revision REV --local-dir DIR/mrb
cp $(which claude) DIR/tools/claude
bun lanes/public-coding/run.ts up      --root DIR
bun lanes/public-coding/run.ts build   --root DIR --task TASK
bun lanes/public-coding/run.ts contain --root DIR --task TASK                     # what the container can reach
bun lanes/public-coding/run.ts go      --root DIR --task TASK --with nothing      # the tests must fail
bun lanes/public-coding/run.ts go      --root DIR --task TASK --with reference    # the tests must pass
bun lanes/public-coding/run.ts go      --root DIR --task TASK --with claude --judges --home SKILLS.tar --id NAME
bun lanes/public-coding/run.ts go      --root DIR --task TASK --with saved --from NAME --judges --id NAME.again   # grade a finished attempt again
```

`--validate-only` runs the paid model that writes tests for feature tasks and skips the reviewers.

Each run is saved in `DIR/runs/ID/` and is never repeated or overwritten once it has a result.

## What keeps a run honest

- While the agent works, its container has no route to the internet. It reaches only the model, through a proxy that holds the key and removes web tools.
- The package registries open after the attempt is over, for the graders. Six GitHub repositories in `pins.ts` open too, because some test setups fetch from them. A gateway in `proxy.ts` checks each path, so the projects under test stay closed.
- `build` and `clean` drop every commit an agent's checkout doesn't build on. One image carried the real fix in a later branch.
- The reference solution enters a container only with `--with reference`, and the tests only after the attempt.
- A grading failure gives no result. It never counts as a failed attempt.
- The proxy prices every call and stops a session at its dollar limit.

## Differences from the published runs

- Snorkel's agents had internet or a package mirror. Ours don't, because later versions of these packages contain the fixes.
- Snorkel used mini-swe-agent. We use Claude Code.
- The graders are the tests' own, with their default models. The proxy adds prompt caching to the graders' calls, which cuts their cost and doesn't change what they read.
- A Hugging Face download drops the execute bit from MergeReady's scripts, so `run.ts` puts it back.
