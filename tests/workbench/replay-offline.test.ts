// Keyless end-to-end tests for study lookup indexing (compare index) and archived offline regrade (compare regrade).
// Drives synthetic fixtures through real runTry + reviewUnitsRunner (with a fake exec) and real untouched
// scripts/workbench/review-units-grader-v2.ts under env -i with zero API calls or credentials.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { REPO_ROOT } from "../../src/cli.ts";
import { compareCli } from "../../src/runner/compare.ts";
import { recordApproval } from "../../src/runner/ledger/ledger.ts";
import { LocalLedger } from "../../src/runner/ledger/local.ts";
import { canonical } from "../../src/trial/cache.ts";
import { sessionDir } from "../../src/trial/review/run.ts";
import {
  archivePut,
  archiveRestore,
  ArchiveRestoreError,
  archiveRun,
  localArchiveSource,
  sealedRestoreOutProblem,
  type ArchiveSource,
  type Manifest,
} from "../../src/workbench/archive.ts";
import {
  graderKey,
  graderPinProblem,
  reviewJournalToSessions,
  reviewUnitsRunner,
  type ArmRequest,
  type ArmRunner,
  type ArmSession,
  type Exec,
} from "../../src/workbench/arms.ts";
import { appendLog, readLog } from "../../src/workbench/log.ts";
import type { LoopConfig } from "../../src/workbench/loop.ts";
import { computeGraderManifestDigest, lockHoldoutSplit, parseHillclimbTemplate, type HillclimbMetrics } from "../../src/workbench/hillclimb.ts";
import { loopPaths, openLoop, runHillclimbTry, runTry, type LoopDeps } from "../../src/workbench/ops.ts";
import {
  buildStudyIndex,
  ReplayError,
  replayTryOffline,
} from "../../src/workbench/replay.ts";
import { hex, loopConfig, mockOkPreflightFetch, mockOkPreflightSelftest, STUB_PREFLIGHT_ENV } from "./helpers.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(prefix = "replay-offline-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const V2_SCRIPT = "scripts/workbench/review-units-grader-v2.ts";
const V1_SCRIPT = "scripts/workbench/review-units-grader.ts";
const V2_SHA = sha(readFileSync(join(REPO_ROOT, V2_SCRIPT)));
const V1_SHA = sha(readFileSync(join(REPO_ROOT, V1_SCRIPT)));

const BASE_SHA = hex(1, 40);
const REJECT_SHA = hex(2, 40);
const KEEP_SHA = hex(3, 40);
const INCOMPLETE_SHA = hex(4, 40);
const PROMOTED_SHA = hex(5, 40);
const EVALS_SHA = hex(0xee, 40);
const PLAN = "does the edit improve blocker recall|keep as new best|keep if ci_low > 0";

function makeSyntheticSuite(dir: string, opts: { sealed?: boolean; id?: string } = {}) {
  const id = opts.id ?? (opts.sealed ? "synthetic-sealed-suite" : "synthetic-open-suite");
  const units = Array.from({ length: 12 }, (_, i) => {
    const pr = i + 1;
    const head = hex(0x100 + i, 40);
    const base = hex(0x200 + i, 40);
    const uid = "acme/widget#" + pr + "@" + head.slice(0, 12);
    return {
      id: uid,
      repo: "acme/widget",
      pr,
      head,
      base,
      cluster: "acme/widget#" + pr,
      group: null,
      blockers: [
        {
          id: "B1",
          case: "case-" + pr,
          paths: ["src/core.ts"],
          file: "src/core.ts",
          line: 42,
          location: "added",
          counts: "blocking",
        },
      ],
    };
  });
  const suite = {
    schema_version: 1,
    id,
    title: "Synthetic replay suite",
    kind: "catalog",
    development_only: true,
    purpose: "Keyless synthetic fixture for offline replay tests",
    sealed: opts.sealed === true,
    catalogs: ["synthetic/catalog"],
    sources: [],
    prereg_freezes: [],
    judging_rule: "deterministic blocker match",
    shelf_life: { rule: "none", released: null },
    groups: {},
    units,
    ineligible: [],
    excluded: [],
    frozen_bars: [],
  };
  const suiteFile = join(dir, id + ".json");
  writeFileSync(suiteFile, JSON.stringify(suite, null, 2) + "\n");
  return { suiteFile, units, taskIds: units.map((u) => u.id) };
}

interface FakeBehavior {
  /** Which SHA gets high hit rate vs low hit rate vs baseline. */
  failAt?: "smoke" | "grid";
  costMicrosPerCell?: number;
}

/**
 * Fake exec for reviewUnitsRunner: reads --out, --units, --arms, --models, --passes, --lease, --ledger,
 * meters each cell into the LocalLedger so spend.settle() records real paid_micros, and writes valid
 * review-units cells.ndjson, units.json, and host/transcript.ndjson files.
 */
function makeReviewUnitsExec(behavior: FakeBehavior = {}): Exec {
  return async (argv) => {
    const flagValues = (name: string): string[] => {
      const idx = argv.indexOf(name);
      if (idx < 0) return [];
      const vals: string[] = [];
      for (let i = idx + 1; i < argv.length && !argv[i]!.startsWith("--"); i++) vals.push(argv[i]!);
      return vals;
    };
    const one = (name: string) => flagValues(name)[0]!;
    const out = one("--out");
    const leaseId = one("--lease");
    const ledgerFile = one("--ledger");
    const units = flagValues("--units");
    const rawArms = flagValues("--arms");
    const models = flagValues("--models");
    const passes = Number(one("--passes") ?? "1");
    const isSmoke = units.length === 1;

    if (isSmoke && behavior.failAt === "smoke") return 2;
    if (!isSmoke && behavior.failAt === "grid") return 2;

    mkdirSync(out, { recursive: true });
    const unitTaskList = units.map((uid) => {
      const m = /^acme\/widget#(\d+)@([0-9a-f]{12})$/.exec(uid);
      return { id: uid, task: m ? "widget-" + m[1] + "-" + m[2]!.slice(0, 8) : uid.replace(/[^a-z0-9]/gi, "_") };
    });
    writeFileSync(join(out, "units.json"), JSON.stringify({ units: unitTaskList }, null, 2) + "\n");
    const taskByUnit = new Map(unitTaskList.map((u) => [u.id, u.task]));

    const local = LocalLedger.open(ledgerFile);
    const entries: string[] = [];
    const costPerCell = behavior.costMicrosPerCell ?? 100_000;
    try {
      for (const model of models) {
        for (const rawArm of rawArms) {
          const [armName, ref] = rawArm.includes("=") ? rawArm.split("=", 2) : [rawArm, ""];
          const shaPart = ref.includes("@") ? ref.split("@")[1]! : "";
          for (const [ui, unit] of units.entries()) {
            for (let pass = 1; pass <= passes; pass++) {
              const cellId = [model, armName, unit, pass, isSmoke ? "smoke" : "grid"].join("|");
              const res = await local.reserve({
                idempotency_key: "k:" + sha(leaseId + "|" + cellId),
                lease_id: leaseId,
                cell: { run_id: leaseId, meter_id: cellId, model, arm: armName, task: unit, trial: pass, attempt: 1 },
                max_micros: 500_000,
              });
              if (res.ok) {
                await local.settle(res.reservation.reservation_id, {
                  kind: "spent",
                  spent_micros: costPerCell,
                  usage: { input: 100, output: 20, reasoning: 0, cache_read: 0, cache_write: 0 },
                });
              }
              let hit: boolean;
              if (armName === "none") {
                hit = ui % 4 === 0;
              } else if (shaPart === KEEP_SHA || shaPart === PROMOTED_SHA) {
                hit = true;
              } else if (shaPart === REJECT_SHA) {
                hit = false;
              } else {
                // BASE_SHA: hits half of units deterministically
                hit = ui % 2 === 0;
              }
              const findings = hit
                ? [{ file: "src/core.ts", line: 42, severity: "CRITICAL", claim: "null deref", evidence: "line 42" }]
                : [];
              const taskDirName = taskByUnit.get(unit)!;
              const sDir = sessionDir(out, model, armName, taskDirName, pass);
              mkdirSync(join(sDir, "host"), { recursive: true });
              writeFileSync(
                join(sDir, "host", "transcript.ndjson"),
                armName === "none" ? "plain run\n" : "opened skill; PROCEDURE ran\n",
              );
              entries.push(
                JSON.stringify({
                  cell: { model, arm: armName, unit, pass },
                  record: { opened: armName !== "none", check: null, termination: { kind: "completed" } },
                  parse: { kind: "findings", findings },
                }),
              );
            }
          }
        }
      }
    } finally {
      local.close();
    }
    writeFileSync(join(out, "cells.ndjson"), entries.join("\n") + "\n");
    return 0;
  };
}

function setupReviewLoop(opts: {
  loopId?: string;
  sealed?: boolean;
  baselineSeeding?: "per-arm";
  grader?: LoopConfig["grader"];
  behavior?: FakeBehavior;
  loopsRoot?: string;
} = {}) {
  const dir = scratch();
  const loopsRoot = opts.loopsRoot ?? join(dir, "loops");
  const { suiteFile, taskIds } = makeSyntheticSuite(dir, { sealed: opts.sealed });
  const loopId = opts.loopId ?? "review-replay-r1";
  const grader: LoopConfig["grader"] = opts.grader ?? {
    kind: "command",
    id: "review-units-grader-v2",
    argv: ["bun", V2_SCRIPT, "--suite", suiteFile, "--line-window", "25"],
    sha256: V2_SHA,
  };
  const cfg = loopConfig({
    loop_id: loopId,
    skill: { name: "review", repo: "garrytan/gstack", path: "review/SKILL.md", base_sha: BASE_SHA },
    runner: {
      kind: "review-units",
      suite: suiteFile,
      units: taskIds,
      sources: ["acme/widget=/src/widget"],
      base_branches: ["acme/widget=main"],
      timeout_s: 1800,
      evals_sha: EVALS_SHA,
      ...(opts.sealed ? { sealed_root: dir } : {}),
    },
    ...(opts.baselineSeeding ? { baseline_seeding: opts.baselineSeeding } : {}),
    dev_slice: { tasks: taskIds, task_digests: taskIds.map((_, i) => hex(300 + i)) },
    grader,
    ledger: { item: "item-" + loopId },
  });
  const record = join(dir, "record");
  const ledger = join(dir, "ledger.sqlite");
  recordApproval(record, {
    action: "init",
    item: cfg.ledger.item,
    cap_micros: 2000 * 1_000_000,
    quotes: [cfg.approval],
    admission: "warn",
  });
  const cfgPath = join(dir, "loop.json");
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
  const out: string[] = [];
  const err: string[] = [];
  let local: LocalLedger | null = null;
  const behavior: FakeBehavior = opts.behavior ?? {};
  const deps: LoopDeps = {
    root: REPO_ROOT,
    record,
    ledger,
    local: () => (local ??= LocalLedger.open(ledger)),
    runner: (c) =>
      reviewUnitsRunner(c as never, {
        root: REPO_ROOT,
        exec: makeReviewUnitsExec(behavior),
        checkout: () => ({ head: EVALS_SHA, dirty: false }),
      }),
    env: STUB_PREFLIGHT_ENV,
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    preflightFetch: mockOkPreflightFetch,
    preflightSelftest: mockOkPreflightSelftest,
  };
  expect(openLoop(cfgPath, loopsRoot, deps)).toBe(0);
  const loopDir = join(loopsRoot, cfg.skill.name, cfg.loop_id);
  const close = () => {
    local?.close();
    local = null;
  };
  return { dir, loopsRoot, loopDir, suiteFile, taskIds, cfg, deps, out, err, behavior, close };
}

