// Copyright (c) 2026 Garry Tan. MIT License.
// gstack-evals weekly <command>: the weekly stable number (lanes/weekly-stable/README.md walks a week through these in order).
// prepare, host-up, launch, attach, relaunch, rerun, recover and host-down run on L1's host and part machinery under the
// week's profile (plan.ts profileFor), with L1's exit codes; host-up, launch and relaunch pass the launch guard first.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { L1, l1Main, unsettledHostLoss, type PartPlan } from "../../quick/laneb/l1/l1.ts";
import type { FetchLike, PreflightGateReport, PreflightTarget, SelftestRunner } from "../../src/rig/preflight-gate.ts";
import { readRows, toMicros, type Row } from "../../quick/laneb/runner/ledger.ts";
import {
  enforceWeeklyPreflightGate as runMeteredWeeklyPreflight,
  preflightSiblingLedgerPath,
  readAllPreflightRowsForItem,
  WEEKLY_PREFLIGHT_PROBE_ALLOWANCE_MICROS,
  WeeklyPreflightLedger,
  weeklyPreflightSpec,
  type WeeklyPreflightOptions,
  type WeeklyPreflightReceipt,
} from "./preflight-metering.ts";
import { ARMS_DIR, armsCheck, contaminationSearch, gstackArmsOf, skillRoutingOf, tarShasOf, treesOf, writeManifests, type SkillSwitch } from "./arms.ts";
import { approve, baseOf, capOf, dirOf, guard, isoWeek, itemsOf, loadTaskSetFile, markDone, modelsOf, partItems, partNameOf, pilotTaskSetOf, pinnedV2AstraTaskSet, pinnedV2NeonTaskSet, profileFor, projection, resolveModelMultiLangPins, resolveMultiLangPins, solEffortOf, taskSetForModel, taskSetOf, teardownProfileFor, WEEK_DIR_SYM, weekBase, weekPlan, weekSeed, type ModelTaskSetRef, type TaskSetRef, type TaskSetSpec, type WeekState } from "./plan.ts";
import { armNamesOf, armOfLabel, ASTRA_PILOT, baselineArmOf, CHANGE2, CHANGE6, CHANGE9, CHANGE11, CHANGE12, CHANGE13, CLAUDE_CODE, GSTACK_ARMS, isCodexModel, isItem, isModelKey, isPilot, isTaskSetId, labelOf, MODEL_KEYS, modelOf, MODELS, modelOfItem, nameOfId, NOT_DONE, partsOf, PILOT_DUE, PILOTS, RECORD, RELEASED_SUFFIX, releasedNote, REPO, S390, SERIES, SERIES_FIRST_WEEK, seriesOf, seriesOfLabel, tarNameOf, V2_TASKS, WEEK_ITEM, weekModels, WEEKLY, WEEKLY_ARM_NAMES, type Comparison, type GstackArm, type ModelKey, type TaskSetId, type WeeklyArm } from "./pins.ts";
import { recordFinishedRun } from "../../src/feature-finding/adapter.ts";
import type { RunnerDecision } from "../../src/feature-finding/contract.ts";
import { astraContaminated, astraUnsettled, buildWeeklyTable, formatWeeklyReliabilityLines, look, ofModel, pilotCheck, reading, resultsMarkdown, smokeCheck, uniqueTrials, weekRecord, wingOf, releasedRecord, type ModelReading, type PublishedRecord, type Verdict, type WeeklyRow } from "./read.ts";
import { byWeekDesc, decide, resolveWeek, standingHold, type Decision, type Held, type Measured } from "./resolve.ts";

const usage = (m: string): never => { throw new Error("E_USAGE " + m); };
const USAGE = "usage: weekly resolve <work> [--now <iso>] [--remeasure <n> --week <YYYY-MM-DD>] [--task-set v1|v2 --task-set-file <manifest.json> [--neon-task-set-file <manifest.json>] [--astra-task-set-file <manifest.json>] [--multilang-payload-pins <pins.json>]] | build <work> [--model opus|sol|neon|astra] | arms manifest|check <work> [--model opus|sol|neon|astra] | contamination <work> [--model opus|sol|neon|astra] | plan <work> | approve --ledger <jsonl> --item <item> --usd <cap> --approved-by <who> | done --ledger <jsonl> --item <item> | guard <part-work> | prepare <part-work> --item <item> [--task-set v1|v2 --task-set-file <manifest.json> [--multilang-payload-pins <pins.json>]] | host-up|attach|recover|host-down <part-work> | launch|relaunch|rerun <part-work> --part <part> | table <config.json> <out.jsonl> [--week <work>] | smoke <table.jsonl> <work> [--model opus|sol|neon|astra] | look <table.jsonl> <work> [--model opus|sol|neon|astra] | pilot-report <table.jsonl> [--model opus|sol|neon|astra] [--work <pilot-work>] [--week <work>] [--task-set v1|v2 --task-set-file <manifest.json>] [--multilang-payload-pins <pins.json>] [--out <dir>] | report <table.jsonl> <work> --out <dir> [--stopped [sol=|neon=|astra=]HOLD|GAIN]... [--incomplete <why>]... [--flag <line>]... | record <work> --out <dir> | publish <out> [--dry-run] | page <out> <page.md>";
const LAUNCHER = ["prepare", "host-up", "launch", "attach", "relaunch", "rerun", "recover", "host-down"], GUARDED = ["host-up", "launch", "relaunch"], VM_BOOT_COMMANDS = ["host-up", "launch", "relaunch"], TEARDOWN = ["attach", "recover", "host-down"];
/** The week's published verdict as a pass or not. report and record exit 0 whatever they publish, so the exit code says nothing. */
export function weekDecision(rec: PublishedRecord): RunnerDecision {
  const ok = (v: string) => v === "GAIN" || v === "NO_CHANGE";
  const open = Object.entries({ ...rec.model_verdicts, ...rec.advisory_models }).filter(([, m]) => !ok(m.verdict));
  return {
    passed: ok(rec.verdict) && open.length === 0,
    verdict: rec.verdict,
    reasons: [...(rec.incomplete_reason ? [rec.incomplete_reason] : []), ...open.map(([id, m]) => id + " " + m.verdict + (m.incomplete_reason ? ": " + m.incomplete_reason : "")), ...rec.flags],
  };
}
/** The commands that can start paid work; after a STOP only attach, recover and host-down run (pre-run change 4 section 4). */
export const PAID = ["prepare", "host-up", "launch", "relaunch", "rerun"];
const LOOK_ROWS = "look-rows.jsonl";
const PILOT_TASK_SET = "pilot-task-set.json";
const ARCHIVED_TASK_SET = "task-set.json";
const ARCHIVED_NEON_TASK_SET = "task-set-neon.json";
const ARCHIVED_ASTRA_TASK_SET = "task-set-astra.json";
const ARCHIVED_MULTILANG_PINS = "multilang-payload-pins.json";
const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));
/** Writes a temp file beside p, flushes it to disk, then renames it over p, so a crash leaves p whole: the old or the new. */
export function writeJson(p: string, v: unknown) {
  const tmp = p + "." + process.pid + ".tmp", fd = openSync(tmp, "w");
  try { writeFileSync(fd, JSON.stringify(v, null, 2) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, p);
}
export type GhRun = (args: string[]) => { status: number | null; stdout: string; stderr: string };
const gh: GhRun = (args) => spawnSync("gh", args, { encoding: "utf8", maxBuffer: 64 << 20 });

/** One model's state in a week: its arms check (including recorded skill_routing switches), its smoke and its look.
 *  Opus sits at the top of week.json; Sol sits under sol; Neon sits under neon. */
export type ModelState = {
  smoke: { rig: string[]; flag: string | null; detail: string[] } | null;
  /** The arms check that passed for this week, with each arm's tar digest and recorded skill_routing switch. */
  arms?: { pass: true; tars: Record<WeeklyArm, string>; skill_routing?: Record<GstackArm, SkillSwitch | null> } | null;
  /** The look, recorded the one time it ran, with its tasks' rows frozen in a file beside week.json and that file's sha256. */
  look?: { stop: "HOLD" | "GAIN" | null; at: string; rows?: string; rows_sha256?: string } | null;
};
export type WeekFile = WeekState & ModelState & {
  week_of?: string | null; start: string; decision: Decision; held: Held | null;
  /** Arm tar labels whose own ./setup failed: candidate or stable for Claude Code (Opus/Neon), cx-candidate or cx-stable for Sol. */
  setup_failed: string[];
  /** Sol arm labels whose Codex build failed in its pulls and downloads before gstack's ./setup (a Codex npm or base-image
   *  outage): a final state for the week, so Sol is INCOMPLETE, builds nothing more, runs nothing paid, and no gate waits for
   *  its trees. */
  build_failed?: string[];
  /** Each arm tar label `build` started this week, the arms folder it built in, and whether its script finished with a tar. */
  builds?: Record<string, { state: "started" | "built"; dir: string }>;
  contamination: Record<string, string[]> | null;
  /** The arm tar labels whose built trees the contamination search read; a week.json from before this field searched Opus's. */
  contamination_searched?: string[];
  sol?: ModelState;
  neon?: ModelState;
  astra?: ModelState;
  astra_effort?: string | null;
};
export const stateOf = (w: WeekFile, m: ModelKey): ModelState =>
  m === "opus"
    ? w
    : m === "sol"
      ? (w.sol ??= { smoke: null, arms: null, look: null })
      : m === "neon"
        ? (w.neon ??= { smoke: null, arms: null, look: null })
        : (w.astra ??= { smoke: null, arms: null, look: null });
const lookRowsFile = (m: ModelKey) => (m === "opus" ? LOOK_ROWS : "look-rows-" + m + ".jsonl");
/** The model a command names with --model, Opus when it names none. */
const modelOpt = (v: string | undefined): ModelKey => (v === undefined ? "opus" : isModelKey(v) ? v : usage("--model is opus, sol, neon or astra, not " + v));
const modelBanner = (m: ModelKey) => (m === "opus" ? "" : m.toUpperCase() + " ");
const modelTitle = (m: ModelKey) => (m === "sol" ? "Sol" : m === "neon" ? "Neon" : m === "astra" ? "Astra" : "Opus");
const modelFlag = (m: ModelKey) => (m === "opus" ? "" : " --model " + m);
const weekFile = (work: string) => join(work, "week.json");
/** One model's read-modify-write of week.json under an exclusive lock, so concurrent model commands never erase each other's state. */
export function withWeek<T>(work: string, fn: (w: WeekFile) => T): T {
  const lock = weekFile(work) + ".lock";
  let fd: number | undefined;
  for (let i = 0; i < 100 && fd === undefined; i++) { try { fd = openSync(lock, "wx"); } catch { Bun.sleepSync(100); } }
  if (fd === undefined) return usage(lock + " is held by another weekly command; if none is running, remove it and rerun");
  try { const w = readWeek(work), r = fn(w); writeJson(weekFile(work), w); return r; } finally { closeSync(fd); rmSync(lock, { force: true }); }
}
export const readWeek = (work: string): WeekFile => {
  if (!existsSync(weekFile(work))) usage(work + " has no week.json; run weekly resolve first");
  const w = readJson(weekFile(work)) as WeekFile;
  Object.defineProperty(w, WEEK_DIR_SYM, { value: work, enumerable: false, configurable: true });
  return w;
};
function readPilotTaskSet(work: string): TaskSetRef | null {
  const p = join(work, PILOT_TASK_SET);
  if (!existsSync(p)) return null;
  const ref = readJson(p) as TaskSetRef;
  Object.defineProperty(ref, WEEK_DIR_SYM, { value: work, enumerable: false, configurable: true });
  return ref;
}
function stripFlags(argv: string[], names: readonly string[]): string[] {
  const flags = new Set(names.map((n) => "--" + n)), out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (flags.has(argv[i]!)) { i++; continue; }
    out.push(argv[i]!);
  }
  return out;
}
const shasOf = (w: WeekFile): Record<GstackArm, string> => ({ candidate: w.candidate, stable: w.stable });
/** A model's part work dirs beside week.json: p1..p3 for Opus, s1..s3 for Sol, n1 for Neon (pre-run change 11). */
const partDirs = (m: ModelKey) => Array.from({ length: partsOf(m) }, (_, i) => MODELS[m].dir + (i + 1));
const VERDICTS = ["HOLD", "GAIN", "NO_CHANGE", "INCOMPLETE"], RELEASED_VERDICTS = ["REGRESSION", ...VERDICTS.slice(1)], RELEASE_LIMIT = "1000";
/** Whether a failed arm tar label belongs to model m's active gstack arms (Astra only uses cx-candidate, never cx-stable). */
const tarMatchesModel = (label: string, m: ModelKey) => gstackArmsOf(m).some((a) => tarNameOf(m, a) === label);
/** Whether model m's Codex arm build failed before ./setup this week (scoped to m's active tars). */
const codexBuildFailed = (w: WeekFile, m: ModelKey) => isCodexModel(m) && (w.build_failed ?? []).some((x) => tarMatchesModel(x, m));
/** Why a part's plan.json can't launch: prepare froze its tasks from week.json's dropped list as week:dropped, and the list
 *  in week.json now differs, so a contamination search changed it after that prepare read it. */
export function planDroppedGate(plan: { item?: string; parts?: { name: string }[]; inputs?: Record<string, string> }, w: WeekFile, work: string): string[] {
  const got = plan.inputs?.["week:dropped"], want = w.dropped.join(",") || "-";
  if (got === want) return [];
  const made = [join(work, "plan.json"), ...(plan.parts ?? []).map((p) => join(work, p.name))];
  const next = existsSync(join(work, "host")) ? "this part has had a host, so keep its plan.json and take it to the Captain" : "no host has come up for this part, so delete what prepare made (" + made.join(", ") + ") and run weekly prepare " + work + " --item " + (plan.item ?? "<item>") + " again";
  return [(got === undefined ? "plan.json records no week:dropped, so its tasks can't be checked against week.json" : "plan.json was prepared with dropped tasks " + got + ", and week.json now drops " + want) + "; " + next];
}

/** Verifies that a swerebench-multilang part's plan.json recorded the exact frozen payload-pin sha256 from week.json. */
export function planPinsGate(plan: { task_set?: string; inputs?: Record<string, string> }, w: WeekFile, weekDir?: string): string[] {
  const ts = taskSetOf(w, REPO, weekDir);
  if (ts.harnessTaskSet !== "swerebench-multilang" && plan.task_set !== "swerebench-multilang") return [];
  const want = w.multilang_payload_pins_sha256 ?? (ts.payloadDigests ? ts.sha256 : null);
  const got = plan.inputs?.["week:multilang_payload_pins_sha256"];
  if (!want) return ["week.json has no frozen multilang_payload_pins_sha256 for this swerebench-multilang week"];
  if (!got) return ["plan.json records no week:multilang_payload_pins_sha256, so its payload pins can't be checked against week.json"];
  if (got !== want) return ["plan.json was prepared with multilang payload pins " + got + ", not week.json's frozen " + want];
  return [];
}

/** The arm tar labels the contamination search has read for this week. */
export const searchedLabels = (w: WeekFile): string[] => w.contamination_searched ?? (w.contamination === null ? [] : GSTACK_ARMS.map((a) => labelOf("opus", a)));
/** Why the contamination search does not cover the week: it never ran, or it never read one of these models' gstack trees
 *  whose ./setup did not fail. Opus and Neon share Claude Code's trees (candidate, stable), so each tree is checked once. */
