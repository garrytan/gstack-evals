// Which tests a ci.yml run needs. The plan job runs the base commit's copy of this file, never the change's own, so a change
// cannot pick its own tests. There are three answers:
//   everything  all core tests, in 20 shards. The daily run, every dispatch, and every change not named below.
//   text        one shard with the tests in scripts/text-tests.txt, those that read the whole wiki, docs or root prose. For a change
//               that touches only such text and no text that a tracked program, test, script or data file names.
//   repeat      no test. For a push to main whose files, as one git tree, a green pull request run of this repository just tested.
// wiki:check, errors:check, prices:check, typecheck and sealed.yml run in all three.
// Anything unknown means everything: a missing script, a failed git or API call, a base that is not there.
// text and repeat also need the newest complete run on main (daily, or dispatched) to be green and younger than 36 hours. So a red
// daily run takes both back by itself, until a complete run is green again.
const { execFileSync } = require("node:child_process");

const TEXT = /^(?:wiki\/.+\.(?:md|tsv|csv|json|jsonl|txt|svg|png|jpg|html)|docs\/.+\.md|(?:README|CHANGELOG|TODOS|NOTICE|CONTRIBUTING|SECURITY)\.md)$/;
/** A change here is judged by nothing but a complete run, on its pull request and again on main. */
const MACHINERY = /^(?:\.github|scripts)\//;
const FRESH_HOURS = 36;

/** Every changed path, with both sides of a rename, or null when one of them is not a plain file (a link, a submodule, a program). */
function changedPaths(git, base, head) {
  const f = git("diff-tree", "-r", "-z", "--raw", "--no-renames", base, head).split("\0").filter(Boolean);
  const paths = [];
  for (let i = 0; i < f.length; i += 2) {
    const [from, to] = f[i].slice(1).split(" ");
    if (![from, to].every((m) => m === "100644" || m === "000000")) return null;
    paths.push(f[i + 1]);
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

/** Why these paths need more than the text tests, or null. */
function notText(git, head, paths) {
  if (!paths) return "a changed path is not a plain file";
  if (!paths.length) return "no changed path";
  const other = paths.find((p) => !TEXT.test(p));
  if (other) return other + " is not text";
  const wanted = [...new Set(paths.flatMap(names))];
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

/** The mode and, in one line, why. fetchAll gets the file contents, which only a text change needs. */
async function plan({ github, context, git, fetchAll = () => {}, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const everything = (why) => ({ mode: "everything", why });
  const { eventName, sha, payload, repo } = context;
  const branch = payload.repository.default_branch;
  const push = eventName === "push" && payload.ref === "refs/heads/" + branch;
  if (!push && !(eventName === "pull_request" && payload.pull_request.base.ref === branch)) return everything("a " + eventName + " run that is neither a push to " + branch + " nor a pull request into it");
  const paths = changedPaths(git, push ? payload.before : sha + "^1", sha);
  if (!push && !paths?.every((p) => TEXT.test(p))) return everything("the change is not only text");
  if (paths?.some((p) => MACHINERY.test(p))) return everything("the change touches the checks themselves");
  const stale = await notFresh({ github, repo, branch, now });
  if (stale) return { ...everything(stale), warn: true };
  if (push) {
    const run = await provedBy({ github, repo, repoId: payload.repository.id, tree: git("rev-parse", sha + "^{tree}").trim(), sleep });
    if (run) return { mode: "repeat", why: "exactly these files passed in " + run };
    if (!paths?.every((p) => TEXT.test(p))) return everything("no green pull request run tested exactly these files");
  }
  fetchAll();
  const why = notText(git, sha, paths);
  return why ? everything(why) : { mode: "text", why: paths.length + " changed path(s), all of them text that no program names" };
}

/** What ci.yml's plan job calls. It never fails: what it cannot work out runs everything. */
async function main({ github, context, core, cwd }) {
  const git = (...a) => execFileSync("git", a, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  const fetchAll = () => git("fetch", "-q", "--refetch", "--no-filter", "--depth", "1", "origin", context.sha);
  let p;
  try {
    p = await plan({ github, context, git, fetchAll });
  } catch (e) {
    p = { mode: "everything", why: "the plan failed: " + e.message, warn: true };
  }
  core[p.warn ? "warning" : "info"]("PLAN: " + p.mode + " (" + p.why + ")");
  return p.mode;
}

module.exports = main;
Object.assign(module.exports, { plan, changedPaths, notText, TEXT });
