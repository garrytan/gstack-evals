// scripts/ci-plan.cjs knows two cases in which a ci.yml run needs fewer tests. These cases run it on scratch repositories with a
// stand-in for GitHub's API, and hold ci.yml to it: the base commit's copy decides, and anything unknown runs every test.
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
type Git = (...a: string[]) => string;
const plan = require("../../scripts/ci-plan.cjs") as ((o: object) => Promise<string>) & { tested: (o: object) => Promise<object>; needsMore: (git: Git, base: string, head: string) => string | null };
const workflow = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as { on: { schedule: { cron: string }[] }; jobs: Record<string, { steps: { name: string; id?: string; if?: string; run?: string }[] }> };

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

describe("a pull request", () => {
  /** What ci.yml's step learns: yes when only the tests that read text are needed. */
  const text = (change: Record<string, string | null>, bit?: string) => {
    const r = repo(change, bit), p = spawnSync("node", [join(root, "scripts/ci-plan.cjs"), "text", r.base, r.sha], { cwd: r.dir, encoding: "utf8" });
    expect([p.status, p.stderr]).toEqual([0, ""]);
    return p.stdout.trim();
  };

  test("needs only the tests that read text when it changes only text that no program names", () => {
    const changes: Record<string, string | null>[] = [{ "wiki/board/2026-01-02-note.md": "new\n" }, { "wiki/board/2026-02-02-new/README.md": "x\n", "wiki/board/2026-02-02-new/table.tsv": "a\tb\n" }, { "wiki/board/2026-01-02-note.md": null }, { "README.md": "bye\n" }, { "docs/guide.md": "x\n" }];
    for (const change of changes) expect([change, text(change)]).toEqual([change, expect.stringMatching(/^yes: /)]);
  });

  test("needs every test when any changed path is a program, a test, a script, a package, a workflow or data outside the wiki", () => {
    for (const f of ["src/a.ts", "tests/a.test.ts", "scripts/ci-plan.cjs", "scripts/text-tests.txt", "package.json", "bun.lock", ".github/workflows/ci.yml", "data/x.json", "AGENTS.md", "wiki/plans/2026-02-02-new/run.py", "wiki/board/a.test.ts", "docs/x.json"]) expect(text({ [f]: "changed\n", "wiki/board/2026-01-02-note.md": "new\n" })).toBe("no: " + f + " is not text, so every test runs");
  });

  test("needs every test when a program names the changed text or anything in its folder, for an executable text file and for no change", () => {
    expect(text({ "wiki/plans/2026-01-01-pinned/other.md": "x\n" })).toStartWith("no: src/a.ts names a changed text");
    const r = repo({ "src/b.ts": 'read("guide.md");\n' });
    writeFileSync(join(r.dir, "docs/guide.md"), "x\n");
    r.git("commit", "-q", "-am", "docs");
    expect(plan.needsMore(r.git, r.sha, r.git("rev-parse", "HEAD").trim())).toBe("src/b.ts names a changed text");
    expect(text({ "wiki/board/2026-01-02-note.md": "new\n" }, "+x")).toStartWith("no: ");
    expect(text({})).toBe("no: no changed path, so every test runs");
  });

  test("gets its answer from the base commit's script, and every test when that is missing, fails or is not asked", () => {
    const step = workflow.jobs.checks!.steps.find((s) => s.id === "text")!.run!;
    const ask = (base: string | null) => {
      const r = repo(base === null ? {} : { "scripts/ci-plan.cjs": base });
      mkdirSync(join(r.dir, "scripts"), { recursive: true });
      writeFileSync(join(r.dir, "README.md"), "x\n");
      if (base === null) writeFileSync(join(r.dir, "scripts/ci-plan.cjs"), 'console.log("yes: my own rule")\n');
      r.git("add", "-A");
      r.git("commit", "-q", "-m", "text");
      const temp = mkdtempSync(join(tmpdir(), "ci-plan-step-")), out = join(temp, "out");
      scratch.push(temp);
      writeFileSync(out, "");
      const p = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step], { cwd: r.dir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, RUNNER_TEMP: temp, GITHUB_OUTPUT: out } });
      return [p.status, readFileSync(out, "utf8")];
    };
    expect(ask(readFileSync(join(root, "scripts/ci-plan.cjs"), "utf8"))).toEqual([0, "text=true\n"]);
    for (const base of [null, "throw new Error('x')\n", 'console.log("maybe")\n']) expect([base, ask(base)]).toEqual([base, [0, ""]]);
  });
});

