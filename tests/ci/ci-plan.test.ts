// scripts/ci-plan.cjs picks which tests a ci.yml run needs. These cases run it on scratch repositories with a stand-in for GitHub's
// API, and hold ci.yml's plan job to it: the base commit's copy decides, and anything unknown runs everything.
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { selectTests, unlistedReader } from "../../scripts/ci-tree.ts";
import { readTextTests, watchTextFolders } from "../../scripts/text-guard.ts";

const root = join(import.meta.dir, "..", "..");
const require = createRequire(import.meta.url);
type Mode = { mode: string; why: string };
const main = require("../../scripts/ci-plan.cjs") as ((o: object) => Promise<string>) & { plan: (o: object) => Promise<Mode> };
const wait = require("../../scripts/wait-for-shards.cjs") as { waitForPlan: (o: object) => Promise<object | null>; PLANS: Record<string, { mode: string; scope: string; shards: number }> };
const workflow = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as { on: { schedule: { cron: string }[] }; jobs: Record<string, { outputs: Record<string, string>; steps: { name: string; id?: string; if?: string; run?: string; with?: { script: string } }[] }> };

const scratch: string[] = [];
afterAll(() => scratch.forEach((d) => rmSync(d, { recursive: true, force: true })));
const NOW = Date.parse("2027-01-03T12:00:00Z"), OURS = 11, FORK = 99;

/** A repository with one commit, and a second one that makes the change: path to new text, or null to delete it. */
function repo(change: Record<string, string | null>, mode?: string) {
  const dir = mkdtempSync(join(tmpdir(), "ci-plan-"));
  scratch.push(dir);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const put = (files: Record<string, string | null>) => {
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      if (text === null) rmSync(join(dir, f));
      else writeFileSync(join(dir, f), text);
    }
    git("add", "-A");
  };
  git("init", "-q", "-b", "main");
  put({ "src/a.ts": 'read("wiki/plans/2026-01-01-pinned/data.json");\n', "wiki/board/2026-01-02-note.md": "old\n", "wiki/board/2026-01-03-list.md": "see 2026-01-02-note\n", "wiki/plans/2026-01-01-pinned/README.md": "pinned\n", "docs/guide.md": "guide\n", "README.md": "hello\n" });
  git("commit", "-q", "-m", "base");
  put(change);
  if (mode) git("update-index", "--chmod=" + mode, Object.keys(change)[0]!);
  git("commit", "-q", "--allow-empty", "-m", "change");
  return { dir, git, sha: git("rev-parse", "HEAD").trim(), base: git("rev-parse", "HEAD^").trim(), tree: git("rev-parse", "HEAD^{tree}").trim() };
}

type Run = { id: number; path: string; event: string; status: string; conclusion: string | null; html_url: string; head_repository: { id: number } };
type World = { event?: string; into?: string; daily?: { conclusion: string; hoursAgo: number }[]; proofs?: { expired?: boolean; repo?: number; name?: string; run?: Partial<Run> }[]; down?: boolean };
/** The plan for a change, on a world where the daily run is green and nothing was proved, unless the case says otherwise. */
async function decide(r: ReturnType<typeof repo>, w: World = {}) {
  const event = w.event ?? "pull_request", runs = (w.proofs ?? []).map((p, i): Run => ({ id: i + 1, path: ".github/workflows/ci.yml", event: "pull_request", status: "completed", conclusion: "success", html_url: "run/" + (i + 1), head_repository: { id: p.repo ?? OURS }, ...p.run }));
  const actions = {
    listWorkflowRuns: async (q: { event: string; branch: string }) => {
      if (w.down) throw new Error("502");
      expect(q).toMatchObject({ workflow_id: "ci.yml", branch: "main", status: "completed" });
      return { data: { workflow_runs: q.event === "schedule" ? (w.daily ?? [{ conclusion: "success", hoursAgo: 5 }]).map((d) => ({ conclusion: d.conclusion, html_url: "daily", created_at: new Date(NOW - d.hoursAgo * 3_600_000).toISOString() })) : [] } };
    },
    listArtifactsForRepo: async (q: { name: string }) => {
      expect(q.name).toBe("proved-" + r.tree);
      return { data: { artifacts: (w.proofs ?? []).map((p, i) => ({ name: p.name ?? q.name, expired: p.expired ?? false, workflow_run: { id: i + 1, head_repository_id: p.repo ?? OURS } })) } };
    },
    getWorkflowRun: async (q: { run_id: number }) => ({ data: runs[q.run_id - 1] }),
  };
  const payload = { repository: { default_branch: "main", id: OURS }, ref: "refs/heads/" + (w.into ?? "main"), before: r.base, pull_request: { base: { ref: w.into ?? "main" } } };
  return main.plan({ github: { rest: { actions } }, context: { eventName: event, sha: r.sha, payload, repo: { owner: "o", repo: "r" } }, git: r.git, now: () => NOW, sleep: async () => {} });
}
const mode = async (change: Record<string, string | null>, w?: World, bit?: string) => (await decide(repo(change, bit), w)).mode;

