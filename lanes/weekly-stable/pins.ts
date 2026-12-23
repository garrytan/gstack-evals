// Copyright (c) 2026 Garry Tan. MIT License.
// The weekly stable number's frozen values (lanes/weekly-stable/README.md): the preregistration and its pre-run changes, the
// task lists (v1 frozen SWE-rebench Python plus pluggable v2 task-set support), the arms, the size Garry picked (S390), the
// models (Claude Opus 5.6 in Claude Code, GPT-6.2 Sol in Codex CLI at effort high, and the feature-flagged Gemini 4 Neon wing
// through OpenRouter google-vertex/global), the items and caps, the stop bounds and the record's fixed fields.
import { join } from "node:path";
import { GPT63_ASTRA_CATALOG_SHA256, GPT63_ASTRA_LANEB_CATALOG_PATH, GPT63_ASTRA_TRIAL_CATALOG_PATH } from "../../src/adapters/codex/driver.ts";
import { CODEX } from "../codex-hooks/pins.ts";
import { ARMS, CLOSING } from "../delivery-route/pins.ts";

export { CODEX };
export const REPO = join(import.meta.dir, "../..");
export const PREREG = "wiki/plans/2026-11-22-geva-573-weekly-stable-prereg";
export const CHANGE1 = "wiki/plans/2026-11-22-geva-573-weekly-stable-pre-run-change-1";
export const CHANGE2 = "wiki/plans/2026-11-22-geva-573-weekly-stable-pre-run-change-2";
export const CHANGE3 = "wiki/plans/2026-11-22-geva-573-weekly-stable-pre-run-change-3";
export const CHANGE6 = "wiki/plans/2026-11-29-geva-612-weekly-stable-pre-run-change-6";
export const CHANGE8 = "wiki/plans/2026-12-05-weekly-stable-pre-run-change-8";
export const CHANGE9 = "wiki/plans/2026-12-05-weekly-stable-pre-run-change-9";
export const CHANGE10 = "wiki/plans/2026-12-06-weekly-stable-pre-run-change-10";
export const CHANGE11 = "wiki/plans/2026-12-06-weekly-stable-pre-run-change-11";
export const CHANGE12 = "wiki/plans/2026-12-23-weekly-stable-pre-run-change-12";
export const CHANGE13 = "wiki/plans/2026-12-23-weekly-stable-pre-run-change-13";
export const ASTRA_PREREG = "wiki/plans/2026-12-12-astra63-coding-and-review-prereg";

// tasks.txt: 80 "run" lines in run order, then the three "pilot" lines. s390-tasks.txt: all 130 in run order, its first 80
// the run lines. task-set-v2.json: 120 oracle-verified MultiLang bug tasks + 3 pilot tasks. task-set-v2-neon-20.json: frozen
// 20-task language-stratified MultiLang v2 subset for Gemini 4 Neon + the same 3 pilot tasks. All checked against these
// digests and their bundles' front matter.
export const TASKS = { file: PREREG + "/tasks.txt", sha256: "ea4f2f65f90a1f06f18c3c4c6d5a98d0313c7f9f733ac1ac1c7ea70e88ec4e86", run: 80, pilot: 3 } as const;
export const S390_TASKS = { file: CHANGE1 + "/s390-tasks.txt", sha256: "09e92ddec3ac05c92414cc66b8bf88271e9f820ab55db811b17ceeeeb4abd79e", tasks: 130 } as const;
export const V2_TASKS = { file: CHANGE9 + "/task-set-v2.json", sha256: "de85339f50f612d3d9131e9c9fb5bfef6329812694b78eb0e01a86e5c8f71c8a", tasks: 120, pilot: 3 } as const;
export const V2_NEON_TASKS = { file: CHANGE11 + "/task-set-v2-neon-20.json", sha256: "ed2c90eae9a6a85b44b1d25488f791fd5e6f02ef0ba9e3b27e4ca33e410751de", tasks: 20, pilot: 3 } as const;
export const V2_ASTRA_TASKS = { file: ASTRA_PREREG + "/task-set-v2-astra-40.json", sha256: "cb8389c048994b00e4f58f846e5a2de32505a2e624d43ca5237f9ebf80eb891a", tasks: 40, pilot: 3 } as const;
export const ASTRA_TASK_SETUP_REL = "lanes/weekly-stable/astra-task-setup.Dockerfile" as const;
export const ASTRA_TASK_SETUP = { file: join(REPO, ASTRA_TASK_SETUP_REL), sha256: "bf573ec362f40c3b4d800251799ca173ba048ee655511ddd9f46d8d28c5edeae" } as const;
export const ASTRA_CATALOG = { path: GPT63_ASTRA_LANEB_CATALOG_PATH, trialPath: GPT63_ASTRA_TRIAL_CATALOG_PATH, sha256: GPT63_ASTRA_CATALOG_SHA256 } as const;
export const TASK_SET = { name: "swerebench-r3a4", record: "v1", area: "python-bugfix" } as const;

