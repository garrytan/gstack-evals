// How ci.yml's shards share the test files and run them several at a time (scripts/ci-tree.ts test --jobs and merge).
// Every shard computes the same plan from the file list, .github/test-timings.json and scripts/ci-parts.json, takes its own
// share and runs the longest first, one bun process per file. A file named in ci-parts.json is too long for one shard, so
// it is split by test name: part i runs the tests whose full name matches its pattern and no earlier one, and the last part
// runs the rest, so each test belongs to exactly one part. merge then holds every part to that rule (joinParts).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Test file to the patterns of every part but the last. */
export type Parts = Record<string, string[]>;
export interface Unit {
  file: string;
  part: number;
  parts: number;
  /** bun test's --test-name-pattern; null runs the whole file. */
  pattern: string | null;
  ms: number;
}

export const PARTS_FILE = "scripts/ci-parts.json";

export function readParts(root = "."): Parts {
  const path = join(root, PARTS_FILE);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Parts) : {};
}

/** The part (from 1) a test's full name belongs to: the first whose pattern matches, or the last. */
export const partOf = (patterns: readonly string[], name: string) => {
  const i = patterns.findIndex((p) => new RegExp(p).test(name));
  return i < 0 ? patterns.length + 1 : i + 1;
};

export function partPattern(patterns: readonly string[], part: number): string {
  const not = patterns.slice(0, part - 1).map((p) => "(?![\\s\\S]*(?:" + p + "))").join("");
  return "^" + not + (part <= patterns.length ? "(?=[\\s\\S]*(?:" + patterns[part - 1] + "))" : "");
}

/** .github/test-timings.json: bun's --timings format, and each part's time for the split files. */
export interface Timings { files: Record<string, number>; parts?: Record<string, number[]> }

/** One unit per file, or one per part, each with its expected time. A file with no measured time counts as the median one, and
 * parts measured under another split share the file's time evenly. */
export function unitsOf(files: readonly string[], parts: Parts, { files: timings, parts: partTimings = {} }: Timings): Unit[] {
  const known = files.flatMap((f) => (timings[f] === undefined ? [] : [timings[f]!])).sort((a, b) => a - b);
  const median = known[Math.floor(known.length / 2)] ?? 1000;
  return files.flatMap((file) => {
    const patterns = Object.hasOwn(parts, file) ? parts[file]! : [];
    const n = patterns.length + 1, whole = timings[file] ?? median, measured = Object.hasOwn(partTimings, file) && partTimings[file]!.length === n ? partTimings[file]! : null;
    return Array.from({ length: n }, (_, i) => ({ file, part: i + 1, parts: n, pattern: n === 1 ? null : partPattern(patterns, i + 1), ms: n > 1 && measured ? measured[i]! : whole / n }));
  });
}

/** Files whose part 1 is one test longer than any other, so it opens shard 1 or 2, which ci.yml runs on larger machines. */
export const BIG_MACHINE = ["tests/trial/review/ceo-scorer-stage2.test.ts", "tests/scoring/simplify-eval/stage0-executor.test.ts"];

/** How much of its longest unit's time a shard with several jobs counts as extra load, so less runs beside a long unit to slow it down. */
const LONGEST_COUNTS = 0.6;

/** The BIG_MACHINE units, then longest first, each unit to the shard with the job that is free first, so every unit is in exactly one shard. Parts of one
 * file go to different shards while there are enough: some files take a machine-wide lock. */
export function planShards(units: readonly Unit[], shards: number, jobs = 1): Unit[][] {
  const plan = Array.from({ length: shards }, () => ({ jobs: Array.from({ length: jobs }, () => 0), ms: 0, units: [] as Unit[] }));
  type Shard = (typeof plan)[number];
  const big = (u: Unit) => Number(u.part === 1 && BIG_MACHINE.includes(u.file));
  const order = [...units].sort((a, b) => big(b) - big(a) || b.ms - a.ms || (a.file < b.file ? -1 : a.file > b.file ? 1 : a.part - b.part));
  const free = (s: Shard) => Math.min(...s.jobs) + (jobs > 1 ? LONGEST_COUNTS * (s.units[0]?.ms ?? 0) : 0);
  for (const u of order) {
    const apart = plan.filter((s) => !s.units.some((x) => x.file === u.file));
    const least = (apart.length ? apart : plan).reduce((x, y) => ((free(y) - free(x) || y.ms - x.ms) < 0 ? y : x));
    least.jobs[least.jobs.indexOf(Math.min(...least.jobs))]! += u.ms;
    least.ms += u.ms;
    least.units.push(u);
  }
  return plan.map((s) => s.units);
}

export const unitName = (u: Unit) => u.file + (u.parts > 1 ? " (part " + u.part + "/" + u.parts + ")" : "");

/** The one testsuite element of a unit's JUnit report, marked with its part and its process's whole time. */
export function unitSuite(xml: string, u: Unit, wallMs: number): string {
  const suites = topSuites(xml);
  if (suites.length !== 1 || suites[0]!.file !== u.file) throw new Error(unitName(u) + "'s report names " + (suites.map((s) => s.file).join(", ") || "no test file"));
  const mark = ' wall="' + (wallMs / 1000).toFixed(3) + '"' + (u.parts > 1 ? ' part="' + u.part + "/" + u.parts + '"' : "");
  return suites[0]!.xml.replace("<testsuite", "<testsuite" + mark);
}

/** Runs the units, jobs at a time, and writes one JUnit report. Each job runs in its own copy of the checkout, <copies>/<job>,
 * so a test that plants files in the repo never shows up in another that reads the tree. A unit that fails or reports no test
 * makes the result false. */
