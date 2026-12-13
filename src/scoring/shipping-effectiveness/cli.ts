// Copyright (c) 2026 Garry Tan. MIT License.
// CLI entry for end-to-end shipping effectiveness on pinned openai/gpt-6.3-astra in Codex CLI 0.170.0.
import { resolve } from "node:path";
import {
  LIVE_CODEX_PIN,
  prepareCodexArms,
  runAstraPreflightProbe,
  runLiveShippingStage0,
  verifyStage0Bundle,
  writeSha256Sums,
} from "./live-runner.ts";
import { runShippingEffectivenessSelftest } from "./selftest.ts";
import { STAGE0_CALIBRATION_TASKS } from "./stage0-tasks.ts";

const HELP = [
  "Usage: gstack-evals shipping-eff <subcommand> [options]",
  "",
  "Subcommands:",
  "  selftest [--json]                               Run 16-check keyless planted-bug selftest ($0 API)",
  "  preflight [--json]                              Run 1-call live openai/gpt-6.3-astra API preflight",
  "  capture --out <dir> [--gstack-source <path>]    Build pinned trial/full images and capture codex debug prompt-input",
  "  stage0 --out <dir> [options]                    Run live Stage-0 calibration smoke (4 tasks x 2 arms)",
  "  verify-bundle --dir <dir> [--json]              Verify SHA256SUMS, size <= 95 MiB, zero secrets, and JSONL validity",
  "",
  "Stage-0 options:",
  "  --out <dir>                Fresh output directory for run artifacts (required)",
  "  --gstack-source <path>     Optional local gstack checkout for arm image build",
  "  --tasks <id1,id2,...>      Subset of Stage-0 calibration task IDs",
  "  --seed <int>               Interleaved arm order PRNG seed (default: 20261213)",
  "  --timeout-sec <int>        Per-trial container timeout in seconds (>= 30, default: 720)",
  "  --aa-noise-delta <num>     Optional measured Gate-3 A/A noise delta (omitting fails Gate 3 closed)",
  "  --aa-noise-method <str>    Method label for measured Gate-3 A/A noise delta",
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
    return report.ok ? 0 : 1;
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
    const prepared = await prepareCodexArms({ outDir: resolve(outFlag.value), gstackSource: sourceFlag.value });
    process.stdout.write(JSON.stringify(prepared, null, 2) + "\n");
    return 0;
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
    const sourceFlag = parseFlag(argv, "--gstack-source");
    const tasksFlag = parseFlag(argv, "--tasks");
    const seedFlag = parseFlag(argv, "--seed");
    const timeoutFlag = parseFlag(argv, "--timeout-sec");
    const aaDeltaFlag = parseFlag(argv, "--aa-noise-delta");
    const aaMethodFlag = parseFlag(argv, "--aa-noise-method");
    for (const f of [sourceFlag, tasksFlag, seedFlag, timeoutFlag, aaDeltaFlag, aaMethodFlag]) {
      if (f.error) {
        process.stderr.write(f.error + "\n");
        return 2;
      }
    }

    let selectedTasks = STAGE0_CALIBRATION_TASKS;
    if (tasksFlag.value) {
      const wanted = tasksFlag.value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const validIds = new Set(STAGE0_CALIBRATION_TASKS.map((t) => t.task_id));
      const unknown = wanted.filter((id) => !validIds.has(id));
      if (wanted.length === 0 || unknown.length > 0) {
        process.stderr.write(
          "E_USAGE unknown or empty Stage-0 --tasks: " + (unknown.length > 0 ? unknown.join(", ") : tasksFlag.value) + "\n",
        );
        return 2;
      }
      const wantedSet = new Set(wanted);
      selectedTasks = STAGE0_CALIBRATION_TASKS.filter((t) => wantedSet.has(t.task_id));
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
    const aaNoiseDelta = aaDeltaFlag.value !== undefined && aaDeltaFlag.value.trim().length > 0 ? Number(aaDeltaFlag.value) : undefined;
    if (aaNoiseDelta !== undefined && (!Number.isFinite(aaNoiseDelta) || aaNoiseDelta < 0)) {
      process.stderr.write("E_USAGE --aa-noise-delta must be a non-negative finite number\n");
      return 2;
    }

    const report = await runLiveShippingStage0({
      outDir: resolve(outFlag.value),
      gstackSource: sourceFlag.value,
      tasks: selectedTasks,
      seed,
      timeoutMs,
      aaNoiseDelta,
      aaNoiseMethod: aaMethodFlag.value,
    });
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    try {
      writeSha256Sums(resolve(outFlag.value));
    } catch (err) {
      process.stderr.write("E_VERIFIER failed to write SHA256SUMS: " + (err instanceof Error ? err.message : String(err)) + "\n");
      return 1;
    }
    return report.gates.automated_verdict === "STAGE0_AUTO_GATES_PASS_PENDING_HAND_CHECK" ? 0 : 1;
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
    return res.ok ? 0 : 1;
  }

  process.stderr.write("E_USAGE unknown shipping-eff subcommand: " + sub + "\n");
  return 2;
}
