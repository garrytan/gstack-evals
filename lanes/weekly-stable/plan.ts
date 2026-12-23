// Copyright (c) 2026 Garry Tan. MIT License.
// A week's plan, items and money (lanes/weekly-stable/README.md, steps 4 and 5): the frozen v1 task lists and pluggable
// v2 task-set manifests, the week's seed, the parts (the smoke, then the run's three parts of whole tasks, for each model),
// the launcher profile on L1's host and part machinery (all weekly models on lanes/weekly-stable/prepare-run.ts and
// lanes/weekly-stable/proxy-routes.json), the projections, the approval row and the launch guard.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { hostTtlHours, itemCheck, L1, plannedCells, prefixOf, relaunchRects, seeded, type ItemDef, type PartPlan, type Profile } from "../../quick/laneb/l1/l1.ts";
import { appendRow, fromMicros, Ledger, readRows, toMicros, type Row } from "../../quick/laneb/runner/ledger.ts";
import { loadMultiLangPool, MULTILANG_POOL_FILE, MULTILANG_POOL_SHA256, parseMultiLangPayloadPins } from "../../quick/laneb/runner/materialize-multilang.ts";
import { blockUsd } from "../delivery-route/money.ts";
import { frontMatterDigests, sha256, TASK_SETUP } from "../delivery-route/pins.ts";
import { armNamesOf, armOfLabel, type Comparison, ASTRA_PILOT, ASTRA_PREREG, ASTRA_VM_SIZE, ASTRA_TASK_SETUP, CHANGE1, CHANGE6, CHANGE9, CHANGE11, CHANGE12, CHANGE13, isPilot, isTaskSetId, isWeeklyArm, labelOf, labelsOf, MODELS, modelOf, modelOfItem, PART_CAPS, partsOf, PILOT_SPENT, PILOTS, PREREG, REPO, S390, S390_TASKS, seriesOf, sessionsPerTaskOf, specOf, tarNameOf, TASK_SET, TASK_SETS, TASKS, V2_ASTRA_TASKS, V2_NEON_TASKS, V2_TASKS, WEEK_CAPS, WEEK_ITEM, weekStop, WEEKLY, WEEKLY_ARM_NAMES, WEEKLY_ARMS, wingPaid, type ModelKey, type TaskSetId, type WeeklyArm } from "./pins.ts";

/** Task-set names Lane B's prepare-run.ts and L1 ItemDef materialize natively. */
export const HARNESS_TASK_SETS = ["swerebench-r3a4", "swerebench-multilang", "tb2"] as const satisfies readonly ItemDef["taskSet"][];
export type HarnessTaskSet = (typeof HARNESS_TASK_SETS)[number];
export const isHarnessTaskSet = (x: string): x is HarnessTaskSet => (HARNESS_TASK_SETS as readonly string[]).includes(x);
/** Non-enumerable work-dir tag attached by readWeek so archived relative task-set paths resolve without polluting JSON. */
export const WEEK_DIR_SYM = Symbol("weekly.workDir");
/** Planned MDD in percentage points under Change 1 section 5 (15% pair disagreement, independent replicates across 3 sessions/task). */
export const plannedMddPoints = (tasks: number) =>
  Math.round(10 * (S390.zEnd + S390.zPower) * Math.sqrt(0.15 / (WEEKLY_ARMS.candidate.sessions * tasks)) * 100) / 10;

const pinErr = (m: string): never => { throw new Error("E_WEEKLY_PIN " + m); };
const usage = (m: string): never => { throw new Error("E_USAGE " + m); };
const TASK_ID = /^.+?__.+-\d+(?:_interface)?$/;
const SAFE_TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const isSafeTaskId = (x: unknown): x is string => typeof x === "string" && SAFE_TASK_ID.test(x) && !x.includes("..");

/** The week's seed: the first 4 bytes of SHA-256 of the UTC date string (YYYY-MM-DD), read big-endian (pre-run change 2). */
export const weekSeed = (date: string) => createHash("sha256").update(date, "utf8").digest().readUInt32BE(0);
/** The ISO week-year and week of a UTC date, and the record's release tag. */
export function isoWeek(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) usage("a week's date is YYYY-MM-DD, not " + date);
  const d = new Date(date + "T00:00:00Z"), day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day + 3);
  const year = d.getUTCFullYear(), week = 1 + Math.floor((d.getTime() - Date.UTC(year, 0, 1)) / 86_400_000 / 7);
  const nn = String(week).padStart(2, "0");
  return { year, week, label: year + "-W" + nn, tag: "weekly-" + year + "-w" + nn };
}
/** A week's base name, ws-<date> or ws-<date>-r<n>; part k's item is the base plus -<k>. */
export const weekBase = (date: string, remeasure = 0) => "ws-" + date + (remeasure ? "-r" + remeasure : "");
/** A model's part items: ws-<date>-1..3 for Opus, ws-<date>-sol-1..3 for Sol, ws-<date>-neon-1 for Neon (pre-run change 11). */
export const itemsOf = (base: string, m: ModelKey) =>
  Array.from({ length: partsOf(m) }, (_, i) => base + (m === "opus" ? "-" : "-" + m + "-") + (i + 1));
/** Every part item of the week's models, in model order. */
export const partItems = (base: string, models: readonly ModelKey[] = ["opus"]) => models.flatMap((m) => itemsOf(base, m));
export function partOf(item: string): number {
  const match = WEEK_ITEM.exec(item);
  const maxParts = partsOf(modelOfItem(item));
  const k = match ? Number(match[4]) : NaN;
  if (!match || k < 1 || k > maxParts) {
    usage("unknown item " + item + "; ws-<YYYY-MM-DD>[-r<n>]-[sol-|neon-|astra-]<" + (maxParts === 1 ? "1" : "1.." + maxParts) + ">, " + PILOTS.opus.item + ", " + PILOTS.sol.item + ", " + PILOTS.neon.item + " or " + PILOTS.astra.item);
  }
  return k;
}
export const baseOf = (item: string) => item.replace(/-(sol-|neon-|astra-)?[1-3]$/, "");
/** A week part item's work dir beside week.json: p<k> for Opus, s<k> for Sol, n<k> for Neon. */
export const dirOf = (item: string) => MODELS[modelOfItem(item)].dir + partOf(item);
/** A part name in a model's items: non-Opus models prefix <model>- so one table of multiple models never mixes their parts. */
export const partNameOf = (m: ModelKey, name: string) => (m === "opus" ? name : m + "-" + name);