export type TaskSetId = "v1" | "v2";
export const TASK_SET_IDS = ["v1", "v2"] as const;
export const isTaskSetId = (x: string): x is TaskSetId => (TASK_SET_IDS as readonly string[]).includes(x);
export const TASK_SETS = {
  v1: { id: "v1" as const, name: TASK_SET.name, record: "v1" as const, area: TASK_SET.area, tasks: 130, pilot: 3, lookTasks: 65, maxDropped: 13, maxUngraded: { candidate: 39, stable: 39, none: 13 } },
  v2: { id: "v2" as const, name: "swerebench-multilang", record: "v2" as const, area: "multilang-bugfix", tasks: 120, pilot: 3, lookTasks: 60, maxDropped: 12, maxUngraded: { candidate: 36, stable: 36, none: 12 } },
} as const;

// Unpinned weekly-stable Harbor agents (quick/laneb/runner/agent/laneb_weekly.py) enforcing eval-subject immunity
// (GSTACK_EVAL_SUBJECT=1 and auto_escalate=off) while keeping frozen quick/laneb/runner/agent/laneb_agent.py untouched.
export const WEEKLY_CLAUDE_AGENT = { name: "laneb-weekly-claude", import_path: "laneb_weekly:LanebWeeklyClaudeAgent" } as const;
export const WEEKLY_CODEX_AGENT = { name: "laneb-weekly-codex", import_path: "laneb_weekly:LanebWeeklyCodexAgent" } as const;

