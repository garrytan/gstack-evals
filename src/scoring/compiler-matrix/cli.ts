// Copyright (c) 2026 Garry Tan. MIT License.
// CLI entry point for the GStack-as-a-Compiler matched 3x5 /review matrix runner.

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { REPO_ROOT } from "../../cli.ts";
import { LocalLedger } from "../../runner/ledger/local.ts";
import { buildTrialImage, checkImagePin } from "../../trial/image.ts";
import {
  DEFAULT_PER_SESSION_ALLOWANCE_USD,
  DEFAULT_STAGE0_CONCURRENCY,
  STAGE0_STRICT_HARD_CAP_USD,
  ensureCompilerMatrixImages,
  evaluateCompilerStage0Gates,
  reconcileExactlyOnceExposure,
  reconcileProxyJournalByMeter,
  runCompilerMatrixStage0,
  runMeteredThreeProviderPreflight,
  sealCustodyBundle,
  validateBudgetInputs,
  verifyCustodyBundle,
  type LiveCohortBundleFile,
  type PersistedSessionRecord,
} from "./live-runner.ts";
import { computeCompilerMatrixQuote } from "./quote.ts";
import { runCompilerMatrixSelftest } from "./selftest.ts";

function usage(): string {
  return [
    "Usage: gstack-evals compiler-3x5 <subcommand> [options]",
    "",
    "Subcommands:",
    "  selftest                 Run the 20-check keyless planted-bug selftest ($0 API).",
    "  quote                    Compute the exact observational USD quote from prices.ts ($0 API).",
    "  preflight                Run 1-call-per-provider metered preflight through MeteringProxy.",
    "  stage0                   Run the security-hardened live Stage-0 smoke within the all-inclusive cap.",
    "  reconcile                Reconcile an existing run directory ledger, journals, exposure, and Stage-0 gates ($0 API).",
    "  seal                     Seal a custody bundle directory with secret scan and SHA256SUMS.",
    "  verify                   Verify every digest in a sealed custody bundle SHA256SUMS.",
    "",
    "Common options:",
    "  --json                   Emit machine-readable JSON.",
    "  --budget <usd>           All-inclusive hard cap in USD (default: 23.12).",
    "  --allowance <usd>        Per-session allowance in USD (default: 4.00, min: 3.50).",
    "  --run-dir <dir>          Output directory for ledger, journals, and session records.",
    "  --cohort <file>          Path to LiveCohortBundleFile JSON.",
    "  --repos-root <dir>       Directory holding prepared read-only PR repository checkouts.",
    "  --manifest <file>        Path to frozen candidate-manifest.json.",
    "  --tarball <file>         Path to frozen prompt tarball.",
    "  --gstack-source <dir>    Additional local git checkout containing the pinned gstack baseline commit.",
    "  --concurrency <n>        Concurrent sessions (default: 2, max: 4).",
    "  --timeout-s <sec>        Per-session timeout in seconds (default: 240).",
    "  --resume                 Resume completed sessions in --run-dir under the same shared ledger.",
    "  --skip-preflight         Skip preflight when already verified in the same run directory.",
    "  --bundle <dir>           Custody bundle directory for seal/verify.",
  ].join("\n");
}

interface ParsedArgs {
  subcommand: string;
  flags: Map<string, string[]>;
  booleans: Set<string>;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const subcommand = argv[0] ?? "";
  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();
  const boolNames = new Set(["--json", "--resume", "--skip-preflight", "--help", "-h"]);
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (boolNames.has(arg)) {
      booleans.add(arg);
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        const k = arg.slice(0, eq);
        const v = arg.slice(eq + 1);
        flags.set(k, [...(flags.get(k) ?? []), v]);
      } else {
        const val = argv[i + 1];
        if (val === undefined || val.startsWith("--")) {
          throw new Error("E_USAGE: missing value for " + arg);
        }
        flags.set(arg, [...(flags.get(arg) ?? []), val]);
        i++;
      }
    } else {
      throw new Error("E_USAGE: unexpected positional argument " + arg);
    }
  }
  return { subcommand, flags, booleans };
}

function getOne(flags: Map<string, string[]>, key: string): string | undefined {
  const vals = flags.get(key);
  return vals && vals.length > 0 ? vals[vals.length - 1] : undefined;
}

