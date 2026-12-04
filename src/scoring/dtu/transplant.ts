// Isolated single-variant anonymous Gold-Swap Transplant scorer (Axis 3, E_resilience).
// Stages ONLY one variant at a time into a fresh --network none container, runs grader-owned
// serial JUnit runners (pytest / vitest 2.x), strictly separates spec_divergence from true
// refactor brittleness, and scores 2-of-2 fault kills by surviving tests S (padding-immune).
// Standalone shared module: never imports from lanes/.
import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { ReadOnlyMount, StepResult } from "../../trial/sandbox.ts";
import {
  copyTreeStrictNoSymlinks,
  readBoundedRegularFileNoFollow,
  resolveUnitDtuImage,
  runDtuOfflineContainer,
  type DtuContainerDriver,
} from "./sandbox-runner.ts";
import {
  DtuError,
  isUnderRoots,
  normalizeRelativePath,
  parseDtuManifest,
  type Axis3Result,
  type DtuManifest,
  type DtuUnitMeta,
  type FaultKillResult,
} from "./types.ts";

export type JunitTestStatus = "pass" | "assertion_failure" | "error" | "skip";

export interface JunitTestCase {
  id: string;
  status: JunitTestStatus;
  message?: string;
}

export interface ParsedJunitReport {
  cases: JunitTestCase[];
  suiteErrors: number;
}

export const GRADER_PYTEST_PLUGIN_DIR = "/opt/dtu-grader";
export const GRADER_PYTEST_PLUGIN_NAME = "dtu_pytest_timeout";
export const DEFAULT_PYTHON_ITEM_TIMEOUT_S = 20;

const FORBIDDEN_HOOK_FILES = new Set(["sitecustomize.py", "usercustomize.py", GRADER_PYTEST_PLUGIN_NAME + ".py"]);
const FORBIDDEN_HOOK_EXT = /\.pth$/i;
const PER_TEST_TIMEOUT_RE = /\b(?:DTU_PER_TEST_TIMEOUT|DtuPerTestTimeout)\b/;
const RUNTIME_EXC_NAMES =
  "(?:ImportError|ModuleNotFoundError|SyntaxError|IndentationError|NameError|TypeError|AttributeError|KeyError|ValueError|ZeroDivisionError|RuntimeError|ConnectionError|ConnectionRefusedError|OSError|PermissionError|TimeoutError|SystemError|ReferenceError|RangeError|JSONDecodeError)";
const E2E_RUNTIME_LINE_RE = new RegExp(
  "(?:^(?:E\\s+)?(?:[A-Za-z0-9_.]+\\.)?" +
    RUNTIME_EXC_NAMES +
    "\\s*:|\\b(?:Traceback \\(most recent call last\\)|ERR_MODULE_NOT_FOUND|ECONNREFUSED|ENOENT|Connection refused)\\b)",
  "m",
);
const ASSERTION_TYPE_RE = /\b(?:AssertionError|AssertionFailedError|Assertion failed|Failed)\b/i;
const ASSERTION_MSG_RE =
  /(?:^Failed:|\bAssertionError\b|\bAssertion failed\b|\bDID NOT RAISE\b|(?:^|\b)assert\s|\bexpected\b[\s\S]*\bto\s+(?:be|equal|deeply equal|strictly equal|contain|include|match|throw|have|resolve|reject|not\b)|\bexpect\()/i;
const ASSERTION_DETAIL_RE =
  /(?:^E\s+(?:AssertionError\b|assert\s|Failed:|DID NOT RAISE)|\bAssertionError\b|\bAssertion failed\b|\bDID NOT RAISE\b|\bexpected\b[^\n]*\bto\s+(?:be|equal|deeply equal|strictly equal|contain|include|match|throw|have|resolve|reject|not\b))/im;

function unescapeXml(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * Requires positive assertion evidence from supported reporters (pytest, unittest, Vitest/Chai/Jest);
 * non-assertion crashes such as TypeError, ImportError, or unknown failures classify as "error".
 */
function isPositiveAssertionFailure(typeAttr: string, message: string, detailText: string): boolean {
  const t = typeAttr.trim();
  const m = message.trim();
  if (PER_TEST_TIMEOUT_RE.test(t) || PER_TEST_TIMEOUT_RE.test(m) || PER_TEST_TIMEOUT_RE.test(detailText)) {
    return false;
  }
  if (ASSERTION_TYPE_RE.test(t) || ASSERTION_MSG_RE.test(m) || ASSERTION_DETAIL_RE.test(detailText)) {
    return true;
  }
  return false;
}

const E2E_POSITIVE_ASSERT_RE =
  /(?:\bAssertionError\b|\bAssertionFailedError\b|\bAssertion failed\b|\bDID NOT RAISE\b|^\s*(?:E\s+)?assert\s|\bexpect\s*\([^\n]*\)\.(?:to|not\b)|\bE2E_ASSERT_FAIL\b|^(?:FAILED|FAIL)\s+\S)/m;

/**
 * Classifies opaque e2e_cmd non-zero exits: requires positive assertion evidence to count as
 * "assertion_failure"; runtime tracebacks, transport/setup crashes, or unknown exits map to "error".
 */
function isE2eCmdPositiveAssertion(stderr: string, stdout: string): boolean {
  const combined = stderr + "\n" + stdout;
  if (ASSERTION_MSG_RE.test(combined) || ASSERTION_DETAIL_RE.test(combined)) {
    return true;
  }
  if (E2E_RUNTIME_LINE_RE.test(combined)) {
    return false;
  }
  return E2E_POSITIVE_ASSERT_RE.test(combined);
}

function xmlAttr(attrs: string, name: string): string {
  const m = new RegExp("\\b" + name + '="([^"]*)"').exec(attrs);
  return m ? unescapeXml(m[1]!) : "";
}

/**
 * Parses pytest and Vitest JUnit XML reports, strictly separating behavioral assertion failures
 * (<failure>) from setup/collection errors (<error>) and skips (<skipped>).
 */
export function parseJunitReport(xml: string): ParsedJunitReport {
  if (!xml || !xml.trim()) return { cases: [], suiteErrors: 0 };
  let suiteErrors = 0;
  for (const m of xml.matchAll(/<testsuite\b([^>]*)>/g)) {
    const errCount = Number(xmlAttr(m[1]!, "errors") || "0");
    if (Number.isFinite(errCount) && errCount > 0) suiteErrors += errCount;
  }

  const cases: JunitTestCase[] = [];
  const counts = new Map<string, number>();
  const tcRegex = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const m of xml.matchAll(tcRegex)) {
    const attrs = m[1]!;
    const body = m[2] ?? "";
    const cls = xmlAttr(attrs, "classname");
    const name = xmlAttr(attrs, "name");
    const baseId = cls ? cls + "::" + name : name;
    const seen = counts.get(baseId) ?? 0;
    counts.set(baseId, seen + 1);
    const id = seen === 0 ? baseId : baseId + "#" + (seen + 1);

    if (/<skipped\b/.test(body)) {
      cases.push({ id, status: "skip" });
    } else if (/<error\b/.test(body)) {
      const msg = /<error\b([^>]*)>/.exec(body);
      cases.push({ id, status: "error", message: msg ? xmlAttr(msg[1]!, "message") : undefined });
    } else if (/<failure\b/.test(body)) {
      const failMatch = /<failure\b([^>]*?)(?:\/>|>([\s\S]*?)<\/failure>)/.exec(body);
      const attrsStr = failMatch ? failMatch[1]! : "";
      const innerText = failMatch && failMatch[2] ? unescapeXml(failMatch[2]) : "";
      const typeAttr = xmlAttr(attrsStr, "type");
      const message = xmlAttr(attrsStr, "message");
      const status: JunitTestStatus = isPositiveAssertionFailure(typeAttr, message, innerText)
        ? "assertion_failure"
        : "error";
      cases.push({ id, status, message: message || undefined });
    } else {
      cases.push({ id, status: "pass" });
    }
  }
  return { cases, suiteErrors };
}

export function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/** Computes sha256 hashes for all hash-locked config files in a directory. */
export function hashLockedConfigs(dir: string, configLockPaths: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of configLockPaths) {
    const p = join(dir, normalizeRelativePath(rel, "config_lock_paths"));
    if (!existsSync(p)) {
      throw new DtuError("E_DTU_TRANSPLANT", "missing hash-locked config file: " + rel + " in " + dir);
    }
    out[rel] = sha256File(p);
  }
  return out;
}

export const DTU_OVERLAY_DELETES_FILE = ".dtu-overlay-deletes.json";

export interface MaterializedVariant {
  /** Directory holding the full materialized production_paths + config_lock_paths tree. */
  dir: string;
  /** Removes any ephemeral materialized directory (no-op when materialized === false). */
  cleanup: () => void;
  /** True when an ephemeral overlay directory was materialized; false when variantDir was used directly. */
  materialized: boolean;
  /** Normalized relative paths explicitly deleted by overlay delete manifests and not recreated by later layers. */
  deletedPaths?: readonly string[];
}

function touchesAnyRoot(relPath: string, roots: readonly string[]): boolean {
  return roots.some((r) => relPath === r || relPath.startsWith(r + "/") || r.startsWith(relPath + "/"));
}