// gstack's arms are fetched from GitHub by sha; the resolver reads gstack's release gate from a full clone of the same repo.
// Claude Code arms install with the full loadout; Codex arms install the way gstack's README sets up a Codex user, with no
// --model (pre-run change 6). Gemini 4 Neon runs in Claude Code via OpenRouter (google-vertex/global) and shares Claude Code's
// arm tars, never building @google/gemini-cli or requiring GEMINI_API_KEY.
export const GSTACK = { repo: "https://github.com/garrytan/gstack.git", slug: "garrytan/gstack", setup: "./setup --host claude --no-browser --loadout full", loadout: "full", codexSetup: "./setup --host codex --no-browser" } as const;
export const WEEKLY_ARMS = { candidate: { sessions: 3 }, stable: { sessions: 3 }, none: { sessions: 1 } } as const;
export const ASTRA_ARMS = { candidate: { sessions: 3 }, none: { sessions: 3 } } as const;
export type WeeklyArm = keyof typeof WEEKLY_ARMS;
export const WEEKLY_ARM_NAMES = Object.keys(WEEKLY_ARMS) as WeeklyArm[];
export const ASTRA_ARM_NAMES = ["candidate", "none"] as const satisfies readonly WeeklyArm[];
export const GSTACK_ARMS = ["candidate", "stable"] as const;
export type GstackArm = (typeof GSTACK_ARMS)[number];
export const isWeeklyArm = (x: string): x is WeeklyArm => Object.hasOwn(WEEKLY_ARMS, x);
/** Active arms for a wing: Astra runs the preregistered 2-arm 3+3 paired contrast (candidate vs none); Opus/Sol/Neon run 3 arms. */
export const armNamesOf = (m: ModelKey): readonly WeeklyArm[] => (m === "astra" ? ASTRA_ARM_NAMES : WEEKLY_ARM_NAMES);
/** Planned sessions per task for one wing and arm. */
export const sessionsPerTaskOf = (m: ModelKey, a: WeeklyArm): number => (m === "astra" ? (a === "stable" ? 0 : 3) : WEEKLY_ARMS[a].sessions);
/** Primary paired baseline arm for one wing (plain "none" for Astra's 2-arm prereg, "stable" for weekly candidate-vs-stable wings). */
export const baselineArmOf = (m: ModelKey): WeeklyArm => (m === "astra" ? "none" : "stable");
export const NONE_TAR_SHA256 = "8bab483364e4153a832c0995d6bc06d2953af805f32ae70a2e40788965a6764e";
// B2's empty ~/.codex tar, byte for byte (quick/laneb/arms/manifests/b2/cx-none.json).
export const CX_NONE_TAR_SHA256 = "f62c63eb30ec31a2b49dab82c7f65e7e59d8bc2b7f8b76f5ae2a30597ddb1d6b";

// The weekly models. Each runs the same three arms and gets its own verdict, never pooled.
// Opus runs 8 sessions at once across 3 part VMs (120 tasks on v2, $3 allowance); Sol runs 6 in Codex CLI 0.170.0 at
// reasoning effort high across 3 part VMs (off by default in pre-run change 11); Neon runs 4 at once on 1 host VM in Claude
// Code routed through OpenRouter (google/gemini-4-neon-20261118 on google-vertex/global ZDR, 20-task stratified v2 slice,
// $5 allowance, pre-run change 11). Arm labels: Opus takes bare arm names, Sol takes cx-, Neon takes neon-; part work dirs
// are p1-p3, s1-s3, and n1.
export const MODELS = {
  opus: { id: "claude-opus-5-6", host: "claude-code", route: "anthropic", providerPin: null, name: "Claude Opus 5.6 in Claude Code", cells: "cells.weekly.json", allowanceUsd: 3, effort: null, concurrent: 8, dir: "p", vmHoursPerSession: 0.05, rates: { candidate: 0.48, stable: 0.48, none: 0.31 } },
  sol: { id: "gpt-6.2-sol", host: "codex-cli", route: "openai", providerPin: null, name: "GPT-6.2 Sol in Codex CLI " + CODEX.version, cells: "cells.weekly-sol.json", allowanceUsd: 3, effort: "high", concurrent: 6, dir: "s", vmHoursPerSession: 0.035, rates: { candidate: 0.27, stable: 0.27, none: 0.24 } },
  neon: { id: "google/gemini-4-neon-20261118", host: "claude-code", route: "openrouter", providerPin: "google-vertex/global", name: "Gemini 4 Neon in Claude Code (OpenRouter google-vertex/global)", cells: "cells.weekly-neon.json", allowanceUsd: 5, effort: null, concurrent: 4, dir: "n", vmHoursPerSession: 0.05, rates: { candidate: 2.09, stable: 1.91, none: 2.07 } },
  astra: { id: "gpt-6.3-astra", host: "codex-cli", route: "openai", providerPin: null, name: "GPT-6.3 Astra in Codex CLI " + CODEX.version, cells: "cells.weekly-astra.json", allowanceUsd: 7, effort: "high", concurrent: 6, dir: "a", vmHoursPerSession: 0.035, rates: { candidate: 1.12, stable: 1.12, none: 1.09 } },
} as const;
export type ModelKey = keyof typeof MODELS;
export const MODEL_KEYS = Object.keys(MODELS) as ModelKey[];
/** The series a new week belongs to (pre-run change 12). A change to any model above starts a new one: raise SERIES, set the
 *  first ISO week it covers and move the old ids into PAST_SERIES. Numbers from two series are never compared or put in one table. */
