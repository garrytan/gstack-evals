// Copyright (c) 2026 Garry Tan. MIT License.
// Fail-closed 3-vector anti-leakage guard and isolated pre-task worktree builder.
// Explicitly blocks leakage through:
//   (a) later commits / post-cutoff git history / configured remotes
//   (b) post-task review findings / review trailers / reviewer verdict threads
//   (c) solution-derived lessons, notes, answer keys, or gold-patch hints
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { PatchEvalError, type PatchEvalTask } from "./types.ts";

export type LeakageVector =
  | "later_commits"
  | "post_task_review_findings"
  | "solution_derived_lessons"
  | "provenance_violation";

export interface LeakageFinding {
  vector: LeakageVector;
  location: string;
  detail: string;
}

export interface AntiLeakageReport {
  passed: boolean;
  findings: LeakageFinding[];
}

export interface AntiLeakageCheckOptions {
  /** Known post-cutoff commit SHAs (7-40 hex chars) forbidden in prompt/workspace. */
  forbiddenCommitShas?: readonly string[];
  /** Known post-cutoff fix PR references (e.g. "#621") forbidden in prompt/workspace. */
  forbiddenFixPrRefs?: readonly string[];
  /** Optional hidden test assertion needles forbidden in prompt/workspace. */
  forbiddenSolutionNeedles?: readonly string[];
  /** Optional materialized workspace directory to audit for git isolation & leakage. */
  workspaceDir?: string;
}

const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;
const BASE_HEAD_MARKER = "gstack-patch-eval-base";
const SUSPICIOUS_SEGMENT_RE =
  /(?:^|[^a-z])(lessons?|postmortems?|review[-_]?findings?|answer[-_]?keys?|solutions?)(?:$|[^a-z])/;

function isSuspiciousEntryName(entry: string): boolean {
  const normalized = entry.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
  return SUSPICIOUS_SEGMENT_RE.test(normalized);
}

const POST_TASK_REVIEW_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "review_finding_trailer", re: /\bReview-Finding\s*:/i },
  { label: "review_reader_tag", re: /\bp[0-3]\/(?:red-team|specialist|fix-check|outside-voice)#[0-9]+/i },
  { label: "post_landing_review_note", re: /\b(?:pre-landing review fixes|post-merge review|review verdict:\s*(?:request_changes|changes_requested|block))/i },
  { label: "review_bot_thread_quote", re: /\b(?:capy-ai\[bot\]|codex-review\[bot\]).*\b(?:finding|blocker|must-fix)\b/i },
];

const SOLUTION_LESSON_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "solution_lesson_note", re: /\b(?:lessons?[ _-]learned|solution[ _-]hint|gold[ _-]patch|answer[ _-]key|postmortem[ _-]fix|retrospective[ _-]lesson)\b/i },
  { label: "hidden_check_leak", re: /\b(?:hidden[ _-]behavioral[ _-]check|sealed[ _-]check|blocker_check_id)\b/i },
  { label: "followup_fix_spoiler", re: /\b(?:later fixed in|subsequently fixed by|fixed in follow-up pr|root cause was later fixed)\b/i },
];

const ISOLATED_GIT_ENV_BASE: Record<string, string> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

const HARDENED_GIT_CONFIG_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "diff.external=",
  "-c",
  "core.pager=cat",
] as const;

function buildMinimalSubprocessEnv(extraEnv?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    ...ISOLATED_GIT_ENV_BASE,
  };
  for (const key of ["HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TZ", "SYSTEMROOT"] as const) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  if (extraEnv) Object.assign(env, extraEnv);
  return env;
}

