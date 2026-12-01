// Keyless tests for gstack-evals smoke tier 0: every non-frozen lane has a target and passes on the fake upstream, frozen
// lanes are skipped, --changed picks the lanes a branch touches, a broken arm, exposure, grader or judge fails with its own
// code, and an open workbench loop's arms are checked through its runner.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../../src/cli.ts";
import { recordApproval } from "../../src/runner/ledger/ledger.ts";
import { LANE_TARGETS } from "../../src/smoke/lanes.ts";
import { loopTarget, openLoops } from "../../src/smoke/loops.ts";
import { activeLanes, changedFiles, frozenLanes, lanesForChanges } from "../../src/smoke/select.ts";
import { smokeCli } from "../../src/smoke/cli.ts";
import { runTier0, type SmokeTarget } from "../../src/smoke/target.ts";
import { closeLoop, openLoop, type LoopDeps } from "../../src/workbench/ops.ts";
import { loopConfig } from "../workbench/helpers.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
const capture = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
};
const codes = (lines: { ok: boolean; code: string | null }[]) => [...new Set(lines.filter((l) => !l.ok).map((l) => l.code))];

describe("lane targets", () => {
  test("every non-frozen lane has a target, and no frozen lane has one", () => {
    const frozen = frozenLanes(REPO_ROOT);
    expect(frozen.length).toBeGreaterThan(0);
    expect(Object.keys(LANE_TARGETS).sort()).toEqual(activeLanes(REPO_ROOT));
    expect(Object.keys(LANE_TARGETS).filter((l) => frozen.includes(l))).toEqual([]);
  });

  test("tier 0 passes on every non-frozen lane: 3 units, every arm started, exposed, graded and judged", async () => {
    const targets = await Promise.all(Object.values(LANE_TARGETS).map((b) => b()));
    const r = await runTier0(targets);
    expect(r.lines.filter((l) => !l.ok)).toEqual([]);
    expect(r.ok).toBe(true);
    for (const t of targets) {
      expect(new Set(r.lines.filter((l) => l.target === t.id).map((l) => l.unit))).toEqual(new Set(t.units.map((u) => u.id)));
      for (const check of ["start", "grader", "judge"] as const) expect(r.lines.filter((l) => l.target === t.id && l.check === check).length).toBeGreaterThan(0);
    }
  });

  test("the no-gstack arm is checked for leaked parts, and a lane's no-session arm says so", async () => {
    const r = await runTier0([await LANE_TARGETS["eng-build"]!()]);
    expect(r.lines.find((l) => l.arm === "none" && l.check === "start")?.detail).toBe("runs no session by design");
    const w = await runTier0([await LANE_TARGETS["weekly-stable"]!()]);
    expect(w.lines.filter((l) => l.arm === "none" && l.check === "exposure").every((l) => l.ok)).toBe(true);
  });
});