type Run = { id: number; path: string; event: string; status: string; conclusion: string | null; html_url: string; head_repository: { id: number } };
type World = { event?: string; ref?: string; daily?: { conclusion: string; hoursAgo: number }[]; proofs?: { expired?: boolean; repo?: number; name?: string; run?: Partial<Run> }[]; down?: boolean };
/** What ci.yml's tested job learns for a change, on a world where the daily run is green and one pull request run passed, unless the case says otherwise. */
async function before(r: ReturnType<typeof repo>, w: World = {}) {
  const proofs = w.proofs ?? [{}], said: string[] = [];
  const runs = proofs.map((p, i): Run => ({ id: i + 1, path: ".github/workflows/ci.yml", event: "pull_request", status: "completed", conclusion: "success", html_url: "run/" + (i + 1), head_repository: { id: p.repo ?? OURS }, ...p.run }));
  const actions = {
    listWorkflowRuns: async (q: { event: string }) => {
      if (w.down) throw new Error("502");
      expect(q).toMatchObject({ workflow_id: "ci.yml", branch: "main", status: "completed" });
      return { data: { workflow_runs: q.event === "schedule" ? (w.daily ?? [{ conclusion: "success", hoursAgo: 5 }]).map((d) => ({ conclusion: d.conclusion, html_url: "daily", created_at: new Date(NOW - d.hoursAgo * 3_600_000).toISOString() })) : [] } };
    },
    listArtifactsForRepo: async (q: { name: string }) => {
      expect(q.name).toBe("proved-" + r.tree);
      return { data: { artifacts: proofs.map((p, i) => ({ name: p.name ?? q.name, expired: p.expired ?? false, workflow_run: { id: i + 1, head_repository_id: p.repo ?? OURS } })) } };
    },
    getWorkflowRun: async (q: { run_id: number }) => ({ data: runs[q.run_id - 1] }),
  };
  const context = { eventName: w.event ?? "push", sha: r.sha, payload: { repository: { default_branch: "main", id: OURS }, ref: w.ref ?? "refs/heads/main", before: r.base }, repo: { owner: "o", repo: "r" } };
  const o = { github: { rest: { actions } }, context, git: r.git, cwd: r.dir, now: () => NOW, sleep: async () => {}, core: { info: (m: string) => void said.push(m) } };
  return { ...(await plan.tested(o).catch((e: Error) => ({ why: "threw " + e.message }))), main: () => plan(o), said } as { run?: string; why?: string; main: () => Promise<string>; said: string[] };
}