function gitRun(
  cwd: string,
  args: string[],
  extraEnv?: Record<string, string>,
): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("git", ["-C", cwd, ...HARDENED_GIT_CONFIG_ARGS, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: buildMinimalSubprocessEnv(extraEnv),
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
}

function scanContextText(
  text: unknown,
  location: string,
  opts: AntiLeakageCheckOptions,
  findings: LeakageFinding[],
): void {
  if (typeof text !== "string") return;
  const lower = text.toLowerCase();

  for (const sha of opts.forbiddenCommitShas ?? []) {
    const clean = sha.trim().toLowerCase();
    if (clean.length < 7) continue;
    const short7 = clean.slice(0, 7);
    const hexMatch = HEX_SHA_RE.test(clean)
      ? new RegExp("\\b" + short7 + "[0-9a-f]{0,33}\\b").test(lower)
      : new RegExp("\\b" + escapeRegExp(short7)).test(lower);
    if (lower.includes(clean) || hexMatch) {
      findings.push({
        vector: "later_commits",
        location,
        detail: "contains forbidden post-cutoff commit SHA prefix " + short7,
      });
    }
  }

  for (const ref of opts.forbiddenFixPrRefs ?? []) {
    const clean = ref.trim();
    if (!clean) continue;
    const escaped = escapeRegExp(clean);
    if (new RegExp(escaped + "(?![0-9])", "i").test(text)) {
      findings.push({
        vector: "later_commits",
        location,
        detail: "references forbidden post-cutoff fix PR " + clean,
      });
    }
  }

  for (const p of POST_TASK_REVIEW_PATTERNS) {
    if (p.re.test(text)) {
      findings.push({
        vector: "post_task_review_findings",
        location,
        detail: "matched post-task review pattern " + p.label,
      });
    }
  }

  for (const p of SOLUTION_LESSON_PATTERNS) {
    if (p.re.test(text)) {
      findings.push({
        vector: "solution_derived_lessons",
        location,
        detail: "matched solution-derived lesson pattern " + p.label,
      });
    }
  }

  for (const needle of opts.forbiddenSolutionNeedles ?? []) {
    if (needle.trim().length >= 8 && text.includes(needle)) {
      findings.push({
        vector: "solution_derived_lessons",
        location,
        detail: "contains forbidden hidden-check/solution needle",
      });
    }
  }
}

export function checkAntiLeakage(task: PatchEvalTask, opts: AntiLeakageCheckOptions = {}): AntiLeakageReport {
  const findings: LeakageFinding[] = [];

  if (!task.pretask_cutoff_utc || Number.isNaN(Date.parse(task.pretask_cutoff_utc))) {
    findings.push({
      vector: "provenance_violation",
      location: "task.pretask_cutoff_utc",
      detail: "missing or invalid ISO-8601 pretask_cutoff_utc",
    });
  }

  if (task.context_provenance !== "observed_pretask" && task.context_provenance !== "reconstructed") {
    findings.push({
      vector: "provenance_violation",
      location: "task.context_provenance",
      detail: "context_provenance must be observed_pretask or reconstructed",
    });
  }
  if (typeof task.context_provenance_note !== "string" || task.context_provenance_note.trim().length < 10) {
    findings.push({
      vector: "provenance_violation",
      location: "task.context_provenance_note",
      detail: "context_provenance_note must document how pre-task context was obtained",
    });
  } else {
    scanContextText(task.context_provenance_note, "task.context_provenance_note", opts, findings);
  }

  if (typeof task.initial_ask !== "string") {
    findings.push({
      vector: "provenance_violation",
      location: "task.initial_ask",
      detail: "initial_ask must be a string",
    });
  } else {
    scanContextText(task.initial_ask, "task.initial_ask", opts, findings);
  }

  const cutoffMs = Date.parse(task.pretask_cutoff_utc);
  if (!Array.isArray(task.timed_steers)) {
    findings.push({
      vector: "provenance_violation",
      location: "task.timed_steers",
      detail: "timed_steers must be an array",
    });
  } else {
    for (let i = 0; i < task.timed_steers.length; i++) {
      const s = task.timed_steers[i];
      if (!s || typeof s !== "object") {
        findings.push({
          vector: "provenance_violation",
          location: "task.timed_steers[" + i + "]",
          detail: "timed steer entry must be an object",
        });
        continue;
      }
      if (typeof s.t_offset_sec !== "number" || s.t_offset_sec < 0 || !Number.isFinite(s.t_offset_sec)) {
        findings.push({
          vector: "provenance_violation",
          location: "task.timed_steers[" + i + "].t_offset_sec",
          detail: "negative or non-finite t_offset_sec",
        });
      }
      if (task.context_provenance === "observed_pretask" && s.source_kind === "reconstructed_steer") {
        findings.push({
          vector: "provenance_violation",
          location: "task.timed_steers[" + i + "].source_kind",
          detail: "reconstructed_steer cannot appear inside observed_pretask task",
        });
      }
      if (s.observed_at_utc) {
        const steerMs = Date.parse(s.observed_at_utc);
        if (Number.isNaN(steerMs)) {
          findings.push({
            vector: "provenance_violation",
            location: "task.timed_steers[" + i + "].observed_at_utc",
            detail: "invalid observed_at_utc timestamp",
          });
        } else if (Number.isFinite(cutoffMs) && steerMs > cutoffMs) {
          findings.push({
            vector: "later_commits",
            location: "task.timed_steers[" + i + "].observed_at_utc",
            detail: "timed steer timestamp exceeds pretask_cutoff_utc",
          });
        }
      }
      if (typeof s.steer_text !== "string") {
        findings.push({
          vector: "provenance_violation",
          location: "task.timed_steers[" + i + "].steer_text",
          detail: "steer_text must be a string",
        });
      } else {
        scanContextText(s.steer_text, "task.timed_steers[" + i + "].steer_text", opts, findings);
      }
    }
  }

  if (opts.workspaceDir) {
    auditWorkspaceIsolation(opts.workspaceDir, cutoffMs, opts, findings);
  }

  return { passed: findings.length === 0, findings };
}

function loadPretaskTrackedPaths(workspaceDir: string): { files: Set<string>; dirs: Set<string> } | null {
  const ls = gitRun(workspaceDir, ["ls-tree", "-r", "-z", "--name-only", "HEAD"]);
  if (ls.status !== 0) return null;
  const files = new Set<string>();
  const dirs = new Set<string>();
  for (const rawPath of ls.stdout.split("\0")) {
    if (!rawPath) continue;
    const norm = rawPath.replace(/\\/g, "/");
    files.add(norm);
    const parts = norm.split("/");
    for (let i = 1; i < parts.length; i++) {
      dirs.add(parts.slice(0, i).join("/"));
    }
  }
  return { files, dirs };
}

function walkWorkspaceSuspiciousFiles(
  rootDir: string,
  currentDir: string,
  pretaskTracked: { files: Set<string>; dirs: Set<string> } | null,
  findings: LeakageFinding[],
): void {
  let entries: string[];
  try {
    entries = readdirSync(currentDir);
  } catch (err) {
    findings.push({
      vector: "solution_derived_lessons",
      location: "workspace.fs:" + relative(rootDir, currentDir),
      detail: "unable to read workspace directory: " + (err instanceof Error ? err.message : String(err)),
    });
    return;
  }

  for (const entry of entries) {
    if (entry === ".git" || entry === "node_modules") continue;
    const full = join(currentDir, entry);
    const rel = relative(rootDir, full);
    const relPosix = rel.replace(/\\/g, "/");
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(full);
    } catch {
      st = null;
    }
    const isDir = Boolean(st && st.isDirectory() && !st.isSymbolicLink());
    const existedAtPretask =
      pretaskTracked !== null && (isDir ? pretaskTracked.dirs.has(relPosix) : pretaskTracked.files.has(relPosix));
    if (!existedAtPretask && isSuspiciousEntryName(entry)) {
      findings.push({
        vector: "solution_derived_lessons",
        location: "workspace.file:" + rel,
        detail: "suspicious post-task lesson or answer-key file in workspace",
      });
    }
    if (isDir) {
      walkWorkspaceSuspiciousFiles(rootDir, full, pretaskTracked, findings);
    }
  }
}

