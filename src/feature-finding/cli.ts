// Copyright (c) 2026 Garry Tan. MIT License.
// Shared CLI handler for feature-finding:run, feature-finding:reconcile, and feature-finding:weekly.

import { readFileSync, readdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { getScopeAcl, isValidScope, type AuthPolicy } from "./contract.ts";
import {
  GSTACK_EVALS_SUITE_INVENTORY,
  featureFindingStorePath,
  loadSkillEvalVerdictSnapshot,
  loadStage1PermittedSnapshot,
  processTriggerEnvelope,
} from "./adapter.ts";
import { runWeeklyCrossSuiteSynthesis } from "./reconcile.ts";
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

function readlinkOrNull(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

/** Same file on disk, through links too, or the same path when neither exists yet. */
function sameFile(a: string, b: string): boolean {
  const real = (p: string, linksLeft = 40): string => {
    try {
      return realpathSync(p);
    } catch {
      try {
        const dir = realpathSync(dirname(resolve(p))), here = join(dir, basename(p));
        // A link to a file that does not exist yet still writes to that file
        const target = linksLeft > 0 ? readlinkOrNull(here) : null;
        return target === null ? here : real(resolve(dir, target), linksLeft - 1);
      } catch {
        return resolve(p);
      }
    }
  };
  if (real(a) === real(b)) return true;
  const x = statSync(a, { throwIfNoEntry: false }), y = statSync(b, { throwIfNoEntry: false });
  return x !== undefined && y !== undefined && x.dev === y.dev && x.ino === y.ino;
}

/** Every file a save of the store writes, including the temporary one it renames into place. */
const storeFiles = (store: string): string[] => [store, store + ".tmp", store + ".history.jsonl", store + ".lockdb"];

/** Refuses an --out or --store that would replace a file this command reads. */
function refuseOverwrite(argv: string[], storePath: string | null): void {
  const stage1Dir = flag(argv, "--stage1-dir");
  const inputs = [
    flag(argv, "--verdict"),
    flag(argv, "--skill"),
    flag(argv, "--auth-policy") ?? process.env.GSTACK_EVALS_FEATURE_FINDING_AUTH_POLICY,
    ...(stage1Dir ? readdirSync(stage1Dir).map((f) => join(stage1Dir, f)) : []),
  ].filter((p): p is string => Boolean(p));
  const refuse = (name: string, path: string, kept: string[]): void => {
    const hit = kept.find((k) => sameFile(path, k));
    if (hit) throw new Error(`E_FF_OUTPUT_IS_INPUT ${name} ${path} is ${hit === path ? "a file this command reads" : hit + ", which this command reads"}; nothing was written`);
  };
  if (storePath) for (const p of storeFiles(storePath)) refuse("--store", p, inputs);
  const outPath = flag(argv, "--out");
  if (!outPath) return;
  const store = storePath ?? featureFindingStorePath();
  refuse("--out", outPath, [...inputs, ...storeFiles(store)]);
  refuse("--out", outPath, FeatureFindingStore.loadFromFile(store).pendingReferences.flatMap((r) => (r.verdict_path ? [r.verdict_path] : [])));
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
        mode === "reconcile" ? "  Not ready and switched off: it exits 2 and opens no store. A missed run cannot be added later yet." : "  Nothing runs this command for you, and no schedule comes with it.",
        "  --store <state.json>          Durable store file (--pending and weekly default to the one the runners record to)",
        "  --pending                     Turn every recorded run into a receipt (run mode)",
        "  --skill <SKILL.md>            Path to pinned canonical eval-feature-finding SKILL.md (run mode)",
        "  --verdict <verdict.json>      Path to skill-eval verdict.json (run mode)",
        "  --stage1-dir <dir>            Path to permitted stage1 live-run directory (run mode)",
        "  --auth-policy <policy.json>   Required authorization policy JSON (or GSTACK_EVALS_FEATURE_FINDING_AUTH_POLICY)",
        "  --scope <scope>               Authorization scope (default: org-internal)",
        "  --audience <aud>              Common audience for run/weekly (default: factory-evals); weekly takes one",
        "  --out <file.json>             Optional JSON output file; it may not name a file the command reads",
        "  --inventory                   Print gstack-evals suite inventory and lineage JSON",
      ].join("\n"),
    );
    return 0;
  }

  if (mode === "reconcile") {
    io.err("E_FF_RECONCILE_OFF feature-finding:reconcile is not ready and is switched off; no store was opened and nothing changed. A missed run cannot be added later yet.");
    return 2;
  }

  try {
    const pending = mode === "run" && argv.includes("--pending");
    const storePath = flag(argv, "--store") ?? (pending || mode !== "run" ? featureFindingStorePath() : null);
    refuseOverwrite(argv, storePath);

    if (argv.includes("--inventory")) {
      const json = JSON.stringify(GSTACK_EVALS_SUITE_INVENTORY, null, 2) + "\n";
      const outPath = flag(argv, "--out");
      if (outPath) writeFileSync(outPath, json, "utf8");
      io.out(json);
      return 0;
    }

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
    if (mode === "weekly" && audiences.length > 1) {
      io.err("E_USAGE feature-finding:weekly reports for one audience; run it once for each --audience");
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
              // The error leaves the transaction before anything is saved, so the next read starts clean
              if (after.envelope.manifest_digest !== loaded.envelope.manifest_digest) throw new Error("E_FF_VERDICT_MUTATED a Stage 1 file changed while it was being read; nothing was saved, so run the command again");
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
