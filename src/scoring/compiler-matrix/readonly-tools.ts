// Copyright (c) 2026 Garry Tan. MIT License.
// Strict positive-allowlist read-only workspace tools, .git/config auditor, and G4 state verifier.
// Zero shell spawning, zero arbitrary CLI execution, and literal-only substring search (no JS regex).

import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants as fsC, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, readSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const READONLY_TOOL_NAMES = ["git_readonly", "list_files", "read_file", "search_text"] as const, CANONICAL_READONLY_TOOLS = ["git_diff", "glob", "grep", "read_file"] as const, ALL_READONLY_TOOL_NAMES = ["git_blame_history", "git_diff", "git_readonly", "glob", "grep", "list_files", "read_file", "search_text"] as const, ALLOWED_GIT_OPS = ["blame", "diff", "log", "rev-parse", "show", "status"] as const;
export type ReadonlyToolName = (typeof ALL_READONLY_TOOL_NAMES)[number]; export type AllowedGitOp = (typeof ALLOWED_GIT_OPS)[number];
export const MAX_FILE_READ_BYTES = 512 * 1024, MAX_TOOL_OUTPUT_BYTES = 64 * 1024, MAX_SEARCH_BYTES = 4 * 1024 * 1024, MAX_SEARCH_FILES = 500, MAX_LIST_ENTRIES = 500, MAX_WALK_ENTRIES = 10_000, MAX_LINES_PER_READ = 400, MAX_GIT_SPAWN_BYTES = 8 * 1024 * 1024, MAX_GIT_SCAN_ENTRIES = 1024, MAX_GIT_SCAN_DEPTH = 8, MAX_GIT_OBJECT_DIRS = 300, MAX_GIT_OBJECT_BLOBS = 50_000;
export class ToolPolicyError extends Error { readonly code = "E_TOOL_POLICY" as const; constructor(message: string) { super("E_TOOL_POLICY: " + message); this.name = "ToolPolicyError"; } }
export interface WorkspaceSnapshot { root_real: string; tree_sha256: string; file_count: number; git_status_porcelain: string | null; git_head_sha: string | null; }
const CTRL_RE = /[\x00-\x1f\x7f]/, SAFE_REF_RE = /^(?:HEAD(?:~\d{1,3})?|[0-9a-fA-F]{7,40})$/, SAFE_RANGE_RE = /^(?:HEAD(?:~\d{1,3})?|[0-9a-fA-F]{7,40})\.{2,3}(?:HEAD(?:~\d{1,3})?|[0-9a-fA-F]{7,40})$/, SAFE_COUNT_RE = /^(?:[1-9]\d?|[12]\d{2})$/;
const GIT_SAFE_PREFIX = ["--no-optional-locks", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "protocol.ext.allow=never", "-c", "protocol.allow=never", "-c", "core.fsmonitor=false", "-c", "core.pager=cat", "-c", "credential.helper=", "-c", "diff.external=", "-c", "core.attributesFile=/dev/null", "-c", "core.excludesFile=/dev/null", "-c", "filter.lfs.clean=", "-c", "filter.lfs.smudge=", "-c", "filter.lfs.process="] as const;
const FORBIDDEN_GIT_FILES = ["commondir", "config.worktree", "gitdir", "objects/info/alternates", "info/attributes"] as const;
const ALLOWED_GIT_CONFIG: Readonly<Record<string, ReadonlySet<string>>> = { core: new Set(["repositoryformatversion", "filemode", "bare", "logallrefupdates", "ignorecase", "precomposeunicode", "symlinks", "autocrlf", "eol", "safecrlf", "quotepath", "untrackedcache"]), branch: new Set(["remote", "merge"]), remote: new Set(["url", "fetch"]), user: new Set(["name", "email"]), init: new Set(["defaultbranch"]) };
const ALLOWED_GIT_FLAGS: Readonly<Record<AllowedGitOp, ReadonlySet<string>>> = { blame: new Set(["--line-porcelain"]), diff: new Set(["--stat", "--name-only", "--unified=3"]), show: new Set(["--stat", "--name-only", "--unified=3"]), status: new Set(["--porcelain", "--short"]), log: new Set(["--stat", "--name-only", "--oneline"]), "rev-parse": new Set() };
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v), isIntIn = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= lo && v <= hi, normPosix = (p: string): string => p.split("\\").join("/");
const sortEntries = <T extends { name: string }>(a: T[]): T[] => a.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0)), resolveGitBin = (): string => (existsSync("/usr/lib/git-core/git") ? "/usr/lib/git-core/git" : existsSync("/usr/bin/git") ? "/usr/bin/git" : "git");
export function decodeUtf8Capped(buf: Buffer, maxBytes: number): { text: string; truncated: boolean } {
  const cap = Math.max(0, Math.trunc(maxBytes)); if (buf.byteLength <= cap) return { text: buf.toString("utf8"), truncated: false };
  let end = cap; while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}