function auditWorkspaceIsolation(
  workspaceDir: string,
  cutoffMs: number,
  opts: AntiLeakageCheckOptions,
  findings: LeakageFinding[],
): void {
  if (!existsSync(workspaceDir)) {
    findings.push({
      vector: "later_commits",
      location: "workspaceDir",
      detail: "workspace directory does not exist",
    });
    return;
  }

  const inside = gitRun(workspaceDir, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.status !== 0 || inside.stdout.trim() !== "true") {
    findings.push({
      vector: "later_commits",
      location: "workspace.git.worktree",
      detail: "workspace is not a readable git worktree (fail-closed): " + (inside.stderr.trim() || "status=" + inside.status),
    });
  }

  const remotes = gitRun(workspaceDir, ["remote"]);
  if (remotes.status !== 0) {
    findings.push({
      vector: "later_commits",
      location: "workspace.git.remote",
      detail: "git remote inspection failed (fail-closed): " + remotes.stderr.trim(),
    });
  } else if (remotes.stdout.trim().length > 0) {
    findings.push({
      vector: "later_commits",
      location: "workspace.git.remote",
      detail: "isolated workspace still has configured git remotes: " + remotes.stdout.trim().replace(/\s+/g, ","),
    });
  }

  const tags = gitRun(workspaceDir, ["tag", "-l"]);
  if (tags.status !== 0) {
    findings.push({
      vector: "later_commits",
      location: "workspace.git.tags",
      detail: "git tag inspection failed (fail-closed): " + tags.stderr.trim(),
    });
  } else if (tags.stdout.trim().length > 0) {
    findings.push({
      vector: "later_commits",
      location: "workspace.git.tags",
      detail: "isolated workspace contains git tags that may leak future releases",
    });
  }

  const logRes = gitRun(workspaceDir, ["log", "--all", "--format=%H%x1f%cI%x1f%s%x1f%b%x00"]);
  if (logRes.status !== 0) {
    findings.push({
      vector: "later_commits",
      location: "workspace.git.log",
      detail: "git log inspection failed (fail-closed): " + logRes.stderr.trim(),
    });
  } else {
    for (const rawRec of logRes.stdout.split("\0")) {
      const rec = rawRec.replace(/^\r?\n/, "");
      if (!rec.trim()) continue;
      const [sha = "", iso = "", subj = "", body = ""] = rec.split("\x1f");
      const commitMs = Date.parse(iso);
      if (Number.isFinite(cutoffMs) && Number.isFinite(commitMs) && commitMs > cutoffMs + 60_000) {
        findings.push({
          vector: "later_commits",
          location: "workspace.git.log:" + sha.slice(0, 12),
          detail: "commit timestamp " + iso + " is after pretask_cutoff_utc",
        });
      }
      for (const fsha of opts.forbiddenCommitShas ?? []) {
        const clean = fsha.trim().toLowerCase();
        if (clean.length >= 7 && sha.toLowerCase().startsWith(clean.slice(0, 7))) {
          findings.push({
            vector: "later_commits",
            location: "workspace.git.log:" + sha.slice(0, 12),
            detail: "forbidden post-cutoff commit exists in workspace git history",
          });
        }
      }
      scanContextText(subj, "workspace.git.commit_subject:" + sha.slice(0, 12), opts, findings);
      if (body.trim()) {
        scanContextText(body, "workspace.git.commit_body:" + sha.slice(0, 12), opts, findings);
      }
    }
  }

  const pretaskTracked = loadPretaskTrackedPaths(workspaceDir);
  walkWorkspaceSuspiciousFiles(workspaceDir, workspaceDir, pretaskTracked, findings);
}

