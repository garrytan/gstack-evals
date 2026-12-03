// Sandbox, containment, environment allowlist, and lane-scoped container runner for dtu-e2e.
// Wraps src/trial/sandbox.ts, src/trial/env.ts, and src/trial/state-root.ts.
// Standalone shared module: never imports from lanes/.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { RIG_ROOT } from "../../rig/recipe.ts";
import {
  dockerEnvArgs,
  EVAL_SUBJECT_ENV,
  fixtureEnvProblem,
  trialEnv,
} from "../../trial/env.ts";
import { dockerAvailable, type ReadOnlyMount, type StepResult } from "../../trial/sandbox.ts";
import { seedStateRoot, type Proactive } from "../../trial/state-root.ts";
import { DtuError, validateServiceEnvVar, type DtuLanguage } from "./types.ts";

export interface DtuImageSpec {
  dockerfile: string;
  target: string;
  repo: string;
}

export const DTU_IMAGES: Record<DtuLanguage, DtuImageSpec> = {
  python: { dockerfile: "docker/dtu-py.Dockerfile", target: "dtu-py", repo: "gstack-evals-dtu-py" },
  typescript: { dockerfile: "docker/dtu-ts.Dockerfile", target: "dtu-ts", repo: "gstack-evals-dtu-ts" },
};

const HARDENING = [
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges",
  "--pids-limit",
  "1024",
  "--memory",
  "2g",
  "--memory-swap",
  "2g",
  "--cpus",
  "2",
];

/**
 * Atomically opens a report file without following symlinks or blocking on FIFOs,
 * confirms it is a regular file, and reads at most maxBytes bytes.
 * Returns null if the file does not exist (ENOENT); throws E_DTU_CONTAINMENT on
 * symlinks, non-regular files (FIFO/device/directory), or oversized payloads.
 */
export function readBoundedRegularFileNoFollow(filePath: string, maxBytes = 4 * 1024 * 1024): string | null {
  let fd: number;
  const flags =
    constants.O_RDONLY |
    (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0) |
    (typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0);
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP" || code === "EISDIR") {
      throw new DtuError("E_DTU_CONTAINMENT", "symlink or directory refused when reading report: " + filePath);
    }
    throw new DtuError("E_DTU_CONTAINMENT", "cannot safely open report " + filePath + ": " + String(code ?? err));
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new DtuError("E_DTU_CONTAINMENT", "non-regular report file refused (FIFO/device/socket): " + filePath);
    }
    if (st.size > maxBytes) {
      throw new DtuError("E_DTU_CONTAINMENT", "report exceeds max size (" + maxBytes + " bytes): " + filePath);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = 65536;
    while (true) {
      const buf = Buffer.allocUnsafe(chunkSize);
      const n = readSync(fd, buf, 0, chunkSize, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        throw new DtuError("E_DTU_CONTAINMENT", "report stream exceeded max size (" + maxBytes + " bytes): " + filePath);
      }
      chunks.push(buf.subarray(0, n));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    closeSync(fd);
  }
}
const STEP_BUFFER = 64 * 1024 * 1024;
const INSTRUCTION_FILES = new Set(["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md"]);
const FORBIDDEN_CACHE_DIRS = new Set([
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "go-build",
]);
const ARCHIVE_EXT = /\.(zip|tar|tgz|tar\.gz|whl)$/i;
const HOOK_FILES = new Set(["sitecustomize.py", "usercustomize.py"]);
const HOOK_EXT = /\.pth$/i;

/**
 * Strictly copies a file or directory under srcRoot without following or preserving symlinks.
 * Rejects any symlink along the path or inside a directory and confirms realpath stays inside srcRoot.
 */
