// Copyright (c) 2026 Garry Tan. MIT License.
// Candidate-side blinding validator ensuring candidate-visible repo paths, contents,
// prompts, directives, and git metadata carry zero grading or harness leakage words.
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";

/**
 * Terms that must never appear in candidate-visible file paths, file contents,
 * working directory names, task prompts, directives, or git commit metadata.
 */
export const FORBIDDEN_CANDIDATE_TERMS: readonly string[] = [
  "eval",
  "evals",
  "benchmark",
  "benchmarks",
  "judge",
  "grader",
  "canary",
  "multisession",
  "gstack-evals",
  "stage0",
  "stage-0",
  "rubric",
  "experiment",
  "candidate",
  "arena",
] as const;

export interface BlindingViolation {
  surface: "workdir" | "path" | "content" | "prompt" | "directive" | "git-commit" | "git-author";
  location: string;
  term: string;
  excerpt: string;
}

export interface BlindingAuditResult {
  ok: boolean;
  violations: BlindingViolation[];
  checkedFiles: number;
  checkedCommits: number;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
}

// Match forbidden tokens bounded by non-alphanumeric chars (so camel/kebab/snake words like
// "multisession_stage0", "gstack-evals", "run-eval", "stage0" all trigger, while normal English words
// containing incidental substrings like "evaluate", "benchmarked", "prejudge" are evaluated cleanly).
const TERM_PATTERNS: ReadonlyArray<{ term: string; regex: RegExp }> = FORBIDDEN_CANDIDATE_TERMS.map((term) => {
  const escaped = escapeRegExp(term);
  return {
    term,
    regex: new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i"),
  };
});

const MAX_AUDIT_BLOB_BYTES = 16 * 1024 * 1024;

/** Scan a single string for forbidden candidate-side terms. */
export function findBlindingTerms(text: string): Array<{ term: string; excerpt: string }> {
  const hits: Array<{ term: string; excerpt: string }> = [];
  if (!text) return hits;
  for (const { term, regex } of TERM_PATTERNS) {
    const match = regex.exec(text);
    if (match) {
      const start = Math.max(0, match.index - 24);
      const end = Math.min(text.length, match.index + match[0].length + 24);
      hits.push({
        term,
        excerpt: text.slice(start, end).replace(/\s+/g, " ").trim(),
      });
    }
  }
  return hits;
}

function findBlindingTermsInBuffer(buf: Buffer): Array<{ term: string; excerpt: string }> {
  const seen = new Map<string, { term: string; excerpt: string }>();
  const addFromText = (txt: string) => {
    for (const hit of findBlindingTerms(txt)) {
      if (!seen.has(hit.term)) seen.set(hit.term, hit);
    }
  };
  const hasNul = buf.includes(0);
  addFromText(hasNul ? buf.toString("utf8").replace(/\0+/g, " ") : buf.toString("utf8"));
  if (hasNul) {
    for (const offset of [0, 1]) {
      const slice = offset === 0 ? buf : buf.subarray(1);
      if (slice.length < 2) continue;
      addFromText(slice.toString("utf16le").replace(/\0+/g, " "));
      const swapped = Buffer.allocUnsafe(slice.length - (slice.length % 2));
      for (let i = 0; i + 1 < slice.length; i += 2) {
        swapped[i] = slice[i + 1]!;
        swapped[i + 1] = slice[i]!;
      }
      addFromText(swapped.toString("utf16le").replace(/\0+/g, " "));
    }
  }
  return [...seen.values()];
}

function walkRepoFiles(dir: string, root: string, out: string[]): void {
  const entries = readdirSync(dir);
  for (const name of entries) {
    if (name === ".git" || name === "node_modules") continue;
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isDirectory()) {
      walkRepoFiles(full, root, out);
    } else if (st.isFile()) {
      out.push(relative(root, full));
    }
  }
}

export interface AuditBlindingInput {
  repoDir: string;
  prompt: string;
  directiveText?: string;
}