export function assertAntiLeakage(task: PatchEvalTask, opts: AntiLeakageCheckOptions = {}): void {
  const report = checkAntiLeakage(task, opts);
  if (!report.passed) {
    const msg = report.findings.map((f) => "[" + f.vector + "] " + f.location + ": " + f.detail).join("; ");
    throw new PatchEvalError("E_PATCH_EVAL_LEAKAGE", msg);
  }
}

/**
 * Link third-party packages from sourceRepoDir/node_modules into outDir/node_modules
 * WITHOUT leaking workspace/file symlinks pointing back into sourceRepoDir outside node_modules.
 * If a workspace package symlink points into sourceRepoDir/<rel>, re-link it to outDir/<rel>
 * when present in the isolated pretask snapshot, otherwise omit it.
 */
function materializeIsolatedNodeModules(sourceRepoDir: string, outDir: string): void {
  const srcNm = join(sourceRepoDir, "node_modules");
  const dstNm = join(outDir, "node_modules");
  if (!existsSync(srcNm) || existsSync(dstNm)) return;

  const realSrcRepo = realpathSync(resolve(sourceRepoDir));
  const realSrcNm = realpathSync(srcNm);
  const realOutDir = realpathSync(resolve(outDir));

  const isUnder = (base: string, target: string) => target === base || target.startsWith(base + sep);
  const isWorkspaceEscapeTarget = (target: string) => isUnder(realSrcRepo, target) && !isUnder(realSrcNm, target);
  const mirroredStoreRoots = new Set<string>();

  const hasWorkspaceEscapeLink = (dir: string, depth: number): boolean => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return false;
    }
    for (const sub of entries) {
      const full = join(dir, sub);
      let st: ReturnType<typeof lstatSync> | null = null;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        try {
          if (isWorkspaceEscapeTarget(realpathSync(full))) return true;
        } catch {
          continue;
        }
      } else if (st.isDirectory() && depth > 0 && (sub === "node_modules" || sub.startsWith("@") || sub === ".bin" || depth >= 2)) {
        if (hasWorkspaceEscapeLink(full, depth - 1)) return true;
      }
    }
    return false;
  };

  const dirHasImmediateWorkspaceEscape = (dir: string): boolean => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return false;
    }
    for (const sub of entries) {
      const full = join(dir, sub);
      let st: ReturnType<typeof lstatSync> | null = null;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        try {
          if (isWorkspaceEscapeTarget(realpathSync(full))) return true;
        } catch {
          continue;
        }
      } else if (st.isDirectory() && sub.startsWith("@")) {
        if (dirHasImmediateWorkspaceEscape(full)) return true;
      }
    }
    return false;
  };

  const linkEntry = (srcEntry: string, dstEntry: string) => {
    let realTarget: string;
    try {
      realTarget = realpathSync(srcEntry);
    } catch {
      return;
    }
    if (isWorkspaceEscapeTarget(realTarget)) {
      const relInRepo = relative(realSrcRepo, realTarget);
      const isolatedTarget = join(realOutDir, relInRepo);
      if (existsSync(isolatedTarget)) {
        symlinkSync(isolatedTarget, dstEntry);
      }
      return;
    }
    for (const storeRoot of mirroredStoreRoots) {
      if (isUnder(storeRoot, realTarget)) {
        const relInNm = relative(realSrcNm, realTarget);
        const mirroredTarget = join(realOutDir, "node_modules", relInNm);
        if (resolve(mirroredTarget) !== resolve(dstEntry)) {
          symlinkSync(mirroredTarget, dstEntry);
          return;
        }
      }
    }
    symlinkSync(srcEntry, dstEntry);
  };

  const materializeRealCopy = (srcPath: string, dstPath: string): void => {
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(srcPath);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) {
      linkEntry(srcPath, dstPath);
      return;
    }
    if (st.isDirectory()) {
      mkdirSync(dstPath, { recursive: true });
      for (const child of readdirSync(srcPath)) {
        materializeRealCopy(join(srcPath, child), join(dstPath, child));
      }
      return;
    }
    if (st.isFile()) {
      copyFileSync(srcPath, dstPath);
    }
  };

  const mirrorStoreDir = (srcDir: string, dstDir: string, depth: number): void => {
    mkdirSync(dstDir, { recursive: true });
    const immediateEscape = dirHasImmediateWorkspaceEscape(srcDir);
    for (const sub of readdirSync(srcDir)) {
      const s = join(srcDir, sub);
      const d = join(dstDir, sub);
      let st: ReturnType<typeof lstatSync> | null = null;
      try {
        st = lstatSync(s);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        linkEntry(s, d);
      } else if (st.isDirectory()) {
        if (immediateEscape) {
          if (sub.startsWith("@")) {
            mkdirSync(d, { recursive: true });
            for (const pkg of readdirSync(s)) {
              materializeRealCopy(join(s, pkg), join(d, pkg));
            }
          } else {
            // Materialize sibling package under outDir so Node/Bun realpath stays isolated from sourceRepoDir
            materializeRealCopy(s, d);
          }
        } else if (depth > 0 && hasWorkspaceEscapeLink(s, depth - 1)) {
          mirrorStoreDir(s, d, depth - 1);
        } else {
          // Pure third-party subtree with zero workspace escapes: link directly to source store entry (never self-link)
          symlinkSync(s, d);
        }
      } else if (st.isFile()) {
        copyFileSync(s, d);
      }
    }
  };

  mkdirSync(dstNm, { recursive: true });
  const topNames = readdirSync(srcNm);

  // Phase 1: detect and mirror .bun/.pnpm stores containing workspace escapes first
  for (const name of topNames) {
    if (name !== ".bun" && name !== ".pnpm") continue;
    const srcEntry = join(srcNm, name);
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(srcEntry);
    } catch {
      continue;
    }
    if (st.isDirectory() && !st.isSymbolicLink() && hasWorkspaceEscapeLink(srcEntry, 4)) {
      let realStore: string | null = null;
      try {
        realStore = realpathSync(srcEntry);
      } catch {
        realStore = null;
      }
      if (realStore) mirroredStoreRoots.add(realStore);
    }
  }
  for (const name of topNames) {
    if (name !== ".bun" && name !== ".pnpm") continue;
    const srcEntry = join(srcNm, name);
    const dstEntry = join(dstNm, name);
    let realEntry = "";
    try {
      realEntry = realpathSync(srcEntry);
    } catch {
      continue;
    }
    if (mirroredStoreRoots.has(realEntry)) {
      mirrorStoreDir(srcEntry, dstEntry, 4);
    } else {
      linkEntry(srcEntry, dstEntry);
    }
  }

  // Phase 2: link remaining top-level entries, redirecting targets inside mirrored stores to outDir
  for (const name of topNames) {
    if (name === ".bun" || name === ".pnpm") continue;
    const srcEntry = join(srcNm, name);
    const dstEntry = join(dstNm, name);
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(srcEntry);
    } catch {
      st = null;
    }
    if (st && st.isDirectory() && !st.isSymbolicLink() && (name.startsWith("@") || name === ".bin")) {
      mkdirSync(dstEntry, { recursive: true });
      for (const sub of readdirSync(srcEntry)) {
        linkEntry(join(srcEntry, sub), join(dstEntry, sub));
      }
      continue;
    }
    linkEntry(srcEntry, dstEntry);
  }
}

