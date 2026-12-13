// Keyless tests for the workbench's arm runners, arm cache, grader and exposure detector, and review-units' --lease
// handoff that lets a compare try's admitted lease pay for the review-units run.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../../src/cli.ts";
import { openLease, recordApproval, settleLease } from "../../src/runner/ledger/ledger.ts";
import { LocalLedger } from "../../src/runner/ledger/local.ts";
import type { SpendLease } from "../../src/runner/spend.ts";
import { guardedRig, main as reviewUnits, reviewUnitsExit, stoppableRig } from "../../src/trial/review/cli.ts";
import { capStopFile, JournalCorruptError } from "../../src/trial/review/run.ts";
import { PreflightGateError } from "../../src/rig/preflight-gate.ts";
import { armKey, DEADLINE_EXIT, execLogged, opaqueTaskToken, SIGNAL_EXIT, smokeCellProblems, UnsettledRun, exposed, grade, l1Runner, readCachedArm, reviewFailure, reviewUnitsRunner, RunnerCapStop, tableTemplateProblem, writeCachedArm, type ArmRequest, type ArmSession, type Exec } from "../../src/workbench/arms.ts";
import { PROCEDURAL_CUSTODY, SUITES_DIR, suiteStub } from "../../lanes/review-noloss/suite.ts";
import type { LoopConfig } from "../../src/workbench/loop.ts";
import { collect } from "../cli/helpers.ts";
import { hex, loopConfig, mockOkPreflightFetch, mockOkPreflightSelftest, STUB_PREFLIGHT_ENV } from "./helpers.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const scratch = (root = tmpdir()) => {
  const d = mkdtempSync(join(root, "wb-runners-"));
  dirs.push(d);
  return d;
};
const SHA = (n: number) => n.toString(16).padStart(40, "0");
const lease: SpendLease = { lease_id: "loop-review-r1.0002.abcdef", item: "loop-review-r1", run_id: "review-r1", reserved_micros: 24_000_000, expires_at: "2026-11-30T00:00:00Z", route: { kind: "proxy" } };

/** A checkout with an L1 table template whose paths sit under each step's run dir. */
function l1Root(template: object = { jobs: [{ dir: "{run}/pulled/jobs", instrument: "pilot" }], sessions: ["{run}/pulled/out/proxy-sessions.jsonl"], prefixes: { before: "b", after: "a" } }): string {
  const root = scratch();
  mkdirSync(join(root, "l1"), { recursive: true });
  writeFileSync(join(root, "l1", "table.json"), JSON.stringify(template));
  return root;
}

const SCORER: LoopConfig["grader"] = { kind: "command", id: "scorer", argv: ["bun", "score.ts"], sha256: "0".repeat(64) };
const REAL_UNITS = ["garrytan/gstack#3593@89156431975e", "garrytan/gstack#3596@0be7c3d44339"];

/** A review-units loop on the shipped gsta167-14pr suite, its dev slice written as full unit ids, with a command grader. */
function realSuiteConfig({ runner, ...over }: Partial<LoopConfig> = {}): LoopConfig {
  const base = loopConfig({ grader: SCORER, dev_slice: { tasks: REAL_UNITS, task_digests: [hex(100), hex(101)] }, ...over });
  return { ...base, runner: { ...base.runner, suite: "gsta167-14pr", units: REAL_UNITS, ...(runner ?? {}) } as LoopConfig["runner"] };
}

function request(dir: string, c: LoopConfig): ArmRequest {
  return { dir, arms: [{ role: "candidate", sha: SHA(0xa) }, { role: "best", sha: SHA(1) }, { role: "none", sha: null }], models: c.models, tasks: ["t1", "t2"], trials: 2, lease, allowance_usd: 2, record: "/r", ledger: "/l.sqlite" };
}

