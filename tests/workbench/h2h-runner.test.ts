// Keyless two-way tests for the h2h multi-language workbench runner adapter, strict activation exposure,
// native clean_fix binary scoring with failure-class metadata, baseline_seeding per-arm caching, and the
// dev-20-geva540 bug-fix template.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../../src/cli.ts";
import { recordApproval } from "../../src/runner/ledger/ledger.ts";
import { CAP_STOP_EXIT, l1Figures, type SpendLease } from "../../src/runner/spend.ts";
import { loopTarget } from "../../src/smoke/loops.ts";
import { armKey, exposed, h2hFailure, h2hRunner, RunnerCapStop, UnsettledRun, type ArmRequest, type Exec, type H2hRunCell } from "../../src/workbench/arms.ts";
import { checkLoop, l1VmMicros, type H2hRunnerConfig, type LoopConfig } from "../../src/workbench/loop.ts";
import { loopPaths, openLoop, runTry, type LoopDeps } from "../../src/workbench/ops.ts";
import { readLog } from "../../src/workbench/log.ts";
import { events, exposure, readStrictExposure, strictExposure, type Ev } from "../../lanes/outcome-skills/h2h/sessions/exposure.ts";
import { h2hLimits } from "../../lanes/outcome-skills/h2h/sessions/driver.ts";
import { readPlan } from "../../lanes/outcome-skills/h2h/sessions/plan.ts";
import { Ledger } from "../../quick/laneb/runner/ledger.ts";
import type { H2hScore, H2hSession, Outcome as H2hOutcome } from "../../lanes/outcome-skills/h2h/types.ts";
import type { Candidate, MlRow } from "../../lanes/outcome-skills/statemachines/source.ts";
import { writeUnit } from "../../lanes/outcome-skills/statemachines/unit.ts";
import { hex, loopConfig } from "./helpers.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "wb-h2h-"));
  dirs.push(d);
  return d;
};
const SHA = (n: number) => n.toString(16).padStart(40, "0");

/** Writes a valid sm-unit.v1 directory under baseDir/<id>. */
function stageUnit(baseDir: string, id: string, n: number, o: { lang?: Candidate["lang"]; issue?: string; sessionImage?: boolean } = {}): { dir: string; digest: string } {
  const dir = join(baseDir, id);
  const digest = hex(2000 + n, 64);
  const dockerImage = "ghcr.io/example/" + id.toLowerCase() + ":v1";
  const baseCommit = SHA(100 + n);
  const candidate: Candidate = {
    id,
    source: "live-multilang",
    revision: "r1",
    repo: "example/repo",
    pull_number: String(n),
    created_at: "2026-11-01T00:00:00Z",
    month: "2026-11",
    lang: o.lang ?? "go",
    docker_image: dockerImage,
    image_digest: "sha256:" + digest,
    base_commit: baseCommit,
    f2p: 1,
    p2p: 1,
    fix_files: 1,
    fix_source_files: 1,
    test_files: 1,
    tests_share_fix_file: false,
    feature_screen: false,
    issue_sha256: hex(3000 + n, 64),
    row_sha256: hex(4000 + n, 64),
  };
  const row: MlRow = {
    instance_id: id,
    repo: "example/repo",
    pull_number: String(n),
    base_commit: baseCommit,
    created_at: "2026-11-01T00:00:00Z",
    problem_statement: o.issue ?? "Fix the bug in " + id + ".",
    patch: "diff --git a/a.go b/a.go\n--- a/a.go\n+++ b/a.go\n@@ -1 +1 @@\n-old\n+new\n",
    test_patch: "diff --git a/a_test.go b/a_test.go\n--- a/a_test.go\n+++ b/a_test.go\n@@ -1 +1 @@\n-old\n+new\n",
    log_parser: "def parser(log):\n    return {}\n",
    FAIL_TO_PASS: ["TestFix_" + n],
    PASS_TO_PASS: ["TestStable_" + n],
    rebuild_cmds: [],
    test_cmds: ["go test ./..."],
    print_cmds: [],
    docker_image: dockerImage,
  };
  writeUnit(dir, candidate, row);
  if (o.sessionImage) {
    writeFileSync(join(dir, "session-image.json"), JSON.stringify({
      image_id: "sha256:" + hex(5000 + n, 64),
      tag: "gstack-evals-sm-session:" + id.toLowerCase(),
      runtime_id: "sha256:" + hex(6000 + n, 64),
      volume: "sm-tree-" + id.toLowerCase(),
      commits: 1,
      head: baseCommit,
      home: "none",
      tree_patch_sha256: null,
      qa_home: null,
      removed: [],
    }, null, 2) + "\n");
  }
  return { dir, digest };
}

function populateArmHome(homeDir: string, skillName = "investigate"): void {
  const skillDir = join(homeDir, ".claude", "skills", skillName);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), "# " + skillName + "\n");
  writeFileSync(join(homeDir, ".claude", "settings.json"), JSON.stringify({ hooks: { UserPromptSubmit: [] } }) + "\n");
}

/** Stages n sm-unit.v1 dirs and optional units.json manifest in a fresh temp dir. */
function stageUnits(count: number, o: { manifest?: boolean; entries?: Record<string, "bug" | "feature">; sessionImage?: boolean } = {}) {
  const root = scratch();
  const unitsDir = join(root, "units");
  mkdirSync(unitsDir, { recursive: true });
  const tasks: string[] = [];
  const digests: string[] = [];
  const manifestRows: { id: string; entry: "bug" | "feature"; language: string; image_digest: string }[] = [];
  for (let i = 1; i <= count; i++) {
    const id = "repo__issue-" + i;
    const { digest } = stageUnit(unitsDir, id, i, { sessionImage: o.sessionImage });
    tasks.push(id);
    digests.push(digest);
    manifestRows.push({ id, entry: o.entries?.[id] ?? "bug", language: "go", image_digest: "sha256:" + digest });
  }
  const manifestPath = join(unitsDir, "units.json");
  if (o.manifest) writeFileSync(manifestPath, JSON.stringify({ units: manifestRows }, null, 2) + "\n");
  return { root, unitsDir, manifestPath, tasks, digests };
}

function h2hLoop(unitsDir: string, tasks: string[], digests: string[], over: Partial<LoopConfig> = {}, runnerOver: Partial<H2hRunnerConfig> = {}): LoopConfig & { runner: H2hRunnerConfig } {
  const runner: H2hRunnerConfig = {
    kind: "h2h",
    units_dir: unitsDir,
    evals_sha: SHA(2),
    timeout_s: 1800,
    concurrency: 2,
    per_session_cap_usd: 2,
    gstack_repo: "garrytan/gstack",
    execution: "docker",
    strict_exposure: true,
    ...runnerOver,
  };
  return loopConfig({
    loop_id: "h2h-bugfix-test",
    skill: { name: "investigate", repo: "garrytan/gstack", path: "investigate/SKILL.md", base_sha: SHA(1) },
    runner,
    dev_slice: { tasks, task_digests: digests },
    heldout_slice: { tasks: 40, task_digests: Array.from({ length: 40 }, (_, i) => hex(9000 + i, 64)) },
    grader: { kind: "native", id: "h2h-clean-fix" },
    exposure: { kind: "harness", min_rate: 0.5 },
    per_try_cap_usd: 50,
    session_allowance_usd: 2,
    smoke_session_usd: 0.5,
    try_hours: 4,
    ledger: { item: "loop-h2h-bugfix-test" },
    baseline_seeding: "per-arm",
    decision: { min_effect: 0.3, sd_conservative: 0.3, keep: "per-model" },
    ...over,
  }) as LoopConfig & { runner: H2hRunnerConfig };
}

const fakeSession = (unit: string, arm: H2hSession["arm"], over: Partial<H2hSession> = {}): H2hSession => ({
  schema: "h2h-session.v1",
  unit,
  arm,
  model: "claude-opus-5-5",
  item: "loop-h2h-bugfix-test",
  stage: "stage2",
  index: 0,
  end: "completed",
  gap: null,
  turns: 2,
  scripted_turns: 1,
  continuations: 0,
  spurious_continuations: 0,
  done_seen: true,
  questions: 0,
  reservation_refusals: 0,
  cost_usd: 0.42,
  tokens: { input: 1000, output: 200, cache_read: 5000, cache_write: 400 },
  wall_ms: 12000,
  exposure: { loaded: true, procedure: true, markers: ["installed-pack"], foreign_reads: [] },
  transcript: "sdk-messages.jsonl",
  tree_bundle: "tree.tar",
  ...over,
});

const fakeScore = (unit: string, arm: H2hScore["arm"], outcome: H2hOutcome | null, gap: string | null = null): H2hScore => ({
  schema: "h2h-score.v1",
  unit,
  arm,
  stage: "stage2",
  outcome,
  verified: outcome === "clean_fix",
  verified_without_new_test_rule: outcome === "clean_fix",
  adapted_verified: outcome === "clean_fix",
  gap,
  dropped_arm_tests: [],
  worktree_pass: null,
  lines_changed: 5,
  planning_lines: 0,
});

