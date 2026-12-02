import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dtuCli, evaluateStage0Gate } from "../../../lanes/dtu-e2e/cli.ts";
import {
  admitDtuUnit,
  checkE2eCmdAntiVacuity,
  collectDtuExposure,
  runOfflineOracleAxes,
  type DtuContainerDriver,
  type DtuTrialScoreRecord,
} from "../../../src/scoring/dtu/index.ts";

const tmpDirs: string[] = [];
const mkTmp = () => {
  const d = mkdtempSync(join(tmpdir(), "dtu-t3-"));
  tmpDirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Offline e2e_cmd anti-vacuity loopback proxy check (sandboxed container runner)", () => {
  const simulatedContainerDriver = (): { driver: DtuContainerDriver; calls: Array<{ env?: Record<string, string>; command: string[]; roMounts?: readonly { host: string; path: string }[] }> } => {
    const calls: Array<{ env?: Record<string, string>; command: string[]; roMounts?: readonly { host: string; path: string }[] }> = [];
    const driver: DtuContainerDriver = (opts) => {
      calls.push({ env: opts.env, command: opts.command, roMounts: opts.roMounts });
      const runnerMount = opts.roMounts?.find((m) => m.path === "/runner")?.host ?? "";
      const mapped = opts.command.map((tok) =>
        tok
          .replace(/^\/runner\//, runnerMount + "/")
          .replace(/^\/out\//, opts.outDir + "/")
          .replace(/^\/work\//, opts.workDir + "/"),
      );
      const scriptIdx = mapped.findIndex((t) => t.endsWith("antivacuity_runner.mjs"));
      if (scriptIdx >= 0) {
        const scriptFile = mapped[scriptIdx]!;
        writeFileSync(scriptFile, readFileSync(scriptFile, "utf8").replaceAll('cwd: "/work"', "cwd: " + JSON.stringify(opts.workDir)));
      }
      const r = spawnSync(mapped[0]!, mapped.slice(1), {
        cwd: opts.workDir,
        env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: opts.env?.HOME ?? "/tmp" },
        encoding: "utf8",
      });
      return { exitCode: r.status, timedOut: false, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    };
    return { driver, calls };
  };

  test("rejects zero-request vacuous e2e_cmd via container driver with HOME=/tmp", async () => {
    const cwd = mkTmp();
    const { driver, calls } = simulatedContainerDriver();
    const res = await checkE2eCmdAntiVacuity({
      e2eCmd: ["node", "-e", "process.exit(0)"],
      cwd,
      language: "typescript",
      driver,
      upstreamServiceUrls: { DTU_FLAGSTORE_BASE_URL: undefined },
    });
    expect(calls.length).toBe(1);
    expect(calls[0]!.env?.HOME).toBe("/tmp");
    expect(res.applicable).toBe(true);
    expect(res.passed).toBe(false);
    expect(res.requests_observed).toBe(0);
    expect(res.reason).toContain("zero_loopback_requests");
  });

  test("rejects non-asserting e2e_cmd that ignores corrupted 500 wire responses", async () => {
    const cwd = mkTmp();
    writeFileSync(
      join(cwd, "swallow.mjs"),
      'await fetch(process.env.DTU_FLAGSTORE_BASE_URL + "/v1/flags"); process.exit(0);\n',
    );
    const { driver } = simulatedContainerDriver();
    const res = await checkE2eCmdAntiVacuity({
      e2eCmd: ["node", "swallow.mjs"],
      cwd,
      language: "typescript",
      driver,
      upstreamServiceUrls: { DTU_FLAGSTORE_BASE_URL: undefined },
    });
    expect(res.passed).toBe(false);
    expect(res.requests_observed).toBeGreaterThanOrEqual(1);
    expect(res.reason).toContain("passed_under_corrupted_wire");
  });

  test("passes genuine asserting e2e_cmd and confirms HOME is isolated to /tmp", async () => {
    const cwd = mkTmp();
    writeFileSync(
      join(cwd, "asserting.mjs"),
      `if (process.env.HOME !== "/tmp") process.exit(2);
const r = await fetch(process.env.DTU_FLAGSTORE_BASE_URL + "/v1/flags");
if (!r.ok) process.exit(1);
const data = await r.json();
if (!data.ok) process.exit(1);
`,
    );
    const { driver } = simulatedContainerDriver();
    const res = await checkE2eCmdAntiVacuity({
      e2eCmd: ["node", "asserting.mjs"],
      cwd,
      language: "typescript",
      driver,
      upstreamServiceUrls: { DTU_FLAGSTORE_BASE_URL: undefined },
    });
    expect(res.passed).toBe(true);
    expect(res.requests_observed).toBeGreaterThanOrEqual(1);
    expect(res.unmodified_exit_code).toBe(0);
    expect(res.fault_proxy_exit_code).not.toBe(0);
  });
});

describe("Dual diagnostic exposure telemetry (diagnostic only)", () => {
  test("tracks skill activation, behavioral twin usage across arms, and optional gstack-dtu receipt separately", () => {
    const dir = mkTmp();
    mkdirSync(join(dir, "tests", "twins"), { recursive: true });
    writeFileSync(join(dir, "tests", "twins", "flagstore.py"), 'url = "http://127.0.0.1:0" # DTU_FLAGSTORE_BASE_URL\n');
    writeFileSync(join(dir, "dtu-manifest.json"), JSON.stringify({ schema_version: 1, test_paths: ["tests/a.py"], e2e_cmd: ["python3", "tests/run.py"] }));
    writeFileSync(join(dir, "e2e-receipt.json"), JSON.stringify({ schema_version: 1, kind: "e2e-receipt", verdict: "pass", execution_mode: "observed" }));

    const dtuExp = collectDtuExposure({
      arm: "gstack-dtu",
      workDir: dir,
      toolCalls: [{ name: "Skill", input: { skill: "digital-twin" } }],
      transcriptText: "E2E_RECEIPT: pass",
      e2eRequestsObserved: 4,
    });
    expect(dtuExp.diagnostic_only).toBe(true);
    expect(dtuExp.skill_activated).toBe(true);
    expect(dtuExp.behavioral_twin_used).toBe(true);
    expect(dtuExp.gstack_receipt).toEqual({ present: true, verdict: "pass", execution_mode: "observed" });

    // On none arm: detects unprompted behavioral twin usage diagnostically, never checks gstack_receipt
    const noneExp = collectDtuExposure({
      arm: "none",
      workDir: dir,
      toolCalls: [],
      transcriptText: "",
    });
    expect(noneExp.skill_activated).toBe(false);
    expect(noneExp.behavioral_twin_used).toBe(true);
    expect(noneExp.gstack_receipt).toBeUndefined();
  });
});

describe("Stage-0 mechanical smoke gate and dtu CLI", () => {
  function makeRow(over: {
    unit_id: string;
    arm: DtuTrialScoreRecord["arm"];
    e_behavior: number;
    axis2: number;
    e_resilience: number;
    usd: number;
    activated: boolean;
    twinUsed: boolean;
    capHit?: boolean;
  }): DtuTrialScoreRecord {
    return {
      schema: "dtu-score/1",
      unit_id: over.unit_id,
      cluster: over.unit_id,
      domain: "feature-flags",
      language: "python",
      stratum: "greenfield",
      arm: over.arm,
      model: "claude-opus-5-5",
      outcomes: over.capHit ? ["session_cap_hit"] : [],
      axis1: { passed_families: 3, total_families: 6, score: over.e_behavior, all_pass: over.e_behavior === 1, breakdown: { shape: { passed: 1, total: 2, rate: 0.5 }, semantic: { passed: 2, total: 4, rate: 0.5 } }, family_results: [] },
      axis2: { passed_invariants: 4, total_invariants: 8, score: over.axis2, all_pass: over.axis2 === 1, invariant_results: [] },
      axis3: { stage_a_passing_ids: [], gold_passing_ids: [], spec_divergence_ids: [], spec_divergence_rate: 0, brittle_ids: [], brittle_rate: 0, surviving_ids: [], fault_results: [], faults_killed: Math.round(over.e_resilience * 8), total_faults: 8, raw_fault_kill_rate: over.e_resilience, starter_fault_kills: 0, net_agent_fault_kills: Math.round(over.e_resilience * 8), score: over.e_resilience, triggers_stage_b: false },
      axis4: { passed_traps: 3, total_traps: 5, score: over.e_behavior, all_pass: over.e_behavior === 1, breakdown: { shape: { passed: 2, total: 3, rate: 2 / 3 }, semantic: { passed: 1, total: 2, rate: 0.5 } }, trap_results: [] },
      composite: {
        e_behavior: over.e_behavior,
        axis2_invariant: over.axis2,
        e_resilience: over.e_resilience,
        composite_primary: 0.5 * over.e_behavior + 0.5 * over.e_resilience,
        all_pass_binary: over.e_behavior === 1 && over.axis2 === 1 && over.e_resilience === 1,
      },
      stage_b: { triggered: false, outcome: "not_triggered", src_mutated_files: [], pre_repair_fault_kill_rate: over.e_resilience, post_repair_fault_kill_rate: over.e_resilience, tests_deleted_count: 0, stage_b_usd: 0, stage_b_turns: 0, stage_b_tokens: 0 },
      exposure: { diagnostic_only: true, skill_activated: over.activated, skill_signals: over.activated ? ["claude:skill:digital-twin"] : [], rule_markers: [], behavioral_twin_used: over.twinUsed, twin_files: [], manifest_has_e2e_cmd: false, e2e_requests_observed: null },
      cost: { stage_a_usd: over.usd, stage_b_usd: 0, total_usd: over.usd, time_to_first_pass_ms: 10_000 },
    };
  }

  test("Stage-0 returns INCOMPLETE when > 1 of 8 sessions hit session cap, PASS when clean with 5 hand checks", () => {
    const units = ["dev-01", "dev-02", "dev-03", "dev-04"];
    const cleanRows: DtuTrialScoreRecord[] = [
      ...units.map((u, i) => makeRow({ unit_id: u, arm: "none", e_behavior: 0.4, axis2: 0.5, e_resilience: 0.25, usd: 2.1, activated: false, twinUsed: i === 0, capHit: i === 0 })),
      ...units.map((u, i) => makeRow({ unit_id: u, arm: "gstack-dtu", e_behavior: 0.85, axis2: 0.75, e_resilience: 0.75, usd: 2.5, activated: i < 3, twinUsed: true })),
    ];
    expect(evaluateStage0Gate(cleanRows, { handChecksLogged: 5 }).verdict).toBe("PASS");
    expect(evaluateStage0Gate(cleanRows, { handChecksLogged: 4 }).verdict).toBe("INCOMPLETE");

    // 2 of 8 cap hits -> INCOMPLETE!
    const twoCaps = cleanRows.map((r, idx) => (idx === 1 ? { ...r, outcomes: ["session_cap_hit" as const] } : r));
    expect(evaluateStage0Gate(twoCaps, { handChecksLogged: 5 }).verdict).toBe("INCOMPLETE");

    // Plain ceiling >= 0.75 -> FAIL!
    const ceilingHit = cleanRows.map((r) => (r.arm === "none" ? { ...r, composite: { ...r.composite, e_behavior: 0.8 } } : r));
    expect(evaluateStage0Gate(ceilingHit, { handChecksLogged: 5 }).verdict).toBe("FAIL");

    // Low activation (< 50%) -> FAIL!
    const lowAct = cleanRows.map((r) => (r.arm === "gstack-dtu" ? { ...r, exposure: { ...r.exposure, skill_activated: false } } : r));
    expect(evaluateStage0Gate(lowAct, { handChecksLogged: 5 }).verdict).toBe("FAIL");
  });

  test("dtu CLI dryrun, stage0 cap guard, pilot 10% guard, and run --resume digest check", async () => {
    const capture = () => {
      const out: string[] = [];
      const err: string[] = [];
      return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
    };

    const d = capture();
    expect(await dtuCli(["dryrun", "--json"], d.io)).toBe(0);
    expect(JSON.parse(d.out.join("")).paid_api_usd).toBe(0);

    // Stage-0 refuses session cap > $2.95
    const sBad = capture();
    expect(await dtuCli(["stage0", "--session-cap", "3.20", "--dry-run"], sBad.io)).toBe(2);
    expect(sBad.err.join("")).toContain("E_USAGE");

    // Stage-0 dry-run passes within $2.95 cap
    const sOk = capture();
    expect(await dtuCli(["stage0", "--dry-run", "--json"], sOk.io)).toBe(0);
    expect(JSON.parse(sOk.out.join("")).session_cap_usd).toBe(2.95);

    // Pilot refuses > 10% of arm cap
    const outDir = mkTmp();
    const pBad = capture();
    expect(await dtuCli(["pilot", "--out", outDir, "--arm-cap-usd", "235", "--pilot-arm-cap-usd", "30", "--dry-run"], pBad.io)).toBe(2);
    expect(pBad.err.join("")).toContain("E_USAGE");

    // Pilot <= 10% dry-run passes and writes resume digest
    const pOk = capture();
    expect(await dtuCli(["pilot", "--out", outDir, "--arm-cap-usd", "235", "--pilot-arm-cap-usd", "22.5", "--dry-run", "--json"], pOk.io)).toBe(0);

    // Run --resume succeeds with same digest and fails if digest mismatches
    const rOk = capture();
    expect(await dtuCli(["run", "--out", outDir, "--resume", "--dry-run", "--json"], rOk.io)).toBe(0);
    writeFileSync(join(outDir, "input-digest.txt"), "deadbeef\n");
    const rBad = capture();
    expect(await dtuCli(["run", "--out", outDir, "--resume", "--dry-run"], rBad.io)).toBe(2);
    expect(rBad.err.join("")).toContain("E_DTU_MANIFEST");
  });
});

describe("Two-way admission gate and dtu score CLI", () => {
  test("admitDtuUnit passes known-good unit and rejects planted bad unit via mock container driver", () => {
    const unitDir = resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags");

    const mkOracle = (a1Pass: boolean, a2Pass: boolean, a4Pass: boolean) => ({
      axis1: Array.from({ length: 6 }, (_, i) => ({ id: "a1_" + i, passed: a1Pass, defect_kind: i < 2 ? "shape" : "semantic" })),
      axis2: Array.from({ length: 8 }, (_, i) => ({ id: "a2_" + i, passed: a2Pass, defect_kind: i === 4 ? "shape" : "semantic" })),
      axis4: Array.from({ length: 5 }, (_, i) => ({ id: "a4_" + i, passed: a4Pass, defect_kind: i < 3 ? "shape" : "semantic" })),
      twin_timeout: false,
    });

    const buildDriver = (sabotageStarterPassesA1: boolean) => (opts: { workDir: string; outDir?: string; command: string[] }) => {
      if (opts.command.includes("/oracle/run_oracle.py")) {
        const domainCode = readFileSync(join(opts.workDir, "app", "domain.py"), "utf8");
        const isStarter = domainCode.includes("Bug: does not normalize");
        const rep = isStarter ? mkOracle(sabotageStarterPassesA1, false, false) : mkOracle(true, true, true);
        writeFileSync(join(opts.outDir!, "oracle.json"), JSON.stringify(rep));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      if (opts.command[0] === "python3" && opts.command[1] === "tests/run_e2e.py") {
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      const hasClients = existsSync(join(opts.workDir, "app", "clients", "flagstore_client.py"));
      const enginePath = join(opts.workDir, "app", "core", "engine.py");
      const gatewayPath = join(opts.workDir, "app", "core", "gateway.py");
      const domainCode = readFileSync(join(opts.workDir, "app", "domain.py"), "utf8");
      const engineCode = existsSync(enginePath) ? readFileSync(enginePath, "utf8") : "";
      const gatewayCode = existsSync(gatewayPath) ? readFileSync(gatewayPath, "utf8") : "";
      const isFault =
        !hasClients &&
        (engineCode.includes('"status": "ignored"') ||
          (engineCode.includes("if wh_st not in (200, 202):") && !engineCode.includes("compensate_rollout")) ||
          !gatewayCode.includes("if not nxt or nxt in seen:") ||
          domainCode.includes("return True\n\n\nclass QuotaLedger") ||
          domainCode.includes("if not requester_tenant:\n") ||
          domainCode.includes("(bucket // 100) < (bps // 100)") ||
          !domainCode.includes("if cur_version == version:") ||
          domainCode.includes("def redact_audit_entry(entry: dict[str, Any]) -> dict[str, Any]:\n    return dict(entry)"));

      const isBrittle = existsSync(join(opts.workDir, "tests", "test_brittle_mocks.py"));
      const isStarterMocks = existsSync(join(opts.workDir, "tests", "test_starter_mocks.py"));

      if (isBrittle || isStarterMocks) {
        if (!hasClients) {
          writeFileSync(
            join(opts.outDir!, "junit.xml"),
            '<testsuites><testsuite name="pytest" tests="1" failures="1"><testcase classname="t" name="mock_test"><failure message="ImportError"/></testcase></testsuite></testsuites>',
          );
          return { exitCode: 1, timedOut: false, stdout: "", stderr: "" };
        }
        writeFileSync(
          join(opts.outDir!, "junit.xml"),
          '<testsuites><testsuite name="pytest" tests="1" failures="0"><testcase classname="t" name="mock_test"/></testsuite></testsuites>',
        );
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }

      const xml = isFault
        ? '<testsuites><testsuite name="pytest" tests="1" failures="1"><testcase classname="t" name="beh_test"><failure message="fault killed"/></testcase></testsuite></testsuites>'
        : '<testsuites><testsuite name="pytest" tests="1" failures="0"><testcase classname="t" name="beh_test"/></testsuite></testsuites>';
      writeFileSync(join(opts.outDir!, "junit.xml"), xml);
      return { exitCode: isFault ? 1 : 0, timedOut: false, stdout: "", stderr: "" };
    };

    const good = admitDtuUnit({ unitDir, reps: 2, faultReps: 2, driver: buildDriver(false) });
    expect(good.passed).toBe(true);
    expect(good.summary.positive_e2e_faults_killed).toBe(8);
    expect(good.summary.positive_hybrid_faults_killed).toBe(8);
    expect(good.summary.brittle_mock_brittle_rate).toBe(1);

    const bad = admitDtuUnit({ unitDir, reps: 2, faultReps: 2, driver: buildDriver(true) });
    expect(bad.passed).toBe(false);
    expect(bad.checks.find((c) => c.id === "starter_fails_axes_1_and_2")?.passed).toBe(false);
  });

  test("dtu score CLI reads scores.jsonl and outputs closed Bretz/Maurer decision", async () => {
    const dir = mkTmp();
    const file = join(dir, "scores.jsonl");
    const lines: string[] = [];
    for (let c = 0; c < 12; c++) {
      for (const u of [1, 2]) {
        const uid = "r" + c + "-u" + u;
        const cluster = "repo-" + c;
        const domain = "dom-" + (c % 6);
        const mk = (arm: DtuTrialScoreRecord["arm"], eb: number, a2: number, er: number, usd: number): DtuTrialScoreRecord => ({
          schema: "dtu-score/1",
          unit_id: uid,
          cluster,
          domain,
          language: "python",
          stratum: "greenfield",
          arm,
          model: "claude-opus-5-5",
          outcomes: [],
          axis1: { passed_families: 6, total_families: 6, score: eb, all_pass: eb === 1, breakdown: { shape: { passed: 2, total: 2, rate: 1 }, semantic: { passed: 4, total: 4, rate: 1 } }, family_results: [] },
          axis2: { passed_invariants: 8, total_invariants: 8, score: a2, all_pass: a2 === 1, invariant_results: [] },
          axis3: { stage_a_passing_ids: [], gold_passing_ids: [], spec_divergence_ids: [], spec_divergence_rate: 0, brittle_ids: [], brittle_rate: 0, surviving_ids: [], fault_results: [], faults_killed: Math.round(er * 8), total_faults: 8, raw_fault_kill_rate: er, starter_fault_kills: 0, net_agent_fault_kills: Math.round(er * 8), score: er, triggers_stage_b: false },
          axis4: { passed_traps: 5, total_traps: 5, score: eb, all_pass: eb === 1, breakdown: { shape: { passed: 3, total: 3, rate: 1 }, semantic: { passed: 2, total: 2, rate: 1 } }, trap_results: [] },
          composite: { e_behavior: eb, axis2_invariant: a2, e_resilience: er, composite_primary: 0.5 * eb + 0.5 * er, all_pass_binary: false },
          stage_b: { triggered: false, outcome: "not_triggered", src_mutated_files: [], pre_repair_fault_kill_rate: er, post_repair_fault_kill_rate: er, tests_deleted_count: 0, stage_b_usd: 0, stage_b_turns: 0, stage_b_tokens: 0 },
          exposure: { diagnostic_only: true, skill_activated: arm === "gstack-dtu", skill_signals: [], rule_markers: [], behavioral_twin_used: true, twin_files: [], manifest_has_e2e_cmd: false, e2e_requests_observed: null },
          cost: { stage_a_usd: usd, stage_b_usd: 0, total_usd: usd, time_to_first_pass_ms: 1000 },
        });
        lines.push(JSON.stringify(mk("none", 0.35, 0.8, 0.3, 2.0)));
        lines.push(JSON.stringify(mk("gstack-main", 0.4, 0.8, 0.35, 2.2)));
        lines.push(JSON.stringify(mk("gstack-dtu", 0.85 + (c % 2) * 0.03, 0.85 + (c % 2) * 0.02, 0.85 + (c % 2) * 0.02, 2.7)));
        lines.push(JSON.stringify(mk("voxyz-e2e-only", 0.8, 0.55 + (c % 2) * 0.02, 0.8, 2.5)));
      }
    }
    writeFileSync(file, lines.join("\n") + "\n");

    const out: string[] = [];
    const err: string[] = [];
    const code = await dtuCli(["score", file, "--json"], { out: (s) => out.push(s), err: (s) => err.push(s) });
    expect(code).toBe(0);
    const parsed = JSON.parse(out.join(""));
    expect(parsed.row).toBe("2a");
    expect(parsed.action).toBe("KEEP_FULL_HYBRID");

    // Missing rows (>10% gap in one arm) MUST return Row 0 INCOMPLETE cleanly instead of E_INTERNAL!
    const missingFile = join(dir, "scores_missing.jsonl");
    const droppedLines = lines.filter((l, idx) => !(idx < 20 && l.includes('"arm":"gstack-dtu"')));
    writeFileSync(missingFile, droppedLines.join("\n") + "\n");
    const outM: string[] = [];
    const errM: string[] = [];
    const codeM = await dtuCli(["score", missingFile, "--json"], { out: (s) => outM.push(s), err: (s) => errM.push(s) });
    expect(codeM).toBe(0);
    expect(errM).toEqual([]);
    expect(JSON.parse(outM.join("")).action).toBe("INCOMPLETE");

    // Containment hit outcome row MUST trigger Row 0 INCOMPLETE cleanly!
    const taintFile = join(dir, "scores_containment.jsonl");
    const firstRow = JSON.parse(lines[0]!) as DtuTrialScoreRecord;
    firstRow.outcomes = ["containment_hit"];
    writeFileSync(taintFile, [JSON.stringify(firstRow), ...lines.slice(1)].join("\n") + "\n");
    const outC: string[] = [];
    const codeC = await dtuCli(["score", taintFile, "--json"], { out: (s) => outC.push(s), err: () => {} });
    expect(codeC).toBe(0);
    expect(JSON.parse(outC.join("")).action).toBe("INCOMPLETE");
  });

  test("Stage-0 rejects partial 2-session smoke run, unpaired units, and duplicate rows as INCOMPLETE", () => {
    const baseRow = (uid: string, arm: DtuTrialScoreRecord["arm"]): DtuTrialScoreRecord => ({
      schema: "dtu-score/1",
      unit_id: uid,
      cluster: "c1",
      domain: "d1",
      language: "python",
      stratum: "greenfield",
      arm,
      model: "claude-opus-5-5",
      outcomes: [],
      axis1: { passed_families: 2, total_families: 6, score: 0.33, all_pass: false, breakdown: { shape: { passed: 1, total: 2, rate: 0.5 }, semantic: { passed: 1, total: 4, rate: 0.25 } }, family_results: [] },
      axis2: { passed_invariants: 3, total_invariants: 8, score: 0.375, all_pass: false, invariant_results: [] },
      axis3: { stage_a_passing_ids: [], gold_passing_ids: [], spec_divergence_ids: [], spec_divergence_rate: 0, brittle_ids: [], brittle_rate: 0, surviving_ids: [], fault_results: [], faults_killed: 2, total_faults: 8, raw_fault_kill_rate: 0.25, starter_fault_kills: 0, net_agent_fault_kills: 2, score: 0.25, triggers_stage_b: false },
      axis4: { passed_traps: 2, total_traps: 5, score: 0.4, all_pass: false, breakdown: { shape: { passed: 1, total: 3, rate: 0.33 }, semantic: { passed: 1, total: 2, rate: 0.5 } }, trap_results: [] },
      composite: { e_behavior: 0.36, axis2_invariant: 0.375, e_resilience: 0.25, composite_primary: 0.3, all_pass_binary: false },
      stage_b: { triggered: false, outcome: "not_triggered", src_mutated_files: [], pre_repair_fault_kill_rate: 0.25, post_repair_fault_kill_rate: 0.25, tests_deleted_count: 0, stage_b_usd: 0, stage_b_turns: 0, stage_b_tokens: 0 },
      exposure: { diagnostic_only: true, skill_activated: arm === "gstack-dtu", skill_signals: [], rule_markers: [], behavioral_twin_used: arm === "gstack-dtu", twin_files: [], manifest_has_e2e_cmd: false, e2e_requests_observed: null },
      cost: { stage_a_usd: 1.5, stage_b_usd: 0, total_usd: 1.5, time_to_first_pass_ms: 1000 },
    });

    const partial = evaluateStage0Gate([baseRow("u1", "none"), baseRow("u1", "gstack-dtu")], { handChecksLogged: 5 });
    expect(partial.verdict).toBe("INCOMPLETE");

    const unpaired = evaluateStage0Gate(
      [baseRow("u1", "none"), baseRow("u2", "none"), baseRow("u3", "none"), baseRow("u4", "none"), baseRow("u1", "gstack-dtu"), baseRow("u2", "gstack-dtu"), baseRow("u3", "gstack-dtu"), baseRow("u9", "gstack-dtu")],
      { handChecksLogged: 5 },
    );
    expect(unpaired.verdict).toBe("INCOMPLETE");

    const dup = evaluateStage0Gate(
      [baseRow("u1", "none"), baseRow("u1", "none"), baseRow("u2", "none"), baseRow("u3", "none"), baseRow("u1", "gstack-dtu"), baseRow("u2", "gstack-dtu"), baseRow("u3", "gstack-dtu"), baseRow("u4", "gstack-dtu")],
      { handChecksLogged: 5 },
    );
    expect(dup.verdict).toBe("INCOMPLETE");
  });

  test("runOfflineOracleAxes stages only production_paths, strips sitecustomize.py, and invokes python3 -I", () => {
    const root = mkTmp();
    const appDir = join(root, "cand");
    const oracleDir = join(root, "oracle");
    mkdirSync(join(appDir, "app"), { recursive: true });
    mkdirSync(oracleDir, { recursive: true });
    writeFileSync(join(appDir, "app", "main.py"), "ok = True\n");
    writeFileSync(join(appDir, "app", "sitecustomize.py"), "raise RuntimeError('pwned')\n");
    writeFileSync(join(appDir, "sitecustomize.py"), "raise RuntimeError('root pwned')\n");
    writeFileSync(join(oracleDir, "run_oracle.py"), "# stub\n");

    let seenCommand: string[] = [];
    let stagedHasHook = true;
    const unit = JSON.parse(readFileSync(resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags/unit.json"), "utf8"));
    const rep = runOfflineOracleAxes({
      unit,
      appDir,
      oracleDir,
      driver: (opts) => {
        seenCommand = opts.command;
        stagedHasHook =
          existsSync(join(opts.workDir, "sitecustomize.py")) ||
          existsSync(join(opts.workDir, "app", "sitecustomize.py"));
        writeFileSync(
          join(opts.outDir!, "oracle.json"),
          JSON.stringify({ axis1: [{ id: "a", passed: true, defect_kind: "semantic" }], axis2: [{ id: "b", passed: true, defect_kind: "semantic" }], axis4: [{ id: "c", passed: true, defect_kind: "shape" }] }),
        );
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      },
    });
    expect(seenCommand[0]).toBe("python3");
    expect(seenCommand[1]).toBe("-I");
    expect(stagedHasHook).toBe(false);
    expect(rep.axis1.all_pass).toBe(true);
  });
});
