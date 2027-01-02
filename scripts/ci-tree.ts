#!/usr/bin/env bun
// CI carry (GST-1182): gstack's /ship and pregate reuse a green ci.yml run at the exact, clean tree instead of running the
// same lanes again (gstack docs/pregate.md#ci-carry). They accept a run only when its tested-tree artifact, tree.json,
// names the run, its head and its tree, and lists what it ran, and when that list covers each lane's inventory in
// .gstack/pregate.json's ship_lanes_from. ci.yml's checks job writes tree.json with this script:
//   bun scripts/ci-tree.ts record --junit <report> --checks <file> --out <tree.json>
// It lists every test file in bun test's JUnit report, then one "check:<command>" entry per line of --checks. Each check
// step in ci.yml appends its command to that file only after the command passed, and a check lane's inventory prints the
// same entry, so typecheck, errors:check and wiki:check carry only from a run that recorded passing them.
// ci.yml runs bun test in parallel shards. Before the record, the checks job joins their JUnit reports with
//   bun scripts/ci-tree.ts merge --shards <n> --dir <dir> --out <junit.xml> --timings-out <timings.json>
// which reads <dir>/junit-<i>/junit.xml for every shard and refuses unless each file the bun test lane's inventory
// (.gstack/pregate.json) lists ran in exactly one shard. A file scripts/ci-parts.json splits by test name runs as parts, and
// merge refuses unless each part ran in exactly one shard and each of its tests in exactly one part. Each shard runs `bun scripts/ci-tree.ts verify-checkout` after its
// tests and before it uploads its report, the same HEAD and clean-tree checks the record makes, because the record's own
// checkout is not the one the tests ran in. It also writes each file's time in bun's --timings format, and each
// part's, so a run's measured times can refresh .github/test-timings.json, which balances the shards.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { junitCases } from "../src/rig/tier.ts";
import { joinParts, type Parts, planShards, PARTS_FILE, readParts, runUnits, type Timings, topSuites, unitsOf } from "./ci-shards.ts";
import { readTextTests, TEXT_TESTS_FILE, watchTextFolders } from "./text-guard.ts";

