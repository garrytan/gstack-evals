// Copyright (c) 2026 Garry Tan. MIT License.
// Clean-room single-knob prototype K3: repo-committed append-only .gstack/decisions.jsonl
// preserving original raw bytes and extension fields on append, with atomic locking.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { withAtomicFileLock, writeTextAtomic } from "./file-lock.ts";

export const DEFAULT_DECISIONS_REL_PATH = ".gstack/decisions.jsonl";

export interface RepoDecisionRecord {
  id: string;
  ts: string;
  host: string;
  title: string;
  rule: string;
  supersedes?: string;
  [extraKey: string]: unknown;
}

export interface AppendOnlyValidationResult {
  ok: boolean;
  errors: string[];
  baseCount: number;
  currentCount: number;
}

export interface ActiveDecisionsSummary {
  active: RepoDecisionRecord[];
  supersededIds: string[];
  all: RepoDecisionRecord[];
}

export interface JsonlMergeResult {
  ok: boolean;
  conflicts: string[];
  mergedText: string;
  records: RepoDecisionRecord[];
}

function canonicalJsonValue(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(canonicalJsonValue);
  if (val !== null && typeof val === "object") {
    const obj = val as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort()) {
      if (obj[k] !== undefined) sorted[k] = canonicalJsonValue(obj[k]);
    }
    return sorted;
  }
  return val;
}

function canonicalRecordBody(r: RepoDecisionRecord): string {
  return JSON.stringify(canonicalJsonValue(r));
}

export function parseDecisionsJsonl(text: string): RepoDecisionRecord[] {
  const out: RepoDecisionRecord[] = [];
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new Error("Invalid JSONL on line " + (i + 1) + ": " + String(err));
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Expected JSON object on line " + (i + 1));
    }
    const rec = parsed as Record<string, unknown>;
    for (const key of ["id", "ts", "host", "title", "rule"] as const) {
      if (typeof rec[key] !== "string" || !rec[key]!.trim()) {
        throw new Error("Missing required string field '" + key + "' on line " + (i + 1));
      }
    }
    if (rec.supersedes !== undefined && (typeof rec.supersedes !== "string" || !rec.supersedes.trim())) {
      throw new Error("Invalid 'supersedes' field on line " + (i + 1));
    }
    out.push({ ...(rec as RepoDecisionRecord) });
  }
  return out;
}