const leaseFor = (dir: string, reserved = 40_000_000): SpendLease => ({
  lease_id: "loop-h2h.0001.abcdef",
  item: "loop-h2h-bugfix-test",
  run_id: "h2h-bugfix-test",
  reserved_micros: reserved,
  expires_at: "2026-12-30T00:00:00Z",
  route: { kind: "l1-ledger", ledger: join(dir, "h2h-ledger.jsonl") },
});

type Rec = Record<string, unknown>;
let toolId = 0;
const transcriptBuilder = () => {
  const recs: Rec[] = [];
  const b = {
    raw: (r: Rec) => (recs.push(r), b),
    init: (skills: string[], slashCommands: string[] = skills) => (recs.push({ type: "system", subtype: "init", skills, slash_commands: slashCommands }), b),
    user: (text: string) => (recs.push({ type: "UserMessage", content: text, parent_tool_use_id: null }), b),
    hook: (eventName: string | null, output: string, extra: Rec = {}) => (recs.push({ type: "SystemMessage", subtype: "hook_response", data: { ...(eventName ? { hook_event_name: eventName } : {}), output, ...extra } }), b),
    say: (text: string) => (recs.push({ type: "AssistantMessage", content: [{ type: "text", text }], parent_tool_use_id: null }), b),
    tool: (name: string, input: Rec, result = "ok", error = false) => {
      const id = "toolu_h2h_" + ++toolId;
      recs.push({ type: "AssistantMessage", content: [{ type: "tool_use", id, name, input }], parent_tool_use_id: null });
      recs.push({ type: "UserMessage", content: [{ type: "tool_result", tool_use_id: id, content: result, is_error: error }], parent_tool_use_id: null });
      return b;
    },
    recs: () => recs,
    evs: (): Ev[] => events(recs),
    write: (file: string) => {
      writeFileSync(file, recs.map((r) => JSON.stringify(r)).join("\n") + "\n");
      return file;
    },
  };
  return b;
};

describe("h2h runner config validation and dev-20-geva540 template", () => {
  const codes = (c: LoopConfig) => checkLoop(c).problems.map((p) => p.code);

  test("checkLoop accepts valid h2h configs with harness, opened, or transcript-regex exposure and meters ubicloud VM hours", () => {
    const s = stageUnits(12);
    const base = h2hLoop(s.unitsDir, s.tasks, s.digests);
    expect(checkLoop(base).problems).toEqual([]);
    expect(checkLoop({ ...base, exposure: { kind: "opened", procedure_pattern: "UserPromptSubmit", min_rate: 0.5 } }).problems).toEqual([]);
    expect(checkLoop({ ...base, exposure: { kind: "transcript-regex", open_pattern: "Skill", procedure_pattern: "UserPromptSubmit", min_rate: 0.5 } }).problems).toEqual([]);
    expect(codes({ ...base, exposure: null })).toEqual(["E_LOOP_NO_EXPOSURE"]);

    const ubi = h2hLoop(s.unitsDir, s.tasks, s.digests, { per_try_cap_usd: 50, try_hours: 4 }, { execution: "ubicloud", vm_usd_per_hour: 0.6, vm_reserve_hours: 2 });
    const ubiCheck = checkLoop(ubi);
    expect(ubiCheck.problems).toEqual([]);
    const stepVm = l1VmMicros({ vm_usd_per_hour: 0.6, vm_reserve_hours: 2 }, 4);
    expect(ubiCheck.frozen!.try_worst_micros).toBe(13 * 2_000_000 + 2 * stepVm);
  });

  test("checkLoop rejects invalid h2h config fields (traversal, host ~/.claude arm_homes, cap mismatch, un-metered ubicloud)", () => {
    const s = stageUnits(12);
    const make = (over: Partial<H2hRunnerConfig>, loopOver: Partial<LoopConfig> = {}) => h2hLoop(s.unitsDir, s.tasks, s.digests, loopOver, over);
    expect(codes(make({ units_dir: "" }))).toContain("E_LOOP_CONFIG");
    expect(codes(make({ units_dir: "../escape" }))).toContain("E_LOOP_CONFIG");
    expect(codes(make({ units_dir: "FILL: path" }))).toContain("E_LOOP_CONFIG");
    expect(codes(make({ concurrency: 0 }))).toContain("E_LOOP_CONFIG");
    expect(codes(make({ per_session_cap_usd: 0 }))).toContain("E_LOOP_CONFIG");
    expect(codes(make({ per_session_cap_usd: 5 }, { session_allowance_usd: 2 }))).toContain("E_LOOP_TRY_CAP");
    expect(codes(make({ arm_homes: "~/.claude" }))).toContain("E_LOOP_CONFIG");
    expect(codes(make({ arm_homes: "/root/.claude/skills" }))).toContain("E_LOOP_CONFIG");
    expect(codes(make({ arm_homes: "../homes" }))).toContain("E_LOOP_CONFIG");
    expect(codes(make({ execution: "ubicloud" }))).toContain("E_LOOP_CONFIG");
    expect(codes(make({ execution: "bogus" as "docker" }))).toContain("E_LOOP_CONFIG");
    expect(codes(make({ strict_exposure: "yes" as unknown as boolean }))).toContain("E_LOOP_CONFIG");
    expect(codes(make({ heldout_units: ["../bad"] }))).toContain("E_LOOP_CONFIG");
  });

  test("h2h-bugfix.loop.json template holds the 20 verified GEVA-540 Stage-2 O units, fails until FILL values are replaced, and opens cleanly under $50", () => {
    const templatePath = join(REPO_ROOT, "src/workbench/templates/h2h-bugfix.loop.json");
    const template = JSON.parse(readFileSync(templatePath, "utf8")) as LoopConfig & { runner: H2hRunnerConfig; notes: string };
    expect(template.runner.kind).toBe("h2h");
    expect(template.runner.strict_exposure).toBe(true);
    expect(template.per_try_cap_usd).toBe(50);
    expect(template.baseline_seeding).toBe("per-arm");
    expect(template.exposure).not.toBeNull();
    expect(template.notes.toLowerCase()).toContain("dev-only");
    expect(template.notes).toContain("dev-20-geva540");
    expect(template.dev_slice.tasks).toHaveLength(20);
    expect(template.dev_slice.task_digests).toHaveLength(20);

    // Verify every unit ID and digest against GEVA-540 public Stage-2 Class O records.
    const unitsRaw = JSON.parse(readFileSync(join(REPO_ROOT, "wiki/board/2026-11-19-geva-540-skill-pack-h2h-session-data/units.json"), "utf8")) as { id: string; class: string; stage: string; entry: string; image_digest: string }[];
    const stage2Analysis = JSON.parse(readFileSync(join(REPO_ROOT, "wiki/board/2026-11-19-geva-540-skill-pack-h2h-results/stage2-analysis.json"), "utf8")) as { units: { O: number } };
    expect(stage2Analysis.units.O).toBe(100);
    const byId = new Map(unitsRaw.map((u) => [u.id, u]));
    expect(byId.get(template.dev_slice.tasks[0]!)?.entry).toBe("bug");
    template.dev_slice.tasks.forEach((id, idx) => {
      const u = byId.get(id);
      expect(u).toBeDefined();
      expect(u!.class).toBe("O");
      expect(u!.stage).toBe("stage2");
      expect(u!.image_digest).toBe("sha256:" + template.dev_slice.task_digests[idx]);
    });

    // Refused as shipped while FILL placeholders remain.
    expect(JSON.stringify(template)).toContain("FILL:");
    expect(new Set(codes(template))).toEqual(new Set(["E_LOOP_CONFIG"]));

    // Opens cleanly inside the $50 try cap once FILL values are replaced.
    const filled: LoopConfig = {
      ...template,
      skill: { ...template.skill, base_sha: SHA(1) },
      runner: { ...template.runner, units_dir: "/staged/dev-20-geva540", evals_sha: SHA(2), run_argv: ["bun", "scripts/h2h-batch.ts"] },
      heldout_slice: { tasks: 100, task_digests: Array.from({ length: 100 }, (_, i) => hex(8000 + i, 64)) },
      approval: { words: "approve dev-20 bugfix loop", by: "Captain", source: "test" },
    };
    const res = checkLoop(filled);
    expect(res.problems).toEqual([]);
    expect(res.frozen!.try_worst_micros).toBe(42_000_000);
    expect(res.frozen!.mdd).toBeLessThan(0.25);
  });
});