export const CHECK = "check:";
const SHA = /^[0-9a-f]{40}$/;
const OSES = ["Linux", "macOS", "Windows"];
const TEST_FILE = /(?:^|\/)[^/]+[._](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/i;
/** The limit for a test that sets none, in place of bun's 5 seconds. On 2026-12-22 a slow runner took 7.1 s over a healthy test
 * that usually takes 0.4 s. 30 s is four times that, and a test that hangs still fails far inside the job's 45 minutes.
 * It is a flag because bun 1.4.4 ignores a timeout in bunfig.toml and keeps a preload's setDefaultTimeout for one file only. */
export const TEST_TIMEOUT_MS = 30_000;
const IGNORED_DIR = /(?:^|\/)(?:\.[^/]*|node_modules)\//;

/** Test directories owned by each frozen lane in scripts/frozen-lanes.txt. */
export const FROZEN_LANE_TEST_DIRS: Record<string, readonly string[]> = {
  "ask-replay": ["tests/ask-replay/"],
  "autoplan-audit": ["tests/autoplan-audit/"],
  "codex-hooks": ["tests/codex-hooks/"],
  "day-one": ["tests/day-one/"],
  "decision-routing": ["tests/decision-routing/"],
  "delivery-route": ["tests/delivery-route/"],
  "eng-review": ["tests/er/"],
  "office-hours-founder": ["tests/of/"],
  "office-hours-rewrite": ["tests/ohr/"],
  "product-value": ["tests/pv/"],
  "real-outcome": ["tests/real-outcome/", "tests/real/"],
  "review-models": ["tests/review-models/"],
  "review-noloss": ["tests/noloss/"],
  "review-replay": ["tests/replay/"],
  "test-first": ["tests/test-first/"],
};

/** Historical standalone quick-look test trees retired alongside frozen lanes. */
export const FROZEN_QUICK_PREFIXES: readonly string[] = [
  "quick/lanea-quick/",
  "quick/laneb/",
  "quick/replay/",
];

export type TestScope = "core" | "text" | "frozen" | "all";

/** Frozen lane names from scripts/frozen-lanes.txt (comments and blank lines stripped). */
export function readFrozenLanes(root = "."): string[] {
  const text = readFileSync(join(root, "scripts", "frozen-lanes.txt"), "utf8");
  const lanes = text
    .split("\n")
    .map((line) => line.replace(/#.*$/, "").trim())
    .filter(Boolean);
  for (const lane of lanes) {
    if (!Object.hasOwn(FROZEN_LANE_TEST_DIRS, lane)) {
      throw new Error("frozen lane " + lane + " in scripts/frozen-lanes.txt has no test directory mapping in scripts/ci-tree.ts");
    }
  }
  return lanes;
}

/** Sorted path prefixes whose test files belong to frozen historical lanes rather than PR-blocking core CI. */
export function frozenTestPrefixes(root = "."): string[] {
  const prefixes = new Set<string>(FROZEN_QUICK_PREFIXES);
  for (const lane of readFrozenLanes(root)) {
    for (const dir of FROZEN_LANE_TEST_DIRS[lane]!) prefixes.add(dir);
  }
  return [...prefixes].sort();
}

/** Every tracked test file at HEAD matching bun test's filename convention. */
export function allTrackedTests(root = "."): string[] {
  const r = spawnSync("git", ["-C", root, "ls-tree", "-r", "--name-only", "-z", "HEAD"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("git ls-tree exited " + r.status + ": " + (r.error?.message ?? r.stderr?.trim()));
  return r.stdout
    .split("\0")
    .filter((f) => f && TEST_FILE.test(f) && !IGNORED_DIR.test(f))
    .sort();
}

/** Tracked or untracked non-ignored test files currently on disk in the checkout (for local test:core runs). */
export function allWorkspaceTests(root = "."): string[] {
  const r = spawnSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("git ls-files exited " + r.status + ": " + (r.error?.message ?? r.stderr?.trim()));
  return [...new Set(r.stdout.split("\0").filter((f) => f && TEST_FILE.test(f) && !IGNORED_DIR.test(f) && existsSync(join(root, f))))].sort();
}

/** Partition tracked test files at HEAD into core+active ("core"), frozen historical ("frozen"), or all ("all"). "text" is the part of core that scripts/text-tests.txt lists. */
export function selectTests(scope: TestScope, root = ".", files?: readonly string[]): string[] {
  const all = files ? [...files] : allTrackedTests(root);
  if (scope === "all") return all;
  const prefixes = frozenTestPrefixes(root);
  const isFrozen = (f: string) => prefixes.some((p) => f.startsWith(p));
  const core = all.filter((f) => !isFrozen(f));
  if (scope === "text") {
    const { tests } = readTextTests(root), gone = tests.find((f) => !core.includes(f));
    if (gone) throw new Error(TEXT_TESTS_FILE + " lists " + gone + ", which is no core test");
    return core.filter((f) => tests.includes(f));
  }
  return scope === "frozen" ? all.filter(isFrozen) : core;
}

export interface TreeRecord {
  run_id: number;
  run_attempt: number;
  event: string;
  sha: string;
  head_sha: string;
  tree: string;
  os: string;
  files: string[];
  /** Test files whose every case skipped on the runner (Docker-only and other env-gated files). gstack's CI carry counts
   * them as not run, so /ship and pregate run them locally with the lane's per_file runner (gstack docs/pregate.md#skipped-files). */
  skipped_files: string[];
  tests: number;
}

/**
 * tree.json for ci.yml's tested-tree artifact. It throws on any missing or malformed input, or a failing case in the
 * report, so a broken record fails the job instead of uploading. A pull_request run tests GitHub's merge commit (sha), so
 * its head is PR_HEAD_SHA; gstack accepts it only when that merge commit has the head's tree.
 */
export function treeRecord(env: Record<string, string | undefined>, o: { junit: string; checks: string; tree: string }): TreeRecord {
  const int = (name: string) => {
    const v = Number(env[name]);
    if (!Number.isSafeInteger(v) || v < 1) throw new Error(name + " is not a positive integer");
    return v;
  };
  const event = env.GITHUB_EVENT_NAME ?? "";
  const sha = env.GITHUB_SHA ?? "";
  const head = event === "pull_request" ? (env.PR_HEAD_SHA ?? "") : sha;
  if (!/^[a-z_]+$/.test(event)) throw new Error("GITHUB_EVENT_NAME " + JSON.stringify(event) + " is not an event name");
  if (!SHA.test(sha) || !SHA.test(head)) throw new Error("GITHUB_SHA " + JSON.stringify(sha) + " or the head " + JSON.stringify(head) + " is not a commit sha (a pull_request run needs PR_HEAD_SHA)");
  if (!/^[0-9a-f]{40,64}$/.test(o.tree)) throw new Error(JSON.stringify(o.tree) + " is not a tree id");
  const os = env.RUNNER_OS ?? "";
  if (!OSES.includes(os)) throw new Error("RUNNER_OS " + JSON.stringify(os) + " is not one of " + OSES.join(", "));
  const cases = junitCases(o.junit);
  const failed = cases.filter((c) => c.status === "fail");
  if (failed.length) throw new Error("the JUnit report holds " + failed.length + " failing case(s), the first " + failed[0]!.key);
  const fileOf = (c: { key: string }) => c.key.split(" > ")[0]!;
  const tested = [...new Set(cases.map(fileOf))].sort();
  if (!tested.length) throw new Error("the JUnit report lists no test file");
  const ran = new Set(cases.filter((c) => c.status !== "skip").map(fileOf));
  const checks = [...new Set(o.checks.split("\n").map((l) => l.trim()).filter(Boolean))];
  return {
    run_id: int("GITHUB_RUN_ID"),
    run_attempt: int("GITHUB_RUN_ATTEMPT"),
    event,
    sha,
    head_sha: head,
    tree: o.tree,
    os,
    files: [...tested, ...checks.map((c) => CHECK + c)],
    skipped_files: tested.filter((f) => !ran.has(f)),
    tests: cases.filter((c) => c.status === "pass").length,
  };
}

export interface ShardMerge {
  junit: string;
  timings: { version: 1 } & Timings;
  files: number;
  tests: number;
}

/**
 * One JUnit report from the shards' reports, in shard order. It throws unless every inventory file ran in exactly one shard:
 * a file in two shards, a file the inventory lists that no shard reported (a file with no test case counts as not run), or a
 * reported file the inventory does not list. A file in parts must report each of its parts exactly once, and joinParts holds
 * each of its tests to one part.
 */
export function mergeShards(reports: readonly string[], inventory: readonly string[], parts: Parts = {}): ShardMerge {
  if (!reports.length) throw new Error("no shard report to merge");
  const shardOf = new Map<string, number>();
  const partial = new Map<string, { shard: number; xml: string }[]>();
  const timings: Record<string, number> = {}, partTimings: Record<string, number[]> = {};
  const bodies: string[] = [];
  for (const [i, xml] of reports.entries()) {
    const open = /<testsuites\b[^>]*>/.exec(xml);
    const close = xml.lastIndexOf("</testsuites>");
    if (!open || close < open.index) throw new Error("shard " + (i + 1) + "'s report is not a JUnit testsuites document");
    const body = xml.slice(open.index + open[0].length, close);
    for (const suite of topSuites(body)) {
      const { file } = suite, patterns = Object.hasOwn(parts, file) ? parts[file]! : [];
      if (suite.parts !== patterns.length + 1) throw new Error(file + " ran in " + suite.parts + " part(s), not the " + (patterns.length + 1) + " " + PARTS_FILE + " gives it");
      const key = file + (suite.parts > 1 ? " part " + suite.part : "");
      const seen = shardOf.get(key);
      if (seen !== undefined) throw new Error(key + " ran in shard " + seen + " and shard " + (i + 1));
      shardOf.set(key, i + 1);
      timings[file] = (timings[file] ?? 0) + suite.ms;
      if (suite.parts === 1) {
        bodies.push(suite.xml);
        continue;
      }
      const got = partial.get(file) ?? partial.set(file, []).get(file)!;
      got[suite.part - 1] = { shard: i + 1, xml: suite.xml };
      (partTimings[file] ??= [])[suite.part - 1] = suite.ms;
    }
  }
  for (const [file, got] of partial) {
    const patterns = parts[file]!;
    const missing = Array.from({ length: patterns.length + 1 }, (_, i) => i).find((i) => !got[i]);
    if (missing !== undefined) throw new Error(file + " part " + (missing + 1) + " of " + (patterns.length + 1) + " ran in no shard");
    bodies.push(joinParts(file, patterns, got.map((g) => g.xml)));
  }
  const listed = new Set(inventory);
  const ran = Object.keys(timings);
  const missing = inventory.filter((f) => !Object.hasOwn(timings, f));
  const extra = ran.filter((f) => !listed.has(f));
  if (missing.length) throw new Error(missing.length + " test file(s) ran in no shard or registered no test case, the first " + missing[0]);
  if (extra.length) throw new Error(extra.length + " reported test file(s) are not in the bun test lane's inventory, the first " + extra[0]);
  const junit = '<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test">\n' + bodies.join("\n") + "\n</testsuites>\n";
  return {
    junit,
    timings: { version: 1, files: Object.fromEntries(Object.entries(timings).sort(([a], [b]) => a.localeCompare(b))), ...(partial.size ? { parts: partTimings } : {}) },
    files: ran.length,
    tests: junitCases(junit).length,
  };
}

function need(args: string[], name: string): string {
  const i = args.indexOf(name);
  const v = i >= 0 ? args[i + 1] : undefined;
  if (!v || v.startsWith("--")) throw new Error(name + " <value> is required");
  return v;
}

function git(a: string[]) {
  const r = spawnSync("git", a, { encoding: "utf8" });
  if (r.status !== 0) throw new Error("git " + a.join(" ") + " exited " + r.status + ": " + (r.error?.message ?? r.stderr?.trim()));
  return r.stdout.trim();
}

function headIsTested() {
  if (git(["rev-parse", "HEAD"]) !== process.env.GITHUB_SHA) throw new Error("HEAD is not GITHUB_SHA, the commit this run tested");
}

function checkoutUnchanged() {
  if (git(["status", "--porcelain", "--untracked-files=all"])) throw new Error("the checkout changed after checkout, so the checks did not read HEAD's tree");
}

function record(args: string[]) {
  headIsTested();
  const rec = treeRecord(process.env, { junit: readFileSync(need(args, "--junit"), "utf8"), checks: readFileSync(need(args, "--checks"), "utf8"), tree: git(["rev-parse", "HEAD^{tree}"]) });
  checkoutUnchanged();
  const out = need(args, "--out");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(rec, null, 2) + "\n");
  console.log("TESTED_TREE: run " + rec.run_id + "/" + rec.run_attempt + " " + rec.event + " head " + rec.head_sha.slice(0, 12) + " tree " + rec.tree.slice(0, 12) + " files=" + rec.files.length + " skipped_files=" + rec.skipped_files.length + " tests=" + rec.tests + " os=" + rec.os);
}

function optional(args: string[], name: string): string | null {
  const i = args.indexOf(name);
  if (i < 0) return null;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) throw new Error(name + " <value> is required");
  return v;
}

function parseScopeFlag(args: string[]): { scope: TestScope; rest: string[] } {
  let scope: TestScope = "core";
  const rest: string[] = [];
  for (const arg of args) {
    if (arg === "--core") scope = "core";
    else if (arg === "--text") scope = "text";
    else if (arg === "--frozen") scope = "frozen";
    else if (arg === "--all") scope = "all";
    else rest.push(arg);
  }
  return { scope, rest };
}

function merge(args: string[]) {
  const shards = Number(need(args, "--shards"));
  if (!Number.isSafeInteger(shards) || shards < 1) throw new Error("--shards must be a positive integer");
  const dir = need(args, "--dir");
  const scopeRaw = optional(args, "--scope");
  const reports = Array.from({ length: shards }, (_, i) => {
    const own = join(dir, "junit-" + (i + 1), "junit.xml");
    const path = [own, ...["first", "second"].map((t) => join(dir, "junit-" + (i + 1) + "-spare-" + t, "junit.xml")), ...(shards === 1 ? [join(dir, "junit.xml")] : [])].find((p) => existsSync(p)) ?? own; // one report a shard, its own first; the download unpacks a run's only report without a folder
    if (!existsSync(path)) throw new Error("shard " + (i + 1) + " uploaded no report (" + path + ")");
    return readFileSync(path, "utf8");
  });
  let inventory: string[];
  if (scopeRaw !== null) {
    if (scopeRaw !== "core" && scopeRaw !== "text" && scopeRaw !== "frozen" && scopeRaw !== "all") throw new Error("--scope must be core, text, frozen or all");
    inventory = selectTests(scopeRaw);
  } else {
    const policy = JSON.parse(readFileSync(".gstack/pregate.json", "utf8")) as { ship_lanes_from: Record<string, { inventory: string }> };
    const inv = spawnSync("bash", ["-eo", "pipefail", "-c", policy.ship_lanes_from["bun test"]!.inventory], { encoding: "utf8" });
    if (inv.status !== 0) throw new Error("the bun test lane's inventory exited " + inv.status + ": " + inv.stderr.trim());
    inventory = inv.stdout.split("\n").filter(Boolean);
  }
  const parts = readParts();
  const m = mergeShards(reports, inventory, parts);
  for (const [flag, body] of [["--out", m.junit], ["--timings-out", JSON.stringify(m.timings, null, 2) + "\n"]] as const) {
    const out = need(args, flag);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, body);
  }
  console.log("SHARDS: " + shards + " reports, " + m.files + " test files, each in exactly one shard, " + m.tests + " cases" + splitNote(parts, inventory));
}

const splitNote = (parts: Parts, inventory: readonly string[]) => {
  const split = inventory.filter((f) => Object.hasOwn(parts, f));
  return split.length ? "; split by test name, each test in exactly one part: " + split.join(", ") : "";
};

function list(args: string[]) {
  const { scope, rest } = parseScopeFlag(args);
  if (rest.length) throw new Error("unknown list option: " + rest[0]);
  const files = selectTests(scope);
  if (files.length) process.stdout.write(files.join("\n") + "\n");
}

async function runTests(args: string[]) {
  const { scope, rest } = parseScopeFlag(args);
  const tracked = rest.includes("--tracked");
  const bunArgs = rest.filter((a) => a !== "--tracked");
  const files = selectTests(scope, ".", tracked ? allTrackedTests(".") : allWorkspaceTests("."));
  if (!files.length) throw new Error("no test files matched scope " + scope);
  if (bunArgs.some((a) => a.startsWith("--jobs="))) return runShard(files, bunArgs);
  const r = spawnSync(process.execPath, ["test", "--timeout=" + TEST_TIMEOUT_MS, ...bunArgs, ...files.map((f) => "./" + f)], { stdio: "inherit" });
  process.exitCode = r.status ?? 1;
}

/** What is wrong with a test that lists the text folders without a line in scripts/text-tests.txt: a failure in a daily or dispatched run, else only a warning. */
export const unlistedReader = ({ tests, not }: { tests: string[]; not: string[] }, event = process.env.GITHUB_EVENT_NAME) => (file: string, folders: string[]) => {
  if (file === "tests/wiki.test.ts" && !folders.length) return "it lists wiki/, but the watch on the text folders saw nothing (scripts/text-guard.ts)";
  if (!folders.length || tests.includes(file) || not.includes(file)) return "";
  const line = "it lists " + folders.join(", ") + " and has no line in " + TEXT_TESTS_FILE + ", so a change to text would not run it";
  if (event === "schedule" || event === "workflow_dispatch") return line;
  console.log("::warning::" + file + ": " + line);
  return "";
};

/** ci.yml's shards: this shard's share of the files, several bun processes at a time (scripts/ci-shards.ts). */
async function runShard(files: string[], args: string[]) {
  const flag = (name: string) => {
    const hit = args.filter((a) => a.startsWith("--" + name + "="));
    if (hit.length !== 1) throw new Error("--jobs needs exactly one --" + name + "=<value>");
    return hit[0]!.slice(name.length + 3);
  };
  const known = ["jobs", "shard", "timings", "reporter-outfile", "copies"];
  const unknown = args.find((a) => !known.some((n) => a.startsWith("--" + n + "=")));
  if (unknown) throw new Error("unknown option with --jobs: " + unknown);
  const jobs = Number(flag("jobs")), shard = /^(\d+)\/(\d+)$/.exec(flag("shard")), index = Number(shard?.[1]), count = Number(shard?.[2]);
  if (!Number.isSafeInteger(jobs) || jobs < 1) throw new Error("--jobs must be a positive integer");
  if (!shard || index < 1 || index > count) throw new Error("--shard must be <i>/<n> with i from 1 to n");
  const path = flag("timings"), copies = args.some((a) => a.startsWith("--copies=")) ? resolve(flag("copies")) : undefined;
  const timings = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Timings) : { files: {} };
  const units = planShards(unitsOf(files, readParts(), timings), count, jobs)[index - 1]!;
  const ok = await runUnits(units, { jobs, outfile: resolve(flag("reporter-outfile")), command: [process.execPath, "test", "--timeout=" + TEST_TIMEOUT_MS], copies, watch: watchTextFolders, opened: unlistedReader(readTextTests()) });
  process.exitCode = ok ? 0 : 1;
}

if (import.meta.main) {
  const [verb = "", ...args] = process.argv.slice(2);
  try {
    if (verb === "record") record(args);
    else if (verb === "merge") merge(args);
    else if (verb === "list") list(args);
    else if (verb === "test") await runTests(args);
    else if (verb === "verify-checkout") {
      headIsTested();
      checkoutUnchanged();
      console.log("CHECKOUT: HEAD is GITHUB_SHA and the tree is unchanged");
    }
    else {
      console.error("usage: bun scripts/ci-tree.ts record --junit <report> --checks <file> --out <tree.json>\n       bun scripts/ci-tree.ts merge --shards <n> --dir <dir> --out <junit.xml> --timings-out <timings.json> [--scope core|text|frozen|all]\n       bun scripts/ci-tree.ts list [--core|--text|--frozen|--all]\n       bun scripts/ci-tree.ts test [--core|--text|--frozen|--all] [bun test flags...]\n       bun scripts/ci-tree.ts test [--core|--text|--frozen|--all] [--tracked] --jobs=<n> --shard=<i>/<n> --timings=<json> --reporter-outfile=<junit.xml> [--copies=<dir>]\n       bun scripts/ci-tree.ts verify-checkout");
      process.exitCode = 2;
    }
  } catch (e) {
    console.error("ci-tree: " + (e as Error).message);
    process.exitCode = 1;
  }
}
