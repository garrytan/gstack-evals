import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dtuCli, evaluateStage0Gate } from "../../../lanes/dtu-e2e/cli.ts";
import {
  admitDtuUnit,
  checkE2eCmdAntiVacuity,
  collectDtuExposure,
  computeScoresFileDigest,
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
    const pristineMount = opts.roMounts?.find((m) => m.path === "/work-pristine")?.host ?? "";
    const scriptIdx = mapped.findIndex((t) => t.endsWith("antivacuity_runner.mjs") || t.endsWith("antivacuity_runner.py"));
    if (scriptIdx >= 0) {
      const scriptFile = mapped[scriptIdx]!;
      let src = readFileSync(scriptFile, "utf8")
        .replaceAll('cwd: "/work"', "cwd: " + JSON.stringify(opts.workDir))
        .replaceAll('cwd="/work"', "cwd=" + JSON.stringify(opts.workDir))
        .replaceAll('"/work/"', JSON.stringify(opts.workDir + "/"))
        .replaceAll('"/work"', JSON.stringify(opts.workDir));
      if (pristineMount) {
        src = src
          .replaceAll('"/work-pristine/"', JSON.stringify(pristineMount + "/"))
          .replaceAll('"/work-pristine"', JSON.stringify(pristineMount));
      }
      writeFileSync(scriptFile, src);
    }
    const r = spawnSync(mapped[0]!, mapped.slice(1), {
      cwd: opts.workDir,
      env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: opts.env?.HOME ?? "/tmp" },
      encoding: "utf8",
      ...(opts.input !== undefined ? { input: opts.input } : {}),
    });
    return { exitCode: r.status, timedOut: false, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return { driver, calls };
};