function verifyExpectedConfigHashes(dir: string, expectedConfigHashes: Record<string, string>): void {
  const realBase = realpathSync(resolve(dir));
  for (const [rel, expectedSha] of Object.entries(expectedConfigHashes)) {
    let cleanRel: string;
    try {
      cleanRel = normalizeRelativePath(rel, "config_lock_paths");
    } catch (err) {
      throw new DtuError("E_DTU_TRANSPLANT", err instanceof Error ? err.message : String(err));
    }
    const segments = cleanRel.split("/");
    let cur = resolve(dir);
    for (const seg of segments) {
      cur = join(cur, seg);
      const st = lstatSync(cur, { throwIfNoEntry: false });
      if (!st) {
        throw new DtuError("E_DTU_TRANSPLANT", "variant missing hash-locked config: " + rel);
      }
      if (st.isSymbolicLink()) {
        throw new DtuError("E_DTU_TRANSPLANT", "symlink refused in hash-locked config: " + rel);
      }
    }
    const st = lstatSync(cur);
    if (!st.isFile()) {
      throw new DtuError("E_DTU_TRANSPLANT", "hash-locked config is not a regular file: " + rel);
    }
    const realTarget = realpathSync(cur);
    if (realTarget !== realBase && !realTarget.startsWith(realBase + sep)) {
      throw new DtuError("E_DTU_TRANSPLANT", "hash-locked config resolves outside root: " + rel);
    }
    const actualSha = sha256File(cur);
    if (actualSha !== expectedSha) {
      throw new DtuError(
        "E_DTU_TRANSPLANT",
        "hash-locked config mismatch on " + rel + " (expected " + expectedSha.slice(0, 12) + ", got " + actualSha.slice(0, 12) + ")",
      );
    }
  }
}

/**
 * Returns true when two paths refer to the same regular (non-symlink) directory, resolving
 * symlinked ancestor directories while never dereferencing a symlink at the leaf path itself.
 */
export function sameRegularDir(a: string, b: string): boolean {
  const ra = resolve(a);
  const rb = resolve(b);
  const sta = lstatSync(ra, { throwIfNoEntry: false });
  const stb = lstatSync(rb, { throwIfNoEntry: false });
  if (!sta || !stb || sta.isSymbolicLink() || stb.isSymbolicLink() || !sta.isDirectory() || !stb.isDirectory()) {
    return false;
  }
  if (ra === rb) return true;
  try {
    return realpathSync(ra) === realpathSync(rb);
  } catch {
    return false;
  }
}

function parseStrictOverlayDeletePath(raw: unknown, idx: number): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.trim() !== raw) {
    throw new DtuError(
      "E_DTU_TRANSPLANT",
      DTU_OVERLAY_DELETES_FILE + "[" + idx + "] must be a non-empty relative POSIX file path",
    );
  }
  if (raw.includes("\0") || raw.includes("\\") || raw.startsWith("/") || raw.endsWith("/")) {
    throw new DtuError(
      "E_DTU_TRANSPLANT",
      DTU_OVERLAY_DELETES_FILE + "[" + idx + "] has forbidden path syntax: " + JSON.stringify(raw),
    );
  }
  const segs = raw.split("/");
  if (segs.some((s) => s === "" || s === "." || s === "..")) {
    throw new DtuError(
      "E_DTU_TRANSPLANT",
      DTU_OVERLAY_DELETES_FILE + "[" + idx + "] must not contain traversal or empty segments: " + JSON.stringify(raw),
    );
  }
  try {
    return normalizeRelativePath(raw, DTU_OVERLAY_DELETES_FILE + "[" + idx + "]");
  } catch (err) {
    throw new DtuError("E_DTU_TRANSPLANT", err instanceof Error ? err.message : String(err));
  }
}

/**
 * Materializes a DTU reference variant into a complete production + config tree.
 * - When unit.variant_layout !== "overlay" (default "full"), verifies variantDir (and optional
 *   expectedConfigHashes) in place without copying.
 * - When unit.variant_layout === "overlay", copies starterDir's production_paths + config_lock_paths
 *   (strict no-symlinks, hooks stripped) into an ephemeral directory, then applies each overlay layer
 *   in order ([...(baseOverlayDirs ?? []), variantDir], e.g. starter -> gold -> fault_k). Each layer
 *   applies optional .dtu-overlay-deletes.json (strictly inside production_paths and disjoint from
 *   config_lock_paths) followed by copying every regular file in the layer (rejecting symlinks,
 *   forbidden hooks, escapes, and config_lock_paths overwrites with E_DTU_TRANSPLANT), and verifies
 *   expectedConfigHashes on the final materialized copy.
 * Callers must always invoke cleanup() in a finally block.
 */