describe("archiveRestore and ArchiveSource (F2, F10, F13)", () => {
  test("verifies manifest digest before JSON parse, supports custom ArchiveSource, maps absolute paths under destDir/restored, refuses non-empty dest, symlinks, traversal, and in-repo sealed --out", () => {
    const dir = scratch();
    const srcFile = join(dir, "abs-input", "cells.ndjson");
    mkdirSync(dirname(srcFile), { recursive: true });
    writeFileSync(srcFile, '{"ok":true}\n');
    const archiveDir = join(dir, "archive");
    const { digest, manifest } = archiveRun(archiveDir, "run-1", [srcFile]);

    // 1. Custom ArchiveSource restore maps absolute path strictly under destDir/restored
    const store = new Map<string, Uint8Array>();
    const diskSrc = localArchiveSource(archiveDir);
    store.set(digest, diskSrc.get(digest)!);
    for (const f of manifest.files) store.set(f.sha256, diskSrc.get(f.sha256)!);
    const customSource: ArchiveSource = { get: (d) => store.get(d) ?? null };

    const restoreDest = join(dir, "restore-ok");
    const restored = archiveRestore(customSource, digest, restoreDest);
    expect(restored.root).toBe(join(restoreDest, "restored"));
    const restoredFile = restored.byOriginalPath.get(srcFile)!;
    expect(restoredFile.startsWith(join(restoreDest, "restored") + "/")).toBe(true);
    expect(restoredFile).not.toBe(srcFile);
    expect(readFileSync(restoredFile, "utf8")).toBe('{"ok":true}\n');

    // 1b. Dot-prefixed segments strip only leading dots and preserve segment names/extensions
    const dotManifest: Manifest = {
      schema: 1,
      run: "dot-run",
      files: [{ path: "/abs/.hidden/.config.json", sha256: manifest.files[0]!.sha256, bytes: manifest.files[0]!.bytes }],
    };
    const dotBytes = Buffer.from(canonical(dotManifest));
    const dotDigest = sha(dotBytes);
    const dotSource: ArchiveSource = {
      get: (d) => (d === dotDigest ? dotBytes : store.get(d) ?? null),
    };
    const dotRestored = archiveRestore(dotSource, dotDigest, join(dir, "restore-dot"));
    expect(dotRestored.entries[0]!.relativePath).toBe("abs/_hidden/_config.json");

    // 2. Non-empty destDir refused with E_RESTORE_NOT_EMPTY
    let caught: unknown;
    try {
      archiveRestore(customSource, digest, restoreDest);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ArchiveRestoreError);
    expect((caught as ArchiveRestoreError).code).toBe("E_RESTORE_NOT_EMPTY");

    // 3. Manifest digest verified BEFORE JSON parsing (invalid non-JSON bytes fail digest check, not JSON parse)
    const badManifestSource: ArchiveSource = {
      get: (d) => (d === digest ? Buffer.from("<<<NOT JSON AT ALL>>>") : store.get(d) ?? null),
    };
    try {
      archiveRestore(badManifestSource, digest, join(dir, "restore-bad-manifest"));
      expect.unreachable("bad manifest digest must fail");
    } catch (e) {
      expect(e).toBeInstanceOf(ArchiveRestoreError);
      expect((e as ArchiveRestoreError).code).toBe("E_ARCHIVE_TAMPER");
      expect((e as Error).message).toContain("does not match its sha256 digest");
    }

    // 4. Parent traversal segment in manifest path refused with E_ARCHIVE_TAMPER
    const evilManifest: Manifest = {
      schema: 1,
      run: "evil",
      files: [{ path: "/safe/../../escape.txt", sha256: manifest.files[0]!.sha256, bytes: manifest.files[0]!.bytes }],
    };
    const evilBytes = Buffer.from(canonical(evilManifest));
    const evilDigest = sha(evilBytes);
    const evilSource: ArchiveSource = {
      get: (d) => (d === evilDigest ? evilBytes : store.get(d) ?? null),
    };
    try {
      archiveRestore(evilSource, evilDigest, join(dir, "restore-traversal"));
      expect.unreachable("traversal path must fail");
    } catch (e) {
      expect(e).toBeInstanceOf(ArchiveRestoreError);
      expect((e as ArchiveRestoreError).code).toBe("E_ARCHIVE_TAMPER");
      expect((e as Error).message).toContain("parent traversal");
    }

    // 5. Symlinked destDir refused with E_ARCHIVE_TAMPER
    const realTarget = join(dir, "real-empty");
    mkdirSync(realTarget);
    const symDest = join(dir, "sym-dest");
    symlinkSync(realTarget, symDest);
    try {
      archiveRestore(customSource, digest, symDest);
      expect.unreachable("symlinked destDir must fail");
    } catch (e) {
      expect(e).toBeInstanceOf(ArchiveRestoreError);
      expect((e as ArchiveRestoreError).code).toBe("E_ARCHIVE_TAMPER");
      expect((e as Error).message).toContain("symlink");
    }

    // 6. Sealed --out inside repo refused without creating directory
    const inRepoOut = join(REPO_ROOT, ".tmp-sealed-restore-never-created-" + process.pid);
    expect(sealedRestoreOutProblem(inRepoOut, { sealed: true, suiteId: "s-sealed" })).toContain("inside the repo");
    try {
      archiveRestore(customSource, digest, inRepoOut, { sealed: true, suiteId: "s-sealed" });
      expect.unreachable("in-repo sealed restore must fail");
    } catch (e) {
      expect(e).toBeInstanceOf(ArchiveRestoreError);
      expect((e as ArchiveRestoreError).code).toBe("E_USAGE");
    }
    expect(existsSync(inRepoOut)).toBe(false);
  });
});

describe("pure reviewJournalToSessions helper (B1)", () => {
  test("converts entries without filesystem I/O and attaches provided restored paths", () => {
    const entries = [
      {
        cell: { model: "claude-opus-5-5", arm: "candidate", unit: "acme/widget#1@000000000100", pass: 1 },
        record: { opened: true, check: null, termination: { kind: "completed" as const } },
        parse: { kind: "findings" as const, findings: [] },
      },
    ];
    const sessions = reviewJournalToSessions(entries as never, {
      cellsFile: "/restored/cells.ndjson",
      unitsFile: "/restored/units.json",
      taskDirs: new Map([["acme/widget#1@000000000100", "widget-1-00000000"]]),
      transcriptFor: (_e, task) => (task ? "/restored/" + task + "/transcript.ndjson" : null),
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      model: "claude-opus-5-5",
      arm: "candidate",
      task: "acme/widget#1@000000000100",
      trial: 1,
      failure: null,
      opened: true,
      transcript: "/restored/widget-1-00000000/transcript.ndjson",
      files: ["/restored/cells.ndjson", "/restored/units.json", "/restored/widget-1-00000000/transcript.ndjson"],
    });
  });
});