export const SERIES = 2;
export const SERIES_FIRST_WEEK = "2026-W52";
/** Why a model's paid parts don't start yet: the preregistration asks for its pilot again after a rig change, and this series' hasn't
 *  been recorded. Each model waits only for its own pilot. The dated change that records a pilot deletes its line here; the one that
 *  records the last also deletes this and the line in cli.ts that reads it. */
export const PILOT_DUE: Partial<Record<ModelKey, string>> = {
  opus: "the nine-session pilot on Claude Opus 5.6 and Claude Code 2.1.354 has no recorded result yet; run weekly-pilot, and record it in a dated pre-run change",
  neon: "the nine-session pilot on Gemini 4 Neon with its 1,048,576-token window has no recorded result yet; run weekly-pilot-neon, and record it in a dated pre-run change",
};
/** The two checks gstack asks of a plan this size that pre-run change 12 skipped. The record and the release notes name them. gstack
 *  only warns when they are missing, so on their own they never make a week INCOMPLETE. */
export const NOT_DONE: readonly string[] = ["a smoke run with a no-gstack baseline before the plan was frozen", "a comparison of stable with itself to measure noise"];
/** What each earlier series ran, so its weeks still open under their own models. Series 1 is 2026-W48 to 2026-W51. */
const PAST_SERIES: Record<number, Record<ModelKey, { id: string; name: string }>> = {
  1: {
    opus: { id: "claude-opus-5-5", name: "Claude Opus 5.5 in Claude Code" },
    sol: { id: "gpt-6.2-sol", name: "GPT-6.2 Sol in Codex CLI 0.170.0" },
    neon: { id: "google/gemini-4-neon-20261118", name: "Gemini 4 Neon in Claude Code (OpenRouter google-vertex/global)" },
    astra: { id: "gpt-6.3-astra", name: "GPT-6.3 Astra in Codex CLI 0.170.0" },
  },
};
/** A week's series: the one resolve recorded, or 1 for a week.json from before the field. No week means the current one. */
export function seriesOf(w: { series?: number } | null | undefined): number {
  const n = w ? (w.series ?? 1) : SERIES;
  if (typeof n !== "number" || (n !== SERIES && !Object.hasOwn(PAST_SERIES, n))) throw new Error("E_WEEKLY_PIN week.json's series " + JSON.stringify(n) + " is not one this lane has run (1 to " + SERIES + ")");
  return n;
}
/** The series an ISO week label (YYYY-Www) falls in. */
export const seriesOfLabel = (label: string) => (label < SERIES_FIRST_WEEK ? 1 : SERIES);
/** A wing's model id and name in a series. */
export const modelOf = (m: ModelKey, series: number = SERIES): { id: string; name: string } => PAST_SERIES[series]?.[m] ?? { id: MODELS[m].id, name: MODELS[m].name };
/** A model id's name in any series, or the id itself. */
export const nameOfId = (id: string) => [...Object.values(MODELS), ...Object.values(PAST_SERIES).flatMap((s) => Object.values(s))].find((m) => m.id === id)?.name ?? id;
/** The Claude Code each Claude wing's container installs. Opus 5.6 needs 2.1.354 or later: 2.1.312 doesn't know the model and
 *  runs it at effort high with a 200K window, not medium with 1M. Neon keeps Lane B's own runtime stages, and laneb_weekly.py gives it its real 1,048,576-token window. */