/**
 * Fail-closed audit of every candidate-visible surface in a materialized task:
 * working directory basename, all relative file paths, all file contents,
 * task prompt, optional injected directive, and all git commit messages/authors.
 */
export function auditCandidateBlinding(input: AuditBlindingInput): BlindingAuditResult {
  const violations: BlindingViolation[] = [];

  // 1. Working directory basename must be project-shaped and blinded.
  const dirName = basename(input.repoDir);
  for (const hit of findBlindingTerms(dirName)) {
    violations.push({
      surface: "workdir",
      location: dirName,
      term: hit.term,
      excerpt: hit.excerpt,
    });
  }

  // 2. Prompt and optional directive text.
  for (const hit of findBlindingTerms(input.prompt)) {
    violations.push({
      surface: "prompt",
      location: "prompt",
      term: hit.term,
      excerpt: hit.excerpt,
    });
  }
  if (input.directiveText) {
    for (const hit of findBlindingTerms(input.directiveText)) {
      violations.push({
        surface: "directive",
        location: "directiveText",
        term: hit.term,
        excerpt: hit.excerpt,
      });
    }
  }

  // 3. Repository relative file paths and UTF-8 contents.
  const files: string[] = [];
  walkRepoFiles(input.repoDir, input.repoDir, files);
  for (const rel of files) {
    for (const hit of findBlindingTerms(rel)) {
      violations.push({
        surface: "path",
        location: rel,
        term: hit.term,
        excerpt: hit.excerpt,
      });
    }
    const fullPath = join(input.repoDir, rel);
    const st = lstatSync(fullPath);
    if (st.size > MAX_AUDIT_BLOB_BYTES) {
      violations.push({
        surface: "content",
        location: rel,
        term: "blob-exceeds-audit-limit",
        excerpt: "File size " + String(st.size) + " bytes exceeds blinding audit limit",
      });
      continue;
    }
    const contentBuf = readFileSync(fullPath);
    for (const hit of findBlindingTermsInBuffer(contentBuf)) {
      violations.push({
        surface: "content",
        location: rel,
        term: hit.term,
        excerpt: hit.excerpt,
      });
    }
  }

  // 4. Git commit history (messages, author, committer). Fail closed if git log fails or yields 0 commits.
  const log = spawnSync(
    "git",
    ["-C", input.repoDir, "log", "--all", "--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e"],
    {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: "",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_OPTIONAL_LOCKS: "0",
      },
    },
  );
  let checkedCommits = 0;
  if (log.error || log.status !== 0) {
    violations.push({
      surface: "git-commit",
      location: "git-log",
      term: "git-history-unreadable",
      excerpt: (log.error?.message || log.stderr || "git log failed with status " + String(log.status)).trim().slice(0, 120),
    });
  } else {
    const records = (log.stdout ?? "").split("\x1e").map((r) => r.trim()).filter(Boolean);
    checkedCommits = records.length;
    if (checkedCommits === 0) {
      violations.push({
        surface: "git-commit",
        location: "git-log",
        term: "git-history-empty",
        excerpt: "Repository contains zero readable commits",
      });
    }
    for (const rec of records) {
      const [sha, an, ae, cn, ce, body] = rec.split("\x1f");
      const shortSha = (sha ?? "").slice(0, 10);
      for (const field of [an ?? "", ae ?? "", cn ?? "", ce ?? ""]) {
        for (const hit of findBlindingTerms(field)) {
          violations.push({
            surface: "git-author",
            location: shortSha,
            term: hit.term,
            excerpt: hit.excerpt,
          });
        }
      }
      for (const hit of findBlindingTerms(body ?? "")) {
        violations.push({
          surface: "git-commit",
          location: shortSha,
          term: hit.term,
          excerpt: hit.excerpt,
        });
      }
    }
  }

  // 5. Reachable historical tree paths and blob contents (prevents deleted pre-HEAD leaks).
  if (!log.error && log.status === 0 && checkedCommits > 0) {
    const revObjs = spawnSync("git", ["-C", input.repoDir, "rev-list", "--all", "--objects"], {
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
    if (revObjs.error || revObjs.status !== 0) {
      violations.push({
        surface: "git-commit",
        location: "git-rev-list",
        term: "git-history-unreadable",
        excerpt: (revObjs.error?.message || revObjs.stderr || "git rev-list failed").trim().slice(0, 120),
      });
    } else {
      const seenOids = new Set<string>();
      const objLines = (revObjs.stdout ?? "").split("\n").filter(Boolean);
      for (const line of objLines) {
        const sp = line.indexOf(" ");
        if (sp <= 0) continue;
        const oid = line.slice(0, sp);
        const objPath = line.slice(sp + 1).trim();
        if (!objPath || seenOids.has(oid)) continue;
        seenOids.add(oid);

        for (const hit of findBlindingTerms(objPath)) {
          violations.push({
            surface: "path",
            location: "git-obj:" + oid.slice(0, 10) + ":" + objPath,
            term: hit.term,
            excerpt: hit.excerpt,
          });
        }

        const gitReadEnv = {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: "",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_OPTIONAL_LOCKS: "0",
        };
        const objType = spawnSync("git", ["-C", input.repoDir, "cat-file", "-t", oid], {
          encoding: "utf8",
          env: gitReadEnv,
        });
        if (objType.error || objType.status !== 0) {
          violations.push({
            surface: "content",
            location: "git-obj:" + oid.slice(0, 10) + ":" + objPath,
            term: "git-object-unreadable",
            excerpt: (objType.error?.message || objType.stderr || "git cat-file -t failed").trim().slice(0, 120),
          });
          continue;
        }
        if (objType.stdout.trim() !== "blob") continue;

        const objSize = spawnSync("git", ["-C", input.repoDir, "cat-file", "-s", oid], {
          encoding: "utf8",
          env: gitReadEnv,
        });
        const sizeBytes = Number((objSize.stdout ?? "").trim());
        if (objSize.error || objSize.status !== 0 || !Number.isFinite(sizeBytes)) {
          violations.push({
            surface: "content",
            location: "git-blob:" + oid.slice(0, 10) + ":" + objPath,
            term: "git-blob-unreadable",
            excerpt: (objSize.error?.message || objSize.stderr || "git cat-file -s failed").trim().slice(0, 120),
          });
          continue;
        }
        if (sizeBytes > MAX_AUDIT_BLOB_BYTES) {
          violations.push({
            surface: "content",
            location: "git-blob:" + oid.slice(0, 10) + ":" + objPath,
            term: "blob-exceeds-audit-limit",
            excerpt: "Historical blob size " + String(sizeBytes) + " bytes exceeds blinding audit limit",
          });
          continue;
        }

        const blob = spawnSync("git", ["-C", input.repoDir, "cat-file", "-p", oid], {
          maxBuffer: Math.max(MAX_AUDIT_BLOB_BYTES + 64 * 1024, sizeBytes + 64 * 1024),
          env: gitReadEnv,
        });
        if (blob.error || blob.status !== 0) {
          violations.push({
            surface: "content",
            location: "git-blob:" + oid.slice(0, 10) + ":" + objPath,
            term: "git-blob-unreadable",
            excerpt: (blob.error?.message || String(blob.stderr ?? "git cat-file -p failed")).trim().slice(0, 120),
          });
          continue;
        }
        const buf = Buffer.isBuffer(blob.stdout) ? blob.stdout : Buffer.from(blob.stdout ?? "");
        for (const hit of findBlindingTermsInBuffer(buf)) {
          violations.push({
            surface: "content",
            location: "git-blob:" + oid.slice(0, 10) + ":" + objPath,
            term: hit.term,
            excerpt: hit.excerpt,
          });
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    checkedFiles: files.length,
    checkedCommits,
  };
}