function bundleText(file: string, want: string, repo = REPO): string {
  const text = readFileSync(join(repo, file), "utf8"), dir = file.slice(0, file.lastIndexOf("/")), name = file.slice(file.lastIndexOf("/") + 1);
  if (sha256(text) !== want || frontMatterDigests(readFileSync(join(repo, dir, "README.md"), "utf8")).get(name) !== want) pinErr(file + " is not the frozen list (sha256 " + want + ")");
  return text;
}
/** S390's 130 v1 tasks in run order, its first 80 the preregistration's run lines; and the three pilot tasks. */
export function taskLists(repo = REPO): { run: string[]; pilot: string[] } {
  const lines = bundleText(TASKS.file, TASKS.sha256, repo).split("\n").filter(Boolean).map((l) => l.split(" "));
  const run80 = lines.filter((l) => l[0] === "run").map((l) => l[1]!), pilot = lines.filter((l) => l[0] === "pilot").map((l) => l[1]!);
  const run = bundleText(S390_TASKS.file, S390_TASKS.sha256, repo).split("\n").filter(Boolean);
  if (run80.length !== TASKS.run || pilot.length !== TASKS.pilot) pinErr(TASKS.file + " does not hold " + TASKS.run + " run and " + TASKS.pilot + " pilot lines");
  if (run.length !== S390.tasks || new Set(run).size !== run.length || run.slice(0, TASKS.run).join() !== run80.join()) pinErr(S390_TASKS.file + "'s first 80 are not the preregistration's run order");
  if (pilot.some((t) => run.includes(t))) pinErr("a pilot task is one of the 130");
  return { run, pilot };
}

/** On-disk JSON manifest for a pluggable weekly task set (v2+). */
export type TaskSetManifest = {
  schema: 1;
  id: TaskSetId;
  record: string;
  harness_task_set: HarnessTaskSet;
  area: string;
  run: string[];
  pilot: string[];
  strata?: Record<string, string>;
  look_tasks?: number;
  parts?: number;
  mdd_points?: number;
  max_dropped?: number;
  max_ungraded?: Record<WeeklyArm, number>;
  payload_digests?: Record<string, string>;
};
export type TaskSetSpec = {
  id: TaskSetId;
  record: string;
  harnessTaskSet: HarnessTaskSet;
  area: string;
  run: string[];
  pilot: string[];
  strata?: Record<string, string>;
  lookTasks: number;
  parts: number;
  mddPoints: number;
  maxDropped: number;
  maxUngraded: Record<WeeklyArm, number>;
  payloadDigests?: Record<string, string>;
  file?: string;
  sha256?: string;
};

/** Known task ids the Lane B preparer accepts for a supported harness task set. */
function harnessPoolTasks(harnessTaskSet: HarnessTaskSet, repo: string): Set<string> | null {
  if (harnessTaskSet === "swerebench-r3a4") {
    const p = join(repo, "quick/laneb/tasks/swerebench-r3a4.json");
    if (!existsSync(p)) return null;
    const d = JSON.parse(readFileSync(p, "utf8")) as { tasks?: { task_id: string }[] };
    return new Set((d.tasks ?? []).map((t) => t.task_id));
  }
  if (harnessTaskSet === "swerebench-multilang") {
    const p = join(repo, MULTILANG_POOL_FILE);
    if (!existsSync(p)) return null;
    return new Set(loadMultiLangPool(p, MULTILANG_POOL_SHA256).map((t) => t.id));
  }
  const p = join(repo, "quick/laneb/tasks/tasks.json");
  if (!existsSync(p)) return null;
  const d = JSON.parse(readFileSync(p, "utf8")) as { main?: { task_id: string }[]; reserves?: { task_id: string }[]; extension?: { task_id: string }[] };
  return new Set([...(d.main ?? []), ...(d.reserves ?? []), ...(d.extension ?? [])].map((t) => t.task_id));
}

/** Loads and validates a pluggable v2 (or v1) task-set manifest JSON file. */
export function loadTaskSetFile(file: string, repo = REPO, expectedParts: number = S390.parts, model?: ModelKey): TaskSetSpec {
  if (!existsSync(file)) pinErr("task_set manifest does not exist: " + file);
  const raw = readFileSync(file, "utf8");
  let m: TaskSetManifest;
  try { m = JSON.parse(raw); } catch { return pinErr("task_set manifest " + file + " is not valid JSON"); }
  if (!m || typeof m !== "object" || m.schema !== 1) pinErr(file + ": schema must be 1");
  if (typeof m.id !== "string" || !isTaskSetId(m.id)) pinErr(file + ": id must be v1 or v2, not " + JSON.stringify(m.id));
  if (typeof m.record !== "string" || !m.record.trim()) pinErr(file + ": record must be a non-empty string");
  if (typeof m.harness_task_set !== "string" || !isHarnessTaskSet(m.harness_task_set)) {
    pinErr(file + ": harness_task_set must be one of " + HARNESS_TASK_SETS.join(", ") + " (wire new task pools in quick/laneb/runner/prepare-run.ts before pinning), not " + JSON.stringify(m.harness_task_set));
  }
  const harnessTaskSet = m.harness_task_set as HarnessTaskSet;
  if (typeof m.area !== "string" || !m.area.trim()) pinErr(file + ": area must be a non-empty string");
  const minRun = Math.max(2, expectedParts);
  if (!Array.isArray(m.run) || m.run.length < minRun || !m.run.every(isSafeTaskId)) {
    pinErr(file + ": run must be an array of at least " + minRun + " valid task ids");
  }
  if (!Array.isArray(m.pilot) || !m.pilot.length || !m.pilot.every(isSafeTaskId)) pinErr(file + ": pilot must be a non-empty array of valid task ids");
  if (new Set(m.run).size !== m.run.length) pinErr(file + ": run holds duplicate task ids");
  if (new Set(m.pilot).size !== m.pilot.length) pinErr(file + ": pilot holds duplicate task ids");
  if (m.pilot.some((t) => m.run.includes(t))) pinErr(file + ": a pilot task appears in run");
  const pool = harnessPoolTasks(harnessTaskSet, repo);
  if (pool) {
    const unknown = [...m.run, ...m.pilot].filter((t) => !pool.has(t));
    if (unknown.length) {
      if (harnessTaskSet !== "tb2" && unknown.some((t) => !TASK_ID.test(t))) {
        pinErr(file + ": task id(s) must match owner__repo-N or be in " + harnessTaskSet + "'s pool (" + unknown.slice(0, 3).join(", ") + ")");
      }
      pinErr(file + ": " + unknown.length + " task id(s) are not in " + harnessTaskSet + "'s pool (" + unknown.slice(0, 3).join(", ") + ")");
    }
  } else if (harnessTaskSet !== "tb2") {
    const badIds = [...m.run, ...m.pilot].filter((t) => !TASK_ID.test(t));
    if (badIds.length) pinErr(file + ": task id(s) must match owner__repo-N (" + badIds.slice(0, 3).join(", ") + ")");
  }
  if (m.strata !== undefined) {
    if (!m.strata || typeof m.strata !== "object" || Array.isArray(m.strata)) pinErr(file + ": strata must be a map of task_id -> area");
    const runSet = new Set(m.run);
    for (const [k, v] of Object.entries(m.strata)) {
      if (!runSet.has(k)) pinErr(file + ": strata names task " + k + " which is not in run");
      if (typeof v !== "string" || !v.trim()) pinErr(file + ": strata[" + k + "] must be a non-empty string");
    }
  }
  const parts = m.parts ?? expectedParts;
  if (!Number.isInteger(parts) || parts !== expectedParts) pinErr(file + ": parts must be " + expectedParts + " (weekly-stable plans " + expectedParts + " host item" + (expectedParts === 1 ? "" : "s") + " per model), not " + JSON.stringify(m.parts));
  const half = Math.floor(m.run.length / 2);
  const lookTasks = m.look_tasks ?? half;
  if (!Number.isInteger(lookTasks) || lookTasks !== half || lookTasks < 2) {
    pinErr(file + ": look_tasks must be floor(run.length/2) (" + half + ", at least 2) to match S390's half-N O'Brien-Fleming stop bounds, not " + JSON.stringify(m.look_tasks));
  }
  const maxDroppedLimit = m.run.length - minRun;
  const maxDropped = m.max_dropped ?? Math.min(maxDroppedLimit, Math.max(1, Math.floor(m.run.length * 0.1)));
  if (!Number.isInteger(maxDropped) || maxDropped < 0 || maxDropped > maxDroppedLimit) {
    pinErr(file + ": max_dropped must be an integer in 0.." + maxDroppedLimit + " (at least " + minRun + " tasks must remain), not " + JSON.stringify(m.max_dropped));
  }
  let maxUngraded: Record<WeeklyArm, number>;
  if (m.max_ungraded === undefined) {
    const sess = (a: WeeklyArm) => (model ? sessionsPerTaskOf(model, a) : WEEKLY_ARMS[a].sessions);
    maxUngraded = {
      candidate: sess("candidate") ? Math.max(1, Math.floor(m.run.length * sess("candidate") * 0.1)) : 0,
      stable: sess("stable") ? Math.max(1, Math.floor(m.run.length * sess("stable") * 0.1)) : 0,
      none: sess("none") ? Math.max(1, Math.floor(m.run.length * sess("none") * 0.1)) : 0,
    };
  } else {
    if (!m.max_ungraded || typeof m.max_ungraded !== "object" || Array.isArray(m.max_ungraded)) {
      pinErr(file + ": max_ungraded must be an object naming candidate, stable and none");
    }
    const extraKeys = Object.keys(m.max_ungraded).filter((k) => !isWeeklyArm(k));
    if (extraKeys.length) pinErr(file + ": max_ungraded has unknown arm key(s): " + extraKeys.join(", "));
    const built: Partial<Record<WeeklyArm, number>> = {};
    for (const a of WEEKLY_ARM_NAMES) {
      const cap = m.run.length * WEEKLY_ARMS[a].sessions;
      const v = (m.max_ungraded as Record<string, unknown>)[a];
      if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > cap) {
        pinErr(file + ": max_ungraded." + a + " must be an integer in 0.." + cap + ", not " + JSON.stringify(v));
      }
      built[a] = v as number;
    }
    maxUngraded = built as Record<WeeklyArm, number>;
  }
  const mddPoints = m.mdd_points ?? (m.id === "v1" ? S390.mddPoints : plannedMddPoints(m.run.length));
  if (typeof mddPoints !== "number" || !Number.isFinite(mddPoints) || mddPoints <= 0 || mddPoints > 100) {
    pinErr(file + ": mdd_points must be a finite number in (0, 100], not " + JSON.stringify(m.mdd_points));
  }
  let payloadDigests: Record<string, string> | undefined;
  if (m.payload_digests !== undefined) {
    if (!m.payload_digests || typeof m.payload_digests !== "object" || Array.isArray(m.payload_digests)) {
      pinErr(file + ": payload_digests must be an object mapping task ids to sha256:<64 hex>");
    }
    payloadDigests = {};
    for (const id of [...m.run, ...m.pilot]) {
      const d = (m.payload_digests as Record<string, unknown>)[id];
      if (typeof d !== "string" || !/^sha256:[0-9a-f]{64}$/.test(d)) {
        return pinErr(file + ": payload_digests." + id + " must be sha256:<64 hex>, not " + JSON.stringify(d));
      }
      payloadDigests[id] = d;
    }
  }
  return {
    id: m.id, record: m.record, harnessTaskSet, area: m.area,
    run: m.run, pilot: m.pilot, ...(m.strata ? { strata: m.strata } : {}),
    lookTasks, parts, mddPoints, maxDropped, maxUngraded, ...(payloadDigests ? { payloadDigests } : {}), file, sha256: sha256(raw),
  };
}

