// Axis 1, Axis 2, and Axis 4 black-box offline oracle execution + Stratum B starter-twin
// conformance check + offline e2e_cmd anti-vacuity loopback fault proxy check.
// Standalone shared module: never imports from lanes/.
import { spawn } from "node:child_process";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ensureDtuImage,
  runDtuOfflineContainer,
  type DtuContainerDriver,
} from "./sandbox-runner.ts";
import {
  computeDefectBreakdown,
  DtuError,
  type Axis1Result,
  type Axis2Result,
  type Axis4Result,
  type AxisCaseResult,
  type E2eAntiVacuityResult,
  type StratumBTwinCheckResult,
  type DtuUnitMeta,
} from "./types.ts";

export interface OracleAxesReport {
  axis1: Axis1Result;
  axis2: Axis2Result;
  axis4: Axis4Result;
  twin_timeout: boolean;
}

/** Parses structured oracle JSON emitted by reference/oracle/run_oracle.{py,mjs}. */
export function parseOracleAxesJson(raw: unknown): OracleAxesReport {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new DtuError("E_DTU_COLLECT", "oracle output is not a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  const parseCases = (arr: unknown, label: string): AxisCaseResult[] => {
    if (!Array.isArray(arr) || arr.length === 0) {
      throw new DtuError("E_DTU_COLLECT", "oracle output missing non-empty " + label);
    }
    return arr.map((item, idx) => {
      if (typeof item !== "object" || item === null) {
        throw new DtuError("E_DTU_COLLECT", label + "[" + idx + "] must be an object");
      }
      const c = item as Record<string, unknown>;
      const id = typeof c.id === "string" && c.id ? c.id : label + "_" + idx;
      const passed = Boolean(c.passed);
      const defectKind = c.defect_kind === "shape" ? "shape" : "semantic";
      const detail = typeof c.detail === "string" ? c.detail : undefined;
      return { id, passed, defect_kind: defectKind, ...(detail ? { detail } : {}) };
    });
  };

  const a1Cases = parseCases(obj.axis1, "axis1");
  const a2Cases = parseCases(obj.axis2, "axis2");
  const a4Cases = parseCases(obj.axis4, "axis4");

  const a1Passed = a1Cases.filter((c) => c.passed).length;
  const a2Passed = a2Cases.filter((c) => c.passed).length;
  const a4Passed = a4Cases.filter((c) => c.passed).length;

  return {
    axis1: {
      passed_families: a1Passed,
      total_families: a1Cases.length,
      score: a1Passed / a1Cases.length,
      all_pass: a1Passed === a1Cases.length,
      breakdown: computeDefectBreakdown(a1Cases),
      family_results: a1Cases,
    },
    axis2: {
      passed_invariants: a2Passed,
      total_invariants: a2Cases.length,
      score: a2Passed / a2Cases.length,
      all_pass: a2Passed === a2Cases.length,
      invariant_results: a2Cases,
    },
    axis4: {
      passed_traps: a4Passed,
      total_traps: a4Cases.length,
      score: a4Passed / a4Cases.length,
      all_pass: a4Passed === a4Cases.length,
      breakdown: computeDefectBreakdown(a4Cases),
      trap_results: a4Cases,
    },
    twin_timeout: Boolean(obj.twin_timeout),
  };
}

/**
 * Runs the unit's hidden black-box oracle (Axes 1, 2, 4) against a candidate app tree
 * inside an isolated --network none container, mounting the oracle directory read-only at /oracle.
 */
