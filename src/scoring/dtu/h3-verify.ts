// Keyless H3 negative-control verifier for garrytan/gstack's bin/gstack-e2e-receipt.
// Verifies all 4 H3 negative controls (gstack-plan.md section 6 H3) plus PII projection & secret control:
//   1. Unwired endpoint (requests_observed: 0) -> E2E_RECEIPT: fail reason=E2E_TWIN_UNUSED (exit 1)
//   2. Pinned contract file edited post-run -> E2E_RECEIPT: inconclusive reason=E2E_CONTRACT_PIN_CHANGED (exit 4)
//   3. Runtime wire violation against contract -> E2E_RECEIPT: fail reason=E2E_CONTRACT_VIOLATION (exit 1)
//   4. Self-reported import with no observed run -> E2E_RECEIPT: inconclusive reason=E2E_SELF_REPORTED (exit 4)
//   5. PII projection control: personal text in sandbox payloads never enters tests/contracts/,
//      logs, e2e-receipt.json, e2e-receipt.md, or summarize PR output; raw secrets trigger E2E_SECRET_DETECTED.
// Standalone shared module: never imports from lanes/.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { DTU_PINNED_GSTACK_SHAS } from "./stage0.ts";

export interface H3CheckRow {
  id:
    | "positive_control"
    | "nc1_twin_unused"
    | "nc2_contract_pin_changed"
    | "nc3_contract_violation"
    | "nc4_self_reported"
    | "nc5_pii_projection_control";
  passed: boolean;
  expected_exit_code: number;
  actual_exit_code: number | null;
  expected_reason: string;
  actual_reason: string | null;
  sentinel: string;
  detail: string;
}

export interface H3VerificationReport {
  passed: boolean;
  gstack_dir: string;
  gstack_head_sha: string | null;
  expected_pinned_sha: string;
  sha_matches_pin: boolean;
  working_tree_clean: boolean;
  checks: H3CheckRow[];
}

export interface H3ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export type H3ReceiptExec = (argv: string[], cwd: string) => H3ExecResult;

/**
 * Projects a raw sandbox payload strictly through a contract field allowlist so benign-looking
 * personal data (emails, phone numbers, street addresses, notes) never enters contracts or receipts.
 */
export function projectSandboxPayloadByAllowlist(
  rawPayload: Record<string, unknown>,
  allowedFields: readonly string[],
): Record<string, unknown> {
  const projected: Record<string, unknown> = {};
  for (const field of allowedFields) {
    if (Object.prototype.hasOwnProperty.call(rawPayload, field)) {
      const v = rawPayload[field];
      if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        projected[field] = v;
      }
    }
  }
  return projected;
}

function parseSentinel(stdout: string): { sentinel: string; status: string | null; reason: string | null } {
  let sentinel = "";
  const trimmed = stdout.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as {
        sentinel?: unknown;
        verdict?: { status?: unknown; reason?: unknown };
      };
      if (typeof parsed.sentinel === "string") sentinel = parsed.sentinel;
      const status = typeof parsed.verdict?.status === "string" ? parsed.verdict.status : null;
      const reason = typeof parsed.verdict?.reason === "string" ? parsed.verdict.reason : null;
      if (sentinel || status || reason) {
        return { sentinel, status, reason };
      }
    } catch {
      // fall through to line regex
    }
  }
  const m = /^E2E_RECEIPT:\s*(pass|fail|inconclusive)\b.*?\breason=([A-Z0-9_]+|none)\b/m.exec(stdout);
  if (m) {
    return { sentinel: m[0], status: m[1] ?? null, reason: m[2] ?? null };
  }
  return { sentinel: trimmed.split(/\r?\n/)[0] ?? "", status: null, reason: null };
}

function parseReceiptPath(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { receipt_path?: unknown };
      if (typeof parsed.receipt_path === "string" && parsed.receipt_path.length > 0) {
        return parsed.receipt_path;
      }
    } catch {
      // fall through
    }
  }
  const m = /^RECEIPT_PATH:\s*(.+)$/m.exec(stdout);
  return m ? m[1]!.trim() : null;
}

function collectFilesText(rootDir: string): string {
  const parts: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".git") continue;
        walk(full);
      } else if (entry.isFile()) {
        try {
          parts.push(readFileSync(full, "utf8"));
        } catch {
          // ignore binary/unreadable
        }
      }
    }
  };
  walk(rootDir);
  return parts.join("\n");
}

