import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { GPT63_ASTRA_CATALOG_SHA256, GPT63_ASTRA_LANEB_CATALOG_PATH } from "../../src/adapters/codex/driver.ts";
import { priceAt } from "../../src/runner/pricing/prices.ts";
import { main, paidGate, resultsCheck, runWeeklyCli, tableGate, type WeekFile } from "../../lanes/weekly-stable/cli.ts";
import {
  armOfLabel,
  ASTRA_CATALOG,
  ASTRA_ENABLED,
  ASTRA_PILOT,
  ASTRA_TASK_SETUP,
  ASTRA_VM_SIZE,
  astraEnabled,
  CODEX,
  isItem,
  labelOf,
  labelsOf,
  MODELS,
  modelOfItem,
  PART_CAPS,
  partsOf,
  specOf,
  tarNameOf,
  V2_ASTRA_TASKS,
  WEEK_CAPS,
  WEEKLY_CODEX_AGENT,
  weekModels,
  weekStop,
  wingPaid,
  SERIES,
} from "../../lanes/weekly-stable/pins.ts";
import {
  approve,
  baseOf,
  capOf,
  concurrentOf,
  dirOf,
  guard,
  itemsOf,
  loadTaskSetFile,
  partNameOf,
  pinnedV2AstraTaskSet,
  pinnedV2NeonTaskSet,
  pinnedV2TaskSet,
  profileFor,
  projection,
  taskLists,
  taskSetForModel,
  weekBase,
  weekPlan,
  weekSeed,
} from "../../lanes/weekly-stable/plan.ts";
import { codexAgent, weeklyCodexSession, weeklyRun } from "../../lanes/weekly-stable/prepare-run.ts";
import { weeklyProxyConfig } from "../../lanes/weekly-stable/proxy.ts";
import { codexWeeklyRow, look, ofModel, pilotCheck, reading, recomputedHold, resultsMarkdown, smokeCheck, weekRecord, wingOf, type WeeklyRow } from "../../lanes/weekly-stable/read.ts";
import { treesOf } from "../../lanes/weekly-stable/arms.ts";
import { hostEnvText } from "../../quick/laneb/l1/l1.ts";

