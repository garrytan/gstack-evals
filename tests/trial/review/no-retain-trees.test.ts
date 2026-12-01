import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../../src/cli.ts";
import { DEFAULT_POLICY, loadPolicy, type LoadedPolicy } from "../../../src/skill-eval/cli/policy.ts";
import type { HostRig } from "../../../src/skill-eval/cli/run-host.ts";
import { dirTreeSha256 } from "../../../src/trial/cache.ts";
import { removeTree } from "../../../src/trial/cleanup.ts";
import type { AgentOutcome } from "../../../src/trial/trial.ts";
import { readReviewJournal, removeSafeUnitTree, runReviewUnits, type PreparedUnit, type ReviewRunInput } from "../../../src/trial/review/run.ts";
import { buildUnitRepo, unitTaskId } from "../../../src/trial/review/unit.ts";
import { harness, localSandbox } from "../../adapters/harness.ts";
import { sourceRepo } from "./helpers.ts";

const OPUS = "claude-opus-5-5";
const policy = loadPolicy(DEFAULT_POLICY) as LoadedPolicy;
const EMPTY_FINDINGS = readFileSync(join(import.meta.dir, "fixtures", "empty.md"), "utf8");
const roots: string[] = [];
afterAll(() => roots.forEach((r) => removeTree(r)));

function makeOut(): string {
  const dir = mkdtempSync(join(REPO_ROOT, ".no-retain-trees-test-"));
  roots.push(dir);
  return dir;
}

function makeUnit(out: string, pr: number, source: ReturnType<typeof sourceRepo>): PreparedUnit {
  const unit = { id: "garrytan/gstack#" + pr + "@" + source.head.slice(0, 12), repo: "garrytan/gstack", pr, head: source.head, base: source.base };
  const task = unitTaskId(unit);
  const root = join(out, "units", task);
  const tree = join(root, "tree");
  mkdirSync(root, { recursive: true });
  const built = buildUnitRepo({ unit, source: source.root, dest: tree });
  const treeSha = dirTreeSha256(tree);
  writeFileSync(join(root, "unit.json"), JSON.stringify({ repo: built, check: null, retained: null, tree_sha256: treeSha }, null, 2) + "\n");
  return { unit, task, base_branch: built.base_branch, merge_base: built.merge_base, tree, tree_sha256: treeSha, instructions: built.instructions, retained: null, check: null };
}

function makeRig(
  h: ReturnType<typeof harness>,
  onRun?: (taskId: string, arm: string) => void,
): HostRig {
  const slots = new Map<string, { arm: string; task: string }>();
  return {
    baseUrl: h.baseUrl,
    network: null,
    imageDigest: null,
    bind: async (request) => {
      const b = h.proxy.bind(request);
      slots.set(b.slot, { arm: request.cell.arm, task: request.cell.task });
      return b;
    },
    finalize: (m) => h.proxy.finalize(m),
    arms: {
      none: { tree_sha256: "none-tree", skill: null, gstack: null, plugins: [] },
      gstack: { tree_sha256: "gstack-tree", skill: null, gstack: null, plugins: [] },
    },
    sandbox: () => localSandbox(() => {}),
    judgeSandbox: () => localSandbox(() => {}),
    egress: () => ({ open: false, detail: "test rig" }),
    close: async () => ({ committed: 0, unknown: 0, lease_id: null }),
    recovery: null,
    driver: (o) => ({
      async run(_session, task): Promise<AgentOutcome> {
        const meta = slots.get(o.proxy.slot)!;
        onRun?.(task.id, meta.arm);
        return { turns: [EMPTY_FINDINGS], termination: { kind: "completed" }, opened: null, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: 1, loaded_bytes: null };
      },
    }),
  };
}

function baseInput(out: string, h: ReturnType<typeof harness>, units: PreparedUnit[], extra: Partial<ReviewRunInput> = {}): ReviewRunInput {
  return {
    host: "claude",
    suite: { id: "no-retain-test", sha256: null },
    units,
    arms: [{ name: "none", told: "none" }, { name: "gstack", told: "gstack" }],
    models: [OPUS],
    passes: 1,
    parallel: 2,
    timeoutS: 120,
    cap: 50_000_000,
    allowanceMicros: 1_000_000,
    runId: "no-retain-run",
    out,
    date: "2026-12-01",
    policy,
    keyBase: { image_digest: null, recipe: "test", host_version: null, adapter_sha256: "test", isolation: "process" },
    journal: join(h.dir, "journal.ndjson"),
    ...extra,
  };
}

