// The checks job's wait for the test shards. checks starts beside them, so typecheck and the small checks cost no extra
// time, and then reads this run's own jobs until every shard has ended. Run by actions/github-script in ci.yml.
// A shard counts as passed when its conclusion is success, or a few seconds earlier, when its last step that checks anything,
// the upload of its report, has succeeded after every step before it: all that is left is GitHub's own clean-up. GitHub shows that
// step's end seconds late, so the report itself, made since the shard started, counts too: a shard uploads it only after every step
// before has passed. A shard that failed, was cancelled, was skipped or never
// appeared fails this job. It also warns, and never fails, when the run took longer than the limit from its start.
// A shard whose own machine is late also counts as passed once a spare machine's report of it is there (takeLateShard picks the
// shard, ci.yml's spare job runs it). A shard or a spare that failed still fails this job, whatever the other one reported.
// A push to main whose files a pull request run just tested has no shards: the tested job says so (scripts/tested-before.cjs).
const LIMIT_SECONDS = 120;
const MISSING_AFTER_MS = 2 * 60_000;
const LAST_STEP = "Hand this shard's report to checks";
const API_DOWN_AFTER_MS = 5 * 60_000;
const LATE_AFTER_SECONDS = 50;
const TESTS_STEP = "Tests, shard ";
const TESTED_JOB = "tested";
const TESTED_STEP = "These files already passed, so no test runs again";

/**
 * A push's answer from the tested job, the only one the shards wait for: null while it runs, true when a pull request run already
 * tested exactly these files, else false with the time it ended. A pull request skips that job, and a job that failed stops no shard.
 */
function testedBefore(jobs) {
  const job = jobs.find((j) => j.name === TESTED_JOB);
  if (!job || job.conclusion === "skipped") return { tested: false, at: 0 };
  if (job.status !== "completed") return null;
  return { tested: job.conclusion === "success" && job.steps.some((s) => s.name === TESTED_STEP && s.conclusion === "success"), at: Date.parse(job.completed_at) };
}

/** True once the running job's LAST_STEP succeeded and no step before it did anything but succeed. */
function handedOver(job) {
  const steps = job.steps ?? [], last = steps.findIndex((s) => s.name === LAST_STEP);
  return job.status === "in_progress" && last > 0 && steps.slice(0, last + 1).every((s, i) => s.conclusion === "success" || (i < last && s.conclusion === "skipped"));
}

/** True when the running job's own report is in this run's artifacts. An earlier attempt's report is older than the job. */
const reported = (job, i, artifacts) => job.status === "in_progress" && artifacts.some((a) => a.name === "junit-" + i && !a.expired && Date.parse(a.created_at) > Date.parse(job.started_at));

/** The spare that handed over shard i's report since it started, if one did. */
const spareFor = (jobs, i, artifacts) => jobs.find((j) => j.name.startsWith("spare (") && (j.status === "in_progress" || j.conclusion === "success") && artifacts.some((a) => a.name === "junit-" + i + "-spare-" + j.name.slice(7, -1) && !a.expired && Date.parse(a.created_at) > Date.parse(j.started_at)));

/** The shards' state from the run's jobs and artifacts: what is still to come, and why the run can no longer pass. */
function readShards(jobs, shards, artifacts = []) {
  const pending = [], missing = [], spared = [];
  const bad = jobs.filter((j) => j.name.startsWith("spare (") && j.status === "completed" && j.conclusion !== "success" && j.conclusion !== "skipped").map((j) => j.name + " ended " + j.conclusion);
  for (let i = 1; i <= shards; i++) {
    const name = "tests (" + i + "/" + shards + ")";
    const found = jobs.filter((j) => j.name === name);
    if (found.length > 1) bad.push(name + " is listed " + found.length + " times");
    else if (!found.length) missing.push(name);
    else if (handedOver(found[0]) || reported(found[0], i, artifacts)) continue;
    else if (found[0].status !== "completed") {
      const spare = spareFor(jobs, i, artifacts);
      if (spare) spared.push(name + " by " + spare.name);
      else pending.push(name);
    }
    else if (found[0].conclusion !== "success") bad.push(name + " ended " + found[0].conclusion);
  }
  return { pending, missing, bad, spared };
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
    const before = jobs && testedBefore(jobs);
    if (before?.tested) {
      core.setOutput("tested", "true");
      return core.info("no test shard to wait for: a pull request run already tested exactly these files");
    }
    if (before) {
      try {
        artifacts = (await github.rest.actions.listWorkflowRunArtifacts({ ...run, per_page: 100 })).data.artifacts;
      } catch (e) {
        core.info("reading this run's artifacts failed, so only the jobs count: " + e.message);
      }
      const s = readShards(jobs, shards, artifacts);
      if (s.bad.length) return core.setFailed("the tests are red: " + s.bad.join(", "));
      if (s.missing.length && now() - Math.max(started, before.at) >= MISSING_AFTER_MS) return core.setFailed("the tests are red: no such job in this run: " + s.missing.join(", "));
      if (!s.pending.length && !s.missing.length && s.spared.length) core.info("run on a spare machine, since its own was late: " + s.spared.join(", "));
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

/**
 * Gives a spare machine its work: once the run, or a push's tested job before it, is LATE_AFTER_SECONDS past, the shard furthest behind of those that have not begun
 * their tests, and for the second spare the next one, as the output "shard". A shard with fewer steps done is further behind.
 * The output stays empty when every shard has begun before that, or when GitHub stops answering, since the shards' own machines still
 * run everything.
 */
async function takeLateShard({ github, context, core, shards, take, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const run = { owner: context.repo.owner, repo: context.repo.repo, run_id: context.runId };
  const begun = (job) => job && (job.status === "completed" || (job.steps ?? []).some((s) => s.name.startsWith(TESTS_STEP) && s.status !== "queued" && s.status !== "pending"));
  try {
    const started = Date.parse((await github.rest.actions.getWorkflowRun(run)).data.run_started_at);
    for (;;) {
      const jobs = (await github.rest.actions.listJobsForWorkflowRun({ ...run, filter: "latest", per_page: 100 })).data.jobs;
      const job = (i) => jobs.find((j) => j.name === "tests (" + i + "/" + shards + ")");
      const done = (i) => (job(i)?.steps ?? []).filter((s) => s.status === "completed").length;
      const late = Array.from({ length: shards }, (_, i) => i + 1).filter((i) => !begun(job(i))).sort((a, b) => done(a) - done(b));
      if (!late.length) return core.info("every shard has begun its tests, so this spare has nothing to do");
      if (now() - Math.max(started, testedBefore(jobs)?.at ?? 0) >= LATE_AFTER_SECONDS * 1000) {
        const shard = (take === "second" && late[1]) || late[0];
        core.setOutput("shard", String(shard));
        return core.info("late: shards " + late.join(", ") + "; this spare runs shard " + shard);
      }
      await sleep(3_000);
    }
  } catch (e) {
    core.warning("GitHub did not say which shards are late, so this spare does nothing: " + e.message);
  }
}

module.exports = waitForShards;
module.exports.takeLateShard = takeLateShard;
module.exports.readShards = readShards;