/** Verifies and loads pre-run change 9's SHA256-pinned 120-task oracle-verified SWE-rebench MultiLang v2 manifest. */
export function pinnedV2TaskSet(repo = REPO): TaskSetSpec {
  bundleText(V2_TASKS.file, V2_TASKS.sha256, repo);
  const spec = loadTaskSetFile(join(repo, V2_TASKS.file), repo);
  if (spec.id !== "v2" || spec.run.length !== V2_TASKS.tasks || spec.pilot.length !== V2_TASKS.pilot) {
    pinErr(V2_TASKS.file + " does not hold " + V2_TASKS.tasks + " run and " + V2_TASKS.pilot + " pilot tasks");
  }
  return spec;
}

/** Verifies and loads pre-run change 11's SHA256-pinned 20-task language-stratified MultiLang v2 slice for Neon,
 *  asserting strict subset membership in pre-run change 9's 120-task run list and zero overlap with pilot tasks. */
export function pinnedV2NeonTaskSet(repo = REPO): TaskSetSpec {
  bundleText(V2_NEON_TASKS.file, V2_NEON_TASKS.sha256, repo);
  const spec = loadTaskSetFile(join(repo, V2_NEON_TASKS.file), repo, partsOf("neon"));
  if (spec.id !== "v2" || spec.run.length !== V2_NEON_TASKS.tasks || spec.pilot.length !== V2_NEON_TASKS.pilot) {
    pinErr(V2_NEON_TASKS.file + " does not hold " + V2_NEON_TASKS.tasks + " run and " + V2_NEON_TASKS.pilot + " pilot tasks");
  }
  const base = pinnedV2TaskSet(repo);
  const baseRun = new Set(base.run), basePilot = new Set(base.pilot);
  const stray = spec.run.filter((t) => !baseRun.has(t));
  if (stray.length) pinErr(V2_NEON_TASKS.file + " contains task(s) outside " + V2_TASKS.file + "'s run list: " + stray.slice(0, 3).join(", "));
  if (spec.run.some((t) => basePilot.has(t))) pinErr(V2_NEON_TASKS.file + " run overlaps " + V2_TASKS.file + "'s pilot tasks");
  if (spec.pilot.join(",") !== base.pilot.join(",")) pinErr(V2_NEON_TASKS.file + " pilot list differs from " + V2_TASKS.file);
  for (const t of spec.run) {
    if (base.strata?.[t] && spec.strata?.[t] !== base.strata[t]) {
      pinErr(V2_NEON_TASKS.file + " stratum for " + t + " (" + spec.strata?.[t] + ") differs from " + V2_TASKS.file + " (" + base.strata[t] + ")");
    }
  }
  return spec;
}

/** Verifies and loads the SHA256-pinned 40-task language-stratified MultiLang v2 slice for opt-in GPT-6.3 Astra,
 *  asserting strict subset membership in pre-run change 9's 120-task run list, 20/20 first-half overlap with Neon's
 *  frozen 20-task slice, and zero overlap with pilot tasks. */