describe("compare index & compare regrade end-to-end through real runTry", () => {
  test("empty root and open-only loop return 0 try rows and exit 0 under empty env (no ledger/record)", async () => {
    const emptyRoot = scratch("empty-loops-");
    const out1: string[] = [];
    const err1: string[] = [];
    expect(await compareCli(["index", emptyRoot], { out: (s) => out1.push(s), err: (s) => err1.push(s) }, {})).toBe(0);
    expect(err1).toEqual([]);
    const parsedEmpty = JSON.parse(out1.join("\n"));
    expect(parsedEmpty.loops).toEqual([]);
    expect(parsedEmpty.tries).toEqual([]);
    expect(parsedEmpty.totals).toMatchObject({ loops: 0, tries: 0, paid_micros: 0, by_skill_sha: {} });

    // Open-only loop
    const openOnly = setupReviewLoop({ loopId: "open-only-r1" });
    try {
      const out2: string[] = [];
      const err2: string[] = [];
      expect(await compareCli(["index", openOnly.loopsRoot], { out: (s) => out2.push(s), err: (s) => err2.push(s) }, {})).toBe(0);
      expect(err2).toEqual([]);
      const parsedOpen = JSON.parse(out2.join("\n"));
      expect(parsedOpen.loops).toHaveLength(1);
      expect(parsedOpen.loops[0]).toMatchObject({ loop_id: "open-only-r1", tries: 0, paid_micros: 0 });
      expect(parsedOpen.tries).toEqual([]);
      expect(parsedOpen.totals).toMatchObject({ loops: 1, tries: 0, paid_micros: 0, by_skill_sha: {} });
    } finally {
      openOnly.close();
    }

    // Missing <loops-root> usage text names <loops-root> accurately
    const errUsage: string[] = [];
    expect(await compareCli(["index"], { out: () => {}, err: (s) => errUsage.push(s) }, {})).toBe(2);
    expect(errUsage[0]).toContain("<loops-root>");
  });

  test("full lifecycle: try 0 (noise_floor), incomplete try, rejected try (cached arms), kept try (cached arms), deterministic index, anchored/unanchored byte-identical offline regrade after deleting live tries/ and cache/", async () => {
    const ctx = setupReviewLoop({ loopId: "full-lifecycle-r1" });
    try {
      // Try 0: A/A noise_floor (caches best and none with origin try 0)
      expect(await runTry(ctx.loopDir, { skill_sha: BASE_SHA, plan: "noise|floor|keep if delta > noise" }, ctx.deps)).toBe(0);
      // Try 1: rejected candidate (reuses cached best|model and none|model from try 0!)
      expect(await runTry(ctx.loopDir, { skill_sha: REJECT_SHA, plan: PLAN }, ctx.deps)).toBe(0);
      // Try 2: incomplete try (smoke fails -> no archive_manifest)
      ctx.behavior.failAt = "smoke";
      expect(await runTry(ctx.loopDir, { skill_sha: INCOMPLETE_SHA, plan: PLAN }, ctx.deps)).toBe(2);
      ctx.behavior.failAt = undefined;
      // Try 3: kept candidate (reuses cached best|model and none|model from try 0!)
      expect(await runTry(ctx.loopDir, { skill_sha: KEEP_SHA, plan: PLAN }, ctx.deps)).toBe(0);

      // Verify plan rows recorded cached_origins going forward (A1)
      const paths = loopPaths(ctx.loopDir);
      const rows = readLog(paths.log, paths.archive);
      const try1Plan = rows.find((r) => r.kind === "plan" && r.try === 1)!;
      expect(try1Plan.cached).toEqual(["best|claude-opus-5-5", "none|claude-opus-5-5"]);
      expect(try1Plan.cached_origins).toEqual({ "best|claude-opus-5-5": 0, "none|claude-opus-5-5": 0 });

      // Verify compare index is deterministic, read-only, counts paid_micros + per-skill_sha totals, separates statuses strictly
      const outA: string[] = [];
      const outB: string[] = [];
      const indexFile = join(ctx.dir, "index.json");
      expect(await compareCli(["index", ctx.loopsRoot], { out: (s) => outA.push(s), err: () => {} }, {})).toBe(0);
      expect(await compareCli(["index", ctx.loopsRoot], { out: (s) => outB.push(s), err: () => {} }, {})).toBe(0);
      expect(outA.join("\n")).toBe(outB.join("\n"));
      expect(await compareCli(["index", ctx.loopsRoot, "--out", indexFile], { out: () => {}, err: () => {} }, {})).toBe(0);
      expect(readFileSync(indexFile, "utf8")).toBe(outA.join("\n") + "\n");

      const idx = JSON.parse(outA.join("\n"));
      expect(idx.loops).toHaveLength(1);
      expect(idx.tries).toHaveLength(4);
      expect(idx.tries.map((t: { try: number; row_kind: string; status: string }) => [t.try, t.row_kind, t.status])).toEqual([
        [0, "result", "noise_floor"],
        [1, "result", "revert"],
        [2, "incomplete", "incomplete"],
        [3, "result", "keep"],
      ]);
      expect(idx.tries[2].archive_manifest).toBeNull();
      expect(idx.tries[0].paid_micros).toBeGreaterThan(0);
      expect(idx.tries[1].paid_micros).toBeGreaterThan(0);
      expect(idx.tries[3].paid_micros).toBeGreaterThan(0);
      const sumTries = idx.tries.reduce((a: number, t: { paid_micros: number }) => a + t.paid_micros, 0);
      expect(idx.loops[0].paid_micros).toBe(sumTries);
      expect(idx.totals.paid_micros).toBe(sumTries);
      expect(idx.totals.by_skill_sha[BASE_SHA].by_status.noise_floor).toBe(1);
      expect(idx.totals.by_skill_sha[REJECT_SHA].by_status.revert).toBe(1);
      expect(idx.totals.by_skill_sha[INCOMPLETE_SHA].by_status.incomplete).toBe(1);
      expect(idx.totals.by_skill_sha[KEEP_SHA].by_status.keep).toBe(1);

      const logHead = idx.loops[0].log_head_sha256 as string;

      // Delete live tries/ and cache/ completely so offline regrade PROVES zero reads against live original files or mutable arm caches!
      rmSync(paths.tries, { recursive: true, force: true });
      rmSync(paths.cache, { recursive: true, force: true });
      expect(existsSync(paths.tries)).toBe(false);
      expect(existsSync(paths.cache)).toBe(false);

      // Regrade try 0 (noise_floor) with --anchor via compareCli under empty env (plus PATH only)
      const regradeTry0Out = join(ctx.dir, "regrade-try0");
      const r0Out: string[] = [];
      const r0Err: string[] = [];
      expect(
        await compareCli(
          ["regrade", ctx.loopDir, "--try", "0", "--out", regradeTry0Out, "--anchor", logHead],
          { out: (s) => r0Out.push(s), err: (s) => r0Err.push(s) },
          { PATH: process.env.PATH },
        ),
      ).toBe(0);
      expect(r0Err).toEqual([]);
      expect(r0Out.join("\n")).toContain("anchor: " + logHead + " (anchored)");
      expect(r0Out.join("\n")).toContain("sessions_source: archived");
      // Confirm unconsumed summary.csv and cell-map.json are NOT emitted
      expect(existsSync(join(regradeTry0Out, "summary.csv"))).toBe(false);
      expect(existsSync(join(regradeTry0Out, "cell-map.json"))).toBe(false);
      expect(existsSync(join(regradeTry0Out, "regrade", "summary.csv"))).toBe(false);
      expect(existsSync(join(regradeTry0Out, "regrade", "cell-map.json"))).toBe(false);

      // Regrade try 1 (rejected cached-arm try) WITHOUT --anchor -> visibly stamps anchor: none + unanchored, restores origin try 0
      const regradeTry1Out = join(ctx.dir, "regrade-try1-unanchored");
      const r1Out: string[] = [];
      const r1Err: string[] = [];
      expect(
        await compareCli(
          ["regrade", ctx.loopDir, "--try", "1", "--out", regradeTry1Out],
          { out: (s) => r1Out.push(s), err: (s) => r1Err.push(s) },
          { PATH: process.env.PATH },
        ),
      ).toBe(0);
      expect(r1Err).toEqual([]);
      expect(r1Out.join("\n")).toContain("anchor: none");
      expect(r1Out.join("\n")).toContain("unanchored");

      // Regrade try 3 (kept cached-arm try) anchored -> byte-identical scores.jsonl, origin_manifests includes try 0
      const r3 = await replayTryOffline(ctx.loopDir, {
        tryN: 3,
        outDir: join(ctx.dir, "regrade-try3"),
        anchor: logHead,
        root: REPO_ROOT,
      });
      expect(r3.byte_identical).toBe(true);
      expect(r3.anchor).toBe(logHead);
      expect(r3.anchor_status).toBe("anchored");
      expect(r3.sessions_source).toBe("archived");
      expect(r3.origin_manifests).toEqual({ 0: rows.find((r) => r.kind === "result" && r.try === 0)!.archive_manifest as string });
      expect(r3.scored_rows).toBe(36);
      expect(r3.expected_grid_cells).toBe(36);

      // Verify every rewritten session file in regrade/sessions.jsonl resolves strictly inside out/restored
      const rewrittenLines = readFileSync(join(r3.out_dir, "regrade", "sessions.jsonl"), "utf8").trim().split("\n");
      expect(rewrittenLines).toHaveLength(36);
      for (const l of rewrittenLines) {
        const s = JSON.parse(l) as { files: string[]; transcript: string | null };
        for (const f of s.files) expect(f.startsWith(r3.restored_root + "/")).toBe(true);
        if (s.transcript) expect(s.transcript.startsWith(r3.restored_root + "/")).toBe(true);
      }

      // Incomplete try 2 has no archive_manifest -> refused with E_TRY_INCOMPLETE
      const r2Err: string[] = [];
      expect(
        await compareCli(
          ["regrade", ctx.loopDir, "--try", "2", "--out", join(ctx.dir, "regrade-try2")],
          { out: () => {}, err: (s) => r2Err.push(s) },
          { PATH: process.env.PATH },
        ),
      ).toBe(2);
      expect(r2Err[0]).toMatch(/^E_TRY_INCOMPLETE /);

      // Non-empty --out refused with E_RESTORE_NOT_EMPTY
      const nonEmptyErr: string[] = [];
      expect(
        await compareCli(
          ["regrade", ctx.loopDir, "--try", "0", "--out", regradeTry0Out],
          { out: () => {}, err: (s) => nonEmptyErr.push(s) },
          { PATH: process.env.PATH },
        ),
      ).toBe(2);
      expect(nonEmptyErr[0]).toMatch(/^E_RESTORE_NOT_EMPTY /);

      // Free --suite override flag is NOT allowed on compare regrade
      const suiteFlagErr: string[] = [];
      expect(
        await compareCli(
          ["regrade", ctx.loopDir, "--try", "0", "--out", join(ctx.dir, "regrade-bad-flag"), "--suite", ctx.suiteFile],
          { out: () => {}, err: (s) => suiteFlagErr.push(s) },
          { PATH: process.env.PATH },
        ),
      ).toBe(2);
      expect(suiteFlagErr[0]).toMatch(/^E_USAGE /);
    } finally {
      ctx.close();
    }
  });

  test("legacy archive without grade/sessions.jsonl rebuilds sessions from restored cells.ndjson cleanly and matches archived scores.jsonl byte-for-byte", async () => {
    const ctx = setupReviewLoop({ loopId: "legacy-rebuild-r1" });
    try {
      expect(await runTry(ctx.loopDir, { skill_sha: BASE_SHA, plan: "noise|floor|keep if delta > noise" }, ctx.deps)).toBe(0);
      const paths = loopPaths(ctx.loopDir);
      const rows = readLog(paths.log, paths.archive);
      const resultRow = rows.find((r) => r.kind === "result" && r.try === 0)!;
      const origDigest = resultRow.archive_manifest as string;
      const origManifest = JSON.parse(localArchiveSource(paths.archive).get(origDigest)!.toString("utf8")) as Manifest;

      // Strip grade/sessions.jsonl from the manifest and rewrite the loop log cleanly as a legacy try 0
      const legacyManifest: Manifest = {
        ...origManifest,
        files: origManifest.files.filter((f) => !f.path.endsWith("/grade/sessions.jsonl")),
      };
      const legacyDigest = archivePut(paths.archive, canonical(legacyManifest));

      // Rebuild clean legacy loop log with legacyDigest
      const legacyLoop = join(ctx.dir, "legacy-loop");
      mkdirSync(legacyLoop, { recursive: true });
      writeFileSync(join(legacyLoop, "loop.json"), readFileSync(paths.config));
      // Copy objects into legacyLoop archive
      const legacyArchive = join(legacyLoop, "archive");
      const srcObj = localArchiveSource(paths.archive);
      archivePut(legacyArchive, canonical(legacyManifest), legacyDigest);
      for (const f of legacyManifest.files) archivePut(legacyArchive, srcObj.get(f.sha256)!, f.sha256);

      for (const r of rows) {
        const { seq: _s, kind, at, prev_sha256: _p, row_sha256: _h, ...fields } = r;
        if (kind === "result") fields.archive_manifest = legacyDigest;
        appendLog(join(legacyLoop, "attempts.jsonl"), legacyArchive, kind, fields, new Date(at));
      }

      // Delete original live tries/ to prove legacy rebuild reads zero live files
      rmSync(paths.tries, { recursive: true, force: true });

      const res = await replayTryOffline(legacyLoop, {
        tryN: 0,
        outDir: join(ctx.dir, "legacy-regrade-out"),
        root: REPO_ROOT,
      });
      expect(res.sessions_source).toBe("rebuilt");
      expect(res.byte_identical).toBe(true);
      expect(res.anchor).toBe("none");
      expect(res.anchor_status).toBe("unanchored");
      expect(res.scored_rows).toBe(36);
    } finally {
      ctx.close();
    }
  });

  test("legacy cached-arm try lacking cached_origins in plan row refuses with E_REGRADE_CACHED_ARM (A1)", async () => {
    const ctx = setupReviewLoop({ loopId: "legacy-cached-r1" });
    try {
      expect(await runTry(ctx.loopDir, { skill_sha: BASE_SHA, plan: "noise|floor|keep if delta > noise" }, ctx.deps)).toBe(0);
      expect(await runTry(ctx.loopDir, { skill_sha: REJECT_SHA, plan: PLAN }, ctx.deps)).toBe(0);

      const paths = loopPaths(ctx.loopDir);
      const rows = readLog(paths.log, paths.archive);

      // Reconstruct a valid hash-chained loop where try 1's plan row has cached[] but NO cached_origins (pre-PR2 legacy format)
      const legacyLoop = join(ctx.dir, "legacy-cached-loop");
      mkdirSync(legacyLoop, { recursive: true });
      writeFileSync(join(legacyLoop, "loop.json"), readFileSync(paths.config));
      const legacyArchive = join(legacyLoop, "archive");
      const srcObj = localArchiveSource(paths.archive);
      for (const r of rows) {
        if (r.kind === "result" && typeof r.archive_manifest === "string") {
          const mBuf = srcObj.get(r.archive_manifest)!;
          archivePut(legacyArchive, mBuf, r.archive_manifest);
          const m = JSON.parse(mBuf.toString("utf8")) as Manifest;
          for (const f of m.files) archivePut(legacyArchive, srcObj.get(f.sha256)!, f.sha256);
        }
        const { seq: _s, kind, at, prev_sha256: _p, row_sha256: _h, ...fields } = r;
        if (kind === "plan" && r.try === 1) delete fields.cached_origins;
        appendLog(join(legacyLoop, "attempts.jsonl"), legacyArchive, kind, fields, new Date(at));
      }

      try {
        await replayTryOffline(legacyLoop, { tryN: 1, outDir: join(ctx.dir, "out-legacy-cached"), root: REPO_ROOT });
        expect.unreachable("legacy cached-arm try must refuse with E_REGRADE_CACHED_ARM");
      } catch (e) {
        expect(e).toBeInstanceOf(ReplayError);
        expect((e as ReplayError).code).toBe("E_REGRADE_CACHED_ARM");
      }
    } finally {
      ctx.close();
    }
  });

  test("negative controls: missing object, deleted case + recomputed chain caught by --anchor, tampered attempts.jsonl (E_LOG_CHAIN), flipped prediction mismatch (E_REGRADE_MISMATCH)", async () => {
    const ctx = setupReviewLoop({ loopId: "negatives-r1" });
    try {
      expect(await runTry(ctx.loopDir, { skill_sha: BASE_SHA, plan: "noise|floor|keep if delta > noise" }, ctx.deps)).toBe(0);
      const paths = loopPaths(ctx.loopDir);
      const rows = readLog(paths.log, paths.archive);
      const trueAnchor = rows.at(-1)!.row_sha256;
      const resultRow = rows.find((r) => r.kind === "result" && r.try === 0)!;
      const manifestDigest = resultRow.archive_manifest as string;
      const manifest = JSON.parse(localArchiveSource(paths.archive).get(manifestDigest)!.toString("utf8")) as Manifest;

      // 1. Missing archive object -> E_ARCHIVE_TAMPER
      const missingObjDigest = manifest.files[0]!.sha256;
      const dropSource: ArchiveSource = {
        get: (d) => (d === missingObjDigest ? null : localArchiveSource(paths.archive).get(d)),
      };
      try {
        await replayTryOffline(ctx.loopDir, {
          tryN: 0,
          outDir: join(ctx.dir, "out-missing-obj"),
          archiveSource: dropSource,
          root: REPO_ROOT,
        });
        expect.unreachable("missing object must fail");
      } catch (e) {
        expect(e).toBeInstanceOf(ArchiveRestoreError);
        expect((e as ArchiveRestoreError).code).toBe("E_ARCHIVE_TAMPER");
      }

      // 2. Deleted case + recomputed local manifest and hash chain -> self-consistent locally, CAUGHT by --anchor (E_ANCHOR_MISMATCH)
      const rewrittenLoop = join(ctx.dir, "rewritten-loop");
      mkdirSync(rewrittenLoop, { recursive: true });
      writeFileSync(join(rewrittenLoop, "loop.json"), readFileSync(paths.config));
      const rewrittenArchive = join(rewrittenLoop, "archive");
      const origSrc = localArchiveSource(paths.archive);
      const droppedFiles = manifest.files.filter((f) => !f.path.endsWith("transcript.ndjson"));
      const forgedManifest: Manifest = { schema: 1, run: manifest.run, files: droppedFiles };
      const forgedDigest = archivePut(rewrittenArchive, canonical(forgedManifest));
      for (const f of droppedFiles) archivePut(rewrittenArchive, origSrc.get(f.sha256)!, f.sha256);
      for (const r of rows) {
        const { seq: _s, kind, at, prev_sha256: _p, row_sha256: _h, ...fields } = r;
        if (kind === "result") fields.archive_manifest = forgedDigest;
        appendLog(join(rewrittenLoop, "attempts.jsonl"), rewrittenArchive, kind, fields, new Date(at));
      }
      // Verify forged local chain is internally valid yet differs from external trueAnchor
      const forgedHead = readLog(join(rewrittenLoop, "attempts.jsonl"), rewrittenArchive).at(-1)!.row_sha256;
      expect(forgedHead).not.toBe(trueAnchor);
      try {
        await replayTryOffline(rewrittenLoop, {
          tryN: 0,
          outDir: join(ctx.dir, "out-anchor-mismatch"),
          anchor: trueAnchor,
          root: REPO_ROOT,
        });
        expect.unreachable("recomputed chain must be caught by --anchor");
      } catch (e) {
        expect(e).toBeInstanceOf(ReplayError);
        expect((e as ReplayError).code).toBe("E_ANCHOR_MISMATCH");
      }

      // 3. Flipped prediction in regraded output (archived scores.jsonl differs from regraded output) -> E_REGRADE_MISMATCH
      const scoresEntry = manifest.files.find((f) => f.path.endsWith("/grade/scores.jsonl"))!;
      const origScoresText = origSrc.get(scoresEntry.sha256)!.toString("utf8");
      const scoreLines = origScoresText.trim().split("\n");
      const firstRow = JSON.parse(scoreLines[0]!) as { value: number };
      const flippedScores = Buffer.from(
        [JSON.stringify({ ...firstRow, value: firstRow.value === 1 ? 0 : 1 }), ...scoreLines.slice(1)].join("\n") + "\n",
      );
      const flippedScoresSha = sha(flippedScores);
      const flippedManifest: Manifest = {
        ...manifest,
        files: manifest.files.map((f) =>
          f.path === scoresEntry.path ? { path: f.path, sha256: flippedScoresSha, bytes: flippedScores.length } : f,
        ),
      };
      const flippedManifestBuf = Buffer.from(canonical(flippedManifest));
      const flippedManifestDigest = sha(flippedManifestBuf);
      const flippedLoop = join(ctx.dir, "flipped-loop");
      mkdirSync(flippedLoop, { recursive: true });
      writeFileSync(join(flippedLoop, "loop.json"), readFileSync(paths.config));
      const flippedArchive = join(flippedLoop, "archive");
      archivePut(flippedArchive, flippedManifestBuf, flippedManifestDigest);
      archivePut(flippedArchive, flippedScores, flippedScoresSha);
      for (const f of manifest.files) {
        if (f.path !== scoresEntry.path) archivePut(flippedArchive, origSrc.get(f.sha256)!, f.sha256);
      }
      for (const r of rows) {
        const { seq: _s, kind, at, prev_sha256: _p, row_sha256: _h, ...fields } = r;
        if (kind === "result") fields.archive_manifest = flippedManifestDigest;
        appendLog(join(flippedLoop, "attempts.jsonl"), flippedArchive, kind, fields, new Date(at));
      }
      try {
        await replayTryOffline(flippedLoop, {
          tryN: 0,
          outDir: join(ctx.dir, "out-flipped-pred"),
          root: REPO_ROOT,
        });
        expect.unreachable("flipped prediction mismatch must fail with E_REGRADE_MISMATCH");
      } catch (e) {
        expect(e).toBeInstanceOf(ReplayError);
        expect((e as ReplayError).code).toBe("E_REGRADE_MISMATCH");
        expect((e as Error).message).toContain("differs from archived grade/scores.jsonl");
      }

      // 4. Tampered attempts.jsonl -> E_LOG_CHAIN on both compare index and compare regrade
      const tamperedLoop = join(ctx.dir, "tampered-loop");
      mkdirSync(tamperedLoop, { recursive: true });
      writeFileSync(join(tamperedLoop, "loop.json"), readFileSync(paths.config));
      const tamperedArchive = join(tamperedLoop, "archive");
      for (const r of rows) {
        const { seq: _s, kind, at, prev_sha256: _p, row_sha256: _h, ...fields } = r;
        appendLog(join(tamperedLoop, "attempts.jsonl"), tamperedArchive, kind, fields, new Date(at));
      }
      const rawLog = readFileSync(join(tamperedLoop, "attempts.jsonl"), "utf8");
      writeFileSync(join(tamperedLoop, "attempts.jsonl"), rawLog.replace("noise_floor", "keep"));

      const idxErr: string[] = [];
      expect(await compareCli(["index", tamperedLoop], { out: () => {}, err: (s) => idxErr.push(s) }, {})).toBe(2);
      expect(idxErr[0]).toMatch(/^E_LOG_CHAIN /);

      const regErr: string[] = [];
      expect(
        await compareCli(
          ["regrade", tamperedLoop, "--try", "0", "--out", join(ctx.dir, "out-tampered")],
          { out: () => {}, err: (s) => regErr.push(s) },
          { PATH: process.env.PATH },
        ),
      ).toBe(2);
      expect(regErr[0]).toMatch(/^E_LOG_CHAIN /);
    } finally {
      ctx.close();
    }
  });

  test("grader pin refusals (v1 grader, mismatched sha256 pin, mismatched grader_key) and env -i credential stripping", async () => {
    // 1. v1 grader refusal
    const v1Ctx = setupReviewLoop({
      loopId: "v1-refusal-r1",
      grader: {
        kind: "command",
        id: "review-units-grader",
        argv: ["bun", V1_SCRIPT, "--suite", "unused.json", "--line-window", "25"],
        sha256: V1_SHA,
      },
    });
    // Rewrite grader argv to point to v1Ctx.suiteFile while keeping v1 script pin
    try {
      const v1LoopDir = scratch("v1-direct-");
      const v1Cfg = loopConfig({
        loop_id: "v1-direct-r1",
        skill: { name: "review", repo: "garrytan/gstack", path: "review/SKILL.md", base_sha: BASE_SHA },
        runner: {
          kind: "review-units",
          suite: v1Ctx.suiteFile,
          units: v1Ctx.taskIds,
          sources: ["acme/widget=/src/widget"],
          base_branches: ["acme/widget=main"],
          timeout_s: 1800,
          evals_sha: EVALS_SHA,
        },
        dev_slice: { tasks: v1Ctx.taskIds, task_digests: v1Ctx.taskIds.map((_, i) => hex(400 + i)) },
        grader: {
          kind: "command",
          id: "review-units-grader",
          argv: ["bun", V1_SCRIPT, "--suite", v1Ctx.suiteFile, "--line-window", "25"],
          sha256: V1_SHA,
        },
        ledger: { item: "item-v1-direct-r1" },
      });
      const rec = join(v1LoopDir, "record");
      const led = join(v1LoopDir, "ledger.sqlite");
      recordApproval(rec, { action: "init", item: v1Cfg.ledger.item, cap_micros: 2000 * 1_000_000, quotes: [v1Cfg.approval], admission: "warn" });
      const cfgPath = join(v1LoopDir, "loop.json");
      writeFileSync(cfgPath, JSON.stringify(v1Cfg, null, 2) + "\n");
      let local: LocalLedger | null = null;
      const deps: LoopDeps = {
        root: REPO_ROOT,
        record: rec,
        ledger: led,
        local: () => (local ??= LocalLedger.open(led)),
        runner: (c) => reviewUnitsRunner(c as never, { root: REPO_ROOT, exec: makeReviewUnitsExec(), checkout: () => ({ head: EVALS_SHA, dirty: false }) }),
        env: STUB_PREFLIGHT_ENV,
        out: () => {},
        err: () => {},
        preflightFetch: mockOkPreflightFetch,
        preflightSelftest: mockOkPreflightSelftest,
      };
      const roots = join(v1LoopDir, "loops");
      expect(openLoop(cfgPath, roots, deps)).toBe(0);
      const lDir = join(roots, "review", v1Cfg.loop_id);
      expect(await runTry(lDir, { skill_sha: BASE_SHA, plan: "noise|floor|keep if delta > noise" }, deps)).toBe(0);
      (local as LocalLedger | null)?.close();

      try {
        await replayTryOffline(lDir, { tryN: 0, outDir: join(v1LoopDir, "out-v1"), root: REPO_ROOT });
        expect.unreachable("v1 grader must be refused with E_TRY_PIN");
      } catch (e) {
        expect(e).toBeInstanceOf(ReplayError);
        expect((e as ReplayError).code).toBe("E_TRY_PIN");
        expect((e as Error).message).toContain("v1");
      }
    } finally {
      v1Ctx.close();
    }

    // 2. Mismatched grader sha256 pin & mismatched result grader_key
    const ctx = setupReviewLoop({ loopId: "pin-mismatch-r1" });
    try {
      expect(await runTry(ctx.loopDir, { skill_sha: BASE_SHA, plan: "noise|floor|keep if delta > noise" }, ctx.deps)).toBe(0);

      // Copy v2 grader to a temp root and mutate its bytes so graderPinProblem fails
      const fakeRoot = scratch("fake-root-");
      mkdirSync(join(fakeRoot, "scripts", "workbench"), { recursive: true });
      writeFileSync(join(fakeRoot, V2_SCRIPT), "// tampered grader\n");
      try {
        await replayTryOffline(ctx.loopDir, { tryN: 0, outDir: join(ctx.dir, "out-bad-pin"), root: fakeRoot });
        expect.unreachable("mismatched grader script hash must fail with E_TRY_PIN");
      } catch (e) {
        expect(e).toBeInstanceOf(ReplayError);
        expect((e as ReplayError).code).toBe("E_TRY_PIN");
      }

      // Mismatched grader_key on result row (re-chained cleanly)
      const paths = loopPaths(ctx.loopDir);
      const rows = readLog(paths.log, paths.archive);
      const badKeyLoop = join(ctx.dir, "bad-key-loop");
      mkdirSync(badKeyLoop, { recursive: true });
      writeFileSync(join(badKeyLoop, "loop.json"), readFileSync(paths.config));
      const badKeyArchive = join(badKeyLoop, "archive");
      const srcObj = localArchiveSource(paths.archive);
      for (const r of rows) {
        if (r.kind === "result" && typeof r.archive_manifest === "string") {
          const mBuf = srcObj.get(r.archive_manifest)!;
          archivePut(badKeyArchive, mBuf, r.archive_manifest);
          const m = JSON.parse(mBuf.toString("utf8")) as Manifest;
          for (const f of m.files) archivePut(badKeyArchive, srcObj.get(f.sha256)!, f.sha256);
        }
        const { seq: _s, kind, at, prev_sha256: _p, row_sha256: _h, ...fields } = r;
        if (kind === "result") fields.grader_key = graderKey(ctx.cfg.grader, hex(0x99, 40));
        appendLog(join(badKeyLoop, "attempts.jsonl"), badKeyArchive, kind, fields, new Date(at));
      }
      try {
        await replayTryOffline(badKeyLoop, { tryN: 0, outDir: join(ctx.dir, "out-bad-key"), root: REPO_ROOT });
        expect.unreachable("mismatched grader_key must fail with E_TRY_PIN");
      } catch (e) {
        expect(e).toBeInstanceOf(ReplayError);
        expect((e as ReplayError).code).toBe("E_TRY_PIN");
        expect((e as Error).message).toContain("grader_key");
      }

      // 3. Verify credentials in caller env are stripped (env -i) when running the frozen grader
      let seenEnv: Record<string, string | undefined> | null = null;
      const outCredCheck = join(ctx.dir, "out-env-check");
      const strippedNames = ["ANTHROPIC", "OPENAI", "EVAL_ARCHIVE_S3_SECRET_ACCESS"].map((p, idx) =>
        idx === 2 ? p + "_KEY" : p + "_API_KEY",
      );
      const callerEnv: Record<string, string | undefined> = { PATH: process.env.PATH };
      for (const name of strippedNames) callerEnv[name] = "absent-in-child";
      const resEnv = await replayTryOffline(ctx.loopDir, {
        tryN: 0,
        outDir: outCredCheck,
        root: REPO_ROOT,
        env: callerEnv,
        exec: async (argv, o) => {
          seenEnv = o.env;
          // Delegate to real env -i grader so byte-identical check also runs
          const proc = Bun.spawnSync(["env", "-i", "PATH=" + (o.env.PATH ?? ""), ...argv], { cwd: o.cwd });
          return proc.exitCode;
        },
      });
      expect(resEnv.byte_identical).toBe(true);
      expect(Object.keys(seenEnv!)).toEqual(["PATH"]);
      for (const name of strippedNames) expect(seenEnv![name]).toBeUndefined();
    } finally {
      ctx.close();
    }
  });

  test("grid validation rejects missing, duplicate, extra, and nonfinite scored rows (E_REGRADE_MISMATCH)", async () => {
    const ctx = setupReviewLoop({ loopId: "grid-bad-rows-r1" });
    try {
      expect(await runTry(ctx.loopDir, { skill_sha: BASE_SHA, plan: "noise|floor|keep if delta > noise" }, ctx.deps)).toBe(0);
      const paths = loopPaths(ctx.loopDir);
      const rows = readLog(paths.log, paths.archive);
      const resRow = rows.find((r) => r.kind === "result" && r.try === 0)!;
      const manifest = JSON.parse(localArchiveSource(paths.archive).get(resRow.archive_manifest as string)!.toString("utf8")) as Manifest;
      const scoresEntry = manifest.files.find((f) => f.path.endsWith("/grade/scores.jsonl"))!;
      const validLines = localArchiveSource(paths.archive).get(scoresEntry.sha256)!.toString("utf8").trim().split("\n");

      const cases: Array<{ name: string; content: string; expectMsg: RegExp }> = [
        {
          name: "missing",
          content: validLines.slice(0, -1).join("\n") + "\n",
          expectMsg: /missing/,
        },
        {
          name: "duplicate",
          content: [...validLines, validLines[0]!].join("\n") + "\n",
          expectMsg: /duplicates/,
        },
        {
          name: "extra",
          content: [
            ...validLines,
            JSON.stringify({ model: "claude-opus-5-5", arm: "candidate", task: "acme/widget#999@ffffffffffff", trial: 1, value: 1 }),
          ].join("\n") + "\n",
          expectMsg: /extra/,
        },
        {
          name: "nonfinite-overflow",
          content: [validLines[0]!.replace(/"value":[^}]+/, '"value":1e309'), ...validLines.slice(1)].join("\n") + "\n",
          expectMsg: /nonfinite/,
        },
        {
          name: "nonfinite-string",
          content: [validLines[0]!.replace(/"value":[^}]+/, '"value":"NaN"'), ...validLines.slice(1)].join("\n") + "\n",
          expectMsg: /nonfinite/,
        },
      ];

      for (const tc of cases) {
        try {
          await replayTryOffline(ctx.loopDir, {
            tryN: 0,
            outDir: join(ctx.dir, "out-grid-" + tc.name),
            root: REPO_ROOT,
            exec: async (argv) => {
              const outScores = argv.at(-1)!;
              writeFileSync(outScores, tc.content);
              return 0;
            },
          });
          expect.unreachable("case " + tc.name + " must fail with E_REGRADE_MISMATCH");
        } catch (e) {
          expect(e).toBeInstanceOf(ReplayError);
          expect((e as ReplayError).code).toBe("E_REGRADE_MISMATCH");
          expect((e as Error).message).toMatch(tc.expectMsg);
        }
      }
    } finally {
      ctx.close();
    }
  });

  test("in-repo --out is refused for sealed suites before creating any directory inside the repo", async () => {
    const sealedCtx = setupReviewLoop({ loopId: "sealed-refusal-r1", sealed: true });
    try {
      expect(await runTry(sealedCtx.loopDir, { skill_sha: BASE_SHA, plan: "noise|floor|keep if delta > noise" }, sealedCtx.deps)).toBe(0);
      const inRepoOut = join(REPO_ROOT, ".tmp-sealed-regrade-refused-" + process.pid);
      const err: string[] = [];
      expect(
        await compareCli(
          ["regrade", sealedCtx.loopDir, "--try", "0", "--out", inRepoOut],
          { out: () => {}, err: (s) => err.push(s) },
          { PATH: process.env.PATH },
          REPO_ROOT,
        ),
      ).toBe(2);
      expect(err[0]).toMatch(/^E_USAGE /);
      expect(err[0]).toContain("inside the repo");
      expect(existsSync(inRepoOut)).toBe(false);
    } finally {
      sealedCtx.close();
    }
  });

  test("concurrent archiveRestore on a new directory fails with E_RESTORE_NOT_EMPTY without deleting the winner's files", () => {
    const dir = scratch();
    const srcFile = join(dir, "input", "cells.ndjson");
    mkdirSync(dirname(srcFile), { recursive: true });
    writeFileSync(srcFile, '{"concurrent":true}\n');
    const archiveDir = join(dir, "archive");
    const { digest, manifest } = archiveRun(archiveDir, "run-race", [srcFile]);
    const diskSrc = localArchiveSource(archiveDir);
    const raceDest = join(dir, "raced-new-dest");
    const winnerFile = join(raceDest, "restored", "winner-output.txt");

    let simulatedWinner = false;
    const racingSource: ArchiveSource = {
      get: (d) => {
        if (!simulatedWinner && d === manifest.files[0]!.sha256) {
          simulatedWinner = true;
          mkdirSync(dirname(winnerFile), { recursive: true });
          writeFileSync(winnerFile, "winner-bytes-must-survive\n");
        }
        return diskSrc.get(d);
      },
    };

    try {
      archiveRestore(racingSource, digest, raceDest);
      expect.unreachable("racing loser must fail with E_RESTORE_NOT_EMPTY");
    } catch (e) {
      expect(e).toBeInstanceOf(ArchiveRestoreError);
      expect((e as ArchiveRestoreError).code).toBe("E_RESTORE_NOT_EMPTY");
    }
    expect(existsSync(winnerFile)).toBe(true);
    expect(readFileSync(winnerFile, "utf8")).toBe("winner-bytes-must-survive\n");

    // Second race window: pre-existing empty dir where winner claims restored/ concurrently
    const existingEmpty = join(dir, "raced-existing-empty");
    mkdirSync(existingEmpty);
    const existingWinnerFile = join(existingEmpty, "restored", "winner2.txt");
    let simulatedWinner2 = false;
    const racingSource2: ArchiveSource = {
      get: (d) => {
        if (!simulatedWinner2 && d === manifest.files[0]!.sha256) {
          simulatedWinner2 = true;
          mkdirSync(dirname(existingWinnerFile), { recursive: true });
          writeFileSync(existingWinnerFile, "winner2-bytes-must-survive\n");
        }
        return diskSrc.get(d);
      },
    };
    try {
      archiveRestore(racingSource2, digest, existingEmpty);
      expect.unreachable("racing loser on existing empty dir must fail with E_RESTORE_NOT_EMPTY");
    } catch (e) {
      expect(e).toBeInstanceOf(ArchiveRestoreError);
      expect((e as ArchiveRestoreError).code).toBe("E_RESTORE_NOT_EMPTY");
    }
    expect(existsSync(existingWinnerFile)).toBe(true);
    expect(readFileSync(existingWinnerFile, "utf8")).toBe("winner2-bytes-must-survive\n");
  });

  test("detectSealedLoop fails closed when the named suite file is missing or unreadable JSON", async () => {
    const ctx = setupReviewLoop({ loopId: "sealed-failclosed-r1", sealed: false });
    try {
      expect(await runTry(ctx.loopDir, { skill_sha: BASE_SHA, plan: PLAN }, ctx.deps)).toBe(0);

      // 1. Delete suite file after the run: in-repo --out must be refused before creating any directory
      rmSync(ctx.suiteFile);
      const inRepoMissing = join(REPO_ROOT, ".tmp-missing-suite-refused-" + process.pid);
      try {
        await replayTryOffline(ctx.loopDir, { tryN: 0, outDir: inRepoMissing, root: REPO_ROOT });
        expect.unreachable("missing suite file must refuse in-repo --out");
      } catch (e) {
        expect(e).toBeInstanceOf(ReplayError);
        expect((e as ReplayError).code).toBe("E_USAGE");
        expect((e as Error).message).toContain("inside the repo");
      }
      expect(existsSync(inRepoMissing)).toBe(false);

      // 2. Corrupt suite JSON: in-repo --out must still be refused before creating any directory
      writeFileSync(ctx.suiteFile, "<<<CORRUPT SUITE JSON>>>");
      const inRepoCorrupt = join(REPO_ROOT, ".tmp-corrupt-suite-refused-" + process.pid);
      try {
        await replayTryOffline(ctx.loopDir, { tryN: 0, outDir: inRepoCorrupt, root: REPO_ROOT });
        expect.unreachable("corrupt suite file must refuse in-repo --out");
      } catch (e) {
        expect(e).toBeInstanceOf(ReplayError);
        expect((e as ReplayError).code).toBe("E_USAGE");
        expect((e as Error).message).toContain("inside the repo");
      }
      expect(existsSync(inRepoCorrupt)).toBe(false);
    } finally {
      ctx.close();
    }
  });

  test("legacy rebuilt-mode preserves lease step order for baseline_seeding per-arm (none, best, candidate)", async () => {
    const ctx = setupReviewLoop({ loopId: "perarm-rebuilt-r1", baselineSeeding: "per-arm" });
    try {
      expect(await runTry(ctx.loopDir, { skill_sha: BASE_SHA, plan: PLAN }, ctx.deps)).toBe(0);
      const paths = loopPaths(ctx.loopDir);
      const rows = readLog(paths.log, paths.archive);
      const resRow = rows.find((r) => r.kind === "result" && r.try === 0)!;
      const origDigest = resRow.archive_manifest as string;
      const origManifest = JSON.parse(localArchiveSource(paths.archive).get(origDigest)!.toString("utf8")) as Manifest;

      const legacyManifest: Manifest = {
        schema: 1,
        run: origManifest.run,
        files: origManifest.files.filter((f) => !f.path.replace(/\\/g, "/").endsWith("/grade/sessions.jsonl")),
      };
      const legacyDigest = archivePut(paths.archive, canonical(legacyManifest));
      const rebuiltRows = rows.map((r) => (r.seq === resRow.seq ? { ...r, archive_manifest: legacyDigest } : r));
      rmSync(paths.log);
      for (const r of rebuiltRows) {
        const { seq: _seq, at, prev_sha256: _prev, row_sha256: _hash, kind, ...rest } = r;
        appendLog(paths.log, paths.archive, kind, rest, new Date(at));
      }
      rmSync(paths.tries, { recursive: true, force: true });
      rmSync(paths.cache, { recursive: true, force: true });

      const res = await replayTryOffline(ctx.loopDir, { tryN: 0, outDir: join(ctx.dir, "out-perarm"), root: REPO_ROOT });
      expect(res.sessions_source).toBe("rebuilt");
      expect(res.byte_identical).toBe(true);
    } finally {
      ctx.close();
    }
  });

  test("legacy rebuilt-mode preserves journals for loops whose directory name ends in -journals", async () => {
    const ctx = setupReviewLoop({ loopId: "review-journals" });
    try {
      expect(await runTry(ctx.loopDir, { skill_sha: BASE_SHA, plan: PLAN }, ctx.deps)).toBe(0);
      const paths = loopPaths(ctx.loopDir);
      const rows = readLog(paths.log, paths.archive);
      const resRow = rows.find((r) => r.kind === "result" && r.try === 0)!;
      const origDigest = resRow.archive_manifest as string;
      const origManifest = JSON.parse(localArchiveSource(paths.archive).get(origDigest)!.toString("utf8")) as Manifest;

      const legacyManifest: Manifest = {
        schema: 1,
        run: origManifest.run,
        files: origManifest.files.filter((f) => !f.path.replace(/\\/g, "/").endsWith("/grade/sessions.jsonl")),
      };
      const legacyDigest = archivePut(paths.archive, canonical(legacyManifest));
      const rebuiltRows = rows.map((r) => (r.seq === resRow.seq ? { ...r, archive_manifest: legacyDigest } : r));
      rmSync(paths.log);
      for (const r of rebuiltRows) {
        const { seq: _seq, at, prev_sha256: _prev, row_sha256: _hash, kind, ...rest } = r;
        appendLog(paths.log, paths.archive, kind, rest, new Date(at));
      }
      rmSync(paths.tries, { recursive: true, force: true });
      rmSync(paths.cache, { recursive: true, force: true });

      const res = await replayTryOffline(ctx.loopDir, { tryN: 0, outDir: join(ctx.dir, "out-review-journals"), root: REPO_ROOT });
      expect(res.sessions_source).toBe("rebuilt");
      expect(res.byte_identical).toBe(true);
    } finally {
      ctx.close();
    }
  });

  test("hill-climb correction rows update compare index status/totals and promoted best arms regrade byte-identically offline", async () => {
    const dir = scratch();
    const loopsRoot = join(dir, "loops");
    const { suiteFile, taskIds } = makeSyntheticSuite(dir, { id: "hc-replay-suite" });
    const split = lockHoldoutSplit(taskIds, { holdoutFraction: 0.3, seed: "hc-replay-test-seed" });
    const devTasks = split.devUnitIds;
    const rawTemplate = JSON.parse(
      readFileSync(join(REPO_ROOT, "src/workbench/templates/review-false-blocker-hillclimb.loop.json"), "utf8"),
    ) as { hillclimb: Record<string, unknown> };
    const hillclimbPolicy = parseHillclimbTemplate({
      ...rawTemplate,
      hillclimb: { ...rawTemplate.hillclimb, split_seed: "hc-replay-test-seed" },
    });
    const grader: LoopConfig["grader"] = {
      kind: "command",
      id: "review-units-grader-v2",
      argv: ["bun", V2_SCRIPT, "--suite", suiteFile, "--line-window", "25"],
      sha256: V2_SHA,
    };
    const cfg = loopConfig({
      loop_id: "hc-replay-1",
      skill: { name: "review", repo: "garrytan/gstack", path: "review/SKILL.md", base_sha: BASE_SHA },
      models: [{ id: "claude-opus-5-5", host: "claude" }],
      per_try_cap_usd: 100,
      session_allowance_usd: 2,
      smoke_session_usd: 0.5,
      runner: {
        kind: "review-units",
        suite: suiteFile,
        units: devTasks,
        sources: ["acme/widget=/src/widget"],
        base_branches: ["acme/widget=main"],
        timeout_s: 1800,
        evals_sha: EVALS_SHA,
      },
      dev_slice: { tasks: devTasks, task_digests: split.lock.dev_unit_digests },
      heldout_slice: { tasks: split.lock.holdout_count, task_digests: split.lock.holdout_unit_digests },
      grader,
      ledger: { item: "item-hc-replay-1" },
    });
    (cfg as unknown as Record<string, unknown>).hillclimb = hillclimbPolicy;

    const record = join(dir, "record");
    const ledger = join(dir, "ledger.sqlite");
    recordApproval(record, {
      action: "init",
      item: cfg.ledger.item,
      cap_micros: 2000 * 1_000_000,
      quotes: [cfg.approval],
      admission: "warn",
    });
    const cfgPath = join(dir, "loop.json");
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
    const holder: { local: LocalLedger | null } = { local: null };
    const deps: LoopDeps = {
      root: REPO_ROOT,
      record,
      ledger,
      local: () => (holder.local ??= LocalLedger.open(ledger)),
      runner: (c) =>
        reviewUnitsRunner(c as never, {
          root: REPO_ROOT,
          exec: makeReviewUnitsExec({}),
          checkout: () => ({ head: EVALS_SHA, dirty: false }),
        }),
      env: STUB_PREFLIGHT_ENV,
      out: () => {},
      err: () => {},
      preflightFetch: mockOkPreflightFetch,
      preflightSelftest: mockOkPreflightSelftest,
    };
    try {
      expect(openLoop(cfgPath, loopsRoot, deps)).toBe(0);
      const loopDir = join(loopsRoot, cfg.skill.name, cfg.loop_id);
      const baselineMetrics: HillclimbMetrics = {
        primaryScore: 0.31,
        recall: 0.35,
        falseBlockersPerPr: 0.63,
        meanCostPerPrUsd: 2.9,
        p95LatencyMs: 60_000,
      };
      const goodMetrics: HillclimbMetrics = {
        primaryScore: 0.55,
        recall: 0.45,
        falseBlockersPerPr: 0.2,
        meanCostPerPrUsd: 2.8,
        p95LatencyMs: 58_000,
      };
      const badMetrics: HillclimbMetrics = {
        primaryScore: 0.55,
        recall: 0.2,
        falseBlockersPerPr: 0.8,
        meanCostPerPrUsd: 2.9,
        p95LatencyMs: 60_000,
      };
      const diffSummary = { files: [{ path: "review/checklist.md", added: 3, deleted: 1 }], knobs: 1 };

      // Try 0: A/A noise floor
      const t0 = await runHillclimbTry(
        loopDir,
        { tryArgs: { skill_sha: BASE_SHA, plan: "noise|sets floor|keep if delta > noise" }, holdoutLock: split.lock },
        deps,
      );
      expect(t0.exit).toBe(0);

      // Try 1: candidate wins compare, but hillclimb guard REVERTS (correction hillclimb_action="revert")
      const t1 = await runHillclimbTry(
        loopDir,
        {
          stepId: "hc-step-1",
          tryArgs: { skill_sha: KEEP_SHA, plan: PLAN },
          holdoutLock: split.lock,
          diffSummary,
          best: baselineMetrics,
          extractMetrics: () => badMetrics,
        },
        deps,
      );
      expect(t1.exit).toBe(0);
      expect(t1.guarded?.decision.action).toBe("revert");

      // Try 2: candidate wins compare AND hillclimb guard KEEPS -> promotes candidate to best in cache
      const t2 = await runHillclimbTry(
        loopDir,
        {
          stepId: "hc-step-2",
          tryArgs: { skill_sha: PROMOTED_SHA, plan: PLAN },
          holdoutLock: split.lock,
          diffSummary,
          best: baselineMetrics,
          extractMetrics: () => goodMetrics,
        },
        deps,
      );
      expect(t2.exit).toBe(0);
      expect(t2.guarded?.decision.action).toBe("keep");

      // Try 3: runs a new candidate while REUSING promoted best from try 2 and none from try 0
      const t3 = await runHillclimbTry(
        loopDir,
        {
          stepId: "hc-step-3",
          tryArgs: { skill_sha: REJECT_SHA, plan: PLAN },
          holdoutLock: split.lock,
          diffSummary,
          best: goodMetrics,
          extractMetrics: () => badMetrics,
        },
        deps,
      );
      expect(t3.exit).toBe(0);

      // Verify compare index honors correction rows
      const idx = buildStudyIndex(loopsRoot);
      const try1Row = idx.tries.find((r) => r.try === 1)!;
      const try2Row = idx.tries.find((r) => r.try === 2)!;
      expect(try1Row.outcome).toBe("keep");
      expect(try1Row.status).toBe("revert");
      expect(try1Row.hillclimb_action).toBe("revert");
      expect(try1Row.best_after).toBe(BASE_SHA);

      expect(try2Row.outcome).toBe("keep");
      expect(try2Row.status).toBe("keep");
      expect(try2Row.hillclimb_action).toBe("keep");
      expect(try2Row.best_after).toBe(PROMOTED_SHA);

      expect(idx.totals.by_status.keep).toBe(1);
      expect(idx.totals.by_skill_sha[KEEP_SHA]!.by_status.keep).toBe(0);
      expect(idx.totals.by_skill_sha[KEEP_SHA]!.by_status.revert).toBe(1);
      expect(idx.totals.by_skill_sha[PROMOTED_SHA]!.by_status.keep).toBe(1);

      // Delete live tries/ and cache/ so offline regrade MUST restore try 3 + origin try 2 (promoted best) + origin try 0 (none)
      const paths = loopPaths(loopDir);
      rmSync(paths.tries, { recursive: true, force: true });
      rmSync(paths.cache, { recursive: true, force: true });

      const regradeTry3 = await replayTryOffline(loopDir, {
        tryN: 3,
        outDir: join(dir, "out-hc-try3"),
        anchor: try2Row.log_head_sha256,
        root: REPO_ROOT,
      });
      expect(regradeTry3.byte_identical).toBe(true);
      expect(regradeTry3.sessions_source).toBe("archived");
      expect(Object.keys(regradeTry3.origin_manifests).map(Number).sort((a, b) => a - b)).toEqual([0, 2]);
    } finally {
      holder.local?.close();
    }
  });

  test("compare index --out refuses targets inside loopsRoot or any loop dir before writing, while stdout and outside --out work", async () => {
    const ctx = setupReviewLoop({ loopId: "loop-a" });
    try {
      expect(await runTry(ctx.loopDir, { skill_sha: BASE_SHA, plan: "noise|floor|keep if delta > noise" }, ctx.deps)).toBe(0);

      const loopJsonPath = join(ctx.loopDir, "loop.json");
      const attemptsPath = join(ctx.loopDir, "attempts.jsonl");
      const loopJsonBefore = sha(readFileSync(loopJsonPath));
      const attemptsBefore = sha(readFileSync(attemptsPath));

      const symParent = join(ctx.dir, "sym-loop-parent");
      symlinkSync(ctx.loopDir, symParent);

      const leafSym = join(ctx.dir, "sym-to-attempts.json");
      symlinkSync(attemptsPath, leafSym);

      const danglingSym = join(ctx.dir, "sym-dangling-inside.json");
      symlinkSync(join(ctx.loopDir, "future-index.json"), danglingSym);

      const outsideTarget = join(ctx.dir, "outside-link-dest.json");
      const insideSymToOutside = join(ctx.loopDir, "sym-to-outside.json");
      symlinkSync(outsideTarget, insideSymToOutside);

      const unsafeTargets = [
        join(ctx.loopDir, "attempts.jsonl"),
        join(ctx.loopDir, "loop.json"),
        join(ctx.loopDir, "..", "other", "..", "loop-a", "attempts.jsonl"),
        join(symParent, "attempts.jsonl"),
        join(symParent, "nested", "index.json"),
        leafSym,
        danglingSym,
        insideSymToOutside,
        join(ctx.loopsRoot, "index.json"),
      ];

      for (const target of unsafeTargets) {
        const out: string[] = [];
        const err: string[] = [];
        const exit = await compareCli(["index", ctx.loopsRoot, "--out", target], { out: (s) => out.push(s), err: (s) => err.push(s) }, {});
        expect(exit).toBe(2);
        expect(err.join("\n")).toContain("E_USAGE");
        expect(out).toHaveLength(0);
        expect(sha(readFileSync(loopJsonPath))).toBe(loopJsonBefore);
        expect(sha(readFileSync(attemptsPath))).toBe(attemptsBefore);
        expect(readdirSync(ctx.loopDir).filter((f) => f.includes(".tmp-"))).toEqual([]);
        expect(readdirSync(ctx.loopsRoot).filter((f) => f.includes(".tmp-"))).toEqual([]);
        expect(readdirSync(ctx.dir).filter((f) => f.includes(".tmp-"))).toEqual([]);
      }
      expect(lstatSync(leafSym).isSymbolicLink()).toBe(true);
      expect(existsSync(outsideTarget)).toBe(false);

      // Subsequent compare index to stdout and to a separate destination outside loopsRoot still exit 0
      const stdoutOut: string[] = [];
      const stdoutErr: string[] = [];
      expect(await compareCli(["index", ctx.loopsRoot], { out: (s) => stdoutOut.push(s), err: (s) => stdoutErr.push(s) }, {})).toBe(0);
      expect(stdoutErr).toHaveLength(0);
      const parsedStdout = JSON.parse(stdoutOut.join("\n"));
      expect(parsedStdout.loops).toHaveLength(1);

      const sepOut = join(ctx.dir, "separate-out", "index.json");
      const sepPrefixOut = ctx.loopsRoot + "-outside/index.json";
      for (const okOut of [sepOut, sepPrefixOut]) {
        const fileOut: string[] = [];
        const fileErr: string[] = [];
        expect(await compareCli(["index", ctx.loopsRoot, "--out", okOut], { out: (s) => fileOut.push(s), err: (s) => fileErr.push(s) }, {})).toBe(0);
        expect(fileErr).toHaveLength(0);
        expect(JSON.parse(readFileSync(okOut, "utf8"))).toEqual(parsedStdout);
      }
    } finally {
      ctx.close();
    }
  });

  test("compare regrade passes --no-env-file to bun without changing graderPinProblem, blocking <root>/.env leaks while keeping non-bun graders intact", async () => {
    const dir = scratch("dotenv-boundary-");
    const fakeRoot = join(dir, "repo");
    mkdirSync(join(fakeRoot, "scripts"), { recursive: true });
    const envVar = ["FAKE", "TEST", "KEY"].join("_");
    const relBunGrader = "scripts/bun-dotenv-grader.ts";
    const absBunGrader = join(fakeRoot, relBunGrader);
    writeFileSync(
      absBunGrader,
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        "const [inPath, outPath] = process.argv.slice(2);",
        "const observed = process.env[" + JSON.stringify(envVar) + "] ?? null;",
        'console.error("OBSERVED_DOTENV=" + JSON.stringify(observed));',
        'const rows = readFileSync(inPath!, "utf8").trim().split("\\n").filter(Boolean).map((l) => JSON.parse(l));',
        'const out = rows.filter((r) => r.failure === null || r.failure === "arm_failure").map((r) => JSON.stringify({ model: r.model, arm: r.arm, task: r.task, trial: r.trial, value: 1 }));',
        'writeFileSync(outPath!, out.join("\\n") + "\\n");',
      ].join("\n") + "\n",
    );
    const bunGraderSha = sha(readFileSync(absBunGrader));

    const relPyGrader = "scripts/py-grader.py";
    const absPyGrader = join(fakeRoot, relPyGrader);
    writeFileSync(
      absPyGrader,
      [
        "import json, sys",
        "in_path, out_path = sys.argv[1], sys.argv[2]",
        "with open(in_path, 'r', encoding='utf-8') as f:",
        "    rows = [json.loads(line) for line in f if line.strip()]",
        "out = [",
        "    json.dumps({'model': r['model'], 'arm': r['arm'], 'task': r['task'], 'trial': r['trial'], 'value': 1})",
        "    for r in rows if r['failure'] is None or r['failure'] == 'arm_failure'",
        "]",
        "with open(out_path, 'w', encoding='utf-8') as f:",
        "    f.write('\\n'.join(out) + '\\n')",
      ].join("\n") + "\n",
    );
    const pyGraderSha = sha(readFileSync(absPyGrader));

    const makeFakeRunner = (): ArmRunner => ({
      kind: "fake",
      pins: (m) => ({
        fixture_tree: "f-dotenv",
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
      plan: (req) => [["fake", req.dir]],
      async run(req: ArmRequest): Promise<ArmSession[]> {
        mkdirSync(req.dir, { recursive: true });
        const rows: object[] = [{ kind: "approval", id: "approval", usd_micros: req.lease.reserved_micros }];
        const sessions: ArmSession[] = [];
        for (const m of req.models) {
          for (const a of req.arms) {
            for (const task of req.tasks) {
              for (let trial = 1; trial <= req.trials; trial++) {
                const id = [m.id, a.role, task, trial].join("/");
                rows.push({ kind: "reserve", id, usd_micros: 1_000_000 }, { kind: "settle", id, usd_micros: 300_000 });
                const tr = join(req.dir, id.replaceAll("/", "_") + ".txt");
                writeFileSync(tr, a.role === "none" ? "plain" : "opened; PROCEDURE ran");
                sessions.push({ model: m.id, arm: a.role, task, trial, value: 1, failure: null, opened: a.role !== "none", procedure: null, transcript: tr, files: [tr] });
              }
            }
          }
        }
        writeFileSync(join(req.dir, "l1.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
        return sessions;
      },
    });

    const runLoopCase = async (loopId: string, grader: LoopConfig["grader"]) => {
      const sub = join(dir, loopId);
      mkdirSync(sub, { recursive: true });
      const cfg = loopConfig({
        loop_id: loopId,
        skill: { name: "review", repo: "garrytan/gstack", path: "review/SKILL.md", base_sha: BASE_SHA },
        grader,
        ledger: { item: "item-" + loopId },
      });
      const rec = join(sub, "record");
      const led = join(sub, "ledger.sqlite");
      recordApproval(rec, { action: "init", item: cfg.ledger.item, cap_micros: 2000 * 1_000_000, quotes: [cfg.approval], admission: "warn" });
      const cfgPath = join(sub, "loop.json");
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
      const loopsRoot = join(sub, "loops");
      let local: LocalLedger | null = null;
      const deps: LoopDeps = {
        root: fakeRoot,
        record: rec,
        ledger: led,
        local: () => (local ??= LocalLedger.open(led)),
        runner: () => makeFakeRunner(),
        env: STUB_PREFLIGHT_ENV,
        out: () => {},
        err: () => {},
        preflightFetch: mockOkPreflightFetch,
        preflightSelftest: mockOkPreflightSelftest,
      };
      try {
        expect(openLoop(cfgPath, loopsRoot, deps)).toBe(0);
        const loopDir = join(loopsRoot, "review", loopId);
        expect(await runTry(loopDir, { skill_sha: BASE_SHA, plan: "noise|floor|keep if delta > noise" }, deps)).toBe(0);
        return { loopDir, cfg };
      } finally {
        (local as LocalLedger | null)?.close();
      }
    };

    const bunLoop = await runLoopCase("bun-dotenv-r1", {
      kind: "command",
      id: "bun-dotenv-grader",
      argv: ["bun", relBunGrader],
      sha256: bunGraderSha,
    });
    const pyLoop = await runLoopCase("py-control-r1", {
      kind: "command",
      id: "py-grader",
      argv: ["python3", relPyGrader],
      sha256: pyGraderSha,
    });

    // Plant throwaway .env in fakeRoot after try 0 completes
    writeFileSync(join(fakeRoot, ".env"), envVar + "=sentinel\n");

    // 1. Bun grader: graderPinProblem untouched, child observes null (no .env leak), replay byte-identical
    expect(graderPinProblem(bunLoop.cfg.grader, fakeRoot)).toBeNull();
    const outBun = join(dir, "out-bun-dotenv");
    const resBun = await replayTryOffline(bunLoop.loopDir, { tryN: 0, outDir: outBun, root: fakeRoot });
    expect(resBun.byte_identical).toBe(true);
    const bunLog = readFileSync(join(outBun, "regrade", "grader.log"), "utf8");
    expect(bunLog).toContain("OBSERVED_DOTENV=null");
    expect(bunLog).not.toContain("sentinel");

    // Verify pin validation still rejects runtime flags in loop.json argv (graderPinProblem unchanged)
    expect(
      graderPinProblem(
        { kind: "command", id: "bun-flag-pin", argv: ["bun", "--no-env-file", relBunGrader], sha256: bunGraderSha },
        fakeRoot,
      ),
    ).not.toBeNull();

    // 2. Non-Bun grader: --no-env-file is NOT injected, execution succeeds byte-identically
    const seenPyArgv: string[][] = [];
    const resPy = await replayTryOffline(pyLoop.loopDir, {
      tryN: 0,
      outDir: join(dir, "out-py-control"),
      root: fakeRoot,
      exec: async (argv, o) => {
        seenPyArgv.push(argv);
        const proc = Bun.spawnSync(["env", "-i", "PATH=" + (o.env.PATH ?? ""), ...argv], { cwd: o.cwd });
        return proc.exitCode;
      },
    });
    expect(resPy.byte_identical).toBe(true);
    expect(seenPyArgv).toHaveLength(1);
    expect(seenPyArgv[0]![0]).toBe("python3");
    expect(seenPyArgv[0]![1]).toBe(relPyGrader);
    expect(seenPyArgv[0]).not.toContain("--no-env-file");
  });

  test("compare regrade fails closed with E_REGRADE_GRADER_LOCK before invoking mutable code when hillclimb.grader_lock is configured or pinned in budget", async () => {
    const dir = scratch("regrade-grader-lock-");
    const fakeRoot = join(dir, "repo");
    const scriptsDir = join(fakeRoot, "scripts", "workbench");
    mkdirSync(scriptsDir, { recursive: true });
    const invLog = join(dir, "grader-invocations.log");
    const helperPath = join(scriptsDir, "lock-helper.ts");
    const mainPath = join(scriptsDir, "lock-grader.ts");
    const helperV1 = "export const DELTA = 0;\n";
    const mainSrc = [
      'import { appendFileSync, readFileSync, writeFileSync } from "node:fs";',
      'import { DELTA } from "./lock-helper.ts";',
      "const [inPath, outPath] = process.argv.slice(2);",
      "appendFileSync(" + JSON.stringify(invLog) + ', "RUN=" + import.meta.path + "\\n");',
      'const rows = readFileSync(inPath!, "utf8").trim().split("\\n").filter(Boolean).map((l) => JSON.parse(l));',
      'const out = rows.filter((r) => r.failure === null || r.failure === "arm_failure").map((r) => JSON.stringify({ model: r.model, arm: r.arm, task: r.task, trial: r.trial, value: (r.value ?? 0) + DELTA }));',
      'writeFileSync(outPath!, out.join("\\n") + "\\n");',
    ].join("\n") + "\n";
    writeFileSync(helperPath, helperV1);
    writeFileSync(mainPath, mainSrc);
    const mainSha = sha(readFileSync(mainPath));
    const helperSha = sha(readFileSync(helperPath));

    const matDir = join(dir, "mat");
    mkdirSync(matDir, { recursive: true });
    writeFileSync(join(matDir, "lock-helper.ts"), helperV1);
    writeFileSync(join(matDir, "lock-grader.ts"), mainSrc);
    chmodSync(join(matDir, "lock-helper.ts"), 0o444);
    chmodSync(join(matDir, "lock-grader.ts"), 0o444);
    chmodSync(matDir, 0o555);

    try {
      const files = [
        { path: "lock-grader.ts", sha256: mainSha, bytes: Buffer.byteLength(mainSrc), mode: "0444" as const },
        { path: "lock-helper.ts", sha256: helperSha, bytes: Buffer.byteLength(helperV1), mode: "0444" as const },
      ];
      const manifestDigest = computeGraderManifestDigest(files);
      const lockPath = join(dir, "grader.lock.json");
      writeFileSync(
        lockPath,
        JSON.stringify({ schema_version: 1, kind: "gstack-eval-grader-lock", root: "scripts/workbench", materialized_dir: matDir, manifest_sha256: manifestDigest, files }, null, 2) + "\n",
      );

      const tpl = JSON.parse(readFileSync(join(REPO_ROOT, "src/workbench/templates/review-false-blocker-hillclimb.loop.json"), "utf8"));
      const units = Array.from({ length: 20 }, (_, i) => "garrytan/gstack#" + (4200 + i) + "@" + sha("rl" + i).slice(0, 12));
      const split = lockHoldoutSplit(units, { holdoutFraction: 0.3, seed: "regrade-lock-seed" });
      const lockExec = () => ({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, status: "ok", file_count: 2, manifest_sha256: manifestDigest, materialized_dir: matDir, violations: [] }),
        stderr: "",
      });

      const makeFakeRunner = (): ArmRunner => ({
        kind: "fake",
        pins: (m) => ({
          fixture_tree: "f-lock",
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
        plan: (req) => [["fake", req.dir]],
        async run(req: ArmRequest): Promise<ArmSession[]> {
          mkdirSync(req.dir, { recursive: true });
          const rows: object[] = [{ kind: "approval", id: "approval", usd_micros: req.lease.reserved_micros }];
          const sessions: ArmSession[] = [];
          for (const m of req.models) {
            for (const a of req.arms) {
              for (const [i, task] of req.tasks.entries()) {
                for (let trial = 1; trial <= req.trials; trial++) {
                  const id = [m.id, a.role, task, trial].join("/");
                  rows.push({ kind: "reserve", id, usd_micros: 1_000_000 }, { kind: "settle", id, usd_micros: 300_000 });
                  const tr = join(req.dir, id.replaceAll("/", "_") + ".txt");
                  writeFileSync(tr, a.role === "none" ? "plain" : "opened; PROCEDURE ran");
                  sessions.push({ model: m.id, arm: a.role, task, trial, value: i % 2 === 0 ? 1 : 0, failure: null, opened: a.role !== "none", procedure: null, transcript: tr, files: [tr] });
                }
              }
            }
          }
          writeFileSync(join(req.dir, "l1.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
          return sessions;
        },
      });

      const createHillclimbLoop = async (loopId: string, withConfigLock: boolean, withRuntimeLock: boolean, customBudgetPath?: string) => {
        const sub = join(dir, loopId);
        mkdirSync(sub, { recursive: true });
        const policy = parseHillclimbTemplate({
          ...tpl,
          hillclimb: {
            ...tpl.hillclimb,
            split_seed: "regrade-lock-seed",
            ...(withConfigLock
              ? { grader_lock: { lock_path: lockPath, materialized_dir: matDir, expect_manifest_sha256: manifestDigest, check_source: true } }
              : {}),
          },
        });
        const baseCfg = loopConfig();
        const cfg = {
          ...loopConfig({
            loop_id: loopId,
            ledger: { item: "item-" + loopId },
            models: [{ id: "claude-opus-5-5", host: "claude" }],
            runner: { ...baseCfg.runner, units: split.devUnitIds } as typeof baseCfg.runner,
            grader: { kind: "command", id: "lock-grader", argv: ["bun", "scripts/workbench/lock-grader.ts"], sha256: mainSha },
            per_try_cap_usd: 35,
            session_allowance_usd: 3.5,
            smoke_session_usd: 1.0,
            baseline_seeding: "per-arm",
            dev_slice: { tasks: split.devUnitIds, task_digests: split.lock.dev_unit_digests },
            heldout_slice: { tasks: split.lock.holdout_count, task_digests: split.lock.holdout_unit_digests },
          }),
          hillclimb: policy,
        };
        const rec = join(sub, "record");
        const led = join(sub, "ledger.sqlite");
        recordApproval(rec, { action: "init", item: cfg.ledger.item, cap_micros: 150 * 1_000_000, quotes: [cfg.approval], admission: "warn" });
        const cfgPath = join(sub, "loop.json");
        writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
        const loopsRoot = join(sub, "loops");
        let local: LocalLedger | null = null;
        const deps: LoopDeps = {
          root: fakeRoot,
          record: rec,
          ledger: led,
          local: () => (local ??= LocalLedger.open(led)),
          runner: () => makeFakeRunner(),
          env: STUB_PREFLIGHT_ENV,
          out: () => {},
          err: () => {},
          preflightFetch: mockOkPreflightFetch,
          preflightSelftest: mockOkPreflightSelftest,
        };
        try {
          expect(openLoop(cfgPath, loopsRoot, deps)).toBe(0);
          const loopDir = join(loopsRoot, cfg.skill.name, cfg.loop_id);
          const t0 = await runHillclimbTry(
            loopDir,
            {
              tryArgs: { skill_sha: cfg.skill.base_sha, plan: "noise|floor|keep if delta > noise" },
              holdoutLock: split.lock,
              ...(customBudgetPath ? { budgetPath: customBudgetPath } : {}),
              ...(withRuntimeLock ? { graderLock: { lock_path: lockPath, materialized_dir: matDir, expect_manifest_sha256: manifestDigest, check_source: true } } : {}),
              ...(withConfigLock || withRuntimeLock ? { graderLockExec: lockExec } : {}),
            },
            deps,
          );
          expect(t0.exit).toBe(0);
          return loopDir;
        } finally {
          (local as LocalLedger | null)?.close();
        }
      };

      const configLockedLoop = await createHillclimbLoop("hc-config-locked", true, false);
      const runtimeLockedLoop = await createHillclimbLoop("hc-runtime-locked", false, true);
      const customLockedLoop = await createHillclimbLoop("hc-custom-budget-locked", false, true, join(dir, "ext-locked-budget.json"));
      const customUnlockedLoop = await createHillclimbLoop("hc-custom-budget-unlocked", false, false, join(dir, "ext-unlocked-budget.json"));
      const unlockedLoop = await createHillclimbLoop("hc-unlocked-ctrl", false, false);

      // Clear invocation log after live try 0 runs
      rmSync(invLog, { force: true });

      const expectLockedRefusal = async (loopDir: string, outName: string) => {
        const outDir = join(dir, outName);
        const out: string[] = [];
        const err: string[] = [];
        const exit = await compareCli(["regrade", loopDir, "--try", "0", "--out", outDir], { out: (s) => out.push(s), err: (s) => err.push(s) }, { PATH: process.env.PATH }, fakeRoot);
        expect(exit).toBe(2);
        expect(err.join("\n")).toContain("E_REGRADE_GRADER_LOCK");
        expect(existsSync(outDir)).toBe(false);
        expect(existsSync(invLog)).toBe(false);
      };

      // 1. Source unchanged: refuses with E_REGRADE_GRADER_LOCK, 0 grader invocations
      await expectLockedRefusal(configLockedLoop, "out-locked-unchanged");

      // 2. Runtime-supplied graderLock (default budget and custom external budgetPath stamped in attempts.jsonl): both refuse with E_REGRADE_GRADER_LOCK
      await expectLockedRefusal(runtimeLockedLoop, "out-runtime-locked");
      expect(existsSync(join(customLockedLoop, "hillclimb-budget.json"))).toBe(false);
      await expectLockedRefusal(customLockedLoop, "out-custom-budget-locked");

      // 3. Positive controls: non-locked hillclimb loops (default budget and custom external budgetPath) still regrade byte-identically
      const ctrlRes = await replayTryOffline(unlockedLoop, { tryN: 0, outDir: join(dir, "out-unlocked-ctrl"), root: fakeRoot });
      expect(ctrlRes.byte_identical).toBe(true);
      expect(existsSync(join(customUnlockedLoop, "hillclimb-budget.json"))).toBe(false);
      const customUnlockedRes = await replayTryOffline(customUnlockedLoop, { tryN: 0, outDir: join(dir, "out-custom-unlocked-ctrl"), root: fakeRoot });
      expect(customUnlockedRes.byte_identical).toBe(true);
      rmSync(invLog, { force: true });

      // 3a. Legacy hillclimb loop lacking both hillclimb-budget.json and grader_locked marker fails closed
      const legacyHcDir = join(dir, "legacy-hc-no-budget");
      mkdirSync(legacyHcDir, { recursive: true });
      const unlockedPaths = loopPaths(unlockedLoop);
      writeFileSync(join(legacyHcDir, "loop.json"), readFileSync(unlockedPaths.config));
      const legacyArchive = join(legacyHcDir, "archive");
      const unlockedSrc = localArchiveSource(unlockedPaths.archive);
      for (const r of readLog(unlockedPaths.log, unlockedPaths.archive)) {
        if (r.kind === "result" && typeof r.archive_manifest === "string") {
          const mBuf = unlockedSrc.get(r.archive_manifest)!;
          archivePut(legacyArchive, mBuf, r.archive_manifest);
          const m = JSON.parse(mBuf.toString("utf8")) as Manifest;
          for (const f of m.files) archivePut(legacyArchive, unlockedSrc.get(f.sha256)!, f.sha256);
        }
        const { seq: _s, kind, at, prev_sha256: _p, row_sha256: _h, grader_locked: _gl, ...fields } = r;
        appendLog(join(legacyHcDir, "attempts.jsonl"), legacyArchive, kind, fields, new Date(at));
      }
      await expectLockedRefusal(legacyHcDir, "out-legacy-no-budget");

      // 3b. Malformed or non-regular hillclimb-budget.json variants fail closed with E_REGRADE_GRADER_LOCK
      const budgetFile = join(unlockedLoop, "hillclimb-budget.json");
      const savedBudget = readFileSync(budgetFile);
      const badVariants: Array<[string, () => void]> = [
        ["symlink", () => symlinkSync("/dev/null", budgetFile)],
        ["directory", () => mkdirSync(budgetFile)],
        ["bad-json", () => writeFileSync(budgetFile, "{")],
        ["non-object", () => writeFileSync(budgetFile, "[]")],
      ];
      try {
        for (const [label, plant] of badVariants) {
          rmSync(budgetFile, { recursive: true, force: true });
          plant();
          await expectLockedRefusal(unlockedLoop, "out-bad-budget-" + label);
        }
      } finally {
        rmSync(budgetFile, { recursive: true, force: true });
        writeFileSync(budgetFile, savedBudget);
      }

      // 4. Locked helper mutated (main script sha256 still matches): refuses with E_REGRADE_GRADER_LOCK, 0 grader invocations
      writeFileSync(helperPath, "export const DELTA = 0; // mutated helper\n");
      await expectLockedRefusal(configLockedLoop, "out-locked-helper-mutated");

      // 5. Main working-tree grader script mutated: still refuses with E_REGRADE_GRADER_LOCK (before graderPinProblem / E_TRY_PIN), 0 grader invocations
      writeFileSync(mainPath, "// mutated main working-tree grader\n");
      await expectLockedRefusal(configLockedLoop, "out-locked-main-mutated");

      // Verify compare --help documents original --suite custody requirement and grader_lock refusal
      const helpOut: string[] = [];
      expect(await compareCli(["--help"], { out: (s) => helpOut.push(s), err: () => {} }, {})).toBe(0);
      const helpText = helpOut.join("\n");
      expect(helpText).toContain("--no-env-file");
      expect(helpText).toContain("--suite");
      expect(helpText).toContain("E_REGRADE_GRADER_LOCK");
    } finally {
      chmodSync(matDir, 0o700);
      chmodSync(join(matDir, "lock-helper.ts"), 0o600);
      chmodSync(join(matDir, "lock-grader.ts"), 0o600);
    }
  });
});