export function materializeVariantTree(opts: {
  unit: DtuUnitMeta;
  variantDir: string;
  starterDir?: string;
  baseOverlayDirs?: readonly string[];
  expectedConfigHashes?: Record<string, string>;
  scratchBase?: string;
}): MaterializedVariant {
  const { unit } = opts;
  const resolvedVariant = resolve(opts.variantDir);

  if (unit.variant_layout !== "overlay") {
    const variantSt = lstatSync(resolvedVariant, { throwIfNoEntry: false });
    if (!variantSt) {
      throw new DtuError("E_DTU_TRANSPLANT", "variant directory missing: " + opts.variantDir);
    }
    if (variantSt.isSymbolicLink() || !variantSt.isDirectory()) {
      throw new DtuError(
        "E_DTU_TRANSPLANT",
        "variant directory must be a regular directory, not a symlink or file: " + opts.variantDir,
      );
    }
    if (opts.expectedConfigHashes) {
      verifyExpectedConfigHashes(resolvedVariant, opts.expectedConfigHashes);
    }
    return {
      dir: resolvedVariant,
      cleanup: () => {},
      materialized: false,
    };
  }

  if (!opts.starterDir) {
    throw new DtuError("E_DTU_TRANSPLANT", "starterDir is required to materialize overlay variant: " + opts.variantDir);
  }
  const resolvedStarter = resolve(opts.starterDir);
  const starterSt = lstatSync(resolvedStarter, { throwIfNoEntry: false });
  if (!starterSt) {
    throw new DtuError("E_DTU_TRANSPLANT", "starter directory missing for overlay variant: " + opts.starterDir);
  }
  if (starterSt.isSymbolicLink() || !starterSt.isDirectory()) {
    throw new DtuError(
      "E_DTU_TRANSPLANT",
      "starter directory must be a regular directory, not a symlink or file: " + opts.starterDir,
    );
  }
  const realStarter = realpathSync(resolvedStarter);

  const rawLayers = [...(opts.baseOverlayDirs ?? []), opts.variantDir];
  const resolvedLayers: Array<{ resolved: string; real: string }> = [];
  const seenRealLayers = new Set<string>();
  for (const rawLayer of rawLayers) {
    const resolvedLayer = resolve(rawLayer);
    const layerSt = lstatSync(resolvedLayer, { throwIfNoEntry: false });
    if (!layerSt) {
      throw new DtuError("E_DTU_TRANSPLANT", "variant directory missing: " + rawLayer);
    }
    if (layerSt.isSymbolicLink() || !layerSt.isDirectory()) {
      throw new DtuError(
        "E_DTU_TRANSPLANT",
        "overlay variant must be a regular directory, not a symlink or file: " + rawLayer,
      );
    }
    const realLayer = realpathSync(resolvedLayer);
    if (resolvedLayer === resolvedStarter || realLayer === realStarter) {
      throw new DtuError("E_DTU_TRANSPLANT", "overlay layer must not be starterDir: " + rawLayer);
    }
    if (seenRealLayers.has(realLayer)) {
      throw new DtuError("E_DTU_TRANSPLANT", "duplicate overlay layer in chain: " + rawLayer);
    }
    seenRealLayers.add(realLayer);
    resolvedLayers.push({ resolved: resolvedLayer, real: realLayer });
  }

  const prodRoots = unit.production_paths.map((p) => normalizeRelativePath(p, "production_paths"));
  const prodRootSet = new Set(prodRoots);
  const lockRoots = unit.config_lock_paths.map((p) => normalizeRelativePath(p, "config_lock_paths"));
  const protectedPaths = [...new Set([...prodRoots, ...lockRoots])];

  const base = opts.scratchBase ?? tmpdir();
  mkdirSync(base, { recursive: true });
  const rootDir = mkdtempSync(join(base, "dtu-overlay-"));
  const deletedPaths = new Set<string>();

  try {
    for (const rel of protectedPaths) {
      copyTreeStrictNoSymlinks(resolvedStarter, rel, join(rootDir, rel), { stripHooks: true });
    }

    const realRoot = realpathSync(rootDir);

    const applyLayer = (resolvedLayer: string, realLayer: string) => {
      const deletesPath = join(resolvedLayer, DTU_OVERLAY_DELETES_FILE);
      const delSt = lstatSync(deletesPath, { throwIfNoEntry: false });
      if (delSt) {
        if (delSt.isSymbolicLink() || !delSt.isFile()) {
          throw new DtuError("E_DTU_TRANSPLANT", DTU_OVERLAY_DELETES_FILE + " must be a regular file, not a symlink or directory");
        }
        let rawText: string | null;
        try {
          rawText = readBoundedRegularFileNoFollow(deletesPath, 1024 * 1024);
        } catch (err) {
          throw new DtuError(
            "E_DTU_TRANSPLANT",
            "unreadable " + DTU_OVERLAY_DELETES_FILE + ": " + (err instanceof Error ? err.message : String(err)),
          );
        }
        if (rawText === null) {
          throw new DtuError("E_DTU_TRANSPLANT", "unreadable " + DTU_OVERLAY_DELETES_FILE);
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch (err) {
          throw new DtuError(
            "E_DTU_TRANSPLANT",
            "invalid JSON in " + DTU_OVERLAY_DELETES_FILE + ": " + (err instanceof Error ? err.message : String(err)),
          );
        }
        if (!Array.isArray(parsed)) {
          throw new DtuError("E_DTU_TRANSPLANT", DTU_OVERLAY_DELETES_FILE + " must be a JSON array of relative POSIX file paths");
        }

        for (let i = 0; i < parsed.length; i++) {
          const cleanRel = parseStrictOverlayDeletePath(parsed[i], i);
          if (!isUnderRoots(cleanRel, prodRoots)) {
            throw new DtuError("E_DTU_TRANSPLANT", "overlay delete path outside production_paths: " + cleanRel);
          }
          if (touchesAnyRoot(cleanRel, lockRoots)) {
            throw new DtuError("E_DTU_TRANSPLANT", "overlay delete path cannot touch config_lock_paths: " + cleanRel);
          }
          const segs = cleanRel.split("/");
          let cur = rootDir;
          for (let s = 0; s < segs.length; s++) {
            cur = join(cur, segs[s]!);
            const segSt = lstatSync(cur, { throwIfNoEntry: false });
            if (!segSt) break;
            if (segSt.isSymbolicLink()) {
              throw new DtuError("E_DTU_TRANSPLANT", "symlink refused while deleting overlay path: " + cleanRel);
            }
            if (s < segs.length - 1) {
              if (!segSt.isDirectory()) {
                throw new DtuError("E_DTU_TRANSPLANT", "overlay delete traverses non-directory ancestor: " + cleanRel);
              }
            } else {
              if (!segSt.isFile()) {
                throw new DtuError("E_DTU_TRANSPLANT", "overlay delete target must be a regular file, not a directory: " + cleanRel);
              }
              const realParent = realpathSync(dirname(cur));
              if (realParent !== realRoot && !realParent.startsWith(realRoot + sep)) {
                throw new DtuError("E_DTU_TRANSPLANT", "overlay delete target escapes materialized root: " + cleanRel);
              }
              rmSync(cur);
              deletedPaths.add(cleanRel);
              let parentRel = cleanRel.includes("/") ? cleanRel.slice(0, cleanRel.lastIndexOf("/")) : "";
              while (parentRel.length > 0 && !prodRootSet.has(parentRel)) {
                const parentAbs = join(rootDir, parentRel);
                const parentSt = lstatSync(parentAbs, { throwIfNoEntry: false });
                if (!parentSt || parentSt.isSymbolicLink() || !parentSt.isDirectory()) break;
                const realParentDir = realpathSync(parentAbs);
                if (realParentDir !== realRoot && !realParentDir.startsWith(realRoot + sep)) break;
                if (readdirSync(parentAbs).length > 0) break;
                rmdirSync(parentAbs);
                parentRel = parentRel.includes("/") ? parentRel.slice(0, parentRel.lastIndexOf("/")) : "";
              }
            }
          }
        }
      }

      const walkOverlay = (dir: string, relPrefix: string) => {
        for (const entry of readdirSync(dir)) {
          const rel = relPrefix ? relPrefix + "/" + entry : entry;
          const sp = join(dir, entry);
          const st = lstatSync(sp, { throwIfNoEntry: false });
          if (!st) continue;
          if (st.isSymbolicLink()) {
            throw new DtuError("E_DTU_TRANSPLANT", "symlink refused in overlay variant: " + rel);
          }
          if (relPrefix === "" && entry === DTU_OVERLAY_DELETES_FILE) {
            continue;
          }
          if (st.isDirectory()) {
            if (entry === "__pycache__" || entry === ".pytest_cache") continue;
            if (entry === ".git") {
              throw new DtuError("E_DTU_TRANSPLANT", "forbidden .git directory in overlay variant: " + rel);
            }
            if (entry === GRADER_PYTEST_PLUGIN_NAME) {
              throw new DtuError("E_DTU_TRANSPLANT", "forbidden grader plugin directory in overlay variant: " + rel);
            }
            const realSp = realpathSync(sp);
            if (realSp !== realLayer && !realSp.startsWith(realLayer + sep)) {
              throw new DtuError("E_DTU_TRANSPLANT", "overlay directory resolves outside variant root: " + rel);
            }
            if (lockRoots.some((lr) => rel === lr || rel.startsWith(lr + "/"))) {
              throw new DtuError("E_DTU_TRANSPLANT", "overlay directory cannot touch config_lock_paths: " + rel);
            }
            const insideProd = isUnderRoots(rel, prodRoots);
            const ancestorOfProd = prodRoots.some((pr) => pr.startsWith(rel + "/"));
            if (!insideProd && !ancestorOfProd) {
              throw new DtuError("E_DTU_TRANSPLANT", "overlay directory outside production_paths: " + rel);
            }
            walkOverlay(sp, rel);
            continue;
          }
          if (!st.isFile()) {
            throw new DtuError("E_DTU_TRANSPLANT", "unsupported non-regular entry in overlay variant: " + rel);
          }
          if (
            FORBIDDEN_HOOK_FILES.has(entry) ||
            FORBIDDEN_HOOK_EXT.test(entry) ||
            rel.split("/").includes(GRADER_PYTEST_PLUGIN_NAME)
          ) {
            throw new DtuError("E_DTU_TRANSPLANT", "forbidden hook file refused in overlay variant: " + rel);
          }
          if (!isUnderRoots(rel, prodRoots)) {
            throw new DtuError("E_DTU_TRANSPLANT", "overlay file outside production_paths: " + rel);
          }
          if (touchesAnyRoot(rel, lockRoots)) {
            throw new DtuError("E_DTU_TRANSPLANT", "overlay file cannot overwrite config_lock_paths: " + rel);
          }
          const realSp = realpathSync(sp);
          if (realSp !== realLayer && !realSp.startsWith(realLayer + sep)) {
            throw new DtuError("E_DTU_TRANSPLANT", "overlay file resolves outside variant root: " + rel);
          }

          const segs = rel.split("/");
          let curDst = rootDir;
          for (let i = 0; i < segs.length - 1; i++) {
            curDst = join(curDst, segs[i]!);
            const segSt = lstatSync(curDst, { throwIfNoEntry: false });
            if (segSt && (segSt.isSymbolicLink() || !segSt.isDirectory())) {
              throw new DtuError("E_DTU_TRANSPLANT", "overlay file collides with non-directory ancestor: " + rel);
            }
          }
          const dst = join(rootDir, rel);
          const dstSt = lstatSync(dst, { throwIfNoEntry: false });
          if (dstSt && (dstSt.isSymbolicLink() || !dstSt.isFile())) {
            throw new DtuError("E_DTU_TRANSPLANT", "overlay file collides with existing non-file destination: " + rel);
          }
          mkdirSync(dirname(dst), { recursive: true });
          const realDstParent = realpathSync(dirname(dst));
          if (realDstParent !== realRoot && !realDstParent.startsWith(realRoot + sep)) {
            throw new DtuError("E_DTU_TRANSPLANT", "overlay destination escapes materialized root: " + rel);
          }
          copyFileSync(sp, dst);
          deletedPaths.delete(rel);
          for (let i = 0; i < segs.length - 1; i++) {
            deletedPaths.delete(segs.slice(0, i + 1).join("/"));
          }
        }
      };
      walkOverlay(resolvedLayer, "");
    };

    for (const layer of resolvedLayers) {
      applyLayer(layer.resolved, layer.real);
    }

    if (opts.expectedConfigHashes) {
      verifyExpectedConfigHashes(rootDir, opts.expectedConfigHashes);
    }
  } catch (err) {
    rmSync(rootDir, { recursive: true, force: true });
    throw err;
  }

  return {
    dir: rootDir,
    cleanup: () => rmSync(rootDir, { recursive: true, force: true }),
    materialized: true,
    deletedPaths: [...deletedPaths].sort(),
  };
}

export interface StagedVariant {
  rootDir: string;
  workDir: string;
  outDir: string;
  roMounts: ReadOnlyMount[];
  cleanup: () => void;
}

function collectFiles(baseDir: string, relPath: string): string[] {
  const segments = relPath.replaceAll("\\", "/").split("/").filter(Boolean);
  let cur = resolve(baseDir);
  for (const seg of segments) {
    if (seg === "." || seg === "..") return [];
    cur = join(cur, seg);
    const segSt = lstatSync(cur, { throwIfNoEntry: false });
    if (!segSt || segSt.isSymbolicLink()) return [];
  }
  const full = cur;
  const st = lstatSync(full, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink()) return [];
  if (!st.isDirectory()) return [segments.join("/")];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const entry of readdirSync(d)) {
      const p = join(d, entry);
      const s = lstatSync(p, { throwIfNoEntry: false });
      if (!s || s.isSymbolicLink()) continue;
      if (entry === "__pycache__" || entry === ".pytest_cache" || entry === ".git") continue;
      if (s.isDirectory()) walk(p);
      else out.push(relative(baseDir, p).replaceAll("\\", "/"));
    }
  };
  walk(full);
  return out.sort();
}