export function contaminationGate(w: WeekFile, models: readonly ModelKey[]): string[] {
  if (w.contamination === null) return ["the contamination search has not run; run weekly contamination"];
  const seen = new Set<string>(), out: string[] = [];
  for (const model of models.filter((m) => !codexBuildFailed(w, m))) {
    const tars = gstackArmsOf(model).map((a) => tarNameOf(model, a));
    const key = tars.join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    const missing = tars.filter((l) => !w.setup_failed.includes(l) && !searchedLabels(w).includes(l));
    if (missing.length) out.push("the contamination search never read " + missing.join(" and ") + "; run weekly contamination" + (isCodexModel(model) ? " --model " + model : ""));
  }
  return out;
}
/** What a paid command on a week's part work dir (p1..p3 Opus, s1..s3 Sol, n1..n3 Neon) needs first: no STOP recorded for
 *  its model; its model's arms check and the contamination search; and its model's smoke with no rig failure, except for part
 *  1's prepare and host-up and its smoke parts, which the smoke itself needs. */
export function paidGate(w: WeekFile, cmd: string, workPart: string, part?: string, model: ModelKey = "opus"): string[] {
  const st = stateOf(w, model), flag = modelFlag(model), baseTs = taskSetOf(w), ts = taskSetForModel(w, model);
  const runSet = new Set(ts.run), modelDropped = w.dropped.filter((t) => runSet.has(t));
  if (codexBuildFailed(w, model)) return [modelTitle(model) + "'s arm build failed before ./setup for " + (w.build_failed ?? []).filter((x) => tarMatchesModel(x, model)).join(" and ") + " (BUILD_FAILED), a final state for the week, so " + modelTitle(model) + " runs nothing paid"];
  if (st.look?.stop) return [(model === "opus" ? "the " : modelTitle(model) + "'s ") + "look stopped for " + stopWord(w, st.look.stop) + " at " + st.look.at + "; after a STOP only attach, recover and host-down run"];
  const why: string[] = [];
  if (!st.arms?.pass) why.push("the arms check has not passed for this week; run weekly arms check" + flag);
  why.push(...contaminationGate(w, [...new Set([...modelsOf(w), model])]));
  if (modelDropped.length > ts.maxDropped) why.push("the contamination search dropped " + modelDropped.length + " tasks, more than " + ts.maxDropped + ", so " + (ts.run.length < baseTs.run.length ? modelTitle(model) : "the week") + " is INCOMPLETE and runs nothing paid");
  const counted = workPart !== MODELS[model].dir + "1" || ((cmd === "launch" || cmd === "relaunch" || cmd === "rerun") && !(part ?? "").startsWith(partNameOf(model, "smoke")));
  if (counted && (!st.smoke || st.smoke.rig.length)) why.push(st.smoke ? "the smoke failed for a rig reason, so no counted part runs" : "the smoke has not been read; run weekly smoke" + flag + " first");
  const secondHalf = partsOf(model) === 1 && (cmd === "launch" || cmd === "relaunch" || cmd === "rerun") && (part ?? "").startsWith(partNameOf(model, "s390-2"));
  if (secondHalf && !st.look) why.push("the half-N interim look has not been read; run weekly look" + flag + " after " + partNameOf(model, "s390-1") + " first");
  return why;
}
/** The smoke's reading, with a session that isn't this week's counted as a rig failure. */
export function weekSmoke(w: WeekFile, rows: WeeklyRow[], tars: Parameters<typeof smokeCheck>[1], tasks: string[], m: ModelKey, routing?: Parameters<typeof smokeCheck>[4]) {
  const s = smokeCheck(rows, tars, tasks, m, routing);
  return { ...s, rig: [...s.rig, ...sessionGate(w, rows.filter((r) => tasks.includes(r.task)), m)] };
}
/** Each arm's mean cost per session beside the rate the week was sized at. A warning only: three sessions are a rough signal. */
export function costLines(rows: WeeklyRow[], m: ModelKey): string[] {
  return armNamesOf(m).flatMap((arm) => {
    const paid = ofModel(rows, m).filter((r) => r.arm === arm && typeof r.cost_usd === "number"), plan = MODELS[m].rates[arm];
    if (!paid.length) return [];
    const mean = paid.reduce((x, r) => x + r.cost_usd!, 0) / paid.length;
    return ["COST " + modelBanner(m) + arm + ": $" + mean.toFixed(2) + " a session over " + paid.length + ", planned $" + plan.toFixed(2) + (mean > 1.25 * plan ? "; WARNING: over 1.25 times the plan, so the parts may stop at their caps with no verdict. Take it to the Captain before launching them" : "")];
  });
}
/** The weekly thread's meter: {as_of, usd}, read no more than an hour after as_of. */
export function meterReading(file: string, now: number): number {
  const m = readJson(file), at = Date.parse(m?.as_of);
  if (!Number.isFinite(at)) return usage("weekly launch guard: the meter file needs as_of, the ISO time cost.dollars was read");
  if (at > now + 5 * 60_000) return usage("weekly launch guard: the meter's as_of " + m.as_of + " is in the future");
  if (now - at > WEEKLY.meterMaxAgeMinutes * 60_000) return usage("weekly launch guard: the meter reading from " + m.as_of + " is older than " + WEEKLY.meterMaxAgeMinutes + " minutes; rewrite it from cost.dollars");
  if (typeof m.usd !== "number" || !(m.usd >= 0)) return usage("weekly launch guard: the meter file needs usd, a number of at least 0");
  return m.usd;
}
/** The tasks a report counts and their rows: the run's tasks less those dropped, only the look's after a stop; the smoke's
 *  sessions and dropped tasks never count. */
export function reportRows(w: WeekFile, rows: WeeklyRow[], stopped: "HOLD" | "GAIN" | undefined, model: ModelKey = "opus") {
  const ts = taskSetForModel(w, model), kept = ts.run.slice(0, stopped ? ts.lookTasks : ts.run.length).filter((t) => !w.dropped.includes(t));
  return { kept, rows: ofModel(rows, model).filter((r) => kept.includes(r.task)) };
}
export function multiLangPinGate(w: WeekFile, rows: WeeklyRow[]): string[] {
  const why: string[] = [];
  const ts = taskSetOf(w);
  if (ts.harnessTaskSet !== "swerebench-multilang") return why;
  if (w.multilang_payload_pins_sha256 && ts.payloadDigests && ts.sha256 && w.multilang_payload_pins_sha256 !== ts.sha256) {
    why.push("week.json multilang_payload_pins_sha256 " + w.multilang_payload_pins_sha256 + " conflicts with embedded manifest payload_digests sha256 " + ts.sha256);
  }
  const wantPins = w.multilang_payload_pins_sha256 ?? (ts.payloadDigests ? ts.sha256 : null);
  if (!wantPins || !/^[0-9a-f]{64}$/.test(wantPins)) {
    why.push("week.json has no frozen multilang_payload_pins_sha256 for this swerebench-multilang week");
  } else {
    const wrongPins = rows.filter((r) => r.payload_pins_sha256 && r.payload_pins_sha256 !== wantPins);
    if (wrongPins.length) {
      why.push(wrongPins.length + " session" + (wrongPins.length === 1 ? "" : "s") + " ran with payload_pins_sha256 " + [...new Set(wrongPins.map((r) => r.payload_pins_sha256!))].join("/") + ", not this week's frozen " + wantPins);
    }
    const missingPins = rows.filter((r) => !r.payload_pins_sha256);
    if (missingPins.length) {
      why.push(missingPins.length + " session" + (missingPins.length === 1 ? " is" : "s are") + " missing a verified payload_pins_sha256 for this swerebench-multilang week");
    }
  }
  return why;
}
/** Why some of a model's rows aren't this week's sessions: another model, another run than this week's prepared parts, and from
 *  series 2 one that names no run, or one whose own init record names another model or Claude Code than the week pins. Neon's id is
 *  the same in both series though its context window changed, so only the run tells its sessions apart, in either direction. */
export function sessionGate(w: WeekFile, rows: WeeklyRow[], m: ModelKey): string[] {
  const why: string[] = [], mine = ofModel(rows, m), series = seriesOf(w), want = modelOf(m, series).id, count = (xs: unknown[]) => xs.length + " session" + (xs.length === 1 ? "" : "s");
  const names = (xs: (string | undefined)[]) => [...new Set(xs.map((x) => x ?? "none"))].join("/");
  const other = mine.filter((r) => r.model !== want);
  if (other.length) why.push(count(other) + " ran " + [...new Set(other.map((r) => r.model ?? "an unnamed model"))].join("/") + ", not this week's " + want + "; two models never share a table");
  const dir = (w as { [WEEK_DIR_SYM]?: string })[WEEK_DIR_SYM], runs = new Set(dir ? partDirs(m).map((p) => join(dir, p, "plan.json")).filter((f) => existsSync(f)).map((f) => readJson(f).run_id).filter((x): x is string => typeof x === "string") : []);
  const stray = mine.filter((r) => (r.run_id || (series > 1 && (runs.size || (dir && m === "neon")))) && !runs.has(r.run_id ?? ""));
  if (stray.length) why.push(count(stray) + " came from run " + names(stray.map((r) => r.run_id)) + ", which no part of this week prepared");
  if (series === 1) return why;
  const ran = mine.filter((r) => r.ran_model && r.ran_model !== want);
  if (ran.length) why.push(count(ran) + " reported running " + names(ran.map((r) => r.ran_model)) + ", not " + want);
  const pin = m === "opus" || m === "neon" ? CLAUDE_CODE[m] : null, old = pin ? mine.filter((r) => r.claude_code && r.claude_code !== pin) : [];
  if (old.length) why.push(count(old) + " reported Claude Code " + names(old.map((r) => r.claude_code)) + ", not " + pin);
  return why;
}
/** A table is this week's: the contamination search read the trees of every model in the week or the table, and every graded
 *  session ran its own model's arm tar from this week's arms check (a row of a model whose arms check never passed is refused). */
export function tableGate(w: WeekFile, rows: WeeklyRow[]): string[] {
  const why: string[] = [];
  const models = [...new Set(rows.map(wingOf))];
  why.push(...(w.contamination === null ? ["the contamination search has not run for this week"] : contaminationGate(w, [...new Set([...modelsOf(w), ...models])])));
  for (const m of models) {
    const st = stateOf(w, m), mine = ofModel(rows, m), name = m === "opus" ? "" : modelTitle(m) + "'s ";
    why.push(...sessionGate(w, rows, m));
    if (!st.arms?.pass) { why.push(m === "opus" ? "the arms check has not passed for this week" : "the table holds " + modelTitle(m) + " sessions but " + modelTitle(m) + "'s arms check has not passed for this week"); continue; }
    const off = mine.filter((r) => r.outcome === "graded" && r.tar_sha256 !== st.arms!.tars[r.arm]);
    if (off.length) why.push(off.length + " graded session" + (off.length === 1 ? "" : "s") + " ran a tar that is not this week's " + name + (off[0]!.label ?? off[0]!.arm) + " arm; the table is not this week's");
    if (isCodexModel(m)) {
      const wantEffort = m === "sol" ? solEffortOf(w) : MODELS.astra.effort, gradedCodex = mine.filter((r) => r.outcome === "graded");
      if (m === "astra") {
        const mismatches = mine.filter((r) => Boolean(r.config_mismatch) || (r.effort && r.effort !== wantEffort));
        if (mismatches.length) why.push(mismatches.length + " Astra session" + (mismatches.length === 1 ? " had" : "s had") + " a model or effort mismatch (" + (mismatches[0]!.config_mismatch ?? ("effort " + mismatches[0]!.effort + ", not this week's " + wantEffort)) + ")");
        const unsettled = mine.filter(astraUnsettled);
        if (unsettled.length) why.push(unsettled.length + " paid Astra session" + (unsettled.length === 1 ? " is" : "s are") + " missing verified proxy cost_usd settlement");
        const contam = mine.filter(astraContaminated);
        if (contam.length) why.push(contam.length + " Astra session" + (contam.length === 1 ? " failed" : "s failed") + " containment (" + contam[0]!.arm + " on " + contam[0]!.task + ")");
      } else {
        const wrongEff = gradedCodex.filter((r) => r.effort && r.effort !== wantEffort);
        if (wrongEff.length) why.push(wrongEff.length + " graded " + modelTitle(m) + " session" + (wrongEff.length === 1 ? "" : "s") + " ran at effort " + [...new Set(wrongEff.map((r) => r.effort!))].join("/") + ", not this week's " + wantEffort);
      }
      if (m === "astra" || wantEffort !== "low") {
        const missingEff = gradedCodex.filter((r) => !r.effort);
        if (missingEff.length) why.push(missingEff.length + " graded " + modelTitle(m) + " session" + (missingEff.length === 1 ? " is" : "s are") + " missing a verified effort field for this effort-" + wantEffort + " week");
      }
    }
  }
  why.push(...multiLangPinGate(w, rows));
  if (!rows.length && !w.arms?.pass) why.push("the arms check has not passed for this week");
  return why;
}
/** A look's stop as a reader sees it: a released comparison has nothing to hold. */
const stopWord = (w: WeekFile, v: "HOLD" | "GAIN") => (w.comparison && v === "HOLD" ? "REGRESSION" : v);
export function reportGate(w: WeekFile, rows: WeeklyRow[], stopped: "HOLD" | "GAIN" | undefined, model: ModelKey = "opus"): string[] {
  const why = tableGate(w, rows), st = stateOf(w, model), flag = model === "opus" ? "" : model + "=";
  if (st.look?.stop && stopped !== st.look.stop) why.push((model === "opus" ? "the " : modelTitle(model) + "'s ") + "look stopped for " + stopWord(w, st.look.stop) + " at " + st.look.at + "; report with --stopped " + flag + stopWord(w, st.look.stop));
  else if (stopped && !st.look?.stop) why.push("--stopped " + flag + stopWord(w, stopped) + " but no look recorded a stop");
  else if (stopped && !st.look?.rows_sha256) why.push("the stopped look has no frozen rows");
  return why;
}
/** Records a model's look's one reading with its frozen rows' file and digest; a look that is not ready records nothing. */
export function recordLook(st: ModelState, l: { ready: boolean; stop: "HOLD" | "GAIN" | null }, at: string, snap: { rows: string; rows_sha256: string }): boolean {
  if (st.look) return usage("the look already ran at " + st.look.at + " (" + (st.look.stop ?? "CONTINUE") + "); it runs once");
  if (!l.ready) return false;
  st.look = { stop: l.stop, at, ...snap };
  return true;
}
/** The rows a stopped report reads (pre-run change 4 section 5): the model's look's frozen file, refused if its bytes changed. */
export function frozenLookRows(work: string, w: WeekFile, model: ModelKey = "opus"): WeeklyRow[] {
  const st = stateOf(w, model), file = join(work, st.look?.rows ?? lookRowsFile(model));
  if (!existsSync(file)) return usage(file + " is missing; a stopped report reads only the look's frozen rows");
  const got = createHash("sha256").update(readFileSync(file)).digest("hex");
  if (got !== st.look?.rows_sha256) return usage(file + " has sha256 " + got + ", not the " + st.look?.rows_sha256 + " the look recorded; the look's rows are frozen");
  return rowsOf(file);
}
/** Cap stops in any of a model's part result files (W/p1..p3 Opus, W/s1..s3 Sol, W/n1 Neon, W/a1 Astra). */
export function partCapStops(work: string, model: ModelKey = "opus"): string[] {
  return partDirs(model).flatMap((p) => {
    const dir = join(work, p);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
    return readdirSync(dir).filter((f) => f.endsWith(".result.json")).sort().flatMap((f) => {
      const cap = readJson(join(dir, f)).cap_stop;
      return Array.isArray(cap) ? cap.map((c: string) => p + "/" + f.slice(0, -".result.json".length) + ": " + c) : [p + "/" + f + " has no cap_stop list, so a cap stop can't be ruled out"];
    });
  });
}
/** Each part's cap stops, each absent expected part dir or part with no result file, and what can't be settled (pre-run change 4 section 6, change 5). */
export function partProblems(work: string, model: ModelKey = "opus"): { caps: string[]; missing: string[]; unsettled: string[] } {
  const missing: string[] = [], unsettled: string[] = [];
  let expectedBase: string | null = null;
  if (existsSync(weekFile(work))) {
    try {
      const b = readJson(weekFile(work)).base;
      expectedBase = typeof b === "string" && b.trim() ? b.trim() : "";
    } catch {
      expectedBase = "";
    }
  }
  let seenBase: string | null = null;
  const dirs = partDirs(model);
  for (let idx = 0; idx < dirs.length; idx++) {
    const p = dirs[idx]!;
    const dir = join(work, p);
    if (!existsSync(dir)) { missing.push(p); continue; }
    if (!statSync(dir).isDirectory() || !existsSync(join(dir, "plan.json"))) { unsettled.push(p); continue; }
    if (unsettledHostLoss(dir)) unsettled.push(p + "/host");
    let s: ReturnType<typeof partState>;
    try { s = partState(dir); } catch { unsettled.push(p); continue; }
    if (!Array.isArray(s.parts) || s.parts.length === 0) { unsettled.push(p); continue; }
    const expectedPart = partNameOf(model, "s390-" + (idx + 1));
    const slotValid =
      WEEK_ITEM.test(s.item) &&
      isItem(s.item) &&
      modelOfItem(s.item) === model &&
      dirOf(s.item) === p &&
      (expectedBase !== null
        ? s.item === itemsOf(expectedBase, model)[idx]
        : (seenBase === null ? true : baseOf(s.item) === seenBase)) &&
      s.parts.some((y) => y.name === expectedPart);
    if (!slotValid) { unsettled.push(p); continue; }
    if (seenBase === null) seenBase = baseOf(s.item);
    for (const x of s.parts.map((y) => y.name)) {
      if (!s.finished.includes(x)) { missing.push(p + "/" + x); continue; }
      const r = readJson(join(dir, x + ".result.json"));
      if (r.cap_stop?.length) continue;
      const noTrial = (r.loss ?? []).some((l: string) => l.endsWith("so no trial started")) || (r.launch_exit === 1 && existsSync(join(dir, x, "vm-never-running")));
      if (r.unclassified?.length || (r.launch_exit === 7 && !r.salvage) || ((r.pulled !== true || r.salvage?.pulled === false) && !noTrial)) unsettled.push(p + "/" + x);
    }
  }
  return { caps: partCapStops(work, model), missing, unsettled };
}
const plural = (n: number) => n + " part" + (n === 1 ? "" : "s");
const missingReason = (missing: string[]) => (missing.length ? ["a part wrote no result (" + plural(missing.length) + "; detail in the private report)"] : []);
const unsettledReason = (unsettled: string[]) => (unsettled.length ? ["a part's records were never pulled or its ending can't be classed, so a cap stop can't be ruled out (" + plural(unsettled.length) + "; detail in the private report)"] : []);
export function capStopReason(caps: string[]): string[] {
  return caps.length ? ["a part ended at a cap stop (" + caps.length + " cap-stop line" + (caps.length === 1 ? "" : "s") + " across parts; detail in the private report)"] : [];
}
/** The release create command, with GitHub's latest pointer only on the newest week; a release list that fails or isn't JSON
 *  is an error, never an empty list. */