describe("a push to main", () => {
  const code = { "src/a.ts": "changed\n" };
  test("needs no test when a green pull request run of this repository tested exactly these files", async () => {
    expect((await before(repo(code))).run).toBe("run/1");
    expect((await before(repo(code), { proofs: [{ repo: FORK }, { run: { conclusion: "failure" } }, {}] })).run).toBe("run/3");
  });

  test("needs every test when there is no such run: none, a fork's, a red, cancelled or unfinished one, another workflow or event, or an expired or other note", async () => {
    const r = repo(code);
    for (const proofs of [[], [{ repo: FORK }], ...["failure", "cancelled", null].map((conclusion) => [{ run: { conclusion, status: conclusion ? "completed" : "in_progress" } }]), [{ run: { path: ".github/workflows/rig.yml" } }], [{ run: { event: "push" } }], [{ run: { head_repository: { id: FORK } } }], [{ expired: true }], [{ name: "proved-other" }]]) expect([proofs, (await before(r, { proofs })).why]).toEqual([proofs, "no green pull request run tested exactly these files"]);
  });

  test("needs every test after a change to the workflows or scripts, on another branch or event", async () => {
    for (const f of [".github/workflows/ci.yml", "scripts/ci-tree.ts"]) expect([f, (await before(repo({ [f]: "x\n" }))).run]).toEqual([f, undefined]);
    for (const w of [{ ref: "refs/heads/other" }, { event: "schedule" }, { event: "workflow_dispatch" }, { event: "pull_request" }]) expect([w, (await before(repo(code), w)).run]).toEqual([w, undefined]);
  });

  test("needs every test while the last complete run on main is red, cancelled, old or missing, or GitHub or git does not answer", async () => {
    const r = repo(code);
    for (const daily of [[], [{ conclusion: "failure", hoursAgo: 2 }, { conclusion: "success", hoursAgo: 20 }], [{ conclusion: "cancelled", hoursAgo: 2 }], [{ conclusion: "success", hoursAgo: 37 }]]) expect([daily, (await before(r, { daily })).run]).toEqual([daily, undefined]);
    expect((await before(r, { daily: [{ conclusion: "failure", hoursAgo: 20 }, { conclusion: "success", hoursAgo: 2 }] })).run).toBe("run/1");
    for (const broken of [await before(r, { down: true }), await before({ ...r, base: "0".repeat(40) })]) {
      expect([broken.run, await broken.main()]).toEqual([undefined, ""]);
      expect(broken.said).toEqual([expect.stringContaining("so every test runs")]);
    }
  });
});

describe("checks waits for the shards of a push", () => {
  const steps = workflow.jobs.tested!.steps, NOTE = steps.at(-1)!;
  const shard = (n: number, conclusion = "success") => ({ name: "tests (" + n + "/2)", status: "completed", conclusion, started_at: "2027-01-01T00:00:30Z", completed_at: "2027-01-01T00:01:00Z" });
  const job = (conclusion: string | null, note = "skipped") => ({ name: "tested", status: conclusion ? "completed" : "in_progress", conclusion, completed_at: "2027-01-01T00:00:20Z", steps: [{ name: NOTE.name, conclusion: note }] });
  const skipped = { name: "tests (${{ matrix.shard }}/20)", status: "completed", conclusion: "skipped" };
  const wait = require("../../scripts/wait-for-shards.cjs") as (o: object) => Promise<void>;
  const run = async (...polls: object[][]) => {
    const red: string[] = [], out: string[] = [];
    let n = 0, at = Date.parse("2027-01-01T00:00:20Z");
    await wait({ shards: 2, context: { repo: {}, runId: 7 }, now: () => at, sleep: async (ms: number) => void (at += ms), core: { info: () => {}, warning: () => {}, setOutput: (k: string, v: string) => void out.push(k + "=" + v), setFailed: (m: string) => void red.push(m) }, github: { rest: { actions: { listJobsForWorkflowRun: async () => ({ data: { jobs: polls[Math.min(n++, polls.length - 1)] } }), listWorkflowRunArtifacts: async () => ({ data: { artifacts: [] } }), getWorkflowRun: async () => ({ data: { run_started_at: "2027-01-01T00:00:00Z" } }) } } } });
    return { red: red.length > 0, out };
  };

  test("and passes without them only when the tested job passed and gave the answer that these files were tested", async () => {
    expect([NOTE.if, NOTE.run]).toEqual(["steps.find.outputs.result", "true"]);
    expect(await run([job(null)], [job("success", "success"), skipped])).toEqual({ red: false, out: ["tested=true"] });
  });

  test("and is red without them in every other case", async () => {
    for (const j of [job("success"), job("failure", "success"), job("cancelled", "success"), job("skipped", "success")]) expect([j, (await run([j, skipped])).red]).toEqual([j, true]);
    expect((await run([skipped])).red).toBe(true);
  });

  test("and counts them as always when they ran", async () => {
    for (const j of [job("success"), job("failure"), job("skipped")]) {
      expect([j, await run([j, shard(1), shard(2)])]).toEqual([j, { red: false, out: [] }]);
      expect([j, (await run([j, shard(1), shard(2, "failure")])).red]).toEqual([j, true]);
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
