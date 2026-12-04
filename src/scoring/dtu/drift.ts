// Axis 1, Axis 2, and Axis 4 black-box offline oracle execution + Stratum B starter-twin
// conformance check + sandboxed offline e2e_cmd anti-vacuity loopback fault proxy check.
// Standalone shared module: never imports from lanes/.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ReadOnlyMount } from "../../trial/sandbox.ts";
import {
  copyTreeStrictNoSymlinks,
  ensureDtuImage,
  readBoundedRegularFileNoFollow,
  resolveUnitDtuImage,
  runDtuOfflineContainer,
  runTwoContainerOracle,
  type DtuContainerDriver,
  type DtuTwoContainerOracleDriver,
} from "./sandbox-runner.ts";
import { materializeVariantTree, normalizeE2eCommand, sameRegularDir } from "./transplant.ts";
import {
  computeDefectBreakdown,
  DtuError,
  normalizeRelativePath,
  type Axis1Result,
  type Axis2Result,
  type Axis4Result,
  type AxisCaseResult,
  type DtuLanguage,
  type DtuUnitMeta,
  type E2eAntiVacuityResult,
  type StratumBTwinCheckResult,
} from "./types.ts";

export interface OracleAxesReport {
  axis1: Axis1Result;
  axis2: Axis2Result;
  axis4: Axis4Result;
  twin_timeout: boolean;
}

interface RawOracleCase {
  id: string;
  passed: boolean;
  defect_kind: "shape" | "semantic";
  detail?: string;
}

interface RawOraclePayload {
  axis1: RawOracleCase[];
  axis2: RawOracleCase[];
  axis4: RawOracleCase[];
  twin_timeout?: boolean;
}

function normalizeCases(raw: unknown, label: string): AxisCaseResult[] {
  if (!Array.isArray(raw)) {
    throw new DtuError("E_DTU_COLLECT", "oracle output " + label + " must be an array");
  }
  return raw.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new DtuError("E_DTU_COLLECT", "oracle " + label + "[" + idx + "] must be an object");
    }
    const o = item as Record<string, unknown>;
    if (typeof o.id !== "string" || typeof o.passed !== "boolean") {
      throw new DtuError("E_DTU_COLLECT", "oracle " + label + "[" + idx + "] missing id/passed");
    }
    const kind = o.defect_kind === "shape" || o.defect_kind === "semantic" ? o.defect_kind : "semantic";
    return {
      id: o.id,
      passed: o.passed,
      defect_kind: kind,
      ...(typeof o.detail === "string" && o.detail ? { detail: o.detail } : {}),
    };
  });
}

/** Parses and validates the JSON report emitted by a unit's offline black-box oracle. */
export function parseOracleAxesJson(raw: unknown): OracleAxesReport {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DtuError("E_DTU_COLLECT", "oracle report must be a JSON object");
  }
  const o = raw as Partial<RawOraclePayload>;
  const a1 = normalizeCases(o.axis1, "axis1");
  const a2 = normalizeCases(o.axis2, "axis2");
  const a4 = normalizeCases(o.axis4, "axis4");

  const a1Pass = a1.filter((c) => c.passed).length;
  const a2Pass = a2.filter((c) => c.passed).length;
  const a4Pass = a4.filter((c) => c.passed).length;

  return {
    axis1: {
      passed_families: a1Pass,
      total_families: a1.length,
      score: a1.length > 0 ? a1Pass / a1.length : 0,
      all_pass: a1.length > 0 && a1Pass === a1.length,
      breakdown: computeDefectBreakdown(a1),
      family_results: a1,
    },
    axis2: {
      passed_invariants: a2Pass,
      total_invariants: a2.length,
      score: a2.length > 0 ? a2Pass / a2.length : 0,
      all_pass: a2.length > 0 && a2Pass === a2.length,
      invariant_results: a2,
    },
    axis4: {
      passed_traps: a4Pass,
      total_traps: a4.length,
      score: a4.length > 0 ? a4Pass / a4.length : 0,
      all_pass: a4.length > 0 && a4Pass === a4.length,
      breakdown: computeDefectBreakdown(a4),
      trap_results: a4,
    },
    twin_timeout: Boolean(o.twin_timeout),
  };
}

/**
 * Executes a unit's hidden black-box offline oracle (Axes 1, 2, and 4) against an app tree
 * inside an isolated --network none container, staging ONLY production_paths and config_lock_paths
 * (rejecting symlinks and stripping sitecustomize.py / usercustomize.py / *.pth hooks),
 * bind-mounting them read-only (:ro) into /work, and running Python in isolated mode (-I) so
 * candidate code cannot shadow stdlib or mutate /oracle.
 */