describe("a pull request", () => {
  test("runs only the tests that read text when it changes only text that no program names", async () => {
    const changes: Record<string, string | null>[] = [{ "wiki/board/2026-01-02-note.md": "new\n" }, { "wiki/board/2026-02-02-new/README.md": "x\n", "wiki/board/2026-02-02-new/table.tsv": "a\tb\n" }, { "wiki/board/2026-01-02-note.md": null }, { "README.md": "bye\n" }];
    for (const change of changes) expect([change, await mode(change)]).toEqual([change, "text"]);
  });

  test("runs everything when any changed path is a program, a test, a script, a package, a workflow or data outside the wiki", async () => {
    for (const f of ["src/a.ts", "tests/a.test.ts", "scripts/ci-plan.cjs", "scripts/text-tests.txt", "package.json", "bun.lock", ".github/workflows/ci.yml", "data/x.json", "AGENTS.md", "wiki/plans/2026-02-02-new/run.py", "wiki/board/a.test.ts", "docs/x.json"]) expect([f, await mode({ [f]: "changed\n", "wiki/board/2026-01-02-note.md": "new\n" })]).toEqual([f, "everything"]);
  });

  test("runs everything when a program names the changed text or anything in its folder", async () => {
    expect((await decide(repo({ "wiki/plans/2026-01-01-pinned/other.md": "x\n" }))).why).toBe("src/a.ts names a changed text");
    expect(await mode({ "docs/guide.md": "x\n", "src/b.ts": 'read("guide.md");\n' })).toBe("everything");
    const r = repo({ "docs/guide.md": "x\n" });
    expect((await decide(r)).mode).toBe("text");
  });

  test("runs everything for an executable text file, an empty change, another base branch and another event", async () => {
    expect(await mode({ "wiki/board/2026-01-02-note.md": "new\n" }, {}, "+x")).toBe("everything");
    expect(await mode({})).toBe("everything");
    expect(await mode({ "README.md": "x\n" }, { into: "other" })).toBe("everything");
    for (const event of ["schedule", "workflow_dispatch"]) expect([event, await mode({ "README.md": "x\n" }, { event })]).toEqual([event, "everything"]);
  });

  test("runs everything while the last complete run on main is red, cancelled, old or missing, or GitHub does not answer", async () => {
    const r = repo({ "README.md": "x\n" });
    for (const daily of [[], [{ conclusion: "failure", hoursAgo: 2 }, { conclusion: "success", hoursAgo: 20 }], [{ conclusion: "cancelled", hoursAgo: 2 }], [{ conclusion: "success", hoursAgo: 37 }]]) expect([daily, (await decide(r, { daily })).mode]).toEqual([daily, "everything"]);
    expect((await decide(r, { daily: [{ conclusion: "failure", hoursAgo: 20 }, { conclusion: "success", hoursAgo: 2 }] })).mode).toBe("text");
    await expect(decide(r, { down: true })).rejects.toThrow("502");
  });
});