describe("the review-units runner", () => {
  test("it runs review-units once per host on the try's lease, with the role arms at their shas", () => {
    const c = loopConfig({ models: [{ id: "claude-opus-5-5", host: "claude" }, { id: "gpt-6.2-sol", host: "codex" }] });
    const r = reviewUnitsRunner(c as LoopConfig & { runner: { kind: "review-units" } } as never, { root: "/repo" });
    const argvs = r.plan(request("/try", c));
    expect(argvs).toHaveLength(2);
    expect(argvs[0]).toEqual(expect.arrayContaining(["review-units", "--host", "claude", "--cap-stops", "--lease", lease.lease_id, "--passes", "2", "--allowance", "2", "candidate=garrytan/gstack@" + SHA(0xa), "best=garrytan/gstack@" + SHA(1), "none"]));
    expect(argvs[1]).not.toContain("--cap-stops");
    expect(argvs[0]).not.toContain("--item");
    expect(argvs[0]).not.toContain("--spend-cap");
    expect(argvs[1]!.slice(argvs[1]!.indexOf("--models"), argvs[1]!.indexOf("--models") + 2)).toEqual(["--models", "gpt-6.2-sol"]);
    expect(r.route("/try")).toEqual({ kind: "proxy" });
  });

  test("it reads the sessions back from the review-units journal, with failures counted apart", async () => {
    const c = loopConfig();
    const dir = scratch();
    const entry = (arm: string, unit: string, pass: number, record: object) => JSON.stringify({ cell: { model: "claude-opus-5-5", arm, unit, pass }, record: { opened: arm !== "none", check: true, termination: { kind: "completed" }, ...record } });
    const exec: Exec = async (argv) => {
      const out = argv[argv.indexOf("--out") + 1]!;
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "cells.ndjson"), [entry("candidate", "t1", 1, {}), entry("best", "t1", 1, { check: false }), entry("none", "t1", 1, { termination: { kind: "timeout" } }), entry("candidate", "t2", 1, { provider_stop: { class: "filtered", signal: null, refusal_part: false } })].join("\n") + "\n");
      return 0;
    };
    const sessions = await reviewUnitsRunner(c as never, { root: "/repo", exec }).run(request(dir, c));
    expect(sessions.map((s) => [s.arm, s.task, s.value, s.failure, s.opened])).toEqual([["candidate", "t1", 1, null, true], ["best", "t1", 0, null, true], ["none", "t1", null, "timeout", false], ["candidate", "t2", null, "safety_stop", true]]);
  });

  test("a review-units run that journals nothing is an error, never an empty result", async () => {
    const c = loopConfig();
    await expect(reviewUnitsRunner(c as never, { root: "/repo", exec: async () => 2 }).run(request(scratch(), c))).rejects.toThrow(/exited 2 with no session journaled/);
  });

  test("a review-units run that exits nonzero after journaling some sessions is an error, so a stopped grid never becomes a result", async () => {
    const c = loopConfig();
    const exec: Exec = async (argv) => {
      const out = argv[argv.indexOf("--out") + 1]!;
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "cells.ndjson"), JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "candidate", unit: "t1", pass: 1 }, record: { opened: true, check: true, termination: { kind: "completed" } } }) + "\n");
      return 10;
    };
    await expect(reviewUnitsRunner(c as never, { root: "/repo", exec }).run(request(scratch(), c))).rejects.toThrow(/exited 10 after journaling 1 session/);
  });

  test("strict journal checks throw E_JOURNAL_CORRUPT on mid-file or terminated corruption after exit 0 without leaking line text", async () => {
    const c = loopConfig();
    const secret = "SEALED_RUNNER_CANARY_4321";
    const validRow = JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "candidate", unit: "t1", pass: 1 }, record: { opened: true, check: true, termination: { kind: "completed" } } });
    const validRow2 = JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "best", unit: "t1", pass: 1 }, record: { opened: true, check: true, termination: { kind: "completed" } } });

    for (const [label, content] of [
      ["mid-file corrupt line", validRow + '\n{"secret":"' + secret + '" bad\n' + validRow2 + "\n"],
      ["terminated corrupt final line", validRow + '\n{"secret":"' + secret + '" bad\n'],
      ["unrecognized parse kind on workbench row", validRow + "\n" + JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "best", unit: secret, pass: 1 }, record: { opened: true, check: true, termination: { kind: "completed" } }, parse: { kind: "malformeD", reason: secret } }) + "\n"],
    ] as const) {
      const exec: Exec = async (argv) => {
        const out = argv[argv.indexOf("--out") + 1]!;
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, "cells.ndjson"), content);
        return 0;
      };
      let caught: unknown = null;
      try {
        await reviewUnitsRunner(c as never, { root: "/repo", exec }).run(request(scratch(), c));
      } catch (err) {
        caught = err;
      }
      expect(caught, label).toBeInstanceOf(JournalCorruptError);
      const err = caught as JournalCorruptError;
      expect(err.code, label).toBe("E_JOURNAL_CORRUPT");
      expect(err.line, label).toBe(2);
      expect(err.message, label).toContain("line 2");
      expect(err.message, label).not.toContain(secret);
    }
  });

  test("unterminated final line after exit 0 is tolerated and visibly reported in the runner log without leaking content", async () => {
    const c = loopConfig();
    const secret = "SEALED_TAIL_RUNNER_CANARY";
    const row1 = JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "candidate", unit: "t1", pass: 1 }, record: { opened: true, check: true, termination: { kind: "completed" } } });
    const row2 = JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "best", unit: "t1", pass: 1 }, record: { opened: true, check: false, termination: { kind: "completed" } } });

    const origErr = console.error;
    const seenErr: string[] = [];
    console.error = (...args: unknown[]) => {
      seenErr.push(args.map(String).join(" "));
    };
    try {
      // Torn partial JSON final line (no trailing newline): preserves row 1 and logs warning.
      const tornDir = scratch();
      const tornExec: Exec = async (argv) => {
        const out = argv[argv.indexOf("--out") + 1]!;
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, "cells.ndjson"), row1 + '\n{"secret":"' + secret);
        return 0;
      };
      const tornSessions = await reviewUnitsRunner(c as never, { root: "/repo", exec: tornExec }).run(request(tornDir, c));
      expect(tornSessions.map((s) => s.arm)).toEqual(["candidate"]);
      const tornLog = readFileSync(join(tornDir, "review-units-claude.log"), "utf8");
      expect(tornLog).toContain("cells.ndjson warning:");
      expect(tornLog).toContain("line 2");
      expect(tornLog).not.toContain(secret);

      // Valid unterminated final line (no trailing newline): preserves both rows and logs warning.
      const validDir = scratch();
      const validExec: Exec = async (argv) => {
        const out = argv[argv.indexOf("--out") + 1]!;
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, "cells.ndjson"), row1 + "\n" + row2);
        return 0;
      };
      const validSessions = await reviewUnitsRunner(c as never, { root: "/repo", exec: validExec }).run(request(validDir, c));
      expect(validSessions.map((s) => [s.arm, s.value])).toEqual([["candidate", 1], ["best", 0]]);
      const validLog = readFileSync(join(validDir, "review-units-claude.log"), "utf8");
      expect(validLog).toContain("cells.ndjson warning:");
      expect(validLog).toContain("line 2");

      // Clean newline-terminated journal writes no warning to the runner log.
      const cleanDir = scratch();
      const cleanExec: Exec = async (argv) => {
        const out = argv[argv.indexOf("--out") + 1]!;
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, "cells.ndjson"), row1 + "\n" + row2 + "\n");
        return 0;
      };
      const cleanSessions = await reviewUnitsRunner(c as never, { root: "/repo", exec: cleanExec }).run(request(cleanDir, c));
      expect(cleanSessions).toHaveLength(2);
      expect(existsSync(join(cleanDir, "review-units-claude.log"))).toBe(false);
    } finally {
      console.error = origErr;
    }
    expect(seenErr.every((line) => !line.includes(secret))).toBe(true);
  });

  test("cap-stop exit 10 and deadline kills are preserved and never masked by E_JOURNAL_CORRUPT", async () => {
    const c = loopConfig();
    const row1 = JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "candidate", unit: "t1", pass: 1 }, record: { opened: true, check: true, termination: { kind: "completed" } } });

    // Exit 10 with torn trailing line preserves RunnerCapStop and valid session count.
    const capTornExec: Exec = async (argv) => {
      const out = argv[argv.indexOf("--out") + 1]!;
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "cells.ndjson"), row1 + '\n{"cell":{"torn');
      return 10;
    };
    let err1: unknown = null;
    try {
      await reviewUnitsRunner(c as never, { root: "/repo", exec: capTornExec }).run(request(scratch(), c));
    } catch (e) {
      err1 = e;
    }
    expect(err1).toBeInstanceOf(RunnerCapStop);
    expect((err1 as Error).message).toMatch(/exited 10 after journaling 1 session/);
    expect((err1 as Error).message).not.toContain("E_JOURNAL_CORRUPT");

    // Exit 10 with terminated corrupt mid-file line still preserves RunnerCapStop.
    const capCorruptExec: Exec = async (argv) => {
      const out = argv[argv.indexOf("--out") + 1]!;
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "cells.ndjson"), row1 + "\n{bad line\n");
      return 10;
    };
    let err2: unknown = null;
    try {
      await reviewUnitsRunner(c as never, { root: "/repo", exec: capCorruptExec }).run(request(scratch(), c));
    } catch (e) {
      err2 = e;
    }
    expect(err2).toBeInstanceOf(RunnerCapStop);
    expect((err2 as Error).message).toMatch(/exited 10 after journaling 1 session/);
    expect((err2 as Error).message).not.toContain("E_JOURNAL_CORRUPT");

    // Deadline kill (exit 143) with cap-stops.ndjson and corrupt journal preserves RunnerCapStop.
    const deadlineCapExec: Exec = async (argv) => {
      const out = argv[argv.indexOf("--out") + 1]!;
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "cells.ndjson"), "{corrupt\n");
      writeFileSync(capStopFile(out), JSON.stringify({ cell: null, at: "2026-12-12T00:00:00Z" }) + "\n");
      return 143;
    };
    let err3: unknown = null;
    try {
      await reviewUnitsRunner(c as never, { root: "/repo", exec: deadlineCapExec }).run(request(scratch(), c));
    } catch (e) {
      err3 = e;
    }
    expect(err3).toBeInstanceOf(RunnerCapStop);
    expect((err3 as Error).message).toMatch(/exited 143 with no session journaled/);

    // Deadline kill (exit 143) without cap-stops.ndjson and corrupt journal preserves exit 143 error (not E_JOURNAL_CORRUPT).
    const deadlineExec: Exec = async (argv) => {
      const out = argv[argv.indexOf("--out") + 1]!;
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "cells.ndjson"), "{corrupt\n");
      return 143;
    };
    let err4: unknown = null;
    try {
      await reviewUnitsRunner(c as never, { root: "/repo", exec: deadlineExec }).run(request(scratch(), c));
    } catch (e) {
      err4 = e;
    }
    expect(err4).toBeInstanceOf(Error);
    expect(err4).not.toBeInstanceOf(RunnerCapStop);
    expect(err4).not.toBeInstanceOf(JournalCorruptError);
    expect((err4 as Error).message).toMatch(/exited 143 with no session journaled/);
  });

  test("transcripts are found under each unit's task directory from units.json, not under the suite unit id", async () => {
    const c = loopConfig();
    const exec: Exec = async (argv) => {
      const out = argv[argv.indexOf("--out") + 1]!;
      mkdirSync(join(out, "runs", "claude-opus-5-5", "candidate", "gstack-3593-abcdef01", "p1", "host"), { recursive: true });
      writeFileSync(join(out, "runs", "claude-opus-5-5", "candidate", "gstack-3593-abcdef01", "p1", "host", "transcript.ndjson"), "PROCEDURE\n");
      writeFileSync(join(out, "units.json"), JSON.stringify({ units: [{ id: "garrytan/gstack#3593", task: "gstack-3593-abcdef01" }] }));
      writeFileSync(join(out, "cells.ndjson"), JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "candidate", unit: "garrytan/gstack#3593", pass: 1 }, record: { opened: true, check: true, termination: { kind: "completed" } } }) + "\n");
      return 0;
    };
    const [one] = await reviewUnitsRunner(c as never, { root: "/repo", exec }).run(request(scratch(), c));
    expect(one!.task).toBe("garrytan/gstack#3593");
    expect(one!.transcript).toEndWith(join("gstack-3593-abcdef01", "p1", "host", "transcript.ndjson"));
    expect(one!.files).toContain(one!.transcript!);
  });

  test("each Codex invocation gets an arms file with only the arms it runs, and the cache key follows the file's content", async () => {
    const dir = scratch();
    const file = join(dir, "codex-arms.json");
    const spec = { effort: "high", hook_trust: true, settings: {}, gstack_config: {}, switches: [], install: null, told_prefix: null };
    writeFileSync(file, JSON.stringify({ schema_version: 1, bin: null, arms: { candidate: spec, best: spec, none: { ...spec, hook_trust: false } } }));
    const base = loopConfig({ models: [{ id: "gpt-6.2-sol", host: "codex" }] });
    const c = { ...base, runner: { ...base.runner, codex_arms: file } } as LoopConfig;
    const seen: string[] = [];
    const exec: Exec = async (argv) => {
      seen.push(readFileSync(argv[argv.indexOf("--codex-arms") + 1]!, "utf8"));
      const out = argv[argv.indexOf("--out") + 1]!;
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "cells.ndjson"), "");
      return 0;
    };
    const r = reviewUnitsRunner(c as never, { root: "/repo", exec });
    await r.run({ ...request(join(dir, "smoke"), c), arms: [{ role: "candidate", sha: SHA(0xa) }, { role: "best", sha: SHA(1) }] });
    await r.run(request(join(dir, "grid"), c));
    expect(seen.map((t) => Object.keys(JSON.parse(t).arms).sort())).toEqual([["best", "candidate"], ["best", "candidate", "none"]]);
    const m = c.models[0]!;
    const before = armKey(r, m, { role: "none", sha: null }, "slice", 1).sha256;
    writeFileSync(file, JSON.stringify({ schema_version: 1, bin: "/usr/bin/codex", arms: { candidate: spec, best: spec, none: spec } }));
    expect(armKey(r, m, { role: "none", sha: null }, "slice", 1).sha256).not.toBe(before);
  });

  test("the cache key follows a suite file's content", () => {
    const dir = scratch();
    const suite = join(dir, "suite.json");
    writeFileSync(suite, JSON.stringify({ id: "a" }));
    const base = loopConfig();
    const c = { ...base, runner: { ...base.runner, suite } } as LoopConfig;
    const r = reviewUnitsRunner(c as never, { root: "/repo" });
    const m = c.models[0]!;
    const before = armKey(r, m, { role: "none", sha: null }, "slice", 1).sha256;
    expect(armKey(r, m, { role: "none", sha: null }, "slice", 1).sha256).toBe(before);
    writeFileSync(suite, JSON.stringify({ id: "b" }));
    expect(armKey(r, m, { role: "none", sha: null }, "slice", 1).sha256).not.toBe(before);
  });

  test("the runner's preflight refuses a checkout off evals_sha or with tracked changes", () => {
    const c = realSuiteConfig();
    const at = (head: string | null, dirty: boolean) => reviewUnitsRunner(c as never, { root: "/repo", checkout: () => ({ head, dirty }) }).preflight!();
    expect(at(c.runner.evals_sha, false)).toBeNull();
    expect(at(SHA(9), false)).toMatch(/not the loop's evals_sha/);
    expect(at(c.runner.evals_sha, true)).toMatch(/tracked changes/);
  });

  test("clamped grid lease scales --parallel down with expected-spend headroom so later rounds do not CAP_STOP", () => {
    const c = loopConfig({ session_allowance_usd: 25, smoke_session_usd: 1, per_try_cap_usd: 100 });
    const runner = reviewUnitsRunner(c as never, { root: "/repo" });
    const req = {
      dir: "/tmp/grid",
      arms: [{ role: "candidate" as const, sha: SHA(0xa) }],
      models: c.models,
      tasks: Array.from({ length: 20 }, (_, i) => "u" + (i + 1)),
      trials: 1,
      lease: { lease_id: "l1", item: "i1", run_id: "r1", reserved_micros: 100_000_000, expires_at: "", route: { kind: "proxy" as const } },
      allowance_usd: 25,
      record: "/r",
      ledger: "/l.sqlite",
    };
    const argv = runner.plan(req)[0]!;
    const idx = argv.indexOf("--parallel");
    expect(idx).toBeGreaterThan(-1);
    // 20 sessions at $1 expected (19 prior * 1.35 = $25.65 -> $74.35 headroom / $25 = 2 parallel, leaving $50 headroom).
    expect(Number(argv[idx + 1])).toBe(2);
  });

  test("terminations map to failure classes, and a provider filter is a safety stop", () => {
    const f = (termination: object, provider_stop?: object) => reviewFailure({ termination, provider_stop } as never);
    expect(f({ kind: "completed" })).toBeNull();
    expect(f({ kind: "turn_cap" })).toBeNull();
    expect(f({ kind: "timeout" })).toBe("timeout");
    expect(f({ kind: "missing", code: "UPSTREAM" })).toBe("upstream");
    expect(f({ kind: "missing", code: "E_ALLOWANCE" })).toBe("upstream");
    expect(reviewFailure({ termination: { kind: "missing", code: "E_ALLOWANCE" } } as never, { allowanceExhausted: true })).toBe("allowance_stop");
    expect(f({ kind: "missing", code: "DR_ALLOWANCE_STOP" })).toBe("allowance_stop");
    expect(reviewFailure({ termination: { kind: "missing", code: "UPSTREAM" } } as never, { codexAllowanceStops: 1 })).toBe("allowance_stop");
    expect(reviewFailure({ termination: { kind: "missing", code: "E_ALLOWANCE" } } as never, { codexAllowanceStops: 1 })).toBe("allowance_stop");
    expect(reviewFailure({ termination: { kind: "missing", code: "E_INFRA_FAILURE" } } as never, { codexAllowanceStops: 1 })).toBe("upstream");
    expect(f({ kind: "cap_stop" })).toBe("cap_stop");
    expect(f({ kind: "allowance_stop" })).toBe("allowance_stop");
    expect(f({ kind: "arm_failure", failure: "refusal" })).toBe("safety_stop");
    expect(f({ kind: "arm_failure", failure: "harness_crash" })).toBe("arm_failure");
    expect(f({ kind: "completed" }, { class: "filtered", signal: null, refusal_part: false })).toBe("safety_stop");
  });
});

