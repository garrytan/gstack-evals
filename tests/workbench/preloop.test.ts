// Keyless tests for the four pre-loop fixes from #494's second-model review (GST-4351): launch.sh confirms its own ledger
// service bound the port, the grader pin is bound to the script argv runs, and the review-units runner keeps repeated
// journal cells so the smoke's one-session-per-cell check sees them. The cap-before-deadline order is in compare.test.ts.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../../src/cli.ts";
import { capStopFile } from "../../src/trial/review/run.ts";
import { DEADLINE_EXIT, graderPinProblem, graderScript, l1Runner, LAUNCH_UNBOUND_EXIT, reviewUnitsRunner, RunnerCapStop, smokeCellProblems, type ArmRequest, type Exec } from "../../src/workbench/arms.ts";
import type { LoopConfig } from "../../src/workbench/loop.ts";
import { loopConfig } from "./helpers.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "wb-preloop-"));
  dirs.push(d);
  return d;
};
const SHA = (n: number) => n.toString(16).padStart(40, "0");
const lease = { lease_id: "loop-review-r1.0002.abcdef", item: "loop-review-r1", run_id: "review-r1", reserved_micros: 24_000_000, expires_at: "2026-11-30T00:00:00Z", route: { kind: "proxy" as const } };
const request = (dir: string, c: LoopConfig): ArmRequest => ({ dir, arms: [{ role: "candidate", sha: SHA(0xa) }, { role: "best", sha: SHA(1) }, { role: "none", sha: null }], models: c.models, tasks: ["t1"], trials: 1, lease, allowance_usd: 2, record: "/r", ledger: "/l.sqlite" });
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