export const CLAUDE_CODE = { opus: "2.1.354", neon: "2.1.312" } as const;
export const OPUS_RUNTIME_STAGES_REL = "lanes/weekly-stable/opus-runtime-stages.Dockerfile" as const;
export const OPUS_RUNTIME_STAGES = { file: join(REPO, OPUS_RUNTIME_STAGES_REL), sha256: "895c6c2b40e67aa9f02e71ccc0750a0778ac161678d5190004b9734c06026fe2" } as const;
export const isModelKey = (x: string): x is ModelKey => Object.hasOwn(MODELS, x);
export const isCodexModel = (m: ModelKey): m is "sol" | "astra" => MODELS[m].host === "codex-cli";
/** Sol wing toggle: turned off by default in pre-run change 11 in favor of OpenRouter Gemini 4 Neon; set SOL_ENABLED=true in
 *  the environment (or pass sol=true to weekModels) to include Sol explicitly. Historical resolved weeks keep their own models. */
export const SOL_ENABLED = false;
export function solEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = env.SOL_ENABLED?.trim().toLowerCase();
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  return SOL_ENABLED;
}
/** Gemini 4 Neon wing toggle: enabled by default in pre-run change 11 (20-task stratified MultiLang v2 slice at $500/wk);
 *  set NEON_ENABLED=false in the environment (or pass neon=false to weekModels) to turn it off. */
export const NEON_ENABLED = true;
export function neonEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = env.NEON_ENABLED?.trim().toLowerCase();
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  return NEON_ENABLED;
}
/** Opt-in GPT-6.3 Astra wing toggle: strictly off by default so live weekly-stable runs stay Opus+Neon ($1,145/wk);
 *  set ASTRA_ENABLED=true (or pass astra=true to weekModels) to enable Astra explicitly. */
export const ASTRA_ENABLED = false;
export function astraEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = env.ASTRA_ENABLED?.trim().toLowerCase();
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  return ASTRA_ENABLED;
}
/** The models resolve writes into a new week: Opus, Sol when SOL_ENABLED=true, Neon while NEON_ENABLED is on, and Astra when ASTRA_ENABLED=true (default ["opus", "neon"]). */
export const weekModels = (sol: boolean = solEnabled(), neon: boolean = neonEnabled(), astra: boolean = astraEnabled()): ModelKey[] => [
  "opus",
  ...(sol ? (["sol"] as const) : []),
  ...(neon ? (["neon"] as const) : []),
  ...(astra ? (["astra"] as const) : []),
];
const CC_TAIL = ARMS.none.spec.slice("none".length);
const CX_TAIL = ":strip_snapshot=true:closing_line=" + CLOSING.key;
export const labelOf = (m: ModelKey, a: WeeklyArm) => (m === "sol" ? "cx-" + a : m === "neon" ? "neon-" + a : m === "astra" ? "astra-" + a : a);
/** The arm tar basename a model's arm uses: Opus and Neon share Claude Code arm tars; Sol and Astra share Codex cx-* arm tars. */
export const tarNameOf = (m: ModelKey, a: WeeklyArm) => (isCodexModel(m) ? "cx-" + a : a);
/** A label's model and arm: cx-<arm> is Sol's, neon-<arm> is Neon's, astra-<arm> is Astra's, a bare arm Opus's; null for any other label. */
export function armOfLabel(label: string): { model: ModelKey; arm: WeeklyArm } | null {
  if (label.startsWith("cx-")) {
    const arm = label.slice(3);
    return isWeeklyArm(arm) ? { model: "sol", arm } : null;
  }
  if (label.startsWith("neon-")) {
    const arm = label.slice(5);
    return isWeeklyArm(arm) ? { model: "neon", arm } : null;
  }
  if (label.startsWith("astra-")) {
    const arm = label.slice(6);
    return isWeeklyArm(arm) ? { model: "astra", arm } : null;
  }
  return isWeeklyArm(label) ? { model: "opus", arm: label } : null;
}
/** The launcher's arm spec. Opus: B1's tail as before. Sol: B2's Codex tail, gstack arms unattended.
 *  Neon: neon-<arm> reusing Claude Code's tar=<arm>. Astra: astra-<arm> reusing Codex's tar=cx-<arm>, gstack arms unattended. */
