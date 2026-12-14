// Copyright (c) 2026 Garry Tan. MIT License.
// CLI for review-calibration: selftest, quote, verify-prompts, preflight, audit-cohort, run-wave, verify-bundle.

import { readFileSync } from "node:fs";
import type { CommandMain } from "../../types.ts";
import {
  ARM_EXECUTION_SPECS,
  WAVE0_STAGE0_ARMS,
  runCalibrationWave,
  runThreeProviderPreflight,
  sealCustodyBundle,
  verifyAndLoadPromptBundle,
  verifyCohortSnapshots,
  verifyCustodyBundle,
  type SealedCohortSpec,
} from "./live-runner.ts";
import { computeMarginalUsdQuote } from "./quote.ts";
import { runCalibrationSelftest } from "./selftest.ts";
import type { ArmId } from "./types.ts";

function usage(): string {
  return [
    "gstack-evals review-cal <subcommand> [options]",
    "",
    "Subcommands:",
    "  selftest                                             Run keyless planted-bug selftest ($0 API)",
    "  quote                                                Print live pricing quotes for Stage-0, Calibration, and Unseen",
    "  verify-prompts --prompts <tarball-or-dir>            Verify pinned prompt .md SHA-256 digests",
    "  preflight                                            Run 3-provider 1-call API preflight (Astra, Opus, Neon ZDR)",
    "  audit-cohort --cohort <file> --repos <dir>           Audit cohort manifest and local snapshot containment",
    "  run-wave --cohort <file> --repos <dir> --prompts <p> --out <dir> [options]",
    "                                                       Execute a live calibration wave inside Docker + MeteringProxy",
    "  seal-bundle --dir <dir>                              Write SHA256SUMS and scan bundle for secret leaks",
    "  verify-bundle --dir <dir>                            Verify bundle SHA256SUMS and secret hygiene",
  ].join("\n");
}

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

function getFlag(argv: string[], flag: string): string | null {
  const idx = argv.indexOf(flag);
  if (idx < 0 || idx + 1 >= argv.length) return null;
  return argv[idx + 1] ?? null;
}

function parsePositiveNumberFlag(argv: string[], flag: string): number | undefined {
  const idx = argv.indexOf(flag);
  if (idx < 0) return undefined;
  const raw = argv[idx + 1];
  if (raw === undefined || !raw.trim()) {
    throw new UsageError("E_USAGE " + flag + " requires a positive finite number");
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new UsageError("E_USAGE invalid " + flag + " value " + JSON.stringify(raw) + ": expected positive finite number");
  }
  return n;
}

function parsePositiveIntFlag(argv: string[], flag: string): number | undefined {
  const n = parsePositiveNumberFlag(argv, flag);
  if (n === undefined) return undefined;
  if (!Number.isInteger(n)) {
    throw new UsageError("E_USAGE invalid " + flag + " value " + String(n) + ": expected positive integer");
  }
  return n;
}

function parseArmsFlag(argv: string[]): readonly ArmId[] {
  const idx = argv.indexOf("--arms");
  if (idx < 0) return WAVE0_STAGE0_ARMS;
  const raw = argv[idx + 1];
  if (raw === undefined || !raw.trim() || raw.startsWith("--")) {
    throw new UsageError("E_USAGE --arms requires a comma-separated list of arm_ids");
  }
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length === 0) {
    throw new UsageError("E_USAGE --arms must list at least one arm_id");
  }
  const seen = new Set<string>();
  for (const a of list) {
    if (!Object.hasOwn(ARM_EXECUTION_SPECS, a)) {
      throw new UsageError("E_USAGE unknown arm_id " + JSON.stringify(a));
    }
    if (seen.has(a)) {
      throw new UsageError("E_USAGE duplicate arm_id " + JSON.stringify(a));
    }
    seen.add(a);
  }
  return list as ArmId[];
}