describe("launch.sh confirms its own ledger service bound the port (GST-4351)", () => {
  /** Runs the real launch.sh with a stub VM runner that only records its calls, against a port another process holds. */
  async function launchOnTakenPort(vm: boolean) {
    const dir = scratch();
    const holder = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    try {
      const calls = join(dir, "ubi-calls");
      const stub = join(dir, "ubi-runner.sh");
      writeFileSync(stub, `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(calls)}\n[ "$1" != up ] || echo vm-test\n`);
      chmodSync(stub, 0o755);
      const ledger = join(dir, "ledger.jsonl");
      writeFileSync(ledger, JSON.stringify({ ts: "2026-11-30T00:00:00Z", item: "wb", kind: "approval", id: "approval", usd_micros: 50_000_000 }) + "\n");
      mkdirSync(join(dir, "run"));
      const env: Record<string, string> = { PATH: process.env.PATH!, HOME: process.env.HOME!, UBI_RUNNER: stub, UBI_RUNNER_STATE: join(dir, "state"), LEDGER: ledger, ITEM: "wb", LEDGER_PORT: String(holder.port), LEDGER_BIND_WAIT_SEC: "5" };
      if (vm) Object.assign(env, { VM_USD_PER_HOUR: "0.5", VM_RESERVE_HOURS: "2" });
      const p = Bun.spawn(["bash", join(REPO_ROOT, "quick/laneb/runner/launch.sh"), join(dir, "run"), "wb-", "10"], { env, stdout: "pipe", stderr: "pipe" });
      const code = await p.exited;
      return { code, stderr: await new Response(p.stderr).text(), calls: existsSync(calls) ? readFileSync(calls, "utf8") : "", rows: readFileSync(ledger, "utf8").trim().split("\n").map((l) => JSON.parse(l)) };
    } finally {
      holder.stop(true);
    }
  }

  test("a port taken after the probe stops launch.sh before any VM starts, with exit 8 and E_LEDGER_PORT_BUSY", async () => {
    const r = await launchOnTakenPort(false);
    expect(r.code).toBe(LAUNCH_UNBOUND_EXIT);
    expect(r.stderr).toMatch(/^E_LEDGER_PORT_BUSY launch\.sh: its own ledger service did not bind 127\.0\.0\.1:\d+/m);
    expect(r.calls).toBe("");
  }, 30_000);

  test("with VM metering on, the VM block reserved before the bind check settles at no hours", async () => {
    const r = await launchOnTakenPort(true);
    expect(r.code).toBe(LAUNCH_UNBOUND_EXIT);
    expect(r.calls).toBe("");
    expect(r.rows.filter((x) => x.id === "wb-vm").map((x) => [x.kind, x.usd_micros])).toEqual([["reserve", 1_000_000], ["settle", 0]]);
  }, 30_000);

  test("an interrupt while the ledger service is still binding starts no VM (GST-4351 review)", async () => {
    const dir = scratch();
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const real = Bun.which("bun")!;
    writeFileSync(join(bin, "bun"), `#!/usr/bin/env bash\nif [ "$2" = serve ]; then sleep 3; fi\nexec ${JSON.stringify(real)} "$@"\n`);
    chmodSync(join(bin, "bun"), 0o755);
    const calls = join(dir, "ubi-calls");
    const stub = join(dir, "ubi-runner.sh");
    writeFileSync(stub, `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(calls)}\n[ "$1" != up ] || echo vm-test\n`);
    chmodSync(stub, 0o755);
    const ledger = join(dir, "ledger.jsonl");
    writeFileSync(ledger, JSON.stringify({ ts: "2026-11-30T00:00:00Z", item: "wb", kind: "approval", id: "approval", usd_micros: 50_000_000 }) + "\n");
    mkdirSync(join(dir, "run"));
    const free = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = free.port;
    free.stop(true);
    const env = { PATH: bin + ":" + process.env.PATH!, HOME: process.env.HOME!, UBI_RUNNER: stub, UBI_RUNNER_STATE: join(dir, "state"), LEDGER: ledger, ITEM: "wb", LEDGER_PORT: String(port), LEDGER_BIND_WAIT_SEC: "10" };
    const p = Bun.spawn(["bash", join(REPO_ROOT, "quick/laneb/runner/launch.sh"), join(dir, "run"), "wb-", "10"], { env, stdout: "pipe", stderr: "pipe" });
    const log = join(dir, "run", "ledger-service.log");
    for (let i = 0; i < 100 && !existsSync(log); i++) await Bun.sleep(50);
    p.kill("SIGTERM");
    expect(await p.exited).toBe(130);
    expect(existsSync(calls) ? readFileSync(calls, "utf8") : "").toBe("");
  }, 30_000);

  test("the L1 runner reports launch.sh's exit 8 as E_LEDGER_PORT_BUSY, never as a generic step failure", async () => {
    const root = scratch();
    mkdirSync(join(root, "l1"));
    writeFileSync(join(root, "l1", "table.json"), JSON.stringify({ jobs: [{ dir: "{run}/pulled/jobs" }], sessions: ["{run}/pulled/out/proxy-sessions.jsonl"] }));
    const runner = { kind: "l1", task_set: "x", timeout_s: 3600, evals_sha: SHA(2), prepare_argv: ["bun", "prepare.ts"], table_config: "l1/table.json", arm_map: { candidate: "a", best: "b", none: "none" }, vm_usd_per_hour: 0.5, vm_reserve_hours: 2 };
    const c = { ...loopConfig(), runner } as LoopConfig;
    const exec: Exec = async (argv, o) => {
      if (!argv.some((a) => a.endsWith("launch.sh"))) return 0;
      writeFileSync(o.log, "E_LEDGER_PORT_BUSY launch.sh: its own ledger service did not bind 127.0.0.1:9911 (see x), so the VM's tunnel could meter against another process; no VM started\n");
      return LAUNCH_UNBOUND_EXIT;
    };
    await expect(l1Runner(c as never, { portTaken: () => false, root, exec }).run(request(scratch(), c))).rejects.toThrow(/^E_LEDGER_PORT_BUSY launch\.sh: its own ledger service did not bind 127\.0\.0\.1:9911/);
  });
});

describe("the grader pin is bound to the script argv runs (GST-4351)", () => {
  test("the script is argv[1] after a known runtime, argv[0] otherwise, and a flag in its place names none", () => {
    expect(graderScript(["bun", "score.ts", "--x"])).toBe("score.ts");
    expect(graderScript(["/usr/bin/python3", "score.py"])).toBe("score.py");
    expect(graderScript(["./score.sh", "data.json"])).toBe("./score.sh");
    expect(graderScript(["score.sh", "data.json"])).toBeNull();
    expect(graderScript(["node", "--inspect", "score.js"])).toBeNull();
    expect(graderScript(["bun"])).toBeNull();
    expect(graderScript([])).toBeNull();
  });

  test("a file elsewhere in argv that matches the pin does not pass for a script that does not", () => {
    const root = scratch();
    writeFileSync(join(root, "score.ts"), "export const v = 2;\n");
    writeFileSync(join(root, "pinned.ts"), "export const v = 1;\n");
    writeFileSync(join(root, "run.sh"), "#!/bin/sh\n");
    const g = (argv: string[], sha256: string) => ({ kind: "command" as const, id: "scorer", argv, sha256 });
    const pinned = sha("export const v = 1;\n");
    expect(graderPinProblem(g(["bun", "pinned.ts"], pinned), root)).toBeNull();
    expect(graderPinProblem(g(["bun", "score.ts", "pinned.ts"], pinned), root)).toMatch(/^grader scorer's script .*score\.ts does not hash to its pinned sha256/);
    expect(graderPinProblem(g(["./run.sh", "pinned.ts"], pinned), root)).toMatch(/script .*run\.sh does not hash/);
    expect(graderPinProblem(g(["./run.sh"], sha("#!/bin/sh\n")), root)).toBeNull();
    expect(graderPinProblem(g(["run.sh"], sha("#!/bin/sh\n")), root)).toMatch(/names no script/);
    expect(graderPinProblem(g(["bun", "--smol", "pinned.ts"], pinned), root)).toMatch(/names no script/);
  });
});

describe("a review-units cap stop survives the try's deadline (GST-4351 review)", () => {
  test("a run stopped at the deadline after a session hit the cap raises a cap stop, not a plain failure", async () => {
    const c = loopConfig();
    const run = (capped: boolean) => reviewUnitsRunner(c as never, { root: "/repo", exec: async (argv) => {
      const out = argv[argv.indexOf("--out") + 1]!;
      mkdirSync(out, { recursive: true });
      if (capped) writeFileSync(capStopFile(out), JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "candidate", unit: "t1", pass: 1 } }) + "\n");
      return DEADLINE_EXIT;
    } }).run(request(scratch(), c));
    await expect(run(true)).rejects.toBeInstanceOf(RunnerCapStop);
    await expect(run(false)).rejects.not.toBeInstanceOf(RunnerCapStop);
  });
});

