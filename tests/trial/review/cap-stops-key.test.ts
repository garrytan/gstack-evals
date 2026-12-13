import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../../src/cli.ts";
import { DEFAULT_POLICY, loadPolicy } from "../../../src/skill-eval/cli/policy.ts";
import type { HostRig } from "../../../src/skill-eval/cli/run-host.ts";
import { removeTree } from "../../../src/trial/cleanup.ts";
import { main as reviewUnitsMain } from "../../../src/trial/review/cli.ts";
import { readReviewJournal, runReviewUnits, type PreparedUnit } from "../../../src/trial/review/run.ts";

const dirs: string[] = [];
const tmp = (prefix: string) => {
  const dir = mkdtempSync(join(REPO_ROOT, "." + prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) removeTree(dirs.pop()!);
});

function minimalUnit(tree: string): PreparedUnit {
  mkdirSync(tree, { recursive: true });
  return {
    unit: {
      id: "garrytan/gstack#1@aaaaaaaa",
      repo: "garrytan/gstack",
      pr: 1,
      head: "a".repeat(40),
      base: "b".repeat(40),
    },
    task: "garrytan-gstack-1-aaaaaaaa",
    base_branch: "main",
    merge_base: "b".repeat(40),
    tree,
    tree_sha256: "t",
    instructions: {},
    retained: null,
    check: null,
  };
}

function stubCapRig(onCall: () => void): HostRig {
  const execOk = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  return {
    baseUrl: "http://127.0.0.1:1",
    network: null,
    imageDigest: "img",
    bind: async () => ({ slot: "s", token: "k", meter_id: "m", cell: {} }),
    finalize: async () => ({
      meter_id: "m",
      requests: 1,
      micros: 0,
      unknown: 0,
      refusals: 0,
      unsettled: 0,
      allowance_stops: 0,
      cap_stops: 0,
      lost_answers: 0,
      usage: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0 },
      upstream: { statuses: {}, failed: 0 },
    }) as unknown as Awaited<ReturnType<HostRig["finalize"]>>,
    arms: {
      none: {
        tree_sha256: "a",
        skill: null,
        gstack: null,
        plugins: [],
        provenance: { kind: "none" },
      },
    } as unknown as HostRig["arms"],
    sandbox: () =>
      ({
        isolation: "docker",
        workPath: (p: string) => p,
        fixturesPath: (p: string) => p,
        homePath: (p: string) => p,
        step: () => execOk,
        agent: () => ({
          exec: () => execOk,
          spawn: () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }) as never,
          stop: () => {},
        }),
      }) as unknown as ReturnType<HostRig["sandbox"]>,
    judgeSandbox: () =>
      ({
        isolation: "docker",
        workPath: (p: string) => p,
        fixturesPath: (p: string) => p,
        homePath: (p: string) => p,
        step: () => execOk,
        agent: () => ({
          exec: () => execOk,
          spawn: () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }) as never,
          stop: () => {},
        }),
      }) as unknown as ReturnType<HostRig["judgeSandbox"]>,
    egress: () => ({ open: false, detail: "" }),
    driver: (() => ({
      env: {},
      run: async () => {
        onCall();
        return {
          termination: { kind: "completed" as const },
          turns: ['```json\n{"findings": []}\n```'],
          wall_ms: 1,
          usage: null,
          transcript_ref: null,
          host_meta: null,
          text: "",
          opened: [],
          files_read: [],
          asked: [],
          cost_micros: null,
          provider_stop: null,
          session_id: null,
        };
      },
    })) as unknown as HostRig["driver"],
    close: async () => ({ committed: 0, unknown: 0, lease_id: null }),
    recovery: null,
  };
}