describe("the L1 runner", () => {
  test("it prepares, launches and tables in order on its own L1 ledger, whose approval row is the lease", async () => {
    const base = loopConfig();
    const root = l1Root();
    const c = { ...base, runner: { kind: "l1", task_set: "swerebench-r3a4", timeout_s: 3600, evals_sha: SHA(2), prepare_argv: ["bun", "prepare.ts"], table_config: "l1/table.json", arm_map: { candidate: "after-t", best: "before-t", none: "none" }, vm_usd_per_hour: 0.5, vm_reserve_hours: 2 } } as LoopConfig;
    const dir = scratch();
    const seen: { argv: string[]; env: Record<string, string | undefined> }[] = [];
    const exec: Exec = async (argv, o) => {
      seen.push({ argv, env: o.env });
      if (argv.some((a) => a.endsWith("table.ts"))) writeFileSync(argv.at(-1)!, ["after-t", "before-t", "none"].map((arm, i) => JSON.stringify({ model: "claude-opus-5-5", arm, task: "t1", outcome: i === 2 ? "contaminated" : "graded", pass: i === 0, load_investigate: i < 2, complete: i === 0 })).join("\n") + "\n");
      return 0;
    };
    const r = l1Runner(c as never, { portTaken: () => false, root, exec, env: { UBI_OWNER: "GEVA-613" } });
    const sessions = await r.run(request(dir, c));
    expect(seen.map((s) => s.argv[1])).toEqual(["prepare.ts", join(root, "quick/laneb/runner/launch.sh"), join(root, "quick/laneb/l1/table.ts")]);
    expect(seen[1]!.argv.slice(2)).toEqual([join(dir, "run"), "review-r1-", "24"]);
    expect(seen[0]!.env).toMatchObject({ LEDGER: join(dir, "l1-ledger.jsonl"), ITEM: "loop-review-r1", UBI_OWNER: "GEVA-613" });
    expect(JSON.parse(readFileSync(seen[0]!.env.WORKBENCH_REQUEST!, "utf8")).arms).toEqual([{ role: "candidate", arm: "after-t", ref: "garrytan/gstack@" + SHA(0xa) }, { role: "best", arm: "before-t", ref: "garrytan/gstack@" + SHA(1) }, { role: "none", arm: "none", ref: null }]);
    expect(JSON.parse(readFileSync(join(dir, "l1-ledger.jsonl"), "utf8").split("\n")[0]!)).toMatchObject({ kind: "approval", usd_micros: 24_000_000, lease_id: lease.lease_id });
    expect(sessions.map((s) => [s.arm, s.value, s.failure, s.opened, s.procedure])).toEqual([["candidate", 1, null, true, true], ["best", 0, null, true, false], ["none", null, "contaminated", false, false]]);
    expect(r.route(dir)).toEqual({ kind: "l1-ledger", ledger: join(dir, "l1-ledger.jsonl") });
  });

  test("a failed L1 step stops the run and names its log", async () => {
    const c = { ...loopConfig(), runner: { kind: "l1", task_set: "x", timeout_s: 3600, evals_sha: SHA(2), prepare_argv: ["false"], table_config: "l1/table.json", arm_map: { candidate: "a", best: "b", none: "none" }, vm_usd_per_hour: 0.5, vm_reserve_hours: 2 } } as LoopConfig;
    await expect(l1Runner(c as never, { portTaken: () => false, root: l1Root(), exec: async () => 3 }).run(request(scratch(), c))).rejects.toThrow(/L1 step 1 .* exited 3/);
  });
});

describe("the arm cache, grader and exposure", () => {
  test("the cache key changes with the arm's sha, the model, the slice, the trials and the harness pins", () => {
    const c = loopConfig();
    const r = reviewUnitsRunner(c as never, { root: "/repo" });
    const m = c.models[0]!;
    const k = armKey(r, m, { role: "best", sha: SHA(1) }, "slice", 1);
    expect(armKey(r, m, { role: "none", sha: SHA(1) }, "slice", 1).sha256).toBe(k.sha256);
    for (const other of [armKey(r, m, { role: "best", sha: SHA(3) }, "slice", 1), armKey(r, { id: "gpt-6.2-sol", host: "codex" }, { role: "best", sha: SHA(1) }, "slice", 1), armKey(r, m, { role: "best", sha: SHA(1) }, "slice-2", 1), armKey(r, m, { role: "best", sha: SHA(1) }, "slice", 2), armKey(reviewUnitsRunner({ ...c, runner: { ...c.runner, timeout_s: 60 } } as never, { root: "/repo" }), m, { role: "best", sha: SHA(1) }, "slice", 1)]) expect(other.sha256).not.toBe(k.sha256);
    const dir = scratch();
    writeCachedArm(dir, { key: k, role: "best", model: m.id, try: 0, sessions: [] });
    expect(readCachedArm(dir, k)).toMatchObject({ try: 0 });
    expect(readCachedArm(dir, armKey(r, m, { role: "best", sha: SHA(3) }, "slice", 1))).toBeNull();
  });

  test("a command grader scores sessions from its scores.jsonl, and a session with no outcome stays unscored", async () => {
    const dir = scratch();
    const sessions: ArmSession[] = [
      { model: "m", arm: "candidate", task: "t1", trial: 1, value: null, failure: null, opened: true, procedure: null, transcript: null, files: [] },
      { model: "m", arm: "best", task: "t1", trial: 1, value: null, failure: "upstream", opened: true, procedure: null, transcript: null, files: [] },
    ];
    const exec: Exec = async (argv) => {
      writeFileSync(argv.at(-1)!, [{ model: "m", arm: "candidate", task: "t1", trial: 1, value: 0.75 }, { model: "m", arm: "best", task: "t1", trial: 1, value: 1 }].map((x) => JSON.stringify(x)).join("\n") + "\n");
      return 0;
    };
    const graded = await grade({ kind: "command", id: "scorer", argv: ["bun", "score.ts"], sha256: "0".repeat(64) }, sessions, dir, { root: dir, exec });
    expect(graded.map((s) => s.value)).toEqual([0.75, null]);
    await expect(grade({ kind: "command", id: "scorer", argv: ["x"], sha256: "0".repeat(64) }, sessions, scratch(), { root: dir, exec: async () => 1 })).rejects.toThrow(/grader scorer exited 1/);
  });

  test("a session is exposed only when it opened the skill and its transcript shows the procedure", () => {
    const dir = scratch();
    const t = join(dir, "t.txt");
    writeFileSync(t, "loaded review/SKILL.md\n## Specialists dispatched");
    const s = (opened: boolean | null, transcript: string | null, procedure: boolean | null = null): ArmSession => ({ model: "m", arm: "candidate", task: "t", trial: 1, value: 1, failure: null, opened, procedure, transcript, files: [] });
    expect(exposed({ kind: "opened", procedure_pattern: "Specialists dispatched", min_rate: 0.5 }, s(true, t))).toBe(true);
    expect(exposed({ kind: "opened", procedure_pattern: "Specialists dispatched", min_rate: 0.5 }, s(false, t))).toBe(false);
    expect(exposed({ kind: "opened", procedure_pattern: "Specialists dispatched", min_rate: 0.5 }, s(true, null))).toBe(false);
    expect(exposed({ kind: "transcript-regex", open_pattern: "review/SKILL\\.md", procedure_pattern: "Specialists", min_rate: 0.5 }, s(null, t))).toBe(true);
    expect(exposed({ kind: "harness", min_rate: 0.5 }, s(true, null, true))).toBe(true);
    expect(exposed({ kind: "harness", min_rate: 0.5 }, s(true, null, false))).toBe(false);
    expect(exposed({ kind: "harness", min_rate: 0.5 }, s(null, null, true))).toBe(false);
  });
});

