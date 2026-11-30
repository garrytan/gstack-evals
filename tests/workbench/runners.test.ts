// Keyless tests for the workbench's arm runners, arm cache, grader and exposure detector, and review-units' --lease
// handoff that lets a compare try's admitted lease pay for the review-units run.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../../src/cli.ts";
import { openLease, recordApproval, settleLease } from "../../src/runner/ledger/ledger.ts";
import { LocalLedger } from "../../src/runner/ledger/local.ts";
import type { SpendLease } from "../../src/runner/spend.ts";
import { main as reviewUnits } from "../../src/trial/review/cli.ts";
import { armKey, exposed, grade, l1Runner, readCachedArm, reviewFailure, reviewUnitsRunner, writeCachedArm, type ArmRequest, type ArmSession, type Exec } from "../../src/workbench/arms.ts";
import type { LoopConfig } from "../../src/workbench/loop.ts";
import { collect } from "../cli/helpers.ts";
import { loopConfig } from "./helpers.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const scratch = (root = tmpdir()) => {
  const d = mkdtempSync(join(root, "wb-runners-"));
  dirs.push(d);
  return d;
};
const SHA = (n: number) => n.toString(16).padStart(40, "0");
const lease: SpendLease = { lease_id: "loop-review-r1.0002.abcdef", item: "loop-review-r1", run_id: "review-r1", reserved_micros: 24_000_000, expires_at: "2026-11-30T00:00:00Z", route: { kind: "proxy" } };

function request(dir: string, c: LoopConfig): ArmRequest {
  return { dir, arms: [{ role: "candidate", sha: SHA(0xa) }, { role: "best", sha: SHA(1) }, { role: "none", sha: null }], models: c.models, tasks: ["t1", "t2"], trials: 2, lease, allowance_usd: 2, record: "/r", ledger: "/l.sqlite" };
}

describe("the review-units runner", () => {
  test("it runs review-units once per host on the try's lease, with the role arms at their shas", () => {
    const c = loopConfig({ models: [{ id: "claude-opus-5-5", host: "claude" }, { id: "gpt-6.2-sol", host: "codex" }] });
    const r = reviewUnitsRunner(c as LoopConfig & { runner: { kind: "review-units" } } as never, { root: "/repo" });
    const argvs = r.plan(request("/try", c));
    expect(argvs).toHaveLength(2);
    expect(argvs[0]).toEqual(expect.arrayContaining(["review-units", "--host", "claude", "--lease", lease.lease_id, "--passes", "2", "--allowance", "2", "candidate=garrytan/gstack@" + SHA(0xa), "best=garrytan/gstack@" + SHA(1), "none"]));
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
    const c = loopConfig();
    const at = (head: string | null, dirty: boolean) => reviewUnitsRunner(c as never, { root: "/repo", checkout: () => ({ head, dirty }) }).preflight!();
    expect(at(c.runner.evals_sha, false)).toBeNull();
    expect(at(SHA(9), false)).toMatch(/not the loop's evals_sha/);
    expect(at(c.runner.evals_sha, true)).toMatch(/tracked changes/);
  });

  test("terminations map to failure classes, and a provider filter is a safety stop", () => {
    const f = (termination: object, provider_stop?: object) => reviewFailure({ termination, provider_stop } as never);
    expect(f({ kind: "completed" })).toBeNull();
    expect(f({ kind: "turn_cap" })).toBeNull();
    expect(f({ kind: "timeout" })).toBe("timeout");
    expect(f({ kind: "missing", code: "UPSTREAM" })).toBe("upstream");
    expect(f({ kind: "allowance_stop" })).toBe("cap_stop");
    expect(f({ kind: "arm_failure", failure: "refusal" })).toBe("safety_stop");
    expect(f({ kind: "arm_failure", failure: "harness_crash" })).toBe("arm_failure");
    expect(f({ kind: "completed" }, { class: "filtered", signal: null, refusal_part: false })).toBe("safety_stop");
  });
});

describe("the L1 runner", () => {
  test("it prepares, launches and tables in order on its own L1 ledger, whose approval row is the lease", async () => {
    const base = loopConfig();
    const c = { ...base, runner: { kind: "l1", task_set: "swerebench-r3a4", timeout_s: 3600, evals_sha: SHA(2), prepare_argv: ["bun", "prepare.ts"], table_config: "/t.json", arm_map: { candidate: "after-t", best: "before-t", none: "none" } } } as LoopConfig;
    const dir = scratch();
    const seen: { argv: string[]; env: Record<string, string | undefined> }[] = [];
    const exec: Exec = async (argv, o) => {
      seen.push({ argv, env: o.env });
      if (argv.some((a) => a.endsWith("table.ts"))) writeFileSync(argv.at(-1)!, ["after-t", "before-t", "none"].map((arm, i) => JSON.stringify({ model: "claude-opus-5-5", arm, task: "t1", outcome: i === 2 ? "contaminated" : "graded", pass: i === 0, load_investigate: i < 2, complete: i === 0 })).join("\n") + "\n");
      return 0;
    };
    const r = l1Runner(c as never, { root: "/repo", exec, env: { UBI_OWNER: "GEVA-613" } });
    const sessions = await r.run(request(dir, c));
    expect(seen.map((s) => s.argv[1])).toEqual(["prepare.ts", "/repo/quick/laneb/runner/launch.sh", "/repo/quick/laneb/l1/table.ts"]);
    expect(seen[1]!.argv.slice(2)).toEqual([join(dir, "run"), "review-r1-", "24"]);
    expect(seen[0]!.env).toMatchObject({ LEDGER: join(dir, "l1-ledger.jsonl"), ITEM: "loop-review-r1", UBI_OWNER: "GEVA-613" });
    expect(JSON.parse(readFileSync(seen[0]!.env.WORKBENCH_REQUEST!, "utf8")).arms).toEqual([{ role: "candidate", arm: "after-t", ref: "garrytan/gstack@" + SHA(0xa) }, { role: "best", arm: "before-t", ref: "garrytan/gstack@" + SHA(1) }, { role: "none", arm: "none", ref: null }]);
    expect(JSON.parse(readFileSync(join(dir, "l1-ledger.jsonl"), "utf8").split("\n")[0]!)).toMatchObject({ kind: "approval", usd_micros: 24_000_000, lease_id: lease.lease_id });
    expect(sessions.map((s) => [s.arm, s.value, s.failure, s.opened, s.procedure])).toEqual([["candidate", 1, null, true, true], ["best", 0, null, true, false], ["none", null, "contaminated", false, false]]);
    expect(r.route(dir)).toEqual({ kind: "l1-ledger", ledger: join(dir, "l1-ledger.jsonl") });
  });

  test("a failed L1 step stops the run and names its log", async () => {
    const c = { ...loopConfig(), runner: { kind: "l1", task_set: "x", timeout_s: 3600, evals_sha: SHA(2), prepare_argv: ["false"], table_config: "/t.json", arm_map: { candidate: "a", best: "b", none: "none" } } } as LoopConfig;
    await expect(l1Runner(c as never, { root: "/repo", exec: async () => 3 }).run(request(scratch(), c))).rejects.toThrow(/L1 step 1 .* exited 3/);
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