function requireOne(flags: Map<string, string[]>, key: string): string {
  const v = getOne(flags, key);
  if (!v) throw new Error("E_USAGE: required option " + key + " is missing");
  return v;
}

function parseNum(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error("E_USAGE: " + name + " must be a finite number, got " + raw);
  return n;
}

function errUsage(msg: string): number {
  console.error(msg.startsWith("E_USAGE") ? msg : "E_USAGE: " + msg);
  return 2;
}

export async function main(argv: string[]): Promise<number> {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    console.log(usage());
    return 0;
  }
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    return errUsage(err instanceof Error ? err.message : String(err));
  }
  if (parsed.booleans.has("--help") || parsed.booleans.has("-h")) {
    console.log(usage());
    return 0;
  }
  const asJson = parsed.booleans.has("--json");

  try {
    if (parsed.subcommand === "selftest") {
      const report = runCompilerMatrixSelftest();
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log("compiler-3x5 selftest: " + report.passed + "/" + report.checks.length + " passed (ok=" + report.ok + ")");
        for (const c of report.checks) {
          if (!c.passed) console.error("  FAIL " + c.id + ": " + c.detail);
        }
      }
      return report.ok ? 0 : 1;
    }

    if (parsed.subcommand === "quote") {
      const quote = computeCompilerMatrixQuote();
      console.log(JSON.stringify(quote, null, 2));
      return 0;
    }

    if (parsed.subcommand === "preflight") {
      const runDir = requireOne(parsed.flags, "--run-dir");
      const budgetUsd = parseNum(getOne(parsed.flags, "--budget"), STAGE0_STRICT_HARD_CAP_USD, "--budget");
      const pin = checkImagePin({ root: REPO_ROOT });
      const trialImage = pin.ok ? pin.pin.tag : (() => { const b = buildTrialImage({ root: REPO_ROOT }); if (!b.ok) throw new Error(b.code + ": " + b.message); return b.tag; })();
      const report = await runMeteredThreeProviderPreflight({
        runDir,
        trialImage,
        budgetUsd,
      });
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(
          "compiler-3x5 preflight: " + report.status + " spent=$" + report.total_spent_usd.toFixed(6) + " gemini_key_calls=" + report.gemini_key_calls + " neon_zdr=" + report.all_neon_zdr,
        );
        for (const p of report.probes) {
          console.log("  " + p.slot + " (" + p.provider + "): ok=" + p.ok + " status=" + p.status + " resp=" + String(p.response_model) + " $" + p.spent_usd.toFixed(6));
        }
      }
      return report.status === "READY" ? 0 : 1;
    }

    if (parsed.subcommand === "stage0") {
      const cohortBundlePath = requireOne(parsed.flags, "--cohort");
      const reposRoot = requireOne(parsed.flags, "--repos-root");
      const manifestPath = requireOne(parsed.flags, "--manifest");
      const tarballPath = requireOne(parsed.flags, "--tarball");
      const runDir = requireOne(parsed.flags, "--run-dir");
      const budgetUsd = parseNum(getOne(parsed.flags, "--budget"), STAGE0_STRICT_HARD_CAP_USD, "--budget");
      const allowanceRaw = getOne(parsed.flags, "--allowance") ?? getOne(parsed.flags, "--per-session-allowance");
      const allowanceUsd = parseNum(allowanceRaw, DEFAULT_PER_SESSION_ALLOWANCE_USD, "--allowance");
      const concurrency = parseNum(getOne(parsed.flags, "--concurrency"), DEFAULT_STAGE0_CONCURRENCY, "--concurrency");
      const timeoutRaw = getOne(parsed.flags, "--timeout-s") ?? getOne(parsed.flags, "--timeout-sec");
      const timeoutS = parseNum(timeoutRaw, 240, "--timeout-s");
      const onlySessionsRaw = getOne(parsed.flags, "--only-sessions");
      const onlySessions = onlySessionsRaw ? onlySessionsRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
      const gstackSources = parsed.flags.get("--gstack-source") ?? [];

      const result = await runCompilerMatrixStage0({
        cohortBundlePath,
        reposRoot,
        manifestPath,
        tarballPath,
        runDir,
        repoRoot: REPO_ROOT,
        gstackSources,
        budgetUsd,
        perSessionAllowanceUsd: allowanceUsd,
        concurrency,
        timeoutMs: Math.round(timeoutS * 1000),
        resume: parsed.booleans.has("--resume"),
        onlySessions,
        skipPreflight: parsed.booleans.has("--skip-preflight"),
      });
      if (asJson) {
        console.log(JSON.stringify(result.gates, null, 2));
      } else {
        console.log(
          "compiler-3x5 stage0: " +
            result.gates.verdict +
            " settled=$" +
            result.exposure.settled_usd.toFixed(4) +
            " max_exposure=$" +
            result.exposure.max_exposure_usd.toFixed(4) +
            " cap=$" +
            result.gates.budget_cap_usd.toFixed(2) +
            " diff=$" +
            result.reconciliation.reconciliation_diff_usd.toFixed(6),
        );
      }
      return result.gates.verdict === "STAGE0_PASS_READY_FOR_HAND_CHECK" ? 0 : 1;
    }

    if (parsed.subcommand === "reconcile") {
      const runDir = resolve(requireOne(parsed.flags, "--run-dir"));
      const cohortBundlePath = requireOne(parsed.flags, "--cohort");
      const budgetUsd = parseNum(getOne(parsed.flags, "--budget"), STAGE0_STRICT_HARD_CAP_USD, "--budget");
      const validated = validateBudgetInputs({ budgetUsd, perSessionAllowanceUsd: DEFAULT_PER_SESSION_ALLOWANCE_USD });
      const bundle = JSON.parse(readFileSync(cohortBundlePath, "utf8")) as LiveCohortBundleFile;
      const ledgerPath = join(runDir, "ledger.sqlite");
      const sessionsPath = join(runDir, "sessions.ndjson");
      const mergedJournal = join(runDir, "merged-journal.ndjson");
      const journals: string[] = [];
      for (const e of readdirSync(runDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        if (!e.isDirectory()) continue;
        const p = join(runDir, e.name, "journal.ndjson");
        if (existsSync(p)) journals.push(p);
      }
      writeFileSync(
        mergedJournal,
        journals.map((j) => readFileSync(j, "utf8").trim()).filter(Boolean).join("\n") + "\n",
        "utf8",
      );
      const sessions: PersistedSessionRecord[] = [];
      const abortedMeters = new Set<string>();
      if (existsSync(sessionsPath)) {
        const byId = new Map<string, PersistedSessionRecord>();
        for (const line of readFileSync(sessionsPath, "utf8").split("\n")) {
          if (!line.trim()) continue;
          const r = JSON.parse(line) as PersistedSessionRecord;
          if (r.trial.declared_verdict === "abstain") abortedMeters.add(r.telemetry.meter_id);
          byId.set(r.session_id, r);
        }
        sessions.push(...byId.values());
      }
      const ledger = existsSync(ledgerPath) ? LocalLedger.open(ledgerPath) : null;
      try {
        const rec = reconcileProxyJournalByMeter(mergedJournal, ledger, abortedMeters);
        const exposure = reconcileExactlyOnceExposure(rec.events, validated.budget_micros);
        const gates = evaluateCompilerStage0Gates({
          cohort: bundle.manifest,
          sessions,
          reconciliation: rec,
          exposure,
          budgetCapUsd: validated.budget_usd,
        });
        console.log(JSON.stringify({ exposure, reconciliation: rec, gates }, null, 2));
        return gates.verdict === "STAGE0_PASS_READY_FOR_HAND_CHECK" ? 0 : 1;
      } finally {
        ledger?.close();
      }
    }

    if (parsed.subcommand === "seal") {
      const bundleDir = requireOne(parsed.flags, "--bundle");
      const sealed = sealCustodyBundle(bundleDir);
      const verified = verifyCustodyBundle(bundleDir);
      console.log(JSON.stringify({ sealed, verified }, null, 2));
      return verified.ok ? 0 : 1;
    }

    if (parsed.subcommand === "verify") {
      const bundleDir = requireOne(parsed.flags, "--bundle");
      const verified = verifyCustodyBundle(bundleDir);
      console.log(JSON.stringify(verified, null, 2));
      return verified.ok ? 0 : 1;
    }

    return errUsage("unknown subcommand " + JSON.stringify(parsed.subcommand));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith("E_USAGE")) return errUsage(msg);
    console.error(msg.startsWith("E_") ? msg : "E_INTERNAL: " + msg);
    return 1;
  }
}
