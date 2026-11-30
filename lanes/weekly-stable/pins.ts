// Copyright (c) 2026 Garry Tan. MIT License.
// The weekly stable number's frozen values (lanes/weekly-stable/README.md): the preregistration and its pre-run changes, the
// task lists, the arms, the size Garry picked (S390), the two models (pre-run change 6 adds GPT-6.2 Sol in Codex CLI beside
// Claude Opus 5.5 in Claude Code), the items and caps, the stop bounds and the record's fixed fields.
import { join } from "node:path";
import { CODEX } from "../codex-hooks/pins.ts";
import { ARMS, CLOSING } from "../delivery-route/pins.ts";

export { CODEX };
export const REPO = join(import.meta.dir, "../..");
export const PREREG = "wiki/plans/2026-11-22-geva-573-weekly-stable-prereg";
export const CHANGE1 = "wiki/plans/2026-11-22-geva-573-weekly-stable-pre-run-change-1";
export const CHANGE2 = "wiki/plans/2026-11-22-geva-573-weekly-stable-pre-run-change-2";
export const CHANGE3 = "wiki/plans/2026-11-22-geva-573-weekly-stable-pre-run-change-3";
export const CHANGE6 = "wiki/plans/2026-11-29-geva-612-weekly-stable-pre-run-change-6";

// tasks.txt: 80 "run" lines in run order, then the three "pilot" lines. s390-tasks.txt: all 130 in run order, its first 80
// the run lines. Both are checked against these digests and their bundles' front matter.
export const TASKS = { file: PREREG + "/tasks.txt", sha256: "ea4f2f65f90a1f06f18c3c4c6d5a98d0313c7f9f733ac1ac1c7ea70e88ec4e86", run: 80, pilot: 3 } as const;
export const S390_TASKS = { file: CHANGE1 + "/s390-tasks.txt", sha256: "09e92ddec3ac05c92414cc66b8bf88271e9f820ab55db811b17ceeeeb4abd79e", tasks: 130 } as const;
export const TASK_SET = { name: "swerebench-r3a4", record: "v1", area: "python-bugfix" } as const;

// gstack's arms are fetched from GitHub by sha; the resolver reads gstack's release gate from a full clone of the same repo.
// Claude Code arms install with the full loadout; Codex arms install the way gstack's README sets up a Codex user, with no
// --model (pre-run change 6).
export const GSTACK = { repo: "https://github.com/garrytan/gstack.git", slug: "garrytan/gstack", setup: "./setup --host claude --no-browser --loadout full", loadout: "full", codexSetup: "./setup --host codex --no-browser" } as const;
export const WEEKLY_ARMS = { candidate: { sessions: 3 }, stable: { sessions: 3 }, none: { sessions: 1 } } as const;
export type WeeklyArm = keyof typeof WEEKLY_ARMS;
export const WEEKLY_ARM_NAMES = Object.keys(WEEKLY_ARMS) as WeeklyArm[];
export const GSTACK_ARMS = ["candidate", "stable"] as const;
export type GstackArm = (typeof GSTACK_ARMS)[number];
export const isWeeklyArm = (x: string): x is WeeklyArm => Object.hasOwn(WEEKLY_ARMS, x);
export const NONE_TAR_SHA256 = "8bab483364e4153a832c0995d6bc06d2953af805f32ae70a2e40788965a6764e";
// B2's empty ~/.codex tar, byte for byte (quick/laneb/arms/manifests/b2/cx-none.json).
export const CX_NONE_TAR_SHA256 = "f62c63eb30ec31a2b49dab82c7f65e7e59d8bc2b7f8b76f5ae2a30597ddb1d6b";

// The two models (pre-run change 6). Each runs the same three arms on the same tasks and gets its own verdict, never pooled.
// Opus runs 8 sessions at once on each part VM (pre-run change 6, from 6); Sol runs 6. Sol's planning rates are B2's measured
// means on these 130 tasks, and its part VM's hours a session in the projection are 0.035 (B2's per-session wall times with W48's per-slot overhead, about 355 s a slot at 6 at once, doubled), where Opus keeps B1's 0.05; its effort is Codex's default for the model, low, as B2 ran it. A model's arm labels: Opus's are
// the arm names, Sol's take cx- (cx-candidate, cx-stable, cx-none), and its part work dirs are s1 to s3 beside Opus's p1 to p3.
export const MODELS = {
  opus: { id: "claude-opus-5-5", host: "claude-code", name: "Claude Opus 5.5 in Claude Code", cells: "cells.weekly.json", allowanceUsd: 3, effort: null, concurrent: 8, dir: "p", vmHoursPerSession: 0.05, rates: { candidate: 0.48, stable: 0.48, none: 0.31 } },
  sol: { id: "gpt-6.2-sol", host: "codex-cli", name: "GPT-6.2 Sol in Codex CLI " + CODEX.version, cells: "cells.weekly-sol.json", allowanceUsd: 3, effort: "low", concurrent: 6, dir: "s", vmHoursPerSession: 0.035, rates: { candidate: 0.14, stable: 0.14, none: 0.101 } },
} as const;
export type ModelKey = keyof typeof MODELS;
export const MODEL_KEYS = Object.keys(MODELS) as ModelKey[];
export const isModelKey = (x: string): x is ModelKey => Object.hasOwn(MODELS, x);
/** Sol's counted weeks start once its own pilot passed and a dated change set this true (pre-run change 6; turned on by pre-run
 *  change 7 after weekly-pilot-sol passed). */
