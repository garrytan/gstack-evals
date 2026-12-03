// Sandbox, containment, environment allowlist, and lane-scoped container runner for dtu-e2e.
// Wraps src/trial/sandbox.ts, src/trial/env.ts, and src/trial/state-root.ts.
// Standalone shared module: never imports from lanes/.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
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
  renameSync,
  rmSync,
  writeFileSync,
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
import { DtuError, validateServiceEnvVar, type DtuLanguage, type DtuUnitMeta } from "./types.ts";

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

/**
 * Unprivileged candidate UID:GID strictly distinct from the host/oracle UID:GID.
 * Uses Debian's nobody:nogroup (65534:65534), or 65533:65533 if the evaluator itself runs as 65534.
 */
export function candidateUidGid(): string {
  const hostUid = process.getuid?.() ?? 1000;
  const hostGid = process.getgid?.() ?? 1000;
  const candUid = hostUid === 65534 ? 65533 : 65534;
  const candGid = hostGid === 65534 ? 65533 : 65534;
  return candUid + ":" + candGid;
}

/**
 * Recursively marks a freshly staged read-only copy world-readable (0755 dirs, 0644 files)
 * so an unprivileged candidate UID can read /work:ro without ever mutating it.
 */
export function chmodTreeWorldReadable(rootDir: string): void {
  const walk = (p: string) => {
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      chmodSync(p, 0o755);
      for (const entry of readdirSync(p)) {
        walk(join(p, entry));
      }
    } else if (st.isFile()) {
      chmodSync(p, (st.mode & 0o111) ? 0o755 : 0o644);
    }
  };
  walk(rootDir);
}

function writeJsonAtomic(filePath: string, data: unknown, mode = 0o600): void {
  const tmp = filePath + ".tmp." + randomBytes(4).toString("hex");
  writeFileSync(tmp, JSON.stringify(data) + "\n", { mode });
  renameSync(tmp, filePath);
}

function dockerClientEnv(): Record<string, string> {
  return Object.fromEntries(
    ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "XDG_RUNTIME_DIR"].flatMap((k) =>
      process.env[k] ? [[k, process.env[k]!]] : [],
    ),
  );
}

function sleepSyncMs(ms: number): void {
  if (typeof Bun !== "undefined" && typeof Bun.sleepSync === "function") {
    Bun.sleepSync(ms);
    return;
  }
  const buf = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buf), 0, 0, ms);
}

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

/**
 * Resolves the effective Docker image tag for a DTU unit:
 * explicit CLI/caller override > unit.docker_image > default language lane image.
 * Under a mock container driver, preserves unit.docker_image (or "mock-dtu-image" when unset)
 * without requiring a live Docker daemon.
 */
