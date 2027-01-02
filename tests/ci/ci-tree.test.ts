import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { allTrackedTests, CHECK, frozenTestPrefixes, mergeShards, readFrozenLanes, selectTests, TEST_TIMEOUT_MS, treeRecord } from "../../scripts/ci-tree.ts";

// CI carry (GST-1182): scripts/ci-tree.ts writes ci.yml's tree.json, and .gstack/pregate.json's run_profiles and
// ship_lanes_from must name exactly what ci.yml runs and records. gstack's /ship and pregate carry a lane only when every
// line its inventory prints is in the files a verified run's tree.json lists.
const root = join(import.meta.dir, "..", "..");
const SCRIPT = join(root, "scripts", "ci-tree.ts");
const sh = (cwd: string, script: string) => {
  const r = spawnSync("bash", ["-eo", "pipefail", "-c", script], { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
  if (r.status !== 0) throw new Error(script + "\n" + r.stderr);
  return r.stdout;
};
const lines = (s: string) => s.split("\n").filter(Boolean);
const scratch: string[] = [];
const tempRepo = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), "ci-tree-"));
  scratch.push(dir);
  for (const [n, body] of Object.entries(files)) {
    mkdirSync(join(dir, dirname(n)), { recursive: true });
    writeFileSync(join(dir, n), body);
  }
  sh(dir, "git init -q . && git add -f -A && git commit -qm fixtures");
  return dir;
};
afterEach(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const TREE = "c".repeat(40);
const env = (over: Record<string, string | undefined> = {}) => ({ GITHUB_RUN_ID: "41", GITHUB_RUN_ATTEMPT: "2", GITHUB_EVENT_NAME: "pull_request", GITHUB_SHA: SHA_A, PR_HEAD_SHA: SHA_B, RUNNER_OS: "Linux", ...over });
const JUNIT = [
  '<testsuites name="bun test" tests="4" skipped="1" failures="0">',
  '  <testsuite name="tests/b.test.ts" file="tests/b.test.ts"><testcase name="one" /><testcase name="two"><skipped /></testcase></testsuite>',
  '  <testsuite name="tests/a.test.ts" file="tests/a.test.ts"><testsuite name="group" file="tests/a.test.ts"><testcase name="three" /></testsuite></testsuite>',
  '  <testsuite name="quick/x/s.test.ts" file="quick/x/s.test.ts"><testcase name="only skipped"><skipped /></testcase></testsuite>',
  "</testsuites>",
].join("\n");

type Step = { name?: string; id?: string; uses?: string; run?: string; if?: unknown; "continue-on-error"?: unknown; with?: Record<string, unknown>; env?: Record<string, string> };
type CiJob = { name?: string; needs?: unknown; if?: unknown; strategy?: { "fail-fast"?: unknown; matrix?: { shard?: number[] } }; steps: Step[] };
const workflow = Bun.YAML.parse(readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8")) as { on: Record<string, unknown>; jobs: Record<string, CiJob> };
const policy = JSON.parse(readFileSync(join(root, ".gstack", "pregate.json"), "utf8")) as {
  run_profiles: Record<string, { workflow: string; events: string[]; jobs: string[]; artifact: string; os?: string }>;
  ship_lanes_from: Record<string, { profiles: string[]; inventory: string; per_file?: string }>;
};
const testInventory = policy.ship_lanes_from["bun test"]!.inventory;

describe("the bun test lane's inventory", () => {
  test("lists the files a real bun test run reports, plus a file with no case, which then cannot carry", () => {
    const body = 'import { test } from "bun:test";\ntest("t", () => {});\n';
    const names = ["a/one.test.ts", "a/two_test.tsx", "a/three.spec.mts", "a/four_spec.cjs", "a/five.TEST.js", "a/six.test.jsx", "b/seven.test.mjs", "b/eight.test.cts", "a/test.ts", "a/nine.test.d.ts", "a/helper.ts", "a/.hidden/ten.test.ts", ".top/eleven.test.ts", "node_modules/x/twelve.test.ts", "c/data.test.json", "c/thirteen_test.py"];
    const dir = tempRepo({ ...Object.fromEntries(names.map((n) => [n, body])), "a/zero.test.ts": 'import { test } from "bun:test";\nif (process.env.NEVER_SET_IN_CI_TREE_TEST) test("t", () => {});\n' });
    const junit = join(dir, "junit.xml");
    const run = spawnSync(process.execPath, ["--no-env-file", "--config=/dev/null", "test", "--reporter=junit", "--reporter-outfile=" + junit], { cwd: dir, encoding: "utf8", env: { ...process.env, NEVER_SET_IN_CI_TREE_TEST: "" } });
    expect(run.status).toBe(0);
    const ran = treeRecord(env(), { junit: readFileSync(junit, "utf8"), checks: "", tree: TREE }).files;
    expect(ran).toEqual(["a/five.TEST.js", "a/four_spec.cjs", "a/one.test.ts", "a/six.test.jsx", "a/three.spec.mts", "a/two_test.tsx", "b/eight.test.cts", "b/seven.test.mjs"]);
    expect(lines(sh(dir, testInventory))).toEqual([...ran, "a/zero.test.ts"].sort());
  });

  test("lists this repo's committed test files", () => {
    const listed = lines(sh(root, testInventory));
    expect(listed).toContain("tests/cli.test.ts");
    for (const f of listed) expect(f).toMatch(/[._](test|spec)\.[cm]?[jt]sx?$/i);
  });

  test("holds no test file that another test file imports, since bun then reports its cases under the importer and tree.json misses it", () => {
    const imports = lines(sh(root, testInventory)).flatMap((f) =>
      [...readFileSync(join(root, f), "utf8").matchAll(/(?:\bfrom|\bimport\s*\(?)\s*["']([^"']+)["']/g)]
        .map((m) => m[1]!)
        .filter((s) => s.startsWith(".") && /[._](test|spec)\.[cm]?[jt]sx?$/i.test(s))
        .map((s) => f + " imports " + s),
    );
    expect(imports).toEqual([]);
  });
});

describe("treeRecord", () => {
  test("records a pull_request run's merge commit and head, its test files, its passed checks and its passing case count", () => {
    expect(treeRecord(env(), { junit: JUNIT, checks: "bun run typecheck\nbun run errors:check\n\nbun run typecheck\n", tree: TREE })).toEqual({
      run_id: 41,
      run_attempt: 2,
      event: "pull_request",
      sha: SHA_A,
      head_sha: SHA_B,
      tree: TREE,
      os: "Linux",
      files: ["quick/x/s.test.ts", "tests/a.test.ts", "tests/b.test.ts", CHECK + "bun run typecheck", CHECK + "bun run errors:check"],
      skipped_files: ["quick/x/s.test.ts"],
      tests: 2,
    });
  });

  test("lists a file as skipped only when every case in it skipped, nested describes included", () => {
    const nested = JUNIT.replace('<testcase name="three" />', '<testcase name="three"><skipped /></testcase>');
    expect(treeRecord(env(), { junit: nested, checks: "", tree: TREE }).skipped_files).toEqual(["quick/x/s.test.ts", "tests/a.test.ts"]);
    const none = JUNIT.replace('<testcase name="only skipped"><skipped /></testcase>', '<testcase name="only skipped" />');
    expect(treeRecord(env(), { junit: none, checks: "", tree: TREE }).skipped_files).toEqual([]);
  });

  test("takes the head from GITHUB_SHA on a dispatch", () => {
    const rec = treeRecord(env({ GITHUB_EVENT_NAME: "workflow_dispatch", PR_HEAD_SHA: "" }), { junit: JUNIT, checks: "", tree: TREE });
    expect([rec.sha, rec.head_sha, rec.event]).toEqual([SHA_A, SHA_A, "workflow_dispatch"]);
  });

  test("refuses a failing case, an empty report and malformed run facts", () => {
    const failing = JUNIT.replace('<testcase name="one" />', '<testcase name="one"><failure message="x" /></testcase>');
    expect(() => treeRecord(env(), { junit: failing, checks: "", tree: TREE })).toThrow("1 failing case(s), the first tests/b.test.ts > one");
    expect(() => treeRecord(env(), { junit: '<testsuites name="bun test" tests="0"></testsuites>', checks: "", tree: TREE })).toThrow("lists no test file");
    expect(() => treeRecord(env({ PR_HEAD_SHA: undefined }), { junit: JUNIT, checks: "", tree: TREE })).toThrow("needs PR_HEAD_SHA");
    expect(() => treeRecord(env({ GITHUB_RUN_ATTEMPT: "0" }), { junit: JUNIT, checks: "", tree: TREE })).toThrow("GITHUB_RUN_ATTEMPT is not a positive integer");
    expect(() => treeRecord(env({ RUNNER_OS: "" }), { junit: JUNIT, checks: "", tree: TREE })).toThrow("RUNNER_OS");
    expect(() => treeRecord(env(), { junit: JUNIT, checks: "", tree: "HEAD" })).toThrow("is not a tree id");
  });
});

describe("mergeShards", () => {
  const report = (...suites: string[]) => ['<?xml version="1.0" encoding="UTF-8"?>', '<testsuites name="bun test" tests="9">', ...suites, "</testsuites>"].join("\n");
  const suite = (file: string, time: string, inner = '<testcase name="t" />') => '  <testsuite name="' + file + '" file="' + file + '" time="' + time + '"><testsuite name="group" file="' + file + '" time="0.1">' + inner + "</testsuite></testsuite>";
  const one = report(suite("tests/a.test.ts", "1.5"), suite("tests/b.test.ts", "0.25", '<testcase name="s"><skipped /></testcase>'));
  const two = report(suite("quick/c.test.ts", "12.0004"));
  const inventory = ["quick/c.test.ts", "tests/a.test.ts", "tests/b.test.ts"];

  test("joins the shards' reports into one the record reads, with every file's time in bun's timings format", () => {
    const m = mergeShards([one, two], inventory);
    expect([m.files, m.tests]).toEqual([3, 3]);
    expect(m.timings).toEqual({ version: 1, files: { "quick/c.test.ts": 12000, "tests/a.test.ts": 1500, "tests/b.test.ts": 250 } });
    expect(treeRecord(env(), { junit: m.junit, checks: "", tree: TREE }).files).toEqual(inventory);
  });

  test("refuses a file in two shards, a listed file no shard ran, a file with no case, an unlisted file and an empty or broken report", () => {
    expect(() => mergeShards([one, two, report(suite("tests/a.test.ts", "1"))], inventory)).toThrow("tests/a.test.ts ran in shard 1 and shard 3");
    expect(() => mergeShards([one], inventory)).toThrow("1 test file(s) ran in no shard or registered no test case, the first quick/c.test.ts");
    expect(() => mergeShards([one, report('  <testsuite name="quick/c.test.ts" file="quick/c.test.ts" time="0" />')], inventory)).toThrow("the first quick/c.test.ts");
    expect(() => mergeShards([one, two, report(suite("tests/x.test.ts", "1"))], inventory)).toThrow("1 reported test file(s) are not in the bun test lane's inventory, the first tests/x.test.ts");
    expect(() => mergeShards([], inventory)).toThrow("no shard report to merge");
    expect(() => mergeShards([one, "not xml"], inventory)).toThrow("shard 2's report is not a JUnit testsuites document");
  });
});

describe("ci-tree.ts merge", () => {
  const merge = (cwd: string, args: string[]) => spawnSync(process.execPath, ["--no-env-file", "--config=/dev/null", SCRIPT, "merge", ...args], { cwd, encoding: "utf8" });
  const body = 'import { test } from "bun:test";\ntest("t", () => {});\n';
  const files = { ".gstack/pregate.json": JSON.stringify({ ship_lanes_from: { "bun test": { inventory: testInventory } } }), "a/one.test.ts": body, "a/two.test.ts": body, "b/three.test.ts": body };

  test("runs real bun test shards and joins them only when every inventory file ran once, and refuses a missing shard report", () => {
    const dir = tempRepo(files);
    for (const i of [1, 2]) {
      mkdirSync(join(dir, "junit", "junit-" + i), { recursive: true });
      const r = spawnSync(process.execPath, ["--no-env-file", "--config=/dev/null", "test", "--shard=" + i + "/2", "--reporter=junit", "--reporter-outfile=" + join(dir, "junit", "junit-" + i, "junit.xml")], { cwd: dir, encoding: "utf8" });
      expect(r.status).toBe(0);
    }
    const args = (n: string) => ["--shards", n, "--dir", "junit", "--out", join(dir, "out", "junit.xml"), "--timings-out", join(dir, "out", "timings.json")];
    const ok = merge(dir, args("2"));
    expect([ok.status, ok.stderr, ok.stdout.trim()]).toEqual([0, "", "SHARDS: 2 reports, 3 test files, each in exactly one shard, 3 cases"]);
    expect(Object.keys(JSON.parse(readFileSync(join(dir, "out", "timings.json"), "utf8")).files)).toEqual(["a/one.test.ts", "a/two.test.ts", "b/three.test.ts"]);
    renameSync(join(dir, "junit", "junit-2"), join(dir, "junit", "junit-2-spare-second"));
    expect(merge(dir, args("2")).stdout).toBe(ok.stdout);
    cpSync(join(dir, "junit", "junit-2-spare-second"), join(dir, "junit", "junit-2"), { recursive: true });
    writeFileSync(join(dir, "junit", "junit-2-spare-second", "junit.xml"), "not read when the shard's own report is there");
    expect(merge(dir, args("2")).stdout).toBe(ok.stdout);
    const missing = merge(dir, args("3"));
    expect([missing.status, missing.stderr.trim()]).toEqual([1, "ci-tree: shard 3 uploaded no report (junit/junit-3/junit.xml)"]);
  });
});

describe("ci-tree.ts verify-checkout", () => {
  const verify = (cwd: string, sha: string) => spawnSync(process.execPath, ["--no-env-file", "--config=/dev/null", SCRIPT, "verify-checkout"], { cwd, encoding: "utf8", env: { ...process.env, GITHUB_SHA: sha } });

  test("passes a shard checkout at GITHUB_SHA with nothing changed, and fails another commit, an edited tracked file or a new untracked file", () => {
    const dir = tempRepo({ "src/a.ts": "export const a = 1;\n" });
    const head = sh(dir, "git rev-parse HEAD").trim();
    const ok = verify(dir, head);
    expect([ok.status, ok.stdout.trim()]).toEqual([0, "CHECKOUT: HEAD is GITHUB_SHA and the tree is unchanged"]);
    expect([verify(dir, SHA_A).status, verify(dir, SHA_A).stderr.trim()]).toEqual([1, "ci-tree: HEAD is not GITHUB_SHA, the commit this run tested"]);
    writeFileSync(join(dir, "src", "b.ts"), "export const b = 2;\n");
    expect([verify(dir, head).status, verify(dir, head).stderr.trim()]).toEqual([1, "ci-tree: the checkout changed after checkout, so the checks did not read HEAD's tree"]);
    rmSync(join(dir, "src", "b.ts"));
    writeFileSync(join(dir, "src", "a.ts"), "export const a = 3;\n");
    expect(verify(dir, head).status).toBe(1);
  });
});

describe("ci-tree.ts record", () => {
  const record = (cwd: string, args: string[], over: Record<string, string>) =>
    spawnSync(process.execPath, ["--no-env-file", "--config=/dev/null", SCRIPT, "record", ...args], { cwd, encoding: "utf8", env: { ...process.env, ...env({ GITHUB_EVENT_NAME: "workflow_dispatch", PR_HEAD_SHA: "" }), ...over } });

  test("writes tree.json for HEAD's tree, making the out directory, and refuses another commit or a missing flag", () => {
    const dir = tempRepo({ "junit.xml": JUNIT, "checks.txt": "bun run typecheck\n" });
    const head = sh(dir, "git rev-parse HEAD").trim();
    const out = join(dir, "out", "tested-tree", "tree.json");
    const ok = record(dir, ["--junit", "junit.xml", "--checks", "checks.txt", "--out", out], { GITHUB_SHA: head });
    expect([ok.status, ok.stderr]).toEqual([0, ""]);
    expect(ok.stdout).toStartWith("TESTED_TREE: run 41/2 workflow_dispatch head " + head.slice(0, 12));
    const rec = JSON.parse(readFileSync(out, "utf8"));
    expect([rec.sha, rec.head_sha, rec.tree, rec.files.at(-1), rec.tests]).toEqual([head, head, sh(dir, "git rev-parse HEAD^{tree}").trim(), CHECK + "bun run typecheck", 2]);
    const other = record(dir, ["--junit", "junit.xml", "--checks", "checks.txt", "--out", join(dir, "other.json")], { GITHUB_SHA: SHA_A });
    expect([other.status, other.stderr.trim()]).toEqual([1, "ci-tree: HEAD is not GITHUB_SHA, the commit this run tested"]);
    const missing = record(dir, ["--checks", "checks.txt", "--out", join(dir, "missing.json")], { GITHUB_SHA: head });
    expect([missing.status, missing.stderr.trim()]).toEqual([1, "ci-tree: --junit <value> is required"]);
    expect([existsSync(join(dir, "other.json")), existsSync(join(dir, "missing.json"))]).toEqual([false, false]);
  });

  test("refuses a checkout that changed after checkout, so tree.json never names a tree the checks did not read", () => {
    const dir = tempRepo({ "junit.xml": JUNIT, "checks.txt": "bun run typecheck\n" });
    const head = sh(dir, "git rev-parse HEAD").trim();
    writeFileSync(join(dir, "stray.md"), "written by a step\n");
    const out = join(tmpdir(), "ci-tree-dirty-" + process.pid + ".json");
    const dirty = record(dir, ["--junit", "junit.xml", "--checks", "checks.txt", "--out", out], { GITHUB_SHA: head });
    expect([dirty.status, dirty.stderr.trim(), existsSync(out)]).toEqual([1, "ci-tree: the checkout changed after checkout, so the checks did not read HEAD's tree", false]);
  });

  test("refuses when git status fails, as on a corrupt index over a modified file, and writes nothing, while the clean tree before it records", () => {
    const dir = tempRepo({ "junit.xml": JUNIT, "checks.txt": "bun run typecheck\n", "tracked.md": "one\n" });
    const head = sh(dir, "git rev-parse HEAD").trim();
    const outDir = mkdtempSync(join(tmpdir(), "ci-tree-out-"));
    scratch.push(outDir);
    const args = (name: string) => ["--junit", "junit.xml", "--checks", "checks.txt", "--out", join(outDir, name)];
    const clean = record(dir, args("clean.json"), { GITHUB_SHA: head });
    expect([clean.status, clean.stderr, existsSync(join(outDir, "clean.json"))]).toEqual([0, "", true]);
    writeFileSync(join(dir, "tracked.md"), "two\n");
    writeFileSync(join(dir, ".git", "index"), "not an index\n");
    const corrupt = record(dir, args("corrupt.json"), { GITHUB_SHA: head });
    expect([corrupt.status, existsSync(join(outDir, "corrupt.json"))]).toEqual([1, false]);
    expect(corrupt.stderr).toStartWith("ci-tree: git status --porcelain --untracked-files=all exited 128: ");
  });
});

describe("ci.yml's errors:check step", () => {
  const step = workflow.jobs.checks!.steps.find((s) => (s.run ?? "").trim().startsWith("bun run errors:check ")) as Step & { shell?: string };
  const run = (stdout: string, status = 0) => {
    const dir = mkdtempSync(join(tmpdir(), "ci-errors-step-"));
    scratch.push(dir);
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "bun"), '#!/bin/bash\n[ "$*" = "run errors:check" ] || { echo "unexpected bun $*" >&2; exit 9; }\nprintf "%s\\n" "$STUB_OUT"\nexit "$STUB_STATUS"\n', { mode: 0o755 });
    const env = { PATH: join(dir, "bin") + ":" + process.env.PATH, RUNNER_TEMP: dir, STUB_OUT: stdout, STUB_STATUS: String(status) };
    const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run!], { cwd: dir, encoding: "utf8", env });
    const passed = join(dir, "checks-passed.txt");
    return [r.status, existsSync(passed) ? lines(readFileSync(passed, "utf8")) : []];
  };

  test("writes the carry entry only when the doc is fresh, and keeps a failure", () => {
    expect(step.shell).toBe("bash");
    expect(run("errors: ok, 3 codes, docs/errors.md is fresh")).toEqual([0, ["bun run errors:check"]]);
    expect(run("errors: 1 warning(s), docs/errors.md is stale")).toEqual([0, []]);
    expect(run("errors: 1 problem(s), docs/errors.md is stale", 1)).toEqual([1, []]);
  });
});

