// Copyright (c) 2026 Garry Tan. MIT License.
// Strict positive-allowlist read-only workspace tools, .git/config auditor, and G4 state verifier.
// Zero shell spawning and zero arbitrary CLI execution.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants as fsC, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

export const READONLY_TOOL_NAMES = ["git_readonly", "list_files", "read_file", "search_text"] as const;
export type ReadonlyToolName = (typeof READONLY_TOOL_NAMES)[number];
export const ALLOWED_GIT_OPS = ["diff", "log", "rev-parse", "show", "status"] as const;
export type AllowedGitOp = (typeof ALLOWED_GIT_OPS)[number];
export const MAX_FILE_READ_BYTES = 512 * 1024, MAX_TOOL_OUTPUT_BYTES = 64 * 1024, MAX_SEARCH_BYTES = 4 * 1024 * 1024;
export const MAX_SEARCH_FILES = 500, MAX_LIST_ENTRIES = 500, MAX_LINES_PER_READ = 400;

export class ToolPolicyError extends Error {
  readonly code = "E_TOOL_POLICY" as const;
  constructor(message: string) { super("E_TOOL_POLICY: " + message); this.name = "ToolPolicyError"; }
}
export interface WorkspaceSnapshot {
  root_real: string; tree_sha256: string; file_count: number; git_status_porcelain: string | null; git_head_sha: string | null;
}

const CTRL_RE = /[\x00-\x1f\x7f]/;
const SAFE_REF_RE = /^(?:HEAD(?:~\d{1,3})?|[0-9a-fA-F]{7,40})$/;
const SAFE_RANGE_RE = /^(?:HEAD(?:~\d{1,3})?|[0-9a-fA-F]{7,40})\.{2,3}(?:HEAD(?:~\d{1,3})?|[0-9a-fA-F]{7,40})$/;
const SAFE_COUNT_RE = /^(?:[1-9]\d?|[12]\d{2})$/;
const GIT_SAFE_PREFIX = [
  "-c", "core.hooksPath=/dev/null", "-c", "protocol.ext.allow=never", "-c", "protocol.allow=never",
  "-c", "core.fsmonitor=false", "-c", "core.pager=cat", "-c", "credential.helper=", "-c", "diff.external=",
  "-c", "core.attributesFile=/dev/null", "-c", "core.excludesFile=/dev/null", "--no-replace-objects",
] as const;
const ALLOWED_GIT_CONFIG: Readonly<Record<string, ReadonlySet<string>>> = {
  core: new Set(["repositoryformatversion", "filemode", "bare", "logallrefupdates", "ignorecase", "precomposeunicode", "symlinks", "autocrlf", "eol", "safecrlf", "quotepath", "untrackedcache"]),
  branch: new Set(["remote", "merge"]), remote: new Set(["url", "fetch"]), user: new Set(["name", "email"]), init: new Set(["defaultbranch"]),
};
const ALLOWED_GIT_FLAGS: Readonly<Record<AllowedGitOp, ReadonlySet<string>>> = {
  diff: new Set(["--stat", "--name-only", "--unified=3"]), show: new Set(["--stat", "--name-only", "--unified=3"]),
  status: new Set(["--porcelain", "--short"]), log: new Set(["--stat", "--name-only", "--oneline"]), "rev-parse": new Set(),
};

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const normPosix = (p: string): string => p.split("\\").join("/");
const sortEntries = <T extends { name: string }>(a: T[]): T[] => a.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));

