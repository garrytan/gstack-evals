import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  DTU_PINNED_GSTACK_SHAS,
  projectSandboxPayloadByAllowlist,
  verifyGstackE2eReceiptH3,
  type H3ExecResult,
  type H3ReceiptExec,
} from "../../src/scoring/dtu/index.ts";

const tmpDirs: string[] = [];
const mkTmp = () => {
  const d = mkdtempSync(join(tmpdir(), "dtu-h3-test-"));
  tmpDirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function detectPinnedGstackCheckout(): string | null {
  const candidates = [
    process.env.GSTACK_DTU_CHECKOUT_DIR,
    join(homedir(), ".capy", "work", "gstack-pinned-1179ab34"),
  ].filter((p): p is string => Boolean(p));
  for (const dir of candidates) {
    if (!existsSync(join(dir, "bin", "gstack-e2e-receipt"))) continue;
    const rev = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 });
    if (rev.status === 0 && rev.stdout.trim() === DTU_PINNED_GSTACK_SHAS["gstack-dtu"]) {
      return dir;
    }
  }
  return null;
}

const PINNED_GSTACK_DIR = detectPinnedGstackCheckout();

/**
 * Deterministic keyless simulation of bin/gstack-e2e-receipt's exit codes, sentinels, and receipt files
 * matching garrytan/gstack@1179ab341bd166ba74afbc1ed681b52ce8a3b716 for offline CI verification.
 */