export const main: CommandMain = async (argv) => {
  const [sub, ...rest] = argv;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    console.log(usage());
    return 0;
  }

  if (sub === "selftest") {
    const report = runCalibrationSelftest();
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }

  if (sub === "quote") {
    console.log(JSON.stringify(computeMarginalUsdQuote(), null, 2));
    return 0;
  }

  if (sub === "verify-prompts") {
    const promptsPath = getFlag(rest, "--prompts");
    if (!promptsPath) {
      console.error("E_USAGE missing --prompts <tarball-or-dir>");
      return 2;
    }
    const verified = verifyAndLoadPromptBundle(promptsPath);
    console.log(
      JSON.stringify(
        {
          verified: verified.verified,
          source_path: verified.source_path,
          tarball_sha256: verified.tarball_sha256,
          manifest_file_sha256: verified.manifest_file_sha256,
          canonical_manifest_sha256: verified.canonical_manifest_sha256,
          variants: Object.fromEntries(
            Object.entries(verified.prompts).map(([k, v]) => [k, { sha256: v.sha256, bytes: v.bytes, lines: v.lines }]),
          ),
        },
        null,
        2,
      ),
    );
    return 0;
  }

  if (sub === "preflight") {
    const report = await runThreeProviderPreflight();
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }

  if (sub === "audit-cohort") {
    const cohortPath = getFlag(rest, "--cohort");
    const reposDir = getFlag(rest, "--repos");
    if (!cohortPath || !reposDir) {
      console.error("E_USAGE missing --cohort <file> or --repos <dir>");
      return 2;
    }
    const spec = JSON.parse(readFileSync(cohortPath, "utf8")) as SealedCohortSpec;
    const audit = verifyCohortSnapshots(spec, reposDir);
    console.log(JSON.stringify(audit, null, 2));
    return audit.ok ? 0 : 1;
  }

  if (sub === "run-wave") {
    const cohortPath = getFlag(rest, "--cohort");
    const reposDir = getFlag(rest, "--repos");
    const promptsPath = getFlag(rest, "--prompts");
    const outDir = getFlag(rest, "--out");
    if (!cohortPath || !reposDir || !promptsPath || !outDir) {
      console.error("E_USAGE missing one of --cohort, --repos, --prompts, --out");
      return 2;
    }
    let spec: SealedCohortSpec;
    let arms: readonly ArmId[];
    let budgetAllowanceUsd: number | undefined;
    let stage0BudgetCapUsd: number | undefined;
    let perSessionAllowanceUsd: number | undefined;
    let sessionTimeoutMs: number | undefined;
    let concurrency: number | undefined;
    try {
      spec = JSON.parse(readFileSync(cohortPath, "utf8")) as SealedCohortSpec;
      arms = parseArmsFlag(rest);
      budgetAllowanceUsd = parsePositiveNumberFlag(rest, "--budget");
      stage0BudgetCapUsd = parsePositiveNumberFlag(rest, "--stage0-cap");
      perSessionAllowanceUsd = parsePositiveNumberFlag(rest, "--per-session-budget");
      sessionTimeoutMs = parsePositiveIntFlag(rest, "--timeout-ms");
      concurrency = parsePositiveIntFlag(rest, "--concurrency");
    } catch (err) {
      if (err instanceof UsageError) {
        console.error(err.message);
        return 2;
      }
      throw err;
    }
    const gstackSource = getFlag(rest, "--gstack-source") ?? undefined;
    const gstackCommit = getFlag(rest, "--gstack-commit") ?? undefined;
    const resume = rest.includes("--resume");

    const result = await runCalibrationWave({
      cohort: spec,
      reposDir,
      promptBundlePath: promptsPath,
      outDir,
      arms,
      gstackSource,
      gstackCommit,
      budgetAllowanceUsd,
      stage0BudgetCapUsd,
      perSessionAllowanceUsd,
      sessionTimeoutMs,
      concurrency,
      resume,
    });
    console.log(
      JSON.stringify(
        {
          run_id: result.run_id,
          out_dir: result.out_dir,
          stage0_gates: result.stage0_gates,
          total_spent_usd: result.journal.total_spent_usd,
          preflight_usd: result.preflight.total_estimated_usd,
        },
        null,
        2,
      ),
    );
    return result.stage0_gates.ok ? 0 : 1;
  }

  if (sub === "seal-bundle") {
    const dir = getFlag(rest, "--dir");
    if (!dir) {
      console.error("E_USAGE missing --dir <dir>");
      return 2;
    }
    const res = sealCustodyBundle(dir);
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }

  if (sub === "verify-bundle") {
    const dir = getFlag(rest, "--dir");
    if (!dir) {
      console.error("E_USAGE missing --dir <dir>");
      return 2;
    }
    const res = verifyCustodyBundle(dir);
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }

  console.error("E_USAGE unknown review-cal subcommand " + JSON.stringify(sub));
  return 2;
};

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