export function assertSafeRelPath(relPath: unknown, allowEmpty = false): string {
  if (typeof relPath !== "string") throw new ToolPolicyError("path must be a string");
  if (CTRL_RE.test(relPath) || relPath.includes("\\") || relPath.includes(":")) throw new ToolPolicyError("disallowed characters in path: " + relPath);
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

function walkContainedPath(rootReal: string, relPath: unknown, kind: "file" | "dir" | "maybe-missing"): string {
  const clean = assertSafeRelPath(relPath, kind === "dir");
  if (clean === "") return rootReal;
  const parts = clean.split("/"); let cur = rootReal;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]!);
    let st: ReturnType<typeof lstatSync>;
    try { st = lstatSync(cur); } catch (err) {
      if (kind === "maybe-missing" && (err as NodeJS.ErrnoException)?.code === "ENOENT") return cur;
      throw new ToolPolicyError((err as NodeJS.ErrnoException)?.code === "ENOENT" ? "path not found: " + clean : "cannot stat path: " + (err as Error).message);
    }
    if (st.isSymbolicLink()) throw new ToolPolicyError("symlink traversal rejected: " + clean);
    if (i < parts.length - 1) { if (!st.isDirectory()) throw new ToolPolicyError("non-directory parent: " + clean); }
    else if (kind === "dir" && !st.isDirectory()) throw new ToolPolicyError("target is not a directory: " + clean);
    else if (kind === "file" && !st.isFile()) throw new ToolPolicyError("non-regular file rejected: " + clean);
  }
  const relBack = relative(rootReal, cur);
  if (relBack.startsWith("..") || isAbsolute(relBack) || realpathSync(cur) !== cur) throw new ToolPolicyError("path escape rejected: " + clean);
  return cur;
}

function withRegularFd<T>(absPath: string, fn: (fd: number) => T): T {
  let fd: number;
  try { fd = openSync(absPath, fsC.O_RDONLY | (fsC.O_NOFOLLOW ?? 0) | (fsC.O_NONBLOCK ?? 0)); } catch (err) { throw new ToolPolicyError("cannot open regular file safely: " + (err as Error).message); }
  try { if (!fstatSync(fd).isFile()) throw new ToolPolicyError("non-regular file descriptor rejected"); return fn(fd); } finally { closeSync(fd); }
}

export function readRegularFdCapped(absPath: string, maxBytes: number): { bytes: Buffer; truncated: boolean } {
  return withRegularFd(absPath, (fd) => {
    const cap = maxBytes + 1, chunks: Buffer[] = [], scratch = Buffer.allocUnsafe(Math.min(65_536, cap));
    let total = 0;
    while (total < cap) { const n = readSync(fd, scratch, 0, Math.min(scratch.length, cap - total), null); if (n <= 0) break; chunks.push(Buffer.from(scratch.subarray(0, n))); total += n; }
    const merged = Buffer.concat(chunks, total);
    return merged.byteLength > maxBytes ? { bytes: merged.subarray(0, maxBytes), truncated: true } : { bytes: merged, truncated: false };
  });
}

function hashRegularFd(absPath: string): string {
  return withRegularFd(absPath, (fd) => {
    const h = createHash("sha256"), buf = Buffer.allocUnsafe(65_536);
    for (;;) { const n = readSync(fd, buf, 0, buf.length, null); if (n <= 0) break; h.update(buf.subarray(0, n)); }
    return h.digest("hex");
  });
}

function stripGitComment(line: string): string {
  let q = false, esc = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (esc) { esc = false; continue; } if (c === "\\") { esc = true; continue; } if (c === "\"") { q = !q; continue; }
    if (!q && (c === "#" || c === ";")) return line.slice(0, i);
  }
  return line;
}