export async function runUnits(units: readonly Unit[], o: { jobs: number; outfile: string; command: string[]; copies?: string; watch?: (copy: string) => () => string[]; opened?: (file: string, folders: string[]) => string }): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), "ci-units-"));
  const suites: string[] = [], failed: string[] = [], started = performance.now();
  let next = 0;
  const worker = async (_: unknown, job: number) => {
    const cwd = o.copies === undefined ? undefined : join(o.copies, String(job + 1));
    const folders = cwd === undefined ? undefined : o.watch?.(cwd);
    while (next < units.length) {
      const i = next++, u = units[i]!, report = join(dir, i + ".xml"), t = performance.now();
      folders?.();
      const p = Bun.spawn([...o.command, "--reporter=junit", "--reporter-outfile=" + report, ...(u.pattern === null ? [] : ["--test-name-pattern=" + u.pattern]), "./" + u.file], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      const wall = performance.now() - t, cpu = Number(p.resourceUsage()?.cpuTime.total ?? 0) / 1e6;
      let problem = code === 0 ? "" : "exited " + (p.signalCode ?? code);
      try {
        suites.push(unitSuite(existsSync(report) ? readFileSync(report, "utf8") : "", u, wall));
      } catch (e) {
        problem ||= (e as Error).message;
      }
      if (folders) problem ||= o.opened?.(u.file, folders()) ?? "";
      if (problem) failed.push(unitName(u) + ": " + problem);
      console.log((problem ? "FAIL " : "ok   ") + (wall / 1000).toFixed(1).padStart(6) + " s, cpu " + cpu.toFixed(1).padStart(5) + " s  " + unitName(u) + (problem ? ": " + problem + "\n" + out + err : ""));
    }
  };
  await Promise.all(Array.from({ length: o.jobs }, worker));
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dirname(o.outfile), { recursive: true });
  writeFileSync(o.outfile, '<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test">\n' + suites.join("\n") + "\n</testsuites>\n");
  console.log("UNITS: " + units.length + " in " + ((performance.now() - started) / 1000).toFixed(1) + " s, " + o.jobs + " at a time, " + failed.length + " failed");
  for (const f of failed) console.error("ci-tree: " + f);
  return !failed.length;
}

export interface TopSuite { file: string; xml: string; ms: number; part: number; parts: number }

/** The report's top-level testsuite elements, one per test file. */
export function topSuites(xml: string): TopSuite[] {
  const out: TopSuite[] = [];
  let depth = 0, start = 0;
  for (const m of xml.matchAll(/<testsuite\b([^>]*?)(\/?)>|<\/testsuite>/g)) {
    if (m[0] === "</testsuite>") {
      if (--depth === 0) out.at(-1)!.xml = xml.slice(start, m.index + m[0].length);
    } else if (m[2] !== "/" && depth++ === 0) {
      start = m.index;
      const attr = (name: string) => new RegExp("\\b" + name + '="([^"]*)"').exec(m[1]!)?.[1];
      const [part = 1, parts = 1] = (attr("part") ?? "1/1").split("/").map(Number);
      out.push({ file: attr("name") ?? "", xml: "", ms: Math.round(Number(attr("wall") ?? attr("time") ?? 0) * 1000), part, parts });
    }
  }
  return out;
}

const unescapeXml = (s: string) => s.replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n))).replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Each testcase element with the full name bun matches a pattern against: the describe names and the test name, joined by spaces. */
function caseElements(xml: string): { name: string; start: number; end: number; skipped: boolean }[] {
  const out: { name: string; start: number; end: number; skipped: boolean }[] = [], stack: string[] = [];
  const nameOf = (attrs: string) => unescapeXml(/\bname="([^"]*)"/.exec(attrs)?.[1] ?? "");
  for (const m of xml.matchAll(/<testsuite\b([^>]*?)(\/?)>|<\/testsuite>|<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    if (m[0] === "</testsuite>") stack.pop();
    else if (m[0].startsWith("<testsuite")) {
      if (m[2] !== "/") stack.push(nameOf(m[1]!));
    } else out.push({ name: [...stack.slice(1), nameOf(m[3]!)].join(" "), start: m.index, end: m.index + m[0].length, skipped: /<skipped\b/.test(m[4] ?? "") });
  }
  return out;
}

/**
 * One testsuite element for a split file from its parts' elements, in part order. bun lists the tests a part's pattern left
 * out as skipped, so each test's result comes from the part it belongs to, and it throws when the parts list different
 * tests or a test ran in a part it does not belong to.
 */
export function joinParts(file: string, patterns: readonly string[], xmls: readonly string[]): string {
  const lists = xmls.map(caseElements), first = lists[0]!;
  for (const [i, l] of lists.entries()) {
    if (l.length !== first.length || l.some((c, k) => c.name !== first[k]!.name)) throw new Error(file + "'s part " + (i + 1) + " lists other tests than part 1");
  }
  let out = "", at = 0;
  for (const [k, c] of first.entries()) {
    const owner = partOf(patterns, c.name);
    const stray = lists.findIndex((l, i) => i + 1 !== owner && !l[k]!.skipped);
    if (stray >= 0) throw new Error(file + " > " + c.name + " ran in part " + (stray + 1) + " but belongs to part " + owner);
    const from = lists[owner - 1]![k]!;
    out += xmls[0]!.slice(at, c.start) + xmls[owner - 1]!.slice(from.start, from.end);
    at = c.end;
  }
  return out + xmls[0]!.slice(at);
}