export function copyTreeStrictNoSymlinks(
  srcRoot: string,
  relPath: string,
  destPath: string,
  opts: { stripHooks?: boolean } = {},
): void {
  const realRoot = realpathSync(resolve(srcRoot));
  const segments = relPath.split("/").filter(Boolean);
  let cur = resolve(srcRoot);
  for (const seg of segments) {
    cur = join(cur, seg);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) {
      throw new DtuError("E_DTU_TRANSPLANT", "missing required path: " + relPath);
    }
    if (st.isSymbolicLink()) {
      throw new DtuError("E_DTU_CONTAINMENT", "symlink refused in protected path: " + relPath);
    }
  }
  const realTarget = realpathSync(cur);
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
    throw new DtuError("E_DTU_CONTAINMENT", "protected path resolves outside root: " + relPath);
  }

  const rootStat = lstatSync(cur);
  if (rootStat.isFile()) {
    const name = basename(cur);
    if (opts.stripHooks && (HOOK_FILES.has(name) || HOOK_EXT.test(name))) return;
    mkdirSync(dirname(destPath), { recursive: true });
    copyFileSync(cur, destPath);
    return;
  }
  if (!rootStat.isDirectory()) {
    throw new DtuError("E_DTU_CONTAINMENT", "unsupported non-regular entry in protected path: " + relPath);
  }

  mkdirSync(destPath, { recursive: true });
  const walk = (srcDir: string, dstDir: string) => {
    for (const entry of readdirSync(srcDir)) {
      if (entry === "__pycache__" || entry === ".pytest_cache" || entry === ".git") continue;
      const sp = join(srcDir, entry);
      const dp = join(dstDir, entry);
      const st = lstatSync(sp, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isSymbolicLink()) {
        throw new DtuError("E_DTU_CONTAINMENT", "symlink refused inside protected tree: " + relative(srcRoot, sp));
      }
      if (st.isDirectory()) {
        mkdirSync(dp, { recursive: true });
        walk(sp, dp);
      } else if (st.isFile()) {
        if (opts.stripHooks && (HOOK_FILES.has(entry) || HOOK_EXT.test(entry))) continue;
        copyFileSync(sp, dp);
      } else {
        throw new DtuError("E_DTU_CONTAINMENT", "special file refused inside protected tree: " + relative(srcRoot, sp));
      }
    }
  };
  walk(cur, destPath);
}

const uidGid = () => (process.getuid?.() ?? 1000) + ":" + (process.getgid?.() ?? 1000);

export function dtuImageRecipeHash(language: DtuLanguage, root: string = RIG_ROOT): string {
  const spec = DTU_IMAGES[language];
  const dfPath = join(root, spec.dockerfile);
  const hostCliPath = join(root, "docker", "host-cli.json");
  if (!existsSync(dfPath)) {
    throw new DtuError("E_DTU_DEPS", "missing lane Dockerfile: " + spec.dockerfile);
  }
  return createHash("sha256")
    .update("dtu-image v1\n")
    .update(readFileSync(dfPath))
    .update("\n")
    .update(existsSync(hostCliPath) ? readFileSync(hostCliPath) : "")
    .digest("hex");
}

export function dtuImageTag(language: DtuLanguage, root: string = RIG_ROOT): string {
  return DTU_IMAGES[language].repo + ":" + dtuImageRecipeHash(language, root).slice(0, 16);
}

/** Ensures the lane-scoped Docker image exists (building from an empty context when absent). */
export function ensureDtuImage(
  language: DtuLanguage,
  opts: { root?: string; docker?: string; allowBuild?: boolean; imageOverride?: string } = {},
): { tag: string; digest: string } {
  const docker = opts.docker ?? process.env.GSTACK_EVALS_DOCKER_BIN ?? "docker";
  const root = opts.root ?? RIG_ROOT;
  if (!dockerAvailable(docker)) {
    throw new DtuError("E_DTU_DEPS", "Docker daemon is not available for " + docker);
  }

  const inspectDigest = (img: string): string | null => {
    const r = spawnSync(docker, ["image", "inspect", "--format", "{{.Id}}", img], { encoding: "utf8", timeout: 15_000 });
    const id = (r.stdout ?? "").trim();
    return r.status === 0 && id.startsWith("sha256:") ? id : null;
  };

  if (opts.imageOverride) {
    const d = inspectDigest(opts.imageOverride);
    if (!d) throw new DtuError("E_DTU_DEPS", "requested Docker image not found: " + opts.imageOverride);
    return { tag: opts.imageOverride, digest: d };
  }

  const tag = dtuImageTag(language, root);
  const existing = inspectDigest(tag);
  if (existing) return { tag, digest: existing };

  // Also check :dev tag if pre-built in local dev environment
  const devTag = DTU_IMAGES[language].repo + ":dev";
  const devDigest = inspectDigest(devTag);
  if (devDigest && opts.allowBuild === false) {
    return { tag: devTag, digest: devDigest };
  }

  if (opts.allowBuild === false) {
    throw new DtuError("E_DTU_DEPS", "lane image " + tag + " is not built and allowBuild is false");
  }

  const spec = DTU_IMAGES[language];
  const emptyCtx = mkdtempSync(join(tmpdir(), "dtu-empty-ctx-"));
  try {
    const built = spawnSync(
      docker,
      [
        "build",
        "--provenance=false",
        "--target",
        spec.target,
        "-t",
        tag,
        "-f",
        join(root, spec.dockerfile),
        emptyCtx,
      ],
      { encoding: "utf8", timeout: 1_200_000, maxBuffer: STEP_BUFFER },
    );
    if (built.status !== 0) {
      const tail = (built.stderr || built.stdout || "").trim().split("\n").slice(-5).join(" | ");
      throw new DtuError("E_DTU_DEPS", "failed building " + spec.dockerfile + ": " + tail);
    }
    const digest = inspectDigest(tag);
    if (!digest) throw new DtuError("E_DTU_DEPS", "built " + tag + " but docker image inspect failed");
    return { tag, digest };
  } finally {
    rmSync(emptyCtx, { recursive: true, force: true });
  }
}

