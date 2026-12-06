// Coding and PR evaluation sandbox leak hygiene (R149).
//
// auditSandboxRepo checks a prepared git repository fail-closed for leak channels:
// upstream remotes, tags, non-HEAD branches or extra refs, reflogs, stashes, fetch/merge
// state files, object alternates/grafts, nested .git repositories, unreachable objects, and
// any reachable or unreferenced commit whose author or committer timestamp is strictly
// after cutoffIso. sanitizeSandboxRepo strips those channels, repacks/prunes loose and
// packed unreachable objects (with optional orphan-collapse when HEAD itself is post-cutoff),
// and re-audits fail-closed with E_SANDBOX_HYGIENE if any leak remains.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";

export class SandboxHygieneError extends Error {
  readonly code = "E_SANDBOX_HYGIENE" as const;

  constructor(readonly problems: readonly string[], message?: string) {
    super(message ?? "E_SANDBOX_HYGIENE: " + problems.join("; "));
    this.name = "SandboxHygieneError";
  }
}

export interface SandboxHygieneOptions {
  /**
   * Optional ISO-8601 timestamp with explicit timezone offset or Z (for example
   * "2026-01-01T00:00:00Z"). Any reachable or unreferenced commit whose author or
   * committer timestamp is strictly after this instant fails the audit.
   */
  cutoffIso?: string;
  /**
   * Additional full git refnames explicitly allowed alongside HEAD's branch (for example
   * review-unit base refs refs/heads/main, refs/remotes/origin/main, refs/remotes/origin/HEAD).
   * Allowed refs are still subject to cutoffIso commit timestamp checks.
   */
  allowedRefs?: readonly string[];
  /**
   * Action when HEAD or an ancestor of HEAD has a timestamp strictly after cutoffIso during
   * sanitizeSandboxRepo:
   * - "fail" (default, fail-closed): leave HEAD intact and throw E_SANDBOX_HYGIENE.
   * - "orphan-collapse" (explicit opt-in; keeps HEAD's working tree): collapse HEAD's tree
   *   into a single root commit timestamped at cutoffIso, then repack and prune prior history.
   *   Use only when the checked-out working tree itself is verified pre-cutoff.
   */
  onPostCutoffHead?: "orphan-collapse" | "fail";
  /** Check for nested .git entries or submodule gitlinks inside the working tree (default true). */
  checkNestedGit?: boolean;
  /** Allow uninitialized 160000 submodule gitlinks that have no populated .git directory or .git/modules on disk (default false). */
  allowUninitializedGitlinks?: boolean;
  /** Skip the git fsck --unreachable check when a caller already ran it (default false). */
  skipUnreachableCheck?: boolean;
  /**
   * Optional predicate allowing explicitly verified skip-worktree ('S') paths (for example
   * pre-stripped executable config files in review units). Never applies to assume-unchanged bits.
   */
  allowedSkipWorktreePath?: (repoRelPath: string) => boolean;
}

export interface PostCutoffCommit {
  oid: string;
  authorEpoch: number;
  committerEpoch: number;
  reachable: boolean;
}

export interface SandboxAuditDetails {
  remotes: string[];
  remoteConfigKeys: string[];
  extraHeaderConfigKeys: string[];
  unsafeConfigKeys: string[];
  tags: string[];
  extraBranches: string[];
  extraRefs: string[];
  hasReflogs: boolean;
  hasStash: boolean;
  leftoverFiles: string[];
  hasAlternates: boolean;
  nestedGitPaths: string[];
  maskedIndexFiles: string[];
  dirtyTrackedFiles: string[];
  unreachableObjects: number;
  postCutoffCommits: PostCutoffCommit[];
}

export interface SandboxAuditResult {
  ok: boolean;
  code: "E_SANDBOX_HYGIENE" | null;
  repoDir: string;
  cutoffIso: string | null;
  problems: string[];
  details: SandboxAuditDetails;
}

export interface SandboxSanitizeResult {
  ok: true;
  repoDir: string;
  cutoffIso: string | null;
  removedRemotes: string[];
  removedExtraHeaderKeys: string[];
  removedTags: string[];
  removedRefs: string[];
  removedStash: boolean;
  removedReflogs: boolean;
  removedLeftovers: string[];
  orphanCollapsed: boolean;
  headAfter: string;
  audit: SandboxAuditResult;
}

const ISO_WITH_TZ =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;
const HTTP_EXTRA_HEADER_REGEXP = "^http\\.(.+\\.)?extraheader$";
const UNSAFE_LOCAL_CONFIG_REGEXP =
  "^(filter\\..+\\.(clean|smudge|process)|diff\\..+\\.textconv|core\\.(sshcommand|fsmonitor|fsmonitorhookversion|hookspath)|include\\.path|includeif\\..+\\.path|extensions\\.worktreeconfig)$";

function redactGitConfigKey(key: string): string {
  return key.replace(/(:\/\/)([^/@\s]+@)/g, "$1[REDACTED]@");
}

/**
 * Parses `git config --includes --show-scope --name-only --get-regexp` output, dropping only
 * `command`-scope keys (our own `-c core.hooksPath=/dev/null -c core.fsmonitor=false` flags)
 * while preserving every repo-local, worktree, and include.path/includeIf key.
 */