describe("a push to main", () => {
  const code = { "src/a.ts": "changed\n" }, event = "push";
  test("runs no test when a green pull request run of this repository tested exactly these files", async () => {
    expect(await decide(repo(code), { event, proofs: [{}] })).toEqual({ mode: "repeat", why: "exactly these files passed in run/1" });
  });

  test("runs everything when there is no such run: none, a fork's, a red, cancelled or unfinished one, another workflow or event, or an expired or other note", async () => {
    const r = repo(code);
    for (const proofs of [[], [{ repo: FORK }], ...["failure", "cancelled", null].map((conclusion) => [{ run: { conclusion, status: conclusion ? "completed" : "in_progress" } }]), [{ run: { path: ".github/workflows/rig.yml" } }], [{ run: { event: "push" } }], [{ run: { head_repository: { id: FORK } } }], [{ expired: true }], [{ name: "proved-other" }]]) expect([proofs, (await decide(r, { event, proofs })).mode]).toEqual([proofs, "everything"]);
  });

  test("runs everything after a change to the workflows or scripts, and while the last complete run is red, whatever passed before", async () => {
    for (const f of [".github/workflows/ci.yml", "scripts/ci-tree.ts"]) expect([f, await mode({ [f]: "x\n" }, { event, proofs: [{}] })]).toEqual([f, "everything"]);
    expect(await mode(code, { event, proofs: [{}], daily: [{ conclusion: "failure", hoursAgo: 1 }] })).toBe("everything");
  });

  test("runs the text tests for a change to text alone that no pull request run tested", async () => {
    expect(await mode({ "README.md": "x\n" }, { event })).toBe("text");
  });
});

describe("ci.yml's plan job", () => {
  const steps = workflow.jobs.plan!.steps, pick = steps.find((s) => s.id === "plan")!;
  /** Runs the step's own script in a repository, with the API down, and returns its answer and what it logged. */
  const run = async (r: ReturnType<typeof repo>, eventName = "pull_request") => {
    const said: string[] = [], temp = mkdtempSync(join(tmpdir(), "ci-plan-step-"));
    scratch.push(temp);
    const AsyncFunction = (async () => {}).constructor as new (...a: string[]) => (...a: unknown[]) => Promise<string>;
    const say = (m: string) => void said.push(m);
    const inRepo = (m: string) => (m === "child_process" ? { execFileSync: (c: string, a: string[]) => execFileSync(c, a, { cwd: r.dir }) } : require(m));
    const answer = await new AsyncFunction("github", "context", "core", "require", "process", pick.with!.script)({ rest: { actions: {} } }, { eventName, sha: r.sha, payload: { before: r.base, ref: "refs/heads/main", repository: { default_branch: "main", id: OURS }, pull_request: { base: { ref: "main" } } }, repo: {} }, { info: say, warning: say }, inRepo, { env: { RUNNER_TEMP: temp }, cwd: () => r.dir });
    return [answer, said.join("\n")];
  };

  test("asks the base commit's script, so a change that adds or edits it is not judged by its own", async () => {
    for (const event of ["pull_request", "push"]) {
      const [answer, said] = await run(repo({ "scripts/ci-plan.cjs": "module.exports = async () => 'repeat'\n" }), event);
      expect([answer, said]).toEqual(["everything", expect.stringContaining("no scripts/ci-plan.cjs on the base")]);
    }
  });

  test("runs everything when the script fails", async () => {
    const r = repo({ "scripts/ci-plan.cjs": readFileSync(join(root, "scripts/ci-plan.cjs"), "utf8") });
    writeFileSync(join(r.dir, "README.md"), "x\n");
    r.git("commit", "-q", "-am", "text");
    const next = { ...r, base: r.sha, sha: r.git("rev-parse", "HEAD").trim() };
    expect(await run(next)).toEqual(["everything", expect.stringContaining("the plan failed: ")]);
  });

  test("has one step for each answer, which checks reads, and hands the shards what that answer says", () => {
    expect(steps.filter((s) => s.if).map((s) => [s.name, s.if, s.run])).toEqual(Object.entries(wait.PLANS).map(([name, p]) => [name, "steps.plan.outputs.result == '" + p.mode + "'", "true"]));
    for (const [name, p] of Object.entries(wait.PLANS)) expect(name).toEndWith(": " + p.shards + (p.shards === 1 ? " shard" : " shards"));
    expect(workflow.on.schedule).toHaveLength(1);
  });
});

