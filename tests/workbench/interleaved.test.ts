import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { recordApproval } from "../../src/runner/ledger/ledger.ts";
import type { ArmRequest, ArmRunner, ArmSession } from "../../src/workbench/arms.ts";
import { readLog } from "../../src/workbench/log.ts";
import { buildInterleavedSchedule, checkLoop, type LoopConfig } from "../../src/workbench/loop.ts";
import { loopPaths, openLoop, runTry, type LoopDeps } from "../../src/workbench/ops.ts";
import { hex, loopConfig, mockOkPreflightFetch, mockOkPreflightSelftest, STUB_PREFLIGHT_ENV } from "./helpers.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "workbench-interleaved-"));
  dirs.push(d);
  return d;
};

describe("buildInterleavedSchedule", () => {
  test("is deterministic across input orderings and balances best-first vs candidate-first alternation", () => {
    const units = Array.from({ length: 12 }, (_, i) => "u" + (i + 1));
    const s1 = buildInterleavedSchedule(units, "seed-alpha");
    const s2 = buildInterleavedSchedule([...units].reverse(), "seed-alpha");
    const s3 = buildInterleavedSchedule(units, "seed-beta");

    expect(s1).toEqual(s2);
    expect(s1.units).not.toEqual(s3.units);
    expect(s1.pairs.length).toBe(12);
    expect(s1.entries.length).toBe(24);
    expect(s1.balance).toEqual({ best_first: 6, candidate_first: 6 });

    for (let i = 0; i < s1.pairs.length; i++) {
      const pair = s1.pairs[i]!;
      expect(pair.pair_index).toBe(i);
      expect(s1.entries[i * 2]).toEqual({ slot: i * 2, pair_index: i, unit: pair.unit, arm: pair.first });
      expect(s1.entries[i * 2 + 1]).toEqual({ slot: i * 2 + 1, pair_index: i, unit: pair.unit, arm: pair.second });
      if (i > 0) {
        expect(pair.first).not.toBe(s1.pairs[i - 1]!.first);
      }
    }

    const odd = buildInterleavedSchedule(["a", "b", "c", "d", "e", "f", "g"], "seed-odd");
    expect(Math.abs(odd.balance.best_first - odd.balance.candidate_first)).toBe(1);
    expect(odd.balance.best_first + odd.balance.candidate_first).toBe(7);

    const empty = buildInterleavedSchedule([], "seed-empty");
    expect(empty.pairs).toEqual([]);
    expect(empty.entries).toEqual([]);
    expect(empty.balance).toEqual({ best_first: 0, candidate_first: 0 });
  });

  test("fails closed on blank seeds, duplicate units, and blank unit ids", () => {
    expect(() => buildInterleavedSchedule(["u1", "u2"], "")).toThrow(/non-empty seed/i);
    expect(() => buildInterleavedSchedule(["u1", "u2"], "   ")).toThrow(/non-empty seed/i);
    expect(() => buildInterleavedSchedule(["u1", "u1"], "seed-1")).toThrow(/duplicate unit/i);
    expect(() => buildInterleavedSchedule(["u1", " "], "seed-1")).toThrow(/non-empty string/i);
  });
});