function parseScopedConfigKeys(stdout: string): string[] {
  const keys: string[] = [];
  for (const line of nonEmptyLines(stdout)) {
    const tab = line.indexOf("\t");
    if (tab === -1) {
      keys.push(line.trim());
      continue;
    }
    const scope = line.slice(0, tab).trim().toLowerCase();
    const key = line.slice(tab + 1).trim();
    if (scope === "command" || !key) continue;
    keys.push(key);
  }
  return [...new Set(keys)].sort();
}
const LEFTOVER_STATE_FILES = [
  "FETCH_HEAD",
  "ORIG_HEAD",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "AUTO_MERGE",
  "BISECT_START",
  "BISECT_LOG",
  "COMMIT_EDITMSG",
  "MERGE_MSG",
  "SQUASH_MSG",
  "TAG_EDITMSG",
  "lost-found",
  "rr-cache",
  "rebase-apply",
  "rebase-merge",
] as const;

const READONLY_GIT_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
  HOME: "",
  XDG_CONFIG_HOME: "/nonexistent",
  LANG: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
};

const WRITE_GIT_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
  HOME: "",
  XDG_CONFIG_HOME: "/nonexistent",
  LANG: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

interface GitOutput {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runGit(
  dir: string,
  args: readonly string[],
  opts: { readonly?: boolean; input?: string; extraEnv?: Record<string, string> } = {},
): GitOutput {
  const baseEnv = opts.readonly ? READONLY_GIT_ENV : WRITE_GIT_ENV;
  const env = opts.extraEnv ? { ...baseEnv, ...opts.extraEnv } : baseEnv;
  const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", dir, ...args], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env,
    ...(opts.input !== undefined ? { input: opts.input } : {}),
  });
  return {
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? r.error?.message ?? "",
  };
}

const firstErrorLine = (text: string): string => text.trim().split("\n")[0] ?? "";
const nonEmptyLines = (text: string): string[] => text.split("\n").map((l) => l.trim()).filter(Boolean);
const pathPresent = (p: string): boolean => lstatSync(p, { throwIfNoEntry: false }) !== undefined;

function emptyDetails(): SandboxAuditDetails {
  return {
    remotes: [],
    remoteConfigKeys: [],
    extraHeaderConfigKeys: [],
    unsafeConfigKeys: [],
    tags: [],
    extraBranches: [],
    extraRefs: [],
    hasReflogs: false,
    hasStash: false,
    leftoverFiles: [],
    hasAlternates: false,
    nestedGitPaths: [],
    maskedIndexFiles: [],
    dirtyTrackedFiles: [],
    unreachableObjects: 0,
    postCutoffCommits: [],
  };
}

/**
 * Parses an ISO-8601 timestamp with explicit Z or ±HH:MM offset, rejecting calendar-overflow
 * dates (such as 2026-02-31T00:00:00Z or non-leap 2026-02-29T00:00:00Z) and out-of-range
 * clock or timezone components. Returns epoch milliseconds or null when invalid.
 */
export function parseStrictIsoTimestampMs(value: string): number | null {
  if (typeof value !== "string") return null;
  const m = ISO_WITH_TZ.exec(value);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const fracRaw = m[7];
  const tz = m[8]!;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return null;
  let tzOffsetMs = 0;
  if (tz !== "Z") {
    const sign = m[9] === "+" ? 1 : -1;
    const tzHour = Number(m[10]);
    const tzMin = Number(m[11]);
    if (tzHour < 0 || tzHour > 23 || tzMin < 0 || tzMin > 59) return null;
    tzOffsetMs = sign * (tzHour * 60 + tzMin) * 60_000;
  }
  const fracMs = fracRaw ? Number(fracRaw.padEnd(3, "0").slice(0, 3)) : 0;
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(hour, minute, second, fracMs);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null;
  }
  const ms = d.getTime() - tzOffsetMs;
  return Number.isFinite(ms) ? ms : null;
}

function parseCutoffMs(cutoffIso: string | undefined): { cutoffMs: number | null; error: string | null } {
  if (cutoffIso === undefined) return { cutoffMs: null, error: null };
  if (typeof cutoffIso !== "string" || !ISO_WITH_TZ.test(cutoffIso)) {
    return {
      cutoffMs: null,
      error: "invalid cutoffIso " + JSON.stringify(cutoffIso) + " (expected ISO-8601 timestamp with Z or timezone offset)",
    };
  }
  const ms = parseStrictIsoTimestampMs(cutoffIso);
  if (ms === null) {
    return { cutoffMs: null, error: "invalid calendar or time cutoffIso " + JSON.stringify(cutoffIso) };
  }
  return { cutoffMs: ms, error: null };
}