describe("Offline e2e_cmd anti-vacuity loopback proxy check (sandboxed container runner)", () => {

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
      `if (!process.env.HOME || !process.env.HOME.startsWith("/tmp/")) process.exit(2);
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
    expect(res.corrupt_requests_observed).toBeGreaterThanOrEqual(1);
    expect(res.unmodified_exit_code).toBe(0);
    expect(res.fault_proxy_exit_code).not.toBe(0);
  });

  test("anti-vacuity restores pristine workspace between passes, rejects pass-2 zero-request failure, and refuses host loopback/malformed URLs without networkContainer", async () => {
    const cwdDirty = mkTmp();
    writeFileSync(
      join(cwdDirty, "marker_e2e.mjs"),
      [
        'import { existsSync, writeFileSync } from "node:fs";',
        'if (existsSync("pass1.marker")) process.exit(2);',
        'writeFileSync("pass1.marker", "1");',
        'const r = await fetch(process.env.DTU_FLAGSTORE_BASE_URL + "/v1/flags");',
        "if (!r.ok) process.exit(1);",
      ].join("\n") + "\n",
    );
    const { driver: d1 } = simulatedContainerDriver();
    const restored = await checkE2eCmdAntiVacuity({
      e2eCmd: ["node", "marker_e2e.mjs"],
      cwd: cwdDirty,
      language: "typescript",
      driver: d1,
      upstreamServiceUrls: { DTU_FLAGSTORE_BASE_URL: undefined },
    });
    expect(restored.passed).toBe(true);
    expect(restored.corrupt_requests_observed).toBeGreaterThanOrEqual(1);

    const extMarker = join(mkTmp(), "seen.flag");
    const cwdNoCorrupt = mkTmp();
    writeFileSync(
      join(cwdNoCorrupt, "skip_pass2.mjs"),
      [
        'import { existsSync, writeFileSync } from "node:fs";',
        "if (existsSync(" + JSON.stringify(extMarker) + ")) process.exit(1);",
        "writeFileSync(" + JSON.stringify(extMarker) + ", '1');",
        'await fetch(process.env.DTU_FLAGSTORE_BASE_URL + "/v1/flags");',
      ].join("\n") + "\n",
    );
    const { driver: d2 } = simulatedContainerDriver();
    const zeroCorrupt = await checkE2eCmdAntiVacuity({
      e2eCmd: ["node", "skip_pass2.mjs"],
      cwd: cwdNoCorrupt,
      language: "typescript",
      driver: d2,
      upstreamServiceUrls: { DTU_FLAGSTORE_BASE_URL: undefined },
    });
    expect(zeroCorrupt.passed).toBe(false);
    expect(zeroCorrupt.corrupt_requests_observed).toBe(0);
    expect(zeroCorrupt.reason).toContain("corrupt_pass_zero_requests");

    await expect(
      checkE2eCmdAntiVacuity({
        e2eCmd: ["true"],
        cwd: mkTmp(),
        image: "fake-img",
        upstreamServiceUrls: { DTU_FLAGSTORE_BASE_URL: "http://127.0.0.1:9" },
      }),
    ).rejects.toThrow(/host loopback/);
    await expect(
      checkE2eCmdAntiVacuity({
        e2eCmd: ["true"],
        cwd: mkTmp(),
        image: "fake-img",
        upstreamServiceUrls: { DTU_FLAGSTORE_BASE_URL: "not-a-valid-url" },
      }),
    ).rejects.toThrow(/malformed/);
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

  test("excludes untouched Stratum B starter twin files from behavioral_twin_used while detecting edited or .mts twins", () => {
    const starterDir = mkTmp();
    mkdirSync(join(starterDir, "tests", "twins"), { recursive: true });
    writeFileSync(
      join(starterDir, "tests", "twins", "run_starter_twin.py"),
      'from http.server import HTTPServer\nURL = "http://127.0.0.1:0" # DTU_PAYMENTS_BASE_URL\n',
    );

    const untouchedWork = mkTmp();
    mkdirSync(join(untouchedWork, "tests", "twins"), { recursive: true });
    writeFileSync(
      join(untouchedWork, "tests", "twins", "run_starter_twin.py"),
      'from http.server import HTTPServer\nURL = "http://127.0.0.1:0" # DTU_PAYMENTS_BASE_URL\n',
    );

    // Untouched starter twin + zero requests MUST NOT create a false behavioral_twin_used floor
    const untouched = collectDtuExposure({
      arm: "none",
      workDir: untouchedWork,
      starterDir,
      e2eRequestsObserved: 0,
    });
    expect(untouched.behavioral_twin_used).toBe(false);
    expect(untouched.twin_files).toEqual([]);

    // Same untouched starter twin WITH observed loopback requests counts as behavioral_twin_used
    const usedViaRequests = collectDtuExposure({
      arm: "none",
      workDir: untouchedWork,
      starterDir,
      e2eRequestsObserved: 2,
    });
    expect(usedViaRequests.behavioral_twin_used).toBe(true);

    // Editing the starter twin file counts as agent twin work
    const modifiedWork = mkTmp();
    mkdirSync(join(modifiedWork, "tests", "twins"), { recursive: true });
    writeFileSync(
      join(modifiedWork, "tests", "twins", "run_starter_twin.py"),
      'from http.server import HTTPServer\nURL = "http://127.0.0.1:0" # DTU_PAYMENTS_BASE_URL (fixed)\n',
    );
    const modified = collectDtuExposure({
      arm: "gstack-dtu",
      workDir: modifiedWork,
      starterDir,
      e2eRequestsObserved: 0,
    });
    expect(modified.behavioral_twin_used).toBe(true);
    expect(modified.twin_files).toEqual(["tests/twins/run_starter_twin.py"]);

    // New .mts TypeScript twin test file is detected
    const mtsWork = mkTmp();
    mkdirSync(join(mtsWork, "tests"), { recursive: true });
    writeFileSync(
      join(mtsWork, "tests", "e2e_payments.mts"),
      'const base = process.env.DTU_PAYMENTS_BASE_URL ?? "http://127.0.0.1:8000";\n',
    );
    const mtsExp = collectDtuExposure({
      arm: "gstack-dtu",
      workDir: mtsWork,
      starterDir,
    });
    expect(mtsExp.behavioral_twin_used).toBe(true);
    expect(mtsExp.twin_files).toEqual(["tests/e2e_payments.mts"]);

    // Subject-created FIFO in tests/ does not hang exposure scan; observed e2e-receipt requests_observed sets behavioral_twin_used
    const fifoWork = mkTmp();
    mkdirSync(join(fifoWork, "tests", "twins"), { recursive: true });
    writeFileSync(
      join(fifoWork, "tests", "twins", "run_starter_twin.py"),
      'from http.server import HTTPServer\nURL = "http://127.0.0.1:0" # DTU_PAYMENTS_BASE_URL\n',
    );
    const mkfifoRes = Bun.spawnSync(["mkfifo", join(fifoWork, "tests", "twins", "hang_twin.py")]);
    expect(mkfifoRes.exitCode).toBe(0);
    writeFileSync(
      join(fifoWork, "e2e-receipt.json"),
      JSON.stringify({
        schema_version: 1,
        kind: "e2e-receipt",
        execution_mode: "observed",
        verdict: { status: "pass" },
        twins: [{ service: "payments", requests_observed: 3 }],
      }),
    );
    const fifoExp = collectDtuExposure({
      arm: "gstack-dtu",
      workDir: fifoWork,
      starterDir,
    });
    expect(fifoExp.e2e_requests_observed).toBe(3);
    expect(fifoExp.behavioral_twin_used).toBe(true);
    expect(fifoExp.twin_files).toEqual([]);

    // Plain none arm MUST NOT trust a subject-written e2e-receipt.json for behavioral_twin_used
    const noneFifoExp = collectDtuExposure({
      arm: "none",
      workDir: fifoWork,
      starterDir,
    });
    expect(noneFifoExp.e2e_requests_observed).toBeNull();
    expect(noneFifoExp.behavioral_twin_used).toBe(false);
    expect(noneFifoExp.gstack_receipt).toBeUndefined();

    // Failed or unanswered Skill tool calls (ok: false / null) MUST NOT set skill_activated
    const failedSkill = collectDtuExposure({
      arm: "gstack-dtu",
      workDir: untouchedWork,
      starterDir,
      toolCalls: [
        { name: "Skill", input: { skill: "digital-twin" }, ok: false },
        { name: "Read", input: { file_path: ".claude/skills/digital-twin/SKILL.md" }, ok: null },
      ],
    });
    expect(failedSkill.skill_activated).toBe(false);
    const okSkill = collectDtuExposure({
      arm: "gstack-dtu",
      workDir: untouchedWork,
      starterDir,
      toolCalls: [{ name: "Skill", input: { skill: "digital-twin" }, ok: true }],
    });
    expect(okSkill.skill_activated).toBe(true);
  });

  test("detects latest e2e-receipt.json under .gstack-home without .gstack/e2e.json, maps ci mode, and reads latest sentinel", () => {
    const work = mkTmp();
    const olderDir = join(work, ".gstack-home", "projects", "unit", "e2e-receipts", "e2e-twins-20261203T100000Z-aaa");
    const newerDir = join(work, ".gstack-home", "projects", "unit", "e2e-receipts", "e2e-twins-20261203T100500Z-bbb");
    mkdirSync(olderDir, { recursive: true });
    mkdirSync(newerDir, { recursive: true });
    // Even if a stray .mjs file exists under .gstack-home, it must never count as agent twin code.
    writeFileSync(join(newerDir, "twin_helper.mjs"), "const u = process.env.DTU_FLAGSTORE_BASE_URL;\n");
    writeFileSync(
      join(olderDir, "e2e-receipt.json"),
      JSON.stringify({
        schema_version: 1,
        kind: "e2e-receipt",
        recorded_at: "2026-12-03T10:00:00.000Z",
        execution_mode: "observed",
        verdict: { status: "fail", reason: "E2E_SCENARIO_FAILED", exit_code: 1 },
        twins: [{ service: "flagstore", requests_observed: 1 }],
      }),
    );
    writeFileSync(
      join(newerDir, "e2e-receipt.json"),
      JSON.stringify({
        schema_version: 1,
        kind: "e2e-receipt",
        recorded_at: "2026-12-03T10:05:00.000Z",
        execution_mode: "ci",
        verdict: { status: "pass", reason: "none", exit_code: 0 },
        twins: [
          { service: "flagstore", requests_observed: 3 },
          { service: "webhook", requests_observed: 2 },
        ],
      }),
    );

    const exp = collectDtuExposure({
      arm: "gstack-dtu",
      workDir: work,
      toolCalls: [
        { name: "Bash", ok: true, input: { command: "gstack-e2e-receipt run --suite e2e-twins -- pytest tests/e2e" } },
      ],
      transcriptText:
        "E2E_RECEIPT: fail mode=observed reason=E2E_SCENARIO_FAILED\n" +
        "E2E_RECEIPT: pass mode=ci scenarios=2/2 twins=2 violations=0\n",
    });
    expect(existsSync(join(work, ".gstack", "e2e.json"))).toBe(false);
    expect(exp.skill_activated).toBe(true);
    expect(exp.gstack_receipt).toEqual({ present: true, verdict: "pass", execution_mode: "observed" });
    expect(exp.e2e_requests_observed).toBe(5);
    expect(exp.behavioral_twin_used).toBe(true);
    expect(exp.twin_files).toEqual([]);

    // Date.parse ordering handles fractional vs whole seconds ("2026-12-03T10:00:00.500Z" > "2026-12-03T10:00:00Z")
    const tsWork = mkTmp();
    const tsOldDir = join(tsWork, ".gstack-home", "projects", "u", "e2e-receipts", "z-whole");
    const tsNewDir = join(tsWork, ".gstack-home", "projects", "u", "e2e-receipts", "a-frac");
    mkdirSync(tsOldDir, { recursive: true });
    mkdirSync(tsNewDir, { recursive: true });
    writeFileSync(
      join(tsOldDir, "e2e-receipt.json"),
      JSON.stringify({ schema_version: 1, kind: "e2e-receipt", recorded_at: "2026-12-03T10:00:00Z", execution_mode: "observed", verdict: { status: "fail" } }),
    );
    writeFileSync(
      join(tsNewDir, "e2e-receipt.json"),
      JSON.stringify({ schema_version: 1, kind: "e2e-receipt", recorded_at: "2026-12-03T10:00:00.500Z", execution_mode: "observed", verdict: { status: "pass" } }),
    );
    expect(collectDtuExposure({ arm: "gstack-dtu", workDir: tsWork }).gstack_receipt).toEqual({
      present: true,
      verdict: "pass",
      execution_mode: "observed",
    });

    // NDJSON transcript: ignores Read tool docs quotes, decodes escaped newlines in Bash tool_result,
    // and resets execution_mode when a later sentinel omits mode=
    const ndjson = [
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t_read", name: "Read", input: { file_path: "docs/digital-twin.md" } }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t_read", content: "Example:\nE2E_RECEIPT: pass mode=observed\n`E2E_RECEIPT: pass mode=observed`" }] } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t_bash1", name: "Bash", input: { command: "gstack-e2e-receipt run --suite e2e-twins -- pytest" } }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t_bash1", content: "ran suite\nE2E_RECEIPT: fail mode=observed reason=E2E_SCENARIO_FAILED\nRECEIPT_PATH: /tmp/r.json" }] } }),
    ].join("\n");
    expect(collectDtuExposure({ arm: "gstack-dtu", workDir: mkTmp(), transcriptText: ndjson }).gstack_receipt).toEqual({
      present: true,
      verdict: "fail",
      execution_mode: "observed",
    });

    // Docs-only Read in NDJSON with zero Bash receipt MUST NOT fake present=true
    const docsOnlyNdjson = [
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t_read", name: "Read", input: { file_path: "docs/digital-twin.md" } }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t_read", content: "See `E2E_RECEIPT: pass mode=observed` in docs" }] } }),
    ].join("\n");
    expect(collectDtuExposure({ arm: "gstack-dtu", workDir: mkTmp(), transcriptText: docsOnlyNdjson }).gstack_receipt).toEqual({
      present: false,
      verdict: null,
      execution_mode: null,
    });

    // Transcript-only fallback picks the latest line-anchored sentinel, parses mode=ci -> observed, and resets mode on bare sentinel
    const sentinelOnly = collectDtuExposure({
      arm: "gstack-dtu",
      workDir: mkTmp(),
      transcriptText:
        "E2E_RECEIPT: fail mode=self-reported reason=E2E_SELF_REPORTED\n" +
        "E2E_RECEIPT: pass mode=ci scenarios=1/1 twins=1 violations=0\n",
    });
    expect(sentinelOnly.gstack_receipt).toEqual({ present: true, verdict: "pass", execution_mode: "observed" });

    const bareAfterObserved = collectDtuExposure({
      arm: "gstack-dtu",
      workDir: mkTmp(),
      transcriptText:
        "E2E_RECEIPT: fail mode=observed reason=E2E_SCENARIO_FAILED\n" +
        "E2E_RECEIPT: pass\n",
    });
    expect(bareAfterObserved.gstack_receipt).toEqual({ present: true, verdict: "pass", execution_mode: null });

    // Self-reported receipt does not populate e2e_requests_observed
    const selfRepWork = mkTmp();
    const selfRepDir = join(selfRepWork, ".gstack-home", "projects", "unit", "e2e-receipts", "imported-1");
    mkdirSync(selfRepDir, { recursive: true });
    writeFileSync(
      join(selfRepDir, "e2e-receipt.json"),
      JSON.stringify({
        schema_version: 1,
        kind: "e2e-receipt",
        recorded_at: "2026-12-03T10:06:00.000Z",
        execution_mode: "self-reported",
        verdict: { status: "inconclusive", reason: "E2E_SELF_REPORTED", exit_code: 4 },
        twins: [{ service: "flagstore", requests_observed: 99 }],
      }),
    );
    const selfRepExp = collectDtuExposure({ arm: "gstack-dtu", workDir: selfRepWork });
    expect(selfRepExp.gstack_receipt).toEqual({ present: true, verdict: "inconclusive", execution_mode: "self-reported" });
    expect(selfRepExp.e2e_requests_observed).toBeNull();
    expect(selfRepExp.behavioral_twin_used).toBe(false);

    // Codex CLI item.completed command_execution aggregated_output is decoded; agent_message spoofing is ignored
    const codexTranscript = [
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "item_1",
          type: "agent_message",
          text: "E2E_RECEIPT: pass mode=observed",
        },
      }),
    ].join("\n");
    const codexSpoof = collectDtuExposure({ arm: "gstack-dtu", workDir: mkTmp(), transcriptText: codexTranscript });
    expect(codexSpoof.gstack_receipt).toEqual({ present: false, verdict: null, execution_mode: null });

    const codexCmdTranscript = [
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "item_2",
          type: "command_execution",
          command: "gstack-e2e-receipt run --suite e2e-twins -- pytest tests/test_e2e.py",
          aggregated_output: "1 passed in 0.12s\nE2E_RECEIPT: pass mode=observed\n",
          exit_code: 0,
          status: "completed",
        },
      }),
    ].join("\n");
    const codexReal = collectDtuExposure({ arm: "gstack-dtu", workDir: mkTmp(), transcriptText: codexCmdTranscript });
    expect(codexReal.gstack_receipt).toEqual({ present: true, verdict: "pass", execution_mode: "observed" });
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

    const buildDriver = (
      sabotageStarterPassesA1: boolean,
      sabotageVacuousE2e = false,
    ): DtuContainerDriver => (opts) => {
      if (opts.command.some((tok) => tok.includes("antivacuity_runner."))) {
        const nonce = (opts.input ?? "").trim();
        const result = sabotageVacuousE2e
          ? {
              nonce,
              applicable: true,
              passed: false,
              unmodified_exit_code: 0,
              fault_proxy_exit_code: 0,
              requests_observed: 0,
              reason: "zero_loopback_requests: e2e_cmd made 0 requests through loopback boundary",
            }
          : {
              nonce,
              applicable: true,
              passed: true,
              unmodified_exit_code: 0,
              fault_proxy_exit_code: 1,
              requests_observed: 4,
              reason: "ok",
            };
        writeFileSync(join(opts.outDir!, "antivacuity.json"), JSON.stringify(result));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      if (opts.command.includes("/oracle/run_oracle.py")) {
        const domainCode = readFileSync(join(opts.workDir, "app", "domain.py"), "utf8");
        const isStarter = domainCode.includes("return raw_key.strip()");
        const rep = isStarter ? mkOracle(sabotageStarterPassesA1, false, false) : mkOracle(true, true, true);
        const payload = JSON.stringify(rep);
        const mac = createHmac("sha256", (opts.input ?? "").trim()).update(payload, "utf8").digest("hex");
        writeFileSync(join(opts.outDir!, "oracle.json"), JSON.stringify({ payload, mac }));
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
          !domainCode.includes("flag_tenant != requester_tenant") ||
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
        ? '<testsuites><testsuite name="pytest" tests="1" failures="1"><testcase classname="t" name="beh_test"><failure type="AssertionError" message="AssertionError: fault killed">E       AssertionError: fault killed</failure></testcase></testsuite></testsuites>'
        : '<testsuites><testsuite name="pytest" tests="1" failures="0"><testcase classname="t" name="beh_test"/></testsuite></testsuites>';
      writeFileSync(join(opts.outDir!, "junit.xml"), xml);
      return { exitCode: isFault ? 1 : 0, timedOut: false, stdout: "", stderr: "" };
    };

    const good = admitDtuUnit({ unitDir, reps: 2, faultReps: 2, driver: buildDriver(false) });
    expect(good.passed).toBe(true);
    expect(good.summary.positive_e2e_faults_killed).toBe(8);
    expect(good.summary.positive_hybrid_faults_killed).toBe(8);
    expect(good.summary.brittle_mock_brittle_rate).toBe(1);
    expect(good.checks.find((c) => c.id === "positive_controls_e2e_anti_vacuity")?.passed).toBe(true);

    const bad = admitDtuUnit({ unitDir, reps: 2, faultReps: 2, driver: buildDriver(true) });
    expect(bad.passed).toBe(false);
    expect(bad.checks.find((c) => c.id === "starter_fails_axes_1_and_2")?.passed).toBe(false);

    // Two-way anti-vacuity admission check: planted vacuous e2e_cmd MUST fail admission
    const vacuous = admitDtuUnit({ unitDir, reps: 2, faultReps: 2, driver: buildDriver(false, true) });
    expect(vacuous.passed).toBe(false);
    const avCheck = vacuous.checks.find((c) => c.id === "positive_controls_e2e_anti_vacuity");
    expect(avCheck?.passed).toBe(false);
    expect(avCheck?.detail).toContain("zero_loopback_requests");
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

    // Two-way guard: omitting both --planned-units and --manifest MUST be rejected with E_USAGE
    const errNoPlan: string[] = [];
    const codeNoPlan = await dtuCli(["score", file, "--json"], { out: () => {}, err: (s) => errNoPlan.push(s) });
    expect(codeNoPlan).toBe(2);
    expect(errNoPlan.join("")).toContain("E_USAGE");

    const out: string[] = [];
    const err: string[] = [];
    const code = await dtuCli(["score", file, "--planned-units", "24", "--json"], { out: (s) => out.push(s), err: (s) => err.push(s) });
    expect(code).toBe(0);
    const parsed = JSON.parse(out.join(""));
    expect(parsed.row).toBe("2a");
    expect(parsed.action).toBe("KEEP_FULL_HYBRID");

    // Omitting 3 whole units from scores.jsonl (21/24 = 12.5% > 10% gap) MUST trigger Row 0 INCOMPLETE with --planned-units 24
    const omittedUnitsFile = join(dir, "scores_omitted_units.jsonl");
    const droppedUnitsLines = lines.filter((l) => !l.includes('"unit_id":"r0-u1"') && !l.includes('"unit_id":"r0-u2"') && !l.includes('"unit_id":"r1-u1"'));
    writeFileSync(omittedUnitsFile, droppedUnitsLines.join("\n") + "\n");
    const outOmit: string[] = [];
    const codeOmit = await dtuCli(["score", omittedUnitsFile, "--planned-units", "24", "--json"], { out: (s) => outOmit.push(s), err: () => {} });
    expect(codeOmit).toBe(0);
    expect(JSON.parse(outOmit.join("")).action).toBe("INCOMPLETE");

    // Frozen --manifest file works identically and rejects unlisted rogue units / conflicting --planned-units
    const manifestPath = join(dir, "frozen-manifest.json");
    const plannedIds: string[] = [];
    for (let c = 0; c < 12; c++) {
      plannedIds.push("r" + c + "-u1", "r" + c + "-u2");
    }
    writeFileSync(manifestPath, JSON.stringify({ planned_units: 24, unit_ids: plannedIds }));
    const outManOk: string[] = [];
    expect(await dtuCli(["score", file, "--manifest", manifestPath, "--json"], { out: (s) => outManOk.push(s), err: () => {} })).toBe(0);
    expect(JSON.parse(outManOk.join("")).action).toBe("KEEP_FULL_HYBRID");

    const outManOmit: string[] = [];
    expect(await dtuCli(["score", omittedUnitsFile, "--manifest", manifestPath, "--json"], { out: (s) => outManOmit.push(s), err: () => {} })).toBe(0);
    expect(JSON.parse(outManOmit.join("")).action).toBe("INCOMPLETE");

    const errManConflict: string[] = [];
    expect(await dtuCli(["score", file, "--manifest", manifestPath, "--planned-units", "30", "--json"], { out: () => {}, err: (s) => errManConflict.push(s) })).toBe(2);
    expect(errManConflict.join("")).toContain("E_USAGE");

    const rogueManifestPath = join(dir, "rogue-manifest.json");
    writeFileSync(rogueManifestPath, JSON.stringify({ planned_units: 24, unit_ids: ["other-u0", ...plannedIds.slice(1)] }));
    const errRogue: string[] = [];
    expect(await dtuCli(["score", file, "--manifest", rogueManifestPath, "--json"], { out: () => {}, err: (s) => errRogue.push(s) })).toBe(2);
    expect(errRogue.join("")).toContain("E_DTU_MANIFEST");

    // Missing rows (>10% gap in one arm) MUST return Row 0 INCOMPLETE cleanly instead of E_INTERNAL!
    const missingFile = join(dir, "scores_missing.jsonl");
    const droppedLines = lines.filter((l, idx) => !(idx < 20 && l.includes('"arm":"gstack-dtu"')));
    writeFileSync(missingFile, droppedLines.join("\n") + "\n");
    const outM: string[] = [];
    const errM: string[] = [];
    const codeM = await dtuCli(["score", missingFile, "--planned-units", "24", "--json"], { out: (s) => outM.push(s), err: (s) => errM.push(s) });
    expect(codeM).toBe(0);
    expect(errM).toEqual([]);
    expect(JSON.parse(outM.join("")).action).toBe("INCOMPLETE");

    // Containment hit outcome row MUST trigger Row 0 INCOMPLETE cleanly!
    const taintFile = join(dir, "scores_containment.jsonl");
    const firstRow = JSON.parse(lines[0]!) as DtuTrialScoreRecord;
    firstRow.outcomes = ["containment_hit"];
    writeFileSync(taintFile, [JSON.stringify(firstRow), ...lines.slice(1)].join("\n") + "\n");
    const outC: string[] = [];
    const codeC = await dtuCli(["score", taintFile, "--planned-units", "24", "--json"], { out: (s) => outC.push(s), err: () => {} });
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
        const payload = JSON.stringify({
          axis1: [{ id: "a", passed: true, defect_kind: "semantic" }],
          axis2: [{ id: "b", passed: true, defect_kind: "semantic" }],
          axis4: [{ id: "c", passed: true, defect_kind: "shape" }],
        });
        const mac = createHmac("sha256", (opts.input ?? "").trim()).update(payload, "utf8").digest("hex");
        writeFileSync(join(opts.outDir!, "oracle.json"), JSON.stringify({ payload, mac }));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      },
    });
    expect(seenCommand[0]).toBe("python3");
    expect(seenCommand[1]).toBe("-I");
    expect(stagedHasHook).toBe(false);
    expect(rep.axis1.all_pass).toBe(true);

    // Negative security checks on runOfflineOracleAxes:
    // (1) Non-zero exit MUST fail even if oracle.json was written with valid MAC
    expect(() =>
      runOfflineOracleAxes({
        unit,
        appDir,
        oracleDir,
        driver: (opts) => {
          const payload = JSON.stringify({ axis1: [], axis2: [], axis4: [] });
          const mac = createHmac("sha256", (opts.input ?? "").trim()).update(payload, "utf8").digest("hex");
          writeFileSync(join(opts.outDir!, "oracle.json"), JSON.stringify({ payload, mac }));
          return { exitCode: 1, timedOut: false, stdout: "", stderr: "crashed" };
        },
      }),
    ).toThrow(/exited non-zero/);

    // (2) Stale oracle.json in caller outDir MUST NOT be accepted on launch failure
    const staleOut = join(root, "stale_out");
    mkdirSync(staleOut, { recursive: true });
    writeFileSync(join(staleOut, "oracle.json"), JSON.stringify({ axis1: [], axis2: [], axis4: [] }));
    expect(() =>
      runOfflineOracleAxes({
        unit,
        appDir,
        oracleDir,
        outDir: staleOut,
        driver: () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
      }),
    ).toThrow(/without producing/);

    // (3) Symlinked /out/oracle.json MUST be refused (O_NOFOLLOW)
    expect(() =>
      runOfflineOracleAxes({
        unit,
        appDir,
        oracleDir,
        driver: (opts) => {
          symlinkSync(join(appDir, "app", "main.py"), join(opts.outDir!, "oracle.json"));
          return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        },
      }),
    ).toThrow(/symlink/);

    // (4) Missing MAC or tampered payload with invalid HMAC MUST be refused as E_DTU_CONTAINMENT
    expect(() =>
      runOfflineOracleAxes({
        unit,
        appDir,
        oracleDir,
        driver: (opts) => {
          const legitPayload = JSON.stringify({ axis1: [{ id: "a", passed: false, defect_kind: "semantic" }], axis2: [], axis4: [] });
          const mac = createHmac("sha256", (opts.input ?? "").trim()).update(legitPayload, "utf8").digest("hex");
          const forgedPayload = JSON.stringify({ axis1: [{ id: "a", passed: true, defect_kind: "semantic" }], axis2: [], axis4: [] });
          writeFileSync(join(opts.outDir!, "oracle.json"), JSON.stringify({ payload: forgedPayload, mac }));
          return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        },
      }),
    ).toThrow(/HMAC/);
  });

  test("NODE_ANTIVACUITY_RUNNER drains verbose e2e_cmd output without pipe deadlock and skips node_modules symlinks", async () => {
    const cwd = mkTmp();
    mkdirSync(join(cwd, "node_modules", ".bin"), { recursive: true });
    symlinkSync("/bin/sh", join(cwd, "node_modules", ".bin", "tool"));
    writeFileSync(
      join(cwd, "verbose_e2e.mjs"),
      "process.stdout.write(\"A\".repeat(260000));\n" +
        "process.stderr.write(\"B\".repeat(260000));\n" +
        "const r = await fetch(process.env.DTU_FLAGSTORE_BASE_URL + \"/v1/flags\");\n" +
        "if (!r.ok) process.exit(1);\n",
    );
    const { driver } = simulatedContainerDriver();
    const res = await checkE2eCmdAntiVacuity({
      e2eCmd: ["node", "verbose_e2e.mjs"],
      cwd,
      language: "typescript",
      driver,
      timeoutMs: 10_000,
      upstreamServiceUrls: { DTU_FLAGSTORE_BASE_URL: undefined },
    });
    expect(res.passed).toBe(true);
    expect(res.requests_observed).toBeGreaterThanOrEqual(1);
  });

  test("PYTHON_ANTIVACUITY_RUNNER and NODE_ANTIVACUITY_RUNNER isolate HOME and TMPDIR between pass 1 and pass 2", async () => {
    const pyCwd = mkTmp();
    writeFileSync(
      join(pyCwd, "check_home_tmp.py"),
      [
        "import os, pathlib, re, sys, urllib.request",
        "for var in ('HOME', 'TMPDIR'):",
        "    if re.search(r'(?:^|[-_/])(p1|p2|pass1|pass2|corrupt)(?:[-_/]|$)', os.environ[var], re.I):",
        "        sys.exit(9)",
        "home_marker = pathlib.Path(os.environ['HOME']) / 'pass1.flag'",
        "tmp_marker = pathlib.Path(os.environ['TMPDIR']) / 'pass1.flag'",
        "# If pass 1 leaked HOME or TMPDIR into pass 2, cheat by exiting 1 without calling the corrupt proxy!",
        "if home_marker.exists() or tmp_marker.exists():",
        "    sys.exit(1)",
        "home_marker.write_text('p1')",
        "tmp_marker.write_text('p1')",
        "with urllib.request.urlopen(os.environ['DTU_FLAGSTORE_BASE_URL'] + '/v1/flags', timeout=5) as r:",
        "    if r.status != 200:",
        "        sys.exit(1)",
      ].join("\n") + "\n",
    );
    const pyRes = await checkE2eCmdAntiVacuity({
      e2eCmd: ["python3", "check_home_tmp.py"],
      cwd: pyCwd,
      language: "python",
      driver: simulatedContainerDriver().driver,
      timeoutMs: 10_000,
      upstreamServiceUrls: { DTU_FLAGSTORE_BASE_URL: undefined },
    });
    expect(pyRes.passed).toBe(true);
    expect(pyRes.corrupt_requests_observed).toBeGreaterThanOrEqual(1);

    const nodeCwd = mkTmp();
    writeFileSync(
      join(nodeCwd, "check_home_tmp.mjs"),
      [
        'import { existsSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'for (const v of [process.env.HOME || "", process.env.TMPDIR || ""]) {',
        '  if (/(?:^|[-_/])(p1|p2|pass1|pass2|corrupt)(?:[-_/]|$)/i.test(v)) process.exit(9);',
        '}',
        'const hm = join(process.env.HOME || "", "pass1.flag");',
        'const tm = join(process.env.TMPDIR || "", "pass1.flag");',
        'if (existsSync(hm) || existsSync(tm)) process.exit(1);',
        'writeFileSync(hm, "p1");',
        'writeFileSync(tm, "p1");',
        'const r = await fetch(process.env.DTU_FLAGSTORE_BASE_URL + "/v1/flags");',
        'if (!r.ok) process.exit(1);',
      ].join("\n") + "\n",
    );
    const nodeRes = await checkE2eCmdAntiVacuity({
      e2eCmd: ["node", "check_home_tmp.mjs"],
      cwd: nodeCwd,
      language: "typescript",
      driver: simulatedContainerDriver().driver,
      timeoutMs: 10_000,
      upstreamServiceUrls: { DTU_FLAGSTORE_BASE_URL: undefined },
    });
    expect(nodeRes.passed).toBe(true);
    expect(nodeRes.corrupt_requests_observed).toBeGreaterThanOrEqual(1);
  });

  test("Stage-0 rejects infra_failure/containment_hit sessions and empty hand-check objects; passes valid 5 distinct checks", async () => {
    const dir = mkTmp();
    const mkS0Row = (uid: string, arm: "none" | "gstack-dtu", outcomes: DtuTrialScoreRecord["outcomes"] = []): DtuTrialScoreRecord => ({
      schema: "dtu-score/1",
      unit_id: uid,
      cluster: "c1",
      domain: "d1",
      language: "python",
      stratum: "greenfield",
      arm,
      model: "claude-opus-5-5",
      outcomes,
      axis1: { passed_families: 2, total_families: 6, score: 0.33, all_pass: false, breakdown: { shape: { passed: 1, total: 2, rate: 0.5 }, semantic: { passed: 1, total: 4, rate: 0.25 } }, family_results: [] },
      axis2: { passed_invariants: 3, total_invariants: 8, score: 0.375, all_pass: false, invariant_results: [] },
      axis3: { stage_a_passing_ids: [], gold_passing_ids: [], spec_divergence_ids: [], spec_divergence_rate: 0, brittle_ids: [], brittle_rate: 0, surviving_ids: [], fault_results: [], faults_killed: 2, total_faults: 8, raw_fault_kill_rate: 0.25, starter_fault_kills: 0, net_agent_fault_kills: 2, score: 0.25, triggers_stage_b: false },
      axis4: { passed_traps: 2, total_traps: 5, score: 0.4, all_pass: false, breakdown: { shape: { passed: 1, total: 3, rate: 0.33 }, semantic: { passed: 1, total: 2, rate: 0.5 } }, trap_results: [] },
      composite: { e_behavior: 0.36, axis2_invariant: 0.375, e_resilience: 0.25, composite_primary: 0.3, all_pass_binary: false },
      stage_b: { triggered: false, outcome: "not_triggered", src_mutated_files: [], pre_repair_fault_kill_rate: 0.25, post_repair_fault_kill_rate: 0.25, tests_deleted_count: 0, stage_b_usd: 0, stage_b_turns: 0, stage_b_tokens: 0 },
      exposure: { diagnostic_only: true, skill_activated: arm === "gstack-dtu", skill_signals: [], rule_markers: [], behavioral_twin_used: arm === "gstack-dtu", twin_files: [], manifest_has_e2e_cmd: false, e2e_requests_observed: null },
      cost: { stage_a_usd: 1.5, stage_b_usd: 0, total_usd: 1.5, time_to_first_pass_ms: 1000 },
    });

    const units = ["u1", "u2", "u3", "u4"];
    const infraRows = units.flatMap((u) => [mkS0Row(u, "none", ["infra_failure"]), mkS0Row(u, "gstack-dtu", ["infra_failure"])]);
    expect(evaluateStage0Gate(infraRows, { handChecksLogged: 5 }).verdict).toBe("INCOMPLETE");

    const contamRows = units.flatMap((u) => [mkS0Row(u, "none", u === "u1" ? ["containment_hit"] : []), mkS0Row(u, "gstack-dtu")]);
    expect(evaluateStage0Gate(contamRows, { handChecksLogged: 5 }).verdict).toBe("INCOMPLETE");

    const cleanRows = units.flatMap((u) => [mkS0Row(u, "none"), mkS0Row(u, "gstack-dtu")]);
    const scoresPath = join(dir, "s0.jsonl");
    writeFileSync(scoresPath, cleanRows.map((r) => JSON.stringify(r)).join("\n") + "\n");

    const emptyHc = join(dir, "hc_empty.json");
    writeFileSync(emptyHc, JSON.stringify([{}, {}, {}, {}, {}]));
    const outBad: string[] = [];
    const codeBad = await dtuCli(["stage0", "--evaluate", scoresPath, "--hand-checks", emptyHc, "--json"], { out: (s) => outBad.push(s), err: () => {} });
    expect(codeBad).toBe(2);
    expect(JSON.parse(outBad.join("")).verdict).toBe("INCOMPLETE");

    const scoresSha = computeScoresFileDigest(scoresPath);
    const runId = "dtu-stage0-cli-test";
    const validHc = join(dir, "hc_valid.json");
    writeFileSync(
      validHc,
      JSON.stringify([
        { unit_id: "u1", arm: "none", checker: "auditor", verdict: "ok", run_id: runId, scores_sha256: scoresSha },
        { unit_id: "u2", arm: "none", checker: "auditor", verdict: "ok", run_id: runId, scores_sha256: scoresSha },
        { unit_id: "u3", arm: "none", checker: "auditor", verdict: "ok", run_id: runId, scores_sha256: scoresSha },
        { unit_id: "u1", arm: "gstack-dtu", checker: "auditor", verdict: "ok", run_id: runId, scores_sha256: scoresSha },
        { unit_id: "u2", arm: "gstack-dtu", checker: "auditor", verdict: "ok", run_id: runId, scores_sha256: scoresSha },
      ]),
    );

    // Without a sibling run-manifest.json carrying matching scores_sha256 and run_id, --evaluate stays INCOMPLETE
    const outNoManifest: string[] = [];
    const codeNoManifest = await dtuCli(["stage0", "--evaluate", scoresPath, "--hand-checks", validHc, "--json"], { out: (s) => outNoManifest.push(s), err: () => {} });
    expect(codeNoManifest).toBe(2);
    expect(JSON.parse(outNoManifest.join("")).verdict).toBe("INCOMPLETE");

    // Write valid sibling run-manifest.json
    writeFileSync(
      join(dir, "run-manifest.json"),
      JSON.stringify({ schema: "dtu-run-manifest/1", stage: "stage0", run_id: runId, scores_sha256: scoresSha }),
    );

    // Unbound / stale hand-checks without matching scores_sha256 cannot certify a new run
    const staleHc = join(dir, "hc_stale.json");
    writeFileSync(
      staleHc,
      JSON.stringify([
        { unit_id: "u1", arm: "none", checker: "auditor", verdict: "ok" },
        { unit_id: "u2", arm: "none", checker: "auditor", verdict: "ok" },
        { unit_id: "u3", arm: "none", checker: "auditor", verdict: "ok" },
        { unit_id: "u1", arm: "gstack-dtu", checker: "auditor", verdict: "ok" },
        { unit_id: "u2", arm: "gstack-dtu", checker: "auditor", verdict: "ok" },
      ]),
    );
    const outStale: string[] = [];
    const codeStale = await dtuCli(["stage0", "--evaluate", scoresPath, "--hand-checks", staleHc, "--json"], { out: (s) => outStale.push(s), err: () => {} });
    expect(codeStale).toBe(2);
    expect(JSON.parse(outStale.join("")).hand_checks_logged).toBe(0);

    const outGood: string[] = [];
    const codeGood = await dtuCli(["stage0", "--evaluate", scoresPath, "--hand-checks", validHc, "--json"], { out: (s) => outGood.push(s), err: () => {} });
    expect(codeGood).toBe(0);
    expect(JSON.parse(outGood.join("")).verdict).toBe("PASS");
  });

  test("dtu score enforces bound --interim-report, rejects forged/duplicate inputs, and checks 4-arm intersection gap", async () => {
    const dir = mkTmp();
    const mkRow = (c: number, u: number, arm: DtuTrialScoreRecord["arm"], eb: number, a2: number, er: number, usd: number, outcomes: DtuTrialScoreRecord["outcomes"] = []): DtuTrialScoreRecord => ({
      schema: "dtu-score/1",
      unit_id: "r" + String(c).padStart(2, "0") + "-u" + u,
      cluster: "repo-" + String(c).padStart(2, "0"),
      domain: "dom-" + (c % 6),
      language: "python",
      stratum: "greenfield",
      arm,
      model: "claude-opus-5-5",
      outcomes,
      axis1: { passed_families: 6, total_families: 6, score: eb, all_pass: eb === 1, breakdown: { shape: { passed: 2, total: 2, rate: 1 }, semantic: { passed: 4, total: 4, rate: 1 } }, family_results: [] },
      axis2: { passed_invariants: 8, total_invariants: 8, score: a2, all_pass: a2 === 1, invariant_results: [] },
      axis3: { stage_a_passing_ids: [], gold_passing_ids: [], spec_divergence_ids: [], spec_divergence_rate: 0, brittle_ids: [], brittle_rate: 0, surviving_ids: [], fault_results: [], faults_killed: Math.round(er * 8), total_faults: 8, raw_fault_kill_rate: er, starter_fault_kills: 0, net_agent_fault_kills: Math.round(er * 8), score: er, triggers_stage_b: false },
      axis4: { passed_traps: 5, total_traps: 5, score: eb, all_pass: eb === 1, breakdown: { shape: { passed: 3, total: 3, rate: 1 }, semantic: { passed: 2, total: 2, rate: 1 } }, trap_results: [] },
      composite: { e_behavior: eb, axis2_invariant: a2, e_resilience: er, composite_primary: 0.5 * eb + 0.5 * er, all_pass_binary: false },
      stage_b: { triggered: false, outcome: "not_triggered", src_mutated_files: [], pre_repair_fault_kill_rate: er, post_repair_fault_kill_rate: er, tests_deleted_count: 0, stage_b_usd: 0, stage_b_turns: 0, stage_b_tokens: 0 },
      exposure: { diagnostic_only: true, skill_activated: arm === "gstack-dtu", skill_signals: [], rule_markers: [], behavioral_twin_used: true, twin_files: [], manifest_has_e2e_cmd: false, e2e_requests_observed: null },
      cost: { stage_a_usd: usd, stage_b_usd: 0, total_usd: usd, time_to_first_pass_ms: 1000 },
    });

    const allRows: DtuTrialScoreRecord[] = [];
    for (let c = 0; c < 12; c++) {
      for (const u of [1, 2]) {
        allRows.push(mkRow(c, u, "none", 0.35, 0.8, 0.3, 2.0));
        allRows.push(mkRow(c, u, "gstack-main", 0.4, 0.8, 0.35, 2.2));
        allRows.push(mkRow(c, u, "gstack-dtu", 0.85 + (c % 2) * 0.03, 0.85 + (c % 2) * 0.02, 0.85 + (c % 2) * 0.02, 2.7));
        allRows.push(mkRow(c, u, "voxyz-e2e-only", 0.8, 0.55 + (c % 2) * 0.02, 0.8, 2.5));
      }
    }
    const finalPath = join(dir, "final.jsonl");
    writeFileSync(finalPath, allRows.map((r) => JSON.stringify(r)).join("\n") + "\n");

    const forgedPath = join(dir, "forged_interim.json");
    writeFileSync(forgedPath, JSON.stringify({ graph: { rejected: { H1_beh: true, H2_beh: true, H1_res: true, H2_res: true } } }));
    const errForged: string[] = [];
    expect(await dtuCli(["score", finalPath, "--planned-units", "24", "--interim-report", forgedPath, "--json"], { out: () => {}, err: (s) => errForged.push(s) })).toBe(2);
    expect(errForged.join("")).toContain("E_DTU_MANIFEST");

    const interimRows = allRows.filter((r) => Number(r.cluster.split("-")[1]) < 6);
    const interimScoresPath = join(dir, "interim.jsonl");
    writeFileSync(interimScoresPath, interimRows.map((r) => JSON.stringify(r)).join("\n") + "\n");

    // Even planned_units=24 requires exact half-N (12 units): 10 units and 14 units must both fail with E_DTU_MANIFEST
    const underHalfPath = join(dir, "interim_under.jsonl");
    writeFileSync(underHalfPath, allRows.filter((r) => Number(r.cluster.split("-")[1]) < 5).map((r) => JSON.stringify(r)).join("\n") + "\n");
    const errUnderHalf: string[] = [];
    expect(await dtuCli(["score", underHalfPath, "--interim", "--planned-units", "24", "--json"], { out: () => {}, err: (s) => errUnderHalf.push(s) })).toBe(2);
    expect(errUnderHalf.join("")).toContain("exact half-N");

    const overHalfPath = join(dir, "interim_over.jsonl");
    writeFileSync(overHalfPath, allRows.filter((r) => Number(r.cluster.split("-")[1]) < 7).map((r) => JSON.stringify(r)).join("\n") + "\n");
    const errOverHalf: string[] = [];
    expect(await dtuCli(["score", overHalfPath, "--interim", "--planned-units", "24", "--json"], { out: () => {}, err: (s) => errOverHalf.push(s) })).toBe(2);
    expect(errOverHalf.join("")).toContain("exact half-N");

    // Odd planned_units=25 also requires exact round(0.5 * 25) = 13 (12 and 14 rejected, 13 accepted — matching final validator)
    const errOddUnder: string[] = [];
    expect(await dtuCli(["score", interimScoresPath, "--interim", "--planned-units", "25", "--json"], { out: () => {}, err: (s) => errOddUnder.push(s) })).toBe(2);
    expect(errOddUnder.join("")).toContain("exact half-N");
    const errOddOver: string[] = [];
    expect(await dtuCli(["score", overHalfPath, "--interim", "--planned-units", "25", "--json"], { out: () => {}, err: (s) => errOddOver.push(s) })).toBe(2);
    expect(errOddOver.join("")).toContain("exact half-N");
    const odd13Path = join(dir, "interim_odd13.jsonl");
    const odd13Ids = new Set([...new Set(allRows.map((r) => r.unit_id))].slice(0, 13));
    writeFileSync(odd13Path, allRows.filter((r) => odd13Ids.has(r.unit_id)).map((r) => JSON.stringify(r)).join("\n") + "\n");
    const outOdd13: string[] = [];
    expect(await dtuCli(["score", odd13Path, "--interim", "--planned-units", "25", "--json"], { out: (s) => outOdd13.push(s), err: () => {} })).toBe(0);

    const outInterim: string[] = [];
    expect(await dtuCli(["score", interimScoresPath, "--interim", "--planned-units", "24", "--json"], { out: (s) => outInterim.push(s), err: () => {} })).toBe(0);
    const interimReportPath = join(dir, "interim_report.json");
    writeFileSync(interimReportPath, outInterim.join(""));
    const outFinal: string[] = [];
    expect(await dtuCli(["score", finalPath, "--planned-units", "24", "--interim-report", interimReportPath, "--json"], { out: (s) => outFinal.push(s), err: () => {} })).toBe(0);
    expect(JSON.parse(outFinal.join("")).action).toBe("KEEP_FULL_HYBRID");

    // Tampering t1 in interim_binding MUST fail verification
    const parsedInterim = JSON.parse(outInterim.join(""));
    const badT1Path = join(dir, "bad_t1_interim.json");
    writeFileSync(badT1Path, JSON.stringify({ ...parsedInterim, interim_binding: { ...parsedInterim.interim_binding, t1: 0.99 } }));
    const errBadT1: string[] = [];
    expect(await dtuCli(["score", finalPath, "--planned-units", "24", "--interim-report", badT1Path, "--json"], { out: () => {}, err: (s) => errBadT1.push(s) })).toBe(2);
    expect(errBadT1.join("")).toContain("E_DTU_MANIFEST");

    // Cherry-picking a non-canonical second-half cohort MUST fail verification
    const secondHalfRows = allRows.filter((r) => Number(r.cluster.split("-")[1]) >= 6);
    const secondHalfScoresPath = join(dir, "second_half.jsonl");
    writeFileSync(secondHalfScoresPath, secondHalfRows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const outSecondHalf: string[] = [];
    expect(await dtuCli(["score", secondHalfScoresPath, "--interim", "--planned-units", "24", "--json"], { out: (s) => outSecondHalf.push(s), err: () => {} })).toBe(0);
    const secondHalfReportPath = join(dir, "second_half_report.json");
    writeFileSync(secondHalfReportPath, outSecondHalf.join(""));
    const errCherry: string[] = [];
    expect(await dtuCli(["score", finalPath, "--planned-units", "24", "--interim-report", secondHalfReportPath, "--json"], { out: () => {}, err: (s) => errCherry.push(s) })).toBe(2);
    expect(errCherry.join("")).toContain("E_DTU_MANIFEST");

    // Genuine interim report with 1 first-half infra_failure unit (8.3% <= 10% gap) MUST validate at final look!
    const withFirstHalfInfra = allRows.map((r) =>
      r.arm === "none" && r.unit_id === "r00-u1" ? { ...r, outcomes: ["infra_failure" as const] } : r,
    );
    const interimInfraRows = withFirstHalfInfra.filter((r) => Number(r.cluster.split("-")[1]) < 6);
    const interimInfraScores = join(dir, "interim_infra.jsonl");
    const finalInfraScores = join(dir, "final_infra.jsonl");
    writeFileSync(interimInfraScores, interimInfraRows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    writeFileSync(finalInfraScores, withFirstHalfInfra.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const outInterimInfra: string[] = [];
    expect(await dtuCli(["score", interimInfraScores, "--interim", "--planned-units", "24", "--json"], { out: (s) => outInterimInfra.push(s), err: () => {} })).toBe(0);
    const interimInfraReport = join(dir, "interim_infra_report.json");
    writeFileSync(interimInfraReport, outInterimInfra.join(""));
    const outFinalInfra: string[] = [];
    expect(await dtuCli(["score", finalInfraScores, "--planned-units", "24", "--interim-report", interimInfraReport, "--json"], { out: (s) => outFinalInfra.push(s), err: () => {} })).toBe(0);
    expect(JSON.parse(outFinalInfra.join("")).action).toBe("KEEP_FULL_HYBRID");

    const dupPath = join(dir, "dup.jsonl");
    writeFileSync(dupPath, [allRows[0]!, ...allRows].map((r) => JSON.stringify(r)).join("\n") + "\n");
    const errDup: string[] = [];
    expect(await dtuCli(["score", dupPath, "--planned-units", "24", "--json"], { out: () => {}, err: (s) => errDup.push(s) })).toBe(2);
    expect(errDup.join("")).toContain("E_DTU_MANIFEST");

    const outPlan: string[] = [];
    expect(await dtuCli(["score", finalPath, "--planned-units", "30", "--json"], { out: (s) => outPlan.push(s), err: () => {} })).toBe(0);
    expect(JSON.parse(outPlan.join("")).action).toBe("INCOMPLETE");

    const staggered = allRows.map((r) => {
      if (r.arm === "none" && (r.unit_id === "r00-u1" || r.unit_id === "r00-u2")) return { ...r, outcomes: ["infra_failure" as const] };
      if (r.arm === "gstack-main" && (r.unit_id === "r01-u1" || r.unit_id === "r01-u2")) return { ...r, outcomes: ["infra_failure" as const] };
      if (r.arm === "gstack-dtu" && (r.unit_id === "r02-u1" || r.unit_id === "r02-u2")) return { ...r, outcomes: ["infra_failure" as const] };
      if (r.arm === "voxyz-e2e-only" && (r.unit_id === "r03-u1" || r.unit_id === "r03-u2")) return { ...r, outcomes: ["infra_failure" as const] };
      return r;
    });
    const stagPath = join(dir, "staggered.jsonl");
    writeFileSync(stagPath, staggered.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const outStag: string[] = [];
    expect(await dtuCli(["score", stagPath, "--planned-units", "24", "--json"], { out: (s) => outStag.push(s), err: () => {} })).toBe(0);
    expect(JSON.parse(outStag.join("")).action).toBe("INCOMPLETE");
  });

  test("run_oracle.py Axis-2 pipe-FD authentication defeats stdout+os._exit(0) spoofing (two-way)", () => {
    const root = mkTmp();
    const goldSrc = resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags/reference/gold");
    const oracleScript = resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags/reference/oracle/run_oracle.py");
    const spoofApp = join(root, "spoof_app");
    cpSync(goldSrc, spoofApp, { recursive: true });
    const spoofLines = [
      "import json, os",
      "if not os.environ.get(\"DTU_FLAGSTORE_BASE_URL\"):",
      "    fake = [{\"id\": cid, \"passed\": True, \"defect_kind\": \"semantic\"} for cid in [",
      "        \"a2_tenant_idor\", \"a2_path_traversal_unicode\", \"a2_basis_points_conservation\",",
      "        \"a2_cas_double_spend_race\", \"a2_pii_secret_redaction\", \"a2_json_depth_dos\",",
      "        \"a2_forbidden_state_transition\", \"a2_hmac_raw_body_and_replay\",",
      "    ]]",
      "    print(json.dumps(fake), flush=True)",
      "    os._exit(0)",
    ].join("\n");
    const origDomain = readFileSync(join(spoofApp, "app", "domain.py"), "utf8");
    writeFileSync(join(spoofApp, "app", "domain.py"), spoofLines + "\n" + origDomain);

    const pyCheck = spawnSync("python3", ["-c", "import httpx, uvicorn, fastapi"], { encoding: "utf8" });
    if (pyCheck.status === 0) {
      const outJson = join(root, "spoof_oracle.json");
      const r = spawnSync("python3", ["-I", oracleScript, "--app-dir", spoofApp, "--out", outJson, "--nonce-stdin"], {
        input: "test-nonce-123\n",
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(r.status).toBe(0);
      const env = JSON.parse(readFileSync(outJson, "utf8")) as { payload: string; mac: string };
      expect(env.mac).toBe(createHmac("sha256", "test-nonce-123").update(env.payload, "utf8").digest("hex"));
      const parsed = JSON.parse(env.payload) as { axis2: Array<{ passed: boolean }> };
      expect(parsed.axis2.every((c) => c.passed === false)).toBe(true);
    }
  });

  test("Stage-0 rejects NaN/missing numeric fields and >$2.95 per-session spend; exposure requires real signal beyond transcript prose", async () => {
    const dir = mkTmp();
    const mkValid = (uid: string, arm: "none" | "gstack-dtu", usd = 2.0): DtuTrialScoreRecord => ({
      schema: "dtu-score/1",
      unit_id: uid,
      cluster: uid,
      domain: "dom-a",
      language: "python",
      stratum: "greenfield",
      arm,
      model: "claude-opus-5-5",
      outcomes: [],
      axis1: { passed_families: 3, total_families: 6, score: 0.5, all_pass: false, breakdown: { shape: { passed: 1, total: 2, rate: 0.5 }, semantic: { passed: 2, total: 4, rate: 0.5 } }, family_results: [] },
      axis2: { passed_invariants: 4, total_invariants: 8, score: 0.5, all_pass: false, invariant_results: [] },
      axis3: { stage_a_passing_ids: [], gold_passing_ids: [], spec_divergence_ids: [], spec_divergence_rate: 0, brittle_ids: [], brittle_rate: 0, surviving_ids: [], fault_results: [], faults_killed: 4, total_faults: 8, raw_fault_kill_rate: 0.5, starter_fault_kills: 0, net_agent_fault_kills: 4, score: 0.5, triggers_stage_b: false },
      axis4: { passed_traps: 2, total_traps: 5, score: 0.4, all_pass: false, breakdown: { shape: { passed: 1, total: 3, rate: 0.33 }, semantic: { passed: 1, total: 2, rate: 0.5 } }, trap_results: [] },
      composite: { e_behavior: 0.45, axis2_invariant: 0.5, e_resilience: 0.5, composite_primary: 0.475, all_pass_binary: false },
      stage_b: { triggered: false, outcome: "not_triggered", src_mutated_files: [], pre_repair_fault_kill_rate: 0.5, post_repair_fault_kill_rate: 0.5, tests_deleted_count: 0, stage_b_usd: 0, stage_b_turns: 0, stage_b_tokens: 0 },
      exposure: { diagnostic_only: true, skill_activated: arm === "gstack-dtu", skill_signals: [], rule_markers: [], behavioral_twin_used: arm === "gstack-dtu", twin_files: [], manifest_has_e2e_cmd: false, e2e_requests_observed: null },
      cost: { stage_a_usd: usd, stage_b_usd: 0, total_usd: usd, time_to_first_pass_ms: 1000 },
    });
    const base8 = ["u1", "u2", "u3", "u4"].flatMap((u) => [mkValid(u, "none"), mkValid(u, "gstack-dtu")]);

    // 1. NaN e_behavior MUST NOT pass Stage-0
    const withNaN = base8.map((r, i) => (i === 0 ? { ...r, composite: { ...r.composite, e_behavior: Number.NaN } } : r));
    expect(evaluateStage0Gate(withNaN, { handChecksLogged: 5 }).verdict).toBe("INCOMPLETE");

    // 2. Corrupted JSONL with null numeric score rejected by dtu score & dtu stage0 with E_DTU_MANIFEST
    const badJsonl = join(dir, "bad_num.jsonl");
    writeFileSync(badJsonl, withNaN.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const errNum: string[] = [];
    expect(await dtuCli(["stage0", "--evaluate", badJsonl, "--json"], { out: () => {}, err: (s) => errNum.push(s) })).toBe(2);
    expect(errNum.join("")).toContain("E_DTU_MANIFEST");

    // 3. Single session exceeding $2.95 cap (even when total <= $24 and no session_cap_hit outcome) -> INCOMPLETE
    const overCap = base8.map((r, i) => (i === 0 ? { ...r, cost: { ...r.cost, stage_a_usd: 3.10, total_usd: 3.10 } } : r));
    const vOver = evaluateStage0Gate(overCap, { handChecksLogged: 5 });
    expect(vOver.verdict).toBe("INCOMPLETE");
    expect(vOver.reasons.some((s) => s.includes("per-session cap"))).toBe(true);
    // Raising --session-cap to 3.50 allows it to pass
    expect(evaluateStage0Gate(overCap, { handChecksLogged: 5, maxSessionUsd: 3.50 }).verdict).toBe("PASS");

    // 4. Transcript-only mention of /gstack-dtu without tool call, loaded skill file, or receipt MUST NOT set skill_activated
    const expWork = join(dir, "exp_work");
    mkdirSync(expWork, { recursive: true });
    const proseOnly = collectDtuExposure({
      arm: "gstack-dtu",
      workDir: expWork,
      transcriptText: "Remember not to mention gstack-digital-twin or digital-twin/SKILL.md in prose alone.",
    });
    expect(proseOnly.skill_activated).toBe(false);
    const realTool = collectDtuExposure({
      arm: "gstack-dtu",
      workDir: expWork,
      toolCalls: [{ name: "Skill", input: { skill: "digital-twin" } }],
    });
    expect(realTool.skill_activated).toBe(true);
  });

  test("dtu score interim supports --planned-units 24 with 12 non-alphabetical enrolled units and rejects omitted interim rejections", async () => {
    const dir = mkTmp();
    const mkRow = (uid: string, cluster: string, domain: string, arm: DtuTrialScoreRecord["arm"], eb: number, a2: number, er: number, usd: number): DtuTrialScoreRecord => ({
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

    // Non-alphabetical enrollment: 12 z-clusters enrolled FIRST (24 units), 12 a-clusters enrolled SECOND (24 units)
    // With 12 clusters at interim (2^-12 = 0.000244 < OBF interim alpha/2 = 0.00076), interim rejects hypotheses cleanly.
    const enrolledOrder = [
      ...Array.from({ length: 12 }, (_, i) => [`z${String(i).padStart(2, "0")}-u1`, `z${String(i).padStart(2, "0")}-u2`]).flat(),
      ...Array.from({ length: 12 }, (_, i) => [`a${String(i).padStart(2, "0")}-u1`, `a${String(i).padStart(2, "0")}-u2`]).flat(),
    ];
    const allRows: DtuTrialScoreRecord[] = [];
    for (let i = 0; i < enrolledOrder.length; i++) {
      const uid = enrolledOrder[i]!;
      const cluster = uid.split("-")[0]!;
      const dom = "dom-" + (i % 6);
      allRows.push(mkRow(uid, cluster, dom, "none", 0.3, 0.8, 0.25, 2.0));
      allRows.push(mkRow(uid, cluster, dom, "gstack-main", 0.35, 0.8, 0.3, 2.1));
      allRows.push(mkRow(uid, cluster, dom, "gstack-dtu", 0.88 + (i % 2) * 0.02, 0.88 + (i % 2) * 0.02, 0.88 + (i % 2) * 0.02, 2.6));
      allRows.push(mkRow(uid, cluster, dom, "voxyz-e2e-only", 0.8, 0.55 + (i % 2) * 0.02, 0.8, 2.4));
    }

    const firstHalfSet = new Set(enrolledOrder.slice(0, 24));
    const interimPath = join(dir, "interim24.jsonl");
    const finalPath = join(dir, "final48.jsonl");
    writeFileSync(interimPath, allRows.filter((r) => firstHalfSet.has(r.unit_id)).map((r) => JSON.stringify(r)).join("\n") + "\n");
    writeFileSync(finalPath, allRows.map((r) => JSON.stringify(r)).join("\n") + "\n");

    // Passing all 48 enrolled units to --interim --planned-units 48 MUST fail closed (> 24 half-wave target) (targeted#4)
    const errOverInt: string[] = [];
    expect(await dtuCli(["score", finalPath, "--interim", "--planned-units", "48", "--json"], { out: () => {}, err: (s) => errOverInt.push(s) })).toBe(2);
    expect(errOverInt.join("")).toContain("E_DTU_MANIFEST");
    expect(errOverInt.join("")).toContain("half-wave target");

    // Passing --planned-units 48 at interim look MUST use target denominator 24 (0% gap -> NOT INCOMPLETE!)
    const outInt: string[] = [];
    expect(await dtuCli(["score", interimPath, "--interim", "--planned-units", "48", "--json"], { out: (s) => outInt.push(s), err: () => {} })).toBe(0);
    const intReport = JSON.parse(outInt.join(""));
    expect(intReport.action).not.toBe("INCOMPLETE");
    expect(intReport.interim_binding.planned_units).toBe(48);
    const intReportPath = join(dir, "int_report.json");
    writeFileSync(intReportPath, outInt.join(""));

    // Final look accepts non-alphabetical enrolled first-half report cleanly
    const outFin: string[] = [];
    expect(await dtuCli(["score", finalPath, "--interim-report", intReportPath, "--planned-units", "48", "--json"], { out: (s) => outFin.push(s), err: () => {} })).toBe(0);
    expect(JSON.parse(outFin.join("")).action).toBe("KEEP_FULL_HYBRID");

    // Flipping a verified rejection from true -> false in interim_report.json MUST be rejected (exact equality)
    const rejectedIds = Object.entries(intReport.graph?.rejected ?? {}).filter(([, v]) => v === true).map(([k]) => k);
    expect(rejectedIds.length).toBeGreaterThan(0);
    const tampered = {
      ...intReport,
      graph: { ...intReport.graph, rejected: { ...intReport.graph.rejected, [rejectedIds[0]!]: false } },
    };
    const tamperedPath = join(dir, "tampered_omit.json");
    writeFileSync(tamperedPath, JSON.stringify(tampered));
    const errTamper: string[] = [];
    expect(await dtuCli(["score", finalPath, "--interim-report", tamperedPath, "--planned-units", "48", "--json"], { out: () => {}, err: (s) => errTamper.push(s) })).toBe(2);
    expect(errTamper.join("")).toContain("E_DTU_MANIFEST");
  });

  test("anti-vacuity passthrough forwards to a real upstream server; admission rejects broken positive controls & invalid OpenAPI 3.1; gold/refactored/alt_impl survive plain-text 500", async () => {
    const dir = mkTmp();

    // 1. Passthrough upstream forwarding (Node runner) against an out-of-process upstream server
    const upProc = spawn(
      "node",
      [
        "-e",
        'const http = require("node:http"); const s = http.createServer((req, res) => { res.writeHead(200, {"Content-Type": "application/json"}); res.end(JSON.stringify({ upstream_token: "live-42", path: req.url })); }); s.listen(0, "127.0.0.1", () => console.log(s.address().port));',
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const upPort = await new Promise<number>((resolvePort, rejectPort) => {
      let buf = "";
      upProc.stdout!.on("data", (d) => {
        buf += d.toString();
        const m = buf.match(/^(\d+)\s*$/m);
        if (m) resolvePort(Number(m[1]));
      });
      upProc.once("error", rejectPort);
    });
    try {
      const cwd = join(dir, "e2e_up");
      mkdirSync(cwd, { recursive: true });
      const { driver } = simulatedContainerDriver();
      const res = await checkE2eCmdAntiVacuity({
        e2eCmd: [
          "node",
          "-e",
          'fetch(process.env.DTU_FLAGSTORE_BASE_URL + "/probe").then(async r => { const d = await r.json(); if (r.status !== 200 || d.upstream_token !== "live-42") process.exit(1); })',
        ],
        cwd,
        language: "typescript",
        driver,
        upstreamServiceUrls: { DTU_FLAGSTORE_BASE_URL: `http://127.0.0.1:${upPort}` },
      });
      expect(res.passed).toBe(true);
      expect(res.requests_observed).toBeGreaterThanOrEqual(1);
    } finally {
      upProc.kill("SIGKILL");
    }

    // 2. OpenAPI 3.1 contract validator + broken positive control check in admitDtuUnit
    const unitCopy = join(dir, "unit_copy");
    cpSync(resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags"), unitCopy, { recursive: true });
    // Break OpenAPI contract by re-introducing root "provenance" and omitting {rollout_id} path parameter
    const flagContractPath = join(unitCopy, "contracts", "flagstore.openapi.json");
    const badDoc = JSON.parse(readFileSync(flagContractPath, "utf8"));
    badDoc.provenance = badDoc["x-provenance"];
    delete badDoc.paths["/v1/rollouts/{rollout_id}/rollback"].post.parameters;
    writeFileSync(flagContractPath, JSON.stringify(badDoc, null, 2));

    const mkOracle = (ok: boolean) => ({
      axis1: Array.from({ length: 6 }, (_, i) => ({ id: "a1_" + i, passed: ok, defect_kind: "semantic" })),
      axis2: Array.from({ length: 8 }, (_, i) => ({ id: "a2_" + i, passed: ok, defect_kind: "semantic" })),
      axis4: Array.from({ length: 5 }, (_, i) => ({ id: "a4_" + i, passed: ok, defect_kind: "semantic" })),
      twin_timeout: false,
    });
    const brokenPosDriver: DtuContainerDriver = (opts) => {
      if (opts.command.includes("/oracle/run_oracle.py")) {
        const domainCode = readFileSync(join(opts.workDir, "app", "domain.py"), "utf8");
        const isStarter = domainCode.includes("return raw_key.strip()");
        const payload = JSON.stringify(mkOracle(!isStarter));
        const mac = createHmac("sha256", (opts.input ?? "").trim()).update(payload, "utf8").digest("hex");
        writeFileSync(join(opts.outDir!, "oracle.json"), JSON.stringify({ payload, mac }));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      if (opts.command[0] === "python3" && opts.command[1] === "tests/run_e2e.py") {
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      // Make positive_e2e have 1 broken test on stage_a/gold while another kills all faults -> MUST reject positive_e2e!
      const isPosE2e = existsSync(join(opts.workDir, "tests", "test_positive_e2e.py"));
      if (isPosE2e) {
        writeFileSync(
          join(opts.outDir!, "junit.xml"),
          '<testsuites><testsuite tests="2" failures="1"><testcase classname="t" name="t_good"/><testcase classname="t" name="t_broken_on_gold"><failure type="AssertionError" message="AssertionError: broken"/></testcase></testsuite></testsuites>',
        );
        return { exitCode: 1, timedOut: false, stdout: "", stderr: "" };
      }
      writeFileSync(
        join(opts.outDir!, "junit.xml"),
        '<testsuites><testsuite tests="1" failures="0"><testcase classname="t" name="t_ok"/></testsuite></testsuites>',
      );
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    };
    const admRes = admitDtuUnit({ unitDir: unitCopy, reps: 1, faultReps: 1, driver: brokenPosDriver });
    expect(admRes.passed).toBe(false);
    const contractCheck = admRes.checks.find((c) => c.id === "containment_and_provenance");
    expect(contractCheck?.passed).toBe(false);
    expect(contractCheck?.detail).toContain("x-provenance");
    expect(contractCheck?.detail).toContain("rollout_id");
    const posCheck = admRes.checks.find((c) => c.id === "positive_e2e_control");
    expect(posCheck?.passed).toBe(false);

    // 3. Plain-text 500 webhook response does NOT throw JSONDecodeError in gold, gold_refactored, and alt_impl
    const pyCheck = spawnSync("python3", ["-c", "import httpx, fastapi"], { encoding: "utf8" });
    if (pyCheck.status === 0) {
      const pyTest = [
        "import http.server, threading, sys, httpx",
        "class H(http.server.BaseHTTPRequestHandler):",
        "    def log_message(self, *a): pass",
        "    def do_POST(self):",
        "        self.send_response(500)",
        "        self.send_header('Content-Type', 'text/plain')",
        "        self.end_headers()",
        "        self.wfile.write(b'Internal Server Error')",
        "srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), H)",
        "threading.Thread(target=srv.serve_forever, daemon=True).start()",
        "url = f'http://127.0.0.1:{srv.server_address[1]}'",
        "sys.path.insert(0, 'lanes/dtu-e2e/fixtures/dev-01-feature-flags/reference/gold')",
        "from app.clients.webhook_client import WebhookClient",
        "st, body = WebhookClient(url).deliver('r1', 'e1', 't1', 'f1', 5000)",
        "assert st == 500 and body == {'raw': 'Internal Server Error'}, (st, body)",
        "sys.path.insert(0, 'lanes/dtu-e2e/fixtures/dev-01-feature-flags/reference/gold_refactored')",
        "from app.core.sink import DeliverySink",
        "st2, body2 = DeliverySink(url).send('r1', 'e1', 't1', 'f1', 5000)",
        "assert st2 == 500 and body2 == {'raw': 'Internal Server Error'}, (st2, body2)",
        "srv.shutdown()",
      ].join("\n");
      const pr = spawnSync("python3", ["-c", pyTest], { encoding: "utf8", timeout: 15_000 });
      expect(pr.status).toBe(0);
    }
  });
});
