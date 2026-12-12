import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { GPT63_ASTRA_CATALOG_SHA256, GPT63_ASTRA_LANEB_CATALOG_PATH } from "../../src/adapters/codex/driver.ts";
import { priceAt } from "../../src/runner/pricing/prices.ts";
import { paidGate, tableGate, type WeekFile } from "../../lanes/weekly-stable/cli.ts";
import {
  armOfLabel,
  ASTRA_CATALOG,
  ASTRA_ENABLED,
  ASTRA_PILOT,
  ASTRA_TASK_SETUP,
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
} from "../../lanes/weekly-stable/pins.ts";
import {
  approve,
  baseOf,
  capOf,
  concurrentOf,
  dirOf,
  guard,
  itemsOf,
  partNameOf,
  pinnedV2AstraTaskSet,
  pinnedV2NeonTaskSet,
  pinnedV2TaskSet,
  profileFor,
  projection,
  taskSetForModel,
  weekBase,
  weekPlan,
  weekSeed,
} from "../../lanes/weekly-stable/plan.ts";
import { codexAgent, weeklyCodexSession, weeklyRun } from "../../lanes/weekly-stable/prepare-run.ts";
import { weeklyProxyConfig } from "../../lanes/weekly-stable/proxy.ts";
import { codexWeeklyRow, look, ofModel, pilotCheck, reading, resultsMarkdown, smokeCheck, weekRecord, wingOf, type WeeklyRow } from "../../lanes/weekly-stable/read.ts";
import { treesOf } from "../../lanes/weekly-stable/arms.ts";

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
    expect(weekStop(["astra"])).toBe(406);
    expect(weekStop(["astra"]) + 250).toBe(656);
    expect(weekModels(false, true, true)).toEqual(["opus", "neon", "astra"]);
    expect(weekStop(weekModels(false, true, true))).toBe(1551);
    expect(weekModels(false, false, true)).toEqual(["opus", "astra"]);
    expect(weekStop(weekModels(false, false, true))).toBe(1051);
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
    ]).toEqual(["gpt-6.3-astra", "codex-cli", "openai", "high", 4, 6, "a", "0.170.0"]);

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
    expect(capOf(items[0]!)).toBe(386);
    expect(capOf(items[0]!) + WEEK_CAPS.astra.meter).toBe(406);
    expect(PART_CAPS.astra.reduce((a, b) => a + b, 0)).toBe(wingPaid("astra"));
    expect(WEEK_CAPS.astra).toEqual({ model: 368, ubicloud: 18, meter: 20 });
    expect([concurrentOf(items[0]!), concurrentOf(ASTRA_PILOT.item)]).toEqual([6, 2]);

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

    // paidGate requires half-N look before astra-s390-2
    const tars = { candidate: "tc", stable: "ts", none: "tn" };
    const wk: WeekFile = {
      date: "2026-12-12", week_of: null, base, seed: 1, start: "2026-12-12T06:00:00Z",
      candidate: "c".repeat(40), stable: "s".repeat(40), stable_tag: "v1.110.3.0",
      decision: { kind: "run" } as WeekFile["decision"], held: null, dropped: [], setup_failed: [],
      contamination: {}, contamination_searched: ["candidate", "stable", "cx-candidate"],
      smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars }, look: null,
      models: ["opus", "astra"], task_set: "v2", task_set_file: join(REPO, "wiki/plans/2026-12-05-weekly-stable-pre-run-change-9/task-set-v2.json"),
      astra: { smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars }, look: null },
    };
    expect(taskSetForModel(wk, "astra").run).toHaveLength(40);
    expect(paidGate(wk, "launch", "a1", "astra-s390-1", "astra")).toEqual([]);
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
    codex_catalog_path_from_argv,
    codex_catalog_verify_script,
    is_gstack_arm,
)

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

    const makeTrial = (arm: string, modelInRollout: string, effortInRollout: string, meteredEffort: string) => {
      const dir = scratch("astra-trial-"), ev = join(dir, "evaluator"), dst = join(ev, "codex-sessions/2026/12/12");
      mkdirSync(join(dir, "artifacts/logs/artifacts"), { recursive: true });
      mkdirSync(dst, { recursive: true });
      writeFileSync(join(dir, "config.json"), JSON.stringify({ agent: { name: WEEKLY_CODEX_AGENT.name, kwargs: { arm, upstream_model: MODELS.astra.id } }, task: { path: "tasks/org__repo-1" } }));
      writeFileSync(join(dir, "result.json"), JSON.stringify({ trial_name: "t_astra_1", verifier_result: { rewards: { reward: 1 } } }));
      writeFileSync(join(ev, "laneb-summary.json"), JSON.stringify({ session: { ok_responses: 1, usage: { input_tokens: 100, output_tokens: 20 } } }));
      writeFileSync(join(dir, "artifacts/logs/artifacts/model.patch"), readFileSync(join(FX, "final.patch"), "utf8"));
      for (const f of readdirSync(join(FX, "codex-sessions/2026/11/21"))) {
        const text = readFileSync(join(FX, "codex-sessions/2026/11/21", f), "utf8")
          .replaceAll("gpt-6.2-sol", modelInRollout)
          .replaceAll('"reasoning_effort":"low"', '"reasoning_effort":"' + effortInRollout + '"')
          .replaceAll('"effort":"low"', '"effort":"' + effortInRollout + '"');
        writeFileSync(join(dst, f), f.includes(ROOT_ID) ? text.replace("\n", "\n" + LISTING + "\n") : text);
      }
      writeFileSync(join(ev, "codex-agent-events.jsonl"), JSON.stringify({ t: 1, event: "arm", arm, tar_sha256: "tar-cx" }) + "\n");
      return codexWeeklyRow(dir, { part: "astra-smoke", sessions: new Map(), home: "/root", metered: new Map([["t_astra_1", new Set([meteredEffort])]]) })!;
    };

    const good = makeTrial("astra-candidate", "gpt-6.3-astra", "high", "high");
    expect([good.wing, good.label, good.arm, good.model, good.outcome, good.pass, good.effort, good.listing]).toEqual([
      "astra", "astra-candidate", "candidate", "gpt-6.3-astra", "graded", true, "high", true,
    ]);
    expect(wingOf({ model: MODELS.astra.id })).toBe("astra");
    expect(ofModel([good], "astra")).toHaveLength(1);
    expect(ofModel([good], "sol")).toHaveLength(0);

    // Planted-bad: wrong model inside rollout fails closed as infra and records config_mismatch
    const badModel = makeTrial("astra-candidate", "gpt-6.2-sol", "high", "high");
    expect(badModel.outcome).toBe("infra");
    expect(badModel.reason).toContain("not gpt-6.3-astra");
    expect(badModel.config_mismatch).toContain("not gpt-6.3-astra");

    // Planted-bad: wrong metered effort fails closed as infra and preserves observed effort (never overwrites with expected)
    const badEffort = makeTrial("astra-candidate", "gpt-6.3-astra", "high", "low");
    expect(badEffort.outcome).toBe("infra");
    expect(badEffort.reason).toContain("not high");
    expect(badEffort.effort).toBe("low");
    expect(badEffort.config_mismatch).toContain("not high");

    // tableGate enforces zero-mismatch across ALL Astra rows (graded AND infra)
    const tars = { candidate: "tar-cx", stable: "tar-cx", none: "tar-cx" };
    const wk: WeekFile = {
      date: "2026-12-12", week_of: null, base: "ws-2026-12-12", seed: 1, start: "2026-12-12T06:00:00Z",
      candidate: "c".repeat(40), stable: "s".repeat(40), stable_tag: "v1.110.3.0",
      decision: { kind: "run" } as WeekFile["decision"], held: null, dropped: [], setup_failed: [],
      contamination: {}, contamination_searched: ["candidate", "stable", "cx-candidate"],
      smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars }, look: null,
      models: ["opus", "astra"],
      astra: { smoke: { rig: [], flag: null, detail: [] }, arms: { pass: true, tars }, look: null },
    };
    expect(tableGate(wk, [good])).toEqual([]);
    expect(tableGate(wk, [good, badEffort])[0]).toContain("model or effort mismatch");
    expect(tableGate(wk, [good, badModel])[0]).toContain("model or effort mismatch");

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
    expect(r.reliability.lanes.control_arm).toBe("none");
    expect(r.reliability.arms.candidate.pass_pow_3).toBe(1);
    expect(r.reliability.arms.none.pass_pow_3).toBe(1);

    // Regression of candidate against plain none triggers HOLD (not NO_CHANGE) and look stops HOLD
    const regRows = tasks.flatMap((t) => [
      mk(t, "candidate", 0, false), mk(t, "candidate", 1, false), mk(t, "candidate", 2, false),
      mk(t, "none", 0, true), mk(t, "none", 1, true), mk(t, "none", 2, true),
    ]);
    expect(reading({ rows: regRows, run: tasks, dropped: [], seed: 1, model: "astra", taskSet: taskSetArg, expectedEffort: "high", incomplete: [], flags: [], stoppedAt: null }).verdict).toBe("HOLD");
    const lk = look(regRows, tasks, [], "astra", 5);
    expect(lk.ready).toBe(true);
    expect(lk.stop).toBe("HOLD");

    // Single wrong-effort infra row among otherwise all-passing rows invalidates Astra reading (zero-mismatch rule)
    const rBad = reading({ rows: [...rows, badEffort], run: tasks, dropped: [], seed: 1, model: "astra", taskSet: taskSetArg, expectedEffort: "high", incomplete: [], flags: [], stoppedAt: null });
    expect(rBad.verdict).toBe("INCOMPLETE");
    expect(rBad.incomplete_reason).toContain("model or effort mismatch");

    // pilotCheck + smokeCheck on 2-arm Astra (candidate + none) and fail-closed on unverified cost_usd: null
    const pilotTasks = tasks.slice(0, 3);
    const pilotRows = pilotTasks.flatMap((t) => [mk(t, "candidate", 0, true, 1.1), mk(t, "none", 0, true, 1.0)]);
    expect(pilotCheck(pilotRows, tars, pilotTasks, "astra", { candidate: "off" }).failed).toEqual([]);
    const unverifiedPilot = pilotCheck(pilotRows.map((x, i) => (i === 0 ? { ...x, cost_usd: null } : x)), tars, pilotTasks, "astra", { candidate: "off" });
    expect(unverifiedPilot.failed).toEqual(["candidate"]);
    expect(unverifiedPilot.lines[0]).toContain("missing verified proxy settlement");
    expect(smokeCheck(pilotRows, tars, pilotTasks, "astra", { candidate: "off" }).rig).toEqual([]);
    expect(resultsMarkdown(rows, tasks, "Astra test", ["astra"], { includeReliability: true, area: "multilang-bugfix" })).toContain("vs none");

    const rec = weekRecord([{ model: "astra", r }], {
      week: "2026-W50", candidate: "c".repeat(40), stable: { tag: "v1.110.3.0", sha: "s".repeat(40) },
      window: { start: "2026-12-12T06:00:00Z", end: "2026-12-12T09:00:00Z" }, results_check: "pass", results: "https://example.com", run: "https://example.com",
    });
    expect(rec.models["gpt-6.3-astra"]?.host).toBe("codex-cli");
    expect(rec.models["gpt-6.3-astra"]?.effort).toBe("high");
  });
});