function resolveStandaloneRepo(repoDir: string): { ok: true; root: string; gitDir: string } | { ok: false; problem: string } {
  if (typeof repoDir !== "string" || !repoDir.trim()) {
    return { ok: false, problem: "repository directory path must be a non-empty string" };
  }
  const absDir = resolve(repoDir);
  if (!existsSync(absDir)) {
    return { ok: false, problem: "repository directory does not exist: " + absDir };
  }
  const inside = runGit(repoDir, ["rev-parse", "--is-inside-work-tree"], { readonly: true });
  if (inside.status !== 0 || inside.stdout.trim() !== "true") {
    return { ok: false, problem: "not a git working tree: " + repoDir + (inside.stderr ? " (" + firstErrorLine(inside.stderr) + ")" : "") };
  }
  const top = runGit(repoDir, ["rev-parse", "--show-toplevel"], { readonly: true });
  if (top.status !== 0 || !top.stdout.trim()) {
    return { ok: false, problem: "could not resolve git toplevel for " + repoDir };
  }
  const realTarget = realpathSync(resolve(repoDir));
  const realTop = realpathSync(resolve(top.stdout.trim()));
  if (realTarget !== realTop) {
    return { ok: false, problem: "directory is nested inside a parent git repository (" + realTop + "), not a standalone repo root" };
  }
  const dotGit = join(realTarget, ".git");
  const dotGitStat = lstatSync(dotGit, { throwIfNoEntry: false });
  if (!dotGitStat) {
    return { ok: false, problem: "repository root has no .git directory: " + realTarget };
  }
  if (dotGitStat.isSymbolicLink() || !dotGitStat.isDirectory()) {
    return { ok: false, problem: ".git at " + realTarget + " must be a real directory inside the sandbox, not a symlink or gitfile" };
  }
  const gd = runGit(repoDir, ["rev-parse", "--git-dir"], { readonly: true });
  const gcd = runGit(repoDir, ["rev-parse", "--git-common-dir"], { readonly: true });
  if (gd.status !== 0 || gcd.status !== 0 || !gd.stdout.trim() || !gcd.stdout.trim()) {
    return { ok: false, problem: "could not resolve .git directory for " + repoDir };
  }
  const expectedGitDir = realpathSync(dotGit);
  const gitDir = realpathSync(resolve(realTarget, gd.stdout.trim()));
  const commonDir = realpathSync(resolve(realTarget, gcd.stdout.trim()));
  if (gitDir !== expectedGitDir || commonDir !== expectedGitDir) {
    return { ok: false, problem: "git directory (" + gitDir + ") or common dir (" + commonDir + ") escapes sandbox root " + realTarget };
  }
  const verifyGitDirContained = (dir: string): string | null => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      return "unreadable directory inside .git: " + relative(gitDir, dir) + " (" + (error as Error).message + ")";
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isSymbolicLink()) {
        return ".git/" + relative(gitDir, full) + " is a symlink and may escape the sandbox";
      }
      if (st.isDirectory()) {
        const realChild = realpathSync(full);
        if (realChild !== gitDir && !realChild.startsWith(gitDir + "/")) {
          return ".git/" + relative(gitDir, full) + " resolves outside sandbox .git directory";
        }
        const nestedErr = verifyGitDirContained(full);
        if (nestedErr) return nestedErr;
      }
    }
    return null;
  };
  const containmentProblem = verifyGitDirContained(gitDir);
  if (containmentProblem) {
    return { ok: false, problem: containmentProblem };
  }
  const worktreesDir = join(gitDir, "worktrees");
  if (pathPresent(worktreesDir)) {
    const wtEntries = readdirSync(worktreesDir);
    if (wtEntries.length > 0) {
      return {
        ok: false,
        problem: "repository has linked worktrees sharing this .git directory: " + wtEntries.join(", "),
      };
    }
  }
  return { ok: true, root: realTarget, gitDir };
}

function findNestedGit(workTree: string): { paths: string[]; errors: string[] } {
  const found: string[] = [];
  const errors: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") errors.push("unreadable directory while scanning for nested .git: " + relative(workTree, dir));
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = relative(workTree, full);
      if (rel === ".git") continue;
      if (entry.name === ".git") {
        found.push(rel);
        continue;
      }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(workTree);
  return { paths: found.sort(), errors };
}

function readCommitEpochs(
  workTree: string,
  oids: readonly string[],
): { ok: true; commits: Array<{ oid: string; authorEpoch: number; committerEpoch: number }> } | { ok: false; error: string } {
  if (!oids.length) return { ok: true, commits: [] };
  const log = runGit(workTree, ["log", "--no-walk=unsorted", "--stdin", "--format=%H %at %ct"], {
    readonly: true,
    input: oids.join("\n") + "\n",
  });
  if (log.status !== 0) {
    return { ok: false, error: "git log --no-walk failed while checking commit timestamps: " + firstErrorLine(log.stderr) };
  }
  const parsed: Array<{ oid: string; authorEpoch: number; committerEpoch: number }> = [];
  for (const line of nonEmptyLines(log.stdout)) {
    const parts = line.split(/\s+/);
    if (parts.length !== 3) {
      return { ok: false, error: "unexpected git log timestamp line: " + JSON.stringify(line) };
    }
    const oid = parts[0]!;
    const authorEpoch = Number(parts[1]);
    const committerEpoch = Number(parts[2]);
    if (!/^[0-9a-f]{40,64}$/.test(oid) || !Number.isFinite(authorEpoch) || !Number.isFinite(committerEpoch)) {
      return { ok: false, error: "malformed commit timestamp row: " + JSON.stringify(line) };
    }
    parsed.push({ oid, authorEpoch, committerEpoch });
  }
  if (parsed.length !== oids.length) {
    return { ok: false, error: "expected timestamps for " + oids.length + " commit objects, read " + parsed.length };
  }
  return { ok: true, commits: parsed };
}