export function pinnedV2AstraTaskSet(repo = REPO): TaskSetSpec {
  bundleText(V2_ASTRA_TASKS.file, V2_ASTRA_TASKS.sha256, repo);
  const spec = loadTaskSetFile(join(repo, V2_ASTRA_TASKS.file), repo, partsOf("astra"));
  if (spec.id !== "v2" || spec.run.length !== V2_ASTRA_TASKS.tasks || spec.pilot.length !== V2_ASTRA_TASKS.pilot) {
    pinErr(V2_ASTRA_TASKS.file + " does not hold " + V2_ASTRA_TASKS.tasks + " run and " + V2_ASTRA_TASKS.pilot + " pilot tasks");
  }
  const base = pinnedV2TaskSet(repo), neon = pinnedV2NeonTaskSet(repo);
  const baseRun = new Set(base.run), basePilot = new Set(base.pilot);
  const stray = spec.run.filter((t) => !baseRun.has(t));
  if (stray.length) pinErr(V2_ASTRA_TASKS.file + " contains task(s) outside " + V2_TASKS.file + "'s run list: " + stray.slice(0, 3).join(", "));
  if (spec.run.some((t) => basePilot.has(t))) pinErr(V2_ASTRA_TASKS.file + " run overlaps " + V2_TASKS.file + "'s pilot tasks");
  if (spec.pilot.join(",") !== base.pilot.join(",")) pinErr(V2_ASTRA_TASKS.file + " pilot list differs from " + V2_TASKS.file);
  if (spec.run.slice(0, neon.run.length).join(",") !== neon.run.join(",")) {
    pinErr(V2_ASTRA_TASKS.file + "'s first " + neon.run.length + " tasks do not match " + V2_NEON_TASKS.file);
  }
  for (const t of spec.run) {
    if (base.strata?.[t] && spec.strata?.[t] !== base.strata[t]) {
      pinErr(V2_ASTRA_TASKS.file + " stratum for " + t + " (" + spec.strata?.[t] + ") differs from " + V2_TASKS.file + " (" + base.strata[t] + ")");
    }
  }
  return spec;
}

export type ModelTaskSetRef = {
  task_set_file: string;
  task_set_sha256: string;
};
export type TaskSetRef = {
  task_set?: TaskSetId;
  task_set_file?: string | null;
  task_set_sha256?: string | null;
  model_task_sets?: Partial<Record<ModelKey, ModelTaskSetRef>> | null;
  multilang_payload_pins_file?: string | null;
  multilang_payload_pins_sha256?: string | null;
  [WEEK_DIR_SYM]?: string;
};

/** Validates and resolves the frozen MultiLang payload-digest pin file for a week or pilot (either embedded
 *  payload_digests in the frozen manifest or an archived --multilang-payload-pins file pinned in week.json /
 *  pilot-task-set.json). Never falls back to uncoordinated per-part environment variables. */
export function resolveMultiLangPins(ts: TaskSetSpec, ref: TaskSetRef | null, baseDir?: string): { file: string; sha256: string } | undefined {
  if (ts.harnessTaskSet !== "swerebench-multilang") return undefined;
  if (ts.payloadDigests && ts.file && ts.sha256) {
    if (ref?.multilang_payload_pins_sha256 && ref.multilang_payload_pins_sha256 !== ts.sha256) {
      pinErr("multilang_payload_pins_sha256 " + ref.multilang_payload_pins_sha256 + " conflicts with embedded manifest payload_digests sha256 " + ts.sha256);
    }
    return { file: ts.file, sha256: ts.sha256 };
  }
  const rawFile = ref?.multilang_payload_pins_file ?? "";
  const wantSha = ref?.multilang_payload_pins_sha256 ?? "";
  if (!rawFile || !wantSha || !/^[0-9a-f]{64}$/.test(wantSha)) {
    pinErr("swerebench-multilang requires embedded payload_digests in the task-set manifest or --multilang-payload-pins <file> frozen in week.json / pilot-task-set.json");
  }
  const dir = baseDir ?? ref?.[WEEK_DIR_SYM];
  const file = isAbsolute(rawFile) ? rawFile : dir ? join(dir, rawFile) : rawFile;
  const parsed = parseMultiLangPayloadPins(file, wantSha);
  for (const id of [...ts.run, ...ts.pilot]) {
    if (!parsed.digests.has(id)) pinErr(file + ": multilang payload pins file is missing task " + id);
  }
  return { file, sha256: parsed.sha256 };
}

/** Resolves a model slice's MultiLang payload pins against the week's shared pin source (base manifest embedded
 *  payload_digests or archived --multilang-payload-pins), validating any embedded slice payload_digests per task
 *  rather than requiring the slice manifest's file sha256 to match the shared pin file's sha256. */
export function resolveModelMultiLangPins(baseTs: TaskSetSpec, modelTs: TaskSetSpec, ref: TaskSetRef | null, baseDir?: string): { file: string; sha256: string } | undefined {
  const pins = resolveMultiLangPins(baseTs, ref, baseDir);
  if (!pins || modelTs === baseTs || !modelTs.payloadDigests) return pins;
  const shared = baseTs.payloadDigests
    ? new Map(Object.entries(baseTs.payloadDigests))
    : parseMultiLangPayloadPins(pins.file, pins.sha256).digests;
  for (const id of [...modelTs.run, ...modelTs.pilot]) {
    const want = shared.get(id), got = modelTs.payloadDigests[id];
    if (!want) pinErr(pins.file + ": shared multilang payload pins file is missing slice task " + id);
    if (got !== want) {
      pinErr((modelTs.file ?? "model slice") + ": embedded payload_digests." + id + " (" + got + ") conflicts with week's shared payload pin (" + want + ")");
    }
  }
  return pins;
}

/** Resolves a week's active task set: frozen v1 by default, or validated v2 manifest when task_set is "v2". */
export function taskSetOf(week?: TaskSetRef | null, repo = REPO, baseDir?: string, expectedParts: number = S390.parts): TaskSetSpec {
  const id: TaskSetId = week?.task_set ?? "v1";
  if (id === "v1") {
    const { run, pilot } = taskLists(repo);
    return {
      id: "v1", record: TASK_SETS.v1.record, harnessTaskSet: TASK_SETS.v1.name, area: TASK_SETS.v1.area,
      run, pilot, lookTasks: TASK_SETS.v1.lookTasks, parts: S390.parts, mddPoints: S390.mddPoints,
      maxDropped: TASK_SETS.v1.maxDropped, maxUngraded: { ...TASK_SETS.v1.maxUngraded },
    };
  }
  const rawFile = week?.task_set_file ?? process.env[WEEKLY.taskSetFileEnv] ?? "";
  if (!rawFile) pinErr("task_set " + id + " requires --task-set-file <manifest.json> (or " + WEEKLY.taskSetFileEnv + ")");
  const dir = baseDir ?? week?.[WEEK_DIR_SYM];
  const file = isAbsolute(rawFile) ? rawFile : dir ? join(dir, rawFile) : rawFile;
  const spec = loadTaskSetFile(file, repo, expectedParts);
  if (spec.id !== id) pinErr(file + ": manifest id is " + spec.id + ", not " + id);
  if (week?.task_set_sha256 && spec.sha256 !== week.task_set_sha256) pinErr(file + ": sha256 " + spec.sha256 + " does not match week.json's " + week.task_set_sha256);
  return spec;
}

/** Resolves a pilot item's task set: accepts either the week's full 3-part v2 manifest or a model's own part-count slice
 *  manifest (e.g. Neon's 1-part slice), since both carry the same 3 pilot tasks. */