describe("review-units --lease", () => {
  const base = (out: string) => ["--suite", "gsta167-14pr", "--units", "3593", "--models", "claude-opus-5-5", "--out", out, "--source", "garrytan/gstack=/nowhere", "--arms", "none"];
  test("--lease takes its item and amount from the open lease, refuses --item or --spend-cap beside it, and refuses a closed lease", async () => {
    const dir = scratch(REPO_ROOT);
    const record = join(dir, "record");
    recordApproval(record, { action: "init", item: "loop-x", cap_micros: 50_000_000, quotes: [{ words: "w", by: "b", source: "s" }], admission: "warn" });
    const local = LocalLedger.open(join(dir, "l.sqlite"));
    const open = openLease(record, local, { item: "loop-x", run_id: "loop-x", amount_micros: 12_000_000, requireAdmission: () => null });
    const run = async (argv: string[]) => {
      const io = collect();
      const code = await reviewUnits(argv, io, {});
      return { code, ...io.text() };
    };
    const out = join(dir, "out");
    expect((await run([...base(out), "--lease", open.lease_id, "--item", "loop-x", "--record", record, "--dry-run"])).err).toMatch(/^E_USAGE .*--lease names its line item and amount/);
    const dry = await run([...base(out), "--lease", open.lease_id, "--record", record, "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("spend cap $12.00");
    settleLease(record, local, open.lease_id);
    expect((await run([...base(out), "--lease", open.lease_id, "--record", record, "--dry-run"])).err).toMatch(/^E_USAGE review-units: E_LEASE_CLOSED/);
    local.close();
  });

  test("--lease on an item that requires admission needs the trial proof, as the --item path does", async () => {
    const dir = scratch(REPO_ROOT);
    const record = join(dir, "record");
    recordApproval(record, { action: "init", item: "loop-y", cap_micros: 50_000_000, quotes: [{ words: "w", by: "b", source: "s" }], admission: "required" });
    const local = LocalLedger.open(join(dir, "l.sqlite"));
    const open = openLease(record, local, { item: "loop-y", run_id: "loop-y", amount_micros: 12_000_000, requireAdmission: () => null });
    const io = collect();
    expect(await reviewUnits([...base(join(dir, "out")), "--lease", open.lease_id, "--record", record, "--dry-run"], io, {})).toBe(2);
    expect(io.text().err).toMatch(/E_RIG_UNPROVEN line item loop-y requires admission/);
    local.close();
  });
});

describe("hardening before try 0 (GST-4282)", () => {
  const good = () => ({ head: SHA(2), dirty: false });

  test("a native grader on review units is refused at preflight, and a native grader never scores an unfailed session it has no outcome for", async () => {
    const c = realSuiteConfig({ grader: { kind: "native", id: "review-units-check" } });
    expect(reviewUnitsRunner(c as never, { root: "/repo", checkout: good }).preflight!()).toMatch(/grader review-units-check is native, but a review unit's session carries no native score/);
    const s = (failure: ArmSession["failure"], value: number | null): ArmSession => ({ model: "m", arm: "candidate", task: "t1", trial: 1, value, failure, opened: true, procedure: null, transcript: null, files: [] });
    await expect(grade({ kind: "native", id: "n" }, [s(null, 1), s(null, null)], scratch(), { root: "/repo" })).rejects.toThrow(/native grader n has no outcome for 1 session/);
    expect((await grade({ kind: "native", id: "n" }, [s(null, 1), s("timeout", null)], scratch(), { root: "/repo" })).map((x) => x.value)).toEqual([1, null]);
  });

  test("short unit refs in the dev slice are refused at preflight with each full id, before any lease", () => {
    const at = (tasks: string[]) => reviewUnitsRunner(realSuiteConfig({ dev_slice: { tasks, task_digests: tasks.map((_, i) => hex(100 + i)) } }) as never, { root: "/repo", checkout: good }).preflight!();
    expect(at(REAL_UNITS)).toBeNull();
    expect(at(["3593", REAL_UNITS[1]!])).toBe("dev_slice names 1 unit(s) by something other than their full unit id, and review-units reports sessions by full id, so the grid check would fail after spending: \"3593\" is garrytan/gstack#3593@89156431975e; write each dev task as its full id");
    expect(at([REAL_UNITS[0]!, "99999"])).toMatch(/"99999": "99999" names no unit of suite gsta167-14pr/);
  });

  test("a sealed stub keys by its sealed copy under sealed_root, never by an error message; without a loadable copy preflight refuses", () => {
    const stubbed = realSuiteConfig({ runner: { suite: "planrev-ceo-r1a" } as never });
    const bare = reviewUnitsRunner(stubbed as never, { root: "/repo", checkout: good });
    expect(bare.preflight!()).toMatch(/^suite planrev-ceo-r1a does not load.*pass --sealed-root/);
    expect(() => armKey(bare, stubbed.models[0]!, { role: "none", sha: null }, "slice", 1)).toThrow(/sealed stub that does not load; set runner.sealed_root/);
    const root = scratch();
    const full = JSON.parse(readFileSync(join(SUITES_DIR, "gsta167-14pr.json"), "utf8"));
    const text = JSON.stringify({ ...full, id: "wb-sealed-test", sealed: true }, null, 2) + "\n";
    mkdirSync(join(root, "suites"));
    writeFileSync(join(root, "suites", "wb-sealed-test.json"), text);
    for (const dir of full.catalogs as string[]) cpSync(join(REPO_ROOT, dir), join(root, dir), { recursive: true });
    const stub = join(scratch(), "wb-sealed-test.json");
    writeFileSync(stub, JSON.stringify(suiteStub({ ...full, id: "wb-sealed-test", sealed: true }, text, root, PROCEDURAL_CUSTODY + " (test fixture)")));
    const c = realSuiteConfig({ runner: { suite: stub, sealed_root: root } as never });
    const r = reviewUnitsRunner(c as never, { root: "/repo", checkout: good });
    expect(r.preflight!()).toBeNull();
    expect(r.pins(c.models[0]!).fixture_tree).toMatchObject({ suite_sha256: createHash("sha256").update(text).digest("hex") });
    const argv = r.plan(request("/try", c))[0]!;
    expect(argv.slice(argv.indexOf("--sealed-root"), argv.indexOf("--sealed-root") + 2)).toEqual(["--sealed-root", root]);
    expect(reviewUnitsRunner(realSuiteConfig({ runner: { suite: stub, sealed_root: scratch() } as never }) as never, { root: "/repo", checkout: good }).preflight!()).toMatch(/^suite .* does not load/);
  });

  test("a command grader's partial or malformed output is refused with opaque task tokens, and an explicit null is an allowed no outcome", async () => {
    const sealedTask = "/sealed/private-repo#42@deadbeef";
    const unexpectedTask = "/sealed/unplanned-repo#99@cafebabe";
    const tok = opaqueTaskToken(sealedTask);
    const unexpectedTok = opaqueTaskToken(unexpectedTask);
    const sessions: ArmSession[] = ["candidate", "best"].map((arm) => ({ model: "m", arm: arm as ArmSession["arm"], task: sealedTask, trial: 1, value: null, failure: null, opened: true, procedure: null, transcript: null, files: [] }));
    const row = (arm: string, value: unknown, task = sealedTask) => JSON.stringify({ model: "m", arm, task, trial: 1, value });
    const run = (lines: string[]) => grade(SCORER, sessions, scratch(), { root: "/repo", exec: async (argv) => (writeFileSync(argv.at(-1)!, lines.join("\n") + "\n"), 0) });
    expect((await run([row("candidate", 0.5), row("best", null)])).map((s) => s.value)).toEqual([0.5, null]);

    for (const [lines, mustContain, forbidden] of [
      [[row("candidate", 0.5)], "1 scoreable session(s) have no row, such as m best " + tok + " 1", sealedTask],
      [[row("candidate", 0.5), row("best", 1), row("best", 0)], "line 3 scores m best " + tok + " 1 a second time", sealedTask],
      [[row("candidate", 0.5), row("best", 1), row("best", 1, unexpectedTask)], "line 3 scores a session it was not given (m best " + unexpectedTok + " 1)", unexpectedTask],
    ] as const) {
      let msg = "";
      try {
        await run([...lines]);
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toContain(mustContain);
      expect(msg).not.toContain(forbidden);
    }
    await expect(run([row("candidate", "0.5"), row("best", 1)])).rejects.toThrow(/line 1 is not \{model, arm, task, trial, value\}/);
    await expect(run(["{not json", row("best", 1)])).rejects.toThrow(/line 1 is not JSON/);

    // Native grader and smokeCellProblems also emit opaque task tokens rather than raw sealed task IDs.
    let nativeErr = "";
    try {
      await grade({ kind: "native", id: "n" }, [{ ...sessions[0]!, value: null }], scratch(), { root: "/repo" });
    } catch (e) {
      nativeErr = (e as Error).message;
    }
    expect(nativeErr).toContain(tok);
    expect(nativeErr).not.toContain(sealedTask);

    const smokeProbs = smokeCellProblems(
      [{ ...sessions[0]!, task: unexpectedTask, trial: 1 }],
      [{ id: "m" }],
      ["candidate"],
      sealedTask,
    );
    expect(smokeProbs.join("\n")).toContain(unexpectedTok);
    expect(smokeProbs.join("\n")).not.toContain(unexpectedTask);
  });

  test("review-units exits 10 for a cap stop on a --lease run, and the runner raises it as a cap stop", async () => {
    expect(reviewUnitsExit({ stops: [], stopped: false }, true)).toBe(0);
    expect(reviewUnitsExit({ stops: [{}], stopped: true }, true)).toBe(10);
    expect(reviewUnitsExit({ stops: [{}], stopped: false }, true)).toBe(2);
    expect(reviewUnitsExit({ stops: [{}], stopped: true }, false)).toBe(2);
    const c = loopConfig();
    const capped = reviewUnitsRunner(c as never, { root: "/repo", exec: async () => 10 }).run(request(scratch(), c));
    await expect(capped).rejects.toBeInstanceOf(RunnerCapStop);
    await expect(reviewUnitsRunner(c as never, { root: "/repo", exec: async () => 2 }).run(request(scratch(), c))).rejects.not.toBeInstanceOf(RunnerCapStop);
  });

  test("L1 always meters the VM at the loop's rate, holds its blocks in each run's lease, and a launch cap stop is raised as one", async () => {
    const runner = { kind: "l1", task_set: "x", timeout_s: 3600, evals_sha: SHA(2), prepare_argv: ["bun", "prepare.ts"], table_config: "l1/table.json", arm_map: { candidate: "a", best: "b", none: "none" }, vm_usd_per_hour: 0.5, vm_reserve_hours: 2 };
    const c = { ...loopConfig(), runner, try_hours: 6 } as LoopConfig;
    const root = l1Root();
    const envs: Record<string, string | undefined>[] = [];
    const r = l1Runner(c as never, { portTaken: () => false, root, exec: async (argv, o) => (envs.push(o.env), argv.some((a) => a.endsWith("launch.sh")) ? 9 : 0), env: { VM_USD_PER_HOUR: "", VM_RESERVE_HOURS: "99" } });
    expect(r.overhead_micros).toBe(4_000_000);
    await expect(r.run(request(scratch(), c))).rejects.toThrow(RunnerCapStop);
    expect(envs.map((e) => [e.VM_USD_PER_HOUR, e.VM_RESERVE_HOURS, e.VM_EXTEND_LEAD_SEC])).toEqual([["0.5", "2", "1800"], ["0.5", "2", "1800"]]);
    const dir = scratch();
    const stopped = l1Runner(c as never, { portTaken: () => false, root, exec: async (argv) => {
      if (argv.some((a) => a.endsWith("launch.sh"))) {
        mkdirSync(join(dir, "run"), { recursive: true });
        writeFileSync(join(dir, "run", "vm-cap-stop"), "the ledger refused VM block 2\n");
      }
      return 0;
    } });
    await expect(stopped.run(request(dir, c))).rejects.toThrow(/launch.sh stopped at the lease's cap \(the ledger refused VM block 2\)/);
    const dir2 = scratch();
    const outage = l1Runner(c as never, { portTaken: () => false, root, exec: async (argv) => {
      if (!argv.some((a) => a.endsWith("launch.sh"))) return 0;
      mkdirSync(join(dir2, "run"), { recursive: true });
      writeFileSync(join(dir2, "run", "vm-cap-stop"), "the ledger service gave no answer (HTTP 000) before VM block 1 ran out\n");
      return 1;
    } });
    const failed = await outage.run(request(dir2, c)).catch((e) => e);
    expect(failed).toBeInstanceOf(Error);
    expect(failed).not.toBeInstanceOf(RunnerCapStop);
    const dir3 = scratch();
    const proxy = l1Runner(c as never, { portTaken: () => false, root, exec: async (argv) => {
      if (!argv.some((a) => a.endsWith("launch.sh"))) return 0;
      mkdirSync(join(dir3, "run", "pulled", "out"), { recursive: true });
      writeFileSync(join(dir3, "run", "pulled", "out", "cap-stop.json"), JSON.stringify({ cap_stop: true }) + "\n");
      return 1;
    } });
    await expect(proxy.run(request(dir3, c))).rejects.toThrow(RunnerCapStop);
  });

  test("L1's table reads a config bound to the step's own run dir, and a template path outside it is refused", async () => {
    const runner = { kind: "l1", task_set: "x", timeout_s: 3600, evals_sha: SHA(2), prepare_argv: ["bun", "prepare.ts"], table_config: "l1/table.json", arm_map: { candidate: "a", best: "b", none: "none" }, vm_usd_per_hour: 0.5, vm_reserve_hours: 2 };
    const c = { ...loopConfig(), runner } as LoopConfig;
    const root = l1Root();
    const dir = scratch();
    let table: string[] = [];
    const exec: Exec = async (argv) => {
      if (argv.some((a) => a.endsWith("table.ts"))) {
        table = argv;
        writeFileSync(argv.at(-1)!, "");
      }
      return 0;
    };
    await l1Runner(c as never, { portTaken: () => false, root, exec, checkout: good }).run(request(dir, c));
    expect(table[2]).toBe(join(dir, "table-config.json"));
    expect(JSON.parse(readFileSync(table[2]!, "utf8"))).toMatchObject({ jobs: [{ dir: join(dir, "run", "pulled/jobs") }], sessions: [join(dir, "run", "pulled/out/proxy-sessions.jsonl")] });
    expect(l1Runner(c as never, { portTaken: () => false, root, checkout: good }).preflight!()).toBeNull();
    for (const template of [{ jobs: [{ dir: "/earlier/run/pulled/jobs" }], sessions: ["{run}/s.jsonl"] }, { jobs: [{ dir: "{run}/../other/jobs" }], sessions: ["{run}/s.jsonl"] }, { jobs: [{ dir: "{run}/jobs" }], sessions: [] }]) {
      const bad = l1Root(template);
      expect(l1Runner(c as never, { portTaken: () => false, root: bad, checkout: good }).preflight!()).toMatch(/table_config .* (names 1 path|needs jobs and sessions)/);
      await expect(l1Runner(c as never, { portTaken: () => false, root: bad, exec }).run(request(scratch(), c))).rejects.toThrow(/table_config/);
    }
    expect(tableTemplateProblem(root, "../escape.json")).toMatch(/is not a path inside the checkout/);
  });

  test("a command still running at the try's deadline is stopped", async () => {
    const dir = scratch();
    const started = Date.now();
    const code = await execLogged(["sleep", "30"], { cwd: dir, env: process.env, log: join(dir, "log"), deadline_ms: Date.now() + 300 });
    expect(code).toBe(DEADLINE_EXIT);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(readFileSync(join(dir, "log"), "utf8")).toContain("deadline passed");
    expect(await execLogged(["true"], { cwd: dir, env: process.env, log: join(dir, "log2"), deadline_ms: Date.now() + 60_000 })).toBe(0);
    const t1 = Date.now();
    expect(await execLogged(["bash", "-c", "(sleep 30) & sleep 30"], { cwd: dir, env: process.env, log: join(dir, "log3"), deadline_ms: Date.now() + 300 })).toBe(DEADLINE_EXIT);
    expect(Date.now() - t1).toBeLessThan(15_000);
    let seen: number | undefined;
    await grade(SCORER, [], dir, { root: dir, deadline_ms: 42, exec: async (argv, o) => ((seen = o.deadline_ms), writeFileSync(argv.at(-1)!, ""), 0) });
    expect(seen).toBe(42);
  });
});


describe("stopping a leased review-units run (GST-4282 review)", () => {
  test("SIGTERM's terminate stops every open agent session, refuses new ones and closes the rig once", async () => {
    const stops: string[] = [];
    let closes = 0;
    const sandbox = { isolation: "docker", agent: (task: string) => ({ exec: () => ({}), spawn: () => ({}), stop: () => stops.push(task) }) };
    const rig = { sandbox: () => sandbox, judgeSandbox: () => sandbox, close: async () => (closes++, { committed: 5, unknown: 0, lease_id: "l" }) };
    const s = stoppableRig(rig as never);
    const a = s.rig.sandbox("best", false).agent("a", {} as never);
    s.rig.sandbox("best", false).agent("b", {} as never);
    a.stop();
    expect(stops).toEqual(["a"]);
    expect(await s.terminate()).toEqual({ committed: 5, unknown: 0, lease_id: "l" });
    expect(stops).toEqual(["a", "b"]);
    expect(() => s.rig.judgeSandbox().agent("c", {} as never)).toThrow(/stopping on SIGTERM/);
    await s.rig.close();
    expect(closes).toBe(1);
  });

  test("a signal compare receives while a harness command runs is passed on to the command", async () => {
    const dir = scratch();
    const before = process.listeners("SIGTERM").length;
    const started = Date.now();
    const running = execLogged(["sleep", "30"], { cwd: dir, env: process.env, log: join(dir, "log") });
    await Bun.sleep(200);
    process.emit("SIGTERM", "SIGTERM");
    expect(await running).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(process.listeners("SIGTERM")).toHaveLength(before);
  });
});


describe("signals and the deadline reach a harness command the way its own cleanup expects (GST-4282 review)", () => {
  test("at the deadline only the command gets SIGTERM, so its background children keep running while its trap tears down", async () => {
    const dir = scratch();
    const script = '(sleep 1; echo bg-finished) & bg=$!; trap \'wait $bg; exit 143\' TERM; sleep 30 & wait $!';
    expect(await execLogged(["bash", "-c", script], { cwd: dir, env: process.env, log: join(dir, "log"), deadline_ms: Date.now() + 300 })).toBe(DEADLINE_EXIT);
    expect(readFileSync(join(dir, "log"), "utf8")).toContain("bg-finished");
  });

  test("a SIGINT compare receives reaches the command as SIGTERM", async () => {
    const dir = scratch();
    const running = execLogged(["bash", "-c", 'sleep 30 & bg=$!; trap \'echo got-term; kill $bg; exit 143\' TERM; wait'], { cwd: dir, env: process.env, log: join(dir, "log") });
    await Bun.sleep(300);
    process.emit("SIGINT", "SIGINT");
    expect(await running).toBe(143);
    expect(readFileSync(join(dir, "log"), "utf8")).toContain("got-term");
  });
});



describe("final hardening before try 0 (GST-4300)", () => {
  const l1Config = () => ({ ...loopConfig(), runner: { kind: "l1", task_set: "x", timeout_s: 3600, evals_sha: SHA(2), prepare_argv: ["bun", "prepare.ts"], table_config: "l1/table.json", arm_map: { candidate: "a", best: "b", none: "none" }, vm_usd_per_hour: 0.5, vm_reserve_hours: 2 }, try_hours: 6 }) as LoopConfig;
  /** An L1 runner whose launch step runs launch(dir, o) and whose other steps succeed without output. */
  const fakeLaunch = (launch: (o: Parameters<Exec>[1]) => number) => (argv: string[], o: Parameters<Exec>[1]) => Promise.resolve(argv.some((a) => a.endsWith("launch.sh")) ? launch(o) : 0);
  const reserve = (ledger: string, id: string, settle = false) => writeFileSync(ledger, readFileSync(ledger, "utf8") + JSON.stringify({ kind: "reserve", id, usd_micros: 1_000_000 }) + "\n" + (settle ? JSON.stringify({ kind: "settle", id, usd_micros: 400_000 }) + "\n" : ""));
  const pulled = (dir: string, file: string, body: string) => {
    mkdirSync(join(dir, "run", "pulled", "out"), { recursive: true });
    writeFileSync(join(dir, "run", "pulled", "out", file), body);
  };
  /** Polls a command's log, with a deadline, until it shows the command has set its trap. */
  const trapped = async (log: string) => {
    for (let i = 0; i < 250 && !(existsSync(log) && readFileSync(log, "utf8").includes("trap-set")); i++) await Bun.sleep(20);
    expect(readFileSync(log, "utf8")).toContain("trap-set");
  };

  test("a command that exits 0 after compare passed it a signal still resolves as stopped, so compare never runs its next step", async () => {
    const dir = scratch();
    const running = execLogged(["bash", "-c", "trap 'echo got-term; exit 0' TERM; echo trap-set; sleep 30 & wait"], { cwd: dir, env: process.env, log: join(dir, "log") });
    await trapped(join(dir, "log"));
    process.emit("SIGTERM", "SIGTERM");
    expect(await running).toBe(SIGNAL_EXIT);
    expect(readFileSync(join(dir, "log"), "utf8")).toContain("got-term");
    const c = loopConfig();
    await expect(reviewUnitsRunner(c as never, { root: "/repo", exec: async () => SIGNAL_EXIT }).run(request(scratch(), c))).rejects.toThrow(/review-units exited 143/);
  });

  test("a command that ignores a forwarded signal is killed with its group after the grace", async () => {
    const dir = scratch();
    const running = execLogged(["bash", "-c", "trap '' TERM; echo trap-set; sleep 30"], { cwd: dir, env: process.env, log: join(dir, "log"), grace_ms: 300 });
    await trapped(join(dir, "log"));
    process.emit("SIGINT", "SIGINT");
    expect(await running).toBe(SIGNAL_EXIT);
    expect(readFileSync(join(dir, "log"), "utf8")).toContain("killing its process group");
  }, 20_000);

  test("a proxy cap stop recorded only in proxy-status-end.json is a cap stop even when launch.sh exits 0, and an unreadable one cannot be ruled out", async () => {
    const c = l1Config();
    const root = l1Root();
    for (const [file, body] of [["proxy-status-end.json", JSON.stringify({ cap_stop: "ledger refused a reserve for t1" })], ["proxy-status-end.json", "{"], ["cap-stop.json", JSON.stringify({ cap_stop: "ledger refused" })]] as const) {
      const dir = scratch();
      const r = l1Runner(c as never, { portTaken: () => false, root, exec: fakeLaunch(() => (pulled(dir, file, body), 0)) });
      await expect(r.run(request(dir, c))).rejects.toBeInstanceOf(RunnerCapStop);
    }
    const dir = scratch();
    pulled(dir, "proxy-status-end.json", JSON.stringify({ cap_stop: null, sessions: 3 }));
    const clean = l1Runner(c as never, { portTaken: () => false, root, exec: fakeLaunch(() => 0) });
    const err = await clean.run(request(dir, c)).catch((e) => e);
    expect(err).not.toBeInstanceOf(RunnerCapStop);
    expect(String(err)).toMatch(/sessions.jsonl/);
  });

  test("launch.sh ending with a VM block still open (pull failed, or killed after the grace) leaves the run unsettled, naming the VM; a settled block does not", async () => {
    const c = l1Config();
    const root = l1Root();
    for (const code of [7, DEADLINE_EXIT, 0]) {
      const dir = scratch();
      const r = l1Runner(c as never, { portTaken: () => false, root, exec: fakeLaunch((o) => (writeFileSync(o.log, "vm: lw-test-1\n"), reserve(o.env.LEDGER!, "review-r1-vm"), reserve(o.env.LEDGER!, "review-r1-vm-2"), code)) });
      const err = await r.run(request(dir, c)).catch((e) => e);
      expect(err).toBeInstanceOf(UnsettledRun);
      expect((err as UnsettledRun).capStop).toBe(false);
      expect((err as Error).message).toMatch(/VM block\(s\) review-r1-vm, review-r1-vm-2 still open.*VM lw-test-1 may still be up/);
    }
    const capped = scratch();
    const both = l1Runner(c as never, { portTaken: () => false, root, exec: fakeLaunch((o) => (reserve(o.env.LEDGER!, "review-r1-vm"), pulled(capped, "cap-stop.json", JSON.stringify({ cap_stop: "x" })), 7)) });
    const err = await both.run(request(capped, c)).catch((e) => e);
    expect(err).toBeInstanceOf(UnsettledRun);
    expect((err as UnsettledRun).capStop).toBe(true);
    const down = l1Runner(c as never, { portTaken: () => false, root, exec: fakeLaunch((o) => (reserve(o.env.LEDGER!, "review-r1-vm", true), reserve(o.env.LEDGER!, "review-r1-t1", false), 7)) });
    const failed = await down.run(request(scratch(), c)).catch((e) => e);
    expect(failed).not.toBeInstanceOf(UnsettledRun);
    expect(String(failed)).toMatch(/L1 step 2 .* exited 7/);
  });

  test("review-units holds a SIGTERM that arrives during rig setup, real or emitted, and stops the rig before any run starts; a setup that throws removes the handler", async () => {
    const before = process.listeners("SIGTERM").length;
    for (const send of [() => process.emit("SIGTERM", "SIGTERM"), () => process.kill(process.pid, "SIGTERM")]) {
      let closes = 0;
      const exits: number[] = [];
      let during = 0;
      const g = await guardedRig(() => {
        during = process.listeners("SIGTERM").length;
        send();
        return { sandbox: () => ({}), judgeSandbox: () => ({}), close: async () => (closes++, { committed: 0, unknown: 0, lease_id: "l" }) } as never;
      }, (code) => exits.push(code));
      expect(during).toBe(before + 1);
      expect(g.terminated).not.toBeNull();
      await g.terminated;
      expect(exits).toEqual([143]);
      expect(closes).toBe(1);
      expect(() => g.rig.sandbox("best", false).agent("a", {} as never)).toThrow(/stopping on SIGTERM/);
      g.release();
      expect(process.listeners("SIGTERM")).toHaveLength(before);
    }
    const quiet = await guardedRig(() => ({ sandbox: () => ({}), judgeSandbox: () => ({}), close: async () => ({ committed: 0, unknown: 0, lease_id: "l" }) }) as never, () => {
      throw new Error("no signal came, so nothing exits");
    });
    expect(quiet.terminated).toBeNull();
    quiet.release();
    await expect(guardedRig(() => {
      throw new Error("network create failed");
    })).rejects.toThrow(/network create failed/);
    expect(process.listeners("SIGTERM")).toHaveLength(before);
  });
});

describe("review-units runner preflight flags (GST-4361)", () => {
  test("forwards --allow-coverage-gaps, --test, and --no-voice on claude by default, and pins tests and voice in armKey", () => {
    const base = loopConfig({ models: [{ id: "claude-opus-5-5", host: "claude" }, { id: "gpt-6.2-sol", host: "codex" }] });
    const withTests = { ...base, runner: { ...base.runner, tests: ["garrytan/gstack=true"] } } as LoopConfig;
    const withVoice = { ...withTests, runner: { ...withTests.runner, voice: true } } as LoopConfig;
    const rDefault = reviewUnitsRunner(withTests as never, { root: "/repo" });
    const rVoice = reviewUnitsRunner(withVoice as never, { root: "/repo" });
    const argvsDefault = rDefault.plan(request("/try", withTests));
    expect(argvsDefault[0]).toContain("--allow-coverage-gaps");
    expect(argvsDefault[0]).toContain("--no-retain-trees");
    expect(argvsDefault[0]).toContain("--queue-reservations");
    expect(argvsDefault[0]).toContain("--no-voice");
    expect(argvsDefault[0]!.slice(argvsDefault[0]!.indexOf("--test"), argvsDefault[0]!.indexOf("--test") + 2)).toEqual(["--test", "garrytan/gstack=true"]);
    expect(argvsDefault[1]).toContain("--allow-coverage-gaps");
    expect(argvsDefault[1]).toContain("--no-retain-trees");
    expect(argvsDefault[1]).toContain("--queue-reservations");
    expect(argvsDefault[1]).not.toContain("--no-voice");
    const argvsVoice = rVoice.plan(request("/try", withVoice));
    expect(argvsVoice[0]).not.toContain("--no-voice");
    const m = base.models[0]!;
    const kBase = armKey(reviewUnitsRunner(base as never, { root: "/repo" }), m, { role: "best", sha: SHA(1) }, "slice", 1).sha256;
    const kTests = armKey(rDefault, m, { role: "best", sha: SHA(1) }, "slice", 1).sha256;
    const kVoice = armKey(rVoice, m, { role: "best", sha: SHA(1) }, "slice", 1).sha256;
    expect(kTests).not.toBe(kBase);
    expect(kVoice).not.toBe(kTests);
  });

  test("execLogged and reviewUnitsRunner create missing log directories before spawning on host claude", async () => {
    const base = scratch();
    const nestedLog = join(base, "nested", "step", "run.log");
    const code = await execLogged(["bun", "-e", "console.log('logged-ok')"], { cwd: base, env: process.env, log: nestedLog });
    expect(code).toBe(0);
    expect(readFileSync(nestedLog, "utf8")).toContain("logged-ok");

    const fakeRoot = scratch();
    mkdirSync(join(fakeRoot, "bin"), { recursive: true });
    const stubLines = [
      "#!/usr/bin/env bun",
      'import { mkdirSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'const out = process.argv[process.argv.indexOf("--out") + 1];',
      'mkdirSync(out, { recursive: true });',
      'const row = JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "candidate", unit: "t1", pass: 1 }, record: { opened: true, check: true, termination: { kind: "completed" } } });',
      'writeFileSync(join(out, "cells.ndjson"), row + String.fromCharCode(10));',
      'console.log("stub-ok");',
    ];
    writeFileSync(join(fakeRoot, "bin", "gstack-evals"), stubLines.join("\n") + "\n");
    const c = loopConfig();
    const stepDir = join(scratch(), "smoke-claude");
    const sessions = await reviewUnitsRunner(c as never, { root: fakeRoot }).run({
      ...request(stepDir, c),
      arms: [{ role: "candidate", sha: SHA(1) }],
      tasks: ["t1"],
      trials: 1,
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.arm).toBe("candidate");
    expect(readFileSync(join(stepDir, "review-units-claude.log"), "utf8")).toContain("stub-ok");
  });

  test("cleans <out>/units/*/tree and .scratch after success and failure while keeping unit.json, units.json, cells.ndjson, and propagates cost.refused", async () => {
    const c = loopConfig();
    const okDir = scratch();
    const execOk: Exec = async (argv) => {
      const out = argv[argv.indexOf("--out") + 1]!;
      mkdirSync(join(out, "units", "gstack-3596-0be7c3d4", "tree", "node_modules"), { recursive: true });
      mkdirSync(join(out, "units", ".scratch", "tmp-copy"), { recursive: true });
      writeFileSync(join(out, "units", "gstack-3596-0be7c3d4", "tree", "node_modules", "big.bin"), "payload");
      writeFileSync(join(out, "units", "gstack-3596-0be7c3d4", "unit.json"), "{}");
      writeFileSync(join(out, "units.json"), JSON.stringify({ units: [{ id: "t1", task: "gstack-3596-0be7c3d4" }] }));
      const rows = [
        JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "candidate", unit: "t1", pass: 1 }, record: { opened: true, check: null, termination: { kind: "completed" } }, cost: { meter_id: "m1", all: { spent_micros: 100 }, voice: null, refused: 2 } }),
        JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "best", unit: "t1", pass: 1 }, record: { opened: true, check: null, termination: { kind: "completed" } }, cost: { meter_id: "m2", all: { spent_micros: 100 }, voice: null, refused: 0 } }),
      ];
      writeFileSync(join(out, "cells.ndjson"), rows.join("\n") + "\n");
      return 0;
    };
    const sessions = await reviewUnitsRunner(c as never, { root: "/repo", exec: execOk }).run({ ...request(okDir, c), arms: [{ role: "candidate", sha: SHA(1) }, { role: "best", sha: SHA(1) }], tasks: ["t1"], trials: 1 });
    const outOk = join(okDir, "review-units-claude");
    expect(existsSync(join(outOk, "units", "gstack-3596-0be7c3d4", "tree"))).toBe(false);
    expect(existsSync(join(outOk, "units", ".scratch"))).toBe(false);
    expect(existsSync(join(outOk, "units", "gstack-3596-0be7c3d4", "unit.json"))).toBe(true);
    expect(existsSync(join(outOk, "units.json"))).toBe(true);
    expect(existsSync(join(outOk, "cells.ndjson"))).toBe(true);
    expect(sessions.find((s) => s.arm === "candidate")!.refused).toBe(2);
    expect(sessions.find((s) => s.arm === "best")!.refused).toBeUndefined();

    const failDir = scratch();
    const execFail: Exec = async (argv) => {
      const out = argv[argv.indexOf("--out") + 1]!;
      mkdirSync(join(out, "units", "gstack-3596-0be7c3d4", "tree"), { recursive: true });
      mkdirSync(join(out, "units", ".scratch"), { recursive: true });
      writeFileSync(join(out, "units", "gstack-3596-0be7c3d4", "unit.json"), "{}");
      return 2;
    };
    await expect(reviewUnitsRunner(c as never, { root: "/repo", exec: execFail }).run({ ...request(failDir, c), arms: [{ role: "candidate", sha: SHA(1) }], tasks: ["t1"], trials: 1 })).rejects.toThrow(/exited 2/);
    const outFail = join(failDir, "review-units-claude");
    expect(existsSync(join(outFail, "units", "gstack-3596-0be7c3d4", "tree"))).toBe(false);
    expect(existsSync(join(outFail, "units", ".scratch"))).toBe(false);
    expect(existsSync(join(outFail, "units", "gstack-3596-0be7c3d4", "unit.json"))).toBe(true);

    const roDir = scratch();
    const execReadOnly: Exec = async (argv) => {
      const out = argv[argv.indexOf("--out") + 1]!;
      const roSub = join(out, "units", "u1", "tree", "locked");
      mkdirSync(roSub, { recursive: true });
      writeFileSync(join(roSub, "file.txt"), "data");
      chmodSync(join(roSub, "file.txt"), 0o444);
      chmodSync(roSub, 0o555);
      writeFileSync(join(out, "cells.ndjson"), JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "candidate", unit: "t1", pass: 1 }, record: { opened: true, check: null, termination: { kind: "completed" } } }) + "\n");
      return 0;
    };
    const roSessions = await reviewUnitsRunner(c as never, { root: "/repo", exec: execReadOnly }).run({ ...request(roDir, c), arms: [{ role: "candidate", sha: SHA(1) }], tasks: ["t1"], trials: 1 });
    expect(roSessions).toHaveLength(1);
    expect(existsSync(join(roDir, "review-units-claude", "units", "u1", "tree"))).toBe(false);

    const badUnitsOk = scratch();
    const execBadUnitsOk: Exec = async (argv) => {
      const out = argv[argv.indexOf("--out") + 1]!;
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "units"), "not-a-directory");
      writeFileSync(join(out, "cells.ndjson"), JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "candidate", unit: "t1", pass: 1 }, record: { opened: true, check: null, termination: { kind: "completed" } } }) + "\n");
      return 0;
    };
    const keptSessions = await reviewUnitsRunner(c as never, { root: "/repo", exec: execBadUnitsOk }).run({ ...request(badUnitsOk, c), arms: [{ role: "candidate", sha: SHA(1) }], tasks: ["t1"], trials: 1 });
    expect(keptSessions).toHaveLength(1);

    expect(readFileSync(join(badUnitsOk, "review-units-claude.log"), "utf8")).toContain("cleanup warning:");

    const badUnitsCap = scratch();
    const execBadUnitsCap: Exec = async (argv) => {
      const out = argv[argv.indexOf("--out") + 1]!;
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "units"), "not-a-directory");
      return 10;
    };
    await expect(reviewUnitsRunner(c as never, { root: "/repo", exec: execBadUnitsCap }).run({ ...request(badUnitsCap, c), arms: [{ role: "candidate", sha: SHA(1) }], tasks: ["t1"], trials: 1 })).rejects.toBeInstanceOf(RunnerCapStop);
    expect(readFileSync(join(badUnitsCap, "review-units-claude.log"), "utf8")).toContain("cleanup warning:");
  });

  test("sizes --parallel to the admitted lease when default parallelism 4 would exceed the clamped lease cap", () => {
    const c = loopConfig({ session_allowance_usd: 30, smoke_session_usd: 1, per_try_cap_usd: 100, baseline_seeding: "per-arm" });
    const runner = reviewUnitsRunner(c as never, { root: "/repo" });
    const reqBase = request(scratch(), c);
    // $100 lease with $30 allowance: floor(100/30) = 3 < 4, so --parallel 3 keeps round-0 worst case ($90) inside the $100 lease.
    const clampedArgv = runner.plan({
      ...reqBase,
      arms: [{ role: "candidate", sha: SHA(1) }],
      allowance_usd: 30,
      lease: { ...reqBase.lease, reserved_micros: 100_000_000 },
    })[0]!;
    const pIdx = clampedArgv.indexOf("--parallel");
    expect(pIdx).toBeGreaterThan(-1);
    expect(clampedArgv[pIdx + 1]).toBe("3");

    // $100 lease with $12 allowance: floor(100/12) = 8 >= 4, so default parallelism 4 already fits and --parallel is omitted.
    const roomyArgv = runner.plan({
      ...reqBase,
      arms: [{ role: "candidate", sha: SHA(1) }],
      allowance_usd: 12,
      lease: { ...reqBase.lease, reserved_micros: 100_000_000 },
    })[0]!;
    expect(roomyArgv).not.toContain("--parallel");
  });

  test("forwards --base-branch and --install to review-units, pins them in armKey, preserves single-repo compatibility, and passes real dry-run", async () => {
    const base = loopConfig({ models: [{ id: "claude-opus-5-5", host: "claude" }, { id: "gpt-6.2-sol", host: "codex" }] });
    const m = base.models[0]!;

    // Single-repo loops omitting base_branches/installs emit neither flag and match empty arrays identically in armKey.
    const rBase = reviewUnitsRunner(base as never, { root: "/repo" });
    const argvsBase = rBase.plan(request("/try", base));
    expect(argvsBase[0]).not.toContain("--base-branch");
    expect(argvsBase[0]).not.toContain("--install");
    const kBase = armKey(rBase, m, { role: "best", sha: SHA(1) }, "slice", 1).sha256;
    const withEmpty = { ...base, runner: { ...base.runner, base_branches: [], installs: [] } } as LoopConfig;
    const rEmpty = reviewUnitsRunner(withEmpty as never, { root: "/repo" });
    expect(rEmpty.plan(request("/try", withEmpty))[0]).not.toContain("--base-branch");
    expect(rEmpty.plan(request("/try", withEmpty))[0]).not.toContain("--install");
    expect(armKey(rEmpty, m, { role: "best", sha: SHA(1) }, "slice", 1).sha256).toBe(kBase);

    // Multi-repo base_branches and installs are forwarded on every host and change armKey whenever modified.
    const branchesA = ["honojs/hono=main", "fastapi/fastapi=master"];
    const branchesB = ["honojs/hono=develop", "fastapi/fastapi=master"];
    const installsA = ["honojs/hono=bun install --frozen-lockfile", "fastapi/fastapi=uv sync --frozen"];
    const installsB = ["honojs/hono=true", "fastapi/fastapi=uv sync --frozen"];
    const withBranchesA = { ...base, runner: { ...base.runner, base_branches: branchesA } } as LoopConfig;
    const withBranchesB = { ...base, runner: { ...base.runner, base_branches: branchesB } } as LoopConfig;
    const withBothA = { ...withBranchesA, runner: { ...withBranchesA.runner, installs: installsA } } as LoopConfig;
    const withBothB = { ...withBranchesA, runner: { ...withBranchesA.runner, installs: installsB } } as LoopConfig;

    const rBothA = reviewUnitsRunner(withBothA as never, { root: "/repo" });
    const argvsBothA = rBothA.plan(request("/try", withBothA));
    for (const argv of argvsBothA) {
      const bbIdx = argv.indexOf("--base-branch");
      expect(bbIdx).toBeGreaterThan(-1);
      expect(argv.slice(bbIdx, bbIdx + 3)).toEqual(["--base-branch", "honojs/hono=main", "fastapi/fastapi=master"]);
      const instIdx = argv.indexOf("--install");
      expect(instIdx).toBeGreaterThan(-1);
      expect(argv.slice(instIdx, instIdx + 3)).toEqual(["--install", "honojs/hono=bun install --frozen-lockfile", "fastapi/fastapi=uv sync --frozen"]);
    }

    const kBranchesA = armKey(reviewUnitsRunner(withBranchesA as never, { root: "/repo" }), m, { role: "best", sha: SHA(1) }, "slice", 1).sha256;
    const kBranchesB = armKey(reviewUnitsRunner(withBranchesB as never, { root: "/repo" }), m, { role: "best", sha: SHA(1) }, "slice", 1).sha256;
    const kBothA = armKey(rBothA, m, { role: "best", sha: SHA(1) }, "slice", 1).sha256;
    const kBothB = armKey(reviewUnitsRunner(withBothB as never, { root: "/repo" }), m, { role: "best", sha: SHA(1) }, "slice", 1).sha256;
    expect(kBranchesA).not.toBe(kBase);
    expect(kBranchesB).not.toBe(kBranchesA);
    expect(kBothA).not.toBe(kBranchesA);
    expect(kBothB).not.toBe(kBothA);

    // End-to-end preflight + real review-units --dry-run check on a multi-repo cohort (both directions).
    const dir = scratch();
    const recordDir = join(dir, "record");
    const ledgerDb = join(dir, "ledger.sqlite");
    recordApproval(recordDir, { action: "init", item: "loop-multi-repo", cap_micros: 50_000_000, quotes: [{ words: "multi-repo dry-run test", by: "test", source: "unit" }], admission: "warn" });
    const local = LocalLedger.open(ledgerDb);
    try {
    const open = openLease(recordDir, local, { item: "loop-multi-repo", run_id: "multi-repo", amount_micros: 24_000_000, requireAdmission: () => null });
    const suitePath = join(dir, "multi-repo-suite.json");
    const unitGstack = "garrytan/gstack#3593@89156431975e";
    const unitHono = "honojs/hono#4001@111111111111";
    const unitFastapi = "fastapi/fastapi#9001@222222222222";
    const blocker = { id: "B1", case: "sample-1", file: "src/index.ts", paths: ["src/index.ts"], line: 1, location: "added", counts: "blocking", summary: "test" };
    writeFileSync(suitePath, JSON.stringify({
      schema_version: 1,
      id: "multi-repo-dryrun-test",
      title: "Multi-repo dry-run test suite",
      kind: "noloss",
      development_only: true,
      purpose: "test",
      sealed: false,
      catalogs: ["lanes/review-replay/catalog/public"],
      sources: [],
      prereg_freezes: [],
      judging_rule: "test",
      shelf_life: { rule: "none", released: null },
      groups: {},
      units: [
        { id: unitGstack, repo: "garrytan/gstack", pr: 3593, head: "89156431975e5569f57130b37c8fcef3be676c89", base: "edf4c2e581e6e05b04545b15df00e2e4cedab23f", cluster: "garrytan/gstack#3593", group: null, blockers: [blocker] },
        { id: unitHono, repo: "honojs/hono", pr: 4001, head: "1111111111111111111111111111111111111111", base: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", cluster: "honojs/hono#4001", group: null, blockers: [blocker] },
        { id: unitFastapi, repo: "fastapi/fastapi", pr: 9001, head: "2222222222222222222222222222222222222222", base: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", cluster: "fastapi/fastapi#9001", group: null, blockers: [blocker] },
      ],
      ineligible: [],
      excluded: [],
      frozen_bars: [],
    }));
    const multiUnits = [unitGstack, unitHono, unitFastapi];
    const multiCfg = loopConfig({
      grader: SCORER,
      dev_slice: { tasks: multiUnits, task_digests: multiUnits.map((_, i) => hex(300 + i)) },
      runner: {
        kind: "review-units",
        suite: suitePath,
        units: multiUnits,
        sources: ["garrytan/gstack=/src/gstack", "honojs/hono=/src/hono", "fastapi/fastapi=/src/fastapi"],
        timeout_s: 1800,
        evals_sha: SHA(2),
      },
    });
    const goodCheckout = () => ({ head: SHA(2), dirty: false });

    // Without base_branches: preflight refuses missing outside-OSS repos and review-units --dry-run exits 2 with E_USAGE.
    const rMissing = reviewUnitsRunner(multiCfg as never, { root: REPO_ROOT, checkout: goodCheckout });
    expect(rMissing.preflight!()).toMatch(/no base branch is known for honojs\/hono, fastapi\/fastapi/);
    const multiLease: SpendLease = { ...lease, lease_id: open.lease_id, item: "loop-multi-repo", run_id: "multi-repo" };
    const reqMulti: ArmRequest = {
      dir: join(dir, "try-0"),
      arms: [{ role: "candidate", sha: SHA(0xa) }, { role: "best", sha: SHA(1) }, { role: "none", sha: null }],
      models: multiCfg.models,
      tasks: multiUnits,
      trials: 1,
      lease: multiLease,
      allowance_usd: 2,
      record: recordDir,
      ledger: ledgerDb,
    };
    const ioMissing = collect();
    const codeMissing = await reviewUnits([...rMissing.plan(reqMulti)[0]!.slice(3), "--dry-run"], ioMissing, {});
    expect(codeMissing).toBe(2);
    expect(ioMissing.text().err).toMatch(/E_USAGE .*no base branch is known for honojs\/hono/);

    // With base_branches and installs: preflight returns null and review-units --dry-run exits 0 with expected branch and install commands.
    const multiFixed: LoopConfig = {
      ...multiCfg,
      runner: {
        ...multiCfg.runner,
        base_branches: ["honojs/hono=main", "fastapi/fastapi=master"],
        installs: ["honojs/hono=bun install --frozen-lockfile", "fastapi/fastapi=uv sync --frozen"],
        tests: ["garrytan/gstack=true", "honojs/hono=true", "fastapi/fastapi=true"],
      } as LoopConfig["runner"],
    };
    const rFixed = reviewUnitsRunner(multiFixed as never, { root: REPO_ROOT, checkout: goodCheckout });
    expect(rFixed.preflight!()).toBeNull();
    const ioFixed = collect();
    const codeFixed = await reviewUnits([...rFixed.plan(reqMulti)[0]!.slice(3), "--dry-run"], ioFixed, {});
    expect([codeFixed, ioFixed.text().err]).toEqual([0, ""]);
    expect(ioFixed.text().out).toContain(unitHono + '  task hono-4001-11111111  base branch main  source /src/hono  install "bun install --frozen-lockfile"  test "true"');
    expect(ioFixed.text().out).toContain(unitFastapi + '  task fastapi-9001-22222222  base branch master  source /src/fastapi  install "uv sync --frozen"  test "true"');
    expect(ioFixed.text().out).toContain(unitGstack + '  task gstack-3593-89156431  base branch main  source /src/gstack  install "bun install --frozen-lockfile"  test "true"');

    // Preflight catches missing runner.sources, unknown override keys, unsafe branches, and PR head ref collisions before lease admission.
    const missingSrcCfg: LoopConfig = {
      ...multiFixed,
      runner: { ...multiFixed.runner, sources: ["garrytan/gstack=/src/gstack", "honojs/hono=/src/hono"] } as LoopConfig["runner"],
    };
    expect(reviewUnitsRunner(missingSrcCfg as never, { root: REPO_ROOT, checkout: goodCheckout }).preflight!()).toContain("no --source entry in runner.sources for fastapi/fastapi");

    const unknownBranchCfg: LoopConfig = {
      ...multiFixed,
      runner: { ...multiFixed.runner, base_branches: ["honojs/hono=main", "fastapi/fastapi=master", "GarryTan/gstack=main"] } as LoopConfig["runner"],
    };
    expect(reviewUnitsRunner(unknownBranchCfg as never, { root: REPO_ROOT, checkout: goodCheckout }).preflight!()).toContain("runner.base_branches names GarryTan/gstack, which is not in runner.sources");

    const unknownInstallCfg: LoopConfig = {
      ...multiFixed,
      runner: { ...multiFixed.runner, installs: ["honojs/hono=true", "FastAPI/fastapi=uv sync --frozen"] } as LoopConfig["runner"],
    };
    expect(reviewUnitsRunner(unknownInstallCfg as never, { root: REPO_ROOT, checkout: goodCheckout }).preflight!()).toContain("runner.installs names FastAPI/fastapi, which is not in runner.sources");

    const unsafeBranchCfg: LoopConfig = {
      ...multiFixed,
      runner: { ...multiFixed.runner, base_branches: ["honojs/hono=release/$&", "fastapi/fastapi=master"] } as LoopConfig["runner"],
    };
    expect(reviewUnitsRunner(unsafeBranchCfg as never, { root: REPO_ROOT, checkout: goodCheckout }).preflight!()).toMatch(/unsafe or invalid git branch name/);

    const headBranchCfg: LoopConfig = {
      ...multiFixed,
      runner: { ...multiFixed.runner, base_branches: ["honojs/hono=HEAD", "fastapi/fastapi=master"] } as LoopConfig["runner"],
    };
    expect(reviewUnitsRunner(headBranchCfg as never, { root: REPO_ROOT, checkout: goodCheckout }).preflight!()).toMatch(/unsafe or invalid git branch name/);

    const collisionBranchCfg: LoopConfig = {
      ...multiFixed,
      runner: { ...multiFixed.runner, base_branches: ["honojs/hono=pr-4001", "fastapi/fastapi=master"] } as LoopConfig["runner"],
    };
    expect(reviewUnitsRunner(collisionBranchCfg as never, { root: REPO_ROOT, checkout: goodCheckout }).preflight!()).toMatch(/collides with generated PR head ref/);

    settleLease(recordDir, local, open.lease_id);
    } finally {
      local.close();
    }
  });
});
describe("L1 runner prepared run/proxy.json preflight binding", () => {
  test("binds custom prepare_argv L1 runs to their prepared run/proxy.json before launch.sh (fail-closed on bad route/JSON, pass on valid route)", async () => {
    const root = l1Root();
    const c = {
      ...loopConfig(),
      runner: {
        kind: "l1",
        task_set: "x",
        timeout_s: 3600,
        evals_sha: SHA(2),
        prepare_argv: ["bun", "custom-prepare.ts"],
        table_config: "l1/table.json",
        arm_map: { candidate: "a", best: "b", none: "none" },
        vm_usd_per_hour: 0.5,
        vm_reserve_hours: 2,
      },
    } as LoopConfig;

    // Direction 1: custom prepare_argv writes run/proxy.json routing claude-opus-5-5 through openrouter with missing key -> refuses BEFORE launch.sh.
    const badDir = scratch();
    let launchCalls = 0;
    const customProxy = {
      routes: { openrouter: { base_url: "https://openrouter.ai/api", key_env: "OPENROUTER_API_KEY", auth: "bearer" } },
      models: { "claude-opus-5-5": { route: "openrouter", upstream_model: "anthropic/claude-opus-5-5", body_overrides: { provider: { only: ["vertex"] } } } },
    };
    const rBad = l1Runner(c as never, {
      root,
      portTaken: () => false,
      env: { ANTHROPIC_API_KEY: "sk-ant-only-not-openrouter" },
      preflightFetch: mockOkPreflightFetch,
      preflightSelftest: mockOkPreflightSelftest,
      exec: async (argv) => {
        if (argv[1] === "custom-prepare.ts") {
          mkdirSync(join(badDir, "run"), { recursive: true });
          writeFileSync(join(badDir, "run", "proxy.json"), JSON.stringify(customProxy));
          return 0;
        }
        if (argv.some((a) => a.endsWith("launch.sh"))) launchCalls++;
        return 0;
      },
    });
    await expect(rBad.run(request(badDir, c))).rejects.toThrow(PreflightGateError);
    expect(launchCalls).toBe(0);

    // Direction 2: malformed prepared run/proxy.json refuses BEFORE launch.sh.
    const malformedDir = scratch();
    const rMalformed = l1Runner(c as never, {
      root,
      portTaken: () => false,
      env: STUB_PREFLIGHT_ENV,
      preflightFetch: mockOkPreflightFetch,
      preflightSelftest: mockOkPreflightSelftest,
      exec: async (argv) => {
        if (argv[1] === "custom-prepare.ts") {
          mkdirSync(join(malformedDir, "run"), { recursive: true });
          writeFileSync(join(malformedDir, "run", "proxy.json"), "{broken json");
          return 0;
        }
        if (argv.some((a) => a.endsWith("launch.sh"))) launchCalls++;
        return 0;
      },
    });
    await expect(rMalformed.run(request(malformedDir, c))).rejects.toThrow(/malformed proxy config/);
    expect(launchCalls).toBe(0);

    // Direction 3: valid prepared run/proxy.json passes Check B against its custom OpenRouter route and proceeds to launch.sh (and reuses proof on second step).
    const okDir1 = scratch();
    const okDir2 = scratch();
    const probedUrls: string[] = [];
    const countingFetch: typeof mockOkPreflightFetch = async (url, init) => {
      probedUrls.push(String(url));
      return mockOkPreflightFetch(url, init);
    };
    const rOk = l1Runner(c as never, {
      root,
      portTaken: () => false,
      env: STUB_PREFLIGHT_ENV,
      preflightFetch: countingFetch,
      preflightSelftest: mockOkPreflightSelftest,
      exec: async (argv, o) => {
        if (argv[1] === "custom-prepare.ts") {
          const reqObj = JSON.parse(readFileSync(o.env.WORKBENCH_REQUEST!, "utf8")) as { run: string };
          mkdirSync(reqObj.run, { recursive: true });
          writeFileSync(join(reqObj.run, "proxy.json"), JSON.stringify(customProxy));
          return 0;
        }
        if (argv.some((a) => a.endsWith("launch.sh"))) launchCalls++;
        if (argv.some((a) => a.endsWith("table.ts"))) {
          writeFileSync(argv.at(-1)!, JSON.stringify({ model: "claude-opus-5-5", arm: "a", task: "t1", outcome: "graded", pass: true, load_investigate: true, complete: true }) + "\n");
        }
        return 0;
      },
    });
    await rOk.run(request(okDir1, c));
    expect(launchCalls).toBe(1);
    expect(probedUrls).toHaveLength(1);
    expect(probedUrls[0]).toContain("openrouter.ai");
    // Second step with identical prepared run/proxy.json reuses the minted proof with 0 extra HTTP probes.
    await rOk.run(request(okDir2, c));
    expect(launchCalls).toBe(2);
    expect(probedUrls).toHaveLength(1);

    // Direction 4: prepared run/proxy.json missing the requested model, or overriding base_url / key_env to an unverified value,
    // refuses BEFORE launch.sh even after an earlier proof was minted.
    const invalidProxies: [string, Record<string, unknown>, RegExp][] = [
      [
        "missing-model",
        { routes: { openrouter: { base_url: "https://openrouter.ai/api", key_env: "OPENROUTER_API_KEY" } }, models: {} },
        /has no model entry/,
      ],
      [
        "bad-base-url",
        {
          routes: { openrouter: { base_url: "https://unverified-proxy.example.test/api", key_env: "OPENROUTER_API_KEY" } },
          models: { "claude-opus-5-5": { route: "openrouter", upstream_model: "anthropic/claude-opus-5-5" } },
        },
        /unverified base_url/,
      ],
      [
        "bad-key-env",
        {
          routes: { openrouter: { base_url: "https://openrouter.ai/api", key_env: "CUSTOM_UNPROBED_KEY" } },
          models: { "claude-opus-5-5": { route: "openrouter", upstream_model: "anthropic/claude-opus-5-5" } },
        },
        /unsupported key_env/,
      ],
    ];
    for (const [label, badProxy, pat] of invalidProxies) {
      const dir = scratch();
      let badLaunches = 0;
      const rReject = l1Runner(c as never, {
        root,
        portTaken: () => false,
        env: STUB_PREFLIGHT_ENV,
        preflightFetch: mockOkPreflightFetch,
        preflightSelftest: mockOkPreflightSelftest,
        exec: async (argv, o) => {
          if (argv[1] === "custom-prepare.ts") {
            const reqObj = JSON.parse(readFileSync(o.env.WORKBENCH_REQUEST!, "utf8")) as { run: string };
            mkdirSync(reqObj.run, { recursive: true });
            writeFileSync(join(reqObj.run, "proxy.json"), JSON.stringify(badProxy));
            return 0;
          }
          if (argv.some((a) => a.endsWith("launch.sh"))) badLaunches++;
          return 0;
        },
      });
      await expect(rReject.run(request(dir, c))).rejects.toThrow(pat);
      expect(badLaunches, label + " must never launch").toBe(0);
    }
  });
});