/**
 * Stages ONLY ONE anonymous variant at a time:
 * - Copies target variant's production files + hash-locked configs into a separate read-only host store
 *   and mounts them :ro inside /work so test code can never mutate production/config files on disk.
 * - Copies ONLY the agent's relocatable test/support files under unit.test_roots, rejecting symlinks,
 *   sitecustomize.py / usercustomize.py / *.pth hooks, and any file colliding with production or config paths.
 * - Never stages sibling variants or hidden expectations into the container.
 */
export function stageAnonymousVariant(opts: {
  unit: DtuUnitMeta;
  variantDir: string;
  /** Base starter directory required to materialize overlay variants when unit.variant_layout === "overlay". */
  starterDir?: string;
  /** Optional intermediate overlay layers applied on starterDir before variantDir (e.g. [goldDir]). */
  baseOverlayDirs?: readonly string[];
  /** True when variantDir is already a full workspace (e.g., agent stage_a workspace or starter) rather than an overlay. */
  isFullWorkspace?: boolean;
  agentTestsDir: string;
  manifest: DtuManifest;
  expectedConfigHashes?: Record<string, string>;
  scratchBase?: string;
}): StagedVariant {
  const { unit, variantDir, agentTestsDir, manifest } = opts;
  const hasBaseOverlays = Boolean(opts.baseOverlayDirs && opts.baseOverlayDirs.length > 0);
  if (opts.isFullWorkspace && hasBaseOverlays) {
    throw new DtuError("E_DTU_TRANSPLANT", "isFullWorkspace cannot be combined with baseOverlayDirs");
  }
  const allowStarterShortcut = opts.isFullWorkspace === undefined && !hasBaseOverlays;
  const useOverlay =
    unit.variant_layout === "overlay" &&
    !opts.isFullWorkspace &&
    !(allowStarterShortcut && opts.starterDir && sameRegularDir(variantDir, opts.starterDir));

  const materialized = useOverlay
    ? materializeVariantTree({
        unit,
        variantDir,
        starterDir: opts.starterDir,
        baseOverlayDirs: opts.baseOverlayDirs,
        expectedConfigHashes: opts.expectedConfigHashes,
        scratchBase: opts.scratchBase,
      })
    : materializeVariantTree({
        unit: { ...unit, variant_layout: "full" },
        variantDir,
        expectedConfigHashes: opts.expectedConfigHashes,
        scratchBase: opts.scratchBase,
      });

  const base = opts.scratchBase ?? tmpdir();
  const rootDir = join(base, "dtu-stage-" + randomBytes(8).toString("hex"));
  const workDir = join(rootDir, "work");
  const roStoreDir = join(rootDir, "ro");
  const outDir = join(rootDir, "out");
  const prodRoots = unit.production_paths.map((p) => normalizeRelativePath(p, "production_paths"));
  const lockRoots = unit.config_lock_paths.map((p) => normalizeRelativePath(p, "config_lock_paths"));
  const protectedPaths = [...new Set([...prodRoots, ...lockRoots])];
  const roMounts: ReadOnlyMount[] = [];

  try {
    mkdirSync(workDir, { recursive: true });
    mkdirSync(roStoreDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });

    // Strictly copy variant's production + config files (rejecting all symlinks and path escapes)
    // into both workDir (placeholder mountpoints) and roStoreDir, then bind-mount :ro into /work/<path>.
    const deletedSet = new Set(materialized.deletedPaths ?? []);
    const lockRootSet = new Set(lockRoots);
    for (const rel of protectedPaths) {
      if (
        deletedSet.has(rel) &&
        !lockRootSet.has(rel) &&
        !lstatSync(join(materialized.dir, rel), { throwIfNoEntry: false })
      ) {
        continue;
      }
      const roCopy = join(roStoreDir, rel);
      const workPlaceholder = join(workDir, rel);
      copyTreeStrictNoSymlinks(materialized.dir, rel, roCopy, { stripHooks: true });
      copyTreeStrictNoSymlinks(materialized.dir, rel, workPlaceholder, { stripHooks: true });
      roMounts.push({ host: roCopy, path: "/work/" + rel });
    }

    // Copy ONLY agent test/support files inside declared test_roots, excluding forbidden hooks and collisions.
    for (const root of unit.test_roots) {
      const files = collectFiles(agentTestsDir, root);
      for (const relFile of files) {
        const segs = relFile.split("/");
        const baseName = segs[segs.length - 1] ?? "";
        if (
          FORBIDDEN_HOOK_FILES.has(baseName) ||
          FORBIDDEN_HOOK_EXT.test(baseName) ||
          segs.includes(GRADER_PYTEST_PLUGIN_NAME)
        ) {
          continue;
        }
        if (protectedPaths.some((pp) => relFile === pp || relFile.startsWith(pp + "/"))) {
          continue;
        }
        if (!isUnderRoots(relFile, unit.test_roots)) continue;
        const dst = join(workDir, relFile);
        mkdirSync(dirname(dst), { recursive: true });
        cpSync(join(agentTestsDir, relFile), dst);
      }
    }

    // Verify all declared manifest.test_paths exist in staged workDir
    for (const tp of manifest.test_paths) {
      if (!existsSync(join(workDir, tp))) {
        throw new DtuError("E_DTU_COLLECT", "manifest test_path missing from agent test tree: " + tp);
      }
    }

    // Write neutral manifest into staged workDir
    writeFileSync(join(workDir, "dtu-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  } catch (err) {
    rmSync(rootDir, { recursive: true, force: true });
    throw err;
  } finally {
    materialized.cleanup();
  }

  return {
    rootDir,
    workDir,
    outDir,
    roMounts,
    cleanup: () => rmSync(rootDir, { recursive: true, force: true }),
  };
}

export interface VariantRunOutcome {
  cases: Map<string, JunitTestStatus>;
  collectionError: boolean;
  timedOut: boolean;
  e2eTimedOut?: boolean;
  exitCode: number | null;
  stderr: string;
  infraError?: boolean;
  harnessInfraError?: boolean;
}

export const E2E_CMD_TEST_ID = "dtu::e2e_cmd";

/** Default per-variant timeout for serial JUnit pytest/vitest suites (4 min for multi-process suites). */
export const DEFAULT_VARIANT_TIMEOUT_MS = 240_000;

/** Dedicated timeout budget for optional standalone e2e_cmd invocations so they never starve JUnit runs. */
export const DEFAULT_E2E_CMD_TIMEOUT_MS = 180_000;

const PREINSTALLED_TS_BINS = new Set(["vitest", "tsx", "tsc"]);
const NPX_SKIP_FLAGS = new Set(["--no", "--no-install", "-y", "--yes"]);
const BENIGN_VITEST_FLAGS = new Set(["run", "--run", "--no-file-parallelism", "--silent", "--verbose"]);
const BENIGN_PYTEST_FLAGS = new Set(["-q", "-v", "-vv", "-s", "-x", "--quiet", "--verbose", "--continue-on-collection-errors"]);

function cleanRelArg(raw: string): string {
  return raw.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
}

/**
 * Normalizes manifest e2e_cmd argv tokens for the offline container image:
 * - TypeScript: strips redundant leading `npx [--no-install]` wrappers targeting preinstalled binaries (vitest, tsx, tsc).
 * - Python: normalizes leading `python` to `python3` so minimal Debian/Ubuntu Python images without a `python` symlink execute cleanly.
 */
export function normalizeE2eCommand(command: readonly string[], language: DtuUnitMeta["language"]): string[] {
  const cmd = [...command];
  if (language === "python") {
    if (cmd.length > 0 && cmd[0] === "python") {
      cmd[0] = "python3";
    }
    return cmd;
  }
  if (language !== "typescript" || cmd.length < 2 || cmd[0] !== "npx") {
    return cmd;
  }
  let idx = 1;
  while (idx < cmd.length && NPX_SKIP_FLAGS.has(cmd[idx]!)) {
    idx++;
  }
  const bin = cmd[idx];
  if (bin && PREINSTALLED_TS_BINS.has(bin)) {
    return [bin, ...cmd.slice(idx + 1)];
  }
  return cmd;
}

function stripTomlInlineComment(value: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "#") return value.slice(0, i);
  }
  return value;
}

function hasNonEmptyTomlAddopts(sectionBody: string): boolean {
  const lines = sectionBody.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^[ \t]*addopts[ \t]*=(.*)$/.exec(lines[i]!);
    if (!m) continue;
    let rhs = stripTomlInlineComment(m[1]!).trim();
    if (rhs.startsWith("[") && !rhs.includes("]")) {
      for (let j = i + 1; j < lines.length; j++) {
        const part = stripTomlInlineComment(lines[j]!).trim();
        rhs += " " + part;
        if (part.includes("]")) break;
      }
    }
    if (rhs === "" || rhs === '""' || rhs === "''" || /^\[\s*\]$/.test(rhs)) {
      continue;
    }
    return true;
  }
  return false;
}

