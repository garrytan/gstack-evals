// Copyright (c) 2026 Garry Tan. MIT License.
// CLI entry for end-to-end shipping effectiveness on pinned openai/gpt-6.3-astra in Codex CLI 0.170.0.
import { lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { CODES, isReasonCode } from "../../errors/codes.ts";
import { STAGE0_HARDER_CALIBRATION_TASKS } from "./harder-tasks.ts";
import { isSafeDockerImageRef, loadRealHistoryTaskBundle, selectRealHistoryCandidatesFromRepo } from "./real-history.ts";
import {
  LIVE_CODEX_PIN,
  prepareCodexArms,
  runAstraPreflightProbe,
  runLiveShippingAA,
  runLiveShippingStage0,
  verifyAAEvidenceBundle,
  verifyStage0Bundle,
  writeSha256Sums,
} from "./live-runner.ts";
import { runShippingEffectivenessSelftest } from "./selftest.ts";
import { STAGE0_CALIBRATION_TASKS, type Stage0CalibrationTask } from "./stage0-tasks.ts";
import type { LiveExecutionArmId } from "./types.ts";

const ALL_STAGE0_TASKS: readonly Stage0CalibrationTask[] = [
  ...STAGE0_HARDER_CALIBRATION_TASKS,
  ...STAGE0_CALIBRATION_TASKS,
];

const HELP = [
  "Usage: gstack-evals shipping-eff <subcommand> [options]",
  "",
  "Subcommands:",
  "  selftest [--json]                               Run 16-check keyless planted-bug selftest ($0 API)",
  "  preflight [--json]                              Run 1-call live openai/gpt-6.3-astra API preflight",
  "  capture --out <dir> [--gstack-source <path>]    Build pinned trial/full images and capture codex debug prompt-input",
  "  stage0 --out <dir> [options]                    Run live Stage-0 calibration smoke (4 tasks x 2 arms)",
  "  aa --out <dir> [options]                        Run live identical-run same-SHA A/A noise measurement on bare",
  "  verify-bundle --dir <dir> [--json]              Verify SHA256SUMS, size <= 95 MiB, zero secrets, and JSONL validity",
  "  verify-aa --path <dir-or-summary> [--json]      Verify an off-host live A/A evidence bundle",
  "  select-real-history --repos-root <dir> --sandbox-image <img-tag> [--json] Run sandboxed offline SZZ/clean scanner",
  "",
  "Stage-0 options:",
  "  --out <dir>                              Fresh output directory for run artifacts (required)",
  "  --suite <harder|compact|real-history>    Calibration task suite (default: harder)",
  "  --real-tasks-dir <dir>                   External SHA-256-verified real-history task pack directory (required with --suite real-history)",
  "  --arm <full|installed-passive|bare-retry>  Candidate arm paired against bare (default: full)",
  "  --retry-budget-usd <num>     Optional matched USD retry budget for --arm bare-retry",
  "  --gstack-source <path>       Optional local gstack checkout for arm image build",
  "  --tasks <id1,id2,...>        Explicit subset of Stage-0 calibration task IDs (matches --suite when given)",
  "  --seed <int>                 Interleaved arm order PRNG seed (default: 20261213)",
  "  --timeout-sec <int>          Per-trial container timeout in seconds (>= 30, default: 720)",
  "  --aa-noise-evidence <path>   Verified A/A bundle directory or aa-summary.json for Gate 3 (mutually exclusive)",
  "  --run-live-aa                Run identical bare repeat trials for the selected tasks inside <out>/aa-noise/",
  "  --aa-noise-delta <num>       Explicit measured Gate-3 A/A noise delta (mutually exclusive; omitting all Gate-3 inputs fails closed)",
  "  --aa-noise-method <str>      Method label for explicit Gate-3 A/A noise delta",
  "",
  "A/A options:",
  "  --out <dir>                  Fresh output directory for live A/A artifacts (required)",
  "  --baseline-stage0 <dir>      Prior Stage-0 bundle whose bare pass serves as Pass 1 (runs Pass 2 only)",
  "  --suite <harder|compact|real-history>    Calibration task suite (default: harder)",
  "  --real-tasks-dir <dir>                   External SHA-256-verified real-history task pack directory (required with --suite real-history)",
  "  --tasks <id1,id2,...>        Explicit subset of Stage-0 calibration task IDs",
  "  --gstack-source <path>       Optional local gstack checkout for arm image build",
  "  --timeout-sec <int>          Per-trial container timeout in seconds (>= 30, default: 720)",
  "",
  "Pinned runtime: " +
    LIVE_CODEX_PIN.model_id +
    " ONLY in Codex CLI " +
    LIVE_CODEX_PIN.codex_version +
    " (effort=" +
    LIVE_CODEX_PIN.reasoning_effort +
    ").",
].join("\n");

function parseFlag(argv: readonly string[], flag: string): { present: boolean; value?: string; error?: string } {
  const idx = argv.indexOf(flag);
  if (idx < 0) return { present: false };
  const val = argv[idx + 1];
  if (val === undefined || val.trim().length === 0 || val.startsWith("--")) {
    return { present: true, error: "E_USAGE " + flag + " requires a non-empty value" };
  }
  return { present: true, value: val };
}

/** Maps thrown runner errors into a structured stderr line starting with its reason code and registry-aligned exit code. */
export function mapCliError(err: unknown): { code: string; message: string; exitCode: number } {
  const raw = err instanceof Error ? err.message : String(err);
  const m = /^(E_[A-Z0-9_]+)\b[:\s-]*(.*)$/s.exec(raw.trim());
  const code = m?.[1] ?? "E_INTERNAL";
  const rest = m ? m[2]!.trim() : raw.trim();
  const message = rest ? code + " " + rest : code;
  if (isReasonCode(code)) {
    const info = CODES[code];
    return { code, message, exitCode: info.exit ?? 2 };
  }
  return { code, message, exitCode: 2 };
}

/** Computes the CLI exit code for stage0: enforces v3_verdict on real-history, v2_verdict on harder, and legacy automated_verdict on compact. */
export function stage0ExitCode(
  gates: { automated_verdict: string; v2_verdict?: string; v3_verdict?: string },
  suite: "harder" | "compact" | "real-history",
): number {
  if (suite === "real-history") {
    return gates.v3_verdict === "STAGE0_V3_AUTO_GATES_PASS_PENDING_HAND_CHECK" ? 0 : 1;
  }
  if (suite === "harder") {
    return gates.v2_verdict === "STAGE0_V2_AUTO_GATES_PASS_PENDING_HAND_CHECK" ? 0 : 1;
  }
  return gates.automated_verdict === "STAGE0_AUTO_GATES_PASS_PENDING_HAND_CHECK" ? 0 : 1;
}

function resolveSelectedTasks(
  suiteVal: string | undefined,
  tasksVal: string | undefined,
  realTasksDir?: string,
): { tasks?: readonly Stage0CalibrationTask[]; error?: string } {
  if (realTasksDir && suiteVal !== "real-history") {
    return { error: "E_USAGE --real-tasks-dir requires --suite real-history" };
  }
  let baseSuite: readonly Stage0CalibrationTask[] = STAGE0_HARDER_CALIBRATION_TASKS;
  if (suiteVal !== undefined) {
    if (suiteVal === "harder") baseSuite = STAGE0_HARDER_CALIBRATION_TASKS;
    else if (suiteVal === "compact") baseSuite = STAGE0_CALIBRATION_TASKS;
    else if (suiteVal === "real-history") {
      if (!realTasksDir) {
        return { error: "E_USAGE --suite real-history requires --real-tasks-dir <dir>" };
      }
      try {
        baseSuite = loadRealHistoryTaskBundle(realTasksDir).tasks;
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    } else {
      return { error: "E_USAGE unknown --suite: " + suiteVal + " (expected harder, compact, or real-history)" };
    }
  }
  if (!tasksVal) return { tasks: baseSuite };
  const wanted = tasksVal
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const pool = suiteVal !== undefined ? baseSuite : ALL_STAGE0_TASKS;
  const byId = new Map(pool.map((t) => [t.task_id, t]));
  const unknown = wanted.filter((id) => !byId.has(id));
  if (wanted.length === 0 || unknown.length > 0) {
    return {
      error: "E_USAGE unknown or empty Stage-0 --tasks: " + (unknown.length > 0 ? unknown.join(", ") : tasksVal),
    };
  }
  const seen = new Set<string>();
  const picked: Stage0CalibrationTask[] = [];
  for (const id of wanted) {
    if (!seen.has(id)) {
      seen.add(id);
      picked.push(byId.get(id)!);
    }
  }
  return { tasks: picked };
}

export async function main(argv: string[]): Promise<number> {
  const sub = argv[0];
  if (!sub || sub === "--help" || sub === "-h") {
    process.stdout.write(HELP + "\n");
    return 0;
  }
  const asJson = argv.includes("--json");

  if (sub === "selftest") {
    const report = runShippingEffectivenessSelftest();
    if (asJson) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else {
      process.stdout.write("shipping-eff selftest: " + report.passed_count + "/" + report.total_count + " passed\n");
      for (const c of report.checks) {
        if (!c.passed) process.stderr.write("E_RIG_RED failed check: " + c.id + " (" + c.detail + ")\n");
      }
    }
    return report.ok ? 0 : 2;
  }

  if (sub === "preflight") {
    const probe = await runAstraPreflightProbe();
    if (asJson) {
      process.stdout.write(JSON.stringify(probe, null, 2) + "\n");
    } else {
      process.stdout.write(
        "shipping-eff preflight: " +
          probe.verdict +
          " requested=" +
          probe.requested_model +
          " returned=" +
          String(probe.returned_model) +
          " status=" +
          String(probe.status) +
          " (" +
          probe.detail +
          ")\n",
      );
    }
    return probe.ok ? 0 : 3;
  }

  if (sub === "capture") {
    const outFlag = parseFlag(argv, "--out");
    if (outFlag.error || !outFlag.value) {
      process.stderr.write((outFlag.error ?? "E_USAGE capture requires --out <dir>") + "\n");
      return 2;
    }
    const sourceFlag = parseFlag(argv, "--gstack-source");
    if (sourceFlag.error) {
      process.stderr.write(sourceFlag.error + "\n");
      return 2;
    }
    try {
      const prepared = await prepareCodexArms({ outDir: resolve(outFlag.value), gstackSource: sourceFlag.value });
      process.stdout.write(JSON.stringify(prepared, null, 2) + "\n");
      return 0;
    } catch (err) {
      const mapped = mapCliError(err);
      process.stderr.write(mapped.message + "\n");
      return mapped.exitCode;
    }
  }

  if (sub === "stage0") {
    if (argv.includes("--skip-preflight")) {
      process.stderr.write("E_USAGE --skip-preflight is disallowed; live Stage-0 always runs the 1-call API preflight\n");
      return 2;
    }
    const outFlag = parseFlag(argv, "--out");
    if (outFlag.error || !outFlag.value) {
      process.stderr.write((outFlag.error ?? "E_USAGE stage0 requires --out <dir>") + "\n");
      return 2;
    }
    const suiteFlag = parseFlag(argv, "--suite");
    const realTasksFlag = parseFlag(argv, "--real-tasks-dir");
    const armFlag = parseFlag(argv, "--arm");
    const retryBudgetFlag = parseFlag(argv, "--retry-budget-usd");
    const sourceFlag = parseFlag(argv, "--gstack-source");
    const tasksFlag = parseFlag(argv, "--tasks");
    const seedFlag = parseFlag(argv, "--seed");
    const timeoutFlag = parseFlag(argv, "--timeout-sec");
    const aaEvidenceFlag = parseFlag(argv, "--aa-noise-evidence");
    const aaDeltaFlag = parseFlag(argv, "--aa-noise-delta");
    const aaMethodFlag = parseFlag(argv, "--aa-noise-method");
    const runLiveAA = argv.includes("--run-live-aa");
    for (const f of [
      suiteFlag,
      realTasksFlag,
      armFlag,
      retryBudgetFlag,
      sourceFlag,
      tasksFlag,
      seedFlag,
      timeoutFlag,
      aaEvidenceFlag,
      aaDeltaFlag,
      aaMethodFlag,
    ]) {
      if (f.error) {
        process.stderr.write(f.error + "\n");
        return 2;
      }
    }

    let candidateArm: LiveExecutionArmId = "full";
    if (armFlag.value) {
      if (armFlag.value !== "full" && armFlag.value !== "installed-passive" && armFlag.value !== "bare-retry") {
        process.stderr.write("E_USAGE unsupported --arm: " + armFlag.value + " (expected full, installed-passive, or bare-retry)\n");
        return 2;
      }
      candidateArm = armFlag.value;
    }

    const picked = resolveSelectedTasks(suiteFlag.value, tasksFlag.value, realTasksFlag.value);
    if (picked.error || !picked.tasks) {
      process.stderr.write((picked.error ?? "E_USAGE invalid task selection") + "\n");
      return 2;
    }

    const seed = seedFlag.value !== undefined ? Number(seedFlag.value) : 20261213;
    if (!Number.isSafeInteger(seed)) {
      process.stderr.write("E_USAGE --seed must be a safe integer\n");
      return 2;
    }
    const timeoutMs = timeoutFlag.value !== undefined ? Number(timeoutFlag.value) * 1000 : undefined;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 30_000)) {
      process.stderr.write("E_USAGE --timeout-sec must be >= 30\n");
      return 2;
    }
    const retryBudgetUsd =
      retryBudgetFlag.value !== undefined ? Number(retryBudgetFlag.value) : undefined;
    if (retryBudgetUsd !== undefined && (!Number.isFinite(retryBudgetUsd) || retryBudgetUsd <= 0)) {
      process.stderr.write("E_USAGE --retry-budget-usd must be a positive finite number\n");
      return 2;
    }
    const aaNoiseDelta =
      aaDeltaFlag.value !== undefined && aaDeltaFlag.value.trim().length > 0 ? Number(aaDeltaFlag.value) : undefined;
    if (aaNoiseDelta !== undefined && (!Number.isFinite(aaNoiseDelta) || aaNoiseDelta < 0)) {
      process.stderr.write("E_USAGE --aa-noise-delta must be a non-negative finite number\n");
      return 2;
    }
    const selectedGate3Sources = [
      runLiveAA ? "--run-live-aa" : null,
      aaEvidenceFlag.value ? "--aa-noise-evidence" : null,
      aaNoiseDelta !== undefined ? "--aa-noise-delta" : null,
    ].filter(Boolean);
    if (selectedGate3Sources.length > 1) {
      process.stderr.write(
        "E_USAGE conflicting Gate-3 A/A flags: " + selectedGate3Sources.join(" and ") + " cannot be combined\n",
      );
      return 2;
    }

    try {
      const report = await runLiveShippingStage0({
        outDir: resolve(outFlag.value),
        gstackSource: sourceFlag.value,
        tasks: picked.tasks,
        candidateArm,
        retryBudgetUsd,
        seed,
        timeoutMs,
        aaNoiseDelta,
        aaNoiseMethod: aaMethodFlag.value,
        aaNoiseEvidencePath: aaEvidenceFlag.value,
        runLiveAA,
      });
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      writeSha256Sums(resolve(outFlag.value));
      const resolvedSuite: "harder" | "compact" | "real-history" =
        suiteFlag.value === "real-history"
          ? "real-history"
          : suiteFlag.value === "compact"
            ? "compact"
            : "harder";
      return stage0ExitCode(report.gates, resolvedSuite);
    } catch (err) {
      const mapped = mapCliError(err);
      process.stderr.write(mapped.message + "\n");
      return mapped.exitCode;
    }
  }

  if (sub === "aa") {
    const outFlag = parseFlag(argv, "--out");
    if (outFlag.error || !outFlag.value) {
      process.stderr.write((outFlag.error ?? "E_USAGE aa requires --out <dir>") + "\n");
      return 2;
    }
    const baselineFlag = parseFlag(argv, "--baseline-stage0");
    const suiteFlag = parseFlag(argv, "--suite");
    const realTasksFlag = parseFlag(argv, "--real-tasks-dir");
    const tasksFlag = parseFlag(argv, "--tasks");
    const sourceFlag = parseFlag(argv, "--gstack-source");
    const timeoutFlag = parseFlag(argv, "--timeout-sec");
    for (const f of [baselineFlag, suiteFlag, realTasksFlag, tasksFlag, sourceFlag, timeoutFlag]) {
      if (f.error) {
        process.stderr.write(f.error + "\n");
        return 2;
      }
    }
    const picked = resolveSelectedTasks(suiteFlag.value, tasksFlag.value, realTasksFlag.value);
    if (picked.error || !picked.tasks) {
      process.stderr.write((picked.error ?? "E_USAGE invalid task selection") + "\n");
      return 2;
    }
    const timeoutMs = timeoutFlag.value !== undefined ? Number(timeoutFlag.value) * 1000 : undefined;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 30_000)) {
      process.stderr.write("E_USAGE --timeout-sec must be >= 30\n");
      return 2;
    }
    try {
      const report = await runLiveShippingAA({
        outDir: resolve(outFlag.value),
        baselineStage0Dir: baselineFlag.value,
        gstackSource: sourceFlag.value,
        tasks: picked.tasks,
        timeoutMs,
      });
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      return report.gate3_passed ? 0 : 1;
    } catch (err) {
      const mapped = mapCliError(err);
      process.stderr.write(mapped.message + "\n");
      return mapped.exitCode;
    }
  }

  if (sub === "verify-bundle") {
    const dirFlag = parseFlag(argv, "--dir");
    if (dirFlag.error || !dirFlag.value) {
      process.stderr.write((dirFlag.error ?? "E_USAGE verify-bundle requires --dir <dir>") + "\n");
      return 2;
    }
    const res = verifyStage0Bundle(resolve(dirFlag.value));
    if (asJson) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else {
      process.stdout.write(
        "shipping-eff verify-bundle: " +
          (res.ok ? "OK" : "FAILED") +
          " files=" +
          res.checksum_count +
          " sessions=" +
          res.sessions_count +
          " bytes=" +
          res.total_bytes +
          "\n",
      );
      for (const e of res.errors) process.stderr.write("E_VERIFIER " + e + "\n");
    }
    return res.ok ? 0 : 2;
  }

  if (sub === "verify-aa") {
    const pathFlag = parseFlag(argv, "--path");
    if (pathFlag.error || !pathFlag.value) {
      process.stderr.write((pathFlag.error ?? "E_USAGE verify-aa requires --path <dir-or-summary>") + "\n");
      return 2;
    }
    const res = verifyAAEvidenceBundle(resolve(pathFlag.value));
    if (asJson) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else {
      process.stdout.write(
        "shipping-eff verify-aa: " +
          (res.ok ? "OK" : "FAILED") +
          " delta=" +
          String(res.aa_noise_delta) +
          " sha256=" +
          String(res.evidence_sha256) +
          "\n",
      );
      for (const e of res.errors) process.stderr.write("E_VERIFIER " + e + "\n");
    }
    return res.ok ? 0 : 2;
  }

  if (sub === "select-real-history") {
    const rootFlag = parseFlag(argv, "--repos-root");
    if (rootFlag.error || !rootFlag.value) {
      process.stderr.write((rootFlag.error ?? "E_USAGE select-real-history requires --repos-root <dir>") + "\n");
      return 2;
    }
    const imageFlag = parseFlag(argv, "--sandbox-image");
    if (imageFlag.error || !imageFlag.value || !isSafeDockerImageRef(imageFlag.value)) {
      process.stderr.write(
        (imageFlag.error ?? "E_USAGE select-real-history requires a valid --sandbox-image <docker-image>") + "\n",
      );
      return 2;
    }
    try {
      const rootDir = resolve(rootFlag.value);
      const scans = [];
      for (const entry of readdirSync(rootDir).sort()) {
        const abs = join(rootDir, entry);
        const st = lstatSync(abs);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        scans.push(
          selectRealHistoryCandidatesFromRepo(abs, {
            sourceRepo: entry,
            sandboxImage: imageFlag.value,
          }),
        );
      }
      if (asJson) {
        process.stdout.write(JSON.stringify(scans, null, 2) + "\n");
      } else {
        for (const s of scans) {
          process.stdout.write(
            s.source_repo +
              ": eligible=" +
              String(s.eligible_repo) +
              " defective=" +
              String(s.defective_candidates.length) +
              " clean=" +
              String(s.clean_candidates.length) +
              (s.rejection_reason ? " (" + s.rejection_reason + ")" : "") +
              "\n",
          );
        }
      }
      return 0;
    } catch (err) {
      const mapped = mapCliError(err);
      process.stderr.write(mapped.message + "\n");
      return mapped.exitCode;
    }
  }

  process.stderr.write("E_USAGE unknown shipping-eff subcommand: " + sub + "\n");
  return 2;
}