export function pilotTaskSetOf(ref: TaskSetRef | null | undefined, model: ModelKey, repo = REPO, baseDir?: string): TaskSetSpec {
  const id: TaskSetId = ref?.task_set ?? "v1";
  if (id === "v1") return taskSetOf(ref, repo, baseDir);
  const rawFile = ref?.task_set_file ?? process.env[WEEKLY.taskSetFileEnv] ?? "";
  if (!rawFile) return taskSetOf(ref, repo, baseDir);
  const dir = baseDir ?? ref?.[WEEK_DIR_SYM];
  const file = isAbsolute(rawFile) ? rawFile : dir ? join(dir, rawFile) : rawFile;
  let declaredParts: unknown;
  if (existsSync(file)) {
    try { declaredParts = JSON.parse(readFileSync(file, "utf8"))?.parts; } catch { declaredParts = undefined; }
  }
  const wantParts = declaredParts === partsOf(model) ? partsOf(model) : S390.parts;
  return taskSetOf(ref, repo, baseDir, wantParts);
}

/** Resolves a model's active task set for a week: honors an archived per-model slice in week.model_task_sets[model],
 *  defaults Neon on pre-run change 9's pinned 120-task v2 manifest to pre-run change 11's 20-task stratified slice,
 *  and otherwise returns the week's base task set (keeping Opus v2 120-task and historical v1/Sol weeks intact). */
export function taskSetForModel(week?: TaskSetRef | null, model: ModelKey = "opus", repo = REPO, baseDir?: string): TaskSetSpec {
  const base = taskSetOf(week, repo, baseDir);
  const override = week?.model_task_sets?.[model];
  if (override) {
    if (!override.task_set_file || typeof override.task_set_file !== "string") {
      pinErr("week.json model_task_sets." + model + " is missing task_set_file");
    }
    if (!override.task_set_sha256 || !/^[0-9a-f]{64}$/.test(override.task_set_sha256)) {
      pinErr("week.json model_task_sets." + model + " is missing a valid 64-hex task_set_sha256");
    }
    const dir = baseDir ?? week?.[WEEK_DIR_SYM];
    const file = isAbsolute(override.task_set_file) ? override.task_set_file : dir ? join(dir, override.task_set_file) : override.task_set_file;
    const spec = loadTaskSetFile(file, repo, partsOf(model), model);
    if (spec.id !== base.id) pinErr(file + ": model slice id is " + spec.id + ", not " + base.id);
    if (spec.harnessTaskSet !== base.harnessTaskSet) pinErr(file + ": model slice harness_task_set is " + spec.harnessTaskSet + ", not " + base.harnessTaskSet);
    if (spec.sha256 !== override.task_set_sha256) pinErr(file + ": sha256 " + spec.sha256 + " does not match week.json's " + override.task_set_sha256);
    const baseRun = new Set(base.run), basePilot = new Set(base.pilot);
    const strayRun = spec.run.filter((t) => !baseRun.has(t));
    if (strayRun.length) pinErr(file + ": model slice contains run task(s) outside the week's base run list: " + strayRun.slice(0, 3).join(", "));
    const strayPilot = spec.pilot.filter((t) => !basePilot.has(t));
    if (strayPilot.length) pinErr(file + ": model slice contains pilot task(s) outside the week's base pilot list: " + strayPilot.slice(0, 3).join(", "));
    for (const t of spec.run) {
      if (base.strata?.[t] && spec.strata?.[t] && spec.strata[t] !== base.strata[t]) {
        pinErr(file + ": model slice stratum for " + t + " (" + spec.strata[t] + ") differs from base (" + base.strata[t] + ")");
      }
    }
    return spec;
  }
  if (model === "neon" && base.id === "v2" && base.sha256 === V2_TASKS.sha256) {
    return pinnedV2NeonTaskSet(repo);
  }
  if (model === "astra" && base.id === "v2" && base.sha256 === V2_TASKS.sha256) {
    return pinnedV2AstraTaskSet(repo);
  }
  return base;
}

/** Splits kept tasks into parts in run order (S390 default: 3 parts of 44, 43 and 43). */
export function partTasks(run: string[], parts: number = S390.parts): string[][] {
  const base = Math.floor(run.length / parts), extra = run.length % parts, out: string[][] = [];
  for (let i = 0, at = 0; i < parts; i++) { const n = base + (i < extra ? 1 : 0); out.push(run.slice(at, at + n)); at += n; }
  return out.filter((x) => x.length);
}

/** A week's part k, as its own item: item 1 runs the smoke (the pilot tasks on the candidate) first. Each part is three jobs
 *  in turn, so that every task's three candidate and three stable sessions and its none session sit in one part: job 1 runs
 *  all three arms interleaved, jobs 2 and 3 the candidate and stable. Each job's task and arm order is L1's seeded() from the
 *  week's seed. The pilot: its three tasks on every arm, in one job. */
export function weekPlan(item: string, run: string[], pilot: string[], dropped: string[], seed: number, lookTasks?: number): PartPlan[] {
  const m = modelOfItem(item), name = (p: string) => partNameOf(m, p), arms = labelsOf(m), c = labelOf(m, "candidate"), s = labelOf(m, "stable");
  const part = (p: string, rects: { tasks: string[]; arms: string[]; attempts: number }[]): PartPlan => ({ name: name(p), prefix: prefixOf(item, name(p)), rects: seeded(rects, seed) });
  if (isPilot(item)) return [part("pilot", [{ tasks: pilot, arms, attempts: 1 }])];
  const k = partOf(item);
  const pairArms = m === "astra" ? arms : [c, s];
  const smokeArms = m === "astra" ? arms : [c];
  const counted = (p: string, tasks: string[]) => part(p, [
    { tasks, arms, attempts: 1 }, { tasks, arms: pairArms, attempts: 1 }, { tasks, arms: pairArms, attempts: 1 },
  ]);
  if (partsOf(m) === 1) {
    const half = lookTasks ?? Math.floor(run.length / 2);
    const first = run.slice(0, half).filter((t) => !dropped.includes(t));
    const second = run.slice(half).filter((t) => !dropped.includes(t));
    if (!first.length && !second.length) usage("part " + k + " holds no task");
    return [
      part("smoke", [{ tasks: pilot, arms: smokeArms, attempts: 1 }]),
      ...(first.length ? [counted("s390-1", first)] : []),
      ...(second.length ? [counted("s390-2", second)] : []),
    ];
  }
  const tasks = partTasks(run.filter((t) => !dropped.includes(t)), partsOf(m))[k - 1] ?? usage("part " + k + " holds no task");
  return [...(k === 1 ? [part("smoke", [{ tasks: pilot, arms: smokeArms, attempts: 1 }])] : []), counted("s390-" + k, tasks)];
}
export const sessionsOf = (p: PartPlan) => [...plannedCells(p).values()].reduce((a, b) => a + b, 0);
export function partProjection(p: PartPlan) {
  let model = 0;
  for (const [cell, n] of plannedCells(p)) { const a = armOfLabel(cell.split("\t")[1]!) ?? usage("a planned cell has arm " + cell.split("\t")[1]); model += toMicros(n * MODELS[a.model].rates[a.arm]); }
  const sessions = sessionsOf(p), first = armOfLabel(p.rects[0]?.arms[0] ?? "") ?? usage("part " + p.name + " plans no weekly arm");
  return { sessions, model, vm: toMicros(Math.max(1, Math.ceil((sessions * MODELS[first.model].vmHoursPerSession) / Number(L1.vm.reserveHours))) * blockUsd) };
}
/** What a model's own pilot already spent of the limit of the week an item belongs to (PILOT_SPENT). A re-measure's item names
 *  the day it runs, not the week it measures, so one run in the pilots' week or later gives up the same amount. */
