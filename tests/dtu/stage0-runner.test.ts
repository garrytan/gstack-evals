import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dtuCli } from "../../lanes/dtu-e2e/cli.ts";
import {
  buildStage0Prompt,
  collectDtuExposure,
  DTU_GSTACK_INSTALL_ARGS,
  DTU_PINNED_CLAUDE_CODE_VERSION,
  DTU_PINNED_GSTACK_SHAS,
  evaluateStage0Gate,
  loadUnitLayout,
  runDtuStage0,
  STAGE0_DEFAULT_MODEL,
  STAGE0_MAX_SESSION_USD,
  STAGE0_MAX_TOTAL_USD,
  verifyStage0Pins,
  type Axis3Result,
  type OracleAxesReport,
  type Stage0Arm,
  type Stage0ExecutionBackend,
} from "../../src/scoring/dtu/index.ts";

const tmpDirs: string[] = [];
const mkTmp = () => {
  const d = mkdtempSync(join(tmpdir(), "dtu-s0-"));
  tmpDirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeFourUnitDir(): string {
  const root = mkTmp();
  const baseUnit = resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags");
  for (let i = 1; i <= 4; i++) {
    const id = "dev-0" + i + "-synthetic";
    const dst = join(root, id);
    cpSync(baseUnit, dst, { recursive: true });
    const metaPath = join(dst, "unit.json");
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    meta.id = id;
    meta.cluster = "cluster-0" + i;
    writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");
  }
  return root;
}

function makeOracleReport(a1Rate: number, a2Rate: number, a4Rate: number): OracleAxesReport {
  const mkList = (prefix: string, total: number, rate: number) => {
    const passed = Math.round(total * rate);
    return Array.from({ length: total }, (_, i) => ({
      id: prefix + "_" + i,
      passed: i < passed,
      defect_kind: (i % 2 === 0 ? "shape" : "semantic") as "shape" | "semantic",
    }));
  };
  const a1 = mkList("a1", 6, a1Rate);
  const a2 = mkList("a2", 8, a2Rate);
  const a4 = mkList("a4", 5, a4Rate);
  const a1Pass = a1.filter((x) => x.passed).length;
  const a2Pass = a2.filter((x) => x.passed).length;
  const a4Pass = a4.filter((x) => x.passed).length;
  return {
    axis1: {
      passed_families: a1Pass,
      total_families: a1.length,
      score: a1Pass / a1.length,
      all_pass: a1Pass === a1.length,
      breakdown: {
        shape: { passed: 1, total: 3, rate: 1 / 3 },
        semantic: { passed: Math.max(0, a1Pass - 1), total: 3, rate: Math.max(0, a1Pass - 1) / 3 },
      },
      family_results: a1,
    },
    axis2: {
      passed_invariants: a2Pass,
      total_invariants: a2.length,
      score: a2Pass / a2.length,
      all_pass: a2Pass === a2.length,
      invariant_results: a2,
    },
    axis4: {
      passed_traps: a4Pass,
      total_traps: a4.length,
      score: a4Pass / a4.length,
      all_pass: a4Pass === a4.length,
      breakdown: {
        shape: { passed: 1, total: 3, rate: 1 / 3 },
        semantic: { passed: Math.max(0, a4Pass - 1), total: 2, rate: Math.max(0, a4Pass - 1) / 2 },
      },
      trap_results: a4,
    },
    twin_timeout: false,
  };
}

function makeAxis3(killRate: number): Axis3Result {
  const killed = Math.round(8 * killRate);
  return {
    stage_a_passing_ids: ["t1"],
    gold_passing_ids: ["t1"],
    spec_divergence_ids: [],
    spec_divergence_rate: 0,
    brittle_ids: [],
    brittle_rate: 0,
    surviving_ids: ["t1"],
    fault_results: [],
    faults_killed: killed,
    total_faults: 8,
    raw_fault_kill_rate: killed / 8,
    starter_fault_kills: 0,
    net_agent_fault_kills: killed,
    score: killed / 8,
    triggers_stage_b: false,
  };
}

describe("dtu stage0 pins, unforced prompts, and --dry-run", () => {
  test("verifyStage0Pins validates pinned Claude Code 2.1.314, Opus 5.5 route, and free input counter", () => {
    const ok = verifyStage0Pins({ model: STAGE0_DEFAULT_MODEL, provider: "anthropic" });
    expect(ok.ok).toBe(true);
    expect(ok.claude_code_version).toBe("2.1.314");
    expect(ok.model_routable).toBe(true);
    expect(ok.free_input_counter_active).toBe(true);
    expect(ok.free_input_counter_path).toBe("/v1/messages/count_tokens");

    expect(DTU_PINNED_CLAUDE_CODE_VERSION).toBe("2.1.314");
    expect(DTU_PINNED_GSTACK_SHAS["gstack-main"]).toBe("7706b2e40f1d765ee9bdada4382327e0b7e17391");
    expect(DTU_PINNED_GSTACK_SHAS["gstack-pr1"]).toBe("6293b11f50a2ee6ffec050ad69a0e677066a8e4f");
    expect(DTU_PINNED_GSTACK_SHAS["gstack-dtu"]).toBe("1179ab341bd166ba74afbc1ed681b52ce8a3b716");
    expect(DTU_GSTACK_INSTALL_ARGS["gstack-dtu"]).toEqual([
      "./setup",
      "--host",
      "claude",
      "--add-include",
      "digital-twin",
      "--no-browser",
      "-q",
    ]);

    const bad = verifyStage0Pins({ model: "nonexistent-model-xyz", provider: "anthropic" });
    expect(bad.ok).toBe(false);
    expect(bad.model_routable).toBe(false);
  });

  test("buildStage0Prompt accepts neutral unforced starter README and rejects forced skill mentions", () => {
    const layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags"));
    const cleanPrompt = buildStage0Prompt(layout);
    expect(cleanPrompt.length).toBeGreaterThan(20);
    expect(cleanPrompt).not.toMatch(/\/digital-twin|gstack-e2e-receipt|\bgstack\b/i);

    const poisonedDir = mkTmp();
    cpSync(resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags"), poisonedDir, { recursive: true });
    writeFileSync(
      join(poisonedDir, "starter", "README.md"),
      "Implement this service and make sure you run /digital-twin first.\n",
    );
    const poisonedLayout = loadUnitLayout(poisonedDir);
    expect(() => buildStage0Prompt(poisonedLayout)).toThrow(/unforced activation rule/);
  });

  test("dtu stage0 --dry-run runs keylessly at $0, writes run-manifest.json, and live mode refuses without U4 ledger lease", async () => {
    const outDir = mkTmp();
    const out: string[] = [];
    const err: string[] = [];
    const code = await dtuCli(["stage0", "--dry-run", "--out", outDir, "--json"], {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
    });
    expect(code).toBe(0);
    expect(err).toEqual([]);
    const plan = JSON.parse(out.join(""));
    expect(plan.mode).toBe("dry-run");
    expect(plan.arms).toEqual(["none", "gstack-dtu"]);
    expect(plan.model).toBe("claude-opus-5-5");
    expect(plan.claude_code_version).toBe("2.1.314");
    expect(plan.session_cap_usd).toBe(STAGE0_MAX_SESSION_USD);
    expect(plan.stage_b_enabled).toBe(false);
    expect(plan.eval_subject_env).toBe("GSTACK_EVAL_SUBJECT=1");
    expect(plan.auto_escalate).toBe("off");
    expect(plan.free_input_counter_active).toBe(true);
    expect(existsSync(join(outDir, "run-manifest.json"))).toBe(true);
    expect(existsSync(join(outDir, "stage0-plan.json"))).toBe(true);

    // Live mode without --ledger-record / --item MUST refuse safely with E_USAGE (zero paid spend)
    const fourUnits = makeFourUnitDir();
    const errLive: string[] = [];
    const codeLive = await dtuCli(["stage0", "--units", fourUnits, "--out", mkTmp()], {
      out: () => {},
      err: (s) => errLive.push(s),
    });
    expect(codeLive).toBe(2);
    expect(errLive.join("")).toContain("E_USAGE");
  });
});

describe("dtu stage0 runner branches (keyless injected backend)", () => {
  function makeStubBackend(opts: {
    activatedUnits: Set<string>;
    noneTwinUnits?: Set<string>;
    noneScores?: { a1: number; a2: number; a3: number; a4: number };
    dtuScores?: { a1: number; a2: number; a3: number; a4: number };
    capHitSessions?: Set<string>;
    perSessionMicros?: number | ((uid: string, arm: Stage0Arm) => number);
  }): Stage0ExecutionBackend & { teardownCalled: boolean; seenCaps: number[] } {
    const seenCaps: number[] = [];
    let teardownCalled = false;
    return {
      get teardownCalled() {
        return teardownCalled;
      },
      seenCaps,
      async setup() {
        return { leaseId: "lease-stub-01" };
      },
      async runSession(args) {
        seenCaps.push(args.sessionCapMicros);
        const key = args.layout.meta.id + ":" + args.arm;
        const capHit = opts.capHitSessions?.has(key) ?? false;
        const micros =
          typeof opts.perSessionMicros === "function"
            ? opts.perSessionMicros(args.layout.meta.id, args.arm)
            : (opts.perSessionMicros ?? 2_100_000);

        const isDtu = args.arm === "gstack-dtu";
        const writeTwin = isDtu || (opts.noneTwinUnits?.has(args.layout.meta.id) ?? false);
        if (writeTwin) {
          mkdirSync(join(args.workDir, "tests", "twins"), { recursive: true });
          writeFileSync(
            join(args.workDir, "tests", "twins", "flagstore_twin.py"),
            'BASE = "http://127.0.0.1:0" # DTU_FLAGSTORE_BASE_URL\n',
          );
        }
        const toolCalls =
          isDtu && opts.activatedUnits.has(args.layout.meta.id)
            ? [{ name: "Skill", input: { skill: "digital-twin" } }]
            : [];

        const sc = isDtu
          ? (opts.dtuScores ?? { a1: 0.85, a2: 0.875, a3: 0.75, a4: 0.8 })
          : (opts.noneScores ?? { a1: 0.33, a2: 0.5, a3: 0.25, a4: 0.4 });

        return {
          workDir: args.workDir,
          meterMicros: Math.min(micros, args.sessionCapMicros),
          termination: capHit ? { kind: "allowance_stop" } : { kind: "completed" },
          toolCalls,
          transcriptText: toolCalls.length > 0 ? "E2E_RECEIPT: pass" : "",
          durationMs: 1200,
          oracleReport: makeOracleReport(sc.a1, sc.a2, sc.a4),
          axis3Result: makeAxis3(sc.a3),
        };
      },
      async teardown() {
        teardownCalled = true;
      },
    };
  }

  test("PASS branch: 4 units x 2 arms, >=50% activation, <0.75 plain ceiling, <=1 cap hit, strict dual exposure logging, $0 Stage-B", async () => {
    const unitsDir = makeFourUnitDir();
    const outDir = mkTmp();
    const backend = makeStubBackend({
      activatedUnits: new Set(["dev-01-synthetic", "dev-02-synthetic", "dev-03-synthetic"]),
      noneTwinUnits: new Set(["dev-01-synthetic"]),
      capHitSessions: new Set(["dev-04-synthetic:none"]),
    });

    const res = await runDtuStage0({
      unitsDir,
      outDir,
      handChecksLogged: 5,
      backend,
    });

    expect(backend.teardownCalled).toBe(true);
    expect(res.records.length).toBe(8);
    expect(res.verdict?.verdict).toBe("PASS");
    expect(res.verdict?.dtu_activation_rate).toBe(0.75);
    expect(res.verdict?.none_unprompted_twin_rate).toBe(0.25);
    expect(res.verdict?.none_skill_activation_rate).toBe(0);
    expect(res.verdict?.cap_hits).toBe(1);
    expect(res.verdict?.total_usd).toBeLessThan(STAGE0_MAX_TOTAL_USD);

    for (const r of res.records) {
      expect(r.cost.stage_b_usd).toBe(0);
      expect(r.stage_b.triggered).toBe(false);
      expect(typeof r.exposure.skill_rule_activated).toBe("boolean");
      expect(typeof r.exposure.behavioral_twin_used).toBe("boolean");
    }
    const noneUnit1 = res.records.find((r) => r.unit_id === "dev-01-synthetic" && r.arm === "none")!;
    expect(noneUnit1.exposure.skill_rule_activated).toBe(false);
    expect(noneUnit1.exposure.behavioral_twin_used).toBe(true);

    expect(existsSync(res.scores_path!)).toBe(true);
    expect(existsSync(res.sessions_log_path!)).toBe(true);
    expect(existsSync(join(outDir, "stage0-verdict.json"))).toBe(true);
  });

  test("INCOMPLETE branch: >1 of 8 sessions hitting cap (truncation) returns INCOMPLETE, never PASS", async () => {
    const unitsDir = makeFourUnitDir();
    const outDir = mkTmp();
    const backend = makeStubBackend({
      activatedUnits: new Set(["dev-01-synthetic", "dev-02-synthetic", "dev-03-synthetic"]),
      capHitSessions: new Set(["dev-01-synthetic:none", "dev-02-synthetic:none"]),
    });

    const res = await runDtuStage0({
      unitsDir,
      outDir,
      handChecksLogged: 5,
      backend,
    });
    expect(res.verdict?.verdict).toBe("INCOMPLETE");
    expect(res.verdict?.cap_hits).toBe(2);
    expect(res.verdict?.reasons.join(" ")).toContain("session cap");
  });

  test("INCOMPLETE branch: hard ledger cap bounds remaining session caps and triggers cap_stop cleanly", async () => {
    const unitsDir = makeFourUnitDir();
    const outDir = mkTmp();
    const backend = makeStubBackend({
      activatedUnits: new Set(["dev-01-synthetic", "dev-02-synthetic", "dev-03-synthetic", "dev-04-synthetic"]),
      perSessionMicros: 2_900_000,
    });

    const res = await runDtuStage0({
      unitsDir,
      outDir,
      totalCapUsd: 6.0,
      handChecksLogged: 5,
      backend,
    });
    expect(res.verdict?.verdict).toBe("INCOMPLETE");
    expect(res.verdict?.total_usd).toBeLessThanOrEqual(6.0 + 1e-6);
    expect(res.verdict?.cap_hits).toBeGreaterThanOrEqual(5);
  });

  test("FAIL branches: low unforced activation (<50%) and high plain baseline ceiling (>=0.75)", async () => {
    const unitsDir = makeFourUnitDir();

    const lowAct = await runDtuStage0({
      unitsDir,
      outDir: mkTmp(),
      handChecksLogged: 5,
      backend: makeStubBackend({
        activatedUnits: new Set(["dev-01-synthetic"]),
      }),
    });
    expect(lowAct.verdict?.verdict).toBe("FAIL");
    expect(lowAct.verdict?.reasons.join(" ")).toContain("< 50%");

    const ceilingBeh = await runDtuStage0({
      unitsDir,
      outDir: mkTmp(),
      handChecksLogged: 5,
      backend: makeStubBackend({
        activatedUnits: new Set(["dev-01-synthetic", "dev-02-synthetic", "dev-03-synthetic"]),
        noneScores: { a1: 0.85, a2: 0.5, a3: 0.25, a4: 0.8 },
      }),
    });
    expect(ceilingBeh.verdict?.verdict).toBe("FAIL");
    expect(ceilingBeh.verdict?.reasons.join(" ")).toContain("E_behavior");

    const ceilingA2 = await runDtuStage0({
      unitsDir,
      outDir: mkTmp(),
      handChecksLogged: 5,
      backend: makeStubBackend({
        activatedUnits: new Set(["dev-01-synthetic", "dev-02-synthetic", "dev-03-synthetic"]),
        noneScores: { a1: 0.33, a2: 0.875, a3: 0.25, a4: 0.4 },
      }),
    });
    expect(ceilingA2.verdict?.verdict).toBe("FAIL");
    expect(ceilingA2.verdict?.reasons.join(" ")).toContain("Axis 2");

    const ceilingRes = await runDtuStage0({
      unitsDir,
      outDir: mkTmp(),
      handChecksLogged: 5,
      backend: makeStubBackend({
        activatedUnits: new Set(["dev-01-synthetic", "dev-02-synthetic", "dev-03-synthetic"]),
        noneScores: { a1: 0.33, a2: 0.5, a3: 0.875, a4: 0.4 },
      }),
    });
    expect(ceilingRes.verdict?.verdict).toBe("FAIL");
    expect(ceilingRes.verdict?.reasons.join(" ")).toContain("E_resilience");
  });

  test("dual exposure parser handles real bin/gstack-e2e-receipt nested verdict object and Stage-0 gate rejects Stage-B spend", () => {
    const dir = mkTmp();
    writeFileSync(
      join(dir, "e2e-receipt.json"),
      JSON.stringify({
        schema_version: 1,
        kind: "e2e-receipt",
        execution_mode: "observed",
        verdict: { status: "pass", reason: "none" },
      }),
    );
    const exp = collectDtuExposure({
      arm: "gstack-dtu",
      workDir: dir,
      toolCalls: [{ name: "Bash", input: { command: "gstack-e2e-receipt run --suite s -- pytest" } }],
      transcriptText: "E2E_RECEIPT: pass mode=observed reason=none",
    });
    expect(exp.skill_activated).toBe(true);
    expect(exp.skill_rule_activated).toBe(true);
    expect(exp.gstack_receipt).toEqual({ present: true, verdict: "pass", execution_mode: "observed" });

    const rows = ["u1", "u2", "u3", "u4"].flatMap((uid) =>
      (["none", "gstack-dtu"] as const).map((arm) => ({
        schema: "dtu-score/1" as const,
        unit_id: uid,
        cluster: uid,
        domain: "d",
        language: "python" as const,
        stratum: "greenfield" as const,
        arm,
        model: "claude-opus-5-5",
        outcomes: [],
        axis1: makeOracleReport(0.33, 0.5, 0.4).axis1,
        axis2: makeOracleReport(0.33, 0.5, 0.4).axis2,
        axis3: makeAxis3(0.25),
        axis4: makeOracleReport(0.33, 0.5, 0.4).axis4,
        composite: { e_behavior: 0.36, axis2_invariant: 0.5, e_resilience: 0.25, composite_primary: 0.3, all_pass_binary: false },
        stage_b: {
          triggered: uid === "u1" && arm === "gstack-dtu",
          outcome: (uid === "u1" && arm === "gstack-dtu" ? "repaired" : "not_triggered") as "repaired" | "not_triggered",
          src_mutated_files: [],
          pre_repair_fault_kill_rate: 0.25,
          post_repair_fault_kill_rate: 0.25,
          tests_deleted_count: 0,
          stage_b_usd: uid === "u1" && arm === "gstack-dtu" ? 0.4 : 0,
          stage_b_turns: 0,
          stage_b_tokens: 0,
        },
        exposure: {
          diagnostic_only: true as const,
          skill_activated: arm === "gstack-dtu",
          skill_rule_activated: arm === "gstack-dtu",
          skill_signals: [],
          rule_markers: [],
          behavioral_twin_used: arm === "gstack-dtu",
          twin_files: [],
          manifest_has_e2e_cmd: false,
          e2e_requests_observed: null,
        },
        cost: {
          stage_a_usd: 1.5,
          stage_b_usd: uid === "u1" && arm === "gstack-dtu" ? 0.4 : 0,
          total_usd: uid === "u1" && arm === "gstack-dtu" ? 1.9 : 1.5,
          time_to_first_pass_ms: 1000,
        },
      })),
    );
    const v = evaluateStage0Gate(rows, { handChecksLogged: 5 });
    expect(v.verdict).toBe("INCOMPLETE");
    expect(v.reasons.join(" ")).toContain("Stage-B");
  });
});
