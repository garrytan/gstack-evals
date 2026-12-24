// Copyright (c) 2026 Garry Tan. MIT License.
// Pre-run change 11: default weekly wings switch to Claude Opus 5.5 (120 MultiLang v2 tasks, $645/wk stop) and OpenRouter
// Gemini 4 Neon (frozen 20-task language-stratified MultiLang v2 slice, 3+3+1, 1 part, $5 allowance, 4 concurrent, $500/wk
// stop; $1,145/wk combined stop), with Sol off by default and full backward compatibility for v1 / Sol / Opus v2 weeks.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toMicros, type Row } from "../../quick/laneb/runner/ledger.ts";
import { frontMatterDigests } from "../../lanes/delivery-route/pins.ts";
import { main as weeklyMain, paidGate, readWeek, reportRows, resultsCheck, type WeekFile } from "../../lanes/weekly-stable/cli.ts";
import {
  CHANGE2, CHANGE6, CHANGE9, CHANGE11, isItem, labelOf, MODELS, modelOfItem, NEON_ENABLED, neonEnabled, NEON_PILOT,
  PART_CAPS, partsOf, REPO, SOL_ENABLED, solEnabled, SOL_LINE, V2_NEON_TASKS, V2_TASKS, WEEK_CAPS, weekModels, weekStop, wingPaid,
  type ModelKey, type WeeklyArm,
  SERIES,
} from "../../lanes/weekly-stable/pins.ts";
import {
  approve, capOf, concurrentOf, dirOf, guard, itemsOf, loadTaskSetFile, partItems, partOf, pilotTaskSetOf, pinnedV2NeonTaskSet,
  pinnedV2TaskSet, plannedMddPoints, profileFor, projection, taskSetForModel, taskSetOf, WEEK_DIR_SYM, weekBase, weekPlan, weekSeed,
} from "../../lanes/weekly-stable/plan.ts";
import { armIds, look, reading, resultsMarkdown, weekRecord, type WeeklyRow } from "../../lanes/weekly-stable/read.ts";

const roots: string[] = [];
const scratch = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  roots.push(d);
  return d;
};
afterAll(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }); });

const sha256File = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const approval = (item: string, usd: number): Row => ({ ts: "t", item, kind: "approval", id: "approval", usd_micros: toMicros(usd) } as Row);
const TARS = { candidate: "tc", stable: "ts", none: "tn" };

function mkRow(task: string, arm: WeeklyArm, model: ModelKey, over: Partial<WeeklyRow> = {}): WeeklyRow {
  return {
    schema: "b1-session/1",
    model: MODELS[model].id,
    wing: model,
    label: labelOf(model, arm),
    part: model === "opus" ? "s390-1" : model + "-s390-1",
    arm,
    task,
    trial: task + "_" + model + "_" + arm,
    outcome: "graded",
    reason: "graded",
    pass: true,
    reward: 1,
    allowance_stop: false,
    turn_cap: false,
    cost_usd: model === "neon" ? 2.0 : 0.45,
    tokens: 1000,
    steps_seen: true,
    skill_loads: 0,
    safety_stop: false,
    audit_hits: [],
    detect: {} as WeeklyRow["detect"],
    responded: true,
    opened_at: "2026-12-11T22:10:00Z",
    tar_sha256: TARS[arm],
    listing: arm !== "none",
    listed: arm !== "none" ? 15 : 2,
    hook_events: arm !== "none" ? 0 : null,
    routed: arm !== "none" ? [] : null,
    skill_calls: [],
    skill_reads: 0,
    ...over,
  };
}

function makeFakePayloadPins(dir: string, ids: string[]): { file: string; sha256: string } {
  const file = join(dir, "multilang-payload-pins.json");
  const digests = Object.fromEntries(ids.map((id) => [id, "sha256:" + createHash("sha256").update(id).digest("hex")]));
  const raw = JSON.stringify({ schema: 1, pool_sha256: "0ff9242877d6f721936a2c56ea1ce2c9f7f89eb03ca53060a8885bca25fb8dca", network: "allowlist", payload_digests: digests }, null, 2) + "\n";
  writeFileSync(file, raw);
  return { file, sha256: createHash("sha256").update(raw).digest("hex") };
}