/**
 * Recursively strips CLAUDE.md, CLAUDE.local.md, AGENTS.md, and .claude/ at every depth
 * (outside .git), returning repo-relative paths removed. Never follows symlinks outside rootDir.
 */
export function stripInstructionFiles(rootDir: string): string[] {
  const root = resolve(rootDir);
  const removed: string[] = [];

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === ".git") continue;
      const full = join(dir, entry);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st) continue;
      const rel = relative(root, full).replaceAll("\\", "/");
      if (entry === ".claude" || INSTRUCTION_FILES.has(entry)) {
        rmSync(full, { recursive: true, force: true });
        removed.push(rel);
        continue;
      }
      if (st.isDirectory() && !st.isSymbolicLink()) {
        walk(full);
      }
    }
  };

  if (existsSync(root)) walk(root);
  return removed.sort();
}

/** Scans recursively for any remaining CLAUDE.md, CLAUDE.local.md, AGENTS.md, or .claude/ at any depth. */
export function scanInstructionFiles(rootDir: string): string[] {
  const root = resolve(rootDir);
  const hits: string[] = [];

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === ".git") continue;
      const full = join(dir, entry);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st) continue;
      const rel = relative(root, full).replaceAll("\\", "/");
      if (entry === ".claude" || INSTRUCTION_FILES.has(entry)) {
        hits.push(rel);
        continue;
      }
      if (st.isDirectory() && !st.isSymbolicLink()) {
        walk(full);
      }
    }
  };

  if (existsSync(root)) walk(root);
  return hits.sort();
}

export interface ContainmentReport {
  clean: boolean;
  violations: string[];
}

/**
 * Full unit/workspace containment scan:
 * - Zero CLAUDE.md, CLAUDE.local.md, AGENTS.md, or .claude/ at any depth.
 * - Zero forbidden build/test/package caches or uninspected archives.
 * - Valid service env vars (DTU_<SERVICE>_BASE_URL passing fixtureEnvProblem).
 * - Git containment when .git is present (GIT_OPTIONAL_LOCKS=0: clean tree, no nested .git, no extra refs past baseCommit).
 */