function pilotSpent(item: string, m: ModelKey) {
  partOf(item);
  const [, date, again] = /^ws-(\d{4}-\d{2}-\d{2})(-r\d+)?/.exec(item)!, week = isoWeek(date!).label;
  return Object.entries(PILOT_SPENT).reduce((x, [w, spent]) => x + (w === week || (again && w < week) ? (spent[m] ?? 0) : 0), 0);
}
export const capOf = (item: string) => (isPilot(item) ? PILOTS[modelOfItem(item)].capUsd : PART_CAPS[modelOfItem(item)][partOf(item) - 1]! - (partOf(item) === 1 ? pilotSpent(item, modelOfItem(item)) : 0));
export const concurrentOf = (item: string) => (isPilot(item) ? PILOTS[modelOfItem(item)].concurrent : MODELS[modelOfItem(item)].concurrent);
const allowanceOf = (item: string) => MODELS[modelOfItem(item)].allowanceUsd;
const parallelUsd = (item: string, parts: PartPlan[]) => Math.min(concurrentOf(item), Math.max(0, ...parts.map(sessionsOf))) * allowanceOf(item);
/** Expected model spend at the planning rates, the open-session reserve and the VM share, against the item's cap. */
export function projection(item: string, parts: PartPlan[]) {
  const proj = parts.map(partProjection), expected = fromMicros(proj.reduce((x, p) => x + p.model, 0));
  const vm = fromMicros(proj.reduce((x, p) => x + p.vm, 0)) + hostTtlHours(parts.length) * L1.host.usdPerHour;
  return { sessions: proj.reduce((x, p) => x + p.sessions, 0), expected, parallel: parallelUsd(item, parts), vm, cap: capOf(item) };
}

export type WeekState = { series?: number; comparison?: Comparison; date: string; base: string; seed: number; candidate: string; stable: string; stable_tag: string; dropped: string[]; models?: ModelKey[]; sol_effort?: string | null; task_set?: TaskSetId; task_set_file?: string | null; task_set_sha256?: string | null; model_task_sets?: Partial<Record<ModelKey, ModelTaskSetRef>> | null; multilang_payload_pins_file?: string | null; multilang_payload_pins_sha256?: string | null; [WEEK_DIR_SYM]?: string };
/** The models a week runs: those resolve recorded, Opus alone for a week resolved before pre-run change 6. */
export const modelsOf = (w: { models?: ModelKey[] } | null) => w?.models ?? (["opus"] as ModelKey[]);
/** Sol's pinned effort for a week: sol_effort recorded at resolve, "low" for historical weeks resolved before sol_effort existed, or MODELS.sol.effort when no week is given. */
export const solEffortOf = (w: { sol_effort?: string | null } | null) => (w === null ? MODELS.sol.effort : (w.sol_effort ?? "low"));
/** The unified weekly prepare step (unpinned eval-subject-immune weekly agents + dynamic proxy.json) and static route map for host-up key selection. */
export const WEEKLY_PREPARE = join(REPO, "lanes/weekly-stable/prepare-run.ts");
export const WEEKLY_PROXY_ROUTES = join(REPO, "lanes/weekly-stable/proxy-routes.json");
export const SOL_PREPARE = WEEKLY_PREPARE;
export const SOL_PROXY = WEEKLY_PROXY_ROUTES;
export function profileFor(item: string, week: WeekState | null, repo = REPO, baseDir?: string, pilotTaskSet?: TaskSetRef | null): Profile {
  const ref = week ?? pilotTaskSet ?? null;
  const m = modelOfItem(item), M = MODELS[m];
  const baseTs = isPilot(item) ? pilotTaskSetOf(ref, m, repo, baseDir) : taskSetOf(ref, repo, baseDir);
  const ts = isPilot(item) ? baseTs : taskSetForModel(ref, m, repo, baseDir);
  const seed = week?.seed ?? weekSeed(new Date().toISOString().slice(0, 10));
  const series = seriesOf(week);
  const def: ItemDef = { capUsd: capOf(item), taskSet: ts.harnessTaskSet, cells: M.cells, allowanceUsd: M.allowanceUsd, model: modelOf(m, series).id };
  const payloadPins = resolveModelMultiLangPins(baseTs, ts, ref, baseDir);
  return {
    items: { [item]: def },
    armSpecs: Object.fromEntries(armNamesOf(m).map((a) => [labelOf(m, a), specOf(m, a)])),
    tars: armNamesOf(m).map((a) => tarNameOf(m, a)),
    prepareRun: WEEKLY_PREPARE,
    proxyConfig: WEEKLY_PROXY_ROUTES,
    armManifests: WEEKLY.armManifests,
    hostRoot: WEEKLY.hostRoot,
    ledgerPort: WEEKLY.ledgerPort,
    seed,
    concurrent: concurrentOf(item),
    taskSetup: m === "astra" ? ASTRA_TASK_SETUP : TASK_SETUP,
    ...(m === "astra" ? { vmSize: ASTRA_VM_SIZE } : {}),
    ...(payloadPins ? { payloadPins } : {}),
    attempt2: { skip: () => null, owed: (runs) => owedReruns(runs, m === "sol" ? solEffortOf(week) : m === "astra" ? MODELS.astra.effort : undefined) },
    parts: (name, _frozen, inputs) => {
      for (const dir of [PREREG, CHANGE1, ...(m === "sol" || m === "astra" ? [CHANGE6] : []), ...(m === "neon" || m === "astra" || ts.id === "v2" ? [CHANGE9] : []), ...(m === "neon" ? [CHANGE11] : []), ...(m === "astra" ? [ASTRA_PREREG] : []), ...(series >= 2 ? [CHANGE12] : []), ...(week?.comparison ? [CHANGE13] : [])]) for (const [f, d] of frontMatterDigests(readFileSync(join(repo, dir, "README.md"), "utf8"))) inputs[dir.split("/").pop() + "/" + f] = d;
      if (week) {
        inputs["week:candidate"] = week.candidate; inputs["week:stable"] = week.stable; inputs["week:dropped"] = week.dropped.join(",") || "-";
      }
      if (ts.id !== "v1") { inputs["week:task_set"] = ts.record; if (ts.sha256) inputs["week:task_set_sha256"] = ts.sha256; }
      if (payloadPins) inputs["week:multilang_payload_pins_sha256"] = payloadPins.sha256;
      return weekPlan(name, ts.run, ts.pilot, week?.dropped ?? [], seed, ts.lookTasks);
    },
  };
}
/** Lightweight profile for attach, recover, and host-down that never reads external task-set manifests so teardown and salvage stay resilient if a source file moves. */
export function teardownProfileFor(item: string, planTaskSet?: string, week: WeekState | null = null): Profile {
  const m = modelOfItem(item), M = MODELS[m];
  const taskSet: HarnessTaskSet = isHarnessTaskSet(planTaskSet ?? "") ? (planTaskSet as HarnessTaskSet) : TASK_SET.name;
  const def: ItemDef = { capUsd: capOf(item), taskSet, cells: M.cells, allowanceUsd: M.allowanceUsd, model: modelOf(m, seriesOf(week)).id };
  return {
    items: { [item]: def },
    armSpecs: Object.fromEntries(armNamesOf(m).map((a) => [labelOf(m, a), specOf(m, a)])),
    tars: armNamesOf(m).map((a) => tarNameOf(m, a)),
    prepareRun: WEEKLY_PREPARE,
    proxyConfig: WEEKLY_PROXY_ROUTES,
    armManifests: WEEKLY.armManifests,
    hostRoot: WEEKLY.hostRoot,
    ledgerPort: WEEKLY.ledgerPort,
    seed: 0,
    concurrent: concurrentOf(item),
    taskSetup: m === "astra" ? ASTRA_TASK_SETUP : TASK_SETUP,
    ...(m === "astra" ? { vmSize: ASTRA_VM_SIZE } : {}),
    attempt2: { skip: () => null, owed: (runs) => owedReruns(runs) },
    parts: () => usage("teardown profile cannot plan parts"),
  };
}
let owedReruns: (runs: { part: string; dir: string }[], expectedEffort?: string) => { owed: { task: string; arm: string; reason: string }[]; rects: ReturnType<typeof relaunchRects> } = () => ({ owed: [], rects: [] });
/** read.ts registers the rerun rule here (an infrastructure session reruns once), so plan.ts holds no table code. */
export const setOwedReruns = (f: typeof owedReruns) => { owedReruns = f; };

