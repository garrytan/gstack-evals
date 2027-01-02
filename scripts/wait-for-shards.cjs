// The checks job's wait for the test shards. checks starts beside them, so typecheck and the small checks cost no extra
// time, and then reads this run's own jobs until every shard has ended. Run by actions/github-script in ci.yml.
// A shard counts as passed when its conclusion is success, or a few seconds earlier, when its last step that checks anything,
// the upload of its report, has succeeded after every step before it: all that is left is GitHub's own clean-up. GitHub shows that
// step's end seconds late, so the report itself, made since the shard started, counts too: a shard uploads it only after every step
// before has passed. A shard that failed, was cancelled, was skipped or never
// appeared fails this job. It also warns, and never fails, when the run took longer than the limit from its start.
// A shard whose own machine is late also counts as passed once a spare machine's report of it is there (takeLateShard picks the
// shard, ci.yml's spare job runs it). A shard or a spare that failed still fails this job, whatever the other one reported.
// A skipped spare counts for nothing: only a complete run has spares.
const LIMIT_SECONDS = 120;
const MISSING_AFTER_MS = 2 * 60_000;
const LAST_STEP = "Hand this shard's report to checks";
const API_DOWN_AFTER_MS = 5 * 60_000;
const LATE_AFTER_SECONDS = 50;
const TESTS_STEP = "Tests, shard ";
const PLAN_JOB = "plan";
/** What each step of ci.yml's plan job stands for. Only the step of the chosen mode runs. */
const PLANS = {
  "Run everything: 20 shards": { mode: "everything", scope: "core", shards: 20 },
  "Run only the tests that read text: 1 shard": { mode: "text", scope: "text", shards: 1 },
  "Run no test again: 0 shards": { mode: "repeat", scope: "core", shards: 0 },
};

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

/**
 * How many shards to wait for, from the plan job's own steps, and as the outputs mode, scope and shards. Exactly one of PLANS must
 * have run in a plan job that succeeded. Anything else fails this job, and the answer is null.
 */
async function waitForPlan({ github, context, core, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const run = { owner: context.repo.owner, repo: context.repo.repo, run_id: context.runId };
  let why = "", answered = now();
  for (const started = now(); ; await sleep(2_000)) {
    try {
      const found = (await github.rest.actions.listJobsForWorkflowRun({ ...run, filter: "latest", per_page: 100 })).data.jobs.filter((j) => j.name === PLAN_JOB);
      answered = now();
      const job = found[0];
      if (found.length > 1) why = "it is listed " + found.length + " times";
      else if (job?.status === "completed" && job.conclusion !== "success") why = "it ended " + job.conclusion;
      else if (job?.status === "completed") {
        const ran = job.steps.filter((s) => Object.hasOwn(PLANS, s.name) && s.conclusion === "success");
        if (ran.length === 1) {
          const plan = PLANS[ran[0].name];
          for (const [k, v] of Object.entries(plan)) core.setOutput(k, String(v));
          core.info("plan: " + ran[0].name);
          return plan;
        }
        why = ran.length + " of its answers ran";
      } else if (!job && now() - started >= MISSING_AFTER_MS) why = "this run has no such job";
    } catch (e) {
      core.info("reading this run's plan failed, trying again: " + e.message);
      if (now() - answered >= API_DOWN_AFTER_MS) why = "GitHub did not answer for 5 minutes: " + e.message;
    }
    if (why) return core.setFailed("the plan job did not say which tests to run: " + why), null;
  }
}

async function waitForShards({ github, context, core, shards, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const run = { owner: context.repo.owner, repo: context.repo.repo, run_id: context.runId };
  const started = now();
  let answered = started;
  if (shards === 0) return core.info("no test shard to wait for: these files already passed");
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
 * Gives a spare machine its work: LATE_AFTER_SECONDS after the plan job asked for the shards, the shard furthest behind of those that have not begun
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
      const asked = Date.parse(jobs.find((j) => j.name === PLAN_JOB)?.completed_at ?? "") || started;
      const job = (i) => jobs.find((j) => j.name === "tests (" + i + "/" + shards + ")");
      const done = (i) => (job(i)?.steps ?? []).filter((s) => s.status === "completed").length;
      const late = Array.from({ length: shards }, (_, i) => i + 1).filter((i) => !begun(job(i))).sort((a, b) => done(a) - done(b));
      if (!late.length) return core.info("every shard has begun its tests, so this spare has nothing to do");
      if (now() - asked >= LATE_AFTER_SECONDS * 1000) {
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
module.exports.waitForPlan = waitForPlan;
module.exports.PLANS = PLANS;
module.exports.readShards = readShards;