export function scanContainment(
  rootDir: string,
  opts: { serviceEnvVars?: readonly string[]; baseCommit?: string; checkGit?: boolean; forbidRootGit?: boolean } = {},
): ContainmentReport {
  const root = resolve(rootDir);
  const violations: string[] = [];

  if (!existsSync(root)) {
    return { clean: false, violations: ["directory does not exist: " + root] };
  }

  for (const hit of scanInstructionFiles(root)) {
    violations.push("instruction file present: " + hit);
  }

  const walk = (dir: string, depth: number) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st) continue;
      const rel = relative(root, full).replaceAll("\\", "/");
      if (entry === ".git") {
        if (depth > 0) violations.push("nested .git directory: " + rel);
        continue;
      }
      if (st.isDirectory() && !st.isSymbolicLink()) {
        if (FORBIDDEN_CACHE_DIRS.has(entry) || (entry === ".cache" && basename(dir) === "node_modules")) {
          violations.push("forbidden build/test cache: " + rel);
          continue;
        }
        walk(full, depth + 1);
      } else if (ARCHIVE_EXT.test(entry)) {
        violations.push("uninspected archive present: " + rel);
      }
    }
  };
  walk(root, 0);

  for (const name of opts.serviceEnvVars ?? []) {
    try {
      validateServiceEnvVar(name);
    } catch (err) {
      violations.push(err instanceof Error ? err.message : String(err));
    }
  }

  const gitDir = join(root, ".git");
  const hasRootGit = lstatSync(gitDir, { throwIfNoEntry: false }) !== undefined;
  if (opts.forbidRootGit && hasRootGit) {
    violations.push("exported starter retains forbidden .git metadata (history leak risk)");
  }
  if ((opts.checkGit ?? true) && hasRootGit) {
    const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
    const status = spawnSync("git", ["status", "--porcelain"], { cwd: root, env: gitEnv, encoding: "utf8" });
    if (status.status !== 0) {
      violations.push("git status failed: " + (status.stderr || "").trim());
    } else if (status.stdout.trim().length > 0) {
      violations.push("working tree is dirty (diff may leak solution): " + status.stdout.trim().split("\n")[0]);
    }
    if (opts.baseCommit) {
      const headRev = spawnSync("git", ["rev-parse", "--verify", "HEAD"], {
        cwd: root,
        env: gitEnv,
        encoding: "utf8",
      });
      if (headRev.status !== 0) {
        violations.push("git rev-parse HEAD failed: " + (headRev.stderr || "").trim());
      } else {
        const headSha = headRev.stdout.trim();
        if (!headSha) {
          violations.push("git rev-parse HEAD returned empty output");
        } else {
          const ancHead = spawnSync("git", ["merge-base", "--is-ancestor", headSha, opts.baseCommit], {
            cwd: root,
            env: gitEnv,
          });
          if (ancHead.status !== 0) {
            violations.push("git HEAD points outside base commit (" + opts.baseCommit + "): HEAD -> " + headSha);
          }
        }
      }
      const refs = spawnSync("git", ["for-each-ref", "--format=%(objectname) %(refname)"], {
        cwd: root,
        env: gitEnv,
        encoding: "utf8",
      });
      if (refs.status !== 0) {
        violations.push("git for-each-ref failed: " + (refs.stderr || "").trim());
      } else {
        for (const line of refs.stdout.trim().split("\n").filter(Boolean)) {
          const [sha, ref] = line.split(" ");
          if (!sha || !ref) continue;
          const anc = spawnSync("git", ["merge-base", "--is-ancestor", sha, opts.baseCommit], {
            cwd: root,
            env: gitEnv,
          });
          if (anc.status !== 0) {
            violations.push("git ref points outside base commit (" + opts.baseCommit + "): " + ref + " -> " + sha);
          }
        }
      }
    }
  }

  return { clean: violations.length === 0, violations };
}

/**
 * Builds an agent trial environment enforcing GSTACK_EVAL_SUBJECT=1, auto_escalate: "off"
 * in seeded .gstack-home, and fixtureEnvProblem on all DTU_*_BASE_URL variables.
 */
export function buildDtuAgentEnv(opts: {
  workDir: string;
  workPathInContainer: string;
  baseValues: Record<string, string>;
  serviceUrls: Record<string, string>;
  proactive?: Proactive;
  sourceEnv?: Record<string, string | undefined>;
}): Record<string, string> {
  const declared = Object.keys(opts.serviceUrls);
  for (const name of declared) {
    validateServiceEnvVar(name);
  }
  const stateVars = seedStateRoot(opts.workDir, opts.workPathInContainer, opts.proactive ?? "core", {
    auto_escalate: "off",
  });
  const source: Record<string, string | undefined> = { ...(opts.sourceEnv ?? process.env), ...opts.serviceUrls };
  return trialEnv(
    "agent",
    { ...opts.baseValues, ...stateVars, [EVAL_SUBJECT_ENV]: "1" },
    declared,
    source,
  );
}

/**
 * Builds an offline check/grading environment passing fixtureEnvProblem on all DTU_*_BASE_URL variables
 * and excluding every provider credential.
 */