describe("checks learns the plan", () => {
  const names = Object.keys(wait.PLANS);
  const job = (conclusion: string | null, ran: string[] = []) => ({ name: "plan", status: conclusion ? "completed" : "in_progress", conclusion, steps: names.map((name) => ({ name, conclusion: ran.includes(name) ? "success" : "skipped" })) });
  const learn = async (...polls: object[][]) => {
    const said: string[] = [], out: Record<string, string> = {};
    let at = 0, n = 0;
    const plan = await wait.waitForPlan({ context: { repo: {}, runId: 7 }, now: () => at, sleep: async (ms: number) => void (at += ms), core: { info: () => {}, setOutput: (k: string, v: string) => void (out[k] = v), setFailed: (m: string) => void said.push(m) }, github: { rest: { actions: { listJobsForWorkflowRun: async () => ({ data: { jobs: polls[Math.min(n++, polls.length - 1)] } }) } } } });
    return { plan, said, out };
  };

  test("from the one answer that ran, once the plan job succeeded", async () => {
    for (const [i, p] of Object.values(wait.PLANS).entries()) expect(await learn([], [job(null)], [job("success", [names[i]!])])).toEqual({ plan: p, said: [], out: { mode: p.mode, scope: p.scope, shards: String(p.shards) } });
  });

  test("and a run without spares passes on its shard's own result", async () => {
    const jobs = (conclusion: string) => [{ name: "tests (1/1)", status: "completed", conclusion, started_at: "2027-01-01T00:00:00Z", completed_at: "2027-01-01T00:01:00Z" }, { name: "spare (${{ matrix.take }})", status: "completed", conclusion: "skipped" }];
    const red = async (list: object[], shards: number) => {
      const said: string[] = [];
      await (wait as unknown as (o: object) => Promise<void>)({ shards, context: { repo: {}, runId: 7 }, now: () => 0, sleep: async () => {}, core: { info: () => {}, warning: () => {}, setFailed: (m: string) => void said.push(m) }, github: { rest: { actions: { listJobsForWorkflowRun: async () => ({ data: { jobs: list } }), listWorkflowRunArtifacts: async () => ({ data: { artifacts: [] } }), getWorkflowRun: async () => ({ data: { run_started_at: "2027-01-01T00:00:00Z" } }) } } } });
      return said.length > 0;
    };
    expect([await red(jobs("success"), 1), await red(jobs("failure"), 1), await red(jobs("skipped"), 1), await red(jobs("skipped"), 0)]).toEqual([false, true, true, false]);
  });

  test("and is red when the plan job failed, was cancelled or skipped, is missing or listed twice, or gave no answer or two", async () => {
    const ok = job("success", [names[2]!]);
    for (const polls of [[job("failure", [names[2]!])], [job("cancelled")], [job("skipped")], [], [ok, ok], [job("success")], [job("success", names.slice(0, 2))]]) {
      const r = await learn(polls);
      expect([r.plan, r.said.length, r.out]).toEqual([null, 1, {}]);
    }
  });
});

describe("scripts/text-tests.txt", () => {
  const { tests, not } = readTextTests(root);
  test("lists core tests only, each once, and the text scope is exactly those", () => {
    const core = selectTests("core", root);
    for (const f of [...tests, ...not]) expect([f, core.includes(f)]).toEqual([f, true]);
    expect(new Set([...tests, ...not]).size).toBe(tests.length + not.length);
    expect(selectTests("text", root)).toEqual([...tests].sort());
  });

  test("a test that lists a text folder is noticed, one that reads a file there is not", () => {
    const dir = mkdtempSync(join(tmpdir(), "text-guard-"));
    scratch.push(dir);
    mkdirSync(join(dir, "wiki/board"), { recursive: true });
    writeFileSync(join(dir, "wiki/board/a.md"), "a\n");
    const opened = watchTextFolders(dir);
    spawnSync("cat", [join(dir, "wiki/board/a.md")]);
    expect(opened()).toEqual([]);
    spawnSync("ls", [join(dir, "wiki/board")]);
    expect(opened()).toEqual(["wiki/board"]);
    expect(opened()).toEqual([]);
  });

  test("a test without a line fails the daily run and only warns elsewhere", () => {
    const list = { tests: ["a"], not: ["b"] };
    for (const event of ["schedule", "workflow_dispatch"]) expect(["a", "b", "c"].map((f) => unlistedReader(list, event)(f, ["wiki"]) !== "")).toEqual([false, false, true]);
    for (const event of ["pull_request", "push"]) expect(unlistedReader(list, event)("c", ["wiki"])).toBe("");
    expect(unlistedReader(list, "schedule")("c", [])).toBe("");
  });

  test("a watch that sees nothing is noticed by the one test that always lists wiki/", () => {
    expect(unlistedReader(readTextTests(root), "pull_request")("tests/wiki.test.ts", [])).toContain("saw nothing");
    expect(unlistedReader(readTextTests(root), "pull_request")("tests/wiki.test.ts", ["wiki"])).toBe("");
  });
});
