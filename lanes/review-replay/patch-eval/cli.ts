// Copyright (c) 2026 Garry Tan. MIT License.
// Subcommand dispatcher for gstack-evals noloss patch-eval.
// Keyless and offline: performs zero paid external model calls.
import { readFileSync, writeFileSync } from "node:fs";
import { REPO_ROOT } from "../../review-noloss/suite.ts";
import { evaluateThreePointAdmissionGate, summarizeAdmissionCohort } from "./admission.ts";
import { checkAntiLeakage } from "./anti-leakage.ts";
import { buildDedupIndex, buildDedupManifest, defaultCatalogDirs, type CandidateRef } from "./dedup.ts";
import { mineCandidates, type RawPrRecord } from "./miner.ts";
import { buildPaidExpansionQuote } from "./quote.ts";
import { PatchEvalError, type PatchEvalTask, type ThreePointGateEvidence } from "./types.ts";

export interface PatchEvalIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

export const PATCH_EVAL_HELP = `Usage: gstack-evals noloss patch-eval <subcommand> [options]

Keyless 5-arm identical-starting-patch eval harness.

  dedup --candidates <file.json> [--exclude-manifest <exclude.jsonl>] [--out <manifest.json>]
      Check candidates against an exclusion manifest and existing review-replay catalogs.
  mine --input <raw-prs.json> [--exclude-manifest <exclude.jsonl>] [--out <pool.json>]
      Run the 5-stratum candidate miner with exclusion-manifest and catalog dedup.
  check-leakage --task <task.json> [--workspace <dir>] [--forbid-sha <sha>]... [--forbid-pr <ref>]...
      Verify 3-vector anti-leakage (later commits, post-task review findings, solution lessons).
  quote --tasks <n> --high-risk-share <0..1> [--replicates <n>] [--out <quote.json>]
      Compute itemized HELD paid cross-family frontier expansion quote from src/runner/pricing/prices.ts.
  admit-check --evidence <file.json> [--out <report.json>]
      Run strict 3-point admission gate (pretask_pass -> start_fail -> fix_pass) and clean-control verification.
`;

function flag(args: string[], name: string): string | null {
  const i = args.indexOf(name);
  if (i < 0) return null;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) throw new Error(name + " requires a value");
  return v;
}

function flags(args: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) {
      const v = args[i + 1];
      if (!v || v.startsWith("--")) throw new Error(name + " requires a value");
      out.push(v);
    }
  }
  return out;
}

export function patchEvalCli(argv: string[], io: PatchEvalIo): number {
  const [sub, ...rest] = argv;
  if (!sub || sub === "--help" || sub === "-h") {
    io.out(PATCH_EVAL_HELP);
    return sub ? 0 : 2;
  }

  try {
    if (sub === "dedup") {
      const candPath = flag(rest, "--candidates");
      if (!candPath) throw new Error("--candidates <file.json> is required");
      const excludeManifest = flag(rest, "--exclude-manifest");
      const outPath = flag(rest, "--out");
      const candidates = JSON.parse(readFileSync(candPath, "utf8")) as CandidateRef[];
      const index = buildDedupIndex({
        excludeManifestJsonlPath: excludeManifest,
        catalogDirs: defaultCatalogDirs(REPO_ROOT),
      });
      const manifest = buildDedupManifest(candidates, index);
      const json = JSON.stringify(manifest, null, 2) + "\n";
      if (outPath) writeFileSync(outPath, json, "utf8");
      io.out(json);
      return manifest.excluded_manifest_count + manifest.excluded_catalog_count > 0 ? 1 : 0;
    }

    if (sub === "mine") {
      const inPath = flag(rest, "--input");
      if (!inPath) throw new Error("--input <raw-prs.json> is required");
      const excludeManifest = flag(rest, "--exclude-manifest");
      const outPath = flag(rest, "--out");
      const records = JSON.parse(readFileSync(inPath, "utf8")) as RawPrRecord[];
      const index = buildDedupIndex({
        excludeManifestJsonlPath: excludeManifest,
        catalogDirs: defaultCatalogDirs(REPO_ROOT),
      });
      const summary = mineCandidates(records, index);
      const json = JSON.stringify(summary, null, 2) + "\n";
      if (outPath) writeFileSync(outPath, json, "utf8");
      io.out(json);
      return 0;
    }

    if (sub === "check-leakage") {
      const taskPath = flag(rest, "--task");
      if (!taskPath) throw new Error("--task <task.json> is required");
      const workspaceDir = flag(rest, "--workspace") ?? undefined;
      const task = JSON.parse(readFileSync(taskPath, "utf8")) as PatchEvalTask;
      const report = checkAntiLeakage(task, {
        workspaceDir,
        forbiddenCommitShas: flags(rest, "--forbid-sha"),
        forbiddenFixPrRefs: flags(rest, "--forbid-pr"),
      });
      io.out(JSON.stringify(report, null, 2));
      if (!report.passed) {
        io.err("E_PATCH_EVAL_LEAKAGE " + report.findings.map((f) => f.vector + ":" + f.detail).join("; "));
        return 2;
      }
      return 0;
    }

    if (sub === "quote") {
      const tasksRaw = flag(rest, "--tasks");
      const shareRaw = flag(rest, "--high-risk-share");
      if (!tasksRaw || !shareRaw) throw new Error("--tasks <n> and --high-risk-share <0..1> are required");
      const replicates = Number(flag(rest, "--replicates") ?? "1");
      const outPath = flag(rest, "--out");
      const quote = buildPaidExpansionQuote({
        cohortTasks: Number(tasksRaw),
        highRiskShare: Number(shareRaw),
        replicates,
      });
      const json = JSON.stringify(quote, null, 2) + "\n";
      if (outPath) writeFileSync(outPath, json, "utf8");
      io.out(json);
      return 0;
    }

    if (sub === "admit-check") {
      const evPath = flag(rest, "--evidence");
      if (!evPath) throw new Error("--evidence <file.json> is required");
      const outPath = flag(rest, "--out");
      const evidenceList = JSON.parse(readFileSync(evPath, "utf8")) as ThreePointGateEvidence[];
      const evaluated = evidenceList.map((evidence) => ({
        evidence,
        decision: evaluateThreePointAdmissionGate(evidence),
      }));
      const report = {
        summary: summarizeAdmissionCohort(evaluated),
        decisions: evaluated.map((e) => e.decision),
      };
      const json = JSON.stringify(report, null, 2) + "\n";
      if (outPath) writeFileSync(outPath, json, "utf8");
      io.out(json);
      return report.summary.by_classification.rejected_invalid_check +
        report.summary.by_classification.excluded_anachronism > 0
        ? 1
        : 0;
    }

    io.err("E_USAGE unknown patch-eval subcommand " + JSON.stringify(sub));
    return 2;
  } catch (err) {
    if (err instanceof PatchEvalError) {
      io.err(err.code + " " + err.message);
      return 2;
    }
    io.err("E_USAGE " + (err instanceof Error ? err.message : String(err)));
    return 2;
  }
}