export function auditGitDirSafety(workspaceRoot: string): { ok: boolean; issues: string[] } {
  const issues: string[] = []; let rootReal: string;
  try { rootReal = resolveWorkspaceRoot(workspaceRoot); } catch (err) { return { ok: false, issues: [(err as Error).message] }; }
  const gitDir = join(rootReal, ".git"); let gitStat: ReturnType<typeof lstatSync>;
  try { gitStat = lstatSync(gitDir); } catch (err) { return { ok: false, issues: ["GIT_DIR_MISSING:" + ((err as NodeJS.ErrnoException)?.code ?? "ERR")] }; }
  if (gitStat.isSymbolicLink() || !gitStat.isDirectory()) return { ok: false, issues: ["GIT_DIR_NOT_REAL_DIRECTORY"] };
  if (existsSync(join(gitDir, "objects", "info", "alternates"))) issues.push("GIT_ALTERNATES_FORBIDDEN");
  const cfgPath = join(gitDir, "config"); let cfgStat: ReturnType<typeof lstatSync>;
  try { cfgStat = lstatSync(cfgPath); } catch (err) { return { ok: false, issues: [...issues, "GIT_CONFIG_MISSING:" + ((err as NodeJS.ErrnoException)?.code ?? "ERR")] }; }
  if (cfgStat.isSymbolicLink() || !cfgStat.isFile()) return { ok: false, issues: [...issues, "GIT_CONFIG_NOT_REGULAR"] };
  const { bytes, truncated } = readRegularFdCapped(cfgPath, 256 * 1024);
  if (truncated) issues.push("GIT_CONFIG_OVERSIZED");
  const raw = bytes.toString("utf8");
  if (/(?:ext::|fd::|git::)/i.test(raw)) issues.push("GIT_CONFIG_FORBIDDEN_PROTOCOL");
  const lines: string[] = []; let acc = "";
  for (const rl of raw.split(/\r?\n/)) { if (rl.endsWith("\\")) { acc += rl.slice(0, -1); continue; } lines.push(acc + rl); acc = ""; }
  if (acc) lines.push(acc);
  if (/(?:ext::|fd::|git::)/i.test(lines.join("\n"))) issues.push("GIT_CONFIG_FORBIDDEN_PROTOCOL");
  let section: string | null = null;
  for (const line of lines) {
    const clean = stripGitComment(line).trim(); if (!clean) continue;
    if (clean.startsWith("[")) {
      const m = /^\[\s*([a-zA-Z0-9-]+)(?:\s+"(?:[^"\\]|\\.)*")?\s*\]$/.exec(clean);
      if (!m) { issues.push("GIT_CONFIG_MALFORMED_SECTION"); section = null; continue; }
      section = m[1]!.toLowerCase(); if (!Object.hasOwn(ALLOWED_GIT_CONFIG, section)) issues.push("GIT_CONFIG_FORBIDDEN_SECTION:" + section); continue;
    }
    if (!section || !Object.hasOwn(ALLOWED_GIT_CONFIG, section)) { issues.push("GIT_CONFIG_FORBIDDEN_ENTRY"); continue; }
    const eq = clean.indexOf("="), key = (eq === -1 ? clean : clean.slice(0, eq)).trim().toLowerCase(), val = (eq === -1 ? "" : clean.slice(eq + 1)).trim();
    if (!ALLOWED_GIT_CONFIG[section]!.has(key)) { issues.push("GIT_CONFIG_FORBIDDEN_KEY:" + section + "." + key); continue; }
    if (section === "core" && key === "repositoryformatversion" && val !== "0") issues.push("GIT_CONFIG_UNSAFE_REPO_FORMAT_VERSION:" + val);
    if (section === "remote" && key === "url" && /::/.test(val)) issues.push("GIT_CONFIG_FORBIDDEN_REMOTE_HELPER");
  }
  return { ok: issues.length === 0, issues };
}

export function buildIsolatedEnv(sandboxTmpDir?: string): Record<string, string> {
  const safeDirs = ["/usr/bin", "/bin"].filter((p) => existsSync(p));
  const emptyHome = sandboxTmpDir ? resolve(sandboxTmpDir, "home") : "/nonexistent", tmpDir = sandboxTmpDir ? resolve(sandboxTmpDir, "tmp") : "/tmp";
  if (sandboxTmpDir) { mkdirSync(emptyHome, { recursive: true }); mkdirSync(tmpDir, { recursive: true }); }
  return { PATH: safeDirs.length ? safeDirs.join(":") : "/usr/bin:/bin", HOME: emptyHome, TMPDIR: tmpDir, LANG: "C.UTF-8", LC_ALL: "C.UTF-8", TZ: "UTC", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "" };
}

