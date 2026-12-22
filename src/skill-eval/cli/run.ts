// The run on the fake host (U7): round 1 in arm-balanced rounds, the same-tree rerun stage when round 1 has a red task,
// then U6's verdict, written to <out>/verdict.json, with U6's exit code. A round that would pass the spend cap is not
// started, so a cap stop keeps only complete paired cells (CAP_STOP). U9's trial module and U10's adapters replace the
// fake records with real sessions; the verdict path stays the same.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Io } from "../../cli.ts";
import { fakeRecord, HOST_MODULE, type FakeScript } from "../../adapters/_fake/host.ts";
import type { CalibrationFailure } from "../../adapters/calibration.ts";
import { usd } from "../../runner/ledger/money.ts";
import { stopSubcodesLine } from "../../trial/stop-codes.ts";
import type { CalibrationResult, TrialRecord } from "../../types.ts";
import { decide, DEFAULT_OPTIONS, rerunPlan, type Stop, type VerdictInput, type VerdictOptions } from "../verdict/gates.ts";
import type { VerdictTask } from "../verdict/grade.ts";
import type { GateEvidence } from "../verdict/lock.ts";
import { recordFinishedRun } from "../../feature-finding/adapter.ts";
import { buildVerdict, writeVerdict, type VerdictContext, type VerdictFile } from "../verdict/verdict.ts";

export interface RunPlan {
  models: string[];
  arms: string[];
  tasks: VerdictTask[];
  trials: number;
  /** Micro-dollars; null for no cap. */
  cap: number | null;
  gate?: GateEvidence;
  /** --calibrate: the calibration result and no trial. */
  calibrateOnly?: boolean;
}

export interface FakeRun {
  input: VerdictInput;
  /** Micro-dollars the sessions reported. */
  spent: number;
  stopped: boolean;
}

export const FAKE_ADAPTER_SHA256 = createHash("sha256").update(readFileSync(HOST_MODULE)).digest("hex");

export function runFake(plan: RunPlan, script: FakeScript): FakeRun {
  const records: TrialRecord[] = [];
  const stops: Stop[] = [];
  let spent = 0;
  const round = (r: 1 | 2): boolean => {
    for (let trial = 0; trial < plan.trials; trial++) {
      const batch = plan.models.flatMap((model) => plan.tasks.flatMap((task) => plan.arms.map((arm) => fakeRecord({ model, arm, task, round: r, trial }, script))));
      const cost = batch.reduce((s, b) => s + (b.cost_micros ?? 0), 0);
      if (plan.cap !== null && spent + cost > plan.cap) {
        stops.push({ code: "CAP_STOP", model: null, subject: null });
        return false;
      }
      records.push(...batch);
      spent += cost;
    }
    return true;
  };
  const calibration: CalibrationResult = { skill: true, none: plan.arms.includes("none") ? true : null, shell: true, config: null, usersim: plan.tasks.some((t) => t.interactive) ? true : null, egress: true };
  const input: VerdictInput = { tasks: plan.tasks, models: plan.models, arms: plan.arms, records, calibration: Object.fromEntries(plan.models.map((m) => [m, calibration])), stops, ...(plan.gate ? { gate: plan.gate } : {}) };
  if (!plan.calibrateOnly && round(1) && rerunPlan(input).length) round(2);
  return { input, spent, stopped: stops.length > 0 };
}

/** The verdict's stdout summary: the verdict, its reasons and warnings, each task's passes per arm, and the file. */
export function verdictLines(v: VerdictFile, path: string): string[] {
  const width = Math.max(...Object.keys(v.tasks).map((id) => id.length));
  const passes = (runs: readonly (boolean | null)[]) => runs.filter((r) => r === true).length + "/" + runs.filter((r) => r !== null).length;
  return [
    "VERDICT: " + v.verdict + " (exit " + v.exit_code + ") for " + v.model + ", " + v.trials + " trials",
    "reasons: " + (v.reasons.length ? v.reasons.join(", ") : "none"),
    ...(v.warnings.length ? ["warnings: " + v.warnings.join(", ")] : []),
    ...Object.entries(v.tasks).map(([id, arms]) => "  " + id.padEnd(width) + "  " + Object.entries(arms).map(([arm, runs]) => arm + " " + passes(runs)).join("  ")),
    "verdict.json: " + path,
  ];
}