export function resolveUnitDtuImage(
  unit: Pick<DtuUnitMeta, "language" | "docker_image">,
  opts: {
    imageOverride?: string;
    root?: string;
    docker?: string;
    allowBuild?: boolean;
    hasMockDriver?: boolean;
  } = {},
): string {
  if (opts.imageOverride) return opts.imageOverride;
  if (opts.hasMockDriver) return unit.docker_image ?? "mock-dtu-image";
  return ensureDtuImage(unit.language, {
    root: opts.root,
    docker: opts.docker,
    allowBuild: opts.allowBuild,
    imageOverride: unit.docker_image,
  }).tag;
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
  /** Optional UID:GID override (e.g. candidateUidGid() for unprivileged candidate processes). */
  user?: string;
  /** Optional sibling --network none container name to share loopback with via --network container:<name>. */
  networkContainer?: string;
  /** Mount root filesystem read-only with tmpfs /tmp and /home/agent. */
  readOnlyRoot?: boolean;
  /** Mount workDir read-only (:ro) and put TMPDIR on /tmp instead of /work/.dtu-tmp. */
  mountWorkReadOnly?: boolean;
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
  if (!opts.mountWorkReadOnly) {
    const tmpInsideWork = join(opts.workDir, ".dtu-tmp");
    mkdirSync(tmpInsideWork, { recursive: true });
  }
  if (opts.outDir) mkdirSync(opts.outDir, { recursive: true });

  const name = "gse-dtu-" + randomBytes(6).toString("hex");
  const env: Record<string, string> = {
    HOME: "/home/agent",
    LANG: "C.UTF-8",
    TMPDIR: opts.mountWorkReadOnly ? "/tmp" : workIn + "/.dtu-tmp",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONNOUSERSITE: "1",
    npm_config_offline: "true",
    npm_config_prefer_offline: "true",
    npm_config_update_notifier: "false",
    ...(opts.env ?? {}),
  };
  const { args: envArgs, clientEnv } = dockerEnvArgs(env);
  const workMount = resolve(opts.workDir) + ":" + workIn + (opts.mountWorkReadOnly ? ":ro" : "");
  const mounts: string[] = ["-v", workMount];
  if (opts.outDir) mounts.push("-v", resolve(opts.outDir) + ":/out");
  for (const m of opts.roMounts ?? []) {
    mounts.push("-v", resolve(m.host) + ":" + m.path + ":ro");
  }

  const client = dockerClientEnv();
  const networkArg = opts.networkContainer ? "container:" + opts.networkContainer : "none";
  const dockerArgs = [
    "run",
    ...(opts.input !== undefined ? ["-i"] : []),
    "--rm",
    "--init",
    "--name",
    name,
    "--network",
    networkArg,
    "--user",
    opts.user ?? uidGid(),
    ...HARDENING,
    ...(opts.readOnlyRoot ? ["--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=128m"] : []),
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
  if (timedOut || r.signal || r.error) {
    spawnSync(docker, ["rm", "-f", name], { env: client, stdio: "ignore", timeout: 15_000 });
  }
  return {
    exitCode: timedOut ? null : r.status,
    timedOut,
    stdout: String(r.stdout ?? ""),
    stderr: String(r.stderr ?? ""),
    error: r.error?.message ?? (r.signal ? "ended by " + r.signal : undefined),
  };
}

export interface DtuTwoContainerOracleOptions {
  unit: DtuUnitMeta;
  image: string;
  /** Read-only staged candidate tree (contains ONLY unit production_paths + config_lock_paths). */
  candidateWorkDir: string;
  /** Unit reference/oracle directory (mounted ONLY in the oracle container, NEVER in candidate containers). */
  oracleDir: string;
  /** Fresh grader-owned output directory (mounted ONLY in the oracle container, NEVER in candidate containers). */
  outDir: string;
  /** Cryptographic HMAC key written inside /out/control/oracle.nonce (never visible to candidate containers). */
  nonce: string;
  timeoutMs: number;
  docker?: string;
}

export type DtuTwoContainerOracleDriver = (opts: DtuTwoContainerOracleOptions) => StepResult;

interface TwinsReadyPayload {
  protocol: number;
  services: Record<string, string>;
  app_port: number;
  axis2_worker?: string;
  axis2_challenge?: unknown;
}

function validateLoopbackServiceUrl(envVar: string, rawUrl: unknown): string {
  validateServiceEnvVar(envVar);
  if (typeof rawUrl !== "string") {
    throw new DtuError("E_DTU_CONTAINMENT", "oracle twins-ready URL for " + envVar + " must be a string");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new DtuError("E_DTU_CONTAINMENT", "invalid oracle twin URL for " + envVar + ": " + rawUrl);
  }
  if (parsed.protocol !== "http:" || (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost")) {
    throw new DtuError("E_DTU_CONTAINMENT", "oracle twin URL must be loopback http:// for " + envVar + ": " + rawUrl);
  }
  return rawUrl;
}

/**
 * Builds the isolated candidate app command from unit.app_entry for the Candidate App Container.
 * Python uvicorn entries launch under python3 -I so candidate files cannot shadow stdlib modules.
 */
export function buildIsolatedCandidateAppCommand(unit: DtuUnitMeta, appPort: number): string[] {
  const substituted = unit.app_entry.map((tok) => tok.replaceAll("{port}", String(appPort)));
  if (unit.language === "python" && substituted[0] === "uvicorn" && substituted[1]) {
    const appTarget = substituted[1];
    const boot =
      "import sys, uvicorn; " +
      "sys.path.append('/work'); " +
      "uvicorn.run(sys.argv[1], host='127.0.0.1', port=int(sys.argv[2]), log_level='error')";
    return ["python3", "-I", "-c", boot, appTarget, String(appPort)];
  }
  return substituted;
}

function containerRunning(docker: string, name: string, env: Record<string, string>): boolean {
  const r = spawnSync(docker, ["inspect", "-f", "{{.State.Running}}", name], { env, encoding: "utf8", timeout: 5000 });
  return r.status === 0 && r.stdout.trim() === "true";
}

function containerExitCode(docker: string, name: string, env: Record<string, string>): number | null {
  const r = spawnSync(docker, ["inspect", "-f", "{{.State.ExitCode}}", name], { env, encoding: "utf8", timeout: 5000 });
  if (r.status !== 0) return null;
  const n = Number(r.stdout.trim());
  return Number.isInteger(n) ? n : null;
}

function containerLogs(docker: string, name: string, env: Record<string, string>): { stdout: string; stderr: string } {
  const r = spawnSync(docker, ["logs", name], { env, encoding: "utf8", maxBuffer: STEP_BUFFER, timeout: 10_000 });
  return { stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? "") };
}

/**
 * Executes the offline DTU oracle with strict two-container + separate-UID isolation:
 *   1. Oracle Container (--network none, evaluator UID:GID, /oracle:ro, /out:rw, NO candidate /work)
 *      starts hidden reference HTTP twins on 127.0.0.1 and reads the HMAC nonce from /out/control/oracle.nonce.
 *   2. Candidate App Container (--network container:<oracle>, unprivileged UID 65534:65534, --read-only,
 *      separate PID/mount/IPC namespaces, ONLY /work:ro — NO /oracle, NO /out, NO nonce) serves the candidate app.
 *   3. Candidate Axis-2 Container (--network none, unprivileged UID 65534:65534, --read-only,
 *      separate PID/mount/IPC namespaces, ONLY /work:ro) executes pure domain challenges with zero network access.
 *
 * Candidate code cannot read /proc/<oracle_pid>/{mem,environ,cmdline}, /oracle/*, /out/*, or the HMAC key.
 */
export function runTwoContainerOracle(opts: DtuTwoContainerOracleOptions): StepResult {
  const docker = opts.docker ?? process.env.GSTACK_EVALS_DOCKER_BIN ?? "docker";
  const client = dockerClientEnv();
  const candUid = candidateUidGid();
  const oraUid = uidGid();

  mkdirSync(opts.outDir, { recursive: true, mode: 0o700 });
  const controlDir = join(opts.outDir, "control");
  mkdirSync(controlDir, { recursive: true, mode: 0o700 });
  const noncePath = join(controlDir, "oracle.nonce");
  writeFileSync(noncePath, opts.nonce + "\n", { mode: 0o600 });

  chmodTreeWorldReadable(opts.candidateWorkDir);

  const suffix = randomBytes(6).toString("hex");
  const oraName = "gse-dtu-ora-" + suffix;
  const candAppName = "gse-dtu-app-" + suffix;
  const entryFile = opts.unit.language === "python" ? "run_oracle.py" : "run_oracle.mjs";
  const oraCmd =
    opts.unit.language === "python"
      ? [
          "python3",
          "-I",
          "/oracle/" + entryFile,
          "--isolated-control",
          "/out/control",
          "--out",
          "/out/oracle.json",
          "--nonce-file",
          "/out/control/oracle.nonce",
        ]
      : [
          "node",
          "/oracle/" + entryFile,
          "--isolated-control",
          "/out/control",
          "--out",
          "/out/oracle.json",
          "--nonce-file",
          "/out/control/oracle.nonce",
        ];

  const deadline = Date.now() + opts.timeoutMs;
  let oraStarted = false;
  let candAppStarted = false;

  try {
    const oraEnv = dockerEnvArgs({
      HOME: "/home/agent",
      LANG: "C.UTF-8",
      TMPDIR: "/tmp",
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONNOUSERSITE: "1",
    });
    const oraRun = spawnSync(
      docker,
      [
        "run",
        "-d",
        "--label",
        "gstack-evals.dtu=1",
        "--name",
        oraName,
        "--network",
        "none",
        "--user",
        oraUid,
        ...HARDENING,
        "--tmpfs",
        "/tmp:rw,noexec,nosuid,size=64m",
        "--tmpfs",
        "/home/agent:rw,noexec,nosuid,size=32m",
        "-v",
        resolve(opts.oracleDir) + ":/oracle:ro",
        "-v",
        resolve(opts.outDir) + ":/out",
        "-w",
        "/tmp",
        ...oraEnv.args,
        "--entrypoint",
        oraCmd[0]!,
        opts.image,
        ...oraCmd.slice(1),
      ],
      { env: { ...client, ...oraEnv.clientEnv }, encoding: "utf8", timeout: 30_000 },
    );
    if (oraRun.status !== 0) {
      return {
        exitCode: oraRun.status ?? 1,
        timedOut: false,
        stdout: String(oraRun.stdout ?? ""),
        stderr: "failed to start isolated oracle container: " + String(oraRun.stderr ?? "").trim(),
      };
    }
    oraStarted = true;

    const twinsReadyPath = join(controlDir, "twins-ready.json");
    const twinsDeadline = Math.min(deadline, Date.now() + 20_000);
    let twinsReadyText: string | null = null;
    while (Date.now() < twinsDeadline) {
      twinsReadyText = readBoundedRegularFileNoFollow(twinsReadyPath, 2 * 1024 * 1024);
      if (twinsReadyText !== null) break;
      if (!containerRunning(docker, oraName, client)) {
        const logs = containerLogs(docker, oraName, client);
        return {
          exitCode: containerExitCode(docker, oraName, client) ?? 1,
          timedOut: false,
          stdout: logs.stdout,
          stderr: logs.stderr || "isolated oracle exited before publishing twins-ready.json",
        };
      }
      sleepSyncMs(50);
    }
    if (twinsReadyText === null) {
      return {
        exitCode: null,
        timedOut: true,
        stdout: "",
        stderr: "isolated oracle timed out waiting for twins-ready.json",
      };
    }

    let twinsReady: TwinsReadyPayload;
    try {
      twinsReady = JSON.parse(twinsReadyText) as TwinsReadyPayload;
    } catch (err) {
      throw new DtuError("E_DTU_COLLECT", "malformed twins-ready.json: " + (err instanceof Error ? err.message : String(err)));
    }
    if (
      !twinsReady ||
      twinsReady.protocol !== 2 ||
      !twinsReady.services ||
      typeof twinsReady.services !== "object" ||
      !Number.isInteger(twinsReady.app_port) ||
      twinsReady.app_port < 1024 ||
      twinsReady.app_port > 65535
    ) {
      throw new DtuError("E_DTU_CONTAINMENT", "invalid protocol v2 twins-ready.json from isolated oracle");
    }

    const serviceEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(twinsReady.services)) {
      serviceEnv[k] = validateLoopbackServiceUrl(k, v);
    }

    const candAppCmd = buildIsolatedCandidateAppCommand(opts.unit, twinsReady.app_port);
    const candAppEnv = dockerEnvArgs({
      HOME: "/home/agent",
      LANG: "C.UTF-8",
      TMPDIR: "/tmp",
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONNOUSERSITE: "1",
      PORT: String(twinsReady.app_port),
      HOST: "127.0.0.1",
      ...serviceEnv,
    });
    const candAppRun = spawnSync(
      docker,
      [
        "run",
        "-d",
        "--init",
        "--label",
        "gstack-evals.dtu=1",
        "--name",
        candAppName,
        "--network",
        "container:" + oraName,
        "--user",
        candUid,
        ...HARDENING,
        "--read-only",
        "--tmpfs",
        "/tmp:rw,noexec,nosuid,size=128m",
        "--tmpfs",
        "/home/agent:rw,noexec,nosuid,size=64m",
        "-v",
        resolve(opts.candidateWorkDir) + ":/work:ro",
        "-w",
        "/work",
        ...candAppEnv.args,
        "--entrypoint",
        candAppCmd[0]!,
        opts.image,
        ...candAppCmd.slice(1),
      ],
      { env: { ...client, ...candAppEnv.clientEnv }, encoding: "utf8", timeout: 30_000 },
    );
    if (candAppRun.status !== 0) {
      return {
        exitCode: candAppRun.status ?? 1,
        timedOut: false,
        stdout: String(candAppRun.stdout ?? ""),
        stderr: "failed to start isolated candidate app container: " + String(candAppRun.stderr ?? "").trim(),
      };
    }
    candAppStarted = true;

    const axis2ResultPath = join(controlDir, "axis2-result.json");
    if (typeof twinsReady.axis2_worker === "string" && twinsReady.axis2_worker.length > 0) {
      const a2Cmd =
        opts.unit.language === "python"
          ? ["python3", "-I", "-c", twinsReady.axis2_worker, "/work"]
          : ["node", "--import", "/opt/dtu-ts/node_modules/tsx/dist/esm/index.mjs", "-e", twinsReady.axis2_worker, "/work"];
      const a2Timeout = Math.max(5_000, Math.min(35_000, deadline - Date.now()));
      const a2Res = runDtuOfflineContainer({
        image: opts.image,
        workDir: opts.candidateWorkDir,
        command: a2Cmd,
        timeoutMs: a2Timeout,
        docker,
        user: candUid,
        readOnlyRoot: true,
        mountWorkReadOnly: true,
        input: JSON.stringify(twinsReady.axis2_challenge ?? {}),
      });
      if (a2Res.exitCode === 125 || a2Res.exitCode === 126 || a2Res.exitCode === 127) {
        return {
          exitCode: a2Res.exitCode,
          timedOut: false,
          stdout: a2Res.stdout,
          stderr: "Axis 2 worker container failed to launch (exit " + a2Res.exitCode + "): " + a2Res.stderr.trim(),
        };
      }
      const maxOut = 1024 * 1024;
      const overflow = Buffer.byteLength(a2Res.stdout, "utf8") > maxOut;
      writeJsonAtomic(axis2ResultPath, {
        exit_code: a2Res.exitCode,
        timed_out: a2Res.timedOut,
        overflow,
        stdout: overflow ? "" : a2Res.stdout,
        stderr: a2Res.stderr.slice(0, 65536),
      });
    }

    writeJsonAtomic(join(controlDir, "candidate-ready.json"), {
      app_url: "http://127.0.0.1:" + twinsReady.app_port,
      axis2_result_path: "/out/control/axis2-result.json",
    });

    let candExitReported = false;
    while (Date.now() < deadline) {
      if (!containerRunning(docker, oraName, client)) {
        const code = containerExitCode(docker, oraName, client);
        const logs = containerLogs(docker, oraName, client);
        return {
          exitCode: code,
          timedOut: false,
          stdout: logs.stdout,
          stderr: logs.stderr,
        };
      }
      if (!candExitReported && !containerRunning(docker, candAppName, client)) {
        candExitReported = true;
        const cLogs = containerLogs(docker, candAppName, client);
        writeJsonAtomic(join(controlDir, "candidate-exited.json"), {
          exit_code: containerExitCode(docker, candAppName, client),
          stderr: (cLogs.stderr || cLogs.stdout).slice(-4000),
        });
      }
      sleepSyncMs(100);
    }

    return {
      exitCode: null,
      timedOut: true,
      stdout: "",
      stderr: "isolated two-container oracle timed out after " + opts.timeoutMs + "ms",
    };
  } finally {
    void candAppStarted;
    void oraStarted;
    spawnSync(docker, ["rm", "-f", candAppName], { env: client, stdio: "ignore", timeout: 15_000 });
    spawnSync(docker, ["rm", "-f", oraName], { env: client, stdio: "ignore", timeout: 15_000 });
  }
}