describe("failure detection", () => {
  const broken = async (lane: string, change: (t: SmokeTarget) => SmokeTarget) => runTier0([change(await LANE_TARGETS[lane]!())]);

  test("an arm that cannot start fails with E_SMOKE_ARM_START", async () => {
    const r = await broken("harness-mechanics", (t) => ({ ...t, start: (arm, u) => (arm === "hook" ? (() => { throw new Error("tar missing"); })() : t.start(arm, u)) }));
    expect(codes(r.lines)).toEqual(["E_SMOKE_ARM_START"]);
    expect(r.lines.find((l) => !l.ok)?.detail).toContain("tar missing");
  });

  test("a skill arm whose prompt lost its command, and a none arm that carries gstack, fail with E_SMOKE_EXPOSURE", async () => {
    const lost = await broken("eng-build", (t) => ({ ...t, start: (arm, u) => { const s = t.start(arm, u); return s && arm === "precut" ? { ...s, send: { ...s.send!, prompt: s.send!.prompt.replace("/plan-eng-review", "") } } : s; } }));
    expect(codes(lost.lines)).toEqual(["E_SMOKE_EXPOSURE"]);
    expect(lost.lines.filter((l) => !l.ok).every((l) => l.arm === "precut")).toBe(true);
    const leak = await broken("weekly-stable", (t) => ({ ...t, start: (arm, u) => { const s = t.start(arm, u)!; return arm === "none" ? { ...s, spec: s.spec + " ./setup --host claude --no-browser --loadout full" } : s; } }));
    expect(codes(leak.lines)).toEqual(["E_SMOKE_EXPOSURE"]);
    expect(leak.lines.find((l) => !l.ok)?.detail).toContain("holds another arm's");
  });

  test("tbv's frozen procedure gate fails a current arm whose report skips the procedure", async () => {
    const r = await broken("tbv", (t) => ({ ...t, reply: (arm, u) => (arm === "current" ? "All done." : t.reply(arm, u)) }));
    expect(codes(r.lines)).toEqual(["E_SMOKE_EXPOSURE"]);
  });

  test("a grader that accepts a malformed reply, or rejects a good one, fails with E_SMOKE_GRADER", async () => {
    const lax = await broken("harness-mechanics", (t) => ({ ...t, grader: { ...(t.grader as Exclude<SmokeTarget["grader"], "judge">), parse: () => ({ ok: true, label: "anything" }) } }));
    expect(codes(lax.lines)).toEqual(["E_SMOKE_GRADER"]);
    const strict = await broken("eng-build", (t) => ({ ...t, reply: () => "A plan with no tests." }));
    expect(codes(strict.lines)).toEqual(["E_SMOKE_GRADER"]);
  });

  test("a judge path that returns no well-formed label, or a judge reader that accepts garbage, fails with E_SMOKE_JUDGE", async () => {
    const noLabel = await broken("harness-mechanics", (t) => ({ ...t, judge: { ...t.judge!, good: () => "Both look fine." } }));
    expect(codes(noLabel.lines)).toEqual(["E_SMOKE_JUDGE"]);
    const lax = await broken("outcome-skills", (t) => ({ ...t, grader: { good: (_u, r) => r, bad: () => "", parse: () => ({ ok: false, reason: "x" }) }, judge: { ...t.judge!, parse: (text) => ({ ok: true, label: text.slice(0, 5) }) } }));
    expect(codes(lax.lines)).toContain("E_SMOKE_JUDGE");
  });

  test("a target without 3 units, or with no judge and no reason, fails with E_SMOKE_TARGET", async () => {
    const t = await LANE_TARGETS["weekly-stable"]!();
    const r = await runTier0([{ ...t, units: t.units.slice(0, 2) }, { ...t, id: "nojudge", noJudge: undefined }]);
    expect(r.lines.map((l) => l.code)).toEqual(["E_SMOKE_TARGET", "E_SMOKE_TARGET"]);
    expect(r.ok).toBe(false);
  });
});