export function publishArgs(p: { tag: string; week: string; verdict: string }, rec: { comparison?: string; comparison_note?: string; candidate: { sha: string; tag?: string }; stable: { tag: string }; model_verdicts?: Record<string, { verdict: string }>; series?: number; not_done?: readonly string[] }, out: string, run: GhRun = gh): { args: string[] } | { error: string } {
  const list = run(["release", "list", "--repo", RECORD.repo, "--limit", RELEASE_LIMIT, "--json", "tagName"]);
  if (list.status !== 0) return { error: "gh release list failed: " + (list.stderr ?? "").trim().slice(0, 200) };
  let tags: string[];
  try { tags = (JSON.parse(list.stdout) as { tagName: string }[]).map((x) => x.tagName).filter((t) => /^weekly-\d{4}-w\d{2}/.test(t)); } catch { return { error: "gh release list did not return JSON" }; }
  if (tags.includes(p.tag)) return { error: "release " + p.tag + " exists; a published record is never edited, so a correction takes the next -r<k> tag" };
  const latest = !tags.some((t) => t.slice(0, 15) > p.tag.slice(0, 15));
  return { args: ["release", "create", p.tag, join(out, RECORD.asset), "--repo", RECORD.repo, "--title", "gstack weekly benchmark " + p.week + (rec.comparison ? ", released " + rec.candidate.tag + " against " + rec.stable.tag : "") + ": " + p.verdict, "--notes", (rec.comparison ? rec.comparison_note + " Result: " : "gstack's release candidate " + rec.candidate.sha.slice(0, 12) + " against stable " + rec.stable.tag + ", ") + notesModels(rec.model_verdicts, rec.series ?? 1) + ": " + p.verdict + ". The record is weekly.json, schema 1." + (rec.series && rec.series > 1 ? " Series " + rec.series + " starts at " + SERIES_FIRST_WEEK + " with new models, so its numbers can't be compared with earlier weeks." : "") + (rec.not_done?.length ? " Checks not done before this plan was frozen: " + rec.not_done.join("; ") + "." : ""), "--latest=" + latest] };
}

/** Why publish.json isn't this record's: a report that stopped halfway can leave an older one beside a newer record. */
export function publishMismatch(p: { tag: string; week: string; verdict: string }, rec: { week: string; verdict: string; series?: number; comparison?: string }): string | null {
  const tag = "weekly-" + rec.week.toLowerCase() + (rec.comparison ? RELEASED_SUFFIX : ""), series = rec.series ?? 1;
  if (p.week !== rec.week || p.verdict !== rec.verdict || !(p.tag === tag || (!rec.comparison && new RegExp("^" + tag + "-r\\d+$").test(p.tag)))) return "publish.json is for " + p.tag + " (" + p.week + ", " + p.verdict + "), but " + RECORD.asset + " is " + rec.week + ", " + rec.verdict + "; run weekly report again";
  return series === seriesOfLabel(rec.week) ? null : rec.week + " is a series " + seriesOfLabel(rec.week) + " week, but its record says series " + series;
}
/** The models a record names in its release notes: each model's name and, with multiple, its own verdict. */
const notesModels = (mv: Record<string, { verdict: string }> | undefined, series: number) => {
  const ks = Object.keys(mv ?? {});
  return ks.length > 1 ? ks.map((k) => nameOfId(k) + " " + mv![k]!.verdict).join(", ") + ", together" : nameOfId(ks[0] ?? modelOf("opus", series).id);
};
/** The HOLD that stands, read from every published weekly record ordered by run start (window.start), newest first. */
export function latestHold(run: GhRun = gh): { held: Held | null } | { error: string } {
  const r = publishedRecords(run);
  return "error" in r ? r : { held: r.held };
}
/** That HOLD, every weekly tag, and the two commits each published record compared. A released comparison never sets or clears a
 *  HOLD, and one that can't be read is an error only in measured, which only the next released comparison needs. */
export function publishedRecords(run: GhRun = gh): { held: Held | null; tags: string[]; measured: Measured[] | { error: string } } | { error: string } {
  const list = run(["release", "list", "--repo", RECORD.repo, "--limit", RELEASE_LIMIT, "--json", "tagName"]);
  if (list.status !== 0) return { error: "gh release list failed: " + (list.stderr ?? "").trim().slice(0, 200) };
  let listed: { tagName: string }[];
  try { listed = JSON.parse(list.stdout); } catch { return { error: "gh release list did not return JSON: " + list.stdout.trim().slice(0, 200) }; }
  type Read = { tag: string; start: number; rec: { verdict: string; week: string; candidate: { sha: string }; stable?: { sha: string } } };
  const read = (tag: string, words: string[]): Read | { error: string } => {
    const d = run(["release", "download", tag, "--repo", RECORD.repo, "-p", RECORD.asset, "-O", "-"]);
    if (d.status !== 0) return { error: "gh release download " + tag + " failed: " + (d.stderr ?? "").trim().slice(0, 200) };
    let rec;
    try { rec = JSON.parse(d.stdout); } catch { return { error: tag + "'s " + RECORD.asset + " is not JSON" }; }
    if (!words.includes(rec?.verdict)) return { error: tag + "'s verdict " + rec?.verdict + " is not " + words.slice(0, -1).join(", ") + " or " + words.at(-1) };
    const start = Date.parse(rec?.window?.start);
    return Number.isFinite(start) ? { tag, start, rec } : { error: tag + "'s window.start is not a time" };
  };
  const tags = listed.map((x) => x.tagName).filter((t) => /^weekly-\d{4}-w\d{2}(-r\d+|-released)?$/.test(t)), usual: Read[] = [], released: Read[] = [];
  let unread: { error: string } | null = null;
  for (const tag of tags) {
    const own = tag.endsWith(RELEASED_SUFFIX), r = read(tag, own ? RELEASED_VERDICTS : VERDICTS);
    if (!("error" in r)) (own ? released : usual).push(r);
    else if (own) unread ??= r;
    else return r;
  }
  return {
    held: standingHold(usual.sort((a, b) => b.start - a.start || byWeekDesc(a.tag, b.tag)).map((x) => x.rec)), tags,
    measured: unread ?? [...usual, ...released].map((x) => ({ tag: x.tag, verdict: x.rec.verdict, candidate: String(x.rec.candidate?.sha ?? ""), stable: String(x.rec.stable?.sha ?? "") })),
  };
}
function rowsOf(path: string): WeeklyRow[] { return uniqueTrials(readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)), path); }
const jsonl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");

/** A part work dir's plan, its parts with any prepared attempt 2 or relaunch, and those finished (a result written). */
function partState(work: string, relaunching?: string) {
  const plan = readJson(join(work, "plan.json")), prepared = (plan.parts as PartPlan[]).flatMap((p) => [p.name + "-a2", p.name + "-relaunch"]).map((n) => join(work, n, "l1-part.json")).filter((x) => existsSync(x)).map((x) => readJson(x) as PartPlan);
  const parts = [...plan.parts, ...prepared];
  return { item: String(plan.item), parts, finished: parts.map((p) => p.name).filter((n) => n !== relaunching && existsSync(join(work, n + ".result.json"))) };
}
const ledgerOf = (work: string, item: string, own?: string) => {
  const dir = process.env.WEEKLY_LEDGERS ?? "", mirror = join(work, "host/ledger.jsonl"), fromDir = dir ? join(dir, item + ".jsonl") : "";
  const basePath = own && existsSync(own) ? own : existsSync(mirror) ? mirror : fromDir && existsSync(fromDir) ? fromDir : null;
  const base = basePath ? readRows(basePath) : [];
  const pf = readAllPreflightRowsForItem(item, {
    work,
    itemLedgerPath: basePath,
    env: process.env,
    extra: own ? [preflightSiblingLedgerPath(own)] : [],
  });
  if (!pf.length) return base;
  if (!base.length) return [{ ts: pf[0]!.ts, item, kind: "approval" as const, id: "approval", usd_micros: toMicros(capOf(item)) }, ...pf];
  return [...base, ...pf];
};
/** The launch guard's inputs: this part's plan and ledger, each sibling part's, WEEKLY_METER and, for Astra, WEEKLY_ASTRA_METER. */
function guardWork(work: string, relaunching?: string, strictAstra = false) {
  const me = partState(work, relaunching), ledgers: Record<string, Row[]> = { [me.item]: ledgerOf(work, me.item, process.env.LEDGER) }, plans: Record<string, { parts: PartPlan[]; finished: string[] }> = { [me.item]: me };
  let meter = 0, astraMeter: number | undefined, models: ModelKey[] = [modelOfItem(me.item)];
  const buildClosed: ModelKey[] = [], contamClosed = new Set<ModelKey>();
  if (!isPilot(me.item)) {
    const w = readWeek(dirname(work)), meterFile = process.env.WEEKLY_METER ?? "";
    models = modelsOf(w);
    buildClosed.push(...models.filter((m) => codexBuildFailed(w, m)));
    if (models.includes("astra")) ledgers[ASTRA_PILOT.item] = ledgerOf(join(dirname(work), "pilot-astra"), ASTRA_PILOT.item);
    for (const m of models) {
      if (m === modelOfItem(me.item) || buildClosed.includes(m)) continue;
      const mts = taskSetForModel(w, m), runSet = new Set(mts.run);
      const dropped = w.dropped.filter((t) => runSet.has(t));
      if (dropped.length > mts.maxDropped || dropped.length >= mts.run.length) contamClosed.add(m);
    }
    if (!meterFile || !existsSync(meterFile)) usage("weekly launch guard: set WEEKLY_METER to a file {as_of, usd} written from this thread's cost.dollars");
    meter = meterReading(meterFile, Date.now());
    const astraMeterFile = process.env.WEEKLY_ASTRA_METER;
    if (modelOfItem(me.item) === "astra" && astraMeterFile) astraMeter = meterReading(astraMeterFile, Date.now());
    for (const item of partItems(baseOf(me.item), models)) {
      if (item === me.item) continue;
      const dir = join(dirname(work), dirOf(item)), im = modelOfItem(item);
      ledgers[item] = ledgerOf(dir, item);
      if (contamClosed.has(im)) {
        plans[item] = { parts: [], finished: [] };
        continue;
      }
      if (buildClosed.includes(im)) {
        plans[item] = existsSync(join(dir, "plan.json")) ? partState(dir) : { parts: [], finished: [] };
        continue;
      }
      const itemTs = taskSetForModel(w, im);
      plans[item] = existsSync(join(dir, "plan.json")) ? partState(dir) : { parts: weekPlan(item, itemTs.run, itemTs.pilot, w.dropped, w.seed, itemTs.lookTasks), finished: [] };
    }
  }
  let astraWeekBase: string | undefined;
  if (me.item === ASTRA_PILOT.item && existsSync(join(dirname(work), "week.json"))) {
    const w = readWeek(dirname(work));
    if (modelsOf(w).includes("astra")) {
      const mf = process.env.WEEKLY_ASTRA_METER ?? process.env.WEEKLY_METER ?? "";
      if (!mf || !existsSync(mf)) usage("weekly launch guard: the Astra pilot sits beside an Astra week; set WEEKLY_ASTRA_METER (or WEEKLY_METER) so Wing 1's $406 cap can be checked");
      astraMeter = meterReading(mf, Date.now());
      astraWeekBase = w.base;
      const ats = taskSetForModel(w, "astra");
      for (const item of partItems(w.base, ["astra"])) {
        const dir = join(dirname(work), dirOf(item));
        ledgers[item] = ledgerOf(dir, item);
        plans[item] = existsSync(join(dir, "plan.json")) ? partState(dir) : { parts: weekPlan(item, ats.run, ats.pilot, w.dropped, w.seed, ats.lookTasks), finished: [] };
      }
    }
  }
  const g = guard(me.item, ledgers, plans, meter, relaunching, models, buildClosed, { meterUsd: astraMeter, strict: strictAstra, weekBase: astraWeekBase });
  for (const l of g.lines) console.log(l);
  if (!g.ok) throw new Error("E_WEEKLY_LAUNCH " + me.item + ": " + g.why.join("; ") + "; take it to the Captain before launching");
}

