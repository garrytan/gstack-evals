import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_MEMORY_CEILING_MULTIPLIER,
  dockerResourceFlags,
  dockerSandbox,
  inspectContainerOomKilled,
  IsolationError,
  processSandbox,
  resolveResourceEnvelope,
  type AgentSession,
  type Sandbox,
  type StepResult,
} from "../../src/trial/sandbox.ts";
import {
  classifyFailure,
  classifyInfraError,
  INFRA_ERROR_KINDS,
  summarizeInfraNoise,
} from "../../src/trial/stop-codes.ts";
import { DeliverableStageError } from "../../src/trial/reward.ts";
import { collectTrialProvenance, runTrial, type AgentDriver, type AgentOutcome } from "../../src/trial/trial.ts";

const roots: string[] = [];
const scratch = (name: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "gse-infra-" + name + "-"));
  roots.push(dir);
  return dir;
};
afterAll(() => roots.forEach((d) => rmSync(d, { recursive: true, force: true })));

function makeDockerStub(
  dir: string,
  opts: { stepExit?: number; inspectOut?: string; inspectExit?: number; rmExit?: number; rmStderr?: string } = {},
): string {
  const bin = join(dir, "docker");
  const stepExit = opts.stepExit ?? 0;
  const inspectOut = opts.inspectOut ?? "false|2026-12-11T16:00:00Z";
  const inspectExit = opts.inspectExit ?? 0;
  const rmExit = opts.rmExit ?? 0;
  const rmStderr = opts.rmStderr ?? "";
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      "PATH=/usr/bin:/bin",
      'd=$(dirname "$0")',
      'cmd="$1"',
      'printf "%s\\n" "$@" >> "$d/calls.log"',
      'printf "%s\\n" "---" >> "$d/calls.log"',
      'case "$cmd" in',
      '  inspect) printf "%s\\n" ' + JSON.stringify(inspectOut) + '; exit ' + inspectExit + ' ;;',
      '  rm) ' + (rmStderr ? 'printf "%s\\n" ' + JSON.stringify(rmStderr) + ' >&2; ' : '') + 'exit ' + rmExit + ' ;;',
      "  run)",
      '    for a in "$@"; do',
      '      if [ "$a" = "-d" ]; then exit 0; fi',
      "    done",
      "    exit " + stepExit + " ;;",
      "  exec) exit " + stepExit + " ;;",
      "esac",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  return bin;
}

function readCalls(dir: string): string[][] {
  const raw = readFileSync(join(dir, "calls.log"), "utf8");
  return raw
    .split("---\n")
    .map((block) => block.split("\n").filter(Boolean))
    .filter((args) => args.length > 0);
}