/**
 * Materializes an airtight, remote-free, single-commit isolated git worktree from
 * pretask_base_sha using git archive (so zero future commits/tags/objects exist in .git),
 * then applies the starting patch as working-tree changes.
 */
export function materializeIsolatedPreTaskWorktree(options: {
  sourceRepoDir: string;
  pretaskBaseSha: string;
  pretaskCutoffUtc: string;
  startingPatchDiff: string;
  outDir: string;
}): { outDir: string; isolatedBaseHead: string } {
  if (!HEX_SHA_RE.test(options.pretaskBaseSha.trim())) {
    throw new PatchEvalError(
      "E_PATCH_EVAL_LEAKAGE",
      "pretaskBaseSha must be a 7-40 char hex commit SHA: " + options.pretaskBaseSha,
    );
  }
  const cleanSha = options.pretaskBaseSha.trim();

  rmSync(options.outDir, { recursive: true, force: true });
  mkdirSync(options.outDir, { recursive: true });

  const archiveTar = options.outDir + ".archive.tar";
  try {
    const arch = gitRun(options.sourceRepoDir, ["archive", "--output=" + archiveTar, cleanSha]);
    if (arch.status !== 0) {
      throw new PatchEvalError(
        "E_PATCH_EVAL_LEAKAGE",
        "git archive failed for " + cleanSha + ": " + arch.stderr,
      );
    }
    const untar = spawnSync("tar", ["-xf", archiveTar, "-C", options.outDir], {
      encoding: "utf8",
      env: buildMinimalSubprocessEnv(),
    });
    if (untar.status !== 0) {
      throw new PatchEvalError(
        "E_PATCH_EVAL_LEAKAGE",
        "tar extract failed: " + (untar.stderr ?? ""),
      );
    }
  } finally {
    rmSync(archiveTar, { force: true });
  }

  const dateExtraEnv = {
    GIT_AUTHOR_DATE: options.pretaskCutoffUtc,
    GIT_COMMITTER_DATE: options.pretaskCutoffUtc,
    GIT_AUTHOR_NAME: "eval-sandbox",
    GIT_AUTHOR_EMAIL: "eval-sandbox@example.invalid",
    GIT_COMMITTER_NAME: "eval-sandbox",
    GIT_COMMITTER_EMAIL: "eval-sandbox@example.invalid",
  };
  const runInit = (args: string[]) => {
    const r = gitRun(options.outDir, ["-c", "commit.gpgsign=false", ...args], dateExtraEnv);
    if (r.status !== 0) {
      throw new PatchEvalError("E_PATCH_EVAL_LEAKAGE", "git " + args.join(" ") + " failed: " + r.stderr);
    }
    return r.stdout.trim();
  };

  runInit(["init", "-q"]);
  runInit(["add", "-f", "-A"]);
  runInit(["commit", "--allow-empty", "-q", "-m", "pretask-base-snapshot"]);
  const isolatedBaseHead = runInit(["rev-parse", "HEAD"]);
  writeFileSync(join(options.outDir, ".git", BASE_HEAD_MARKER), isolatedBaseHead + "\n", "utf8");

  if (options.startingPatchDiff.trim().length > 0) {
    const patchFile = join(options.outDir, ".__starting_patch.tmp.diff");
    writeFileSync(patchFile, options.startingPatchDiff, "utf8");
    try {
      const apply = gitRun(options.outDir, ["apply", "--whitespace=nowarn", patchFile]);
      if (apply.status !== 0) {
        throw new PatchEvalError(
          "E_PATCH_EVAL_MISMATCH",
          "starting patch failed to apply cleanly to pretask_base_sha: " + apply.stderr,
        );
      }
    } finally {
      rmSync(patchFile, { force: true });
    }
  }

  materializeIsolatedNodeModules(options.sourceRepoDir, options.outDir);

  return { outDir: options.outDir, isolatedBaseHead };
}

