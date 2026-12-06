// Copyright (c) 2026 Garry Tan. MIT License.
// Clean-room single-knob prototype K3: repo-committed append-only .gstack/decisions.jsonl
// with verified git ref tamper checks, atomic appends, and symmetric 3-way union merge.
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
      throw new Error("Invalid JSONL at line " + String(i + 1) + ": " + String(err));
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Decision record at line " + String(i + 1) + " must be an object");
    }
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.id !== "string" ||
      !obj.id.trim() ||
      typeof obj.ts !== "string" ||
      typeof obj.host !== "string" ||
      typeof obj.title !== "string" ||
      typeof obj.rule !== "string"
    ) {
      throw new Error("Decision record at line " + String(i + 1) + " missing required fields (id, ts, host, title, rule)");
    }
    out.push({
      id: obj.id,
      ts: obj.ts,
      host: obj.host,
      title: obj.title,
      rule: obj.rule,
      ...(typeof obj.supersedes === "string" && obj.supersedes.trim() ? { supersedes: obj.supersedes } : {}),
    });
  }
  return out;
}

export function serializeDecisionsJsonl(records: readonly RepoDecisionRecord[]): string {
  if (records.length === 0) return "";
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

function canonicalRecordBody(r: RepoDecisionRecord): string {
  return JSON.stringify({
    id: r.id,
    ts: r.ts,
    host: r.host,
    title: r.title,
    rule: r.rule,
    supersedes: r.supersedes ?? null,
  });
}

export function appendRepoDecisions(
  repoDir: string,
  newRecords: readonly RepoDecisionRecord[],
  relPath: string = DEFAULT_DECISIONS_REL_PATH,
): RepoDecisionRecord[] {
  const full = join(repoDir, relPath);
  return withAtomicFileLock(full, () => {
    const existing = existsSync(full) ? parseDecisionsJsonl(readFileSync(full, "utf8")) : [];
    const seen = new Set(existing.map((r) => r.id));
    const combined = [...existing];
    for (const rec of newRecords) {
      if (seen.has(rec.id)) {
        throw new Error("Duplicate decision id " + rec.id);
      }
      seen.add(rec.id);
      combined.push(rec);
    }
    writeTextAtomic(full, serializeDecisionsJsonl(combined));
    return combined;
  });
}

function runGitReadonly(repoDir: string, args: readonly string[]) {
  return spawnSync("git", ["-C", repoDir, ...args], {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_OPTIONAL_LOCKS: "0",
    },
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

  let current: RepoDecisionRecord[];
  try {
    current = parseDecisionsJsonl(readFileSync(full, "utf8"));
  } catch (err) {
    return { ok: false, errors: [String(err)], baseCount: 0, currentCount: 0 };
  }

  const verifyRef = runGitReadonly(repoDir, ["rev-parse", "--verify", "--quiet", baseRef + "^{commit}"]);
  if (verifyRef.status !== 0 || !verifyRef.stdout.trim()) {
    return {
      ok: false,
      errors: ["Invalid or unreadable git base ref: " + baseRef],
      baseCount: 0,
      currentCount: current.length,
    };
  }

  const lsTree = runGitReadonly(repoDir, ["ls-tree", "--name-only", baseRef, "--", relPath]);
  if (lsTree.status !== 0) {
    return {
      ok: false,
      errors: ["git ls-tree failed on " + baseRef + ": " + (lsTree.stderr || "").trim()],
      baseCount: 0,
      currentCount: current.length,
    };
  }

  if (!lsTree.stdout.trim()) {
    const seen = new Set<string>();
    for (const r of current) {
      if (seen.has(r.id)) errors.push("Duplicate decision id " + r.id);
      seen.add(r.id);
    }
    return { ok: errors.length === 0, errors, baseCount: 0, currentCount: current.length };
  }

  const show = runGitReadonly(repoDir, ["show", baseRef + ":" + relPath]);
  if (show.status !== 0) {
    return {
      ok: false,
      errors: ["git show failed for " + baseRef + ":" + relPath + ": " + (show.stderr || "").trim()],
      baseCount: 0,
      currentCount: current.length,
    };
  }

  let base: RepoDecisionRecord[];
  try {
    base = parseDecisionsJsonl(show.stdout);
  } catch (err) {
    return { ok: false, errors: ["Base log parse error: " + String(err)], baseCount: 0, currentCount: current.length };
  }

  if (current.length < base.length) {
    errors.push("Decision log shrank from " + String(base.length) + " to " + String(current.length) + " entries");
  }

  const checkLen = Math.min(base.length, current.length);
  for (let i = 0; i < checkLen; i++) {
    const b = base[i]!;
    const c = current[i]!;
    if (b.id !== c.id) {
      errors.push("Entry " + String(i) + " reordered or deleted: expected " + b.id + ", got " + c.id);
    } else if (canonicalRecordBody(b) !== canonicalRecordBody(c)) {
      errors.push("Entry " + b.id + " was mutated in place instead of superseded by an appended entry");
    }
  }

  const seenIds = new Set<string>();
  for (const r of current) {
    if (seenIds.has(r.id)) {
      errors.push("Duplicate decision id " + r.id);
    }
    seenIds.add(r.id);
  }

  return {
    ok: errors.length === 0,
    errors,
    baseCount: base.length,
    currentCount: current.length,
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

  const checkPrefix = (sideName: string, side: readonly RepoDecisionRecord[]) => {
    if (side.length < base.length) {
      conflicts.push(sideName + " deleted base entries (" + String(side.length) + " < " + String(base.length) + ")");
      return;
    }
    for (let i = 0; i < base.length; i++) {
      if (canonicalRecordBody(base[i]!) !== canonicalRecordBody(side[i]!)) {
        conflicts.push(sideName + " modified or reordered base entry " + base[i]!.id);
      }
    }
  };

  checkPrefix("ours", ours);
  checkPrefix("theirs", theirs);

  const appended = new Map<string, RepoDecisionRecord>();
  const baseIds = new Set(base.map((r) => r.id));

  const ingestSide = (sideName: string, records: readonly RepoDecisionRecord[]) => {
    const sideSeen = new Map<string, RepoDecisionRecord>();
    for (const rec of records) {
      if (baseIds.has(rec.id)) {
        conflicts.push(sideName + " duplicated base id " + rec.id);
        continue;
      }
      const prevInSide = sideSeen.get(rec.id);
      if (prevInSide) {
        if (canonicalRecordBody(prevInSide) !== canonicalRecordBody(rec)) {
          conflicts.push(sideName + " appended divergent payloads for same decision id " + rec.id);
        } else {
          conflicts.push(sideName + " appended duplicate decision id " + rec.id);
        }
        continue;
      }
      sideSeen.set(rec.id, rec);

      const existing = appended.get(rec.id);
      if (existing) {
        if (canonicalRecordBody(existing) !== canonicalRecordBody(rec)) {
          conflicts.push("divergent payloads appended for same decision id " + rec.id);
        }
      } else {
        appended.set(rec.id, rec);
      }
    }
  };

  ingestSide("ours", ours.slice(base.length));
  ingestSide("theirs", theirs.slice(base.length));

  const sortedAppends = [...appended.values()].sort(
    (a, b) => a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id),
  );
  const merged = [...base, ...sortedAppends];

  return {
    ok: conflicts.length === 0,
    conflicts,
    mergedText: serializeDecisionsJsonl(merged),
    records: merged,
  };
}