export function assertSafeRelPath(relPath: unknown, allowEmpty = false, allowColon = false): string {
  if (typeof relPath !== "string") throw new ToolPolicyError("path must be a string");
  if (CTRL_RE.test(relPath) || relPath.includes("\\") || (!allowColon && relPath.includes(":"))) throw new ToolPolicyError("disallowed characters in path: " + relPath);
  if (relPath === "" || relPath === ".") { if (allowEmpty) return ""; throw new ToolPolicyError("empty path is not allowed"); }
  if (relPath.startsWith("/") || isAbsolute(relPath)) throw new ToolPolicyError("absolute path rejected: " + relPath);
  for (const seg of relPath.split("/")) if (seg === "" || seg === "." || seg === ".." || seg.toLowerCase() === ".git") throw new ToolPolicyError("disallowed path segment in: " + relPath);
  return relPath;
}
export function resolveWorkspaceRoot(workspaceRoot: string): string {
  if (typeof workspaceRoot !== "string" || !workspaceRoot.trim() || CTRL_RE.test(workspaceRoot)) throw new ToolPolicyError("invalid workspace root");
  if (!existsSync(workspaceRoot) || !statSync(workspaceRoot).isDirectory()) throw new ToolPolicyError("workspace root is missing or not a directory");
  return realpathSync(workspaceRoot);
}
export function walkContainedPath(rootReal: string, relPath: unknown, kind: "file" | "dir" | "maybe-missing" | "existing", allowColon = false): string {
  const clean = assertSafeRelPath(relPath, kind === "dir", allowColon); if (clean === "") return rootReal;
  const parts = clean.split("/"); let cur = rootReal;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]!); let st: ReturnType<typeof lstatSync>;
    try { st = lstatSync(cur); } catch (err) {
      if (kind === "maybe-missing" && (err as NodeJS.ErrnoException)?.code === "ENOENT") return cur;
      throw new ToolPolicyError((err as NodeJS.ErrnoException)?.code === "ENOENT" ? "path not found: " + clean : "cannot stat path: " + (err as Error).message);
    }
    if (st.isSymbolicLink()) throw new ToolPolicyError("symlink traversal rejected: " + clean);
    if (i < parts.length - 1 ? !st.isDirectory() : (kind === "dir" && !st.isDirectory()) || (kind === "file" && !st.isFile()) || (!st.isFile() && !st.isDirectory())) throw new ToolPolicyError("invalid path type: " + clean);
  }
  const relBack = relative(rootReal, cur);
  if (relBack === ".." || relBack.startsWith(".." + sep) || relBack.startsWith("../") || isAbsolute(relBack) || realpathSync(cur) !== cur) throw new ToolPolicyError("path escape rejected: " + clean);
  return cur;
}
function withRegularFd<T>(absPath: string, fn: (fd: number) => T): T {
  let fd: number; try { fd = openSync(absPath, fsC.O_RDONLY | (fsC.O_NOFOLLOW ?? 0) | (fsC.O_NONBLOCK ?? 0)); } catch (err) { throw new ToolPolicyError("cannot open regular file safely: " + (err as Error).message); }
  try { if (!fstatSync(fd).isFile()) throw new ToolPolicyError("non-regular file descriptor rejected"); return fn(fd); } finally { closeSync(fd); }
}
export function readRegularFdCapped(absPath: string, maxBytes: number): { bytes: Buffer; truncated: boolean } {
  return withRegularFd(absPath, (fd) => {
    const cap = maxBytes + 1, chunks: Buffer[] = [], scratch = Buffer.allocUnsafe(Math.min(65_536, cap)); let total = 0;
    while (total < cap) { const n = readSync(fd, scratch, 0, Math.min(scratch.length, cap - total), null); if (n <= 0) break; chunks.push(Buffer.from(scratch.subarray(0, n))); total += n; }
    const merged = Buffer.concat(chunks, total); return merged.byteLength > maxBytes ? { bytes: merged.subarray(0, maxBytes), truncated: true } : { bytes: merged, truncated: false };
  });
}
const hashRegularFd = (absPath: string): string => withRegularFd(absPath, (fd) => { const h = createHash("sha256"), buf = Buffer.allocUnsafe(65_536); for (;;) { const n = readSync(fd, buf, 0, buf.length, null); if (n <= 0) break; h.update(buf.subarray(0, n)); } return h.digest("hex"); });
export function auditGitDirSafety(workspaceRoot: string): { ok: boolean; issues: string[] } {
  const issues: string[] = []; let rootReal: string;
  try { rootReal = resolveWorkspaceRoot(workspaceRoot); } catch (err) { return { ok: false, issues: [(err as Error).message] }; }
  const gitDir = join(rootReal, ".git"); let gitStat: ReturnType<typeof lstatSync>;
  try { gitStat = lstatSync(gitDir); } catch (err) { return { ok: false, issues: ["GIT_DIR_MISSING:" + ((err as NodeJS.ErrnoException)?.code ?? "ERR")] }; }
  if (gitStat.isSymbolicLink() || !gitStat.isDirectory()) return { ok: false, issues: ["GIT_DIR_NOT_REAL_DIRECTORY"] };
  for (const rel of FORBIDDEN_GIT_FILES) { try { lstatSync(join(gitDir, rel)); issues.push("GIT_FORBIDDEN_FILE:" + rel); } catch (err) { if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") issues.push("GIT_STAT_ERR:" + rel); } }
  const checkRegFile = (rel: string, req: boolean): void => {
    try { const st = lstatSync(join(gitDir, rel)); if (st.isSymbolicLink()) issues.push("GIT_SYMLINK_FORBIDDEN:" + rel); else if (!st.isFile()) issues.push("GIT_NONREGULAR_ENTRY:" + rel); }
    catch (err) { if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") issues.push("GIT_STAT_ERR:" + rel); else if (req) issues.push("GIT_REQUIRED_MISSING:" + rel); }
  };
  const scanTree = (dir: string, depth: number, cnt: { n: number }): void => {
    const relDir = normPosix(relative(gitDir, dir)) || "."; if (depth > MAX_GIT_SCAN_DEPTH) { issues.push("GIT_SCAN_DEPTH_EXCEEDED:" + relDir); return; }
    for (const ent of sortEntries(readdirSync(dir, { withFileTypes: true }))) {
      if (++cnt.n > MAX_GIT_SCAN_ENTRIES) { issues.push("GIT_SCAN_CAP_EXCEEDED:" + relDir); return; }
      const full = join(dir, ent.name), rel = normPosix(relative(gitDir, full)), st = lstatSync(full);
      if (st.isSymbolicLink()) issues.push("GIT_SYMLINK_FORBIDDEN:" + rel); else if (st.isDirectory()) scanTree(full, depth + 1, cnt); else if (!st.isFile()) issues.push("GIT_NONREGULAR_ENTRY:" + rel);
    }
  };
  const scanObjects = (objDir: string): void => {
    const objs = sortEntries(readdirSync(objDir, { withFileTypes: true })); if (objs.length > MAX_GIT_OBJECT_DIRS) { issues.push("GIT_SCAN_CAP_EXCEEDED:objects"); return; }
    let blobs = 0; const subCnt = { n: 0 };
    for (const o of objs) {
      const ofull = join(objDir, o.name), ost = lstatSync(ofull);
      if (ost.isSymbolicLink()) issues.push("GIT_SYMLINK_FORBIDDEN:objects/" + o.name);
      else if (ost.isDirectory() && /^[0-9a-f]{2}$/.test(o.name)) {
        for (const b of readdirSync(ofull, { withFileTypes: true })) {
          const bp = "objects/" + o.name + "/" + b.name;
          if (!b.isFile()) { const bst = b.isSymbolicLink() ? null : lstatSync(join(ofull, b.name)); if (b.isSymbolicLink() || bst!.isSymbolicLink()) { issues.push("GIT_SYMLINK_FORBIDDEN:" + bp); continue; } if (!bst!.isFile()) { issues.push("GIT_NONREGULAR_ENTRY:" + bp); continue; } }
          if (++blobs > MAX_GIT_OBJECT_BLOBS) { issues.push("GIT_SCAN_CAP_EXCEEDED:objects"); return; }
        }
      } else if (ost.isDirectory()) scanTree(ofull, 1, subCnt); else if (!ost.isFile()) issues.push("GIT_NONREGULAR_ENTRY:objects/" + o.name);
    }
  };
  try {
    checkRegFile("HEAD", true); checkRegFile("packed-refs", false);
    const top = sortEntries(readdirSync(gitDir, { withFileTypes: true }));
    if (top.length > 256) issues.push("GIT_SCAN_CAP_EXCEEDED:.git");
    else for (const ent of top) {
      const full = join(gitDir, ent.name), st = lstatSync(full);
      if (st.isSymbolicLink()) issues.push("GIT_SYMLINK_FORBIDDEN:" + ent.name); else if (st.isDirectory()) { if (ent.name === "objects") scanObjects(full); else scanTree(full, 1, { n: 0 }); } else if (!st.isFile()) issues.push("GIT_NONREGULAR_ENTRY:" + ent.name);
    }
  } catch (err) { issues.push("GIT_SCAN_ERR:" + (err as Error).message); }
  const cfgPath = join(gitDir, "config"); let cfgStat: ReturnType<typeof lstatSync>;
  try { cfgStat = lstatSync(cfgPath); } catch (err) { return { ok: false, issues: [...issues, "GIT_CONFIG_MISSING:" + ((err as NodeJS.ErrnoException)?.code ?? "ERR")] }; }
  if (cfgStat.isSymbolicLink() || !cfgStat.isFile()) return { ok: false, issues: [...issues, "GIT_CONFIG_NOT_REGULAR"] };
  const { bytes, truncated } = readRegularFdCapped(cfgPath, 256 * 1024); if (truncated) issues.push("GIT_CONFIG_OVERSIZED");
  if (/(?:ext::|fd::|git::)/i.test(bytes.toString("utf8"))) issues.push("GIT_CONFIG_FORBIDDEN_PROTOCOL");
  const gc = spawnSync(resolveGitBin(), ["config", "--file", cfgPath, "--no-includes", "--list", "--null"], { env: buildIsolatedEnv(), shell: false, timeout: 5_000, maxBuffer: 512 * 1024, encoding: "utf8" });
  if (gc.error || gc.status !== 0) issues.push("GIT_CONFIG_PARSE_FAILED");
  else for (const entry of (gc.stdout ?? "").split("\0")) {
    if (!entry) continue;
    const nl = entry.indexOf("\n"), fullKey = nl === -1 ? entry : entry.slice(0, nl), val = nl === -1 ? "" : entry.slice(nl + 1), firstDot = fullKey.indexOf("."), lastDot = fullKey.lastIndexOf(".");
    if (firstDot <= 0 || lastDot <= 0) { issues.push("GIT_CONFIG_FORBIDDEN_ENTRY"); continue; }
    const section = fullKey.slice(0, firstDot).toLowerCase(), key = fullKey.slice(lastDot + 1).toLowerCase();
    if (!Object.hasOwn(ALLOWED_GIT_CONFIG, section)) { issues.push("GIT_CONFIG_FORBIDDEN_SECTION:" + section); continue; }
    if (!ALLOWED_GIT_CONFIG[section]!.has(key)) { issues.push("GIT_CONFIG_FORBIDDEN_KEY:" + section + "." + key); continue; }
    if (section === "core" && key === "repositoryformatversion" && val !== "0") issues.push("GIT_CONFIG_UNSAFE_REPO_FORMAT_VERSION:" + val);
    if (section === "core" && key === "bare" && val.toLowerCase() !== "false") issues.push("GIT_CONFIG_BARE_FORBIDDEN");
    if (section === "remote" && key === "url" && (/::/.test(val) || /(?:ext::|fd::|git::)/i.test(val))) issues.push("GIT_CONFIG_FORBIDDEN_REMOTE_HELPER");
  }
  return { ok: issues.length === 0, issues };
}
export function buildIsolatedEnv(sandboxTmpDir?: string, gitDir?: string): Record<string, string> {
  const safeDirs = ["/usr/bin", "/bin"].filter((p) => existsSync(p)), emptyHome = sandboxTmpDir ? resolve(sandboxTmpDir, "home") : "/nonexistent", tmpDir = sandboxTmpDir ? resolve(sandboxTmpDir, "tmp") : "/tmp";
  if (sandboxTmpDir) { mkdirSync(emptyHome, { recursive: true }); mkdirSync(tmpDir, { recursive: true }); }
  return { PATH: safeDirs.length ? safeDirs.join(":") : "/usr/bin:/bin", HOME: emptyHome, TMPDIR: tmpDir, LANG: "C.UTF-8", LC_ALL: "C.UTF-8", TZ: "UTC", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0", ...(gitDir ? { GIT_DIR: gitDir, GIT_COMMON_DIR: gitDir } : {}) };
}
function collectRegularFiles(rootReal: string, startDir: string, maxFiles: number, filterFn?: (rel: string) => boolean, allowNodeModules = false): { files: string[]; truncated: boolean } {
  const files: string[] = []; let truncated = false, visited = 0;
  const walk = (dir: string): void => {
    for (const ent of sortEntries(readdirSync(dir, { withFileTypes: true }))) {
      const low = ent.name.toLowerCase(); if (low === ".git" || (!allowNodeModules && low === "node_modules") || CTRL_RE.test(ent.name)) continue;
      if (++visited > MAX_WALK_ENTRIES) { truncated = true; return; }
      const full = join(dir, ent.name), st = lstatSync(full); if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) { walk(full); if (truncated) return; }
      else if (st.isFile()) { const rawRel = relative(rootReal, full); if (!rawRel.includes("\\")) { const rel = normPosix(rawRel); if (!filterFn || filterFn(rel)) { if (files.length >= maxFiles) { truncated = true; return; } files.push(rel); } } }
    }
  };
  walk(startDir); return { files, truncated };
}
function validateGitArgs(op: AllowedGitOp, rawArgs: unknown, rootReal: string): string[] {
  const args = rawArgs === undefined ? [] : rawArgs;
  if (!Array.isArray(args) || args.length > 12 || args.some((a) => typeof a !== "string" || a.length > 256 || CTRL_RE.test(a))) throw new ToolPolicyError("invalid git_readonly args");
  const strArgs = args as string[], flags: string[] = [], refs: string[] = [], paths: string[] = []; let afterSep = false, hasCount = false;
  for (let i = 0; i < strArgs.length; i++) {
    const tok = strArgs[i]!;
    if (afterSep) { if (tok === "--" || tok.startsWith("-")) throw new ToolPolicyError("disallowed git pathspec: " + tok); walkContainedPath(rootReal, tok, "maybe-missing"); paths.push(assertSafeRelPath(tok, false)); continue; }
    if (tok === "--") { if (op === "rev-parse") throw new ToolPolicyError("rev-parse does not accept --"); afterSep = true; continue; }
    if (op === "log" && tok === "-n") { if (hasCount || i + 1 >= strArgs.length || !SAFE_COUNT_RE.test(strArgs[i + 1]!)) throw new ToolPolicyError("invalid -n count for git log"); hasCount = true; flags.push("-n", strArgs[++i]!); continue; }
    if (tok.startsWith("-")) { if (!ALLOWED_GIT_FLAGS[op].has(tok)) throw new ToolPolicyError("disallowed git flag: " + tok); flags.push(tok); continue; }
    if (op === "status") throw new ToolPolicyError("git status rejects positional ref: " + tok);
    const isRef = SAFE_REF_RE.test(tok), isRange = SAFE_RANGE_RE.test(tok);
    if (op === "diff" && (isRef || isRange)) { if (refs.length >= 2 || (refs.length === 1 && (SAFE_RANGE_RE.test(refs[0]!) || isRange))) throw new ToolPolicyError("too many git diff refs"); refs.push(tok); continue; }
    if ((op === "show" || op === "rev-parse" || op === "blame") && isRef) { if (refs.length >= 1) throw new ToolPolicyError("too many git refs for " + op); refs.push(tok); continue; }
    if (op === "log" && (isRef || isRange)) { if (refs.length >= 1) throw new ToolPolicyError("too many git log refs"); refs.push(tok); continue; }
    throw new ToolPolicyError("disallowed git argument: " + tok);
  }
  if (op === "rev-parse") { if (refs.length !== 1) throw new ToolPolicyError("git rev-parse requires exactly one safe ref"); return ["rev-parse", "--verify", "--end-of-options", refs[0]!]; }
  if (op === "blame") { if (paths.length !== 1) throw new ToolPolicyError("git blame requires exactly one contained path after --"); return ["blame", "--line-porcelain", ...refs, "--", paths[0]!]; }
  const suffix = paths.length > 0 ? ["--", ...paths] : [];
  return op === "status" ? ["status", ...flags, ...suffix] : [op, "--no-ext-diff", "--no-textconv", ...(op === "log" && !hasCount ? ["-n", "20"] : []), ...flags, ...refs, ...suffix];
}
function runGitReadonly(rootReal: string, op: unknown, rawArgs: unknown, sandboxTmpDir?: string, maxOutputBytes = MAX_TOOL_OUTPUT_BYTES): { output: string; truncated: boolean } {
  if (typeof op !== "string" || !(ALLOWED_GIT_OPS as readonly string[]).includes(op)) throw new ToolPolicyError("disallowed git_readonly op: " + String(op));
  const audit = auditGitDirSafety(rootReal); if (!audit.ok) throw new ToolPolicyError("unsafe .git/config rejected: " + audit.issues.join(", "));
  const subArgv = validateGitArgs(op as AllowedGitOp, rawArgs, rootReal), gitDir = join(rootReal, ".git");
  const res = spawnSync(resolveGitBin(), ["--git-dir=" + gitDir, "--work-tree=" + rootReal, ...GIT_SAFE_PREFIX, ...subArgv], { cwd: rootReal, env: buildIsolatedEnv(sandboxTmpDir, gitDir), shell: false, timeout: 15_000, maxBuffer: MAX_GIT_SPAWN_BYTES, encoding: "buffer" });
  const buf = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.alloc(0);
  if (res.error) { if ((res.error as NodeJS.ErrnoException).code === "ENOBUFS" && buf.byteLength > 0 && maxOutputBytes < MAX_GIT_SPAWN_BYTES) return { output: decodeUtf8Capped(buf, maxOutputBytes).text, truncated: true }; throw new ToolPolicyError("git_readonly failed: " + res.error.message); }
  if (res.status !== 0) throw new ToolPolicyError("git_readonly exited " + String(res.status) + ": " + (Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8") : "").trim().slice(0, 200));
  const dec = decodeUtf8Capped(buf, maxOutputBytes); return { output: dec.text, truncated: dec.truncated };
}
export function snapshotWorkspaceState(workspaceRoot: string, sandboxTmpDir?: string): WorkspaceSnapshot {
  const rootReal = resolveWorkspaceRoot(workspaceRoot), hash = createHash("sha256"); let fileCount = 0;
  const walk = (dir: string): void => {
    for (const ent of sortEntries(readdirSync(dir, { withFileTypes: true }))) {
      if (dir === rootReal && ent.name === ".git") continue;
      const full = join(dir, ent.name), rel = normPosix(relative(rootReal, full)), st = lstatSync(full);
      if (st.isSymbolicLink()) hash.update("L:" + rel + "->" + readlinkSync(full) + "\0");
      else if (st.isDirectory()) { hash.update("D:" + rel + "\0"); walk(full); }
      else if (st.isFile()) { hash.update("F:" + rel + ":" + st.size + ":" + hashRegularFd(full) + "\0"); fileCount++; }
      else hash.update("O:" + rel + ":" + st.mode + "\0");
    }
  };
  walk(rootReal);
  const gitDir = join(rootReal, ".git"); let hasGit = false;
  try { lstatSync(gitDir); hasGit = true; } catch (err) { if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err; }
  if (hasGit) {
    const audit = auditGitDirSafety(rootReal); if (!audit.ok) throw new ToolPolicyError("unsafe .git/config rejected: " + audit.issues.join(", "));
    const hashGit = (rel: string): void => {
      const full = rel ? join(gitDir, rel) : gitDir, st = lstatSync(full);
      if (st.isFile()) hash.update("GF:" + rel + ":" + st.size + ":" + hashRegularFd(full) + "\0");
      else if (st.isDirectory()) { hash.update("GD:" + rel + "\0"); for (const ent of sortEntries(readdirSync(full, { withFileTypes: true }))) hashGit(rel ? rel + "/" + ent.name : ent.name); }
      else hash.update("GO:" + rel + ":" + st.mode + "\0");
    };
    hashGit("");
  }
  return { root_real: rootReal, tree_sha256: hash.digest("hex"), file_count: fileCount, git_status_porcelain: hasGit ? runGitReadonly(rootReal, "status", ["--porcelain"], sandboxTmpDir, MAX_GIT_SPAWN_BYTES).output : null, git_head_sha: hasGit ? runGitReadonly(rootReal, "rev-parse", ["HEAD"], sandboxTmpDir, 1024).output.trim() : null };
}
export function verifyWorkspaceGitBinding(workspaceRoot: string, expectedDiffSha256: string, maxCommitUtcMs: number, sandboxTmpDir?: string, allowDirtyWorktree = false): { ok: boolean; code?: "E_TOOL_POLICY" | "E_SCOPE_BINDING" | "E_MANIFEST_CUTOFF_MISMATCH"; issue?: string; dirty?: boolean } {
  const rootReal = resolveWorkspaceRoot(workspaceRoot), gitDir = join(rootReal, ".git"), audit = auditGitDirSafety(rootReal);
  if (!audit.ok) return { ok: false, code: "E_TOOL_POLICY", issue: "unsafe .git/config: " + audit.issues.join(", ") };
  const gitBase = ["--git-dir=" + gitDir, "--work-tree=" + rootReal, ...GIT_SAFE_PREFIX], env = buildIsolatedEnv(sandboxTmpDir, gitDir);
  const run = (argv: string[]) => spawnSync(resolveGitBin(), [...gitBase, ...argv], { cwd: rootReal, env, shell: false, timeout: 15_000, maxBuffer: MAX_GIT_SPAWN_BYTES, encoding: "buffer" });
  const st = run(["status", "--porcelain", "--untracked-files=all"]);
  if (st.error || st.status !== 0 || !Buffer.isBuffer(st.stdout)) return { ok: false, code: "E_SCOPE_BINDING", issue: "cannot inspect workspace git status" };
  const dirty = st.stdout.byteLength > 0;
  if (dirty && !allowDirtyWorktree) return { ok: false, code: "E_SCOPE_BINDING", issue: "workspace has dirty or untracked files", dirty: true };
  const diff = run(["diff", "--no-ext-diff", "--no-textconv", "HEAD~1..HEAD"]);
  if (diff.error || diff.status !== 0 || !Buffer.isBuffer(diff.stdout)) return { ok: false, code: "E_SCOPE_BINDING", issue: "cannot compute HEAD~1..HEAD diff" };
  if (createHash("sha256").update(diff.stdout).digest("hex") !== expectedDiffSha256.toLowerCase()) return { ok: false, code: "E_SCOPE_BINDING", issue: "workspace HEAD~1..HEAD diff_digest_sha256 mismatch" };
  if (!Number.isFinite(maxCommitUtcMs) || maxCommitUtcMs < 0 || maxCommitUtcMs > 253_402_300_799_000) return { ok: false, code: "E_MANIFEST_CUTOFF_MISMATCH", issue: "invalid cutoff timestamp" };
  const maxSec = Math.floor(maxCommitUtcMs / 1000);
  const after = run(["rev-list", "--max-count=1", "--since-as-filter=@" + (maxSec + 1), "--all", "HEAD"]);
  if (after.error || after.status !== 0 || !Buffer.isBuffer(after.stdout)) return { ok: false, code: "E_MANIFEST_CUTOFF_MISMATCH", issue: "cannot inspect commit history" };
  if (after.stdout.toString("utf8").trim().length > 0) return { ok: false, code: "E_MANIFEST_CUTOFF_MISMATCH", issue: "commit timestamp exceeds cutoff" };
  const tsDir = sandboxTmpDir ?? tmpdir(), tsFile = join(tsDir, ".revlist-" + randomUUID()); let tsFd: number | null = null;
  try {
    mkdirSync(tsDir, { recursive: true }); tsFd = openSync(tsFile, "wx+", 0o600);
    const allTs = spawnSync(resolveGitBin(), [...gitBase, "rev-list", "--no-commit-header", "--format=%at %ct", "--all", "HEAD"], { cwd: rootReal, env, shell: false, timeout: 15_000, stdio: ["ignore", tsFd, "ignore"] });
    if (allTs.error || allTs.status !== 0) return { ok: false, code: "E_MANIFEST_CUTOFF_MISMATCH", issue: "cannot inspect commit timestamps" };
    const buf = Buffer.allocUnsafe(65_536); let pos = 0, carry = "", tsChecked = 0;
    const badLine = (ln: string): boolean => { if (!ln) return false; tsChecked++; const toks = ln.trim().split(/\s+/); return toks.length !== 2 || toks.some((tok) => !/^\d+$/.test(tok) || Number(tok) > maxSec); };
    for (;;) { const n = readSync(tsFd, buf, 0, buf.length, pos); if (n <= 0) break; pos += n; const lines = (carry + buf.subarray(0, n).toString("utf8")).split(/\r?\n/); carry = lines.pop() ?? ""; for (const ln of lines) if (badLine(ln)) return { ok: false, code: "E_MANIFEST_CUTOFF_MISMATCH", issue: "commit timestamp exceeds cutoff" }; }
    if (badLine(carry) || tsChecked < 2) return { ok: false, code: "E_MANIFEST_CUTOFF_MISMATCH", issue: tsChecked < 2 ? "missing commit timestamps" : "commit timestamp exceeds cutoff" };
  } catch { return { ok: false, code: "E_MANIFEST_CUTOFF_MISMATCH", issue: "cannot inspect commit timestamps" }; } finally { if (tsFd !== null) try { closeSync(tsFd); } catch { /* ignore */ } try { rmSync(tsFile, { force: true }); } catch { /* ignore */ } }
  const fsck = run(["fsck", "--no-progress", "--no-reflogs", "--unreachable", "--connectivity-only"]);
  if (fsck.error || fsck.status !== 0 || !Buffer.isBuffer(fsck.stdout)) return { ok: false, code: "E_MANIFEST_CUTOFF_MISMATCH", issue: "cannot inspect git object reachability" };
  if (fsck.stdout.toString("utf8").trim().length > 0) return { ok: false, code: "E_MANIFEST_CUTOFF_MISMATCH", issue: "unreachable git objects present" };
  return { ok: true, dirty };
}
function matchSimpleGlob(path: string, glob: string): boolean {
  if (glob.length === 0 || glob.length > 128 || CTRL_RE.test(glob)) throw new ToolPolicyError("invalid glob pattern");
  const g = glob.replace(/^(?:\*\*\/)+/, "*").replace(/\/(?:\*\*\/)+/g, "/**/");
  if (g.split("/**/").length > 5) throw new ToolPolicyError("too many **/ segments in glob");
  const i = g.indexOf("/**/"); if (i !== -1) return matchSimpleGlob(path, g.slice(0, i) + "/" + g.slice(i + 4)) || matchSimpleGlob(path, g.slice(0, i) + "/*/" + g.slice(i + 4));
  if (!g.includes("*")) return path === g;
  const parts = g.split("*").filter((p) => p.length > 0); let pos = 0;
  for (let k = 0; k < parts.length; k++) { const idx = path.indexOf(parts[k]!, pos); if (idx === -1 || (k === 0 && !g.startsWith("*") && idx !== 0)) return false; pos = idx + parts[k]!.length; }
  return parts.length === 0 || g.endsWith("*") || path.endsWith(parts[parts.length - 1]!);
}
export function executeReadonlyTool(workspaceRoot: string, toolName: string, args: unknown, opts: { allowedTools?: ReadonlySet<string>; sandboxTmpDir?: string; now?: () => number } = {}): Record<string, unknown> {
  const allow = opts.allowedTools ?? new Set<string>(READONLY_TOOL_NAMES);
  if (typeof toolName !== "string" || !(ALL_READONLY_TOOL_NAMES as readonly string[]).includes(toolName) || !allow.has(toolName)) throw new ToolPolicyError("disallowed tool: " + String(toolName));
  if (!isPlainObject(args)) throw new ToolPolicyError("tool arguments must be an object");
  const rootReal = resolveWorkspaceRoot(workspaceRoot);
  if (toolName === "list_files" || toolName === "glob") {
    const maxEntries = args.maxEntries === undefined ? 200 : args.maxEntries, pat = typeof args.pattern === "string" && args.pattern.length > 0 ? args.pattern : null, relDir = args.relDir === undefined ? "" : args.relDir;
    if (!isIntIn(maxEntries, 1, MAX_LIST_ENTRIES)) throw new ToolPolicyError("invalid maxEntries");
    if (args.pattern !== undefined && typeof args.pattern !== "string") throw new ToolPolicyError("invalid glob pattern");
    if (pat) matchSimpleGlob("", pat);
    const startDir = walkContainedPath(rootReal, relDir, "dir"), relPre = startDir === rootReal ? "" : normPosix(relative(rootReal, startDir)) + "/";
    const listed = collectRegularFiles(rootReal, startDir, maxEntries, pat ? (f) => matchSimpleGlob(f, pat) || (relPre !== "" && f.startsWith(relPre) && matchSimpleGlob(f.slice(relPre.length), pat)) : undefined, typeof relDir === "string" && relDir.split("/").includes("node_modules"));
    return { tool: toolName, files: listed.files, truncated: listed.truncated };
  }
  if (toolName === "read_file") {
    const abs = walkContainedPath(rootReal, args.relPath, "file"), startLine = args.startLine === undefined ? 1 : args.startLine, rawEnd = args.endLine === undefined ? (typeof startLine === "number" ? startLine + MAX_LINES_PER_READ - 1 : 0) : args.endLine;
    if (!isIntIn(startLine, 1, Number.MAX_SAFE_INTEGER) || !isIntIn(rawEnd, startLine, Number.MAX_SAFE_INTEGER)) throw new ToolPolicyError("invalid line range");
    const endLine = Math.min(rawEnd, startLine + MAX_LINES_PER_READ - 1), { bytes, truncated: byteTrunc } = readRegularFdCapped(abs, MAX_FILE_READ_BYTES);
    if (bytes.includes(0)) throw new ToolPolicyError("binary file rejected");
    const lines = bytes.toString("utf8").split(/\r?\n/), dec = decodeUtf8Capped(Buffer.from(lines.slice(startLine - 1, endLine).join("\n"), "utf8"), MAX_TOOL_OUTPUT_BYTES);
    return { tool: "read_file", relPath: args.relPath, startLine, endLine: Math.min(endLine, lines.length), total_lines: lines.length, truncated: byteTrunc || endLine < lines.length || dec.truncated, content: dec.text };
  }
  if (toolName === "search_text" || toolName === "grep") {
    if (args.regex !== undefined && args.regex !== false) throw new ToolPolicyError("regex search mode is disabled; use literal substring search");
    const pattern = args.pattern, maxMatches = args.maxMatches === undefined ? 50 : args.maxMatches, relDir = args.relDir === undefined ? "" : args.relDir;
    if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > 256 || CTRL_RE.test(pattern) || !isIntIn(maxMatches, 1, 200)) throw new ToolPolicyError("invalid search_text arguments");
    const { files, truncated: filesTruncated } = collectRegularFiles(rootReal, walkContainedPath(rootReal, relDir, "dir"), MAX_SEARCH_FILES, undefined, typeof relDir === "string" && relDir.split("/").includes("node_modules"));
    const nowFn = opts.now ?? Date.now, matches: Array<{ file: string; line: number; text: string }> = [], deadline = nowFn() + 2_000; let scannedBytes = 0, timedOut = false, anyFileTrunc = false;
    for (const rel of files) {
      if (matches.length >= maxMatches || scannedBytes >= MAX_SEARCH_BYTES || timedOut) break;
      if (nowFn() > deadline) { timedOut = true; break; }
      const { bytes, truncated: fileTrunc } = readRegularFdCapped(walkContainedPath(rootReal, rel, "file", true), Math.min(MAX_FILE_READ_BYTES, MAX_SEARCH_BYTES - scannedBytes));
      if (fileTrunc) anyFileTrunc = true; scannedBytes += bytes.byteLength; if (bytes.includes(0)) continue;
      const lines = bytes.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length && matches.length < maxMatches; i++) { if (nowFn() > deadline) { timedOut = true; break; } const ln = lines[i]!; if (ln.length <= 4096 && ln.includes(pattern)) matches.push({ file: rel, line: i + 1, text: decodeUtf8Capped(Buffer.from(ln, "utf8"), 240).text }); }
    }
    return { tool: toolName, matches, truncated: filesTruncated || anyFileTrunc || timedOut || matches.length >= maxMatches || scannedBytes >= MAX_SEARCH_BYTES };
  }
  if (toolName === "git_blame_history") { if ((args.relPath !== undefined && typeof args.relPath !== "string") || (args.ref !== undefined && typeof args.ref !== "string")) throw new ToolPolicyError("invalid git_blame_history arguments"); const op = typeof args.relPath === "string" ? "blame" : "log"; return { tool: "git_blame_history", op, ...runGitReadonly(rootReal, op, op === "blame" ? ["--line-porcelain", ...(typeof args.ref === "string" ? [args.ref] : []), "--", args.relPath] : (args.args ?? ["-n", "20", "--oneline"]), opts.sandboxTmpDir) }; }
  const op = toolName === "git_diff" && args.op === undefined ? "diff" : args.op;
  if (toolName === "git_diff" && op === "blame") throw new ToolPolicyError("git_diff does not allow blame; use git_blame_history");
  return { tool: toolName, op, ...runGitReadonly(rootReal, op, args.args, opts.sandboxTmpDir) };
}