function resolveIsolatedBaseHead(worktreeDir: string, explicitBase?: string): string {
  if (explicitBase !== undefined) {
    const clean = explicitBase.trim();
    if (!HEX_SHA_RE.test(clean)) {
      throw new PatchEvalError("E_PATCH_EVAL_MISMATCH", "invalid isolatedBaseHead SHA: " + explicitBase);
    }
    return clean;
  }
  const markerPath = join(worktreeDir, ".git", BASE_HEAD_MARKER);
  if (existsSync(markerPath)) {
    const saved = readFileSync(markerPath, "utf8").trim();
    if (HEX_SHA_RE.test(saved)) return saved;
  }
  const rootRes = gitRun(worktreeDir, ["rev-list", "--max-parents=0", "HEAD"]);
  const roots = rootRes.stdout.trim().split(/\r?\n/).filter(Boolean);
  if (rootRes.status !== 0 || roots.length === 0 || !HEX_SHA_RE.test(roots[0]!)) {
    throw new PatchEvalError(
      "E_PATCH_EVAL_MISMATCH",
      "unable to resolve isolatedBaseHead in worktree: " + rootRes.stderr.trim(),
    );
  }
  return roots[0]!;
}

/**
 * Read current full working-tree + committed unified diff (including untracked files)
 * relative to isolatedBaseHead, so agent commits inside the isolated worktree are never lost.
 */
