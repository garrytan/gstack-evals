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
  "Pinned runtime: " + LIVE_CODEX_PIN.model_id + " ONLY in Codex CLI " + LIVE_CODEX_PIN.codex_version + " (effort=" + LIVE_CODEX_PIN.reasoning_effort + ").",
].join("\n");

function parseFlag(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx < 0 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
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
        if (!c.passed) process.stderr.write("E_PREFLIGHT_SELFTEST failed check: " + c.id + " (" + c.detail + ")\n");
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
    const outDir = parseFlag(argv, "--out");
    if (!outDir) {
      process.stderr.write("E_USAGE capture requires --out <dir>\n");
      return 2;
    }
    const gstackSource = parseFlag(argv, "--gstack-source");
    const prepared = await prepareCodexArms({ outDir: resolve(outDir), gstackSource });
    process.stdout.write(JSON.stringify(prepared, null, 2) + "\n");
    return 0;
  }

  if (sub === "stage0") {
    const outDir = parseFlag(argv, "--out");
    if (!outDir) {
      process.stderr.write("E_USAGE stage0 requires --out <dir>\n");
      return 2;
    }
    const gstackSource = parseFlag(argv, "--gstack-source");
    const tasksArg = parseFlag(argv, "--tasks");
    const seedArg = parseFlag(argv, "--seed");
    const timeoutSecArg = parseFlag(argv, "--timeout-sec");
    const skipPreflight = argv.includes("--skip-preflight");

    let selectedTasks = STAGE0_CALIBRATION_TASKS;
    if (tasksArg) {
      const wanted = new Set(tasksArg.split(",").map((s) => s.trim()).filter(Boolean));
      selectedTasks = STAGE0_CALIBRATION_TASKS.filter((t) => wanted.has(t.task_id));
      if (selectedTasks.length === 0) {
        process.stderr.write("E_USAGE no Stage-0 tasks matched --tasks " + tasksArg + "\n");
        return 2;
      }
    }
    const seed = seedArg !== undefined ? Number(seedArg) : 20261213;
    if (!Number.isSafeInteger(seed)) {
      process.stderr.write("E_USAGE --seed must be a safe integer\n");
      return 2;
    }
    const timeoutMs = timeoutSecArg !== undefined ? Number(timeoutSecArg) * 1000 : undefined;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 30_000)) {
      process.stderr.write("E_USAGE --timeout-sec must be >= 30\n");
      return 2;
    }

    const report = await runLiveShippingStage0({
      outDir: resolve(outDir),
      gstackSource,
      tasks: selectedTasks,
      seed,
      timeoutMs,
      skipPreflight,
    });
    writeSha256Sums(resolve(outDir));
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return report.gates.automated_verdict === "STAGE0_AUTO_GATES_PASS_PENDING_HAND_CHECK" ? 0 : 1;
  }

  if (sub === "verify-bundle") {
    const dir = parseFlag(argv, "--dir");
    if (!dir) {
      process.stderr.write("E_USAGE verify-bundle requires --dir <dir>\n");
      return 2;
    }
    const res = verifyStage0Bundle(resolve(dir));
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
      for (const e of res.errors) process.stderr.write("E_USAGE " + e + "\n");
    }
    return res.ok ? 0 : 1;
  }

  process.stderr.write("E_USAGE unknown shipping-eff subcommand: " + sub + "\n");
  return 2;
}