function collectRegularFiles(rootReal: string, startDir: string, maxFiles: number): { files: string[]; truncated: boolean } {
  const files: string[] = []; let truncated = false;
  const walk = (dir: string): void => {
    for (const ent of sortEntries(readdirSync(dir, { withFileTypes: true }))) {
      if (ent.name.toLowerCase() === ".git") continue;
      const full = join(dir, ent.name), st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) { walk(full); if (truncated) return; }
      else if (st.isFile()) { if (files.length >= maxFiles) { truncated = true; return; } files.push(normPosix(relative(rootReal, full))); }
    }
  };
  walk(startDir); return { files, truncated };
}

function validateGitArgs(op: AllowedGitOp, rawArgs: unknown, rootReal: string): string[] {
  const args = rawArgs === undefined ? [] : rawArgs;
  if (!Array.isArray(args) || args.length > 12 || args.some((a) => typeof a !== "string" || a.length > 256 || CTRL_RE.test(a))) throw new ToolPolicyError("invalid git_readonly args");
  const strArgs = args as string[], flags: string[] = [], refs: string[] = [], paths: string[] = [];
  let afterSep = false, hasCount = false;
  for (let i = 0; i < strArgs.length; i++) {
    const tok = strArgs[i]!;
    if (afterSep) { if (tok === "--" || tok.startsWith("-")) throw new ToolPolicyError("disallowed git pathspec: " + tok); walkContainedPath(rootReal, tok, "maybe-missing"); paths.push(assertSafeRelPath(tok, false)); continue; }
    if (tok === "--") { if (op === "rev-parse") throw new ToolPolicyError("rev-parse does not accept --"); afterSep = true; continue; }
    if (op === "log" && tok === "-n") { if (hasCount || i + 1 >= strArgs.length || !SAFE_COUNT_RE.test(strArgs[i + 1]!)) throw new ToolPolicyError("invalid -n count for git log"); hasCount = true; flags.push("-n", strArgs[++i]!); continue; }
    if (tok.startsWith("-")) { if (!ALLOWED_GIT_FLAGS[op].has(tok)) throw new ToolPolicyError("disallowed git flag: " + tok); flags.push(tok); continue; }
    if (op === "status") throw new ToolPolicyError("git status rejects positional ref: " + tok);
    const isRef = SAFE_REF_RE.test(tok), isRange = SAFE_RANGE_RE.test(tok);
    if (op === "diff" && (isRef || isRange)) { if (refs.length >= 2 || (refs.length === 1 && (SAFE_RANGE_RE.test(refs[0]!) || isRange))) throw new ToolPolicyError("too many git diff refs"); refs.push(tok); continue; }
    if ((op === "show" || op === "rev-parse") && isRef) { if (refs.length >= 1) throw new ToolPolicyError("too many git refs for " + op); refs.push(tok); continue; }
    if (op === "log" && (isRef || isRange)) { if (refs.length >= 1) throw new ToolPolicyError("too many git log refs"); refs.push(tok); continue; }
    throw new ToolPolicyError("disallowed git argument: " + tok);
  }
  if (op === "rev-parse") { if (refs.length !== 1) throw new ToolPolicyError("git rev-parse requires exactly one safe ref"); return ["rev-parse", "--verify", "--end-of-options", refs[0]!]; }
  const suffix = paths.length > 0 ? ["--", ...paths] : [];
  if (op === "status") return ["status", ...flags, ...suffix];
  if (op === "log") return ["log", "--no-ext-diff", "--no-textconv", ...(hasCount ? [] : ["-n", "20"]), ...flags, ...refs, ...suffix];
  return [op, "--no-ext-diff", "--no-textconv", ...flags, ...refs, ...suffix];
}