test("one line in ci.yml's checks job sets strict mode, and it is off", () => {
  const job = workflow.jobs.checks as unknown as { env: Record<string, string> };
  expect(job.env).toEqual({ CHECK_STRICT: "false" });
});

describe("ci.yml's wiki:check step", () => {
  const wiki = workflow.jobs.checks!.steps.find((s) => (s.run ?? "").trim().startsWith("bun run wiki:check ")) as Step & { shell?: string };
  const run = (stdout: string, o: { status?: number; baseIsDefault?: string } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "ci-wiki-step-"));
    scratch.push(dir);
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "bun"), '#!/bin/bash\n[ "$*" = "run wiki:check --base base-sha" ] || { echo "unexpected bun $*" >&2; exit 9; }\nprintf "%s\\n" "$STUB_OUT"\nexit "$STUB_STATUS"\n', { mode: 0o755 });
    const env = { PATH: join(dir, "bin") + ":" + process.env.PATH, RUNNER_TEMP: dir, BASE: "base-sha", BASE_IS_DEFAULT: o.baseIsDefault ?? "true", GITHUB_BASE_REF: "stack-parent", STUB_OUT: stdout, STUB_STATUS: String(o.status ?? 0) };
    const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", wiki.run!], { cwd: dir, encoding: "utf8", env });
    const passed = join(dir, "checks-passed.txt");
    return { status: r.status, entries: existsSync(passed) ? lines(readFileSync(passed, "utf8")) : [], stdout: r.stdout };
  };
  const CHECKED = "wiki: ok, 3 posts; immutability checked against base-sha (merge base 0123456789ab)";

  test("runs under bash with pipefail, as GitHub runs a step that sets shell: bash", () => {
    expect(wiki.shell).toBe("bash");
  });

  test("writes the carry entry when wiki:check checked immutability against the default branch, and prints wiki:check's output", () => {
    const r = run(CHECKED);
    expect([r.status, r.entries]).toEqual([0, ["bun run wiki:check"]]);
    expect(r.stdout).toContain(CHECKED);
  });

  test("writes no entry when wiki:check passed without checking immutability", () => {
    for (const note of ["immutability not checked (--base none)", "immutability not checked: the push created the branch, so there is no previous commit", "immutability not checked: no origin/HEAD, origin/main or origin/master in this clone"]) {
      expect([note, run("wiki: ok, 3 posts; " + note).status, run("wiki: ok, 3 posts; " + note).entries]).toEqual([note, 0, []]);
    }
  });

  test("passes with no entry when wiki:check only warned", () => {
    const warned = "wiki: 2 warning(s), 3 posts; immutability checked against base-sha (merge base 0123456789ab)";
    const r = run(warned);
    expect([r.status, r.entries]).toEqual([0, []]);
    expect(r.stdout).toContain(warned);
  });

  test("keeps the stacked-PR rule and fails the step, writing nothing, when wiki:check fails", () => {
    expect(run(CHECKED, { baseIsDefault: "false" })).toMatchObject({ status: 0, entries: [] });
    expect(run("wiki: 1 problem(s), 3 posts; immutability checked against base-sha (merge base 0123456789ab)", { status: 1 })).toMatchObject({ status: 1, entries: [] });
  });
});