export const specOf = (m: ModelKey, a: WeeklyArm): string =>
  m === "opus"
    ? (a === "none" ? ARMS.none.spec : a + ":tar=" + a + CC_TAIL)
    : m === "neon"
      ? labelOf("neon", a) + ":tar=" + a + CC_TAIL
      : m === "astra"
        ? labelOf("astra", a) + ":tar=" + tarNameOf("astra", a) + (a === "none" ? "" : ":session_kind=unattended") + CX_TAIL
        : labelOf("sol", a) + (a === "none" ? "" : ":session_kind=unattended") + CX_TAIL;
export const labelsOf = (m: ModelKey) => armNamesOf(m).map((a) => labelOf(m, a));
export const noneTarOf = (m: ModelKey) => (isCodexModel(m) ? CX_NONE_TAR_SHA256 : NONE_TAR_SHA256);

export const SOL_LINE = "gpt-6.2-sol not run: it joins once its own pilot passes and a dated change switches it on (pre-run change 6)";

// S390 (pre-run change 1, section 5; Garry's pick, 2026-11-22). The parts hold whole tasks in run order: 44, 43 and 43.
export const S390 = {
  tasks: 130,
  parts: 3,
  partsAtOnce: 3,
  look: { tasks: 65, z: 2.797 },
  zEnd: 1.977,
  zPower: 0.8416,
  mddPoints: 5.5,
  maxDropped: 13,
  maxUngraded: { candidate: 39, stable: 39, none: 13 },
  safetyFlag: 3,
  costFlag: 1.1,
  bootstrap: 10_000,
  realizedMddWatch: 6,
} as const;

// Items. L1 runs one item's parts one after another on one host. Opus and Sol run 3 items at once (ws-<YYYY-MM-DD>-1..3,
// ws-<YYYY-MM-DD>-sol-1..3), while Neon runs 1 item on 1 host (ws-<YYYY-MM-DD>-neon-1, pre-run change 11, 20-task slice)
// (the UTC date of the week's start; a re-measure inserts -r<n> after the date). Part 1 of each model also runs that
// model's smoke. Opus holds $535 model + $75 Ubicloud = $610 ($204, $203, $203), Sol holds $320 + $35 = $355 ($119, $118, $118),
// and Neon holds $465 + $15 = $480 ($480 in 1 part); the launch guard adds every part of the week's models and the weekly
// thread's own meter ($35 Opus + $20 Sol + $20 Neon) against the week stop: $645 Opus alone, $1,145 Opus+Neon, $1,020
// Opus+Sol, $1,520 Opus+Sol+Neon.
export const WEEK_CAPS = {
  opus: { model: 535, ubicloud: 75, meter: 35 },
  sol: { model: 320, ubicloud: 35, meter: 20 },
  neon: { model: 465, ubicloud: 15, meter: 20 },
  astra: { model: 348, ubicloud: 18, meter: 20 },
} as const;
export const wingPaid = (m: ModelKey) => WEEK_CAPS[m].model + WEEK_CAPS[m].ubicloud;
export const weekStop = (models: readonly ModelKey[]) => models.reduce((x, m) => x + wingPaid(m) + WEEK_CAPS[m].meter, 0);
export const PART_CAPS = { opus: [204, 203, 203], sol: [119, 118, 118], neon: [480], astra: [366] } as const;
export const partsOf = (m: ModelKey) => PART_CAPS[m].length;
export const PILOT = { item: "weekly-pilot", capUsd: 20, concurrent: 2, settleCaps: { candidate: 5, stable: 5, none: 3.5 } } as const;
export const SOL_PILOT = { item: "weekly-pilot-sol", capUsd: 20, concurrent: 2, settleCaps: { candidate: 3, stable: 3, none: 2 } } as const;
export const NEON_PILOT = { item: "weekly-pilot-neon", capUsd: 35, concurrent: 2, settleCaps: { candidate: 9, stable: 9, none: 9 } } as const;
/** Astra's part VM size (R148): standard-16 matches L1.vm.storageGib (640 GiB) because MultiLang v2 Part 2 images total 60.13 GB compressed (~150-180 GB uncompressed), exceeding standard-4's 160 GiB Ubicloud storage limit. */
export const ASTRA_VM_SIZE = "standard-16";
export const ASTRA_PILOT = { item: "weekly-pilot-astra", capUsd: 20, concurrent: 1, settleCaps: { candidate: 6, stable: 0, none: 6 } } as const;
export const PILOTS = { opus: PILOT, sol: SOL_PILOT, neon: NEON_PILOT, astra: ASTRA_PILOT } as const;
export const WEEK_ITEM = /^ws-(\d{4}-\d{2}-\d{2})(-r[1-9]\d*)?-(sol-|neon-|astra-)?([1-3])$/;
export const isPilot = (x: string) => x === PILOT.item || x === SOL_PILOT.item || x === NEON_PILOT.item || x === ASTRA_PILOT.item;
export function isItem(x: string): boolean {
  if (isPilot(x)) return true;
  const match = WEEK_ITEM.exec(x);
  if (!match) return false;
  const model: ModelKey = match[3] === "sol-" ? "sol" : match[3] === "neon-" ? "neon" : match[3] === "astra-" ? "astra" : "opus";
  return Number(match[4]) <= partsOf(model);
}
/** The model an item runs: a Sol pilot or ws-...-sol-<k> is Sol's, Neon's or Astra's similarly, else Opus's. */
export function modelOfItem(x: string): ModelKey {
  if (x === SOL_PILOT.item) return "sol";
  if (x === NEON_PILOT.item) return "neon";
  if (x === ASTRA_PILOT.item) return "astra";
  const wing = WEEK_ITEM.exec(x)?.[3];
  return wing === "sol-" ? "sol" : wing === "neon-" ? "neon" : wing === "astra-" ? "astra" : "opus";
}