describe("docker resource envelope (floor vs bounded spike ceiling)", () => {
  test("defaults memoryLimitMb to 3x memoryReservationMb and emits exact docker flags", () => {
    expect(DEFAULT_MEMORY_CEILING_MULTIPLIER).toBe(3);
    expect(resolveResourceEnvelope(undefined)).toBeUndefined();
    expect(resolveResourceEnvelope({})).toBeUndefined();
    expect(dockerResourceFlags(undefined)).toEqual([]);

    const floorOnly = resolveResourceEnvelope({ memoryReservationMb: 512 });
    expect(floorOnly).toEqual({ memoryReservationMb: 512, memoryLimitMb: 1536 });
    expect(dockerResourceFlags({ memoryReservationMb: 512 })).toEqual([
      "--memory-reservation",
      "512m",
      "--memory",
      "1536m",
    ]);

    const full = resolveResourceEnvelope({ memoryReservationMb: 512, memoryLimitMb: 2048, cpus: 2.5 });
    expect(full).toEqual({ memoryReservationMb: 512, memoryLimitMb: 2048, cpus: 2.5 });
    expect(dockerResourceFlags(full)).toEqual([
      "--memory-reservation",
      "512m",
      "--memory",
      "2048m",
      "--cpus",
      "2.5",
    ]);
  });

  test("rejects ceiling below floor and invalid resource values", () => {
    expect(() => resolveResourceEnvelope({ memoryReservationMb: 1024, memoryLimitMb: 512 })).toThrow(IsolationError);
    expect(() => resolveResourceEnvelope({ memoryReservationMb: 0 })).toThrow(IsolationError);
    expect(() => resolveResourceEnvelope({ memoryReservationMb: -128 })).toThrow(IsolationError);
    expect(() => resolveResourceEnvelope({ memoryReservationMb: 12.5 })).toThrow(IsolationError);
    expect(() => resolveResourceEnvelope({ memoryLimitMb: 0 })).toThrow(IsolationError);
    expect(() => resolveResourceEnvelope({ cpus: 0 })).toThrow(IsolationError);
    expect(() => resolveResourceEnvelope({ cpus: -2 })).toThrow(IsolationError);
    expect(() => resolveResourceEnvelope({ cpus: Number.NaN })).toThrow(IsolationError);
  });

  test("dockerSandbox applies default resource flags to setup, agent, and check and allows per-step overrides", () => {
    const dir = scratch("docker-flags");
    const work = join(dir, "work");
    const fixtures = join(dir, "fixtures");
    mkdirSync(work, { recursive: true });
    mkdirSync(fixtures, { recursive: true });
    const docker = makeDockerStub(dir);

    const sandbox = dockerSandbox({
      trialImage: "trial:v1",
      docker,
      resources: { memoryReservationMb: 256, cpus: 2 },
    });
    expect(sandbox.resources).toEqual({ memoryReservationMb: 256, memoryLimitMb: 768, cpus: 2 });

    sandbox.step("setup", "true", "task1", { work, fixtures, env: {}, timeoutMs: 10_000 });
    const session = sandbox.agent("task1", { work, env: {} });
    session.stop();
    sandbox.step("check", "true", "task1", {
      work,
      fixtures,
      env: {},
      timeoutMs: 10_000,
      resources: { memoryReservationMb: 1024, memoryLimitMb: 4096, cpus: 4 },
    });

    const calls = readCalls(dir);
    const setupRun = calls[0]!;
    expect(setupRun).toContain("--memory-reservation");
    expect(setupRun[setupRun.indexOf("--memory-reservation") + 1]).toBe("256m");
    expect(setupRun[setupRun.indexOf("--memory") + 1]).toBe("768m");
    expect(setupRun[setupRun.indexOf("--cpus") + 1]).toBe("2");

    const agentRun = calls.find((c) => c[0] === "run" && c.includes("-d"))!;
    expect(agentRun).toContain("-d");
    expect(agentRun[agentRun.indexOf("--memory-reservation") + 1]).toBe("256m");
    expect(agentRun[agentRun.indexOf("--memory") + 1]).toBe("768m");
    expect(agentRun[agentRun.indexOf("--cpus") + 1]).toBe("2");

    const checkRun = calls.find((c) => c[0] === "run" && c.includes("--read-only"))!;
    expect(checkRun[checkRun.indexOf("--memory-reservation") + 1]).toBe("1024m");
    expect(checkRun[checkRun.indexOf("--memory") + 1]).toBe("4096m");
    expect(checkRun[checkRun.indexOf("--cpus") + 1]).toBe("4");
  });

  test("marks exit 137 as oomKilled without misclassifying exit 1, and inspects only State.OOMKilled", () => {
    const oomDir = scratch("oom-137");
    const work = join(oomDir, "work");
    const fixtures = join(oomDir, "fixtures");
    mkdirSync(work, { recursive: true });
    mkdirSync(fixtures, { recursive: true });
    const oomDocker = makeDockerStub(oomDir, { stepExit: 137, inspectOut: "true" });

    const oomSandbox = dockerSandbox({ trialImage: "trial:v1", docker: oomDocker });
    const oomStep = oomSandbox.step("check", "true", "t1", { work, fixtures, env: {}, timeoutMs: 10_000 });
    expect(oomStep.exitCode).toBe(137);
    expect(oomStep.oomKilled).toBe(true);

    const session = oomSandbox.agent("t1", { work, env: {} });
    expect(session.inspectOomKilled?.()).toBe(true);
    session.stop();
    expect(session.inspectOomKilled?.()).toBe(false);

    const inspectCall = readCalls(oomDir).find((c) => c[0] === "inspect")!;
    expect(inspectCall.slice(0, 3)).toEqual(["inspect", "--format", "{{.State.OOMKilled}}|{{.State.StartedAt}}"]);
    expect(inspectCall.join(" ")).not.toContain("Env");

    // Exit 137 when docker inspect fails must flag oomInspectFailed (never silently misclassify as non-OOM)
    const inspectFailDir = scratch("inspect-fail-137");
    mkdirSync(join(inspectFailDir, "work"), { recursive: true });
    mkdirSync(join(inspectFailDir, "fixtures"), { recursive: true });
    const inspectFailDocker = makeDockerStub(inspectFailDir, { stepExit: 137, inspectExit: 1 });
    const inspectFailStep = dockerSandbox({ trialImage: "trial:v1", docker: inspectFailDocker }).step("check", "true", "t1", {
      work: join(inspectFailDir, "work"),
      fixtures: join(inspectFailDir, "fixtures"),
      env: {},
      timeoutMs: 10_000,
    });
    expect(inspectFailStep.exitCode).toBe(137);
    expect(inspectFailStep.oomKilled).toBeUndefined();
    expect(inspectFailStep.oomInspectFailed).toBe(true);

    // Exit 125 when container never started -> daemonFailed=true; when container DID start -> daemonFailed=undefined
    const daemonFailDir = scratch("daemon-125");
    mkdirSync(join(daemonFailDir, "work"), { recursive: true });
    mkdirSync(join(daemonFailDir, "fixtures"), { recursive: true });
    const daemonFailDocker = makeDockerStub(daemonFailDir, { stepExit: 125, inspectOut: "false|0001-01-01T00:00:00Z" });
    const daemonFailStep = dockerSandbox({ trialImage: "trial:v1", docker: daemonFailDocker }).step("check", "true", "t1", {
      work: join(daemonFailDir, "work"),
      fixtures: join(daemonFailDir, "fixtures"),
      env: {},
      timeoutMs: 10_000,
    });
    expect(daemonFailStep.daemonFailed).toBe(true);

    const inContainer125Dir = scratch("in-container-125");
    mkdirSync(join(inContainer125Dir, "work"), { recursive: true });
    mkdirSync(join(inContainer125Dir, "fixtures"), { recursive: true });
    const inContainer125Docker = makeDockerStub(inContainer125Dir, { stepExit: 125, inspectOut: "false|2026-12-11T16:00:00Z" });
    const inContainer125Step = dockerSandbox({ trialImage: "trial:v1", docker: inContainer125Docker }).step("check", "exit 125", "t1", {
      work: join(inContainer125Dir, "work"),
      fixtures: join(inContainer125Dir, "fixtures"),
      env: {},
      timeoutMs: 10_000,
    });
    expect(inContainer125Step.exitCode).toBe(125);
    expect(inContainer125Step.daemonFailed).toBeUndefined();

    // Failed docker rm -f surfaces cleanupWarning instead of being silently swallowed
    const rmWarnDir = scratch("rm-warn");
    mkdirSync(join(rmWarnDir, "work"), { recursive: true });
    mkdirSync(join(rmWarnDir, "fixtures"), { recursive: true });
    const rmWarnDocker = makeDockerStub(rmWarnDir, { stepExit: 0, rmExit: 1, rmStderr: "daemon busy" });
    const rmWarnStep = dockerSandbox({ trialImage: "trial:v1", docker: rmWarnDocker }).step("check", "true", "t1", {
      work: join(rmWarnDir, "work"),
      fixtures: join(rmWarnDir, "fixtures"),
      env: {},
      timeoutMs: 10_000,
    });
    expect(rmWarnStep.cleanupWarning).toContain("daemon busy");

    // Exit 137 when Docker State.OOMKilled is false (for example timeout -k or kill -9) must NOT set oomKilled
    const nonOom137Dir = scratch("non-oom-137");
    mkdirSync(join(nonOom137Dir, "work"), { recursive: true });
    mkdirSync(join(nonOom137Dir, "fixtures"), { recursive: true });
    const nonOom137Docker = makeDockerStub(nonOom137Dir, { stepExit: 137, inspectOut: "false" });
    const nonOom137Step = dockerSandbox({ trialImage: "trial:v1", docker: nonOom137Docker }).step("check", "kill -9 $$", "t1", {
      work: join(nonOom137Dir, "work"),
      fixtures: join(nonOom137Dir, "fixtures"),
      env: {},
      timeoutMs: 10_000,
    });
    expect(nonOom137Step.exitCode).toBe(137);
    expect(nonOom137Step.oomKilled).toBeUndefined();

    const exit1Dir = scratch("exit-1");
    mkdirSync(join(exit1Dir, "work"), { recursive: true });
    mkdirSync(join(exit1Dir, "fixtures"), { recursive: true });
    const exit1Docker = makeDockerStub(exit1Dir, { stepExit: 1, inspectOut: "false" });
    const exit1Step = dockerSandbox({ trialImage: "trial:v1", docker: exit1Docker }).step("check", "false", "t1", {
      work: join(exit1Dir, "work"),
      fixtures: join(exit1Dir, "fixtures"),
      env: {},
      timeoutMs: 10_000,
    });
    expect(exit1Step.exitCode).toBe(1);
    expect(exit1Step.oomKilled).toBeUndefined();
    expect(inspectContainerOomKilled(exit1Docker, "any")).toBe(false);
  });
});