describe("ci.yml and .gstack/pregate.json agree on CI carry", () => {
  const [name, profile] = Object.entries(policy.run_profiles).find(([, p]) => p.workflow === "ci.yml")!;
  const job = profile.jobs[0]!;
  const steps = workflow.jobs[job]!.steps;
  const runs = steps.map((s) => (s.run ?? "").trim());
  const record = runs.findIndex((r) => r.startsWith("bun scripts/ci-tree.ts record "));
  const upload = steps.findIndex((s) => s.uses?.startsWith("actions/upload-artifact@") && s.with?.name === profile.artifact);
  const shardJob = workflow.jobs.tests!;
  const shardSteps = shardJob.steps;
  const shardRuns = shardSteps.map((s) => (s.run ?? "").trim());
  const PLAN = workflow.jobs.plan as CiJob & { outputs: Record<string, string> };
  /** What the plan job hands the shards when everything runs, the first of its two answers. */
  const planned = (name: string) => JSON.parse(/ == 'everything' && (?:'([^']*)'|(\d+)) \|\| /.exec(PLAN.outputs[name]!)!.slice(1).find(Boolean)!) as unknown;
  const shards = planned("shards") as number[];
  const merge = runs.findIndex((r) => r.startsWith("bun scripts/ci-tree.ts merge "));
  const download = steps.findIndex((s) => s.uses?.startsWith("actions/download-artifact@"));
  const timingsUpload = steps.findIndex((s) => s.uses?.startsWith("actions/upload-artifact@") && s.with?.name === "test-timings");

  test("the profile names ci.yml's checks job, its artifact, its OS and events it runs on; the tests job only feeds it", () => {
    expect(profile.jobs).toEqual(["checks"]);
    expect(Object.keys(workflow.jobs)).toEqual(["plan", "tests", "spare", "checks"]);
    expect(profile.os).toBe("Linux");
    for (const e of profile.events) expect(Object.keys(workflow.on)).toContain(e);
    expect(steps[upload]!.with).toMatchObject({ name: profile.artifact, path: "${{ runner.temp }}/tested-tree/tree.json", "if-no-files-found": "error" });
    expect(runs[record]).toContain('--out "$RUNNER_TEMP/tested-tree/tree.json"');
    expect(upload).toBe(record + 1);
    expect(upload).toBe(steps.length - 1);
  });

  const COPIES = [1, 2, 3];
  const VERIFY = "for i in " + COPIES.join(" ") + '; do (cd "$RUNNER_TEMP/copies/$i" && bun scripts/ci-tree.ts verify-checkout) || exit 1; done';
  const copies = shardRuns.findIndex((r) => r.startsWith("for i in " + COPIES.join(" ") + "; do\n  mkdir -p "));

  test("no step can fail without failing its job, and only a docs-only pull request and the plan's answer skip any, skipping the tests and the record together", () => {
    const SCOPE_IF = "github.event_name == 'pull_request' && github.base_ref == github.event.repository.default_branch";
    const GATE = "steps.scope.outputs.docs_only != 'true'";
    const mode = (is: string) => GATE + " && steps.plan.outputs.mode " + is;
    const proved = steps.findIndex((s) => s.id === "proved"), planned = steps.findIndex((s) => s.id === "plan");
    const byPlan = new Map<number, string>([
      [download, mode("!= 'repeat'")],
      ...[merge, timingsUpload, record, upload].map((i) => [i, mode("== 'everything'")] as [number, string]),
      [runs.findIndex((r) => r.startsWith("bun scripts/ci-tree.ts merge --scope text ")), mode("== 'text'")],
      [proved, mode("!= 'repeat'") + " && github.event_name == 'pull_request'"],
      [proved + 1, "steps.proved.outputs.tree"],
    ]);
    for (const i of byPlan.keys()) expect([i, i > planned && planned > 0]).toEqual([i, true]);
    const jobsGated: [string, Step[], number[]][] = [
      ["checks", steps, [runs.findIndex((r) => r.startsWith("bun run typecheck\n"))]],
      ["tests", shardSteps, [copies, shardRuns.findIndex((r) => r.startsWith("bun scripts/ci-tree.ts test --${{ needs.plan.outputs.scope }} --tracked ")), shardRuns.indexOf(VERIFY), shardSteps.findIndex((s) => s.uses?.startsWith("actions/upload-artifact@"))]],
    ];
    for (const [job, list, gated] of jobsGated) {
      const scope = list.findIndex((s) => s.id === "scope");
      expect([job, scope >= 0]).toEqual([job, true]);
      for (const i of gated) expect([job, i, i > scope]).toEqual([job, i, true]);
      for (const [i, s] of list.entries()) {
        const when = i === scope ? SCOPE_IF : gated.includes(i) ? GATE : job === "checks" ? byPlan.get(i) : undefined;
        expect([job, s.name ?? s.uses, s.if, s["continue-on-error"]]).toEqual([job, s.name ?? s.uses, when, undefined]);
      }
    }
    expect(shardSteps.find((s) => s.id === "scope")).toEqual(steps.find((s) => s.id === "scope")!);
  });

  test("a spare machine is set up as a shard's is, runs the same command on the late shard, checks its checkout and hands over one report, and nothing in it can fail unseen", () => {
    const { steps: spare, strategy } = workflow.jobs.spare! as CiJob & { strategy: { matrix: { take: string[] } } };
    const tests = shardRuns.findIndex((r) => r.startsWith("bun scripts/ci-tree.ts test "));
    expect([workflow.jobs.spare!.needs, workflow.jobs.spare!.if]).toEqual(["plan", "needs.plan.outputs.mode == 'everything'"]);
    const LATE = "${{ steps.late.outputs.shard }}", SHARD = "${{ matrix.shard }}";
    expect(strategy.matrix.take).toEqual(["first", "second"]);
    expect(spare.slice(0, tests)).toEqual(shardSteps.slice(0, tests));
    const [take, run, verify, hand] = spare.slice(tests);
    expect(spare.length).toBe(tests + 4);
    expect(take).toMatchObject({ id: "late", if: "steps.scope.outputs.docs_only != 'true'", with: { script: "await require('./scripts/wait-for-shards.cjs').takeLateShard({ github, context, core, shards: " + shards.length + ", take: '${{ matrix.take }}' })\n" } });
    expect([run!.if, run!.run]).toEqual(["steps.late.outputs.shard", shardSteps[tests]!.run!.replace(SHARD, LATE)]);
    expect(verify).toEqual(shardSteps[tests + 1]!);
    expect([hand!.if, hand!.uses]).toEqual(["steps.late.outputs.shard", shardSteps[tests + 2]!.uses]);
    expect(hand!.with).toEqual({ ...shardSteps[tests + 2]!.with, name: "junit-" + LATE + "-spare-${{ matrix.take }}" });
    for (const s of spare) expect([s.name, s["continue-on-error"]]).toEqual([s.name, undefined]);
  });

  test("the checks job waits for every shard, runs when one fails, and fails unless all passed", () => {
    // No needs, so it starts beside the shards; no if, so nothing but GitHub's own cancel keeps it from running.
    expect([workflow.jobs.checks!.needs, workflow.jobs.checks!.if]).toEqual([undefined, undefined]);
    const passed = steps.findIndex((s) => s.name?.startsWith("Every test shard passed"));
    expect(steps[passed]!.uses).toMatch(/^actions\/github-script@[0-9a-f]{40}$/);
    expect(steps[passed]!.with).toEqual({ script: "const wait = require('./scripts/wait-for-shards.cjs')\nconst plan = await wait.waitForPlan({ github, context, core })\nif (plan) await wait({ github, context, core, shards: plan.shards })\n" });
    expect([passed < download, passed < record]).toEqual([true, true]);
    expect(shardJob.strategy?.["fail-fast"]).toBe(false);
  });

  test("each shard runs its slice of bun test, balanced by the committed timings, and the checks job joins every shard's JUnit report before the record reads it", () => {
    const tests = shardRuns.findIndex((r) => r.startsWith("bun scripts/ci-tree.ts test --${{ needs.plan.outputs.scope }} --tracked "));
    expect(shards).toEqual(Array.from({ length: shards.length }, (_, i) => i + 1));
    expect(shards.length).toBeGreaterThan(1);
    expect([planned("count"), /'([a-z]+)'/.exec(PLAN.outputs.scope!.split("&&")[1]!)![1], shardJob.strategy!.matrix!.shard as unknown]).toEqual([shards.length, "core", "${{ fromJSON(needs.plan.outputs.shards) }}"]);
    expect([shardJob.needs, shardJob.if]).toEqual(["plan", "needs.plan.outputs.mode != 'repeat'"]);
    expect(shardJob.name).toBe("tests (${{ matrix.shard }}/${{ needs.plan.outputs.count }})");
    expect(shardRuns[tests]).toBe("bun scripts/ci-tree.ts test --${{ needs.plan.outputs.scope }} --tracked --jobs=" + COPIES.length + " --shard=${{ matrix.shard }}/${{ needs.plan.outputs.count }}" + ' --timings=.github/test-timings.json --copies="$RUNNER_TEMP/copies" --reporter-outfile="$RUNNER_TEMP/junit.xml"');
    const shardUpload = shardSteps.findIndex((s) => s.uses?.startsWith("actions/upload-artifact@"));
    expect(shardSteps[shardUpload]!.with).toMatchObject({ name: "junit-${{ matrix.shard }}", path: "${{ runner.temp }}/junit.xml", "if-no-files-found": "error" });
    const verify = shardRuns.indexOf(VERIFY);
    expect([copies >= 0, copies < tests, tests < verify, verify < shardUpload]).toEqual([true, true, true, true]);
    expect(steps[download]!.with).toEqual({ pattern: "junit-*", path: "${{ runner.temp }}/junit" });
    expect(runs[merge]).toBe("bun scripts/ci-tree.ts merge --shards " + shards.length + ' --dir "$RUNNER_TEMP/junit" --out "$RUNNER_TEMP/junit.xml" --timings-out "$RUNNER_TEMP/test-timings/test-timings.json"');
    expect(steps[timingsUpload]!.with).toMatchObject({ name: "test-timings", path: "${{ runner.temp }}/test-timings/test-timings.json", "if-no-files-found": "error" });
    expect(runs[record]).toContain('--junit "$RUNNER_TEMP/junit.xml"');
    expect([download < merge, merge < record]).toEqual([true, true]);
  });

  test(".github/test-timings.json is bun's timings format and names only tracked test files (core or frozen)", () => {
    const t = JSON.parse(readFileSync(join(root, ".github", "test-timings.json"), "utf8")) as { version: number; files: Record<string, number> };
    const listed = new Set(allTrackedTests(root));
    expect(t.version).toBe(1);
    for (const [f, ms] of Object.entries(t.files)) expect([f, listed.has(f), Number.isSafeInteger(ms) && ms >= 0]).toEqual([f, true, true]);
  });

  test("pregate bun test inventory matches scripts/ci-tree.ts core selection, disjoint from frozen, and ci-frozen.yml covers every frozen lane and test prefix", () => {
    const inv = lines(sh(root, testInventory));
    const core = selectTests("core", root);
    const frozen = selectTests("frozen", root);
    const all = allTrackedTests(root);
    expect(inv).toEqual(core);
    expect(core.length).toBeGreaterThan(0);
    expect(frozen.length).toBeGreaterThan(0);
    expect([...core, ...frozen].sort()).toEqual(all);
    const coreSet = new Set(core);
    expect(frozen.filter((f) => coreSet.has(f))).toEqual([]);

    const frozenWf = Bun.YAML.parse(readFileSync(join(root, ".github", "workflows", "ci-frozen.yml"), "utf8")) as {
      on: { pull_request: { paths: string[] }; push: { branches: string[]; paths: string[] }; schedule: { cron: string }[]; workflow_dispatch?: unknown };
      jobs: Record<string, CiJob>;
    };
    expect(frozenWf.on.schedule.length).toBeGreaterThan(0);
    expect("workflow_dispatch" in frozenWf.on).toBe(true);
    expect(frozenWf.on.push.paths).toEqual(frozenWf.on.pull_request.paths);
    const paths = new Set(frozenWf.on.pull_request.paths);
    for (const lane of readFrozenLanes(root)) expect([lane, paths.has("lanes/" + lane + "/**")]).toEqual([lane, true]);
    for (const prefix of frozenTestPrefixes(root)) expect([prefix, paths.has(prefix + "**")]).toEqual([prefix, true]);
    for (const srcFile of ["src/trial/review/er-run.ts", "src/trial/review/product-value.ts", "src/trial/review/rm-run.ts"]) {
      expect([srcFile, paths.has(srcFile)]).toEqual([srcFile, true]);
    }
    expect(paths.has("scripts/frozen-lanes.txt")).toBe(true);
    expect(paths.has("scripts/ci-tree.ts")).toBe(true);
    expect(paths.has(".github/workflows/ci-frozen.yml")).toBe(true);

    const frozenTestStep = frozenWf.jobs.tests!.steps.find((s) => (s.run ?? "").trim().startsWith("bun scripts/ci-tree.ts test --frozen --tracked "))!;
    const frozenShards = frozenWf.jobs.tests!.strategy!.matrix!.shard!;
    expect(frozenTestStep.run!.trim()).toBe("bun scripts/ci-tree.ts test --frozen --tracked --shard=${{ matrix.shard }}/" + frozenShards.length + ' --timings=.github/test-timings.json --reporter=junit --reporter-outfile="$RUNNER_TEMP/junit.xml"');
    const frozenMerge = frozenWf.jobs["frozen-checks"]!.steps.find((s) => (s.run ?? "").trim().startsWith("bun scripts/ci-tree.ts merge "))!;
    expect(frozenMerge.run!.trim()).toContain("--shards " + frozenShards.length + " --scope frozen");

    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { private?: unknown; scripts?: Record<string, string> };
    expect(pkg.private).toBeUndefined();
    expect(pkg.scripts?.["test:core"]).toBe("bun scripts/ci-tree.ts test --core");
  });

  test("a test that takes over 5 seconds passes, one that hangs fails at the default limit, and a test's or file's own limit wins", () => {
    const own = 'import { setDefaultTimeout, test } from "bun:test";\n';
    const dir = tempRepo({
      "scripts/frozen-lanes.txt": "",
      "tests/default.test.ts": own + 'test.concurrent("slow", () => Bun.sleep(5_500));\ntest.concurrent("hangs", () => new Promise(() => {}));\ntest.concurrent("own limit", () => new Promise(() => {}), 200);\n',
      "tests/file.test.ts": own + 'setDefaultTimeout(300);\ntest("file limit", () => new Promise(() => {}));\n',
    });
    const r = spawnSync(process.execPath, ["--no-env-file", "--config=/dev/null", SCRIPT, "test", "--core"], { cwd: dir, encoding: "utf8" });
    const out = r.stdout + r.stderr;
    expect(r.status).toBe(1);
    expect(out).toContain("(pass) slow");
    for (const name of ["hangs", "own limit", "file limit"]) expect(out).toContain("(fail) " + name);
    for (const ms of [TEST_TIMEOUT_MS, 200, 300]) expect(out).toContain("timed out after " + ms + "ms");
    expect(TEST_TIMEOUT_MS).toBeLessThanOrEqual(60_000);
  }, 90_000);

  test("ci-tree.ts list and merge --scope frozen work end-to-end on a scratch repo", () => {
    const body = 'import { test } from "bun:test";\ntest("t", () => {});\n';
    const dir = tempRepo({
      "scripts/frozen-lanes.txt": "ask-replay\n",
      "tests/café.test.ts": body,
      "tests/core.test.ts": body,
      "tests/ask-replay/frozen.test.ts": body,
      "quick/laneb/l1.test.ts": body,
    });
    const runCiTree = (args: string[]) => spawnSync(process.execPath, ["--no-env-file", "--config=/dev/null", SCRIPT, ...args], { cwd: dir, encoding: "utf8" });
    expect(lines(runCiTree(["list", "--core"]).stdout)).toEqual(["tests/café.test.ts", "tests/core.test.ts"]);
    expect(lines(runCiTree(["list", "--frozen"]).stdout)).toEqual(["quick/laneb/l1.test.ts", "tests/ask-replay/frozen.test.ts"]);
    expect(lines(runCiTree(["list", "--all"]).stdout)).toEqual(["quick/laneb/l1.test.ts", "tests/ask-replay/frozen.test.ts", "tests/café.test.ts", "tests/core.test.ts"]);
    expect(runCiTree(["test", "--core", "--tracked"]).status).toBe(0);
    // End-to-end non-ASCII inventory + shard execution + merge using pregate's exact inventory command.
    expect(lines(sh(dir, testInventory))).toEqual(["tests/café.test.ts", "tests/core.test.ts"]);
    mkdirSync(join(dir, "core-junit", "junit-1"), { recursive: true });
    const coreRun = runCiTree(["test", "--core", "--tracked", "--shard=1/1", "--reporter=junit", "--reporter-outfile=" + join(dir, "core-junit", "junit-1", "junit.xml")]);
    expect(coreRun.status).toBe(0);
    const coreMerged = runCiTree(["merge", "--shards", "1", "--scope", "core", "--dir", "core-junit", "--out", join(dir, "out", "core-junit.xml"), "--timings-out", join(dir, "out", "core-timings.json")]);
    expect([coreMerged.status, coreMerged.stderr, coreMerged.stdout.trim()]).toEqual([0, "", "SHARDS: 1 reports, 2 test files, each in exactly one shard, 2 cases"]);

    const frozenFiles = lines(runCiTree(["list", "--frozen"]).stdout);
    for (const i of [1, 2]) {
      mkdirSync(join(dir, "junit", "junit-" + i), { recursive: true });
      const r = spawnSync(process.execPath, ["--no-env-file", "--config=/dev/null", "test", "--shard=" + i + "/2", "--reporter=junit", "--reporter-outfile=" + join(dir, "junit", "junit-" + i, "junit.xml"), ...frozenFiles], { cwd: dir, encoding: "utf8" });
      expect(r.status).toBe(0);
    }
    const merged = runCiTree(["merge", "--shards", "2", "--scope", "frozen", "--dir", "junit", "--out", join(dir, "out", "junit.xml"), "--timings-out", join(dir, "out", "frozen-timings.json")]);
    expect([merged.status, merged.stderr, merged.stdout.trim()]).toEqual([0, "", "SHARDS: 2 reports, 2 test files, each in exactly one shard, 2 cases"]);
  });

  test("every mapped lane carries from this profile, and each check lane's inventory is the entry its step writes", () => {
    expect(Object.keys(policy.ship_lanes_from).sort()).toEqual(["bun run errors:check", "bun run typecheck", "bun run wiki:check", "bun test"]);
    for (const [command, lane] of Object.entries(policy.ship_lanes_from)) {
      expect([command, lane.profiles]).toEqual([command, [name]]);
      if (command === "bun test") continue;
      expect([command, lines(sh(root, lane.inventory))]).toEqual([command, [CHECK + command]]);
      const at = runs.findIndex((r) => r.startsWith(command + "\n") || r.startsWith(command + " "));
      expect([command, at >= 0 && at < record]).toEqual([command, true]);
      expect(runs[at]!.split("\n").at(-1)).toBe("echo '" + command + "' >> \"$RUNNER_TEMP/checks-passed.txt\"");
    }
    expect(runs[record]).toContain('--checks "$RUNNER_TEMP/checks-passed.txt"');
  });

  test("the bun test lane runs the files CI skipped entirely here, with the tests stage's runner", () => {
    const runner = (JSON.parse(readFileSync(join(root, ".gstack", "pregate.json"), "utf8")) as { runner: string }).runner;
    expect(policy.ship_lanes_from["bun test"]!.per_file).toBe(runner);
    expect(Object.entries(policy.ship_lanes_from).filter(([, lane]) => lane.per_file).map(([command]) => command)).toEqual(["bun test"]);
  });

  test("the wiki:check entry is written only when the run checked against the default branch", () => {
    const wiki = steps.find((s) => (s.run ?? "").trim().startsWith("bun run wiki:check "))! as Step & { env?: Record<string, string> };
    expect(wiki.env?.BASE_IS_DEFAULT).toBe("${{ github.event_name != 'pull_request' || github.base_ref == github.event.repository.default_branch }}");
    expect(wiki.run!.trim().split("\n").at(-2)).toStartWith('[ "$BASE_IS_DEFAULT" = true ] || {');
  });
});