const REPO = resolve(import.meta.dir, "../..");
const roots: string[] = [];
const scratch = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  roots.push(d);
  return d;
};
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("opt-in GPT-6.3 Astra weekly-stable wing (ASTRA_ENABLED=false default)", () => {
  test("ASTRA_ENABLED defaults false so live Friday weekly-stable stays Opus+Neon ($1,145/wk)", () => {
    expect(ASTRA_ENABLED).toBe(false);
    expect(astraEnabled({})).toBe(false);
    expect(astraEnabled({ ASTRA_ENABLED: "false" })).toBe(false);
    expect(astraEnabled({ ASTRA_ENABLED: "0" })).toBe(false);
    expect(astraEnabled({ ASTRA_ENABLED: "true" })).toBe(true);
    expect(astraEnabled({ ASTRA_ENABLED: "1" })).toBe(true);

    expect(weekModels()).toEqual(["opus", "neon"]);
    expect(weekStop(weekModels())).toBe(1145);
    expect(weekStop(["astra"])).toBe(386);
    expect(weekStop(["astra"]) + ASTRA_PILOT.capUsd).toBe(406);
    expect(weekStop(["astra"]) + ASTRA_PILOT.capUsd + 250).toBe(656);
    expect(weekModels(false, true, true)).toEqual(["opus", "neon", "astra"]);
    expect(weekStop(weekModels(false, true, true))).toBe(1531);
    expect(weekModels(false, false, true)).toEqual(["opus", "astra"]);
    expect(weekStop(weekModels(false, false, true))).toBe(1031);
  });

  test("pins, cells config, non-frozen task-setup Dockerfile, and proxy config match canonical GPT-6.3 Astra values", () => {
    expect([
      MODELS.astra.id,
      MODELS.astra.host,
      MODELS.astra.route,
      MODELS.astra.effort,
      MODELS.astra.allowanceUsd,
      MODELS.astra.concurrent,
      MODELS.astra.dir,
      CODEX.version,
    ]).toEqual(["gpt-6.3-astra", "codex-cli", "openai", "high", 7, 6, "a", "0.170.0"]);

    expect(ASTRA_CATALOG.path).toBe(GPT63_ASTRA_LANEB_CATALOG_PATH);
    expect(ASTRA_CATALOG.sha256).toBe(GPT63_ASTRA_CATALOG_SHA256);

    const cells = JSON.parse(readFileSync(join(REPO, "quick/laneb/config", MODELS.astra.cells), "utf8"));
    expect(cells.models[0]).toEqual({ id: "gpt-6.3-astra", harbor_model: "openai/gpt-6.3-astra", session_cap_usd: MODELS.astra.allowanceUsd });
    expect(cells.codex.model_catalog_json).toBe(ASTRA_CATALOG.path);
    expect(cells.codex.model_catalog_sha256).toBe(ASTRA_CATALOG.sha256);
    expect(cells.effort).toBe("high");

    expect(isAbsolute(ASTRA_TASK_SETUP.file)).toBe(true);
    expect(ASTRA_TASK_SETUP.file).toBe(join(REPO, "lanes/weekly-stable/astra-task-setup.Dockerfile"));
    const taskSetupBytes = readFileSync(ASTRA_TASK_SETUP.file);
    expect(createHash("sha256").update(taskSetupBytes).digest("hex")).toBe(ASTRA_TASK_SETUP.sha256);
    const frozenBytes = readFileSync(join(REPO, "lanes/codex-hooks/r/task-setup.Dockerfile"), "utf8");
    expect(taskSetupBytes.toString("utf8").startsWith(frozenBytes)).toBe(true);
    expect(taskSetupBytes.toString("utf8")).toContain(ASTRA_CATALOG.sha256 + "  " + ASTRA_CATALOG.path);

    const codexDf = readFileSync(join(REPO, "lanes/weekly-stable/codex.Dockerfile"), "utf8");
    expect(codexDf).toContain(ASTRA_CATALOG.sha256 + "  " + ASTRA_CATALOG.path);
    expect(codexDf).toContain('model="gpt-6.3-astra"');

    const price = priceAt("openai:gpt-6.3-astra", "2026-12-12T00:00:00Z");
    expect(price).not.toBeNull();
    const proxy = weeklyProxyConfig("astra", "2026-12-12T00:00:00Z");
    expect(Object.keys(proxy.routes)).toEqual(["openai"]);
    expect(proxy.models["gpt-6.3-astra"]!.price_per_mtok).toEqual({
      input: 8,
      output: 40,
      cache_write_5m: 10,
      cache_write_1h: 10,
      cache_read: 0.4,
    });
    expect(proxy.models["gpt-6.3-astra"]!.long_prompt?.over_tokens).toBe(272_000);
    expect(proxy.models["gpt-6.3-astra"]!.bound_bytes_per_token).toBe(3);
    expect(proxy.models["gpt-6.3-astra"]!.output_cap_tokens).toBe(32000);

    const routesFile = JSON.parse(readFileSync(join(REPO, "lanes/weekly-stable/proxy-routes.json"), "utf8"));
    expect(routesFile.models["gpt-6.3-astra"]).toEqual({ route: "openai" });
  });

  test("pinned 40-task MultiLang v2 slice overlaps Neon 20/20 in half 1 and Opus 40/40 overall, and generator reproduces exact bytes", () => {
    const astra = pinnedV2AstraTaskSet(REPO);
    const neon = pinnedV2NeonTaskSet(REPO);
    expect(astra.run).toHaveLength(40);
    expect(astra.pilot).toHaveLength(3);
    expect(astra.lookTasks).toBe(20);
    expect(astra.parts).toBe(1);
    expect(astra.mddPoints).toBe(10.0);
    expect(astra.run.slice(0, 20)).toEqual(neon.run);

    const counts: Record<string, number> = {};
    for (const t of astra.run) {
      const lang = astra.strata![t]!;
      counts[lang] = (counts[lang] ?? 0) + 1;
    }
    expect(counts).toEqual({ c: 1, cpp: 1, rust: 4, js: 4, ts: 5, java: 6, csharp: 9, go: 10 });

    const gen = spawnSync("python3", [join(REPO, "wiki/plans/2026-12-12-astra63-coding-and-review-prereg/astra-40-slice.py")], { encoding: "utf8" });
    expect(gen.status).toBe(0);
    expect(createHash("sha256").update(gen.stdout).digest("hex")).toBe(V2_ASTRA_TASKS.sha256);
    expect(gen.stdout).toBe(readFileSync(join(REPO, V2_ASTRA_TASKS.file), "utf8"));
  });

  test("items, labels, plan, projection, launch guard, and half-N look gate work for Astra 1-part slice", () => {
    const base = weekBase("2026-12-12"), items = itemsOf(base, "astra");
    expect(items).toEqual(["ws-2026-12-12-astra-1"]);
    expect(isItem(items[0]!)).toBe(true);
    expect(isItem("ws-2026-12-12-astra-2")).toBe(false);
    expect(isItem(ASTRA_PILOT.item)).toBe(true);
    expect(modelOfItem(items[0]!)).toBe("astra");
    expect(modelOfItem(ASTRA_PILOT.item)).toBe("astra");
    expect(dirOf(items[0]!)).toBe("a1");
    expect(baseOf(items[0]!)).toBe(base);
    expect(capOf(items[0]!)).toBe(366);
    expect(capOf(items[0]!) + ASTRA_PILOT.capUsd + WEEK_CAPS.astra.meter).toBe(406);
    expect(PART_CAPS.astra.reduce((a, b) => a + b, 0)).toBe(wingPaid("astra"));
    expect(WEEK_CAPS.astra).toEqual({ model: 348, ubicloud: 18, meter: 20 });
    expect([concurrentOf(items[0]!), concurrentOf(ASTRA_PILOT.item)]).toEqual([6, 1]);

    expect(labelsOf("astra")).toEqual(["astra-candidate", "astra-none"]);
    expect(armOfLabel("astra-candidate")).toEqual({ model: "astra", arm: "candidate" });
    expect(armOfLabel("astra-none")).toEqual({ model: "astra", arm: "none" });
    expect(tarNameOf("astra", "candidate")).toBe("cx-candidate");
    expect(tarNameOf("astra", "none")).toBe("cx-none");
    expect(specOf("astra", "candidate")).toContain("astra-candidate:tar=cx-candidate:session_kind=unattended:");
    expect(specOf("astra", "none")).toContain("astra-none:tar=cx-none:");
    expect(specOf("astra", "none")).not.toContain("session_kind");
    expect(treesOf("/arms", "astra").map((t) => t.label)).toEqual(["cx-candidate"]);
    expect(partNameOf("astra", "smoke")).toBe("astra-smoke");

    const ts = pinnedV2AstraTaskSet(REPO);
    const parts = weekPlan(items[0]!, ts.run, ts.pilot, [], weekSeed("2026-12-12"), ts.lookTasks);
    expect(parts.map((p) => p.name)).toEqual(["astra-smoke", "astra-s390-1", "astra-s390-2"]);
    const proj = projection(items[0]!, parts);
    expect(proj.sessions).toBe(246);
    expect(proj.expected + proj.parallel + proj.vm).toBeLessThanOrEqual(proj.cap);

    const pilotParts = weekPlan(ASTRA_PILOT.item, ts.run, ts.pilot, [], weekSeed("2026-12-12"));
    const ledgerDir = scratch("astra-ledger-");
    const ledgerPath = join(ledgerDir, "pilot.jsonl");
    approve(ledgerPath, ASTRA_PILOT.item, ASTRA_PILOT.capUsd, "test");
    const pilotRows = readFileSync(ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const gPilot = guard(ASTRA_PILOT.item, { [ASTRA_PILOT.item]: pilotRows }, { [ASTRA_PILOT.item]: { parts: pilotParts, finished: [] } }, 0);
    expect(gPilot.ok).toBe(true);
    // Combined Astra paid cap ($366 weekly item + $20 standalone pilot = $386 + $20 meter = $406 hard cap)
    const weekLedgerPath = join(ledgerDir, "week-astra.jsonl");
    approve(weekLedgerPath, items[0]!, capOf(items[0]!), "test");
    const weekRows = readFileSync(weekLedgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const gWeekWithPilot = guard(items[0]!, { [items[0]!]: weekRows, [ASTRA_PILOT.item]: pilotRows }, { [items[0]!]: { parts, finished: [] } }, 15, undefined, ["astra"]);
    expect(gWeekWithPilot.ok).toBe(true);
    // Overshooting the $406 combined cap (e.g. $75 meter on top of $315.51 + $20 pilot = $410.51 > $406) fails closed
    const gWeekOver = guard(items[0]!, { [items[0]!]: weekRows, [ASTRA_PILOT.item]: pilotRows }, { [items[0]!]: { parts, finished: [] } }, 75, undefined, ["astra"]);
    expect(gWeekOver.ok).toBe(false);
    expect(gWeekOver.why.join(" ")).toContain("week stop");
    // The $406 hard cap counts the weekly item at its full $366 ledger authorization, not its projection: a $50 meter passes
    // the projected week stop ($315.51 + $20 + $50) but $366 + $20 + $50 = $436 is refused, on launch and on relaunch alike
    const gMeter50 = guard(items[0]!, { [items[0]!]: weekRows, [ASTRA_PILOT.item]: pilotRows }, { [items[0]!]: { parts, finished: [] } }, 50, undefined, ["astra"]);
    expect(gMeter50.ok).toBe(false);
    expect(gMeter50.why.join(" ")).toContain("Astra all-in $436.00");
    expect(gMeter50.why.join(" ")).not.toContain("week stop");
    // A relaunch over the cap salvages first (OVERSHOOT, never stranding the VM); its beforeBoot check (strict) refuses the boot
    const gRelaunch50 = guard(items[0]!, { [items[0]!]: weekRows, [ASTRA_PILOT.item]: pilotRows }, { [items[0]!]: { parts, finished: [] } }, 50, items[0]!, ["astra"]);
    expect([gRelaunch50.ok, gRelaunch50.lines[0]!.startsWith("WEEKLY_LAUNCH OVERSHOOT"), gRelaunch50.lines[1]]).toEqual([true, true, expect.stringContaining("$406 hard cap")]);
    const gBoot50 = guard(items[0]!, { [items[0]!]: weekRows, [ASTRA_PILOT.item]: pilotRows }, { [items[0]!]: { parts, finished: [] } }, 50, items[0]!, ["astra"], [], { strict: true });
    expect([gBoot50.ok, gBoot50.why.join(" ")]).toEqual([false, expect.stringContaining("$406 hard cap")]);
    expect(guard(items[0]!, { [items[0]!]: weekRows, [ASTRA_PILOT.item]: pilotRows }, { [items[0]!]: { parts, finished: [] } }, 20, items[0]!, ["astra"], [], { strict: true }).ok).toBe(true);
    // The Astra hard cap binds Astra's own items only: an Opus part in an Opus+Neon+Astra week launches and relaunches on the shared week stop
    const mixed = ["opus", "neon", "astra"] as const, opusItem = itemsOf(base, "opus")[0]!;
    const opusParts = weekPlan(opusItem, ts.run, ts.pilot, [], weekSeed("2026-12-12"));
    const mixedPlans = Object.fromEntries([...itemsOf(base, "opus"), ...itemsOf(base, "neon"), ...items].map((i) => [i, { parts: i === opusItem ? opusParts : weekPlan(i, ts.run, ts.pilot, [], weekSeed("2026-12-12")), finished: [] }]));
    const gOpus80 = guard(opusItem, {}, mixedPlans, 80, opusItem, [...mixed]);
    expect([gOpus80.ok, gOpus80.lines.join(" ")]).toEqual([true, expect.not.stringContaining("hard cap")]);
    expect(guard(opusItem, {}, mixedPlans, 80, undefined, [...mixed]).why.join(" ")).not.toContain("hard cap");
    expect(guard(items[0]!, {}, mixedPlans, 80, items[0]!, [...mixed], [], { strict: true }).why.join(" ")).toContain("$406 hard cap");
    // In a mixed week Astra's meter share is its own measured meter, else the whole thread's: a $50 thread meter with Opus
    // spending none of it is all charged to Astra ($436, refused); Astra's own $15 meter reading passes
    const gMixed50 = guard(items[0]!, {}, mixedPlans, 50, undefined, [...mixed]);
    expect(gMixed50.why.join(" ")).toContain("Astra all-in $436.00");
    expect(gMixed50.why.join(" ")).toContain("WEEKLY_ASTRA_METER");
    expect(guard(items[0]!, {}, mixedPlans, 50, undefined, [...mixed], [], { meterUsd: 15 }).why.join(" ")).not.toContain("hard cap");
    expect(guard(items[0]!, {}, mixedPlans, 50, undefined, [...mixed], [], { meterUsd: 21 }).why.join(" ")).toContain("Astra all-in $407.00");
    // With no pilot ledger yet, the pilot still counts at its $20 cap
    expect(guard(items[0]!, { [items[0]!]: weekRows }, { [items[0]!]: { parts, finished: [] } }, 21, undefined, ["astra"]).why.join(" ")).toContain("Astra all-in $407.00");
    // A standalone Astra pilot beside an Astra week answers to the same $406: $366 + $20 + a $21 Astra meter is refused, $20 passes
    const pilotBound = (meterUsd: number) => guard(ASTRA_PILOT.item, { [ASTRA_PILOT.item]: pilotRows, [items[0]!]: weekRows }, { [ASTRA_PILOT.item]: { parts: pilotParts, finished: [] }, [items[0]!]: { parts, finished: [] } }, 0, undefined, ["opus"], [], { meterUsd, weekBase: base });
    expect(pilotBound(21).why.join(" ")).toContain("Astra all-in $407.00");
    expect(pilotBound(20).ok).toBe(true);

    // Custom Astra task-set without explicit max_ungraded computes none budget for 3 sessions/task (not 1) and stable=0
    const customSlice = join(ledgerDir, "custom-astra.json");
    writeFileSync(customSlice, JSON.stringify({ schema: 1, id: "v2", record: "v2", harness_task_set: "swerebench-multilang", area: "multilang-bugfix", run: ts.run.slice(0, 20), pilot: ts.pilot, parts: 1 }));
    const customSpec = loadTaskSetFile(customSlice, REPO, 1, "astra");
    expect(customSpec.maxUngraded).toEqual({ candidate: 6, stable: 0, none: 6 });

    // paidGate requires half-N look before astra-s390-2
    const tars = { candidate: "tc", stable: "ts", none: "tn" };
    const wk: WeekFile = {
      date: "2026-12-12", week_of: null, base, seed: 1, start: "2026-12-12T06:00:00Z",
      candidate: "c".repeat(40), stable: "s".repeat(40), stable_tag: "v1.110.3.0",
      series: SERIES, decision: { kind: "run" } as WeekFile["decision"], held: null, dropped: [], setup_failed: [],
      contamination: {}, contamination_searched: ["candidate", "stable", "cx-candidate"],
      smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars }, look: null,
      models: ["opus", "astra"], task_set: "v2", task_set_file: join(REPO, "wiki/plans/2026-12-05-weekly-stable-pre-run-change-9/task-set-v2.json"),
      astra: { smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars }, look: null },
    };
    expect(taskSetForModel(wk, "astra").run).toHaveLength(40);
    expect(paidGate(wk, "launch", "a1", "astra-s390-1", "astra")).toEqual([]);
    // Sol-only cx-stable build failure must not close Astra (which only uses cx-candidate and cx-none)
    expect(paidGate({ ...wk, build_failed: ["cx-stable"] }, "launch", "a1", "astra-s390-1", "astra")).toEqual([]);
    expect(paidGate({ ...wk, build_failed: ["cx-candidate"] }, "launch", "a1", "astra-s390-1", "astra")[0]).toContain("BUILD_FAILED");
    expect(paidGate(wk, "launch", "a1", "astra-s390-2", "astra")[0]).toContain("half-N interim look has not been read");
    expect(partsOf("astra")).toBe(1);
    expect(() => profileFor(items[0]!, wk, REPO)).toThrow(/E_WEEKLY_PIN.*payload_digests/);
    const pinsDir = scratch("astra-pins-");
    const pinsPath = join(pinsDir, "multilang-pins.json");
    const fullV2 = pinnedV2TaskSet(REPO);
    const digests: Record<string, string> = {};
    for (const id of [...fullV2.run, ...fullV2.pilot]) digests[id] = "sha256:" + "a".repeat(64);
    const pinsRaw = JSON.stringify({ schema: 1, harness_task_set: "swerebench-multilang", payload_digests: digests });
    writeFileSync(pinsPath, pinsRaw);
    const wkPinned: WeekFile = {
      ...wk,
      multilang_payload_pins_file: pinsPath,
      multilang_payload_pins_sha256: createHash("sha256").update(pinsRaw).digest("hex"),
    };
    const prof = profileFor(items[0]!, wkPinned, REPO);
    expect(prof.tars).toEqual(["cx-candidate", "cx-none"]);
    expect(prof.concurrent).toBe(6);
    expect(prof.taskSetup).toEqual(ASTRA_TASK_SETUP);
    // Astra's part VM is standard-16 (matching L1's 640 GiB disk for MultiLang v2) and reaches the remote host environment; other items keep launch.sh's default
    expect(ASTRA_VM_SIZE).toBe("standard-16");
    expect(prof.vmSize).toBe("standard-16");
    expect(profileFor(ASTRA_PILOT.item, wkPinned, REPO).vmSize).toBe("standard-16");
    const envText = hostEnvText(items[0]!, 366, "owner", prof.vmSize);
    expect(envText).toContain("\nUBI_SIZE=standard-16\n");
    expect(envText).toContain("\nUBI_STORAGE=640\n");
    expect(hostEnvText("pilot-opus", 80, "owner")).not.toContain("UBI_SIZE");
    expect(() => hostEnvText(items[0]!, 366, "owner", "standard-16; rm -rf /")).toThrow(/E_USAGE/);
    expect(prof.payloadPins?.file).toBe(pinsPath);
  });

  test("weeklyCodexSession, codexAgent, weeklyRun, and Python fail-closed catalog check work both ways", () => {
    const sGst = weeklyCodexSession(true, "high", "astra");
    const sNone = weeklyCodexSession(false, "high", "astra");
    expect(sGst.argv).toEqual(expect.arrayContaining(["-m", "gpt-6.3-astra", 'model_reasoning_effort="high"', 'model_catalog_json="/opt/laneb/codex/model_catalog_gpt63.json"', "--dangerously-bypass-hook-trust"]));
    expect(sGst.resume).toContain('model_catalog_json="/opt/laneb/codex/model_catalog_gpt63.json"');
    expect(sGst.env.GSTACK_SESSION_KIND).toBe("unattended");
    expect(sNone.argv).toContain('model_catalog_json="/opt/laneb/codex/model_catalog_gpt63.json"');
    expect(sNone.argv).not.toContain("--dangerously-bypass-hook-trust");
    expect(sNone.env.GSTACK_SESSION_KIND).toBeUndefined();

    const mfSolOnly = { gstack: { sha: "735065bcd832f862d73feb5e9f8bbc9199a572eb" }, tree: { digest: "d1" }, prompt_input: { sha256: "p-sol" } };
    const mf = { ...mfSolOnly, astra_prompt_input: { sha256: "p-astra" } };
    const baseAgent = (arm: string) => ({ name: "laneb-claude-code", import_path: "x", kwargs: { arm, upstream_model: MODELS.astra.id } });
    expect(() => codexAgent(baseAgent("cx-candidate"), mf, "high", "astra")).toThrow(/E_WEEKLY_PREPARE.*Astra/);
    expect(() => codexAgent(baseAgent("astra-candidate"), mf, "high", "sol")).toThrow(/E_WEEKLY_PREPARE.*Sol/);
    // Astra gstack arm refuses manifest missing astra_prompt_input instead of silently reusing Sol's digest
    expect(() => codexAgent(baseAgent("astra-candidate"), mfSolOnly, "high", "astra")).toThrow(/astra_prompt_input/);

    const runDir = scratch("astra-run-");
    const mfDir = scratch("astra-mf-");
    writeFileSync(join(mfDir, "cx-candidate.json"), JSON.stringify(mf));
    writeFileSync(join(mfDir, "cx-none.json"), JSON.stringify({ tree: { digest: "d0" } }));
    writeFileSync(join(runDir, "job.json"), JSON.stringify({ agents: [baseAgent("astra-candidate"), baseAgent("astra-none")] }));
    writeFileSync(join(runDir, "manifest.json"), JSON.stringify({}));
    weeklyRun(runDir, "astra", mfDir);
    const job = JSON.parse(readFileSync(join(runDir, "job.json"), "utf8"));
    expect(job.agents.map((a: any) => a.name)).toEqual([WEEKLY_CODEX_AGENT.name, WEEKLY_CODEX_AGENT.name]);
    expect(job.agents[0].kwargs.codex_argv).toContain('model_catalog_json="/opt/laneb/codex/model_catalog_gpt63.json"');
    expect(job.agents[0].kwargs.prompt_input_sha256).toBe("p-astra");
    const man = JSON.parse(readFileSync(join(runDir, "manifest.json"), "utf8"));
    expect(man.weekly.wing).toBe("astra");
    expect(man.weekly_astra.model_catalog_sha256).toBe(ASTRA_CATALOG.sha256);
    expect(man.weekly_astra.task_setup_sha256).toBe(ASTRA_TASK_SETUP.sha256);

    // Python stdlib two-way test for laneb_weekly_immunity.py catalog verification
    const pyDir = scratch("astra-py-");
    const pyScript = `
import hashlib, os, subprocess, sys
sys.path.insert(0, ${JSON.stringify(join(REPO, "quick/laneb/runner/agent"))})
from laneb_weekly_immunity import (
    ASTRA_CATALOG_PATH,
    ASTRA_CATALOG_SHA256,
    astra_catalog_problem,
    codex_catalog_path_from_argv,
    codex_catalog_verify_script,
    is_gstack_arm,
)

pinned = ["exec", "-c", 'model_catalog_json="/opt/laneb/codex/model_catalog_gpt63.json"']
assert astra_catalog_problem("gpt-6.3-astra", pinned, ["exec", "resume", *pinned[1:]]) is None
assert astra_catalog_problem("gpt-6.3-astra", pinned, []) is None
assert "codex_argv" in astra_catalog_problem("gpt-6.3-astra", ["exec"], [])
assert "codex_resume_argv" in astra_catalog_problem("gpt-6.3-astra", pinned, ["exec", "resume"])
assert "codex_resume_argv" in astra_catalog_problem("gpt-6.3-astra", pinned, ["exec", "-c", 'model_catalog_json="/tmp/other.json"'])
assert astra_catalog_problem("gpt-6.2-sol", ["exec"], ["exec", "resume"]) is None

assert is_gstack_arm("astra-none") is False
assert is_gstack_arm("astra-candidate") is True
assert is_gstack_arm("astra-stable") is True
assert codex_catalog_path_from_argv(["exec", "-c", 'model_catalog_json="/opt/laneb/codex/model_catalog_gpt63.json"']) == ASTRA_CATALOG_PATH
assert codex_catalog_path_from_argv(["exec", "-m", "gpt-6.2-sol"]) is None
try:
    codex_catalog_path_from_argv(["exec", "-c", 'model_catalog_json="relative.json"'])
    raise AssertionError("expected ValueError")
except ValueError:
    pass

good_file = os.path.join(${JSON.stringify(pyDir)}, "cat.json")
with open(good_file, "wb") as f:
    f.write(b'{"models":[{"slug":"gpt-6.3-astra"}]}\\n')
good_sha = hashlib.sha256(open(good_file, "rb").read()).hexdigest()

# Good file + matching sha passes
r_ok = subprocess.run(["sh", "-c", codex_catalog_verify_script(good_file, good_sha)])
assert r_ok.returncode == 0

# Tampered sha fails closed
r_bad_sha = subprocess.run(["sh", "-c", codex_catalog_verify_script(good_file, "0" * 64)], capture_output=True)
assert r_bad_sha.returncode != 0

# Missing file fails closed
r_missing = subprocess.run(["sh", "-c", codex_catalog_verify_script(good_file + ".missing", good_sha)], capture_output=True)
assert r_missing.returncode != 0

# Symlink fails closed
sym = good_file + ".sym"
os.symlink(good_file, sym)
r_sym = subprocess.run(["sh", "-c", codex_catalog_verify_script(sym, good_sha)], capture_output=True)
assert r_sym.returncode != 0
print("PY_ASTRA_OK")
`;
    const py = spawnSync("python3", ["-c", pyScript], { encoding: "utf8" });
    expect(py.stderr).toBe("");
    expect(py.status).toBe(0);
    expect(py.stdout.trim()).toBe("PY_ASTRA_OK");
  });

  test("codexWeeklyRow, tableGate, reading, and weekRecord grade Astra rollouts and reject wrong model or effort", () => {
    const FX = join(import.meta.dir, "../scoring/fixtures/codex/sub");
    const ROOT_ID = "01a1fd16-c08c-7630-b92a-219a28233bb5";
    const LISTING = JSON.stringify({ type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "<skills_instructions>\n- gstack: route\n</skills_instructions>" }] } });

    const makeTrial = (
      arm: string,
      modelInRollout: string,
      effortInRollout: string,
      meteredEffort: string,
      opts?: { withProxySession?: boolean; stripRootModel?: boolean; childModel?: string; noSpent?: boolean },
    ) => {
      const dir = scratch("astra-trial-"), ev = join(dir, "evaluator"), dst = join(ev, "codex-sessions/2026/12/12");
      mkdirSync(join(dir, "artifacts/logs/artifacts"), { recursive: true });
      mkdirSync(dst, { recursive: true });
      writeFileSync(join(dir, "config.json"), JSON.stringify({ agent: { name: WEEKLY_CODEX_AGENT.name, kwargs: { arm, upstream_model: MODELS.astra.id } }, task: { path: "tasks/org__repo-1" } }));
      writeFileSync(join(dir, "result.json"), JSON.stringify({ trial_name: "t_astra_1", verifier_result: { rewards: { reward: 1 } } }));
      writeFileSync(join(ev, "laneb-summary.json"), JSON.stringify({ session: { ok_responses: 1, usage: { input_tokens: 100, output_tokens: 20 } } }));
      writeFileSync(join(dir, "artifacts/logs/artifacts/model.patch"), readFileSync(join(FX, "final.patch"), "utf8"));
      for (const f of readdirSync(join(FX, "codex-sessions/2026/11/21"))) {
        const isRoot = f.includes(ROOT_ID);
        let text = readFileSync(join(FX, "codex-sessions/2026/11/21", f), "utf8")
          .replaceAll("gpt-6.2-sol", isRoot ? modelInRollout : (opts?.childModel ?? modelInRollout))
          .replaceAll('"reasoning_effort":"low"', '"reasoning_effort":"' + effortInRollout + '"')
          .replaceAll('"effort":"low"', '"effort":"' + effortInRollout + '"');
        if (isRoot && opts?.stripRootModel) {
          text = text.replaceAll('"model":"' + modelInRollout + '"', '"other":"x"');
        }
        writeFileSync(join(dst, f), isRoot ? text.replace("\n", "\n" + LISTING + "\n") : text);
      }
      writeFileSync(join(ev, "codex-agent-events.jsonl"), JSON.stringify({ t: 1, event: "arm", arm, tar_sha256: "tar-cx" }) + "\n");
      const sessions = (opts?.withProxySession ?? true)
        ? new Map([["t_astra_1", [{ ok_responses: 1, ...(opts?.noSpent ? {} : { spent_micros: 1_100_000 }), refused_budget: 0, opened_at: "2026-12-12T07:00:00Z" }]]])
        : new Map();
      return codexWeeklyRow(dir, { part: "astra-smoke", sessions, home: "/root", metered: new Map([["t_astra_1", new Set([meteredEffort])]]) })!;
    };

    const good = makeTrial("astra-candidate", "gpt-6.3-astra", "high", "high");
    expect([good.wing, good.label, good.arm, good.model, good.outcome, good.pass, good.effort, good.listing, good.cost_usd]).toEqual([
      "astra", "astra-candidate", "candidate", "gpt-6.3-astra", "graded", true, "high", true, 1.1,
    ]);
    expect(wingOf({ model: MODELS.astra.id })).toBe("astra");
    expect(ofModel([good], "astra")).toHaveLength(1);
    expect(ofModel([good], "sol")).toHaveLength(0);

    // Planted-bad: wrong model, empty root.models, or wrong child-thread model all fail closed as infra + config_mismatch
    const badModel = makeTrial("astra-candidate", "gpt-6.2-sol", "high", "high");
    expect(badModel.outcome).toBe("infra");
    expect(badModel.reason).toContain("not gpt-6.3-astra");
    expect(badModel.config_mismatch).toContain("not gpt-6.3-astra");

    const emptyRootModel = makeTrial("astra-candidate", "gpt-6.3-astra", "high", "high", { stripRootModel: true });
    expect(emptyRootModel.outcome).toBe("infra");
    expect(emptyRootModel.config_mismatch).toContain("no observed model");

    const badChildModel = makeTrial("astra-candidate", "gpt-6.3-astra", "high", "high", { childModel: "gpt-6.2-sol" });
    expect(badChildModel.outcome).toBe("infra");
    expect(badChildModel.config_mismatch).toContain("child thread");

    // Planted-bad: wrong metered effort fails closed as infra and preserves observed effort (never overwrites with expected)
    const badEffort = makeTrial("astra-candidate", "gpt-6.3-astra", "high", "low");
    expect(badEffort.outcome).toBe("infra");
    expect(badEffort.reason).toContain("not high");
    expect(badEffort.effort).toBe("low");
    expect(badEffort.config_mismatch).toContain("not high");

    // Planted-bad: missing proxy session settlement leaves cost_usd null and fails tableGate + reading + resultsMarkdown
    const unsettledRow = makeTrial("astra-candidate", "gpt-6.3-astra", "high", "high", { withProxySession: false });
    expect(unsettledRow.cost_usd).toBeNull();
    // A proxy close row with no spent_micros is unsettled too, never $0
    expect(makeTrial("astra-candidate", "gpt-6.3-astra", "high", "high", { noSpent: true }).cost_usd).toBeNull();

    // tableGate enforces zero-mismatch, verified cost_usd, and containment across Astra rows
    const tars = { candidate: "tar-cx", stable: "tar-cx", none: "tar-cx" };
    const wk: WeekFile = {
      date: "2026-12-12", week_of: null, base: "ws-2026-12-12", seed: 1, start: "2026-12-12T06:00:00Z",
      candidate: "c".repeat(40), stable: "s".repeat(40), stable_tag: "v1.110.3.0",
      series: SERIES, decision: { kind: "run" } as WeekFile["decision"], held: null, dropped: [], setup_failed: [],
      contamination: {}, contamination_searched: ["candidate", "stable", "cx-candidate"],
      smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars }, look: null,
      models: ["opus", "astra"],
      astra: { smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars }, look: null },
    };
    expect(tableGate(wk, [good])).toEqual([]);
    expect(tableGate(wk, [good, badEffort])[0]).toContain("model or effort mismatch");
    expect(tableGate(wk, [good, badModel])[0]).toContain("model or effort mismatch");
    expect(tableGate(wk, [good, unsettledRow])[0]).toContain("missing verified proxy cost_usd settlement");
    expect(tableGate(wk, [{ ...good, arm: "none", label: "astra-none", listing: true }])[0]).toContain("containment");
    // A started attempt that never settled is unsettled even when it never responded; one that never started is not
    const startedInfra = { ...good, outcome: "infra" as const, pass: false, reward: null, responded: false, started: true, cost_usd: null };
    expect(tableGate(wk, [good, startedInfra])[0]).toContain("missing verified proxy cost_usd settlement");
    expect(tableGate(wk, [good, { ...startedInfra, started: false, opened_at: null }])).toEqual([]);
    // Positive containment evidence on an ungraded plain attempt fails the gate; a clean ungraded plain attempt does not
    const plainInfra = { ...good, arm: "none" as const, label: "astra-none", outcome: "infra" as const, pass: false, listing: false, hook_events: null };
    expect(tableGate(wk, [good, plainInfra])).toEqual([]);
    expect(tableGate(wk, [good, { ...plainInfra, listing: true }])[0]).toContain("containment");
    expect(tableGate(wk, [good, { ...plainInfra, hook_events: 2 }])[0]).toContain("containment");
    expect(tableGate(wk, [good, { ...plainInfra, audit_hits: ["codex read audit call 1"] }])[0]).toContain("containment");

    // 2-arm 3+3 Astra reading, look, reliability (pass^3 on both candidate and none), regression detection, and zero-mismatch enforcement
    const tasks = Array.from({ length: 10 }, (_, i) => "org__repo-" + (i + 1));
    const mk = (t: string, arm: WeeklyRow["arm"], k: number, pass: boolean, cost: number | null = 1.1): WeeklyRow => ({
      ...good,
      task: t,
      arm,
      label: labelOf("astra", arm),
      trial: t + "_" + arm + "_" + k,
      pass,
      reward: pass ? 1 : 0,
      cost_usd: cost,
      listing: arm === "none" ? false : true,
      hook_events: arm === "none" ? null : 0,
      opened_at: "2026-12-12T07:00:0" + k + "Z",
    });
    const rows = tasks.flatMap((t) => [
      mk(t, "candidate", 0, true), mk(t, "candidate", 1, true), mk(t, "candidate", 2, true),
      mk(t, "none", 0, true), mk(t, "none", 1, true), mk(t, "none", 2, true),
    ]);
    const taskSetArg = { record: "v2", area: "multilang-bugfix", lookTasks: 5, maxDropped: 1, maxUngraded: { candidate: 3, stable: 0, none: 3 }, mddPoints: 10 };
    const r = reading({ rows, run: tasks, dropped: [], seed: 1, model: "astra", taskSet: taskSetArg, expectedEffort: "high", incomplete: [], flags: [], stoppedAt: null });
    expect(r.verdict).toBe("NO_CHANGE");
    expect(r.stat.n).toBe(30);
    expect(r.none.pairs).toBe(0);
    expect(r.reliability.lanes.control_arm).toBe("none");
    expect(r.reliability.arms.candidate.pass_pow_3).toBe(1);
    expect(r.reliability.arms.none.pass_pow_3).toBe(1);

    // Regression of candidate against plain none triggers HOLD on Astra's reading and look stops HOLD
    const regRows = tasks.flatMap((t) => [
      mk(t, "candidate", 0, false), mk(t, "candidate", 1, false), mk(t, "candidate", 2, false),
      mk(t, "none", 0, true), mk(t, "none", 1, true), mk(t, "none", 2, true),
    ]);
    const rHold = reading({ rows: regRows, run: tasks, dropped: [], seed: 1, model: "astra", taskSet: taskSetArg, expectedEffort: "high", incomplete: [], flags: [], stoppedAt: null });
    expect(rHold.verdict).toBe("HOLD");
    expect(rHold.flags.some((f) => f.includes("candidate minus none"))).toBe(false);
    const lk = look(regRows, tasks, [], "astra", 5);
    expect(lk.ready).toBe(true);
    expect(lk.stop).toBe("HOLD");

    // Single wrong-effort infra row, unsettled cost_usd, or plain-arm containment violation all invalidate Astra reading
    const rBad = reading({ rows: [...rows, badEffort], run: tasks, dropped: [], seed: 1, model: "astra", taskSet: taskSetArg, expectedEffort: "high", incomplete: [], flags: [], stoppedAt: null });
    expect(rBad.verdict).toBe("INCOMPLETE");
    expect(rBad.incomplete_reason).toContain("model or effort mismatch");

    const rUnsettled = reading({ rows: rows.map((x, i) => (i === 0 ? { ...x, cost_usd: null } : x)), run: tasks, dropped: [], seed: 1, model: "astra", taskSet: taskSetArg, expectedEffort: "high", incomplete: [], flags: [], stoppedAt: null });
    expect(rUnsettled.verdict).toBe("INCOMPLETE");
    expect(rUnsettled.incomplete_reason).toContain("missing verified proxy cost_usd settlement");
    expect(resultsMarkdown(rows.map((x, i) => (i === 0 ? { ...x, cost_usd: null } : x)), tasks, "Astra test", ["astra"])).toContain("n/a (unsettled)");

    const rContam = reading({ rows: rows.map((x, i) => (x.arm === "none" && i === 3 ? { ...x, audit_hits: ["hit-1"] } : x)), run: tasks, dropped: [], seed: 1, model: "astra", taskSet: taskSetArg, expectedEffort: "high", incomplete: [], flags: [], stoppedAt: null });
    expect(rContam.verdict).toBe("INCOMPLETE");
    expect(rContam.incomplete_reason).toContain("containment");
    const rContamInfra = reading({ rows: rows.map((x, i) => (x.arm === "none" && i === 3 ? { ...x, outcome: "infra" as const, pass: false, listing: true } : x)), run: tasks, dropped: [], seed: 1, model: "astra", taskSet: taskSetArg, expectedEffort: "high", incomplete: [], flags: [], stoppedAt: null });
    expect(rContamInfra.incomplete_reason).toContain("containment");
    const rStarted = reading({ rows: [...rows, { ...rows[0]!, trial: "started-only", outcome: "infra" as const, pass: false, responded: false, started: true, cost_usd: null }], run: tasks, dropped: [], seed: 1, model: "astra", taskSet: taskSetArg, expectedEffort: "high", incomplete: [], flags: [], stoppedAt: null });
    expect(rStarted.incomplete_reason).toContain("missing verified proxy cost_usd settlement");
    const rNeverStarted = reading({ rows: [...rows, { ...rows[0]!, trial: "never-started", outcome: "infra" as const, pass: false, responded: false, started: false, opened_at: null, cost_usd: null }], run: tasks, dropped: [], seed: 1, model: "astra", taskSet: taskSetArg, expectedEffort: "high", incomplete: [], flags: [], stoppedAt: null });
    expect(rNeverStarted.incomplete_reason ?? "").not.toContain("settlement");

    // The ungraded allowance shrinks with the surviving tasks: 2 of 10 dropped leaves floor(3 * 8/10) = 2 per arm
    const dropped2 = tasks.slice(8), drop1 = { ...taskSetArg, maxDropped: 2 };
    const lose = (n: number) => { let left = n; return rows.filter((x) => !(x.arm === "none" && !dropped2.includes(x.task) && left-- > 0)); };
    const rDrop2 = reading({ rows: lose(2), run: tasks, dropped: dropped2, seed: 1, model: "astra", taskSet: drop1, expectedEffort: "high", incomplete: [], flags: [], stoppedAt: null });
    expect(rDrop2.incomplete_reason ?? "").not.toContain("ungraded");
    const rDrop3 = reading({ rows: lose(3), run: tasks, dropped: dropped2, seed: 1, model: "astra", taskSet: drop1, expectedEffort: "high", incomplete: [], flags: [], stoppedAt: null });
    expect(rDrop3.incomplete_reason).toContain("none has 3 of 24 sessions ungraded, more than 2");

    // pilotCheck + smokeCheck on 2-arm Astra fail closed on unverified cost_usd: null, cap overshoot, and missing skill listing
    const pilotTasks = tasks.slice(0, 3);
    const pilotRows = pilotTasks.flatMap((t) => [mk(t, "candidate", 0, true, 1.1), mk(t, "none", 0, true, 1.0)]);
    expect(pilotCheck(pilotRows, tars, pilotTasks, "astra", { candidate: "off" }).failed).toEqual([]);
    const unverifiedPilot = pilotCheck(pilotRows.map((x, i) => (i === 0 ? { ...x, cost_usd: null } : x)), tars, pilotTasks, "astra", { candidate: "off" });
    expect(unverifiedPilot.failed).toEqual(["candidate"]);
    expect(unverifiedPilot.lines[0]).toContain("missing verified proxy settlement");
    expect(smokeCheck(pilotRows, tars, pilotTasks, "astra", { candidate: "off" }).rig).toEqual([]);
    expect(smokeCheck(pilotRows.map((x, i) => (i === 0 ? { ...x, cost_usd: null } : x)), tars, pilotTasks, "astra", { candidate: "off" }).rig[0]).toContain("missing verified proxy settlement");
    expect(smokeCheck(pilotRows.map((x) => (x.arm === "candidate" ? { ...x, cost_usd: 3.0 } : x)), tars, pilotTasks, "astra", { candidate: "off" }).rig[0]).toContain("above pilot cap $6");
    expect(smokeCheck(pilotRows.map((x, i) => (i === 0 ? { ...x, listing: false } : x)), tars, pilotTasks, "astra", { candidate: "off" }).rig[0]).toContain("skill listing");
    // A failed earlier attempt with a model mismatch or a plain-arm containment hit, followed by a clean graded retry, still fails smoke and pilot
    const retried = (bad: Partial<WeeklyRow>) => [...pilotRows, { ...pilotRows[1]!, trial: "early-attempt", outcome: "infra" as const, pass: false, reward: null, responded: false, ...bad }];
    expect(smokeCheck(retried({}), tars, pilotTasks, "astra", { candidate: "off" }).rig).toEqual([]);
    expect(smokeCheck(retried({ config_mismatch: "root thread ran gpt-6.2-sol" }), tars, pilotTasks, "astra", { candidate: "off" }).rig.join(" ")).toContain("model or effort mismatch");
    expect(smokeCheck(retried({ audit_hits: ["codex read audit call 1"] }), tars, pilotTasks, "astra", { candidate: "off" }).rig.join(" ")).toContain("failed containment");
    expect(pilotCheck(retried({}), tars, pilotTasks, "astra", { candidate: "off" }).failed).toEqual([]);
    expect(pilotCheck(retried({ effort: "low" }), tars, pilotTasks, "astra", { candidate: "off" }).failed).toEqual(["none"]);
    expect(pilotCheck(retried({ listing: true }), tars, pilotTasks, "astra", { candidate: "off" }).failed).toEqual(["none"]);
    expect(resultsMarkdown(rows, tasks, "Astra test", ["astra"], { includeReliability: true, area: "multilang-bugfix" })).toContain("vs none");

    // weekRecord isolates Astra (control_arm: none) from candidate-vs-stable release verdict & recomputedHold
    const opusRows = tasks.flatMap((t) => [
      { ...mk(t, "candidate", 0, true, 0.5), wing: "opus" as const, model: MODELS.opus.id, label: "candidate" },
      { ...mk(t, "candidate", 1, true, 0.5), wing: "opus" as const, model: MODELS.opus.id, label: "candidate" },
      { ...mk(t, "candidate", 2, true, 0.5), wing: "opus" as const, model: MODELS.opus.id, label: "candidate" },
      { ...mk(t, "stable", 0, true, 0.5), wing: "opus" as const, model: MODELS.opus.id, label: "stable" },
      { ...mk(t, "stable", 1, true, 0.5), wing: "opus" as const, model: MODELS.opus.id, label: "stable" },
      { ...mk(t, "stable", 2, true, 0.5), wing: "opus" as const, model: MODELS.opus.id, label: "stable" },
      { ...mk(t, "none", 0, true, 0.5), wing: "opus" as const, model: MODELS.opus.id, label: "none" },
    ]);
    const rOpus = reading({ rows: opusRows, run: tasks, dropped: [], seed: 1, model: "opus", taskSet: { ...taskSetArg, maxUngraded: { candidate: 3, stable: 3, none: 1 } }, incomplete: [], flags: [], stoppedAt: null });
    const recMixed = weekRecord([{ model: "opus", r: rOpus }, { model: "astra", r: rHold }], {
      week: "2026-W50", candidate: "c".repeat(40), stable: { tag: "v1.110.3.0", sha: "s".repeat(40) },
      window: { start: "2026-12-12T06:00:00Z", end: "2026-12-12T09:00:00Z" }, results_check: "pass", results: "https://example.com", run: "https://example.com",
    });
    expect(recMixed.verdict).toBe("NO_CHANGE");
    expect(recomputedHold(recMixed)).toBe(false);
    expect(Object.keys(recMixed.models)).toEqual([MODELS.opus.id]);
    expect(recMixed.advisory_models?.["gpt-6.3-astra"]?.control_arm).toBe("none");
    expect(recMixed.advisory_models?.["gpt-6.3-astra"]?.verdict).toBe("HOLD");

    // Standalone Astra-only week keeps rec.models empty (never triggers release recomputedHold) and resultsCheck never falsely claims pass
    const recAstraOnly = weekRecord([{ model: "astra", r }], {
      week: "2026-W50", candidate: "c".repeat(40), stable: { tag: "v1.110.3.0", sha: "s".repeat(40) },
      window: { start: "2026-12-12T06:00:00Z", end: "2026-12-12T09:00:00Z" }, results_check: "not run: astra prereg uses separate reporting checklist", results: "https://example.com", run: "https://example.com",
    });
    expect(recAstraOnly.models).toEqual({});
    expect(recAstraOnly.advisory_models?.["gpt-6.3-astra"]?.host).toBe("codex-cli");
    expect(recAstraOnly.advisory_models?.["gpt-6.3-astra"]?.effort).toBe("high");
    expect(recAstraOnly.advisory_models?.["gpt-6.3-astra"]?.control_arm).toBe("none");
    // Astra's paired control is plain none: published as paired_none, never as paired_stable; Opus keeps paired_stable
    const astraRel = (recAstraOnly.advisory_models?.["gpt-6.3-astra"] as { reliability?: { pass_at_1: Record<string, unknown>; pass_pow_3: Record<string, unknown> } }).reliability!;
    expect([astraRel.pass_at_1.paired_stable, astraRel.pass_pow_3.paired_stable]).toEqual([null, null]);
    expect([astraRel.pass_at_1.paired_none, astraRel.pass_pow_3.paired_none]).toEqual([1, 1]);
    const opusRel = (recMixed.models[MODELS.opus.id] as { reliability?: { pass_at_1: Record<string, unknown> } }).reliability!;
    expect(opusRel.pass_at_1.paired_stable).toBe(1);
    expect("paired_none" in opusRel.pass_at_1).toBe(false);
    expect(resultsCheck(scratch("astra-rc-"), scratch("astra-rc-out-"), ["astra"])).toContain("not run");
  });
});