// ---- Money: the approval row, the item totals and the launch guard.
export function approve(path: string, item: string, capUsd: number, by: string) {
  if (!by.trim()) usage("weekly approve: --approved-by names who recorded the cap");
  if (toMicros(capUsd) !== toMicros(capOf(item))) usage("refused: " + item + "'s recorded cap is $" + capOf(item) + ", not $" + capUsd);
  if (readRows(path).length) usage("refused: " + path + " already holds rows; an item's ledger starts with its approval row");
  const m = modelOfItem(item), wing = m === "sol" ? "Sol " : m === "neon" ? "Neon " : m === "astra" ? "Astra " : "";
  const pilotSource = m === "sol"
    ? "Sol's one-time pilot's $" + PILOTS.sol.capUsd + " cap (pre-run change 6)"
    : m === "neon"
      ? "Neon's one-time pilot's $" + PILOTS.neon.capUsd + " cap (OpenRouter google-vertex/global, pre-run change 11)"
      : m === "astra"
        ? "Astra's one-time pilot's $" + PILOTS.astra.capUsd + " cap (Codex CLI 0.170.0 with model_catalog_gpt63.json)"
        : "the one-time pilot's $" + PILOTS.opus.capUsd + " cap (pre-run change 3)";
  new Ledger(path, item).approve(capUsd, { approved_by: by, source: isPilot(item) ? "weekly stable number: " + pilotSource : "weekly stable number: " + wing + "part " + partOf(item) + "'s share of the week's $" + (wingPaid(m) - pilotSpent(item, m)) + " " + wing + "paid cap" });
  itemCheck(readRows(path), item, capOf(item));
}
const VM_ID = /(^|\/)vm(-\d+)?$|^host-\d+$/;
export function totals(rows: Row[], item: string) {
  const t = { cap: toMicros(capOf(item)), settled: 0, open: 0, openIds: [] as string[], done: rows.some((r) => r.kind === "note" && r.id === "done"), vmSettled: 0, vmOpen: 0, hostOpen: false };
  if (!rows.length) return t;
  const approval = rows.find((r) => r.kind === "approval");
  if (!approval || approval.item !== item || approval.usd_micros !== t.cap) usage("refused: the ledger for " + item + " does not open with its approval row at $" + capOf(item));
  const reserved = new Map<string, number>(), settled = new Map<string, number>();
  for (const r of rows) { if (r.kind === "reserve") reserved.set(r.id, r.usd_micros); if (r.kind === "settle") settled.set(r.id, r.usd_micros); }
  for (const [id, v] of settled) { t.settled += v; if (VM_ID.test(id)) t.vmSettled += v; }
  for (const [id, v] of reserved) { if (settled.has(id)) continue; t.open += v; t.openIds.push(id); if (VM_ID.test(id)) t.vmOpen += v; if (/^host-\d+$/.test(id)) t.hostOpen = true; }
  return t;
}
function openPreflightHoldIds(path: string, item: string, work?: string): string[] {
  const abs = resolve(path);
  const candidates = new Set<string>();
  const addSibling = (p: string) => {
    const r = resolve(p);
    candidates.add(join(dirname(r), basename(r, ".jsonl") + ".preflight.jsonl"));
    if (basename(r) === "ledger.jsonl" && basename(dirname(r)) === "host") {
      candidates.add(join(dirname(dirname(r)), "preflight", "ledger.jsonl"));
    }
  };
  addSibling(abs);
  if (work) candidates.add(join(resolve(work), "preflight", "ledger.jsonl"));
  const ptrPath = abs + ".host.json";
  if (existsSync(ptrPath)) {
    try {
      const ptr = JSON.parse(readFileSync(ptrPath, "utf8")) as { mirror?: unknown };
      if (typeof ptr.mirror === "string" && ptr.mirror.trim()) addSibling(ptr.mirror);
    } catch {}
  }
  const ledgerDir = process.env.WEEKLY_LEDGERS?.trim();
  if (ledgerDir) addSibling(join(resolve(ledgerDir), item + ".jsonl"));
  const openIds = new Set<string>();
  for (const pfPath of candidates) {
    if (!existsSync(pfPath)) continue;
    const rows = readRows(pfPath);
    const approval = rows.findLast((r) => r.kind === "approval");
    if (approval && approval.item !== item) continue;
    const reserved = new Set<string>();
    const settled = new Set<string>();
    for (const r of rows) {
      if (r.kind === "reserve") reserved.add(r.id);
      if (r.kind === "settle") settled.add(r.id);
    }
    for (const id of reserved) {
      if (!settled.has(id)) openIds.add(id);
    }
  }
  return [...openIds];
}
export function markDone(path: string, item: string, work?: string) {
  const t = totals(readRows(path), item);
  if (t.done) usage("refused: " + item + " is marked done already");
  const openPf = openPreflightHoldIds(path, item, work);
  const totalOpen = t.openIds.length + openPf.length;
  if (totalOpen) {
    const pfNote = openPf.length ? " (including " + openPf.length + " preflight hold" + (openPf.length === 1 ? "" : "s") + ")" : "";
    usage("refused: " + item + " still holds " + totalOpen + " open reservations" + pfNote + "; settle them first");
  }
  appendRow(path, { ts: new Date().toISOString(), item, kind: "note", id: "done", usd_micros: 0 });
}
/** One item's projection: its spend so far plus its unfinished parts at planned spend, the open-session reserve and the VM
 *  and host shares. The pilot's is its last pair's peak (pre-run change 3): its spend so far, the sessions before the last
 *  pair settled at expected cost, the last pair reserved at the allowance, one VM block and the host's reserve. counted is
 *  what the item adds to the week's all-in sum. A closed item (its model's build failed before ./setup) has no parts left, so
 *  it counts only what it has spent. */