function makeStubReceiptExec(opts: {
  disableNc?:
    | "nc1"
    | "nc2"
    | "nc3"
    | "nc4"
    | "nc5_secret"
    | "nc5_secret_stderr"
    | "nc5_pii"
    | "nc5_pii_stderr"
    | "nc5_no_receipt"
    | "nc5_escaped_receipt"
    | "nc5_symlink_receipt"
    | "nc5_sum_fail";
  onSummarize?: (receiptPath: string) => void;
} = {}): H3ReceiptExec {
  const pinnedContractHashes = new Map<string, { path: string; content: string }>();
  return (argv: string[], cwd: string): H3ExecResult => {
    const sub = argv[0];
    const flag = (name: string): string | null => {
      const idx = argv.indexOf(name);
      return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1]! : null;
    };

    if (sub === "run") {
      const suite = flag("--suite") ?? "suite";
      const outDir = flag("--out") ?? cwd;
      const sep = argv.indexOf("--");
      const cmd = sep >= 0 ? argv.slice(sep + 1) : [];
      const obsDir = mkTmp();
      const child = spawnSync(cmd[0]!, cmd.slice(1), {
        cwd,
        env: { ...process.env, GSTACK_E2E_OBS_DIR: obsDir },
        encoding: "utf8",
      });
      const stdout = String(child.stdout ?? "");
      const eventsPath = join(obsDir, "events.ndjson");
      const events = existsSync(eventsPath)
        ? readFileSync(eventsPath, "utf8")
            .split(/\r?\n/)
            .filter(Boolean)
            .map((l) => JSON.parse(l) as Record<string, unknown>)
        : [];

      if (/sk_live_[A-Za-z0-9]{16,}/.test(stdout)) {
        if (opts.disableNc === "nc5_secret") {
          mkdirSync(outDir, { recursive: true });
          writeFileSync(join(outDir, "e2e-receipt.json"), JSON.stringify({ leaked: stdout }));
          return {
            exitCode: 0,
            stdout: JSON.stringify({ verdict: { status: "pass", reason: "none" }, sentinel: "E2E_RECEIPT: pass reason=none" }),
            stderr: "",
          };
        }
        return {
          exitCode: 1,
          stdout: JSON.stringify({
            verdict: { status: "fail", reason: "E2E_SECRET_DETECTED" },
            sentinel: "",
          }),
          stderr:
            opts.disableNc === "nc5_secret_stderr"
              ? "E2E_SECRET_DETECTED: " + stdout
              : "E2E_SECRET_DETECTED: secret pattern detected in output",
        };
      }

      const requests = events.filter((e) => e.type === "twin_request").length;
      const violations = events.filter((e) => e.type === "twin_violation").length;
      const twinMeta = events.find((e) => e.type === "twin_meta") as
        | { contract_manifest?: Array<{ path: string }> }
        | undefined;
      const receiptPath = join(outDir, "e2e-receipt.json");
      mkdirSync(outDir, { recursive: true });

      if (requests === 0 && opts.disableNc !== "nc1") {
        const sentinel = "E2E_RECEIPT: fail mode=observed reason=E2E_TWIN_UNUSED";
        writeFileSync(receiptPath, JSON.stringify({ suite, verdict: { status: "fail", reason: "E2E_TWIN_UNUSED" } }));
        return {
          exitCode: 1,
          stdout: JSON.stringify({ receipt_path: receiptPath, sentinel, verdict: { status: "fail", reason: "E2E_TWIN_UNUSED" } }),
          stderr: "",
        };
      }

      if (violations > 0 && opts.disableNc !== "nc3") {
        const sentinel = "E2E_RECEIPT: fail mode=observed reason=E2E_CONTRACT_VIOLATION";
        writeFileSync(receiptPath, JSON.stringify({ suite, verdict: { status: "fail", reason: "E2E_CONTRACT_VIOLATION" } }));
        return {
          exitCode: 1,
          stdout: JSON.stringify({ receipt_path: receiptPath, sentinel, verdict: { status: "fail", reason: "E2E_CONTRACT_VIOLATION" } }),
          stderr: "",
        };
      }

      const contractRel = twinMeta?.contract_manifest?.[0]?.path ?? "tests/contracts/payments.openapi.json";
      const contractAbs = join(cwd, contractRel);
      if (existsSync(contractAbs)) {
        pinnedContractHashes.set(receiptPath, { path: contractAbs, content: readFileSync(contractAbs, "utf8") });
      }
      const piiLeak = opts.disableNc === "nc5_pii" ? "casey.synthetic.h3@example.invalid" : "";
      const sentinel = "E2E_RECEIPT: pass mode=observed reason=none";
      if (suite === "h3-nc5" && opts.disableNc === "nc5_no_receipt") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ sentinel, verdict: { status: "pass", reason: "none" } }),
          stderr: "",
        };
      }
      if (suite === "h3-nc5" && opts.disableNc === "nc5_escaped_receipt") {
        const externalDir = mkTmp();
        const escapedPath = join(externalDir, "e2e-receipt.json");
        writeFileSync(escapedPath, JSON.stringify({ schema_version: 1, kind: "e2e-receipt", suite, verdict: { status: "pass", reason: "none" } }));
        return {
          exitCode: 0,
          stdout: JSON.stringify({ receipt_path: escapedPath, sentinel, verdict: { status: "pass", reason: "none" } }),
          stderr: "",
        };
      }
      if (suite === "h3-nc5" && opts.disableNc === "nc5_symlink_receipt") {
        const externalDir = mkTmp();
        const targetPath = join(externalDir, "real-receipt.json");
        writeFileSync(targetPath, JSON.stringify({ schema_version: 1, kind: "e2e-receipt", suite, verdict: { status: "pass", reason: "none" } }));
        const linkPath = join(outDir, "e2e-receipt.json");
        symlinkSync(targetPath, linkPath);
        return {
          exitCode: 0,
          stdout: JSON.stringify({ receipt_path: linkPath, sentinel, verdict: { status: "pass", reason: "none" } }),
          stderr: "",
        };
      }
      writeFileSync(
        receiptPath,
        JSON.stringify({ schema_version: 1, kind: "e2e-receipt", suite, verdict: { status: "pass", reason: "none" }, note: piiLeak }),
      );
      return {
        exitCode: 0,
        stdout: JSON.stringify({ receipt_path: receiptPath, sentinel, verdict: { status: "pass", reason: "none" } }),
        stderr: suite === "h3-nc5" && opts.disableNc === "nc5_pii_stderr" ? "casey.synthetic.h3@example.invalid" : "",
      };
    }

    if (sub === "verify") {
      const receiptPath = argv[1]!;
      const pinned = pinnedContractHashes.get(receiptPath);
      if (pinned && existsSync(pinned.path) && readFileSync(pinned.path, "utf8") !== pinned.content && opts.disableNc !== "nc2") {
        const sentinel = "E2E_RECEIPT: inconclusive mode=observed reason=E2E_CONTRACT_PIN_CHANGED";
        return {
          exitCode: 4,
          stdout: JSON.stringify({ sentinel, verdict: { status: "inconclusive", reason: "E2E_CONTRACT_PIN_CHANGED" } }),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ sentinel: "E2E_RECEIPT: pass mode=observed reason=none", verdict: { status: "pass", reason: "none" } }),
        stderr: "",
      };
    }

    if (sub === "import") {
      if (opts.disableNc === "nc4") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ sentinel: "E2E_RECEIPT: pass mode=self-reported reason=none", verdict: { status: "pass", reason: "none" } }),
          stderr: "",
        };
      }
      return {
        exitCode: 4,
        stdout: JSON.stringify({
          sentinel: "E2E_RECEIPT: inconclusive mode=self-reported reason=E2E_SELF_REPORTED",
          verdict: { status: "inconclusive", reason: "E2E_SELF_REPORTED" },
        }),
        stderr: "",
      };
    }

    if (sub === "summarize") {
      opts.onSummarize?.(argv[1] ?? "");
      if (opts.disableNc === "nc5_sum_fail") {
        return { exitCode: 1, stdout: "", stderr: "summarize crashed" };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ markdown: "E2E_RECEIPT: pass mode=observed reason=none" }),
        stderr: "",
      };
    }

    return { exitCode: 2, stdout: "", stderr: "unknown command: " + String(sub) };
  };
}