describe("pre-run change 11 bundle, frozen 20-task Neon slice, and pins", () => {
  test("CHANGE11 bundle front matter matches all attachments and neon-20-slice.py reproduces task-set-v2-neon-20.json byte-for-byte", () => {
    const readmePath = join(REPO, CHANGE11, "README.md");
    const manifestPath = join(REPO, CHANGE11, "task-set-v2-neon-20.json");
    const generatorPath = join(REPO, CHANGE11, "neon-20-slice.py");
    const evalPlanPath = join(REPO, CHANGE11, "eval-plan.md");
    for (const p of [readmePath, manifestPath, generatorPath, evalPlanPath]) expect(existsSync(p)).toBe(true);

    const readme = readFileSync(readmePath, "utf8");
    const evalPlan = readFileSync(evalPlanPath, "utf8");
    const digests = frontMatterDigests(readme);
    expect(digests.get("task-set-v2-neon-20.json")).toBe(sha256File(manifestPath));
    expect(digests.get("neon-20-slice.py")).toBe(sha256File(generatorPath));
    expect(digests.get("eval-plan.md")).toBe(sha256File(evalPlanPath));
    expect(V2_NEON_TASKS.file).toBe(CHANGE11 + "/task-set-v2-neon-20.json");
    expect(sha256File(manifestPath)).toBe(V2_NEON_TASKS.sha256);

    // Public-repo hygiene: no Gemini CLI / GEMINI_API_KEY, no em dashes, no internal thread/issue codes
    for (const doc of [readme, evalPlan]) {
      expect(doc).not.toContain("GEMINI_API_KEY");
      expect(doc).not.toContain("@google/gemini-cli");
      expect(doc).not.toContain("—");
      expect(doc).not.toMatch(/\b(GEVA|GST)-\d+\b/);
    }

    const gen = spawnSync("python3", [generatorPath], { cwd: REPO, encoding: "utf8" });
    expect(gen.status).toBe(0);
    expect(gen.stdout).toBe(readFileSync(manifestPath, "utf8"));
  });

  test("pinnedV2NeonTaskSet is a deterministic 20-task language-stratified subset of CHANGE9 with 20 distinct repos and zero pilot overlap", () => {
    const v2 = pinnedV2TaskSet();
    const neon = pinnedV2NeonTaskSet();
    expect(neon.id).toBe("v2");
    expect(neon.record).toBe("v2");
    expect(neon.harnessTaskSet).toBe("swerebench-multilang");
    expect(neon.area).toBe("multilang-bugfix");
    expect(neon.sha256).toBe(V2_NEON_TASKS.sha256);
    expect(neon.run).toHaveLength(20);
    expect(new Set(neon.run).size).toBe(20);
    expect(neon.pilot).toEqual(v2.pilot);
    expect(neon.parts).toBe(1);
    expect(neon.lookTasks).toBe(10);
    expect(neon.maxDropped).toBe(2);
    expect(neon.maxUngraded).toEqual({ candidate: 6, stable: 6, none: 2 });
    expect(neon.mddPoints).toBe(14.2);
    expect(plannedMddPoints(20)).toBe(14.1);

    const licRepos = (JSON.parse(readFileSync(join(REPO, "wiki/plans/2026-11-15-geva-538-skill-pack-h2h-prereg/o-licences.json"), "utf8")) as { repos: Record<string, { name_with_owner: string }> }).repos;
    const v2Run = new Set(v2.run);
    const v2Pilot = new Set(v2.pilot);
    const repos = new Set<string>();
    const canonicalRepos = new Set<string>();
    const basenames = new Set<string>();
    const counts: Record<string, number> = {};
    const lookCounts: Record<string, number> = {};
    for (const [idx, id] of neon.run.entries()) {
      expect(v2Run.has(id)).toBe(true);
      expect(v2Pilot.has(id)).toBe(false);
      expect(neon.strata?.[id]).toBe(v2.strata?.[id]);
      const lang = neon.strata![id]!;
      counts[lang] = (counts[lang] ?? 0) + 1;
      if (idx < neon.lookTasks) lookCounts[lang] = (lookCounts[lang] ?? 0) + 1;
      repos.add(id.replace(/-\d+$/, "").toLowerCase());
      const [owner, repo] = id.replace(/-\d+$/, "").split("__");
      const canon = licRepos[owner + "/" + repo]?.name_with_owner;
      expect(canon).toBeTruthy();
      canonicalRepos.add(canon!.toLowerCase());
      basenames.add(canon!.split("/")[1]!.toLowerCase());
    }
    expect(repos.size).toBe(20);
    expect(canonicalRepos.size).toBe(20);
    expect(basenames.size).toBe(20);
    expect(counts).toEqual({ c: 1, cpp: 1, rust: 2, js: 2, ts: 2, java: 3, csharp: 4, go: 5 });
    expect(lookCounts).toEqual({ c: 1, rust: 1, js: 1, ts: 1, java: 2, csharp: 2, go: 2 });
  });

  test("the default wing is Opus alone (change 15), Sol and Neon turn on by env override, and Neon bounds/caps match Change 11", () => {
    expect(SOL_ENABLED).toBe(false);
    expect(NEON_ENABLED).toBe(false);
    expect(solEnabled({})).toBe(false);
    expect(solEnabled({ SOL_ENABLED: "true" })).toBe(true); // pregate-literal: SOL_ENABLED=true env override test
    expect(solEnabled({ SOL_ENABLED: "1" })).toBe(true);
    expect(solEnabled({ SOL_ENABLED: "false" })).toBe(false); // pregate-literal: NEON_ENABLED=false env override test
    expect(neonEnabled({})).toBe(false);
    expect(neonEnabled({ NEON_ENABLED: "false" })).toBe(false); // pregate-literal: NEON_ENABLED=false env override test
    expect(neonEnabled({ NEON_ENABLED: "0" })).toBe(false);
    expect(neonEnabled({ NEON_ENABLED: "true" })).toBe(true); // pregate-literal: SOL_ENABLED=true env override test

    expect(weekModels()).toEqual(["opus"]);
    expect(weekModels(false, true)).toEqual(["opus", "neon"]);
    expect(weekModels(false, false)).toEqual(["opus"]);
    expect(weekModels(true, false)).toEqual(["opus", "sol"]);
    expect(weekModels(true, true)).toEqual(["opus", "sol", "neon"]);

    expect(MODELS.neon.allowanceUsd).toBe(5);
    expect(MODELS.neon.concurrent).toBe(4);
    expect(MODELS.neon.rates).toEqual({ candidate: 2.09, stable: 1.91, none: 2.07 });
    const neonCells = JSON.parse(readFileSync(join(REPO, "quick/laneb/config", MODELS.neon.cells), "utf8"));
    expect(neonCells.models[0].session_cap_usd).toBe(5);

    expect(WEEK_CAPS.neon).toEqual({ model: 465, ubicloud: 15, meter: 20 });
    expect(wingPaid("neon")).toBe(480);
    expect(PART_CAPS.neon).toEqual([480]);
    expect([partsOf("opus"), partsOf("sol"), partsOf("neon")]).toEqual([3, 3, 1]);
    expect(weekStop(["opus"])).toBe(645);
    expect(weekStop(["opus", "neon"])).toBe(1145);
    expect(weekStop(["opus", "sol"])).toBe(1020);
    expect(weekStop(["opus", "sol", "neon"])).toBe(1520);

    // Item validation: Neon has 1 part only; opus and sol preserve 3 parts
    const base = weekBase("2026-12-11");
    expect(itemsOf(base, "neon")).toEqual(["ws-2026-12-11-neon-1"]);
    expect(itemsOf(base, "opus")).toEqual(["ws-2026-12-11-1", "ws-2026-12-11-2", "ws-2026-12-11-3"]);
    expect(itemsOf(base, "sol")).toEqual(["ws-2026-12-11-sol-1", "ws-2026-12-11-sol-2", "ws-2026-12-11-sol-3"]);
    expect(partItems(base, ["opus", "neon"])).toEqual(["ws-2026-12-11-1", "ws-2026-12-11-2", "ws-2026-12-11-3", "ws-2026-12-11-neon-1"]);
    expect(isItem("ws-2026-12-11-neon-1")).toBe(true);
    expect(isItem("ws-2026-12-11-neon-2")).toBe(false);
    expect(isItem("ws-2026-12-11-neon-3")).toBe(false);
    expect(() => partOf("ws-2026-12-11-neon-2")).toThrow(/E_USAGE/);
    expect(dirOf("ws-2026-12-11-neon-1")).toBe("n1");
    expect(capOf("ws-2026-12-11-neon-1")).toBe(480);
    expect(concurrentOf("ws-2026-12-11-neon-1")).toBe(4);

    // Neon pilot: capUsd 35 passes L1 launch guard at allowanceUsd=5, concurrent=2 with settleCaps 9/9/9
    expect(NEON_PILOT).toEqual({ item: "weekly-pilot-neon", capUsd: 35, concurrent: 2, settleCaps: { candidate: 9, stable: 9, none: 9 } });
    const v2 = pinnedV2TaskSet();
    const pilotParts = weekPlan(NEON_PILOT.item, v2.run, v2.pilot, [], weekSeed("2026-12-11"));
    const pilotGuard = guard(
      NEON_PILOT.item,
      { [NEON_PILOT.item]: [approval(NEON_PILOT.item, NEON_PILOT.capUsd)] },
      { [NEON_PILOT.item]: { parts: pilotParts, finished: [] } },
      0,
    );
    expect(pilotGuard.ok).toBe(true);
    expect(pilotGuard.total).toBeLessThan(toMicros(NEON_PILOT.capUsd));
  });
});