/**
 * Audits a git repository for sandbox leak channels. Fails closed (ok: false, code: "E_SANDBOX_HYGIENE")
 * on any configured remote, tag, extra branch/ref, reflog, stash, leftover git state file, alternate/graft,
 * nested .git entry, unreachable object, git inspection error, invalid cutoffIso, or commit with author or
 * committer timestamp strictly after cutoffIso.
 */
export function auditSandboxRepo(repoDir: string, opts: SandboxHygieneOptions = {}): SandboxAuditResult {
  const details = emptyDetails();
  const problems: string[] = [];
  const cutoffIso = opts.cutoffIso ?? null;
  if (typeof repoDir !== "string" || !repoDir.trim()) {
    return {
      ok: false,
      code: "E_SANDBOX_HYGIENE",
      repoDir: String(repoDir ?? ""),
      cutoffIso,
      problems: ["repository directory path must be a non-empty string"],
      details,
    };
  }
  const resolvedDir = resolve(repoDir);

  const { cutoffMs, error: cutoffError } = parseCutoffMs(opts.cutoffIso);
  if (cutoffError) {
    return { ok: false, code: "E_SANDBOX_HYGIENE", repoDir: resolvedDir, cutoffIso, problems: [cutoffError], details };
  }

  const standalone = resolveStandaloneRepo(resolvedDir);
  if (!standalone.ok) {
    return { ok: false, code: "E_SANDBOX_HYGIENE", repoDir: resolvedDir, cutoffIso, problems: [standalone.problem], details };
  }
  const { root, gitDir } = standalone;

  const headVerify = runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { readonly: true });
  if (headVerify.status !== 0 || !headVerify.stdout.trim()) {
    problems.push("HEAD does not resolve to a commit");
  }

  const symHead = runGit(root, ["symbolic-ref", "-q", "HEAD"], { readonly: true });
  const headRef = symHead.status === 0 ? symHead.stdout.trim() : null;
  const allowedRefs = new Set<string>(opts.allowedRefs ?? []);
  if (headRef) allowedRefs.add(headRef);

  const remotesRes = runGit(root, ["remote"], { readonly: true });
  if (remotesRes.status !== 0) {
    problems.push("git remote failed: " + firstErrorLine(remotesRes.stderr));
  } else {
    details.remotes = nonEmptyLines(remotesRes.stdout).sort();
    if (details.remotes.length) problems.push("upstream git remotes configured: " + details.remotes.join(", "));
  }

  // Inspect effective repo config (including include.path/includeIf/config.worktree; global and system
  // configs are neutralized by GIT_CONFIG_NOSYSTEM=1 and GIT_CONFIG_GLOBAL=/dev/null), key names only.
  const remoteCfg = runGit(root, ["config", "--includes", "--show-scope", "--name-only", "--get-regexp", "^(remote\\.|branch\\..+\\.(remote|merge|pushremote)$)"], { readonly: true });
  if (remoteCfg.status === 0) {
    details.remoteConfigKeys = [...new Set(parseScopedConfigKeys(remoteCfg.stdout).map(redactGitConfigKey))].sort();
    if (details.remoteConfigKeys.length) {
      problems.push("remote/tracking git config keys present: " + details.remoteConfigKeys.join(", "));
    }
  } else if (remoteCfg.status !== 1) {
    problems.push("git config remote key check failed: " + firstErrorLine(remoteCfg.stderr));
  }

  // Inspect only key names (never values) and redact any URL userinfo embedded in http.<url>.extraHeader keys.
  const extraHeaderCfg = runGit(root, ["config", "--includes", "--show-scope", "--name-only", "--get-regexp", HTTP_EXTRA_HEADER_REGEXP], { readonly: true });
  if (extraHeaderCfg.status === 0) {
    details.extraHeaderConfigKeys = [...new Set(parseScopedConfigKeys(extraHeaderCfg.stdout).map(redactGitConfigKey))].sort();
    if (details.extraHeaderConfigKeys.length) {
      problems.push("http extraHeader git config keys present: " + details.extraHeaderConfigKeys.join(", "));
    }
  } else if (extraHeaderCfg.status !== 1) {
    problems.push("git config http extraHeader key check failed: " + firstErrorLine(extraHeaderCfg.stderr));
  }

  // Inspect only key names (never values) for executable git filters/textconv/fsmonitor/hooks/includes before git status.
  const unsafeCfg = runGit(root, ["config", "--includes", "--show-scope", "--name-only", "--get-regexp", UNSAFE_LOCAL_CONFIG_REGEXP], { readonly: true });
  if (unsafeCfg.status === 0) {
    details.unsafeConfigKeys = [...new Set(parseScopedConfigKeys(unsafeCfg.stdout).map(redactGitConfigKey))].sort();
    if (details.unsafeConfigKeys.length) {
      problems.push("unsafe executable local git config keys present: " + details.unsafeConfigKeys.join(", "));
    }
  } else if (unsafeCfg.status !== 1) {
    problems.push("git config unsafe key check failed: " + firstErrorLine(unsafeCfg.stderr));
  }

  const tagsRes = runGit(root, ["tag", "-l"], { readonly: true });
  if (tagsRes.status !== 0) {
    problems.push("git tag -l failed: " + firstErrorLine(tagsRes.stderr));
  } else {
    details.tags = nonEmptyLines(tagsRes.stdout).sort();
  }

  const refsRes = runGit(root, ["for-each-ref", "--format=%(refname)"], { readonly: true });
  if (refsRes.status !== 0) {
    problems.push("git for-each-ref failed: " + firstErrorLine(refsRes.stderr));
  } else {
    const tagSet = new Set(details.tags);
    for (const ref of nonEmptyLines(refsRes.stdout)) {
      if (ref.startsWith("refs/tags/")) {
        tagSet.add(ref.slice("refs/tags/".length));
        continue;
      }
      if (ref === "refs/stash" || ref.startsWith("refs/stash/")) {
        details.hasStash = true;
        continue;
      }
      if (allowedRefs.has(ref)) continue;
      if (ref.startsWith("refs/heads/")) {
        details.extraBranches.push(ref.slice("refs/heads/".length));
      } else {
        details.extraRefs.push(ref);
      }
    }
    details.tags = [...tagSet].sort();
    details.extraBranches.sort();
    details.extraRefs.sort();
  }
  if (details.tags.length) problems.push("git tags present: " + details.tags.join(", "));
  if (details.extraBranches.length) problems.push("non-HEAD branches present: " + details.extraBranches.join(", "));
  if (details.extraRefs.length) problems.push("unexpected git refs present: " + details.extraRefs.join(", "));

  const logsDir = join(gitDir, "logs");
  if (pathPresent(logsDir)) details.hasReflogs = true;
  const reflogCheck = runGit(root, ["log", "-g", "--all", "--format=%H", "-n", "1"], { readonly: true });
  if (reflogCheck.status === 0 && reflogCheck.stdout.trim()) details.hasReflogs = true;
  if (details.hasReflogs) problems.push("git reflogs present (.git/logs)");

  if (pathPresent(join(gitDir, "refs", "stash"))) details.hasStash = true;
  const stashVerify = runGit(root, ["rev-parse", "--verify", "--quiet", "refs/stash"], { readonly: true });
  if (stashVerify.status === 0 && stashVerify.stdout.trim()) details.hasStash = true;
  if (details.hasStash) problems.push("git stash present (refs/stash)");

  for (const name of LEFTOVER_STATE_FILES) {
    if (pathPresent(join(gitDir, name))) details.leftoverFiles.push(name);
  }
  if (details.leftoverFiles.length) {
    problems.push("leftover git state files present: " + details.leftoverFiles.map((n) => ".git/" + n).join(", "));
  }

  if (pathPresent(join(gitDir, "objects", "info", "alternates")) || pathPresent(join(gitDir, "info", "grafts"))) {
    details.hasAlternates = true;
    problems.push("git alternates or grafts file present");
  }

  if (opts.checkNestedGit !== false) {
    const walked = findNestedGit(root);
    problems.push(...walked.errors);
    const nested = new Set<string>(walked.paths);
    if (pathPresent(join(gitDir, "modules"))) nested.add(".git/modules");
    if (!opts.allowUninitializedGitlinks) {
      const stage = runGit(root, ["ls-files", "--stage"], { readonly: true });
      if (stage.status !== 0) {
        problems.push("git ls-files --stage failed: " + firstErrorLine(stage.stderr));
      } else {
        for (const line of nonEmptyLines(stage.stdout)) {
          if (line.startsWith("160000 ")) {
            const tab = line.indexOf("\t");
            if (tab !== -1) nested.add(line.slice(tab + 1));
          }
        }
      }
    }
    details.nestedGitPaths = [...nested].sort();
    if (details.nestedGitPaths.length) {
      problems.push("nested git repositories or submodules present: " + details.nestedGitPaths.join(", "));
    }
  }

  // Detect skip-worktree ('S'/'s') and assume-unchanged (lowercase tags like 'h') bits that hide edits from git status.
  const lsFilesV = runGit(root, ["ls-files", "-v", "-z"], { readonly: true });
  if (lsFilesV.status !== 0) {
    problems.push("git ls-files -v check failed: " + firstErrorLine(lsFilesV.stderr));
  } else {
    const masked: string[] = [];
    for (const entry of lsFilesV.stdout.split("\0")) {
      if (entry.length < 2 || entry[1] !== " ") continue;
      const tag = entry[0]!;
      const relPath = entry.slice(2);
      if (tag === "S") {
        if (opts.allowedSkipWorktreePath?.(relPath) === true) continue;
        masked.push(relPath);
      } else if (tag >= "a" && tag <= "z") {
        masked.push(relPath);
      }
    }
    details.maskedIndexFiles = [...new Set(masked)].sort();
    if (details.maskedIndexFiles.length) {
      problems.push("skip-worktree or assume-unchanged index bits set on tracked files: " + details.maskedIndexFiles.join(", "));
    }
  }

  // Only run git status when no untrusted executable filter/textconv/fsmonitor/include config keys exist.
  if (details.unsafeConfigKeys.length === 0) {
    const trackedStatus = runGit(root, ["status", "--porcelain", "--untracked-files=no", "--ignore-submodules=all"], { readonly: true });
    if (trackedStatus.status !== 0) {
      problems.push("git status check failed: " + firstErrorLine(trackedStatus.stderr));
    } else {
      const dirtyLines = trackedStatus.stdout.split("\n").filter((l) => l.length > 0);
      details.dirtyTrackedFiles = dirtyLines.map((l) => l.slice(3).trim()).sort();
      if (details.dirtyTrackedFiles.length) {
        problems.push("staged or modified tracked files present: " + details.dirtyTrackedFiles.join(", "));
      }
    }
  }

  if (!opts.skipUnreachableCheck) {
    const fsck = runGit(root, ["fsck", "--unreachable", "--no-reflogs", "--no-progress"], { readonly: true });
    if (fsck.status !== 0) {
      problems.push("git fsck failed: " + firstErrorLine(fsck.stderr));
    } else {
      const unreachable = nonEmptyLines(fsck.stdout).filter((l) => l.startsWith("unreachable "));
      details.unreachableObjects = unreachable.length;
      if (unreachable.length) problems.push(unreachable.length + " unreachable git object(s) present");
    }
  }

  if (cutoffMs !== null) {
    const reachableRes = runGit(root, ["rev-list", "--all"], { readonly: true });
    const reachableSet = new Set<string>(reachableRes.status === 0 ? nonEmptyLines(reachableRes.stdout) : []);
    if (reachableRes.status !== 0) {
      problems.push("git rev-list --all failed: " + firstErrorLine(reachableRes.stderr));
    }
    const allObjects = runGit(root, ["cat-file", "--batch-all-objects", "--batch-check=%(objecttype) %(objectname)"], { readonly: true });
    if (allObjects.status !== 0) {
      problems.push("git cat-file --batch-all-objects failed: " + firstErrorLine(allObjects.stderr));
    } else {
      const commitOids: string[] = [];
      for (const line of nonEmptyLines(allObjects.stdout)) {
        if (line.startsWith("commit ")) commitOids.push(line.slice("commit ".length));
      }
      const timestamps = readCommitEpochs(root, commitOids);
      if (!timestamps.ok) {
        problems.push(timestamps.error);
      } else {
        for (const c of timestamps.commits) {
          if (c.authorEpoch * 1000 > cutoffMs || c.committerEpoch * 1000 > cutoffMs) {
            details.postCutoffCommits.push({
              oid: c.oid,
              authorEpoch: c.authorEpoch,
              committerEpoch: c.committerEpoch,
              reachable: reachableSet.has(c.oid),
            });
          }
        }
        details.postCutoffCommits.sort((a, b) => a.oid.localeCompare(b.oid));
        if (details.postCutoffCommits.length) {
          const sample = details.postCutoffCommits
            .slice(0, 5)
            .map((c) => c.oid.slice(0, 12) + "(" + (c.reachable ? "reachable" : "unreferenced") + ")")
            .join(", ");
          problems.push(
            details.postCutoffCommits.length +
              " commit(s) with author or committer timestamp strictly after cutoff " +
              cutoffIso +
              ": " +
              sample,
          );
        }
      }
    }
  }

  const ok = problems.length === 0;
  return {
    ok,
    code: ok ? null : "E_SANDBOX_HYGIENE",
    repoDir: root,
    cutoffIso,
    problems,
    details,
  };
}