export function serializeDecisionsJsonl(records: readonly RepoDecisionRecord[]): string {
  if (records.length === 0) return "";
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

export function appendRepoDecisions(
  repoDir: string,
  newRecords: readonly RepoDecisionRecord[],
  relPath: string = DEFAULT_DECISIONS_REL_PATH,
): RepoDecisionRecord[] {
  const full = join(repoDir, relPath);
  return withAtomicFileLock(full, () => {
    const existingRaw = existsSync(full) ? readFileSync(full, "utf8") : "";
    const existing = existingRaw ? parseDecisionsJsonl(existingRaw) : [];
    const seenIds = new Set(existing.map((r) => r.id));
    for (const rec of newRecords) {
      if (seenIds.has(rec.id)) {
        throw new Error("Duplicate decision id '" + rec.id + "' in " + relPath);
      }
      seenIds.add(rec.id);
    }
    const appended = serializeDecisionsJsonl(newRecords);
    const prefix = existingRaw.length > 0 && !existingRaw.endsWith("\n") ? existingRaw + "\n" : existingRaw;
    writeTextAtomic(full, prefix + appended);
    const combined = [...existing, ...newRecords];

    const attrPath = join(repoDir, ".gitattributes");
    const attrLine = relPath + " merge=union";
    const attrText = existsSync(attrPath) ? readFileSync(attrPath, "utf8") : "";
    if (!attrText.split(/\r?\n/).some((l) => l.trim() === attrLine)) {
      const next = attrText.endsWith("\n") || attrText === "" ? attrText + attrLine + "\n" : attrText + "\n" + attrLine + "\n";
      writeTextAtomic(attrPath, next);
    }
    return combined;
  });
}

export function validateAppendOnlyAgainstGitRef(
  repoDir: string,
  baseRef: string = "HEAD",
  relPath: string = DEFAULT_DECISIONS_REL_PATH,
): AppendOnlyValidationResult {
  const full = join(repoDir, relPath);
  const errors: string[] = [];
  if (!existsSync(full)) {
    return { ok: false, errors: ["Missing decisions log at " + relPath], baseCount: 0, currentCount: 0 };
  }

  let currentRecords: RepoDecisionRecord[];
  try {
    currentRecords = parseDecisionsJsonl(readFileSync(full, "utf8"));
  } catch (err) {
    return { ok: false, errors: [String(err)], baseCount: 0, currentCount: 0 };
  }

  const seenCurrent = new Set<string>();
  for (const r of currentRecords) {
    if (seenCurrent.has(r.id)) {
      errors.push("Duplicate decision id '" + r.id + "' found in " + relPath);
    }
    seenCurrent.add(r.id);
  }

  const gitBin = existsSync("/usr/lib/git-core/git") ? "/usr/lib/git-core/git" : "git";
  const gitEnv = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: "",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_OPTIONAL_LOCKS: "0",
  };

  const refVerify = spawnSync(gitBin, ["-C", repoDir, "rev-parse", "--verify", baseRef + "^{commit}"], {
    encoding: "utf8",
    env: gitEnv,
  });
  if (refVerify.status !== 0) {
    errors.push("Invalid or unreadable baseRef '" + baseRef + "': " + (refVerify.stderr || "").trim());
    return { ok: false, errors, baseCount: 0, currentCount: currentRecords.length };
  }

  const treeEntry = spawnSync(gitBin, ["-C", repoDir, "ls-tree", "-z", baseRef, "--", relPath], {
    encoding: "utf8",
    env: gitEnv,
  });
  if (treeEntry.error || treeEntry.status !== 0) {
    errors.push(
      "Failed inspecting base tree at " + baseRef + " for " + relPath + ": " + (treeEntry.error?.message || treeEntry.stderr || "").trim(),
    );
    return { ok: false, errors, baseCount: 0, currentCount: currentRecords.length };
  }
  if ((treeEntry.stdout ?? "").trim().length === 0) {
    return { ok: errors.length === 0, errors, baseCount: 0, currentCount: currentRecords.length };
  }

  const show = spawnSync(gitBin, ["-C", repoDir, "show", baseRef + ":" + relPath], {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
    env: gitEnv,
  });
  if (show.status !== 0) {
    errors.push("Failed reading base decisions log at " + baseRef + ":" + relPath);
    return { ok: false, errors, baseCount: 0, currentCount: currentRecords.length };
  }

  let baseRecords: RepoDecisionRecord[];
  try {
    baseRecords = parseDecisionsJsonl(show.stdout);
  } catch (err) {
    return { ok: false, errors: ["Base JSONL parse error: " + String(err)], baseCount: 0, currentCount: currentRecords.length };
  }

  if (currentRecords.length < baseRecords.length) {
    errors.push(
      "History truncated: base had " + baseRecords.length + " records, current has " + currentRecords.length,
    );
  }

  const prefixLen = Math.min(baseRecords.length, currentRecords.length);
  for (let i = 0; i < prefixLen; i++) {
    const b = canonicalRecordBody(baseRecords[i]!);
    const c = canonicalRecordBody(currentRecords[i]!);
    if (b !== c) {
      errors.push("Historical record #" + (i + 1) + " (" + baseRecords[i]!.id + ") was modified or reordered");
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    baseCount: baseRecords.length,
    currentCount: currentRecords.length,
  };
}

export function resolveActiveDecisions(records: readonly RepoDecisionRecord[]): ActiveDecisionsSummary {
  const superseded = new Set<string>();
  for (const r of records) {
    if (r.supersedes) superseded.add(r.supersedes);
  }
  return {
    active: records.filter((r) => !superseded.has(r.id)),
    supersededIds: [...superseded].sort(),
    all: [...records],
  };
}

export function mergeDecisionLogs(
  baseText: string,
  oursText: string,
  theirsText: string,
): JsonlMergeResult {
  const base = parseDecisionsJsonl(baseText);
  const ours = parseDecisionsJsonl(oursText);
  const theirs = parseDecisionsJsonl(theirsText);
  const conflicts: string[] = [];

  for (let i = 0; i < base.length; i++) {
    const bStr = canonicalRecordBody(base[i]!);
    if (i >= ours.length || canonicalRecordBody(ours[i]!) !== bStr) {
      conflicts.push("Branch 'ours' mutated historical decision #" + (i + 1));
    }
    if (i >= theirs.length || canonicalRecordBody(theirs[i]!) !== bStr) {
      conflicts.push("Branch 'theirs' mutated historical decision #" + (i + 1));
    }
  }

  if (conflicts.length > 0) {
    return { ok: false, conflicts, mergedText: "", records: [] };
  }

  const merged: RepoDecisionRecord[] = [...base];
  const byId = new Map<string, string>();
  for (const r of base) byId.set(r.id, canonicalRecordBody(r));

  const oursAppends = ours.slice(base.length);
  const theirsAppends = theirs.slice(base.length);
  const allAppends = [...oursAppends, ...theirsAppends].sort((a, b) =>
    a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id),
  );

  for (const rec of allAppends) {
    const body = canonicalRecordBody(rec);
    const existingBody = byId.get(rec.id);
    if (existingBody !== undefined) {
      if (existingBody !== body) {
        conflicts.push("Conflicting parallel records for id '" + rec.id + "'");
      }
      continue;
    }
    byId.set(rec.id, body);
    merged.push(rec);
  }

  if (conflicts.length > 0) {
    return { ok: false, conflicts, mergedText: "", records: [] };
  }

  return {
    ok: true,
    conflicts: [],
    mergedText: serializeDecisionsJsonl(merged),
    records: merged,
  };
}
