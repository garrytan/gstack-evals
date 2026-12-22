// Copyright (c) 2026 Garry Tan. MIT License.
// Shared CLI handler for feature-finding:run, feature-finding:reconcile, and feature-finding:weekly.

import { readFileSync, writeFileSync } from "node:fs";
import type { AuthPolicy } from "./contract.ts";
import {
  GSTACK_EVALS_SUITE_INVENTORY,
  loadSkillEvalVerdictSnapshot,
  loadStage1PermittedSnapshot,
  processTriggerEnvelope,
} from "./adapter.ts";
import {
  reconcileMissingResults,
  runWeeklyCrossSuiteSynthesis,
  type TerminalManifestEntry,
} from "./reconcile.ts";
import { FeatureFindingStore } from "./store.ts";

export interface FeatureFindingIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

function flag(args: readonly string[], name: string): string | null {
  const i = args.indexOf(name);
  if (i < 0) return null;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) throw new Error(name + " requires a value");
  return v;
}

function defaultAuth(scope: string, audiences: string[]): AuthPolicy {
  return {
    available: true,
    allowedProducers: new Set(["geva-runner", "harn-runner", "gbev-runner"]),
    allowedAudiencesByScope: { [scope]: new Set(audiences) },
  };
}

export async function runFeatureFindingCli(
  mode: "run" | "reconcile" | "weekly",
  argv: string[],
  io: FeatureFindingIo = { out: console.log, err: console.error },
): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.out(
      [
        `Usage: gstack-evals feature-finding:${mode} [options]`,
        "  --store <state.json>          Durable coordinator store file",
        "  --skill <SKILL.md>            Path to pinned canonical eval-feature-finding SKILL.md (run mode)",
        "  --verdict <verdict.json>      Path to skill-eval verdict.json (run mode)",
        "  --stage1-dir <dir>            Path to permitted stage1 live-run directory (run mode)",
        "  --manifests <manifests.json>  Terminal manifests list JSON (reconcile mode)",
        "  --scope <scope>               Authorization scope (default: org-internal)",
        "  --audience <aud>              Common audience for weekly synthesis (default: factory-evals)",
        "  --out <file.json>             Optional JSON output file",
        "  --inventory                   Print gstack-evals suite inventory and lineage JSON",
      ].join("\n"),
    );
    return 0;
  }

  try {
    if (argv.includes("--inventory")) {
      const json = JSON.stringify(GSTACK_EVALS_SUITE_INVENTORY, null, 2) + "\n";
      const outPath = flag(argv, "--out");
      if (outPath) writeFileSync(outPath, json, "utf8");
      io.out(json);
      return 0;
    }

    const storePath = flag(argv, "--store");
    const scope = flag(argv, "--scope") ?? "org-internal";
    const audienceRaw = flag(argv, "--audience") ?? "factory-evals";
    const audiences = audienceRaw.split(",").map((s) => s.trim()).filter(Boolean);
    const primaryAudience = audiences[0] ?? "factory-evals";
    const outPath = flag(argv, "--out");
    const nowUtc = new Date().toISOString();
    const auth = defaultAuth(scope, audiences);
    const withStore = <T>(fn: (s: FeatureFindingStore) => T): T =>
      storePath ? FeatureFindingStore.mutateFile(storePath, fn) : fn(new FeatureFindingStore());
    const mapErrorCode = (reason?: string): string => {
      if (!reason) return "E_USAGE";
      if (reason.includes("skill_sha256_mismatch") || reason.includes("skill_read_failed") || reason.includes("bytes mismatch") || reason.includes("sha256 mismatch")) return "E_FF_SKILL_PIN";
      if (reason.includes("verdict_mutated")) return "E_FF_VERDICT_MUTATED";
      if (reason.includes("conflicting_evidence_digest")) return "E_FF_DIGEST_CONFLICT";
      if (reason.includes("sealed_or_secret") || reason.includes("sealed or secret")) return "E_FF_SEALED_REDACTION";
      if (reason.includes("recursive_discovery")) return "E_FF_RECURSIVE_TRIGGER";
      if (reason.includes("unsafe_source_pointer")) return "E_FF_UNSAFE_POINTER";
      if (reason.includes("auth_") || reason.includes("unauthorized") || reason.includes("scope_acl")) return "E_FF_AUTH_FAIL_CLOSED";
      return "E_USAGE";
    };

    if (mode === "run") {
      const skillPath = flag(argv, "--skill");
      if (!skillPath) {
        io.err("E_FF_SKILL_PIN --skill <SKILL.md> is required to verify the canonical skill pin");
        return 2;
      }
      const verdictPath = flag(argv, "--verdict");
      const stage1Dir = flag(argv, "--stage1-dir");
      if (!verdictPath && !stage1Dir) {
        io.err("E_USAGE specify either --verdict <verdict.json> or --stage1-dir <dir>");
        return 2;
      }

      if (stage1Dir) {
        const loaded = loadStage1PermittedSnapshot({
          stage1Dir,
          scope,
          safePointers: ["stage1-live-run-v1_3/stage1-2x2-summary-v1.json", "stage1-live-run-v1_3/stage1-trace-phase-breakdown-v1.json"],
          audienceScopes: audiences,
          nowUtc,
        });
        const res = withStore((store) =>
          processTriggerEnvelope({
            store,
            envelope: loaded.envelope,
            auth,
            skillPath,
            loadAuthorizedSnapshot: () => loaded.snapshot,
            verifyVerdictDigestAfter: () => {
              const after = loadStage1PermittedSnapshot({
                stage1Dir,
                scope,
                safePointers: ["stage1-live-run-v1_3/stage1-2x2-summary-v1.json"],
                audienceScopes: audiences,
                nowUtc,
              });
              return after.verdictDigest;
            },
            nowUtc,
          }),
        );
        const json = JSON.stringify(res, null, 2) + "\n";
        if (outPath) writeFileSync(outPath, json, "utf8");
        io.out(json);
        if (!res.ok) {
          io.err(mapErrorCode(res.reason ?? res.status) + " " + (res.reason ?? res.status));
          return 2;
        }
        return 0;
      }

      const loaded = loadSkillEvalVerdictSnapshot({
        verdictPath: verdictPath!,
        scope,
        safePointer: "eval-runs/verdict.json",
        audienceScopes: audiences,
      });
      const res = withStore((store) =>
        processTriggerEnvelope({
          store,
          envelope: loaded.envelope,
          auth,
          skillPath,
          loadAuthorizedSnapshot: () => loaded.snapshot,
          verifyVerdictDigestAfter: () => loadSkillEvalVerdictSnapshot({
            verdictPath: verdictPath!,
            scope,
            safePointer: "eval-runs/verdict.json",
            audienceScopes: audiences,
          }).verdictDigest,
          nowUtc,
        }),
      );
      const json = JSON.stringify(res, null, 2) + "\n";
      if (outPath) writeFileSync(outPath, json, "utf8");
      io.out(json);
      if (!res.ok) {
        io.err(mapErrorCode(res.reason ?? res.status) + " " + (res.reason ?? res.status));
        return 2;
      }
      return 0;
    }

    if (mode === "reconcile") {
      const manifestsPath = flag(argv, "--manifests");
      const manifests: TerminalManifestEntry[] = manifestsPath
        ? (JSON.parse(readFileSync(manifestsPath, "utf8")) as TerminalManifestEntry[])
        : [];
      const report = withStore((store) => reconcileMissingResults({ store, manifests, auth, nowUtc }));
      const json = JSON.stringify(report, null, 2) + "\n";
      if (outPath) writeFileSync(outPath, json, "utf8");
      io.out(json);
      return 0;
    }

    const store = storePath ? FeatureFindingStore.loadFromFile(storePath) : new FeatureFindingStore();
    const report = runWeeklyCrossSuiteSynthesis({
      store,
      scope,
      requiredCommonAudience: primaryAudience,
      nowUtc,
      auth,
    });
    const json = JSON.stringify(report, null, 2) + "\n";
    if (outPath) writeFileSync(outPath, json, "utf8");
    io.out(json);
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.err(/^E_[A-Z0-9_]+/.test(msg) ? msg : "E_USAGE " + msg);
    return 2;
  }
}