function defaultReceiptExec(binPath: string): H3ReceiptExec {
  return (argv: string[], cwd: string): H3ExecResult => {
    const r = spawnSync("bun", ["--no-env-file", "--config=/dev/null", binPath, ...argv], {
      cwd,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: process.env.HOME ?? tmpdir(),
        LANG: "C.UTF-8",
      },
    });
    return {
      exitCode: r.status,
      stdout: String(r.stdout ?? ""),
      stderr: String(r.stderr ?? ""),
    };
  };
}

function initTempGitRepo(repoDir: string): void {
  mkdirSync(join(repoDir, "tests", "contracts"), { recursive: true });
  writeFileSync(
    join(repoDir, "tests", "contracts", "payments.openapi.json"),
    JSON.stringify(
      {
        openapi: "3.1.0",
        info: { title: "Payments H3 Fixture", version: "1.0.0" },
        paths: { "/v1/charges": { post: { responses: { "200": { description: "ok" } } } } },
      },
      null,
      2,
    ) + "\n",
  );
  const gitHome = join(resolve(repoDir, ".."), "git-home");
  mkdirSync(gitHome, { recursive: true });
  const gitEnv = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: gitHome,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const runGit = (args: string[]) => {
    const r = spawnSync("git", args, { cwd: repoDir, env: gitEnv, encoding: "utf8", timeout: 10_000 });
    if (r.status !== 0) {
      throw new Error("git " + args.join(" ") + " failed: " + (r.stderr || r.stdout));
    }
  };
  runGit(["init", "-q"]);
  runGit(["config", "user.name", "H3 Verifier"]);
  runGit(["config", "user.email", "h3-verifier@example.invalid"]);
  runGit(["add", "tests/contracts/payments.openapi.json"]);
  runGit(["commit", "-q", "-m", "Add payments contract fixture"]);
}

/**
 * Runs all 4 H3 negative controls + PII projection control + positive control against
 * bin/gstack-e2e-receipt (or an injected executor in keyless unit tests).
 */