describe("pre-run change 11 sizing, launch guard, and per-model task slices", () => {
  test("Opus 120-task (3 parts) + Neon 20-task (1 part) CREW sizing and combined $1,145 launch guard", () => {
    const v2 = pinnedV2TaskSet();
    const neonTs = pinnedV2NeonTaskSet();
    const base = weekBase("2026-12-11");
    const seed = weekSeed("2026-12-11");

    const neonItem = itemsOf(base, "neon")[0]!;
    const neonParts = weekPlan(neonItem, neonTs.run, neonTs.pilot, [], seed, neonTs.lookTasks);
    expect(neonParts.map((p) => p.name)).toEqual(["neon-smoke", "neon-s390-1", "neon-s390-2"]);
    expect(new Set(neonParts[1]!.rects.flatMap((r) => r.tasks))).toEqual(new Set(neonTs.run.slice(0, 10)));
    expect(new Set(neonParts[2]!.rects.flatMap((r) => r.tasks))).toEqual(new Set(neonTs.run.slice(10)));
    const neonProj = projection(neonItem, neonParts);
    expect(neonProj.sessions).toBe(143);
    expect(neonProj.expected).toBeCloseTo(287.67, 2);
    expect(neonProj.parallel).toBe(20);
    expect(neonProj.vm).toBeCloseTo(14.88, 2);
    expect(neonProj.cap).toBe(480);
    expect(neonProj.expected + neonProj.parallel + neonProj.vm).toBeLessThan(neonProj.cap);
    // CREW 1.35x + parallel reserve + VM budget + meter <= $500
    const crewTotal = 1.35 * neonProj.expected + neonProj.parallel + WEEK_CAPS.neon.ubicloud + WEEK_CAPS.neon.meter;
    expect(crewTotal).toBeLessThan(500);
    expect(crewTotal).toBeCloseTo(443.35, 1);

    const opusItems = itemsOf(base, "opus");
    const allItems = partItems(base, ["opus", "neon"]);
    const plans = Object.fromEntries(allItems.map((item) => {
      const ts = modelOfItem(item) === "neon" ? neonTs : v2;
      return [item, { parts: weekPlan(item, ts.run, ts.pilot, [], seed), finished: [] as string[] }];
    }));
    const opusSessions = opusItems.reduce((s, item) => s + projection(item, plans[item]!.parts).sessions, 0);
    expect(opusSessions).toBe(843);

    const ledgers = Object.fromEntries(allItems.map((i) => [i, [approval(i, capOf(i))]]));
    const gOk = guard(neonItem, ledgers, plans, 40, undefined, ["opus", "neon"]);
    expect(gOk.ok).toBe(true);
    expect(gOk.lines[0]).toContain("of $1145");
    expect(gOk.lines.filter((l) => /^  ws-2026-12-11-(neon-)?\d:/.test(l))).toHaveLength(4);

    const gOver = guard(opusItems[0]!, ledgers, plans, 350, undefined, ["opus", "neon"]);
    expect(gOver.ok).toBe(false);
    expect(gOver.why[0]).toMatch(/\$1145 week stop/);
  });

  test("taskSetForModel, profileFor, and shared MultiLang payload pins work across Opus 120 and Neon 20", () => {
    const dir = scratch("c11-profile-");
    const v2 = pinnedV2TaskSet();
    const neonTs = pinnedV2NeonTaskSet();
    const pins = makeFakePayloadPins(dir, [...v2.run, ...v2.pilot]);
    writeFileSync(join(dir, "task-set.json"), readFileSync(join(REPO, V2_TASKS.file)));
    writeFileSync(join(dir, "task-set-neon.json"), readFileSync(join(REPO, V2_NEON_TASKS.file)));

    const wObj: WeekFile = {
      date: "2026-12-11", base: "ws-2026-12-11", seed: weekSeed("2026-12-11"),
      candidate: "c".repeat(40), stable: "s".repeat(40), stable_tag: "v1.109.0.0",
      start: "2026-12-11T22:00:00Z",
      series: SERIES, decision: { kind: "run", candidate: { sha: "c".repeat(40), version: "1.110.0.0", date: "2026-12-11", via: "ci" }, stable: { sha: "s".repeat(40), tag: "v1.109.0.0" }, commits: 5, hold: null },
      held: null, dropped: [], setup_failed: [], contamination: {}, contamination_searched: ["candidate", "stable"],
      smoke: { rig: [], flag: null, detail: [] },
      arms: { pass: true, tars: TARS, skill_routing: { candidate: "off", stable: "off" } },
      look: null,
      models: ["opus", "neon"],
      neon: { smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars: TARS, skill_routing: { candidate: "off", stable: "off" } }, look: null },
      task_set: "v2",
      task_set_file: "task-set.json",
      task_set_sha256: v2.sha256,
      model_task_sets: { neon: { task_set_file: "task-set-neon.json", task_set_sha256: neonTs.sha256! } },
      multilang_payload_pins_file: pins.file,
      multilang_payload_pins_sha256: pins.sha256,
    };
    writeFileSync(join(dir, "week.json"), JSON.stringify(wObj, null, 2));
    const w = readWeek(dir);

    expect(taskSetForModel(w, "opus").run).toHaveLength(120);
    expect(taskSetForModel(w, "neon").run).toHaveLength(20);
    expect(taskSetForModel(w, "neon").sha256).toBe(V2_NEON_TASKS.sha256);

    // Fallback without explicit model_task_sets still selects pinned 20-task Neon slice on CHANGE9 v2
    const wNoOverride = { ...w, model_task_sets: undefined, [WEEK_DIR_SYM]: dir };
    expect(taskSetForModel(wNoOverride, "neon").run).toHaveLength(20);
    expect(taskSetForModel(wNoOverride, "neon").sha256).toBe(V2_NEON_TASKS.sha256);

    // Tampered Neon slice sha256 fails closed
    expect(() => taskSetForModel({ ...w, [WEEK_DIR_SYM]: dir, model_task_sets: { neon: { task_set_file: "task-set-neon.json", task_set_sha256: "0".repeat(64) } } }, "neon")).toThrow(/E_WEEKLY_PIN/);

    // profileFor uses shared 123-task payload pins for both Opus (40 tasks/part) and Neon (20 tasks/part)
    const opusInputs: Record<string, string> = {};
    const opusProf = profileFor("ws-2026-12-11-1", w);
    const opusParts = opusProf.parts("ws-2026-12-11-1", () => "", opusInputs);
    expect(opusProf.payloadPins?.sha256).toBe(pins.sha256);
    expect(opusInputs["week:task_set_sha256"]).toBe(V2_TASKS.sha256);
    expect(opusParts[1]!.rects[0]!.tasks).toHaveLength(40);

    const neonInputs: Record<string, string> = {};
    const neonProf = profileFor("ws-2026-12-11-neon-1", w);
    const neonParts = neonProf.parts("ws-2026-12-11-neon-1", () => "", neonInputs);
    expect(neonProf.payloadPins?.sha256).toBe(pins.sha256);
    expect(neonProf.concurrent).toBe(4);
    expect(neonProf.items["ws-2026-12-11-neon-1"]!.allowanceUsd).toBe(5);
    expect(neonInputs["week:task_set_sha256"]).toBe(V2_NEON_TASKS.sha256);
    expect(Object.keys(neonInputs).some((k) => k.startsWith(CHANGE11.split("/").pop()! + "/"))).toBe(true);
    expect(neonParts.map((p) => p.name)).toEqual(["neon-smoke", "neon-s390-1", "neon-s390-2"]);
    expect(neonParts[1]!.rects[0]!.tasks).toHaveLength(10);
    expect(neonParts[2]!.rects[0]!.tasks).toHaveLength(10);

    // Pilot task-set helper accepts both CHANGE9 (3 parts) and CHANGE11 (1 part) manifests for Neon
    expect(pilotTaskSetOf({ task_set: "v2", task_set_file: join(REPO, V2_TASKS.file) }, "neon").pilot).toEqual(v2.pilot);
    expect(pilotTaskSetOf({ task_set: "v2", task_set_file: join(REPO, V2_NEON_TASKS.file) }, "neon").pilot).toEqual(v2.pilot);
    // General loadTaskSetFile still enforces 3 parts unless expectedParts is given
    expect(() => loadTaskSetFile(join(REPO, V2_NEON_TASKS.file))).toThrow(/parts must be 3/);
  });

  test("proportional contamination and ungraded gates isolate Opus 120 and Neon 20 independently", () => {
    const dir = scratch("c11-gates-");
    const v2 = pinnedV2TaskSet();
    const neonTs = pinnedV2NeonTaskSet();
    const neonSet = new Set(neonTs.run);
    const opusOnly = v2.run.filter((t) => !neonSet.has(t));
    writeFileSync(join(dir, "task-set.json"), readFileSync(join(REPO, V2_TASKS.file)));
    writeFileSync(join(dir, "task-set-neon.json"), readFileSync(join(REPO, V2_NEON_TASKS.file)));

    const baseWeek: WeekFile = {
      date: "2026-12-11", base: "ws-2026-12-11", seed: 1, candidate: "c".repeat(40), stable: "s".repeat(40), stable_tag: "v1.109.0.0",
      start: "2026-12-11T22:00:00Z", series: SERIES, decision: { kind: "run" } as WeekFile["decision"], held: null,
      dropped: [], setup_failed: [], contamination: {}, contamination_searched: ["candidate", "stable"],
      smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars: TARS }, look: null,
      models: ["opus", "neon"],
      neon: { smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars: TARS }, look: null },
      task_set: "v2", task_set_file: "task-set.json", task_set_sha256: v2.sha256,
      model_task_sets: { neon: { task_set_file: "task-set-neon.json", task_set_sha256: neonTs.sha256! } },
    };
    writeFileSync(join(dir, "week.json"), JSON.stringify(baseWeek));
    const w = readWeek(dir);

    // 3 Opus-only drops: Opus (3 <= 12) passes AND Neon (0 <= 2) passes
    const wOpusDrop = { ...w, [WEEK_DIR_SYM]: dir, dropped: opusOnly.slice(0, 3) };
    expect(paidGate(wOpusDrop, "launch", "p2", "s390-2", "opus")).toEqual([]);
    expect(paidGate(wOpusDrop, "launch", "n1", "neon-s390-1", "neon")).toEqual([]);

    // 3 Neon drops: Neon (3 > 2) is blocked while Opus (3 <= 12) stays unblocked
    const wNeonDrop = { ...w, [WEEK_DIR_SYM]: dir, dropped: neonTs.run.slice(0, 3) };
    expect(paidGate(wNeonDrop, "launch", "p2", "s390-2", "opus")).toEqual([]);
    expect(paidGate(wNeonDrop, "launch", "n1", "neon-s390-1", "neon")[0]).toMatch(/dropped 3 tasks, more than 2/);

    // Neon reading(): 6 ungraded candidate passes, 7 marks INCOMPLETE; 2 ungraded none passes, 3 marks INCOMPLETE
    const fullNeonRows = neonTs.run.flatMap((t) => [
      ...Array.from({ length: 3 }, (_, k) => mkRow(t, "candidate", "neon", { trial: t + "_nc" + k, pass: true, reward: 1 })),
      ...Array.from({ length: 3 }, (_, k) => mkRow(t, "stable", "neon", { trial: t + "_ns" + k, pass: true, reward: 1 })),
      mkRow(t, "none", "neon", { trial: t + "_nn", pass: true, reward: 1 }),
    ]);
    // Drop 6 candidate sessions (2 tasks x 3): still within maxUngraded.candidate = 6
    const drop6Cand = fullNeonRows.filter((r) => !(r.arm === "candidate" && neonTs.run.slice(0, 2).includes(r.task)));
    const rOk6 = reading({ rows: drop6Cand, run: neonTs.run, dropped: opusOnly.slice(0, 5), seed: 1, model: "neon", taskSet: neonTs, incomplete: [], flags: [], stoppedAt: null });
    expect(rOk6.verdict).toBe("NO_CHANGE");
    expect(rOk6.dropped).toBe(0);
    expect(rOk6.ungraded.candidate).toBe(6);
    expect(rOk6.mdd_points).toBe(14.2);
    expect(rOk6.reliability.arms.stable.eligible_k_tasks).toBe(20);
    expect(rOk6.reliability.arms.stable.pass_pow_3).toBe(1);

    // Drop 7 candidate sessions: exceeds maxUngraded.candidate = 6 -> INCOMPLETE
    const drop7Cand = drop6Cand.filter((r) => r.trial !== neonTs.run[2] + "_nc0");
    const rBad7 = reading({ rows: drop7Cand, run: neonTs.run, dropped: [], seed: 1, model: "neon", taskSet: neonTs, incomplete: [], flags: [], stoppedAt: null });
    expect(rBad7.verdict).toBe("INCOMPLETE");
    expect(rBad7.incomplete_reason).toContain("candidate has 7 of 60 sessions ungraded, more than 6");

    // Drop 3 none sessions: exceeds maxUngraded.none = 2 -> INCOMPLETE
    const drop3None = fullNeonRows.filter((r) => !(r.arm === "none" && neonTs.run.slice(0, 3).includes(r.task)));
    const rBadNone = reading({ rows: drop3None, run: neonTs.run, dropped: [], seed: 1, model: "neon", taskSet: neonTs, incomplete: [], flags: [], stoppedAt: null });
    expect(rBadNone.verdict).toBe("INCOMPLETE");
    expect(rBadNone.incomplete_reason).toContain("none has 3 of 20 sessions ungraded, more than 2");
  });

  test("resultsCheck selects CHANGE11 for Opus+Neon, and full CLI look + report + weekRecord handle asymmetric Opus 120 + Neon 20", async () => {
    const dir = scratch("c11-e2e-");
    const work = join(dir, "work");
    const out = join(dir, "out");
    mkdirSync(join(work, "gstack-clone/bin"), { recursive: true });
    mkdirSync(out, { recursive: true });

    const v2 = pinnedV2TaskSet();
    const neonTs = pinnedV2NeonTaskSet();
    const pins = makeFakePayloadPins(work, [...v2.run, ...v2.pilot]);
    writeFileSync(join(work, "task-set.json"), readFileSync(join(REPO, V2_TASKS.file)));
    writeFileSync(join(work, "task-set-neon.json"), readFileSync(join(REPO, V2_NEON_TASKS.file)));

    // Verify resultsCheck picks CHANGE11 for ["opus", "neon"] and preserves CHANGE2 / CHANGE6 / CHANGE9
    const argsLog = join(dir, "called-plan.txt");
    writeFileSync(
      join(work, "gstack-clone/bin/gstack-eval-plan"),
      "import { writeFileSync } from 'node:fs'; writeFileSync(" + JSON.stringify(argsLog) + ", process.argv[4] ?? '');\n",
    );
    writeFileSync(join(out, "results.md"), resultsMarkdown([], [], "2026-W50", ["opus", "neon"]));
    expect(resultsCheck(work, out, ["opus"], "results.md", 1)).toBe("pass");
    expect(readFileSync(argsLog, "utf8")).toBe(join(REPO, CHANGE2, "eval-plan.md"));
    expect(resultsCheck(work, out, ["opus", "sol"], "results.md", 1)).toBe("pass");
    expect(readFileSync(argsLog, "utf8")).toBe(join(REPO, CHANGE6, "eval-plan.md"));
    expect(resultsCheck(work, out, ["opus", "sol", "neon"], "results.md", 1)).toBe("pass");
    expect(readFileSync(argsLog, "utf8")).toBe(join(REPO, CHANGE9, "eval-plan.md"));
    expect(resultsCheck(work, out, ["opus", "neon"], "results.md", 1)).toBe("pass");
    expect(readFileSync(argsLog, "utf8")).toBe(join(REPO, CHANGE11, "eval-plan.md"));

    // Build a complete Opus 120 + Neon 20 table, run look for both wings, then report
    const wObj: WeekFile = {
      date: "2026-12-11", base: "ws-2026-12-11", seed: weekSeed("2026-12-11"),
      candidate: "c".repeat(40), stable: "s".repeat(40), stable_tag: "v1.109.0.0",
      start: "2026-12-11T22:00:00Z",
      series: SERIES, decision: { kind: "run", candidate: { sha: "c".repeat(40), version: "1.110.0.0", date: "2026-12-11", via: "ci" }, stable: { sha: "s".repeat(40), tag: "v1.109.0.0" }, commits: 3, hold: null },
      held: null, dropped: [], setup_failed: [], contamination: {}, contamination_searched: ["candidate", "stable"],
      smoke: { rig: [], flag: null, detail: [] },
      arms: { pass: true, tars: TARS, skill_routing: { candidate: "off", stable: "off" } },
      look: null,
      models: ["opus", "neon"],
      neon: { smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars: TARS, skill_routing: { candidate: "off", stable: "off" } }, look: null },
      task_set: "v2",
      task_set_file: "task-set.json",
      task_set_sha256: v2.sha256,
      model_task_sets: { neon: { task_set_file: "task-set-neon.json", task_set_sha256: neonTs.sha256! } },
      multilang_payload_pins_file: pins.file,
      multilang_payload_pins_sha256: pins.sha256,
    };
    writeFileSync(join(work, "week.json"), JSON.stringify(wObj, null, 2));

    // Create finished part folders (p1..p3 + n1)
    for (const [dirName, item, parts] of [
      ["p1", "ws-2026-12-11-1", ["smoke", "s390-1"]],
      ["p2", "ws-2026-12-11-2", ["s390-2"]],
      ["p3", "ws-2026-12-11-3", ["s390-3"]],
      ["n1", "ws-2026-12-11-neon-1", ["neon-smoke", "neon-s390-1"]],
    ] as const) {
      mkdirSync(join(work, dirName), { recursive: true });
      writeFileSync(join(work, dirName, "plan.json"), JSON.stringify({ item, ...(dirName === "n1" ? { run_id: "run-n1" } : {}), parts: parts.map((name) => ({ name })) }));
      for (const p of parts) writeFileSync(join(work, dirName, p + ".result.json"), JSON.stringify({ cap_stop: [], pulled: true }));
    }

    const opusRows = v2.run.flatMap((t, idx) => [
      ...Array.from({ length: 3 }, (_, k) => mkRow(t, "candidate", "opus", { trial: t + "_oc" + k, pass: idx % 2 === 0, reward: idx % 2 === 0 ? 1 : 0, payload_pins_sha256: pins.sha256 })),
      ...Array.from({ length: 3 }, (_, k) => mkRow(t, "stable", "opus", { trial: t + "_os" + k, pass: idx % 2 === 0, reward: idx % 2 === 0 ? 1 : 0, payload_pins_sha256: pins.sha256 })),
      mkRow(t, "none", "opus", { trial: t + "_on", pass: idx % 2 === 0, reward: idx % 2 === 0 ? 1 : 0, payload_pins_sha256: pins.sha256 }),
    ]);
    // Neon candidate beats stable on 10 of 20 tasks (clear GAIN), stable passes half
    const neonRows = neonTs.run.flatMap((t, idx) => [
      ...Array.from({ length: 3 }, (_, k) => mkRow(t, "candidate", "neon", { trial: t + "_nc" + k, run_id: "run-n1", pass: true, reward: 1, payload_pins_sha256: pins.sha256 })),
      ...Array.from({ length: 3 }, (_, k) => mkRow(t, "stable", "neon", { trial: t + "_ns" + k, run_id: "run-n1", pass: idx % 2 === 0, reward: idx % 2 === 0 ? 1 : 0, payload_pins_sha256: pins.sha256 })),
      mkRow(t, "none", "neon", { trial: t + "_nn", run_id: "run-n1", pass: idx % 2 === 0, reward: idx % 2 === 0 ? 1 : 0, payload_pins_sha256: pins.sha256 }),
    ]);
    const tablePath = join(work, "table.jsonl");
    writeFileSync(tablePath, [...opusRows, ...neonRows].map((r) => JSON.stringify(r)).join("\n") + "\n");

    // Verify reportRows splits 120 vs 20
    const wLoaded = readWeek(work);
    expect(reportRows(wLoaded, [...opusRows, ...neonRows], undefined, "opus").kept).toHaveLength(120);
    expect(reportRows(wLoaded, [...opusRows, ...neonRows], undefined, "neon").kept).toHaveLength(20);
    expect(reportRows(wLoaded, [...opusRows, ...neonRows], "GAIN", "neon").kept).toHaveLength(10);

    // Run look for Opus (60 tasks) and Neon (10 tasks)
    expect(await weeklyMain(["look", tablePath, work, "--model", "opus"])).toBe(0);
    expect(await weeklyMain(["look", tablePath, work, "--model", "neon"])).toBe(0);
    const afterLook = readWeek(work);
    expect(afterLook.look?.stop).toBeNull();
    expect(afterLook.neon?.look?.stop).toBe("GAIN");
    expect(existsSync(join(work, "look-rows-neon.jsonl"))).toBe(true);

    // Run report with --stopped neon=GAIN
    const reportOut = join(dir, "report-out");
    expect(await weeklyMain(["report", tablePath, work, "--out", reportOut, "--stopped", "neon=GAIN"])).toBe(0);

    const rec = JSON.parse(readFileSync(join(reportOut, "weekly.json"), "utf8"));
    const reportTxt = readFileSync(join(reportOut, "report.txt"), "utf8");
    const resultsMd = readFileSync(join(reportOut, "results.md"), "utf8");

    expect(rec.verdict).toBe("GAIN");
    expect(rec.task_set).toBe("v2");
    expect(rec.mdd_points).toBe(5.8);
    expect(rec.flags).not.toContain(SOL_LINE);
    expect(Object.keys(rec.models).sort()).toEqual([MODELS.opus.id, MODELS.neon.id].sort());
    expect(rec.models[MODELS.opus.id].n).toBe(360);
    expect(rec.models[MODELS.neon.id].n).toBe(30); // stopped at look (10 tasks x 3 pairs)
    expect(rec.model_verdicts[MODELS.opus.id].verdict).toBe("NO_CHANGE");
    expect(rec.model_verdicts[MODELS.opus.id].planned_mdd_points).toBe(5.8);
    expect(rec.model_verdicts[MODELS.neon.id].verdict).toBe("GAIN");
    expect(rec.model_verdicts[MODELS.neon.id].stopped_early).toBe(true);
    expect(rec.model_verdicts[MODELS.neon.id].planned_mdd_points).toBe(14.2);
    expect(rec.models[MODELS.opus.id].reliability.pass_pow_3.candidate_tasks).toBe(120);
    expect(rec.models[MODELS.neon.id].reliability.pass_pow_3.candidate_tasks).toBe(10);

    // report.txt reports each model's own planned MDD (5.8 Opus, 14.2 Neon)
    expect(reportTxt).toContain("(planned 5.8)");
    expect(reportTxt).toContain("(planned 14.2)");
    // results.md has 6 arm rows (Opus 3 + Neon 3) and zero Sol rows
    for (const a of Object.values(armIds("opus"))) expect(resultsMd).toContain(a);
    for (const a of Object.values(armIds("neon"))) expect(resultsMd).toContain(a);
    expect(resultsMd).not.toContain(MODELS.sol.id);

    // Also verify real gstack-eval-plan results --check against CHANGE11/eval-plan.md if installed on this machine
    const realEvalPlan = join(process.env.HOME ?? "", ".local/share/gstack/bin/gstack-eval-plan");
    if (existsSync(realEvalPlan)) {
      const checkRes = spawnSync(process.execPath, [realEvalPlan, "results", "--check", join(REPO, CHANGE11, "eval-plan.md"), join(reportOut, "results.md")], { encoding: "utf8" });
      expect(checkRes.status).toBe(0);
      expect(checkRes.stdout).toContain("RESULTS: ok");
      expect(checkRes.stdout).toContain("rows=6/6");
    }

    // Verify weekly plan works cleanly for the resolved Opus+Neon v2 week
    expect(await weeklyMain(["plan", work])).toBe(0);

    // Verify Opus-only historical record still keeps SOL_LINE
    const opusOnlyRec = weekRecord(
      reading({ rows: opusRows, run: v2.run, dropped: [], seed: 1, model: "opus", taskSet: v2, incomplete: [], flags: [], stoppedAt: null }),
      {
        week: "2026-W50", candidate: "c".repeat(40), stable: { tag: "v1.109.0.0", sha: "s".repeat(40) },
        window: { start: "2026-12-11T22:00:00Z", end: "2026-12-12T04:00:00Z" },
        results_check: "pass", results: "https://example.invalid", run: "https://example.invalid",
      },
    );
    expect(opusOnlyRec.flags).toContain(SOL_LINE);
  });

  test("weekly guard CLI uses per-model task set when sibling Neon part is not yet prepared", () => {
    const dir = scratch("c11-guard-cli-");
    const v2 = pinnedV2TaskSet();
    const neonTs = pinnedV2NeonTaskSet();
    const pins = makeFakePayloadPins(dir, [...v2.run, ...v2.pilot]);
    writeFileSync(join(dir, "task-set.json"), readFileSync(join(REPO, V2_TASKS.file)));
    writeFileSync(join(dir, "task-set-neon.json"), readFileSync(join(REPO, V2_NEON_TASKS.file)));
    const meter = join(dir, "meter.json");
    writeFileSync(meter, JSON.stringify({ as_of: new Date().toISOString(), usd: 40 }));

    const base = "ws-2026-12-11", seed = weekSeed("2026-12-11");
    writeFileSync(join(dir, "week.json"), JSON.stringify({
      date: "2026-12-11", base, seed, candidate: "c".repeat(40), stable: "s".repeat(40), stable_tag: "v1.109.0.0",
      start: "2026-12-11T22:00:00Z", series: SERIES, decision: { kind: "run" }, held: null,
      dropped: [], setup_failed: [], contamination: {}, contamination_searched: ["candidate", "stable"],
      smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars: TARS }, look: null,
      models: ["opus", "neon"],
      neon: { smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars: TARS }, look: null },
      task_set: "v2", task_set_file: "task-set.json", task_set_sha256: v2.sha256,
      model_task_sets: { neon: { task_set_file: "task-set-neon.json", task_set_sha256: neonTs.sha256! } },
      multilang_payload_pins_file: pins.file, multilang_payload_pins_sha256: pins.sha256,
    }));

    // Prepare only p1 (n1 is NOT prepared yet); guard must project Neon on its 20-task slice, not 120!
    mkdirSync(join(dir, "p1"), { recursive: true });
    const p1Parts = weekPlan(base + "-1", v2.run, v2.pilot, [], seed);
    writeFileSync(join(dir, "p1", "plan.json"), JSON.stringify({ item: base + "-1", parts: p1Parts, inputs: { "week:dropped": "-" } }));
    const res = spawnSync(process.execPath, [join(REPO, "lanes/weekly-stable/cli.ts"), "guard", join(dir, "p1")], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, WEEKLY_METER: meter },
    });
    expect(res.status).toBe(0);
    expect(res.stdout.split("\n")[0]).toMatch(/^WEEKLY_LAUNCH PASS ws-2026-12-11-1: .*; all-in \$\d+\.\d\d of \$1145$/);
    expect(res.stdout).toContain("ws-2026-12-11-neon-1: settled $0.00, open $0.00, counted $322.55");
  });

  test("weekly resolve with NEON_ENABLED=true archives CHANGE11 task-set-neon.json and rejects bad --neon-task-set-file", async () => {
    const dir = scratch("c11-resolve-");
    const v2 = pinnedV2TaskSet();
    const pins = makeFakePayloadPins(dir, [...v2.run, ...v2.pilot]);

    const withNeon = async (argv: string[]) => {
      const was = process.env.NEON_ENABLED;
      process.env.NEON_ENABLED = "true"; // pregate-literal: NEON_ENABLED=true env override test
      try { return await weeklyMain(argv); } finally { if (was === undefined) delete process.env.NEON_ENABLED; else process.env.NEON_ENABLED = was; }
    };

    // Refuses bare resolve (default v1) while NEON_ENABLED=true so Neon never plans 130 v1 tasks in 1 part
    expect(await withNeon(["resolve", join(dir, "bad-default-v1")])).toBe(2);
    expect(await withNeon(["resolve", join(dir, "bad-explicit-v1"), "--task-set", "v1"])).toBe(2);
    // Refuses --neon-task-set-file with v1
    expect(await withNeon(["resolve", join(dir, "bad-v1"), "--neon-task-set-file", join(REPO, V2_NEON_TASKS.file)])).toBe(2);

    // Refuses custom non-CHANGE9 --task-set v2 without --neon-task-set-file while NEON_ENABLED=true
    const neonRaw = JSON.parse(readFileSync(join(REPO, V2_NEON_TASKS.file), "utf8"));
    const baseSmall = { ...neonRaw, parts: 3, run: v2.run.slice(0, 12), strata: Object.fromEntries(v2.run.slice(0, 12).map((t) => [t, v2.strata![t]!])), look_tasks: 6, max_dropped: 1, max_ungraded: { candidate: 3, stable: 3, none: 1 } };
    const baseSmallPath = join(dir, "base-small.json");
    writeFileSync(baseSmallPath, JSON.stringify(baseSmall));
    expect(await withNeon(["resolve", join(dir, "bad-unsliced-v2"), "--task-set", "v2", "--task-set-file", baseSmallPath, "--multilang-payload-pins", pins.file])).toBe(2);

    // Refuses --neon-task-set-file whose run contains a task outside base --task-set-file
    const strayManifest = join(dir, "stray-neon.json");
    writeFileSync(strayManifest, JSON.stringify(neonRaw));
    expect(await withNeon(["resolve", join(dir, "bad-stray"), "--task-set", "v2", "--task-set-file", baseSmallPath, "--neon-task-set-file", strayManifest, "--multilang-payload-pins", pins.file])).toBe(2);

    // End-to-end keyless resolve with local stub git repo + fake gh in PATH
    const fakeBin = join(dir, "bin");
    const fakeRepo = join(dir, "fake-gstack.git");
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(fakeRepo, { recursive: true });
    writeFileSync(join(fakeBin, "gh"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
    const sh = (cmd: string, cwd: string) => spawnSync("bash", ["-eo", "pipefail", "-c", cmd], { cwd, encoding: "utf8" });
    expect(sh("git init -q -b main && git config user.name test && git config user.email test@example.com && echo ok > README.md && git add README.md && git commit -qm init", fakeRepo).status).toBe(0);

    const work = join(dir, "week-w50");
    const r = spawnSync(
      process.execPath,
      [join(REPO, "lanes/weekly-stable/cli.ts"), "resolve", work, "--now", "2026-12-25T22:00:00Z", "--task-set", "v2", "--task-set-file", join(REPO, V2_TASKS.file), "--multilang-payload-pins", pins.file],
      { encoding: "utf8", env: { PATH: fakeBin + ":" + process.env.PATH, GSTACK_CLONE_URL: fakeRepo, NEON_ENABLED: "true" } }, // pregate-literal: NEON_ENABLED=true env override test
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("(opus and neon, task_set v2)");
    const w = readWeek(work);
    expect(w.models).toEqual(["opus", "neon"]);
    expect(w.task_set).toBe("v2");
    expect(w.task_set_file).toBe("task-set.json");
    expect(w.task_set_sha256).toBe(V2_TASKS.sha256);
    expect(w.model_task_sets).toEqual({ neon: { task_set_file: "task-set-neon.json", task_set_sha256: V2_NEON_TASKS.sha256 } });
    expect(existsSync(join(work, "task-set.json"))).toBe(true);
    expect(existsSync(join(work, "task-set-neon.json"))).toBe(true);
    expect(sha256File(join(work, "task-set-neon.json"))).toBe(V2_NEON_TASKS.sha256);
    expect(taskSetForModel(w, "opus").run).toHaveLength(120);
    expect(taskSetForModel(w, "neon").run).toHaveLength(20);

    // NEON_ENABLED=false rejects --neon-task-set-file, and v1 with Opus alone has no series 2 eval plan
    const rBadFlag = spawnSync(
      process.execPath,
      [join(REPO, "lanes/weekly-stable/cli.ts"), "resolve", join(dir, "bad-neon-off-flag"), "--task-set", "v2", "--task-set-file", join(REPO, V2_TASKS.file), "--neon-task-set-file", join(REPO, V2_NEON_TASKS.file), "--multilang-payload-pins", pins.file],
      { encoding: "utf8", env: { PATH: fakeBin + ":" + process.env.PATH, GSTACK_CLONE_URL: fakeRepo, NEON_ENABLED: "false" } }, // pregate-literal: NEON_ENABLED=false env override test
    );
    expect(rBadFlag.status).toBe(2);

    const workV1 = join(dir, "week-v1-opus");
    const rV1 = spawnSync(
      process.execPath,
      [join(REPO, "lanes/weekly-stable/cli.ts"), "resolve", workV1, "--now", "2026-12-25T22:00:00Z"],
      { encoding: "utf8", env: { PATH: fakeBin + ":" + process.env.PATH, GSTACK_CLONE_URL: fakeRepo, NEON_ENABLED: "false" } }, // pregate-literal: NEON_ENABLED=false env override test
    );
    expect([rV1.status, rV1.stderr]).toEqual([2, expect.stringContaining("not the 120 the eval plan describes")]);

    // Explicit --neon-task-set-file with embedded payload_digests matching shared pins resolves and prepares cleanly
    const embeddedDigests = Object.fromEntries([...neonRaw.run, ...neonRaw.pilot].map((id: string) => [id, "sha256:" + createHash("sha256").update(id).digest("hex")]));
    const neonEmbeddedPath = join(dir, "neon-embedded.json");
    writeFileSync(neonEmbeddedPath, JSON.stringify({ ...neonRaw, payload_digests: embeddedDigests }));
    const workEmb = join(dir, "week-embedded-slice");
    const rEmb = spawnSync(
      process.execPath,
      [join(REPO, "lanes/weekly-stable/cli.ts"), "resolve", workEmb, "--now", "2026-12-25T22:00:00Z", "--task-set", "v2", "--task-set-file", join(REPO, V2_TASKS.file), "--neon-task-set-file", neonEmbeddedPath, "--multilang-payload-pins", pins.file],
      { encoding: "utf8", env: { PATH: fakeBin + ":" + process.env.PATH, GSTACK_CLONE_URL: fakeRepo, NEON_ENABLED: "true" } }, // pregate-literal: NEON_ENABLED=true env override test
    );
    expect(rEmb.status).toBe(0);
    const wEmb = readWeek(workEmb);
    const profEmb = profileFor("ws-2026-12-25-neon-1", wEmb);
    expect(profEmb.payloadPins?.sha256).toBe(pins.sha256);

    // Conflicting embedded payload_digests in --neon-task-set-file fails closed at both resolve and profileFor
    const badDigests = { ...embeddedDigests, [neonRaw.run[0]]: "sha256:" + "0".repeat(64) };
    const neonBadEmbPath = join(dir, "neon-bad-embedded.json");
    writeFileSync(neonBadEmbPath, JSON.stringify({ ...neonRaw, payload_digests: badDigests }));
    const rBadEmb = spawnSync(
      process.execPath,
      [join(REPO, "lanes/weekly-stable/cli.ts"), "resolve", join(dir, "week-bad-embedded"), "--now", "2026-12-25T22:00:00Z", "--task-set", "v2", "--task-set-file", join(REPO, V2_TASKS.file), "--neon-task-set-file", neonBadEmbPath, "--multilang-payload-pins", pins.file],
      { encoding: "utf8", env: { PATH: fakeBin + ":" + process.env.PATH, GSTACK_CLONE_URL: fakeRepo, NEON_ENABLED: "true" } }, // pregate-literal: NEON_ENABLED=true env override test
    );
    expect(rBadEmb.status).toBe(2);
    expect(rBadEmb.stderr).toContain("E_WEEKLY_PIN");
    // Also verify profileFor fails closed if a week.json points at a conflicting embedded slice
    const badEmbSha = sha256File(neonBadEmbPath);
    expect(() => profileFor("ws-2026-12-25-neon-1", { ...wEmb, [WEEK_DIR_SYM]: workEmb, model_task_sets: { neon: { task_set_file: neonBadEmbPath, task_set_sha256: badEmbSha } } })).toThrow(/E_WEEKLY_PIN/);

    // Fix 2: paidGate blocks neon-s390-2 until weekly look --model neon records CONTINUE, allows after CONTINUE, blocks after STOP
    const wGate = {
      ...wEmb,
      [WEEK_DIR_SYM]: workEmb,
      contamination: {},
      contamination_searched: ["candidate", "stable"],
      smoke: { rig: [], flag: null, detail: [] },
      arms: { pass: true, tars: TARS },
      neon: { smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars: TARS }, look: null as any },
    };
    expect(paidGate(wGate as any, "launch", "n1", "neon-s390-1", "neon")).toEqual([]);
    expect(paidGate(wGate as any, "launch", "n1", "neon-s390-2", "neon").join(" ")).toContain("half-N interim look has not been read");
    expect(paidGate({ ...wGate, neon: { ...wGate.neon, look: { stop: null, at: "2026-12-11T23:00:00Z" } } } as any, "launch", "n1", "neon-s390-2", "neon")).toEqual([]);
    expect(paidGate({ ...wGate, neon: { ...wGate.neon, look: { stop: "HOLD", at: "2026-12-11T23:00:00Z" } } } as any, "launch", "n1", "neon-s390-2", "neon").join(" ")).toContain("stopped for HOLD");

    // Fix 3: resolve rejects input/archive path collision without destroying the supplied slice
    const collideWork = join(dir, "week-collide");
    mkdirSync(collideWork, { recursive: true });
    const collideSlice = join(collideWork, "task-set.json");
    writeFileSync(collideSlice, JSON.stringify(neonRaw));
    const rCollide = spawnSync(
      process.execPath,
      [join(REPO, "lanes/weekly-stable/cli.ts"), "resolve", collideWork, "--now", "2026-12-25T22:00:00Z", "--task-set", "v2", "--task-set-file", join(REPO, V2_TASKS.file), "--neon-task-set-file", collideSlice, "--multilang-payload-pins", pins.file],
      { encoding: "utf8", env: { PATH: fakeBin + ":" + process.env.PATH, GSTACK_CLONE_URL: fakeRepo, NEON_ENABLED: "true" } }, // pregate-literal: NEON_ENABLED=true env override test
    );
    expect(rCollide.status).toBe(2);
    expect(rCollide.stderr).toContain("collides with archive destination");
    expect(JSON.parse(readFileSync(collideSlice, "utf8")).run).toHaveLength(20);

    // Fix 4: contamination-closed Neon sibling (0 remaining tasks) does not prevent clean Opus launch guard
    const contamWork = join(dir, "week-neon-contam");
    mkdirSync(join(contamWork, "p1"), { recursive: true });
    const tinyNeon = { ...neonRaw, run: v2.run.slice(0, 4), strata: Object.fromEntries(v2.run.slice(0, 4).map((t) => [t, v2.strata![t]!])), look_tasks: 2, max_dropped: 1, max_ungraded: { candidate: 1, stable: 1, none: 1 } };
    writeFileSync(join(contamWork, "task-set.json"), readFileSync(join(REPO, V2_TASKS.file)));
    writeFileSync(join(contamWork, "task-set-neon.json"), JSON.stringify(tinyNeon));
    const tinySha = sha256File(join(contamWork, "task-set-neon.json"));
    const meterContam = join(dir, "meter-contam.json");
    writeFileSync(meterContam, JSON.stringify({ as_of: new Date().toISOString(), usd: 40 }));
    writeFileSync(join(contamWork, "week.json"), JSON.stringify({
      date: "2026-12-11", base: "ws-2026-12-11", seed: weekSeed("2026-12-11"), candidate: "c".repeat(40), stable: "s".repeat(40), stable_tag: "v1.109.0.0",
      start: "2026-12-11T22:00:00Z", series: SERIES, decision: { kind: "run" }, held: null,
      dropped: v2.run.slice(0, 4), setup_failed: [], contamination: {}, contamination_searched: ["candidate", "stable"],
      smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars: TARS }, look: null,
      models: ["opus", "neon"], neon: { smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars: TARS }, look: null },
      task_set: "v2", task_set_file: "task-set.json", task_set_sha256: v2.sha256,
      model_task_sets: { neon: { task_set_file: "task-set-neon.json", task_set_sha256: tinySha } },
      multilang_payload_pins_file: pins.file, multilang_payload_pins_sha256: pins.sha256,
    }));
    const opusP1 = weekPlan("ws-2026-12-11-1", v2.run, v2.pilot, v2.run.slice(0, 4), weekSeed("2026-12-11"));
    writeFileSync(join(contamWork, "p1", "plan.json"), JSON.stringify({ item: "ws-2026-12-11-1", parts: opusP1, inputs: { "week:dropped": v2.run.slice(0, 4).join(",") } }));
    const rContamGuard = spawnSync(process.execPath, [join(REPO, "lanes/weekly-stable/cli.ts"), "guard", join(contamWork, "p1")], {
      encoding: "utf8", env: { PATH: process.env.PATH, WEEKLY_METER: meterContam },
    });
    expect(rContamGuard.status).toBe(0);
    expect(rContamGuard.stdout).toContain("ws-2026-12-11-neon-1: settled $0.00, open $0.00, counted $0.00");

    // Fix 5: pilot-report --week accepts a Neon pilot prepared from an embedded-digest slice matching the week's external pins
    const pilotWork = join(dir, "pilot-emb");
    mkdirSync(pilotWork, { recursive: true });
    const embSha = sha256File(neonEmbeddedPath);
    writeFileSync(join(pilotWork, "pilot-task-set.json"), JSON.stringify({ task_set: "v2", task_set_file: neonEmbeddedPath, task_set_sha256: embSha, multilang_payload_pins_sha256: embSha }));
    writeFileSync(join(pilotWork, "plan.json"), JSON.stringify({ item: NEON_PILOT.item, run_id: "r-emb", parts: [{ name: "neon-pilot" }], inputs: { "week:task_set": "v2", "week:task_set_sha256": embSha, "week:multilang_payload_pins_sha256": embSha } }));
    const pilotRows = neonRaw.pilot.flatMap((t: string) => (["candidate", "stable", "none"] as const).map((arm) =>
      mkRow(t, arm, "neon", { part: "neon-pilot", run_id: "r-emb", payload_pins_sha256: embSha, cost_usd: 2.0 })
    ));
    const pilotTbl = join(dir, "pilot-emb.jsonl");
    writeFileSync(pilotTbl, pilotRows.map((r: object) => JSON.stringify(r)).join("\n") + "\n");
    const rPilotOk = spawnSync(
      process.execPath,
      [join(REPO, "lanes/weekly-stable/cli.ts"), "pilot-report", pilotTbl, "--model", "neon", "--work", pilotWork, "--week", workEmb],
      { encoding: "utf8", env: { PATH: process.env.PATH } },
    );
    expect(rPilotOk.stderr).not.toContain("multilang payload pins");
    expect(rPilotOk.stderr).not.toContain("E_WEEKLY_PIN");
    // Conflicting embedded digest in pilot slice is rejected by pilot-report --week
    const pilotBadWork = join(dir, "pilot-bad-emb");
    mkdirSync(pilotBadWork, { recursive: true });
    writeFileSync(join(pilotBadWork, "pilot-task-set.json"), JSON.stringify({ task_set: "v2", task_set_file: neonBadEmbPath, task_set_sha256: badEmbSha, multilang_payload_pins_sha256: badEmbSha }));
    writeFileSync(join(pilotBadWork, "plan.json"), JSON.stringify({ item: NEON_PILOT.item, run_id: "r-bad", parts: [{ name: "neon-pilot" }], inputs: { "week:task_set": "v2", "week:task_set_sha256": badEmbSha, "week:multilang_payload_pins_sha256": badEmbSha } }));
    const workEmbBadRef = join(dir, "week-emb-bad-ref");
    mkdirSync(workEmbBadRef, { recursive: true });
    writeFileSync(join(workEmbBadRef, "task-set.json"), readFileSync(join(REPO, V2_TASKS.file)));
    writeFileSync(join(workEmbBadRef, "task-set-neon.json"), readFileSync(neonBadEmbPath));
    writeFileSync(join(workEmbBadRef, "multilang-payload-pins.json"), readFileSync(pins.file));
    writeFileSync(join(workEmbBadRef, "week.json"), JSON.stringify({ ...wEmb, model_task_sets: { neon: { task_set_file: "task-set-neon.json", task_set_sha256: badEmbSha } } }));
    const rPilotBad = spawnSync(
      process.execPath,
      [join(REPO, "lanes/weekly-stable/cli.ts"), "pilot-report", pilotTbl, "--model", "neon", "--work", pilotBadWork, "--week", workEmbBadRef],
      { encoding: "utf8", env: { PATH: process.env.PATH } },
    );
    expect(rPilotBad.status).toBe(2);
    expect(rPilotBad.stderr).toContain("does not match --week's frozen");

    // Fix 6: custom --neon-task-set-file with conflicting stratum fails closed at both resolve and taskSetForModel
    const badStratum = { ...neonRaw, strata: { ...neonRaw.strata, [neonRaw.run[0]]: "python" } };
    const badStratumPath = join(dir, "neon-bad-stratum.json");
    writeFileSync(badStratumPath, JSON.stringify(badStratum));
    expect(await weeklyMain(["resolve", join(dir, "week-bad-stratum"), "--task-set", "v2", "--task-set-file", join(REPO, V2_TASKS.file), "--neon-task-set-file", badStratumPath, "--multilang-payload-pins", pins.file])).toBe(2);
    const badStratumSha = sha256File(badStratumPath);
    expect(() => taskSetForModel({ ...wEmb, [WEEK_DIR_SYM]: workEmb, model_task_sets: { neon: { task_set_file: badStratumPath, task_set_sha256: badStratumSha } } }, "neon")).toThrow(/E_WEEKLY_PIN/);
  }, 60_000);
});
