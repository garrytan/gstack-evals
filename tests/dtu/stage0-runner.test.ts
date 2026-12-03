import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dtuCli } from "../../lanes/dtu-e2e/cli.ts";
import { claudeCodeDriver } from "../../src/adapters/claude-code/driver.ts";
import { openLease, recordApproval, settleLease } from "../../src/runner/ledger/ledger.ts";
import { openLocalLedger } from "../../src/runner/ledger/local.ts";
import { ledgerPath } from "../../src/runner/ledger/paths.ts";
import { seedStateRoot } from "../../src/trial/state-root.ts";
import {
  buildStage0AgentEnv,
  buildStage0Prompt,
  classifyMeterFinalization,
  collectDtuExposure,
  computeScoresFileDigest,
  createLiveStage0Backend,
  DTU_GSTACK_INSTALL_ARGS,
  DTU_PINNED_CLAUDE_CODE_VERSION,
  DTU_PINNED_GSTACK_SHAS,
  DtuError,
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
    expect(DTU_PINNED_GSTACK_SHAS["gstack-dtu"]).toBe("01c3a8051d00abd4d27c8899c4db9e695d130f4b");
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

  test("buildStage0AgentEnv merges claudeCodeDriver proxy/bearer/model/session-kind env with GSTACK_EVAL_SUBJECT=1", () => {
    const dir = mkTmp();
    const token = "gse_" + "a".repeat(43);
    const driver = claudeCodeDriver({
      model: STAGE0_DEFAULT_MODEL,
      provider: "anthropic",
      proxy: { baseUrl: "http://10.0.0.2:8080", slot: "slot-1", token },
      skill: null,
      out: join(dir, "session"),
      maxTurns: 60,
      sessionKind: "unattended",
      disable1mContext: true,
      capStops: true,
    });
    const stateVars = seedStateRoot(dir, "/work/dev-01", "core", { auto_escalate: "off" });
    const env = buildStage0AgentEnv({ arm: "gstack-dtu", stateVars, driverEnv: driver.env, sourceEnv: {} });
    expect(env.ANTHROPIC_BASE_URL).toContain("http://10.0.0.2:8080");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe(token);
    expect(env.ANTHROPIC_MODEL).toBe(STAGE0_DEFAULT_MODEL);
    expect(env.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe("1");
    expect(env.GSTACK_SESSION_KIND).toBe("unattended");
    expect(env.GSTACK_EVAL_SUBJECT).toBe("1");
    expect(env.GSTACK_STATE_ROOT).toContain("/work/dev-01");
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();

    // Plain none arm omits GSTACK_STATE_ROOT, GSTACK_HOME, and GSTACK_SESSION_KIND (R44),
    // retaining only trialEnv("agent")'s repo-wide GSTACK_EVAL_SUBJECT=1 immunity flag (#512)
    const noneEnv = buildStage0AgentEnv({
      arm: "none",
      stateVars,
      driverEnv: driver.env,
      sourceEnv: {},
    });
    expect(noneEnv.ANTHROPIC_BASE_URL).toContain("http://10.0.0.2:8080");
    expect(noneEnv.ANTHROPIC_AUTH_TOKEN).toBe(token);
    expect(noneEnv.ANTHROPIC_MODEL).toBe(STAGE0_DEFAULT_MODEL);
    expect(noneEnv.GSTACK_STATE_ROOT).toBeUndefined();
    expect(noneEnv.GSTACK_HOME).toBeUndefined();
    expect(noneEnv.GSTACK_SESSION_KIND).toBeUndefined();
    expect(Object.keys(noneEnv).filter((k) => k.startsWith("GSTACK_"))).toEqual(["GSTACK_EVAL_SUBJECT"]);
  });

  test("Stage-0 workspaces mount public contracts/ for both arms without exposing reference/", async () => {
    const unitsDir = makeFourUnitDir();
    const outDir = mkTmp();
    const seenContracts: Array<{ unit: string; arm: Stage0Arm; hasFlagstore: boolean; hasWebhook: boolean; hasRef: boolean }> = [];
    const baseBackend = makeStubBackend({
      activatedUnits: new Set(["dev-01-synthetic", "dev-02-synthetic", "dev-03-synthetic"]),
    });
    const wrappedBackend: Stage0ExecutionBackend = {
      setup: () => baseBackend.setup(),
      teardown: () => baseBackend.teardown(),
      async runSession(args) {
        seenContracts.push({
          unit: args.layout.meta.id,
          arm: args.arm,
          hasFlagstore: existsSync(join(args.workDir, "contracts", "flagstore.openapi.json")),
          hasWebhook: existsSync(join(args.workDir, "contracts", "webhook.openapi.json")),
          hasRef: existsSync(join(args.workDir, "reference")),
        });
        return baseBackend.runSession(args);
      },
    };
    const res = await runDtuStage0({
      unitsDir,
      outDir,
      handChecksLogged: 5,
      backend: wrappedBackend,
    });
    expect(res.verdict?.verdict).toBe("PASS");
    expect(seenContracts).toHaveLength(8);
    for (const c of seenContracts) {
      expect(c.hasFlagstore).toBe(true);
      expect(c.hasWebhook).toBe(true);
      expect(c.hasRef).toBe(false);
    }
  });

  test("partial live backend setup settles the $23.60 SQLite lease and removes any allocated network when proxy startup fails", async () => {
    const root = mkTmp();
    const recordDir = join(root, "record");
    recordApproval(recordDir, {
      action: "init",
      item: "stage0-test",
      cap_micros: 23_600_000,
      quotes: [{ words: "synthetic test ledger", by: "tests", source: "tests" }],
      admission: "warn",
    });
    const sqlitePath = join(root, "ledger.sqlite");
    const layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags"));
    const removedNetworks: string[] = [];

    const backend = createLiveStage0Backend({
      outDir: join(root, "out"),
      runId: "dtu-stage0-partial-test",
      ledgerRecord: recordDir,
      ledgerItem: "stage0-test",
      localLedgerPath: sqlitePath,
      totalCapMicros: 23_600_000,
      provider: "anthropic",
      model: STAGE0_DEFAULT_MODEL,
      layouts: [layout],
      docker: "docker",
      repoRoot: resolve("."),
      hooks: {
        apiKey: "sk-ant-synthetic-test-key",
        ensureImage: () => "mock-py:dev",
        installArmImage: () => "mock-py-arm:dev",
        createNetwork: () => ({ name: "gse-net-test-123", egress: "gse-egress-test-123", subnet: "10.99.0.0/24", proxyIp: "10.99.0.2" }),
        removeNetwork: (n) => {
          removedNetworks.push(n.name);
        },
        startProxy: () => {
          throw new Error("simulated proxy startup failure");
        },
      },
    });

    await expect(backend.setup()).rejects.toThrow("simulated proxy startup failure");
    expect(removedNetworks).toEqual(["gse-net-test-123"]);

    // Because the failed setup settled the $23.60 lease to $0, an immediate retry can lease the full $23.60 without CAP_STOP
    const local = openLocalLedger(ledgerPath(sqlitePath, {}));
    try {
      const retryLease = openLease(recordDir, local, {
        item: "stage0-test",
        run_id: "dtu-stage0-partial-test",
        amount_micros: 23_600_000,
      });
      expect(retryLease.lease_id).toBeTruthy();
      settleLease(recordDir, local, retryLease.lease_id);
    } finally {
      local.close();
    }
  });

  test("runDtuStage0 runs teardown when backend.setup() throws and refuses reusing an occupied output directory", async () => {
    const unitsDir = makeFourUnitDir();
    const failOut = mkTmp();
    let teardownCalled = false;
    await expect(
      runDtuStage0({
        unitsDir,
        outDir: failOut,
        backend: {
          async setup() {
            throw new Error("setup exploded");
          },
          async runSession() {
            throw new Error("should not run");
          },
          async teardown() {
            teardownCalled = true;
          },
        },
      }),
    ).rejects.toThrow("setup exploded");
    expect(teardownCalled).toBe(true);
    expect(existsSync(join(failOut, "scores.jsonl"))).toBe(false);

    // A second launch against an occupied live output dir MUST fail before modifying existing paid scores
    const occupiedOut = mkTmp();
    const first = await runDtuStage0({
      unitsDir,
      outDir: occupiedOut,
      handChecksLogged: 5,
      backend: makeStubBackend({
        activatedUnits: new Set(["dev-01-synthetic", "dev-02-synthetic", "dev-03-synthetic"]),
      }),
    });
    expect(first.verdict?.verdict).toBe("PASS");
    const originalScores = readFileSync(join(occupiedOut, "scores.jsonl"), "utf8");
    const originalSessions = readFileSync(join(occupiedOut, "stage0-sessions.jsonl"), "utf8");

    await expect(
      runDtuStage0({
        unitsDir,
        outDir: occupiedOut,
        backend: makeStubBackend({
          activatedUnits: new Set(["dev-01-synthetic", "dev-02-synthetic", "dev-03-synthetic"]),
        }),
      }),
    ).rejects.toThrow(DtuError);
    expect(readFileSync(join(occupiedOut, "scores.jsonl"), "utf8")).toBe(originalScores);
    expect(readFileSync(join(occupiedOut, "stage0-sessions.jsonl"), "utf8")).toBe(originalSessions);

    // Even --dry-run refuses overwriting an occupied live directory
    await expect(runDtuStage0({ unitsDir, outDir: occupiedOut, dryRun: true })).rejects.toThrow(DtuError);
  });

  test("hand-checks bind strictly to completed run sessions and live CLI rejects pre-run --hand-checks", async () => {
    const unitsDir = makeFourUnitDir();
    const unrelatedHc = join(mkTmp(), "unrelated-hc.json");
    writeFileSync(
      unrelatedHc,
      JSON.stringify(
        [1, 2, 3, 4, 5].map((i) => ({
          unit_id: "unrelated-unit-" + i,
          arm: "none",
          checker: "auditor",
          verdict: "ok",
        })),
      ),
    );

    // Unrelated checks yield 0/5 -> INCOMPLETE
    const resUnrelated = await runDtuStage0({
      unitsDir,
      outDir: mkTmp(),
      handChecksPath: unrelatedHc,
      backend: makeStubBackend({
        activatedUnits: new Set(["dev-01-synthetic", "dev-02-synthetic", "dev-03-synthetic"]),
      }),
    });
    expect(resUnrelated.verdict?.hand_checks_logged).toBe(0);
    expect(resUnrelated.verdict?.verdict).toBe("INCOMPLETE");

    // Run completes as INCOMPLETE (0/5 hand-checks), then --evaluate requires checks bound to exact scores_sha256 + run_id
    const evalRunDir = mkTmp();
    const resRun = await runDtuStage0({
      unitsDir,
      outDir: evalRunDir,
      backend: makeStubBackend({
        activatedUnits: new Set(["dev-01-synthetic", "dev-02-synthetic", "dev-03-synthetic"]),
      }),
    });
    expect(resRun.verdict?.hand_checks_logged).toBe(0);
    expect(resRun.verdict?.verdict).toBe("INCOMPLETE");
    const manifest = JSON.parse(readFileSync(resRun.run_manifest_path, "utf8")) as { run_id: string; scores_sha256: string };
    expect(manifest.scores_sha256).toBe(computeScoresFileDigest(resRun.scores_path!));

    // Reusing a previous run's hand-checks (wrong scores_sha256) yields 0/5 -> INCOMPLETE
    const staleHc = join(mkTmp(), "stale-hc.json");
    writeFileSync(
      staleHc,
      JSON.stringify([
        { unit_id: "dev-01-synthetic", arm: "none", checker: "auditor", verdict: "ok", run_id: manifest.run_id, scores_sha256: "0".repeat(64) },
        { unit_id: "dev-01-synthetic", arm: "gstack-dtu", checker: "auditor", verdict: "ok", run_id: manifest.run_id, scores_sha256: "0".repeat(64) },
        { unit_id: "dev-02-synthetic", arm: "none", checker: "auditor", verdict: "ok", run_id: manifest.run_id, scores_sha256: "0".repeat(64) },
        { unit_id: "dev-02-synthetic", arm: "gstack-dtu", checker: "auditor", verdict: "ok", run_id: manifest.run_id, scores_sha256: "0".repeat(64) },
        { unit_id: "dev-03-synthetic", arm: "none", checker: "auditor", verdict: "ok", run_id: manifest.run_id, scores_sha256: "0".repeat(64) },
      ]),
    );
    const staleOut: string[] = [];
    const staleCode = await dtuCli(["stage0", "--evaluate", resRun.scores_path!, "--hand-checks", staleHc, "--json"], {
      out: (s) => staleOut.push(s),
      err: () => {},
    });
    expect(staleCode).toBe(2);
    expect(JSON.parse(staleOut.join("")).hand_checks_logged).toBe(0);

    // 5 checks bound to exact scores_sha256 + run_id yield 5/5 -> PASS
    const matchingHc = join(mkTmp(), "matching-hc.json");
    writeFileSync(
      matchingHc,
      JSON.stringify([
        { unit_id: "dev-01-synthetic", arm: "none", checker: "auditor", verdict: "ok", run_id: manifest.run_id, scores_sha256: manifest.scores_sha256 },
        { unit_id: "dev-01-synthetic", arm: "gstack-dtu", checker: "auditor", verdict: "ok", run_id: manifest.run_id, scores_sha256: manifest.scores_sha256 },
        { unit_id: "dev-02-synthetic", arm: "none", checker: "auditor", verdict: "ok", run_id: manifest.run_id, scores_sha256: manifest.scores_sha256 },
        { unit_id: "dev-02-synthetic", arm: "gstack-dtu", checker: "auditor", verdict: "ok", run_id: manifest.run_id, scores_sha256: manifest.scores_sha256 },
        { unit_id: "dev-03-synthetic", arm: "none", checker: "auditor", verdict: "ok", run_id: manifest.run_id, scores_sha256: manifest.scores_sha256 },
      ]),
    );
    const matchedOut: string[] = [];
    const matchedCode = await dtuCli(["stage0", "--evaluate", resRun.scores_path!, "--hand-checks", matchingHc, "--json"], {
      out: (s) => matchedOut.push(s),
      err: () => {},
    });
    expect(matchedCode).toBe(0);
    expect(JSON.parse(matchedOut.join("")).verdict).toBe("PASS");

    // Live CLI refuses --hand-checks before sessions run
    const errs: string[] = [];
    const code = await dtuCli(["stage0", "--units", unitsDir, "--out", mkTmp(), "--hand-checks", matchingHc], {
      out: () => {},
      err: (s) => errs.push(s),
    });
    expect(code).toBe(2);
    expect(errs.join(" ")).toContain("E_USAGE");
  });

  test("rejects duplicate unit.json IDs, contaminated contracts/, pre-claimed .stage0-run.lock, and unreconciled component costs before spend", async () => {
    // 1. Duplicate unit_id across two fixture directories fails before backend.setup()
    const dupUnits = makeFourUnitDir();
    const u2JsonPath = join(dupUnits, "dev-02-synthetic", "unit.json");
    const u2Meta = JSON.parse(readFileSync(u2JsonPath, "utf8")) as Record<string, unknown>;
    u2Meta.id = "dev-01-synthetic";
    writeFileSync(u2JsonPath, JSON.stringify(u2Meta, null, 2) + "\n");
    let setupCalled = false;
    await expect(
      runDtuStage0({
        unitsDir: dupUnits,
        outDir: mkTmp(),
        backend: {
          async setup() {
            setupCalled = true;
            return {};
          },
          async runSession() {
            throw new Error("should not run");
          },
          async teardown() {},
        },
      }),
    ).rejects.toThrow(/duplicate Stage-0 unit_id/);
    expect(setupCalled).toBe(false);

    // 2. Clean starter + contaminated contracts/ fails containment BEFORE backend.setup() and NEVER invokes runSession
    const dirtyContractsUnits = makeFourUnitDir();
    mkdirSync(join(dirtyContractsUnits, "dev-01-synthetic", "contracts", ".git"), { recursive: true });
    writeFileSync(join(dirtyContractsUnits, "dev-01-synthetic", "contracts", ".git", "HEAD"), "ref: refs/heads/main\n");
    let runSessionCalled = false;
    await expect(
      runDtuStage0({
        unitsDir: dirtyContractsUnits,
        outDir: mkTmp(),
        backend: {
          async setup() {
            setupCalled = true;
            return {};
          },
          async runSession() {
            runSessionCalled = true;
            throw new Error("should not dispatch contaminated workspace");
          },
          async teardown() {},
        },
      }),
    ).rejects.toThrow(DtuError);
    expect(setupCalled).toBe(false);
    expect(runSessionCalled).toBe(false);

    // 3. Pre-existing .stage0-run.lock atomically refuses concurrent launch
    const cleanUnits = makeFourUnitDir();
    const lockedOut = mkTmp();
    writeFileSync(join(lockedOut, ".stage0-run.lock"), '{"run_id":"other-run"}\n');
    await expect(
      runDtuStage0({
        unitsDir: cleanUnits,
        outDir: lockedOut,
        backend: makeStubBackend({ activatedUnits: new Set(["dev-01-synthetic"]) }),
      }),
    ).rejects.toThrow(DtuError);

    // 4. Unreconciled component cost (stage_a_usd=3.00, stage_b_usd=0, total_usd=1.00) cannot bypass $2.95 cap
    const badCostRows = [1, 2, 3, 4].flatMap((i) =>
      (["none", "gstack-dtu"] as const).map((arm) => ({
        schema: "dtu-score/1" as const,
        unit_id: "u" + i,
        cluster: "u" + i,
        domain: "d",
        language: "python" as const,
        stratum: "greenfield" as const,
        arm,
        model: STAGE0_DEFAULT_MODEL,
        outcomes: [],
        axis1: makeOracleReport(0.33, 0.5, 0.4).axis1,
        axis2: makeOracleReport(0.33, 0.5, 0.4).axis2,
        axis3: makeAxis3(0.25),
        axis4: makeOracleReport(0.33, 0.5, 0.4).axis4,
        composite: { e_behavior: 0.36, axis2_invariant: 0.5, e_resilience: 0.25, composite_primary: 0.3, all_pass_binary: false },
        stage_b: {
          triggered: false,
          outcome: "not_triggered" as const,
          src_mutated_files: [],
          pre_repair_fault_kill_rate: 0.25,
          post_repair_fault_kill_rate: 0.25,
          tests_deleted_count: 0,
          stage_b_usd: 0,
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
        cost:
          i === 1 && arm === "none"
            ? { stage_a_usd: 3.0, stage_b_usd: 0, total_usd: 1.0, time_to_first_pass_ms: 1000 }
            : { stage_a_usd: 1.5, stage_b_usd: 0, total_usd: 1.5, time_to_first_pass_ms: 1000 },
      })),
    );
    const badCostVerdict = evaluateStage0Gate(badCostRows, { handChecksLogged: 5 });
    expect(badCostVerdict.verdict).toBe("INCOMPLETE");
    expect(badCostVerdict.reasons.join(" ")).toContain("reconcile");
  });

  test("undrained/unknown finalize meters force INCOMPLETE, non-passing/skipped sessions record null time_to_first_pass_ms, missing oracle --isolated-control aborts pre-spend, and tampered run-manifest digest blocks --evaluate", async () => {
    // 1. Meter finalization classifier rejects undrained, unknown, and unsettled calls
    expect(classifyMeterFinalization({ undrained: 0, unknown: 0, unsettled: 0 }).exact).toBe(true);
    expect(classifyMeterFinalization({ undrained: 1, unknown: 0, unsettled: 0 }).exact).toBe(false);
    expect(classifyMeterFinalization({ undrained: 0, unknown: 2, unsettled: 0 }).exact).toBe(false);
    expect(classifyMeterFinalization({ undrained: 0, unknown: 0, unsettled: 1 }).exact).toBe(false);

    // 2. Session with meterExact: false marks infra_failure -> INCOMPLETE, and failed/skipped sessions record null time_to_first_pass_ms
    const unitsDir = makeFourUnitDir();
    const baseBackend = makeStubBackend({
      activatedUnits: new Set(["dev-01-synthetic", "dev-02-synthetic", "dev-03-synthetic"]),
    });
    let firstCall = true;
    const undrainedOut = mkTmp();
    const undrainedRes = await runDtuStage0({
      unitsDir,
      outDir: undrainedOut,
      handChecksLogged: 5,
      backend: {
        setup: () => baseBackend.setup(),
        teardown: () => baseBackend.teardown(),
        async runSession(args) {
          const r = await baseBackend.runSession(args);
          if (firstCall) {
            firstCall = false;
            return { ...r, meterExact: false, meterAnomaly: "undrained=1" };
          }
          return r;
        },
      },
    });
    expect(undrainedRes.verdict?.verdict).toBe("INCOMPLETE");
    expect(undrainedRes.records[0]?.outcomes).toContain("infra_failure");
    // Unreconciled proxy reservations MUST NOT be reported as settled stage_a_usd/total_usd (targeted#1)
    expect(undrainedRes.records[0]?.cost.meter_exact).toBe(false);
    expect(undrainedRes.records[0]?.cost.stage_a_usd).toBe(0);
    expect(undrainedRes.records[0]?.cost.total_usd).toBe(0);
    expect(undrainedRes.records[0]?.cost.unreconciled_reservation_usd).toBeGreaterThan(0);
    for (const rec of undrainedRes.records) {
      expect(rec.cost.time_to_first_pass_ms).toBeNull();
    }

    // 7 sessions x $1.00 under a $7.00 cap exhaust budget before session #8 starts -> MUST be INCOMPLETE (never PASS!) (targeted#2)
    const sevenOfEightRes = await runDtuStage0({
      unitsDir,
      outDir: mkTmp(),
      totalCapUsd: 7.0,
      sessionCapUsd: 1.5,
      handChecksLogged: 5,
      backend: makeStubBackend({
        activatedUnits: new Set(["dev-01-synthetic", "dev-02-synthetic", "dev-03-synthetic", "dev-04-synthetic"]),
        perSessionMicros: 1_000_000,
      }),
    });
    expect(sevenOfEightRes.verdict?.verdict).toBe("INCOMPLETE");
    const skippedRow = sevenOfEightRes.records[7]!;
    expect(skippedRow.cost.total_usd).toBe(0);
    expect(skippedRow.cost.time_to_first_pass_ms).toBeNull();
    expect(skippedRow.outcomes).toContain("session_cap_hit");
    expect(skippedRow.outcomes).toContain("infra_failure");
    expect(skippedRow.axis3.infra_failure).toBe(true);

    // Single none-arm session_cap_hit row scoring 0 cannot dilute a ceilinged 0.9/0.9/0.9 baseline below 0.75 (adv#2)
    const ceilingRows = sevenOfEightRes.records.map((r) => {
      if (r.arm === "none") {
        if (r.unit_id === "dev-04-synthetic") {
          return {
            ...r,
            outcomes: ["session_cap_hit"] as typeof r.outcomes,
            axis3: { ...r.axis3, infra_failure: false },
            composite: { e_behavior: 0, axis2_invariant: 0, e_resilience: 0, composite_primary: 0, all_pass_binary: false },
          };
        }
        return {
          ...r,
          outcomes: [] as typeof r.outcomes,
          axis3: { ...r.axis3, infra_failure: false },
          composite: { e_behavior: 0.9, axis2_invariant: 0.9, e_resilience: 0.9, composite_primary: 0.9, all_pass_binary: true },
        };
      }
      return { ...r, outcomes: [] as typeof r.outcomes, axis3: { ...r.axis3, infra_failure: false } };
    });
    const dilutedVerdict = evaluateStage0Gate(ceilingRows, { handChecksLogged: 5 });
    expect(dilutedVerdict.verdict).toBe("FAIL");
    expect(dilutedVerdict.reasons.join(" ")).toContain("ceiling");

    // Caught backend.runSession error reserves effectiveSessionCapMicros, halts further dispatch, and still writes run-manifest.json scores_sha256
    let crashDispatchCount = 0;
    const crashRes = await runDtuStage0({
      unitsDir,
      outDir: mkTmp(),
      handChecksLogged: 5,
      backend: {
        setup: () => baseBackend.setup(),
        teardown: () => baseBackend.teardown(),
        async runSession() {
          crashDispatchCount++;
          throw new Error("simulated transient docker error");
        },
      },
    });
    expect(crashDispatchCount).toBe(1);
    expect(crashRes.records).toHaveLength(1);
    expect(crashRes.verdict?.verdict).toBe("INCOMPLETE");
    expect(crashRes.records[0]?.outcomes).toContain("infra_failure");
    expect(crashRes.records[0]?.cost.meter_exact).toBe(false);
    expect(crashRes.records[0]?.cost.stage_a_usd).toBe(0);
    expect(crashRes.records[0]?.cost.total_usd).toBe(0);
    expect(crashRes.records[0]?.cost.unreconciled_reservation_usd).toBe(STAGE0_MAX_SESSION_USD);
    const crashManifest = JSON.parse(readFileSync(crashRes.run_manifest_path, "utf8")) as Record<string, unknown>;
    expect(typeof crashManifest.scores_sha256).toBe("string");

    // 3. Unit missing --isolated-control in run_oracle.py aborts BEFORE backend.setup()
    const badOracleUnits = makeFourUnitDir();
    writeFileSync(
      join(badOracleUnits, "dev-02-synthetic", "reference", "oracle", "run_oracle.py"),
      "print('legacy single-container oracle')\n",
    );
    let setupCalled = false;
    await expect(
      runDtuStage0({
        unitsDir: badOracleUnits,
        outDir: mkTmp(),
        backend: {
          async setup() {
            setupCalled = true;
            return {};
          },
          async runSession() {
            throw new Error("should not run");
          },
          async teardown() {},
        },
      }),
    ).rejects.toThrow(/--isolated-control/);
    expect(setupCalled).toBe(false);

    // 4. Tampered sibling run-manifest.json (mismatched scores_sha256) keeps --evaluate INCOMPLETE even with matching hand-checks
    const tamperDir = mkTmp();
    const okRun = await runDtuStage0({
      unitsDir,
      outDir: tamperDir,
      backend: makeStubBackend({
        activatedUnits: new Set(["dev-01-synthetic", "dev-02-synthetic", "dev-03-synthetic"]),
      }),
    });
    const man = JSON.parse(readFileSync(okRun.run_manifest_path, "utf8")) as Record<string, unknown>;
    const hcPath = join(mkTmp(), "hc-tamper.json");
    writeFileSync(
      hcPath,
      JSON.stringify([
        { unit_id: "dev-01-synthetic", arm: "none", checker: "a", verdict: "ok", run_id: man.run_id, scores_sha256: man.scores_sha256 },
        { unit_id: "dev-01-synthetic", arm: "gstack-dtu", checker: "a", verdict: "ok", run_id: man.run_id, scores_sha256: man.scores_sha256 },
        { unit_id: "dev-02-synthetic", arm: "none", checker: "a", verdict: "ok", run_id: man.run_id, scores_sha256: man.scores_sha256 },
        { unit_id: "dev-02-synthetic", arm: "gstack-dtu", checker: "a", verdict: "ok", run_id: man.run_id, scores_sha256: man.scores_sha256 },
        { unit_id: "dev-03-synthetic", arm: "none", checker: "a", verdict: "ok", run_id: man.run_id, scores_sha256: man.scores_sha256 },
      ]),
    );
    writeFileSync(okRun.run_manifest_path, JSON.stringify({ ...man, scores_sha256: "f".repeat(64) }, null, 2) + "\n");
    const tamperOut: string[] = [];
    const tamperCode = await dtuCli(["stage0", "--evaluate", okRun.scores_path!, "--hand-checks", hcPath, "--json"], {
      out: (s) => tamperOut.push(s),
      err: () => {},
    });
    expect(tamperCode).toBe(2);
    expect(JSON.parse(tamperOut.join("")).verdict).toBe("INCOMPLETE");
    expect(JSON.parse(tamperOut.join("")).reasons.join(" ")).toContain("scores_sha256");
  });

  test("frozen Stage-0 model/provider/expected-units and missing stage_b schema validation fail closed", async () => {
    // 1. Alternate routable model fails pin verification
    const badPin = verifyStage0Pins({ model: "claude-haiku-5-5", provider: "anthropic" });
    expect(badPin.ok).toBe(false);
    expect(badPin.problems.join(" ")).toContain("frozen");

    // 2. Public CLI refuses alternate --model, --provider, or --expected-units
    for (const badArgv of [
      ["stage0", "--dry-run", "--out", mkTmp(), "--model", "claude-haiku-5-5"],
      ["stage0", "--dry-run", "--out", mkTmp(), "--provider", "openrouter"],
      ["stage0", "--dry-run", "--out", mkTmp(), "--expected-units", "2"],
    ]) {
      const errs: string[] = [];
      const code = await dtuCli(badArgv, { out: () => {}, err: (s) => errs.push(s) });
      expect(code).toBe(2);
      expect(errs.join(" ")).toContain("E_USAGE");
    }

    // 3. Mixed/alternate model rows in evaluateStage0Gate cannot PASS
    const baseRows = [1, 2, 3, 4].flatMap((i) =>
      (["none", "gstack-dtu"] as const).map((arm) => ({
        schema: "dtu-score/1" as const,
        unit_id: "u" + i,
        cluster: "u" + i,
        domain: "d",
        language: "python" as const,
        stratum: "greenfield" as const,
        arm,
        model: i === 1 && arm === "none" ? "claude-haiku-5-5" : STAGE0_DEFAULT_MODEL,
        outcomes: [],
        axis1: makeOracleReport(0.33, 0.5, 0.4).axis1,
        axis2: makeOracleReport(0.33, 0.5, 0.4).axis2,
        axis3: makeAxis3(0.25),
        axis4: makeOracleReport(0.33, 0.5, 0.4).axis4,
        composite: { e_behavior: 0.36, axis2_invariant: 0.5, e_resilience: 0.25, composite_primary: 0.3, all_pass_binary: false },
        stage_b: {
          triggered: false,
          outcome: "not_triggered" as const,
          src_mutated_files: [],
          pre_repair_fault_kill_rate: 0.25,
          post_repair_fault_kill_rate: 0.25,
          tests_deleted_count: 0,
          stage_b_usd: 0,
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
        cost: { stage_a_usd: 1.5, stage_b_usd: 0, total_usd: 1.5, time_to_first_pass_ms: 1000 },
      })),
    );
    const wrongModelVerdict = evaluateStage0Gate(baseRows, { handChecksLogged: 5 });
    expect(wrongModelVerdict.verdict).toBe("INCOMPLETE");
    expect(wrongModelVerdict.reasons.join(" ")).toContain("claude-haiku-5-5");

    // 4. Missing or null stage_b returns INCOMPLETE cleanly without throwing
    const missingStageB = baseRows.map((r, idx) =>
      idx === 0 ? ({ ...r, model: STAGE0_DEFAULT_MODEL, stage_b: null } as unknown as (typeof baseRows)[number]) : { ...r, model: STAGE0_DEFAULT_MODEL },
    );
    const missingSbVerdict = evaluateStage0Gate(missingStageB, { handChecksLogged: 5 });
    expect(missingSbVerdict.verdict).toBe("INCOMPLETE");
    expect(missingSbVerdict.reasons.join(" ")).toContain("stage_b");
  });
});