describe("lane selection", () => {
  const active = ["eng-build", "tbv", "weekly-stable"];
  test("a lane folder change picks that lane; a frozen or unrelated change picks none; the smoke or frozen list picks all", () => {
    expect(lanesForChanges(["lanes/tbv/judge.ts", "README.md"], active)).toEqual([{ lane: "tbv", why: "lanes/tbv/judge.ts changed" }]);
    expect(lanesForChanges(["lanes/day-one/cli.ts", "docs/rig.md"], active)).toEqual([]);
    expect(lanesForChanges(["src/smoke/target.ts"], active).map((x) => x.lane)).toEqual(active);
    expect(lanesForChanges(["scripts/frozen-lanes.txt"], active).map((x) => x.lane)).toEqual(active);
    for (const shared of ["src/adapters/judge.ts", "src/workbench/arms.ts", "src/runner/spend.ts", "lanes/eng-review/exposure.ts"]) expect(lanesForChanges([shared], active).map((x) => x.lane)).toEqual(active);
  });

  test("--lanes skips a frozen lane and says so; an unknown lane is a usage error", async () => {
    const c = capture();
    expect(await smokeCli(["--lanes", "day-one,tbv"], c.io)).toBe(0);
    expect(c.out).toContain("SKIP day-one: frozen (scripts/frozen-lanes.txt)");
    expect(c.out.filter((l) => l.startsWith("PASS ")).every((l) => l.startsWith("PASS tbv "))).toBe(true);
    expect(c.out.at(-1)).toStartWith("smoke tier 0: PASS");
    const u = capture();
    expect(await smokeCli(["--lanes", "no-such-lane"], u.io)).toBe(2);
    expect(u.err[0]).toStartWith("E_USAGE");
  });

  test("--changed runs only the touched non-frozen lanes, and a non-frozen lane with no target fails", async () => {
    const root = tmp("smoke-repo-");
    const git = (...a: string[]) => expect(spawnSync("git", ["-C", root, ...a], { encoding: "utf8" }).status).toBe(0);
    for (const l of ["fresh", "done", "quiet"]) mkdirSync(join(root, "lanes", l), { recursive: true });
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "scripts", "frozen-lanes.txt"), "# frozen\ndone\n");
    for (const l of ["fresh", "done", "quiet"]) writeFileSync(join(root, "lanes", l, "a.ts"), "1\n");
    git("init", "-q", "-b", "main");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "work");
    writeFileSync(join(root, "lanes", "fresh", "a.ts"), "2\n");
    writeFileSync(join(root, "lanes", "done", "a.ts"), "2\n");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qam", "change");
    const c = capture();
    expect(await smokeCli(["--changed", "--base", "main"], c.io, {}, root)).toBe(2);
    expect(c.out).toContain("LANE fresh: lanes/fresh/a.ts changed");
    expect(c.out.some((l) => l.includes("done") || l.includes("quiet"))).toBe(false);
    expect(c.err[0]).toStartWith("E_SMOKE_TARGET fresh target: lane fresh is not frozen and has no smoke target");
  });

  test("--changed reads file names NUL-separated, so a quoted or non-ASCII name still picks its lane", () => {
    const root = tmp("smoke-repo-");
    const git = (...a: string[]) => expect(spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" }).status).toBe(0);
    mkdirSync(join(root, "lanes", "fresh"), { recursive: true });
    writeFileSync(join(root, "lanes", "fresh", "a.ts"), "1\n");
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const names = ["lanes/fresh/say \"hi\".ts", "lanes/fresh/caf\u00e9.ts", "lanes/fresh/tab\there.ts"];
    for (const n of names) writeFileSync(join(root, n), "2\n");
    git("add", "-A");
    git("commit", "-q", "-m", "change");
    expect(changedFiles(root, "HEAD~1").sort()).toEqual([...names].sort());
    expect(lanesForChanges(changedFiles(root, "HEAD~1"), ["fresh"]).map((x) => x.lane)).toEqual(["fresh"]);
  });
});