/** The frozen eval plan a week's results are checked against, or null when its series has none for that roster. Series 1:
 *  change 11 for Opus+Neon, 9 for Opus+Sol+Neon, 6 for Opus+Sol and 2 for Opus alone. Series 2: change 12, with or without Neon,
 *  or change 13 for a released comparison. */
export function evalPlanOf(models: readonly ModelKey[], series: number, comparison?: Comparison): string | null {
  const neon = models.includes("neon"), sol = models.includes("sol");
  if (series === 1) return join(neon ? (sol ? CHANGE9 : CHANGE11) : sol ? CHANGE6 : CHANGE2, "eval-plan.md");
  return sol ? null : join(comparison ? CHANGE13 : CHANGE12, neon ? "eval-plan.md" : "eval-plan-opus.md");
}
/** Why a week's tasks aren't the ones its series 2 eval plan describes: pre-run change 9's 120 for Opus and change 11's 20 for Neon. */
export function planTasksProblem(models: readonly ModelKey[], ts: TaskSetSpec, neon: TaskSetSpec | null): string | null {
  const same = (a: TaskSetSpec, b: TaskSetSpec) => a.run.join() === b.run.join() && a.pilot.join() === b.pilot.join();
  if (models.includes("opus") && !same(ts, loadTaskSetFile(V2_TASKS.file, REPO, partsOf("opus")))) return "Opus's " + ts.run.length + " tasks are not the 120 the eval plan describes; pass --task-set v2 --task-set-file " + V2_TASKS.file;
  if (models.includes("neon") && !(neon && same(neon, pinnedV2NeonTaskSet()))) return "Neon's tasks are not the 20 the eval plan describes";
  return null;
}
/** gstack's results check on results.md against the week's own eval plan. From series 2 a refusal that is only about the
 *  two checks NOT_DONE names still passes, and says so; anything else that fails it still fails. */
export function resultsCheck(work: string, out: string, models: readonly ModelKey[], resultsFile = "results.md", series: number = SERIES, comparison?: Comparison): string {
  const weeklyModels = models.filter((m) => m !== "astra");
  if (!weeklyModels.length) return "not run: astra prereg uses separate reporting checklist";
  const planFile = evalPlanOf(weeklyModels, series, comparison);
  if (!planFile) return "not run: series " + series + " has no eval plan for " + weeklyModels.join(" and ");
  const clone = join(work, "gstack-clone"), plan = join(REPO, planFile), tool = join(clone, "bin/gstack-eval-plan");
  if (!existsSync(tool)) return "not run: no gstack clone at " + clone;
  const ask = (...args: string[]) => spawnSync(process.execPath, [tool, ...args], { cwd: clone, encoding: "utf8" });
  const results = ["results", "--check", plan, join(out, resultsFile)], r = ask(...results);
  const onlyNotDone = r.status !== 0 && series > 1 && refusedOnlyForNotDone(ask(...results, "--json").stdout, ask("prereg", "--check", plan, "--json").stdout);
  writeFileSync(join(out, "results-check.txt"), (r.stdout ?? "") + (r.stderr ?? "") + (onlyNotDone ? "The only refusals are for the two checks pre-run change 12 says weren't done, so they warn: " + NOT_DONE.join("; ") + "\n" : ""));
  if (onlyNotDone) return "pass, with a warning: not done: " + NOT_DONE.join("; ");
  return r.status === 0 ? "pass" : "fail: " + ((r.stdout ?? "").trim().split("\n")[0] ?? "") + " " + ((r.stderr ?? "").trim().split("\n")[0] ?? "");
}
const passed = (check: string) => check === "pass" || check.startsWith("pass, ");
/** The parts gstack's plan check had when pre-run change 12 was written. */
const PREREG_PARTS = ["file", "ok", "models", "present", "missing", "empty", "comparison", "no_gstack", "diagnostics", "decisions", "scoring", "frozen", "grandfathered", "loop", "loop_grandfathered", "quick", "gate_integrity", "diagnostics_run"];
type CheckIssue = { code: string; message: string };
/** Whether gstack's own JSON shows a missing smoke run or a missing noise comparison and nothing else. A receipt that is there but
 *  fails isn't missing, and a part of the plan check this doesn't know counts as another failure. */