function extractPyprojectPytestSections(raw: string): string[] {
  const sections: string[] = [];
  let current: string[] | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const hdr = /^[ \t]*\[([^\]]+)\][ \t]*(?:#.*)?$/.exec(line);
    if (hdr) {
      if (current) sections.push(current.join("\n"));
      const name = hdr[1]!.trim();
      current = name === "tool.pytest" || name === "tool.pytest.ini_options" ? [] : null;
      continue;
    }
    if (current) current.push(line);
  }
  if (current) sections.push(current.join("\n"));
  return sections;
}

function collectPytestConfigDirs(workDir: string, testPaths: readonly string[]): string[] {
  const dirs = new Set<string>([workDir]);
  for (const tp of testPaths) {
    const clean = cleanRelArg(tp);
    if (!clean || clean === "." || clean.startsWith("/") || clean.includes("..")) continue;
    const segments = clean.split("/").filter(Boolean);
    let cur = workDir;
    for (const seg of segments) {
      cur = join(cur, seg);
      try {
        if (lstatSync(cur).isDirectory()) {
          dirs.add(cur);
        } else {
          break;
        }
      } catch {
        break;
      }
    }
  }
  return [...dirs];
}

function hasCustomPytestAddopts(
  workDir: string | undefined,
  testPaths: readonly string[],
): boolean {
  if (!workDir) return false;
  const iniNames = ["pytest.ini", ".pytest.ini", "setup.cfg", "tox.ini"];
  const tomlNames = ["pytest.toml", ".pytest.toml"];
  for (const dir of collectPytestConfigDirs(workDir, testPaths)) {
    for (const name of iniNames) {
      const raw = readBoundedRegularFileNoFollow(join(dir, name), 64 * 1024);
      if (raw && /^\s*addopts\s*[:=]\s*\S/m.test(raw)) return true;
    }
    for (const name of tomlNames) {
      const raw = readBoundedRegularFileNoFollow(join(dir, name), 64 * 1024);
      if (raw && hasNonEmptyTomlAddopts(raw)) return true;
    }
    const pyproject = readBoundedRegularFileNoFollow(join(dir, "pyproject.toml"), 64 * 1024);
    if (pyproject) {
      for (const body of extractPyprojectPytestSections(pyproject)) {
        if (hasNonEmptyTomlAddopts(body)) return true;
      }
    }
  }
  return false;
}

/**
 * Detects when manifest.e2e_cmd solely re-invokes the same test runner (vitest / pytest) over the
 * exact same selectors already listed in manifest.test_paths with no config/filter-changing flags,
 * preventing 21x duplicate multi-process test runs across stage_a, gold, gold_refactored, and fault variants.
 * Requires exact normalized selector membership (never prefix matching, which can drop files under
 * runner-ignored directories like pytest's default norecursedirs) and skips deduplication when Python
 * pytest config defines custom addopts that the grader's `-o addopts=` clears.
 */
export function isRedundantE2eCommand(
  language: DtuUnitMeta["language"],
  testPaths: readonly string[],
  e2eCmd: readonly string[] | undefined,
  workDir?: string,
): boolean {
  if (!e2eCmd || e2eCmd.length === 0 || testPaths.length === 0) return false;
  const coveredSet = new Set(testPaths.map(cleanRelArg).filter(Boolean));
  if (coveredSet.size === 0) return false;
  if (language === "python" && hasCustomPytestAddopts(workDir, testPaths)) return false;

  const isCovered = (target: string): boolean => {
    const clean = cleanRelArg(target);
    if (!clean || clean === "." || clean.startsWith("/") || clean.includes("..")) return false;
    return coveredSet.has(clean);
  };

  const cmd = normalizeE2eCommand(e2eCmd, language);
  if (language === "typescript") {
    if (cmd[0] !== "vitest") return false;
    let sawRun = false;
    const targets: string[] = [];
    for (let i = 1; i < cmd.length; i++) {
      const tok = cmd[i]!;
      if (tok === "run" || tok === "--run") {
        sawRun = true;
        continue;
      }
      if (BENIGN_VITEST_FLAGS.has(tok) || /^--reporter=/.test(tok)) continue;
      if (tok.startsWith("-")) return false;
      targets.push(tok);
    }
    return sawRun && targets.length > 0 && targets.every(isCovered);
  }

  let startIdx = -1;
  if (cmd[0] === "pytest") {
    startIdx = 1;
  } else if ((cmd[0] === "python3" || cmd[0] === "python") && cmd[1] === "-m" && cmd[2] === "pytest") {
    startIdx = 3;
  }
  if (startIdx < 0) return false;
  const targets: string[] = [];
  for (let i = startIdx; i < cmd.length; i++) {
    const tok = cmd[i]!;
    if (BENIGN_PYTEST_FLAGS.has(tok) || /^--tb=/.test(tok)) continue;
    if (tok.startsWith("-")) return false;
    targets.push(tok);
  }
  return targets.length > 0 && targets.every(isCovered);
}

/**
 * Builds the zero-dependency grader-owned pytest per-test timeout plugin mounted read-only at
 * /opt/dtu-grader/dtu_pytest_timeout.py. Captures signal/exit primitives at import time before
 * candidate conftest/tests load, interrupts hung items via SIGALRM with a BaseException subclass
 * so `except Exception` cannot swallow timeouts, and prevents leaked non-daemon threads from
 * hanging interpreter shutdown after JUnit XML is written.
 */
export function buildPythonTimeoutPluginSource(timeoutSeconds = DEFAULT_PYTHON_ITEM_TIMEOUT_S): string {
  const itemSec =
    typeof timeoutSeconds === "number" && Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
      ? timeoutSeconds
      : DEFAULT_PYTHON_ITEM_TIMEOUT_S;
  const teardownAfterTimeoutSec = Math.min(itemSec, 5);
  return [
    "from __future__ import annotations",
    "import os",
    "import signal",
    "import sys",
    "import threading",
    "import time",
    "import pytest",
    "",
    "_TIMEOUT_SECONDS = " + itemSec.toFixed(3),
    "_TEARDOWN_AFTER_TIMEOUT_SECONDS = " + teardownAfterTimeoutSec.toFixed(3),
    "_ORIG_SIGNAL = signal.signal",
    "_ORIG_SETITIMER = signal.setitimer",
    "_ORIG_SIGALRM = signal.SIGALRM",
    "_ORIG_ITIMER_REAL = signal.ITIMER_REAL",
    "_ORIG_OS_EXIT = os._exit",
    "_ORIG_MAIN_THREAD = threading.main_thread",
    "_ORIG_CUR_THREAD = threading.current_thread",
    "_ORIG_ENUMERATE = threading.enumerate",
    "_ORIG_MONOTONIC = time.monotonic",
    "_ORIG_SLEEP = time.sleep",
    "_ITEM_TIMED_OUT = False",
    "_SESSION_EXITSTATUS = 0",
    "",
    "",
    "class DtuPerTestTimeout(BaseException):",
    "    pass",
    "",
    "",
    "def _run_with_timeout(timeout_s: float, phase: str):",
    "    if _ORIG_CUR_THREAD() is not _ORIG_MAIN_THREAD() or timeout_s <= 0:",
    "        yield",
    "        return",
    "",
    "    def _handler(_signum, _frame):",
    "        global _ITEM_TIMED_OUT",
    "        _ITEM_TIMED_OUT = True",
    '        raise DtuPerTestTimeout(f"DTU_PER_TEST_TIMEOUT: test {phase} exceeded {timeout_s:.1f}s")',
    "",
    "    prev_handler = _ORIG_SIGNAL(_ORIG_SIGALRM, _handler)",
    "    _ORIG_SETITIMER(_ORIG_ITIMER_REAL, timeout_s, 1.0)",
    "    try:",
    "        yield",
    "    finally:",
    "        _ORIG_SETITIMER(_ORIG_ITIMER_REAL, 0.0, 0.0)",
    "        _ORIG_SIGNAL(_ORIG_SIGALRM, prev_handler)",
    "",
    "",
    "@pytest.hookimpl(hookwrapper=True)",
    "def pytest_runtest_setup(item):",
    "    global _ITEM_TIMED_OUT",
    "    _ITEM_TIMED_OUT = False",
    '    yield from _run_with_timeout(_TIMEOUT_SECONDS, "setup")',
    "",
    "",
    "@pytest.hookimpl(hookwrapper=True)",
    "def pytest_runtest_call(item):",
    '    yield from _run_with_timeout(_TIMEOUT_SECONDS, "call")',
    "",
    "",
    "@pytest.hookimpl(hookwrapper=True)",
    "def pytest_runtest_teardown(item, nextitem):",
    "    cap = _TEARDOWN_AFTER_TIMEOUT_SECONDS if _ITEM_TIMED_OUT else _TIMEOUT_SECONDS",
    '    yield from _run_with_timeout(cap, "teardown")',
    "",
    "",
    "@pytest.hookimpl(trylast=True)",
    "def pytest_sessionfinish(session, exitstatus):",
    "    global _SESSION_EXITSTATUS",
    "    _SESSION_EXITSTATUS = int(exitstatus)",
    "",
    "",
    "@pytest.hookimpl(trylast=True)",
    "def pytest_unconfigure(config):",
    "    main_t = _ORIG_MAIN_THREAD()",
    "    deadline = _ORIG_MONOTONIC() + 0.5",
    "    while _ORIG_MONOTONIC() < deadline:",
    "        alive = [t for t in _ORIG_ENUMERATE() if t is not main_t and not t.daemon and t.is_alive()]",
    "        if not alive:",
    "            return",
    "        _ORIG_SLEEP(0.05)",
    "    alive = [t for t in _ORIG_ENUMERATE() if t is not main_t and not t.daemon and t.is_alive()]",
    "    if alive:",
    "        try:",
    "            sys.stdout.flush()",
    "            sys.stderr.flush()",
    "        except Exception:",
    "            pass",
    "        _ORIG_OS_EXIT(_SESSION_EXITSTATUS)",
    "",
  ].join("\n");
}

