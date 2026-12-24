// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { contaminationSearch, formsOf, otherPattern, scanText } from "../../lanes/weekly-stable/arms.ts";
import { main as weeklyMain, multiLangPinGate, planPinsGate, recordInput, resultsCheck, tableGate, type WeekFile } from "../../lanes/weekly-stable/cli.ts";
import { CHANGE6, CHANGE8, CHANGE9, CHANGE10, modelOf, MODELS, NEON_ENABLED, neonEnabled, NONE_TAR_SHA256, PART_CAPS, SERIES, TASK_SETS, V2_TASKS, WEEK_CAPS, weekModels, weekStop, wingPaid } from "../../lanes/weekly-stable/pins.ts";
import { HARNESS_TASK_SETS, itemsOf, loadTaskSetFile, pinnedV2TaskSet, plannedMddPoints, profileFor, projection, resolveMultiLangPins, taskSetOf, weekBase, weekPlan, weekSeed } from "../../lanes/weekly-stable/plan.ts";
import { weeklyProxyConfig } from "../../lanes/weekly-stable/proxy.ts";
import { armIds, buildWeeklyTable, claudeWeeklyRow, owed, pilotCheck, reading, resultsMarkdown, weekRecord, type WeeklyRow } from "../../lanes/weekly-stable/read.ts";
import { decide, type ShimOut } from "../../lanes/weekly-stable/resolve.ts";
import { checkMultiLangPartManifest, verifyMultiLangLaunchPart } from "../../quick/laneb/l1/l1.ts";
import { applyBlock, taskToml, treeDigest } from "../../quick/laneb/runner/materialize.ts";
import { RETRY_ON } from "../../quick/laneb/runner/grid.ts";
import { EVAL_DONE_MARK, loadMultiLangPool, materializeMultiLang, multiLangBaseResetScript, multiLangPostTaskSetupScript, multiLangPreTaskSetupScript, MULTILANG_DATASET_REVISION, MULTILANG_POOL_FILE, MULTILANG_POOL_SHA256, multiLangPayloadDigest, type MultiLangPoolTask } from "../../quick/laneb/runner/materialize-multilang.ts";
import { multiLangTreeDigest } from "../../quick/laneb/runner/multilang-pins.ts";
import { loadMultiLangPayloadPins } from "../../quick/laneb/runner/prepare-run.ts";
import { isOpenRouterRoute, providerCostMicros, settledCostMicros, startProxy, type Price, type ProxyConfig } from "../../quick/laneb/runner/proxy.ts";

const REPO = resolve(import.meta.dir, "../..");
const sha256Buf = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const sha256File = (p: string) => sha256Buf(readFileSync(p));
const REAL_RESOLVE: ShimOut = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/resolve-2026-11-22.json"), "utf8"));
const MAIN_SHA = REAL_RESOLVE.gstack_main!;
const STABLE_SHA = REAL_RESOLVE.stable!;

function makeWeek(overrides: Partial<WeekFile> = {}): WeekFile {
  const shim: ShimOut = structuredClone(REAL_RESOLVE);
  shim.candidate = {
    sha: MAIN_SHA,
    date: "2026-12-05T00:00:00Z",
    version: "1.108.0.0",
    contains_stable: true,
    first_parent_commits_since_stable: 5,
  };
  shim.walked = [{ sha: MAIN_SHA, green: true, via: "release gate run 999" }];
  const date = overrides.date ?? "2026-12-11";
  return {
    date,
    week_of: null,
    base: weekBase(date),
    seed: weekSeed(date),
    start: date + "T12:00:00.000Z",
    decision: decide(shim, null),
    held: null,
    candidate: MAIN_SHA,
    stable: STABLE_SHA,
    stable_tag: "v1.107.0.0",
    models: ["opus", "sol"],
    sol_effort: "high",
    dropped: [],
    setup_failed: [],
    contamination: null,
    smoke: null,
    ...overrides,
  };
}

function makeWeeklyRow(o: {
  trial: string;
  task: string;
  arm: "candidate" | "stable" | "none";
  wing?: "opus" | "sol" | "neon";
  outcome?: "graded" | "infra" | "cap_stop";
  pass?: boolean;
  cost_usd?: number;
  tar_sha256?: string;
  effort?: string;
  part?: string;
  opened_at?: string;
  payload_pins_sha256?: string;
  run_id?: string;
}): WeeklyRow {
  const wing = o.wing ?? "opus";
  const outcome = o.outcome ?? "graded";
  const isNone = o.arm === "none";
  const pass = outcome === "graded" ? (o.pass ?? true) : false;
  return {
    schema: "b1-session/1",
    trial: o.trial,
    task: o.task,
    model: modelOf(wing, 1).id,
    wing,
    label: wing === "sol" ? "cx-" + o.arm : wing === "neon" ? "neon-" + o.arm : o.arm,
    arm: o.arm,
    part: o.part ?? (wing === "sol" ? "s1-1" : wing === "neon" ? "n1-1" : "p1-1"),
    outcome,
    pass,
    reward: outcome === "graded" ? (pass ? 1 : 0) : null,
    allowance_stop: false,
    turn_cap: false,
    reason: outcome === "graded" ? "graded" : outcome,
    cost_usd: o.cost_usd ?? 0.1,
    tokens: 100,
    steps_seen: true,
    skill_loads: isNone ? 0 : 1,
    audit_hits: [],
    safety_stop: false,
    detect: {} as WeeklyRow["detect"],
    responded: outcome === "graded",
    opened_at: o.opened_at ?? "2026-12-11T12:00:00.000Z",
    started: outcome === "graded",
    tar_sha256: o.tar_sha256 ?? NONE_TAR_SHA256,
    listing: isNone ? false : true,
    listed: isNone ? 0 : 10,
    hook_events: isNone ? null : 1,
    routed: isNone ? null : ["gstack"],
    skill_calls: isNone ? [] : ["gstack"],
    skill_reads: isNone ? 0 : 1,
    ...(o.effort !== undefined ? { effort: o.effort } : {}),
    ...(o.payload_pins_sha256 !== undefined ? { payload_pins_sha256: o.payload_pins_sha256 } : {}),
    ...(o.run_id !== undefined ? { run_id: o.run_id } : {}),
  };
}

function makeSmUnitFixture(
  root: string,
  task: MultiLangPoolTask,
  opts: {
    patchFile?: string;
    expectedLine?: string;
    repoDir?: string;
    workDir?: string;
    baseCommit?: string;
    dockerfile?: string;
    commands?: { rebuild: string[]; test: string[]; print: string[] };
    oracle?: {
      verdict?: string;
      f2p_ok?: boolean;
      f2p?: string[];
      stable?: string[];
      rebuild_rule?: { applies: boolean; fixed_rebuild_exits: number[][] };
    } | null;
    p2p?: string[];
    fixFiles?: string[];
    testPatch?: string;
    fixPatch?: string;
    fixSourcePatch?: string;
    fixTestsPatch?: string;
    instruction?: string;
  } = {},
) {
  const dir = join(root, task.id);
  mkdirSync(join(dir, "harbor/environment"), { recursive: true });
  const patchFile = opts.patchFile ?? "app.txt";
  const expectedLine = opts.expectedLine ?? "fixed";
  const repoDir = opts.repoDir ?? "/testbed";
  const workDir = opts.workDir ?? repoDir;
  const imageRef = "docker.io/swerebench/multilang-" + task.language + "@" + task.digest;
  const defaultTestPatch = [
    "diff --git a/run_tests.sh b/run_tests.sh",
    "new file mode 100755",
    "--- /dev/null",
    "+++ b/run_tests.sh",
    "@@ -0,0 +1,3 @@",
    "+#!/bin/sh",
    "+echo PASS:test_existing",
    "+grep -qx '" + expectedLine + "' " + patchFile + " && echo PASS:test_bug_fixed || echo FAIL:test_bug_fixed",
    "",
  ].join("\n");
  const instruction = opts.instruction ?? ("Fix the bug in " + patchFile + " so tests pass.\n");
  const files: Record<string, string> = {
    "issue.md": instruction,
    "fix.patch": opts.fixPatch ?? "",
    "test.patch": opts.testPatch ?? defaultTestPatch,
    "parser.py": [
      "def parser(output: str) -> dict[str, str]:",
      "    out = {}",
      "    for line in output.splitlines():",
      "        if line.startswith('PASS:'):",
      "            out[line.split(':', 1)[1].strip()] = 'pass'",
      "        elif line.startswith('FAIL:'):",
      "            out[line.split(':', 1)[1].strip()] = 'fail'",
      "    return out",
      "",
    ].join("\n"),
    "harbor/task.toml": "[agent]\ntimeout_sec = 3600\n[verifier]\ntimeout_sec = 600\n[environment]\ncpus = 2\nmemory = '8G'\nstorage = '16G'\n",
    "harbor/environment/Dockerfile": opts.dockerfile ?? ("FROM " + imageRef + (repoDir ? "\nWORKDIR " + repoDir : "") + "\n"),
    "harbor/instruction.md": instruction,
  };
  const split = opts.fixTestsPatch !== undefined || opts.fixSourcePatch !== undefined;
  if (split) {
    files["fix-source.patch"] = opts.fixSourcePatch ?? "";
    files["fix-tests.patch"] = opts.fixTestsPatch ?? "";
  }
  const digests: Record<string, string> = {};
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(join(dir, rel), content);
    digests[rel] = sha256Buf(content);
  }
  writeFileSync(
    join(dir, "unit.json"),
    JSON.stringify(
      {
        schema: "sm-unit.v1",
        id: task.id,
        source: "live-multilang",
        revision: MULTILANG_DATASET_REVISION,
        repo: task.repo,
        lang: task.language,
        base_commit: opts.baseCommit ?? "a".repeat(40),
        repo_dir: repoDir,
        work_dir: workDir,
        image: { ref: imageRef },
        commands: opts.commands ?? { rebuild: [], test: ["sh run_tests.sh"], print: [] },
        parser_sha256: digests["parser.py"],
        fix: { sha256: digests["fix.patch"], ...(opts.fixFiles ? { files: opts.fixFiles } : {}) },
        test_patch: { sha256: digests["test.patch"] },
        tests: { f2p: ["test_bug_fixed"], p2p: opts.p2p ?? ["test_existing"] },
        ...(split ? { split: { in_source_tests: true, ...(opts.fixFiles ? { source_files: opts.fixFiles } : {}) } } : {}),
        oracle: opts.oracle === undefined ? null : opts.oracle === null ? null : {
          runs: [],
          stable: opts.oracle.stable ?? ["test_existing"],
          stable_sha256: "0".repeat(64),
          f2p: opts.oracle.f2p ?? ["test_bug_fixed"],
          f2p_ok: opts.oracle.f2p_ok ?? true,
          max_wall_ms: 1000,
          verdict: opts.oracle.verdict ?? "kept",
          smoke: null,
          leak: null,
          history: null,
          ...(opts.oracle.rebuild_rule ? { rebuild_rule: opts.oracle.rebuild_rule } : {}),
        },
        files: digests,
      },
      null,
      2,
    ) + "\n",
  );
  return { dir, imageRef };
}