/** Decides with U6's engine under the call's options (--margin), writes <out>/verdict.json, records a real host's run for feature finding (a fake host's results are scripted) and prints the summary (or the verdict with --json); returns U6's exit code. When a trial ended in a stop sub-code, one STOP_SUBCODES line (sub-code names and counts only) comes before the summary. */
export function finishRun(run: FakeRun, context: VerdictContext, out: string, io: Io, json: boolean, options: VerdictOptions = DEFAULT_OPTIONS): number {
  const decision = decide(run.input, options);
  const verdict = buildVerdict(run.input, decision, context, options);
  const path = writeVerdict(out, verdict);
  if (context.harness.host_version !== "fake") recordFinishedRun({
    suite_id: "skill-eval",
    scope: process.env.GSTACK_EVALS_FEATURE_FINDING_SCOPE ?? "org-internal",
    run_id: context.verdict_id,
    // Default authoritative_revision to verdict SHA-256 prefix (matches loadSkillEvalVerdictSnapshot)
    trigger_kind: run.stopped ? "early_stop" : "durable_completion",
    verdict_path: path,
    decision: { passed: decision.exit_code === 0, verdict: decision.verdict, reasons: decision.reasons },
    producer_id: "geva-runner",
  }, (line) => io.err(line));
  if (run.stopped && context.spend && !json) io.out("STOP: reason=budget_exhausted spent=" + usd(run.spent) + " reserved=" + usd(context.spend.reserved) + " unknown=" + context.spend.unknown + " cap=" + usd(context.spend.cap));
  const stopped = stopSubcodesLine(verdict.stop_subcodes);
  if (stopped && !json) io.out(stopped);
  io.out(json ? JSON.stringify(verdict) : verdictLines(verdict, path).join("\n"));
  return decision.exit_code;
}

export interface CalibrationSpend {
  /** Micro-dollars. */
  committed: number;
  unknown: number;
  lease_id: string | null;
  /** Micro-dollars. */
  cap: number;
}

/** --calibrate: writes <out>/calibration.json (each model's checks, the failures and the spend) and prints one line per model, or the record with --json. No verdict is written. Exit 3 when a check failed, 2 on a cap stop, else 0. */
export function finishCalibration(run: FakeRun, failures: readonly CalibrationFailure[], spend: CalibrationSpend, out: string, io: Io, json: boolean): number {
  const exit_code = failures.length ? 3 : run.stopped ? 2 : 0;
  const record = { exit_code, calibration: run.input.calibration, failures, spend };
  mkdirSync(out, { recursive: true });
  const path = join(out, "calibration.json");
  writeFileSync(path, JSON.stringify(record, null, 2) + "\n");
  if (json) {
    io.out(JSON.stringify(record));
    return exit_code;
  }
  const mark = (v: boolean | null) => (v === null ? "n/a" : v ? "pass" : "fail");
  if (run.stopped) io.out("STOP: reason=budget_exhausted spent=" + usd(spend.committed) + " reserved=$0.00 unknown=" + spend.unknown + " cap=" + usd(spend.cap));
  io.out([
    ...Object.entries(run.input.calibration).map(([model, c]) => "CALIBRATION: " + (Object.values(c).includes(false) ? "fail" : "pass") + " for " + model + "  " + Object.entries(c).map(([check, v]) => check + " " + mark(v)).join("  ")),
    "calibration.json: " + path,
  ].join("\n"));
  return exit_code;
}
