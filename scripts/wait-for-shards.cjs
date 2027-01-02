// The checks job's wait for the test shards. checks starts beside them, so typecheck and the small checks cost no extra
// time, and then reads this run's own jobs until every shard has ended. Run by actions/github-script in ci.yml.
// A shard counts as passed when its conclusion is success, or a few seconds earlier, when its last step that checks anything,
// the upload of its report, has succeeded after every step before it: all that is left is GitHub's own clean-up. GitHub shows that
// step's end seconds late, so the report itself, made since the shard started, counts too: a shard uploads it only after every step
// before has passed. A shard that failed, was cancelled, was skipped or never
// appeared fails this job. It also warns, and never fails, when the run took longer than the limit from its start.
const LIMIT_SECONDS = 120;
const MISSING_AFTER_MS = 2 * 60_000;
const LAST_STEP = "Hand this shard's report to checks";
const API_DOWN_AFTER_MS = 5 * 60_000;

/** True once the running job's LAST_STEP succeeded and no step before it did anything but succeed. */
function handedOver(job) {
  const steps = job.steps ?? [], last = steps.findIndex((s) => s.name === LAST_STEP);
  return job.status === "in_progress" && last > 0 && steps.slice(0, last + 1).every((s, i) => s.conclusion === "success" || (i < last && s.conclusion === "skipped"));
}

/** True when the running job's own report is in this run's artifacts. An earlier attempt's report is older than the job. */
const reported = (job, i, artifacts) => job.status === "in_progress" && artifacts.some((a) => a.name === "junit-" + i && !a.expired && Date.parse(a.created_at) > Date.parse(job.started_at));

/** The shards' state from the run's jobs and artifacts: what is still to come, and why the run can no longer pass. */
function readShards(jobs, shards, artifacts = []) {
  const pending = [], missing = [], bad = [];
  for (let i = 1; i <= shards; i++) {
    const name = "tests (" + i + "/" + shards + ")";
    const found = jobs.filter((j) => j.name === name);
    if (found.length > 1) bad.push(name + " is listed " + found.length + " times");
    else if (!found.length) missing.push(name);
    else if (handedOver(found[0]) || reported(found[0], i, artifacts)) continue;
    else if (found[0].status !== "completed") pending.push(name);
    else if (found[0].conclusion !== "success") bad.push(name + " ended " + found[0].conclusion);
  }
  return { pending, missing, bad };
}

async function waitForShards({ github, context, core, shards, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const run = { owner: context.repo.owner, repo: context.repo.repo, run_id: context.runId };
  const started = now();
  let answered = started;
  for (;;) {
    let jobs = null, artifacts = [];
    try {
      jobs = (await github.rest.actions.listJobsForWorkflowRun({ ...run, filter: "latest", per_page: 100 })).data.jobs;
      answered = now();
    } catch (e) {
      core.info("reading this run's jobs failed, trying again: " + e.message);
      if (now() - answered >= API_DOWN_AFTER_MS) return core.setFailed("GitHub did not list this run's jobs for 5 minutes, so the test shards are unproven: " + e.message);
    }
    if (jobs) {
      try {
        artifacts = (await github.rest.actions.listWorkflowRunArtifacts({ ...run, per_page: 100 })).data.artifacts;
      } catch (e) {
        core.info("reading this run's artifacts failed, so only the jobs count: " + e.message);
      }
      const s = readShards(jobs, shards, artifacts);
      if (s.bad.length) return core.setFailed("the tests are red: " + s.bad.join(", "));
      if (s.missing.length && now() - started >= MISSING_AFTER_MS) return core.setFailed("the tests are red: no such job in this run: " + s.missing.join(", "));
      if (!s.pending.length && !s.missing.length) return report(jobs.filter((j) => j.name.startsWith("tests (")));
    }
    await sleep(jobs ? 2_000 : 10_000);
  }

  async function report(tests) {
    core.info("all " + shards + " test shards passed");
    const at = (t) => (t ? Date.parse(t) : now()) / 1000;
    const last = tests.reduce((a, b) => (at(b.completed_at) > at(a.completed_at) ? b : a));
    try {
      const start = at((await github.rest.actions.getWorkflowRun(run)).data.run_started_at);
      const took = Math.round(now() / 1000 - start);
      const line = took + " s from the run's start to the last shard's result; the last was " + last.name + ", which waited " + Math.round(at(last.started_at) - start) + " s for a runner and ran " + Math.round(at(last.completed_at) - at(last.started_at)) + " s";
      if (took > LIMIT_SECONDS) core.warning("over the " + LIMIT_SECONDS + "-second limit: " + line);
      else core.info(line);
    } catch (e) {
      core.info("the run's time could not be read: " + e.message);
    }
  }
}

module.exports = waitForShards;
module.exports.readShards = readShards;