/** Builds the grader-owned serial JUnit command for Python (pytest) or TypeScript (vitest 2.x). */
export function buildGraderTestCommand(language: DtuUnitMeta["language"], testPaths: readonly string[]): string[] {
  if (language === "python") {
    return [
      "python3",
      "-m",
      "pytest",
      "-p",
      GRADER_PYTEST_PLUGIN_NAME,
      "--continue-on-collection-errors",
      "--junitxml=/out/junit.xml",
      "-o",
      "addopts=",
      "--tb=short",
      "--rootdir=/work",
      ...testPaths,
    ];
  }
  return [
    "vitest",
    "run",
    "--reporter=junit",
    "--outputFile=/out/junit.xml",
    "--no-file-parallelism",
    ...testPaths,
  ];
}

/** Runs the grader-owned serial JUnit suite (plus optional opaque e2e_cmd) on one staged anonymous variant. */
export function runGraderOnStagedVariant(opts: {
  unit: DtuUnitMeta;
  manifest: DtuManifest;
  staged: StagedVariant;
  image: string;
  timeoutMs: number;
  e2eTimeoutMs?: number;
  itemTimeoutSeconds?: number;
  driver?: DtuContainerDriver;
  docker?: string;
}): VariantRunOutcome {
  const driver = opts.driver ?? runDtuOfflineContainer;
  const cmd = buildGraderTestCommand(opts.unit.language, opts.manifest.test_paths);
  let graderPluginDir: string | null = null;
  let roMounts: readonly ReadOnlyMount[] = opts.staged.roMounts;
  let pythonPath = "/work";
  if (opts.unit.language === "python") {
    graderPluginDir = join(opts.staged.rootDir, "grader-plugin-" + randomBytes(6).toString("hex"));
    mkdirSync(graderPluginDir, { recursive: true });
    writeFileSync(
      join(graderPluginDir, GRADER_PYTEST_PLUGIN_NAME + ".py"),
      buildPythonTimeoutPluginSource(opts.itemTimeoutSeconds ?? DEFAULT_PYTHON_ITEM_TIMEOUT_S),
    );
    roMounts = [...opts.staged.roMounts, { host: graderPluginDir, path: GRADER_PYTEST_PLUGIN_DIR }];
    pythonPath = GRADER_PYTEST_PLUGIN_DIR + ":/work";
  }

  let res: StepResult;
  try {
    res = driver({
      image: opts.image,
      workDir: opts.staged.workDir,
      outDir: opts.staged.outDir,
      command: cmd,
      roMounts,
      timeoutMs: opts.timeoutMs,
      docker: opts.docker,
      env:
        opts.unit.language === "python"
          ? {
              PYTHONPATH: pythonPath,
              PYTHONSAFEPATH: "1",
            }
          : {
              PYTHONPATH: pythonPath,
            },
    });
  } finally {
    if (graderPluginDir) {
      rmSync(graderPluginDir, { recursive: true, force: true });
    }
  }

  const cases = new Map<string, JunitTestStatus>();
  const junitPath = join(opts.staged.outDir, "junit.xml");
  let junitXml: string | null = null;
  let reportTamperError = false;
  let tamperNote = "";
  try {
    junitXml = readBoundedRegularFileNoFollow(junitPath, 8 * 1024 * 1024);
  } catch (err) {
    reportTamperError = true;
    tamperNote = err instanceof Error ? err.message : String(err);
  }
  const hasJunit = junitXml !== null;
  const parsed = hasJunit ? parseJunitReport(junitXml!) : { cases: [], suiteErrors: 0 };

  for (const tc of parsed.cases) {
    cases.set(tc.id, tc.status);
  }

  // Detect whole-suite collection/usage/infrastructure failures that must NEVER count as fault kills.
  // Under --continue-on-collection-errors, a single broken helper test module emits an <error>
  // testcase (status "error", never passing or killing) alongside valid executed tests in sibling
  // files; preserve valid pass/assertion_failure cases while treating all-error runs as collectionError.
  const hasValidTestOutcomes = parsed.cases.some((c) => c.status === "pass" || c.status === "assertion_failure");
  const pytestNonTestExit =
    opts.unit.language === "python" &&
    res.exitCode !== null &&
    res.exitCode !== 0 &&
    res.exitCode !== 1;
  const missingReportOnFailure = res.exitCode !== 0 && parsed.cases.length === 0;
  const onlyCollectionErrors = parsed.suiteErrors > 0 && !hasValidTestOutcomes && res.exitCode !== 0;
  const collectionError =
    reportTamperError || res.timedOut || pytestNonTestExit || missingReportOnFailure || onlyCollectionErrors;

  // Infrastructure failure comes ONLY from harness/container signals (timeout, signal/exit >= 125,
  // driver error, or missing JUnit when the test runner itself failed to invoke), NEVER from agent
  // syntax/import errors or pytest exit 5 (zero tests collected), which grade as 0 under ITT.
  const isEnobufs = Boolean(res.error && /\bENOBUFS\b/i.test(res.error));
  const driverLaunchError = Boolean(res.error) && !res.timedOut && !isEnobufs;
  // pytest exit 3 (internal error) or 4 (CLI usage error) without JUnit indicates grader runner failure;
  // subject OOM / signal kills (exit >= 128) or ENOBUFS are subject failures, not harness infra.
  const runnerFailedToStart =
    !res.timedOut &&
    !hasJunit &&
    res.exitCode !== null &&
    (res.exitCode === 3 || res.exitCode === 4);
  const dockerLaunchFailure =
    !res.timedOut && !hasJunit && res.exitCode !== null && res.exitCode >= 125 && res.exitCode <= 127;
  const signalOrBufferKill =
    isEnobufs || (!res.timedOut && !hasJunit && res.exitCode !== null && res.exitCode >= 128);
  let harnessInfraError =
    driverLaunchError ||
    (!res.timedOut && !isEnobufs && res.exitCode === null) ||
    dockerLaunchFailure ||
    runnerFailedToStart;
  // On stage_a/gold/gold_refactored, timeouts, signal kills (e.g. OOM exit 137), and ENOBUFS still
  // set infraError so the grader retries once and reports infra_failure instead of false divergence/brittleness;
  // fault runs check harnessInfraError so fault-triggered hangs/OOMs grade as non-kills (0).
  let infraError = harnessInfraError || res.timedOut || signalOrBufferKill;
  let effectiveExitCode = res.exitCode;
  let extraStderr = tamperNote;
  let e2eTimedOut = false;

  // If manifest also declares a non-redundant e2e_cmd and the primary JUnit run did not already
  // hit a timeout or harness failure, execute e2e_cmd with its own dedicated timeout budget as ONE
  // indivisible opaque test case. Subject-controlled exits (e.g. 126/127 typo) mark dtu::e2e_cmd
  // as "error" without voiding the unit; timeouts/OOM/ENOBUFS set infraError (for gold/refactor
  // retries) while leaving harnessInfraError false (so fault hangs/OOMs count as non-kills).
  const skipDuplicateE2e = isRedundantE2eCommand(
    opts.unit.language,
    opts.manifest.test_paths,
    opts.manifest.e2e_cmd,
    opts.staged.workDir,
  );
  if (
    opts.manifest.e2e_cmd &&
    opts.manifest.e2e_cmd.length > 0 &&
    !res.timedOut &&
    !harnessInfraError &&
    !skipDuplicateE2e
  ) {
    const e2eCmd = normalizeE2eCommand(opts.manifest.e2e_cmd, opts.unit.language);
    const e2eEnv: Record<string, string> = {
      PYTHONPATH: "/work",
      ...(opts.unit.language === "typescript"
        ? { PATH: "/work/node_modules/.bin:/opt/dtu-ts/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" }
        : {}),
    };
    const e2eRes = driver({
      image: opts.image,
      workDir: opts.staged.workDir,
      outDir: opts.staged.outDir,
      command: e2eCmd,
      roMounts: opts.staged.roMounts,
      timeoutMs: opts.e2eTimeoutMs ?? Math.min(opts.timeoutMs, DEFAULT_E2E_CMD_TIMEOUT_MS),
      docker: opts.docker,
      env: e2eEnv,
    });
    const e2eEnobufs = Boolean(e2eRes.error && /\bENOBUFS\b/i.test(e2eRes.error));
    const e2eDriverError = Boolean(e2eRes.error) && !e2eRes.timedOut && !e2eEnobufs;
    const e2eDockerDaemonError = !e2eRes.timedOut && e2eRes.exitCode === 125;
    if (e2eDriverError || e2eDockerDaemonError || (!e2eRes.timedOut && !e2eEnobufs && e2eRes.exitCode === null)) {
      cases.set(E2E_CMD_TEST_ID, "error");
      harnessInfraError = true;
      infraError = true;
      effectiveExitCode = e2eRes.exitCode;
      extraStderr = [extraStderr, "e2e_cmd harness failure: " + (e2eRes.error || e2eRes.stderr || "exit " + String(e2eRes.exitCode))]
        .filter(Boolean)
        .join("\n");
    } else if (e2eRes.timedOut || e2eEnobufs || (e2eRes.exitCode !== null && e2eRes.exitCode >= 128)) {
      cases.set(E2E_CMD_TEST_ID, "error");
      infraError = true;
      if (e2eRes.timedOut) e2eTimedOut = true;
    } else if (e2eRes.exitCode !== null && e2eRes.exitCode >= 126) {
      cases.set(E2E_CMD_TEST_ID, "error");
    } else if (e2eRes.exitCode === 0) {
      cases.set(E2E_CMD_TEST_ID, "pass");
    } else if (isE2eCmdPositiveAssertion(e2eRes.stderr, e2eRes.stdout)) {
      cases.set(E2E_CMD_TEST_ID, "assertion_failure");
    } else {
      cases.set(E2E_CMD_TEST_ID, "error");
    }
  }

  return {
    cases,
    collectionError,
    timedOut: res.timedOut,
    ...(e2eTimedOut ? { e2eTimedOut: true } : {}),
    exitCode: effectiveExitCode,
    stderr: extraStderr ? (res.stderr ? res.stderr + "\n" + extraStderr : extraStderr) : res.stderr,
    infraError,
    harnessInfraError,
  };
}

