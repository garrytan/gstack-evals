// Two cases in which a ci.yml run needs fewer tests. ci.yml runs the base commit's copy of this file, never the change's own, so a
// change cannot pick its own tests. Anything unknown runs every test: a missing script, a failed git or API call, a missing base.
//   text    a pull request that touches only text which no tracked program, test, script or data file names. It needs the tests in
//           scripts/text-tests.txt, those that read the whole wiki, docs or root prose. Shard 1 runs them, and the others stop.
//             node ci-plan.cjs text <base commit> <head commit>      prints yes or no, and why
//   tested  a push to main whose files, as one git tree, a green pull request run of this repository just tested. It needs no test.
//           This also needs the newest complete run on main (daily, or dispatched) to be green and younger than 36 hours.
// wiki:check, errors:check, prices:check, typecheck and sealed.yml run in both.
const { execFileSync } = require("node:child_process");

const TEXT = /^(?:wiki\/.+\.(?:md|tsv|csv|json|jsonl|txt|svg|png|jpg|html)|docs\/.+\.md|(?:README|CHANGELOG|TODOS|NOTICE|CONTRIBUTING|SECURITY)\.md)$/;
/** A change here gets a complete run on its pull request and again on main. */
const MACHINERY = /^(?:\.github|scripts)\//;
const FRESH_HOURS = 36;

/** Every changed path, both sides of a rename included, and whether it is a plain file: no link, submodule or program. */
function changedPaths(git, base, head) {
  const f = git("diff-tree", "-r", "-z", "--raw", "--no-renames", base, head).split("\0").filter(Boolean);
  const paths = [];
  for (let i = 0; i < f.length; i += 2) {
    const [from, to] = f[i].slice(1).split(" ");
    paths.push({ path: f[i + 1], plain: [from, to].every((m) => m === "100644" || m === "000000") });
  }
  return paths;
}

/** What a program could call a text by: a wiki post's or folder's id, a docs page's path below docs/ and its own name. Root prose has none: the tests that read it are on the list. */
function names(path) {
  const p = path.split("/");
  if (p[0] === "docs") return [p.slice(1).join("/"), p.at(-1)];
  if (p[0] === "wiki") return [p.length > 2 ? p[2].replace(/\.[a-z]+$/, "") : p[1]];
  return [];
}

/** Why a pull request's change needs every test, or null when the tests that read text are enough. */
function needsMore(git, base, head) {
  const paths = changedPaths(git, base, head);
  if (!paths.length) return "no changed path";
  const other = paths.find((p) => !p.plain || !TEXT.test(p.path));
  if (other) return other.path + " is not text";
  const wanted = [...new Set(paths.flatMap((p) => names(p.path)))];
  if (!wanted.length) return null;
  let found;
  try {
    found = git("grep", "-l", "-z", "-F", "--text", ...wanted.flatMap((n) => ["-e", n]), head, "--");
  } catch (e) {
    if (e.status === 1 && !String(e.stderr ?? "").trim()) return null;
    throw e;
  }
  const by = found.split("\0").filter(Boolean).map((f) => f.slice(head.length + 1)).filter((f) => !TEXT.test(f));
  return by.length ? by[0] + " names a changed text" : null;
}

/** Why the last complete run on main does not allow fewer tests, or null. */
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
  if (changedPaths(git, payload.before, sha).some((p) => MACHINERY.test(p.path))) return { why: "the change touches the checks themselves" };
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
Object.assign(module.exports, { tested, needsMore });

if (require.main === module) {
  const [verb, base, head] = process.argv.slice(2);
  if (verb !== "text" || !base || !head) throw new Error("usage: node ci-plan.cjs text <base commit> <head commit>");
  const git = gitIn(process.cwd()), why = needsMore(git, ...[base, head].map((c) => git("rev-parse", "--verify", "--end-of-options", c + "^{commit}").trim()));
  console.log(why ? "no: " + why + ", so every test runs" : "yes: only text that no program names, so only the tests in scripts/text-tests.txt run");
}