describe("infra_error vs model_failure classification", () => {
  test("classifies all four infra_error kinds and keeps them strictly separate from model_failure", () => {
    expect([...INFRA_ERROR_KINDS]).toEqual([
      "oom_killed",
      "container_crash",
      "sandbox_timeout",
      "network_proxy_error",
    ]);

    // OOM via exit 137
    const oom137 = classifyFailure({ termination: { kind: "arm_failure", failure: "harness_crash" }, exit_code: 137 });
    expect(oom137).toMatchObject({ failure_class: "infra_error", infra_error: "oom_killed", counts_as_model_failure: false });

    // OOM via Docker OOMKilled flag even if exit_code differs
    const oomFlag = classifyFailure({ termination: { kind: "completed" }, grade: "fail", exit_code: 1, oom_killed: true });
    expect(oomFlag).toMatchObject({ failure_class: "infra_error", infra_error: "oom_killed", counts_as_model_failure: false });

    // Timeout with SIGKILL exit 137 is sandbox_timeout, not oom_killed
    const timeout137 = classifyFailure({ termination: { kind: "timeout" }, exit_code: 137, timed_out: true });
    expect(timeout137).toMatchObject({ failure_class: "infra_error", infra_error: "sandbox_timeout", counts_as_model_failure: false });

    // Container crash via Docker exit 125 / SIGSEGV / sandbox_error
    expect(classifyInfraError({ termination: { kind: "missing", code: "E_INFRA_FAILURE" } })).toBe("container_crash");
    expect(classifyInfraError({ outcome_state: "incomplete:sandbox_error" })).toBe("container_crash");
    expect(classifyInfraError({ exit_code: 139, signal: "SIGSEGV" })).toBe("container_crash");
    expect(classifyInfraError({ exit_code: 125 })).toBe("container_crash");

    // Network/proxy errors
    expect(classifyInfraError({ termination: { kind: "infra", incident: "provider-outage" } })).toBe("network_proxy_error");
    expect(classifyInfraError({ termination: { kind: "missing", code: "UPSTREAM" } })).toBe("network_proxy_error");
    expect(classifyInfraError({ outcome_state: "incomplete:provider_error" })).toBe("network_proxy_error");
    expect(classifyInfraError({ termination: { kind: "missing", code: "E_INTERNAL" }, error: "ECONNREFUSED 127.0.0.1:9999" })).toBe("network_proxy_error");

    // Normal exit 1 completed fail is model_failure, even if agent test stderr mentions ECONNREFUSED
    const modelFail = classifyFailure({
      termination: { kind: "completed" },
      outcome_state: "fail",
      grade: "fail",
      exit_code: 1,
      stderr: "AssertionError: mock server returned ECONNREFUSED",
    });
    expect(modelFail).toMatchObject({ failure_class: "model_failure", infra_error: null, counts_as_model_failure: true });

    // Pass and budget/credential stops are neither infra_error nor model_failure
    expect(classifyFailure({ termination: { kind: "completed" }, outcome_state: "pass", grade: "pass", exit_code: 0 })).toMatchObject({
      failure_class: "none",
      infra_error: null,
      counts_as_model_failure: false,
    });
    expect(classifyFailure({ termination: { kind: "cap_stop" }, outcome_state: "budget_exhausted" })).toMatchObject({
      failure_class: "none",
      infra_error: null,
      counts_as_model_failure: false,
    });
    expect(classifyFailure({ termination: { kind: "credentials_rejected" }, outcome_state: "incomplete:provider_error" })).toMatchObject({
      failure_class: "none",
      infra_error: null,
      counts_as_model_failure: false,
    });
  });

  test("summarizeInfraNoise separates infra_error_rate from scored model_failure_rate", () => {
    const summary = summarizeInfraNoise([
      { outcome_state: "pass", failure_class: "none", infra_error: null },
      { outcome_state: "pass", failure_class: "none", infra_error: null },
      { outcome_state: "fail", failure_class: "model_failure", infra_error: null },
      { outcome_state: "fail", failure_class: "infra_error", infra_error: "oom_killed" },
      { outcome_state: "incomplete:timeout", failure_class: "infra_error", infra_error: "sandbox_timeout" },
    ]);
    expect(summary).toEqual({
      total: 5,
      scored_pass: 2,
      scored_fail: 1,
      infra_error_total: 2,
      infra_errors: { oom_killed: 1, sandbox_timeout: 1 },
      unscored_other: 0,
      infra_error_rate: 0.4,
      model_failure_rate: 1 / 3,
    });
  });
});