describe("GST-4456: --no-retain-trees active unit tree cleanup", () => {
  test("deletes each unit tree right after its planned cells settle and cleans .scratch while preserving unit.json, units.json and tree_sha256", async () => {
    const h = harness(() => [{ type: "text", text: "ok" }]);
    roots.push(h.dir);
    const s = sourceRepo();
    const out = makeOut();
    const u1 = makeUnit(out, 11, s);
    const u2 = makeUnit(out, 12, s);
    mkdirSync(join(out, "units", ".scratch", "tmp"), { recursive: true });
    writeFileSync(join(out, "units", ".scratch", "tmp", "junk"), "scratch");

    const observed: { u1TreeWhenU2Ran: boolean | null; u2TreeWhenU2Ran: boolean | null } = { u1TreeWhenU2Ran: null, u2TreeWhenU2Ran: null };
    const rig = makeRig(h, (taskId) => {
      if (taskId === u2.task && observed.u1TreeWhenU2Ran === null) {
        observed.u1TreeWhenU2Ran = existsSync(u1.tree);
        observed.u2TreeWhenU2Ran = existsSync(u2.tree);
      }
    });

    try {
      const run = await runReviewUnits(baseInput(out, h, [u1, u2], { cleanUnitTrees: true }), rig);
      expect(run.stops).toEqual([]);
      // Peak disk bound: unit 1's tree was already deleted before unit 2's cells ran, while unit 2's tree stayed alive for its cells.
      expect(observed.u1TreeWhenU2Ran).toBe(false);
      expect(observed.u2TreeWhenU2Ran).toBe(true);
      // After exit: all unit trees and .scratch are gone.
      expect(existsSync(u1.tree)).toBe(false);
      expect(existsSync(u2.tree)).toBe(false);
      expect(existsSync(join(out, "units", ".scratch"))).toBe(false);
      // Metadata and digests survive intact.
      expect(existsSync(join(out, "units", u1.task, "unit.json"))).toBe(true);
      expect(existsSync(join(out, "units", u2.task, "unit.json"))).toBe(true);
      const u1Meta = JSON.parse(readFileSync(join(out, "units", u1.task, "unit.json"), "utf8"));
      expect(u1Meta.tree_sha256).toBe(u1.tree_sha256);
      const unitsJson = JSON.parse(readFileSync(join(out, "units.json"), "utf8"));
      expect(unitsJson.units.map((u: { tree_sha256: string; retained: unknown }) => [u.tree_sha256, u.retained])).toEqual([
        [u1.tree_sha256, null],
        [u2.tree_sha256, null],
      ]);
      expect(readReviewJournal(out).size).toBe(4);
    } finally {
      h.close();
    }
  });

  test("default (without cleanUnitTrees) keeps unit trees on disk", async () => {
    const h = harness(() => [{ type: "text", text: "ok" }]);
    roots.push(h.dir);
    const s = sourceRepo();
    const out = makeOut();
    const u1 = makeUnit(out, 21, s);
    const rig = makeRig(h);
    try {
      const run = await runReviewUnits(baseInput(out, h, [u1]), rig);
      expect(run.stops).toEqual([]);
      expect(existsSync(u1.tree)).toBe(true);
    } finally {
      h.close();
    }
  });

  test("cleans remaining unit trees and .scratch on CAP_STOP and supports --resume without rebuilding settled units", async () => {
    const h = harness(() => [{ type: "text", text: "ok" }]);
    roots.push(h.dir);
    const s = sourceRepo();
    const out = makeOut();
    const u1 = makeUnit(out, 31, s);
    const u2 = makeUnit(out, 32, s);
    mkdirSync(join(out, "units", ".scratch"), { recursive: true });
    writeFileSync(join(out, "units", ".scratch", "marker"), "x");

    // Round 1 worst case is $2.00 (2 arms at $1.00 allowance), which exceeds the $1.50 cap -> CAP_STOP.
    const rig1 = makeRig(h);
    try {
      const stopped = await runReviewUnits(baseInput(out, h, [u1, u2], { cap: 1_500_000, allowanceMicros: 1_000_000, cleanUnitTrees: true }), rig1);
      expect(stopped.stopped).toBe(true);
      expect(existsSync(u1.tree)).toBe(false);
      expect(existsSync(u2.tree)).toBe(false);
      expect(existsSync(join(out, "units", ".scratch"))).toBe(false);
      expect(existsSync(join(out, "units", u1.task, "unit.json"))).toBe(true);

      // Now run unit 1 only to settle its cells, delete its tree, rebuild unit 2's tree only, and resume both units.
      const u1Rebuilt = makeUnit(out, 31, s);
      const run1 = await runReviewUnits(baseInput(out, h, [u1Rebuilt], { cap: 10_000_000, allowanceMicros: 1_000_000, cleanUnitTrees: true }), rig1);
      expect(run1.stops).toEqual([]);
      expect(existsSync(u1Rebuilt.tree)).toBe(false);

      const u2Rebuilt = makeUnit(out, 32, s);
      const executed: string[] = [];
      const rig2 = makeRig(h, (taskId) => executed.push(taskId));
      // Pass u1Rebuilt whose tree does NOT exist on disk (settled in cells.ndjson), alongside u2Rebuilt whose tree exists.
      const resumed = await runReviewUnits(baseInput(out, h, [u1Rebuilt, u2Rebuilt], { cap: 10_000_000, allowanceMicros: 1_000_000, reuse: readReviewJournal(out), cleanUnitTrees: true }), rig2);
      expect(resumed.stops).toEqual([]);
      expect(executed).toEqual([u2Rebuilt.task, u2Rebuilt.task]);
      expect(existsSync(u1Rebuilt.tree)).toBe(false);
      expect(existsSync(u2Rebuilt.tree)).toBe(false);
      expect(readReviewJournal(out).size).toBe(4);
    } finally {
      h.close();
    }
  });

  test("cleans unit trees and .scratch when an unexpected runtime error aborts the run", async () => {
    const h = harness(() => [{ type: "text", text: "ok" }]);
    roots.push(h.dir);
    const s = sourceRepo();
    const out = makeOut();
    const u1 = makeUnit(out, 41, s);
    const u2 = makeUnit(out, 42, s);
    mkdirSync(join(out, "units", ".scratch"), { recursive: true });
    writeFileSync(join(out, "units", ".scratch", "marker"), "x");

    const rig = makeRig(h, (taskId) => {
      if (taskId === u2.task) throw new Error("boom mid-run");
    });
    try {
      await expect(runReviewUnits(baseInput(out, h, [u1, u2], { cleanUnitTrees: true }), rig)).rejects.toThrow("boom mid-run");
      expect(existsSync(u1.tree)).toBe(false);
      expect(existsSync(u2.tree)).toBe(false);
      expect(existsSync(join(out, "units", ".scratch"))).toBe(false);
      expect(existsSync(join(out, "units", u1.task, "unit.json"))).toBe(true);
      expect(existsSync(join(out, "units", u2.task, "unit.json"))).toBe(true);
    } finally {
      h.close();
    }
  });

  test("removeSafeUnitTree refuses symlinked task directories, symlinked trees, and symlinked .scratch without touching external targets", () => {
    const out = makeOut();
    const victim = makeOut();
    writeFileSync(join(victim, "keep.txt"), "precious");
    mkdirSync(join(victim, "tree"), { recursive: true });
    writeFileSync(join(victim, "tree", "keep.txt"), "precious-tree");

    const unitsRoot = join(out, "units");
    mkdirSync(unitsRoot, { recursive: true });
    symlinkSync(victim, join(unitsRoot, "symlink-task"));
    mkdirSync(join(unitsRoot, "real-task"), { recursive: true });
    symlinkSync(join(victim, "tree"), join(unitsRoot, "real-task", "tree"));
    symlinkSync(victim, join(unitsRoot, ".scratch"));

    expect(removeSafeUnitTree(unitsRoot, join(unitsRoot, "symlink-task", "tree"))).toBe(false);
    expect(removeSafeUnitTree(unitsRoot, join(unitsRoot, "real-task", "tree"))).toBe(false);
    expect(removeSafeUnitTree(unitsRoot, join(unitsRoot, ".scratch"))).toBe(false);
    expect(removeSafeUnitTree(unitsRoot, victim)).toBe(false);
    expect(existsSync(join(victim, "keep.txt"))).toBe(true);
    expect(existsSync(join(victim, "tree", "keep.txt"))).toBe(true);
  });

  test("preserves partially-settled unit trees on CAP_STOP so --resume reuses exact tree_sha256 without E_CACHE_STALE, while deleting fully-settled and unstarted trees", async () => {
    const h = harness(() => [{ type: "text", text: "ok" }]);
    roots.push(h.dir);
    const s = sourceRepo();
    const out = makeOut();
    const u1 = makeUnit(out, 51, s);
    const u2 = makeUnit(out, 52, s);
    const u3 = makeUnit(out, 53, s);
    mkdirSync(join(out, "units", ".scratch"), { recursive: true });
    writeFileSync(join(out, "units", ".scratch", "marker"), "x");

    const slots = new Map<string, { arm: string; task: string }>();
    const rig: HostRig = {
      ...makeRig(h),
      bind: async (request) => {
        const b = h.proxy.bind(request);
        slots.set(b.slot, { arm: request.cell.arm, task: request.cell.task });
        return b;
      },
      driver: (o) => ({
        async run(_session, task): Promise<AgentOutcome> {
          const meta = slots.get(o.proxy.slot)!;
          // Unit 2's gstack arm hits cap_stop after none arm settles -> u2 is partially settled!
          if (task.id === u2.task && meta.arm === "gstack") {
            return { turns: [], termination: { kind: "cap_stop" }, opened: null, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: 0, loaded_bytes: null };
          }
          return { turns: [EMPTY_FINDINGS], termination: { kind: "completed" }, opened: null, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: 1, loaded_bytes: null };
        },
      }),
    };

    try {
      const stopped = await runReviewUnits(baseInput(out, h, [u1, u2, u3], { parallel: 2, cleanUnitTrees: true }), rig);
      expect(stopped.stopped).toBe(true);
      // u1 (2/2 settled): deleted. u2 (1/2 settled = partial): PRESERVED for --resume! u3 (0/2 settled = unstarted): deleted. .scratch: deleted.
      expect(existsSync(u1.tree)).toBe(false);
      expect(existsSync(u2.tree)).toBe(true);
      expect(existsSync(u3.tree)).toBe(false);
      expect(existsSync(join(out, "units", ".scratch"))).toBe(false);

      // Resuming with u2's preserved tree runs ONLY u2's missing gstack cell with zero E_CACHE_STALE, then deletes u2.tree!
      const u3Rebuilt = makeUnit(out, 53, s);
      const ranCells: string[] = [];
      const rigResume = makeRig(h, (taskId, arm) => ranCells.push(taskId + ":" + arm));
      const resumed = await runReviewUnits(baseInput(out, h, [u1, u2, u3Rebuilt], { parallel: 2, reuse: readReviewJournal(out), cleanUnitTrees: true }), rigResume);
      expect(resumed.stale).toEqual([]);
      expect(resumed.stops).toEqual([]);
      expect(ranCells).toEqual([u2.task + ":gstack", u3Rebuilt.task + ":none", u3Rebuilt.task + ":gstack"]);
      expect(existsSync(u2.tree)).toBe(false);
      expect(existsSync(u3Rebuilt.tree)).toBe(false);
    } finally {
      h.close();
    }
  });

  test("drains in-flight sibling workers in pool() before cleaning up unit trees on worker error, and cleans up on pre-session failure", async () => {
    const h = harness(() => [{ type: "text", text: "ok" }]);
    roots.push(h.dir);
    const s = sourceRepo();
    const out = makeOut();
    const u1 = makeUnit(out, 61, s);
    let siblingFinishedWhileTreeExisted = false;

    const slots = new Map<string, { arm: string; task: string }>();
    const rig: HostRig = {
      ...makeRig(h),
      bind: async (request) => {
        const b = h.proxy.bind(request);
        slots.set(b.slot, { arm: request.cell.arm, task: request.cell.task });
        return b;
      },
      driver: (o) => ({
        async run(): Promise<AgentOutcome> {
          const meta = slots.get(o.proxy.slot)!;
          if (meta.arm === "none") {
            await new Promise((r) => setTimeout(r, 15));
            throw new Error("worker-1-boom");
          }
          await new Promise((r) => setTimeout(r, 80));
          siblingFinishedWhileTreeExisted = existsSync(u1.tree);
          return { turns: [EMPTY_FINDINGS], termination: { kind: "completed" }, opened: null, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: 1, loaded_bytes: null };
        },
      }),
    };

    try {
      await expect(runReviewUnits(baseInput(out, h, [u1], { parallel: 2, cleanUnitTrees: true }), rig)).rejects.toThrow("worker-1-boom");
      // Sibling worker finished cleanly BEFORE finally ran; u1 is now partial (gstack settled, none threw), so u1.tree stays preserved for resume.
      expect(siblingFinishedWhileTreeExisted).toBe(true);
      expect(existsSync(u1.tree)).toBe(true);

      // Pre-session validation failure cleans unstarted trees too.
      const out2 = makeOut();
      const uPre = makeUnit(out2, 62, s);
      mkdirSync(join(out2, "units", ".scratch"), { recursive: true });
      await expect(runReviewUnits(baseInput(out2, h, [uPre], { models: ["unknown/no-price-model"], cleanUnitTrees: true }), makeRig(h))).rejects.toThrow(/E_MODEL_POLICY/);
      expect(existsSync(uPre.tree)).toBe(false);
      expect(existsSync(join(out2, "units", ".scratch"))).toBe(false);
    } finally {
      h.close();
    }
  });
});
