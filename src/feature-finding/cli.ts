// Copyright (c) 2026 Garry Tan. MIT License.
// Shared CLI handler for feature-finding:run, feature-finding:reconcile, and feature-finding:weekly.

import { readFileSync, writeFileSync } from "node:fs";
import { getScopeAcl, isValidScope, type AuthPolicy } from "./contract.ts";
import {
  GSTACK_EVALS_SUITE_INVENTORY,
  featureFindingStorePath,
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
import { processPendingRuns } from "./worker.ts";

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

export function loadAuthPolicyFile(policyPath: string): AuthPolicy {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(policyPath, "utf8"));
  } catch (err) {
    throw new Error("E_FF_AUTH_FAIL_CLOSED unable to read auth policy: " + (err instanceof Error ? err.message : String(err)));
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("E_FF_AUTH_FAIL_CLOSED auth policy must be a JSON object");
  }
  const raw = parsed as Record<string, unknown>;
  if (raw.available !== true) {
    throw new Error("E_FF_AUTH_FAIL_CLOSED auth_unavailable_fail_closed");
  }
  const producersRaw = raw.allowed_producers ?? raw.allowedProducers;
  if (!Array.isArray(producersRaw) || !producersRaw.every((p) => typeof p === "string" && p.trim().length > 0)) {
    throw new Error("E_FF_AUTH_FAIL_CLOSED auth policy missing valid allowed_producers array");
  }
  const scopesRaw = raw.allowed_audiences_by_scope ?? raw.allowedAudiencesByScope;
  if (!scopesRaw || typeof scopesRaw !== "object" || Array.isArray(scopesRaw)) {
    throw new Error("E_FF_AUTH_FAIL_CLOSED auth policy missing valid allowed_audiences_by_scope object");
  }
  const allowedAudiencesByScope: Record<string, ReadonlySet<string>> = Object.create(null) as Record<string, ReadonlySet<string>>;
  for (const [scopeKey, audList] of Object.entries(scopesRaw as Record<string, unknown>)) {
    if (!isValidScope(scopeKey)) {
      throw new Error("E_FF_AUTH_FAIL_CLOSED auth policy contains invalid scope: " + scopeKey);
    }
    if (!Array.isArray(audList) || !audList.every((a) => typeof a === "string" && a.trim().length > 0)) {
      throw new Error("E_FF_AUTH_FAIL_CLOSED auth policy contains invalid audience list for scope: " + scopeKey);
    }
    allowedAudiencesByScope[scopeKey] = new Set(audList.map((a) => a.trim()));
  }
  return {
    available: true,
    allowedProducers: new Set(producersRaw.map((p) => p.trim())),
    allowedAudiencesByScope,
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
        "  --store <state.json>          Durable store file (--pending, reconcile and weekly default to the one the runners record to)",
        "  --pending                     Turn every recorded run into a receipt (run mode)",
        "  --skill <SKILL.md>            Path to pinned canonical eval-feature-finding SKILL.md (run mode)",
        "  --verdict <verdict.json>      Path to skill-eval verdict.json (run mode)",
        "  --stage1-dir <dir>            Path to permitted stage1 live-run directory (run mode)",
        "  --manifests <manifests.json>  Terminal manifests list JSON (reconcile mode)",
        "  --auth-policy <policy.json>   Required authorization policy JSON (or GSTACK_EVALS_FEATURE_FINDING_AUTH_POLICY)",
        "  --scope <scope>               Authorization scope (default: org-internal)",
        "  --audience <aud>              Common audience for run/weekly (default: factory-evals)",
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

    const pending = mode === "run" && argv.includes("--pending");
    const storePath = flag(argv, "--store") ?? (pending || mode !== "run" ? featureFindingStorePath() : null);
    const authPolicyPath = flag(argv, "--auth-policy") ?? process.env.GSTACK_EVALS_FEATURE_FINDING_AUTH_POLICY ?? null;
    if (!authPolicyPath) {
      io.err("E_FF_AUTH_FAIL_CLOSED --auth-policy <policy.json> (or GSTACK_EVALS_FEATURE_FINDING_AUTH_POLICY) is required");
      return 2;
    }
    const auth = loadAuthPolicyFile(authPolicyPath);
    const scope = flag(argv, "--scope") ?? "org-internal";
    const audienceRaw = flag(argv, "--audience") ?? "factory-evals";
    const audiences = audienceRaw.split(",").map((s) => s.trim()).filter(Boolean);
    if (audiences.length === 0) {
      io.err("E_FF_AUTH_FAIL_CLOSED --audience must specify at least one non-empty audience");
      return 2;
    }
    const primaryAudience = audiences[0]!;
    const outPath = flag(argv, "--out");
    const nowUtc = new Date().toISOString();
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
      const scopeAcl = getScopeAcl(auth, scope);
      if (!scopeAcl || audiences.some((a) => !scopeAcl.has(a))) {
        io.err("E_FF_AUTH_FAIL_CLOSED " + (!scopeAcl ? "scope_acl_unavailable" : "unauthorized_audience_scope"));
        return 2;
      }
      const skillPath = flag(argv, "--skill");
      if (!skillPath) {
        io.err("E_FF_SKILL_PIN --skill <SKILL.md> is required to verify the canonical skill pin");
        return 2;
      }
      const verdictPath = flag(argv, "--verdict");
      const stage1Dir = flag(argv, "--stage1-dir");
      if ([pending, verdictPath, stage1Dir].filter(Boolean).length !== 1) {
        io.err("E_USAGE specify one of --pending, --verdict <verdict.json> or --stage1-dir <dir>");
        return 2;
      }

      if (pending) {
        const report = processPendingRuns({ storePath: storePath!, scope, audiences, auth, skillPath });
        const json = JSON.stringify(report, null, 2) + "\n";
        if (outPath) writeFileSync(outPath, json, "utf8");
        io.out(json);
        for (const w of report.waiting) io.err(`E_FF_PENDING_LEFT ${w.runner} run ${w.run_id} has no receipt yet: ${w.reason}`);
        return report.waiting.length > 0 ? 2 : 0;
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
    if (!report.authorized) {
      io.err("E_FF_AUTH_FAIL_CLOSED " + (report.evidence_gaps[0] ?? "audience_not_authorized_for_scope"));
      return 2;
    }
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.err(/^E_[A-Z0-9_]+/.test(msg) ? msg : "E_USAGE " + msg);
    return 2;
  }
}