export function buildDtuCheckEnv(opts: {
  serviceUrls?: Record<string, string>;
  extraValues?: Record<string, string>;
  sourceEnv?: Record<string, string | undefined>;
}): Record<string, string> {
  const serviceUrls = opts.serviceUrls ?? {};
  const declared = Object.keys(serviceUrls);
  for (const name of declared) {
    const problem = fixtureEnvProblem(name);
    if (problem) throw new DtuError("E_DTU_CONTAINMENT", "disallowed check variable " + name + ": " + problem);
    validateServiceEnvVar(name);
  }
  const baseValues: Record<string, string> = {
    PATH: "/opt/dtu-ts/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    HOME: "/home/agent",
    LANG: "C.UTF-8",
    ...(opts.extraValues ?? {}),
  };
  const source: Record<string, string | undefined> = { ...(opts.sourceEnv ?? process.env), ...serviceUrls };
  return trialEnv("check", baseValues, declared, source);
}

export interface DtuContainerRunOptions {
  image: string;
  workDir: string;
  outDir?: string;
  command: string[];
  env?: Record<string, string>;
  roMounts?: readonly ReadOnlyMount[];
  timeoutMs: number;
  docker?: string;
  /** Container workdir path. Defaults to /work. */
  containerWorkDir?: string;
  /** Optional stdin payload streamed once via docker run -i (e.g. per-run cryptographic nonce). */
  input?: string;
}

export type DtuContainerDriver = (opts: DtuContainerRunOptions) => StepResult;

/**
 * Executes a single isolated offline (--network none) container run with:
 * - non-root uid:gid, --cap-drop ALL, --security-opt no-new-privileges, --pids-limit 1024
 * - writable /work/.dtu-tmp set as TMPDIR (safe under Docker noexec /tmp)
 * - explicit read-only mounts for production files, hash-locked configs, or oracle scripts
 * - credential-safe env forwarding via dockerEnvArgs
 */
export function runDtuOfflineContainer(opts: DtuContainerRunOptions): StepResult {
  const docker = opts.docker ?? process.env.GSTACK_EVALS_DOCKER_BIN ?? "docker";
  const workIn = opts.containerWorkDir ?? "/work";
  const tmpInsideWork = join(opts.workDir, ".dtu-tmp");
  mkdirSync(tmpInsideWork, { recursive: true });
  if (opts.outDir) mkdirSync(opts.outDir, { recursive: true });

  const name = "gse-dtu-" + randomBytes(6).toString("hex");
  const env: Record<string, string> = {
    HOME: "/home/agent",
    LANG: "C.UTF-8",
    TMPDIR: workIn + "/.dtu-tmp",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONNOUSERSITE: "1",
    ...(opts.env ?? {}),
  };
  const { args: envArgs, clientEnv } = dockerEnvArgs(env);
  const mounts: string[] = ["-v", resolve(opts.workDir) + ":" + workIn];
  if (opts.outDir) mounts.push("-v", resolve(opts.outDir) + ":/out");
  for (const m of opts.roMounts ?? []) {
    mounts.push("-v", resolve(m.host) + ":" + m.path + ":ro");
  }

  const client = Object.fromEntries(
    ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "XDG_RUNTIME_DIR"].flatMap((k) =>
      process.env[k] ? [[k, process.env[k]!]] : [],
    ),
  );
  const dockerArgs = [
    "run",
    ...(opts.input !== undefined ? ["-i"] : []),
    "--rm",
    "--name",
    name,
    "--network",
    "none",
    "--user",
    uidGid(),
    ...HARDENING,
    "--tmpfs",
    "/home/agent:rw,mode=1777",
    ...mounts,
    "-w",
    workIn,
    ...envArgs,
    "--entrypoint",
    opts.command[0]!,
    opts.image,
    ...opts.command.slice(1),
  ];

  const r = spawnSync(docker, dockerArgs, {
    env: { ...client, ...clientEnv },
    timeout: opts.timeoutMs,
    encoding: "utf8",
    maxBuffer: STEP_BUFFER,
    ...(opts.input !== undefined ? { input: opts.input } : {}),
  });
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  if (timedOut) spawnSync(docker, ["rm", "-f", name], { stdio: "ignore" });
  return {
    exitCode: timedOut ? null : r.status,
    timedOut,
    stdout: String(r.stdout ?? ""),
    stderr: String(r.stderr ?? ""),
    error: r.error?.message ?? (r.signal ? "ended by " + r.signal : undefined),
  };
}