export function refusedOnlyForNotDone(resultsJson: string, preregJson: string): boolean {
  let issues: CheckIssue[], prereg: Record<string, unknown>;
  try { issues = JSON.parse(resultsJson).issues; prereg = JSON.parse(preregJson); } catch { return false; }
  if (!Array.isArray(issues) || !prereg || typeof prereg !== "object") return false;
  const notDone = (i: CheckIssue) => (i.code === "EVAL_STAGE0_UNPROVEN" && i.message.startsWith("## Stage 0: missing: a counted run paid ")) || (i.code === "EVAL_AA_FAILED" && i.message.startsWith("## Stage 0: aa-noise: missing A/A noise-floor receipt"));
  const echo = (i: CheckIssue) => i.code === "EVAL_REPORT_NO_GSTACK_ROW" && i.message === "the preregistration does not pass prereg --check";
  const other = Object.entries(prereg).filter(([k, v]) => !["loop", "gate_integrity"].includes(k) && (!PREREG_PARTS.includes(k) || (Array.isArray(v) ? k !== "present" && v.length > 0 : v !== null && typeof v === "object" && ((v as { ok?: boolean }).ok === false || ((v as { errors?: unknown[] }).errors ?? []).length > 0))));
  return issues.some(notDone) && issues.every((i) => notDone(i) || echo(i)) && other.length === 0;
}
/** gstack's results check on made-up sessions, so a week that could never publish is refused before it spends anything. */
function madeUpCheck(work: string, models: readonly ModelKey[], note?: string): string {
  const out = join(work, "made-up-check"), tasks = ["made-up-1", "made-up-2"];
  const rows = models.flatMap((m) => tasks.flatMap((task) => armNamesOf(m).map((arm, i) => ({ schema: "b1-session/1", model: MODELS[m].id, wing: m, label: labelOf(m, arm), part: "made-up", arm, task, trial: m + "-" + task + "-" + arm, outcome: "graded", reason: "graded", pass: i === 0, reward: i === 0 ? 1 : 0, cost_usd: 0.1 }))) ) as unknown as WeeklyRow[];
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "results.md"), resultsMarkdown(rows, tasks, "made-up sessions, not a result", models, { note }));
  return resultsCheck(work, out, models, "results.md", SERIES, note ? "released" : undefined);
}
export function recordInput(w: WeekFile, check: string, ts?: Pick<TaskSetSpec, "record" | "area" | "mddPoints">) {
  const head = spawnSync("git", ["-C", REPO, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim(), wk = isoWeek(w.week_of ?? w.date), suffix = w.base.slice(("ws-" + w.date).length);
  const tag = wk.tag + (w.comparison ? RELEASED_SUFFIX : "") + suffix, stable = w.decision.stable ?? { tag: "none", sha: w.stable || "0".repeat(40) };
  return { tag, input: { series: seriesOf(w), week: wk.label, candidate: w.candidate || stable.sha, stable, window: { start: w.start, end: new Date().toISOString() }, results_check: check, results: "https://github.com/" + RECORD.repo + "/releases/tag/" + tag, run: "https://github.com/" + RECORD.repo + "/tree/" + head + "/lanes/weekly-stable", supersedes: suffix ? (suffix === "-r1" ? wk.tag : wk.tag + "-r" + (Number(suffix.slice(2)) - 1)) : null, ...(ts ? { task_set: ts.record, area: ts.area, mdd_points: ts.mddPoints } : { mdd_points: S390.mddPoints }), ...(modelsOf(w).includes("sol") ? { sol_effort: solEffortOf(w) } : {}), ...(modelsOf(w).includes("astra") ? { astra_effort: MODELS.astra.effort } : {}) } };
}
const releasedTag = (w: WeekFile) => (w.decision.kind === "run" && w.decision.candidate.tag) || w.candidate.slice(0, 12);
const noteOf = (w: WeekFile) => (w.comparison ? releasedNote(releasedTag(w), w.stable_tag) : undefined);
const publicRecord = (w: WeekFile, rec: ReturnType<typeof weekRecord>): PublishedRecord => (w.comparison ? releasedRecord(rec, releasedTag(w)) : rec);
const pageRow = (w: WeekFile, rec: PublishedRecord) => {
  const relIds = Object.keys(rec.model_verdicts), advIds = Object.keys(rec.advisory_models ?? {});
  const ids = [...relIds, ...advIds], multi = ids.length > 1;
  const cell = (id: string) => {
    const m = rec.models[id], v = rec.model_verdicts[id];
    if (v) return (multi ? id + " " + v.verdict + ": " : "") + (m ? m.d.toFixed(1) + " [" + m.lo.toFixed(1) + ", " + m.hi.toFixed(1) + "] on " + m.n + " pairs; vs none " + (m.vs_none ? m.vs_none.d.toFixed(1) + " [" + m.vs_none.lo.toFixed(1) + ", " + m.vs_none.hi.toFixed(1) + "]" : "n/a") : (multi ? v.incomplete_reason : rec.incomplete_reason) ?? "-");
    const adv = rec.advisory_models![id]!;
    return (multi ? id + " (advisory vs " + adv.control_arm + ") " + adv.verdict + ": " : "") + (adv.n !== undefined && adv.d !== undefined && adv.lo !== undefined && adv.hi !== undefined ? adv.d.toFixed(1) + " [" + adv.lo.toFixed(1) + ", " + adv.hi.toFixed(1) + "] on " + adv.n + " pairs vs " + adv.control_arm : adv.incomplete_reason ?? "-");
  };
  return "| " + rec.week + " | " + (w.stable_tag || "-") + " " + (w.stable ? w.stable.slice(0, 12) : "-") + (w.comparison ? " (the Stable before)" : "") + " | " + (w.comparison ? releasedTag(w) + " " : "") + (w.candidate ? w.candidate.slice(0, 12) : "-") + (w.comparison ? " (already released, not advice on releasing it)" : "") + " | " + rec.verdict + (rec.stopped_early ? " (stopped at the look)" : "") + " | " + ids.map(cell).join("; ") + " | " + rec.flags.length + " flags |";
};

const pageMarker = (series: number) => "<!-- weekly series " + series + " -->";
/** Adds a week's row to its own series' table on the running page, so two series' numbers never share one. A week or row already
 *  on the page is refused, except a re-measure's first row, and so is a page whose older rows sit under no series marker. */
export function addPageRow(page: string, row: string, rec: { week: string; series?: number; supersedes?: string; model_verdicts?: Record<string, unknown> }): string {
  const series = rec.series ?? 1, m = /^\| (\d{4}-W\d{2}) \|/.exec(row);
  if (m?.[1] !== rec.week) return usage("page-row.md is " + (m?.[1] ?? "not a week's row") + ", not " + rec.week);
  if (series !== seriesOfLabel(rec.week)) return usage(rec.week + " is a series " + seriesOfLabel(rec.week) + " week, but its record says series " + series);
  if (!rec.supersedes && page.split("\n").some((l) => l.startsWith("| " + rec.week + " |"))) return usage(rec.week + " is on the page already");
  if (page.split("\n").includes(row)) return usage("this row is on the page already");
  if (/^\| \d{4}-W\d{2} \|/m.test(page.split("<!-- weekly series ")[0]!)) return usage("the page has weekly rows and no " + pageMarker(1) + " marker over them; put one above the 2026-W48 to W51 table first");
  const start = page.indexOf(pageMarker(series));
  if (start < 0) {
    const first = page.indexOf("\n## "), at = first < 0 ? page.length : first + 1;
    const models = Object.keys(rec.model_verdicts ?? {}).map(nameOfId).join(" and ") || modelOf("opus", series).name;
    const section = "## Series " + series + ", from " + SERIES_FIRST_WEEK + "\n\n" + pageMarker(series) + "\n\n" + models + ". Never compare these numbers with an earlier series: a model or its setup changed.\n\n| Week | Stable | Candidate | Verdict | Passes, candidate minus stable | Flags |\n|---|---|---|---|---|---|\n" + row + "\n\n";
    if (series !== SERIES) return usage("the page has no " + pageMarker(series) + " marker, so a series " + series + " row has no table");
    return page.slice(0, at) + (at && !page.slice(0, at).endsWith("\n\n") ? "\n" : "") + section + page.slice(at);
  }
  const next = page.indexOf("<!-- weekly series ", start + 1), end = next < 0 ? page.length : next, lines = page.slice(start, end).split("\n");
  const last = lines.findLastIndex((l) => l.startsWith("|"));
  if (last < 0) return usage("the page has no table under " + pageMarker(series));
  const stray = lines.map((l) => /^\| (\d{4}-W\d{2}) \|/.exec(l)?.[1]).find((w) => w && seriesOfLabel(w) !== series);
  if (stray) return usage("the series " + series + " table on the page holds " + stray + ", a series " + seriesOfLabel(stray) + " week; two series never share a table");
  lines.splice(last + 1, 0, row);
  return page.slice(0, start) + lines.join("\n") + page.slice(end);
}

export { WEEKLY_PREFLIGHT_PROBE_ALLOWANCE_MICROS, WeeklyPreflightLedger, weeklyPreflightSpec, type WeeklyPreflightOptions, type WeeklyPreflightReceipt };

export interface WeeklyCliDeps extends WeeklyPreflightOptions {
  env?: Record<string, string | undefined>;
  preflightFetch?: FetchLike;
  preflightSelftest?: SelftestRunner;
  preflightTargets?: readonly PreflightTarget[];
  l1?: typeof l1Main;
}

const isReasonLine = (line: string) => /^(?:E_[A-Z0-9_]+|CAP_STOP)(?:\s|$)/.test(line);

/**
 * Mandatory non-bypassable pre-fleet gate for weekly Ubicloud VM boots/launches (host-up, launch, relaunch).
 * Runs Check A (keyless planted-bug selftest) + Check B (metered 1-call live provider preflight) bounded by the
 * weekly item's approved cap and ledger room strictly before any Ubicloud VM can boot.
 */
export async function enforceWeeklyPreflightGate(item: string, deps: WeeklyCliDeps = {}): Promise<PreflightGateReport> {
  return runMeteredWeeklyPreflight(item, deps);
}

function enforceWeeklyPreflightGateSync(item: string, deps: WeeklyCliDeps = {}): void {
  const argv = [
    "--no-env-file",
    join(import.meta.dir, "preflight-metering.ts"),
    "--item",
    item,
    ...(deps.work ? ["--work", deps.work] : []),
    ...(deps.preflightLedger ? ["--preflight-ledger", deps.preflightLedger] : []),
    ...(deps.preflightJournal ? ["--preflight-journal", deps.preflightJournal] : []),
    ...(deps.itemLedger ? ["--item-ledger", deps.itemLedger] : []),
    ...(deps.probeAllowanceMicros !== undefined ? ["--probe-allowance-micros", String(deps.probeAllowanceMicros)] : []),
    ...(deps.preflightCapMicros !== undefined ? ["--preflight-cap-micros", String(deps.preflightCapMicros)] : []),
  ];
  const childEnv = deps.env ? { PATH: process.env.PATH, ...deps.env } : process.env;
  const r = spawnSync(process.execPath, argv, {
    cwd: REPO,
    env: childEnv,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.status !== 0) {
    const errText = (r.stderr ?? "").trim();
    if (errText) process.stderr.write(errText + "\n");
    const firstCodeLine = errText.split("\n").find(isReasonLine);
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
      throw new Error("E_PREFLIGHT_GATE preflight-gate child timed out after 60000 ms");
    }
    throw new Error(firstCodeLine ?? "E_PREFLIGHT_GATE preflight-gate exited " + String(r.status ?? 1));
  }
}

export async function runWeeklyCli(argv: string[], deps: WeeklyCliDeps = {}): Promise<number> {
  try { return await run(argv, deps); } catch (e) {
    const m = (e as Error).message;
    console.error(isReasonLine(m) ? m : "E_INTERNAL " + m);
    return isReasonLine(m) ? 2 : 1;
  }
}

export async function main(argv: string[]): Promise<number> {
  return runWeeklyCli(argv);
}
async function run(argv: string[], deps: WeeklyCliDeps = {}): Promise<number> {
  const [cmd, ...rest] = argv, opt = (k: string) => { const i = rest.indexOf("--" + k); return i >= 0 ? rest[i + 1] : undefined; };
  const opts = (k: string) => rest.flatMap((x, i) => (x === "--" + k && rest[i + 1] !== undefined ? [rest[i + 1]!] : []));
  if (cmd === "resolve") {
    const work = resolve(rest[0] ?? usage(USAGE)), now = opt("now") ? Date.parse(opt("now")!) : Date.now();
    if (!Number.isFinite(now)) return usage("--now is an ISO time");
    if (existsSync(weekFile(work))) return usage(work + " already holds a week.json; a week resolves once, so start a new work folder");
    const remeasure = Number(opt("remeasure") ?? 0);
    if (!Number.isInteger(remeasure) || remeasure < 0) return usage("--remeasure is a whole number");
    const date = new Date(now).toISOString().slice(0, 10), weekOf = opt("week") ?? null;
    if (remeasure && !weekOf) return usage("--remeasure needs --week <YYYY-MM-DD>, the date of the week whose record it re-measures");
    if (!remeasure && weekOf) return usage("--week goes only with --remeasure");
    const weekAt = weekOf && /^\d{4}-\d{2}-\d{2}$/.test(weekOf) ? Date.parse(weekOf + "T00:00:00Z") : NaN;
    if (weekOf && (!Number.isFinite(weekAt) || new Date(weekAt).toISOString().slice(0, 10) !== weekOf)) return usage("--week " + weekOf + " is not a real date (YYYY-MM-DD)");
    if (weekOf && weekOf > date) return usage("--week " + weekOf + " is after the run date " + date);
    const label = isoWeek(weekOf ?? date).label;
    if (seriesOfLabel(label) !== SERIES) return usage((weekOf ? "--week " + weekOf : "the run date " + date) + " is " + label + ", from series " + seriesOfLabel(label) + ", which ran older models; a run on today's models would give it a number that can't be compared with that series");
    const rawTs = opt("task-set") ?? "v1";
    if (!isTaskSetId(rawTs)) return usage("--task-set is v1 or v2, not " + rawTs);
    const tsFile = opt("task-set-file") ? resolve(opt("task-set-file")!) : null;
    const neonTsFile = opt("neon-task-set-file") ? resolve(opt("neon-task-set-file")!) : null;
    const astraTsFile = opt("astra-task-set-file") ? resolve(opt("astra-task-set-file")!) : null;
    if (rawTs === "v1" && tsFile) return usage("--task-set-file goes only with --task-set v2");
    if (rawTs === "v1" && neonTsFile) return usage("--neon-task-set-file goes only with --task-set v2");
    if (rawTs === "v1" && astraTsFile) return usage("--astra-task-set-file goes only with --task-set v2");
    const pinsFile = opt("multilang-payload-pins") ? resolve(opt("multilang-payload-pins")!) : null;
    const ms = weekModels();
    const measured = ms.filter((m) => m !== "astra");
    if (!evalPlanOf(measured, SERIES)) return usage("series " + SERIES + " has no eval plan for " + measured.join(" and ") + ", so its results could never pass gstack's check; add one in a dated pre-run change first");
    if (neonTsFile && !ms.includes("neon")) return usage("--neon-task-set-file requires NEON_ENABLED=true");
    if (astraTsFile && !ms.includes("astra")) return usage("--astra-task-set-file requires ASTRA_ENABLED=true");
    if (ms.includes("neon") && rawTs === "v1") {
      return usage("Neon (NEON_ENABLED=true) requires --task-set v2 with pre-run change 9's pinned manifest or --neon-task-set-file; pass --task-set v2 --task-set-file " + V2_TASKS.file + " --multilang-payload-pins <file>, or set NEON_ENABLED=false for v1");
    }
    if (ms.includes("astra") && rawTs === "v1") {
      return usage("Astra (ASTRA_ENABLED=true) requires --task-set v2 with pre-run change 9's pinned manifest or --astra-task-set-file; pass --task-set v2 --task-set-file " + V2_TASKS.file + " --multilang-payload-pins <file>, or set ASTRA_ENABLED=false for v1");
    }
    const ts = taskSetOf({ task_set: rawTs as TaskSetId, task_set_file: tsFile });
    if (ts.harnessTaskSet !== "swerebench-multilang" && pinsFile) return usage("--multilang-payload-pins goes only with swerebench-multilang task sets");
    const validateSlice = (flag: string, file: string, wing: "neon" | "astra"): TaskSetSpec => {
      const spec = loadTaskSetFile(file, REPO, partsOf(wing));
      if (spec.id !== ts.id) usage(flag + " manifest id is " + spec.id + ", not " + ts.id);
      if (spec.harnessTaskSet !== ts.harnessTaskSet) usage(flag + " harness_task_set is " + spec.harnessTaskSet + ", not " + ts.harnessTaskSet);
      const baseRun = new Set(ts.run), basePilot = new Set(ts.pilot);
      const strayRun = spec.run.filter((t) => !baseRun.has(t));
      if (strayRun.length) usage(flag + " contains run task(s) outside --task-set-file: " + strayRun.slice(0, 3).join(", "));
      const strayPilot = spec.pilot.filter((t) => !basePilot.has(t));
      if (strayPilot.length) usage(flag + " contains pilot task(s) outside --task-set-file: " + strayPilot.slice(0, 3).join(", "));
      for (const t of spec.run) {
        if (ts.strata?.[t] && spec.strata?.[t] && spec.strata[t] !== ts.strata[t]) {
          usage(flag + " stratum for " + t + " (" + spec.strata[t] + ") differs from --task-set-file (" + ts.strata[t] + ")");
        }
      }
      return spec;
    };
    let neonTs: TaskSetSpec | null = null;
    if (neonTsFile) {
      neonTs = validateSlice("--neon-task-set-file", neonTsFile, "neon");
    } else if (ms.includes("neon") && ts.id === "v2" && ts.sha256 === V2_TASKS.sha256) {
      neonTs = pinnedV2NeonTaskSet();
    } else if (ms.includes("neon")) {
      return usage("Neon requires a 1-part slice manifest: use pre-run change 9's pinned " + V2_TASKS.file + ", pass --neon-task-set-file <manifest.json>, or set NEON_ENABLED=false");
    }
    let astraTs: TaskSetSpec | null = null;
    if (astraTsFile) {
      astraTs = validateSlice("--astra-task-set-file", astraTsFile, "astra");
    } else if (ms.includes("astra") && ts.id === "v2" && ts.sha256 === V2_TASKS.sha256) {
      astraTs = pinnedV2AstraTaskSet();
    } else if (ms.includes("astra")) {
      return usage("Astra requires a 1-part slice manifest: use pre-run change 9's pinned " + V2_TASKS.file + ", pass --astra-task-set-file <manifest.json>, or set ASTRA_ENABLED=false");
    }
    const offPlan = planTasksProblem(measured, ts, neonTs);
    if (offPlan) return usage("series " + SERIES + " has no eval plan for these tasks: " + offPlan);
    let resolvedPins: { file: string; sha256: string; archive: boolean } | null = null;
    if (ts.harnessTaskSet === "swerebench-multilang") {
      const pinRef = pinsFile ? (() => {
        if (!existsSync(pinsFile)) return usage("--multilang-payload-pins file does not exist: " + pinsFile);
        return { multilang_payload_pins_file: pinsFile, multilang_payload_pins_sha256: createHash("sha256").update(readFileSync(pinsFile)).digest("hex") };
      })() : null;
      const p = resolveModelMultiLangPins(ts, neonTs ?? ts, pinRef)!;
      if (astraTs) resolveModelMultiLangPins(ts, astraTs, pinRef);
      resolvedPins = { file: p.file, sha256: p.sha256, archive: Boolean(pinsFile) && !ts.payloadDigests };
    }
    const tsDst = join(work, ARCHIVED_TASK_SET), neonDst = join(work, ARCHIVED_NEON_TASK_SET), astraDst = join(work, ARCHIVED_ASTRA_TASK_SET), pinsDst = join(work, ARCHIVED_MULTILANG_PINS);
    const tsSrc = ts.id !== "v1" ? resolve(ts.file ?? tsFile!) : null;
    const neonSrc = neonTs && ms.includes("neon") ? resolve(neonTs.file ?? neonTsFile!) : null;
    const astraSrc = astraTs && ms.includes("astra") ? resolve(astraTs.file ?? astraTsFile!) : null;
    const pinsSrc = resolvedPins?.archive ? resolve(resolvedPins.file) : null;
    if (tsSrc && (tsSrc === neonDst || tsSrc === astraDst || tsSrc === pinsDst)) return usage("--task-set-file collides with archive destination inside " + work);
    if (neonSrc && (neonSrc === tsDst || neonSrc === astraDst || neonSrc === pinsDst)) return usage("--neon-task-set-file collides with archive destination inside " + work);
    if (astraSrc && (astraSrc === tsDst || astraSrc === neonDst || astraSrc === pinsDst)) return usage("--astra-task-set-file collides with archive destination inside " + work);
    if (pinsSrc && (pinsSrc === tsDst || pinsSrc === neonDst || pinsSrc === astraDst)) return usage("--multilang-payload-pins collides with archive destination inside " + work);
    const tsBytes = tsSrc ? readFileSync(tsSrc) : null;
    const neonBytes = neonSrc ? readFileSync(neonSrc) : null;
    const astraBytes = astraSrc ? readFileSync(astraSrc) : null;
    const pinsBytes = pinsSrc ? readFileSync(pinsSrc) : null;
    mkdirSync(work, { recursive: true });
    const prior = publishedRecords(), held = "held" in prior ? prior.held : null, shim = resolveWeek(join(work, "gstack-clone"), now);
    const wk = isoWeek(weekOf ?? date).tag;
    if (remeasure && "tags" in prior && prior.tags.includes(wk + RELEASED_SUFFIX) && !prior.tags.includes(wk)) return usage(wk + " ran as a released comparison, " + wk + RELEASED_SUFFIX + ", and --remeasure would measure another pair under that week; a pair with no result runs again on the next week");
    const d = "error" in prior ? { kind: "incomplete" as const, reason: "the latest published record could not be read (" + prior.error + "), so a HOLD cannot be ruled out", candidate: shim.candidate ? { sha: shim.candidate.sha } : null, stable: null, hold: shim.hold ?? null } : decide(shim, held, remeasure ? null : prior.measured), comparison = d.kind === "run" ? d.comparison : undefined;
    const taken = !remeasure && "tags" in prior ? prior.tags.find((t) => (d.kind !== "run" && t === wk + RELEASED_SUFFIX) || (comparison && (t === wk || t === wk + RELEASED_SUFFIX))) : undefined;
    if (taken) return usage(taken + " is already published, and a week that ran or would run a released comparison has one record, so this one could never publish; nothing was spent. A pair with no result runs again on the next week");
    writeJson(join(work, "resolve.json"), shim);
    if (d.kind === "run" && measured.length) {
      const check = madeUpCheck(work, measured, d.comparison ? releasedNote(d.candidate.tag!, d.stable.tag) : undefined);
      if (!passed(check)) return usage("gstack's results check refuses this week's eval plan on made-up sessions, so the week could never publish; nothing was spent: " + check);
    }
    if (tsBytes) writeFileSync(tsDst, tsBytes);
    const modelTaskSets: Partial<Record<ModelKey, ModelTaskSetRef>> = {};
    if (neonBytes && neonTs) {
      writeFileSync(neonDst, neonBytes);
      modelTaskSets.neon = { task_set_file: ARCHIVED_NEON_TASK_SET, task_set_sha256: neonTs.sha256! };
    }
    if (astraBytes && astraTs) {
      writeFileSync(astraDst, astraBytes);
      modelTaskSets.astra = { task_set_file: ARCHIVED_ASTRA_TASK_SET, task_set_sha256: astraTs.sha256! };
    }
    if (pinsBytes) writeFileSync(pinsDst, pinsBytes);
    const w: WeekFile = {
      series: SERIES, ...(comparison ? { comparison } : {}), date, week_of: weekOf, base: weekBase(date, remeasure), seed: weekSeed(date), start: new Date(now).toISOString(), decision: d, held,
      candidate: d.candidate?.sha ?? "", stable: d.stable?.sha ?? "", stable_tag: d.stable?.tag ?? "", dropped: [], setup_failed: [],
      contamination: null, smoke: null, arms: null, look: null, models: ms,
      ...(ms.includes("sol") ? { sol_effort: MODELS.sol.effort } : {}),
      ...(ms.includes("astra") ? { astra_effort: MODELS.astra.effort } : {}),
      ...(ts.id !== "v1" ? { task_set: ts.id, task_set_file: ARCHIVED_TASK_SET, task_set_sha256: ts.sha256 ?? null } : {}),
      ...(Object.keys(modelTaskSets).length ? { model_task_sets: modelTaskSets } : {}),
      ...(resolvedPins ? { ...(resolvedPins.archive ? { multilang_payload_pins_file: ARCHIVED_MULTILANG_PINS } : {}), multilang_payload_pins_sha256: resolvedPins.sha256 } : {}),
      ...(ms.includes("sol") ? { sol: { smoke: null, arms: null, look: null } } : {}),
      ...(ms.includes("neon") ? { neon: { smoke: null, arms: null, look: null } } : {}),
      ...(ms.includes("astra") ? { astra: { smoke: null, arms: null, look: null } } : {}),
    };
    writeJson(weekFile(work), w);
    console.log("WEEK " + (d.kind === "run" ? "RUN" : d.kind.toUpperCase()) + " " + w.base + " (" + modelsOf(w).join(" and ") + (ts.id !== "v1" ? ", task_set " + ts.record : "") + "): " + (d.kind === "run" ? (d.comparison ? "Stable " + d.candidate.tag + ", already released, against the Stable before it: " : "") + "candidate " + d.candidate.sha + " (" + d.candidate.version + ", gated by " + d.candidate.via + ", " + d.commits + " first-parent commits after stable) against stable " + d.stable.tag + " " + d.stable.sha : d.reason) + (d.hold ? "; gstack's release gate holds: " + d.hold : ""));
    return 0;
  }
  if (cmd === "build") {
    const work = resolve(rest[0] ?? usage(USAGE)), w = readWeek(work), models = opt("model") ? [modelOpt(opt("model"))] : modelsOf(w);
    if (w.decision.kind !== "run") return usage("the week runs nothing: " + (w.decision as { reason: string }).reason);
    const dir = resolve(ARMS_DIR()), lock = join(dir, ".weekly-build.lock");
    mkdirSync(dir, { recursive: true });
    let fd: number;
    try { fd = openSync(lock, "wx"); } catch { console.error("E_WEEKLY_BUILD " + lock + " is held by another weekly build; if none is running, remove it and rerun"); return 1; }
    const builtThisCall = new Set<string>(), requireAstraPrompt = models.includes("astra");
    try {
      for (const m of models) for (const a of gstackArmsOf(m)) {
        const label = tarNameOf(m, a), script = isCodexModel(m) ? "build-codex.sh" : "build.sh";
        if (builtThisCall.has(label)) continue;
        builtThisCall.add(label);
        if (codexBuildFailed(w, m)) { console.log("build: " + label + " skipped, " + modelTitle(m) + "'s build failed before ./setup for " + (w.build_failed ?? []).filter((x) => tarMatchesModel(x, m)).join(" and ") + ", so " + modelTitle(m) + " is INCOMPLETE this week"); continue; }
        if (w.setup_failed.includes(label)) { console.log("build: " + label + " skipped, its ./setup failed earlier this week, a final state"); continue; }
        const tars = [".tar", ".tar.gz"].map((x) => join(dir, label + x)), entry = w.builds?.[label];
        if (entry && entry.dir !== dir) { console.error("E_WEEKLY_BUILD " + label + ": this week's build started it in " + entry.dir + ", not " + dir + "; set " + WEEKLY.armsDirEnv + " back to that folder and rerun"); return 1; }
        if (!entry && tars.some((f) => existsSync(f))) { console.error("E_WEEKLY_BUILD " + label + ": " + tars.filter((f) => existsSync(f)).join(" and ") + " exists and this week's build never started it; build each week into an empty folder"); return 1; }
        if (entry?.state === "built" && tars.every((f) => existsSync(f))) { console.log("build: " + label + " kept, built earlier this week"); continue; }
        if (entry) { for (const f of [...tars, join(dir, "trees", label)]) rmSync(f, { recursive: true, force: true }); console.log("build: " + label + " started earlier this week and did not finish; its tars and tree are removed and it builds again"); }
        const mark = (state: "started" | "built") => withWeek(work, (fresh) => { fresh.builds = { ...fresh.builds, [label]: { state, dir } }; w.builds = fresh.builds; });
        mark("started");
        const r = spawnSync("bash", [join(import.meta.dir, script), a, shasOf(w)[a], dir], { stdio: "inherit", env: isCodexModel(m) && requireAstraPrompt ? { ...process.env, WEEKLY_REQUIRE_ASTRA_PROMPT_INPUT: "1" } : process.env });
        if (r.status === 0) mark("built");
        if (r.status === 4 && isCodexModel(m)) { withWeek(work, (fresh) => { fresh.build_failed = [...new Set([...(fresh.build_failed ?? []), label])]; w.build_failed = fresh.build_failed; }); continue; }
        if (r.status !== 0 && r.status !== 3) { console.error("E_WEEKLY_BUILD " + label + ": " + script + " exited " + r.status); return 1; }
        const st = r.status;
        withWeek(work, (fresh) => { fresh.setup_failed = [...fresh.setup_failed.filter((x) => x !== label), ...(st === 3 ? [label] : [])]; w.setup_failed = fresh.setup_failed; });
      }
    } finally { closeSync(fd); rmSync(lock, { force: true }); }
    const failed = w.setup_failed.filter((x) => models.some((m) => tarMatchesModel(x, m))), codexModels = models.filter((m) => codexBuildFailed(w, m)), solBuild = codexModels.length ? (w.build_failed ?? []).filter((x) => codexModels.some((m) => tarMatchesModel(x, m))) : [];
    if (solBuild.length) console.log("WEEK INCOMPLETE for " + codexModels.join(" and ") + ": Codex arm build failed before gstack's ./setup for " + solBuild.join(" and ") + " (BUILD_FAILED, final for this week; Claude wings read on their own)");
    if (failed.length) { console.log("WEEK INCOMPLETE for " + [...new Set(models.filter((m) => failed.some((x) => tarMatchesModel(x, m))))].join(" and ") + ": gstack's own ./setup failed for " + failed.join(" and ") + " (candidate: broken-install report to GStack Minder; stable: to the gstack-evals Captain)"); return 1; }
    return solBuild.length ? 1 : 0;
  }
  if (cmd === "arms") {
    const work = resolve(rest[1] ?? usage(USAGE)), w = readWeek(work), m = modelOpt(opt("model"));
    if (rest[0] === "manifest") { for (const l of writeManifests(ARMS_DIR(), shasOf(w), m)) console.log(l); return 0; }
    if (rest[0] === "check") {
      const r = armsCheck(ARMS_DIR(), shasOf(w), m);
      withWeek(work, (fresh) => { stateOf(fresh, m).arms = r.pass ? { pass: true, tars: tarShasOf(m), skill_routing: skillRoutingOf(m) } : null; });
      for (const l of r.lines) console.log(l);
      console.log("WEEKLY ARMS " + modelBanner(m) + (r.pass ? "PASS" : "FAIL"));
      return r.pass ? 0 : 1;
    }
    return usage(USAGE);
  }
  if (cmd === "contamination") {
    const work = resolve(rest[0] ?? usage(USAGE)), w = readWeek(work), ts = taskSetOf(w), ids = [...ts.run, ...ts.pilot], named = opt("model") ? modelOpt(opt("model")) : null;
    const models = named ? [named] : modelsOf(w), own = models.every((m) => modelsOf(w).includes(m));
    const uniqueTrees: { model: ModelKey; label: string; dir: string }[] = [], seenLabels = new Set<string>();
    for (const m of models) for (const t of treesOf(ARMS_DIR(), m)) { if (!seenLabels.has(t.label)) { seenLabels.add(t.label); uniqueTrees.push({ model: m, ...t }); } }
    const labels = uniqueTrees.map((t) => t.label), found: Record<string, string[]> = {}, searched: string[] = [];
    for (const t of uniqueTrees) {
      if (codexBuildFailed(w, t.model)) { console.log("contamination: " + t.label + " skipped, " + modelTitle(t.model) + "'s build failed before ./setup, so " + modelTitle(t.model) + " is INCOMPLETE"); continue; }
      if (w.setup_failed.includes(t.label)) { console.log("contamination: " + t.label + " skipped, its ./setup failed, so its model is INCOMPLETE"); continue; }
      if (!existsSync(t.dir)) { console.error("E_WEEKLY_BUILD " + t.label + ": no built tree at " + t.dir + " to search; build the week's arms first"); return 1; }
      const r = contaminationSearch(t.dir, ids);
      if (r.error) { console.error("E_WEEKLY_BUILD " + t.label + ": the contamination search failed: " + r.error); return 1; }
      for (const [id, files] of Object.entries(r.hits)) found[id] = [...new Set([...(found[id] ?? []), ...files.map((f) => t.label + ":" + f)])];
      searched.push(t.label);
    }
    if (!own) {
      console.log("contamination " + named + ": " + Object.keys(found).length + " of " + ids.length + " ids named in its built trees; " + ts.run.filter((t) => found[t]).length + " of the " + ts.run.length + " would drop; this week runs " + modelsOf(w).join(" and ") + ", so week.json keeps its own search");
      return 0;
    }
    let planned: string[] = [];
    const done = withWeek(work, (fresh) => {
      planned = MODEL_KEYS.flatMap(partDirs).filter((d) => existsSync(join(work, d, "plan.json")));
      const hits: Record<string, string[]> = {};
      for (const [id, files] of Object.entries(fresh.contamination ?? {})) { const kept = files.filter((f) => !labels.includes(f.slice(0, f.indexOf(":")))); if (kept.length) hits[id] = kept; }
      for (const [id, files] of Object.entries(found)) hits[id] = [...new Set([...(hits[id] ?? []), ...files])];
      const dropped = ts.run.filter((t) => hits[t]);
      if (planned.length && dropped.join(",") !== fresh.dropped.join(",")) return null;
      fresh.contamination_searched = [...searchedLabels(fresh).filter((x) => !labels.includes(x)), ...searched];
      fresh.contamination = hits; fresh.dropped = dropped;
      return { hits, dropped };
    });
    if (!done) { console.error("E_WEEKLY_BUILD the contamination search would change the dropped tasks after " + planned.join(", ") + " planned its parts; the week keeps its dropped list"); return 1; }
    const pilotHits = ts.pilot.filter((t) => done.hits[t]);
    console.log("contamination: " + Object.keys(done.hits).length + " of " + ids.length + " ids named in a built tree; " + done.dropped.length + " of the " + ts.run.length + " dropped" + (pilotHits.length ? "; smoke tasks named: " + pilotHits.length : ""));
    return 0;
  }
  if (cmd === "plan") {
    const w = readWeek(resolve(rest[0] ?? usage(USAGE)));
    for (const item of [...modelsOf(w).map((m) => PILOTS[m].item), ...partItems(w.base, modelsOf(w))]) {
      const ts = taskSetForModel(w, modelOfItem(item));
      const parts = weekPlan(item, ts.run, ts.pilot, w.dropped, w.seed, ts.lookTasks), p = projection(item, parts);
      console.log(item + ": " + parts.map((x) => x.name + " (" + x.rects.map((r) => r.tasks.length + "x" + r.arms.length).join("+") + ")").join(", ") + "; " + p.sessions + " sessions; expected $" + p.expected.toFixed(2) + ", open-session reserve $" + p.parallel.toFixed(2) + ", VM $" + p.vm.toFixed(2) + ", cap $" + p.cap);
    }
    return 0;
  }
  if (cmd === "approve" || cmd === "done") {
    const ledger = opt("ledger"), it = opt("item") ?? "";
    if (!ledger || !isItem(it)) return usage(USAGE);
    if (cmd === "done") { markDone(resolve(ledger), it, opt("work") ? resolve(opt("work")!) : undefined); console.log(it + " marked done on " + ledger); return 0; }
    const u = opt("usd") ?? "";
    if (!/^\d+(\.\d+)?$/.test(u)) return usage(USAGE);
    approve(resolve(ledger), it, Number(u), opt("approved-by") ?? "");
    console.log("approved " + it + " at $" + u + " on " + ledger);
    return 0;
  }
  if (cmd === "guard") { guardWork(resolve(rest[0] ?? usage(USAGE))); return 0; }
  if (cmd && LAUNCHER.includes(cmd)) {
    const work = resolve(rest[0] ?? usage(USAGE)), item = cmd === "prepare" ? (opt("item") ?? usage(USAGE)) : existsSync(join(work, "plan.json")) ? String(readJson(join(work, "plan.json")).item) : usage(work + " has no plan.json; run weekly prepare first");
    if (!isItem(item)) return usage("unknown item " + item);
    const week = WEEK_ITEM.test(item) ? readWeek(dirname(work)) : null;
    if (week && week.decision.kind !== "run") return usage("the week runs nothing: " + (week.decision as { reason: string }).reason);
    if (week && !partItems(week.base, modelsOf(week)).includes(item)) return usage(item + " is not a part of this week, " + week.base + " (" + modelsOf(week).join(" and ") + ")");
    if (week && PAID.includes(cmd) && seriesOf(week) !== SERIES) return usage("refused: this week is series " + seriesOf(week) + ", on " + modelOf(modelOfItem(item), seriesOf(week)).name + "; this lane now runs series " + SERIES + ", so an old week can be read and torn down but never run");
    if (week && PAID.includes(cmd) && PILOT_DUE[modelOfItem(item)] && isoWeek(week.date).label >= SERIES_FIRST_WEEK) return usage("refused: " + PILOT_DUE[modelOfItem(item)]);
    if (week && basename(work) !== dirOf(item)) return usage(item + "'s work dir is " + join(dirname(work), dirOf(item)) + ", beside week.json");
    if (week && PAID.includes(cmd)) { const gate = paidGate(week, cmd, basename(work), ["launch", "relaunch", "rerun"].includes(cmd) ? (opt("part") ?? usage(USAGE)) : undefined, modelOfItem(item)); if (gate.length) return usage("refused: " + gate.join("; ")); }
    if (week && ["host-up", "launch", "relaunch", "rerun"].includes(cmd)) { const p = readJson(join(work, "plan.json")); const gate = [...planDroppedGate(p, week, work), ...planPinsGate(p, week, dirname(work))]; if (gate.length) return usage("refused: " + gate.join("; ")); }
    if (GUARDED.includes(cmd)) { if (cmd === "relaunch" && !opt("part")) return usage(USAGE); guardWork(work, cmd === "relaunch" ? opt("part") : undefined); }
    (L1.vm as { ttlHours: number }).ttlHours = WEEKLY.vmTtlHours;
    if (TEARDOWN.includes(cmd)) {
      const plan = readJson(join(work, "plan.json"));
      l1Main(argv, { ...teardownProfileFor(item, plan.task_set, week), salvageOnAttach: !!(week && stateOf(week, modelOfItem(item)).look?.stop) });
      return 0;
    }
    let pilotRef: TaskSetRef | null = null;
    let archivePilotTs: { src: string; id: TaskSetId; sha256: string | null; pinsSrc?: string; pinsSha256?: string } | null = null;
    let forwardArgv = argv;
    if (isPilot(item)) {
      if (cmd === "prepare") {
        const rawTs = opt("task-set") ?? "v1";
        if (!isTaskSetId(rawTs)) return usage("--task-set is v1 or v2, not " + rawTs);
        const tsFile = opt("task-set-file") ? resolve(opt("task-set-file")!) : null;
        const pinsFile = opt("multilang-payload-pins") ? resolve(opt("multilang-payload-pins")!) : null;
        if (rawTs === "v1" && tsFile) return usage("--task-set-file goes only with --task-set v2");
        if (rawTs === "v1" && pinsFile) return usage("--multilang-payload-pins goes only with swerebench-multilang task sets");
        if (rawTs !== "v1") {
          const ts = pilotTaskSetOf({ task_set: rawTs as TaskSetId, task_set_file: tsFile }, modelOfItem(item));
          if (ts.harnessTaskSet !== "swerebench-multilang" && pinsFile) return usage("--multilang-payload-pins goes only with swerebench-multilang task sets");
          let pinsSha: string | undefined;
          let pinsSrc: string | undefined;
          if (ts.harnessTaskSet === "swerebench-multilang") {
            if (pinsFile) {
              if (!existsSync(pinsFile)) return usage("--multilang-payload-pins file does not exist: " + pinsFile);
              const sha = createHash("sha256").update(readFileSync(pinsFile)).digest("hex");
              const p = resolveMultiLangPins(ts, { multilang_payload_pins_file: pinsFile, multilang_payload_pins_sha256: sha })!;
              pinsSha = p.sha256;
              if (!ts.payloadDigests) pinsSrc = p.file;
            } else {
              const p = resolveMultiLangPins(ts, null)!;
              pinsSha = p.sha256;
            }
          }
          pilotRef = {
            task_set: ts.id,
            task_set_file: ts.file ?? tsFile,
            task_set_sha256: ts.sha256 ?? null,
            ...(pinsSrc ? { multilang_payload_pins_file: pinsSrc } : {}),
            ...(pinsSha ? { multilang_payload_pins_sha256: pinsSha } : {}),
          };
          archivePilotTs = { src: ts.file ?? tsFile!, id: ts.id, sha256: ts.sha256 ?? null, ...(pinsSrc ? { pinsSrc } : {}), ...(pinsSha ? { pinsSha256: pinsSha } : {}) };
        }
        forwardArgv = stripFlags(argv, ["task-set", "task-set-file", "multilang-payload-pins"]);
      } else {
        pilotRef = readPilotTaskSet(work);
      }
    } else if (opt("task-set") !== undefined || opt("task-set-file") !== undefined || opt("multilang-payload-pins") !== undefined) {
      return usage("--task-set, --task-set-file and --multilang-payload-pins on prepare apply to pilot items only; week parts read week.json");
    }
    // host-up has no salvage path and is always gated before l1Main; launch and relaunch salvage first inside
    // l1Main and then invoke beforeBoot inside launchDir strictly before any part VM starts (rerun never boots VMs).
    const liveBootPreflight = !deps.l1 && !deps.preflightFetch;
    const requireItemLedger = deps.requireItemLedger ?? liveBootPreflight;
    let preflightCheckedBeforeL1 = false;
    if (cmd === "host-up") {
      await enforceWeeklyPreflightGate(item, { ...deps, work, requireItemLedger });
      preflightCheckedBeforeL1 = true;
    }
    const prevSolEffort = process.env.WEEKLY_SOL_EFFORT;
    if (modelOfItem(item) === "sol") process.env.WEEKLY_SOL_EFFORT = solEffortOf(week);
    try {
      (deps.l1 ?? l1Main)(forwardArgv, {
        ...profileFor(item, week, REPO, week ? dirname(work) : work, pilotRef),
        salvageOnAttach: !!(week && stateOf(week, modelOfItem(item)).look?.stop),
        ...(VM_BOOT_COMMANDS.includes(cmd)
          ? {
              beforeBoot: preflightCheckedBeforeL1
                ? () => {}
                : () => {
                    if (cmd === "relaunch" && week && modelOfItem(item) === "astra") guardWork(work, opt("part"), true);
                    enforceWeeklyPreflightGateSync(item, { ...deps, work, requireItemLedger });
                  },
            }
          : {}),
      });
    } finally {
      if (modelOfItem(item) === "sol") {
        if (prevSolEffort === undefined) delete process.env.WEEKLY_SOL_EFFORT;
        else process.env.WEEKLY_SOL_EFFORT = prevSolEffort;
      }
    }
    if (archivePilotTs) {
      copyFileSync(archivePilotTs.src, join(work, ARCHIVED_TASK_SET));
      if (archivePilotTs.pinsSrc) copyFileSync(archivePilotTs.pinsSrc, join(work, ARCHIVED_MULTILANG_PINS));
      writeJson(join(work, PILOT_TASK_SET), {
        task_set: archivePilotTs.id,
        task_set_file: ARCHIVED_TASK_SET,
        task_set_sha256: archivePilotTs.sha256,
        ...(archivePilotTs.pinsSrc ? { multilang_payload_pins_file: ARCHIVED_MULTILANG_PINS } : {}),
        ...(archivePilotTs.pinsSha256 ? { multilang_payload_pins_sha256: archivePilotTs.pinsSha256 } : {}),
      });
    }
    return 0;
  }
  if (cmd === "table") {
    const [cfg, outPath] = stripFlags(rest, ["week"]);
    if (!cfg || !outPath) return usage(USAGE);
    const cfgObj = readJson(cfg);
    const wk = opt("week") ? readWeek(resolve(opt("week")!)) : null;
    if (wk) {
      const wantEffort = solEffortOf(wk);
      if (cfgObj.expectedEffort !== undefined && cfgObj.expectedEffort !== wantEffort) {
        return usage("weekly table: config expectedEffort " + JSON.stringify(cfgObj.expectedEffort) + " conflicts with --week's sol_effort " + JSON.stringify(wantEffort));
      }
    }
    const rows = buildWeeklyTable({ ...cfgObj, ...(wk ? { expectedEffort: solEffortOf(wk) } : {}) });
    writeFileSync(outPath, jsonl(rows));
    console.log("wrote " + rows.length + " rows to " + outPath);
    return 0;
  }
  if (cmd === "smoke") {
    const m = modelOpt(opt("model")), rows = rowsOf(rest[0] ?? usage(USAGE)), work = resolve(rest[1] ?? usage(USAGE)), w = readWeek(work), ts = taskSetForModel(w, m);
    const pinWhy = multiLangPinGate(w, ofModel(rows, m).filter((r) => ts.pilot.includes(r.task)));
    if (pinWhy.length) return usage("refused: " + pinWhy.join("; "));
    const routing = stateOf(w, m).arms?.skill_routing ?? skillRoutingOf(m);
    const s = weekSmoke(w, rows, tarShasOf(m), ts.pilot, m, routing);
    withWeek(work, (fresh) => { stateOf(fresh, m).smoke = s; });
    console.log("WEEKLY SMOKE " + modelBanner(m) + (s.rig.length ? "RIG FAIL: " + s.rig.join("; ") : s.flag ? "PASS with FLAG " + s.flag : "PASS"));
    for (const l of costLines(rows.filter((r) => ts.pilot.includes(r.task)), m)) console.log(l);
    return s.rig.length ? 1 : 0;
  }
  if (cmd === "look") {
    const m = modelOpt(opt("model")), work = resolve(rest[1] ?? usage(USAGE)), rows = rowsOf(rest[0] ?? usage(USAGE)), w = readWeek(work), ts = taskSetForModel(w, m);
    if (!modelsOf(w).includes(m)) return usage("this week runs " + modelsOf(w).join(" and ") + ", not " + m);
    const gate = tableGate(w, m === "astra" ? ofModel(rows, m) : rows.filter((r) => wingOf(r) !== "astra"));
    if (gate.length) return usage("refused: " + gate.join("; "));
    const l = look(rows, ts.run, w.dropped, m, ts.lookTasks), tasks = new Set(l.tasks), body = jsonl(ofModel(rows, m).filter((r) => tasks.has(r.task))), file = lookRowsFile(m);
    withWeek(work, (fresh) => { if (recordLook(stateOf(fresh, m), l, new Date().toISOString(), { rows: file, rows_sha256: createHash("sha256").update(body).digest("hex") })) writeFileSync(join(work, file), body); });
    console.log(modelBanner(m) + (!l.ready ? "WEEKLY LOOK NOT READY: " + l.open.length + " arms of the first " + l.tasks.length + " tasks have not settled (" + l.open.slice(0, 3).join("; ") + ")" : l.stop ? "WEEKLY LOOK STOP " + stopWord(w, l.stop) + ": prepare, host-up, launch, relaunch and rerun are refused, and parts already running finish their planned cells; report with --stopped " + (m === "opus" ? "" : m + "=") + stopWord(w, l.stop) + ", which reads the frozen rows and decides the verdict" + (w.comparison ? ". " + noteOf(w) : "") : "WEEKLY LOOK CONTINUE"));
    return 0;
  }
  if (cmd === "pilot-report") {
    const m = modelOpt(opt("model"));
    const workDir = opt("work") ? resolve(opt("work")!) : null;
    const pinned = workDir ? readPilotTaskSet(workDir) : null;
    const rawTsOpt = opt("task-set"), tsFileOpt = opt("task-set-file") ? resolve(opt("task-set-file")!) : null;
    if (rawTsOpt !== undefined && !isTaskSetId(rawTsOpt)) return usage("--task-set is v1 or v2, not " + rawTsOpt);
    if ((rawTsOpt ?? "v1") === "v1" && tsFileOpt) return usage("--task-set-file goes only with --task-set v2");
    const planPath = workDir ? join(workDir, "plan.json") : null;
    const plan = planPath && existsSync(planPath) ? readJson(planPath) : null;
    const planTs = typeof plan?.inputs?.["week:task_set"] === "string" ? plan.inputs["week:task_set"] : null;
    const planSha = typeof plan?.inputs?.["week:task_set_sha256"] === "string" ? plan.inputs["week:task_set_sha256"] : null;
    const planPinsSha = typeof plan?.inputs?.["week:multilang_payload_pins_sha256"] === "string" ? plan.inputs["week:multilang_payload_pins_sha256"] : null;
    const pinsFileOpt = opt("multilang-payload-pins") ? resolve(opt("multilang-payload-pins")!) : null;
    const weekOpt = opt("week") ? readWeek(resolve(opt("week")!)) : null;
    let ts: TaskSetSpec;
    if (pinned) {
      ts = pilotTaskSetOf(pinned, m, REPO, workDir!);
      if (planSha && ts.sha256 !== planSha) {
        return usage("pilot-report task set sha256 " + ts.sha256 + " does not match " + planPath + "'s " + planSha);
      }
      if (planPinsSha && pinned.multilang_payload_pins_sha256 && pinned.multilang_payload_pins_sha256 !== planPinsSha) {
        return usage("pilot-report multilang payload pins sha256 " + pinned.multilang_payload_pins_sha256 + " does not match " + planPath + "'s " + planPinsSha);
      }
      if (ts.harnessTaskSet === "swerebench-multilang" && planPinsSha && !pinned.multilang_payload_pins_sha256) {
        return usage("pilot-report " + join(workDir!, PILOT_TASK_SET) + " is missing multilang_payload_pins_sha256 recorded in " + planPath);
      }
      if (rawTsOpt !== undefined || tsFileOpt !== null) {
        const explicit = pilotTaskSetOf({ task_set: (rawTsOpt ?? pinned.task_set ?? "v1") as TaskSetId, task_set_file: tsFileOpt }, m);
        if (explicit.id !== ts.id || (explicit.sha256 && ts.sha256 && explicit.sha256 !== ts.sha256)) {
          return usage("pilot-report task set does not match " + join(workDir!, PILOT_TASK_SET));
        }
      }
    } else {
      const effectiveTs = (rawTsOpt ?? "v1") as TaskSetId;
      if (plan) {
        if (planTs && effectiveTs === "v1") {
          return usage("pilot-report --work " + workDir + " was prepared for task_set " + planTs + " (" + planPath + "), not v1; pass --task-set v2 --task-set-file <manifest.json>");
        }
        if (!planTs && effectiveTs === "v2") {
          return usage("pilot-report --task-set v2 does not match " + planPath + " (prepared as v1)");
        }
      }
      ts = pilotTaskSetOf({ task_set: effectiveTs, task_set_file: tsFileOpt }, m);
      if (planTs && ts.record !== planTs) {
        return usage("pilot-report task set " + ts.record + " does not match " + planPath + "'s " + planTs);
      }
      if (planSha && ts.sha256 !== planSha) {
        return usage("pilot-report task set sha256 " + ts.sha256 + " does not match " + planPath + "'s " + planSha);
      }
    }
    const pilotPinsSha = planPinsSha ?? pinned?.multilang_payload_pins_sha256 ?? (ts.payloadDigests && ts.sha256 ? ts.sha256 : null);
    if (pinsFileOpt) {
      if (!existsSync(pinsFileOpt)) return usage("--multilang-payload-pins file does not exist: " + pinsFileOpt);
      const gotSha = createHash("sha256").update(readFileSync(pinsFileOpt)).digest("hex");
      if (pilotPinsSha && gotSha !== pilotPinsSha) {
        return usage("pilot-report --multilang-payload-pins sha256 " + gotSha + " does not match pilot's frozen " + pilotPinsSha);
      }
    }
    if (weekOpt) {
      const weekTs = taskSetOf(weekOpt), modelTs = taskSetForModel(weekOpt, m);
      if (weekTs.id !== ts.id) {
        return usage("pilot-report task set " + ts.id + " does not match --week's " + weekTs.id);
      }
      if (weekTs.record !== ts.record) {
        return usage("pilot-report task set record " + ts.record + " does not match --week's " + weekTs.record);
      }
      const allowedShas = new Set([weekTs.sha256 ?? null, modelTs.sha256 ?? null]);
      if (!allowedShas.has(ts.sha256 ?? null)) {
        return usage("pilot-report task set sha256 " + (ts.sha256 ?? "none") + " does not match --week's " + (modelTs.sha256 ?? weekTs.sha256 ?? "none"));
      }
      if (ts.harnessTaskSet === "swerebench-multilang" || weekTs.harnessTaskSet === "swerebench-multilang") {
        const weekPins = resolveMultiLangPins(weekTs, weekOpt)?.sha256 ?? weekOpt.multilang_payload_pins_sha256 ?? null;
        if (!weekPins || !pilotPinsSha) {
          return usage("pilot-report multilang payload pins sha256 " + (pilotPinsSha ?? "missing") + " does not match --week's frozen " + (weekPins ?? "missing"));
        }
        if (pilotPinsSha !== weekPins) {
          let matched = false;
          if (ts.payloadDigests && ts.sha256 === pilotPinsSha) {
            try { resolveModelMultiLangPins(weekTs, ts, weekOpt); matched = true; } catch { matched = false; }
          }
          if (!matched) {
            return usage("pilot-report multilang payload pins sha256 " + pilotPinsSha + " does not match --week's frozen " + weekPins);
          }
        }
      }
    }
    const rows = rowsOf(rest[0] ?? usage(USAGE));
    const pilotSet = new Set(ts.pilot);
    const countedRows = ofModel(rows, m).filter((row) => pilotSet.has(row.task));
    const wantModel = modelOf(m, weekOpt ? seriesOf(weekOpt) : SERIES).id, badModel = countedRows.find((row) => row.model !== wantModel || (row.ran_model && row.ran_model !== wantModel));
    if (badModel) return usage("pilot-report table row " + badModel.trial + " ran " + (badModel.ran_model ?? badModel.model) + ", not " + wantModel);
    const planRunId = typeof plan?.run_id === "string" && plan.run_id.trim() ? plan.run_id.trim() : null;
    const planParts = workDir && plan && Array.isArray(plan.parts)
      ? new Set<string>(plan.parts.map((p: any) => String(p?.name ?? "")).filter(Boolean))
      : null;
    if (workDir && plan) {
      if (planParts && planParts.size > 0) {
        const badPart = countedRows.find((row) => {
          const basePart = String(row.part ?? "").replace(/(?:-relaunch|-a2)+$/, "");
          return !basePart || !planParts.has(basePart);
        });
        if (badPart) {
          return usage("pilot-report table row " + badPart.trial + " has part " + JSON.stringify(badPart.part) + ", which is not in " + planPath + " parts (" + [...planParts].join(", ") + ")");
        }
      }
      if (planRunId) {
        const badRun = countedRows.find((row) => row.run_id && row.run_id !== planRunId);
        if (badRun) {
          return usage("pilot-report table row " + badRun.trial + " has run_id " + badRun.run_id + ", which does not match " + planPath + "'s " + planRunId);
        }
      }
    }
    const pulledTrials = new Set<string>();
    const pulledByPart = new Map<string, Set<string>>();
    if (workDir && existsSync(workDir)) {
      for (const entry of readdirSync(workDir)) {
        const baseEntry = entry.replace(/(?:-relaunch|-a2)+$/, "");
        if (planParts && planParts.size > 0 && !planParts.has(baseEntry)) continue;
        const jobsRoot = join(workDir, entry, "pulled", "jobs");
        if (!existsSync(jobsRoot)) continue;
        if (ts.harnessTaskSet === "swerebench-multilang") {
          const mp = join(workDir, entry, "manifest.json");
          const pm = existsSync(mp) ? readJson(mp) : null;
          if (!pilotPinsSha || !pm || pm.multilang_payload_pins_sha256 !== pilotPinsSha) {
            return usage("pilot-report pulled part " + entry + " manifest.json multilang_payload_pins_sha256 does not match frozen " + (pilotPinsSha ?? "missing"));
          }
        }
        const exactSet = pulledByPart.get(entry) ?? new Set<string>();
        pulledByPart.set(entry, exactSet);
        for (const jobName of readdirSync(jobsRoot)) {
          const jd = join(jobsRoot, jobName);
          if (!statSync(jd).isDirectory()) continue;
          for (const tName of readdirSync(jd)) {
            const td = join(jd, tName);
            if (!statSync(td).isDirectory()) continue;
            const resObj = existsSync(join(td, "result.json")) ? readJson(join(td, "result.json")) : null;
            const tn = String(resObj?.trial_name ?? tName);
            pulledTrials.add(tn);
            pulledTrials.add(tName);
            exactSet.add(tn);
            exactSet.add(tName);
          }
        }
      }
    }
    const hasPulledForRow = (row: WeeklyRow) => {
      const exactPart = String(row.part ?? "");
      if (exactPart) {
        return Boolean(pulledByPart.get(exactPart)?.has(row.trial));
      }
      return pulledTrials.has(row.trial);
    };
    if (pulledTrials.size > 0) {
      const stray = countedRows.find((row) => !hasPulledForRow(row));
      if (stray) {
        return usage("pilot-report table row " + stray.trial + " was not found in " + workDir + " pulled pilot trials for part " + JSON.stringify(stray.part ?? ""));
      }
    }
    if (pilotPinsSha) {
      const badPinRow = countedRows.find((row) => row.payload_pins_sha256 && row.payload_pins_sha256 !== pilotPinsSha);
      if (badPinRow) {
        return usage("pilot-report table row " + badPinRow.trial + " payload_pins_sha256 " + badPinRow.payload_pins_sha256 + " does not match frozen " + pilotPinsSha);
      }
    }
    if ((weekOpt || workDir) && ts.harnessTaskSet === "swerebench-multilang") {
      if (!workDir || !plan || !planRunId) {
        return usage("pilot-report on swerebench-multilang requires --work with a prepared plan.json carrying run_id");
      }
      const allBoundByPinAndRun =
        countedRows.length > 0 &&
        Boolean(pilotPinsSha) &&
        countedRows.every((row) => row.payload_pins_sha256 === pilotPinsSha && row.run_id === planRunId);
      const allBoundByPulled =
        countedRows.length > 0 &&
        pulledTrials.size > 0 &&
        countedRows.every((row) => hasPulledForRow(row) && (!row.run_id || row.run_id === planRunId) && (!row.payload_pins_sha256 || row.payload_pins_sha256 === pilotPinsSha));
      if (!allBoundByPinAndRun && !allBoundByPulled) {
        return usage("pilot-report on swerebench-multilang requires table rows bound to --work (pulled pilot trials or matching run_id " + planRunId + " and payload_pins_sha256 " + (pilotPinsSha ?? "missing") + ")");
      }
    }
    const r = pilotCheck(rows, tarShasOf(m), ts.pilot, m, skillRoutingOf(m)), out = opt("out");
    const lines = ["== weekly pilot" + (m === "opus" ? "" : " (" + MODELS[m].name + ")") + ": " + ts.pilot.length + " tasks on every arm", ...r.lines, ...costLines(countedRows, m), "WEEKLY PILOT " + modelBanner(m) + (r.failed.length ? "FAIL " + r.failed.join(", ") : "PASS")];
    for (const l of lines) console.log(l);
    if (out) { mkdirSync(out, { recursive: true }); writeFileSync(join(out, "pilot-report.txt"), lines.join("\n") + "\n"); }
    return r.failed.length ? 1 : 0;
  }
  if (cmd === "report" || cmd === "record") {
    const work = resolve((cmd === "report" ? rest[1] : rest[0]) ?? usage(USAGE)), out = resolve(opt("out") ?? usage(USAGE)), w = readWeek(work), models = modelsOf(w), ts = taskSetOf(w), series = seriesOf(w);
    mkdirSync(out, { recursive: true });
    rmSync(join(out, "publish.json"), { force: true });
    let rec: PublishedRecord, lines: string[];
    const failedOf = (m: ModelKey) => [...w.setup_failed, ...(w.build_failed ?? [])].filter((x) => tarMatchesModel(x, m));
    const setupWhy = (m: ModelKey) => { const own = w.setup_failed.filter((x) => failedOf(m).includes(x)), other = failedOf(m).filter((x) => !own.includes(x)); return [...(own.length ? ["gstack's own ./setup failed for " + own.join(" and ")] : []), ...(other.length ? ["the arm build failed before gstack's ./setup for " + other.join(" and ") + " (BUILD_FAILED)"] : [])].join("; "); };
    if (cmd === "record") {
      if (w.decision.kind === "run" && models.every((m) => !failedOf(m).length)) return usage("the week ran; write its record with weekly report");
      if (w.decision.kind === "run" && models.some((m) => !failedOf(m).length)) return usage("a model's arms built; write the week's record with weekly report, which reads that model and records the other INCOMPLETE");
      const why = (m: ModelKey) => (w.decision.kind === "run" ? setupWhy(m) : (w.decision as { reason: string }).reason);
      rec = publicRecord(w, weekRecord(models.map((m) => ({ model: m, r: null, verdict: "INCOMPLETE" as Verdict, reason: why(m), effort: m === "sol" ? solEffortOf(w) : m === "astra" ? MODELS.astra.effort : undefined })), recordInput(w, "not run: no session ran", ts).input));
      lines = ["WEEKLY RECORD INCOMPLETE " + w.base + ": " + models.map((m) => (models.length > 1 ? m + ": " : "") + why(m)).join("; "), ...(w.comparison ? [noteOf(w)!] : [])];
    } else {
      const stops = opts("stopped").map((x) => { const [m, said] = x.includes("=") ? x.split("=") : ["opus", x], v = w.comparison && said === "REGRESSION" ? "HOLD" : said; if (!isModelKey(m!) || (v !== "HOLD" && v !== "GAIN")) usage("--stopped is HOLD, GAIN, sol=HOLD, sol=GAIN, neon=HOLD, neon=GAIN, astra=HOLD or astra=GAIN" + (w.comparison ? "; this week, REGRESSION for HOLD" : "")); return [m, v] as [ModelKey, "HOLD" | "GAIN"]; });
      const stoppedOf = (m: ModelKey) => stops.find((x) => x[0] === m)?.[1];
      const table = rest[0] ?? usage(USAGE);
      let live: WeeklyRow[] | undefined;
      const liveRows = () => (live ??= rowsOf(table));
      const per = models.map((m) => {
        const stopped = stoppedOf(m), st = stateOf(w, m), frozen = stopped !== undefined && st.look?.stop === stopped && !!st.look.rows_sha256;
        const noArms = models.length > 1 && !failedOf(m).length && !st.arms?.pass, unread = !!failedOf(m).length || noArms, rows = unread ? [] : frozen ? frozenLookRows(work, w, m) : ofModel(liveRows(), m);
        const gate = unread ? [] : reportGate(w, rows, stopped, m);
        if (gate.length && m !== "astra") usage("refused: " + (models.length > 1 ? m + ": " : "") + gate.join("; "));
        const gated = m === "astra" && gate.length > 0, kept = gated ? [] : rows;
        return { m, stopped, frozen, rows: kept, noArms, gate: gated ? gate : [], counted: reportRows(w, kept, stopped, m), parts: unread ? { caps: [], missing: [], unsettled: [] } : stopped ? { caps: m === "astra" ? partCapStops(work, m) : [], missing: [], unsettled: [] } : partProblems(work, m) };
      });
      const modelSpecs = Object.fromEntries(models.map((m) => [m, taskSetForModel(w, m)])) as Record<ModelKey, TaskSetSpec>;
      const mergedStrata = Object.assign({}, ...models.map((m) => modelSpecs[m]?.strata), ts.strata);
      const relOpts = { includeReliability: true, area: ts.area, strata: Object.keys(mergedStrata).length ? mergedStrata : undefined, seed: w.seed, series, note: noteOf(w) };
      const keptByModel = Object.fromEntries(per.map((x) => [x.m, x.counted.kept]));
      const allCounted = per.flatMap((x) => x.counted.rows);
      const mdTitle = "gstack weekly benchmark " + isoWeek(w.week_of ?? w.date).label;
      writeFileSync(join(out, "results.md"), resultsMarkdown(allCounted, keptByModel, mdTitle, models, relOpts));
      const nonAstra = models.filter((m) => m !== "astra");
      let checkFile = "results.md";
      if (models.includes("astra") && nonAstra.length) {
        checkFile = "results-weekly.md";
        writeFileSync(join(out, checkFile), resultsMarkdown(allCounted, keptByModel, mdTitle, nonAstra, relOpts));
      }
      const check = resultsCheck(work, out, models, checkFile, series, w.comparison), shared = [...opts("incomplete"), ...(nonAstra.length && !passed(check) ? ["gstack's results check: " + check] : [])];
      const readings: ModelReading[] = per.map((x) => {
        const st = stateOf(w, x.m), mts = modelSpecs[x.m]!;
        const wingEffort = x.m === "sol" ? solEffortOf(w) : x.m === "astra" ? MODELS.astra.effort : undefined;
        if (failedOf(x.m).length) return { model: x.m, r: null, verdict: "INCOMPLETE", reason: setupWhy(x.m), effort: wingEffort };
        if (x.noArms) return { model: x.m, r: null, verdict: "INCOMPLETE", reason: "the arms check never passed for " + modelOf(x.m, series).id + ", so none of its sessions count", effort: wingEffort };
        if (x.gate.length) return { model: x.m, r: null, verdict: "INCOMPLETE", reason: "Astra's table gate refused its sessions, so none count: " + x.gate.join("; "), effort: wingEffort };
        const incomplete = [...(st.look ? [] : ["the interim look was never recorded, so the week has no verdict"]), ...shared, ...capStopReason(x.parts.caps), ...missingReason(x.parts.missing), ...unsettledReason(x.parts.unsettled), ...(st.smoke?.rig.length ? ["the weekly smoke failed for a rig reason in " + st.smoke.rig.length + " of its checks"] : [])];
        return { model: x.m, r: reading({ rows: x.rows, run: mts.run, dropped: w.dropped, seed: w.seed, model: x.m, taskSet: mts, expectedEffort: wingEffort, incomplete, flags: [...(st.smoke?.flag ? [st.smoke.flag] : []), ...opts("flag")], stoppedAt: x.stopped ?? null }) };
      });
      rec = publicRecord(w, weekRecord(readings, recordInput(w, check, ts).input));
      const p = (x: number) => (100 * x).toFixed(1);
      lines = ["== weekly " + rec.week + " (" + w.base + "): candidate " + w.candidate.slice(0, 12) + " against stable " + w.stable_tag, ...(w.comparison ? ["  " + noteOf(w)] : []), "  verdict " + rec.verdict + (rec.stopped_early ? " (a model stopped at its look)" : "") + (rec.incomplete_reason ? ": " + rec.incomplete_reason : "")];
      for (const [i, x] of per.entries()) {
        const r = readings[i]!.r, st = stateOf(w, x.m);
        const mv = rec.model_verdicts[modelOf(x.m, series).id] ?? rec.advisory_models?.[modelOf(x.m, series).id];
        lines.push("  -- " + modelOf(x.m, series).name + ": " + (mv?.verdict ?? "INCOMPLETE") + (r?.incomplete_reason ? ": " + r.incomplete_reason : ""));
        if (r) {
          const s = r.stat, baseArm = baselineArmOf(x.m), activeArms = armNamesOf(x.m);
          lines.push("  candidate minus " + baseArm + ": " + p(s.d) + " points [" + p(s.lo) + ", " + p(s.hi) + "] at " + s.bound + " SE on " + s.n + " pairs over " + s.tasks + " tasks; z " + s.z.toFixed(3) + "; disagreement " + p(s.disagree) + "%, rho " + (s.rho === null ? "n/a" : s.rho.toFixed(3)) + ", realized MDD " + p(s.mdd) + " points (planned " + r.mdd_points + ")" + (r.stopped_early ? " (stopped at the look)" : ""),
            ...(baseArm === "stable" ? ["  candidate minus none (descriptive): " + (r.none.pairs >= 1 ? p(r.none.diff) + " points [" + p(r.none.lo) + ", " + p(r.none.hi) + "] on " + r.none.pairs + " pairs" : "n/a (0 pairs)")] : []),
            "  cost ratio, candidate over " + baseArm + ": " + (r.cost ? r.cost.ratio.toFixed(3) + " [" + r.cost.lo.toFixed(3) + ", " + r.cost.hi.toFixed(3) + "] on " + r.cost.tasks + " tasks" : "n/a"),
            "  ungraded sessions: " + activeArms.map((a) => a + " " + r.ungraded[a]).join(", ") + "; safety stops: " + activeArms.map((a) => a + " " + r.safety[a]).join(", ") + "; dropped " + r.dropped,
            ...formatWeeklyReliabilityLines(r));
        }
        lines.push(...x.parts.caps.map((c) => "  cap stop: " + c), ...x.parts.missing.map((m) => "  no result: " + m), ...x.parts.unsettled.map((m) => "  not settled: " + m), ...(x.frozen ? ["  rows: the look's frozen " + (st.look?.rows ?? lookRowsFile(x.m)) + ", not " + table] : []), ...(st.smoke ? [...st.smoke.rig, ...st.smoke.detail].map((y) => "  smoke: " + y) : []));
      }
      lines.push(...rec.flags.map((f) => "  FLAG " + f), "  results check: " + check);
    }
    writeJson(join(out, RECORD.asset), rec);
    recordFinishedRun({
      suite_id: "weekly-stable",
      scope: process.env.GSTACK_EVALS_FEATURE_FINDING_SCOPE,
      run_id: "weekly-" + rec.week,
      authoritative_revision: rec.candidate.sha.slice(0, 12),
      trigger_kind: rec.stopped_early ? "early_stop" : "durable_completion",
      verdict_path: join(out, RECORD.asset),
      decision: weekDecision(rec),
      producer_id: "geva-runner",
    });
    writeFileSync(join(out, "report.txt"), lines.join("\n") + "\n");
    writeFileSync(join(out, "page-row.md"), pageRow(w, rec) + "\n");
    writeJson(join(out, "publish.json"), { tag: recordInput(w, rec.results_check, ts).tag, week: rec.week, verdict: rec.verdict });
    for (const l of lines) console.log(l);
    return 0;
  }
  if (cmd === "page") {
    const out = resolve(rest[0] ?? usage(USAGE)), page = resolve(rest[1] ?? usage(USAGE)), rec = readJson(join(out, RECORD.asset));
    writeFileSync(page, addPageRow(readFileSync(page, "utf8"), readFileSync(join(out, "page-row.md"), "utf8").trim(), rec));
    console.log("added " + rec.week + " to series " + (rec.series ?? 1) + "'s table in " + page);
    return 0;
  }
  if (cmd === "publish") {
    const out = resolve(rest[0] ?? usage(USAGE)), p = readJson(join(out, "publish.json")), rec = readJson(join(out, RECORD.asset)), mismatch = publishMismatch(p, rec);
    if (mismatch) return usage("refused: " + mismatch);
    const planned = publishArgs(p, rec, out);
    if ("error" in planned) return usage("refused: " + planned.error);
    const args = planned.args;
    console.log("gh " + args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" "));
    if (rest.includes("--dry-run")) return 0;
    const r = gh(args);
    process.stdout.write(r.stdout ?? ""); process.stderr.write(r.stderr ?? "");
    return r.status === 0 ? 0 : 1;
  }
  return usage(USAGE);
}
if (import.meta.main) process.exit(await main(process.argv.slice(2)));