/** Runs auditSandboxRepo and throws SandboxHygieneError (E_SANDBOX_HYGIENE) when any leak is present. */
export function assertSandboxRepoClean(repoDir: string, opts: SandboxHygieneOptions = {}): SandboxAuditResult {
  const result = auditSandboxRepo(repoDir, opts);
  if (!result.ok) throw new SandboxHygieneError(result.problems);
  return result;
}

function removeKeepAndCommitGraphFiles(gitDir: string): void {
  const packDir = join(gitDir, "objects", "pack");
  if (existsSync(packDir)) {
    for (const name of readdirSync(packDir)) {
      if (name.endsWith(".keep") || name === "multi-pack-index") {
        rmSync(join(packDir, name), { force: true });
      }
    }
  }
  rmSync(join(gitDir, "objects", "info", "commit-graph"), { force: true });
  rmSync(join(gitDir, "objects", "info", "commit-graphs"), { recursive: true, force: true });
}

function removeLeftoverState(gitDir: string): string[] {
  const removed: string[] = [];
  for (const name of LEFTOVER_STATE_FILES) {
    const target = join(gitDir, name);
    if (pathPresent(target)) {
      rmSync(target, { recursive: true, force: true });
      removed.push(name);
    }
  }
  return removed;
}

/**
 * Strips remotes, tags, non-HEAD branches/refs, reflogs, stashes, leftover git state files,
 * and unreferenced/post-cutoff commits (with orphan-collapse when HEAD itself is post-cutoff
 * and onPostCutoffHead is "orphan-collapse"). Re-audits fail-closed and throws
 * SandboxHygieneError (E_SANDBOX_HYGIENE) if any leak or post-cutoff history remains.
 */