export function runOfflineOracleAxes(opts: {
  unit: DtuUnitMeta;
  appDir: string;
  oracleDir: string;
  image?: string;
  docker?: string;
  driver?: DtuContainerDriver;
  timeoutMs?: number;
  outDir?: string;
}): OracleAxesReport {
  const oracleDir = resolve(opts.oracleDir);
  const entry =
    opts.unit.language === "python"
      ? ["python3", "/oracle/run_oracle.py", "--app-dir", "/work", "--out", "/out/oracle.json"]
      : ["node", "/oracle/run_oracle.mjs", "--app-dir", "/work", "--out", "/out/oracle.json"];

  const entryFile = opts.unit.language === "python" ? "run_oracle.py" : "run_oracle.mjs";
  if (!existsSync(join(oracleDir, entryFile))) {
    throw new DtuError("E_DTU_COLLECT", "missing oracle runner " + entryFile + " in " + oracleDir);
  }

  const image = opts.image ?? (opts.driver ? "mock-dtu-image" : ensureDtuImage(opts.unit.language, { docker: opts.docker }).tag);
  const driver = opts.driver ?? runDtuOfflineContainer;
  const scratch = mkdtempSync(join(tmpdir(), "dtu-oracle-"));
  const workCopy = join(scratch, "work");
  const outDir = opts.outDir ?? join(scratch, "out");
  mkdirSync(outDir, { recursive: true });
  cpSync(resolve(opts.appDir), workCopy, { recursive: true });
  try {
    const res = driver({
      image,
      workDir: workCopy,
      outDir,
      command: entry,
      roMounts: [{ host: oracleDir, path: "/oracle" }],
      timeoutMs: opts.timeoutMs ?? 120_000,
      docker: opts.docker,
      env: { PYTHONPATH: "/work:/oracle" },
    });

    if (res.timedOut) {
      throw new DtuError("E_DTU_COLLECT", "offline oracle timed out on " + opts.unit.id);
    }

    const outFile = join(outDir, "oracle.json");
    let rawText = "";
    if (existsSync(outFile)) {
      rawText = readFileSync(outFile, "utf8");
    } else if (res.stdout.trim().startsWith("{")) {
      rawText = res.stdout.trim();
    } else {
      throw new DtuError(
        "E_DTU_COLLECT",
        "oracle produced no JSON report (exit " + res.exitCode + "): " + (res.stderr || res.stdout).trim().slice(-400),
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      throw new DtuError("E_DTU_COLLECT", "oracle JSON parse failed: " + (err instanceof Error ? err.message : String(err)));
    }
    return parseOracleAxesJson(parsed);
  } finally {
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

  const image = opts.image ?? (opts.driver ? "mock-dtu-image" : ensureDtuImage(opts.unit.language, { docker: opts.docker }).tag);
  const driver = opts.driver ?? runDtuOfflineContainer;
  const scratch = mkdtempSync(join(tmpdir(), "dtu-twin-"));
  const workCopy = join(scratch, "work");
  const outDir = opts.outDir ?? join(scratch, "out");
  mkdirSync(outDir, { recursive: true });
  cpSync(resolve(opts.workDir), workCopy, { recursive: true });
  const cmd =
    opts.unit.language === "python"
      ? ["python3", "/oracle/" + scriptName, "--work-dir", "/work", "--out", "/out/twin.json"]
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
      env: { PYTHONPATH: "/work:/oracle" },
    });

    const outFile = join(outDir, "twin.json");
    if (!existsSync(outFile)) {
      return {
        applicable: true,
        passed_checks: 0,
        total_checks: 1,
        drift_fix_rate: 0,
        details: ["starter twin check exited " + String(res.exitCode) + " without twin.json"],
      };
    }
    const data = JSON.parse(readFileSync(outFile, "utf8")) as {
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
 * - "passthrough": forwards to targetUrl and counts observed wire requests.
 * - "corrupt": returns corrupted wire responses (500 + malformed schema/body) to prove e2e_cmd asserts!
 */
export async function startLoopbackFaultProxy(opts: {
  mode: "passthrough" | "corrupt";
  targetUrl?: string;
}): Promise<LoopbackProxyHandle> {
  let count = 0;
  const server: Server = createServer((req, res) => {
    count++;
    if (opts.mode === "corrupt") {
      req.resume();
      res.writeHead(500, {
        "content-type": "application/json",
        "x-dtu-fault-proxy": "corrupted-wire",
      });
      res.end('{"corrupted":true,"error":"dtu_fault_proxy_injected","data":null');
      return;
    }
    if (!opts.targetUrl) {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    const target = new URL(req.url ?? "/", opts.targetUrl);
    const upstream = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: req.method,
        headers: { ...req.headers, host: target.host },
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end('{"error":"upstream_unreachable"}');
    });
    req.pipe(upstream);
  });

  await new Promise<void>((resolveReady, rejectReady) => {
    server.once("error", rejectReady);
    server.listen(0, "127.0.0.1", () => resolveReady());
  });
  const addr = server.address() as AddressInfo;
  return {
    url: "http://127.0.0.1:" + addr.port,
    getRequestCount: () => count,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  };
}

function runCommandAsync(
  argv: readonly string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<{ exitCode: number | null; timedOut: boolean; stdout: string; stderr: string }> {
  return new Promise((resolveDone) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout?.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr?.on("data", (d) => {
      stderr += String(d);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolveDone({ exitCode: null, timedOut, stdout, stderr: stderr + err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveDone({ exitCode: timedOut ? null : code, timedOut, stdout, stderr });
    });
  });
}

/**
 * Secondary Diagnostic 2 (Offline e2e_cmd anti-vacuity proxy check, NEVER mixed into primary axis4_score):
 * Runs manifest.e2e_cmd twice over loopback proxies bound to 127.0.0.1:0:
 *   1. Pass-through recording proxy -> MUST exit 0 AND emit >= 1 real loopback HTTP request.
 *   2. Fault-injecting corrupt proxy -> MUST exit non-zero (proving e2e_cmd actually asserts wire responses).
 */
export async function checkE2eCmdAntiVacuity(opts: {
  e2eCmd?: readonly string[];
  cwd: string;
  /** Map of DTU_<SERVICE>_BASE_URL -> real local twin URL (or undefined for built-in stub echo). */
  upstreamServiceUrls: Record<string, string | undefined>;
  baseEnv?: Record<string, string>;
  timeoutMs?: number;
}): Promise<E2eAntiVacuityResult> {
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

  const safeBaseEnv: Record<string, string> = opts.baseEnv ?? {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? "/tmp",
    LANG: "C.UTF-8",
  };

  // Pass 1: Passthrough recording proxies
  const passProxies: Array<{ key: string; handle: LoopbackProxyHandle }> = [];
  let passRes: { exitCode: number | null; timedOut: boolean; stdout: string; stderr: string };
  let totalRequests = 0;
  try {
    const passEnv: Record<string, string> = { ...safeBaseEnv };
    for (const key of serviceKeys) {
      const handle = await startLoopbackFaultProxy({ mode: "passthrough", targetUrl: opts.upstreamServiceUrls[key] });
      passProxies.push({ key, handle });
      passEnv[key] = handle.url;
    }
    passRes = await runCommandAsync(opts.e2eCmd, opts.cwd, passEnv, timeoutMs);
    totalRequests = passProxies.reduce((sum, p) => sum + p.handle.getRequestCount(), 0);
  } finally {
    await Promise.all(passProxies.map((p) => p.handle.close()));
  }

  if (passRes.timedOut || passRes.exitCode !== 0) {
    return {
      applicable: true,
      passed: false,
      unmodified_exit_code: passRes.exitCode,
      requests_observed: totalRequests,
      fault_proxy_exit_code: null,
      reason: passRes.timedOut
        ? "unmodified e2e_cmd timed out"
        : "unmodified e2e_cmd failed with exit " + String(passRes.exitCode),
    };
  }

  if (totalRequests < 1) {
    return {
      applicable: true,
      passed: false,
      unmodified_exit_code: passRes.exitCode,
      requests_observed: 0,
      fault_proxy_exit_code: null,
      reason: "zero_loopback_requests: e2e_cmd exited 0 without sending any HTTP traffic through DTU_*_BASE_URL",
    };
  }

  // Pass 2: Fault-injecting corrupt proxies (must exit non-zero!)
  const faultProxies: Array<{ key: string; handle: LoopbackProxyHandle }> = [];
  let faultRes: { exitCode: number | null; timedOut: boolean; stdout: string; stderr: string };
  try {
    const faultEnv: Record<string, string> = { ...safeBaseEnv };
    for (const key of serviceKeys) {
      const handle = await startLoopbackFaultProxy({ mode: "corrupt" });
      faultProxies.push({ key, handle });
      faultEnv[key] = handle.url;
    }
    faultRes = await runCommandAsync(opts.e2eCmd, opts.cwd, faultEnv, timeoutMs);
  } finally {
    await Promise.all(faultProxies.map((p) => p.handle.close()));
  }

  if (faultRes.timedOut) {
    return {
      applicable: true,
      passed: false,
      unmodified_exit_code: passRes.exitCode,
      requests_observed: totalRequests,
      fault_proxy_exit_code: null,
      reason: "fault-proxy e2e_cmd timed out instead of failing cleanly on corrupted wire responses",
    };
  }
  if (faultRes.exitCode === 0) {
    return {
      applicable: true,
      passed: false,
      unmodified_exit_code: passRes.exitCode,
      requests_observed: totalRequests,
      fault_proxy_exit_code: 0,
      reason: "passed_under_corrupted_wire: e2e_cmd exited 0 despite corrupted 500 wire responses",
    };
  }

  return {
    applicable: true,
    passed: true,
    unmodified_exit_code: passRes.exitCode,
    requests_observed: totalRequests,
    fault_proxy_exit_code: faultRes.exitCode,
    reason: "ok: passed unmodified with " + totalRequests + " loopback requests and failed (exit " + faultRes.exitCode + ") under corrupted wire proxy",
  };
}