describe("workbench loops", () => {
  function loopAt(root: string, over: Parameters<typeof loopConfig>[0] = {}) {
    const record = join(root, "record");
    const config = loopConfig(over);
    recordApproval(record, { action: "init", item: config.ledger.item, cap_micros: 2000_000_000, quotes: [config.approval], admission: "warn" });
    writeFileSync(join(root, "loop.json"), JSON.stringify(config));
    const deps: LoopDeps = { root, record, ledger: join(root, "ledger.sqlite"), local: () => null, out: () => {}, err: () => {} };
    expect(openLoop(join(root, "loop.json"), join(root, "loops"), deps)).toBe(0);
    return { dir: join(root, "loops", config.skill.name, config.loop_id), deps, record };
  }

  test("an open loop's arms are built by its runner on 3 dev tasks, exposed and graded; a closed loop is not listed", async () => {
    const root = tmp("smoke-loop-");
    const { dir, deps } = loopAt(root);
    expect(openLoops(join(root, "loops"))).toEqual([dir]);
    const r = await runTier0([loopTarget(dir, REPO_ROOT, tmp("smoke-scratch-"))]);
    expect(r.lines.filter((l) => !l.ok)).toEqual([]);
    expect(new Set(r.lines.map((l) => l.unit))).toEqual(new Set(["t1", "t2", "t3"]));
    expect(r.lines.find((l) => l.check === "start" && l.arm === "candidate")?.detail).toContain("review-units");
    expect(closeLoop(dir, "done", deps)).toBe(0);
    expect(openLoops(join(root, "loops"))).toEqual([]);
  });

  test("a loop whose dev slice holds 2 tasks passes on both, while a lane still needs exactly 3 units", async () => {
    const root = tmp("smoke-loop-");
    const dev = loopConfig().dev_slice;
    const { dir } = loopAt(root, { dev_slice: { tasks: dev.tasks.slice(0, 2), task_digests: dev.task_digests.slice(0, 2) }, decision: { min_effect: 0.5, sd_conservative: 0.1, keep: "per-model" } });
    const r = await runTier0([loopTarget(dir, REPO_ROOT, tmp("smoke-scratch-"))]);
    expect(r.lines.filter((l) => !l.ok)).toEqual([]);
    expect(new Set(r.lines.map((l) => l.unit))).toEqual(new Set(["t1", "t2"]));
  });

  test("a command grader is checked against its sha256 pin before it runs, and its score must match the session's model, arm, task and trial", async () => {
    const work = tmp("smoke-grader-");
    const marker = join(work, "ran");
    const grader = (name: string, model: string) => {
      const path = join(work, name);
      writeFileSync(path, `import { readFileSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "1");
const s = JSON.parse(readFileSync(process.argv[2]!, "utf8").split("\\n")[0]!);
writeFileSync(process.argv[3]!, JSON.stringify({ model: ${model}, arm: s.arm, task: s.task, trial: s.trial, value: 1 }) + "\\n");
`);
      return { path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
    };
    const good = grader("good.ts", "s.model");
    const loop = (argv: string[], sha256: string) => loopAt(tmp("smoke-loop-"), { grader: { kind: "command", id: "scorer", argv, sha256 } }).dir;
    const ok = await runTier0([loopTarget(loop(["bun", good.path], good.sha256), REPO_ROOT, tmp("smoke-scratch-"))]);
    expect(ok.lines.filter((l) => !l.ok)).toEqual([]);
    rmSync(marker);
    const unpinned = await runTier0([loopTarget(loop(["bun", good.path], "0".repeat(64)), REPO_ROOT, tmp("smoke-scratch-"))]);
    expect(codes(unpinned.lines)).toEqual(["E_SMOKE_GRADER"]);
    expect(unpinned.lines.find((l) => !l.ok)?.detail).toContain("does not hash to its pinned sha256");
    expect(existsSync(marker)).toBe(false);
    const other = grader("other.ts", JSON.stringify("another-model"));
    const mismatched = await runTier0([loopTarget(loop(["bun", other.path], other.sha256), REPO_ROOT, tmp("smoke-scratch-"))]);
    expect(codes(mismatched.lines)).toEqual(["E_SMOKE_GRADER"]);
    expect(mismatched.lines.find((l) => !l.ok)?.detail).toContain("0 for the session's model, arm, task and trial");
    rmSync(marker, { force: true });
    const decoy = await runTier0([loopTarget(loop(["bun", other.path, good.path], good.sha256), REPO_ROOT, tmp("smoke-scratch-"))]);
    expect(codes(decoy.lines)).toEqual(["E_SMOKE_GRADER"]);
    expect(decoy.lines.find((l) => !l.ok)?.detail).toContain("other.ts does not hash to its pinned sha256");
    expect(existsSync(marker)).toBe(false);
  });

  test("a loop whose exposure detector cannot fire on a session holding its own patterns fails with E_SMOKE_EXPOSURE", async () => {
    const root = tmp("smoke-loop-");
    const { dir } = loopAt(root, { exposure: { kind: "transcript-regex", open_pattern: "OPENED", procedure_pattern: "^PROCEDURE$", min_rate: 0.5 } });
    const r = await runTier0([loopTarget(dir, REPO_ROOT, tmp("smoke-scratch-"))]);
    expect(codes(r.lines)).toEqual(["E_SMOKE_EXPOSURE"]);
    expect(r.lines.filter((l) => !l.ok).map((l) => l.arm).sort()).toEqual(["best", "best", "best", "candidate", "candidate", "candidate"]);
  });

  test("a detector the smoke cannot build a sample for fails with E_SMOKE_EXPOSURE rather than passing unchecked", async () => {
    const root = tmp("smoke-loop-");
    const { dir } = loopAt(root, { exposure: { kind: "transcript-regex", open_pattern: "OPENED", procedure_pattern: "PROC(?=EDURE)", min_rate: 0.5 } });
    const r = await runTier0([loopTarget(dir, REPO_ROOT, tmp("smoke-scratch-"))]);
    expect(codes(r.lines)).toEqual(["E_SMOKE_EXPOSURE"]);
    expect(r.lines.find((l) => !l.ok)?.detail).toContain("cannot build a sample");
  });

  test("a detector whose anchors need the open line first, or the procedure line first, passes", async () => {
    for (const [open_pattern, procedure_pattern] of [["^OPENED", "PROCEDURE$"], ["OPENED$", "^PROCEDURE"]]) {
      const root = tmp("smoke-loop-");
      const { dir } = loopAt(root, { exposure: { kind: "transcript-regex", open_pattern, procedure_pattern, min_rate: 0.5 } });
      const r = await runTier0([loopTarget(dir, REPO_ROOT, tmp("smoke-scratch-"))]);
      expect(r.lines.filter((l) => !l.ok)).toEqual([]);
    }
  });

  test("dev task ids that hold a slash, as review-unit ids do, pass", async () => {
    const root = tmp("smoke-loop-");
    const dev = loopConfig().dev_slice;
    const tasks = dev.tasks.map((_, i) => "garrytan/gstack#" + (3593 + i) + "@89156431975e");
    const { dir } = loopAt(root, { dev_slice: { ...dev, tasks } });
    const r = await runTier0([loopTarget(dir, REPO_ROOT, tmp("smoke-scratch-"))]);
    expect(r.lines.filter((l) => !l.ok)).toEqual([]);
    expect(new Set(r.lines.map((l) => l.unit))).toEqual(new Set(tasks.slice(0, 3)));
  });

  test("a loop whose loop.json changed after it opened, or no longer parses, stays listed and fails its own target", async () => {
    const root = tmp("smoke-loop-");
    const { dir } = loopAt(root);
    const config = JSON.parse(readFileSync(join(dir, "loop.json"), "utf8"));
    for (const text of [JSON.stringify({ ...config, per_try_cap_usd: config.per_try_cap_usd + 1 }), JSON.stringify(config).slice(0, 40)]) {
      writeFileSync(join(dir, "loop.json"), text);
      expect(openLoops(join(root, "loops"))).toEqual([dir]);
      const c = capture();
      expect(await smokeCli(["--lanes", "day-one", "--loops", join(root, "loops")], c.io)).toBe(2);
      expect([...c.out, ...c.err].some((l) => l.includes("E_SMOKE_TARGET") && l.includes("E_LOOP_CONFIG"))).toBe(true);
    }
  });

  test("--loops refuses a path that is not a directory, takes a loop dir directly, and says how many loops it found", async () => {
    const root = tmp("smoke-loop-");
    const { dir } = loopAt(root);
    const bad = capture();
    expect(await smokeCli(["--lanes", "day-one", "--loops", join(root, "missing")], bad.io)).toBe(2);
    expect(await smokeCli(["--lanes", "day-one", "--loops", join(root, "loop.json")], bad.io)).toBe(2);
    expect(bad.err.every((l) => l.startsWith("E_USAGE"))).toBe(true);
    const one = capture();
    expect(await smokeCli(["--lanes", "day-one", "--loops", dir], one.io)).toBe(0);
    expect(one.out).toContain("LOOPS " + dir + ": 1 open loop(s)");
    rmSync(join(dir, "attempts.jsonl"));
    const unlogged = capture();
    expect(await smokeCli(["--lanes", "day-one", "--loops", dir], unlogged.io)).toBe(2);
    expect([...unlogged.out, ...unlogged.err].some((l) => l.includes("E_SMOKE_TARGET") && l.includes("E_USAGE"))).toBe(true);
    const none = capture();
    expect(await smokeCli(["--lanes", "day-one", "--loops", tmp("smoke-empty-")], none.io)).toBe(0);
    expect(none.out.some((l) => l.endsWith(": 0 open loop(s)"))).toBe(true);
  });

  test("--loops adds every open loop under a compare root to tier 0", async () => {
    const root = tmp("smoke-loop-");
    loopAt(root);
    const c = capture();
    expect(await smokeCli(["--lanes", "day-one", "--loops", join(root, "loops")], c.io)).toBe(0);
    expect(c.out.some((l) => l.startsWith("PASS loop:review-r1 exposure candidate t1"))).toBe(true);
  });
});