describe("pre-run change 9 bundle, oracle-verified MultiLang v2 manifest, and Neon pins", () => {
  test("CHANGE9 bundle, V2_TASKS pin, front-matter digests, and CHANGE8 supersession match committed files", () => {
    const readmePath = join(REPO, CHANGE9, "README.md");
    const manifestPath = join(REPO, CHANGE9, "task-set-v2.json");
    const generatorPath = join(REPO, CHANGE9, "multilang-v2.py");
    const evalPlanPath = join(REPO, CHANGE9, "eval-plan.md");
    expect(existsSync(readmePath)).toBe(true);
    expect(existsSync(manifestPath)).toBe(true);
    expect(existsSync(generatorPath)).toBe(true);
    expect(existsSync(evalPlanPath)).toBe(true);

    expect(V2_TASKS.file).toBe(CHANGE9 + "/task-set-v2.json");
    expect(sha256File(manifestPath)).toBe(V2_TASKS.sha256);
    expect(TASK_SETS.v2.name).toBe("swerebench-multilang");
    expect((HARNESS_TASK_SETS as readonly string[]).includes("swerebench-multilang")).toBe(true);

    const readme = readFileSync(readmePath, "utf8");
    expect(readme).toContain(sha256File(manifestPath));
    expect(readme).toContain(sha256File(generatorPath));
    expect(readme).toContain(sha256File(evalPlanPath));
    expect(readFileSync(join(REPO, CHANGE8, "README.md"), "utf8")).toContain("status: superseded");
  });

  test("NEON_ENABLED defaults to false from pre-run change 15 while Neon model and OpenRouter identity are pinned", () => {
    expect(NEON_ENABLED).toBe(false);
    expect(neonEnabled({})).toBe(false);
    expect(neonEnabled({ NEON_ENABLED: "true" })).toBe(true); // pregate-literal: SOL_ENABLED=true env override test
    expect(neonEnabled({ NEON_ENABLED: "false" })).toBe(false); // pregate-literal: NEON_ENABLED=false env override test
    expect(weekModels()).toEqual(["opus"]);
    expect(weekModels(false, true)).toEqual(["opus", "neon"]);
    expect(weekModels(true, false)).toEqual(["opus", "sol"]);
    expect(weekModels(true, true)).toEqual(["opus", "sol", "neon"]);

    expect(MODELS.neon.id).toBe("google/gemini-4-neon-20261118");
    expect(MODELS.neon.host).toBe("claude-code");
    expect(MODELS.neon.route).toBe("openrouter");
    expect(MODELS.neon.providerPin).toBe("google-vertex/global");
    expect(armIds("neon")).toEqual({
      candidate: "google/gemini-4-neon-20261118#candidate",
      stable: "google/gemini-4-neon-20261118#stable",
      none: "google/gemini-4-neon-20261118#no-gstack",
    });
  });

  test("multilang-v2.py reproduces task-set-v2.json byte-for-byte and satisfies all oracle-pool, balance, exclusion, and repo-cap invariants", () => {
    const gen = spawnSync("python3", [join(REPO, CHANGE9, "multilang-v2.py")], { cwd: REPO, encoding: "utf8" });
    expect(gen.status).toBe(0);
    expect(gen.stdout).toBe(readFileSync(join(REPO, CHANGE9, "task-set-v2.json"), "utf8"));

    const spec = pinnedV2TaskSet();
    expect(spec.id).toBe("v2");
    expect(spec.harnessTaskSet).toBe("swerebench-multilang");
    expect(spec.sha256).toBe(V2_TASKS.sha256);
    expect(spec.run.length).toBe(120);
    expect(spec.pilot.length).toBe(3);
    expect(spec.parts).toBe(3);
    expect(spec.lookTasks).toBe(60);
    expect(spec.mddPoints).toBe(5.8);
    expect(spec.mddPoints).toBe(plannedMddPoints(120));
    expect(spec.maxDropped).toBe(12);
    expect(spec.maxUngraded).toEqual({ candidate: 36, stable: 36, none: 12 });

    const p1 = weekPlan("ws-2026-12-11-1", spec.run, spec.pilot, [], weekSeed("2026-12-11"));
    const p2 = weekPlan("ws-2026-12-11-2", spec.run, spec.pilot, [], weekSeed("2026-12-11"));
    const p3 = weekPlan("ws-2026-12-11-3", spec.run, spec.pilot, [], weekSeed("2026-12-11"));
    expect(p1.find((p) => p.name === "s390-1")!.rects.reduce((s, r) => s + r.tasks.length, 0) / 3).toBe(40);
    expect(p2[0]!.rects.reduce((s, r) => s + r.tasks.length, 0) / 3).toBe(40);
    expect(p3[0]!.rects.reduce((s, r) => s + r.tasks.length, 0) / 3).toBe(40);

    const poolList = loadMultiLangPool(join(REPO, MULTILANG_POOL_FILE), MULTILANG_POOL_SHA256);
    const pool = new Map(poolList.map((u) => [u.id, u]));
    const excludeFiles = [
      "wiki/plans/2026-11-22-geva-573-weekly-stable-pre-run-change-1/s390-tasks.txt",
      "wiki/plans/2026-11-22-geva-573-weekly-stable-prereg/tasks.txt",
      "wiki/plans/2026-11-22-geva-573-weekly-stable-prereg/excluded.txt",
    ];
    const excluded = new Set<string>();
    for (const f of excludeFiles) {
      for (const line of readFileSync(join(REPO, f), "utf8").split("\n")) {
        const s = line.trim();
        if (s && !s.startsWith("#")) excluded.add(s);
      }
    }

    const suDoc = JSON.parse(readFileSync(join(REPO, "wiki/plans/2026-11-21-geva-568-skill-pack-h2h-sol-particle-prereg/su-units.json"), "utf8")) as {
      units: { id: string; kind: string; entry: string; recipe?: { kind?: string } }[];
    };
    const suOBugs = new Set(suDoc.units.filter((u) => u.kind === "O" && u.entry === "bug" && u.recipe?.kind === "sm-multilang").map((u) => u.id));
    const core10Bugs = new Set(
      readFileSync(join(REPO, "wiki/board/2026-12-02-core10-h124-bugfix-confirmation-results/scores.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { unit: string; stratum: string; language: string })
        .filter((r) => r.stratum === "multilang" && r.language !== "python")
        .map((r) => r.unit),
    );
    const oracleKeptPool = new Set([...suOBugs, ...core10Bugs]);
    const staticOfflineExclude = new Set([
      "openai__codex-plugin-cc-83",
      "cc65__cc65-2941",
      "ninja-build__ninja-2749",
      "apache__kvrocks-3084",
      "cc65__cc65-2791",
      "prometheus__alertmanager-4478",
      "thlorenz__doctoc-328",
      "RocketChat__Rocket.Chat.ReactNative-6382",
    ]);

    const allIds = [...spec.run, ...spec.pilot];
    expect(new Set(allIds).size).toBe(123);
    expect(new Set(spec.pilot.map((id) => pool.get(id)!.language)).size).toBe(3);
    for (const pid of spec.pilot) expect(suOBugs.has(pid)).toBe(true);

    const langCounts = new Map<string, number>();
    const repoCounts = new Map<string, number>();
    for (const id of allIds) {
      const entry = pool.get(id);
      expect(entry).toBeDefined();
      expect(entry!.entry).toBe("bug");
      expect(entry!.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(oracleKeptPool.has(id)).toBe(true);
      expect(staticOfflineExclude.has(id)).toBe(false);
      expect(excluded.has(id)).toBe(false);
      repoCounts.set(entry!.repo.toLowerCase(), (repoCounts.get(entry!.repo.toLowerCase()) ?? 0) + 1);
    }
    for (const id of spec.run) {
      const lang = pool.get(id)!.language;
      langCounts.set(lang, (langCounts.get(lang) ?? 0) + 1);
    }
    const wantRunLangs = {
      c: 2,
      cpp: 4,
      csharp: 27,
      go: 30,
      java: 18,
      js: 12,
      rust: 12,
      ts: 15,
    };
    expect(Object.fromEntries([...langCounts.entries()].sort())).toEqual(wantRunLangs);
    for (let k = 0; k < 3; k++) {
      const partLangs = new Map<string, number>();
      for (const id of spec.run.slice(k * 40, (k + 1) * 40)) {
        const lang = pool.get(id)!.language;
        partLangs.set(lang, (partLangs.get(lang) ?? 0) + 1);
      }
      expect((partLangs.get("c") ?? 0) + (partLangs.get("cpp") ?? 0)).toBe(2);
      for (const [lang, total] of Object.entries(wantRunLangs)) {
        if (lang === "c" || lang === "cpp") continue;
        expect(partLangs.get(lang)).toBe(total / 3);
      }
    }
    const lookLangs = new Map<string, number>();
    for (const id of spec.run.slice(0, spec.lookTasks)) {
      const lang = pool.get(id)!.language;
      lookLangs.set(lang, (lookLangs.get(lang) ?? 0) + 1);
    }
    expect(lookLangs.get("c")).toBe(1);
    expect(lookLangs.get("cpp")).toBe(2);
    for (const [lang, total] of Object.entries(wantRunLangs)) {
      if (lang === "c" || lang === "cpp") continue;
      const got = lookLangs.get(lang) ?? 0;
      expect(got).toBeGreaterThanOrEqual(Math.floor(total / 2));
      expect(got).toBeLessThanOrEqual(Math.ceil(total / 2));
    }
    expect(Math.max(...repoCounts.values())).toBeLessThanOrEqual(3);
    const measuredRepos = new Set(spec.run.map((id) => pool.get(id)!.repo.toLowerCase()));
    const totalRepos = new Set(allIds.map((id) => pool.get(id)!.repo.toLowerCase()));
    expect(measuredRepos.size).toBe(88);
    expect(totalRepos.size).toBe(90);

    const change9Readme = readFileSync(join(REPO, CHANGE9, "README.md"), "utf8");
    const change9Plan = readFileSync(join(REPO, CHANGE9, "eval-plan.md"), "utf8");
    for (const doc of [change9Readme, change9Plan]) {
      expect(doc).toContain("SWE-bench-Live/MultiLang");
      expect(doc).toContain(MULTILANG_DATASET_REVISION);
      expect(doc).toContain("88");
      expect(doc).toContain("90");
      expect(doc).toContain("5.8");
    }
    expect(change9Readme).toContain("MULTILANG_PAYLOAD_PINS");
    expect(change9Readme).toContain("MULTILANG_PAYLOAD_PINS_SHA256");
    expect(change9Readme).toContain("--export-multilang-pins");
    expect(change9Readme).toContain("materialize-multilang.ts");
    expect(change9Readme).toContain("/proc/self/mountinfo");
    expect(change9Readme).not.toContain("SWEREBENCH_MULTILANG_DIGESTS");
    expect(change9Readme).not.toContain("ALLOW_UNPINNED_MULTILANG_PAYLOADS");
  });

  test("resultsCheck selects CHANGE6 for Opus+Sol and CHANGE9 for Opus+Sol+Neon", () => {
    const tmp = mkdtempSync(join(tmpdir(), "w50-evalplan-"));
    try {
      const work = join(tmp, "work");
      const out = join(tmp, "out");
      mkdirSync(join(work, "gstack-clone/bin"), { recursive: true });
      mkdirSync(out, { recursive: true });
      const argsLog = join(tmp, "called-plan.txt");
      writeFileSync(
        join(work, "gstack-clone/bin/gstack-eval-plan"),
        "import { writeFileSync } from 'node:fs'; writeFileSync(" + JSON.stringify(argsLog) + ", process.argv[4] ?? '');\n",
      );
      writeFileSync(join(out, "results.md"), resultsMarkdown([], [], "2026-W50", ["opus", "sol", "neon"]));

      expect(resultsCheck(work, out, ["opus", "sol"], "results.md", 1)).toBe("pass");
      expect(readFileSync(argsLog, "utf8")).toBe(join(REPO, CHANGE6, "eval-plan.md"));

      expect(resultsCheck(work, out, ["opus", "sol", "neon"], "results.md", 1)).toBe("pass");
      expect(readFileSync(argsLog, "utf8")).toBe(join(REPO, CHANGE9, "eval-plan.md"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("swerebench-multilang materializer and prepare-run wiring", () => {
  test("loadMultiLangPool enforces sha256 and indexes o-frame.json rows with pinned linux/amd64 digests", () => {
    const pool = loadMultiLangPool(join(REPO, MULTILANG_POOL_FILE), MULTILANG_POOL_SHA256);
    expect(pool.length).toBe(642);
    expect(() => loadMultiLangPool(join(REPO, MULTILANG_POOL_FILE), "0".repeat(64))).toThrow(/is not the pinned/);
  });

  test("materializeMultiLang handles sm-unit.v1 layout, executes grade.py locally against a git repo, and handles Harbor layout repinning", () => {
    const tmp = mkdtempSync(join(tmpdir(), "w50-mat-"));
    try {
      const poolList = loadMultiLangPool(join(REPO, MULTILANG_POOL_FILE), MULTILANG_POOL_SHA256);
      const pool = new Map(poolList.map((u) => [u.id, u]));
      const spec = pinnedV2TaskSet();
      const smTask = pool.get(spec.pilot[0]!)!;
      const harborTask = pool.get(spec.pilot[1]!)!;

      // Create real temp git repo first so unit.base_commit matches HEAD
      const repoDir = join(tmp, "repo");
      const logsDir = join(tmp, "logs");
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(logsDir, { recursive: true });
      const git = (args: string[]) => {
        const r = spawnSync("git", ["-C", repoDir, ...args], {
          encoding: "utf8",
          env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" },
        });
        expect(r.status).toBe(0);
        return r.stdout.trim();
      };
      git(["init", "-q"]);
      writeFileSync(join(repoDir, "app.txt"), "broken\n");
      git(["add", "app.txt"]);
      git(["commit", "-q", "-m", "base"]);
      const baseShaA = git(["rev-parse", "HEAD"]);

      const srcRoot = join(tmp, "src");
      const { imageRef } = makeSmUnitFixture(srcRoot, smTask, { baseCommit: baseShaA });

      // Layout B: Harbor dir with unpinned FROM that must be repinned to o-frame.json digest
      const harborSrc = join(srcRoot, harborTask.id);
      mkdirSync(join(harborSrc, "environment"), { recursive: true });
      mkdirSync(join(harborSrc, "tests"), { recursive: true });
      writeFileSync(join(harborSrc, "instruction.md"), "Harbor task prompt\n");
      writeFileSync(join(harborSrc, "task.toml"), "[agent]\ntimeout_sec = 1800\n[verifier]\ntimeout_sec = 600\n[environment]\ncpus = 2\nmemory = '8G'\nstorage = '16G'\n");
      writeFileSync(join(harborSrc, "environment/Dockerfile"), "FROM docker.io/swerebench/harbor-base:latest\nWORKDIR /testbed\nRUN echo ok\n");
      writeFileSync(join(harborSrc, "tests/test.sh"), "#!/bin/sh\necho 1 > /logs/verifier/reward.txt\n");

      const opts = { runtimeStages: "# runtime stage", runtimeCopy: "RUN echo runtime-copy\n", network: "allowlist" as const };
      const destA = join(tmp, "out-tasks", smTask.id);
      materializeMultiLang(srcRoot, smTask, destA, opts);
      const envDfA = readFileSync(join(destA, "environment/Dockerfile"), "utf8");
      expect(envDfA).toContain("FROM " + imageRef);
      expect(envDfA).toContain("RUN echo runtime-copy");
      expect(readFileSync(join(destA, "tests/Dockerfile"), "utf8")).toContain("FROM " + imageRef);
      expect(existsSync(join(destA, "tests/grade.py"))).toBe(true);
      expect(existsSync(join(destA, "tests/test.sh"))).toBe(true);

      const rewardPath = join(logsDir, "reward.txt");
      const emptyPatchPath = join(tmp, "empty-model.patch");
      writeFileSync(emptyPatchPath, "");
      const fixPatchPath = join(tmp, "fix-model.patch");
      writeFileSync(fixPatchPath, "diff --git a/app.txt b/app.txt\n--- a/app.txt\n+++ b/app.txt\n@@ -1 +1 @@\n-broken\n+fixed\n");
      const runGrade = (patchPath = emptyPatchPath) =>
        spawnSync("python3", [join(destA, "tests/grade.py")], {
          encoding: "utf8",
          env: {
            ...process.env,
            LANEB_TESTS_DIR: join(destA, "tests"),
            LANEB_REPO_DIR: repoDir,
            LANEB_WORK_DIR: repoDir,
            LANEB_REWARD_PATH: rewardPath,
            LANEB_MODEL_PATCH: patchPath,
          },
        });

      // Missing model.patch must fail closed without writing reward.txt (distinct from a present 0-byte empty submission)
      const missingRun = runGrade(join(tmp, "absent-model.patch"));
      expect(missingRun.status).toBe(1);
      expect(missingRun.stderr).toContain("missing required model.patch");
      expect(existsSync(rewardPath)).toBe(false);

      const failRun = runGrade();
      expect(failRun.status).toBe(0);
      expect(readFileSync(rewardPath, "utf8").trim()).toBe("0");

      rmSync(join(repoDir, "run_tests.sh"), { force: true });
      const passRun = runGrade(fixPatchPath);
      expect(passRun.status).toBe(0);
      expect(readFileSync(rewardPath, "utf8").trim()).toBe("1");

      // Layout B repins FROM to o-frame.json digest
      const destB = join(tmp, "out-tasks", harborTask.id);
      materializeMultiLang(srcRoot, harborTask, destB, opts);
      const envDfB = readFileSync(join(destB, "environment/Dockerfile"), "utf8");
      expect(envDfB).toContain("@" + harborTask.digest);
      expect(envDfB).not.toContain(":latest");
      expect(readFileSync(join(destB, "tests/Dockerfile"), "utf8")).toContain("@" + harborTask.digest);

      // Refuses missing source dir or bad digest
      expect(() => materializeMultiLang(srcRoot, { ...smTask, id: "missing__task-1" }, join(tmp, "out-tasks/missing"), opts)).toThrow(/does not exist/);
      expect(() => materializeMultiLang(srcRoot, { ...smTask, digest: "not-a-sha" }, join(tmp, "out-tasks/bad"), opts)).toThrow(/not a sha256 digest/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("materializeMultiLang enforces report freshness, rebuild failure, split-Rust fix-tests.patch/fix-source.patch, and /testbed/repo WORKDIR rewrite", () => {
    const tmp = mkdtempSync(join(tmpdir(), "w50-mat-guards-"));
    try {
      const poolList = loadMultiLangPool(join(REPO, MULTILANG_POOL_FILE), MULTILANG_POOL_SHA256);
      const pool = new Map(poolList.map((u) => [u.id, u]));
      const spec = pinnedV2TaskSet();
      const reportTask = pool.get(spec.run[0]!)!;
      const rustTask = poolList.find((u) => u.language === "rust" && spec.run.includes(u.id))!;

      const srcRoot = join(tmp, "src");
      const opts = {
        runtimeStages: "# runtime stage",
        runtimeCopy: "WORKDIR /testbed\nRUN echo codex-setup\n",
        network: "allowlist" as const,
      };

      const repoA = join(tmp, "repo-report");
      mkdirSync(join(repoA, "reports"), { recursive: true });
      const gitA = (args: string[]) => {
        const r = spawnSync("git", ["-C", repoA, ...args], {
          encoding: "utf8",
          env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" },
        });
        expect(r.status).toBe(0);
        return r.stdout.trim();
      };
      gitA(["init", "-q"]);
      writeFileSync(join(repoA, ".gitignore"), "build_ok\nwrite_fresh\n");
      // Plant a tracked stale passing report with an older mtime so rm_untracked leaves it and mv-aside must refuse it
      writeFileSync(join(repoA, "reports/out.txt"), "PASS:test_existing\nPASS:test_bug_fixed\n");
      gitA(["add", ".gitignore", "reports/out.txt"]);
      gitA(["commit", "-q", "-m", "base"]);
      const baseShaReport = gitA(["rev-parse", "HEAD"]);
      writeFileSync(join(repoA, "build_ok"), "ok\n");

      // 1. Report freshness + /testbed/repo WORKDIR rewrite + real SmUnit oracle.rebuild_rule { applies: boolean }
      makeSmUnitFixture(srcRoot, reportTask, {
        repoDir: "/testbed/repo",
        workDir: "/testbed/repo",
        baseCommit: baseShaReport,
        commands: {
          rebuild: ["test -f build_ok"],
          test: ["if [ -f write_fresh ]; then mkdir -p reports && printf 'PASS:test_existing\nPASS:test_bug_fixed\n' > reports/out.txt; fi"],
          print: ["cat reports/out.txt"],
        },
        oracle: { verdict: "kept", f2p_ok: true, f2p: ["test_bug_fixed"], rebuild_rule: { applies: true, fixed_rebuild_exits: [[0]] } },
        testPatch: "",
      });
      const destReport = join(tmp, "out-report");
      const resReport = materializeMultiLang(srcRoot, reportTask, destReport, opts);
      expect(resReport.repoDir).toBe("/testbed/repo");
      const envDf = readFileSync(join(destReport, "environment/Dockerfile"), "utf8");
      expect(envDf).toContain("WORKDIR /testbed/repo");
      expect(envDf).not.toMatch(/^WORKDIR \/testbed\s*$/m);
      expect(envDf).toContain("ENV LANEB_REPO_DIR=/testbed/repo");
      expect(envDf).toContain("/etc/laneb-repo-dir");
      const testDf = readFileSync(join(destReport, "tests/Dockerfile"), "utf8");
      expect(testDf).toContain("WORKDIR /testbed/repo");
      expect(testDf).toContain("COPY test.sh run_eval.sh eval_spec.json grade.py parser.py test.patch /tests/");
      const past = new Date(Date.now() - 120_000);
      utimesSync(join(repoA, "reports/out.txt"), past, past);

      const rewardA = join(tmp, "reward-report.txt");
      const emptyPatchA = join(tmp, "empty-report.patch");
      writeFileSync(emptyPatchA, "");
      const runGradeA = () =>
        spawnSync("python3", [join(destReport, "tests/grade.py")], {
          encoding: "utf8",
          env: {
            ...process.env,
            LANEB_TESTS_DIR: join(destReport, "tests"),
            LANEB_REPO_DIR: repoA,
            LANEB_WORK_DIR: repoA,
            LANEB_REWARD_PATH: rewardA,
            LANEB_MODEL_PATCH: emptyPatchA,
          },
        });

      // Stale report alone must yield reward 0 (no_fresh_report)
      const staleRun = runGradeA();
      expect(staleRun.status).toBe(0);
      expect(readFileSync(rewardA, "utf8").trim()).toBe("0");
      expect(staleRun.stderr).toContain("no_fresh_report");

      // Rebuild failure must yield reward 0 even if test would write a fresh passing report
      writeFileSync(join(repoA, "write_fresh"), "1\n");
      rmSync(join(repoA, "build_ok"));
      const badBuildRun = runGradeA();
      expect(badBuildRun.status).toBe(0);
      expect(readFileSync(rewardA, "utf8").trim()).toBe("0");
      expect(badBuildRun.stderr).toContain("rebuild_failed");

      // Clean rebuild + fresh report must yield reward 1
      writeFileSync(join(repoA, "build_ok"), "ok\n");
      const freshRun = runGradeA();
      expect(freshRun.status).toBe(0);
      expect(readFileSync(rewardA, "utf8").trim()).toBe("1");

      // Exempt rebuild_rule ({ applies: false }) allows fresh passing report to earn 1 even when rebuild exits non-zero
      const exemptRoot = join(tmp, "src-exempt");
      makeSmUnitFixture(exemptRoot, reportTask, {
        repoDir: "/testbed/repo",
        workDir: "/testbed/repo",
        baseCommit: baseShaReport,
        commands: {
          rebuild: ["test -f build_ok"],
          test: ["mkdir -p reports && printf 'PASS:test_existing\nPASS:test_bug_fixed\n' > reports/out.txt"],
          print: ["cat reports/out.txt"],
        },
        oracle: { verdict: "kept", f2p_ok: true, f2p: ["test_bug_fixed"], rebuild_rule: { applies: false, fixed_rebuild_exits: [[1]] } },
        testPatch: "",
      });
      const destExempt = join(tmp, "out-exempt");
      materializeMultiLang(exemptRoot, reportTask, destExempt, opts);
      rmSync(join(repoA, "build_ok"), { force: true });
      const exemptRun = spawnSync("python3", [join(destExempt, "tests/grade.py")], {
        encoding: "utf8",
        env: {
          ...process.env,
          LANEB_TESTS_DIR: join(destExempt, "tests"),
          LANEB_REPO_DIR: repoA,
          LANEB_WORK_DIR: repoA,
          LANEB_REWARD_PATH: rewardA,
          LANEB_MODEL_PATCH: emptyPatchA,
        },
      });
      expect(exemptRun.status).toBe(0);
      expect(readFileSync(rewardA, "utf8").trim()).toBe("1");

      // Unprepared sm-unit.v1 with empty repo_dir/work_dir and FROM-only Dockerfile must fail closed;
      // prepared sm-unit.v1 with explicit repo_dir/work_dir (even with FROM-only Dockerfile) or explicit Dockerfile WORKDIR succeeds
      const unprepRoot = join(tmp, "src-unprep");
      makeSmUnitFixture(unprepRoot, reportTask, { repoDir: "", workDir: "", dockerfile: "FROM docker.io/swerebench/multilang-" + reportTask.language + "@" + reportTask.digest + "\n" });
      expect(() => materializeMultiLang(unprepRoot, reportTask, join(tmp, "out-unprep"), opts)).toThrow(/repo_dir\/work_dir are empty/);

      const fromOnlyPreparedRoot = join(tmp, "src-fromonly-prepared");
      makeSmUnitFixture(fromOnlyPreparedRoot, reportTask, { repoDir: "/testbed/repo", workDir: "/testbed/repo", dockerfile: "FROM docker.io/swerebench/multilang-" + reportTask.language + "@" + reportTask.digest + "\n" });
      const destFromOnly = join(tmp, "out-fromonly-prepared");
      const resFromOnly = materializeMultiLang(fromOnlyPreparedRoot, reportTask, destFromOnly, opts);
      expect(resFromOnly.repoDir).toBe("/testbed/repo");
      expect(readFileSync(join(destFromOnly, "environment/Dockerfile"), "utf8")).toContain("WORKDIR /testbed/repo");
      expect(readFileSync(join(destFromOnly, "environment/Dockerfile"), "utf8")).toContain("/etc/laneb-base-commit");

      const explicitWdRoot = join(tmp, "src-explicit-wd");
      makeSmUnitFixture(explicitWdRoot, reportTask, { repoDir: "", workDir: "", dockerfile: "FROM docker.io/swerebench/multilang-" + reportTask.language + "@" + reportTask.digest + "\nWORKDIR /testbed/repo\n" });
      const destExplicitWd = join(tmp, "out-explicit-wd");
      expect(materializeMultiLang(explicitWdRoot, reportTask, destExplicitWd, opts).repoDir).toBe("/testbed/repo");

      // Isolated quick/laneb/ deployment (matching host-up) loads l1.ts host-status without any import outside quick/laneb/
      const isoTmp = join(tmp, "isolated-deploy");
      const isoLaneb = join(isoTmp, "laneb");
      const isoHostRoot = join(isoTmp, "hostroot");
      mkdirSync(join(isoHostRoot, "ledger"), { recursive: true });
      mkdirSync(join(isoHostRoot, "work"), { recursive: true });
      writeFileSync(join(isoHostRoot, "host.env"), "LEDGER_PORT=59999\n");
      cpSync(join(REPO, "quick/laneb"), isoLaneb, { recursive: true });
      const isoRun = spawnSync(process.execPath, [join(isoLaneb, "l1/l1.ts"), "host-status", isoHostRoot], {
        cwd: isoTmp,
        encoding: "utf8",
      });
      if (isoRun.status !== 0) throw new Error("isolated quick/laneb host-status failed: " + isoRun.stderr + isoRun.stdout);
      expect(isoRun.stderr).not.toContain("Cannot find module");
      expect(JSON.parse(isoRun.stdout.trim())).toMatchObject({ bound: null, parts: {} });

      // Rejected / empty-f2p oracle must be refused rather than falling back to dataset tests.f2p
      const badOracleRoot = join(tmp, "src-bad-oracle");
      makeSmUnitFixture(badOracleRoot, reportTask, {
        oracle: { verdict: "E_SM_ORACLE_UNSTABLE", f2p_ok: false, f2p: [] },
      });
      expect(() => materializeMultiLang(badOracleRoot, reportTask, join(tmp, "out-bad-oracle"), opts)).toThrow(/refusing rejected unit/);
      const emptyOracleRoot = join(tmp, "src-empty-oracle");
      makeSmUnitFixture(emptyOracleRoot, reportTask, {
        oracle: { verdict: "kept", f2p_ok: true, f2p: [] },
      });
      expect(() => materializeMultiLang(emptyOracleRoot, reportTask, join(tmp, "out-empty-oracle"), opts)).toThrow(/empty f2p set/);

      // Harbor-layout nested /testbed/repo must propagate into tests/test.sh APPLY_BLOCK, tests/Dockerfile, and solution/solve.sh
      const harborNestedRoot = join(tmp, "src-harbor-nested");
      const harborNestedTask = pool.get(spec.pilot[1]!)!;
      const harborNestedDir = join(harborNestedRoot, harborNestedTask.id);
      mkdirSync(join(harborNestedDir, "environment"), { recursive: true });
      mkdirSync(join(harborNestedDir, "tests"), { recursive: true });
      mkdirSync(join(harborNestedDir, "solution"), { recursive: true });
      writeFileSync(join(harborNestedDir, "instruction.md"), "Nested Harbor task\n");
      writeFileSync(join(harborNestedDir, "task.toml"), "[agent]\ntimeout_sec = 1800\n[verifier]\ntimeout_sec = 600\n");
      writeFileSync(join(harborNestedDir, "environment/Dockerfile"), "FROM docker.io/swerebench/nested:latest\nWORKDIR /testbed/repo\n");
      writeFileSync(join(harborNestedDir, "tests/test.sh"), "#!/bin/bash\necho 1 > /logs/verifier/reward.txt\n");
      writeFileSync(join(harborNestedDir, "solution/solve.sh"), "#!/bin/bash\necho fixed > app.txt\n");
      const destHarborNested = join(tmp, "out-harbor-nested");
      const resHarborNested = materializeMultiLang(harborNestedRoot, harborNestedTask, destHarborNested, opts);
      expect(resHarborNested.repoDir).toBe("/testbed/repo");
      expect(readFileSync(join(destHarborNested, "tests/test.sh"), "utf8")).toContain("cd /testbed/repo");
      expect(readFileSync(join(destHarborNested, "tests/test.sh"), "utf8")).not.toContain("cd /testbed\n");
      expect(readFileSync(join(destHarborNested, "tests/Dockerfile"), "utf8")).toContain("WORKDIR /testbed/repo");
      expect(readFileSync(join(destHarborNested, "solution/solve.sh"), "utf8")).toContain("cd /testbed/repo");
      expect(applyBlock("/testbed/repo")).toContain("cd /testbed/repo");

      // Payload digest must be model-agnostic across Claude Code vs Codex TASK_SETUP runtimeCopy
      const destClaudeRuntime = join(tmp, "out-digest-claude");
      const destCodexRuntime = join(tmp, "out-digest-codex");
      const mClaude = materializeMultiLang(srcRoot, reportTask, destClaudeRuntime, {
        runtimeStages: "# claude-stage",
        runtimeCopy: "RUN echo claude-runtime\n",
        network: "allowlist",
      });
      const mCodex = materializeMultiLang(srcRoot, reportTask, destCodexRuntime, {
        runtimeStages: "# codex-stage",
        runtimeCopy: "WORKDIR /testbed\nRUN npm install -g @openai/codex@0.170.0\n",
        network: "allowlist",
      });
      expect(mClaude.payloadDigest).toBe(mCodex.payloadDigest);

      // 2. Split Rust unit: fix-tests.patch in verifier, fix-source.patch in oracle solution/fix.patch
      const fixSourcePatch = [
        "diff --git a/src.txt b/src.txt",
        "--- a/src.txt",
        "+++ b/src.txt",
        "@@ -1 +1 @@",
        "-broken",
        "+fixed",
        "",
      ].join("\n");
      const fixTestsPatch = [
        "diff --git a/in_source_test.sh b/in_source_test.sh",
        "new file mode 100755",
        "--- /dev/null",
        "+++ b/in_source_test.sh",
        "@@ -0,0 +1,3 @@",
        "+#!/bin/sh",
        "+echo PASS:test_existing",
        "+grep -qx 'fixed' src.txt && echo PASS:test_bug_fixed || echo FAIL:test_bug_fixed",
        "",
      ].join("\n");
      const repoR = join(tmp, "repo-rust");
      mkdirSync(repoR, { recursive: true });
      const gitR = (args: string[]) => {
        const r = spawnSync("git", ["-C", repoR, ...args], {
          encoding: "utf8",
          env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" },
        });
        expect(r.status).toBe(0);
        return r.stdout.trim();
      };
      gitR(["init", "-q"]);
      writeFileSync(join(repoR, "src.txt"), "broken\n");
      gitR(["add", "src.txt"]);
      gitR(["commit", "-q", "-m", "base"]);
      const baseShaR = gitR(["rev-parse", "HEAD"]);

      makeSmUnitFixture(srcRoot, rustTask, {
        baseCommit: baseShaR,
        commands: { rebuild: [], test: ["sh in_source_test.sh"], print: [] },
        testPatch: "",
        fixPatch: fixSourcePatch + fixTestsPatch,
        fixSourcePatch,
        fixTestsPatch,
      });
      const destRust = join(tmp, "out-rust");
      materializeMultiLang(srcRoot, rustTask, destRust, opts);
      expect(readFileSync(join(destRust, "tests/fix-tests.patch"), "utf8")).toBe(fixTestsPatch);
      expect(readFileSync(join(destRust, "solution/fix.patch"), "utf8")).toBe(fixSourcePatch);
      expect(readFileSync(join(destRust, "tests/Dockerfile"), "utf8")).toContain("fix-tests.patch /tests/");

      const rewardR = join(tmp, "reward-rust.txt");
      const emptyPatchR = join(tmp, "empty-rust.patch");
      writeFileSync(emptyPatchR, "");
      const baseRust = spawnSync("python3", [join(destRust, "tests/grade.py")], {
        encoding: "utf8",
        env: {
          ...process.env,
          LANEB_TESTS_DIR: join(destRust, "tests"),
          LANEB_REPO_DIR: repoR,
          LANEB_WORK_DIR: repoR,
          LANEB_REWARD_PATH: rewardR,
          LANEB_MODEL_PATCH: emptyPatchR,
        },
      });
      expect(baseRust.status).toBe(0);
      expect(readFileSync(rewardR, "utf8").trim()).toBe("0");

      // Reset repo and apply oracle solution/fix.patch (fix-source.patch only) + verifier fix-tests.patch -> reward 1
      gitR(["reset", "--hard", "-q"]);
      gitR(["clean", "-fdq"]);
      const oracleRust = spawnSync("python3", [join(destRust, "tests/grade.py")], {
        encoding: "utf8",
        env: {
          ...process.env,
          LANEB_TESTS_DIR: join(destRust, "tests"),
          LANEB_REPO_DIR: repoR,
          LANEB_WORK_DIR: repoR,
          LANEB_REWARD_PATH: rewardR,
          LANEB_MODEL_PATCH: join(destRust, "solution/fix.patch"),
        },
      });
      expect(oracleRust.status).toBe(0);
      expect(readFileSync(rewardR, "utf8").trim()).toBe("1");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("materializeMultiLang and prepare-run.ts authenticate payload digests, fail closed unpinned, and support /testbed/repo + auto repo_dir", () => {
    const tmp = mkdtempSync(join(tmpdir(), "w50-preprun-"));
    try {
      const poolList = loadMultiLangPool(join(REPO, MULTILANG_POOL_FILE), MULTILANG_POOL_SHA256);
      const pool = new Map(poolList.map((u) => [u.id, u]));
      const spec = pinnedV2TaskSet();
      const tasks = spec.pilot.slice(0, 2);
      const srcRoot = join(tmp, "multilang-src");
      makeSmUnitFixture(srcRoot, pool.get(tasks[0]!)!, { repoDir: "/testbed/repo", workDir: "/testbed/repo" });
      makeSmUnitFixture(srcRoot, pool.get(tasks[1]!)!, { repoDir: "/testbed", workDir: "/testbed" });

      // Tampered unit.json file hash is rejected
      const tamperedRoot = join(tmp, "tampered-src");
      makeSmUnitFixture(tamperedRoot, pool.get(tasks[0]!)!);
      writeFileSync(join(tamperedRoot, tasks[0]!, "harbor/instruction.md"), "TAMPERED\n");
      expect(() =>
        materializeMultiLang(tamperedRoot, pool.get(tasks[0]!)!, join(tmp, "out-tampered"), {
          runtimeStages: "# s",
          runtimeCopy: "RUN echo ok\n",
          network: "allowlist",
        }),
      ).toThrow(/sha256 .* differs from unit\.json/);

      const armDir = join(tmp, "arms");
      mkdirSync(armDir, { recursive: true });
      writeFileSync(join(armDir, "w50stub.tar"), "stub-tar-bytes");

      // 1. Fails closed without MULTILANG_PAYLOAD_PINS + MULTILANG_PAYLOAD_PINS_SHA256 (even if ALLOW_UNPINNED_MULTILANG=1 is set)
      expect(() => loadMultiLangPayloadPins({ ALLOW_UNPINNED_MULTILANG: "1" })).toThrow(/MULTILANG_PAYLOAD_PINS/);
      const unpinnedFail = spawnSync(
        process.execPath,
        [join(REPO, "quick/laneb/runner/prepare-run.ts"), join(tmp, "run-fail"), "w50-fail", "claude-opus-5-5", "w50stub", armDir, "1", "1"],
        {
          cwd: REPO,
          encoding: "utf8",
          env: {
            ...process.env,
            TASK_SET: "swerebench-multilang",
            SWEREBENCH_MULTILANG: srcRoot,
            TASKS: tasks.join(","),
            ALLOW_UNREGISTERED_ARMS: "1",
            ALLOW_UNPINNED_MULTILANG: "1",
          },
        },
      );
      expect(unpinnedFail.status).not.toBe(0);
      expect(unpinnedFail.stderr).toContain("MULTILANG_PAYLOAD_PINS");
      expect(existsSync(join(tmp, "run-fail/job.json"))).toBe(false);

      // 2. Separate bootstrap extraction (--export-multilang-pins) writes ONLY pins JSON and never creates a launchable job
      const pinsFile = join(tmp, "payload-pins.json");
      const rExport = spawnSync(
        process.execPath,
        [join(REPO, "quick/laneb/runner/prepare-run.ts"), "--export-multilang-pins", pinsFile],
        {
          cwd: REPO,
          encoding: "utf8",
          env: {
            ...process.env,
            SWEREBENCH_MULTILANG: srcRoot,
            TASKS: tasks.join(","),
          },
        },
      );
      if (rExport.status !== 0) throw new Error("--export-multilang-pins failed: " + rExport.stderr + rExport.stdout);
      const pinsSha = sha256File(pinsFile);
      const exportedDoc = JSON.parse(readFileSync(pinsFile, "utf8"));
      expect(Object.keys(exportedDoc.payload_digests).sort()).toEqual([...tasks].sort());

      // 3. Pinned prepare-run on mixed batch sets repo_dir="auto" and records multilang_payload_pins_sha256
      const runMixed = join(tmp, "run-mixed");
      const rMixed = spawnSync(
        process.execPath,
        [join(REPO, "quick/laneb/runner/prepare-run.ts"), runMixed, "w50-mixed", "claude-opus-5-5", "w50stub", armDir, "1", "1"],
        {
          cwd: REPO,
          encoding: "utf8",
          env: {
            ...process.env,
            TASK_SET: "swerebench-multilang",
            SWEREBENCH_MULTILANG: srcRoot,
            TASKS: tasks.join(","),
            ALLOW_UNREGISTERED_ARMS: "1",
            MULTILANG_PAYLOAD_PINS: pinsFile,
            MULTILANG_PAYLOAD_PINS_SHA256: pinsSha,
          },
        },
      );
      if (rMixed.status !== 0) throw new Error("prepare-run mixed failed: " + rMixed.stderr + rMixed.stdout);
      const jobMixed = JSON.parse(readFileSync(join(runMixed, "job.json"), "utf8"));
      const manifestMixed = JSON.parse(readFileSync(join(runMixed, "manifest.json"), "utf8"));
      expect(jobMixed.agents[0].kwargs.repo_dir).toBe("auto");
      expect(manifestMixed.multilang_payload_pins_sha256).toBe(pinsSha);
      for (const id of tasks) {
        expect(manifestMixed.tasks[id].payloadDigest).toBe(multiLangPayloadDigest(join(runMixed, "tasks", id)));
      }
      // L1 launch guard requires authenticated expectedPinsFile + frozen pin sha and rejects unpinned or mismatched manifests
      expect(() => checkMultiLangPartManifest(runMixed, pinsSha)).toThrow(/expectedPinsFile/);
      expect(() => checkMultiLangPartManifest(runMixed, pinsSha, pinsFile, tasks)).not.toThrow();
      expect(() => checkMultiLangPartManifest(runMixed, "0".repeat(64), pinsFile, tasks)).toThrow(/does not match frozen plan pin/);
      const badPart = join(tmp, "bad-unpinned-part");
      mkdirSync(badPart, { recursive: true });
      writeFileSync(join(badPart, "manifest.json"), JSON.stringify({ multilang_unpinned: true }));
      expect(() => checkMultiLangPartManifest(badPart)).toThrow(/multilang_unpinned/);

      // 4. Embedded payload_digests in a v2 task-set manifest bind Profile.payloadPins and plan.inputs['week:multilang_payload_pins_sha256']
      const embeddedManifestPath = join(tmp, "embedded-v2.json");
      const baseV2 = JSON.parse(readFileSync(join(REPO, CHANGE9, "task-set-v2.json"), "utf8"));
      const allDigests: Record<string, string> = {};
      for (const id of [...baseV2.run, ...baseV2.pilot]) allDigests[id] = exportedDoc.payload_digests[id] ?? ("sha256:" + "a".repeat(64));
      writeFileSync(embeddedManifestPath, JSON.stringify({ ...baseV2, payload_digests: allDigests }, null, 2) + "\n");
      const embeddedSha = sha256File(embeddedManifestPath);
      const prof = profileFor("ws-2026-12-11-1", makeWeek({ task_set: "v2", task_set_file: embeddedManifestPath, task_set_sha256: embeddedSha }));
      expect(prof.payloadPins).toEqual({ file: embeddedManifestPath, sha256: embeddedSha });
      const planInputs: Record<string, string> = {};
      prof.parts("ws-2026-12-11-1", () => "", planInputs);
      expect(planInputs["week:multilang_payload_pins_sha256"]).toBe(embeddedSha);

      // 5. Pinned prepare-run on homogeneous /testbed/repo batch sets repo_dir="/testbed/repo"
      const runPinned = join(tmp, "run-pinned");
      const rPinned = spawnSync(
        process.execPath,
        [join(REPO, "quick/laneb/runner/prepare-run.ts"), runPinned, "w50-pinned", "claude-opus-5-5", "w50stub", armDir, "1", "1"],
        {
          cwd: REPO,
          encoding: "utf8",
          env: {
            ...process.env,
            TASK_SET: "swerebench-multilang",
            SWEREBENCH_MULTILANG: srcRoot,
            TASKS: tasks[0]!,
            ALLOW_UNREGISTERED_ARMS: "1",
            MULTILANG_PAYLOAD_PINS: pinsFile,
            MULTILANG_PAYLOAD_PINS_SHA256: pinsSha,
          },
        },
      );
      if (rPinned.status !== 0) throw new Error("prepare-run pinned failed: " + rPinned.stderr + rPinned.stdout);
      const jobSingle = JSON.parse(readFileSync(join(runPinned, "job.json"), "utf8"));
      const manifestSingle = JSON.parse(readFileSync(join(runPinned, "manifest.json"), "utf8"));
      expect(jobSingle.agents[0].kwargs.repo_dir).toBe("/testbed/repo");
      expect(manifestSingle.multilang_payload_pins_sha256).toBe(pinsSha);

      // 4. Re-generating unit.json with a changed instruction (same container digest!) is caught by MULTILANG_PAYLOAD_PINS
      makeSmUnitFixture(srcRoot, pool.get(tasks[0]!)!, { repoDir: "/testbed/repo", workDir: "/testbed/repo", instruction: "Changed prompt\n" });
      const rTamperedPin = spawnSync(
        process.execPath,
        [join(REPO, "quick/laneb/runner/prepare-run.ts"), join(tmp, "run-tampered"), "w50-tampered", "claude-opus-5-5", "w50stub", armDir, "1", "1"],
        {
          cwd: REPO,
          encoding: "utf8",
          env: {
            ...process.env,
            TASK_SET: "swerebench-multilang",
            SWEREBENCH_MULTILANG: srcRoot,
            TASKS: tasks[0]!,
            ALLOW_UNREGISTERED_ARMS: "1",
            MULTILANG_PAYLOAD_PINS: pinsFile,
            MULTILANG_PAYLOAD_PINS_SHA256: pinsSha,
          },
        },
      );
      expect(rTamperedPin.status).not.toBe(0);
      expect(rTamperedPin.stderr).toContain("canonical payload digest");

      // 5. laneb_weekly_immunity.py patch export script exports from /testbed/repo via marker, fails non-zero on missing git dir, and read.ts classifies failed patch export as infra
      const pyTest = spawnSync(
        "python3",
        [
          "-c",
          [
            "import pathlib, subprocess, sys, tempfile",
            "sys.path.insert(0, 'quick/laneb/runner/agent')",
            "import laneb_weekly_immunity as m",
            "s_auto = m.weekly_export_patch_script('auto')",
            "assert 'set -e' in s_auto and '/etc/laneb-repo-dir' in s_auto and '/testbed/repo' in s_auto",
            "s_repo = m.weekly_export_patch_script('/testbed/repo')",
            "assert '/testbed/repo' in s_repo and 'exit 2' in s_repo",
            "assert m.patch_export_failure({'patch': {'event': 'patch', 'rc': 2, 'stderr': 'missing'}}) is not None",
            "assert m.patch_export_failure({'patch': {'event': 'patch', 'error': 'boom'}}) == 'boom'",
            "assert m.patch_export_failure({'patch': {'event': 'patch', 'rc': 0, 'bytes': '12'}}) is None",
            "assert m.patch_export_failure({'patch': {'event': 'patch', 'skipped': 'container state'}}) is None",
            "with tempfile.TemporaryDirectory() as td:",
            "    base = pathlib.Path(td)",
            "    repo = base / 'testbed' / 'repo'",
            "    repo.mkdir(parents=True)",
            "    env = {'PATH': '/usr/bin:/bin', 'GIT_AUTHOR_NAME': 't', 'GIT_AUTHOR_EMAIL': 't@e', 'GIT_COMMITTER_NAME': 't', 'GIT_COMMITTER_EMAIL': 't@e'}",
            "    subprocess.run(['git', '-C', str(repo), 'init', '-q'], check=True, env=env)",
            "    (repo / 'f.txt').write_text('old' + chr(10))",
            "    subprocess.run(['git', '-C', str(repo), 'add', 'f.txt'], check=True, env=env)",
            "    subprocess.run(['git', '-C', str(repo), 'commit', '-q', '-m', 'base'], check=True, env=env)",
            "    marker = base / 'laneb-repo-dir'",
            "    marker.write_text(str(repo) + chr(10))",
            "    cap = subprocess.run(['sh', '-c', m.weekly_capture_base_commit_script('auto', str(marker))], capture_output=True, text=True)",
            "    assert cap.returncode == 0 and len(cap.stdout.strip()) == 40, (cap.returncode, cap.stdout, cap.stderr)",
            "    base_sha = cap.stdout.strip()",
            "    (repo / 'f.txt').write_text('new' + chr(10))",
            "    art = base / 'artifacts'",
            "    ok = subprocess.run(['sh', '-c', m.weekly_export_patch_script('auto', str(art), str(marker), base_commit=base_sha)], capture_output=True, text=True)",
            "    assert ok.returncode == 0, ok.stderr",
            "    uncommitted_patch = (art / 'model.patch').read_text()",
            "    assert '+new' in uncommitted_patch and '-old' in uncommitted_patch",
            "    # Subject commits its fix cleanly: HEAD advances, working tree is clean, export against captured base_sha must match byte-for-byte",
            "    subprocess.run(['git', '-C', str(repo), 'add', 'f.txt'], check=True, env=env)",
            "    subprocess.run(['git', '-C', str(repo), 'commit', '-q', '-m', 'agent fix'], check=True, env=env)",
            "    art2 = base / 'artifacts-committed'",
            "    ok2 = subprocess.run(['sh', '-c', m.weekly_export_patch_script('auto', str(art2), str(marker), base_commit=base_sha)], capture_output=True, text=True)",
            "    assert ok2.returncode == 0, ok2.stderr",
            "    committed_patch = (art2 / 'model.patch').read_text()",
            "    assert committed_patch == uncommitted_patch, (committed_patch, uncommitted_patch)",
            "    # Fallback to base_commit_file (/etc/laneb-base-commit) also captures committed fix",
            "    base_file = base / 'laneb-base-commit'",
            "    base_file.write_text(base_sha + chr(10))",
            "    art3 = base / 'artifacts-basefile'",
            "    ok3 = subprocess.run(['sh', '-c', m.weekly_export_patch_script('auto', str(art3), str(marker), base_commit_file=str(base_file))], capture_output=True, text=True)",
            "    assert ok3.returncode == 0, ok3.stderr",
            "    assert (art3 / 'model.patch').read_text() == uncommitted_patch",
            "    empty = base / 'not-a-repo'",
            "    empty.mkdir()",
            "    bad = subprocess.run(['sh', '-c', m.weekly_export_patch_script(str(empty), str(art), str(base / 'no-marker'))], capture_output=True, text=True)",
            "    assert bad.returncode == 2, (bad.returncode, bad.stderr)",
          ].join("\n"),
        ],
        { cwd: REPO, encoding: "utf8" },
      );
      if (pyTest.status !== 0) throw new Error("pyTest failed: " + pyTest.stderr + pyTest.stdout);

      // read.ts refuses to grade a trial whose laneb-summary.json recorded patch export failure (even if reward is 1)
      const trialDir = join(tmp, "trial-patch-fail");
      mkdirSync(join(trialDir, "evaluator"), { recursive: true });
      writeFileSync(join(trialDir, "config.json"), JSON.stringify({ agent: { name: "laneb-weekly-claude", kwargs: { arm: "candidate", upstream_model: MODELS.opus.id } }, task: { path: "/t/" + tasks[0] } }));
      writeFileSync(join(trialDir, "result.json"), JSON.stringify({ trial_name: "t-patch-fail", verifier_result: { rewards: { reward: 1 } } }));
      writeFileSync(join(trialDir, "evaluator/laneb-summary.json"), JSON.stringify({ patch: { event: "patch", rc: 2, bytes: "", stderr: "no git repo" }, session: { ok_responses: 3 } }));
      const row = claudeWeeklyRow(trialDir, { part: "p1", sessions: new Map([["t-patch-fail", [{ ok_responses: 3, spent_micros: 1000 }]]]), home: "/root" });
      expect(row?.outcome).toBe("infra");
      expect(row?.pass).toBe(false);
      expect(row?.reason).toContain("patch export failed (rc=2)");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("OpenRouter max(token_cost, provider_cost_usd) settlement floor in proxy.ts", () => {
  test("pure helpers enforce the floor on OpenRouter routes only", () => {
    expect(providerCostMicros(0.0123451)).toBe(12_346);
    expect(providerCostMicros(0)).toBe(0);
    expect(providerCostMicros(null)).toBe(0);
    expect(providerCostMicros(-1)).toBe(0);
    expect(providerCostMicros(Number.NaN)).toBe(0);

    expect(isOpenRouterRoute("openrouter", { base_url: "https://example.com" })).toBe(true);
    expect(isOpenRouterRoute("or-custom", { base_url: "https://openrouter.ai/api" })).toBe(true);
    expect(isOpenRouterRoute("or-sub", { base_url: "https://api.openrouter.ai/v1" })).toBe(true);
    expect(isOpenRouterRoute("anthropic", { base_url: "https://api.anthropic.com" })).toBe(false);
    expect(isOpenRouterRoute("openai", { base_url: "https://api.openai.com" })).toBe(false);

    const price: Price = { input: 1, output: 5, cache_write_5m: 1, cache_write_1h: 1, cache_read: 0.1 };
    const u = { input_tokens: 500, output_tokens: 100, cache_creation_input_tokens: 0, cache_creation_1h_input_tokens: 0, cache_read_input_tokens: 0 };
    expect(settledCostMicros(u, { price_per_mtok: price }, 0.05, true)).toBe(50_000);
    expect(settledCostMicros(u, { price_per_mtok: price }, 0.0002, true)).toBe(1_000);
    expect(settledCostMicros(u, { price_per_mtok: price }, 0.05, false)).toBe(1_000);
  });

  test("live loopback proxy settles max(token_cost, provider_cost_usd) for OpenRouter SSE, JSON, Responses, and truncated streams while leaving Anthropic untouched", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "w50-proxy-"));
    const settledCalls: { trial: string; usd_micros: number }[] = [];
    const ledger = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const body = (await req.json()) as { id: string; usd_micros?: number; meta?: { trial?: string } };
        if (url.pathname === "/reserve") return Response.json({ ok: true, id: body.id });
        if (url.pathname === "/settle") {
          settledCalls.push({ trial: String(body.meta?.trial ?? body.id), usd_micros: Number(body.usd_micros) });
          return Response.json({ ok: true });
        }
        return new Response("not found", { status: 404 });
      },
    });

    let mode = "or-sse-high";
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (mode === "or-sse-high" || mode === "or-sse-low" || mode === "anth-sse-high") {
          const cost = mode === "or-sse-low" ? 0.00001 : 0.25;
          const sse = [
            "event: message_start",
            'data: {"type":"message_start","message":{"usage":{"input_tokens":100,"output_tokens":10}}}',
            "",
            "event: message_delta",
            'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":100,"cost":' + cost + "}}",
            "",
            "event: message_stop",
            'data: {"type":"message_stop"}',
            "",
            "",
          ].join("\n");
          return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        if (mode === "or-json-high") {
          return Response.json({ id: "msg_1", usage: { input_tokens: 100, output_tokens: 50, cost: 0.12 } });
        }
        if (mode === "or-responses-high" && url.pathname.endsWith("/responses")) {
          const sse = [
            "event: response.completed",
            'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":100,"output_tokens":50,"cost":0.18}}}',
            "",
            "",
          ].join("\n");
          return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        if (mode === "or-sse-truncated-high") {
          const sse = [
            "event: message_start",
            'data: {"type":"message_start","message":{"usage":{"input_tokens":100,"output_tokens":10,"cost":0.95}}}',
            "",
            "",
          ].join("\n");
          return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        return Response.json({ error: "unexpected mode " + mode }, { status: 500 });
      },
    });

    const logPath = join(tmp, "requests.jsonl");
    const sessionsPath = join(tmp, "sessions.jsonl");
    const price: Price = { input: 1, output: 5, cache_write_5m: 1, cache_write_1h: 1, cache_read: 0.1 };
    const cfg: ProxyConfig = {
      routes: {
        openrouter: { base_url: "http://127.0.0.1:" + upstream.port, key_env: "W50_TEST_OR_KEY", auth: "bearer", count_tokens: "estimate" },
        anthropic: { base_url: "http://127.0.0.1:" + upstream.port, key_env: "W50_TEST_ANTH_KEY", auth: "x-api-key", count_tokens: "estimate" },
      },
      models: {
        "google/gemini-4-neon": { route: "openrouter", upstream_model: "google/gemini-4-neon-20261118", price_per_mtok: price, output_cap_tokens: 1000 },
        "claude-opus-5-5": { route: "anthropic", upstream_model: "claude-opus-5-5", price_per_mtok: price },
      },
    };
    const px = startProxy({
      config: cfg,
      dataHost: "127.0.0.1",
      dataPort: 0,
      controlPort: 0,
      logPath,
      sessionsPath,
      ledgerUrl: "http://127.0.0.1:" + ledger.port,
      globalCapMicros: 10_000_000,
      env: { W50_TEST_OR_KEY: "sk-or-test", W50_TEST_ANTH_KEY: "sk-ant-test" },
    });
    try {
      const open = async (trial: string, model: string, cap_usd = 0.5) => {
        const res = await fetch("http://127.0.0.1:" + px.control.port + "/sessions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ trial, model, cap_usd }),
        });
        expect(res.status).toBe(200);
        return (await res.json()) as { id: string; token: string };
      };
      const close = async (id: string) => {
        const res = await fetch("http://127.0.0.1:" + px.control.port + "/sessions/" + id + "/close", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: "done" }),
        });
        expect(res.status).toBe(200);
      };
      const callMsg = (token: string, model: string, stream: boolean, path = "/v1/messages") =>
        fetch("http://127.0.0.1:" + px.data.port + path, {
          method: "POST",
          headers: path.endsWith("/responses")
            ? { "content-type": "application/json", authorization: "Bearer " + token }
            : { "content-type": "application/json", "x-api-key": token },
          body: JSON.stringify(
            path.endsWith("/responses")
              ? { model, max_output_tokens: 200, stream, input: "hi" }
              : { model, max_tokens: 200, stream, messages: [{ role: "user", content: "hi" }] },
          ),
        });

      mode = "or-sse-high";
      const sA = await open("t-or-high", "google/gemini-4-neon");
      expect((await (await callMsg(sA.token, "google/gemini-4-neon", true)).text()).length).toBeGreaterThan(0);
      await close(sA.id);

      mode = "or-sse-low";
      const sB = await open("t-or-low", "google/gemini-4-neon");
      expect((await (await callMsg(sB.token, "google/gemini-4-neon", true)).text()).length).toBeGreaterThan(0);
      await close(sB.id);

      mode = "or-json-high";
      const sC = await open("t-or-json", "google/gemini-4-neon");
      expect((await (await callMsg(sC.token, "google/gemini-4-neon", false)).text()).length).toBeGreaterThan(0);
      await close(sC.id);

      mode = "or-responses-high";
      const sD = await open("t-or-resp", "google/gemini-4-neon");
      expect((await (await callMsg(sD.token, "google/gemini-4-neon", true, "/v1/responses")).text()).length).toBeGreaterThan(0);
      await close(sD.id);

      // Case E: OpenRouter truncated SSE stream with provider_cost ($0.95 = 950_000) > cap ($0.50) -> next request refused (400 session_cap)
      mode = "or-sse-truncated-high";
      const sE = await open("t-or-trunc", "google/gemini-4-neon");
      expect((await (await callMsg(sE.token, "google/gemini-4-neon", true)).text()).length).toBeGreaterThan(0);
      const rCap = await callMsg(sE.token, "google/gemini-4-neon", true);
      expect(rCap.status).toBe(400);
      expect(await rCap.text()).toContain("session budget exhausted");
      await close(sE.id);

      mode = "anth-sse-high";
      const sF = await open("t-anth", "claude-opus-5-5");
      expect((await (await callMsg(sF.token, "claude-opus-5-5", true)).text()).length).toBeGreaterThan(0);
      await close(sF.id);

      const settledByTrial = Object.fromEntries(settledCalls.map((x) => [x.trial, x.usd_micros]));
      expect(settledByTrial["t-or-high"]).toBe(250_000);
      expect(settledByTrial["t-or-low"]).toBe(600);
      expect(settledByTrial["t-or-json"]).toBe(120_000);
      expect(settledByTrial["t-or-resp"]).toBe(180_000);
      expect(settledByTrial["t-or-trunc"]).toBe(950_000);
      expect(settledByTrial["t-anth"]).toBe(600);

      const meterRows = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((r) => r.event === "request");
      const byTrial = (trial: string) => meterRows.find((r) => r.trial === trial)!;
      expect(byTrial("t-or-high").cost_micros).toBe(250_000);
      expect(byTrial("t-or-high").token_cost_micros).toBe(600);
      expect(byTrial("t-or-high").provider_cost_micros).toBe(250_000);
      expect(byTrial("t-or-high").provider_cost_usd).toBe(0.25);
      expect(byTrial("t-or-low").cost_micros).toBe(600);
      expect(byTrial("t-or-low").provider_cost_micros).toBe(10);
      expect(byTrial("t-anth").cost_micros).toBe(600);
      expect(byTrial("t-anth").provider_cost_micros).toBeUndefined();
    } finally {
      await px.stop();
      upstream.stop(true);
      ledger.stop(true);
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("PR #529 Pass-2 deferred guards and v2 end-to-end pipeline", () => {
  test("loadTaskSetFile accepts real tb2 and swerebench-r3a4 _interface task ids and enforces max_dropped <= run.length - 3", () => {
    const tmp = mkdtempSync(join(tmpdir(), "w50-taskset-guards-"));
    try {
      const tb2Doc = JSON.parse(readFileSync(join(REPO, "quick/laneb/tasks/tasks.json"), "utf8")) as { main: { task_id: string }[] };
      const tb2Run = tb2Doc.main.slice(0, 12).map((x) => x.task_id);
      const tb2Pilot = tb2Doc.main.slice(12, 15).map((x) => x.task_id);
      const tb2Path = join(tmp, "tb2.json");
      writeFileSync(
        tb2Path,
        JSON.stringify({
          schema: 1,
          id: "v2",
          record: "v2",
          harness_task_set: "tb2",
          area: "tb2-test",
          run: tb2Run,
          pilot: tb2Pilot,
          parts: 3,
          look_tasks: 6,
          mdd_points: 10,
          max_dropped: 9,
          max_ungraded: { candidate: 3, stable: 3, none: 3 },
        }),
      );
      const tb2Loaded = loadTaskSetFile(tb2Path, "v2");
      expect(tb2Loaded.run).toEqual(tb2Run);
      expect(tb2Loaded.maxDropped).toBe(9);

      const badDropPath = join(tmp, "tb2-bad-drop.json");
      writeFileSync(
        badDropPath,
        JSON.stringify({
          schema: 1,
          id: "v2",
          record: "v2",
          harness_task_set: "tb2",
          area: "tb2-test",
          run: tb2Run,
          pilot: tb2Pilot,
          parts: 3,
          look_tasks: 6,
          mdd_points: 10,
          max_dropped: 10,
          max_ungraded: { candidate: 3, stable: 3, none: 3 },
        }),
      );
      expect(() => loadTaskSetFile(badDropPath, "v2")).toThrow(/at least 3 tasks must remain/);

      const r3a4Doc = JSON.parse(readFileSync(join(REPO, "quick/laneb/tasks/swerebench-r3a4.json"), "utf8")) as { tasks: { task_id: string }[] };
      const ifaceIds = r3a4Doc.tasks.map((x) => x.task_id).filter((id) => id.endsWith("_interface"));
      expect(ifaceIds.length).toBeGreaterThan(0);
      const r3a4Run = [ifaceIds[0]!, ...r3a4Doc.tasks.map((x) => x.task_id).filter((id) => id !== ifaceIds[0]).slice(0, 11)];
      const r3a4Pilot = r3a4Doc.tasks.map((x) => x.task_id).filter((id) => !r3a4Run.includes(id)).slice(0, 3);
      const r3a4Path = join(tmp, "r3a4-iface.json");
      writeFileSync(
        r3a4Path,
        JSON.stringify({
          schema: 1,
          id: "v2",
          record: "v2",
          harness_task_set: "swerebench-r3a4",
          area: "python-bugfix",
          run: r3a4Run,
          pilot: r3a4Pilot,
          parts: 3,
          look_tasks: 6,
          mdd_points: 10,
          max_dropped: 2,
          max_ungraded: { candidate: 3, stable: 3, none: 3 },
        }),
      );
      const r3a4Loaded = loadTaskSetFile(r3a4Path, "v2");
      expect(r3a4Loaded.run[0]).toBe(ifaceIds[0]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("reading() enforces explicit Sol effort on high-effort weeks, keeps historical low weeks compatible, and omits vs_none when 0 baseline pairs exist", () => {
    const spec = pinnedV2TaskSet();
    const mkRows = (solEffortField: string | undefined, includeNone: boolean): WeeklyRow[] => {
      const rows: WeeklyRow[] = [];
      let i = 0;
      for (const task of spec.run) {
        for (const wing of ["opus", "sol"] as const) {
          for (const arm of ["candidate", "stable", "none"] as const) {
            const reps = arm === "none" ? 1 : 3;
            for (let k = 0; k < reps; k++) {
              const isUngradedNone = !includeNone && arm === "none";
              rows.push(
                makeWeeklyRow({
                  trial: "tr-" + ++i,
                  task,
                  wing,
                  arm,
                  outcome: isUngradedNone ? "infra" : "graded",
                  pass: true,
                  effort: wing === "sol" && !isUngradedNone ? solEffortField : undefined,
                }),
              );
            }
          }
        }
      }
      return rows;
    };

    const baseOpts = { run: spec.run, dropped: [], seed: weekSeed("2026-12-11"), taskSet: spec, incomplete: [], flags: [], stoppedAt: null as null };

    const missingHigh = reading({ ...baseOpts, rows: mkRows(undefined, true), model: "sol", expectedEffort: "high" });
    expect(missingHigh.verdict).toBe("INCOMPLETE");
    expect(missingHigh.incomplete_reason).toContain("missing a verified effort field");

    const opusRead = reading({ ...baseOpts, rows: mkRows("high", true), model: "opus" });
    const solRead = reading({ ...baseOpts, rows: mkRows("high", true), model: "sol", expectedEffort: "high" });
    expect(opusRead.verdict).toBe("NO_CHANGE");
    expect(solRead.verdict).toBe("NO_CHANGE");
    expect(opusRead.stat.tasks).toBe(120);
    expect(solRead.stat.tasks).toBe(120);
    expect(opusRead.strata.length).toBe(8);

    const histLow = reading({ ...baseOpts, rows: mkRows(undefined, true), model: "sol", expectedEffort: "low" });
    expect(histLow.verdict).toBe("NO_CHANGE");

    const specZeroNone = { ...spec, maxUngraded: { candidate: 36, stable: 36, none: 120 } };
    const zeroRows = mkRows("high", false);
    const opusZero = reading({ ...baseOpts, taskSet: specZeroNone, rows: zeroRows, model: "opus" });
    const solZero = reading({ ...baseOpts, taskSet: specZeroNone, rows: zeroRows, model: "sol", expectedEffort: "high" });
    expect(opusZero.verdict).toBe("NO_CHANGE");
    expect(opusZero.none.pairs).toBe(0);
    expect(opusZero.flags.some((f) => f.includes("candidate minus none"))).toBe(false);

    const w = makeWeek({ task_set: "v2", task_set_file: CHANGE9 + "/task-set-v2.json", task_set_sha256: spec.sha256 });
    const rec = weekRecord(
      [
        { model: "opus", r: opusZero },
        { model: "sol", r: solZero },
      ],
      recordInput(w, "pass", specZeroNone).input,
    );
    expect("vs_none" in rec.models[modelOf("opus", 1).id]!).toBe(false);
    expect("vs_none" in rec.models[modelOf("sol", 1).id]!).toBe(false);
  });

  test("profileFor threads week-bound sol_effort into attempt2.owed() using recorded Codex 0.170.0 rollout", () => {
    const tmp = mkdtempSync(join(tmpdir(), "w50-owed-"));
    try {
      // Recorded Codex 0.170.0 low-effort rollout fixture:
      // Part s1-1 has Trial A (graded low-effort, absent from sessions.jsonl -> opened_at=null) and
      // Trial B (never started -> no model response), while s1-1-relaunch ran 1 replacement.
      // Under effort="low" (historical week), Trial A is graded so relaunch replaces Trial B -> 0 owed.
      // Under effort="high" (W50 week), Trial A is misclassified as infra and consumes the relaunch slot -> 1 owed (Trial B).
      const FX = join(import.meta.dir, "../scoring/fixtures/codex/sub");
      const part1 = join(tmp, "s1-1");
      const partRelaunch = join(tmp, "s1-1-relaunch");

      const writeTrial = (base: string, trialName: string, responded: boolean) => {
        const trialDir = join(base, "pulled/jobs/job1", trialName);
        const ev = join(trialDir, "evaluator");
        const rolloutDir = join(ev, "codex-sessions/2026/11/21");
        mkdirSync(join(trialDir, "artifacts/logs/artifacts"), { recursive: true });
        mkdirSync(rolloutDir, { recursive: true });
        mkdirSync(join(base, "pulled/out"), { recursive: true });
        writeFileSync(
          join(trialDir, "config.json"),
          JSON.stringify({
            task: { path: "tasks/t1" },
            agent: { name: "laneb-weekly-codex", kwargs: { arm: "cx-candidate", upstream_model: MODELS.sol.id } },
          }),
        );
        writeFileSync(join(trialDir, "result.json"), JSON.stringify({ trial_name: trialName, verifier_result: responded ? { rewards: { reward: 1 } } : {} }));
        writeFileSync(join(ev, "laneb-summary.json"), JSON.stringify({ session: { ok_responses: responded ? 1 : 0, usage: { input_tokens: 10, output_tokens: 5 } } }));
        writeFileSync(join(trialDir, "artifacts/logs/artifacts/model.patch"), readFileSync(join(FX, "final.patch"), "utf8"));
        if (responded) {
          for (const f of readdirSync(join(FX, "codex-sessions/2026/11/21"))) {
            writeFileSync(join(rolloutDir, f), readFileSync(join(FX, "codex-sessions/2026/11/21", f), "utf8"));
          }
        }
      };

      writeTrial(part1, "t1__a", true);
      writeTrial(part1, "t1__b", false);
      writeFileSync(join(part1, "pulled/out/proxy-sessions.jsonl"), "");
      writeFileSync(
        join(part1, "pulled/out/proxy-requests.jsonl"),
        JSON.stringify({ event: "request", wire: "responses", trial: "t1__a", status: 200, reasoning_effort: "low" }) + "\n",
      );

      writeTrial(partRelaunch, "t1__r", true);
      writeFileSync(join(partRelaunch, "pulled/out/proxy-sessions.jsonl"), JSON.stringify({ trial: "t1__r", ok_responses: 1, spent_micros: 1000, opened_at: "2026-12-11T12:05:00Z" }) + "\n");
      writeFileSync(
        join(partRelaunch, "pulled/out/proxy-requests.jsonl"),
        JSON.stringify({ event: "request", wire: "responses", trial: "t1__r", status: 200, reasoning_effort: "low" }) + "\n",
      );

      // Verify buildWeeklyTable classifies Trial A as graded at low and infra at high
      const lowRows = buildWeeklyTable({ jobs: [{ dir: join(part1, "pulled/jobs/job1"), part: "s1-1" }], sessions: [], expectedEffort: "low" });
      const highRows = buildWeeklyTable({ jobs: [{ dir: join(part1, "pulled/jobs/job1"), part: "s1-1" }], sessions: [], expectedEffort: "high" });
      expect(lowRows.find((r) => r.trial === "t1__a")?.outcome).toBe("graded");
      expect(lowRows.find((r) => r.trial === "t1__a")?.effort).toBe("low");
      expect(highRows.find((r) => r.trial === "t1__a")?.outcome).toBe("infra");

      const histWeek = makeWeek({ date: "2026-12-04", sol_effort: undefined });
      const highWeek = makeWeek({ date: "2026-12-11", sol_effort: "high" });
      const histProf = profileFor("ws-2026-12-04-sol-1", histWeek);
      const highProf = profileFor("ws-2026-12-11-sol-1", highWeek);
      const runArg = [{ part: "s1-1", dir: join(part1, "pulled") }, { part: "s1-1-relaunch", dir: join(partRelaunch, "pulled") }];

      expect(owed(runArg, "low").owed).toEqual([]);
      expect(owed(runArg, "high").owed.length).toBe(1);
      expect(histProf.attempt2!.owed(runArg).owed).toEqual([]);
      expect(highProf.attempt2!.owed(runArg).owed.length).toBe(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("tableGate blocks look() on missing/wrong Sol effort and table --week refuses conflicting expectedEffort", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "w50-cli-guards-"));
    try {
      const W = join(tmp, "week");
      mkdirSync(W, { recursive: true });
      const spec = pinnedV2TaskSet();
      const tars = { candidate: NONE_TAR_SHA256, stable: NONE_TAR_SHA256, none: NONE_TAR_SHA256 };
      writeFileSync(join(W, "task-set.json"), readFileSync(join(REPO, CHANGE9, "task-set-v2.json")));
      const lookPinsSha = "a".repeat(64);
      const week = makeWeek({
        task_set: "v2",
        task_set_file: "task-set.json",
        task_set_sha256: spec.sha256,
        multilang_payload_pins_sha256: lookPinsSha,
        contamination: {},
        contamination_searched: ["candidate", "stable", "cx-candidate", "cx-stable"],
        arms: { pass: true, tars },
        sol: { arms: { pass: true, tars }, smoke: null, look: null },
      });
      writeFileSync(join(W, "week.json"), JSON.stringify(week, null, 2));

      let i = 0;
      const rows: WeeklyRow[] = spec.run.slice(0, spec.lookTasks).flatMap((task) => [
        ...([0, 1, 2].map(() => makeWeeklyRow({ trial: "tr-" + ++i, task, wing: "opus", arm: "candidate", payload_pins_sha256: lookPinsSha }))),
        ...([0, 1, 2].map(() => makeWeeklyRow({ trial: "tr-" + ++i, task, wing: "opus", arm: "stable", payload_pins_sha256: lookPinsSha }))),
        ...([0, 1, 2].map(() => makeWeeklyRow({ trial: "tr-" + ++i, task, wing: "sol", arm: "candidate", effort: undefined, payload_pins_sha256: lookPinsSha }))),
        ...([0, 1, 2].map(() => makeWeeklyRow({ trial: "tr-" + ++i, task, wing: "sol", arm: "stable", effort: "high", payload_pins_sha256: lookPinsSha }))),
      ]);
      const badTable = join(tmp, "bad-table.jsonl");
      writeFileSync(badTable, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
      expect(await weeklyMain(["look", badTable, W])).toBe(2);

      const goodTable = join(tmp, "good-table.jsonl");
      writeFileSync(
        goodTable,
        rows.map((r) => JSON.stringify(r.wing === "sol" ? { ...r, effort: "high" } : r)).join("\n") + "\n",
      );
      expect(await weeklyMain(["look", goodTable, W])).toBe(0);

      // table --week refuses conflicting expectedEffort (both flag orders)
      const cfgConflict = join(tmp, "cfg-conflict.json");
      writeFileSync(cfgConflict, JSON.stringify({ jobs: [], sessions: [], expectedEffort: "low" }));
      expect(await weeklyMain(["table", cfgConflict, join(tmp, "out1.jsonl"), "--week", W])).toBe(2);
      expect(await weeklyMain(["table", "--week", W, cfgConflict, join(tmp, "out2.jsonl")])).toBe(2);

      // table --week accepts omitted expectedEffort
      const cfgOk = join(tmp, "cfg-ok.json");
      writeFileSync(cfgOk, JSON.stringify({ jobs: [], sessions: [] }));
      expect(await weeklyMain(["table", "--week", W, cfgOk, join(tmp, "out3.jsonl")])).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("pilot-report --work cross-checks plan.inputs['week:task_set_sha256'] when pilot-task-set.json is absent or tampered", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "w50-pilot-work-"));
    const weeklyManifestDir = join(REPO, "quick/laneb/arms/manifests/weekly");
    const createdManifestDir = !existsSync(weeklyManifestDir);
    const createdFiles: string[] = [];
    try {
      const spec = pinnedV2TaskSet();
      const pilotPinsSha = "a".repeat(64);
      const pilotWork = join(tmp, "pilot-work");
      mkdirSync(pilotWork, { recursive: true });
      writeFileSync(
        join(pilotWork, "plan.json"),
        JSON.stringify({
          schema: 1,
          item: "weekly-pilot",
          run_id: "pilot-run-ts-check",
          task_set: "swerebench-multilang",
          parts: [{ name: "pilot" }],
          inputs: {
            "week:task_set": "v2",
            "week:task_set_sha256": spec.sha256,
            "week:multilang_payload_pins_sha256": pilotPinsSha,
          },
        }),
      );

      mkdirSync(weeklyManifestDir, { recursive: true });
      const stubShas = { candidate: "c".repeat(64), stable: "s".repeat(64), none: NONE_TAR_SHA256 } as const;
      const shaByArm: Record<"candidate" | "stable" | "none", string> = { ...stubShas };
      for (const arm of ["candidate", "stable", "none"] as const) {
        const f = join(weeklyManifestDir, arm + ".json");
        if (existsSync(f)) {
          shaByArm[arm] = JSON.parse(readFileSync(f, "utf8")).tar.sha256;
        } else {
          writeFileSync(f, JSON.stringify({ arm, tar: { sha256: stubShas[arm] } }) + "\n");
          createdFiles.push(f);
        }
      }

      let i = 0;
      const pilotRows: WeeklyRow[] = spec.pilot.flatMap((task) =>
        (["candidate", "stable", "none"] as const).map((arm) =>
          ({ ...makeWeeklyRow({ trial: "pt-" + ++i, task, wing: "opus", arm, tar_sha256: shaByArm[arm], part: "pilot", run_id: "pilot-run-ts-check", payload_pins_sha256: pilotPinsSha }), model: MODELS.opus.id }),
        ),
      );
      const pilotTable = join(tmp, "pilot-table.jsonl");
      writeFileSync(pilotTable, pilotRows.map((r) => JSON.stringify(r)).join("\n") + "\n");

      // Missing pilot-task-set.json + default v1 -> refused because plan.json says v2
      expect(await weeklyMain(["pilot-report", pilotTable, "--work", pilotWork])).toBe(2);

      // Missing pilot-task-set.json + explicit v2 with DIFFERENT sha256 -> refused
      const otherManifest = join(tmp, "other-v2.json");
      const raw = JSON.parse(readFileSync(join(REPO, CHANGE9, "task-set-v2.json"), "utf8"));
      raw.mdd_points = 5.8;
      writeFileSync(otherManifest, JSON.stringify(raw, null, 2));
      expect(await weeklyMain(["pilot-report", pilotTable, "--work", pilotWork, "--task-set", "v2", "--task-set-file", otherManifest])).toBe(2);

      // Missing pilot-task-set.json + matching manifest -> passes!
      expect(await weeklyMain(["pilot-report", pilotTable, "--work", pilotWork, "--task-set", "v2", "--task-set-file", join(REPO, CHANGE9, "task-set-v2.json")])).toBe(0);

      // Tampered pilot-task-set.json -> refused against plan.json's week:task_set_sha256
      writeFileSync(join(pilotWork, "pilot-task-set.json"), JSON.stringify({ task_set: "v2", task_set_file: "task-set.json", task_set_sha256: sha256File(otherManifest) }));
      writeFileSync(join(pilotWork, "task-set.json"), readFileSync(otherManifest));
      expect(await weeklyMain(["pilot-report", pilotTable, "--work", pilotWork])).toBe(2);

      // Direct pilotCheck on the 3 pinned v2 pilot tasks also passes
      expect(pilotCheck(pilotRows, shaByArm, spec.pilot, "opus").failed).toEqual([]);
    } finally {
      for (const f of createdFiles) rmSync(f, { force: true });
      if (createdManifestDir) rmSync(weeklyManifestDir, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("weekly report CLI renders vs none n/a on 0 baseline pairs and profileFor wires swerebench-multilang for v2 weeks", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "w50-report-e2e-"));
    try {
      const spec = pinnedV2TaskSet();
      const customManifest = join(tmp, "v2-zero-none.json");
      const raw = JSON.parse(readFileSync(join(REPO, CHANGE9, "task-set-v2.json"), "utf8"));
      raw.max_ungraded = { candidate: 36, stable: 36, none: 120 };
      writeFileSync(customManifest, JSON.stringify(raw, null, 2));
      const customSha = sha256File(customManifest);

      const W = join(tmp, "week");
      const out = join(tmp, "out");
      mkdirSync(W, { recursive: true });
      const tars = { candidate: NONE_TAR_SHA256, stable: NONE_TAR_SHA256, none: NONE_TAR_SHA256 };
      writeFileSync(join(W, "task-set.json"), readFileSync(customManifest));
      // Freeze external payload pins in week.json: profileFor must fail closed without them (even if env vars are set)
      const unpinnedWeek = makeWeek({
        task_set: "v2",
        task_set_file: "task-set.json",
        task_set_sha256: customSha,
      });
      const prevPinsSha = process.env.MULTILANG_PAYLOAD_PINS_SHA256;
      process.env.MULTILANG_PAYLOAD_PINS_SHA256 = "f".repeat(64);
      try {
        expect(() => profileFor("ws-2026-12-11-1", unpinnedWeek, REPO, W)).toThrow(/E_WEEKLY_PIN.*--multilang-payload-pins/);
      } finally {
        if (prevPinsSha === undefined) delete process.env.MULTILANG_PAYLOAD_PINS_SHA256;
        else process.env.MULTILANG_PAYLOAD_PINS_SHA256 = prevPinsSha;
      }

      const frozenPinsPath = join(W, "multilang-payload-pins.json");
      const pinMap: Record<string, string> = {};
      for (const id of [...spec.run, ...spec.pilot]) pinMap[id] = "sha256:" + "b".repeat(64);
      writeFileSync(frozenPinsPath, JSON.stringify({ schema: 1, payload_digests: pinMap }, null, 2) + "\n");
      const frozenPinsSha = sha256File(frozenPinsPath);

      const week = makeWeek({
        task_set: "v2",
        task_set_file: "task-set.json",
        task_set_sha256: customSha,
        multilang_payload_pins_file: "multilang-payload-pins.json",
        multilang_payload_pins_sha256: frozenPinsSha,
        contamination: {},
        contamination_searched: ["candidate", "stable", "cx-candidate", "cx-stable"],
        arms: { pass: true, tars },
        smoke: { rig: [], flag: null, detail: [] },
        look: { stop: null, at: "2026-12-11T13:00:00Z", rows: "look-rows.jsonl", rows_sha256: "0".repeat(64) },
        sol: { arms: { pass: true, tars }, smoke: { rig: [], flag: null, detail: [] }, look: { stop: null, at: "2026-12-11T13:00:00Z", rows: "look-rows-sol.jsonl", rows_sha256: "0".repeat(64) } },
      });
      writeFileSync(join(W, "week.json"), JSON.stringify(week, null, 2));

      // profileFor wires swerebench-multilang and binds the EXACT same frozen payload pin sha across parts and models
      const opusProf = profileFor("ws-2026-12-11-1", week, REPO, W);
      const solProf = profileFor("ws-2026-12-11-sol-2", week, REPO, W);
      expect(opusProf.items["ws-2026-12-11-1"]!.taskSet).toBe("swerebench-multilang");
      expect(opusProf.payloadPins).toEqual({ file: frozenPinsPath, sha256: frozenPinsSha });
      expect(solProf.payloadPins).toEqual({ file: frozenPinsPath, sha256: frozenPinsSha });
      const inputs: Record<string, string> = {};
      opusProf.parts("ws-2026-12-11-1", (f) => f.sha256, inputs);
      expect(inputs["week:task_set"]).toBe("v2");
      expect(inputs["week:task_set_sha256"]).toBe(customSha);
      expect(inputs["week:multilang_payload_pins_sha256"]).toBe(frozenPinsSha);

      // planPinsGate accepts matching frozen pin and refuses missing or drifted pin sha
      expect(planPinsGate({ task_set: "swerebench-multilang", inputs }, week, W)).toEqual([]);
      expect(planPinsGate({ task_set: "swerebench-multilang", inputs: {} }, week, W).length).toBeGreaterThan(0);
      expect(planPinsGate({ task_set: "swerebench-multilang", inputs: { "week:multilang_payload_pins_sha256": "0".repeat(64) } }, week, W)[0]).toContain("not week.json's frozen");

      // resolveMultiLangPins rejects mismatched sha on archived file
      expect(() => resolveMultiLangPins(spec, { ...week, multilang_payload_pins_sha256: "0".repeat(64) }, W)).toThrow(/has sha256/);

      // pilot-report --work --week refuses mismatched or missing pilot payload pins and passes when frozen pin matches
      const pilotWork = join(tmp, "pilot-pins-work");
      mkdirSync(pilotWork, { recursive: true });
      writeFileSync(join(pilotWork, "task-set.json"), readFileSync(customManifest));
      writeFileSync(join(pilotWork, "multilang-payload-pins.json"), readFileSync(frozenPinsPath));
      writeFileSync(join(pilotWork, "pilot-task-set.json"), JSON.stringify({ task_set: "v2", task_set_file: "task-set.json", task_set_sha256: customSha, multilang_payload_pins_file: "multilang-payload-pins.json", multilang_payload_pins_sha256: frozenPinsSha }));
      writeFileSync(join(pilotWork, "plan.json"), JSON.stringify({ item: "weekly-pilot", task_set: "swerebench-multilang", inputs: { "week:task_set": "v2", "week:task_set_sha256": customSha, "week:multilang_payload_pins_sha256": "0".repeat(64) } }));
      const emptyPilotRows = join(tmp, "pilot-empty.jsonl");
      writeFileSync(emptyPilotRows, "");
      expect(await weeklyMain(["pilot-report", emptyPilotRows, "--work", pilotWork])).toBe(2);
      writeFileSync(join(pilotWork, "plan.json"), JSON.stringify({ item: "weekly-pilot", task_set: "swerebench-multilang", inputs: { "week:task_set": "v2", "week:task_set_sha256": customSha, "week:multilang_payload_pins_sha256": frozenPinsSha } }));
      const otherPins = join(tmp, "other-pins.json");
      writeFileSync(otherPins, JSON.stringify({ schema: 1, payload_digests: {} }) + "\n");
      expect(await weeklyMain(["pilot-report", emptyPilotRows, "--work", pilotWork, "--multilang-payload-pins", otherPins])).toBe(2);

      // Stub gstack-clone/bin/gstack-eval-plan and settled part dirs so full report passes partProblems + results_check
      mkdirSync(join(W, "gstack-clone/bin"), { recursive: true });
      writeFileSync(join(W, "gstack-clone/bin/gstack-eval-plan"), "process.exit(0);\n");
      for (const k of [1, 2, 3]) {
        mkdirSync(join(W, "p" + k), { recursive: true });
        writeFileSync(join(W, "p" + k, "plan.json"), JSON.stringify({ item: week.base + "-" + k, parts: [{ name: "s390-" + k }] }));
        writeFileSync(join(W, "p" + k, "s390-" + k + ".result.json"), JSON.stringify({ launch_exit: 0, pulled: true, cap_stop: [], loss: [] }));
        mkdirSync(join(W, "s" + k), { recursive: true });
        writeFileSync(join(W, "s" + k, "plan.json"), JSON.stringify({ item: week.base + "-sol-" + k, parts: [{ name: "sol-s390-" + k }] }));
        writeFileSync(join(W, "s" + k, "sol-s390-" + k + ".result.json"), JSON.stringify({ launch_exit: 0, pulled: true, cap_stop: [], loss: [] }));
      }

      let i = 0;
      const rows: WeeklyRow[] = spec.run.flatMap((task) =>
        (["opus", "sol"] as const).flatMap((wing) =>
          (["candidate", "stable", "none"] as const).flatMap((arm) =>
            Array.from({ length: arm === "none" ? 1 : 3 }, () =>
              makeWeeklyRow({
                trial: "rep-" + ++i,
                task,
                wing,
                arm,
                outcome: arm === "none" ? "infra" : "graded",
                pass: true,
                effort: wing === "sol" && arm !== "none" ? "high" : undefined,
                payload_pins_sha256: frozenPinsSha,
              }),
            ),
          ),
        ),
      );
      const tablePath = join(tmp, "table.jsonl");
      writeFileSync(tablePath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

      expect(await weeklyMain(["report", tablePath, W, "--out", out])).toBe(0);
      const rec = JSON.parse(readFileSync(join(out, "weekly.json"), "utf8"));
      expect(rec.verdict).toBe("NO_CHANGE");
      expect(rec.task_set).toBe("v2");
      expect("vs_none" in rec.models[modelOf("opus", 1).id]).toBe(false);
      expect("vs_none" in rec.models[modelOf("sol", 1).id]).toBe(false);
      expect(readFileSync(join(out, "report.txt"), "utf8")).toContain("n/a (0 pairs)");
      expect(readFileSync(join(out, "page-row.md"), "utf8")).toContain("vs none n/a");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("Pass-1 Astra R12 guards: absent model.patch, multi-stage Dockerfiles, pinned verifier Python, Python-free _strip_snapshot, and pilot-report --week mismatch", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "w50-p1-guards-"));
    const weeklyManifestDir = join(REPO, "quick/laneb/arms/manifests/weekly");
    const createdManifestDir = !existsSync(weeklyManifestDir);
    const createdFiles: string[] = [];
    try {
      const poolList = loadMultiLangPool(join(REPO, MULTILANG_POOL_FILE), MULTILANG_POOL_SHA256);
      const pool = new Map(poolList.map((u) => [u.id, u]));
      const spec = pinnedV2TaskSet();
      const task = pool.get(spec.pilot[0]!)!;
      const opts = {
        runtimeStages: "# runtime stage",
        runtimeCopy: "RUN echo runtime-copy\n",
        network: "allowlist" as const,
      };

      // 1. Direct apply_patch + pinned verifier Python stage (no unpinned curl uv) + Harbor tests/test.sh guard
      const srcSingle = join(tmp, "src-single");
      const imageRef = "docker.io/swerebench/multilang-" + task.language + "@" + task.digest;
      makeSmUnitFixture(srcSingle, task, {
        repoDir: "/testbed/repo",
        workDir: "/testbed/repo",
        dockerfile: [
          "# FROM comment-only-not-a-stage",
          "FROM " + imageRef,
          "WORKDIR /testbed/repo",
          "RUN <<'EOF'",
          "FROM inside-heredoc-not-a-stage",
          "EOF",
          "",
        ].join("\n"),
      });
      const destSingle = join(tmp, "out-single");
      materializeMultiLang(srcSingle, task, destSingle, opts);
      const testDf = readFileSync(join(destSingle, "tests/Dockerfile"), "utf8");
      expect(testDf).toContain("AS laneb-py-fetch");
      expect(testDf).toContain("f2d2199eb25880e07863b391cf7124e7ffa1338b0d65600dfcec117c4223a7fb");
      expect(testDf).toContain("COPY --from=laneb-py-fetch /opt/laneb/python /opt/laneb/python");
      expect(testDf).toContain("FROM inside-heredoc-not-a-stage");
      expect(testDf).not.toContain("astral.sh/uv");
      const testSh = readFileSync(join(destSingle, "tests/test.sh"), "utf8");
      expect(testSh).toContain("/opt/laneb/python/bin/python3");
      expect(testSh).not.toContain("/root/.local/bin/uv");

      // Direct apply_patch check: absent model.patch returns False; present 0-byte model.patch returns True
      const pyApply = spawnSync("python3", [
        "-c",
        [
          "import importlib.util, pathlib, sys",
          "spec = importlib.util.spec_from_file_location('grade', sys.argv[1])",
          "mod = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(mod)",
          "tmp = pathlib.Path(sys.argv[2])",
          "absent = tmp / 'missing.patch'",
          "empty = tmp / 'empty.patch'",
          "empty.write_text('')",
          "assert mod.apply_patch(tmp, absent, 'model.patch', stage=True) is False",
          "assert mod.apply_patch(tmp, empty, 'model.patch', stage=True) is True",
          "assert mod.apply_patch(tmp, absent, 'fix-tests.patch', optional=True) is True",
        ].join("\n"),
        join(destSingle, "tests/grade.py"),
        tmp,
      ], { encoding: "utf8" });
      expect(pyApply.status).toBe(0);

      // Harbor-layout tests/test.sh fails closed on absent model.patch and rejects multi-stage Dockerfiles
      const harborOkRoot = join(tmp, "harbor-ok");
      const harborTaskDir = join(harborOkRoot, task.id);
      mkdirSync(join(harborTaskDir, "environment"), { recursive: true });
      mkdirSync(join(harborTaskDir, "tests"), { recursive: true });
      mkdirSync(join(harborTaskDir, "solution"), { recursive: true });
      writeFileSync(join(harborTaskDir, "instruction.md"), "Fix it\n");
      writeFileSync(join(harborTaskDir, "task.toml"), "[agent]\ntimeout_sec = 1800\n");
      writeFileSync(join(harborTaskDir, "environment/Dockerfile"), "FROM docker.io/swerebench/base:latest\nWORKDIR /testbed/repo\n");
      writeFileSync(join(harborTaskDir, "tests/test.sh"), "#!/bin/bash\necho 1 > /logs/verifier/reward.txt\n");
      writeFileSync(join(harborTaskDir, "solution/solve.sh"), "#!/bin/bash\ntrue\n");
      const destHarborOk = join(tmp, "out-harbor-ok");
      materializeMultiLang(harborOkRoot, task, destHarborOk, opts);
      expect(readFileSync(join(destHarborOk, "tests/test.sh"), "utf8")).toContain("if [ ! -f /logs/artifacts/model.patch ]; then");

      // Multi-stage Dockerfiles fail closed in BOTH sm-unit.v1 and Harbor layouts
      const srcMultiSm = join(tmp, "src-multi-sm");
      makeSmUnitFixture(srcMultiSm, task, {
        repoDir: "/testbed/repo",
        workDir: "/testbed/repo",
        dockerfile: "FROM " + imageRef + " AS build\nRUN echo a\nFROM ubuntu:24.04\nWORKDIR /testbed/repo\n",
      });
      expect(() => materializeMultiLang(srcMultiSm, task, join(tmp, "out-multi-sm"), opts)).toThrow(/multi-stage Dockerfile/);

      const harborMultiRoot = join(tmp, "harbor-multi");
      const harborMultiDir = join(harborMultiRoot, task.id);
      mkdirSync(join(harborMultiDir, "environment"), { recursive: true });
      mkdirSync(join(harborMultiDir, "tests"), { recursive: true });
      writeFileSync(join(harborMultiDir, "instruction.md"), "Fix it\n");
      writeFileSync(join(harborMultiDir, "task.toml"), "[agent]\ntimeout_sec = 1800\n");
      writeFileSync(join(harborMultiDir, "environment/Dockerfile"), "FROM docker.io/swerebench/base:latest AS build\nFROM scratch\n");
      writeFileSync(join(harborMultiDir, "tests/test.sh"), "#!/bin/bash\necho 1 > /logs/verifier/reward.txt\n");
      expect(() => materializeMultiLang(harborMultiRoot, task, join(tmp, "out-harbor-multi"), opts)).toThrow(/multi-stage Dockerfile/);

      // 2. Python-free _strip_snapshot parity (python3 vs Python-free node-only PATH vs Python-free bun-only PATH + fail-closed empty PATH)
      const stripCheck = spawnSync("python3", [
        "-c",
        [
          "import ast, os, pathlib, shutil, subprocess, sys",
          "sys.path.insert(0, sys.argv[1])",
          "import laneb_weekly_immunity as imm",
          "hooks_src = pathlib.Path(sys.argv[1], 'laneb_hooks.py').read_text()",
          "hooks_ast = ast.parse(hooks_src)",
          "strip_py = None",
          "for node in hooks_ast.body:",
          "    if isinstance(node, ast.Assign) and any(getattr(t, 'id', None) == 'STRIP_SNAPSHOT' for t in node.targets):",
          "        strip_py = ast.literal_eval(node.value)",
          "assert isinstance(strip_py, str) and strip_py",
          "# Verify both weekly agent classes override _strip_snapshot",
          "wk_ast = ast.parse(pathlib.Path(sys.argv[1], 'laneb_weekly.py').read_text())",
          "classes = {n.name: {m.name for m in n.body if isinstance(m, ast.FunctionDef)} for n in wk_ast.body if isinstance(n, ast.ClassDef)}",
          "assert '_strip_snapshot' in classes['LanebWeeklyClaudeAgent']",
          "assert '_strip_snapshot' in classes['LanebWeeklyCodexAgent']",
          "tmp = pathlib.Path(sys.argv[2])",
          "def plant(name):",
          "    outer = tmp / name",
          "    repo = outer / 'repo'",
          "    (repo / '.git').mkdir(parents=True)",
          "    (repo / '.git' / 'CLAUDE.md').write_text('keep-git' + chr(10))",
          "    (repo / '.claude').mkdir()",
          "    (repo / '.claude' / 'settings.json').write_text('{}' + chr(10))",
          "    (repo / 'docs').mkdir()",
          "    (repo / 'docs' / 'extra.md').write_text('imported' + chr(10))",
          "    (repo / 'docs' / 'keep.md').write_text('untouched' + chr(10))",
          "    (outer / 'escape.md').write_text('outside' + chr(10))",
          "    (repo / 'CLAUDE.md').write_text('read @docs/extra.md and @../escape.md' + chr(10))",
          "    (repo / 'CLAUDE.local.md').write_text('local' + chr(10))",
          "    (repo / 'sub').mkdir()",
          "    (repo / 'sub' / 'AGENTS.md').write_text('sub agents' + chr(10))",
          "    (repo / 'sub' / 'keep.txt').write_text('ok' + chr(10))",
          "    return outer, repo",
          "def run_with_path(repo, path_env):",
          "    def exec_probe(probe, root, payload):",
          "        r = subprocess.run(['/bin/sh', '-c', probe, '_', root], input=payload, capture_output=True, env={'PATH': path_env})",
          "        return r.returncode, r.stdout.decode(), r.stderr.decode()",
          "    return imm.run_weekly_strip_snapshot(exec_probe, str(repo), strip_py)",
          "def snapshot_files(root):",
          "    return sorted(str(p.relative_to(root)) for p in root.rglob('*'))",
          "node_bin = shutil.which('node')",
          "bun_bin = sys.argv[3]",
          "py_bin = shutil.which('python3')",
          "assert node_bin and bun_bin and py_bin",
          "def make_path(name, bins):",
          "    d = tmp / ('bin-' + name)",
          "    d.mkdir()",
          "    for k, v in bins.items():",
          "        os.symlink(v, d / k)",
          "    return str(d)",
          "o_py, r_py = plant('case-py')",
          "rem_py = run_with_path(r_py, make_path('py', {'python3': py_bin}))",
          "o_node, r_node = plant('case-node')",
          "rem_node = run_with_path(r_node, make_path('node', {'node': node_bin}))",
          "o_bun, r_bun = plant('case-bun')",
          "rem_bun = run_with_path(r_bun, make_path('bun', {'bun': bun_bin}))",
          "assert rem_py == rem_node == rem_bun, (rem_py, rem_node, rem_bun)",
          "assert '.claude/' in rem_node and 'CLAUDE.md' in rem_node and 'CLAUDE.local.md' in rem_node and 'docs/extra.md' in rem_node and 'sub/AGENTS.md' in rem_node",
          "assert snapshot_files(r_py) == snapshot_files(r_node) == snapshot_files(r_bun)",
          "assert (r_node / '.git' / 'CLAUDE.md').exists() and (o_node / 'escape.md').exists() and (r_bun / 'docs' / 'keep.md').exists()",
          "_, r_none = plant('case-none')",
          "empty_bin = make_path('empty', {})",
          "failed = False",
          "try:",
          "    run_with_path(r_none, empty_bin)",
          "except RuntimeError as e:",
          "    failed = 'snapshot strip failed' in str(e)",
          "assert failed, 'expected empty PATH without python3/node/bun to fail closed'",
        ].join("\n"),
        join(REPO, "quick/laneb/runner/agent"),
        tmp,
        process.execPath,
      ], { encoding: "utf8" });
      expect(stripCheck.stderr).toBe("");
      expect(stripCheck.status).toBe(0);

      // 3. pilot-report --week unconditional v1/v2 & manifest-identity guard (two-way)
      const v1WeekDir = join(tmp, "week-v1");
      const v2WeekDir = join(tmp, "week-v2");
      const v2OtherWeekDir = join(tmp, "week-v2-other");
      mkdirSync(v1WeekDir, { recursive: true });
      mkdirSync(v2WeekDir, { recursive: true });
      mkdirSync(v2OtherWeekDir, { recursive: true });

      const v2ManifestPath = join(REPO, CHANGE9, "task-set-v2.json");
      const v2ManifestSha = sha256File(v2ManifestPath);
      const v2ManifestRaw = JSON.parse(readFileSync(v2ManifestPath, "utf8"));
      // Second distinct v2 manifest sharing the EXACT same full-pool payload pins file
      const altRun = [...v2ManifestRaw.run];
      altRun.reverse();
      const v2AltManifestPath = join(tmp, "task-set-v2-alt.json");
      writeFileSync(v2AltManifestPath, JSON.stringify({ ...v2ManifestRaw, run: altRun }, null, 2) + "\n");
      const v2AltSha = sha256File(v2AltManifestPath);
      expect(v2AltSha).not.toBe(v2ManifestSha);

      const fullPoolPinsPath = join(tmp, "full-pool-pins.json");
      const fullPoolPins: Record<string, string> = {};
      for (const u of poolList) fullPoolPins[u.id] = "sha256:" + "c".repeat(64);
      writeFileSync(fullPoolPinsPath, JSON.stringify({ schema: 1, payload_digests: fullPoolPins }, null, 2) + "\n");
      const fullPoolPinsSha = sha256File(fullPoolPinsPath);

      writeFileSync(join(v1WeekDir, "week.json"), JSON.stringify(makeWeek({ task_set: "v1" }), null, 2));
      writeFileSync(join(v2WeekDir, "task-set.json"), readFileSync(v2ManifestPath));
      writeFileSync(join(v2WeekDir, "multilang-payload-pins.json"), readFileSync(fullPoolPinsPath));
      writeFileSync(join(v2WeekDir, "week.json"), JSON.stringify(makeWeek({
        task_set: "v2",
        task_set_file: "task-set.json",
        task_set_sha256: v2ManifestSha,
        multilang_payload_pins_file: "multilang-payload-pins.json",
        multilang_payload_pins_sha256: fullPoolPinsSha,
      }), null, 2));

      writeFileSync(join(v2OtherWeekDir, "task-set.json"), readFileSync(v2AltManifestPath));
      writeFileSync(join(v2OtherWeekDir, "multilang-payload-pins.json"), readFileSync(fullPoolPinsPath));
      writeFileSync(join(v2OtherWeekDir, "week.json"), JSON.stringify(makeWeek({
        task_set: "v2",
        task_set_file: "task-set.json",
        task_set_sha256: v2AltSha,
        multilang_payload_pins_file: "multilang-payload-pins.json",
        multilang_payload_pins_sha256: fullPoolPinsSha,
      }), null, 2));

      mkdirSync(weeklyManifestDir, { recursive: true });
      const stubShas = { candidate: "c".repeat(64), stable: "s".repeat(64), none: NONE_TAR_SHA256 } as const;
      const shaByArm: Record<"candidate" | "stable" | "none", string> = { ...stubShas };
      for (const arm of ["candidate", "stable", "none"] as const) {
        const f = join(weeklyManifestDir, arm + ".json");
        if (existsSync(f)) {
          shaByArm[arm] = JSON.parse(readFileSync(f, "utf8")).tar.sha256;
        } else {
          writeFileSync(f, JSON.stringify({ arm, tar: { sha256: stubShas[arm] } }) + "\n");
          createdFiles.push(f);
        }
      }

      const v1Spec = taskSetOf({ task_set: "v1" });
      const makePilotRows = (tasks: string[], tag: string, extra: Partial<WeeklyRow> = {}) => {
        const p = join(tmp, "pilot-" + tag + ".jsonl");
        let idx = 0;
        const rows = tasks.flatMap((tid) =>
          (["candidate", "stable", "none"] as const).map((arm) => ({
            ...makeWeeklyRow({ trial: tag + "-" + ++idx, task: tid, wing: "opus", arm, outcome: "graded", pass: true, tar_sha256: shaByArm[arm] }),
            ...extra,
          })),
        );
        writeFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
        return p;
      };
      const v1PilotRows = makePilotRows(v1Spec.pilot, "v1");
      const v2PilotRowsUnbound = makePilotRows(spec.pilot, "v2-unbound");
      const v2PilotRowsNoRunId = makePilotRows(spec.pilot, "v2-norun", { payload_pins_sha256: fullPoolPinsSha });
      const v2PilotRows = makePilotRows(spec.pilot, "v2", { payload_pins_sha256: fullPoolPinsSha, run_id: "run-v2-p1" });

      const v2PilotWork = join(tmp, "pilot-work-v2");
      mkdirSync(v2PilotWork, { recursive: true });
      writeFileSync(join(v2PilotWork, "task-set.json"), readFileSync(v2ManifestPath));
      writeFileSync(join(v2PilotWork, "multilang-payload-pins.json"), readFileSync(fullPoolPinsPath));
      writeFileSync(join(v2PilotWork, "pilot-task-set.json"), JSON.stringify({
        task_set: "v2",
        task_set_file: "task-set.json",
        task_set_sha256: v2ManifestSha,
        multilang_payload_pins_file: "multilang-payload-pins.json",
        multilang_payload_pins_sha256: fullPoolPinsSha,
      }));
      writeFileSync(join(v2PilotWork, "plan.json"), JSON.stringify({
        item: "weekly-pilot",
        run_id: "run-v2-p1",
        task_set: "swerebench-multilang",
        inputs: {
          "week:task_set": "v2",
          "week:task_set_sha256": v2ManifestSha,
          "week:multilang_payload_pins_sha256": fullPoolPinsSha,
        },
      }));

      // Negative cases: v1 pilot vs v2 week, v2 pilot vs v1 week, v2 pilot vs different v2 manifest, unbound or run_id-less v2 rows vs --week
      expect(await weeklyMain(["pilot-report", v1PilotRows, "--week", v2WeekDir])).toBe(2);
      expect(await weeklyMain(["pilot-report", v2PilotRows, "--work", v2PilotWork, "--week", v1WeekDir])).toBe(2);
      expect(await weeklyMain(["pilot-report", v2PilotRows, "--work", v2PilotWork, "--week", v2OtherWeekDir])).toBe(2);
      expect(await weeklyMain(["pilot-report", v2PilotRowsUnbound, "--work", v2PilotWork, "--week", v2WeekDir])).toBe(2);
      expect(await weeklyMain(["pilot-report", v2PilotRowsNoRunId, "--work", v2PilotWork, "--week", v2WeekDir])).toBe(2);
      // Positive cases: matching v1 pilot + v1 week, matching v2 pilot (with matching run_id + pin) + v2 week
      expect(await weeklyMain(["pilot-report", v1PilotRows, "--week", v1WeekDir])).toBe(0);
      expect(await weeklyMain(["pilot-report", v2PilotRows, "--work", v2PilotWork, "--week", v2WeekDir])).toBe(0);
    } finally {
      for (const f of createdFiles) rmSync(f, { force: true });
      if (createdManifestDir) rmSync(weeklyManifestDir, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("Round-2 Astra R12 guards: CRLF/LF dirty base working tree reset (less__less.js-4349) and non-retriable WeeklyPatchExportError", () => {
    const tmp = mkdtempSync(join(tmpdir(), "w50-r2-guards-"));
    try {
      const poolList = loadMultiLangPool(join(REPO, MULTILANG_POOL_FILE), MULTILANG_POOL_SHA256);
      const lessTask = poolList.find((u) => u.id === "less__less.js-4349")!;
      expect(lessTask).toBeDefined();

      // 1. Reproduce less__less.js-4349: tracked dist/bundle.js has LF in base_commit and CRLF in container tree
      const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" };
      const initRepo = (dir: string) => {
        mkdirSync(join(dir, "dist"), { recursive: true });
        mkdirSync(join(dir, "src"), { recursive: true });
        mkdirSync(join(dir, "node_modules"), { recursive: true });
        writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
        writeFileSync(join(dir, "dist/bundle.js"), "line1\nline2\n");
        writeFileSync(join(dir, "src/app.js"), "broken\n");
        const run = (args: string[]) => {
          const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env: gitEnv });
          expect(r.status).toBe(0);
          return r.stdout.trim();
        };
        run(["init", "-q"]);
        run(["add", ".gitignore", "dist/bundle.js", "src/app.js"]);
        run(["commit", "-q", "-m", "base"]);
        const sha = run(["rev-parse", "HEAD"]);
        // Dirty tracked bundle with CRLF (matching less__less.js-4349 image state) and plant untracked cache
        writeFileSync(join(dir, "dist/bundle.js"), "line1\r\nline2\r\n");
        writeFileSync(join(dir, "node_modules/pkg.txt"), "keep-cache\n");
        return sha;
      };

      const agentRepo = join(tmp, "agent-repo");
      const baseSha = initRepo(agentRepo);
      const verifierRepo = join(tmp, "verifier-repo");
      cpSync(agentRepo, verifierRepo, { recursive: true });

      const srcRoot = join(tmp, "src");
      makeSmUnitFixture(srcRoot, lessTask, {
        repoDir: "/testbed/repo",
        workDir: "/testbed/repo",
        baseCommit: baseSha,
        patchFile: "src/app.js",
        expectedLine: "fixed",
      });
      const dest = join(tmp, "out");
      materializeMultiLang(srcRoot, lessTask, dest, {
        runtimeStages: "# runtime stage",
        runtimeCopy: "RUN echo runtime-copy\n",
        network: "allowlist",
      });

      // Both environment/Dockerfile and tests/Dockerfile embed the base_commit check + reset step
      const expectedReset = multiLangBaseResetScript("/testbed/repo", baseSha);
      expect(readFileSync(join(dest, "environment/Dockerfile"), "utf8")).toContain("RUN " + expectedReset);
      expect(readFileSync(join(dest, "tests/Dockerfile"), "utf8")).toContain("RUN " + expectedReset);

      // Negative: wrong baseCommit must fail closed in both multiLangBaseResetScript and grade.py
      const badReset = spawnSync("sh", ["-c", multiLangBaseResetScript(agentRepo, "0".repeat(40))], { encoding: "utf8" });
      expect(badReset.status).not.toBe(0);
      expect(badReset.stderr).toContain("HEAD " + baseSha);

      const badSpecDir = join(tmp, "bad-tests");
      cpSync(join(dest, "tests"), badSpecDir, { recursive: true });
      const badSpec = JSON.parse(readFileSync(join(badSpecDir, "eval_spec.json"), "utf8"));
      badSpec.base_commit = "0".repeat(40);
      writeFileSync(join(badSpecDir, "eval_spec.json"), JSON.stringify(badSpec, null, 2) + "\n");
      const emptyPatch = join(tmp, "empty.patch");
      writeFileSync(emptyPatch, "");
      const badReward = join(tmp, "bad-reward.txt");
      const badHeadGrade = spawnSync("python3", [join(badSpecDir, "grade.py")], {
        encoding: "utf8",
        env: {
          ...process.env,
          LANEB_TESTS_DIR: badSpecDir,
          LANEB_REPO_DIR: verifierRepo,
          LANEB_WORK_DIR: verifierRepo,
          LANEB_REWARD_PATH: badReward,
          LANEB_MODEL_PATCH: emptyPatch,
        },
      });
      expect(badHeadGrade.status).toBe(1);
      expect(badHeadGrade.stderr).toContain("does not match expected base_commit");
      expect(existsSync(badReward)).toBe(false);

      // Positive: run multiLangBaseResetScript on agentRepo (restoring LF dist/bundle.js while preserving node_modules cache)
      const okReset = spawnSync("sh", ["-c", multiLangBaseResetScript(agentRepo, baseSha)], { encoding: "utf8" });
      expect(okReset.status).toBe(0);
      expect(readFileSync(join(agentRepo, "dist/bundle.js"), "utf8")).toBe("line1\nline2\n");
      expect(readFileSync(join(agentRepo, "node_modules/pkg.txt"), "utf8")).toBe("keep-cache\n");

      // Agent edits src/app.js; export via weekly_export_patch_script must include ONLY src/app.js, never dist/bundle.js
      writeFileSync(join(agentRepo, "src/app.js"), "fixed\n");
      const markerFile = join(tmp, "marker");
      writeFileSync(markerFile, agentRepo + "\n");
      const artDir = join(tmp, "artifacts");
      const expRes = spawnSync("python3", [
        "-c",
        [
          "import subprocess, sys",
          "sys.path.insert(0, sys.argv[1])",
          "import laneb_weekly_immunity as imm",
          "cmd = imm.weekly_export_patch_script('auto', sys.argv[2], sys.argv[3], base_commit=sys.argv[4])",
          "r = subprocess.run(['sh', '-c', cmd], capture_output=True, text=True)",
          "assert r.returncode == 0, r.stderr",
        ].join("\n"),
        join(REPO, "quick/laneb/runner/agent"),
        artDir,
        markerFile,
        baseSha,
      ], { encoding: "utf8" });
      expect(expRes.status).toBe(0);
      const modelPatch = readFileSync(join(artDir, "model.patch"), "utf8");
      expect(modelPatch).toContain("src/app.js");
      expect(modelPatch).not.toContain("dist/bundle.js");

      // Grade against verifierRepo (still holding dirty CRLF dist/bundle.js before grade.py's ensure_clean_base) -> reward 1
      const rewardPath = join(tmp, "reward.txt");
      const gradeRes = spawnSync("python3", [join(dest, "tests/grade.py")], {
        encoding: "utf8",
        env: {
          ...process.env,
          LANEB_TESTS_DIR: join(dest, "tests"),
          LANEB_REPO_DIR: verifierRepo,
          LANEB_WORK_DIR: verifierRepo,
          LANEB_REWARD_PATH: rewardPath,
          LANEB_MODEL_PATCH: join(artDir, "model.patch"),
        },
      });
      expect(gradeRes.stderr).toBe("");
      expect(gradeRes.status).toBe(0);
      expect(readFileSync(rewardPath, "utf8").trim()).toBe("1");
      expect(readFileSync(join(verifierRepo, "node_modules/pkg.txt"), "utf8")).toBe("keep-cache\n");

      // 2. Two-way test: WeeklyPatchExportError is non-retriable (not in RETRY_ON), while LanebInfraError stays retriable for 0-response sessions
      expect(RETRY_ON).toContain("LanebInfraError");
      expect(RETRY_ON).not.toContain("WeeklyPatchExportError");
      const errCheck = spawnSync("python3", [
        "-c",
        [
          "import asyncio, pathlib, sys, tempfile, types",
          "agent_dir = pathlib.Path(sys.argv[1])",
          "retry_on = set(sys.argv[2].split(','))",
          "sys.path.insert(0, str(agent_dir))",
          "import laneb_weekly_immunity as imm",
          "assert issubclass(imm.WeeklyPatchExportError, RuntimeError)",
          "assert 'WeeklyPatchExportError' not in retry_on and 'LanebInfraError' in retry_on",
          "# Stub Harbor + base agent modules so we can import and execute both LanebWeeklyClaudeAgent.run and LanebWeeklyCodexAgent.run directly",
          "class FakeLanebInfraError(RuntimeError): pass",
          "class FakeHttpStatusError(RuntimeError):",
          "    def __init__(self, code=500): self.code = code",
          "class FakeLedgerCapStop(RuntimeError): pass",
          "class FakeSim:",
          "    def __init__(self, *a, **kw): pass",
          "    def log(self, *a, **kw): pass",
          "class FakeBase:",
          "    def __init__(self, *a, **kw): self._last_summary = None",
          "    def _teardown(self, *a, **kw): return getattr(self, '_teardown_summary', None)",
          "    async def run(self, instruction, environment, context):",
          "        self._teardown('cid', 's1', None, {})",
          "        if getattr(self, '_super_exc', None) is not None: raise self._super_exc",
          "async def fake_query(**kw):",
          "    if False: yield None",
          "for name, attrs in [",
          "    ('harbor', {}),",
          "    ('harbor.agents', {}),",
          "    ('harbor.agents.base', {'BaseAgent': FakeBase}),",
          "    ('harbor.environments', {}),",
          "    ('harbor.environments.base', {'BaseEnvironment': object}),",
          "    ('harbor.models', {}),",
          "    ('harbor.models.agent', {}),",
          "    ('harbor.models.agent.context', {'AgentContext': object}),",
          "    ('laneb_agent', {",
          "        'LanebInfraError': FakeLanebInfraError, 'HttpStatusError': FakeHttpStatusError, 'LedgerCapStop': FakeLedgerCapStop,",
          "        'LanebAgent': FakeBase, 'Simulator': FakeSim, 'OPEN_ATTEMPTS': 1, 'OPEN_RETRY_S': 0,",
          "        'ALIAS_ENV': (), 'FORWARDED_ENV': (), 'SYSTEM_PROMPTS': {'default': {}}, 'SESSION_KINDS': ('',), 'PROCEDURE_LINES': {}, 'CLOSING_LINES': {},",
          "        'post_json': lambda url, body: {'id': 's1', 'token': 'tok'}, 'build_prompt': lambda *a, **kw: 'p',",
          "        'ClaudeAgentOptions': lambda **kw: kw, 'HookMatcher': lambda **kw: kw, 'PermissionResultAllow': lambda **kw: kw,",
          "        'query': fake_query, '_docker_cmd': lambda *a, **k: [],",
          "    }),",
          "    ('laneb_hooks', {'LanebHooksAgent': FakeBase, 'STRIP_SNAPSHOT': ''}),",
          "    ('laneb_codex', {'LanebCodexAgent': FakeBase}),",
          "    ('laneb_b2_codex', {'LanebB2CodexAgent': FakeBase}),",
          "]:",
          "    mod = types.ModuleType(name)",
          "    for k, v in attrs.items(): setattr(mod, k, v)",
          "    sys.modules[name] = mod",
          "import laneb_weekly as wk",
          "assert not issubclass(wk.WeeklyPatchExportError, FakeLanebInfraError)",
          "async def check_both():",
          "    # 1. LanebWeeklyCodexAgent.run two-way runtime check",
          "    c0 = wk.LanebWeeklyCodexAgent.__new__(wk.LanebWeeklyCodexAgent)",
          "    c0._super_exc = FakeLanebInfraError('no model response reached the agent')",
          "    c0._teardown_summary = {'session': {'ok_responses': 0}, 'patch': {'rc': 2}}",
          "    try:",
          "        await c0.run('i', None, None)",
          "        raise AssertionError('expected LanebInfraError')",
          "    except FakeLanebInfraError:",
          "        pass",
          "    c1 = wk.LanebWeeklyCodexAgent.__new__(wk.LanebWeeklyCodexAgent)",
          "    c1._super_exc = None",
          "    c1._teardown_summary = {'session': {'ok_responses': 3}, 'patch': {'rc': 2, 'stderr': 'bad git'}}",
          "    try:",
          "        await c1.run('i', None, None)",
          "        raise AssertionError('expected WeeklyPatchExportError')",
          "    except wk.WeeklyPatchExportError as exc:",
          "        assert 'patch export failed' in str(exc) and type(exc).__name__ not in retry_on",
          "    c2 = wk.LanebWeeklyCodexAgent.__new__(wk.LanebWeeklyCodexAgent)",
          "    c2._super_exc = None",
          "    c2._teardown_summary = {'session': {'ok_responses': 3}, 'patch': {'rc': 0, 'bytes': '10'}}",
          "    await c2.run('i', None, None)",
          "    # 2. LanebWeeklyClaudeAgent.run two-way runtime check",
          "    with tempfile.TemporaryDirectory() as td:",
          "        pdir = pathlib.Path(td)",
          "        persona = pdir / 'persona.json'; persona.write_text('{}')",
          "        wrapper = pdir / 'wrapper.txt'; wrapper.write_text('w')",
          "        def make_claude(summary_obj):",
          "            a = wk.LanebWeeklyClaudeAgent.__new__(wk.LanebWeeklyClaudeAgent)",
          "            a.logs_dir = pdir / 'logs'",
          "            a.options = types.SimpleNamespace(arm='none', persona_path=str(persona), wrapper_path=str(wrapper), upstream_model='m', session_cap_usd=1.0, control_url='http://127.0.0.1', max_output_tokens=100, session_kind='', told_skill='', procedure_line='', closing_line='', workdir='/testbed', sdk_max_turns=1, system_prompt='default')",
          "            a._arm_info = {'event': 'arm', 'tar_sha256': '0'*64}",
          "            a._evaluator_dir = lambda: pdir / 'ev'",
          "            a._options_meta = lambda: {}",
          "            a._container_id = lambda env: 'cid'",
          "            a._resolve_auth_env = lambda: {'ANTHROPIC_BASE_URL': 'http://127.0.0.1'}",
          "            a._teardown = lambda container, sid, log, base: summary_obj",
          "            return a",
          "        env_obj = types.SimpleNamespace(session_id='t1')",
          "        # (a) 0 ok_responses + patch rc=2 -> retriable LanebInfraError",
          "        try:",
          "            await make_claude({'session': {'ok_responses': 0, 'usage': {}}, 'close_error': None, 'patch': {'rc': 2}}).run('i', env_obj, types.SimpleNamespace())",
          "            raise AssertionError('expected LanebInfraError')",
          "        except FakeLanebInfraError:",
          "            pass",
          "        # (b) ok_responses=3 + patch rc=2 -> non-retriable WeeklyPatchExportError",
          "        try:",
          "            await make_claude({'session': {'ok_responses': 3, 'usage': {}}, 'close_error': None, 'patch': {'rc': 2, 'stderr': 'git failed'}}).run('i', env_obj, types.SimpleNamespace())",
          "            raise AssertionError('expected WeeklyPatchExportError')",
          "        except wk.WeeklyPatchExportError as exc:",
          "            assert 'patch export failed' in str(exc) and type(exc).__name__ not in retry_on",
          "        # (c) ok_responses=3 + patch rc=0 -> clean return",
          "        await make_claude({'session': {'ok_responses': 3, 'usage': {}}, 'close_error': None, 'patch': {'rc': 0, 'bytes': '12'}}).run('i', env_obj, types.SimpleNamespace())",
          "asyncio.run(check_both())",
        ].join("\n"),
        join(REPO, "quick/laneb/runner/agent"),
        RETRY_ON.join(","),
      ], { encoding: "utf8" });
      expect(errCheck.stderr).toBe("");
      expect(errCheck.status).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("Step 11 Tier 1 (#1-#3) + Tier 2 (#4-#8) two-way regression suite", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "w50-tier12-"));
    const weeklyManifestDir = join(REPO, "quick/laneb/arms/manifests/weekly");
    const createdManifestDir = !existsSync(weeklyManifestDir);
    const createdFiles: string[] = [];
    try {
      const poolList = loadMultiLangPool(join(REPO, MULTILANG_POOL_FILE), MULTILANG_POOL_SHA256);
      const spec = pinnedV2TaskSet();
      const task = poolList.find((u) => u.id === spec.run[0]!)!;
      const rustTask = poolList.find((u) => u.language === "rust" && spec.run.includes(u.id))!;
      const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" };

      // --- Tier 1 #1: test.patch target restore (overlapping agent test edits still earn reward 1) + fix-tests.patch conflict -> ungraded exit 1 ---
      const repo1 = join(tmp, "repo-testpatch");
      mkdirSync(join(repo1, "tests"), { recursive: true });
      mkdirSync(join(repo1, "src"), { recursive: true });
      writeFileSync(join(repo1, ".gitignore"), "node_modules/\n");
      writeFileSync(join(repo1, "src/app.js"), "broken\n");
      writeFileSync(join(repo1, "tests/suite.sh"), "#!/bin/sh\necho PASS:test_existing\n");
      const git1 = (args: string[]) => {
        const r = spawnSync("git", ["-C", repo1, ...args], { encoding: "utf8", env: gitEnv });
        expect(r.status).toBe(0);
        return r.stdout.trim();
      };
      git1(["init", "-q"]);
      git1(["add", ".gitignore", "src/app.js", "tests/suite.sh"]);
      git1(["commit", "-q", "-m", "base"]);
      const base1 = git1(["rev-parse", "HEAD"]);
      // Plant BOTH an ignored cache AND an unignored pre-existing untracked file (Tier 1 #3)
      mkdirSync(join(repo1, "node_modules"), { recursive: true });
      writeFileSync(join(repo1, "node_modules/cache.txt"), "keep\n");
      writeFileSync(join(repo1, "stale_unignored.tmp"), "remove-me\n");

      const hiddenTestPatch = [
        "diff --git a/tests/suite.sh b/tests/suite.sh",
        "--- a/tests/suite.sh",
        "+++ b/tests/suite.sh",
        "@@ -1,2 +1,3 @@",
        " #!/bin/sh",
        " echo PASS:test_existing",
        "+grep -qx 'fixed' src/app.js && echo PASS:test_bug_fixed || echo FAIL:test_bug_fixed",
        "diff --git a/tests/new_hidden.sh b/tests/new_hidden.sh",
        "new file mode 100755",
        "--- /dev/null",
        "+++ b/tests/new_hidden.sh",
        "@@ -0,0 +1,2 @@",
        "+#!/bin/sh",
        "+echo ok",
        "",
      ].join("\n");
      const src1 = join(tmp, "src1");
      makeSmUnitFixture(src1, task, {
        repoDir: "/testbed",
        workDir: "/testbed",
        baseCommit: base1,
        commands: { rebuild: [], test: ["sh tests/suite.sh && sh tests/new_hidden.sh"], print: [] },
        testPatch: hiddenTestPatch,
      });
      const dest1 = join(tmp, "dest1");
      materializeMultiLang(src1, task, dest1, { runtimeStages: "# s", runtimeCopy: "RUN echo ok\n", network: "allowlist" });

      // Tier 1 #2: sm-unit.v1 task.toml under allowlist sets [verifier] network_mode = "no-network" (public stays public, v1 default stays public)
      const tomlAllow = readFileSync(join(dest1, "task.toml"), "utf8");
      expect(tomlAllow).toMatch(/\[verifier\][\s\S]*network_mode = "no-network"[\s\S]*\[agent\]/);
      const dest1Pub = join(tmp, "dest1-pub");
      materializeMultiLang(src1, task, dest1Pub, { runtimeStages: "# s", runtimeCopy: "RUN echo ok\n", network: "public" });
      expect(readFileSync(join(dest1Pub, "task.toml"), "utf8")).toMatch(/\[verifier\][\s\S]*network_mode = "public"[\s\S]*\[agent\]/);
      expect(taskToml(600, 300, "allowlist", "")).toMatch(/\[verifier\][\s\S]*network_mode = "public"[\s\S]*\[agent\]/);

      // Tier 2 #8 (:262): MULTILANG_TEST_SH prefers bundled /opt/laneb/python/bin/python3 BEFORE system python3
      const testSh1 = readFileSync(join(dest1, "tests/test.sh"), "utf8");
      expect(testSh1.indexOf("/opt/laneb/python/bin/python3")).toBeGreaterThan(-1);
      expect(testSh1.indexOf("/opt/laneb/python/bin/python3")).toBeLessThan(testSh1.indexOf("command -v python3"));

      // Tier 1 #3: multiLangBaseResetScript cleans stale_unignored.tmp while preserving node_modules/cache.txt
      const agentCopy1 = join(tmp, "agent-copy1");
      cpSync(repo1, agentCopy1, { recursive: true });
      const resetRes = spawnSync("sh", ["-c", multiLangBaseResetScript(agentCopy1, base1)], { encoding: "utf8" });
      expect(resetRes.status).toBe(0);
      expect(existsSync(join(agentCopy1, "stale_unignored.tmp"))).toBe(false);
      expect(readFileSync(join(agentCopy1, "node_modules/cache.txt"), "utf8")).toBe("keep\n");

      // Agent fixes src/app.js AND writes an overlapping regression test into tests/suite.sh AND creates tests/new_hidden.sh!
      writeFileSync(join(agentCopy1, "src/app.js"), "fixed\n");
      writeFileSync(join(agentCopy1, "tests/suite.sh"), "#!/bin/sh\necho PASS:test_existing\necho agent-own-test-overlap\n");
      writeFileSync(join(agentCopy1, "tests/new_hidden.sh"), "#!/bin/sh\necho agent-new-file-collision\n");
      const patch1 = join(tmp, "overlap-model.patch");
      const diff1 = spawnSync("sh", ["-c", "git add -A && git diff --cached --binary " + base1], { cwd: agentCopy1, encoding: "utf8" });
      expect(diff1.status).toBe(0);
      writeFileSync(patch1, diff1.stdout);
      expect(diff1.stdout).not.toContain("stale_unignored.tmp");

      // Verifier repo1 STILL has stale_unignored.tmp; grade.py cleans it, applies model.patch, restores test.patch targets, applies test.patch -> reward 1!
      const reward1 = join(tmp, "reward1.txt");
      const grade1 = spawnSync("python3", [join(dest1, "tests/grade.py")], {
        encoding: "utf8",
        env: { ...process.env, LANEB_TESTS_DIR: join(dest1, "tests"), LANEB_REPO_DIR: repo1, LANEB_WORK_DIR: repo1, LANEB_REWARD_PATH: reward1, LANEB_MODEL_PATCH: patch1 },
      });
      expect(grade1.stderr).toBe("");
      expect(grade1.status).toBe(0);
      expect(readFileSync(reward1, "utf8").trim()).toBe("1");
      expect(existsSync(join(repo1, "stale_unignored.tmp"))).toBe(false);
      expect(readFileSync(join(repo1, "node_modules/cache.txt"), "utf8")).toBe("keep\n");

      // Split-Rust fix-tests.patch conflict caused by model's own edit must grade 0 (reward.txt = 0, exit 0) instead of burning an infra rerun
      const repoSplit = join(tmp, "repo-split-conflict");
      mkdirSync(repoSplit, { recursive: true });
      writeFileSync(join(repoSplit, "lib.rs"), "fn f() -> i32 { 0 }\n// tail\n");
      const gitS = (args: string[]) => {
        const r = spawnSync("git", ["-C", repoSplit, ...args], { encoding: "utf8", env: gitEnv });
        expect(r.status).toBe(0);
        return r.stdout.trim();
      };
      gitS(["init", "-q"]);
      gitS(["add", "lib.rs"]);
      gitS(["commit", "-q", "-m", "base"]);
      const baseSplit = gitS(["rev-parse", "HEAD"]);
      const fixSrcP = "diff --git a/lib.rs b/lib.rs\n--- a/lib.rs\n+++ b/lib.rs\n@@ -1,2 +1,2 @@\n-fn f() -> i32 { 0 }\n+fn f() -> i32 { 1 }\n // tail\n";
      const fixTstP = "diff --git a/lib.rs b/lib.rs\n--- a/lib.rs\n+++ b/lib.rs\n@@ -1,2 +1,3 @@\n fn f() -> i32 { 0 }\n // tail\n+// hidden rust test\n";
      makeSmUnitFixture(src1, rustTask, { baseCommit: baseSplit, commands: { rebuild: [], test: ["echo PASS:test_bug_fixed"], print: [] }, testPatch: "", fixPatch: fixSrcP + fixTstP, fixSourcePatch: fixSrcP, fixTestsPatch: fixTstP });
      const destSplit = join(tmp, "dest-split");
      materializeMultiLang(src1, rustTask, destSplit, { runtimeStages: "# s", runtimeCopy: "RUN echo ok\n", network: "allowlist" });
      const conflictingModelPatch = join(tmp, "conflict-model.patch");
      writeFileSync(conflictingModelPatch, "diff --git a/lib.rs b/lib.rs\n--- a/lib.rs\n+++ b/lib.rs\n@@ -1,2 +1,2 @@\n-fn f() -> i32 { 0 }\n-\n+fn f() -> i32 { 42 }\n+// rewritten completely\n".replace("-\n", "-// tail\n"));
      const rewardSplit = join(tmp, "reward-split.txt");
      const gradeSplit = spawnSync("python3", [join(destSplit, "tests/grade.py")], {
        encoding: "utf8",
        env: { ...process.env, LANEB_TESTS_DIR: join(destSplit, "tests"), LANEB_REPO_DIR: repoSplit, LANEB_WORK_DIR: repoSplit, LANEB_REWARD_PATH: rewardSplit, LANEB_MODEL_PATCH: conflictingModelPatch },
      });
      expect(gradeSplit.status).toBe(0);
      expect(gradeSplit.stderr).toContain("test_patch_conflict");
      expect(existsSync(rewardSplit)).toBe(true);
      expect(readFileSync(rewardSplit, "utf8").trim()).toBe("0");

      // --- Tier 2 #4: owed() schedules 0 reruns for WeeklyPatchExportError even on partial pulls (missing summary OR missing proxy+SDK) ---
      const makeOwedTrial = (partDir: string, trial: string, agentName: string, armLabel: string, optsT: { exc: string; writeSummary: boolean; summaryOk: number; writeProxy: boolean; proxyOk: number }) => {
        const jobDir = join(partDir, "pulled/jobs/job-1");
        const td = join(jobDir, trial);
        mkdirSync(join(td, "evaluator"), { recursive: true });
        mkdirSync(join(partDir, "pulled/out"), { recursive: true });
        writeFileSync(join(td, "config.json"), JSON.stringify({ agent: { name: agentName, kwargs: { arm: armLabel, upstream_model: armLabel.startsWith("cx-") ? MODELS.sol.id : MODELS.opus.id } }, task: { path: "/tasks/" + task.id } }));
        writeFileSync(join(td, "result.json"), JSON.stringify({ trial_name: trial, task_name: task.id, exception_info: { exception_type: optsT.exc }, verifier_result: null }));
        if (optsT.writeSummary) {
          writeFileSync(join(td, "evaluator/laneb-summary.json"), JSON.stringify({ session: { ok_responses: optsT.summaryOk }, patch: { rc: 2, stderr: "export fail" } }));
        }
        const sessFile = join(partDir, "pulled/out/proxy-sessions.jsonl");
        if (optsT.writeProxy) {
          writeFileSync(sessFile, JSON.stringify({ id: "s-" + trial, trial, ok_responses: optsT.proxyOk, spent_micros: 10000, opened_at: "2026-12-05T12:00:00Z" }) + "\n");
        } else {
          writeFileSync(sessFile, "");
        }
      };
      // Case A: Claude WeeklyPatchExportError with missing laneb-summary.json, proxy ok_responses=1 -> 0 reruns
      const pA = join(tmp, "owed-a");
      makeOwedTrial(pA, "tr-a", "laneb-weekly-claude", "candidate", { exc: "WeeklyPatchExportError", writeSummary: false, summaryOk: 0, writeProxy: true, proxyOk: 1 });
      const rowsA = buildWeeklyTable({ jobs: [{ dir: join(pA, "pulled/jobs/job-1"), part: "p1" }], sessions: [join(pA, "pulled/out/proxy-sessions.jsonl")] });
      expect(rowsA.length).toBe(1);
      expect(rowsA[0]!.outcome).toBe("infra");
      expect(rowsA[0]!.reason).toContain("patch export failed");
      expect(owed([{ part: "p1", dir: join(pA, "pulled") }]).owed).toEqual([]);
      // Case B: Claude WeeklyPatchExportError with laneb-summary.json present, missing proxy + sdk-messages -> 0 reruns
      const pB = join(tmp, "owed-b");
      makeOwedTrial(pB, "tr-b", "laneb-weekly-claude", "candidate", { exc: "WeeklyPatchExportError", writeSummary: true, summaryOk: 1, writeProxy: false, proxyOk: 0 });
      const rowsB = buildWeeklyTable({ jobs: [{ dir: join(pB, "pulled/jobs/job-1"), part: "p1" }], sessions: [join(pB, "pulled/out/proxy-sessions.jsonl")] });
      expect(rowsB.length).toBe(1);
      expect(rowsB[0]!.outcome).toBe("infra");
      expect(rowsB[0]!.reason).toContain("patch export failed");
      expect(owed([{ part: "p1", dir: join(pB, "pulled") }]).owed).toEqual([]);
      // Case C: Codex WeeklyPatchExportError with missing laneb-summary.json, proxy ok_responses=1 -> 0 reruns
      const pC = join(tmp, "owed-c");
      makeOwedTrial(pC, "tr-c", "laneb-weekly-codex", "cx-candidate", { exc: "WeeklyPatchExportError", writeSummary: false, summaryOk: 0, writeProxy: true, proxyOk: 1 });
      const rowsC = buildWeeklyTable({ jobs: [{ dir: join(pC, "pulled/jobs/job-1"), part: "s1" }], sessions: [join(pC, "pulled/out/proxy-sessions.jsonl")] });
      expect(rowsC.length).toBe(1);
      expect(rowsC[0]!.outcome).toBe("infra");
      expect(rowsC[0]!.reason).toContain("patch export failed");
      expect(owed([{ part: "s1", dir: join(pC, "pulled") }]).owed).toEqual([]);
      // Case C2: Claude and Codex WeeklyPatchExportError with proxy ok_responses=0 -> still 0 reruns
      const pC2 = join(tmp, "owed-c2");
      makeOwedTrial(pC2, "tr-c2", "laneb-weekly-claude", "candidate", { exc: "WeeklyPatchExportError", writeSummary: false, summaryOk: 0, writeProxy: true, proxyOk: 0 });
      expect(owed([{ part: "p1", dir: join(pC2, "pulled") }]).owed).toEqual([]);
      const pC3 = join(tmp, "owed-c3");
      makeOwedTrial(pC3, "tr-c3", "laneb-weekly-codex", "cx-candidate", { exc: "WeeklyPatchExportError", writeSummary: false, summaryOk: 0, writeProxy: true, proxyOk: 0 });
      expect(owed([{ part: "s1", dir: join(pC3, "pulled") }]).owed).toEqual([]);
      // Case D (control): Claude LanebInfraError with 0 responses -> 1 rerun owed!
      const pD = join(tmp, "owed-d");
      makeOwedTrial(pD, "tr-d", "laneb-weekly-claude", "candidate", { exc: "LanebInfraError", writeSummary: false, summaryOk: 0, writeProxy: true, proxyOk: 0 });
      expect(owed([{ part: "p1", dir: join(pD, "pulled") }]).owed.length).toBe(1);

      // --- Tier 2 #5: formsOf / otherPattern / scanText / contaminationSearch handle TB2 slugs & _interface IDs ---
      expect(formsOf("filter-js-from-html")).toEqual({ id: "filter-js-from-html", owner: "", repo: "", n: "", others: [] });
      expect(otherPattern(["filter-js-from-html"])).toBe("");
      expect(formsOf("a2aproject__a2a-python-682_interface")).toEqual({
        id: "a2aproject__a2a-python-682_interface",
        owner: "a2aproject",
        repo: "a2a-python",
        n: "682",
        others: ["a2aproject/a2a-python#682", "a2aproject/a2a-python/pull/682", "a2aproject/a2a-python/issues/682"],
      });
      expect(otherPattern(["filter-js-from-html", "a2aproject__a2a-python-682_interface"])).toContain("a2aproject\\/a2a\\-python\\#682");
      expect(scanText("mentions filter-js-from-html and a2aproject/a2a-python#682", ["filter-js-from-html", "a2aproject__a2a-python-682_interface"])).toEqual(["a2aproject__a2a-python-682_interface", "filter-js-from-html"]);
      expect(() => formsOf("../bad/id")).toThrow(/E_WEEKLY_PIN/);
      const scanTree = join(tmp, "scan-tree");
      mkdirSync(scanTree, { recursive: true });
      writeFileSync(join(scanTree, "clean.txt"), "nothing relevant here\n");
      expect(contaminationSearch(scanTree, ["filter-js-from-html"])).toEqual({ hits: {}, error: null });
      writeFileSync(join(scanTree, "hit.txt"), "ref filter-js-from-html and a2aproject/a2a-python/pull/682\n");
      expect(contaminationSearch(scanTree, ["filter-js-from-html", "a2aproject__a2a-python-682_interface"])).toEqual({
        hits: { "a2aproject__a2a-python-682_interface": ["./hit.txt"], "filter-js-from-html": ["./hit.txt"] },
        error: null,
      });

      // --- Tier 2 #6: checkMultiLangPartManifest recomputes on-disk task payload digests against manifest + frozen pin file ---
      const armDir = join(tmp, "arms");
      mkdirSync(armDir, { recursive: true });
      writeFileSync(join(armDir, "w50stub.tar"), "stub-tar-bytes");
      const pinsPath = join(tmp, "pins.json");
      const expPins = spawnSync(process.execPath, [join(REPO, "quick/laneb/runner/prepare-run.ts"), "--export-multilang-pins", pinsPath], {
        cwd: REPO,
        encoding: "utf8",
        env: { ...process.env, SWEREBENCH_MULTILANG: src1, TASKS: task.id },
      });
      expect(expPins.status).toBe(0);
      const pinsSha = sha256File(pinsPath);
      const prepDir = join(tmp, "part-prep");
      const prepRun = spawnSync(process.execPath, [join(REPO, "quick/laneb/runner/prepare-run.ts"), prepDir, "p1", "claude-opus-5-5", "w50stub", armDir, "1", "1"], {
        cwd: REPO,
        encoding: "utf8",
        env: { ...process.env, TASK_SET: "swerebench-multilang", SWEREBENCH_MULTILANG: src1, TASKS: task.id, ALLOW_UNREGISTERED_ARMS: "1", MULTILANG_PAYLOAD_PINS: pinsPath, MULTILANG_PAYLOAD_PINS_SHA256: pinsSha },
      });
      expect(prepRun.status).toBe(0);
      // Clean prepared dir passes with full pin-file + planned-tasks verification
      expect(() => checkMultiLangPartManifest(prepDir, pinsSha, pinsPath, [task.id])).not.toThrow();
      // Post-prepare tamper of tasks/<id>/tests/grade.py (leaving manifest.json untouched!) MUST be refused
      const gradeFile = join(prepDir, "tasks", task.id, "tests/grade.py");
      const origGrade = readFileSync(gradeFile, "utf8");
      writeFileSync(gradeFile, origGrade + "\n# tampered\n");
      expect(() => checkMultiLangPartManifest(prepDir, pinsSha, pinsPath, [task.id])).toThrow(/canonical payload digest/);
      // Forging manifest.tasks[id].payloadDigest to match the tampered file MUST STILL be refused against pinsPath!
      const manPath = join(prepDir, "manifest.json");
      const origMan = readFileSync(manPath, "utf8");
      const forgedMan = JSON.parse(origMan);
      forgedMan.tasks[task.id].payloadDigest = multiLangPayloadDigest(join(prepDir, "tasks", task.id));
      writeFileSync(manPath, JSON.stringify(forgedMan, null, 2) + "\n");
      expect(() => checkMultiLangPartManifest(prepDir, pinsSha, pinsPath, [task.id])).toThrow(/differs from frozen pin/);
      writeFileSync(gradeFile, origGrade);
      writeFileSync(manPath, origMan);
      expect(() => checkMultiLangPartManifest(prepDir, pinsSha, pinsPath, [task.id])).not.toThrow();

      // --- Tier 2 #7: pilot-report --week rejects Pilot A rows paired with Pilot B --work + --week, and accepts rows built from Pilot B ---
      if (createdManifestDir) mkdirSync(weeklyManifestDir, { recursive: true });
      const stubShas: Record<string, string> = { candidate: "c".repeat(64), stable: "s".repeat(64), none: NONE_TAR_SHA256 };
      const shaByArm: Record<string, string> = { ...stubShas };
      for (const arm of ["candidate", "stable", "none"] as const) {
        const f = join(weeklyManifestDir, arm + ".json");
        if (existsSync(f)) shaByArm[arm] = JSON.parse(readFileSync(f, "utf8")).tar.sha256;
        else { writeFileSync(f, JSON.stringify({ arm, tar: { sha256: stubShas[arm] } }) + "\n"); createdFiles.push(f); }
      }
      const v2ManPath = join(REPO, CHANGE9, "task-set-v2.json");
      const v2ManSha = sha256File(v2ManPath);
      const pinsA = join(tmp, "pins-a.json");
      const pinsB = join(tmp, "pins-b.json");
      writeFileSync(pinsA, JSON.stringify({ payload_digests: Object.fromEntries([...spec.run, ...spec.pilot].map((id) => [id, "sha256:" + "1".repeat(64)])) }) + "\n");
      writeFileSync(pinsB, JSON.stringify({ payload_digests: Object.fromEntries([...spec.run, ...spec.pilot].map((id) => [id, "sha256:" + "2".repeat(64)])) }) + "\n");
      const shaA = sha256File(pinsA), shaB = sha256File(pinsB);
      const weekB = join(tmp, "week-b");
      mkdirSync(weekB, { recursive: true });
      writeFileSync(join(weekB, "week.json"), JSON.stringify(makeWeek({ series: SERIES, task_set: "v2", task_set_file: v2ManPath, task_set_sha256: v2ManSha, multilang_payload_pins_file: pinsB, multilang_payload_pins_sha256: shaB }), null, 2) + "\n");
      const pilotWorkB = join(tmp, "pilot-work-b");
      mkdirSync(join(pilotWorkB, "pilot/pulled/jobs/job-b"), { recursive: true });
      mkdirSync(join(pilotWorkB, "pilot/pulled/out"), { recursive: true });
      writeFileSync(join(pilotWorkB, "task-set.json"), readFileSync(v2ManPath));
      writeFileSync(join(pilotWorkB, "multilang-payload-pins.json"), readFileSync(pinsB));
      writeFileSync(join(pilotWorkB, "pilot-task-set.json"), JSON.stringify({ task_set: "v2", task_set_file: "task-set.json", task_set_sha256: v2ManSha, multilang_payload_pins_file: "multilang-payload-pins.json", multilang_payload_pins_sha256: shaB }));
      writeFileSync(join(pilotWorkB, "plan.json"), JSON.stringify({ item: "weekly-pilot", run_id: "run-b", task_set: "swerebench-multilang", parts: [{ name: "pilot" }], inputs: { "week:task_set": "v2", "week:task_set_sha256": v2ManSha, "week:multilang_payload_pins_sha256": shaB } }));
      writeFileSync(join(pilotWorkB, "pilot/manifest.json"), JSON.stringify({ multilang_payload_pins_sha256: shaB }));
      // Populate pulled trials in pilotWorkB and build Pilot B's real table via buildWeeklyTable
      const proxySessLines: string[] = [];
      let tIdx = 0;
      for (const tid of spec.pilot) {
        for (const arm of ["candidate", "stable", "none"] as const) {
          const tn = "pilot-b-" + ++tIdx;
          const td = join(pilotWorkB, "pilot/pulled/jobs/job-b", tn);
          mkdirSync(join(td, "evaluator/gstack-hooks/hooks"), { recursive: true });
          writeFileSync(join(td, "config.json"), JSON.stringify({ agent: { name: "laneb-weekly-claude", kwargs: { arm, upstream_model: MODELS.opus.id } }, task: { path: "/tasks/" + tid } }));
          writeFileSync(join(td, "result.json"), JSON.stringify({ trial_name: tn, task_name: tid, verifier_result: { rewards: { reward: 1 } } }));
          writeFileSync(join(td, "evaluator/usersim-events.jsonl"), JSON.stringify({ event: "arm", tar_sha256: shaByArm[arm] }) + "\n");
          writeFileSync(join(td, "evaluator/sdk-messages.jsonl"), JSON.stringify({ type: "SystemMessage", init: { skills: arm === "none" ? [] : ["gstack", "ship"] } }) + "\n");
          mkdirSync(join(td, "evaluator/claude-projects/w"), { recursive: true }); writeFileSync(join(td, "evaluator/claude-projects/w/s.jsonl"), JSON.stringify({ type: "attachment", attachment: { type: "skill_listing", content: "- gstack: Routes to the right skill" } }) + "\n");
          if (arm !== "none") writeFileSync(join(td, "evaluator/gstack-hooks/hooks/skill-route.log"), "event=route skill=ship\n");
          proxySessLines.push(JSON.stringify({ id: "s-" + tn, trial: tn, ok_responses: 2, spent_micros: 100000, opened_at: "2026-12-05T12:00:00Z" }));
        }
      }
      const sessPathB = join(pilotWorkB, "pilot/pulled/out/proxy-sessions.jsonl");
      writeFileSync(sessPathB, proxySessLines.join("\n") + "\n");
      const builtB = buildWeeklyTable({ jobs: [{ dir: join(pilotWorkB, "pilot/pulled/jobs/job-b") }], sessions: [sessPathB] });
      expect(builtB.length).toBe(9);
      expect(builtB.every((r) => r.payload_pins_sha256 === shaB && r.run_id === "run-b")).toBe(true);
      const tableB = join(tmp, "pilot-b.jsonl");
      writeFileSync(tableB, builtB.map((r) => JSON.stringify(r)).join("\n") + "\n");
      const tableAStalePin = join(tmp, "pilot-a-pin.jsonl");
      writeFileSync(tableAStalePin, builtB.map((r) => JSON.stringify({ ...r, payload_pins_sha256: shaA })).join("\n") + "\n");
      const tableAStaleTrial = join(tmp, "pilot-a-trial.jsonl");
      writeFileSync(tableAStaleTrial, builtB.map((r) => JSON.stringify({ ...r, trial: "other-" + r.trial, run_id: "run-a" })).join("\n") + "\n");
      // Negative: Pilot A rows (wrong pin or wrong run/trial) MUST be refused against Pilot B work + Week B
      expect(await weeklyMain(["pilot-report", tableAStalePin, "--work", pilotWorkB, "--week", weekB])).toBe(2);
      expect(await weeklyMain(["pilot-report", tableAStaleTrial, "--work", pilotWorkB, "--week", weekB])).toBe(2);
      // Positive: real Pilot B table passes cleanly
      expect(await weeklyMain(["pilot-report", tableB, "--work", pilotWorkB, "--week", weekB])).toBe(0);

      // --- Tier 2 #8 (:574, :642, :685): Harbor Dockerfile context COPY/ADD refusal, missing WORKDIR refusal, and fresh digest ---
      const harborRoot = join(tmp, "harbor-checks");
      const makeHarbor = (id: string, df: string) => {
        const d = join(harborRoot, id);
        mkdirSync(join(d, "environment"), { recursive: true });
        mkdirSync(join(d, "tests"), { recursive: true });
        writeFileSync(join(d, "instruction.md"), "Task\n");
        writeFileSync(join(d, "task.toml"), "[agent]\ntimeout_sec = 1800\n[verifier]\ntimeout_sec = 600\n");
        writeFileSync(join(d, "environment/Dockerfile"), df);
        writeFileSync(join(d, "tests/test.sh"), "#!/bin/sh\necho 1 > /logs/verifier/reward.txt\n");
      };
      const hOpts = { runtimeStages: "# s", runtimeCopy: "RUN echo ok\n", network: "allowlist" as const };
      // Bare COPY without --from= refused
      const tCopy = { ...task, id: "harbor-copy-fail" };
      makeHarbor(tCopy.id, "FROM docker.io/swerebench/base:latest\nWORKDIR /testbed\nCOPY setup.sh /tmp/setup.sh\n");
      expect(() => materializeMultiLang(harborRoot, tCopy, join(tmp, "out-copy"), hOpts)).toThrow(/context-dependent COPY/);
      // Missing WORKDIR in Harbor Dockerfile refused
      const tNoWd = { ...task, id: "harbor-nowd-fail" };
      makeHarbor(tNoWd.id, "FROM docker.io/swerebench/base:latest\nRUN echo ok\n");
      expect(() => materializeMultiLang(harborRoot, tNoWd, join(tmp, "out-nowd"), hOpts)).toThrow(/sets no explicit WORKDIR/);
      // Valid Harbor layout returns fresh digest matching treeDigest(dest) after rewriting tests/test.sh
      const tValid = { ...task, id: "harbor-valid" };
      makeHarbor(tValid.id, "FROM docker.io/swerebench/base:latest\nWORKDIR /testbed\nRUN echo ok\n");
      const destValid = join(tmp, "out-valid-harbor");
      const resValid = materializeMultiLang(harborRoot, tValid, destValid, hOpts);
      expect(resValid.digest).toBe(treeDigest(destValid));
    } finally {
      for (const f of createdFiles) rmSync(f, { force: true });
      if (createdManifestDir) rmSync(weeklyManifestDir, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("pre-W50-pilot follow-up guards: p2p=oracle.stable parity, pure test-patch reset + fix-tests reward=0, run_eval sentinel, tableGate pins, unstarted pilot-report run_id, l1.ts Dockerfile+pins, and JS realpath symlink containment", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "w50-prepilot-followup-"));
    const weeklyManifestDir = join(REPO, "quick/laneb/arms/manifests/weekly");
    const createdManifestDir = !existsSync(weeklyManifestDir);
    const createdFiles: string[] = [];
    try {
      const poolList = loadMultiLangPool(join(REPO, MULTILANG_POOL_FILE), MULTILANG_POOL_SHA256);
      const pool = new Map(poolList.map((u) => [u.id, u]));
      const spec = pinnedV2TaskSet();
      const task = pool.get(spec.pilot[0]!)!;
      const rustTask = poolList.find((u) => u.language === "rust")!;
      const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" };
      const initRepo = (dir: string, files: Record<string, string>) => {
        mkdirSync(dir, { recursive: true });
        for (const [rel, body] of Object.entries(files)) {
          mkdirSync(join(dir, rel, ".."), { recursive: true });
          writeFileSync(join(dir, rel), body);
        }
        const g = (args: string[]) => {
          const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env: gitEnv });
          expect(r.status).toBe(0);
          return r.stdout.trim();
        };
        g(["init", "-q"]);
        g(["add", "-A"]);
        g(["commit", "-q", "-m", "base"]);
        return g(["rev-parse", "HEAD"]);
      };

      // --- #1: eval_spec.json p2p uses unit.oracle.stable (NOT raw unit.tests.p2p), matching score.ts:385 ---
      const repoP2p = join(tmp, "repo-p2p");
      const baseP2p = initRepo(repoP2p, { "app.txt": "broken\n" });
      const srcP2pFixed = join(tmp, "src-p2p-fixed");
      makeSmUnitFixture(srcP2pFixed, task, {
        baseCommit: baseP2p,
        p2p: ["test_existing", "test_flaky_dropped"],
        oracle: { verdict: "kept", f2p_ok: true, f2p: ["test_bug_fixed"], stable: ["test_existing", "test_oracle_only"] },
        commands: { rebuild: [], test: ["sh tests/run_p2p.sh"], print: [] },
        testPatch: [
          "diff --git a/tests/run_p2p.sh b/tests/run_p2p.sh",
          "new file mode 100755",
          "--- /dev/null",
          "+++ b/tests/run_p2p.sh",
          "@@ -0,0 +1,5 @@",
          "+#!/bin/sh",
          "+echo PASS:test_existing",
          "+echo PASS:test_oracle_only",
          "+echo FAIL:test_flaky_dropped",
          "+grep -qx 'fixed' app.txt && echo PASS:test_bug_fixed || echo FAIL:test_bug_fixed",
          "",
        ].join("\n"),
      });
      const destP2p = join(tmp, "dest-p2p");
      materializeMultiLang(srcP2pFixed, task, destP2p, { runtimeStages: "# s", runtimeCopy: "RUN echo ok\n", network: "allowlist" });
      const specP2p = JSON.parse(readFileSync(join(destP2p, "tests/eval_spec.json"), "utf8"));
      expect(specP2p.p2p).toEqual(["test_existing", "test_oracle_only"]);
      expect(specP2p.done_mark).toBe(EVAL_DONE_MARK);
      const patchGoodP2p = join(tmp, "p2p-good.patch");
      writeFileSync(patchGoodP2p, "diff --git a/app.txt b/app.txt\n--- a/app.txt\n+++ b/app.txt\n@@ -1 +1 @@\n-broken\n+fixed\n");
      const rewardP2pPass = join(tmp, "reward-p2p-pass.txt");
      const rP2pPass = spawnSync("python3", [join(destP2p, "tests/grade.py")], {
        encoding: "utf8",
        env: { ...process.env, LANEB_TESTS_DIR: join(destP2p, "tests"), LANEB_REPO_DIR: repoP2p, LANEB_WORK_DIR: repoP2p, LANEB_REWARD_PATH: rewardP2pPass, LANEB_MODEL_PATCH: patchGoodP2p },
      });
      expect([rP2pPass.status, rP2pPass.stderr, readFileSync(rewardP2pPass, "utf8").trim()]).toEqual([0, "", "1"]);

      // Conversely, when test_flaky_dropped passes (raw tests.p2p) but test_oracle_only fails (oracle.stable), reward MUST be 0
      const srcP2pFail = join(tmp, "src-p2p-fail");
      makeSmUnitFixture(srcP2pFail, task, {
        baseCommit: baseP2p,
        p2p: ["test_existing", "test_flaky_dropped"],
        oracle: { verdict: "kept", f2p_ok: true, f2p: ["test_bug_fixed"], stable: ["test_existing", "test_oracle_only"] },
        commands: { rebuild: [], test: ["sh tests/run_p2p.sh"], print: [] },
        testPatch: [
          "diff --git a/tests/run_p2p.sh b/tests/run_p2p.sh",
          "new file mode 100755",
          "--- /dev/null",
          "+++ b/tests/run_p2p.sh",
          "@@ -0,0 +1,5 @@",
          "+#!/bin/sh",
          "+echo PASS:test_existing",
          "+echo FAIL:test_oracle_only",
          "+echo PASS:test_flaky_dropped",
          "+grep -qx 'fixed' app.txt && echo PASS:test_bug_fixed || echo FAIL:test_bug_fixed",
          "",
        ].join("\n"),
      });
      const destP2pFail = join(tmp, "dest-p2p-fail");
      materializeMultiLang(srcP2pFail, task, destP2pFail, { runtimeStages: "# s", runtimeCopy: "RUN echo ok\n", network: "allowlist" });
      const rewardP2pFail = join(tmp, "reward-p2p-fail.txt");
      const rP2pFail = spawnSync("python3", [join(destP2pFail, "tests/grade.py")], {
        encoding: "utf8",
        env: { ...process.env, LANEB_TESTS_DIR: join(destP2pFail, "tests"), LANEB_REPO_DIR: repoP2p, LANEB_WORK_DIR: repoP2p, LANEB_REWARD_PATH: rewardP2pFail, LANEB_MODEL_PATCH: patchGoodP2p },
      });
      expect([rP2pFail.status, readFileSync(rewardP2pFail, "utf8").trim()]).toEqual([0, "0"]);

      // Empty oracle.stable must be refused rather than silently falling back to raw tests.p2p
      const srcEmptyStable = join(tmp, "src-empty-stable");
      makeSmUnitFixture(srcEmptyStable, task, {
        baseCommit: baseP2p,
        oracle: { verdict: "kept", f2p_ok: true, f2p: ["test_bug_fixed"], stable: [] },
      });
      expect(() => materializeMultiLang(srcEmptyStable, task, join(tmp, "dest-empty-stable"), { runtimeStages: "# s", runtimeCopy: "RUN echo ok\n", network: "allowlist" })).toThrow(/empty stable set/);

      // --- #2: test.patch target reset preserves non-overlapping implementation hunks in source files while resetting pure test paths ---
      const repoMixed = join(tmp, "repo-mixed-testpatch");
      const baseMixed = initRepo(repoMixed, {
        "src/lib.rs": "pub fn answer() -> i32 { 0 }\n// mid1\n// mid2\n// mid3\n// mid4\n// mid5\n#[cfg(test)]\nmod tests {}\n",
        "tests/suite.sh": "#!/bin/sh\necho PASS:test_existing\n",
      });
      const mixedTestPatch = [
        "diff --git a/src/lib.rs b/src/lib.rs",
        "--- a/src/lib.rs",
        "+++ b/src/lib.rs",
        "@@ -5,4 +5,5 @@",
        " // mid4",
        " // mid5",
        " #[cfg(test)]",
        " mod tests {}",
        "+// INLINE_TEST_PRESENT",
        "diff --git a/tests/suite.sh b/tests/suite.sh",
        "--- a/tests/suite.sh",
        "+++ b/tests/suite.sh",
        "@@ -1,2 +1,3 @@",
        " #!/bin/sh",
        " echo PASS:test_existing",
        "+grep -q 'answer() -> i32 { 42 }' src/lib.rs && grep -q 'INLINE_TEST_PRESENT' src/lib.rs && echo PASS:test_bug_fixed || echo FAIL:test_bug_fixed",
        "",
      ].join("\n");
      const srcMixed = join(tmp, "src-mixed-testpatch");
      makeSmUnitFixture(srcMixed, rustTask, {
        baseCommit: baseMixed,
        fixFiles: ["src/lib.rs"],
        commands: { rebuild: [], test: ["sh tests/suite.sh"], print: [] },
        testPatch: mixedTestPatch,
      });
      const destMixed = join(tmp, "dest-mixed-testpatch");
      materializeMultiLang(srcMixed, rustTask, destMixed, { runtimeStages: "# s", runtimeCopy: "RUN echo ok\n", network: "allowlist" });
      // Model fixes src/lib.rs at line 1 (non-overlapping with inline test hunk at bottom) AND modifies pure test file tests/suite.sh
      const patchNonOverlap = join(tmp, "model-nonoverlap.patch");
      writeFileSync(patchNonOverlap, [
        "diff --git a/src/lib.rs b/src/lib.rs",
        "--- a/src/lib.rs",
        "+++ b/src/lib.rs",
        "@@ -1,3 +1,3 @@",
        "-pub fn answer() -> i32 { 0 }",
        "+pub fn answer() -> i32 { 42 }",
        " // mid1",
        " // mid2",
        "diff --git a/tests/suite.sh b/tests/suite.sh",
        "--- a/tests/suite.sh",
        "+++ b/tests/suite.sh",
        "@@ -1,2 +1,3 @@",
        " #!/bin/sh",
        " echo PASS:test_existing",
        "+echo agent-overlap-in-pure-test-file",
        "",
      ].join("\n"));
      const rewardMixedOk = join(tmp, "reward-mixed-ok.txt");
      const rMixedOk = spawnSync("python3", [join(destMixed, "tests/grade.py")], {
        encoding: "utf8",
        env: { ...process.env, LANEB_TESTS_DIR: join(destMixed, "tests"), LANEB_REPO_DIR: repoMixed, LANEB_WORK_DIR: repoMixed, LANEB_REWARD_PATH: rewardMixedOk, LANEB_MODEL_PATCH: patchNonOverlap },
      });
      expect([rMixedOk.status, rMixedOk.stderr, readFileSync(rewardMixedOk, "utf8").trim()]).toEqual([0, "", "1"]);

      // Agent tampering with pure test file while leaving src/lib.rs broken must be wiped by pure-test reset -> reward 0
      const patchTamperTest = join(tmp, "model-tamper-test.patch");
      writeFileSync(patchTamperTest, [
        "diff --git a/tests/suite.sh b/tests/suite.sh",
        "--- a/tests/suite.sh",
        "+++ b/tests/suite.sh",
        "@@ -1,2 +1,3 @@",
        " #!/bin/sh",
        "+echo PASS:test_bug_fixed",
        " echo PASS:test_existing",
        "",
      ].join("\n"));
      const rewardTamper = join(tmp, "reward-tamper.txt");
      const rTamper = spawnSync("python3", [join(destMixed, "tests/grade.py")], {
        encoding: "utf8",
        env: { ...process.env, LANEB_TESTS_DIR: join(destMixed, "tests"), LANEB_REPO_DIR: repoMixed, LANEB_WORK_DIR: repoMixed, LANEB_REWARD_PATH: rewardTamper, LANEB_MODEL_PATCH: patchTamperTest },
      });
      expect([rTamper.status, readFileSync(rewardTamper, "utf8").trim()]).toEqual([0, "0"]);

      // Model directly colliding with test.patch on a non-test source file (src/lib.rs) must grade 0 (exit 0, reward 0)
      const patchSourceCollide = join(tmp, "model-source-collide.patch");
      writeFileSync(patchSourceCollide, [
        "diff --git a/src/lib.rs b/src/lib.rs",
        "--- a/src/lib.rs",
        "+++ b/src/lib.rs",
        "@@ -5,4 +5,4 @@",
        " // mid4",
        " // mid5",
        "-#[cfg(test)]",
        "-mod tests {}",
        "+// model deleted inline test mod",
        "+pub fn extra() {}",
        "",
      ].join("\n"));
      const rewardSrcCollide = join(tmp, "reward-src-collide.txt");
      const rSrcCollide = spawnSync("python3", [join(destMixed, "tests/grade.py")], {
        encoding: "utf8",
        env: { ...process.env, LANEB_TESTS_DIR: join(destMixed, "tests"), LANEB_REPO_DIR: repoMixed, LANEB_WORK_DIR: repoMixed, LANEB_REWARD_PATH: rewardSrcCollide, LANEB_MODEL_PATCH: patchSourceCollide },
      });
      expect([rSrcCollide.status, existsSync(rewardSrcCollide), readFileSync(rewardSrcCollide, "utf8").trim()]).toEqual([0, true, "0"]);

      // Benchmark-broken test.patch failing after pure-test reset must stay ungraded (exit 1, no reward.txt)
      const destBrokenTestPatch = join(tmp, "dest-broken-tp");
      cpSync(destMixed, destBrokenTestPatch, { recursive: true });
      writeFileSync(join(destBrokenTestPatch, "tests/test.patch"), "diff --git a/tests/suite.sh b/tests/suite.sh\n--- a/tests/suite.sh\n+++ b/tests/suite.sh\n@@ -1,2 +1,2 @@\n-nonexistent line\n+bad\n");
      const emptyModelPatch = join(tmp, "empty-model.patch");
      writeFileSync(emptyModelPatch, "");
      const rewardBrokenTp = join(tmp, "reward-broken-tp.txt");
      const rBrokenTp = spawnSync("python3", [join(destBrokenTestPatch, "tests/grade.py")], {
        encoding: "utf8",
        env: { ...process.env, LANEB_TESTS_DIR: join(destBrokenTestPatch, "tests"), LANEB_REPO_DIR: repoMixed, LANEB_WORK_DIR: repoMixed, LANEB_REWARD_PATH: rewardBrokenTp, LANEB_MODEL_PATCH: emptyModelPatch },
      });
      expect(rBrokenTp.status).toBe(1);
      expect(rBrokenTp.stderr).toContain("test.patch failed after resetting target paths");
      expect(existsSync(rewardBrokenTp)).toBe(false);

      // Corrupt benchmark test.patch that fails even on clean HEAD stays ungraded (exit 1) even when model touched an overlapping non-test file
      const destCorruptSrcTp = join(tmp, "dest-corrupt-src-tp");
      cpSync(destMixed, destCorruptSrcTp, { recursive: true });
      writeFileSync(join(destCorruptSrcTp, "tests/test.patch"), "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1,2 +1,2 @@\n-nonexistent base line\n+corrupt\n");
      const rewardCorruptSrcTp = join(tmp, "reward-corrupt-src-tp.txt");
      const rCorruptSrcTp = spawnSync("python3", [join(destCorruptSrcTp, "tests/grade.py")], {
        encoding: "utf8",
        env: { ...process.env, LANEB_TESTS_DIR: join(destCorruptSrcTp, "tests"), LANEB_REPO_DIR: repoMixed, LANEB_WORK_DIR: repoMixed, LANEB_REWARD_PATH: rewardCorruptSrcTp, LANEB_MODEL_PATCH: patchSourceCollide },
      });
      expect(rCorruptSrcTp.status).toBe(1);
      expect(existsSync(rewardCorruptSrcTp)).toBe(false);

      // --- #3: run_eval.sh completion sentinel prevents killed/OOM/timed-out verifiers from grading 0 ---
      const repoKill = join(tmp, "repo-kill");
      const baseKill = initRepo(repoKill, { "app.txt": "fixed\n" });
      const srcKillRebuild = join(tmp, "src-kill-rebuild");
      makeSmUnitFixture(srcKillRebuild, task, {
        baseCommit: baseKill,
        commands: { rebuild: ["echo building"], test: ["sh run_tests.sh"], print: [] },
        oracle: { verdict: "kept", f2p_ok: true, f2p: ["test_bug_fixed"], stable: ["test_existing"], rebuild_rule: { applies: true, fixed_rebuild_exits: [[0]] } },
      });
      const destKill = join(tmp, "dest-kill");
      materializeMultiLang(srcKillRebuild, task, destKill, { runtimeStages: "# s", runtimeCopy: "RUN echo ok\n", network: "allowlist" });
      expect(readFileSync(join(destKill, "tests/run_eval.sh"), "utf8")).toContain(EVAL_DONE_MARK);
      // Simulate SIGKILL of run_eval.sh mid-rebuild (previously misclassified as rebuild_failed -> reward 0!)
      const destKilledSig = join(tmp, "dest-killed-sig");
      cpSync(destKill, destKilledSig, { recursive: true });
      writeFileSync(join(destKilledSig, "tests/run_eval.sh"), "#!/bin/bash\nkill -9 $$\n", { mode: 0o755 });
      const rewardKilledSig = join(tmp, "reward-killed-sig.txt");
      const rKilledSig = spawnSync("python3", [join(destKilledSig, "tests/grade.py")], {
        encoding: "utf8",
        env: { ...process.env, LANEB_TESTS_DIR: join(destKilledSig, "tests"), LANEB_REPO_DIR: repoKill, LANEB_WORK_DIR: repoKill, LANEB_REWARD_PATH: rewardKilledSig, LANEB_MODEL_PATCH: emptyModelPatch },
      });
      expect(rKilledSig.status).toBe(1);
      expect(rKilledSig.stderr).toContain("did not complete cleanly");
      expect(existsSync(rewardKilledSig)).toBe(false);

      // Simulate abnormal non-zero exit (137) without sentinel -> also ungraded (exit 1, no reward.txt)
      const destKilled137 = join(tmp, "dest-killed-137");
      cpSync(destKill, destKilled137, { recursive: true });
      writeFileSync(join(destKilled137, "tests/run_eval.sh"), "#!/bin/bash\nexit 137\n", { mode: 0o755 });
      const rewardKilled137 = join(tmp, "reward-killed-137.txt");
      const rKilled137 = spawnSync("python3", [join(destKilled137, "tests/grade.py")], {
        encoding: "utf8",
        env: { ...process.env, LANEB_TESTS_DIR: join(destKilled137, "tests"), LANEB_REPO_DIR: repoKill, LANEB_WORK_DIR: repoKill, LANEB_REWARD_PATH: rewardKilled137, LANEB_MODEL_PATCH: emptyModelPatch },
      });
      expect(rKilled137.status).toBe(1);
      expect(existsSync(rewardKilled137)).toBe(false);

      // Simulate truncated run_eval.sh emitting all SM_EXIT + done_mark on a report task WITHOUT PRINT_MARK -> ungraded (exit 1, no reward.txt)
      const destTrunc = join(tmp, "dest-trunc");
      cpSync(destKill, destTrunc, { recursive: true });
      const truncSpec = JSON.parse(readFileSync(join(destTrunc, "tests/eval_spec.json"), "utf8"));
      truncSpec.has_report_paths = true;
      writeFileSync(join(destTrunc, "tests/eval_spec.json"), JSON.stringify(truncSpec, null, 2) + "\n");
      writeFileSync(join(destTrunc, "tests/run_eval.sh"), "#!/bin/bash\nprintf '\nSM_EXIT 0\nSM_EXIT 0\n" + EVAL_DONE_MARK + "\n' >&2\n", { mode: 0o755 });
      const rewardTrunc = join(tmp, "reward-trunc.txt");
      const rTrunc = spawnSync("python3", [join(destTrunc, "tests/grade.py")], {
        encoding: "utf8",
        env: { ...process.env, LANEB_TESTS_DIR: join(destTrunc, "tests"), LANEB_REPO_DIR: repoKill, LANEB_WORK_DIR: repoKill, LANEB_REWARD_PATH: rewardTrunc, LANEB_MODEL_PATCH: emptyModelPatch },
      });
      expect(rTrunc.status).toBe(1);
      expect(rTrunc.stderr).toContain("missing print mark");
      expect(existsSync(rewardTrunc)).toBe(false);

      // Positive: test & print commands writing stderr without trailing newline still emit framed SM_EXIT and done sentinel and grade 1 cleanly
      const srcNoNl = join(tmp, "src-nonl");
      makeSmUnitFixture(srcNoNl, task, {
        baseCommit: baseKill,
        commands: { rebuild: ["printf 'built-no-nl'"], test: ["printf 'PASS:test_existing\nPASS:test_bug_fixed'"], print: ["printf 'trailing-stderr-no-nl' >&2"] },
        oracle: { verdict: "kept", f2p_ok: true, f2p: ["test_bug_fixed"], stable: ["test_existing"], rebuild_rule: { applies: true, fixed_rebuild_exits: [[0]] } },
      });
      const destNoNl = join(tmp, "dest-nonl");
      materializeMultiLang(srcNoNl, task, destNoNl, { runtimeStages: "# s", runtimeCopy: "RUN echo ok\n", network: "allowlist" });
      const rewardNoNl = join(tmp, "reward-nonl.txt");
      const rNoNl = spawnSync("python3", [join(destNoNl, "tests/grade.py")], {
        encoding: "utf8",
        env: { ...process.env, LANEB_TESTS_DIR: join(destNoNl, "tests"), LANEB_REPO_DIR: repoKill, LANEB_WORK_DIR: repoKill, LANEB_REWARD_PATH: rewardNoNl, LANEB_MODEL_PATCH: emptyModelPatch },
      });
      expect([rNoNl.status, rNoNl.stderr, readFileSync(rewardNoNl, "utf8").trim()]).toEqual([0, "", "1"]);

      // --- #4: tableGate enforces payload_pins_sha256 for MultiLang v2 weeks while leaving v1 unaffected ---
      const tars = { candidate: NONE_TAR_SHA256, stable: NONE_TAR_SHA256, none: NONE_TAR_SHA256 };
      const v2ManPath = join(REPO, CHANGE9, "task-set-v2.json");
      const v2ManSha = sha256File(v2ManPath);
      const pinGood = "1".repeat(64);
      const pinOther = "2".repeat(64);
      const v2WeekPinned = makeWeek({
        task_set: "v2",
        task_set_file: v2ManPath,
        task_set_sha256: v2ManSha,
        multilang_payload_pins_sha256: pinGood,
        contamination: {},
        contamination_searched: ["candidate", "stable", "cx-candidate", "cx-stable"],
        arms: { pass: true, tars },
      });
      const rowGood = makeWeeklyRow({ trial: "tg-1", task: spec.run[0]!, wing: "opus", arm: "candidate", payload_pins_sha256: pinGood });
      expect(tableGate(v2WeekPinned, [rowGood])).toEqual([]);
      expect(tableGate(v2WeekPinned, [{ ...rowGood, payload_pins_sha256: undefined }])[0]).toContain("missing a verified payload_pins_sha256");
      expect(tableGate(v2WeekPinned, [{ ...rowGood, payload_pins_sha256: pinOther }])[0]).toContain("not this week's frozen " + pinGood);
      expect(tableGate(v2WeekPinned, [{ ...rowGood, outcome: "infra", pass: false, payload_pins_sha256: pinOther }])[0]).toContain("not this week's frozen " + pinGood);
      expect(tableGate({ ...v2WeekPinned, multilang_payload_pins_sha256: null }, [rowGood])[0]).toContain("no frozen multilang_payload_pins_sha256");
      // v1 week remains unaffected without payload_pins_sha256
      const v1Week = makeWeek({ task_set: "v1", contamination: {}, contamination_searched: ["candidate", "stable", "cx-candidate", "cx-stable"], arms: { pass: true, tars } });
      expect(tableGate(v1Week, [{ ...rowGood, payload_pins_sha256: undefined }])).toEqual([]);

      // --- #5: pilot-report --week rejects unstarted pilot missing run_id (in plan.json OR in archived table rows) ---
      if (createdManifestDir) mkdirSync(weeklyManifestDir, { recursive: true });
      const stubShas: Record<string, string> = { candidate: "c".repeat(64), stable: "s".repeat(64), none: NONE_TAR_SHA256 };
      const shaByArm: Record<string, string> = { ...stubShas };
      for (const arm of ["candidate", "stable", "none"] as const) {
        const f = join(weeklyManifestDir, arm + ".json");
        if (existsSync(f)) shaByArm[arm] = JSON.parse(readFileSync(f, "utf8")).tar.sha256;
        else { writeFileSync(f, JSON.stringify({ arm, tar: { sha256: stubShas[arm] } }) + "\n"); createdFiles.push(f); }
      }
      const pinsPathWeek = join(tmp, "pins-week-5.json");
      writeFileSync(pinsPathWeek, JSON.stringify({ payload_digests: Object.fromEntries([...spec.run, ...spec.pilot].map((id) => [id, "sha256:" + "5".repeat(64)])) }) + "\n");
      const pinsSha5 = sha256File(pinsPathWeek);
      const week5 = join(tmp, "week-5");
      mkdirSync(week5, { recursive: true });
      writeFileSync(join(week5, "week.json"), JSON.stringify(makeWeek({ task_set: "v2", task_set_file: v2ManPath, task_set_sha256: v2ManSha, multilang_payload_pins_file: pinsPathWeek, multilang_payload_pins_sha256: pinsSha5 }), null, 2) + "\n");
      const unstartedWork = join(tmp, "pilot-unstarted");
      mkdirSync(unstartedWork, { recursive: true });
      writeFileSync(join(unstartedWork, "task-set.json"), readFileSync(v2ManPath));
      writeFileSync(join(unstartedWork, "multilang-payload-pins.json"), readFileSync(pinsPathWeek));
      writeFileSync(join(unstartedWork, "pilot-task-set.json"), JSON.stringify({ task_set: "v2", task_set_file: "task-set.json", task_set_sha256: v2ManSha, multilang_payload_pins_file: "multilang-payload-pins.json", multilang_payload_pins_sha256: pinsSha5 }));
      // Case 5a: unstarted --work with plan.json missing run_id -> refused
      writeFileSync(join(unstartedWork, "plan.json"), JSON.stringify({ item: "weekly-pilot", task_set: "swerebench-multilang", parts: [{ name: "pilot" }], inputs: { "week:task_set": "v2", "week:task_set_sha256": v2ManSha, "week:multilang_payload_pins_sha256": pinsSha5 } }));
      let pIdx = 0;
      const archivedSamePinNoRun = spec.pilot.flatMap((tid) => (["candidate", "stable", "none"] as const).map((arm) => makeWeeklyRow({ trial: "arch-" + ++pIdx, task: tid, wing: "opus", arm, part: "pilot", tar_sha256: shaByArm[arm], payload_pins_sha256: pinsSha5 })));
      const archivedTableNoRun = join(tmp, "archived-no-run.jsonl");
      writeFileSync(archivedTableNoRun, archivedSamePinNoRun.map((r) => JSON.stringify(r)).join("\n") + "\n");
      expect(await weeklyMain(["pilot-report", archivedTableNoRun, "--work", unstartedWork, "--week", week5])).toBe(2);
      // Case 5b: unstarted --work WITH plan.run_id paired with archived same-pin table lacking run_id -> STILL refused
      writeFileSync(join(unstartedWork, "plan.json"), JSON.stringify({ item: "weekly-pilot", run_id: "run-fresh-5", task_set: "swerebench-multilang", parts: [{ name: "pilot" }], inputs: { "week:task_set": "v2", "week:task_set_sha256": v2ManSha, "week:multilang_payload_pins_sha256": pinsSha5 } }));
      expect(await weeklyMain(["pilot-report", archivedTableNoRun, "--work", unstartedWork, "--week", week5])).toBe(2);
      // Case 5c: missing --work entirely on v2 --week -> refused
      expect(await weeklyMain(["pilot-report", archivedTableNoRun, "--week", week5])).toBe(2);

      // Case 5d: weekly smoke refuses stale/missing payload_pins_sha256 on v2 without writing smoke into week.json
      const smokeGoodRows = archivedSamePinNoRun.map((r) => ({ ...r, part: "smoke" }));
      const smokeGoodTable = join(tmp, "smoke-good-pin.jsonl");
      writeFileSync(smokeGoodTable, smokeGoodRows.map((r) => JSON.stringify(r)).join("\n") + "\n");
      const smokeBadPinTable = join(tmp, "smoke-bad-pin.jsonl");
      writeFileSync(smokeBadPinTable, smokeGoodRows.map((r) => JSON.stringify({ ...r, payload_pins_sha256: pinOther })).join("\n") + "\n");
      const smokeNoPinTable = join(tmp, "smoke-no-pin.jsonl");
      writeFileSync(smokeNoPinTable, smokeGoodRows.map((r) => JSON.stringify({ ...r, payload_pins_sha256: undefined })).join("\n") + "\n");
      expect(await weeklyMain(["smoke", smokeBadPinTable, week5])).toBe(2);
      expect(await weeklyMain(["smoke", smokeNoPinTable, week5])).toBe(2);
      expect(JSON.parse(readFileSync(join(week5, "week.json"), "utf8")).smoke).toBeNull();
      // Matching payload_pins_sha256 passes smoke pin gate cleanly
      expect(await weeklyMain(["smoke", smokeGoodTable, week5])).toBe(0);
      expect(JSON.parse(readFileSync(join(week5, "week.json"), "utf8")).smoke?.rig).toEqual([]);

      // Case 5e: pulled-trial fallback ignores stale directories outside plan.parts and binds each row to its own part
      const stalePartDir = join(unstartedWork, "pilot-stale");
      mkdirSync(join(stalePartDir, "pulled/jobs/job-old"), { recursive: true });
      writeFileSync(join(stalePartDir, "manifest.json"), JSON.stringify({ multilang_payload_pins_sha256: pinsSha5 }));
      for (const r of archivedSamePinNoRun) {
        const td = join(stalePartDir, "pulled/jobs/job-old", r.trial);
        mkdirSync(td, { recursive: true });
        writeFileSync(join(td, "result.json"), JSON.stringify({ trial_name: r.trial }));
      }
      // plan.parts only has "pilot", NOT "pilot-stale" -> archived table without run_id MUST still be refused!
      expect(await weeklyMain(["pilot-report", archivedTableNoRun, "--work", unstartedWork, "--week", week5])).toBe(2);
      // Once matching pulled trials exist under planned part "pilot", pilot-report succeeds
      const activePartDir = join(unstartedWork, "pilot");
      mkdirSync(join(activePartDir, "pulled/jobs/job-new"), { recursive: true });
      writeFileSync(join(activePartDir, "manifest.json"), JSON.stringify({ multilang_payload_pins_sha256: pinsSha5 }));
      for (const r of archivedSamePinNoRun) {
        const td = join(activePartDir, "pulled/jobs/job-new", r.trial);
        mkdirSync(td, { recursive: true });
        writeFileSync(join(td, "result.json"), JSON.stringify({ trial_name: r.trial }));
      }
      expect(await weeklyMain(["pilot-report", archivedTableNoRun, "--work", unstartedWork, "--week", week5])).toBe(0);
      // Cross-attempt mismatch: rows claiming part "pilot-a2" cannot authenticate against trials pulled only under "pilot"
      const crossAttemptTable = join(tmp, "cross-attempt.jsonl");
      writeFileSync(crossAttemptTable, archivedSamePinNoRun.map((r) => JSON.stringify({ ...r, part: "pilot-a2" })).join("\n") + "\n");
      expect(await weeklyMain(["pilot-report", crossAttemptTable, "--work", unstartedWork, "--week", week5])).toBe(2);

      // --- #6: checkMultiLangPartManifest requires authenticated expectedPinsFile AND verifies environment/Dockerfile tree digest & FROM ---
      const armDir = join(tmp, "arms-6");
      mkdirSync(armDir, { recursive: true });
      writeFileSync(join(armDir, "w50stub.tar"), "stub-tar-bytes");
      const pinsPath6 = join(tmp, "pins-6.json");
      const exp6 = spawnSync(process.execPath, [join(REPO, "quick/laneb/runner/prepare-run.ts"), "--export-multilang-pins", pinsPath6], {
        cwd: REPO,
        encoding: "utf8",
        env: { ...process.env, SWEREBENCH_MULTILANG: srcP2pFixed, TASKS: task.id },
      });
      expect(exp6.status).toBe(0);
      const pinsSha6 = sha256File(pinsPath6);
      const prepDir6 = join(tmp, "part-prep-6");
      const prep6 = spawnSync(process.execPath, [join(REPO, "quick/laneb/runner/prepare-run.ts"), prepDir6, "p1", "claude-opus-5-5", "w50stub", armDir, "1", "1"], {
        cwd: REPO,
        encoding: "utf8",
        env: { ...process.env, TASK_SET: "swerebench-multilang", SWEREBENCH_MULTILANG: srcP2pFixed, TASKS: task.id, ALLOW_UNREGISTERED_ARMS: "1", MULTILANG_PAYLOAD_PINS: pinsPath6, MULTILANG_PAYLOAD_PINS_SHA256: pinsSha6 },
      });
      expect(prep6.status).toBe(0);
      expect(multiLangTreeDigest(join(prepDir6, "tasks", task.id))).toBe(treeDigest(join(prepDir6, "tasks", task.id)));
      // Missing expectedPinsFile or expectedPinSha -> refused
      expect(() => checkMultiLangPartManifest(prepDir6, pinsSha6, undefined, [task.id])).toThrow(/expectedPinsFile/);
      expect(() => checkMultiLangPartManifest(prepDir6, undefined, pinsPath6, [task.id])).toThrow(/expectedPinSha/);
      // Tampering environment/Dockerfile -> caught by tree digest check
      const envDfPath = join(prepDir6, "tasks", task.id, "environment/Dockerfile");
      const origEnvDf = readFileSync(envDfPath, "utf8");
      writeFileSync(envDfPath, origEnvDf + "\nRUN echo tampered\n");
      expect(() => checkMultiLangPartManifest(prepDir6, pinsSha6, pinsPath6, [task.id])).toThrow(/tree digest \(including environment\/Dockerfile\)/);
      // Tampering environment/Dockerfile FROM AND forging manifest.json digest -> STILL caught against pinned tests/Dockerfile FROM
      const manPath6 = join(prepDir6, "manifest.json");
      const origMan6 = readFileSync(manPath6, "utf8");
      writeFileSync(envDfPath, origEnvDf.replace(task.digest, "sha256:" + "f".repeat(64)));
      const forgedMan6 = JSON.parse(origMan6);
      forgedMan6.tasks[task.id].digest = multiLangTreeDigest(join(prepDir6, "tasks", task.id));
      writeFileSync(manPath6, JSON.stringify(forgedMan6, null, 2) + "\n");
      expect(() => checkMultiLangPartManifest(prepDir6, pinsSha6, pinsPath6, [task.id])).toThrow(/environment\/Dockerfile FROM .* differs from pinned tests\/Dockerfile FROM/);
      // Restore -> clean pass (including manifest-hash binding to plan.json)
      writeFileSync(envDfPath, origEnvDf);
      writeFileSync(manPath6, origMan6);
      const origManSha6 = sha256File(manPath6);
      expect(() => checkMultiLangPartManifest(prepDir6, pinsSha6, pinsPath6, [task.id], origManSha6)).not.toThrow();
      // Swapping environment/Dockerfile + re-digesting manifest.json with same FROM is caught by expectedManifestSha
      writeFileSync(envDfPath, origEnvDf + "\n# swapped-runtime\n");
      const swappedMan6 = JSON.parse(origMan6);
      swappedMan6.tasks[task.id].digest = multiLangTreeDigest(join(prepDir6, "tasks", task.id));
      writeFileSync(manPath6, JSON.stringify(swappedMan6, null, 2) + "\n");
      expect(() => checkMultiLangPartManifest(prepDir6, pinsSha6, pinsPath6, [task.id], origManSha6)).toThrow(/does not match prepared plan pin/);
      writeFileSync(envDfPath, origEnvDf);
      writeFileSync(manPath6, origMan6);
      // Symlink planted inside materialized task dir is refused cleanly via lstatSync
      const symEscape = join(prepDir6, "tasks", task.id, "environment", "escape.link");
      symlinkSync("/nonexistent-escape-target", symEscape);
      expect(() => checkMultiLangPartManifest(prepDir6, pinsSha6, pinsPath6, [task.id], origManSha6)).toThrow(/symlink/);
      rmSync(symEscape, { force: true });
      expect(() => checkMultiLangPartManifest(prepDir6, pinsSha6, pinsPath6, [task.id], origManSha6)).not.toThrow();

      // Re-verify isolated quick/laneb/ host-status loads with zero imports outside quick/laneb/
      const isoTmp = join(tmp, "isolated-host-status");
      const isoLaneb = join(isoTmp, "laneb");
      const isoHostRoot = join(isoTmp, "hostroot");
      mkdirSync(join(isoHostRoot, "ledger"), { recursive: true });
      mkdirSync(join(isoHostRoot, "work"), { recursive: true });
      writeFileSync(join(isoHostRoot, "host.env"), "LEDGER_PORT=59998\n");
      cpSync(join(REPO, "quick/laneb"), isoLaneb, { recursive: true });
      const isoRun = spawnSync(process.execPath, [join(isoLaneb, "l1/l1.ts"), "host-status", isoHostRoot], { cwd: isoTmp, encoding: "utf8" });
      expect(isoRun.status).toBe(0);
      expect(JSON.parse(isoRun.stdout.trim())).toMatchObject({ bound: null, parts: {} });

      // --- #7: JS snapshot stripper resolves symlinked parent directories via fs.realpathSync before unlinking imports ---
      const symlinkCheck = spawnSync("python3", [
        "-c",
        [
          "import os, pathlib, shutil, subprocess, sys",
          "sys.path.insert(0, sys.argv[1])",
          "import ast, laneb_weekly_immunity as imm",
          "hooks_tree = ast.parse(pathlib.Path(sys.argv[1], 'laneb_hooks.py').read_text())",
          "py_strip = next(ast.literal_eval(n.value) for n in hooks_tree.body if isinstance(n, ast.Assign) and any(getattr(t, 'id', None) == 'STRIP_SNAPSHOT' for t in n.targets))",
          "tmp = pathlib.Path(sys.argv[2])",
          "py_bin = shutil.which('python3')",
          "node_bin = shutil.which('node')",
          "bun_bin = sys.argv[3]",
          "assert py_bin and node_bin and bun_bin",
          "seen_removed = {}",
          "for label, bin_map, py_payload in (('python3', {'python3': py_bin}, py_strip), ('node', {'node': node_bin}, 'exit 127'), ('bun', {'bun': bun_bin}, 'exit 127')):",
          "    outer = tmp / ('sym-' + label)",
          "    outside = outer / 'outside'",
          "    repo = outer / 'repo'",
          "    outside.mkdir(parents=True)",
          "    (outside / 'secret.md').write_text('outside-dir-secret' + chr(10))",
          "    (outside / 'secret2.md').write_text('outside-file-secret' + chr(10))",
          "    (repo / 'docs').mkdir(parents=True)",
          "    (repo / 'docs' / 'extra.md').write_text('inside-import' + chr(10))",
          "    (repo / 'root_import.md').write_text('root-level-import' + chr(10))",
          "    os.symlink(outside, repo / 'linkdir')",
          "    os.symlink(outside / 'secret2.md', repo / 'docs' / 'filelink.md')",
          "    (repo / 'CLAUDE.md').write_text('load @linkdir/secret.md @docs/filelink.md @docs/extra.md @root_import.md' + chr(10))",
          "    bdir = outer / 'bin'",
          "    bdir.mkdir()",
          "    for k, v in bin_map.items():",
          "        os.symlink(v, bdir / k)",
          "    def exec_probe(probe, root, payload):",
          "        r = subprocess.run(['/bin/sh', '-c', probe, '_', root], input=payload, capture_output=True, env={'PATH': str(bdir)})",
          "        return r.returncode, r.stdout.decode(), r.stderr.decode()",
          "    removed = imm.run_weekly_strip_snapshot(exec_probe, str(repo), py_payload)",
          "    seen_removed[label] = removed",
          "    assert 'CLAUDE.md' in removed and 'docs/extra.md' in removed and 'root_import.md' in removed, (label, removed)",
          "    assert not any('secret' in r or 'linkdir' in r or 'filelink' in r for r in removed), (label, removed)",
          "    assert (outside / 'secret.md').read_text() == 'outside-dir-secret' + chr(10), label",
          "    assert (outside / 'secret2.md').read_text() == 'outside-file-secret' + chr(10), label",
          "    assert os.path.lexists(repo / 'docs' / 'filelink.md'), label",
          "    assert not (repo / 'CLAUDE.md').exists() and not (repo / 'docs' / 'extra.md').exists() and not (repo / 'root_import.md').exists(), label",
          "assert seen_removed['python3'] == seen_removed['node'] == seen_removed['bun'], seen_removed",
        ].join("\n"),
        join(REPO, "quick/laneb/runner/agent"),
        tmp,
        process.execPath,
      ], { encoding: "utf8" });
      expect(symlinkCheck.stderr).toBe("");
      expect(symlinkCheck.status).toBe(0);
    } finally {
      for (const f of createdFiles) rmSync(f, { force: true });
      if (createdManifestDir) rmSync(weeklyManifestDir, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test("p3 surgical blockers: score.ts protected/test reset parity, --no-renames conflict reward=0, launchDir fail-closed manifest sha, pilot-report --work without --week, and all-row multiLangPinGate", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "w50-p3-blockers-"));
    const weeklyManifestDir = join(REPO, "quick/laneb/arms/manifests/weekly");
    const createdFiles: string[] = [];
    try {
      const poolList = loadMultiLangPool(join(REPO, MULTILANG_POOL_FILE), MULTILANG_POOL_SHA256);
      const rustTask = poolList.find((u) => u.language === "rust") ?? poolList[0]!;
      const pyTask = poolList.find((u) => u.language === "python") ?? poolList[0]!;
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      };
      const initRepo = (dir: string, files: Record<string, string>) => {
        mkdirSync(dir, { recursive: true });
        for (const [rel, body] of Object.entries(files)) {
          mkdirSync(join(dir, rel, ".."), { recursive: true });
          writeFileSync(join(dir, rel), body);
        }
        expect(spawnSync("git", ["init", "-q"], { cwd: dir, env: gitEnv }).status).toBe(0);
        expect(spawnSync("git", ["add", "."], { cwd: dir, env: gitEnv }).status).toBe(0);
        expect(spawnSync("git", ["commit", "-q", "-m", "base"], { cwd: dir, env: gitEnv }).status).toBe(0);
        return spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8", env: gitEnv }).stdout.trim();
      };
      const makeSmUnit = (dir: string, t: MultiLangPoolTask, opts: {
        baseCommit: string;
        fixFiles: string[];
        commands: { rebuild: string[]; test: string[]; print: string[] };
        testPatch: string;
        fixTestsPatch?: string;
      }) => makeSmUnitFixture(dir, t, {
        baseCommit: opts.baseCommit,
        fixFiles: opts.fixFiles,
        commands: opts.commands,
        testPatch: opts.testPatch,
        ...(opts.fixTestsPatch !== undefined ? { fixTestsPatch: opts.fixTestsPatch } : {}),
      });

      // --- #1 (p3/red-team#1): Protected files (CMakeLists.txt, conftest.py) and non-regex test.patch helpers reset to HEAD matching score.ts:121 ---
      const repoProt = join(tmp, "repo-prot");
      const baseProt = initRepo(repoProt, {
        "src/app.py": "def val():\n    return 0\n",
        "tests/CMakeLists.txt": "add_test(existing)\n",
        "conftest.py": "ALLOW_CHEAT = False\n",
        "tools/fixture_helper.dat": "BASE_HELPER\n",
        "run.sh": "#!/bin/sh\ngrep -qx 'ALLOW_CHEAT = False' conftest.py || { echo FAIL:test_existing; exit 0; }\ngrep -qx 'OFFICIAL_TEST_TARGET' tests/CMakeLists.txt || { echo FAIL:test_existing; exit 0; }\ngrep -qx 'OFFICIAL_HELPER' tools/fixture_helper.dat || { echo FAIL:test_existing; exit 0; }\necho PASS:test_existing\ngrep -q 'return 42' src/app.py && echo PASS:test_bug_fixed || echo FAIL:test_bug_fixed\n",
      });
      const protTestPatch = [
        "diff --git a/tests/CMakeLists.txt b/tests/CMakeLists.txt",
        "--- a/tests/CMakeLists.txt",
        "+++ b/tests/CMakeLists.txt",
        "@@ -1 +1,2 @@",
        " add_test(existing)",
        "+OFFICIAL_TEST_TARGET",
        "diff --git a/tools/fixture_helper.dat b/tools/fixture_helper.dat",
        "--- a/tools/fixture_helper.dat",
        "+++ b/tools/fixture_helper.dat",
        "@@ -1 +1,2 @@",
        " BASE_HELPER",
        "+OFFICIAL_HELPER",
        "",
      ].join("\n");
      const srcProt = join(tmp, "src-prot");
      makeSmUnit(srcProt, pyTask, {
        baseCommit: baseProt,
        fixFiles: ["src/app.py"],
        commands: { rebuild: [], test: ["sh run.sh"], print: [] },
        testPatch: protTestPatch,
      });
      const destProt = join(tmp, "dest-prot");
      materializeMultiLang(srcProt, pyTask, destProt, { runtimeStages: "# s", runtimeCopy: "RUN echo ok\n", network: "allowlist" });

      // Model fixes src/app.py AND edits overlapping protected tests/CMakeLists.txt + untouched protected conftest.py + new protected pytest.ini + overlapping non-regex tools/fixture_helper.dat -> all protected & test targets revert to HEAD, test.patch applies cleanly, run grades 1!
      const patchProtAndFix = join(tmp, "model-prot-and-fix.patch");
      writeFileSync(patchProtAndFix, [
        "diff --git a/src/app.py b/src/app.py",
        "--- a/src/app.py",
        "+++ b/src/app.py",
        "@@ -1,2 +1,2 @@",
        " def val():",
        "-    return 0",
        "+    return 42",
        "diff --git a/tests/CMakeLists.txt b/tests/CMakeLists.txt",
        "--- a/tests/CMakeLists.txt",
        "+++ b/tests/CMakeLists.txt",
        "@@ -1 +1,2 @@",
        " add_test(existing)",
        "+MODEL_OVERLAPPING_CMAKE_EDIT",
        "diff --git a/conftest.py b/conftest.py",
        "--- a/conftest.py",
        "+++ b/conftest.py",
        "@@ -1 +1 @@",
        "-ALLOW_CHEAT = False",
        "+ALLOW_CHEAT = True",
        "diff --git a/pytest.ini b/pytest.ini",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/pytest.ini",
        "@@ -0,0 +1 @@",
        "+[pytest]",
        "diff --git a/tools/fixture_helper.dat b/tools/fixture_helper.dat",
        "--- a/tools/fixture_helper.dat",
        "+++ b/tools/fixture_helper.dat",
        "@@ -1 +1,2 @@",
        " BASE_HELPER",
        "+MODEL_HELPER_CONFLICT",
        "",
      ].join("\n"));
      const rewardProtOk = join(tmp, "reward-prot-ok.txt");
      const rProtOk = spawnSync("python3", [join(destProt, "tests/grade.py")], {
        encoding: "utf8",
        env: { ...process.env, LANEB_TESTS_DIR: join(destProt, "tests"), LANEB_REPO_DIR: repoProt, LANEB_WORK_DIR: repoProt, LANEB_REWARD_PATH: rewardProtOk, LANEB_MODEL_PATCH: patchProtAndFix },
      });
      expect([rProtOk.status, rProtOk.stderr, readFileSync(rewardProtOk, "utf8").trim()]).toEqual([0, "", "1"]);
      expect(existsSync(join(repoProt, "pytest.ini"))).toBe(false);

      // Negative containment check: model ONLY tampers conftest.py + tools/fixture_helper.dat without fixing src/app.py -> reverted to HEAD, reward 0
      const patchProtCheatOnly = join(tmp, "model-prot-cheat.patch");
      writeFileSync(patchProtCheatOnly, [
        "diff --git a/conftest.py b/conftest.py",
        "--- a/conftest.py",
        "+++ b/conftest.py",
        "@@ -1 +1 @@",
        "-ALLOW_CHEAT = False",
        "+ALLOW_CHEAT = True",
        "diff --git a/tools/fixture_helper.dat b/tools/fixture_helper.dat",
        "--- a/tools/fixture_helper.dat",
        "+++ b/tools/fixture_helper.dat",
        "@@ -1 +1 @@",
        "-BASE_HELPER",
        "+CHEAT_HELPER",
        "",
      ].join("\n"));
      const rewardProtCheat = join(tmp, "reward-prot-cheat.txt");
      const rProtCheat = spawnSync("python3", [join(destProt, "tests/grade.py")], {
        encoding: "utf8",
        env: { ...process.env, LANEB_TESTS_DIR: join(destProt, "tests"), LANEB_REPO_DIR: repoProt, LANEB_WORK_DIR: repoProt, LANEB_REWARD_PATH: rewardProtCheat, LANEB_MODEL_PATCH: patchProtCheatOnly },
      });
      expect([rProtCheat.status, readFileSync(rewardProtCheat, "utf8").trim()]).toEqual([0, "0"]);

      // --- #5 (p3/outside-voice#5): --no-renames catches old path when model renames a source file targeted by fix-tests.patch ---
      const repoRen = join(tmp, "repo-rename");
      const baseRen = initRepo(repoRen, {
        "src/lib.rs": "pub fn answer() -> i32 { 0 }\n// line2\n// line3\n// line4\n#[cfg(test)]\nmod tests {}\n",
        "tests/run.sh": "#!/bin/sh\necho PASS:test_existing\necho PASS:test_bug_fixed\n",
      });
      const srcRen = join(tmp, "src-rename");
      makeSmUnit(srcRen, rustTask, {
        baseCommit: baseRen,
        fixFiles: ["src/lib.rs"],
        commands: { rebuild: [], test: ["sh tests/run.sh"], print: [] },
        testPatch: "",
        fixTestsPatch: [
          "diff --git a/src/lib.rs b/src/lib.rs",
          "--- a/src/lib.rs",
          "+++ b/src/lib.rs",
          "@@ -3,4 +3,5 @@",
          " // line3",
          " // line4",
          " #[cfg(test)]",
          " mod tests {}",
          "+// SPLIT_TEST",
          "",
        ].join("\n"),
      });
      const destRen = join(tmp, "dest-rename");
      materializeMultiLang(srcRen, rustTask, destRen, { runtimeStages: "# s", runtimeCopy: "RUN echo ok\n", network: "allowlist" });
      const patchRename = join(tmp, "model-rename.patch");
      writeFileSync(patchRename, [
        "diff --git a/src/lib.rs b/src/lib_moved.rs",
        "similarity index 100%",
        "rename from src/lib.rs",
        "rename to src/lib_moved.rs",
        "",
      ].join("\n"));
      const rewardRen = join(tmp, "reward-rename.txt");
      const rRen = spawnSync("python3", [join(destRen, "tests/grade.py")], {
        encoding: "utf8",
        env: { ...process.env, LANEB_TESTS_DIR: join(destRen, "tests"), LANEB_REPO_DIR: repoRen, LANEB_WORK_DIR: repoRen, LANEB_REWARD_PATH: rewardRen, LANEB_MODEL_PATCH: patchRename },
      });
      expect([rRen.status, existsSync(rewardRen), readFileSync(rewardRen, "utf8").trim()]).toEqual([0, true, "0"]);

      // Control: corrupt fix-tests.patch that fails on clean HEAD stays ungraded (exit 1, no reward.txt) even after rename
      const destRenCorrupt = join(tmp, "dest-rename-corrupt");
      cpSync(destRen, destRenCorrupt, { recursive: true });
      writeFileSync(join(destRenCorrupt, "tests/fix-tests.patch"), "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-NO_SUCH_LINE\n+BAD\n");
      const rewardRenCorrupt = join(tmp, "reward-rename-corrupt.txt");
      const rRenCorrupt = spawnSync("python3", [join(destRenCorrupt, "tests/grade.py")], {
        encoding: "utf8",
        env: { ...process.env, LANEB_TESTS_DIR: join(destRenCorrupt, "tests"), LANEB_REPO_DIR: repoRen, LANEB_WORK_DIR: repoRen, LANEB_REWARD_PATH: rewardRenCorrupt, LANEB_MODEL_PATCH: patchRename },
      });
      expect([rRenCorrupt.status, existsSync(rewardRenCorrupt)]).toEqual([1, false]);

      // --- #2 (p3/outside-voice#2): verifyMultiLangLaunchPart fails closed when plan.inputs / relaunch / rerun manifest sha is absent ---
      const pinsPath2 = join(tmp, "pins-p3-2.json");
      const exp2 = spawnSync(process.execPath, [join(REPO, "quick/laneb/runner/prepare-run.ts"), "--export-multilang-pins", pinsPath2], {
        cwd: REPO,
        encoding: "utf8",
        env: { ...process.env, SWEREBENCH_MULTILANG: srcProt, TASKS: pyTask.id },
      });
      expect(exp2.status).toBe(0);
      const pinsSha2 = sha256File(pinsPath2);
      const launchWork = join(tmp, "launch-work");
      const p1Dir = join(launchWork, "p1");
      const p1RelaunchDir = join(launchWork, "p1-relaunch");
      const p1A2Dir = join(launchWork, "p1-a2");
      const armDir2 = join(tmp, "arms-p3-2");
      mkdirSync(armDir2, { recursive: true });
      writeFileSync(join(armDir2, "w50p3stub.tar"), "stub");
      for (const dir of [p1Dir, p1RelaunchDir, p1A2Dir]) {
        const prep = spawnSync(process.execPath, [join(REPO, "quick/laneb/runner/prepare-run.ts"), dir, "p3-2", "claude-opus-5-5", "w50p3stub", armDir2, "1", "1"], {
          cwd: REPO,
          encoding: "utf8",
          env: { ...process.env, TASK_SET: "swerebench-multilang", SWEREBENCH_MULTILANG: srcProt, TASKS: pyTask.id, ALLOW_UNREGISTERED_ARMS: "1", MULTILANG_PAYLOAD_PINS: pinsPath2, MULTILANG_PAYLOAD_PINS_SHA256: pinsSha2 },
        });
        expect(prep.status).toBe(0);
      }
      const p1ManSha = sha256File(join(p1Dir, "manifest.json"));
      const p1RelSha = sha256File(join(p1RelaunchDir, "manifest.json"));
      const p1A2Sha = sha256File(join(p1A2Dir, "manifest.json"));
      const basePart = { name: "p1", prefix: "p1", rects: [{ tasks: [pyTask.id], arms: ["none"], attempts: 1 }] };
      const relPart = { name: "p1-relaunch", prefix: "p1r", rects: [{ tasks: [pyTask.id], arms: ["none"], attempts: 1 }], relaunch_of: "p1" };
      const a2Part = { name: "p1-a2", prefix: "p1a", rects: [{ tasks: [pyTask.id], arms: ["none"], attempts: 1 }], attempt_of: "p1" };
      const basePlan: any = {
        item: "ws-test",
        run_id: "r1",
        cap_usd: 10,
        model: "anthropic/claude-opus-5-5",
        task_set: "swerebench-multilang",
        cells: "cells",
        seed: 1,
        concurrent: 1,
        parts: [basePart],
        inputs: { "week:multilang_payload_pins_sha256": pinsSha2 },
        git_head: "a".repeat(40),
        host_ttl_hours: 4,
      };
      // Negative: legacy plan.json missing part_manifest:p1 -> refused cleanly
      expect(() => verifyMultiLangLaunchPart(launchWork, basePlan, basePart, { file: pinsPath2, sha256: pinsSha2 })).toThrow(/missing prepared manifest sha256 pin.*re-prepare/);
      // Negative: relaunch/rerun without manifest_sha256 -> refused cleanly
      expect(() => verifyMultiLangLaunchPart(launchWork, basePlan, relPart, { file: pinsPath2, sha256: pinsSha2 })).toThrow(/p1\.relaunch\.json manifest_sha256.*re-prepare/);
      expect(() => verifyMultiLangLaunchPart(launchWork, basePlan, a2Part, { file: pinsPath2, sha256: pinsSha2 })).toThrow(/p1\.rerun\.json manifest_sha256.*re-prepare/);
      // Positive: pinned base, relaunch, and rerun all pass
      const pinnedPlan = { ...basePlan, inputs: { ...basePlan.inputs, "part_manifest:p1": p1ManSha } };
      writeFileSync(join(launchWork, "p1.relaunch.json"), JSON.stringify({ manifest_sha256: p1RelSha }));
      writeFileSync(join(launchWork, "p1.rerun.json"), JSON.stringify({ manifest_sha256: p1A2Sha }));
      expect(() => verifyMultiLangLaunchPart(launchWork, pinnedPlan, basePart, { file: pinsPath2, sha256: pinsSha2 })).not.toThrow();
      expect(() => verifyMultiLangLaunchPart(launchWork, pinnedPlan, relPart, { file: pinsPath2, sha256: pinsSha2 })).not.toThrow();
      expect(() => verifyMultiLangLaunchPart(launchWork, pinnedPlan, a2Part, { file: pinsPath2, sha256: pinsSha2 })).not.toThrow();
      // Negative: tampered relaunch manifest.json after recording -> refused
      writeFileSync(join(p1RelaunchDir, "manifest.json"), readFileSync(join(p1RelaunchDir, "manifest.json"), "utf8") + " ");
      expect(() => verifyMultiLangLaunchPart(launchWork, pinnedPlan, relPart, { file: pinsPath2, sha256: pinsSha2 })).toThrow(/does not match prepared plan pin/);

      // --- #4 (p3/outside-voice#4): multiLangPinGate checks payload_pins_sha256 across ALL rows (including non-graded) ---
      const v2Spec = pinnedV2TaskSet();
      const pinGood4 = "e".repeat(64);
      const tars4 = { candidate: NONE_TAR_SHA256, stable: NONE_TAR_SHA256, none: NONE_TAR_SHA256 };
      const v2Week4 = makeWeek({
        task_set: "v2",
        task_set_file: join(REPO, CHANGE9, "task-set-v2.json"),
        task_set_sha256: v2Spec.sha256,
        multilang_payload_pins_sha256: pinGood4,
        contamination: {},
        contamination_searched: ["candidate", "stable", "cx-candidate", "cx-stable"],
        arms: { pass: true, tars: tars4 },
      });
      const v1Week4 = makeWeek({
        task_set: "v1",
        contamination: {},
        contamination_searched: ["candidate", "stable", "cx-candidate", "cx-stable"],
        arms: { pass: true, tars: tars4 },
      });
      const safetyRowUnpinned = makeWeeklyRow({ trial: "ng-1", task: v2Spec.run[0]!, wing: "opus", arm: "candidate", outcome: "cap_stop", pass: false, tar_sha256: NONE_TAR_SHA256, payload_pins_sha256: undefined });
      const infraRowUnpinned = makeWeeklyRow({ trial: "ng-2", task: v2Spec.run[0]!, wing: "opus", arm: "stable", outcome: "infra", pass: false, tar_sha256: NONE_TAR_SHA256, payload_pins_sha256: undefined });
      expect(multiLangPinGate(v2Week4, [safetyRowUnpinned])[0]).toContain("missing a verified payload_pins_sha256");
      expect(tableGate(v2Week4, [infraRowUnpinned])[0]).toContain("missing a verified payload_pins_sha256");
      expect(tableGate(v2Week4, [{ ...safetyRowUnpinned, payload_pins_sha256: pinGood4 }, { ...infraRowUnpinned, payload_pins_sha256: pinGood4 }])).toEqual([]);
      expect(tableGate(v1Week4, [safetyRowUnpinned])).toEqual([]);

      // --- #3 (p3/outside-voice#3): pilot-report <table> --work <pilot-work> enforces MultiLang v2 run_id/pulled binding even WITHOUT --week ---
      mkdirSync(weeklyManifestDir, { recursive: true });
      const stubShas3 = { candidate: "c".repeat(64), stable: "s".repeat(64), none: NONE_TAR_SHA256 } as const;
      const shaByArm3: Record<"candidate" | "stable" | "none", string> = { ...stubShas3 };
      for (const arm of ["candidate", "stable", "none"] as const) {
        const f = join(weeklyManifestDir, arm + ".json");
        if (existsSync(f)) {
          shaByArm3[arm] = JSON.parse(readFileSync(f, "utf8")).tar.sha256;
        } else {
          writeFileSync(f, JSON.stringify({ arm, tar: { sha256: stubShas3[arm] } }) + "\n");
          createdFiles.push(f);
        }
      }
      const v2ManPath3 = join(REPO, CHANGE9, "task-set-v2.json");
      const v2ManSha3 = sha256File(v2ManPath3);
      const pinsFile3 = join(tmp, "pilot-pins-3.json");
      writeFileSync(pinsFile3, JSON.stringify({ schema: 1, payload_digests: {} }, null, 2) + "\n");
      const pinsSha3 = sha256File(pinsFile3);
      const pilotWork3 = join(tmp, "pilot-work-no-week");
      mkdirSync(pilotWork3, { recursive: true });
      writeFileSync(join(pilotWork3, "task-set.json"), readFileSync(v2ManPath3));
      writeFileSync(join(pilotWork3, "multilang-payload-pins.json"), readFileSync(pinsFile3));
      writeFileSync(join(pilotWork3, "pilot-task-set.json"), JSON.stringify({
        task_set: "v2",
        task_set_file: "task-set.json",
        task_set_sha256: v2ManSha3,
        multilang_payload_pins_file: "multilang-payload-pins.json",
        multilang_payload_pins_sha256: pinsSha3,
      }));
      let idx3 = 0;
      const rowsNoRun3 = v2Spec.pilot.flatMap((tid) =>
        (["candidate", "stable", "none"] as const).map((arm) =>
          ({ ...makeWeeklyRow({ trial: "nw-" + ++idx3, task: tid, wing: "opus", arm, outcome: "graded", pass: true, tar_sha256: shaByArm3[arm], part: "pilot", payload_pins_sha256: pinsSha3 }), model: MODELS.opus.id }),
        ),
      );
      const tableNoRun3 = join(tmp, "table-no-run.jsonl");
      writeFileSync(tableNoRun3, rowsNoRun3.map((r) => JSON.stringify(r)).join("\n") + "\n");
      const tableWithRun3 = join(tmp, "table-with-run.jsonl");
      writeFileSync(tableWithRun3, rowsNoRun3.map((r) => JSON.stringify({ ...r, run_id: "run-noweek-3" })).join("\n") + "\n");

      // Unstarted --work without run_id (no --week) -> refused
      writeFileSync(join(pilotWork3, "plan.json"), JSON.stringify({ item: "weekly-pilot", task_set: "swerebench-multilang", parts: [{ name: "pilot" }], inputs: { "week:task_set": "v2", "week:task_set_sha256": v2ManSha3, "week:multilang_payload_pins_sha256": pinsSha3 } }));
      expect(await weeklyMain(["pilot-report", tableNoRun3, "--work", pilotWork3])).toBe(2);
      // Unstarted --work WITH run_id, archived table WITHOUT run_id (no --week) -> refused
      writeFileSync(join(pilotWork3, "plan.json"), JSON.stringify({ item: "weekly-pilot", run_id: "run-noweek-3", task_set: "swerebench-multilang", parts: [{ name: "pilot" }], inputs: { "week:task_set": "v2", "week:task_set_sha256": v2ManSha3, "week:multilang_payload_pins_sha256": pinsSha3 } }));
      expect(await weeklyMain(["pilot-report", tableNoRun3, "--work", pilotWork3])).toBe(2);
      // Matching run_id + payload_pins_sha256 (no --week) -> passes
      expect(await weeklyMain(["pilot-report", tableWithRun3, "--work", pilotWork3])).toBe(0);
      // Matching pulled trials under planned part "pilot" (no --week, even without row run_id) -> passes
      mkdirSync(join(pilotWork3, "pilot"), { recursive: true });
      writeFileSync(join(pilotWork3, "pilot", "manifest.json"), JSON.stringify({ multilang_payload_pins_sha256: pinsSha3 }));
      for (const r of rowsNoRun3) {
        const td = join(pilotWork3, "pilot/pulled/jobs/job-3", r.trial);
        mkdirSync(td, { recursive: true });
        writeFileSync(join(td, "result.json"), JSON.stringify({ trial_name: r.trial }));
      }
      expect(await weeklyMain(["pilot-report", tableNoRun3, "--work", pilotWork3])).toBe(0);
    } finally {
      for (const f of createdFiles) rmSync(f, { force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test("ensure_clean_base and multiLangBaseResetScript exclude /proc/self/mountinfo mounts two-way", () => {
    const tmp = mkdtempSync(join(tmpdir(), "w50-mountinfo-"));
    try {
      const poolList = loadMultiLangPool(join(REPO, MULTILANG_POOL_FILE), MULTILANG_POOL_SHA256);
      const task = poolList[0]!;
      const srcRoot = join(tmp, "src");
      const destDir = join(tmp, "mat");
      const baseSha = "a".repeat(40);
      makeSmUnitFixture(srcRoot, task, {
        baseCommit: baseSha,
        repoDir: "/testbed",
        workDir: "/testbed",
        oracle: { verdict: "kept", f2p: ["t::f2p"], stable: ["t::p2p"] },
      });
      materializeMultiLang(srcRoot, task, destDir, {
        runtimeStages: "FROM scratch AS laneb-rt",
        runtimeCopy: "WORKDIR /testbed",
        network: "allowlist",
      });
      const gradePath = join(destDir, "tests", "grade.py");
      expect(existsSync(gradePath)).toBe(true);

      const setupRepo = (name: string) => {
        const repo = join(tmp, name);
        mkdirSync(repo, { recursive: true });
        const git = (...args: string[]) => {
          const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: repo, encoding: "utf8" });
          expect(r.status).toBe(0);
          return r.stdout.trim();
        };
        git("init", "-q");
        writeFileSync(join(repo, "tracked.txt"), "base\n");
        git("add", "tracked.txt");
        git("commit", "-q", "-m", "base");
        const head = git("rev-parse", "HEAD");
        mkdirSync(join(repo, "mnt_tmp"));
        mkdirSync(join(repo, "mnt_tmp_other"));
        mkdirSync(join(repo, "nested/sub/vol[1]"), { recursive: true });
        mkdirSync(join(repo, "nested/junk"), { recursive: true });
        mkdirSync(join(repo, "mnt space"));
        writeFileSync(join(repo, "mnt_tmp_other/bye.txt"), "bye\n");
        writeFileSync(join(repo, "nested/sub/vol[1]/keep.txt"), "keep\n");
        writeFileSync(join(repo, "nested/junk/bye.txt"), "bye\n");
        writeFileSync(join(repo, "mnt space/keep.txt"), "keep\n");
        writeFileSync(join(repo, "mnt_file"), "keep\n");
        writeFileSync(join(repo, "stray.txt"), "bye\n");
        return { repo, head };
      };

      for (const mode of ["py", "sh"] as const) {
        // Positive: mounts under repo_dir (including symlinked path, spaces, glob chars, and file mounts) stay intact while non-mounted untracked files/dirs are cleaned.
        const pos = setupRepo("pos-" + mode);
        const linkPath = join(tmp, "link-" + mode);
        symlinkSync(pos.repo, linkPath);
        const miPos = join(tmp, "mi-pos-" + mode);
        writeFileSync(
          miPos,
          [
            "10 1 0:1 / / rw - overlay overlay rw",
            `11 10 0:2 / ${pos.repo}/mnt_tmp rw - ext4 /dev/sda rw`,
            `12 10 0:3 / ${pos.repo}/nested/sub/vol[1] rw - ext4 /dev/sda rw`,
            `13 10 0:4 / ${pos.repo}/mnt\\040space rw - ext4 /dev/sda rw`,
            `14 10 0:5 / ${pos.repo}/mnt_file rw - ext4 /dev/sda rw`,
            `15 10 0:6 / ${pos.repo} rw - ext4 /dev/sda rw`,
            "16 10 0:7 / /outside/mnt_tmp rw - ext4 /dev/sda rw",
          ].join("\n") + "\n",
        );
        if (mode === "py") {
          const r = spawnSync(
            "python3",
            [
              "-c",
              'import importlib.util, pathlib, sys; spec = importlib.util.spec_from_file_location("g", sys.argv[1]); mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod); mod.ensure_clean_base(pathlib.Path(sys.argv[2]), sys.argv[3], pathlib.Path(sys.argv[4]))',
              gradePath,
              linkPath,
              pos.head,
              miPos,
            ],
            { encoding: "utf8" },
          );
          expect(r.status).toBe(0);
        } else {
          const r = spawnSync("/bin/sh", ["-c", multiLangBaseResetScript(linkPath, pos.head, miPos)], { encoding: "utf8" });
          expect(r.status).toBe(0);
        }
        expect(existsSync(join(pos.repo, "mnt_tmp"))).toBe(true);
        expect(existsSync(join(pos.repo, "nested/sub/vol[1]/keep.txt"))).toBe(true);
        expect(existsSync(join(pos.repo, "mnt space/keep.txt"))).toBe(true);
        expect(existsSync(join(pos.repo, "mnt_file"))).toBe(true);
        expect(existsSync(join(pos.repo, "mnt_tmp_other"))).toBe(false);
        expect(existsSync(join(pos.repo, "nested/junk"))).toBe(false);
        expect(existsSync(join(pos.repo, "stray.txt"))).toBe(false);
        expect(existsSync(join(pos.repo, "tracked.txt"))).toBe(true);

        // Negative: without mountinfo entries under repo_dir, the same paths are cleaned by git clean -fdq.
        const neg = setupRepo("neg-" + mode);
        const miNeg = join(tmp, "mi-neg-" + mode);
        writeFileSync(miNeg, "10 1 0:1 / / rw - overlay overlay rw\n16 10 0:7 / /outside/mnt_tmp rw - ext4 /dev/sda rw\n");
        if (mode === "py") {
          const r = spawnSync(
            "python3",
            [
              "-c",
              'import importlib.util, pathlib, sys; spec = importlib.util.spec_from_file_location("g", sys.argv[1]); mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod); mod.ensure_clean_base(pathlib.Path(sys.argv[2]), sys.argv[3], pathlib.Path(sys.argv[4]))',
              gradePath,
              neg.repo,
              neg.head,
              miNeg,
            ],
            { encoding: "utf8" },
          );
          expect(r.status).toBe(0);
        } else {
          const r = spawnSync("/bin/sh", ["-c", multiLangBaseResetScript(neg.repo, neg.head, miNeg)], { encoding: "utf8" });
          expect(r.status).toBe(0);
        }
        expect(existsSync(join(neg.repo, "mnt_tmp"))).toBe(false);
        expect(existsSync(join(neg.repo, "nested/sub/vol[1]"))).toBe(false);
        expect(existsSync(join(neg.repo, "mnt space"))).toBe(false);
        expect(existsSync(join(neg.repo, "mnt_file"))).toBe(false);
        expect(existsSync(join(neg.repo, "mnt_tmp_other"))).toBe(false);
        expect(existsSync(join(neg.repo, "stray.txt"))).toBe(false);
        expect(existsSync(join(neg.repo, "tracked.txt"))).toBe(true);

        // Fail-closed: unreadable/missing mountinfo aborts BEFORE git clean -fdq so mounted data cannot be wiped
        const fc = setupRepo("failclosed-" + mode);
        writeFileSync(join(fc.repo, "mnt_tmp/keep.txt"), "keep\n");
        const missingMi = join(tmp, "missing-mi-" + mode);
        if (mode === "py") {
          const r = spawnSync(
            "python3",
            [
              "-c",
              'import importlib.util, pathlib, sys; spec = importlib.util.spec_from_file_location("g", sys.argv[1]); mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod); mod.ensure_clean_base(pathlib.Path(sys.argv[2]), sys.argv[3], pathlib.Path(sys.argv[4]))',
              gradePath,
              fc.repo,
              fc.head,
              missingMi,
            ],
            { encoding: "utf8" },
          );
          expect(r.status).not.toBe(0);
          expect(r.stderr).toContain("cannot read mountinfo");
        } else {
          const r = spawnSync("/bin/sh", ["-c", multiLangBaseResetScript(fc.repo, fc.head, missingMi)], { encoding: "utf8" });
          expect(r.status).not.toBe(0);
          expect(r.stderr).toContain("cannot read mountinfo");
        }
        expect(existsSync(join(fc.repo, "mnt_tmp/keep.txt"))).toBe(true);
        expect(existsSync(join(fc.repo, "stray.txt"))).toBe(true);

        // Trailing newline (\012) in mount point name is preserved by both Python and shell reset paths
        const nl = setupRepo("newline-" + mode);
        mkdirSync(join(nl.repo, "mnt_nl\n"), { recursive: true });
        writeFileSync(join(nl.repo, "mnt_nl\n/keep.txt"), "keep\n");
        const miNl = join(tmp, "mi-nl-" + mode);
        writeFileSync(miNl, `10 1 0:1 / / rw - overlay overlay rw\n17 10 0:8 / ${nl.repo}/mnt_nl\\012 rw - ext4 /dev/sda rw\n`);
        if (mode === "py") {
          const r = spawnSync(
            "python3",
            [
              "-c",
              'import importlib.util, pathlib, sys; spec = importlib.util.spec_from_file_location("g", sys.argv[1]); mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod); mod.ensure_clean_base(pathlib.Path(sys.argv[2]), sys.argv[3], pathlib.Path(sys.argv[4]))',
              gradePath,
              nl.repo,
              nl.head,
              miNl,
            ],
            { encoding: "utf8" },
          );
          expect(r.status).toBe(0);
        } else {
          const r = spawnSync("/bin/sh", ["-c", multiLangBaseResetScript(nl.repo, nl.head, miNl)], { encoding: "utf8" });
          expect(r.status).toBe(0);
        }
        expect(existsSync(join(nl.repo, "mnt_nl\n/keep.txt"))).toBe(true);
        expect(existsSync(join(nl.repo, "stray.txt"))).toBe(false);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test("materializeMultiLang strips upstream git remotes and toggles receive.shallowUpdate around TASK_SETUP two-way without payload-digest churn", () => {
    const tmp = mkdtempSync(join(tmpdir(), "w50-task-setup-remotes-"));
    try {
      const poolList = loadMultiLangPool(join(REPO, MULTILANG_POOL_FILE), MULTILANG_POOL_SHA256);
      const task = poolList.find((u) => u.id === "rust-lang__rustfmt-6840")!;
      const runtimeStages = readFileSync(join(REPO, "quick/laneb/runner/runtime-stages.Dockerfile"), "utf8");
      const baseRuntimeCopy = readFileSync(join(REPO, "quick/laneb/runner/runtime-copy.Dockerfile"), "utf8");
      const hmTaskSetup = readFileSync(join(REPO, "lanes/harness-mechanics/task-setup.Dockerfile"), "utf8");
      const codexTaskSetup = readFileSync(join(REPO, "lanes/codex-hooks/r/task-setup.Dockerfile"), "utf8");
      const hmRunLine = hmTaskSetup.split("\n").find((l) => l.startsWith("RUN "))!;
      const hmTaskSetupSh = hmRunLine.slice("RUN ".length);

      // 1. Verify Dockerfile ordering in both sm-unit.v1 and Harbor layouts (for /testbed and /testbed/repo)
      const smSrc = join(tmp, "sm-src");
      const smDir = join(smSrc, task.id);
      mkdirSync(join(smDir, "harbor/environment"), { recursive: true });
      const smFiles: Record<string, string> = {
        "fix.patch": "diff --git a/a b/a\n",
        "test.patch": "diff --git a/t b/t\n",
        "issue.md": "issue\n",
        "parser.py": "def parser(s): return {}\n",
        "harbor/task.toml": "[agent]\ntimeout_sec = 1800\n[verifier]\ntimeout_sec = 600\n",
        "harbor/environment/Dockerfile": `FROM docker.io/starryzhang/sweb.eval.x86_64.rust-lang_1776_rustfmt-6840@${task.digest}\nWORKDIR /testbed\n`,
        "harbor/instruction.md": "Fix it\n",
      };
      const smFileDigests: Record<string, string> = {};
      for (const [rel, body] of Object.entries(smFiles)) {
        writeFileSync(join(smDir, rel), body);
        smFileDigests[rel] = sha256Buf(body);
      }
      writeFileSync(join(smDir, "unit.json"), JSON.stringify({
        schema: "sm-unit.v1",
        id: task.id,
        source: "live-multilang",
        revision: MULTILANG_DATASET_REVISION,
        repo: task.repo,
        lang: task.language,
        base_commit: "a".repeat(40),
        repo_dir: "/testbed",
        work_dir: "/testbed",
        image: { ref: `docker.io/starryzhang/sweb.eval.x86_64.rust-lang_1776_rustfmt-6840@${task.digest}` },
        commands: { test: ["echo ok"], rebuild: [], print: [] },
        oracle: { verdict: "kept", f2p_ok: true, f2p: ["t1"], stable: ["t0"] },
        files: smFileDigests,
      }));

      const harborSrc = join(tmp, "harbor-src");
      const harborDir = join(harborSrc, task.id);
      mkdirSync(join(harborDir, "environment"), { recursive: true });
      mkdirSync(join(harborDir, "tests"), { recursive: true });
      writeFileSync(join(harborDir, "instruction.md"), "Harbor\n");
      writeFileSync(join(harborDir, "task.toml"), "[agent]\ntimeout_sec = 1800\n[verifier]\ntimeout_sec = 600\n");
      writeFileSync(join(harborDir, "environment/Dockerfile"), "FROM docker.io/example/img:latest\nWORKDIR /testbed\n");
      writeFileSync(join(harborDir, "tests/test.sh"), "#!/bin/sh\necho 1 > /logs/verifier/reward.txt\n");

      const smPlain = materializeMultiLang(smSrc, task, join(tmp, "out-sm-plain"), { runtimeStages, runtimeCopy: baseRuntimeCopy, network: "allowlist" });
      const smHm = materializeMultiLang(smSrc, task, join(tmp, "out-sm-hm"), { runtimeStages, runtimeCopy: baseRuntimeCopy + hmTaskSetup, network: "allowlist" });
      const smCodex = materializeMultiLang(smSrc, task, join(tmp, "out-sm-codex"), { runtimeStages, runtimeCopy: baseRuntimeCopy + codexTaskSetup, network: "allowlist" });

      const harborPlain = materializeMultiLang(harborSrc, task, join(tmp, "out-h-plain"), { runtimeStages, runtimeCopy: baseRuntimeCopy, network: "allowlist" });
      const harborHm = materializeMultiLang(harborSrc, task, join(tmp, "out-h-hm"), { runtimeStages, runtimeCopy: baseRuntimeCopy + hmTaskSetup, network: "allowlist" });
      const harborCodex = materializeMultiLang(harborSrc, task, join(tmp, "out-h-codex"), { runtimeStages, runtimeCopy: baseRuntimeCopy + codexTaskSetup, network: "allowlist" });

      // Zero pin churn: multiLangPayloadDigest matches pre-fix canonical digests byte for byte across all runtimeCopy variants
      expect(smPlain.payloadDigest).toBe("sha256:86d38466bc3be884217deda3b2be625314d9a51a9d8ef7bf3d9465a6eb9b3ed8");
      expect(smHm.payloadDigest).toBe(smPlain.payloadDigest);
      expect(smCodex.payloadDigest).toBe(smPlain.payloadDigest);
      expect(harborPlain.payloadDigest).toBe("sha256:d4fbd3abd78dc7e4d3aec7b1a5019121ad6a5cff9c2d40dfe46f710bc1f7239a");
      expect(harborHm.payloadDigest).toBe(harborPlain.payloadDigest);
      expect(harborCodex.payloadDigest).toBe(harborPlain.payloadDigest);

      const expectedPreLine = `RUN ${multiLangPreTaskSetupScript("/testbed")}`;
      const expectedPostLine = `RUN ${multiLangPostTaskSetupScript()}`;
      // Without TASK_SETUP (including comment-only mentions of HM_ORIGIN), environment/Dockerfile stays untouched
      for (const plainDir of [join(tmp, "out-sm-plain"), join(tmp, "out-h-plain")]) {
        const plainDf = readFileSync(join(plainDir, "environment/Dockerfile"), "utf8");
        expect(plainDf).not.toContain("receive.shallowUpdate");
        expect(plainDf).not.toContain("remote remove");
      }
      materializeMultiLang(smSrc, task, join(tmp, "out-sm-comment-only"), {
        runtimeStages,
        runtimeCopy: baseRuntimeCopy + "\n# HM_ORIGIN comment only\n",
        network: "allowlist",
      });
      expect(readFileSync(join(tmp, "out-sm-comment-only/environment/Dockerfile"), "utf8")).not.toContain("receive.shallowUpdate");

      for (const destDir of [join(tmp, "out-sm-hm"), join(tmp, "out-sm-codex"), join(tmp, "out-h-hm"), join(tmp, "out-h-codex")]) {
        const envDf = readFileSync(join(destDir, "environment/Dockerfile"), "utf8");
        const preIdx = envDf.indexOf(expectedPreLine);
        const taskSetupIdx = envDf.indexOf(hmRunLine);
        const postIdx = envDf.indexOf(expectedPostLine);
        expect(preIdx).toBeGreaterThan(-1);
        expect(taskSetupIdx).toBeGreaterThan(preIdx);
        expect(postIdx).toBeGreaterThan(taskSetupIdx);
        const verifierDf = readFileSync(join(destDir, "tests/Dockerfile"), "utf8");
        expect(verifierDf).not.toContain("receive.shallowUpdate");
        expect(verifierDf).not.toContain("remote remove");
      }

      // Custom /testbed/repo repoDir propagates into pre-script and WORKDIR rewrite for both layouts
      const nestedSmSrc = join(tmp, "nested-sm-src");
      makeSmUnitFixture(nestedSmSrc, task, { repoDir: "/testbed/repo", workDir: "/testbed/repo" });
      materializeMultiLang(nestedSmSrc, task, join(tmp, "out-nested-sm"), { runtimeStages, runtimeCopy: baseRuntimeCopy + hmTaskSetup, network: "allowlist" });
      const nestedSmDf = readFileSync(join(tmp, "out-nested-sm/environment/Dockerfile"), "utf8");
      expect(nestedSmDf).toContain(`RUN ${multiLangPreTaskSetupScript("/testbed/repo")}`);
      expect(nestedSmDf).toContain(expectedPostLine);

      const nestedHarborSrc = join(tmp, "nested-h-src");
      const nestedHarborDir = join(nestedHarborSrc, task.id);
      mkdirSync(join(nestedHarborDir, "environment"), { recursive: true });
      mkdirSync(join(nestedHarborDir, "tests"), { recursive: true });
      writeFileSync(join(nestedHarborDir, "instruction.md"), "Harbor nested\n");
      writeFileSync(join(nestedHarborDir, "task.toml"), "[agent]\ntimeout_sec = 1800\n[verifier]\ntimeout_sec = 600\n");
      writeFileSync(join(nestedHarborDir, "environment/Dockerfile"), "FROM docker.io/example/img:latest\nWORKDIR /testbed/repo\n");
      writeFileSync(join(nestedHarborDir, "tests/test.sh"), "#!/bin/sh\necho 1 > /logs/verifier/reward.txt\n");
      materializeMultiLang(nestedHarborSrc, task, join(tmp, "out-nested-h"), { runtimeStages, runtimeCopy: baseRuntimeCopy + hmTaskSetup, network: "allowlist" });
      const nestedHDf = readFileSync(join(tmp, "out-nested-h/environment/Dockerfile"), "utf8");
      expect(nestedHDf).toContain(`RUN ${multiLangPreTaskSetupScript("/testbed/repo")}`);
      expect(nestedHDf).toContain(expectedPostLine);

      expect(() => multiLangPreTaskSetupScript("")).toThrow(/invalid repoDir/);
      expect(() => multiLangPreTaskSetupScript("relative/path")).toThrow(/invalid container path/);
      expect(() => multiLangPreTaskSetupScript("/testbed/'bad")).toThrow(/invalid container path/);

      // 2. Real local temp-dir git two-way test with shallow 1-commit clone + pre-existing origin & secondary remotes
      const cleanBaseEnv: Record<string, string | undefined> = { ...process.env };
      delete cleanBaseEnv.GIT_CONFIG_GLOBAL;
      delete cleanBaseEnv.GIT_DIR;
      delete cleanBaseEnv.GIT_WORK_TREE;
      const gitEnv = {
        ...cleanBaseEnv,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "tester",
        GIT_AUTHOR_EMAIL: "tester@example.com",
        GIT_COMMITTER_NAME: "tester",
        GIT_COMMITTER_EMAIL: "tester@example.com",
      };
      const scopedEnv = (homeDir: string, hmOrigin: string) => ({
        ...gitEnv,
        HOME: homeDir,
        GIT_CONFIG_GLOBAL: join(homeDir, ".gitconfig"),
        HM_ORIGIN: hmOrigin,
      });
      const upstream = join(tmp, "upstream");
      mkdirSync(upstream, { recursive: true });
      const runGit = (cwd: string, args: string[], env = gitEnv) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env });
      expect(runGit(upstream, ["init", "-q", "-b", "main"]).status).toBe(0);
      writeFileSync(join(upstream, "lib.rs"), "fn main() { println!(\"v1\"); }\n");
      expect(runGit(upstream, ["add", "lib.rs"]).status).toBe(0);
      expect(runGit(upstream, ["commit", "-q", "-m", "first"]).status).toBe(0);
      writeFileSync(join(upstream, "lib.rs"), "fn main() { println!(\"v2\"); }\n");
      expect(runGit(upstream, ["add", "lib.rs"]).status).toBe(0);
      expect(runGit(upstream, ["commit", "-q", "-m", "second"]).status).toBe(0);

      const makeShallowClone = (name: string) => {
        const cloneDir = join(tmp, name);
        const r = spawnSync("git", ["clone", "-q", "--depth", "1", `file://${upstream}`, cloneDir], { encoding: "utf8", env: gitEnv });
        expect(r.status).toBe(0);
        expect(existsSync(join(cloneDir, ".git/shallow"))).toBe(true);
        expect(runGit(cloneDir, ["remote", "add", "upstream", "https://example.com/upstream.git"]).status).toBe(0);
        expect(runGit(cloneDir, ["remote", "add", "--", "-extra", "https://example.com/extra.git"]).status).toBe(0);
        return cloneDir;
      };

      const isoHome = join(tmp, "home-ok");
      mkdirSync(isoHome, { recursive: true });

      // Negative control A: running TASK_SETUP directly fails with D1 origin refused
      const negOrigin = makeShallowClone("neg-origin");
      const negOriginRun = spawnSync("/bin/sh", ["-c", hmTaskSetupSh], {
        cwd: negOrigin,
        encoding: "utf8",
        env: scopedEnv(isoHome, join(tmp, "neg-origin.git")),
      });
      expect(negOriginRun.status).not.toBe(0);
      expect(negOriginRun.stderr).toContain("D1 origin refused");

      // Negative control B: stripping remotes without receive.shallowUpdate fails with shallow update not allowed
      const negShallow = makeShallowClone("neg-shallow");
      for (const rem of ["origin", "upstream", "-extra"]) {
        expect(runGit(negShallow, ["remote", "remove", "--", rem]).status).toBe(0);
      }
      const negShallowRun = spawnSync("/bin/sh", ["-c", hmTaskSetupSh], {
        cwd: negShallow,
        encoding: "utf8",
        env: scopedEnv(isoHome, join(tmp, "neg-shallow.git")),
      });
      expect(negShallowRun.status).not.toBe(0);
      expect(negShallowRun.stderr).toContain("shallow update not allowed");

      // Negative control C: pre-existing D1 bare origin destination (existing dir OR dangling symlink) fails closed BEFORE stripping remotes
      const preExistingOriginRepo = makeShallowClone("neg-existing-d1");
      const existingBareDir = join(tmp, "existing-hm-origin.git");
      mkdirSync(existingBareDir, { recursive: true });
      const existingOriginHome = join(tmp, "home-existing-d1");
      mkdirSync(existingOriginHome, { recursive: true });
      const existingOriginEnv = scopedEnv(existingOriginHome, existingBareDir);
      const existingOriginRes = spawnSync("/bin/sh", ["-c", multiLangPreTaskSetupScript(preExistingOriginRepo)], { encoding: "utf8", env: existingOriginEnv });
      expect(existingOriginRes.status).not.toBe(0);
      expect(existingOriginRes.stderr).toContain("D1 origin destination already exists");
      expect(runGit(preExistingOriginRepo, ["remote"], existingOriginEnv).stdout.trim().split("\n")).toContain("origin");
      expect(spawnSync("git", ["config", "--global", "--get", "receive.shallowUpdate"], { encoding: "utf8", env: existingOriginEnv }).status).not.toBe(0);

      const danglingOriginLink = join(tmp, "dangling-hm-origin.git");
      symlinkSync(join(tmp, "does-not-exist-target"), danglingOriginLink);
      const danglingRes = spawnSync("/bin/sh", ["-c", multiLangPreTaskSetupScript(preExistingOriginRepo)], {
        encoding: "utf8",
        env: scopedEnv(existingOriginHome, danglingOriginLink),
      });
      expect(danglingRes.status).not.toBe(0);
      expect(danglingRes.stderr).toContain("D1 origin destination already exists");

      // Positive path: execute generated pre + TASK_SETUP + post sequence extracted from materialized environment/Dockerfile
      for (const [label, dfPath] of [
        ["sm", join(tmp, "out-sm-hm/environment/Dockerfile")],
        ["harbor", join(tmp, "out-h-hm/environment/Dockerfile")],
      ] as const) {
        const cloneDir = makeShallowClone(`pos-${label}`);
        const headSha = runGit(cloneDir, ["rev-parse", "HEAD"]).stdout.trim();
        const homeDir = join(tmp, `home-${label}`);
        mkdirSync(homeDir, { recursive: true });
        const hmOriginDir = join(tmp, `hm-origin-${label}.git`);
        const runEnv = scopedEnv(homeDir, hmOriginDir);

        const dfLines = readFileSync(dfPath, "utf8").split("\n");
        const preDfLine = dfLines.find((l) => l === expectedPreLine)!;
        const postDfLine = dfLines.find((l) => l === expectedPostLine)!;
        const preCmd = preDfLine.slice("RUN ".length).replaceAll("'/testbed'", `'${cloneDir}'`);
        const postCmd = postDfLine.slice("RUN ".length);

        const preRes = spawnSync("/bin/sh", ["-c", preCmd], { encoding: "utf8", env: runEnv });
        expect(preRes.status).toBe(0);
        expect(runGit(cloneDir, ["remote"], runEnv).stdout.trim()).toBe("");
        expect(spawnSync("git", ["config", "--global", "--get", "receive.shallowUpdate"], { encoding: "utf8", env: runEnv }).stdout.trim()).toBe("true"); // pregate-literal: SOL_ENABLED=true git config value

        const setupRes = spawnSync("/bin/sh", ["-c", hmTaskSetupSh], { cwd: cloneDir, encoding: "utf8", env: runEnv });
        expect(setupRes.status).toBe(0);
        expect(existsSync(join(hmOriginDir, "HEAD"))).toBe(true);

        const postRes = spawnSync("/bin/sh", ["-c", postCmd], { encoding: "utf8", env: runEnv });
        expect(postRes.status).toBe(0);
        expect(spawnSync("git", ["config", "--global", "--get", "receive.shallowUpdate"], { encoding: "utf8", env: runEnv }).status).not.toBe(0);
        expect(runGit(cloneDir, ["remote"], runEnv).stdout.trim()).toBe("origin");
        expect(runGit(cloneDir, ["remote", "get-url", "origin"], runEnv).stdout.trim()).toBe(hmOriginDir);
        expect(runGit(cloneDir, ["rev-parse", "origin/main"], runEnv).stdout.trim()).toBe(headSha);
        expect(runGit(cloneDir, ["status", "--porcelain"], runEnv).stdout.trim()).toBe("");
      }

      // Edge cases: zero pre-existing remotes + already-unset post-script succeed cleanly
      const zeroRemotes = join(tmp, "zero-remotes");
      mkdirSync(zeroRemotes, { recursive: true });
      expect(runGit(zeroRemotes, ["init", "-q"]).status).toBe(0);
      const zeroHome = join(tmp, "home-zero");
      mkdirSync(zeroHome, { recursive: true });
      const zeroEnv = scopedEnv(zeroHome, join(tmp, "zero-origin.git"));
      expect(spawnSync("/bin/sh", ["-c", multiLangPostTaskSetupScript()], { encoding: "utf8", env: zeroEnv }).status).toBe(0);
      expect(spawnSync("/bin/sh", ["-c", multiLangPreTaskSetupScript(zeroRemotes)], { encoding: "utf8", env: zeroEnv }).status).toBe(0);
      expect(spawnSync("/bin/sh", ["-c", multiLangPostTaskSetupScript()], { encoding: "utf8", env: zeroEnv }).status).toBe(0);

      // Fail-closed negative controls: non-git dir, locked .git/config.lock, and locked ~/.gitconfig.lock
      const notGit = join(tmp, "not-git");
      mkdirSync(notGit, { recursive: true });
      const failHome = join(tmp, "home-fail");
      mkdirSync(failHome, { recursive: true });
      const failEnv = scopedEnv(failHome, join(tmp, "fail-origin.git"));
      expect(spawnSync("/bin/sh", ["-c", multiLangPreTaskSetupScript(notGit)], { encoding: "utf8", env: failEnv }).status).not.toBe(0);
      expect(spawnSync("git", ["config", "--global", "--get", "receive.shallowUpdate"], { encoding: "utf8", env: failEnv }).status).not.toBe(0);

      const lockedRepo = makeShallowClone("locked-repo");
      writeFileSync(join(lockedRepo, ".git/config.lock"), "");
      const lockedPre = spawnSync("/bin/sh", ["-c", multiLangPreTaskSetupScript(lockedRepo)], { encoding: "utf8", env: failEnv });
      expect(lockedPre.status).not.toBe(0);
      expect(spawnSync("git", ["config", "--global", "--get", "receive.shallowUpdate"], { encoding: "utf8", env: failEnv }).status).not.toBe(0);

      const lockedHome = join(tmp, "home-locked");
      mkdirSync(lockedHome, { recursive: true });
      const lockedEnv = scopedEnv(lockedHome, join(tmp, "locked-origin.git"));
      expect(spawnSync("git", ["config", "--global", "receive.shallowUpdate", "true"], { encoding: "utf8", env: lockedEnv }).status).toBe(0); // pregate-literal: SOL_ENABLED=true git config value
      writeFileSync(join(lockedHome, ".gitconfig.lock"), "");
      expect(spawnSync("/bin/sh", ["-c", multiLangPostTaskSetupScript()], { encoding: "utf8", env: lockedEnv }).status).not.toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test("multiLangPreTaskSetupScript works on older git that rejects '--' on remote remove while keeping '--' for dash-prefixed remotes", () => {
    const tmp = mkdtempSync(join(tmpdir(), "w50-old-git-remote-"));
    try {
      const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
      expect(realGit.length).toBeGreaterThan(0);

      // Wrapper simulating older git (as in rust-lang__rust-bindgen-3390) where "git remote remove -- <name>" fails with exit 129
      const shimDir = join(tmp, "old-git-bin");
      mkdirSync(shimDir, { recursive: true });
      const shimGit = join(shimDir, "git");
      writeFileSync(
        shimGit,
        [
          "#!/bin/sh",
          'prev=""',
          "in_rm=0",
          'for arg in "$@"; do',
          '  if [ "$prev" = "remote" ] && { [ "$arg" = "remove" ] || [ "$arg" = "rm" ]; }; then',
          "    in_rm=1",
          '  elif [ "$in_rm" = "1" ] && [ "$arg" = "--" ]; then',
          '    echo "usage: git remote remove <name>" >&2',
          "    exit 129",
          "  fi",
          '  prev="$arg"',
          "done",
          "exec '" + realGit + "' \"$@\"",
        ].join("\n") + "\n",
      );
      chmodSync(shimGit, 0o755);

      const envWithPath = (homeDir: string, hmOrigin: string, pathPrefix?: string) => ({
        ...process.env,
        PATH: pathPrefix ? pathPrefix + ":" + (process.env.PATH ?? "") : (process.env.PATH ?? ""),
        HOME: homeDir,
        GIT_CONFIG_GLOBAL: join(homeDir, ".gitconfig"),
        GIT_CONFIG_NOSYSTEM: "1",
        HM_ORIGIN: hmOrigin,
      });

      const initRepo = (name: string, remotes: string[]) => {
        const dir = join(tmp, name);
        mkdirSync(dir, { recursive: true });
        const initHome = join(tmp, "init-" + name);
        mkdirSync(initHome, { recursive: true });
        const env = envWithPath(initHome, join(tmp, "init-" + name + ".git"));
        expect(spawnSync(realGit, ["-C", dir, "init", "-q"], { encoding: "utf8", env }).status).toBe(0);
        for (const rem of remotes) {
          expect(spawnSync(realGit, ["-C", dir, "remote", "add", "--", rem, "https://example.com/" + rem + ".git"], { encoding: "utf8", env }).status).toBe(0);
        }
        return dir;
      };

      // Negative control: older-git shim reproduces the exact failure when "--" is passed to git remote remove
      const reproRepo = initRepo("repro", ["origin"]);
      const reproHome = join(tmp, "home-repro");
      mkdirSync(reproHome, { recursive: true });
      const oldEnv = envWithPath(reproHome, join(tmp, "repro-origin.git"), shimDir);
      const oldDoubleDash = spawnSync(shimGit, ["-C", reproRepo, "remote", "remove", "--", "origin"], { encoding: "utf8", env: oldEnv });
      expect(oldDoubleDash.status).toBe(129);
      expect(oldDoubleDash.stderr).toContain("usage: git remote remove <name>");

      // Positive path on older git: non-dash remotes (origin, upstream) strip cleanly without "--"
      const oldOkRepo = initRepo("old-ok", ["origin", "upstream"]);
      const oldOkHome = join(tmp, "home-old-ok");
      mkdirSync(oldOkHome, { recursive: true });
      const oldOkEnv = envWithPath(oldOkHome, join(tmp, "old-ok-origin.git"), shimDir);
      const oldOkRes = spawnSync("/bin/sh", ["-c", multiLangPreTaskSetupScript(oldOkRepo)], { encoding: "utf8", env: oldOkEnv });
      expect(oldOkRes.status).toBe(0);
      expect(spawnSync(realGit, ["-C", oldOkRepo, "remote"], { encoding: "utf8", env: oldOkEnv }).stdout.trim()).toBe("");
      expect(spawnSync(realGit, ["config", "--global", "--get", "receive.shallowUpdate"], { encoding: "utf8", env: oldOkEnv }).stdout.trim()).toBe("true");

      // Fail-closed on older git when a dash-prefixed remote exists: script keeps "--" for "-*" and exits non-zero before mutating global git config
      const oldDashRepo = initRepo("old-dash", ["origin", "-extra"]);
      const oldDashHome = join(tmp, "home-old-dash");
      mkdirSync(oldDashHome, { recursive: true });
      const oldDashEnv = envWithPath(oldDashHome, join(tmp, "old-dash-origin.git"), shimDir);
      const oldDashRes = spawnSync("/bin/sh", ["-c", multiLangPreTaskSetupScript(oldDashRepo)], { encoding: "utf8", env: oldDashEnv });
      expect(oldDashRes.status).not.toBe(0);
      expect(spawnSync(realGit, ["-C", oldDashRepo, "remote"], { encoding: "utf8", env: oldDashEnv }).stdout.trim().split("\n")).toContain("-extra");
      expect(spawnSync(realGit, ["config", "--global", "--get", "receive.shallowUpdate"], { encoding: "utf8", env: oldDashEnv }).status).not.toBe(0);

      // Positive path on modern git: mixed standard and dash-prefixed remotes (-extra, --help) all strip cleanly
      const modernRepo = initRepo("modern-dash", ["origin", "upstream", "-extra", "--help"]);
      const modernHome = join(tmp, "home-modern");
      mkdirSync(modernHome, { recursive: true });
      const modernEnv = envWithPath(modernHome, join(tmp, "modern-origin.git"));
      const modernRes = spawnSync("/bin/sh", ["-c", multiLangPreTaskSetupScript(modernRepo)], { encoding: "utf8", env: modernEnv });
      expect(modernRes.status).toBe(0);
      expect(spawnSync(realGit, ["-C", modernRepo, "remote"], { encoding: "utf8", env: modernEnv }).stdout.trim()).toBe("");
      expect(spawnSync(realGit, ["config", "--global", "--get", "receive.shallowUpdate"], { encoding: "utf8", env: modernEnv }).stdout.trim()).toBe("true");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("pre-run change 10 calibrates Sol high rates/caps and enforces estimate-route proxy bounds (NEON_ENABLED off by default from change 15)", () => {
    expect(existsSync(join(REPO, CHANGE10, "README.md"))).toBe(true);
    expect(NEON_ENABLED).toBe(false);
    expect(MODELS.sol.effort).toBe("high");
    expect(MODELS.sol.rates).toEqual({ candidate: 0.27, stable: 0.27, none: 0.24 });
    expect(WEEK_CAPS.sol).toEqual({ model: 320, ubicloud: 35, meter: 20 });
    expect(PART_CAPS.sol).toEqual([119, 118, 118]);
    expect(PART_CAPS.sol.reduce((a, b) => a + b, 0)).toBe(wingPaid("sol"));
    expect(wingPaid("opus")).toBe(610);
    expect(weekStop(["opus"])).toBe(645);
    expect(wingPaid("sol")).toBe(355);
    expect(weekStop(["opus", "sol"])).toBe(1020);
    expect(weekStop(["opus", "sol", "neon"])).toBe(1520);

    // Every 120-task MultiLang v2 Sol part projects safely under its calibrated cap
    const v2 = pinnedV2TaskSet();
    const solItems = itemsOf(weekBase("2026-12-11"), "sol");
    const seed = weekSeed("2026-12-11");
    const projs = solItems.map((item) => projection(item, weekPlan(item, v2.run, v2.pilot, [], seed)));
    expect(projs.reduce((s, p) => s + p.sessions, 0)).toBe(843);
    for (const p of projs) expect(p.expected + p.parallel + p.vm).toBeLessThan(p.cap);

    // Every model on a count_tokens: "estimate" route sets both bound_bytes_per_token (>= 2) and output_cap_tokens (>= 1)
    const cfg = weeklyProxyConfig();
    const estimateModels = Object.entries(cfg.models).filter(([, m]) => cfg.routes[m.route]?.count_tokens === "estimate");
    expect(estimateModels.length).toBeGreaterThanOrEqual(2);
    for (const [id, m] of estimateModels) {
      expect(m.bound_bytes_per_token, id + " bound_bytes_per_token").toBeGreaterThanOrEqual(2);
      expect(m.output_cap_tokens, id + " output_cap_tokens").toBeGreaterThanOrEqual(1);
    }
    expect(cfg.models[MODELS.neon.id]!.bound_bytes_per_token).toBe(3);
    expect(cfg.models[MODELS.neon.id]!.output_cap_tokens).toBe(32000);
  });
});
