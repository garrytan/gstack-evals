// scripts/tested-before.cjs lets a push to main skip its tests when a pull request run just tested exactly the same files. These
// cases run it on scratch repositories with a stand-in for GitHub's API, and hold ci.yml and the checks job to its answer.
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const require = createRequire(import.meta.url);
const main = require("../../scripts/tested-before.cjs") as ((o: object) => Promise<string>) & { tested: (o: object) => Promise<object> };
const workflow = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as { on: { schedule: { cron: string }[] }; jobs: Record<string, { steps: { name: string; id?: string; if?: string; run?: string }[] }> };

const scratch: string[] = [];
afterAll(() => scratch.forEach((d) => rmSync(d, { recursive: true, force: true })));
const NOW = Date.parse("2027-01-03T12:00:00Z"), OURS = 11, FORK = 99;

/** A repository with one commit, and a second one that makes the change, path to new text. */
function repo(change: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "tested-before-"));
  scratch.push(dir);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const put = (files: Record<string, string>) => {
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), text);
    }
    git("add", "-A");
  };
  git("init", "-q", "-b", "main");
  put({ "src/a.ts": "old\n" });
  git("commit", "-q", "-m", "base");
  put(change);
  git("commit", "-q", "-m", "change");
  return { dir, git, sha: git("rev-parse", "HEAD").trim(), base: git("rev-parse", "HEAD^").trim(), tree: git("rev-parse", "HEAD^{tree}").trim() };
}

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
  return { ...(await main.tested(o).catch((e: Error) => ({ why: "threw " + e.message }))), main: () => main(o), said } as { run?: string; why?: string; main: () => Promise<string>; said: string[] };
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