function runGitReadonly(rootReal: string, op: unknown, rawArgs: unknown, sandboxTmpDir?: string): string {
  if (typeof op !== "string" || !(ALLOWED_GIT_OPS as readonly string[]).includes(op)) throw new ToolPolicyError("disallowed git_readonly op: " + String(op));
  const audit = auditGitDirSafety(rootReal);
  if (!audit.ok) throw new ToolPolicyError("unsafe .git/config rejected: " + audit.issues.join(", "));
  const subArgv = validateGitArgs(op as AllowedGitOp, rawArgs, rootReal);
  const gitBin = existsSync("/usr/lib/git-core/git") ? "/usr/lib/git-core/git" : existsSync("/usr/bin/git") ? "/usr/bin/git" : "git";
  const res = spawnSync(gitBin, [...GIT_SAFE_PREFIX, ...subArgv], { cwd: rootReal, env: buildIsolatedEnv(sandboxTmpDir), shell: false, timeout: 15_000, maxBuffer: MAX_TOOL_OUTPUT_BYTES * 2, encoding: "utf8" });
  if (res.error) throw new ToolPolicyError("git_readonly failed: " + res.error.message);
  if (res.status !== 0) throw new ToolPolicyError("git_readonly exited " + String(res.status) + ": " + (res.stderr ?? "").trim().slice(0, 200));
  const out = res.stdout ?? "";
  return Buffer.byteLength(out, "utf8") > MAX_TOOL_OUTPUT_BYTES ? out.slice(0, MAX_TOOL_OUTPUT_BYTES) : out;
}

export function snapshotWorkspaceState(workspaceRoot: string, sandboxTmpDir?: string): WorkspaceSnapshot {
  const rootReal = resolveWorkspaceRoot(workspaceRoot), hash = createHash("sha256"); let fileCount = 0;
  const walk = (dir: string): void => {
    for (const ent of sortEntries(readdirSync(dir, { withFileTypes: true }))) {
      if (ent.name.toLowerCase() === ".git") continue;
      const full = join(dir, ent.name), rel = normPosix(relative(rootReal, full)), st = lstatSync(full);
      if (st.isSymbolicLink()) hash.update("L:" + rel + "->" + readlinkSync(full) + "\0");
      else if (st.isDirectory()) { hash.update("D:" + rel + "\0"); walk(full); }
      else if (st.isFile()) { hash.update("F:" + rel + ":" + st.size + ":" + hashRegularFd(full) + "\0"); fileCount++; }
      else hash.update("O:" + rel + ":" + st.mode + "\0");
    }
  };
  walk(rootReal);
  let hasGit = false;
  try { lstatSync(join(rootReal, ".git")); hasGit = true; } catch (err) { if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err; }
  return {
    root_real: rootReal, tree_sha256: hash.digest("hex"), file_count: fileCount,
    git_status_porcelain: hasGit ? runGitReadonly(rootReal, "status", ["--porcelain"], sandboxTmpDir) : null,
    git_head_sha: hasGit ? runGitReadonly(rootReal, "rev-parse", ["HEAD"], sandboxTmpDir).trim() : null,
  };
}

function compileBoundedRegex(pattern: string): RegExp {
  if (pattern.length > 128) throw new ToolPolicyError("regex pattern exceeds 128 chars");
  if (/\\[1-9]|\(\?[=!<]/.test(pattern) || /\([^)]*[+*?][^)]*\)[+*?{]/.test(pattern)) throw new ToolPolicyError("disallowed unsafe regex construct");
  try { return new RegExp(pattern); } catch (err) { throw new ToolPolicyError("invalid regex: " + (err as Error).message); }
}