describe("runTrial provenance, OOM isolation, and opt-in separate verifier hook", () => {
  const baseOutcome = (overrides: Partial<AgentOutcome> = {}): AgentOutcome => ({
    turns: ["done"],
    termination: { kind: "completed" },
    opened: null,
    files_read: [],
    asked: [],
    usage: null,
    cost_micros: null,
    agent_turns: 1,
    loaded_bytes: null,
    ...overrides,
  });

  function fakeSandbox(opts: {
    isolation?: "docker" | "process";
    checkExit?: number;
    checkOom?: boolean;
    checkDaemonFailed?: boolean;
    checkInspectFailed?: boolean;
    bareCheckExit?: number;
    bareCheckOom?: boolean;
    agentOom?: boolean;
    stageThrow?: Error;
  } = {}): Sandbox {
    let checkCalls = 0;
    return {
      isolation: opts.isolation ?? "process",
      resources: { memoryReservationMb: 512, memoryLimitMb: 1536 },
      workPath: (work) => work,
      fixturesPath: (f) => f,
      homePath: (dir) => {
        mkdirSync(join(dir, "home"), { recursive: true });
        return join(dir, "home");
      },
      step: (role, _cmd, _task, o): StepResult => {
        if (role === "check" && o.separateDeliverables && opts.stageThrow) {
          throw opts.stageThrow;
        }
        if (role === "check") {
          checkCalls++;
          const isBare = checkCalls > 1;
          const exitCode = isBare ? (opts.bareCheckExit ?? opts.checkExit ?? 0) : (opts.checkExit ?? 0);
          const oomKilled = isBare ? opts.bareCheckOom === true : opts.checkOom === true;
          return {
            exitCode,
            timedOut: false,
            stdout: "",
            stderr: exitCode === 137 ? "Killed" : "",
            ...(oomKilled ? { oomKilled: true } : {}),
            ...(!isBare && opts.checkDaemonFailed ? { daemonFailed: true } : {}),
            ...(!isBare && opts.checkInspectFailed ? { oomInspectFailed: true } : {}),
          };
        }
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      },
      agent: (): AgentSession => ({
        exec: () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
        spawn: () => {
          throw new Error("unused");
        },
        inspectOomKilled: () => opts.agentOom === true,
        stop: () => {},
      }),
    };
  }

  test("stamps deterministic provenance metadata on trial.json and TrialRun", async () => {
    const prov = collectTrialProvenance({
      startedAtMs: Date.parse("2026-12-11T15:00:00.000Z"),
      finishedAtMs: Date.parse("2026-12-11T15:00:05.000Z"),
      resources: { memoryReservationMb: 512 },
      hostCpus: 8,
      hostMemoryMb: 32768,
    });
    expect(prov).toEqual({
      host_cpus: 8,
      host_memory_mb: 32768,
      started_at_utc: "2026-12-11T15:00:00.000Z",
      finished_at_utc: "2026-12-11T15:00:05.000Z",
      resource_floor_mb: 512,
      resource_ceiling_mb: 1536,
    });

    const root = scratch("prov-run");
    const tasksDir = join(root, "tasks");
    const trialDir = join(root, "trial");
    mkdirSync(tasksDir, { recursive: true });
    mkdirSync(trialDir, { recursive: true });

    const driver: AgentDriver = { run: async () => baseOutcome() };
    const run = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "bare", round: 1, trial: 0 },
      task: { id: "t1", prompt: "solve", check: "true" },
      tasksDir,
      sandbox: fakeSandbox({ checkExit: 0 }),
      agent: driver,
      dir: trialDir,
      timeoutS: 30,
      stateRoot: false,
    });

    expect(run.provenance.host_cpus).toBeGreaterThan(0);
    expect(run.provenance.host_memory_mb).toBeGreaterThan(0);
    expect(run.provenance.started_at_utc.endsWith("Z")).toBe(true);
    expect(run.provenance.finished_at_utc.endsWith("Z")).toBe(true);
    expect(run.provenance.resource_floor_mb).toBe(512);
    expect(run.provenance.resource_ceiling_mb).toBe(1536);
    expect(run.failure_class).toBe("none");
    expect(run.infra_error).toBeNull();

    const disk = JSON.parse(readFileSync(join(trialDir, "trial.json"), "utf8"));
    expect(disk.provenance).toEqual(run.provenance);
    expect(disk.failure_class).toBe("none");
    expect(disk.infra_error).toBeNull();
  });

  test("prevents agent OOM (Docker OOMKilled or exit 137) and check OOM (exit 137) from being miscounted as model zero-scores", async () => {
    const root = scratch("oom-trial");
    const tasksDir = join(root, "tasks");
    mkdirSync(tasksDir, { recursive: true });

    // Case 1: Docker OOMKilled on agent container even when naive driver reports completed
    const agentOomDir = join(root, "agent-oom");
    mkdirSync(agentOomDir, { recursive: true });
    const agentOomRun = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "bare", round: 1, trial: 0 },
      task: { id: "t1", prompt: "solve", check: "false" },
      tasksDir,
      sandbox: fakeSandbox({ checkExit: 1, agentOom: true }),
      agent: { run: async () => baseOutcome({ termination: { kind: "completed" } }) },
      dir: agentOomDir,
      timeoutS: 30,
      stateRoot: false,
    });
    expect(agentOomRun.record.check).toBeNull();
    expect(agentOomRun.record.termination).toEqual({ kind: "missing", code: "E_INFRA_FAILURE" });
    expect(agentOomRun.failure_class).toBe("infra_error");
    expect(agentOomRun.infra_error).toBe("oom_killed");

    // Case 1b: Docker OOMKilled on agent container when driver reports arm_failure -> E_INFRA_FAILURE (unscored)
    const armOomDir = join(root, "arm-oom");
    mkdirSync(armOomDir, { recursive: true });
    const armOomRun = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "bare", round: 1, trial: 0 },
      task: { id: "t1", prompt: "solve", check: "false" },
      tasksDir,
      sandbox: fakeSandbox({ checkExit: 1, agentOom: true }),
      agent: { run: async () => baseOutcome({ termination: { kind: "arm_failure", failure: "harness_crash" }, exit_code: 137 }) },
      dir: armOomDir,
      timeoutS: 30,
      stateRoot: false,
    });
    expect(armOomRun.record.check).toBeNull();
    expect(armOomRun.record.termination).toEqual({ kind: "missing", code: "E_INFRA_FAILURE" });
    expect(armOomRun.failure_class).toBe("infra_error");
    expect(armOomRun.infra_error).toBe("oom_killed");

    // Case 2: Confirmed Docker OOM on check container -> E_VERIFIER + oom_killed, never record.check = false
    const checkOomDir = join(root, "check-oom");
    mkdirSync(checkOomDir, { recursive: true });
    const checkOomRun = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "bare", round: 1, trial: 0 },
      task: { id: "t1", prompt: "solve", check: "exit 137" },
      tasksDir,
      sandbox: fakeSandbox({ isolation: "docker", checkExit: 137, checkOom: true }),
      agent: { run: async () => baseOutcome() },
      dir: checkOomDir,
      timeoutS: 30,
      stateRoot: false,
    });
    expect(checkOomRun.record.check).toBeNull();
    expect(checkOomRun.record.termination).toEqual({ kind: "missing", code: "E_VERIFIER" });
    expect(checkOomRun.failure_class).toBe("infra_error");
    expect(checkOomRun.infra_error).toBe("oom_killed");

    // Case 2b: Bare exit 137 on check WITHOUT Docker OOMKilled (e.g., timeout -k or kill -9) stays a scored model fail
    const checkSigkillDir = join(root, "check-sigkill");
    mkdirSync(checkSigkillDir, { recursive: true });
    const checkSigkillRun = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "bare", round: 1, trial: 0 },
      task: { id: "t1", prompt: "solve", check: "kill -9 $$" },
      tasksDir,
      sandbox: fakeSandbox({ isolation: "docker", checkExit: 137, checkOom: false }),
      agent: { run: async () => baseOutcome({ exit_code: 0 }) },
      dir: checkSigkillDir,
      timeoutS: 30,
      stateRoot: false,
    });
    expect(checkSigkillRun.record.check).toBe(false);
    expect(checkSigkillRun.record.termination).toEqual({ kind: "completed" });
    expect(checkSigkillRun.failure_class).toBe("model_failure");
    expect(checkSigkillRun.infra_error).toBeNull();

    // Case 2c: Confirmed Docker daemon error (exit 125, container never started) -> E_VERIFIER + container_crash
    const check125Dir = join(root, "check-125");
    mkdirSync(check125Dir, { recursive: true });
    const check125Run = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "bare", round: 1, trial: 0 },
      task: { id: "t1", prompt: "solve", check: "true" },
      tasksDir,
      sandbox: fakeSandbox({ isolation: "docker", checkExit: 125, checkDaemonFailed: true }),
      agent: { run: async () => baseOutcome({ exit_code: 0 }) },
      dir: check125Dir,
      timeoutS: 30,
      stateRoot: false,
    });
    expect(check125Run.record.check).toBeNull();
    expect(check125Run.record.termination).toEqual({ kind: "missing", code: "E_VERIFIER" });
    expect(check125Run.failure_class).toBe("infra_error");
    expect(check125Run.infra_error).toBe("container_crash");

    // Case 2d: Check container that started and itself exited 125 stays a scored model failure (not E_VERIFIER)
    const inContainer125Dir = join(root, "check-in-container-125");
    mkdirSync(inContainer125Dir, { recursive: true });
    const inContainer125Run = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "bare", round: 1, trial: 0 },
      task: { id: "t1", prompt: "solve", check: "exit 125" },
      tasksDir,
      sandbox: fakeSandbox({ isolation: "docker", checkExit: 125, checkDaemonFailed: false }),
      agent: { run: async () => baseOutcome({ exit_code: 0 }) },
      dir: inContainer125Dir,
      timeoutS: 30,
      stateRoot: false,
    });
    expect(inContainer125Run.record.check).toBe(false);
    expect(inContainer125Run.record.termination).toEqual({ kind: "completed" });
    expect(inContainer125Run.failure_class).toBe("model_failure");

    // Case 2e: Exit 137 with failed Docker inspect leaves the trial unscored E_VERIFIER (not a false model zero)
    const inspectFailDir = join(root, "check-inspect-fail");
    mkdirSync(inspectFailDir, { recursive: true });
    const inspectFailRun = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "bare", round: 1, trial: 0 },
      task: { id: "t1", prompt: "solve", check: "true" },
      tasksDir,
      sandbox: fakeSandbox({ isolation: "docker", checkExit: 137, checkInspectFailed: true }),
      agent: { run: async () => baseOutcome({ exit_code: 0 }) },
      dir: inspectFailDir,
      timeoutS: 30,
      stateRoot: false,
    });
    expect(inspectFailRun.record.check).toBeNull();
    expect(inspectFailRun.record.termination).toEqual({ kind: "missing", code: "E_VERIFIER" });
    expect(inspectFailRun.failure_class).toBe("infra_error");

    // Case 2f: Unconfirmed agent exit 137 (agentOom=false) does NOT falsely mark oom_killed or skip scoring
    const unconfirmedAgent137Dir = join(root, "agent-137-unconfirmed");
    mkdirSync(unconfirmedAgent137Dir, { recursive: true });
    const unconfirmedAgent137Run = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "bare", round: 1, trial: 0 },
      task: { id: "t1", prompt: "solve", check: "exit 1" },
      tasksDir,
      sandbox: fakeSandbox({ isolation: "docker", checkExit: 1, agentOom: false }),
      agent: { run: async () => baseOutcome({ termination: { kind: "completed" }, exit_code: 137 }) },
      dir: unconfirmedAgent137Dir,
      timeoutS: 30,
      stateRoot: false,
    });
    expect(unconfirmedAgent137Run.record.check).toBe(false);
    expect(unconfirmedAgent137Run.record.termination).toEqual({ kind: "completed" });
    expect(unconfirmedAgent137Run.failure_class).toBe("model_failure");
    expect(unconfirmedAgent137Run.infra_error).toBeNull();

    // Case 2g: Bare recheck (after placeholder drop) that suffers confirmed Docker OOM is E_VERIFIER, not a scored fail
    const bareOomDir = join(root, "bare-check-oom");
    mkdirSync(bareOomDir, { recursive: true });
    const bareOomRun = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "bare", round: 1, trial: 0 },
      task: { id: "t1", prompt: "solve", check: "true" },
      tasksDir,
      sandbox: fakeSandbox({ isolation: "docker", checkExit: 0, bareCheckExit: 137, bareCheckOom: true }),
      agent: {
        run: async () => {
          symlinkSync("/etc/hosts", join(bareOomDir, "work", "t1", "escape-link"));
          return baseOutcome({ exit_code: 0 });
        },
      },
      dir: bareOomDir,
      timeoutS: 30,
      stateRoot: false,
    });
    expect(bareOomRun.record.check).toBeNull();
    expect(bareOomRun.record.termination).toEqual({ kind: "missing", code: "E_VERIFIER" });
    expect(bareOomRun.failure_class).toBe("infra_error");
    expect(bareOomRun.infra_error).toBe("oom_killed");

    // Case 3: Normal check exit 1 -> record.check = false + model_failure
    const modelFailDir = join(root, "model-fail");
    mkdirSync(modelFailDir, { recursive: true });
    const modelFailRun = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "bare", round: 1, trial: 0 },
      task: { id: "t1", prompt: "solve", check: "exit 1" },
      tasksDir,
      sandbox: fakeSandbox({ checkExit: 1 }),
      agent: { run: async () => baseOutcome({ exit_code: 0 }) },
      dir: modelFailDir,
      timeoutS: 30,
      stateRoot: false,
    });
    expect(modelFailRun.record.check).toBe(false);
    expect(modelFailRun.failure_class).toBe("model_failure");
    expect(modelFailRun.infra_error).toBeNull();

    // Case 4a: Submission-caused DeliverableStageError fails the cell as model_failure
    const stageErrDir = join(root, "stage-err");
    mkdirSync(stageErrDir, { recursive: true });
    const stageErrRun = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "bare", round: 1, trial: 0 },
      task: { id: "t1", prompt: "solve", check: "true" },
      tasksDir,
      sandbox: fakeSandbox({ isolation: "docker", stageThrow: new DeliverableStageError("symlink escapes source directory", "submission") }),
      agent: { run: async () => baseOutcome({ exit_code: 0 }) },
      dir: stageErrDir,
      timeoutS: 30,
      stateRoot: false,
      separateDeliverables: { deliverables: ["out/answer.txt"] },
    });
    expect(stageErrRun.record.check).toBe(false);
    expect(stageErrRun.failure_class).toBe("model_failure");

    // Case 4b: Config-caused DeliverableStageError records unscored E_VERIFIER missing (never a model zero)
    const stageCfgDir = join(root, "stage-cfg-err");
    mkdirSync(stageCfgDir, { recursive: true });
    const stageCfgRun = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "bare", round: 1, trial: 0 },
      task: { id: "t1", prompt: "solve", check: "true" },
      tasksDir,
      sandbox: fakeSandbox({ isolation: "docker", stageThrow: new DeliverableStageError("staging destination must be empty", "config") }),
      agent: { run: async () => baseOutcome({ exit_code: 0 }) },
      dir: stageCfgDir,
      timeoutS: 30,
      stateRoot: false,
      separateDeliverables: { deliverables: ["out/answer.txt"] },
    });
    expect(stageCfgRun.record.check).toBeNull();
    expect(stageCfgRun.record.termination).toEqual({ kind: "missing", code: "E_VERIFIER" });

    // Case 5: separateDeliverables on process sandbox fails fast BEFORE agent dispatch
    let agentCalled = false;
    const procSepDir = join(root, "proc-sep");
    mkdirSync(procSepDir, { recursive: true });
    await expect(
      runTrial({
        cell: { model: "claude-opus-5-5", arm: "bare", round: 1, trial: 0 },
        task: { id: "t1", prompt: "solve", check: "true" },
        tasksDir,
        sandbox: fakeSandbox({ isolation: "process" }),
        agent: {
          run: async () => {
            agentCalled = true;
            return baseOutcome({ exit_code: 0 });
          },
        },
        dir: procSepDir,
        timeoutS: 30,
        stateRoot: false,
        separateDeliverables: { deliverables: ["out/answer.txt"] },
      }),
    ).rejects.toThrow(IsolationError);
    expect(agentCalled).toBe(false);
  });

  test("opt-in separateDeliverables hook mounts only declared deliverables into check and refuses setup role", () => {
    const dir = scratch("sep-hook");
    const work = join(dir, "work");
    const fixtures = join(dir, "fixtures");
    const stageDir = join(dir, "staged");
    mkdirSync(join(work, "out"), { recursive: true });
    mkdirSync(fixtures, { recursive: true });
    writeFileSync(join(work, "out", "answer.txt"), "42\n");
    writeFileSync(join(work, "secret-scratch.txt"), "should not enter verifier\n");

    const docker = makeDockerStub(dir);
    const dSandbox = dockerSandbox({ trialImage: "trial:v1", docker });
    expect(() =>
      dSandbox.step("setup", "true", "t1", {
        work,
        fixtures,
        env: {},
        timeoutMs: 10_000,
        separateDeliverables: { deliverables: ["out/answer.txt"] },
      }),
    ).toThrow(IsolationError);

    const checkRes = dSandbox.step("check", "test -f out/answer.txt", "t1", {
      work,
      fixtures,
      env: {},
      timeoutMs: 10_000,
      separateDeliverables: { deliverables: ["out/answer.txt"], stageDir },
    });
    expect(checkRes.staged?.artifacts.map((a) => a.path)).toEqual(["out/answer.txt"]);
    expect(existsSync(join(stageDir, "out", "answer.txt"))).toBe(true);
    expect(existsSync(join(stageDir, "secret-scratch.txt"))).toBe(false);

    const runCall = readCalls(dir).find((c) => c[0] === "run")!;
    const mountedWorkArg = runCall[runCall.indexOf("-v") + 1]!;
    // Container mounts a disposable copy (neither the raw workspace nor the immutable staged snapshot)
    expect(mountedWorkArg.endsWith(":/work/t1")).toBe(true);
    expect(mountedWorkArg).not.toBe(work + ":/work/t1");
    expect(mountedWorkArg).not.toBe(stageDir + ":/work/t1");
    expect(runCall[runCall.indexOf("--network") + 1]).toBe("none");

    // processSandbox refuses separateDeliverables because process mode does not isolate network or host filesystem
    const bwrapStub = join(dir, "bwrap");
    writeFileSync(bwrapStub, "#!/bin/sh\nexit 0\n");
    chmodSync(bwrapStub, 0o755);
    const pSandbox = processSandbox({ bwrap: bwrapStub });
    expect(() =>
      pSandbox.step("check", "test -f out/answer.txt", "t1", {
        work,
        fixtures,
        env: { PATH: "/usr/bin:/bin" },
        timeoutMs: 10_000,
        separateDeliverables: { deliverables: ["out/answer.txt"] },
      }),
    ).toThrow(IsolationError);
  });
});