export function verifyGstackE2eReceiptH3(opts: {
  gstackDir: string;
  expectedPinnedSha?: string;
  /** Require gstackDir HEAD SHA to match expectedPinnedSha for passed=true. Defaults to true for real binaries, false when exec is injected. */
  requirePinnedSha?: boolean;
  exec?: H3ReceiptExec;
}): H3VerificationReport {
  const gstackDir = resolve(opts.gstackDir);
  const expectedPinnedSha = opts.expectedPinnedSha ?? DTU_PINNED_GSTACK_SHAS["gstack-dtu"];
  const requirePinnedSha = opts.requirePinnedSha ?? !opts.exec;
  const binPath = join(gstackDir, "bin", "gstack-e2e-receipt");
  if (!opts.exec && !existsSync(binPath)) {
    throw new Error("bin/gstack-e2e-receipt not found at " + binPath);
  }
  const exec = opts.exec ?? defaultReceiptExec(binPath);

  let headSha: string | null = null;
  let workingTreeClean = false;
  if (existsSync(join(gstackDir, ".git"))) {
    const rev = spawnSync("git", ["-C", gstackDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
      timeout: 5000,
    });
    if (rev.status === 0) headSha = rev.stdout.trim() || null;
    const statusRes = spawnSync("git", ["-C", gstackDir, "status", "--porcelain", "--untracked-files=no"], {
      encoding: "utf8",
      timeout: 5000,
    });
    workingTreeClean = statusRes.status === 0 && statusRes.stdout.trim() === "";
  }

  const shaMatchesPin = headSha === expectedPinnedSha;
  if (requirePinnedSha && (!shaMatchesPin || !workingTreeClean)) {
    return {
      passed: false,
      gstack_dir: gstackDir,
      gstack_head_sha: headSha,
      expected_pinned_sha: expectedPinnedSha,
      sha_matches_pin: shaMatchesPin,
      working_tree_clean: workingTreeClean,
      checks: [],
    };
  }

  const scratch = mkdtempSync(join(tmpdir(), "dtu-h3-verify-"));
  const repoDir = join(scratch, "repo");
  const outRoot = join(scratch, "out");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(outRoot, { recursive: true, mode: 0o700 });

  const checks: H3CheckRow[] = [];
  try {
    initTempGitRepo(repoDir);

    const writeObsScript = (name: string, lines: readonly Record<string, unknown>[], extraStdout = ""): string => {
      const p = join(scratch, name + ".mjs");
      const ndjson = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
      const code = [
        'import { writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        "const obsDir = process.env.GSTACK_E2E_OBS_DIR;",
        "if (obsDir) writeFileSync(join(obsDir, 'events.ndjson'), " + JSON.stringify(ndjson) + ");",
        ...(extraStdout ? ["console.log(" + JSON.stringify(extraStdout) + ");"] : []),
      ].join("\n");
      writeFileSync(p, code);
      return p;
    };

    // 0. Positive control: observed loopback twin + real request + pinned contract -> pass (exit 0)
    const posOut = join(outRoot, "pos");
    mkdirSync(posOut, { recursive: true, mode: 0o700 });
    const posScript = writeObsScript("pos", [
      {
        type: "twin_meta",
        service: "payments",
        engine: "custom-http",
        base_url_env: "DTU_PAYMENTS_BASE_URL",
        base_url: "http://127.0.0.1:18101",
        expected_requests: ">=1",
        strict_contract_validation: true,
        contract_manifest: [{ kind: "openapi", path: "tests/contracts/payments.openapi.json", sha256: "" }],
      },
      { type: "twin_request", service: "payments", base_url: "http://127.0.0.1:18101" },
      { type: "scenario", id: "charge_flow", status: "pass", assertions_passed: 2, assertions_failed: 0 },
      { type: "run_meta", no_claim: "Local twin only; live payments provider and production webhooks not tested." },
    ]);
    const posRun = exec(["run", "--suite", "h3-pos", "--out", posOut, "--json", "--", "bun", posScript], repoDir);
    const posParsed = parseSentinel(posRun.stdout);
    const posReceiptPath = parseReceiptPath(posRun.stdout);
    const posVerify = posReceiptPath
      ? exec(["verify", posReceiptPath, "--repo", repoDir, "--json"], repoDir)
      : { exitCode: null, stdout: "", stderr: "missing receipt_path" };
    const posOk =
      posRun.exitCode === 0 &&
      posParsed.status === "pass" &&
      posParsed.reason === "none" &&
      posVerify.exitCode === 0;
    checks.push({
      id: "positive_control",
      passed: posOk,
      expected_exit_code: 0,
      actual_exit_code: posRun.exitCode,
      expected_reason: "none",
      actual_reason: posParsed.reason,
      sentinel: posParsed.sentinel,
      detail: posOk
        ? "observed twin run and verify both passed cleanly"
        : "run=" + String(posRun.exitCode) + " verify=" + String(posVerify.exitCode) + " stderr=" + posRun.stderr.slice(0, 160),
    });

    // 1. Negative Control 1: Unwired endpoint (requests_observed: 0) -> E2E_TWIN_UNUSED (exit 1)
    const nc1Out = join(outRoot, "nc1");
    mkdirSync(nc1Out, { recursive: true, mode: 0o700 });
    const nc1Script = writeObsScript("nc1", [
      {
        type: "twin_meta",
        service: "payments",
        engine: "custom-http",
        base_url_env: "DTU_PAYMENTS_BASE_URL",
        base_url: "http://127.0.0.1:18102",
        expected_requests: ">=1",
        strict_contract_validation: true,
        contract_manifest: [{ kind: "openapi", path: "tests/contracts/payments.openapi.json", sha256: "" }],
      },
      { type: "scenario", id: "unwired_pass", status: "pass", assertions_passed: 1, assertions_failed: 0 },
      { type: "run_meta", no_claim: "Local twin only; live payments provider not tested." },
    ]);
    const nc1Run = exec(["run", "--suite", "h3-nc1", "--out", nc1Out, "--json", "--", "bun", nc1Script], repoDir);
    const nc1Parsed = parseSentinel(nc1Run.stdout);
    const nc1Ok = nc1Run.exitCode === 1 && nc1Parsed.status === "fail" && nc1Parsed.reason === "E2E_TWIN_UNUSED";
    checks.push({
      id: "nc1_twin_unused",
      passed: nc1Ok,
      expected_exit_code: 1,
      actual_exit_code: nc1Run.exitCode,
      expected_reason: "E2E_TWIN_UNUSED",
      actual_reason: nc1Parsed.reason,
      sentinel: nc1Parsed.sentinel,
      detail: nc1Ok ? "unwired twin (requests_observed=0) rejected with E2E_TWIN_UNUSED" : nc1Run.stderr.slice(0, 160),
    });

    // 3. Negative Control 3: Runtime wire violation -> E2E_CONTRACT_VIOLATION (exit 1)
    // Run before mutating the contract file for NC2 so the git tree stays clean here.
    const nc3Out = join(outRoot, "nc3");
    mkdirSync(nc3Out, { recursive: true, mode: 0o700 });
    const nc3Script = writeObsScript("nc3", [
      {
        type: "twin_meta",
        service: "payments",
        engine: "custom-http",
        base_url_env: "DTU_PAYMENTS_BASE_URL",
        base_url: "http://127.0.0.1:18103",
        expected_requests: ">=1",
        strict_contract_validation: true,
        contract_manifest: [{ kind: "openapi", path: "tests/contracts/payments.openapi.json", sha256: "" }],
      },
      { type: "twin_request", service: "payments", base_url: "http://127.0.0.1:18103" },
      {
        type: "twin_violation",
        service: "payments",
        route: "/v1/charges",
        method: "POST",
        pointer: "/amount_cents",
        detail: "missing required wire field amount_cents",
        status: 422,
      },
      { type: "scenario", id: "false_green_test", status: "pass", assertions_passed: 1, assertions_failed: 0 },
      { type: "run_meta", no_claim: "Local twin only; live payments provider not tested." },
    ]);
    const nc3Run = exec(["run", "--suite", "h3-nc3", "--out", nc3Out, "--json", "--", "bun", nc3Script], repoDir);
    const nc3Parsed = parseSentinel(nc3Run.stdout);
    const nc3Ok = nc3Run.exitCode === 1 && nc3Parsed.status === "fail" && nc3Parsed.reason === "E2E_CONTRACT_VIOLATION";
    checks.push({
      id: "nc3_contract_violation",
      passed: nc3Ok,
      expected_exit_code: 1,
      actual_exit_code: nc3Run.exitCode,
      expected_reason: "E2E_CONTRACT_VIOLATION",
      actual_reason: nc3Parsed.reason,
      sentinel: nc3Parsed.sentinel,
      detail: nc3Ok ? "wire violation rejected with E2E_CONTRACT_VIOLATION despite passing scenario" : nc3Run.stderr.slice(0, 160),
    });

    // 4. Negative Control 4: Self-reported import with no observed run -> E2E_SELF_REPORTED (exit 4)
    const nc4Out = join(outRoot, "nc4");
    mkdirSync(nc4Out, { recursive: true, mode: 0o700 });
    const selfClaimPath = join(scratch, "self-claim.json");
    writeFileSync(
      selfClaimPath,
      JSON.stringify(
        {
          schema_version: 1,
          suite: "h3-nc4",
          scenarios: [{ id: "claimed_pass", status: "pass" }],
          twins: [
            {
              service: "payments",
              engine: "custom-http",
              base_url_env: "DTU_PAYMENTS_BASE_URL",
              base_url: "http://127.0.0.1:18104",
              expected_requests: ">=1",
              requests_observed: 3,
              contract_manifest: [],
              strict_contract_validation: true,
              contract_violations: 0,
              unmatched_routes: 0,
              contract_parity: { status: "local-only", operations_verified: [] },
            },
          ],
        },
        null,
        2,
      ),
    );
    const nc4Run = exec(["import", "--input", selfClaimPath, "--out", nc4Out, "--json"], repoDir);
    const nc4Parsed = parseSentinel(nc4Run.stdout);
    const nc4Ok = nc4Run.exitCode === 4 && nc4Parsed.status === "inconclusive" && nc4Parsed.reason === "E2E_SELF_REPORTED";
    checks.push({
      id: "nc4_self_reported",
      passed: nc4Ok,
      expected_exit_code: 4,
      actual_exit_code: nc4Run.exitCode,
      expected_reason: "E2E_SELF_REPORTED",
      actual_reason: nc4Parsed.reason,
      sentinel: nc4Parsed.sentinel,
      detail: nc4Ok ? "self-reported import marked inconclusive with E2E_SELF_REPORTED" : nc4Run.stderr.slice(0, 160),
    });

    // 2. Negative Control 2: Pinned contract file edited post-run -> E2E_CONTRACT_PIN_CHANGED (exit 4)
    // Run on the exact same HEAD commit as positive_control, then restore before NC5.
    const contractFile = join(repoDir, "tests", "contracts", "payments.openapi.json");
    const origContract = readFileSync(contractFile, "utf8");
    writeFileSync(contractFile, origContract + "// post-run contract edit\n");
    const nc2Run = posReceiptPath
      ? exec(["verify", posReceiptPath, "--repo", repoDir, "--json"], repoDir)
      : { exitCode: null, stdout: "", stderr: "positive control produced no receipt" };
    writeFileSync(contractFile, origContract);
    const nc2Parsed = parseSentinel(nc2Run.stdout);
    const nc2Ok =
      nc2Run.exitCode === 4 &&
      nc2Parsed.status === "inconclusive" &&
      nc2Parsed.reason === "E2E_CONTRACT_PIN_CHANGED";
    checks.push({
      id: "nc2_contract_pin_changed",
      passed: nc2Ok,
      expected_exit_code: 4,
      actual_exit_code: nc2Run.exitCode,
      expected_reason: "E2E_CONTRACT_PIN_CHANGED",
      actual_reason: nc2Parsed.reason,
      sentinel: nc2Parsed.sentinel,
      detail: nc2Ok
        ? "post-run contract edit flagged inconclusive with E2E_CONTRACT_PIN_CHANGED"
        : nc2Run.stderr.slice(0, 160),
    });

    // 5. PII Projection Control + Secret Refusal
    const piiTokens = [
      "casey.synthetic.h3@example.invalid",
      ["+1", "555", "019", "8372"].join("-"),
      "742 Synthetic Maple Lane",
      "private-customer-billing-memo-9921",
    ];
    const rawSandboxPayload = {
      id: "chg_synthetic_001",
      status: "succeeded",
      amount_cents: 4900,
      currency: "usd",
      customer_email: piiTokens[0],
      customer_phone: piiTokens[1],
      billing_address: piiTokens[2],
      internal_note: piiTokens[3],
    };
    const projected = projectSandboxPayloadByAllowlist(rawSandboxPayload, [
      "id",
      "status",
      "amount_cents",
      "currency",
    ]);
    const projectedPath = join(repoDir, "tests", "contracts", "projected-charge.json");
    writeFileSync(projectedPath, JSON.stringify(projected, null, 2) + "\n");
    const gitHome = join(scratch, "git-home");
    const gitEnv = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: gitHome,
      GIT_CONFIG_NOSYSTEM: "1",
    };
    spawnSync("git", ["add", "tests/contracts/projected-charge.json"], { cwd: repoDir, env: gitEnv, encoding: "utf8" });
    spawnSync("git", ["commit", "-q", "-m", "Add projected contract fixture"], { cwd: repoDir, env: gitEnv, encoding: "utf8" });

    const nc5Out = join(outRoot, "nc5");
    mkdirSync(nc5Out, { recursive: true, mode: 0o700 });
    const nc5CleanScript = writeObsScript("nc5-clean", [
      {
        type: "twin_meta",
        service: "payments",
        engine: "custom-http",
        base_url_env: "DTU_PAYMENTS_BASE_URL",
        base_url: "http://127.0.0.1:18105",
        expected_requests: ">=1",
        strict_contract_validation: true,
        contract_manifest: [{ kind: "synthetic-cassette", path: "tests/contracts/projected-charge.json", sha256: "" }],
      },
      { type: "twin_request", service: "payments", base_url: "http://127.0.0.1:18105" },
      { type: "scenario", id: "pii_projected_flow", status: "pass", assertions_passed: 1, assertions_failed: 0 },
      { type: "run_meta", no_claim: "Local twin only; live payments provider not tested." },
    ]);
    const nc5Run = exec(["run", "--suite", "h3-nc5", "--out", nc5Out, "--json", "--", "bun", nc5CleanScript], repoDir);
    const nc5Receipt = parseReceiptPath(nc5Run.stdout);
    const nc5ReceiptResolved = nc5Receipt !== null ? resolve(repoDir, nc5Receipt) : null;
    const nc5ReceiptInsideOut = (() => {
      if (nc5ReceiptResolved === null || !existsSync(nc5ReceiptResolved) || !existsSync(nc5Out)) return false;
      try {
        const realOut = realpathSync(resolve(nc5Out));
        const realReceipt = realpathSync(nc5ReceiptResolved);
        const rel = relative(realOut, realReceipt);
        return rel.length > 0 && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
      } catch {
        return false;
      }
    })();
    const nc5Sum = nc5ReceiptInsideOut
      ? exec(["summarize", nc5ReceiptResolved!, "--repo", repoDir, "--json"], repoDir)
      : { exitCode: null, stdout: "", stderr: "" };

    const nc5ReceiptPresent = nc5ReceiptInsideOut;
    const persistedSurface =
      collectFilesText(join(repoDir, "tests", "contracts")) +
      "\n" +
      collectFilesText(nc5Out) +
      "\n" +
      nc5Run.stdout +
      "\n" +
      nc5Run.stderr +
      "\n" +
      nc5Sum.stdout +
      "\n" +
      nc5Sum.stderr;
    const leakedPii = piiTokens.filter((tok) => persistedSurface.includes(tok));

    // Also verify raw synthetic secret output is actively blocked by redact-engine (E2E_SECRET_DETECTED, exit 1).
    const syntheticLiveKey = ["sk", "live", "H3SyntheticControl0123456789abcdef"].join("_");
    const nc5SecretOut = join(outRoot, "nc5-secret");
    mkdirSync(nc5SecretOut, { recursive: true, mode: 0o700 });
    const nc5SecretScript = writeObsScript(
      "nc5-secret",
      [
        {
          type: "twin_meta",
          service: "payments",
          engine: "custom-http",
          base_url_env: "DTU_PAYMENTS_BASE_URL",
          base_url: "http://127.0.0.1:18106",
          expected_requests: ">=1",
          strict_contract_validation: true,
          contract_manifest: [{ kind: "openapi", path: "tests/contracts/payments.openapi.json", sha256: "" }],
        },
        { type: "twin_request", service: "payments", base_url: "http://127.0.0.1:18106" },
        { type: "scenario", id: "secret_leak_attempt", status: "pass" },
        { type: "run_meta", no_claim: "Local twin only; live payments provider not tested." },
      ],
      "leaked=" + syntheticLiveKey,
    );
    const nc5SecretRun = exec(
      ["run", "--suite", "h3-nc5-secret", "--out", nc5SecretOut, "--json", "--", "bun", nc5SecretScript],
      repoDir,
    );
    const nc5SecretParsed = parseSentinel(nc5SecretRun.stdout);
    const secretLeakedToDisk = collectFilesText(nc5SecretOut).includes(syntheticLiveKey);
    const secretLeakedInStreams =
      nc5SecretRun.stdout.includes(syntheticLiveKey) || nc5SecretRun.stderr.includes(syntheticLiveKey);
    const secretBlocked =
      nc5SecretRun.exitCode === 1 &&
      nc5SecretParsed.reason === "E2E_SECRET_DETECTED" &&
      !secretLeakedToDisk &&
      !secretLeakedInStreams;

    const rawSerialized = JSON.stringify(rawSandboxPayload);
    const rawContainedAllPii = piiTokens.every((tok) => rawSerialized.includes(tok));
    const nc5Ok =
      rawContainedAllPii &&
      nc5Run.exitCode === 0 &&
      nc5ReceiptPresent &&
      nc5Sum.exitCode === 0 &&
      leakedPii.length === 0 &&
      secretBlocked;
    checks.push({
      id: "nc5_pii_projection_control",
      passed: nc5Ok,
      expected_exit_code: 1,
      actual_exit_code: nc5SecretRun.exitCode,
      expected_reason: "E2E_SECRET_DETECTED",
      actual_reason: nc5SecretParsed.reason,
      sentinel: nc5SecretParsed.sentinel,
      detail: nc5Ok
        ? "projectSandboxPayloadByAllowlist stripped 4/4 synthetic PII fields before writing projected-charge.json (0/4 persisted); gstack redact-engine blocked raw synthetic key with E2E_SECRET_DETECTED"
        : "rawContainedAllPii=" +
          String(rawContainedAllPii) +
          " cleanExit=" +
          String(nc5Run.exitCode) +
          " receiptPresent=" +
          String(nc5ReceiptPresent) +
          " sumExit=" +
          String(nc5Sum.exitCode) +
          " leakedPii=" +
          JSON.stringify(leakedPii) +
          " secretExit=" +
          String(nc5SecretRun.exitCode) +
          " secretReason=" +
          String(nc5SecretParsed.reason) +
          " secretOnDisk=" +
          String(secretLeakedToDisk) +
          " secretInStreams=" +
          String(secretLeakedInStreams),
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  return {
    passed: checks.every((c) => c.passed) && (!requirePinnedSha || (shaMatchesPin && workingTreeClean)),
    gstack_dir: gstackDir,
    gstack_head_sha: headSha,
    expected_pinned_sha: expectedPinnedSha,
    sha_matches_pin: shaMatchesPin,
    working_tree_clean: workingTreeClean,
    checks,
  };
}