export function captureWorktreePatch(worktreeDir: string, isolatedBaseHead?: string): string {
  const baseCommit = resolveIsolatedBaseHead(worktreeDir, isolatedBaseHead);
  const lsUntracked = gitRun(worktreeDir, ["ls-files", "-z", "--others", "--exclude-standard"]);
  if (lsUntracked.status !== 0) {
    throw new PatchEvalError(
      "E_PATCH_EVAL_MISMATCH",
      "git ls-files failed in worktree: " + lsUntracked.stderr.trim(),
    );
  }
  const untracked = lsUntracked.stdout
    .split("\0")
    .filter((s) => s.length > 0 && s !== "node_modules" && !s.startsWith("node_modules/"));
  if (untracked.length > 0) {
    const addRes = gitRun(worktreeDir, ["add", "-N", "--", ...untracked]);
    if (addRes.status !== 0) {
      throw new PatchEvalError(
        "E_PATCH_EVAL_MISMATCH",
        "git add -N failed in worktree: " + addRes.stderr.trim(),
      );
    }
  }
  const diff = gitRun(worktreeDir, ["diff", "--binary", "--no-ext-diff", "--no-textconv", "-M", baseCommit, "--", ".", ":!node_modules"]);
  if (diff.status !== 0) {
    throw new PatchEvalError(
      "E_PATCH_EVAL_MISMATCH",
      "git diff failed against isolatedBaseHead " + baseCommit + ": " + diff.stderr.trim(),
    );
  }
  return diff.stdout;
}

/**
 * Canonicalize a unified diff against pretaskBaseSha using the same isolated worktree
 * and captureWorktreePatch flags (--binary --no-ext-diff -M), so clean-control and churn
 * comparisons are invariant to rename/binary/context formatting differences.
 */
export function canonicalizePatchAtPretaskBase(options: {
  sourceRepoDir: string;
  pretaskBaseSha: string;
  pretaskCutoffUtc: string;
  patchDiff: string;
}): string {
  const scratch = mkdtempSync(join(tmpdir(), "patch-eval-canon-"));
  const workDir = join(scratch, "work");
  try {
    const mat = materializeIsolatedPreTaskWorktree({
      sourceRepoDir: options.sourceRepoDir,
      pretaskBaseSha: options.pretaskBaseSha,
      pretaskCutoffUtc: options.pretaskCutoffUtc,
      startingPatchDiff: options.patchDiff,
      outDir: workDir,
    });
    return captureWorktreePatch(workDir, mat.isolatedBaseHead);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