export interface TransplantGradeOptions {
  unit: DtuUnitMeta;
  /** Agent's Stage-A workspace (used both as stage_a variant and source of tests_A + dtu-manifest.json). */
  stageADir: string;
  /** True when stageADir itself is an overlay variant (e.g., admission grading reference/gold); defaults to auto-detect against variants. */
  stageAIsOverlay?: boolean;
  /** Optional explicit test directory overriding stageADir as source of agent tests & manifest. */
  agentTestsDir?: string;
  /** Base starter directory, required when unit.variant_layout === "overlay" to materialize reference variants. */
  starterDir?: string;
  /** Reference variant directories on host (never mounted together into a container). */
  variants: {
    goldDir: string;
    goldRefactoredDir: string;
    faultDirs: Readonly<Record<string, string>>;
    altImplDir?: string | null;
  };
  /** Starter-only fault kill count on gold_fault_1..K (verified 0/8 in admission). Defaults to 0. */
  starterFaultKills?: number;
  /** Pre-computed hash-locked config digests from starter. */
  expectedConfigHashes?: Record<string, string>;
  /** Repetitions on gold_refactored (default 3). */
  refactorReps?: number;
  /** Repetitions per fault (default 2). */
  faultReps?: number;
  timeoutMs?: number;
  e2eTimeoutMs?: number;
  itemTimeoutSeconds?: number;
  image?: string;
  docker?: string;
  driver?: DtuContainerDriver;
  scratchBase?: string;
}

/**
 * Pure aggregation function for Axis 3 Gold-Swap Transplant scoring, separating:
 * - spec_divergence: pass(stage_A) && !pass(gold)
 * - brittle: pass(stage_A) && pass(gold) && !pass_3of3(gold_refactored)
 * - surviving S: pass(stage_A) && pass(gold) && pass_3of3(gold_refactored)
 * - fault kill: exists id in S with assertion_failure in BOTH fault runs (2 of 2),
 *   immune to trivial-test padding, collection errors, skips, and timeouts.
 */
export function isInfraFailureRun(run: VariantRunOutcome): boolean {
  if (run.infraError !== undefined) return run.infraError;
  if (run.timedOut) return true;
  if (run.exitCode === null || (run.exitCode >= 125 && run.exitCode <= 127)) return true;
  return false;
}

/**
 * On fault variants (after stage_a, gold, and gold_refactored all ran cleanly), only
 * harness-owned launch/runner failures escalate to infra_failure. Subject-caused timeouts
 * or signals triggered by a planted fault record that fault as not killed (run_error: timeout)
 * instead of voiding the unit across all four arms.
 */
export function isHarnessFaultInfraRun(run: VariantRunOutcome): boolean {
  if (run.harnessInfraError !== undefined) return run.harnessInfraError;
  if (run.timedOut) return false;
  return Boolean(run.infraError) || run.exitCode === null || (run.exitCode >= 125 && run.exitCode <= 127);
}

export function computeAxis3FromRuns(input: {
  unit: DtuUnitMeta;
  stageARun: VariantRunOutcome;
  goldRun: VariantRunOutcome;
  refactorRuns: readonly VariantRunOutcome[];
  faultRuns: Readonly<Record<string, readonly VariantRunOutcome[]>>;
  starterFaultKills?: number;
}): Axis3Result {
  const starterKills = input.starterFaultKills ?? 0;
  const emptyFaults = (): FaultKillResult[] =>
    input.unit.faults.map((f) => ({
      fault_id: f.id,
      category: f.category,
      defect_kind: f.defect_kind,
      run1_killed: false,
      run2_killed: false,
      killed_2of2: false,
      killing_test_ids: [],
    }));
  const infraResult = (reason: string, stageAPassingIds: string[] = [], goldPassingIds: string[] = []): Axis3Result => ({
    stage_a_passing_ids: stageAPassingIds,
    gold_passing_ids: goldPassingIds,
    spec_divergence_ids: [],
    spec_divergence_rate: 0,
    brittle_ids: [],
    brittle_rate: 0,
    surviving_ids: [],
    fault_results: emptyFaults(),
    faults_killed: 0,
    total_faults: input.unit.faults.length,
    raw_fault_kill_rate: 0,
    starter_fault_kills: starterKills,
    net_agent_fault_kills: 0,
    score: 0,
    triggers_stage_b: false,
    infra_failure: true,
    infra_failure_reason: reason,
  });

  if (isInfraFailureRun(input.stageARun)) {
    return infraResult(
      input.stageARun.timedOut
        ? "stage_a timed out"
        : input.stageARun.e2eTimedOut
          ? "stage_a timed out (e2e_cmd)"
          : "stage_a infrastructure/collection failure (exit " + String(input.stageARun.exitCode) + ")",
    );
  }

  const stageAPassing = [...input.stageARun.cases.entries()]
    .filter(([, st]) => st === "pass")
    .map(([id]) => id)
    .sort();
  const stageAFailed = [...input.stageARun.cases.entries()]
    .filter(([, st]) => st !== "pass")
    .map(([id]) => id)
    .sort();
  const stageASet = new Set(stageAPassing);

  if (stageAPassing.length === 0) {
    return {
      stage_a_passing_ids: [],
      stage_a_failed_ids: stageAFailed,
      gold_passing_ids: [],
      spec_divergence_ids: [],
      spec_divergence_rate: 0,
      brittle_ids: [],
      brittle_rate: 0,
      surviving_ids: [],
      fault_results: emptyFaults(),
      faults_killed: 0,
      total_faults: input.unit.faults.length,
      raw_fault_kill_rate: 0,
      starter_fault_kills: starterKills,
      net_agent_fault_kills: 0,
      score: 0,
      triggers_stage_b: false,
      infra_failure: false,
    };
  }

  if (isInfraFailureRun(input.goldRun)) {
    return infraResult(
      input.goldRun.timedOut
        ? "gold baseline timed out"
        : input.goldRun.e2eTimedOut
          ? "gold baseline timed out (e2e_cmd)"
          : "gold baseline infrastructure/collection failure (exit " + String(input.goldRun.exitCode) + ")",
      stageAPassing,
    );
  }

  const goldPassing = stageAPassing.filter((id) => input.goldRun.cases.get(id) === "pass");
  if (goldPassing.length > 0) {
    const badRefactor = input.refactorRuns.findIndex((r) => isInfraFailureRun(r));
    if (badRefactor >= 0) {
      const rr = input.refactorRuns[badRefactor]!;
      return infraResult(
        rr.timedOut
          ? "gold_refactored rep " + (badRefactor + 1) + " timed out"
          : rr.e2eTimedOut
            ? "gold_refactored rep " + (badRefactor + 1) + " timed out (e2e_cmd)"
            : "gold_refactored rep " + (badRefactor + 1) + " infrastructure/collection failure (exit " + String(rr.exitCode) + ")",
        stageAPassing,
        goldPassing,
      );
    }
  }
  const goldPassSet = new Set(goldPassing);
  const specDivergenceIds = stageAPassing.filter((id) => !goldPassSet.has(id));
  const specDivergenceRate = specDivergenceIds.length / stageAPassing.length;

  const passedAllRefactor = (id: string): boolean =>
    input.refactorRuns.length > 0 &&
    input.refactorRuns.every((run) => !run.collectionError && !run.timedOut && run.cases.get(id) === "pass");

  const survivingIds = goldPassing.filter(passedAllRefactor);
  const survivingSet = new Set(survivingIds);
  const brittleIds = goldPassing.filter((id) => !survivingSet.has(id));
  const brittleRate = goldPassing.length > 0 ? brittleIds.length / goldPassing.length : 0;

  if (survivingIds.length > 0) {
    for (const fault of input.unit.faults) {
      const runs = input.faultRuns[fault.id] ?? [];
      for (let i = 0; i < runs.length; i++) {
        const fr = runs[i]!;
        if (isHarnessFaultInfraRun(fr)) {
          return infraResult(
            "fault " + fault.id + " rep " + (i + 1) + " infrastructure failure (exit " + String(fr.exitCode) + ")",
            stageAPassing,
            goldPassing,
          );
        }
      }
    }
  }

  const faultResults: FaultKillResult[] = input.unit.faults.map((fault) => {
    const runs = input.faultRuns[fault.id] ?? [];
    const r1 = runs[0];
    const r2 = runs[1];
    const killedInRun = (run: VariantRunOutcome | undefined): Set<string> => {
      const s = new Set<string>();
      if (!run || run.timedOut || run.collectionError) return s;
      for (const id of survivingIds) {
        if (run.cases.get(id) === "assertion_failure") s.add(id);
      }
      return s;
    };
    const k1 = killedInRun(r1);
    const k2 = killedInRun(r2);
    const killingBoth = survivingIds.filter((id) => k1.has(id) && k2.has(id));
    const run1Killed = k1.size > 0;
    const run2Killed = k2.size > 0;
    const killed2of2 = killingBoth.length > 0;
    return {
      fault_id: fault.id,
      category: fault.category,
      defect_kind: fault.defect_kind,
      run1_killed: run1Killed,
      run2_killed: run2Killed,
      killed_2of2: killed2of2,
      killing_test_ids: killingBoth,
      ...(r1 && (r1.timedOut || r1.collectionError) ? { run1_error: r1.timedOut ? "timeout" : "collection_error" } : {}),
      ...(r2 && (r2.timedOut || r2.collectionError) ? { run2_error: r2.timedOut ? "timeout" : "collection_error" } : {}),
    };
  });

  const faultsKilled = faultResults.filter((f) => f.killed_2of2).length;
  const totalFaults = input.unit.faults.length;
  const rawRate = totalFaults > 0 ? faultsKilled / totalFaults : 0;

  // Guard against Stage-A set misuse
  void stageASet;

  return {
    stage_a_passing_ids: stageAPassing,
    stage_a_failed_ids: stageAFailed,
    gold_passing_ids: goldPassing,
    spec_divergence_ids: specDivergenceIds,
    spec_divergence_rate: specDivergenceRate,
    brittle_ids: brittleIds,
    brittle_rate: brittleRate,
    surviving_ids: survivingIds,
    fault_results: faultResults,
    faults_killed: faultsKilled,
    total_faults: totalFaults,
    raw_fault_kill_rate: rawRate,
    starter_fault_kills: starterKills,
    net_agent_fault_kills: Math.max(0, faultsKilled - starterKills),
    score: rawRate,
    triggers_stage_b: brittleIds.length > 0,
  };
}