async function runCell(
  out: string,
  unit: PreparedUnit,
  opts: { capStops: boolean; allowanceMicros?: number; reuse?: ReturnType<typeof readReviewJournal> },
) {
  let calls = 0;
  const result = await runReviewUnits(
    {
      host: "claude",
      suite: { id: "s", sha256: "s" },
      units: [unit],
      arms: [{ name: "none", told: "none" }],
      models: ["claude-opus-5-5"],
      passes: 1,
      parallel: 1,
      timeoutS: 60,
      cap: null,
      allowanceMicros: opts.allowanceMicros ?? null,
      capStops: opts.capStops,
      runId: "r",
      out,
      date: "2026-12-01",
      policy: (() => {
        const loaded = loadPolicy(DEFAULT_POLICY);
        if ("problem" in loaded) throw new Error(loaded.problem);
        return loaded;
      })(),
      keyBase: {
        image_digest: "img",
        recipe: "rec",
        host_version: null,
        adapter_sha256: "ad",
        isolation: "docker",
      },
      journal: null,
      reuse: opts.reuse,
    },
    stubCapRig(() => {
      calls++;
    }),
    () => {},
  );
  return { result, calls };
}

describe("review-units --cap-stops session key and run metadata", () => {
  test("default allowance: off->on and on->off both reject with E_CACHE_STALE, while unchanged settings reuse cells", async () => {
    const root = tmp("gse-cap-stops-default-");
    const unit = minimalUnit(join(root, "tree"));

    // 1. Default run (capStops=false, default allowance)
    const outOff = join(root, "out-off");
    const rOff = await runCell(outOff, unit, { capStops: false });
    expect(rOff.calls).toBe(1);
    expect(rOff.result.stale).toEqual([]);
    const offReuse = readReviewJournal(outOff);
    expect(offReuse.size).toBe(1);
    const offEntry = [...offReuse.values()][0]!;

    // 2. Unchanged off->off reuses cached cell with zero new calls
    const rOffAgain = await runCell(outOff, unit, { capStops: false, reuse: offReuse });
    expect(rOffAgain.calls).toBe(0);
    expect(rOffAgain.result.stale).toEqual([]);

    // 3. Mismatched off->on (default allowance) rejects with E_CACHE_STALE and zero new calls
    const rOffToOn = await runCell(outOff, unit, { capStops: true, reuse: offReuse });
    expect(rOffToOn.calls).toBe(0);
    expect(rOffToOn.result.stale.length).toBe(1);
    expect(rOffToOn.result.stale[0]!.code).toBe("E_CACHE_STALE");
    expect(rOffToOn.result.stale[0]!.message).toContain("task");
    expect(rOffToOn.result.stops.map((s) => s.code)).toEqual(["E_CACHE_STALE"]);

    // 4. Fresh capStops=true (default allowance) succeeds and writes a distinct task key
    const outOn = join(root, "out-on");
    const rOn = await runCell(outOn, unit, { capStops: true });
    expect(rOn.calls).toBe(1);
    expect(rOn.result.stale).toEqual([]);
    const onReuse = readReviewJournal(outOn);
    expect(onReuse.size).toBe(1);
    const onEntry = [...onReuse.values()][0]!;
    expect(onEntry.key.parts.task).not.toBe(offEntry.key.parts.task);
    expect(onEntry.key.parts.verifier).toBe(offEntry.key.parts.verifier);

    // 5. Unchanged on->on (default allowance) reuses cached cell with zero new calls
    const rOnAgain = await runCell(outOn, unit, { capStops: true, reuse: onReuse });
    expect(rOnAgain.calls).toBe(0);
    expect(rOnAgain.result.stale).toEqual([]);

    // 6. Mismatched on->off (default allowance) rejects with E_CACHE_STALE and zero new calls
    const rOnToOff = await runCell(outOn, unit, { capStops: false, reuse: onReuse });
    expect(rOnToOff.calls).toBe(0);
    expect(rOnToOff.result.stale.length).toBe(1);
    expect(rOnToOff.result.stale[0]!.code).toBe("E_CACHE_STALE");
    expect(rOnToOff.result.stale[0]!.message).toContain("task");
  });

  test("explicit allowance: off->on, on->off, and default-vs-explicit under --cap-stops reject with E_CACHE_STALE, while same settings reuse", async () => {
    const root = tmp("gse-cap-stops-explicit-");
    const unit = minimalUnit(join(root, "tree"));

    const outOff = join(root, "out-off-exp");
    const rOff = await runCell(outOff, unit, { capStops: false, allowanceMicros: 40_000_000 });
    expect(rOff.calls).toBe(1);
    const offReuse = readReviewJournal(outOff);

    // Off (explicit $40) -> On (explicit $40) rejects with E_CACHE_STALE
    const rOffToOn = await runCell(outOff, unit, { capStops: true, allowanceMicros: 40_000_000, reuse: offReuse });
    expect(rOffToOn.calls).toBe(0);
    expect(rOffToOn.result.stale[0]?.code).toBe("E_CACHE_STALE");

    // On (explicit $40) fresh run
    const outOn = join(root, "out-on-exp");
    const rOn = await runCell(outOn, unit, { capStops: true, allowanceMicros: 40_000_000 });
    expect(rOn.calls).toBe(1);
    const onReuse = readReviewJournal(outOn);

    // On (explicit $40) -> On (explicit $40) reuses cached cell
    const rOnSame = await runCell(outOn, unit, { capStops: true, allowanceMicros: 40_000_000, reuse: onReuse });
    expect(rOnSame.calls).toBe(0);
    expect(rOnSame.result.stale).toEqual([]);

    // On (explicit $40) -> Off (explicit $40) rejects with E_CACHE_STALE
    const rOnToOff = await runCell(outOn, unit, { capStops: false, allowanceMicros: 40_000_000, reuse: onReuse });
    expect(rOnToOff.calls).toBe(0);
    expect(rOnToOff.result.stale[0]?.code).toBe("E_CACHE_STALE");

    // On (explicit $40) -> On (default allowance) rejects with E_CACHE_STALE
    const rOnDefault = await runCell(outOn, unit, { capStops: true, reuse: onReuse });
    expect(rOnDefault.calls).toBe(0);
    expect(rOnDefault.result.stale[0]?.code).toBe("E_CACHE_STALE");
  });

  test("CLI --resume rejects off->on and on->off cap_stops mismatches in run.json with E_CACHE_STALE and allows matching settings", async () => {
    const root = tmp("gse-cap-stops-cli-");
    const baseArgs = (outDir: string, extra: string[] = []) => [
      "--suite",
      "gsta167-14pr",
      "--units",
      "3593",
      "--arms",
      "none",
      "--models",
      "claude-opus-5-5",
      "--source",
      "garrytan/gstack=/nowhere",
      "--out",
      outDir,
      "--resume",
      "--dry-run",
      ...extra,
    ];

    // Prior run.json without cap_stops (off, default allowance)
    const outOff = join(root, "out-off");
    mkdirSync(outOff, { recursive: true });
    writeFileSync(join(outOff, "run.json"), JSON.stringify({ run_id: "prior-off", max_turns: 60, session_kind: null }) + "\n");

    const offToOnErr: string[] = [];
    const offToOnCode = await reviewUnitsMain(baseArgs(outOff, ["--cap-stops"]), { out: () => {}, err: (s) => offToOnErr.push(s) }, {});
    expect(offToOnCode).toBe(2);
    expect(offToOnErr.join("\n")).toMatch(/^E_CACHE_STALE review-units: .*cap stops off.*--cap-stops/);

    const offToOffErr: string[] = [];
    const offToOffCode = await reviewUnitsMain(baseArgs(outOff), { out: () => {}, err: (s) => offToOffErr.push(s) }, {});
    expect(offToOffCode).toBe(0);
    expect(offToOffErr).toEqual([]);

    // Prior run.json with cap_stops: true (on, default allowance)
    const outOn = join(root, "out-on");
    mkdirSync(outOn, { recursive: true });
    writeFileSync(join(outOn, "run.json"), JSON.stringify({ run_id: "prior-on", cap_stops: true, max_turns: 60, session_kind: null }) + "\n");

    const onToOffErr: string[] = [];
    const onToOffCode = await reviewUnitsMain(baseArgs(outOn), { out: () => {}, err: (s) => onToOffErr.push(s) }, {});
    expect(onToOffCode).toBe(2);
    expect(onToOffErr.join("\n")).toMatch(/^E_CACHE_STALE review-units: .*cap stops on \(--cap-stops\).*gives off/);

    const onToOnErr: string[] = [];
    const onToOnCode = await reviewUnitsMain(baseArgs(outOn, ["--cap-stops"]), { out: () => {}, err: (s) => onToOnErr.push(s) }, {});
    expect(onToOnCode).toBe(0);
    expect(onToOnErr).toEqual([]);

    // Explicit allowance with cap_stops mismatch in run.json
    const outExp = join(root, "out-exp");
    mkdirSync(outExp, { recursive: true });
    writeFileSync(join(outExp, "run.json"), JSON.stringify({ run_id: "prior-exp", cap_stops: true, allowance_usd: 40, max_turns: 60, session_kind: null }) + "\n");

    const expMismatchErr: string[] = [];
    const expMismatchCode = await reviewUnitsMain(baseArgs(outExp, ["--allowance", "40"]), { out: () => {}, err: (s) => expMismatchErr.push(s) }, {});
    expect(expMismatchCode).toBe(2);
    expect(expMismatchErr.join("\n")).toMatch(/^E_CACHE_STALE review-units: .*cap stops on/);

    const expMatchErr: string[] = [];
    const expMatchCode = await reviewUnitsMain(baseArgs(outExp, ["--allowance", "40", "--cap-stops"]), { out: () => {}, err: (s) => expMatchErr.push(s) }, {});
    expect(expMatchCode).toBe(0);
    expect(expMatchErr).toEqual([]);
    expect(existsSync(join(outExp, "run.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(outExp, "run.json"), "utf8")).cap_stops).toBe(true);

    // Legacy run.json missing cap_stops WITH legacy --cap-stops artifacts (turn_cap in cells.ndjson or cap_stops in arm.json)
    // must be refused with E_CACHE_STALE both when resuming WITHOUT --cap-stops and WITH --cap-stops.
    const outLegacyCell = join(root, "out-legacy-cell");
    mkdirSync(outLegacyCell, { recursive: true });
    writeFileSync(join(outLegacyCell, "run.json"), JSON.stringify({ run_id: "prior-legacy-cell", max_turns: 60, session_kind: null }) + "\n");
    writeFileSync(
      join(outLegacyCell, "cells.ndjson"),
      JSON.stringify({
        cell: { model: "claude-opus-5-5", arm: "none", unit: "garrytan/gstack#3593@89156431", pass: 1 },
        key: { sha256: "0".repeat(64), parts: {} },
        meter_id: "m1",
        record: { termination: { kind: "turn_cap", turns: 60 }, turns: 60, cost_micros: 0 },
        parse: { ok: true, kind: "findings", findings: [] },
        cost: null,
      }) + "\n",
    );
    const legOffErr: string[] = [];
    expect(await reviewUnitsMain(baseArgs(outLegacyCell), { out: () => {}, err: (s) => legOffErr.push(s) }, {})).toBe(2);
    expect(legOffErr.join("\n")).toMatch(/^E_CACHE_STALE review-units: .*legacy --cap-stops/);
    const legOnErr: string[] = [];
    expect(await reviewUnitsMain(baseArgs(outLegacyCell, ["--cap-stops"]), { out: () => {}, err: (s) => legOnErr.push(s) }, {})).toBe(2);
    expect(legOnErr.join("\n")).toMatch(/^E_CACHE_STALE review-units: .*legacy --cap-stops/);

    const outLegacyArm = join(root, "out-legacy-arm");
    mkdirSync(join(outLegacyArm, "arms", "none-opus"), { recursive: true });
    writeFileSync(join(outLegacyArm, "run.json"), JSON.stringify({ run_id: "prior-legacy-arm", max_turns: 60, session_kind: null }) + "\n");
    writeFileSync(join(outLegacyArm, "arms", "none-opus", "arm.json"), JSON.stringify({ cap_stops: { turn_cap: 1, allowance_stop: 0, units: [] } }) + "\n");
    const legArmErr: string[] = [];
    expect(await reviewUnitsMain(baseArgs(outLegacyArm), { out: () => {}, err: (s) => legArmErr.push(s) }, {})).toBe(2);
    expect(legArmErr.join("\n")).toMatch(/^E_CACHE_STALE review-units: .*legacy --cap-stops/);
  });

  test("runReviewUnits shrinks paired round width when preflight spend trims an exact-sized cap instead of CAP_STOPping before session 1", async () => {
    const root = tmp("gse-round-shrink-");
    const u1 = minimalUnit(join(root, "u1"));
    const u2: PreparedUnit = {
      ...minimalUnit(join(root, "u2")),
      unit: {
        id: "garrytan/gstack#2@bbbbbbbb",
        repo: "garrytan/gstack",
        pr: 2,
        head: "c".repeat(40),
        base: "b".repeat(40),
      },
      task: "garrytan-gstack-2-bbbbbbbb",
    };
    const out = join(root, "out");
    const policy = loadPolicy(DEFAULT_POLICY);
    if (!("policy" in policy)) throw new Error("bad policy");
    let ran = 0;
    let maxInFlight = 0;
    let inFlight = 0;
    const baseRig = stubCapRig(() => {});
    const rig: HostRig = {
      ...baseRig,
      arms: {
        none: { tree_sha256: "a", skill: null, gstack: null, plugins: [], provenance: { kind: "none" } },
        gstack: { tree_sha256: "b", skill: null, gstack: null, plugins: [], provenance: { kind: "none" } },
      } as unknown as HostRig["arms"],
      finalize: async () => ({
        meter_id: "m",
        requests: 1,
        micros: 1_000_000,
        unknown: 0,
        refusals: 0,
        unsettled: 0,
        allowance_stops: 0,
        cap_stops: 0,
        lost_answers: 0,
        usage: { input: 10, output: 10, reasoning: 0, cache_read: 0, cache_write: 0 },
        upstream: { statuses: {}, failed: 0 },
      }) as unknown as Awaited<ReturnType<HostRig["finalize"]>>,
      driver: (() => ({
        env: {},
        run: async () => {
          ran++;
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 15));
          inFlight--;
          return {
            termination: { kind: "completed" as const },
            turns: ['```json\n[]\n```'],
            wall_ms: 1,
            usage: null,
            transcript_ref: null,
            host_meta: null,
            text: "",
            opened: [],
            files_read: [],
            asked: [],
            cost_micros: null,
            provider_stop: null,
            session_id: null,
          };
        },
      })) as unknown as HostRig["driver"],
    };
    // 2 units x 2 arms = 4 sessions at $25 allowance = $100 exact, parallel=4, cap trimmed by 444 micros of preflight spend
    const res = await runReviewUnits(
      {
        host: "claude",
        suite: { id: "shrink-suite", sha256: "0".repeat(64) },
        units: [u1, u2],
        arms: [
          { name: "none", told: "none" },
          { name: "gstack", told: "none" },
        ],
        models: ["claude-opus-5-5"],
        passes: 1,
        parallel: 4,
        timeoutS: 60,
        cap: 100_000_000 - 444,
        allowanceMicros: 25_000_000,
        runId: "shrink-run",
        out,
        date: "2026-12-13",
        policy,
        keyBase: { image_digest: "img", recipe: "r", host_version: null, adapter_sha256: "a", isolation: "docker" },
        journal: null,
        maxTurns: 60,
        backgroundWaitS: 3600,
        preflightTrimmedCap: true,
        env: {},
      },
      rig,
    );
    expect(res.stops).toEqual([]);
    expect(ran).toBe(4);
    expect(maxInFlight).toBe(2);

    // Without preflightTrimmedCap, non-preflight runs keep the frozen round-width stop rule unchanged.
    const outFrozen = join(root, "out-frozen");
    ran = 0;
    const frozenRes = await runReviewUnits(
      {
        host: "claude",
        suite: { id: "shrink-suite", sha256: "0".repeat(64) },
        units: [u1, u2],
        arms: [
          { name: "none", told: "none" },
          { name: "gstack", told: "none" },
        ],
        models: ["claude-opus-5-5"],
        passes: 1,
        parallel: 4,
        timeoutS: 60,
        cap: 100_000_000 - 444,
        allowanceMicros: 25_000_000,
        runId: "frozen-run",
        out: outFrozen,
        date: "2026-12-13",
        policy,
        keyBase: { image_digest: "img", recipe: "r", host_version: null, adapter_sha256: "a", isolation: "docker" },
        journal: null,
        maxTurns: 60,
        backgroundWaitS: 3600,
        env: {},
      },
      rig,
    );
    expect(frozenRes.stops.some((s) => s.code === "CAP_STOP")).toBe(true);
    expect(ran).toBe(0);
  });

  test("--cap-stops with per-cell cellAllowances keys allowance_micros and rejects changed cell allowance with E_CACHE_STALE", async () => {
    const root = tmp("gse-cap-stops-cell-allow-");
    const u1 = minimalUnit(join(root, "u1"));
    const policy = loadPolicy(DEFAULT_POLICY);
    if (!("policy" in policy)) throw new Error("bad policy");
    const baseRig = stubCapRig(() => {});
    const rig: HostRig = {
      ...baseRig,
      driver: (() => ({
        env: {},
        run: async () => ({
          termination: { kind: "completed" as const },
          turns: ['```json\n[]\n```'],
          wall_ms: 1,
          usage: null,
          transcript_ref: null,
          host_meta: null,
          text: "",
          opened: [],
          files_read: [],
          asked: [],
          cost_micros: null,
          provider_stop: null,
          session_id: null,
        }),
      })) as unknown as HostRig["driver"],
    };
    const out = join(root, "out");
    const first = await runReviewUnits(
      {
        host: "claude",
        suite: { id: "cell-allow-suite", sha256: "0".repeat(64) },
        units: [u1],
        arms: [{ name: "none", told: "none" }],
        models: ["claude-opus-5-5"],
        passes: 1,
        parallel: 1,
        timeoutS: 60,
        cap: null,
        allowanceMicros: null,
        cellAllowances: { "none-opus": 12_000_000 },
        capStops: true,
        runId: "cell-allow-1",
        out,
        date: "2026-12-13",
        policy,
        keyBase: { image_digest: "img", recipe: "r", host_version: null, adapter_sha256: "a", isolation: "docker" },
        journal: null,
        maxTurns: 60,
        backgroundWaitS: 3600,
        env: {},
      },
      rig,
    );
    expect(first.stale).toEqual([]);
    const reuse = readReviewJournal(out);
    const second = await runReviewUnits(
      {
        host: "claude",
        suite: { id: "cell-allow-suite", sha256: "0".repeat(64) },
        units: [u1],
        arms: [{ name: "none", told: "none" }],
        models: ["claude-opus-5-5"],
        passes: 1,
        parallel: 1,
        timeoutS: 60,
        cap: null,
        allowanceMicros: null,
        cellAllowances: { "none-opus": 15_000_000 },
        capStops: true,
        runId: "cell-allow-1",
        out,
        date: "2026-12-13",
        policy,
        keyBase: { image_digest: "img", recipe: "r", host_version: null, adapter_sha256: "a", isolation: "docker" },
        journal: null,
        reuse,
        maxTurns: 60,
        backgroundWaitS: 3600,
        env: {},
      },
      rig,
    );
    expect(second.stale.length).toBeGreaterThan(0);
    expect(second.stale[0]!.code).toBe("E_CACHE_STALE");
  });
});