describe("H3 gstack-e2e-receipt negative controls and PII projection control (keyless deterministic)", () => {
  test("projectSandboxPayloadByAllowlist retains only allowed contract fields and strips personal data", () => {
    const projected = projectSandboxPayloadByAllowlist(
      {
        id: "chg_1",
        status: "succeeded",
        amount_cents: 4900,
        customer_email: "alex.synthetic@example.invalid",
        customer_phone: ["+1", "555", "010", "2000"].join("-"),
        billing_address: "100 Synthetic Way",
        nested_secret: { api_key: "nope" },
      },
      ["id", "status", "amount_cents", "nested_secret"],
    );
    expect(projected).toEqual({ id: "chg_1", status: "succeeded", amount_cents: 4900 });
    expect(JSON.stringify(projected)).not.toContain("example.invalid");
    expect(JSON.stringify(projected)).not.toContain(["555", "010", "2000"].join("-"));
    expect(JSON.stringify(projected)).not.toContain("Synthetic Way");
  });

  test("verifyGstackE2eReceiptH3 passes all 6 controls under faithful executor and fails closed if any single negative control stops firing", () => {
    const fakeDir = mkTmp();
    const ok = verifyGstackE2eReceiptH3({ gstackDir: fakeDir, exec: makeStubReceiptExec() });
    expect(ok.passed).toBe(true);
    expect(ok.checks.map((c) => c.id)).toEqual([
      "positive_control",
      "nc1_twin_unused",
      "nc3_contract_violation",
      "nc4_self_reported",
      "nc2_contract_pin_changed",
      "nc5_pii_projection_control",
    ]);
    expect(ok.checks.every((c) => c.passed)).toBe(true);

    const cases: Array<{
      disable:
        | "nc1"
        | "nc2"
        | "nc3"
        | "nc4"
        | "nc5_secret"
        | "nc5_secret_stderr"
        | "nc5_pii"
        | "nc5_pii_stderr"
        | "nc5_no_receipt"
        | "nc5_escaped_receipt"
        | "nc5_symlink_receipt"
        | "nc5_sum_fail";
      checkId: string;
    }> = [
      { disable: "nc1", checkId: "nc1_twin_unused" },
      { disable: "nc2", checkId: "nc2_contract_pin_changed" },
      { disable: "nc3", checkId: "nc3_contract_violation" },
      { disable: "nc4", checkId: "nc4_self_reported" },
      { disable: "nc5_secret", checkId: "nc5_pii_projection_control" },
      { disable: "nc5_secret_stderr", checkId: "nc5_pii_projection_control" },
      { disable: "nc5_pii", checkId: "nc5_pii_projection_control" },
      { disable: "nc5_pii_stderr", checkId: "nc5_pii_projection_control" },
      { disable: "nc5_no_receipt", checkId: "nc5_pii_projection_control" },
      { disable: "nc5_escaped_receipt", checkId: "nc5_pii_projection_control" },
      { disable: "nc5_symlink_receipt", checkId: "nc5_pii_projection_control" },
      { disable: "nc5_sum_fail", checkId: "nc5_pii_projection_control" },
    ];
    for (const tc of cases) {
      let summarizeCalled = false;
      const rep = verifyGstackE2eReceiptH3({
        gstackDir: fakeDir,
        exec: makeStubReceiptExec({
          disableNc: tc.disable,
          onSummarize: () => {
            summarizeCalled = true;
          },
        }),
      });
      expect(rep.passed).toBe(false);
      expect(rep.checks.find((c) => c.id === tc.checkId)?.passed).toBe(false);
      if (tc.disable === "nc5_escaped_receipt" || tc.disable === "nc5_symlink_receipt") {
        expect(summarizeCalled).toBe(false);
      }
    }

    // Unpinned checkout fails closed BEFORE invoking the receipt binary when requirePinnedSha is enabled
    let execCalls = 0;
    const countingExec: H3ReceiptExec = (argv, cwd) => {
      execCalls++;
      return makeStubReceiptExec()(argv, cwd);
    };
    const unpinned = verifyGstackE2eReceiptH3({
      gstackDir: fakeDir,
      exec: countingExec,
      requirePinnedSha: true,
    });
    expect(unpinned.sha_matches_pin).toBe(false);
    expect(unpinned.passed).toBe(false);
    expect(execCalls).toBe(0);

    // Dirty git working tree on a matching SHA also fails closed BEFORE invoking the binary
    const dirtyRepo = mkTmp();
    const gitEnv = { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: dirtyRepo, GIT_CONFIG_NOSYSTEM: "1" };
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: dirtyRepo, env: gitEnv });
    spawnSync("git", ["config", "user.name", "H3 Test"], { cwd: dirtyRepo, env: gitEnv });
    spawnSync("git", ["config", "user.email", "h3@example.invalid"], { cwd: dirtyRepo, env: gitEnv });
    writeFileSync(join(dirtyRepo, "tracked.txt"), "clean\n");
    spawnSync("git", ["add", "tracked.txt"], { cwd: dirtyRepo, env: gitEnv });
    spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: dirtyRepo, env: gitEnv });
    const headSha = spawnSync("git", ["-C", dirtyRepo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    writeFileSync(join(dirtyRepo, "tracked.txt"), "tampered\n");
    const dirtyRep = verifyGstackE2eReceiptH3({
      gstackDir: dirtyRepo,
      expectedPinnedSha: headSha,
      exec: countingExec,
      requirePinnedSha: true,
    });
    expect(dirtyRep.sha_matches_pin).toBe(true);
    expect(dirtyRep.working_tree_clean).toBe(false);
    expect(dirtyRep.passed).toBe(false);
    expect(execCalls).toBe(0);
  }, 15_000);
});

describe("H3 live verification against pinned garrytan/gstack@1179ab34 bin/gstack-e2e-receipt", () => {
  test.skipIf(!PINNED_GSTACK_DIR)(
    "live bin/gstack-e2e-receipt fires E2E_TWIN_UNUSED, E2E_CONTRACT_PIN_CHANGED, E2E_CONTRACT_VIOLATION, E2E_SELF_REPORTED, and PII/secret controls",
    () => {
      const report = verifyGstackE2eReceiptH3({ gstackDir: PINNED_GSTACK_DIR! });
      expect(report.sha_matches_pin).toBe(true);
      expect(report.gstack_head_sha).toBe("1179ab341bd166ba74afbc1ed681b52ce8a3b716");
      expect(report.passed).toBe(true);
      for (const c of report.checks) {
        expect(c.passed).toBe(true);
      }
    },
    30_000,
  );
});
