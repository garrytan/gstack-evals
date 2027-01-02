import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BIG_MACHINE, joinParts, partOf, partPattern, planShards, readParts, type Timings, unitsOf } from "../../scripts/ci-shards.ts";
import { mergeShards, selectTests } from "../../scripts/ci-tree.ts";
import { junitCases } from "../../src/rig/tier.ts";

// How ci.yml's shards share the test files (scripts/ci-shards.ts) and how the checks job waits for them
// (scripts/wait-for-shards.cjs): no file, part or test may be lost or run twice, and no shard may be taken as passed.
const root = join(import.meta.dir, "..", "..");
const scratch: string[] = [];
afterEach(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});
const repo = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), "ci-shards-"));
  scratch.push(dir);
  for (const [n, body] of Object.entries({ "scripts/frozen-lanes.txt": "", ...files })) {
    mkdirSync(join(dir, dirname(n)), { recursive: true });
    writeFileSync(join(dir, n), body);
  }
  const r = spawnSync("bash", ["-ec", "git init -q . && git add -f -A && git -c user.name=t -c user.email=t@example.com commit -qm fixtures"], { cwd: dir, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return dir;
};
const ciTree = (cwd: string, args: string[]) => {
  const r = spawnSync(process.execPath, ["--no-env-file", "--config=/dev/null", join(root, "scripts", "ci-tree.ts"), ...args], { cwd, encoding: "utf8" });
  return { status: r.status, out: r.stdout + r.stderr };
};
const shard = (cwd: string, i: number, n: number) => ciTree(cwd, ["test", "--core", "--tracked", "--jobs=2", "--shard=" + i + "/" + n, "--timings=timings.json", "--reporter-outfile=" + join(cwd, "junit", "junit-" + i, "junit.xml")]);
const merge = (cwd: string, n: number) => ciTree(cwd, ["merge", "--shards", String(n), "--scope", "core", "--dir", "junit", "--out", "out/junit.xml", "--timings-out", "out/timings.json"]);

describe("the shards' plan", () => {
  test("puts every core test file, and every part of a split one, in exactly one shard, at any shard count", () => {
    const files = selectTests("core", root), parts = readParts(root);
    const timings = JSON.parse(readFileSync(join(root, ".github", "test-timings.json"), "utf8")) as Timings;
    const all = unitsOf(files, parts, timings).map((u) => u.file + " " + u.part + "/" + u.parts).sort();
    expect(new Set(all.map((u) => u.split(" ")[0]))).toEqual(new Set(files));
    expect(all.length).toBe(files.length + Object.values(parts).reduce((n, p) => n + p.length, 0));
    for (const n of [1, 6, 14, 1000]) expect(planShards(unitsOf(files, parts, timings), n).flat().map((u) => u.file + " " + u.part + "/" + u.parts).sort()).toEqual(all);
    for (const f of Object.keys(parts)) expect(files).toContain(f);
  });

  test("gives a file with no measured time the median one, and starts the longest first", () => {
    const units = unitsOf(["a", "b", "c", "new"], { c: ["x"] }, { files: { a: 10, b: 30, c: 80 }, parts: { c: [1, 2, 3] } });
    expect(units.map((u) => [u.file, u.part, u.ms])).toEqual([["a", 1, 10], ["b", 1, 30], ["c", 1, 40], ["c", 2, 40], ["new", 1, 30]]);
    expect(planShards(units, 2).map((s) => s.map((u) => u.file + u.part))).toEqual([["c1", "b1", "a1"], ["c2", "new1"]]);
  });

  test("keeps a split file's parts in different shards while there are enough, even when one shard has less to do", () => {
    const units = unitsOf(["a", "b"], { b: ["x"] }, { files: { a: 50, b: 40 }, parts: { b: [20, 20] } });
    expect(planShards(units, 2).map((s) => s.map((u) => u.file + u.part))).toEqual([["a1", "b2"], ["b1"]]);
    expect(planShards(units, 1).flat().length).toBe(3);
  });

  test("plans for the jobs each shard runs side by side, keeps little beside a long file, and still loses no unit", () => {
    const units = unitsOf(["long", "a", "b", "c", "d"], {}, { files: { long: 60, a: 20, b: 20, c: 20, d: 20 } });
    expect(planShards(units, 2, 2).map((s) => s.map((u) => u.file))).toEqual([["long"], ["a", "b", "c", "d"]]);
    const files = selectTests("core", root), all = unitsOf(files, readParts(root), { files: {} });
    expect(planShards(all, 16, 3).flat().map((u) => u.file + " " + u.part).sort()).toEqual(all.map((u) => u.file + " " + u.part).sort());
  });

  test("opens shards 1 and 2, the ones ci.yml runs on larger machines, with the two longest single tests, whatever the timings say", () => {
    const shards = (Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as { jobs: { tests: { strategy: { matrix: { shard: number[] } } } } }).jobs.tests.strategy.matrix.shard.length;
    const files = selectTests("core", root), measured = JSON.parse(readFileSync(join(root, ".github", "test-timings.json"), "utf8")) as Timings;
    for (const t of [measured, { files: {} }]) {
      const first = planShards(unitsOf(files, readParts(root), t), shards, 3).map((s) => s[0]!);
      expect(first.slice(0, 2).map((u) => [u.file, u.part]).sort()).toEqual(BIG_MACHINE.map((f) => [f, 1]).sort());
    }
    expect(partOf(readParts(root)[BIG_MACHINE[1]!]!, "two Stage-0 runs with no program id are two records")).toBe(1);
  });

  test("partPattern and partOf agree: every name matches the pattern of its own part and no other", () => {
    const patterns = ["one|two", "t[wh]", "line\\n"];
    for (const name of ["g one", "two", "three", "a line\nmore one", "a line\nmore", "none of them: x", "", "four"]) {
      const hits = [1, 2, 3, 4].filter((i) => new RegExp(partPattern(patterns, i)).test(name));
      expect([name, hits]).toEqual([name, [partOf(patterns, name)]]);
    }
  });
});

describe("split files", () => {
  const body = 'import { describe, test } from "bun:test";\ndescribe("g <x>", () => { test("one", () => {}); test("two\\nlines", () => {}); test.skip("never", () => {}); describe("in", () => test("one", () => {})); });\ntest("top", () => {});\n';
  const files = { "scripts/ci-parts.json": JSON.stringify({ "tests/long.test.ts": ["g <x> one", "two"] }), "tests/long.test.ts": body, "tests/short.test.ts": 'import { test } from "bun:test";\ntest("t", () => {});\n', "timings.json": '{"version":1,"files":{"tests/long.test.ts":900,"tests/short.test.ts":5}}' };

  test("run in their job's copy of the checkout, and a job with no copy fails the shard", () => {
    const dir = repo({ "tests/a.test.ts": 'import { expect, test } from "bun:test";\nimport { existsSync } from "node:fs";\ntest("t", () => expect(existsSync("copy.txt")).toBe(true));\n' });
    const run = () => ciTree(dir, ["test", "--core", "--tracked", "--jobs=1", "--shard=1/1", "--timings=timings.json", "--copies=copies", "--reporter-outfile=junit.xml"]);
    expect(run().status).toBe(1);
    mkdirSync(join(dir, "copies", "1", "tests"), { recursive: true });
    writeFileSync(join(dir, "copies", "1", "copy.txt"), "");
    writeFileSync(join(dir, "copies", "1", "tests", "a.test.ts"), readFileSync(join(dir, "tests", "a.test.ts")));
    expect(run()).toMatchObject({ status: 0 });
  }, 60_000);

  test("run in parts across shards and merge into the report one whole run gives, each test once", () => {
    const dir = repo(files);
    for (const i of [1, 2]) expect(shard(dir, i, 2)).toMatchObject({ status: 0 });
    const m = merge(dir, 2);
    expect([m.status, m.out.trim()]).toEqual([0, "SHARDS: 2 reports, 2 test files, each in exactly one shard, 6 cases; split by test name, each test in exactly one part: tests/long.test.ts"]);
    const whole = spawnSync(process.execPath, ["test", "--reporter=junit", "--reporter-outfile=whole.xml"], { cwd: dir, encoding: "utf8" });
    expect(whole.status).toBe(0);
    const sorted = (f: string) => junitCases(readFileSync(join(dir, f), "utf8")).map((c) => c.key + "=" + c.status).sort();
    expect(sorted("out/junit.xml")).toEqual(sorted("whole.xml"));
  }, 60_000);

  test("refuse a missing part, a part in two shards, other tests in one part, a test run outside its part and an unsplit run", () => {
    const suite = (part: string, cases: [string, boolean][]) => '<testsuites><testsuite wall="1" ' + part + ' name="f" time="1">' + cases.map(([n, ran]) => '<testcase name="' + n + '"' + (ran ? " />" : "><skipped /></testcase>")).join("") + "</testsuite></testsuites>";
    const one = suite('part="1/2"', [["a", true], ["b", false]]), two = suite('part="2/2"', [["a", false], ["b", true]]), parts = { f: ["a"] };
    expect(mergeShards([one, two], ["f"], parts)).toMatchObject({ files: 1, tests: 2, timings: { files: { f: 2000 }, parts: { f: [1000, 1000] } } });
    expect(() => mergeShards([one], ["f"], parts)).toThrow("f part 2 of 2 ran in no shard");
    expect(() => mergeShards([one, two, two], ["f"], parts)).toThrow("f part 2 ran in shard 2 and shard 3");
    expect(() => mergeShards([one, suite('part="2/2"', [["a", false]])], ["f"], parts)).toThrow("part 2 lists other tests than part 1");
    expect(() => mergeShards([one, suite('part="2/2"', [["a", true], ["b", true]])], ["f"], parts)).toThrow("f > a ran in part 2 but belongs to part 1");
    expect(() => mergeShards([suite("", [["a", true], ["b", true]])], ["f"], parts)).toThrow("f ran in 1 part(s), not the 2 scripts/ci-parts.json gives it");
  });

  test("keep a failure from the part that owns the test", () => {
    const of = (a: string, b: string) => '<testsuite name="f"><testcase name="a">' + a + '</testcase><testcase name="b">' + b + "</testcase></testsuite>";
    const joined = joinParts("f", ["a"], [of('<failure type="x" />', "<skipped />"), of("<skipped />", "")]);
    expect(junitCases(joined)).toEqual([{ key: "f > a", status: "fail" }, { key: "f > b", status: "pass" }]);
  });
});

describe("a shard is red", () => {
  const ok = 'import { test } from "bun:test";\ntest("t", () => {});\n';
  test("when a test fails, a file crashes, a file registers no test or a part's pattern matches none, and names each", () => {
    const dir = repo({
      "tests/ok.test.ts": ok,
      "tests/fails.test.ts": ok.replace("() => {}", '() => { throw new Error("broken on purpose"); }'),
      "tests/crash.test.ts": ok + "process.kill(process.pid, 9);\n",
      "tests/empty.test.ts": "export {};\n",
      "tests/stale.test.ts": ok,
      "scripts/ci-parts.json": JSON.stringify({ "tests/stale.test.ts": ["a renamed test"] }),
    });
    const r = shard(dir, 1, 1);
    expect(r.status).toBe(1);
    expect(r.out).toContain("broken on purpose");
    for (const f of ["tests/fails.test.ts: exited 1", "tests/crash.test.ts: exited SIGKILL", "tests/empty.test.ts's report names no test file", "tests/stale.test.ts (part 1/2): exited 1"]) expect(r.out).toContain(f);
    expect(r.out).toContain(", 4 failed");
  }, 60_000);
});

describe("wait-for-shards.cjs", () => {
  type Job = { name: string; status: string; conclusion: string | null; started_at?: string; completed_at?: string | null; steps?: { name: string; conclusion: string | null }[] };
  const wait = createRequire(import.meta.url)("../../scripts/wait-for-shards.cjs") as ((o: object) => Promise<void>) & { takeLateShard: (o: object) => Promise<void> };
  const job = (i: number, conclusion: string | null = "success"): Job => ({ name: "tests (" + i + "/3)", status: conclusion ? "completed" : "in_progress", conclusion, started_at: "2027-01-01T00:00:10Z", completed_at: "2027-01-01T00:01:00Z" });
  /** Serves the job lists in turn, the last one forever, and returns what the step said. */
  const run = async (lists: (Job[] | Error)[], startedAgo = 60, artifacts: { name: string; created_at: string; expired?: boolean }[] = []) => {
    const said: string[] = [];
    let at = Date.parse("2027-01-01T00:00:00Z") + startedAgo * 1000, polls = 0;
    const say = (kind: string) => (m: string) => void said.push(kind + ": " + m);
    await wait({
      shards: 3,
      context: { repo: { owner: "o", repo: "r" }, runId: 7 },
      core: { info: say("info"), warning: say("warning"), setFailed: say("failed") },
      now: () => at,
      sleep: async (ms: number) => void (at += ms),
      github: { rest: { actions: {
        listJobsForWorkflowRun: async (q: object) => {
          expect(q).toEqual({ owner: "o", repo: "r", run_id: 7, filter: "latest", per_page: 100 });
          const l = lists[Math.min(polls++, lists.length - 1)]!;
          if (l instanceof Error) throw l;
          return { data: { jobs: [{ name: "checks", status: "in_progress", conclusion: null }, ...l] } };
        },
        listWorkflowRunArtifacts: async (q: object) => {
          expect(q).toEqual({ owner: "o", repo: "r", run_id: 7, per_page: 100 });
          return { data: { artifacts } };
        },
        getWorkflowRun: async () => ({ data: { run_started_at: "2027-01-01T00:00:00Z" } }),
      } } },
    });
    return { failed: said.filter((s) => s.startsWith("failed")), warned: said.filter((s) => s.startsWith("warning")), polls };
  };

  test("passes only once every shard has ended with success", async () => {
    expect(await run([[job(1)], [job(1), job(2, null), job(3)], new Error("502"), [job(1), job(2), job(3)]])).toEqual({ failed: [], warned: [], polls: 4 });
  });

  test("fails when a shard failed, was cancelled, was skipped or timed out, without waiting for the rest", async () => {
    for (const c of ["failure", "cancelled", "skipped", "timed_out", "neutral", "action_required"]) expect([c, (await run([[job(1, c), job(2, null), job(3, null)]])).failed]).toEqual([c, ["failed: the tests are red: tests (1/3) ended " + c]]);
  });

  test("counts a running shard as passed once the upload of its report succeeded after every step before it, and never before", async () => {
    const last = (Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as { jobs: { tests: { steps: { name?: string }[] } } }).jobs.tests.steps.at(-1)!.name!;
    const running = (...conclusions: (string | null)[]): Job => ({ ...job(2, null), completed_at: null, steps: [...conclusions.map((conclusion, i) => ({ name: i === conclusions.length - 1 ? last : "step " + i, conclusion })), { name: "Complete job", conclusion: null }] });
    const polls = async (j: Job) => run([[job(1), j, job(3)], [job(1), job(2), job(3)]]);
    expect(await polls(running("success", "skipped", "success"))).toEqual({ failed: [], warned: [], polls: 1 });
    for (const c of [["success", null], ["failure", "success"], [null, "success"], ["cancelled", "success"], ["success", "skipped"], ["success", "failure"], ["success"]]) expect([c, (await polls(running(...c))).polls]).toEqual([c, 2]);
    expect((await run([[job(1), { ...running("success", "success"), status: "completed", conclusion: "cancelled" }, job(3)]])).failed).toEqual(["failed: the tests are red: tests (2/3) ended cancelled"]);
  });

  test("counts a running shard as passed once the report it made since it started is there, and never by an older, expired or other shard's report", async () => {
    const polls = (name: string, created_at: string, j = job(2, null), expired = false) => run([[job(1), j, job(3)], [job(1), job(2), job(3)]], 60, [{ name, created_at, expired }]);
    expect(await polls("junit-2", "2027-01-01T00:00:50Z")).toEqual({ failed: [], warned: [], polls: 1 });
    expect((await polls("junit-2", "2027-01-01T00:00:09Z")).polls).toBe(2);
    expect((await polls("junit-2", "2027-01-01T00:00:50Z", job(2, null), true)).polls).toBe(2);
    expect((await polls("junit-1", "2027-01-01T00:00:50Z")).polls).toBe(2);
    expect((await polls("junit-2", "2027-01-01T00:00:50Z", { ...job(2, null), status: "queued" })).polls).toBe(2);
    expect((await polls("junit-2", "2027-01-01T00:00:50Z", job(2, "failure"))).failed).toEqual(["failed: the tests are red: tests (2/3) ended failure"]);
  });

  test("the report's upload in ci.yml has the name the wait looks for and runs only after every step before it passed", () => {
    const steps = (Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as { jobs: { tests: { steps: { if?: string; background?: boolean; with?: { name?: string } }[] } } }).jobs.tests.steps;
    expect([steps.at(-1)!.with!.name, steps.at(-1)!.if, steps.at(-1)!.background]).toEqual(["junit-${{ matrix.shard }}", "steps.scope.outputs.docs_only != 'true' && (steps.text.outputs.text != 'true' || matrix.shard == 1)", undefined]);
    expect(steps.filter((s) => s.with?.name?.startsWith("junit-")).length).toBe(1);
  });

  test("fails when a shard never appears, is listed twice or GitHub stops answering", async () => {
    expect((await run([[job(1), job(2)]])).failed).toEqual(["failed: the tests are red: no such job in this run: tests (3/3)"]);
    expect((await run([[job(1), job(1), job(2), job(3)]])).failed).toEqual(["failed: the tests are red: tests (1/3) is listed 2 times"]);
    expect((await run([new Error("403")])).failed).toEqual(["failed: GitHub did not list this run's jobs for 5 minutes, so the test shards are unproven: 403"]);
  });

  test("counts a late shard as passed by a spare's report made since the spare started, and by no other report", async () => {
    const spare = (conclusion: string | null = null): Job => ({ ...job(0, conclusion), name: "spare (second)", completed_at: null });
    const late = { ...job(2, null), completed_at: null };
    const polls = (name: string, s: Job, created_at = "2027-01-01T00:00:50Z", own: Job = late) => run([[job(1), own, job(3), s], [job(1), job(2), job(3)]], 60, [{ name, created_at }]);
    for (const own of [late, { ...late, status: "queued" }]) for (const c of [null, "success"]) expect(await polls("junit-2-spare-second", spare(c), undefined, own)).toEqual({ failed: [], warned: [], polls: 1 });
    for (const name of ["junit-1-spare-second", "junit-2-spare-first", "junit-2-spare-", "junit-22-spare-second"]) expect([name, (await polls(name, spare())).polls]).toEqual([name, 2]);
    expect((await polls("junit-2-spare-second", spare(), "2027-01-01T00:00:09Z")).polls).toBe(2);
  });

  test("a shard or a spare that failed stays red, whatever the other one reported", async () => {
    const spare = (conclusion: string | null): Job => ({ ...job(0, conclusion), name: "spare (first)" });
    const report = [{ name: "junit-2-spare-first", created_at: "2027-01-01T00:00:50Z" }];
    expect((await run([[job(1), job(2, "failure"), job(3), spare("success")]], 60, report)).failed).toEqual(["failed: the tests are red: tests (2/3) ended failure"]);
    for (const c of ["failure", "cancelled", "timed_out"]) expect((await run([[job(1), job(2), job(3), spare(c)]], 60, report)).failed).toEqual(["failed: the tests are red: spare (first) ended " + c]);
  });

  /** What a spare takes, from each shard's Tests step in turn (null: its job has no such step yet), polled until it decides. */
  const take = async (which: string, polls: (string | null)[][], startedAgo = 30) => {
    const said: string[] = [];
    let at = Date.parse("2027-01-01T00:00:00Z") + startedAgo * 1000, n = 0;
    const jobs = (l: (string | null)[]) => l.map((status, i) => ({ name: "tests (" + (i + 1) + "/" + l.length + ")", status: status === "done" ? "completed" : status ? "in_progress" : "queued", steps: status && status !== "done" ? [{ name: "Install", status: "completed" }, { name: "Tests, shard " + (i + 1) + " of 3", status }] : [] }));
    await wait.takeLateShard({
      shards: 3, take: which, now: () => at, sleep: async (ms: number) => void (at += ms),
      context: { repo: { owner: "o", repo: "r" }, runId: 7 },
      core: { info: () => {}, warning: (m: string) => void said.push("warning"), setOutput: (k: string, v: string) => void said.push(k + "=" + v) },
      github: { rest: { actions: {
        getWorkflowRun: async () => ({ data: { run_started_at: "2027-01-01T00:00:00Z" } }),
        listJobsForWorkflowRun: async () => { const l = polls[Math.min(n++, polls.length - 1)]!; if (!l.length) throw new Error("502"); return { data: { jobs: jobs(l) } }; },
      } } },
    });
    return [said, (at - Date.parse("2027-01-01T00:00:00Z")) / 1000];
  };

  test("a spare takes the shard furthest behind that has not begun its tests 50 seconds into the run, the second spare the next one, and nothing when all have", async () => {
    const late = [["in_progress", "pending", null]];
    expect(await take("first", late)).toEqual([["shard=3"], 51]);
    expect(await take("second", late)).toEqual([["shard=2"], 51]);
    expect(await take("second", late, 80)).toEqual([["shard=2"], 80]);
    expect(await take("second", [["in_progress", "pending", "in_progress"]])).toEqual([["shard=2"], 51]);
    expect(await take("first", [["in_progress", "pending", null], ["done", "in_progress", "completed"]])).toEqual([[], 33]);
    expect(await take("first", [["in_progress", "pending", null], []])).toEqual([["warning"], 33]);
  });

  test("a spare knows a shard's test step by the name ci.yml gives it", () => {
    const names = (Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as { jobs: { tests: { steps: { name?: string; run?: string }[] } } }).jobs.tests.steps.filter((s) => s.name?.startsWith("Tests, shard "));
    expect(names.map((s) => s.run!.slice(0, 29))).toEqual(["bun scripts/ci-tree.ts test -"]);
  });

  test("warns, and does not fail, when the run took over 120 seconds", async () => {
    const slow = await run([[job(1), job(2), job(3)]], 121);
    expect([slow.failed, slow.warned.length]).toEqual([[], 1]);
    expect(slow.warned[0]).toStartWith("warning: over the 120-second limit: 121 s from the run's start");
  });
});