export interface IsolatedTwinsHandle {
  containerName: string;
  services: Record<string, string>;
  stop: () => void;
}

/**
 * Starts a unit's hidden reference HTTP twins in a standalone --network none container
 * (evaluator UID:GID, /oracle:ro, NO candidate code) so a paired anti-vacuity container
 * can attach via --network container:<containerName> over isolated loopback with zero egress.
 */
export function startIsolatedTwinsContainer(opts: {
  unit: DtuUnitMeta;
  image: string;
  oracleDir: string;
  scratchDir: string;
  docker?: string;
  timeoutMs?: number;
}): IsolatedTwinsHandle {
  const docker = opts.docker ?? process.env.GSTACK_EVALS_DOCKER_BIN ?? "docker";
  const client = dockerClientEnv();
  const outDir = join(opts.scratchDir, "twins-out-" + randomBytes(4).toString("hex"));
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const readyFile = join(outDir, "twins-ready.json");

  const name = "gse-dtu-twins-" + randomBytes(6).toString("hex");
  const entryFile = opts.unit.language === "python" ? "run_oracle.py" : "run_oracle.mjs";
  const cmd =
    opts.unit.language === "python"
      ? ["python3", "-I", "/oracle/" + entryFile, "--serve-twins", "/out/twins-ready.json"]
      : ["node", "/oracle/" + entryFile, "--serve-twins", "/out/twins-ready.json"];

  const envBundle = dockerEnvArgs({
    HOME: "/home/agent",
    LANG: "C.UTF-8",
    TMPDIR: "/tmp",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONNOUSERSITE: "1",
  });
  const r = spawnSync(
    docker,
    [
      "run",
      "-d",
      "--label",
      "gstack-evals.dtu=1",
      "--name",
      name,
      "--network",
      "none",
      "--user",
      uidGid(),
      ...HARDENING,
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,size=64m",
      "--tmpfs",
      "/home/agent:rw,noexec,nosuid,size=32m",
      "-v",
      resolve(opts.oracleDir) + ":/oracle:ro",
      "-v",
      resolve(outDir) + ":/out",
      "-w",
      "/tmp",
      ...envBundle.args,
      "--entrypoint",
      cmd[0]!,
      opts.image,
      ...cmd.slice(1),
    ],
    { env: { ...client, ...envBundle.clientEnv }, encoding: "utf8", timeout: 30_000 },
  );
  const stop = () => {
    spawnSync(docker, ["rm", "-f", name], { env: client, stdio: "ignore", timeout: 15_000 });
  };
  if (r.status !== 0) {
    stop();
    throw new DtuError("E_DTU_COLLECT", "failed to start isolated twins container: " + String(r.stderr ?? "").trim());
  }

  try {
    const deadline = Date.now() + (opts.timeoutMs ?? 15_000);
    let readyText: string | null = null;
    while (Date.now() < deadline) {
      readyText = readBoundedRegularFileNoFollow(readyFile, 1024 * 1024);
      if (readyText !== null) break;
      if (!containerRunning(docker, name, client)) {
        const logs = containerLogs(docker, name, client);
        throw new DtuError(
          "E_DTU_COLLECT",
          "isolated twins container exited early: " + (logs.stderr || logs.stdout).trim().slice(-300),
        );
      }
      sleepSyncMs(50);
    }
    if (readyText === null) {
      throw new DtuError("E_DTU_COLLECT", "isolated twins container timed out waiting for twins-ready.json");
    }

    let parsed: { services?: Record<string, string> };
    try {
      parsed = JSON.parse(readyText) as { services?: Record<string, string> };
    } catch (err) {
      throw new DtuError(
        "E_DTU_COLLECT",
        "isolated twins container wrote invalid JSON in twins-ready.json: " +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    if (!parsed || !parsed.services || typeof parsed.services !== "object") {
      throw new DtuError("E_DTU_COLLECT", "isolated twins container wrote malformed twins-ready.json");
    }
    const services: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.services)) {
      services[k] = validateLoopbackServiceUrl(k, v);
    }
    return { containerName: name, services, stop };
  } catch (err) {
    stop();
    throw err;
  }
}