describe("an Astra fault never stops the release models' look or report", () => {
  const TARS = { candidate: "tc", stable: "ts", none: "tn" }, ok = { rig: [], flag: null, detail: [] }, run = taskLists().run;
  let k = 0;
  const wrow = (wing: "opus" | "astra", task: string, arm: "candidate" | "stable" | "none", extra: object = {}) => ({
    schema: "b1-session/1", model: MODELS[wing].id, wing, label: labelOf(wing, arm), part: wing === "astra" ? "astra-s390-1" : "s390-1", arm, task, trial: wing + "-" + task + "__" + ++k, outcome: "graded", reason: "graded",
    pass: true, reward: 1, cost_usd: 0.1, safety_stop: false, audit_hits: [], responded: true, opened_at: String(k).padStart(6, "0"), tar_sha256: TARS[arm], ...extra,
  });
  const opusCells = run.flatMap((t) => [...[0, 1, 2].map(() => wrow("opus", t, "candidate")), ...[0, 1, 2].map(() => wrow("opus", t, "stable")), wrow("opus", t, "none")]);
  const badAstra = wrow("astra", run[0]!, "candidate", { outcome: "infra", reason: "model mismatch", pass: false, reward: null, config_mismatch: "root thread ran gpt-6.2-sol, not gpt-6.3-astra" });
  const jsonl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const weekDir = (o: Partial<WeekFile>) => {
    const dir = scratch("weekly-astra-iso-"), out = join(dir, "out");
    mkdirSync(join(dir, "gstack-clone", "bin"), { recursive: true });
    writeFileSync(join(dir, "gstack-clone", "bin", "gstack-eval-plan"), "process.exit(0);\n");
    writeFileSync(join(dir, "week.json"), JSON.stringify({
      date: "2026-12-12", week_of: null, base: weekBase("2026-12-12"), seed: weekSeed("2026-12-12"), start: "2026-12-12T06:00:00.000Z", candidate: "c".repeat(40), stable: "s".repeat(40), stable_tag: "v1",
      series: SERIES, decision: { kind: "run", stable: { tag: "v1", sha: "s".repeat(40) } }, held: null, dropped: [], setup_failed: [], contamination: {}, contamination_searched: ["candidate", "stable", "cx-candidate"],
      smoke: ok, arms: { pass: true, tars: TARS }, look: null, models: ["opus", "astra"], astra: { smoke: ok, arms: { pass: true, tars: TARS }, look: null }, ...o,
    }));
    return { dir, out };
  };
  test("weekly look --model opus gates on the release rows only, and Astra's own look still refuses its bad row", async () => {
    const { dir } = weekDir({}), table = join(dir, "table.jsonl");
    writeFileSync(table, jsonl([...opusCells, badAstra]));
    expect(tableGate(JSON.parse(readFileSync(join(dir, "week.json"), "utf8")), [...opusCells, badAstra] as unknown as WeeklyRow[]).join(" ")).toContain("model or effort mismatch");
    expect(await main(["look", table, dir, "--model", "opus"])).toBe(0);
    expect(await main(["look", table, dir, "--model", "astra"])).not.toBe(0);
  });
  test("weekly report records Astra INCOMPLETE on its gate and keeps Opus's verdict and results", async () => {
    const { dir, out } = weekDir({ look: { stop: null, at: "2026-12-12T09:00:00Z" } }), table = join(dir, "table.jsonl");
    for (const k of [1, 2, 3]) {
      mkdirSync(join(dir, "p" + k), { recursive: true });
      writeFileSync(join(dir, "p" + k, "plan.json"), JSON.stringify({ item: weekBase("2026-12-12") + "-" + k, parts: [{ name: "s390-" + k }] }));
      writeFileSync(join(dir, "p" + k, "s390-" + k + ".result.json"), JSON.stringify({ launch_exit: 0, pulled: true, cap_stop: [], loss: [] }));
    }
    writeFileSync(table, jsonl([...opusCells, badAstra]));
    expect(await main(["report", table, dir, "--out", out])).toBe(0);
    const rec = JSON.parse(readFileSync(join(out, "weekly.json"), "utf8"));
    expect([rec.verdict, rec.model_verdicts[MODELS.opus.id].verdict]).toEqual(["NO_CHANGE", "NO_CHANGE"]);
    const astra = rec.model_verdicts[MODELS.astra.id] ?? rec.advisory_models?.[MODELS.astra.id];
    expect(astra.verdict).toBe("INCOMPLETE");
    expect(JSON.stringify(rec)).toContain("Astra's table gate refused its sessions");
    expect(readFileSync(join(out, "results.md"), "utf8")).toContain("n/a (no counted sessions)");
    expect(readFileSync(join(out, "results.md"), "utf8")).not.toMatch(/gpt-6\.3-astra[^|]*\| [^|]+\| [^|]+\| \$0\.00/);
    const clean = weekDir({ look: { stop: null, at: "2026-12-12T09:00:00Z" } }), cleanTable = join(clean.dir, "table.jsonl");
    writeFileSync(cleanTable, jsonl(opusCells));
    expect(await main(["report", cleanTable, clean.dir, "--out", clean.out])).toBe(0);
    expect(JSON.stringify(JSON.parse(readFileSync(join(clean.out, "weekly.json"), "utf8")))).not.toContain("table gate refused");
  });
  test("a stopped Astra report keeps its parts' cap-stop evidence; Opus's report is unchanged", async () => {
    const { dir, out } = weekDir({ look: { stop: null, at: "2026-12-12T09:00:00Z" }, astra: { smoke: ok, arms: { pass: true, tars: TARS }, look: { stop: "HOLD", at: "2026-12-12T09:00:00Z", rows: "look-rows-astra.jsonl", rows_sha256: createHash("sha256").update("").digest("hex") } } as WeekFile["astra"] });
    writeFileSync(join(dir, "look-rows-astra.jsonl"), "");
    writeFileSync(join(dir, "table.jsonl"), jsonl(opusCells));
    mkdirSync(join(dir, "a1"));
    writeFileSync(join(dir, "a1", "astra-s390-1.result.json"), JSON.stringify({ cap_stop: ["item cap $366 reached"] }));
    const logs: string[] = [], log = console.log;
    console.log = (...a: unknown[]) => logs.push(a.join(" "));
    try { expect(await main(["report", join(dir, "table.jsonl"), dir, "--out", out, "--stopped", "astra=HOLD"])).toBe(0); } finally { console.log = log; }
    const text = logs.join("\n") + readdirSync(out).map((f) => readFileSync(join(out, f), "utf8")).join("\n");
    expect(text).toContain("cap stop: a1/astra-s390-1: item cap $366 reached");
    expect(text.split("\n").filter((l) => l.includes("cap stop:")).every((l) => l.includes("a1/"))).toBe(true);
  });
  const meterAt = (dir: string, name: string, usd: number, agoMin = 0) => {
    const f = join(dir, name);
    writeFileSync(f, JSON.stringify({ as_of: new Date(Date.now() - agoMin * 60_000).toISOString(), usd }));
    return f;
  };
  const planIn = (dir: string, sub: string, item: string) => {
    mkdirSync(join(dir, sub), { recursive: true });
    const ts = taskSetForModel(JSON.parse(readFileSync(join(dir, "week.json"), "utf8")), modelOfItem(item));
    writeFileSync(join(dir, sub, "plan.json"), JSON.stringify({ item, parts: weekPlan(item, ts.run, ts.pilot, [], weekSeed("2026-12-12"), ts.lookTasks), inputs: { "week:dropped": "-" } }));
    return join(dir, sub);
  };
  const guardCli = (work: string, env: Record<string, string>) => spawnSync(process.execPath, [join(REPO, "lanes/weekly-stable/cli.ts"), "guard", work], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
  test("weekly guard reads WEEKLY_ASTRA_METER for Astra's items only, and binds a standalone Astra pilot beside an Astra week to $406", () => {
    const { dir } = weekDir({}), base = weekBase("2026-12-12");
    const meter = meterAt(dir, "meter.json", 0), stale = meterAt(dir, "astra-stale.json", 0, 24 * 60);
    const opusG = guardCli(planIn(dir, "p1", base + "-1"), { WEEKLY_METER: meter, WEEKLY_ASTRA_METER: stale });
    expect(opusG.stderr).not.toContain("older than");
    expect(opusG.stdout).toContain("WEEKLY_LAUNCH REFUSE " + base + "-1");
    const astraGuard = guardCli(planIn(dir, "a1", itemsOf(base, "astra")[0]!), { WEEKLY_METER: meter, WEEKLY_ASTRA_METER: stale });
    expect([astraGuard.status, astraGuard.stderr]).toEqual([2, expect.stringContaining("older than")]);
    const pilot = planIn(dir, "pilot-astra", ASTRA_PILOT.item);
    expect(guardCli(pilot, {}).stderr).toContain("WEEKLY_ASTRA_METER");
    const over = guardCli(pilot, { WEEKLY_ASTRA_METER: meterAt(dir, "astra-0.json", 0) });
    expect([over.status, over.stderr]).toEqual([2, expect.stringContaining("$406 hard cap")]);
    expect(over.stdout).toContain("ws-2026-12-12-astra-1: settled $0.00");
    const lone = join(scratch("astra-lone-pilot-"), "pilot-astra");
    mkdirSync(lone);
    writeFileSync(join(lone, "plan.json"), readFileSync(join(pilot, "plan.json")));
    expect(guardCli(lone, {}).status).toBe(0);
  });
  test("an Astra relaunch over $406 is refused in beforeBoot before the paid live preflight; Opus's relaunch still reaches it", async () => {
    const { dir } = weekDir({}), base = weekBase("2026-12-12"), prevMeter = process.env.WEEKLY_METER, err = console.error, log = console.log;
    process.env.WEEKLY_METER = meterAt(dir, "meter.json", 30);
    const relaunch = async (work: string, part: string) => {
      const errs: string[] = [];
      console.error = (...a: unknown[]) => errs.push(a.join(" "));
      console.log = () => {};
      try {
        const exit = await runWeeklyCli(["relaunch", work, "--part", part], { env: { OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "" }, l1: (_argv, profile) => profile!.beforeBoot!({} as never, "launch") });
        return [exit, errs.join("\n")] as const;
      } finally {
        console.error = err;
        console.log = log;
      }
    };
    try {
      const [astraExit, astraErr] = await relaunch(planIn(dir, "a1", itemsOf(base, "astra")[0]!), "astra-s390-1");
      expect([astraExit, astraErr]).toEqual([2, expect.stringMatching(/^E_WEEKLY_LAUNCH .*\$406 hard cap/)]);
      expect(astraErr).not.toContain("PREFLIGHT");
      const [opusExit, opusErr] = await relaunch(planIn(dir, "p1", base + "-1"), "s390-1");
      expect([opusExit, opusErr]).toEqual([2, expect.stringMatching(/^E_PROVIDER_PREFLIGHT|^E_PREFLIGHT/m)]);
    } finally {
      if (prevMeter === undefined) delete process.env.WEEKLY_METER;
      else process.env.WEEKLY_METER = prevMeter;
    }
  });
});