export const WEEKLY = {
  hostRoot: "weekly",
  ledgerPort: "9953",
  armManifests: "arms/manifests/weekly",
  armsDirEnv: "WEEKLY_ARMS_DIR",
  taskSetFileEnv: "WEEKLY_TASK_SET_FILE",
  vmTtlHours: 36,
  /** The launch window (pre-run change 6, after GSTA-36 and GEVA-2 moved it): Friday 22:00 UTC, ending about Saturday 05:30;
   *  GSTA-36 hears of a HOLD, an INCOMPLETE or a run still going at 06:30. */
  window: { startUtc: "Fri 22:00", endUtc: "Sat 05:30", pingUtc: "Sat 06:30", cron: "0 22 * * 5" },
  /** GAIN, NO CHANGE and FLAG lines stop counting this many days after the run started; a HOLD never goes stale. */
  staleDays: 9,
  /** The launch guard refuses a meter reading older than this (pre-run change 3). */
  meterMaxAgeMinutes: 60,
} as const;

export const RECORD = {
  schema: 1,
  repo: "garrytan/gstack-evals",
  asset: "weekly.json",
  interval: 0.95,
  prereg: "https://github.com/garrytan/gstack-evals/tree/main/" + PREREG,
} as const;

/** What a week compares. "released" is Stable against the Stable release before it, when no newer commit is green (pre-run change
 *  13). Its record goes under its own tag, which gstack's release cut never reads, and says REGRESSION where a candidate week says
 *  HOLD, because the release has already shipped. */
export type Comparison = "released";
export const RELEASED_SUFFIX = "-released";
export const releasedNote = (candidate: string, stable: string) =>
  "This compares Stable " + candidate + " with the Stable release before it, " + stable + ", because no newer commit had passed gstack's release gate. " + candidate + " is already released, so this shows what that release changed. It is not advice on whether to release it.";