function itemProjection(item: string, rows: Row[], plan: { parts: PartPlan[]; finished: string[] }, relaunching?: string, closed = false) {
  const t = totals(rows, item), left = relaunching || closed ? [] : plan.parts.filter((p) => !plan.finished.includes(p.name)), proj = left.map(partProjection);
  const host = !t.hostOpen && left.length ? toMicros(hostTtlHours(left.length) * L1.host.usdPerHour) : 0;
  const sessions = proj.reduce((x, p) => x + p.sessions, 0), pair = Math.min(concurrentOf(item), sessions);
  const lastPair = sessions ? Math.round((proj.reduce((x, p) => x + p.model, 0) * (sessions - pair)) / sessions) + toMicros(pair * allowanceOf(item)) : 0;
  const total = isPilot(item)
    ? t.settled + t.open + (left.length ? lastPair + toMicros(blockUsd) + host : 0)
    : t.settled - t.vmSettled + t.open - t.vmOpen + proj.reduce((x, p) => x + p.model, 0) + toMicros(left.length ? parallelUsd(item, left) : 0) + t.vmSettled + t.vmOpen + host + proj.reduce((x, p) => x + p.vm, 0);
  return { item, ...t, closed, total, left: left.length, counted: t.done ? t.settled : Math.max(t.settled + t.open, total) };
}
/** The launch guard. The item's projection against its cap; for a week's part, every part of the week's models plus the
 *  weekly thread's own meter against the week stop ($645 Opus alone, $1,145 Opus+Neon, $1,020 Opus+Sol, $1,520 Opus+Sol+Neon, less what a pilot already spent of that week's limit). The other items
 *  of a closed model (Sol after its build failed before ./setup, pre-run change 7) count only what they spent, since none of
 *  their parts will run. A relaunch is never refused on money: an overshoot prints OVERSHOOT for the Captain and the relaunch
 *  salvages first. Astra's own items also answer to Wing 1's $406 hard cap, which counts each Astra item at its full ledger
 *  authorization and Astra's meter (its own when given, else the whole thread's). A launch over it is refused; a relaunch
 *  over it salvages first and is refused before any VM boots (strict, run from the relaunch's beforeBoot). */
export function guard(item: string, ledgers: Record<string, Row[]>, plans: Record<string, { parts: PartPlan[]; finished: string[] }>, meterUsd: number, relaunching?: string, models: readonly ModelKey[] = ["opus"], closed: readonly ModelKey[] = [], astra: { meterUsd?: number; strict?: boolean; weekBase?: string } = {}) {
  const why: string[] = [], usd = (m: number) => "$" + fromMicros(m).toFixed(2), week = !isPilot(item), stop = weekStop(models) - (week ? models.reduce((x, m) => x + pilotSpent(item, m), 0) : 0);
  if (week && !models.includes(modelOfItem(item))) usage("refused: " + item + " is " + modelOfItem(item) + "'s, and this week runs " + models.join(" and "));
  const astraPilotBound = item === ASTRA_PILOT.item && astra.weekBase !== undefined;
  const items = week ? partItems(baseOf(item), models) : astraPilotBound ? [item, ...partItems(astra.weekBase!, ["astra"])] : [item];
  const all = items.map((i) => itemProjection(i, ledgers[i] ?? [], plans[i] ?? usage("the guard has no plan for " + i), i === item ? relaunching : undefined, i !== item && closed.includes(modelOfItem(i))));
  const own = all.find((x) => x.item === item)!;
  const astraWeek = week && models.includes("astra"), astraPilotRows = ledgers[ASTRA_PILOT.item] ?? [];
  const astraPilotTotals = (astraWeek || astraPilotBound) && astraPilotRows.length ? totals(astraPilotRows, ASTRA_PILOT.item) : null;
  const astraPilotCounted = !astraWeek && !astraPilotBound ? 0 : astraPilotTotals ? (astraPilotTotals.done ? astraPilotTotals.settled : Math.max(astraPilotTotals.settled + astraPilotTotals.open, astraPilotTotals.cap)) : toMicros(ASTRA_PILOT.capUsd);
  const astraStopBonus = astraWeek ? ASTRA_PILOT.capUsd : 0;
  const sum = all.reduce((x, i) => x + i.counted, 0) + astraPilotCounted + (week ? toMicros(meterUsd) : 0);
  if (own.done) why.push(item + " is marked done; a done item never launches again");
  const money: string[] = [];
  if (own.total > own.cap) money.push(item + "'s projection " + usd(own.total) + " passes its cap " + usd(own.cap));
  const astraMoney: string[] = [];
  if ((astraWeek && modelOfItem(item) === "astra") || astraPilotBound) {
    const astraAuthorized = all.filter((x) => modelOfItem(x.item) === "astra" && !isPilot(x.item)).reduce((x, i) => x + (i.done || i.closed ? i.counted : Math.max(i.counted, i.cap)), 0);
    const astraMeter = Math.max(toMicros(WEEK_CAPS.astra.meter), toMicros(astra.meterUsd ?? meterUsd));
    const astraAllIn = astraAuthorized + astraPilotCounted + astraMeter, astraCap = wingPaid("astra") + ASTRA_PILOT.capUsd + WEEK_CAPS.astra.meter;
    if (astraAllIn > toMicros(astraCap)) astraMoney.push("Astra all-in " + usd(astraAllIn) + " (the weekly item's ledger authorization, the standalone pilot and " + (astra.meterUsd === undefined ? "the whole weekly thread's meter; set WEEKLY_ASTRA_METER to Astra's own meter in a mixed week" : "Astra's own meter") + ") passes Wing 1's $" + astraCap + " hard cap");
  }
  if (week && sum > toMicros(stop + astraStopBonus)) money.push("all-in " + usd(sum) + ", every part with the weekly thread's meter, passes the $" + (stop + astraStopBonus) + " week stop");
  if (relaunching && !astra.strict) money.push(...astraMoney);
  else why.push(...astraMoney);
  if (!relaunching) why.push(...money);
  const over = !why.length && money.length ? ["  relaunch of " + relaunching + " runs anyway, salvage first; report to the Captain at once: " + money.join("; ")] : [];
  const lines = ["WEEKLY_LAUNCH " + (why.length ? "REFUSE" : over.length ? "OVERSHOOT" : "PASS") + " " + item + ": " + usd(own.total) + " of cap " + usd(own.cap) + " (" + own.left + " parts to run)" + (week ? "; all-in " + usd(sum) + " of $" + stop : ""), ...over,
    ...all.map((i) => "  " + i.item + (i.done ? " done" : "") + (i.closed ? " build failed, no parts left" : "") + ": settled " + usd(i.settled) + ", open " + usd(i.open) + ", counted " + usd(i.counted)), ...(week ? ["  meter " + usd(toMicros(meterUsd))] : [])];
  return { ok: !why.length, why, lines, total: own.total };
}
export const weeklyArmOf = (a: string): WeeklyArm => (isWeeklyArm(a) ? a : usage("arm " + a + " is not a weekly arm"));