export const SOL_ENABLED = true;
/** The models resolve writes into a new week: Opus, and Sol while SOL_ENABLED is on. */
export const weekModels = (sol: boolean = SOL_ENABLED): ModelKey[] => (sol ? ["opus", "sol"] : ["opus"]);
const CC_TAIL = ARMS.none.spec.slice("none".length);
const CX_TAIL = ":strip_snapshot=true:closing_line=" + CLOSING.key;
export const labelOf = (m: ModelKey, a: WeeklyArm) => (m === "sol" ? "cx-" + a : a);
/** A label's model and arm: cx-<arm> is Sol's, a bare arm Opus's; null for any other label. */
export function armOfLabel(label: string): { model: ModelKey; arm: WeeklyArm } | null {
  const sol = label.startsWith("cx-"), arm = sol ? label.slice(3) : label;
  return isWeeklyArm(arm) ? { model: sol ? "sol" : "opus", arm } : null;
}
/** The launcher's arm spec. Opus: B1's tail as before. Sol: B2's Codex tail, the gstack arms in gstack's unattended session
 *  kind as B2 ran them (lanes/test-first/pins.ts). */
export const specOf = (m: ModelKey, a: WeeklyArm): string =>
  m === "opus" ? (a === "none" ? ARMS.none.spec : a + ":tar=" + a + CC_TAIL) : labelOf("sol", a) + (a === "none" ? "" : ":session_kind=unattended") + CX_TAIL;
export const labelsOf = (m: ModelKey) => WEEKLY_ARM_NAMES.map((a) => labelOf(m, a));
export const noneTarOf = (m: ModelKey) => (m === "sol" ? CX_NONE_TAR_SHA256 : NONE_TAR_SHA256);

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

// Items. L1 runs one item's parts one after another on one host, so a week's three parts per model run as three items at
// once, each on its own host: ws-<YYYY-MM-DD>-<k> for Opus's part k and ws-<YYYY-MM-DD>-sol-<k> for Sol's (the UTC date of
// the week's start; a re-measure inserts -r<n> after the date). Part 1 of each model also runs that model's smoke. Opus's
// items hold its paid lines ($535 model + $75 Ubicloud = $610, split $204, $203 and $203) and Sol's hold its own ($196 + $35 =
// $231, $77 each); the launch guard adds every part of the week's models and the weekly thread's own meter ($35, plus $20 with
// Sol) against the week stop: $645 for Opus alone, $896 with Sol. The pilots are one-time items of their own.
export const WEEK_CAPS = { opus: { model: 535, ubicloud: 75, meter: 35 }, sol: { model: 196, ubicloud: 35, meter: 20 } } as const;
export const wingPaid = (m: ModelKey) => WEEK_CAPS[m].model + WEEK_CAPS[m].ubicloud;
export const weekStop = (models: readonly ModelKey[]) => models.reduce((x, m) => x + wingPaid(m) + WEEK_CAPS[m].meter, 0);
export const PART_CAPS = { opus: [204, 203, 203], sol: [77, 77, 77] } as const;
export const PILOT = { item: "weekly-pilot", capUsd: 20, concurrent: 2, settleCaps: { candidate: 5, stable: 5, none: 3.5 } } as const;
export const SOL_PILOT = { item: "weekly-pilot-sol", capUsd: 20, concurrent: 2, settleCaps: { candidate: 3, stable: 3, none: 2 } } as const;
export const PILOTS = { opus: PILOT, sol: SOL_PILOT } as const;
export const WEEK_ITEM = /^ws-(\d{4}-\d{2}-\d{2})(-r[1-9]\d*)?-(sol-)?([1-3])$/;
export const isPilot = (x: string) => x === PILOT.item || x === SOL_PILOT.item;
export const isItem = (x: string) => isPilot(x) || WEEK_ITEM.test(x);
/** The model an item runs: a Sol pilot or a ws-...-sol-<k> part is Sol's, anything else Opus's. */
export const modelOfItem = (x: string): ModelKey => (x === SOL_PILOT.item || WEEK_ITEM.exec(x)?.[3] ? "sol" : "opus");

export const WEEKLY = {
  hostRoot: "weekly",
  ledgerPort: "9953",
  armManifests: "arms/manifests/weekly",
  armsDirEnv: "WEEKLY_ARMS_DIR",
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