export function sanitizeSandboxRepo(repoDir: string, opts: SandboxHygieneOptions = {}): SandboxSanitizeResult {
  if (typeof repoDir !== "string" || !repoDir.trim()) {
    throw new SandboxHygieneError(["repository directory path must be a non-empty string"]);
  }
  const { cutoffMs, error: cutoffError } = parseCutoffMs(opts.cutoffIso);
  if (cutoffError) throw new SandboxHygieneError([cutoffError]);

  const standalone = resolveStandaloneRepo(resolve(repoDir));
  if (!standalone.ok) throw new SandboxHygieneError([standalone.problem]);
  const { root, gitDir } = standalone;

  const need = (args: readonly string[], what: string, extraEnv?: Record<string, string>): string => {
    const r = runGit(root, ["-c", "core.logAllRefUpdates=false", ...args], { extraEnv });
    if (r.status !== 0) {
      throw new SandboxHygieneError([what + ": " + firstErrorLine(r.stderr || r.stdout)]);
    }
    return r.stdout.trim();
  };

  const headVerify = runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { readonly: true });
  if (headVerify.status !== 0 || !headVerify.stdout.trim()) {
    throw new SandboxHygieneError(["HEAD does not resolve to a commit"]);
  }

  const symHead = runGit(root, ["symbolic-ref", "-q", "HEAD"], { readonly: true });
  const headRef = symHead.status === 0 ? symHead.stdout.trim() : null;
  const allowedRefs = new Set<string>(opts.allowedRefs ?? []);
  if (headRef) allowedRefs.add(headRef);

  // 1. Strip configured remotes and lingering remote/tracking config sections.
  const removedRemotes: string[] = [];
  const remotesRes = runGit(root, ["remote"], { readonly: true });
  if (remotesRes.status !== 0) {
    throw new SandboxHygieneError(["git remote failed: " + firstErrorLine(remotesRes.stderr)]);
  }
  for (const name of nonEmptyLines(remotesRes.stdout)) {
    need(["remote", "remove", name], "remove remote " + name);
    removedRemotes.push(name);
  }
  const leftoverRemoteCfg = runGit(root, ["config", "--local", "--name-only", "--get-regexp", "^(remote\\.|branch\\..+\\.(remote|merge|pushremote)$)"], { readonly: true });
  if (leftoverRemoteCfg.status === 0) {
    const sections = new Set<string>();
    for (const key of nonEmptyLines(leftoverRemoteCfg.stdout)) {
      if (key.startsWith("remote.")) {
        const lastDot = key.lastIndexOf(".");
        if (lastDot > "remote.".length) sections.add(key.slice(0, lastDot));
      } else {
        runGit(root, ["config", "--local", "--unset-all", key]);
      }
    }
    for (const section of sections) {
      runGit(root, ["config", "--local", "--remove-section", section]);
    }
  }

  // 1b. Strip http.extraHeader and http.<url>.extraHeader git config keys (keeping raw URL keys private).
  const removedExtraHeaderKeys: string[] = [];
  const extraHeaderCfg = runGit(root, ["config", "--local", "--name-only", "--get-regexp", HTTP_EXTRA_HEADER_REGEXP], { readonly: true });
  if (extraHeaderCfg.status === 0) {
    for (const rawKey of [...new Set(nonEmptyLines(extraHeaderCfg.stdout))]) {
      const redacted = redactGitConfigKey(rawKey);
      need(["config", "--local", "--unset-all", "--", rawKey], "unset " + redacted);
      removedExtraHeaderKeys.push(redacted);
    }
  } else if (extraHeaderCfg.status !== 1) {
    throw new SandboxHygieneError(["git config http extraHeader key check failed: " + firstErrorLine(extraHeaderCfg.stderr)]);
  }

  // 2. Strip all tags.
  const removedTags: string[] = [];
  const tagsRes = runGit(root, ["tag", "-l"], { readonly: true });
  if (tagsRes.status !== 0) {
    throw new SandboxHygieneError(["git tag -l failed: " + firstErrorLine(tagsRes.stderr)]);
  }
  for (const tag of nonEmptyLines(tagsRes.stdout)) {
    need(["tag", "-d", tag], "delete tag " + tag);
    removedTags.push(tag);
  }

  // 3. Strip stashes (both loose and packed).
  let removedStash = false;
  const hasStashRef =
    pathPresent(join(gitDir, "refs", "stash")) ||
    runGit(root, ["rev-parse", "--verify", "--quiet", "refs/stash"], { readonly: true }).status === 0;
  if (hasStashRef) {
    runGit(root, ["-c", "core.logAllRefUpdates=false", "update-ref", "--no-deref", "-d", "refs/stash"]);
    rmSync(join(gitDir, "refs", "stash"), { force: true });
    rmSync(join(gitDir, "logs", "refs", "stash"), { force: true });
    removedStash = true;
  }

  // 4. Strip all non-HEAD refs (extra branches, remote-tracking refs, notes, pull refs, etc.).
  const removedRefs: string[] = [];
  const refsRes = runGit(root, ["for-each-ref", "--format=%(refname)"], { readonly: true });
  if (refsRes.status !== 0) {
    throw new SandboxHygieneError(["git for-each-ref failed: " + firstErrorLine(refsRes.stderr)]);
  }
  for (const ref of nonEmptyLines(refsRes.stdout)) {
    if (allowedRefs.has(ref)) continue;
    need(["update-ref", "--no-deref", "-d", ref], "delete ref " + ref);
    removedRefs.push(ref);
  }

  // 5. Strip reflogs and leftover git state files.
  const removedReflogs =
    pathPresent(join(gitDir, "logs")) ||
    Boolean(runGit(root, ["log", "-g", "--all", "--format=%H", "-n", "1"], { readonly: true }).stdout.trim());
  need(["reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"], "expire reflogs");
  rmSync(join(gitDir, "logs"), { recursive: true, force: true });
  const removedLeftovers = removeLeftoverState(gitDir);

  // 6. Localize objects if alternates exist before removing alternates/grafts.
  const alternatesPath = join(gitDir, "objects", "info", "alternates");
  if (existsSync(alternatesPath)) {
    need(["repack", "-a", "-d", "-q"], "localize alternate objects");
    rmSync(alternatesPath, { force: true });
  }
  rmSync(join(gitDir, "info", "grafts"), { force: true });

  // 7. Handle post-cutoff commits still reachable from HEAD.
  let orphanCollapsed = false;
  if (cutoffMs !== null) {
    const reachableOids = nonEmptyLines(need(["rev-list", "--all"], "list reachable commits"));
    const epochs = readCommitEpochs(root, reachableOids);
    if (!epochs.ok) throw new SandboxHygieneError([epochs.error]);
    const hasReachablePostCutoff = epochs.commits.some(
      (c) => c.authorEpoch * 1000 > cutoffMs || c.committerEpoch * 1000 > cutoffMs,
    );
    if (hasReachablePostCutoff) {
      const policy = opts.onPostCutoffHead ?? "fail";
      const hasExtraAllowedRefs = (opts.allowedRefs?.length ?? 0) > 0;
      if (policy === "orphan-collapse" && !hasExtraAllowedRefs) {
        const treeOid = need(["rev-parse", "HEAD^{tree}"], "resolve HEAD tree");
        const orphanOid = need(["commit-tree", treeOid, "-m", "sandbox snapshot"], "create orphan cutoff commit", {
          GIT_AUTHOR_NAME: "sandbox",
          GIT_AUTHOR_EMAIL: "sandbox@example.com",
          GIT_COMMITTER_NAME: "sandbox",
          GIT_COMMITTER_EMAIL: "sandbox@example.com",
          GIT_AUTHOR_DATE: opts.cutoffIso!,
          GIT_COMMITTER_DATE: opts.cutoffIso!,
        });
        if (headRef) {
          need(["update-ref", headRef, orphanOid], "point HEAD branch at orphan commit");
        } else {
          need(["update-ref", "--no-deref", "HEAD", orphanOid], "point detached HEAD at orphan commit");
        }
        orphanCollapsed = true;
      }
    }
  }

  // 8. Repack and aggressively prune all unreferenced objects (loose and packed).
  removeKeepAndCommitGraphFiles(gitDir);
  need(["reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"], "expire reflogs before prune");
  rmSync(join(gitDir, "logs"), { recursive: true, force: true });
  need(["repack", "-a", "-d", "-q"], "repack reachable objects");
  need(["prune", "--expire=now"], "prune loose unreachable objects");
  need(
    ["-c", "gc.pruneExpire=now", "-c", "gc.reflogExpire=now", "-c", "gc.reflogExpireUnreachable=now", "gc", "--prune=now", "-q"],
    "gc unreachable objects",
  );
  rmSync(join(gitDir, "logs"), { recursive: true, force: true });
  removeLeftoverState(gitDir);

  // 9. Fail closed if any leak or post-cutoff history still remains.
  const audit = auditSandboxRepo(root, opts);
  if (!audit.ok) throw new SandboxHygieneError(audit.problems);

  const headAfter = need(["rev-parse", "HEAD"], "resolve sanitized HEAD");
  return {
    ok: true,
    repoDir: root,
    cutoffIso: opts.cutoffIso ?? null,
    removedRemotes: removedRemotes.sort(),
    removedExtraHeaderKeys: removedExtraHeaderKeys.sort(),
    removedTags: removedTags.sort(),
    removedRefs: removedRefs.sort(),
    removedStash,
    removedReflogs,
    removedLeftovers: removedLeftovers.sort(),
    orphanCollapsed,
    headAfter,
    audit,
  };
}