describe("loop.ts validation and ops.ts compare try dispatch for execution_order", () => {
  test("defaults to sequential without altering Frozen, freezes interleaved, and rejects invalid values", () => {
    const seq = checkLoop(loopConfig());
    expect(seq.problems).toEqual([]);
    expect(seq.frozen!.execution_order).toBeUndefined();

    const explicitSeq = checkLoop(loopConfig({ execution_order: "sequential" }));
    expect(explicitSeq.problems).toEqual([]);
    expect(explicitSeq.frozen!.execution_order).toBeUndefined();

    const inter = checkLoop(loopConfig({ execution_order: "interleaved" }));
    expect(inter.problems).toEqual([]);
    expect(inter.frozen!.execution_order).toBe("interleaved");

    const invalid = checkLoop(loopConfig({ execution_order: "random" as LoopConfig["execution_order"] }));
    expect(invalid.problems.map((p) => p.code)).toEqual(["E_LOOP_CONFIG"]);
    expect(invalid.problems[0]!.message).toContain("execution_order");
  });

  test("dispatches interleaved paired steps per unit with balanced alternation and never compares against stale cached best", async () => {
    const dir = scratch();
    const root = join(dir, "repo");
    const loopsRoot = join(dir, "loops");
    const record = join(dir, "record");
    const ledger = join(dir, "ledger.sqlite");
    const cfg = loopConfig({ execution_order: "interleaved" });
    mkdirSync(root, { recursive: true });
    recordApproval(record, {
      action: "init",
      item: cfg.ledger.item,
      cap_micros: 500_000_000,
      quotes: [cfg.approval],
      admission: "warn",
    });

    const dispatched: Array<{ label: string; arms: string[]; tasks: string[] }> = [];
    const bit = (text: string) => createHash("sha256").update(text).digest()[0]! % 2;
    const BASE = hex(1, 40);
    const GOOD = hex(0xa, 40);

    const runner: ArmRunner = {
      kind: "fake",
      pins: (m) => ({
        fixture_tree: "fixture",
        verifier: "v1",
        image_digest: null,
        recipe: "r1",
        host_version: m.host,
        adapter_sha256: "a1",
        isolation: "none",
        timeout_s: 60,
        env_values: null,
        policy: null,
      }),
      preflight: () => null,
      route: (d) => ({ kind: "l1-ledger", ledger: join(d, "l1.jsonl") }),
      plan: (req) => [["fake-run", basename(req.dir), ...req.arms.map((a) => a.role), ...req.tasks]],
      async run(req: ArmRequest) {
        const label = basename(req.dir);
        dispatched.push({ label, arms: req.arms.map((a) => a.role), tasks: [...req.tasks] });
        mkdirSync(req.dir, { recursive: true });
        const rows: object[] = [{ kind: "approval", id: "approval", usd_micros: req.lease.reserved_micros }];
        const sessions: ArmSession[] = [];
        for (const m of req.models) {
          for (const a of req.arms) {
            for (const task of req.tasks) {
              for (let trial = 1; trial <= req.trials; trial++) {
                const id = [m.id, a.role, task, trial].join("/");
                rows.push({ kind: "reserve", id, usd_micros: 2_000_000 }, { kind: "settle", id, usd_micros: 100_000 });
                const transcript = join(req.dir, id.replaceAll("/", "_") + ".txt");
                writeFileSync(transcript, a.role === "none" ? "plain run" : "opened the skill; PROCEDURE ran");
                const value = a.sha === GOOD ? 1 : bit(a.role + task + trial);
                sessions.push({
                  model: m.id,
                  arm: a.role,
                  task,
                  trial,
                  value,
                  failure: null,
                  opened: a.role !== "none",
                  procedure: null,
                  transcript,
                  files: [transcript],
                });
              }
            }
          }
        }
        writeFileSync(join(req.dir, "l1.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
        return sessions;
      },
    };

    const out: string[] = [];
    const err: string[] = [];
    const deps: LoopDeps = {
      root,
      record,
      ledger,
      local: () => null,
      runner: () => runner,
      env: STUB_PREFLIGHT_ENV,
      preflightFetch: mockOkPreflightFetch,
      preflightSelftest: mockOkPreflightSelftest,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    };

    const cfgPath = join(dir, "loop.json");
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    expect(openLoop(cfgPath, loopsRoot, deps)).toBe(0);
    expect(out.some((l) => l.includes("execution order interleaved"))).toBe(true);

    const loopDir = join(loopsRoot, cfg.skill.name, cfg.loop_id);
    const plan = "does interleaved pairing keep best and candidate together|keep if better|keep if ci_low > 0";

    // Dry run prints per-pair interleaved steps without spending.
    out.length = 0;
    expect(await runTry(loopDir, { skill_sha: BASE, plan, dry_run: true }, deps)).toBe(0);
    const dryGridLines = out.filter((l) => l.startsWith("grid-claude-p"));
    expect(dryGridLines.length).toBe(12);

    // Try 0 (A/A): runs 1 smoke + 12 paired grid steps with 6 best-first and 6 candidate-first.
    dispatched.length = 0;
    expect(await runTry(loopDir, { skill_sha: BASE, plan }, deps)).toBe(0);
    const try0Grid = dispatched.filter((d) => d.label.startsWith("grid-claude-p"));
    expect(try0Grid.length).toBe(12);
    for (const step of try0Grid) {
      expect(step.tasks.length).toBe(1);
      expect(step.arms.slice(0, 2).sort()).toEqual(["best", "candidate"]);
      expect(step.arms[2]).toBe("none");
    }
    const try0BestFirst = try0Grid.filter((d) => d.arms[0] === "best").length;
    const try0CandFirst = try0Grid.filter((d) => d.arms[0] === "candidate").length;
    expect(try0BestFirst).toBe(6);
    expect(try0CandFirst).toBe(6);
    for (let i = 1; i < try0Grid.length; i++) {
      expect(try0Grid[i]!.arms[0]).not.toBe(try0Grid[i - 1]!.arms[0]);
    }

    // Try 1 (candidate vs best): none is reused from cache, while best + candidate run freshly paired per unit!
    dispatched.length = 0;
    expect(await runTry(loopDir, { skill_sha: GOOD, plan }, deps)).toBe(0);
    const try1Grid = dispatched.filter((d) => d.label.startsWith("grid-claude-p"));
    expect(try1Grid.length).toBe(12);
    for (const step of try1Grid) {
      expect(step.tasks.length).toBe(1);
      expect(step.arms).toHaveLength(2);
      expect([...step.arms].sort()).toEqual(["best", "candidate"]);
    }
    expect(try1Grid.filter((d) => d.arms[0] === "best").length).toBe(6);
    expect(try1Grid.filter((d) => d.arms[0] === "candidate").length).toBe(6);

    const logRows = readLog(loopPaths(loopDir).log, loopPaths(loopDir).archive);
    const planRows = logRows.filter((r) => r.kind === "plan");
    expect(planRows[1]!.execution_order).toBe("interleaved");
    expect(planRows[1]!.interleaved_balance).toEqual({ best_first: 6, candidate_first: 6 });
    const try1Result = logRows.find((r) => r.kind === "result" && r.try === 1)!;
    const modelSummary = (try1Result.models as Array<{ best_reused: boolean; none_reused: boolean }>)[0]!;
    expect(modelSummary.best_reused).toBe(false);
    expect(modelSummary.none_reused).toBe(true);
    expect(err.filter((e) => !e.startsWith("RIG_UNPROVEN "))).toEqual([]);
  });

  test("checkLoop and runTry reject combining baseline_seeding per-arm with execution_order interleaved", async () => {
    const checked = checkLoop(loopConfig({ baseline_seeding: "per-arm", execution_order: "interleaved" }));
    expect(checked.frozen).toBeNull();
    expect(checked.problems.some((p) => p.code === "E_LOOP_CONFIG" && p.message.includes("per-arm"))).toBe(true);

    // Runtime defense-in-depth: even if loop config on disk carries per-arm + interleaved, runTry refuses with E_LOOP_CONFIG.
    const dir = scratch();
    const root = join(dir, "repo");
    const loopsRoot = join(dir, "loops");
    const record = join(dir, "record");
    const ledger = join(dir, "ledger.sqlite");
    const baseSha = hex(1, 40);
    const cfg = loopConfig({ loop_id: "per-arm-runtime", execution_order: "interleaved" });
    mkdirSync(root, { recursive: true });
    recordApproval(record, {
      action: "init",
      item: cfg.ledger.item,
      cap_micros: 500_000_000,
      quotes: [cfg.approval],
      admission: "warn",
    });
    const runner: ArmRunner = {
      kind: "fake",
      pins: (m) => ({
        fixture_tree: "fixture",
        verifier: "v1",
        image_digest: null,
        recipe: "r1",
        host_version: m.host,
        adapter_sha256: "a1",
        isolation: "none",
        timeout_s: 60,
        env_values: null,
        policy: null,
      }),
      preflight: () => null,
      route: (d) => ({ kind: "l1-ledger", ledger: join(d, "l1.jsonl") }),
      plan: (req) => [["fake-run", basename(req.dir), ...req.arms.map((a) => a.role), ...req.tasks]],
      async run() {
        return [];
      },
    };
    const out: string[] = [];
    const err: string[] = [];
    const deps: LoopDeps = {
      root,
      record,
      ledger,
      local: () => null,
      runner: () => runner,
      now: () => new Date("2026-12-11T16:00:00Z"),
      out: (s: string) => out.push(s),
      err: (s: string) => err.push(s),
    };
    const cfgPath = join(dir, "loop-valid.json");
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    expect(openLoop(cfgPath, loopsRoot, deps)).toBe(0);
    const loopDir = join(loopsRoot, cfg.skill.name, cfg.loop_id);
    const tampered = { ...cfg, baseline_seeding: "per-arm" };
    writeFileSync(loopPaths(loopDir).config, JSON.stringify(tampered, null, 2));
    const exit = await runTry(
      loopDir,
      { skill_sha: baseSha, plan: "check runtime guard|keep if better|keep if ci_low > 0" },
      deps,
    );
    expect(exit).not.toBe(0);
    expect(err.some((l) => l.includes("E_LOOP_CONFIG") && l.includes("per-arm"))).toBe(true);
  });
});