describe("h2hRunner preflight checks (two-way)", () => {
  const goodCheckout = () => ({ head: SHA(2), dirty: false });
  const batchOver: Partial<H2hRunnerConfig> = { run_argv: ["bun", "driver.ts"] };
  const nativeEnv = { H2H_CONTROL: "http://127.0.0.1:9912", H2H_PROXY: "http://127.0.0.1:9913" };

  test("accepts valid staged directory, manifest-backed run_argv, and native per-cell h2h configs", () => {
    const s = stageUnits(3, { manifest: true, sessionImage: true });
    const dirCfg = h2hLoop(s.unitsDir, s.tasks, s.digests, { decision: { min_effect: 0.9, sd_conservative: 0.3, keep: "per-model" } }, batchOver);
    expect(h2hRunner(dirCfg, { root: s.root, checkout: goodCheckout }).preflight!()).toBeNull();
    const manifestCfg = h2hLoop(s.manifestPath, s.tasks, s.digests, { decision: { min_effect: 0.9, sd_conservative: 0.3, keep: "per-model" } }, batchOver);
    expect(h2hRunner(manifestCfg, { root: s.root, checkout: goodCheckout }).preflight!()).toBeNull();

    // Native per-cell mode passes when install_argv, endpoints, pinned model, $25 allowance, and SessionImage are all present
    const nativeCfg = h2hLoop(s.unitsDir, s.tasks, s.digests, { session_allowance_usd: 25, smoke_session_usd: 5 }, { install_argv: ["bun", "install-arm.ts"], per_session_cap_usd: 25 });
    expect(h2hRunner(nativeCfg, { root: s.root, checkout: goodCheckout, env: nativeEnv }).preflight!()).toBeNull();
  });

  test("rejects native per-cell configs with missing install_argv/homes, invalid endpoints, unsupported model/host, unsupported allowance, or missing SessionImage", () => {
    const sImg = stageUnits(2, { manifest: true, sessionImage: true });
    const sNoImg = stageUnits(2, { manifest: true, sessionImage: false });
    const baseNative = (s = sImg, over: Partial<LoopConfig> = {}, runnerOver: Partial<H2hRunnerConfig> = {}) =>
      h2hLoop(s.unitsDir, s.tasks, s.digests, { session_allowance_usd: 25, smoke_session_usd: 5, ...over }, { install_argv: ["bun", "install-arm.ts"], per_session_cap_usd: 25, ...runnerOver });

    // Missing install_argv and arm_homes
    expect(h2hRunner(baseNative(sImg, {}, { install_argv: undefined }), { root: sImg.root, checkout: goodCheckout, env: nativeEnv }).preflight!()).toMatch(/requires runner\.install_argv/);
    // Unsupported model or Codex host
    expect(h2hRunner(baseNative(sImg, { models: [{ id: "gpt-6.2-sol", host: "codex" }] }), { root: sImg.root, checkout: goodCheckout, env: nativeEnv }).preflight!()).toMatch(/supports only Claude model/);
    // Unsupported $2 allowance on frozen GEVA-540 session-run
    expect(h2hRunner(baseNative(sImg, { session_allowance_usd: 2, smoke_session_usd: 0.5 }, { per_session_cap_usd: 2 }), { root: sImg.root, checkout: goodCheckout, env: nativeEnv }).preflight!()).toMatch(/rejected per-session allowance/);
    // timeout_s exceeding frozen wall_limit_sec is rejected while <= wall_limit_sec is accepted
    const wallLimit = h2hLimits().wall_limit_sec;
    expect(h2hRunner(baseNative(sImg, {}, { timeout_s: wallLimit + 60 }), { root: sImg.root, checkout: goodCheckout, env: nativeEnv }).preflight!()).toMatch(new RegExp("wall_limit_sec " + wallLimit + "s"));
    expect(h2hRunner(baseNative(sImg, {}, { timeout_s: Math.min(600, wallLimit) }), { root: sImg.root, checkout: goodCheckout, env: nativeEnv }).preflight!()).toBeNull();
    // Missing or port-0 endpoints
    expect(h2hRunner(baseNative(), { root: sImg.root, checkout: goodCheckout, env: {} }).preflight!()).toMatch(/requires valid non-zero HTTP\(S\) URLs/);
    expect(h2hRunner(baseNative(), { root: sImg.root, checkout: goodCheckout, env: { H2H_CONTROL: "http://127.0.0.1:0", H2H_PROXY: "http://127.0.0.1:9913" } }).preflight!()).toMatch(/requires valid non-zero HTTP\(S\) URLs/);
    // Missing built session-image.json is rejected even when unit.json itself carries a raw image.image_id
    const uJsonPath = join(sNoImg.unitsDir, sNoImg.tasks[0]!, "unit.json");
    const uJson = JSON.parse(readFileSync(uJsonPath, "utf8")) as { image: Record<string, unknown> };
    uJson.image.image_id = "sha256:" + hex(7777, 64);
    writeFileSync(uJsonPath, JSON.stringify(uJson, null, 2) + "\n");
    expect(h2hRunner(baseNative(sNoImg), { root: sNoImg.root, checkout: goodCheckout, env: nativeEnv }).preflight!()).toMatch(/has no built session-image\.json/);
  });

  test("rejects missing units_dir, missing units, bad dev_slice IDs, path escape, non-native grader mismatch, host ~/.claude, and held-out leakage", () => {
    const s = stageUnits(3, { manifest: true });
    const check = (cfg: LoopConfig & { runner: H2hRunnerConfig }, checkout = goodCheckout) => h2hRunner({ ...cfg, runner: { ...batchOver, ...cfg.runner } }, { root: s.root, checkout }).preflight!();

    // Missing units_dir
    expect(check(h2hLoop(join(s.root, "no-such-dir"), s.tasks, s.digests))).toMatch(/does not exist/);

    // Missing unit in dev_slice
    expect(check(h2hLoop(s.unitsDir, [...s.tasks, "repo__missing-99"], [...s.digests, hex(999, 64)]))).toMatch(/missing from unit manifest|no staged sm-unit.v1/);

    // Directory without manifest but missing staged unit dir
    const bare = stageUnits(2, { manifest: false });
    expect(h2hRunner(h2hLoop(bare.unitsDir, ["repo__issue-1", "repo__gone-9"], bare.digests, {}, batchOver), { root: bare.root, checkout: goodCheckout }).preflight!()).toMatch(/no staged sm-unit.v1/);

    // Unsafe traversal dev_slice ID
    expect(check(h2hLoop(s.unitsDir, ["../escape", "repo__issue-2"], s.digests.slice(0, 2)))).toMatch(/unsafe unit id/);
    expect(check(h2hLoop(s.unitsDir, ["sub/dir", "repo__issue-2"], s.digests.slice(0, 2)))).toMatch(/unsafe unit id/);

    // Tampered sm-unit.v1 payload
    const bad = stageUnits(2);
    writeFileSync(join(bad.unitsDir, "repo__issue-1", "fix.patch"), "tampered");
    expect(h2hRunner(h2hLoop(bad.unitsDir, bad.tasks, bad.digests, {}, batchOver), { root: bad.root, checkout: goodCheckout }).preflight!()).toMatch(/is invalid: E_SM_UNIT/);

    // Non-native grader mismatch
    const cmdGrader = h2hLoop(s.unitsDir, s.tasks, s.digests, { grader: { kind: "command", id: "custom", argv: ["bun", "score.ts"], sha256: hex(5, 64) } });
    expect(check(cmdGrader)).toMatch(/uses native clean_fix binary scoring/);

    // Host ~/.claude, tilde ~, or host HOME arm_homes
    expect(check(h2hLoop(s.unitsDir, s.tasks, s.digests, {}, { arm_homes: join(homedir(), ".claude") }))).toContain("must never touch host ~/.claude");
    expect(check(h2hLoop(s.unitsDir, s.tasks, s.digests, {}, { arm_homes: homedir() }))).toContain("must never touch host ~/.claude");
    expect(check(h2hLoop(s.unitsDir, s.tasks, s.digests, {}, { arm_homes: "~/.claude" }))).toContain("must never touch host ~/.claude");
    expect(check(h2hLoop(s.unitsDir, s.tasks, s.digests, {}, { arm_homes: "~" }))).toContain("must never touch host ~/.claude");

    // Held-out digest overlap with staged dev unit
    const leaked = h2hLoop(s.unitsDir, s.tasks, s.digests, { heldout_slice: { tasks: 1, task_digests: [s.digests[0]!] } });
    expect(check(leaked)).toMatch(/matches a digest in heldout_slice/);

    // heldout_units overlap or missing unit
    expect(check(h2hLoop(s.unitsDir, s.tasks.slice(0, 2), s.digests.slice(0, 2), {}, { heldout_units: [s.tasks[0]!] }))).toMatch(/heldout_units overlaps dev_slice/);
    expect(check(h2hLoop(s.unitsDir, s.tasks.slice(0, 2), s.digests.slice(0, 2), {}, { heldout_units: ["repo__missing-7"] }))).toMatch(/missing from unit manifest|no staged sm-unit.v1/);
    expect(check(h2hLoop(s.unitsDir, s.tasks.slice(0, 2), s.digests.slice(0, 2), {}, { heldout_units: [s.tasks[2]!] }))).toBeNull();

    // Checkout pin mismatch
    expect(check(h2hLoop(s.unitsDir, s.tasks, s.digests), () => ({ head: SHA(9), dirty: false }))).toMatch(/not the loop's evals_sha/);
  });
});

describe("strict activation exposure (never counts installed-pack or passive listing alone)", () => {
  test("legacy exposure() keeps installed-pack for frozen GEVA-540 compatibility, while strictExposure() rejects installed-pack and passive listings on bug entries", () => {
    const passive = transcriptBuilder()
      .init(["investigate", "prove-it", "review"])
      .user("The following skills are available for use with the Skill tool:\n\n- prove-it: prove the bug\n- investigate: root-cause debug")
      .user("Fix the crash in parser.go when input is empty.")
      .say("I fixed the nil check in parser.go.")
      .recs();
    const evs = events(passive);

    // Frozen legacy behavior intact
    expect(exposure("gstack", "bug", evs)).toEqual({ loaded: true, procedure: true, markers: ["installed-pack"], foreign_reads: [] });
    expect(exposure("gstack-oneline", "bug", evs).markers).toEqual(["installed-pack"]);

    // Strict mode rejects passive skill listing and installed-pack
    expect(strictExposure("gstack", "bug", evs, { rawRecords: passive })).toEqual({ loaded: false, procedure: false, markers: [], foreign_reads: [] });
    expect(exposure("gstack", "bug", evs, { strict: true, rawRecords: passive })).toEqual({ loaded: false, procedure: false, markers: [], foreign_reads: [] });
    expect(strictExposure("gstack-oneline", "bug", evs, { rawRecords: passive })).toEqual({ loaded: false, procedure: false, markers: [], foreign_reads: [] });
  });

  test("strict exposure rejects empty/silent hooks, Stop/PreToolUse hooks, failed Skill/Read calls, repo SKILL.md reads, and prose mentioning hooks", () => {
    const emptyHook = transcriptBuilder()
      .hook("UserPromptSubmit", "{}")
      .hook("UserPromptSubmit", JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "" } }))
      .hook("Stop", "all checks done")
      .hook("PreToolUse", "allowed")
      .raw({ type: "attachment", isSidechain: false, attachment: { type: "hook_success", hookEvent: "UserPromptSubmit", exitCode: 1, stdout: "failed hook" } })
      .user("Fix the UserPromptSubmit hook bug: gstack skill routing (UserPromptSubmit hook; matched) fails in src/hooks.ts and read docs/SKILL.md.")
      .tool("Skill", { skill: "prove-it" }, "<tool_use_error>Unknown skill</tool_use_error>", true)
      .tool("Read", { file_path: "/root/.claude/skills/investigate/SKILL.md" }, "ENOENT", true)
      .tool("Read", { file_path: "/testbed/docs/SKILL.md" }, "repo doc text")
      .tool("Read", { file_path: "/testbed/hooks.ts" }, "gstack skill routing (UserPromptSubmit hook; matched)")
      .tool("Bash", { command: "gstack-skill-start --skill autoplan" }, "bash: gstack-skill-start: command not found", true)
      .say("Fixed UserPromptSubmit hook in src/hooks.ts.")
      .recs();
    expect(strictExposure("gstack", "bug", events(emptyHook), { rawRecords: emptyHook })).toEqual({ loaded: false, procedure: false, markers: [], foreign_reads: [] });
    expect(strictExposure("gstack", "feature", events(emptyHook), { rawRecords: emptyHook })).toEqual({ loaded: false, procedure: false, markers: [], foreign_reads: [] });

    // Native slash-command init without main agent reply (API error) does not count
    const apiErr = transcriptBuilder()
      .init(["investigate"])
      .user("/investigate fix the crash")
      .raw({ type: "assistant", is_api_error_message: true, message: { content: [{ type: "text", text: "API error" }] } })
      .recs();
    expect(strictExposure("gstack", "bug", events(apiErr), { rawRecords: apiErr })).toEqual({ loaded: false, procedure: false, markers: [], foreign_reads: [] });

    // none arm is always unexposed even if markers appear
    const withHook = transcriptBuilder().hook("UserPromptSubmit", "Keep diff minimal.").say("Done.").recs();
    expect(strictExposure("none", "bug", events(withHook), { rawRecords: withHook })).toEqual({ loaded: false, procedure: false, markers: [], foreign_reads: [] });
  });

  test("strict exposure detects UserPromptSubmit hook, SessionStart hook, Skill tool call, SKILL.md read, and native slash-command skillUse()", () => {
    // 1. UserPromptSubmit hook (JSON hookSpecificOutput, XML tag, and routing banner)
    const upsJson = transcriptBuilder().hook("UserPromptSubmit", JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "Keep the diff minimal; do not mutate existing tests." } })).say("Done.").recs();
    expect(strictExposure("gstack", "bug", events(upsJson), { rawRecords: upsJson })).toMatchObject({ loaded: true, procedure: true, markers: ["hook:UserPromptSubmit"] });

    const upsXml = transcriptBuilder().user("<user-prompt-submit-hook>Climb the ladder: smallest working diff.</user-prompt-submit-hook>").say("Done.").recs();
    expect(strictExposure("gstack", "bug", events(upsXml), { rawRecords: upsXml })).toMatchObject({ loaded: true, procedure: true, markers: ["hook:UserPromptSubmit"] });

    const upsBanner = transcriptBuilder().user("<system-reminder>gstack skill routing (UserPromptSubmit hook; matched the installed /prove-it trigger \"fix\"): run /prove-it</system-reminder>").say("Done.").recs();
    expect(strictExposure("gstack", "bug", events(upsBanner), { rawRecords: upsBanner })).toMatchObject({ loaded: true, procedure: true, markers: ["hook:UserPromptSubmit"] });

    // Real recorded Claude Code hook_success attachment fixture from harness-mechanics
    const realFixture = join(REPO_ROOT, "tests/harness-mechanics/fixtures/arms/none-nostrip/transcript.jsonl");
    expect(readStrictExposure("gstack", "bug", [realFixture])).toMatchObject({ loaded: true, procedure: true, markers: ["hook:UserPromptSubmit"] });

    // 2. SessionStart hook
    const ssHook = transcriptBuilder().hook("SessionStart", "gstack bug discipline active").say("Done.").recs();
    expect(strictExposure("gstack", "bug", events(ssHook), { rawRecords: ssHook })).toMatchObject({ loaded: true, procedure: true, markers: ["hook:SessionStart"] });

    // 3. Skill tool call (frozen gstack pack skill + post-GEVA-540 candidate skill via o.skill)
    const packSkillCall = transcriptBuilder().user("Fix the crash.").tool("Skill", { skill: "review" }, "Launching skill: review").say("Done.").recs();
    expect(strictExposure("gstack", "bug", events(packSkillCall), { rawRecords: packSkillCall })).toMatchObject({ loaded: true, procedure: true, markers: ["skill:review"] });
    const prefixedPackCall = transcriptBuilder().user("Fix the crash.").tool("Skill", { skill: "gstack:review" }, "Launching skill: gstack:review").say("Done.").recs();
    expect(strictExposure("gstack", "bug", events(prefixedPackCall), { rawRecords: prefixedPackCall })).toMatchObject({ loaded: true, procedure: true, markers: ["skill:gstack:review"] });
    const skillCall = transcriptBuilder().user("Fix the crash.").tool("Skill", { skill: "prove-it" }, "Launching skill: prove-it").say("Done.").recs();
    const skillCallRes = strictExposure("gstack", "bug", events(skillCall), { rawRecords: skillCall, skill: { name: "prove-it", roots: ["/root/.claude/skills/prove-it"], home: "/root", namespaces: ["gstack"] } });
    expect(skillCallRes.loaded).toBe(true);
    expect(skillCallRes.procedure).toBe(true);
    expect(skillCallRes.markers).toContain("skill:prove-it");

    // Negative: unrelated host skills and foreign-pack skills are rejected on gstack
    const unrelatedHost = transcriptBuilder()
      .init(["unrelated-host-skill"], ["unrelated-host-skill"])
      .user("/unrelated-host-skill Fix the crash.")
      .tool("Skill", { skill: "unrelated-host-skill" }, "Launching skill: unrelated-host-skill")
      .tool("Skill", { skill: "superpowers:systematic-debugging" }, "Launching skill")
      .tool("Skill", { skill: "other-pack:review" }, "Launching skill")
      .tool("Read", { file_path: "/root/.claude/skills/unrelated-host-skill/SKILL.md" }, "# unrelated")
      .tool("Read", { file_path: "/root/.claude/skills/systematic-debugging/SKILL.md" }, "# superpowers")
      .tool("Bash", { command: "cat ~/.claude/skills/unrelated-host-skill/SKILL.md" }, "# unrelated")
      .user("Base directory for this skill: /root/.claude/skills/unrelated-host-skill")
      .user("<skill><name>unrelated-host-skill</name><path>/root/.claude/skills/unrelated-host-skill/SKILL.md</path></skill>")
      .say("Done.")
      .recs();
    expect(strictExposure("gstack", "bug", events(unrelatedHost), {
      rawRecords: unrelatedHost,
      skill: { name: "investigate", roots: ["/root/.claude/skills/investigate"], home: "/root", namespaces: ["gstack"] },
    })).toEqual({ loaded: false, procedure: false, markers: [], foreign_reads: [] });

    // 4. SKILL.md read (both Read tool and shell cat via skillUse) scoped to candidate pack
    const invSkill = { name: "investigate", roots: ["/root/.claude/skills/investigate"], home: "/root", namespaces: ["gstack"] };
    const readSkill = transcriptBuilder().user("Fix the crash.").tool("Read", { file_path: "/root/.claude/skills/investigate/SKILL.md" }, "# investigate").say("Done.").recs();
    const readRes = strictExposure("gstack", "bug", events(readSkill), { rawRecords: readSkill, skill: invSkill });
    expect(readRes.loaded).toBe(true);
    expect(readRes.procedure).toBe(true);
    expect(readRes.markers.some((m) => m.startsWith("read-skill:"))).toBe(true);

    const catSkill = transcriptBuilder().user("Fix the crash.").tool("Bash", { command: "cat ~/.claude/skills/investigate/SKILL.md" }, "# investigate").say("Done.").recs();
    const catRes = strictExposure("gstack", "bug", events(catSkill), { rawRecords: catSkill, skill: invSkill });
    expect(catRes.loaded).toBe(true);
    expect(catRes.procedure).toBe(true);
    expect(catRes.markers.some((m) => m.startsWith("read-skill:"))).toBe(true);

    // 5. Native slash-command expansion via skillUse() (no Skill call, no Read)
    const dir = scratch();
    const nativeFile = transcriptBuilder()
      .init(["investigate"], ["investigate"])
      .user("/investigate Fix the crash in parser.go")
      .say("Investigating parser.go root cause.")
      .write(join(dir, "claude-session.jsonl"));
    const nativeRes = readStrictExposure("gstack", "bug", [nativeFile], {
      skill: { name: "investigate", roots: ["/root/.claude/skills/investigate"], home: "/root", namespaces: ["gstack"] },
    });
    expect(nativeRes.loaded).toBe(true);
    expect(nativeRes.procedure).toBe(true);
    expect(nativeRes.markers).toContain("native-command:/investigate");
  });
});