describe("the review-units runner keeps repeated journal cells (GST-4351)", () => {
  test("a cell journaled twice comes back as two sessions, and the smoke check names it", async () => {
    const c = loopConfig();
    const entry = (arm: string) => JSON.stringify({ cell: { model: "claude-opus-5-5", arm, unit: "t1", pass: 1 }, record: { opened: arm !== "none", check: true, termination: { kind: "completed" } } });
    const exec: Exec = async (argv) => {
      const out = argv[argv.indexOf("--out") + 1]!;
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "cells.ndjson"), [entry("candidate"), entry("best"), entry("none"), entry("candidate")].join("\n") + "\n");
      return 0;
    };
    const sessions = await reviewUnitsRunner(c as never, { root: "/repo", exec }).run(request(scratch(), c));
    expect(sessions.map((s) => s.arm)).toEqual(["candidate", "best", "none", "candidate"]);
    expect(smokeCellProblems(sessions, c.models, ["candidate", "best", "none"], "t1")).toEqual(["candidate on claude-opus-5-5 ran 2 sessions for one cell"]);
  });
});

describe("the review-units smoke refuses a coverage gap", () => {
  // Value: protects=a smoke session whose output was malformed or incomplete fails the smoke, though review-units exits 0 under --allow-coverage-gaps and the session ended without a failure, while a session that wrote findings, wrote none, or wrote no block passes, and the smoke's message names the gap's kind but never the parser's reason, which can quote model output; fails_when=the paid grid launches on a smoke whose output the parser could not read; why_new=a /ship outside voice on the workbench's always-on --allow-coverage-gaps (deferred before standing loops); seam=reviewUnitsRunner's journal read, smokeCellProblems; no_claim=the parser's own rules for malformed and incomplete
  test("a malformed or incomplete smoke pass is a smoke problem; findings, empty and missing are not", async () => {
    const c = loopConfig();
    const entry = (arm: string, parse: Record<string, unknown>) => JSON.stringify({ cell: { model: "claude-opus-5-5", arm, unit: "t1", pass: 1 }, record: { opened: arm !== "none", check: null, termination: { kind: "completed" } }, parse });
    const exec = (lines: string[]): Exec => async (argv) => {
      const out = argv[argv.indexOf("--out") + 1]!;
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "cells.ndjson"), lines.join("\n") + "\n");
      return 0;
    };
    const smoke = async (lines: string[]) => smokeCellProblems(await reviewUnitsRunner(c as never, { root: "/repo", exec: exec(lines) }).run(request(scratch(), c)), c.models, ["candidate", "best", "none"], "t1");
    expect(await smoke([entry("candidate", { kind: "malformed", reason: "JSON Parse error: Unexpected identifier \"SECRET-UNIT-TEXT\"" }), entry("best", { kind: "incomplete", reason: "a finding has no file" }), entry("none", { kind: "findings", findings: [] })])).toEqual([
      "candidate on claude-opus-5-5: coverage gap (malformed output; see the run's cells.ndjson)",
      "best on claude-opus-5-5: coverage gap (incomplete output; see the run's cells.ndjson)",
    ]);
    expect(await smoke([entry("candidate", { kind: "findings", findings: [{ file: "a.ts" }] }), entry("best", { kind: "missing" }), entry("none", { kind: "findings", findings: [] })])).toEqual([]);
  });
});