export function executeReadonlyTool(workspaceRoot: string, toolName: string, args: unknown, opts: { allowedTools?: ReadonlySet<string>; sandboxTmpDir?: string } = {}): Record<string, unknown> {
  const allow = opts.allowedTools ?? new Set<string>(READONLY_TOOL_NAMES);
  if (typeof toolName !== "string" || !(READONLY_TOOL_NAMES as readonly string[]).includes(toolName) || !allow.has(toolName)) throw new ToolPolicyError("disallowed tool: " + String(toolName));
  if (!isPlainObject(args)) throw new ToolPolicyError("tool arguments must be an object");
  const rootReal = resolveWorkspaceRoot(workspaceRoot);
  if (toolName === "list_files") {
    const maxEntries = args.maxEntries === undefined ? 200 : args.maxEntries;
    if (typeof maxEntries !== "number" || !Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_LIST_ENTRIES) throw new ToolPolicyError("invalid maxEntries");
    return { tool: "list_files", ...collectRegularFiles(rootReal, walkContainedPath(rootReal, args.relDir === undefined ? "" : args.relDir, "dir"), maxEntries) };
  }
  if (toolName === "read_file") {
    const abs = walkContainedPath(rootReal, args.relPath, "file"), startLine = args.startLine === undefined ? 1 : args.startLine;
    if (typeof startLine !== "number" || !Number.isSafeInteger(startLine) || startLine < 1) throw new ToolPolicyError("invalid startLine");
    const rawEnd = args.endLine === undefined ? startLine + MAX_LINES_PER_READ - 1 : args.endLine;
    if (typeof rawEnd !== "number" || !Number.isSafeInteger(rawEnd) || rawEnd < startLine) throw new ToolPolicyError("invalid endLine");
    const endLine = Math.min(rawEnd, startLine + MAX_LINES_PER_READ - 1), { bytes, truncated: byteTrunc } = readRegularFdCapped(abs, MAX_FILE_READ_BYTES);
    if (bytes.includes(0)) throw new ToolPolicyError("binary file rejected");
    const lines = bytes.toString("utf8").split(/\r?\n/), slice = lines.slice(startLine - 1, endLine).join("\n"), capped = slice.length > MAX_TOOL_OUTPUT_BYTES ? slice.slice(0, MAX_TOOL_OUTPUT_BYTES) : slice;
    return { tool: "read_file", relPath: args.relPath, startLine, endLine: Math.min(endLine, lines.length), total_lines: lines.length, truncated: byteTrunc || endLine < lines.length || capped.length < slice.length, content: capped };
  }
  if (toolName === "search_text") {
    const pattern = args.pattern, maxMatches = args.maxMatches === undefined ? 50 : args.maxMatches;
    if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > 256 || CTRL_RE.test(pattern)) throw new ToolPolicyError("invalid search_text pattern");
    if (typeof maxMatches !== "number" || !Number.isSafeInteger(maxMatches) || maxMatches < 1 || maxMatches > 200) throw new ToolPolicyError("invalid maxMatches");
    const matcher = args.regex === true ? compileBoundedRegex(pattern) : null, dirAbs = walkContainedPath(rootReal, args.relDir === undefined ? "" : args.relDir, "dir");
    const { files } = collectRegularFiles(rootReal, dirAbs, MAX_SEARCH_FILES), matches: Array<{ file: string; line: number; text: string }> = [];
    let scannedBytes = 0;
    for (const rel of files) {
      if (matches.length >= maxMatches || scannedBytes >= MAX_SEARCH_BYTES) break;
      const { bytes } = readRegularFdCapped(walkContainedPath(rootReal, rel, "file"), Math.min(MAX_FILE_READ_BYTES, MAX_SEARCH_BYTES - scannedBytes));
      scannedBytes += bytes.byteLength; if (bytes.includes(0)) continue;
      const lines = bytes.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length && matches.length < maxMatches; i++) { const ln = lines[i]!; if (ln.length <= 4096 && (matcher ? matcher.test(ln) : ln.includes(pattern))) matches.push({ file: rel, line: i + 1, text: ln.slice(0, 240) }); }
    }
    return { tool: "search_text", matches, truncated: matches.length >= maxMatches || scannedBytes >= MAX_SEARCH_BYTES };
  }
  return { tool: "git_readonly", op: args.op, output: runGitReadonly(rootReal, args.op, args.args, opts.sandboxTmpDir) };
}