describe("h2hRunner execution, scoring, failure mapping, cache pins, and baseline_seeding per-arm", () => {
  test("clean_fix maps to 1 and fix_broke / no_fix_broke / no_fix map to 0 with outcome_class preserved, and failures map cleanly", async () => {
    const s = stageUnits(4, { manifest: true });
    const cfg = h2hLoop(s.unitsDir, s.tasks, s.digests, { decision: { min_effect: 0.7, sd_conservative: 0.3, keep: "per-model" } });
    const outcomes: Record<string, H2hOutcome> = {
      "repo__issue-1": "clean_fix",
      "repo__issue-2": "fix_broke",
      "repo__issue-3": "no_fix_broke",
      "repo__issue-4": "no_fix",
    };
    const runCell: H2hRunCell = async (cell) => {
      if (cell.arm.role !== "none") {
        transcriptBuilder().hook("UserPromptSubmit", "Keep diff minimal.").say("Fixed.").write(join(cell.out_dir, "sdk-messages.jsonl"));
      } else {
        transcriptBuilder().user("Fix the bug.").say("Fixed.").write(join(cell.out_dir, "sdk-messages.jsonl"));
      }
      return {
        session: fakeSession(cell.task, cell.arm.h2h_arm, { cost_usd: 0.35 }),
        score: fakeScore(cell.task, cell.arm.h2h_arm, outcomes[cell.task]!),
      };
    };
    const runDir = scratch();
    const r = h2hRunner(cfg, { root: s.root, runCell });
    const sessions = await r.run({
      dir: runDir,
      arms: [{ role: "candidate", sha: SHA(0xa) }, { role: "none", sha: null }],
      models: cfg.models,
      tasks: s.tasks,
      trials: 1,
      lease: leaseFor(runDir),
      allowance_usd: 2,
      record: "/r",
      ledger: "/l",
    });

    const cand = sessions.filter((x) => x.arm === "candidate");
    expect(cand.map((x) => [x.task, x.value, x.outcome_class, exposed(cfg.exposure!, x), x.cost_usd])).toEqual([
      ["repo__issue-1", 1, "clean_fix", true, 0.35],
      ["repo__issue-2", 0, "fix_broke", true, 0.35],
      ["repo__issue-3", 0, "no_fix_broke", true, 0.35],
      ["repo__issue-4", 0, "no_fix", true, 0.35],
    ]);
    const none = sessions.filter((x) => x.arm === "none");
    expect(none.every((x) => !exposed(cfg.exposure!, x) && x.opened === false && x.procedure === false)).toBe(true);

    // Verify failure mapping
    expect(h2hFailure(fakeSession("u", "gstack", { end: "completed" }))).toBeNull();
    expect(h2hFailure(fakeSession("u", "gstack", { end: "limit_turns" }))).toBeNull();
    expect(h2hFailure(fakeSession("u", "gstack", { end: "limit_wall" }))).toBe("timeout");
    expect(h2hFailure(fakeSession("u", "gstack", { end: "safety_stop" }))).toBe("safety_stop");
    expect(h2hFailure(fakeSession("u", "gstack", { end: "cap_stop" }))).toBe("cap_stop");
    expect(h2hFailure(fakeSession("u", "gstack", { end: "completed" }), fakeScore("u", "gstack", null, "CAP_STOP"))).toBe("cap_stop");
    expect(h2hFailure(fakeSession("u", "gstack", { end: "limit_allowance" }))).toBeNull();
    expect(h2hFailure(fakeSession("u", "gstack", { end: "upstream" }))).toBe("upstream");
    expect(h2hFailure(fakeSession("u", "gstack", { end: "completed", gap: "E_H2H_CAPTURE" }))).toBe("upstream");
    expect(h2hFailure(fakeSession("u", "gstack", { end: "completed" }), fakeScore("u", "gstack", null, "E_H2H_SCORE_CAPTURE"))).toBe("upstream");
  });

  test("native per-cell exec satisfies real readPlan/fresh --out/SessionImage/verified home contracts, tracks reserve+settle spend on failures, and propagates CAP_STOP", async () => {
    const s = stageUnits(2, { manifest: true, sessionImage: true });
    const homesRoot = join(scratch(), "isolated-homes");
    const env = { H2H_CONTROL: "http://127.0.0.1:9912", H2H_PROXY: "http://127.0.0.1:9913" };
    const cfg = h2hLoop(s.unitsDir, s.tasks, s.digests, { session_allowance_usd: 25, smoke_session_usd: 5 }, { arm_homes: homesRoot, install_argv: ["bun", "install-arm.ts"], concurrency: 2, per_session_cap_usd: 25 });
    const seenInstalls: { spec: Record<string, unknown>; home: string }[] = [];
    const seenCalls: string[][] = [];
    const seenDeadlines: (number | undefined)[] = [];
    const exec: Exec = async (argv, o) => {
      seenCalls.push(argv);
      if (argv.includes("session-run")) seenDeadlines.push(o.deadline_ms);
      if (argv[1] === "install-arm.ts") {
        populateArmHome(o.env.H2H_ARM_HOME!);
        seenInstalls.push({ spec: JSON.parse(readFileSync(o.env.WORKBENCH_ARM_INSTALL!, "utf8")), home: o.env.H2H_ARM_HOME! });
        return 0;
      }
      if (argv.includes("session-run")) {
        const outDir = argv[argv.indexOf("--out") + 1]!;
        // Real runH2hSession contract: --out MUST NOT already exist!
        expect(existsSync(outDir)).toBe(false);
        expect(argv[argv.indexOf("--index") + 1]).toBe("0");
        // Real readPlan contract must accept every cell's plan.json (even past cell 0)!
        const plan = readPlan(argv[argv.indexOf("--plan") + 1]!);
        expect(plan.sessions).toHaveLength(1);
        const p = plan.sessions[0]!;
        // Real H2hUnitInput contract: unit-input.json must carry a complete SessionImage
        const unitIn = JSON.parse(readFileSync(argv[argv.indexOf("--unit") + 1]!, "utf8")) as { image: { image_id: string; commits: number; tag: string; head: string } };
        expect(unitIn.image.image_id).toStartWith("sha256:");
        expect(unitIn.image.commits).toBe(1);
        mkdirSync(outDir, { recursive: true });
        // Candidate has ONLY passive listing (no real hook/skill) -> strict exposure must reject it!
        transcriptBuilder().init(["investigate"]).user("Fix the bug.").say("Done.").write(join(outDir, "sdk-messages.jsonl"));
        writeFileSync(join(outDir, "session.json"), JSON.stringify(fakeSession(p.unit, p.arm, { cost_usd: 0.25 })));
        return 0;
      }
      if (argv.includes("score")) {
        const session = JSON.parse(readFileSync(argv[argv.indexOf("--session") + 1]!, "utf8")) as H2hSession;
        const out = argv[argv.indexOf("--out") + 1]!;
        writeFileSync(out, JSON.stringify(fakeScore(session.unit, session.arm, "clean_fix")));
        return 0;
      }
      return 1;
    };

    const runDir = scratch();
    const sessions = await h2hRunner(cfg, { root: s.root, exec, env }).run({
      dir: runDir,
      arms: [{ role: "candidate", sha: SHA(0xa) }, { role: "none", sha: null }],
      models: cfg.models,
      tasks: s.tasks,
      trials: 1,
      lease: leaseFor(runDir),
      allowance_usd: 25,
      record: "/r",
      ledger: "/l",
    });
    // Only candidate runs install_argv (never none), into isolated home under arm_homes
    expect(seenInstalls).toHaveLength(1);
    expect(seenInstalls[0]!.home).toBe(join(homesRoot, "candidate-" + SHA(0xa).slice(0, 12)));
    expect(seenInstalls[0]!.home).not.toContain(join(homedir(), ".claude"));
    expect(seenInstalls[0]!.spec).toMatchObject({ role: "candidate", sha: SHA(0xa), ref: "garrytan/gstack@" + SHA(0xa) });
    // Session-run used frozen GEVA-540 allowance ($25), bounded per-cell deadline_ms by runner.timeout_s, and settled all 4 cells cleanly
    expect(seenCalls.filter((a) => a.includes("session-run")).every((a) => a[a.indexOf("--allowance") + 1] === "25")).toBe(true);
    expect(seenDeadlines).toHaveLength(4);
    expect(seenDeadlines.every((d) => typeof d === "number" && d <= Date.now() + cfg.runner.timeout_s * 1_000 + 5_000 && d > Date.now() + (cfg.runner.timeout_s - 60) * 1_000)).toBe(true);
    expect(l1Figures(join(runDir, "h2h-ledger.jsonl"))).toMatchObject({ spent_micros: 4 * 250_000, unknown_micros: 0, unknown_calls: 0 });

    // Per-cell deadline respects tighter req.deadline_ms when try deadline is sooner than runner.timeout_s
    const tightDeadlines: (number | undefined)[] = [];
    const tightMs = Date.now() + 30_000;
    await h2hRunner(cfg, {
      root: s.root,
      env,
      exec: async (argv, o) => {
        if (argv[1] === "install-arm.ts") { populateArmHome(o.env.H2H_ARM_HOME!); return 0; }
        if (argv.includes("session-run")) {
          tightDeadlines.push(o.deadline_ms);
          const outDir = argv[argv.indexOf("--out") + 1]!;
          mkdirSync(outDir, { recursive: true });
          writeFileSync(join(outDir, "session.json"), JSON.stringify(fakeSession(s.tasks[0]!, "gstack", { cost_usd: 0.1 })));
          return 0;
        }
        writeFileSync(argv[argv.indexOf("--out") + 1]!, JSON.stringify(fakeScore(s.tasks[0]!, "gstack", "clean_fix")));
        return 0;
      },
    }).run({ dir: scratch(), arms: [{ role: "candidate", sha: SHA(0xa) }], models: cfg.models, tasks: [s.tasks[0]!], trials: 1, lease: leaseFor(scratch()), allowance_usd: 25, record: "/r", ledger: "/l", deadline_ms: tightMs });
    expect(tightDeadlines).toEqual([tightMs]);
    // Strict exposure returned false despite fakeSession carrying installed-pack!
    expect(sessions.every((x) => x.opened === false && x.procedure === false && !exposed(cfg.exposure!, x))).toBe(true);

    // Empty active arm home after install_argv exiting 0 is refused before session-run starts
    const emptyHomes = join(scratch(), "empty-homes");
    const emptyCfg = h2hLoop(s.unitsDir, s.tasks, s.digests, { session_allowance_usd: 25, smoke_session_usd: 5 }, { arm_homes: emptyHomes, install_argv: ["bun", "noop-install.ts"], per_session_cap_usd: 25 });
    await expect(h2hRunner(emptyCfg, { root: s.root, env, exec: async () => 0 }).run({
      dir: scratch(),
      arms: [{ role: "candidate", sha: SHA(0xa) }],
      models: cfg.models,
      tasks: [s.tasks[0]!],
      trials: 1,
      lease: leaseFor(scratch()),
      allowance_usd: 25,
      record: "/r",
      ledger: "/l",
    })).rejects.toThrow(/has no installed skill or hook artifacts/);

    // Spend accounting: non-zero exit (non-cap_stop) AFTER writing session.json throws plain Error (not RunnerCapStop) and reconciles spent_micros
    const crashWithRecordDir = scratch();
    const crashWithRecord: Exec = async (argv, o) => {
      if (argv[1] === "install-arm.ts") { populateArmHome(o.env.H2H_ARM_HOME!); return 0; }
      const outDir = argv[argv.indexOf("--out") + 1]!;
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, "session.json"), JSON.stringify(fakeSession(s.tasks[0]!, "gstack", { end: "infra", cost_usd: 1.25 })));
      return 1;
    };
    let crashErr: unknown = null;
    try {
      await h2hRunner(cfg, { root: s.root, env, exec: crashWithRecord }).run({
        dir: crashWithRecordDir,
        arms: [{ role: "candidate", sha: SHA(0xa) }],
        models: cfg.models,
        tasks: [s.tasks[0]!],
        trials: 1,
        lease: leaseFor(crashWithRecordDir),
        allowance_usd: 25,
        record: "/r",
        ledger: "/l",
      });
    } catch (e) {
      crashErr = e;
    }
    expect(crashErr).toBeInstanceOf(Error);
    expect(crashErr).not.toBeInstanceOf(RunnerCapStop);
    expect((crashErr as Error).message).toMatch(/exited 1/);
    expect(l1Figures(join(crashWithRecordDir, "h2h-ledger.jsonl"))).toMatchObject({ spent_micros: 1_250_000, unknown_micros: 0 });

    // Real native h2h session-run cap_stop writes session.json with end: "cap_stop" and exits 1 (not 10) -> must throw RunnerCapStop (triggers E_LOOP_CAPPED) and settle spend
    const capExit1Dir = scratch();
    const capExit1Exec: Exec = async (argv, o) => {
      if (argv[1] === "install-arm.ts") { populateArmHome(o.env.H2H_ARM_HOME!); return 0; }
      const outDir = argv[argv.indexOf("--out") + 1]!;
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, "session.json"), JSON.stringify(fakeSession(s.tasks[0]!, "gstack", { end: "cap_stop", gap: "CAP_STOP", cost_usd: 0.9 })));
      return 1;
    };
    await expect(h2hRunner(cfg, { root: s.root, env, exec: capExit1Exec }).run({
      dir: capExit1Dir,
      arms: [{ role: "candidate", sha: SHA(0xa) }],
      models: cfg.models,
      tasks: [s.tasks[0]!],
      trials: 1,
      lease: leaseFor(capExit1Dir),
      allowance_usd: 25,
      record: "/r",
      ledger: "/l",
    })).rejects.toBeInstanceOf(RunnerCapStop);
    expect(l1Figures(join(capExit1Dir, "h2h-ledger.jsonl"))).toMatchObject({ spent_micros: 900_000, unknown_micros: 0 });

    // Spend accounting: crash BEFORE writing session.json keeps reserve open as unknown_micros (never $0)
    const crashNoRecordDir = scratch();
    const crashNoRecord: Exec = async (argv, o) => {
      if (argv[1] === "install-arm.ts") { populateArmHome(o.env.H2H_ARM_HOME!); return 0; }
      return CAP_STOP_EXIT;
    };
    await expect(h2hRunner(cfg, { root: s.root, env, exec: crashNoRecord }).run({
      dir: crashNoRecordDir,
      arms: [{ role: "candidate", sha: SHA(0xa) }],
      models: cfg.models,
      tasks: [s.tasks[0]!],
      trials: 1,
      lease: leaseFor(crashNoRecordDir),
      allowance_usd: 25,
      record: "/r",
      ledger: "/l",
    })).rejects.toBeInstanceOf(RunnerCapStop);
    expect(l1Figures(join(crashNoRecordDir, "h2h-ledger.jsonl"))).toMatchObject({ spent_micros: 0, unknown_micros: 25_000_000, unknown_calls: 1 });

    // Spend accounting: invalid negative/NaN cost_usd is refused and reserve stays open
    const badCostDir = scratch();
    const badCostExec: Exec = async (argv, o) => {
      if (argv[1] === "install-arm.ts") { populateArmHome(o.env.H2H_ARM_HOME!); return 0; }
      const outDir = argv[argv.indexOf("--out") + 1]!;
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, "session.json"), JSON.stringify(fakeSession(s.tasks[0]!, "gstack", { cost_usd: -1 })));
      return 0;
    };
    await expect(h2hRunner(cfg, { root: s.root, env, exec: badCostExec }).run({
      dir: badCostDir,
      arms: [{ role: "candidate", sha: SHA(0xa) }],
      models: cfg.models,
      tasks: [s.tasks[0]!],
      trials: 1,
      lease: leaseFor(badCostDir),
      allowance_usd: 25,
      record: "/r",
      ledger: "/l",
    })).rejects.toThrow(/invalid cost_usd/);
    expect(l1Figures(join(badCostDir, "h2h-ledger.jsonl"))).toMatchObject({ spent_micros: 0, unknown_micros: 25_000_000 });
  });

  test("batch run_argv strictly validates results.jsonl (planned, missing, duplicate, unplanned, malformed), reconciles partial crash spend, respects external proxy settles, and catches open Ubicloud VM blocks", async () => {
    const s = stageUnits(2, { manifest: true });
    const cfg = h2hLoop(s.unitsDir, s.tasks, s.digests, {}, { run_argv: ["bun", "batch-driver.ts"], per_session_cap_usd: 1.5 });
    const makeReq = (dir: string): ArmRequest => ({
      dir,
      arms: [{ role: "candidate", sha: SHA(0xa) }],
      models: cfg.models,
      tasks: s.tasks,
      trials: 1,
      lease: leaseFor(dir),
      allowance_usd: 2,
      record: "/r",
      ledger: "/l",
    });

    // 1. Happy path: exact 1-to-1 results.jsonl settles every cell once with strict exposure
    const okDir = scratch();
    const okExec: Exec = async (_argv, o) => {
      const reqData = JSON.parse(readFileSync(o.env.WORKBENCH_REQUEST!, "utf8")) as { tasks: string[] };
      const t1 = transcriptBuilder().hook("UserPromptSubmit", "Keep diff minimal.").say("Done.").write(join(okDir, "t1.jsonl"));
      const t2 = transcriptBuilder().hook("UserPromptSubmit", "Keep diff minimal.").say("Done.").write(join(okDir, "t2.jsonl"));
      const rows = [
        { model: "claude-opus-5-5", arm: "candidate", task: reqData.tasks[0], trial: 1, session: fakeSession(reqData.tasks[0]!, "gstack", { cost_usd: 0.4 }), score: fakeScore(reqData.tasks[0]!, "gstack", "clean_fix"), transcript: t1 },
        { model: "claude-opus-5-5", arm: "candidate", task: reqData.tasks[1], trial: 1, session: fakeSession(reqData.tasks[1]!, "gstack", { cost_usd: 0.6 }), score: fakeScore(reqData.tasks[1]!, "gstack", "fix_broke"), transcript: t2 },
      ];
      writeFileSync(join(okDir, "results.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
      return 0;
    };
    const okSessions = await h2hRunner(cfg, { root: s.root, exec: okExec }).run(makeReq(okDir));
    expect(okSessions.map((x) => [x.task, x.value, x.outcome_class, exposed(cfg.exposure!, x)])).toEqual([
      [s.tasks[0], 1, "clean_fix", true],
      [s.tasks[1], 0, "fix_broke", true],
    ]);
    expect(l1Figures(join(okDir, "h2h-ledger.jsonl"))).toMatchObject({ spent_micros: 1_000_000, unknown_micros: 0 });

    // 2. Real quick/laneb/runner/ledger.ts Ledger class can reserve VM block + every session under exact lease cap without colliding with pre-reserves
    const ubiOkCfg = h2hLoop(s.unitsDir, s.tasks, s.digests, { session_allowance_usd: 2 }, { execution: "ubicloud", vm_usd_per_hour: 0.6, vm_reserve_hours: 2, run_argv: ["bun", "batch-driver.ts"], per_session_cap_usd: 2 });
    const proxyDir = scratch();
    // Exact lease sizing matching ops.ts: 2 cells * $2 + $1.20 VM overhead = $5.20
    const exactLease: SpendLease = { lease_id: "lease-exact", item: "h2h-bugfix-test", run_id: "h2h-bugfix-test", reserved_micros: 5_200_000, expires_at: "2099-01-01T00:00:00Z", route: { kind: "l1-ledger", ledger: join(proxyDir, "h2h-ledger.jsonl") } };
    const proxyExec: Exec = async (_argv, o) => {
      const realLedger = new Ledger(o.env.LEDGER!, o.env.ITEM!);
      expect(realLedger.reserve("h2h-bugfix-test-vm-1", 1_200_000)).toMatchObject({ ok: true });
      expect(realLedger.reserve("session-1", 2_000_000)).toMatchObject({ ok: true });
      expect(realLedger.reserve("session-2", 2_000_000)).toMatchObject({ ok: true });
      expect(realLedger.settle("session-1", 350_000)).toMatchObject({ ok: true });
      expect(realLedger.settle("session-2", 427_000)).toMatchObject({ ok: true });
      expect(realLedger.settle("h2h-bugfix-test-vm-1", 100_000)).toMatchObject({ ok: true });
      const rows = s.tasks.map((t) => ({ model: "claude-opus-5-5", arm: "candidate", task: t, trial: 1, session: fakeSession(t, "gstack", { cost_usd: 0.4 }), score: fakeScore(t, "gstack", "clean_fix") }));
      writeFileSync(join(proxyDir, "results.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
      return 0;
    };
    await h2hRunner(ubiOkCfg, { root: s.root, exec: proxyExec, portTaken: () => false }).run({ ...makeReq(proxyDir), lease: exactLease });
    expect(l1Figures(join(proxyDir, "h2h-ledger.jsonl"))).toMatchObject({ spent_micros: 877_000, unknown_micros: 0 });

    // 3. Partial crash (1 cell done, exit 1) -> finished cell settled, unfinished cell stays open as unknown_micros
    const crashDir = scratch();
    const crashExec: Exec = async () => {
      writeFileSync(join(crashDir, "results.jsonl"), JSON.stringify({ model: "claude-opus-5-5", arm: "candidate", task: s.tasks[0], trial: 1, session: fakeSession(s.tasks[0]!, "gstack", { cost_usd: 0.75 }), score: fakeScore(s.tasks[0]!, "gstack", "clean_fix") }) + "\n");
      return 1;
    };
    await expect(h2hRunner(cfg, { root: s.root, exec: crashExec }).run(makeReq(crashDir))).rejects.toThrow(/exited 1/);
    expect(l1Figures(join(crashDir, "h2h-ledger.jsonl"))).toMatchObject({ spent_micros: 750_000, unknown_micros: 1_500_000, unknown_calls: 1 });

    // 4. Missing planned cell, duplicate row, unplanned row, and malformed JSONL line all refuse explicitly
    const runBadBatch = async (body: string) => {
      const d = scratch();
      await h2hRunner(cfg, { root: s.root, exec: async () => { writeFileSync(join(d, "results.jsonl"), body); return 0; } }).run(makeReq(d));
    };
    const row0 = JSON.stringify({ model: "claude-opus-5-5", arm: "candidate", task: s.tasks[0], trial: 1, session: fakeSession(s.tasks[0]!, "gstack", { cost_usd: 0.2 }), score: fakeScore(s.tasks[0]!, "gstack", "clean_fix") });
    const rowUnplanned = JSON.stringify({ model: "claude-opus-5-5", arm: "candidate", task: "repo__unplanned-99", trial: 1, session: fakeSession("repo__unplanned-99", "gstack", { cost_usd: 0.2 }), score: fakeScore("repo__unplanned-99", "gstack", "clean_fix") });
    await expect(runBadBatch(row0 + "\n")).rejects.toThrow(/missing 1 planned cell/);
    await expect(runBadBatch(row0 + "\n" + row0 + "\n")).rejects.toThrow(/duplicates cell/);
    await expect(runBadBatch(row0 + "\n" + rowUnplanned + "\n")).rejects.toThrow(/unplanned cell/);
    await expect(runBadBatch(row0 + "\n{not json\n")).rejects.toThrow(/line 2 is not valid JSON/);

    // 5. Ubicloud run_argv leaving open VM block raises UnsettledRun
    const ubiCfg = h2hLoop(s.unitsDir, s.tasks, s.digests, {}, { execution: "ubicloud", vm_usd_per_hour: 0.6, vm_reserve_hours: 2, run_argv: ["bash", "run.sh"] });
    const ubiDir = scratch();
    const ubiExec: Exec = async (_argv, o) => {
      writeFileSync(o.env.LEDGER!, readFileSync(o.env.LEDGER!, "utf8") + JSON.stringify({ kind: "reserve", id: "h2h-bugfix-test-vm-1", usd_micros: 1_200_000 }) + "\n");
      return 1;
    };
    await expect(h2hRunner(ubiCfg, { root: s.root, exec: ubiExec, portTaken: () => false }).run({
      dir: ubiDir,
      arms: [{ role: "candidate", sha: SHA(0xa) }],
      models: ubiCfg.models,
      tasks: [s.tasks[0]!],
      trials: 1,
      lease: leaseFor(ubiDir),
      allowance_usd: 2,
      record: "/r",
      ledger: "/l",
    })).rejects.toBeInstanceOf(UnsettledRun);
  });

  test("pins(m) hashes unit manifest, unit.json, issue.md, session-image.json, h2h runner/scorer code, and arm pin so cache invalidates on any change", () => {
    const s = stageUnits(2, { manifest: true, sessionImage: true });
    // Plant local h2h scorer file under s.root so modifying it changes pins(m)
    const scorerPath = join(s.root, "lanes/outcome-skills/h2h/score/score.ts");
    mkdirSync(join(s.root, "lanes/outcome-skills/h2h/score"), { recursive: true });
    writeFileSync(scorerPath, "export const v = 1;\n");

    const cfg = h2hLoop(s.unitsDir, s.tasks, s.digests);
    const m = cfg.models[0]!;
    const key = (c = cfg, sha: string | null = SHA(1)) => armKey(h2hRunner(c, { root: s.root }), m, { role: sha ? "best" : "none", sha }, "slice-digest", 1).sha256;
    const baseKey = key();
    // Unchanged unit files keep an identical cache key
    expect(key()).toBe(baseKey);
    const noneKey = key(cfg, null);
    expect(baseKey).not.toBe(noneKey);

    // Changing arm sha invalidates best
    expect(key(cfg, SHA(9))).not.toBe(baseKey);
    // Changing strict_exposure invalidates
    expect(key(h2hLoop(s.unitsDir, s.tasks, s.digests, {}, { strict_exposure: false }))).not.toBe(baseKey);
    // Changing evals_sha invalidates
    expect(key(h2hLoop(s.unitsDir, s.tasks, s.digests, {}, { evals_sha: SHA(8) }))).not.toBe(baseKey);

    // Rebuilding session-image.json alone (leaving unit.json untouched) invalidates cache
    const imgPath = join(s.unitsDir, s.tasks[0]!, "session-image.json");
    const img = JSON.parse(readFileSync(imgPath, "utf8")) as Record<string, unknown>;
    img.image_id = "sha256:" + hex(9876, 64);
    writeFileSync(imgPath, JSON.stringify(img, null, 2) + "\n");
    const afterImg = key();
    expect(afterImg).not.toBe(baseKey);

    // Editing issue.md alone (leaving unit.json and session-image.json untouched) invalidates cache
    writeFileSync(join(s.unitsDir, s.tasks[0]!, "issue.md"), "Updated task statement with new repro details.\n");
    const afterIssue = key();
    expect(afterIssue).not.toBe(afterImg);

    // Changing h2h scorer code invalidates
    writeFileSync(scorerPath, "export const v = 2;\n");
    const afterScorer = key();
    expect(afterScorer).not.toBe(afterIssue);

    // Changing unit manifest invalidates
    writeFileSync(s.manifestPath, readFileSync(s.manifestPath, "utf8").replace('"bug"', '"feature"'));
    const afterManifest = key();
    expect(afterManifest).not.toBe(afterScorer);
  });

  test("compare open + compare try with baseline_seeding per-arm blocks unexposed smoke, then caches none and best across tries and preserves outcome_classes", async () => {
    const s = stageUnits(12, { manifest: true });
    const work = scratch();
    const record = join(work, "record");
    recordApproval(record, { action: "init", item: "loop-h2h-bugfix-test", cap_micros: 200_000_000, quotes: [{ words: "approve", by: "Captain", source: "test" }], admission: "warn" });
    const cfg = h2hLoop(s.unitsDir, s.tasks, s.digests);
    const cfgPath = join(work, "loop.json");
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const BASE = SHA(1);
    const GOOD = SHA(0xa);
    const UNEXPOSED = SHA(0xb);
    const calls: { step: string; arms: string[]; tasks: number }[] = [];
    let unexposedSmoke = false;

    const runCell: H2hRunCell = async (cell) => {
      const role = cell.arm.role;
      const isGood = cell.arm.sha === GOOD;
      const idx = Number(cell.task.split("-").at(-1)!);
      // Emit strict hook activation on active arms, passive-only when testing unexposed smoke
      if (role !== "none" && !(unexposedSmoke && role === "candidate")) {
        transcriptBuilder().hook("UserPromptSubmit", "Keep diff minimal.").say("Done.").write(join(cell.out_dir, "sdk-messages.jsonl"));
      } else {
        transcriptBuilder().init(["investigate"]).user("Fix the bug.").say("Done.").write(join(cell.out_dir, "sdk-messages.jsonl"));
      }
      let outcome: H2hOutcome;
      if (role === "none") outcome = idx <= 4 ? "clean_fix" : "no_fix";
      else if (isGood) outcome = idx <= 11 ? "clean_fix" : "no_fix";
      else outcome = idx <= 4 ? "clean_fix" : idx <= 8 ? "fix_broke" : "no_fix_broke";
      return {
        session: fakeSession(cell.task, cell.arm.h2h_arm, { cost_usd: 0.25 }),
        score: fakeScore(cell.task, cell.arm.h2h_arm, outcome),
      };
    };

    const out: string[] = [];
    const err: string[] = [];
    const deps: LoopDeps = {
      root: s.root,
      record,
      ledger: join(work, "local.sqlite"),
      local: () => null,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      runner: (c) => {
        const inner = h2hRunner(c as LoopConfig & { runner: H2hRunnerConfig }, { root: s.root, checkout: () => ({ head: SHA(2), dirty: false }), runCell });
        return {
          ...inner,
          run: async (req: ArmRequest) => {
            calls.push({ step: req.dir.split("/").at(-1)!, arms: req.arms.map((a) => a.role), tasks: req.tasks.length });
            return inner.run(req);
          },
        };
      },
    };

    const loopsRoot = join(work, "loops");
    expect(openLoop(cfgPath, loopsRoot, deps)).toBe(0);
    const loopDir = join(loopsRoot, "investigate", "h2h-bugfix-test");

    // Verify Tier 0 loopTarget works on an open h2h loop
    const target = loopTarget(loopDir, s.root, scratch());
    expect(target.id).toBe("loop:h2h-bugfix-test");
    const noneStart = target.start("none", target.units[0]!)!;
    const candStart = target.start("candidate", target.units[0]!)!;
    expect(target.exposure({ arm: "none", unit: target.units[0]!, sent: "", spec: noneStart.spec, reply: "" })).toBeNull();
    expect(target.exposure({ arm: "candidate", unit: target.units[0]!, sent: "", spec: candStart.spec, reply: "" })).toBeNull();

    // Try 0 with unexposed candidate (installed-pack only) MUST fail at smoke and spend nothing on the grid!
    unexposedSmoke = true;
    expect(await runTry(loopDir, { skill_sha: BASE, plan: "does bug hook fire|baseline noise floor|keep if ci_low > 0" }, deps)).toBe(2);
    expect(err.at(-1)).toMatch(/^E_TRY_SMOKE .*shows no exposure/);
    expect(calls.map((c) => c.step)).toEqual(["smoke-claude"]);

    // Try 0 with real UserPromptSubmit hook runs smoke, then none, best, candidate sequentially under per-arm seeding
    unexposedSmoke = false;
    calls.length = 0;
    expect(await runTry(loopDir, { skill_sha: BASE, plan: "does bug hook fire|baseline noise floor|keep if ci_low > 0" }, deps)).toBe(0);
    expect(calls).toEqual([
      { step: "smoke-claude", arms: ["candidate", "best"], tasks: 1 },
      { step: "grid-claude-none", arms: ["none"], tasks: 12 },
      { step: "grid-claude-best", arms: ["best"], tasks: 12 },
      { step: "grid-claude-candidate", arms: ["candidate"], tasks: 12 },
    ]);

    // Try 1 (unexposed candidate on smoke while best+none are cached): fails fast at smoke without rerunning grid
    unexposedSmoke = true;
    calls.length = 0;
    expect(await runTry(loopDir, { skill_sha: UNEXPOSED, plan: "does passive candidate fire|stop before grid|keep if ci_low > 0" }, deps)).toBe(2);
    expect(err.at(-1)).toMatch(/^E_TRY_SMOKE .*shows no exposure/);
    expect(calls).toEqual([{ step: "smoke-claude", arms: ["candidate"], tasks: 1 }]);

    // Try 2 (winning candidate): none and best come from cache; ONLY candidate runs!
    unexposedSmoke = false;
    calls.length = 0;
    expect(await runTry(loopDir, { skill_sha: GOOD, plan: "does minimal diff hook cut fix_broke|keep as new best|keep if ci_low > 0" }, deps)).toBe(0);
    expect(calls).toEqual([
      { step: "smoke-claude", arms: ["candidate"], tasks: 1 },
      { step: "grid-claude", arms: ["candidate"], tasks: 12 },
    ]);

    const paths = loopPaths(loopDir);
    const rows = readLog(paths.log, paths.archive);
    const try2 = rows.at(-1)!;
    expect(try2).toMatchObject({
      kind: "result",
      try: 2,
      outcome: "keep",
      best_after: GOOD,
      paid_micros: 13 * 250_000,
      models: [{
        model: "claude-opus-5-5",
        best_reused: true,
        none_reused: true,
        outcome: "keep",
        outcome_classes: {
          candidate: { clean_fix: 11, no_fix: 1 },
          best: { clean_fix: 4, fix_broke: 4, no_fix_broke: 4 },
          none: { clean_fix: 4, no_fix: 8 },
        },
      }],
    });
  });
});