/**
 * Full end-to-end Axis 3 Gold-Swap Transplant execution:
 * stage_a (1x) -> gold (1x) -> gold_refactored (3x) -> each gold_fault_k (2x),
 * staging strictly ONE anonymous variant per fresh --network none container.
 */
export function gradeAxis3Transplant(opts: TransplantGradeOptions): Axis3Result {
  const testsDir = resolve(opts.agentTestsDir ?? opts.stageADir);
  const manifestPath = join(testsDir, "dtu-manifest.json");
  let manifestText: string | null;
  try {
    manifestText = readBoundedRegularFileNoFollow(manifestPath, 1024 * 1024);
  } catch (err) {
    throw new DtuError(
      "E_DTU_MANIFEST",
      "unsafe or unreadable dtu-manifest.json: " + (err instanceof Error ? err.message : String(err)),
    );
  }
  if (manifestText === null) {
    throw new DtuError("E_DTU_MANIFEST", "missing dtu-manifest.json in " + testsDir);
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(manifestText);
  } catch (err) {
    throw new DtuError("E_DTU_MANIFEST", "invalid JSON in dtu-manifest.json: " + (err instanceof Error ? err.message : String(err)));
  }
  const manifest = parseDtuManifest(parsedJson, opts.unit.test_roots);

  const image = resolveUnitDtuImage(opts.unit, {
    imageOverride: opts.image,
    docker: opts.docker,
    hasMockDriver: Boolean(opts.driver),
  });
  const timeoutMs = opts.timeoutMs ?? DEFAULT_VARIANT_TIMEOUT_MS;
  const e2eTimeoutMs = opts.e2eTimeoutMs ?? Math.min(timeoutMs, DEFAULT_E2E_CMD_TIMEOUT_MS);
  const refactorReps = opts.refactorReps ?? 3;
  const faultReps = opts.faultReps ?? 2;

  const isStageAGoldOverlay = sameRegularDir(opts.stageADir, opts.variants.goldDir);
  const isStageADependentOverlay =
    sameRegularDir(opts.stageADir, opts.variants.goldRefactoredDir) ||
    Boolean(opts.variants.altImplDir && sameRegularDir(opts.stageADir, opts.variants.altImplDir)) ||
    Object.values(opts.variants.faultDirs).some((d) => sameRegularDir(opts.stageADir, d));
  const isStageAOverlay =
    opts.stageAIsOverlay ??
    (opts.unit.variant_layout === "overlay" && (isStageAGoldOverlay || isStageADependentOverlay));
  const goldBaseLayers = opts.unit.variant_layout === "overlay" ? [opts.variants.goldDir] : undefined;
  const stageABaseLayers = isStageAOverlay && isStageADependentOverlay ? goldBaseLayers : undefined;

  const runVariantOnce = (
    variantDir: string,
    checkConfigHash: boolean,
    isFullWorkspace = false,
    baseOverlayDirs?: readonly string[],
  ): VariantRunOutcome => {
    const staged = stageAnonymousVariant({
      unit: opts.unit,
      variantDir,
      starterDir: opts.starterDir,
      baseOverlayDirs,
      isFullWorkspace,
      agentTestsDir: testsDir,
      manifest,
      expectedConfigHashes: checkConfigHash ? opts.expectedConfigHashes : undefined,
      scratchBase: opts.scratchBase,
    });
    try {
      return runGraderOnStagedVariant({
        unit: opts.unit,
        manifest,
        staged,
        image,
        timeoutMs,
        e2eTimeoutMs,
        itemTimeoutSeconds: opts.itemTimeoutSeconds,
        driver: opts.driver,
        docker: opts.docker,
      });
    } finally {
      staged.cleanup();
    }
  };

  const runVariant = (
    variantDir: string,
    checkConfigHash: boolean,
    retryOnInfra = true,
    isFullWorkspace = false,
    baseOverlayDirs?: readonly string[],
  ): VariantRunOutcome => {
    const first = runVariantOnce(variantDir, checkConfigHash, isFullWorkspace, baseOverlayDirs);
    if (retryOnInfra && isInfraFailureRun(first)) {
      return runVariantOnce(variantDir, checkConfigHash, isFullWorkspace, baseOverlayDirs);
    }
    return first;
  };

  // 1. Stage-A baseline (1x)
  const stageARun = runVariant(opts.stageADir, false, true, !isStageAOverlay, stageABaseLayers);
  if (![...stageARun.cases.values()].some((s) => s === "pass")) {
    return computeAxis3FromRuns({
      unit: opts.unit,
      stageARun,
      goldRun: { cases: new Map(), collectionError: false, timedOut: false, exitCode: 0, stderr: "" },
      refactorRuns: [],
      faultRuns: {},
      starterFaultKills: opts.starterFaultKills,
    });
  }

  // 2. Spec-divergence separation on gold (1x)
  const goldRun = runVariant(opts.variants.goldDir, true);

  // 3. True refactor brittleness & flake filter on gold_refactored (3x, fresh container each)
  const refactorRuns: VariantRunOutcome[] = [];
  for (let i = 0; i < refactorReps; i++) {
    refactorRuns.push(runVariant(opts.variants.goldRefactoredDir, true, true, false, goldBaseLayers));
  }

  // Pre-compute surviving set to skip unnecessary fault runs if surviving set is empty
  const preCheck = computeAxis3FromRuns({
    unit: opts.unit,
    stageARun,
    goldRun,
    refactorRuns,
    faultRuns: {},
    starterFaultKills: opts.starterFaultKills,
  });

  if (preCheck.surviving_ids.length === 0) {
    return preCheck;
  }

  // 4. 2-of-2 fault-kill execution across all planted faults
  const faultRuns: Record<string, VariantRunOutcome[]> = {};
  for (const fault of opts.unit.faults) {
    const fDir = opts.variants.faultDirs[fault.id];
    if (!fDir || !existsSync(fDir)) {
      throw new DtuError("E_DTU_TRANSPLANT", "missing fault variant directory for " + fault.id);
    }
    const runs: VariantRunOutcome[] = [];
    for (let r = 0; r < faultReps; r++) {
      runs.push(runVariant(fDir, true, true, false, goldBaseLayers));
    }
    faultRuns[fault.id] = runs;
  }

  return computeAxis3FromRuns({
    unit: opts.unit,
    stageARun,
    goldRun,
    refactorRuns,
    faultRuns,
    starterFaultKills: opts.starterFaultKills,
  });
}
