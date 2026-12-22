// Copyright (c) 2026 Garry Tan. MIT License.
// Shared CLI handler for feature-finding:run, feature-finding:reconcile, and feature-finding:weekly.

import { closeSync, constants, fchmodSync, fstatSync, ftruncateSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DEFAULT_SCOPE, isValidScope, type AuthPolicy, type RunEvidenceSnapshot, type TriggerEnvelope } from "./contract.ts";
import {
  GSTACK_EVALS_SUITE_INVENTORY,
  featureFindingStorePath,
  loadSkillEvalVerdictSnapshot,
  loadStage1PermittedSnapshot,
  processTriggerEnvelope,
} from "./adapter.ts";
import { runWeeklyCrossSuiteSynthesis } from "./reconcile.ts";
import { FeatureFindingStore } from "./store.ts";
import { readerRefusal, readerView, shownResult } from "./visibility.ts";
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
  const x = statSync(a, { throwIfNoEntry: false });
  try {
    const y = statSync(b);
    return x !== undefined && x.dev === y.dev && x.ino === y.ino;
  } catch {
    // The error would name b, which can be a path from the store
    return false;
  }
}

/** Every file a save of the store writes, including the temporary one it renames into place. */
const storeFiles = (store: string): string[] => [store, store + ".tmp", store + ".history.jsonl", store + ".lockdb"];

/**
 * Refuses an --out or --store that would replace a file this command reads. The message names only the path that was
 * typed, because the file it matched can be one the store recorded for somebody else.
 */
function refuseOverwrite(argv: string[], storePath: string | null, recorded: (store: string) => string[]): void {
  const stage1Dir = flag(argv, "--stage1-dir");
  const inputs = [
    flag(argv, "--verdict"),
    flag(argv, "--skill"),
    flag(argv, "--auth-policy") ?? process.env.GSTACK_EVALS_FEATURE_FINDING_AUTH_POLICY,
    ...(stage1Dir ? readdirSync(stage1Dir).map((f) => join(stage1Dir, f)) : []),
  ].filter((p): p is string => Boolean(p));
  const refuse = (name: string, path: string, kept: string[]): void => {
    if (kept.some((k) => sameFile(path, k))) throw new Error(`E_FF_OUTPUT_IS_INPUT ${name} ${path} is a file this command reads; nothing was written`);
  };
  if (storePath) for (const p of storeFiles(storePath)) refuse("--store", p, inputs);
  const outPath = flag(argv, "--out");
  if (!outPath) return;
  const store = storePath ?? featureFindingStorePath();
  refuse("--out", outPath, [...inputs, ...storeFiles(store), ...recorded(store)]);
}

/** Prints a result and saves it to --out, readable by its owner only before the first byte is written. */
function deliver(io: FeatureFindingIo, outPath: string | null, result: unknown, newFileOnly = false): void {
  const json = JSON.stringify(result, null, 2) + "\n";
  if (outPath) {
    const fd = openSync(outPath, constants.O_WRONLY | constants.O_CREAT | (newFileOnly ? constants.O_EXCL : 0), 0o600);
    try {
      if (fstatSync(fd).isFile()) {
        fchmodSync(fd, 0o600);
        ftruncateSync(fd);
      }
      writeFileSync(fd, json, "utf8");
    } finally {
      closeSync(fd);
    }
  }
  io.out(json);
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
        "  --scope <scope>               Authorization scope (default: org-internal); --verdict and --stage1-dir leave the details out unless you name it",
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
    const outPath = flag(argv, "--out");

    if (argv.includes("--inventory")) {
      // It needs no policy, so it opens no store. It cannot know which files the store recorded, so it replaces none
      refuseOverwrite(argv, storePath, () => []);
      deliver(io, outPath, GSTACK_EVALS_SUITE_INVENTORY, true);
      return 0;
    }

    const authPolicyPath = flag(argv, "--auth-policy") ?? process.env.GSTACK_EVALS_FEATURE_FINDING_AUTH_POLICY ?? null;
    if (!authPolicyPath) {
      io.err("E_FF_AUTH_FAIL_CLOSED --auth-policy <policy.json> (or GSTACK_EVALS_FEATURE_FINDING_AUTH_POLICY) is required");
      return 2;
    }
    const auth = loadAuthPolicyFile(authPolicyPath);
    const scope = flag(argv, "--scope") ?? DEFAULT_SCOPE, scopeSource = argv.includes("--scope") ? ("set" as const) : ("defaulted" as const);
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
    const reader = { scope, audiences, auth }, refusal = readerRefusal(reader);
    if (refusal) {
      io.err("E_FF_AUTH_FAIL_CLOSED " + refusal);
      return 2;
    }
    refuseOverwrite(argv, storePath, (store) => FeatureFindingStore.loadFromFile(store).pendingReferences.flatMap((r) => r.verdict_path ?? []));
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
        deliver(io, outPath, report);
        for (const w of report.waiting) io.err(`E_FF_PENDING_LEFT ${w.runner} run ${w.details_withheld ? w.ref_id : w.run_id} has no receipt yet: ${w.reason}`);
        if (report.waiting_withheld > 0) io.err(`E_FF_PENDING_LEFT ${report.waiting_withheld} other run(s) have no receipt yet; this policy and audience may not see which`);
        return report.waiting.length + report.waiting_withheld > 0 ? 2 : 0;
      }

      const load = (): { snapshot: RunEvidenceSnapshot; envelope: TriggerEnvelope; verdictDigest: string } =>
        stage1Dir
          ? loadStage1PermittedSnapshot({ stage1Dir, scope, safePointers: ["stage1-live-run-v1_3/stage1-2x2-summary-v1.json", "stage1-live-run-v1_3/stage1-trace-phase-breakdown-v1.json"], audienceScopes: audiences, nowUtc })
          : loadSkillEvalVerdictSnapshot({ verdictPath: verdictPath!, scope, safePointer: "eval-runs/verdict.json", audienceScopes: audiences });
      const loaded = load();
      const res = withStore((store) => {
        const view = readerView(store, reader), audience_scopes = view.audiencesFor(loaded.envelope);
        if (view.unread(loaded) === "audience") throw new Error("E_FF_AUTH_FAIL_CLOSED unauthorized_audience_scope");
        return processTriggerEnvelope({
          store,
          envelope: loaded.envelope,
          auth,
          skillPath,
          scopeSource,
          loadAuthorizedSnapshot: () => ({ ...loaded.snapshot, audience_scopes }),
          verifyVerdictDigestAfter: () => {
            const after = load();
            // The error leaves the transaction before anything is saved, so the next read starts clean
            if (stage1Dir && after.envelope.manifest_digest !== loaded.envelope.manifest_digest) throw new Error("E_FF_VERDICT_MUTATED a Stage 1 file changed while it was being read; nothing was saved, so run the command again");
            return after.verdictDigest;
          },
          nowUtc,
        });
      });
      const shown = shownResult(res, scope, scopeSource);
      deliver(io, outPath, shown);
      if (!res.ok) {
        io.err(mapErrorCode(res.reason ?? res.status) + " " + String(shown.reason ?? res.status));
        return 2;
      }
      return 0;
    }

    deliver(io, outPath, runWeeklyCrossSuiteSynthesis({ store: FeatureFindingStore.loadFromFile(storePath!), scope, requiredCommonAudience: audiences[0]!, nowUtc, auth }));
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.err(/^E_[A-Z0-9_]+/.test(msg) ? msg : "E_USAGE " + msg);
    return 2;
  }
}
