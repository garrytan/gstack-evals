// Did a pull request run just test exactly these files? Then the push to main that lands them runs no test again. ci.yml's tested job
// runs the copy of this file from the commit before the push, so a change cannot decide that for itself.
// It counts only a green ci.yml pull request run of this repository, never of a fork, on the same git tree. The newest complete
// run on main (daily, or dispatched) must also be green and younger than 36 hours, and the change must leave the workflows and
// scripts alone. Anything else runs every test, and so does anything unknown: a missing script, a failed git or API call.
const { execFileSync } = require("node:child_process");

/** A change here is tested on its pull request and again on main. */
const MACHINERY = /^(?:\.github|scripts)\//;
const FRESH_HOURS = 36;

/** Why the last complete run on main does not let a push skip its tests, or null. */
async function notFresh({ github, repo, branch, now }) {
  const lists = await Promise.all(["schedule", "workflow_dispatch"].map((event) => github.rest.actions.listWorkflowRuns({ ...repo, workflow_id: "ci.yml", branch, event, status: "completed", per_page: 5 })));
  const last = lists.flatMap((l) => l.data.workflow_runs).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
  if (!last) return "no complete run on " + branch;
  if (last.conclusion !== "success") return "the last complete run on " + branch + " ended " + last.conclusion + ": " + last.html_url;
  const hours = (now() - Date.parse(last.created_at)) / 3_600_000;
  return hours < FRESH_HOURS ? null : "the last complete run on " + branch + " is " + Math.round(hours) + " hours old: " + last.html_url;
}

/** The green pull request run of this repository that tested exactly this tree, or null. A fork's run never counts. */
async function provedBy({ github, repo, repoId, tree, sleep }) {
  for (let left = 4; left > 0; left--) {
    const { artifacts } = (await github.rest.actions.listArtifactsForRepo({ ...repo, name: "proved-" + tree, per_page: 20 })).data;
    let unfinished = false;
    for (const a of artifacts) {
      if (a.name !== "proved-" + tree || a.expired || a.workflow_run?.head_repository_id !== repoId) continue;
      const run = (await github.rest.actions.getWorkflowRun({ ...repo, run_id: a.workflow_run.id })).data;
      if (run.path?.split("@")[0] !== ".github/workflows/ci.yml" || run.event !== "pull_request" || run.head_repository?.id !== repoId) continue;
      if (run.conclusion === "success") return run.html_url;
      unfinished ||= run.status !== "completed";
    }
    if (!unfinished) return null;
    await sleep(5_000);
  }
  return null;
}

/** For a push to main: the run that tested exactly these files, or why every test has to run. */
async function tested({ github, context, git, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const { eventName, sha, payload, repo } = context, branch = payload.repository.default_branch;
  if (eventName !== "push" || payload.ref !== "refs/heads/" + branch) return { why: "this is no push to " + branch };
  if (git("diff-tree", "-r", "-z", "--name-only", "--no-renames", payload.before, sha).split("\0").some((p) => MACHINERY.test(p))) return { why: "the change touches the checks themselves" };
  const stale = await notFresh({ github, repo, branch, now });
  if (stale) return { why: stale };
  const run = await provedBy({ github, repo, repoId: payload.repository.id, tree: git("rev-parse", sha + "^{tree}").trim(), sleep });
  return run ? { run } : { why: "no green pull request run tested exactly these files" };
}

const gitIn = (cwd) => (...a) => execFileSync("git", a, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });

/** What ci.yml's tested job calls: the run's address, or "" when every test has to run. It never fails. */
async function main({ github, context, core, cwd }) {
  let t;
  try {
    t = await tested({ github, context, git: gitIn(cwd) });
  } catch (e) {
    t = { why: "it could not be worked out: " + e.message };
  }
  core.info(t.run ? "TESTED: these files passed in " + t.run + ", so no test runs again" : "TESTED: no (" + t.why + "), so every test runs");
  return t.run ?? "";
}

module.exports = main;
module.exports.tested = tested;