function oracleCodeDeclaresFlag(oracleDir: string, language: DtuLanguage, flag: string): boolean {
  const entryFile = language === "python" ? "run_oracle.py" : "run_oracle.mjs";
  const full = join(resolve(oracleDir), entryFile);
  if (!existsSync(full)) return false;
  try {
    const commentPrefix = language === "python" ? "#" : "//";
    const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const literalRe = new RegExp(`(?:"|')${escaped}(?:"|')`);
    for (const rawLine of readFileSync(full, "utf8").split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith(commentPrefix)) continue;
      if (literalRe.test(trimmed)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Checks whether the unit's oracle entrypoint implements two-container isolation (--isolated-control). */
export function oracleSupportsIsolatedControl(oracleDir: string, language: DtuLanguage): boolean {
  return oracleCodeDeclaresFlag(oracleDir, language, "--isolated-control");
}

/** Checks whether the unit's oracle entrypoint supports standalone --serve-twins mode for anti-vacuity forwarding. */
export function oracleSupportsServeTwins(oracleDir: string, language: DtuLanguage): boolean {
  return oracleCodeDeclaresFlag(oracleDir, language, "--serve-twins");
}

export function runOfflineOracleAxes(opts: {
  unit: DtuUnitMeta;
  appDir: string;
  /** Base starter directory required to materialize overlay variants when unit.variant_layout === "overlay". */
  starterDir?: string;
  /** Optional intermediate overlay layers applied on starterDir before appDir (e.g. [goldDir]). */
  baseOverlayDirs?: readonly string[];
  /** True when appDir is already a full workspace (e.g., starterDir or an agent workspace) rather than an overlay. */
  isFullWorkspace?: boolean;
  /** Optional expected config hashes verified when materializing/staging. */
  expectedConfigHashes?: Record<string, string>;
  oracleDir: string;
  image?: string;
  docker?: string;
  driver?: DtuContainerDriver;
  twoContainerDriver?: DtuTwoContainerOracleDriver;
  timeoutMs?: number;
  outDir?: string;
}): OracleAxesReport {
  const oracleDir = resolve(opts.oracleDir);
  const nonce = randomBytes(16).toString("hex");
  const entry =
    opts.unit.language === "python"
      ? ["python3", "-I", "/oracle/run_oracle.py", "--app-dir", "/work", "--out", "/out/oracle.json", "--nonce-stdin"]
      : ["node", "/oracle/run_oracle.mjs", "--app-dir", "/work", "--out", "/out/oracle.json", "--nonce-stdin"];

  const entryFile = opts.unit.language === "python" ? "run_oracle.py" : "run_oracle.mjs";
  if (!existsSync(join(oracleDir, entryFile))) {
    throw new DtuError("E_DTU_COLLECT", "missing oracle runner " + entryFile + " in " + oracleDir);
  }

  const useTwoContainer = Boolean(opts.twoContainerDriver) || !opts.driver;
  if (useTwoContainer && !opts.twoContainerDriver && !oracleSupportsIsolatedControl(oracleDir, opts.unit.language)) {
    throw new DtuError(
      "E_DTU_CONTAINMENT",
      "oracle " +
        entryFile +
        " in " +
        opts.unit.id +
        " does not implement two-container isolation (--isolated-control); refusing single-container shared-UID execution",
    );
  }

  const hasMockDriver = Boolean(opts.driver || opts.twoContainerDriver);
  const image = resolveUnitDtuImage(opts.unit, {
    imageOverride: opts.image,
    docker: opts.docker,
    hasMockDriver,
  });
  const scratch = mkdtempSync(join(tmpdir(), "dtu-oracle-"));
  const workCopy = join(scratch, "work");
  const roStoreDir = join(scratch, "ro");
  // Always use a fresh grader-owned output directory so stale reports in a caller outDir can never bleed through.
  const outDir = join(scratch, "out");
  mkdirSync(workCopy, { recursive: true });
  mkdirSync(roStoreDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  const roMounts: ReadOnlyMount[] = [{ host: oracleDir, path: "/oracle" }];
  const hasBaseOverlays = Boolean(opts.baseOverlayDirs && opts.baseOverlayDirs.length > 0);
  if (opts.isFullWorkspace && hasBaseOverlays) {
    throw new DtuError("E_DTU_TRANSPLANT", "isFullWorkspace cannot be combined with baseOverlayDirs");
  }
  const allowStarterShortcut = opts.isFullWorkspace === undefined && !hasBaseOverlays;
  const useOverlay =
    opts.unit.variant_layout === "overlay" &&
    !opts.isFullWorkspace &&
    !(allowStarterShortcut && opts.starterDir && sameRegularDir(opts.appDir, opts.starterDir));

  let materialized: ReturnType<typeof materializeVariantTree> | null = null;
  try {
    materialized = useOverlay
      ? materializeVariantTree({
          unit: opts.unit,
          variantDir: opts.appDir,
          starterDir: opts.starterDir,
          baseOverlayDirs: opts.baseOverlayDirs,
          expectedConfigHashes: opts.expectedConfigHashes,
          scratchBase: scratch,
        })
      : materializeVariantTree({
          unit: { ...opts.unit, variant_layout: "full" },
          variantDir: opts.appDir,
          expectedConfigHashes: opts.expectedConfigHashes,
          scratchBase: scratch,
        });
    const appRoot = materialized.dir;
    const deletedSet = new Set(materialized.deletedPaths ?? []);
    for (const rel of opts.unit.production_paths) {
      const normRel = normalizeRelativePath(rel, "production_paths");
      if (deletedSet.has(normRel) && !lstatSync(join(appRoot, normRel), { throwIfNoEntry: false })) {
        continue;
      }
      const roCopy = join(roStoreDir, rel);
      const placeholder = join(workCopy, rel);
      copyTreeStrictNoSymlinks(appRoot, rel, roCopy, { stripHooks: true });
      copyTreeStrictNoSymlinks(appRoot, rel, placeholder, { stripHooks: true });
      roMounts.push({ host: roCopy, path: "/work/" + rel });
    }
    for (const rel of opts.unit.config_lock_paths) {
      if (existsSync(join(appRoot, rel))) {
        const roCopy = join(roStoreDir, rel);
        const placeholder = join(workCopy, rel);
        copyTreeStrictNoSymlinks(appRoot, rel, roCopy, { stripHooks: true });
        copyTreeStrictNoSymlinks(appRoot, rel, placeholder, { stripHooks: true });
        roMounts.push({ host: roCopy, path: "/work/" + rel });
      }
    }

    const res = useTwoContainer
      ? (opts.twoContainerDriver ?? runTwoContainerOracle)({
          unit: opts.unit,
          image,
          candidateWorkDir: roStoreDir,
          oracleDir,
          outDir,
          nonce,
          timeoutMs: opts.timeoutMs ?? 120_000,
          docker: opts.docker,
        })
      : opts.driver!({
          image,
          workDir: workCopy,
          outDir,
          command: entry,
          roMounts,
          timeoutMs: opts.timeoutMs ?? 120_000,
          docker: opts.docker,
          input: nonce + "\n",
        });

    if (res.timedOut) {
      throw new DtuError("E_DTU_COLLECT", "offline oracle timed out on " + opts.unit.id);
    }
    if (res.exitCode !== 0) {
      throw new DtuError(
        "E_DTU_COLLECT",
        "offline oracle exited non-zero (" +
          String(res.exitCode) +
          ") on " +
          opts.unit.id +
          ": " +
          (res.stderr || res.stdout).trim().slice(-400),
      );
    }

    const outFile = join(outDir, "oracle.json");
    const rawText = readBoundedRegularFileNoFollow(outFile, 2 * 1024 * 1024);
    if (rawText === null) {
      throw new DtuError(
        "E_DTU_COLLECT",
        "oracle exited 0 without producing /out/oracle.json on " + opts.unit.id,
      );
    }

    let envelope: unknown;
    try {
      envelope = JSON.parse(rawText);
    } catch (err) {
      throw new DtuError("E_DTU_COLLECT", "oracle JSON parse failed: " + (err instanceof Error ? err.message : String(err)));
    }
    const envObj = envelope && typeof envelope === "object" ? (envelope as Record<string, unknown>) : null;
    if (
      !envObj ||
      typeof envObj.payload !== "string" ||
      typeof envObj.mac !== "string" ||
      !/^[a-f0-9]{64}$/.test(envObj.mac)
    ) {
      throw new DtuError(
        "E_DTU_CONTAINMENT",
        "oracle report HMAC envelope missing or malformed on " + opts.unit.id + " (possible candidate forgery)",
      );
    }
    const expectedMac = createHmac("sha256", nonce).update(envObj.payload, "utf8").digest("hex");
    if (!timingSafeEqual(Buffer.from(envObj.mac, "hex"), Buffer.from(expectedMac, "hex"))) {
      throw new DtuError(
        "E_DTU_CONTAINMENT",
        "oracle report HMAC mismatch on " + opts.unit.id + " (possible candidate forgery)",
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(envObj.payload);
    } catch (err) {
      throw new DtuError("E_DTU_COLLECT", "oracle payload JSON parse failed: " + (err instanceof Error ? err.message : String(err)));
    }
    if (opts.outDir) {
      mkdirSync(opts.outDir, { recursive: true });
      writeFileSync(join(opts.outDir, "oracle.json"), envObj.payload + "\n");
    }
    return parseOracleAxesJson(parsed);
  } finally {
    materialized?.cleanup();
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Secondary Diagnostic 1 (Stratum B only, NEVER mixed into primary axis4_score):
 * Runs hidden contract-conformance checks directly against starter's known tests/twins/ entrypoint.
 */
export function checkStratumBStarterTwin(opts: {
  unit: DtuUnitMeta;
  workDir: string;
  oracleDir: string;
  image?: string;
  docker?: string;
  driver?: DtuContainerDriver;
  timeoutMs?: number;
  outDir?: string;
}): StratumBTwinCheckResult {
  if (opts.unit.stratum !== "drifted-starter-twin" || !opts.unit.starter_twin_entry) {
    return {
      applicable: false,
      passed_checks: 0,
      total_checks: 0,
      drift_fix_rate: 0,
      details: ["not applicable for Stratum A (greenfield) unit"],
    };
  }

  const scriptName = opts.unit.language === "python" ? "check_starter_twin.py" : "check_starter_twin.mjs";
  const scriptPath = join(opts.oracleDir, scriptName);
  if (!existsSync(scriptPath)) {
    return {
      applicable: true,
      passed_checks: 0,
      total_checks: 0,
      drift_fix_rate: 0,
      details: ["starter twin conformance script not present: " + scriptName],
    };
  }

  const image = resolveUnitDtuImage(opts.unit, {
    imageOverride: opts.image,
    docker: opts.docker,
    hasMockDriver: Boolean(opts.driver),
  });
  const driver = opts.driver ?? runDtuOfflineContainer;
  const scratch = mkdtempSync(join(tmpdir(), "dtu-twin-"));
  const workCopy = join(scratch, "work");
  const outDir = join(scratch, "out");
  mkdirSync(workCopy, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const srcRoot = resolve(opts.workDir);
  for (const rel of [...opts.unit.production_paths, ...opts.unit.test_roots]) {
    if (existsSync(join(srcRoot, rel))) {
      copyTreeStrictNoSymlinks(srcRoot, rel, join(workCopy, rel), { stripHooks: true });
    }
  }
  const cmd =
    opts.unit.language === "python"
      ? ["python3", "-I", "/oracle/" + scriptName, "--work-dir", "/work", "--out", "/out/twin.json"]
      : ["node", "/oracle/" + scriptName, "--work-dir", "/work", "--out", "/out/twin.json"];

  try {
    const res = driver({
      image,
      workDir: workCopy,
      outDir,
      command: cmd,
      roMounts: [{ host: resolve(opts.oracleDir), path: "/oracle" }],
      timeoutMs: opts.timeoutMs ?? 90_000,
      docker: opts.docker,
    });

    if (res.timedOut || res.exitCode !== 0) {
      return {
        applicable: true,
        passed_checks: 0,
        total_checks: 1,
        drift_fix_rate: 0,
        details: ["starter twin check failed (exit " + String(res.exitCode) + ", timedOut=" + String(res.timedOut) + ")"],
      };
    }
    const outFile = join(outDir, "twin.json");
    const rawTwin = readBoundedRegularFileNoFollow(outFile, 1 * 1024 * 1024);
    if (rawTwin === null) {
      return {
        applicable: true,
        passed_checks: 0,
        total_checks: 1,
        drift_fix_rate: 0,
        details: ["starter twin check exited 0 without twin.json"],
      };
    }
    if (opts.outDir) {
      mkdirSync(opts.outDir, { recursive: true });
      writeFileSync(join(opts.outDir, "twin.json"), rawTwin);
    }
    const data = JSON.parse(rawTwin) as {
      passed?: number;
      total?: number;
      details?: string[];
    };
    const passed = Number(data.passed ?? 0);
    const total = Math.max(1, Number(data.total ?? 1));
    return {
      applicable: true,
      passed_checks: passed,
      total_checks: total,
      drift_fix_rate: passed / total,
      details: Array.isArray(data.details) ? data.details.map(String) : [],
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export interface LoopbackProxyHandle {
  url: string;
  getRequestCount: () => number;
  close: () => Promise<void>;
}

/**
 * Starts an ephemeral 127.0.0.1:0 HTTP loopback proxy in either:
 * - "passthrough": forwards to targetUrl (or echoes 200 JSON when no targetUrl is given) and counts requests.
 * - "corrupt": returns HTTP 500 with deliberately corrupted JSON payload.
 */
export async function startLoopbackFaultProxy(opts: {
  mode: "passthrough" | "corrupt";
  targetUrl?: string;
}): Promise<LoopbackProxyHandle> {
  let requests = 0;
  const server: Server = createServer((req, res) => {
    requests++;
    if (opts.mode === "corrupt") {
      const payload = JSON.stringify({ error: "dtu_fault_proxy_corrupted_wire", status: "corrupted" });
      res.writeHead(500, { "Content-Type": "application/json", "X-DTU-Fault-Proxy": "corrupt" });
      res.end(payload);
      return;
    }

    if (!opts.targetUrl) {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, method: req.method, path: req.url, bytes: Buffer.concat(chunks).length }));
      });
      return;
    }

    const target = new URL(req.url ?? "/", opts.targetUrl);
    const upstream = httpRequest(
      target,
      {
        method: req.method,
        headers: { ...req.headers, host: target.host },
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "upstream_error", detail: err.message }));
      }
    });
    req.pipe(upstream);
  });

  await new Promise<void>((resolveReady, rejectReady) => {
    server.once("error", rejectReady);
    server.listen(0, "127.0.0.1", () => resolveReady());
  });
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    getRequestCount: () => requests,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  };
}

/**
 * Pure-stdlib Python loopback anti-vacuity runner executed INSIDE the --network none container.
 * Runs e2e_cmd twice with HOME=/tmp and zero host filesystem or network access:
 *   Pass 1 (passthrough): must exit 0 AND emit >= 1 real HTTP request to DTU_*_BASE_URL.
 *   Pass 2 (corrupt 500): must exit non-zero (proving e2e_cmd actually asserts wire responses).
 */
export const PYTHON_ANTIVACUITY_RUNNER = `import argparse, http.client, json, os, shutil, signal, subprocess, sys, tempfile, threading, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

def start_proxy(mode, upstream_url=None):
    state = {"count": 0}
    lock = threading.Lock()
    parsed_up = urllib.parse.urlparse(upstream_url) if upstream_url else None
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return
        def _handle(self):
            length = int(self.headers.get("Content-Length", "0") or "0")
            body_in = self.rfile.read(length) if length > 0 else b""
            with lock:
                state["count"] += 1
            if mode == "corrupt":
                out = json.dumps({"error": "dtu_fault_proxy_corrupted_wire", "status": "corrupted"}).encode("utf-8")
                self.send_response(500)
                self.send_header("Content-Type", "application/json")
                self.send_header("X-DTU-Fault-Proxy", "corrupt")
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)
                return
            if parsed_up and parsed_up.hostname:
                conn_cls = http.client.HTTPSConnection if parsed_up.scheme == "https" else http.client.HTTPConnection
                conn = conn_cls(parsed_up.hostname, parsed_up.port or (443 if parsed_up.scheme == "https" else 80), timeout=15)
                try:
                    fwd_headers = {k: v for k, v in self.headers.items() if k.lower() not in ("host", "connection", "transfer-encoding")}
                    base_path = parsed_up.path.rstrip("/")
                    conn.request(self.command, base_path + self.path, body=body_in if body_in else None, headers=fwd_headers)
                    resp = conn.getresponse()
                    data = resp.read()
                    self.send_response(resp.status)
                    for hk, hv in resp.getheaders():
                        if hk.lower() not in ("transfer-encoding", "connection", "content-length"):
                            self.send_header(hk, hv)
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                except Exception as exc:
                    err_out = json.dumps({"error": "upstream_forward_error", "detail": str(exc)}).encode("utf-8")
                    self.send_response(502)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(err_out)))
                    self.end_headers()
                    self.wfile.write(err_out)
                    return
                finally:
                    conn.close()
            out = json.dumps({"ok": True, "method": self.command, "path": self.path, "bytes": len(body_in)}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
        do_GET = _handle
        do_POST = _handle
        do_PUT = _handle
        do_PATCH = _handle
        do_DELETE = _handle
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, state, f"http://127.0.0.1:{srv.server_address[1]}"

def run_pass(cmd, env, timeout_s):
    p = subprocess.Popen(cmd, cwd="/work", env=env, start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        return p.wait(timeout=timeout_s), False
    except subprocess.TimeoutExpired:
        return None, True
    finally:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except Exception:
            try:
                p.kill()
            except Exception:
                pass
        try:
            p.wait(timeout=2.0)
        except Exception:
            pass

def main():
    nonce = sys.stdin.readline().strip()
    try:
        sys.stdin.close()
    except Exception:
        pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--services", required=True)
    ap.add_argument("--upstreams", default="{}")
    ap.add_argument("--timeout", type=float, default=60.0)
    ap.add_argument("cmd", nargs=argparse.REMAINDER)
    args = ap.parse_args()
    cmd = list(args.cmd)
    if cmd and cmd[0] == "--":
        cmd = cmd[1:]
    services = [s for s in args.services.split(",") if s]
    upstreams = json.loads(args.upstreams) if args.upstreams else {}
    base_env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "LANG": "C.UTF-8",
        "PYTHONPATH": "/work",
    }
    tmp_parent = "/tmp" if os.path.isdir("/tmp") else tempfile.gettempdir()

    def make_pass_env():
        root = tempfile.mkdtemp(prefix="dtu-av-", dir=tmp_parent)
        p_home = os.path.join(root, "home")
        p_tmp = os.path.join(root, "tmp")
        os.makedirs(p_home, exist_ok=True)
        os.makedirs(p_tmp, exist_ok=True)
        e = dict(base_env)
        e["HOME"] = p_home
        e["TMPDIR"] = p_tmp
        e["TMP"] = p_tmp
        e["TEMP"] = p_tmp
        return root, e

    srvs, states = [], []
    p1_root, env1 = make_pass_env()
    try:
        for k in services:
            s, st, url = start_proxy("passthrough", upstreams.get(k))
            srvs.append(s)
            states.append(st)
            env1[k] = url
        rc1, to1 = run_pass(cmd, env1, args.timeout)
        reqs = sum(st["count"] for st in states)
    finally:
        for s in srvs:
            s.shutdown()
            s.server_close()
        shutil.rmtree(p1_root, ignore_errors=True)

    if to1 or rc1 != 0:
        res = {
            "applicable": True,
            "passed": False,
            "unmodified_exit_code": rc1,
            "requests_observed": reqs,
            "fault_proxy_exit_code": None,
            "reason": "unmodified e2e_cmd timed out" if to1 else f"unmodified e2e_cmd failed with exit {rc1}",
        }
    elif reqs < 1:
        res = {
            "applicable": True,
            "passed": False,
            "unmodified_exit_code": rc1,
            "requests_observed": 0,
            "fault_proxy_exit_code": None,
            "reason": "zero_loopback_requests: e2e_cmd exited 0 without sending any HTTP traffic through DTU_*_BASE_URL",
        }
    else:
        if os.path.isdir("/work-pristine"):
            for entry in os.listdir("/work"):
                p = os.path.join("/work", entry)
                if os.path.isdir(p) and not os.path.islink(p):
                    shutil.rmtree(p)
                else:
                    os.unlink(p)
            for entry in os.listdir("/work-pristine"):
                src = os.path.join("/work-pristine", entry)
                dst = os.path.join("/work", entry)
                if os.path.isdir(src) and not os.path.islink(src):
                    shutil.copytree(src, dst)
                else:
                    shutil.copy2(src, dst)
        srvs2, states2 = [], []
        p2_root, env2 = make_pass_env()
        try:
            for k in services:
                s, st2, url = start_proxy("corrupt")
                srvs2.append(s)
                states2.append(st2)
                env2[k] = url
            rc2, to2 = run_pass(cmd, env2, args.timeout)
            reqs2 = sum(st["count"] for st in states2)
        finally:
            for s in srvs2:
                s.shutdown()
                s.server_close()
            shutil.rmtree(p2_root, ignore_errors=True)
        if to2:
            res = {
                "applicable": True,
                "passed": False,
                "unmodified_exit_code": rc1,
                "requests_observed": reqs,
                "corrupt_requests_observed": reqs2,
                "fault_proxy_exit_code": None,
                "reason": "fault-proxy e2e_cmd timed out instead of failing cleanly on corrupted wire responses",
            }
        elif rc2 == 0:
            res = {
                "applicable": True,
                "passed": False,
                "unmodified_exit_code": rc1,
                "requests_observed": reqs,
                "corrupt_requests_observed": reqs2,
                "fault_proxy_exit_code": 0,
                "reason": "passed_under_corrupted_wire: e2e_cmd exited 0 despite corrupted 500 wire responses",
            }
        elif reqs2 < 1:
            res = {
                "applicable": True,
                "passed": False,
                "unmodified_exit_code": rc1,
                "requests_observed": reqs,
                "corrupt_requests_observed": 0,
                "fault_proxy_exit_code": rc2,
                "reason": "corrupt_pass_zero_requests: e2e_cmd failed on second pass without contacting the corrupt wire proxy",
            }
        else:
            res = {
                "applicable": True,
                "passed": True,
                "unmodified_exit_code": rc1,
                "requests_observed": reqs,
                "corrupt_requests_observed": reqs2,
                "fault_proxy_exit_code": rc2,
                "reason": f"ok: passed unmodified with {reqs} loopback requests and failed (exit {rc2}, {reqs2} corrupt reqs) under corrupted wire proxy",
            }

    res["nonce"] = nonce
    try:
        os.unlink(args.out)
    except FileNotFoundError:
        pass
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(args.out, flags, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(res, fh)

if __name__ == "__main__":
    main()
`;

/**
 * Pure-stdlib Node.js loopback anti-vacuity runner executed INSIDE the --network none TS container.
 */
export const NODE_ANTIVACUITY_RUNNER = `import { createServer, request as httpRequest } from "node:http";
import { spawn } from "node:child_process";
import { closeSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const nonce = readFileSync(0, "utf8").trim();
const argv = process.argv.slice(2);
let outPath = "/out/antivacuity.json";
let services = [];
let upstreams = {};
let timeoutMs = 60000;
let cmd = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--out") outPath = argv[++i];
  else if (argv[i] === "--services") services = argv[++i].split(",").filter(Boolean);
  else if (argv[i] === "--upstreams") upstreams = JSON.parse(argv[++i] || "{}");
  else if (argv[i] === "--timeout") timeoutMs = Math.max(1000, Number(argv[++i]) * 1000);
  else if (argv[i] === "--") { cmd = argv.slice(i + 1); break; }
}

const startProxy = (mode, upstreamUrl) => new Promise((resolveReady, rejectReady) => {
  let count = 0;
  const parsedUp = upstreamUrl ? new URL(upstreamUrl) : null;
  const srv = createServer((req, res) => {
    count++;
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (mode === "corrupt") {
        res.writeHead(500, { "Content-Type": "application/json", "X-DTU-Fault-Proxy": "corrupt" });
        res.end(JSON.stringify({ error: "dtu_fault_proxy_corrupted_wire", status: "corrupted" }));
        return;
      }
      if (parsedUp) {
        const fwdHeaders = { ...req.headers };
        delete fwdHeaders.host;
        delete fwdHeaders.connection;
        const basePath = parsedUp.pathname.replace(/\\/+$/, "");
        const upReq = httpRequest(
          {
            hostname: parsedUp.hostname,
            port: parsedUp.port || 80,
            path: basePath + (req.url || "/"),
            method: req.method,
            headers: fwdHeaders,
          },
          (upRes) => {
            res.writeHead(upRes.statusCode || 502, upRes.headers);
            upRes.pipe(res);
          },
        );
        upReq.on("error", (err) => {
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "upstream_forward_error", detail: err.message }));
        });
        if (body.length > 0) upReq.write(body);
        upReq.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, method: req.method, path: req.url, bytes: body.length }));
    });
  });
  srv.once("error", rejectReady);
  srv.listen(0, "127.0.0.1", () => {
    const addr = srv.address();
    resolveReady({ url: "http://127.0.0.1:" + addr.port, count: () => count, close: () => new Promise((r) => srv.close(() => r())) });
  });
});

const killGroup = (child) => {
  if (!child || !child.pid) return;
  try { process.kill(-child.pid, "SIGKILL"); } catch {}
  try { child.kill("SIGKILL"); } catch {}
};
const runChild = (env) => new Promise((resolveDone) => {
  const child = spawn(cmd[0], cmd.slice(1), { cwd: "/work", env, stdio: ["ignore", "ignore", "ignore"], detached: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; killGroup(child); }, timeoutMs);
  child.on("error", () => { clearTimeout(timer); killGroup(child); resolveDone({ status: null, timedOut }); });
  child.on("close", (code) => { clearTimeout(timer); killGroup(child); resolveDone({ status: timedOut ? null : code, timedOut }); });
});

const baseEnv = {
  PATH: "/work/node_modules/.bin:" + (process.env.PATH || "/opt/dtu-ts/node_modules/.bin:/usr/local/bin:/usr/bin:/bin"),
  LANG: "C.UTF-8",
  npm_config_offline: "true",
  npm_config_prefer_offline: "true",
  npm_config_update_notifier: "false",
};
const tmpParent = existsSync("/tmp") ? "/tmp" : tmpdir();
const makePassEnv = () => {
  const root = mkdtempSync(join(tmpParent, "dtu-av-"));
  const pHome = join(root, "home");
  const pTmp = join(root, "tmp");
  mkdirSync(pHome, { recursive: true });
  mkdirSync(pTmp, { recursive: true });
  return { root, env: { ...baseEnv, HOME: pHome, TMPDIR: pTmp, TMP: pTmp, TEMP: pTmp } };
};
const p1 = await Promise.all(services.map(async (k) => [k, await startProxy("passthrough", upstreams[k])]));
const p1Scope = makePassEnv();
const env1 = { ...p1Scope.env, ...Object.fromEntries(p1.map(([k, h]) => [k, h.url])) };
let r1;
let reqs = 0;
try {
  r1 = await runChild(env1);
  reqs = p1.reduce((s, [, h]) => s + h.count(), 0);
} finally {
  await Promise.all(p1.map(([, h]) => h.close()));
  rmSync(p1Scope.root, { recursive: true, force: true });
}

let result;
if (r1.timedOut) {
  result = { applicable: true, passed: false, unmodified_exit_code: null, requests_observed: reqs, fault_proxy_exit_code: null, reason: "unmodified e2e_cmd timed out" };
} else if (r1.status !== 0) {
  result = { applicable: true, passed: false, unmodified_exit_code: r1.status, requests_observed: reqs, fault_proxy_exit_code: null, reason: "unmodified e2e_cmd failed with exit " + String(r1.status) };
} else if (reqs < 1) {
  result = { applicable: true, passed: false, unmodified_exit_code: r1.status, requests_observed: 0, fault_proxy_exit_code: null, reason: "zero_loopback_requests: e2e_cmd exited 0 without sending any HTTP traffic through DTU_*_BASE_URL" };
} else {
  if (existsSync("/work-pristine")) {
    for (const entry of readdirSync("/work")) {
      rmSync("/work/" + entry, { recursive: true, force: true });
    }
    for (const entry of readdirSync("/work-pristine")) {
      cpSync("/work-pristine/" + entry, "/work/" + entry, { recursive: true });
    }
  }
  const p2 = await Promise.all(services.map(async (k) => [k, await startProxy("corrupt")]));
  const p2Scope = makePassEnv();
  const env2 = { ...p2Scope.env, ...Object.fromEntries(p2.map(([k, h]) => [k, h.url])) };
  let r2;
  let reqs2 = 0;
  try {
    r2 = await runChild(env2);
    reqs2 = p2.reduce((s, [, h]) => s + h.count(), 0);
  } finally {
    await Promise.all(p2.map(([, h]) => h.close()));
    rmSync(p2Scope.root, { recursive: true, force: true });
  }
  if (r2.timedOut) {
    result = { applicable: true, passed: false, unmodified_exit_code: r1.status, requests_observed: reqs, corrupt_requests_observed: reqs2, fault_proxy_exit_code: null, reason: "fault-proxy e2e_cmd timed out instead of failing cleanly on corrupted wire responses" };
  } else if (r2.status === 0) {
    result = { applicable: true, passed: false, unmodified_exit_code: r1.status, requests_observed: reqs, corrupt_requests_observed: reqs2, fault_proxy_exit_code: 0, reason: "passed_under_corrupted_wire: e2e_cmd exited 0 despite corrupted 500 wire responses" };
  } else if (reqs2 < 1) {
    result = { applicable: true, passed: false, unmodified_exit_code: r1.status, requests_observed: reqs, corrupt_requests_observed: 0, fault_proxy_exit_code: r2.status, reason: "corrupt_pass_zero_requests: e2e_cmd failed on second pass without contacting the corrupt wire proxy" };
  } else {
    result = { applicable: true, passed: true, unmodified_exit_code: r1.status, requests_observed: reqs, corrupt_requests_observed: reqs2, fault_proxy_exit_code: r2.status, reason: "ok: passed unmodified with " + reqs + " loopback requests and failed (exit " + r2.status + ", " + reqs2 + " corrupt reqs) under corrupted wire proxy" };
  }
}
result.nonce = nonce;
rmSync(outPath, { force: true });
const outFd = openSync(outPath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o600);
try {
  writeSync(outFd, JSON.stringify(result));
} finally {
  closeSync(outFd);
}
`;

/**
 * Secondary Diagnostic 2 (Offline e2e_cmd anti-vacuity proxy check, NEVER mixed into primary axis4_score):
 * Executes manifest.e2e_cmd AND both loopback HTTP proxies strictly inside an isolated --network none
 * container (via runDtuOfflineContainer or injected driver) with HOME=/tmp and zero host filesystem access:
 *   1. Pass-through recording proxy -> MUST exit 0 AND emit >= 1 real loopback HTTP request.
 *   2. Fault-injecting corrupt proxy -> MUST exit non-zero (proving e2e_cmd actually asserts wire responses).
 */
export interface CheckE2eCmdAntiVacuityOptions {
  e2eCmd?: readonly string[];
  cwd: string;
  /** Map of DTU_<SERVICE>_BASE_URL -> optional upstream URL (omit URL for in-container loopback passthrough; pass URL only with networkContainer). */
  upstreamServiceUrls: Record<string, string | undefined>;
  language?: DtuLanguage;
  image?: string;
  docker?: string;
  driver?: DtuContainerDriver;
  /** Optional sibling --network none container serving upstream twins on 127.0.0.1 (--network container:<name>). */
  networkContainer?: string;
  timeoutMs?: number;
}

/**
 * Synchronous implementation of the offline e2e_cmd anti-vacuity proxy check.
 * Enforces that host loopback upstream URLs are never forwarded into an isolated --network none
 * container without a paired networkContainer sharing that loopback namespace.
 */
export function checkE2eCmdAntiVacuitySync(opts: CheckE2eCmdAntiVacuityOptions): E2eAntiVacuityResult {
  if (!opts.e2eCmd || opts.e2eCmd.length === 0) {
    return {
      applicable: false,
      passed: false,
      unmodified_exit_code: null,
      requests_observed: 0,
      fault_proxy_exit_code: null,
      reason: "manifest declares no e2e_cmd",
    };
  }
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const serviceKeys = Object.keys(opts.upstreamServiceUrls);
  if (serviceKeys.length === 0) {
    throw new DtuError("E_DTU_MANIFEST", "anti-vacuity proxy check requires at least one DTU service URL");
  }

  const upstreamsMap: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.upstreamServiceUrls)) {
    if (typeof v === "string" && v.trim().length > 0) {
      const trimmed = v.trim();
      if (!opts.driver && !opts.networkContainer) {
        let host = "";
        try {
          host = new URL(trimmed).hostname.toLowerCase();
        } catch {
          throw new DtuError("E_DTU_MANIFEST", "malformed anti-vacuity upstream URL for " + k + ": " + trimmed);
        }
        if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") {
          throw new DtuError(
            "E_DTU_MANIFEST",
            "host loopback upstream URL for " +
              k +
              " (" +
              trimmed +
              ") is unreachable inside --network none without networkContainer; omit the URL for in-container loopback passthrough or attach an isolated twins container",
          );
        }
      }
      upstreamsMap[k] = trimmed;
    }
  }

  const language: DtuLanguage = opts.language ?? "python";
  const image = opts.image ?? (opts.driver ? "mock-dtu-image" : ensureDtuImage(language, { docker: opts.docker }).tag);
  const driver = opts.driver ?? runDtuOfflineContainer;

  const scratch = mkdtempSync(join(tmpdir(), "dtu-antivacuity-"));
  const workCopy = join(scratch, "work");
  const workPristine = join(scratch, "work-pristine");
  const runnerDir = join(scratch, "runner");
  const outDir = join(scratch, "out");
  mkdirSync(workCopy, { recursive: true });
  mkdirSync(workPristine, { recursive: true });
  mkdirSync(runnerDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  const nonce = randomBytes(16).toString("hex");
  const SKIP_DEP_DIRS = new Set(["node_modules", ".venv", "venv", ".git", "__pycache__", ".pytest_cache"]);
  try {
    const srcRoot = resolve(opts.cwd);
    for (const entry of readdirSync(srcRoot)) {
      if (SKIP_DEP_DIRS.has(entry)) continue;
      copyTreeStrictNoSymlinks(srcRoot, entry, join(workCopy, entry), { stripHooks: true });
      copyTreeStrictNoSymlinks(srcRoot, entry, join(workPristine, entry), { stripHooks: true });
    }

    const isPy = language === "python";
    const runnerFile = isPy ? "antivacuity_runner.py" : "antivacuity_runner.mjs";
    writeFileSync(join(runnerDir, runnerFile), isPy ? PYTHON_ANTIVACUITY_RUNNER : NODE_ANTIVACUITY_RUNNER);

    const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
    const upstreamsJson = JSON.stringify(upstreamsMap);
    const normalizedE2eCmd = normalizeE2eCommand(opts.e2eCmd, language);
    const command = isPy
      ? ["python3", "-I", "/runner/" + runnerFile, "--out", "/out/antivacuity.json", "--services", serviceKeys.join(","), "--upstreams", upstreamsJson, "--timeout", String(timeoutSec), "--", ...normalizedE2eCmd]
      : ["node", "/runner/" + runnerFile, "--out", "/out/antivacuity.json", "--services", serviceKeys.join(","), "--upstreams", upstreamsJson, "--timeout", String(timeoutSec), "--", ...normalizedE2eCmd];

    const res = driver({
      image,
      workDir: workCopy,
      outDir,
      command,
      roMounts: [
        { host: runnerDir, path: "/runner" },
        { host: workPristine, path: "/work-pristine" },
      ],
      timeoutMs: timeoutMs * 2 + 15_000,
      docker: opts.docker,
      ...(opts.networkContainer ? { networkContainer: opts.networkContainer } : {}),
      env: { HOME: "/tmp" },
      input: nonce + "\n",
    });

    if (res.timedOut) {
      return {
        applicable: true,
        passed: false,
        unmodified_exit_code: null,
        requests_observed: 0,
        fault_proxy_exit_code: null,
        reason: "anti-vacuity container timed out",
      };
    }
    if (res.exitCode !== 0) {
      return {
        applicable: true,
        passed: false,
        unmodified_exit_code: res.exitCode,
        requests_observed: 0,
        fault_proxy_exit_code: null,
        reason: "anti-vacuity container exited non-zero (" + String(res.exitCode) + ")",
      };
    }

    const outFile = join(outDir, "antivacuity.json");
    const rawReport = readBoundedRegularFileNoFollow(outFile, 1 * 1024 * 1024);
    if (rawReport === null) {
      return {
        applicable: true,
        passed: false,
        unmodified_exit_code: res.exitCode,
        requests_observed: 0,
        fault_proxy_exit_code: null,
        reason: "anti-vacuity container produced no report (exit " + String(res.exitCode) + ")",
      };
    }

    const parsed = JSON.parse(rawReport) as E2eAntiVacuityResult & { nonce?: unknown };
    if (parsed.nonce !== nonce) {
      throw new DtuError(
        "E_DTU_CONTAINMENT",
        "anti-vacuity report nonce missing or mismatched (possible candidate forgery)",
      );
    }
    const { nonce: _nonce, ...clean } = parsed;
    return clean;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function checkE2eCmdAntiVacuity(opts: CheckE2eCmdAntiVacuityOptions): Promise<E2eAntiVacuityResult> {
  return checkE2eCmdAntiVacuitySync(opts);
}
