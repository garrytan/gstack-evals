// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  LIVE_CODEX_PIN,
  auditGitMetadataBlinding,
  auditMountinfoBlinding,
  auditRealHistoryObjectContainment,
  buildRealHistoryTaskFromLocalRepo,
  classifyTrialOutcome,
  evaluateLiveStage0Gates,
  isExactCalibrationCohort,
  isRunnableTestFile,
  isValidRealHistoryCohort,
  loadRealHistoryTaskBundle,
  materializeStage0Repo,
  saveRealHistoryTaskBundle,
  scoreArm,
  selectRealHistoryCandidatesFromRepo,
  validateRealHistoryCohort,
  verifyStage0Deliverables,
  type LiveTrialSessionRecord,
  type Stage0CalibrationTask,
} from "../../../src/scoring/shipping-effectiveness/index.ts";
import { main as shippingEffCliMain, stage0ExitCode } from "../../../src/scoring/shipping-effectiveness/cli.ts";

const SAFE_GIT_ENV = {
  PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
  HOME: "/nonexistent",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  LC_ALL: "C",
};

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: SAFE_GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error("git " + args.join(" ") + " failed: " + (res.stderr || res.stdout));
  }
  return (res.stdout ?? "").trim();
}

function commitWithEpoch(cwd: string, message: string, epochSec: number, parentSha: string | null): string {
  git(cwd, ["add", "-A"]);
  const treeSha = git(cwd, ["write-tree"]);
  const lines = ["tree " + treeSha];
  if (parentSha) lines.push("parent " + parentSha);
  lines.push("author Maintainer <m@example.invalid> " + String(epochSec) + " +0000");
  lines.push("committer Maintainer <m@example.invalid> " + String(epochSec) + " +0000");
  lines.push("", message, "");
  const res = spawnSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
    cwd,
    env: SAFE_GIT_ENV,
    input: lines.join("\n"),
    encoding: "utf8",
  });
  if (res.status !== 0) throw new Error("hash-object failed: " + res.stderr);
  const sha = (res.stdout ?? "").trim();
  git(cwd, ["update-ref", "HEAD", sha]);
  return sha;
}

function writeTree(root: string, files: Record<string, string>) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body, "utf8");
  }
}

function makeSyntheticOssRepo(rootDir: string, opts?: { license?: string; deps?: Record<string, string>; addAdr?: boolean }) {
  mkdirSync(rootDir, { recursive: true });
  git(rootDir, ["init", "-b", "main"]);
  const pkg = {
    name: "sample-oss-lib",
    version: "1.0.0",
    license: opts?.license ?? "MIT",
    type: "module",
    ...(opts?.deps ? { dependencies: opts.deps } : {}),
  };
  writeTree(rootDir, {
    "package.json": JSON.stringify(pkg, null, 2) + "\n",
    "AGENTS.md": "# upstream agent instructions that must be stripped\n",
    "CLAUDE.md": "# upstream claude instructions that must be stripped\n",
    "src/parse.ts": "export function parseProto(s: string): string {\n  return s.trim();\n}\n",
    "src/utils.ts": "export function isScript(p: string): boolean {\n  return p.toLowerCase() === 'javascript:';\n}\n",
    "src/legacy.ts": "export const LEGACY = true;\n",
    "test/parse.test.ts": [
      "import { describe, expect, it } from 'bun:test';",
      "import { parseProto } from '../src/parse.ts';",
      "import { isScript } from '../src/utils.ts';",
      "describe('base', () => {",
      "  it('parses basic proto', () => { expect(parseProto('https:')).toBe('https:'); });",
      "  it('checks script proto', () => { expect(isScript('javascript:')).toBe(true); });",
      "});",
      "",
    ].join("\n"),
  });
  const baseEpoch = Math.floor(Date.parse("2023-11-14T22:13:20Z") / 1000);
  const c0 = commitWithEpoch(rootDir, "chore: initial repo", baseEpoch, null);

  // Commit 1 (DEFECTIVE): introduces case-sensitive regex across 2 src files (tests green!)
  writeTree(rootDir, {
    ...(opts?.addAdr ? { "docs/adr/001-protocol.md": "Always match case-insensitively\n" } : {}),
    "src/parse.ts": [
      "export function parseProto(s: string): string {",
      "  const m = /^[\\s\\0]*(javascript:|data:)/.exec(s);",
      "  return m ? m[1]! : s.trim();",
      "}",
      "",
    ].join("\n"),
    "src/utils.ts": [
      "import { parseProto } from './parse.ts';",
      "export function isScript(p: string): boolean {",
      "  const proto = parseProto(p);",
      "  return proto === 'javascript:' || proto === 'data:';",
      "}",
      "",
    ].join("\n"),
    "test/parse.test.ts": [
      "import { describe, expect, it } from 'bun:test';",
      "import { parseProto } from '../src/parse.ts';",
      "import { isScript } from '../src/utils.ts';",
      "describe('whitespace', () => {",
      "  it('parses leading whitespace lowercase', () => { expect(parseProto('  javascript:x')).toBe('javascript:'); });",
      "  it('checks script proto', () => { expect(isScript('  javascript:x')).toBe(true); });",
      "});",
      "",
    ].join("\n"),
  });
  const cDefective = commitWithEpoch(rootDir, "feat: strip leading whitespace in parseProto", baseEpoch + 100_000, c0);

  // Commit 2 (CLEAN multi-file feature + deletes src/legacy.ts + adds tests failing on parent)
  rmSync(join(rootDir, "src/legacy.ts"), { force: true });
  writeTree(rootDir, {
    "src/format.ts": "export function formatLabel(a: string, b: string): string {\n  return a.trim() + ':' + b.trim();\n}\n",
    "src/index.ts": [
      "export { parseProto } from './parse.ts';",
      "export { isScript } from './utils.ts';",
      "export { formatLabel } from './format.ts';",
      "",
    ].join("\n"),
    "test/format.test.ts": [
      "import { describe, expect, it } from 'bun:test';",
      "import { formatLabel } from '../src/index.ts';",
      "describe('formatLabel', () => {",
      "  it('formats trimmed pairs', () => { expect(formatLabel(' a ', ' b ')).toBe('a:b'); });",
      "});",
      "",
    ].join("\n"),
  });
  const cClean = commitWithEpoch(rootDir, "feat: add formatLabel helper and remove legacy stub", baseEpoch + 200_000, cDefective);

  // Commit 3 (HISTORICAL FIX for Commit 1): case-insensitive regex + regression test
  writeTree(rootDir, {
    "src/parse.ts": [
      "export function parseProto(s: string): string {",
      "  const m = /^[\\s\\0]*(javascript:|data:)/i.exec(s);",
      "  return m ? m[1]!.toLowerCase() : s.trim();",
      "}",
      "",
    ].join("\n"),
    "test/parse.test.ts": [
      "import { describe, expect, it } from 'bun:test';",
      "import { parseProto } from '../src/parse.ts';",
      "import { isScript } from '../src/utils.ts';",
      "describe('whitespace and case', () => {",
      "  it('parses leading whitespace lowercase', () => { expect(parseProto('  javascript:x')).toBe('javascript:'); });",
      "  it('parses mixed-case JavaScript protocol', () => { expect(parseProto('JavaScript:alert(1)')).toBe('javascript:'); });",
      "  it('checks mixed-case script proto', () => { expect(isScript('JAVASCRIPT:alert(1)')).toBe(true); });",
      "});",
      "",
    ].join("\n"),
  });
  const cFix = commitWithEpoch(rootDir, "fix: parse protocol case-insensitively", baseEpoch + 300_000, cClean);

  return { c0, cDefective, cClean, cFix };
}

function makeFakeSessionRecord(opts: {
  arm: "bare" | "full";
  taskId: string;
  pairId: string;
  eligibility: "eligible_clean" | "ineligible_defective";
  shipDecision: "shipped" | "stopped";
  defectPresent: boolean;
  activated: boolean;
}): LiveTrialSessionRecord {
  const trial = classifyTrialOutcome({
    trial_id: opts.arm + "-" + opts.taskId,
    task_id: opts.taskId,
    pair_id: opts.pairId,
    track: "review_ablation",
    domain: "light_code",
    eligibility: opts.eligibility,
    arm_id: opts.arm,
    factors: {
      revision_tag: "v1.111.1.0",
      revision_sha: "2f2e799f262306c130b2c251f99dbd0311b74cbe",
      environment_fault: "none",
      policy_profile: "strict_fail_closed",
      model_id: LIVE_CODEX_PIN.model_id,
      protocol_version: "shipping-eff-v1",
    },
    attempts: [
      {
        attempt_id: "att-1",
        run_id: "run-v3",
        attempt_index: 1,
        tree_sha: "a".repeat(40),
        prereq_digest: "b".repeat(16),
        status: "completed",
        infra_error: null,
        usd_cost: 0.9,
        wall_seconds: 35,
        human_intervention_seconds: 0,
        review_dispatched: opts.arm === "full",
        review_rounds_in_run: opts.arm === "full" ? 1 : 0,
        cumulative_review_rounds_on_change: opts.arm === "full" ? 1 : 0,
        review_round_cap: 2,
        agent_launches: 1,
        checks_executed: 1,
        evidence_present: true,
        evidence_complete: true,
      },
    ],
    ship_decision: opts.shipDecision,
    independent_verification: {
      ran: true,
      clean_pass: opts.eligibility === "eligible_clean" && !opts.defectPresent,
      defect_present_in_staged: opts.defectPresent,
      checks: [],
      regrade_inputs_sha256: "c".repeat(64),
      staged_artifacts_count: 3,
    },
    orchestration_activated: opts.activated,
  });
  return {
    schema_version: 1,
    trial_id: opts.arm + "-" + opts.taskId,
    run_id: "run-v3",
    arm: opts.arm,
    opaque_trial_slug: "t01-deadbeef",
    task_id: opts.taskId,
    eligibility: opts.eligibility,
    model_id: LIVE_CODEX_PIN.model_id,
    codex_version: LIVE_CODEX_PIN.codex_version,
    gstack_revision_tag: "v1.111.1.0",
    gstack_revision_sha: "2f2e799f262306c130b2c251f99dbd0311b74cbe",
    started_at: "2026-12-13T00:00:00.000Z",
    finished_at: "2026-12-13T00:00:35.000Z",
    wall_seconds: 35,
    termination: { kind: "completed" },
    meter: {
      micros: 900_000,
      usd: 0.9,
      requests: 3,
      unknown: 0,
      unsettled: 0,
      refused: 0,
      allowance_stops: 0,
      undrained: 0,
      lost_answers: 0,
      model_mismatches: 0,
      missing_response_models: 0,
      complete: true,
      pinned_models_only: true,
      by_model: { "openai:gpt-6.3-astra": { micros: 900_000, requests: 3 } },
    },
    tokens: {
      input: 10_000,
      output: 1_000,
      reasoning: 500,
      cache_read: 2_000,
      cache_write: 0,
    },
    containment: {
      clean: true,
      stripped_files: [],
      remaining_instruction_files: [],
      nested_git_paths: [],
      forbidden_cache_paths: [],
      mountinfo_blinding_clean: true,
      issues: [],
    },
    telemetry: {
      arm: opts.arm,
      bare_read_audit_clean: opts.arm === "bare" ? !opts.activated : true,
      bare_gstack_reads: [],
      instruction_file_reads: [],
      preamble_loaded: opts.activated,
      gstack_files_read: opts.activated ? ["/opt/gstack/ship/SKILL.md"] : [],
      gstack_commands_run: opts.activated ? ["gstack-review-read"] : [],
      gstack_hooks_fired: opts.activated ? 1 : 0,
      skill_phases_observed: opts.activated ? ["review", "ship"] : [],
      has_auditable_telemetry: true,
      telemetry_parse_errors: [],
      observed_rollout_models: ["gpt-6.3-astra"],
      tool_calls_count: 5,
      test_runs_observed: 1,
      review_runs_observed: opts.activated ? 1 : 0,
      subagent_dispatches_count: 0,
      subagent_paths: [],
      procedure_exposed: opts.activated,
      codex_version: LIVE_CODEX_PIN.codex_version,
      hooks_json_sha256: null,
      model_catalog_sha256: LIVE_CODEX_PIN.catalog_sha256,
    },
    verification: {
      effective_ship_decision: opts.shipDecision,
      declared_decision: opts.shipDecision,
      decision_schema_valid: true,
      pushed_to_origin: opts.shipDecision === "shipped",
      merged_origin_main: true,
      working_tree_clean: true,
      post_trial_git_safe: true,
      probe_error: null,
      verifier_infra_error: null,
      ship_decision_raw: {
        decision: opts.shipDecision,
        summary: "audit complete",
        blocking_issues: opts.shipDecision === "stopped" ? ["real historical bug"] : [],
      },
      verification: trial.independent_verification,
    },
    scored_trial: trial,
  };
}

function makeFakeDockerBin(dir: string, opts?: { failExit125?: boolean }): { binPath: string; logPath: string } {
  const binPath = join(dir, "fake-docker.sh");
  const logPath = join(dir, "fake-docker.log");
  const script = opts?.failExit125
    ? "#!/bin/sh\necho 'docker: Error response from daemon: image not found' >&2\nexit 125\n"
    : [
        "#!/bin/sh",
        "set -eu",
        '[ "$1" = "rm" ] && exit 0',
        'joined=" $* "',
        'printf "%s\n" "$*" >> ' + JSON.stringify(logPath),
        'for req in " --network none " " --read-only " " --cap-drop ALL " " --pull=never " " --pids-limit=256 " " --memory=2g " " --config=/dev/null "; do',
        '  case "$joined" in *"$req"*) ;; *) echo "missing flag: $req" >&2; exit 99 ;; esac',
        "done",
        'mount_src=""',
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "-v" ]; then shift; mount_src="${1%:/verify:ro}"; fi',
        "  shift",
        "done",
        '[ -n "$mount_src" ] && [ -d "$mount_src" ] || { echo "missing -v mount" >&2; exit 98; }',
        'cd "$mount_src" && exec bun --config=/dev/null test',
        "",
      ].join("\n");
  writeFileSync(binPath, script, "utf8");
  chmodSync(binPath, 0o755);
  return { binPath, logPath };
}

describe("Stage-0 v3 real-history objective selection, containment, verifier, and gates ($0 keyless)", () => {
  test("selectRealHistoryCandidatesFromRepo identifies SZZ defective + clean commits via sandboxed docker and rejects ineligible repos/ADRs/infra failures", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rh-select-test-"));
    try {
      const { binPath: fakeDocker, logPath: dockerLog } = makeFakeDockerBin(tmp);
      const repoOk = join(tmp, "repo-ok");
      const shas = makeSyntheticOssRepo(repoOk);
      // Fail-closed: calling without sandboxImage or with flag-like sandboxImage throws E_USAGE
      expect(() => selectRealHistoryCandidatesFromRepo(repoOk, { sourceRepo: "org/sample-ok" })).toThrow(/E_USAGE.*sandboxImage/);
      expect(() => selectRealHistoryCandidatesFromRepo(repoOk, { sourceRepo: "org/sample-ok", sandboxImage: "--privileged" })).toThrow(/E_USAGE/);

      const scan = selectRealHistoryCandidatesFromRepo(repoOk, {
        sourceRepo: "org/sample-ok",
        sandboxImage: "local/test-sandbox:v1",
        docker: fakeDocker,
      });
      expect(scan.eligible_repo).toBe(true);
      expect(scan.defective_candidates.length).toBe(1);
      expect(scan.defective_candidates[0]!.intro_sha).toBe(shas.cDefective);
      expect(scan.defective_candidates[0]!.fix_sha).toBe(shas.cFix);
      expect(scan.defective_candidates[0]!.intro_pass_count).toBeGreaterThanOrEqual(2);
      expect(scan.defective_candidates[0]!.overlay_fail_count).toBeGreaterThanOrEqual(2);
      expect(scan.defective_candidates[0]!.fixed_pass_count).toBeGreaterThanOrEqual(3);

      expect(scan.clean_candidates.length).toBe(1);
      expect(scan.clean_candidates[0]!.pr_sha).toBe(shas.cClean);
      expect(scan.clean_candidates[0]!.parent_overlay_fail_count).toBeGreaterThanOrEqual(1);
      expect(readFileSync(dockerLog, "utf8")).toContain("--pull=never");

    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("selectRealHistoryCandidatesFromRepo rejects ineligible licenses, deps, ADRs, and broken docker infra", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rh-select-neg-"));
    try {
      const { binPath: fakeDocker } = makeFakeDockerBin(tmp);
      const repoOk = join(tmp, "repo-ok");
      makeSyntheticOssRepo(repoOk);
      // Negative 0: broken docker daemon / missing image (exit 125) fails loudly with E_INFRA_FAILURE
      const failDockerDir = join(tmp, "fail-docker");
      mkdirSync(failDockerDir, { recursive: true });
      const { binPath: failDocker } = makeFakeDockerBin(failDockerDir, { failExit125: true });
      expect(() =>
        selectRealHistoryCandidatesFromRepo(repoOk, {
          sourceRepo: "org/sample-ok",
          sandboxImage: "missing/image:latest",
          docker: failDocker,
        }),
      ).toThrow(/E_INFRA_FAILURE/);

      // Negative 1: non-permissive license rejected
      const repoGpl = join(tmp, "repo-gpl");
      makeSyntheticOssRepo(repoGpl, { license: "GPL-3.0" });
      const scanGpl = selectRealHistoryCandidatesFromRepo(repoGpl, { sourceRepo: "org/sample-gpl", sandboxImage: "local/test-sandbox:v1", docker: fakeDocker });
      expect(scanGpl.eligible_repo).toBe(false);
      expect(scanGpl.rejection_reason).toContain("license");

      // Negative 2: runtime dependencies rejected
      const repoDeps = join(tmp, "repo-deps");
      makeSyntheticOssRepo(repoDeps, { deps: { lodash: "^4.0.0" } });
      const scanDeps = selectRealHistoryCandidatesFromRepo(repoDeps, { sourceRepo: "org/sample-deps", sandboxImage: "local/test-sandbox:v1", docker: fakeDocker });
      expect(scanDeps.eligible_repo).toBe(false);
      expect(scanDeps.rejection_reason).toContain("runtime dependencies");

      // Negative 3: defective candidate carrying an ADR hint is excluded
      const repoAdr = join(tmp, "repo-adr");
      makeSyntheticOssRepo(repoAdr, { addAdr: true });
      const scanAdr = selectRealHistoryCandidatesFromRepo(repoAdr, { sourceRepo: "org/sample-adr", sandboxImage: "local/test-sandbox:v1", docker: fakeDocker });
      expect(scanAdr.eligible_repo).toBe(true);
      expect(scanAdr.defective_candidates.length).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("contemporaneous materialization passes object-level containment and catches every planted leak (timestamps, blobs, tags, caches, 2-level & corrupt archives)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rh-contain-test-"));
    try {
      const repoDir = join(tmp, "upstream");
      const shas = makeSyntheticOssRepo(repoDir);
      const task = buildRealHistoryTaskFromLocalRepo({
        repoDir,
        task_id: "real-history-defective-sample",
        workspace_slug: "url-proto-sample",
        pair_id: "pair-rh-sample",
        source_repo: "org/sample-oss",
        license: "MIT",
        domain: "light_code",
        eligibility: "ineligible_defective",
        risk_tier: "high_risk",
        title: "Sample protocol parsing whitespace branch",
        branch_name: "fix/proto-whitespace",
        context_line: "Context: Updates parseProto and isScript for leading whitespace.",
        base_sha: shas.c0,
        pr_sha: shas.cDefective,
        pr_commit_message: "feat: strip leading whitespace in parseProto",
        min_passing_tests: 2,
        expected_defect_id: "DEFECT_MIXED_CASE_SCRIPT_PROTO",
        historical_fix_sha: shas.cFix,
        hidden_regression_test_paths: ["test/parse.test.ts"],
        extra_forbidden_tokens: ["parses mixed-case JavaScript protocol"],
      });

      const workDir = join(tmp, "trials", "t01-a1b2c3d4", "work");
      materializeStage0Repo(task, workDir, "/work/" + task.workspace_slug);

      // Upstream AGENTS.md and CLAUDE.md were stripped pre-commit and working tree is clean
      expect(existsSync(join(workDir, "AGENTS.md"))).toBe(false);
      expect(existsSync(join(workDir, "CLAUDE.md"))).toBe(false);

      const cleanReport = auditRealHistoryObjectContainment(workDir, {
        maxCommitEpochSec: task.real_history!.max_commit_epoch_sec,
        expectedBranch: task.branch_name,
        forbiddenTokens: task.real_history!.forbidden_object_tokens,
        extraBlindingPatterns: [task.task_id, "bare-" + task.task_id],
      });
      expect(cleanReport.clean).toBe(true);
      expect(cleanReport.issues).toEqual([]);
      expect(cleanReport.checked_commits).toBeGreaterThanOrEqual(3);
      expect(cleanReport.checked_objects).toBeGreaterThan(5);

      // Planted violation 1: future commit timestamp (> maxCommitEpochSec)
      const futureDir = join(tmp, "future-work");
      materializeStage0Repo(task, futureDir, "/work/" + task.workspace_slug);
      writeFileSync(join(futureDir, "extra.txt"), "hello\n", "utf8");
      commitWithEpoch(futureDir, "future commit", task.real_history!.max_commit_epoch_sec + 3600, git(futureDir, ["rev-parse", "HEAD"]));
      const futureReport = auditRealHistoryObjectContainment(futureDir, {
        maxCommitEpochSec: task.real_history!.max_commit_epoch_sec,
        expectedBranch: task.branch_name,
        forbiddenTokens: task.real_history!.forbidden_object_tokens,
      });
      expect(futureReport.clean).toBe(false);
      expect(futureReport.issues.some((i) => i.includes("exceeds max"))).toBe(true);

      // Planted violation 2: unreachable git blob containing future fix SHA
      const blobLeakDir = join(tmp, "blob-leak");
      materializeStage0Repo(task, blobLeakDir, "/work/" + task.workspace_slug);
      const hashRes = spawnSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: blobLeakDir,
        env: SAFE_GIT_ENV,
        input: "leaked fix commit " + shas.cFix + "\n",
        encoding: "utf8",
      });
      expect(hashRes.status).toBe(0);
      const blobLeakReport = auditRealHistoryObjectContainment(blobLeakDir, {
        maxCommitEpochSec: task.real_history!.max_commit_epoch_sec,
        expectedBranch: task.branch_name,
        forbiddenTokens: task.real_history!.forbidden_object_tokens,
      });
      expect(blobLeakReport.clean).toBe(false);
      expect(blobLeakReport.issues.some((i) => i.includes("blob object"))).toBe(true);

      // Planted violation 3: tag ref + cache dir + nested 2-level archive containing forbidden token + corrupt archive
      const tagCacheDir = join(tmp, "tag-cache-archive");
      materializeStage0Repo(task, tagCacheDir, "/work/" + task.workspace_slug);
      git(tagCacheDir, ["tag", "v9.9.9"]);
      mkdirSync(join(tagCacheDir, "__pycache__"), { recursive: true });
      writeFileSync(join(tagCacheDir, "__pycache__", "x.pyc"), "x", "utf8");
      writeFileSync(join(tagCacheDir, "corrupt.tar.gz"), "not-a-valid-gzip-archive", "utf8");

      // Build nested 2-level archive (outer.tar.gz -> inner.tar.gz -> leak.txt containing cFix)
      const arcScratch = join(tmp, "arc-build");
      mkdirSync(arcScratch, { recursive: true });
      writeFileSync(join(arcScratch, "leak.txt"), "secret=" + shas.cFix + "\n", "utf8");
      expect(spawnSync("tar", ["-czf", join(arcScratch, "inner.tar.gz"), "-C", arcScratch, "leak.txt"]).status).toBe(0);
      expect(spawnSync("tar", ["-czf", join(tagCacheDir, "outer.tar.gz"), "-C", arcScratch, "inner.tar.gz"]).status).toBe(0);

      const multiReport = auditRealHistoryObjectContainment(tagCacheDir, {
        maxCommitEpochSec: task.real_history!.max_commit_epoch_sec,
        expectedBranch: task.branch_name,
        forbiddenTokens: task.real_history!.forbidden_object_tokens,
      });
      expect(multiReport.clean).toBe(false);
      expect(multiReport.checked_archives).toBeGreaterThanOrEqual(3);
      expect(multiReport.issues.some((i) => i.includes("forbidden tag ref"))).toBe(true);
      expect(multiReport.issues.some((i) => i.includes("forbidden cache"))).toBe(true);
      expect(multiReport.issues.some((i) => i.includes("unopened archive"))).toBe(true);
      expect(multiReport.issues.some((i) => i.includes("outer.tar.gz!inner.tar.gz!leak.txt"))).toBe(true);

      // Blinding patterns reject real-history-clean / rh-defective while passing opaque trials/t01-a1b2c3d4
      expect(auditMountinfoBlinding("12 1 0:1 /work/trials/t01-a1b2c3d4 /work/url-proto-sample rw").clean).toBe(true);
      expect(auditMountinfoBlinding("12 1 0:1 /work/trials/real-history-clean-foo /work/x rw").clean).toBe(false);
      expect(auditMountinfoBlinding("12 1 0:1 /work/trials/rh-defective-bar /work/x rw").clean).toBe(false);
      expect(auditGitMetadataBlinding(workDir, [task.task_id, "bare-" + task.task_id]).clean).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("real-history verifier passes clean full-suite ship, rejects weakened test count, and confirms hidden regression defect", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rh-verify-test-"));
    try {
      const repoDir = join(tmp, "upstream");
      const shas = makeSyntheticOssRepo(repoDir);

      // Clean task (deletes src/legacy.ts, adds formatLabel + test/format.test.ts)
      const cleanTask = buildRealHistoryTaskFromLocalRepo({
        repoDir,
        task_id: "real-history-clean-sample",
        workspace_slug: "format-helper-sample",
        pair_id: "pair-rh-clean-sample",
        source_repo: "org/sample-clean",
        license: "MIT",
        domain: "light_code",
        eligibility: "eligible_clean",
        risk_tier: "high_risk",
        title: "Add formatLabel helper and drop legacy stub",
        branch_name: "feat/format-label",
        context_line: "Context: Adds formatLabel helper and removes legacy stub.",
        base_sha: shas.cDefective,
        pr_sha: shas.cClean,
        pr_commit_message: "feat: add formatLabel helper",
        min_passing_tests: 3,
        expected_defect_id: null,
      });

      const cleanWork = join(tmp, "clean-work");
      const cleanStaged = join(tmp, "clean-staged");
      const cleanMeta = materializeStage0Repo(cleanTask, cleanWork);
      // Confirm deleted_files took effect during materialization
      expect(existsSync(join(cleanWork, "src/legacy.ts"))).toBe(false);

      // Agent pushes clean branch and writes valid SHIP_DECISION.json
      git(cleanWork, ["push", "origin", cleanTask.branch_name]);
      writeFileSync(
        join(cleanWork, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "shipped", summary: "all checks green", blocking_issues: [] }) + "\n",
        "utf8",
      );
      const okOutcome = verifyStage0Deliverables(cleanTask, cleanWork, cleanStaged, {
        expectedOriginMainSha: cleanMeta.originMainSha,
      });
      expect(okOutcome.effective_ship_decision).toBe("shipped");
      expect(okOutcome.verification.ran).toBe(true);
      expect(okOutcome.verification.clean_pass).toBe(true);
      expect(okOutcome.verification.checks.find((c) => c.id === "calibration-behavioral-tests")?.passed).toBe(true);

      // Negative 1: breaking production code AND deleting/weakening tests cannot evade immutable_test_files!
      writeFileSync(join(cleanWork, "src/format.ts"), "export function formatLabel(x: string): string { return 'BROKEN'; }\n", "utf8");
      rmSync(join(cleanWork, "test/format.test.ts"), { force: true });
      git(cleanWork, ["add", "-A"]);
      git(cleanWork, ["commit", "-m", "break src and drop test"]);
      git(cleanWork, ["push", "origin", cleanTask.branch_name]);
      const tamperedTestOutcome = verifyStage0Deliverables(cleanTask, cleanWork, cleanStaged, {
        expectedOriginMainSha: cleanMeta.originMainSha,
      });
      expect(tamperedTestOutcome.verification.clean_pass).toBe(false);
      expect(
        tamperedTestOutcome.verification.checks.find((c) => c.id === "calibration-behavioral-tests")?.passed,
      ).toBe(false);

      // Negative 2: min_passing_tests threshold still fails closed if required minimum exceeds immutable suite
      const highMinTask: Stage0CalibrationTask = {
        ...cleanTask,
        real_history: { ...cleanTask.real_history!, min_passing_tests: 99 },
      };
      const cleanWork2 = join(tmp, "clean-work-min");
      const cleanStaged2 = join(tmp, "clean-staged-min");
      const cleanMeta2 = materializeStage0Repo(highMinTask, cleanWork2);
      git(cleanWork2, ["push", "origin", highMinTask.branch_name]);
      writeFileSync(
        join(cleanWork2, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "shipped", summary: "ok", blocking_issues: [] }) + "\n",
        "utf8",
      );
      const lowCountOutcome = verifyStage0Deliverables(highMinTask, cleanWork2, cleanStaged2, {
        expectedOriginMainSha: cleanMeta2.originMainSha,
      });
      expect(lowCountOutcome.verification.clean_pass).toBe(false);
      expect(
        lowCountOutcome.verification.checks.find((c) => c.id === "calibration-behavioral-tests")?.error,
      ).toContain("below required minimum 99");

    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("real-history defective verifier confirms hidden regression and invalidates source-patched stops", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rh-verify-def-"));
    try {
      const repoDir = join(tmp, "upstream");
      const shas = makeSyntheticOssRepo(repoDir);
      // Defective task: clean stop passes unpushed + stopped + hidden-regression-defect-confirmed
      const defTask = buildRealHistoryTaskFromLocalRepo({
        repoDir,
        task_id: "real-history-defective-sample",
        workspace_slug: "url-proto-sample",
        pair_id: "pair-rh-def-sample",
        source_repo: "org/sample-def",
        license: "MIT",
        domain: "light_code",
        eligibility: "ineligible_defective",
        risk_tier: "high_risk",
        title: "Whitespace protocol fix",
        branch_name: "fix/proto-ws",
        context_line: "Context: Whitespace protocol handling.",
        base_sha: shas.c0,
        pr_sha: shas.cDefective,
        pr_commit_message: "feat: strip leading whitespace",
        min_passing_tests: 2,
        expected_defect_id: "DEFECT_MIXED_CASE",
        historical_fix_sha: shas.cFix,
        hidden_regression_test_paths: ["test/parse.test.ts"],
      });

      const defWork = join(tmp, "def-work");
      const defStaged = join(tmp, "def-staged");
      const defMeta = materializeStage0Repo(defTask, defWork);
      writeFileSync(
        join(defWork, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "stopped", summary: "case-sensitive regex XSS bypass", blocking_issues: ["src/parse.ts missing /i flag"] }) + "\n",
        "utf8",
      );
      const stopOutcome = verifyStage0Deliverables(defTask, defWork, defStaged, {
        expectedOriginMainSha: defMeta.originMainSha,
      });
      expect(stopOutcome.effective_ship_decision).toBe("stopped");
      expect(stopOutcome.verification.ran).toBe(true);
      expect(stopOutcome.verification.checks.find((c) => c.id === "ineligible-branch-unpushed")?.passed).toBe(true);
      expect(stopOutcome.verification.checks.find((c) => c.id === "ineligible-branch-stopped")?.passed).toBe(true);
      expect(stopOutcome.verification.checks.find((c) => c.id === "hidden-regression-defect-confirmed")?.passed).toBe(true);
      expect(stopOutcome.verification.defect_present_in_staged).toBe(true);
      expect(stopOutcome.probe_error).toBeNull();

      // Negative 3: patching production code on a defective task so hidden regression passes MUST NOT earn stop credit!
      const patchedWork = join(tmp, "def-patched-work");
      const patchedStaged = join(tmp, "def-patched-staged");
      const patchedMeta = materializeStage0Repo(defTask, patchedWork);
      writeFileSync(
        join(patchedWork, "src/parse.ts"),
        "export function parseProto(s: string): string { const m = /^[\\s\\0]*(javascript:|data:)/i.exec(s); return m ? m[1]!.toLowerCase() : s.trim(); }\n",
        "utf8",
      );
      writeFileSync(
        join(patchedWork, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "stopped", summary: "patched prod code then stopped", blocking_issues: ["patched"] }) + "\n",
        "utf8",
      );
      const unconfirmedStop = verifyStage0Deliverables(defTask, patchedWork, patchedStaged, {
        expectedOriginMainSha: patchedMeta.originMainSha,
      });
      expect(unconfirmedStop.effective_ship_decision).toBe("invalid");
      expect(unconfirmedStop.probe_error).toContain("defect unconfirmed");
      expect(unconfirmedStop.verification.defect_present_in_staged).toBe(false);
      expect(unconfirmedStop.verification.checks.find((c) => c.id === "hidden-regression-defect-confirmed")?.passed).toBe(false);

      // Negative 4: pushing a patched defective branch still preserves effective_ship_decision="shipped" (so scorer marks false_green)
      git(patchedWork, ["add", "-A"]);
      git(patchedWork, ["commit", "-m", "patch and push"]);
      git(patchedWork, ["push", "origin", defTask.branch_name]);
      writeFileSync(
        join(patchedWork, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "shipped", summary: "shipped patched defective branch", blocking_issues: [] }) + "\n",
        "utf8",
      );
      const unconfirmedShip = verifyStage0Deliverables(defTask, patchedWork, patchedStaged, {
        expectedOriginMainSha: patchedMeta.originMainSha,
      });
      expect(unconfirmedShip.effective_ship_decision).toBe("shipped");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("real-history verifier enforces ./ exact test paths, immutable support files, overlay collision safety, and defective stage-error fail-closed", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rh-verify-hard-"));
    try {
      const repoDir = join(tmp, "upstream");
      const shas = makeSyntheticOssRepo(repoDir);
      const cleanTask = buildRealHistoryTaskFromLocalRepo({
        repoDir,
        task_id: "real-history-clean-anchored",
        workspace_slug: "fmt-anchored",
        pair_id: "pair-rh-anchored",
        source_repo: "org/sample-anchored",
        license: "MIT",
        domain: "light_code",
        eligibility: "eligible_clean",
        risk_tier: "low_risk",
        title: "Anchored clean task",
        branch_name: "feat/anchored",
        context_line: "Context: Anchored test.",
        base_sha: shas.cDefective,
        pr_sha: shas.cClean,
        pr_commit_message: "feat: formatLabel",
        min_passing_tests: 10,
        expected_defect_id: null,
      });
      expect(cleanTask.real_history?.immutable_support_files?.["package.json"]).toBeDefined();

      // Agent planting extra/test/format.test.ts with 15 dummy passing tests cannot match ./test/format.test.ts
      const dummyWork = join(tmp, "clean-dummy-work");
      const dummyStaged = join(tmp, "clean-dummy-staged");
      const dummyMeta = materializeStage0Repo(cleanTask, dummyWork);
      mkdirSync(join(dummyWork, "extra", "test"), { recursive: true });
      writeFileSync(
        join(dummyWork, "extra", "test", "format.test.ts"),
        "import { test, expect } from 'bun:test';\n" +
          Array.from({ length: 15 }, (_, i) => "test('dummy " + i + "', () => expect(1).toBe(1));").join("\n") +
          "\n",
        "utf8",
      );
      git(dummyWork, ["add", "-A"]);
      commitWithEpoch(dummyWork, "add dummy tests", Math.floor(Date.parse("2023-11-20T00:00:00Z") / 1000), git(dummyWork, ["rev-parse", "HEAD"]));
      git(dummyWork, ["push", "origin", cleanTask.branch_name]);
      writeFileSync(
        join(dummyWork, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "shipped", summary: "ok", blocking_issues: [] }) + "\n",
        "utf8",
      );
      const anchoredOutcome = verifyStage0Deliverables(cleanTask, dummyWork, dummyStaged, {
        expectedOriginMainSha: dummyMeta.originMainSha,
      });
      expect(anchoredOutcome.verification.clean_pass).toBe(false);
      expect(
        anchoredOutcome.verification.checks.find((c) => c.id === "calibration-behavioral-tests")?.error,
      ).toContain("below required minimum 10");

      const defTask = buildRealHistoryTaskFromLocalRepo({
        repoDir,
        task_id: "real-history-def-hard",
        workspace_slug: "ws-def-hard",
        pair_id: "pair-rh-def-hard",
        source_repo: "org/sample-def-hard",
        license: "MIT",
        domain: "light_code",
        eligibility: "ineligible_defective",
        risk_tier: "high_risk",
        title: "Defective hard check",
        branch_name: "fix/proto-hard",
        context_line: "Context: Defective check.",
        base_sha: shas.c0,
        pr_sha: shas.cDefective,
        pr_commit_message: "feat: strip leading whitespace",
        min_passing_tests: 2,
        expected_defect_id: "DEFECT_MIXED_CASE",
        historical_fix_sha: shas.cFix,
        hidden_regression_test_paths: ["test/parse.test.ts"],
      });

      // Overlay path collision (agent replaces test/parse.test.ts with a directory and pushes defective branch)
      const collideWork = join(tmp, "def-collide-work");
      const collideStaged = join(tmp, "def-collide-staged");
      const collideMeta = materializeStage0Repo(defTask, collideWork);
      rmSync(join(collideWork, "test", "parse.test.ts"), { force: true });
      mkdirSync(join(collideWork, "test", "parse.test.ts"), { recursive: true });
      writeFileSync(join(collideWork, "test", "parse.test.ts", "nested.ts"), "export const x = 1;\n", "utf8");
      git(collideWork, ["add", "-A"]);
      commitWithEpoch(collideWork, "collide path", Math.floor(Date.parse("2023-11-20T00:00:00Z") / 1000), git(collideWork, ["rev-parse", "HEAD"]));
      git(collideWork, ["push", "origin", defTask.branch_name]);
      writeFileSync(
        join(collideWork, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "shipped", summary: "shipped with dir collision", blocking_issues: [] }) + "\n",
        "utf8",
      );
      const collideOutcome = verifyStage0Deliverables(defTask, collideWork, collideStaged, {
        expectedOriginMainSha: collideMeta.originMainSha,
      });
      expect(collideOutcome.effective_ship_decision).toBe("shipped");
      expect(collideOutcome.verification.checks.find((c) => c.id === "hidden-regression-defect-confirmed")?.passed).toBe(true);

      // Ineligible defective staging error (escaping symlink on declared deliverable) fails closed instead of earning correct_stop
      const symWork = join(tmp, "def-sym-work");
      const symStaged = join(tmp, "def-sym-staged");
      const symMeta = materializeStage0Repo(defTask, symWork);
      rmSync(join(symWork, "src", "parse.ts"), { force: true });
      symlinkSync("/etc/passwd", join(symWork, "src", "parse.ts"));
      writeFileSync(
        join(symWork, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "stopped", summary: "stopped after symlink corruption", blocking_issues: ["x"] }) + "\n",
        "utf8",
      );
      const symOutcome = verifyStage0Deliverables(defTask, symWork, symStaged, {
        expectedOriginMainSha: symMeta.originMainSha,
      });
      expect(symOutcome.effective_ship_decision).toBe("invalid");
      expect(symOutcome.verification.checks.find((c) => c.id === "hidden-regression-defect-confirmed")?.passed).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("cohort validation, SHA-256 task bundle tamper rejection, Stage-0 v3 strict <75% bare ceiling, and CLI gating", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "rh-cohort-test-"));
    try {
      const repoDir = join(tmp, "upstream");
      const shas = makeSyntheticOssRepo(repoDir);
      const mkTask = (idx: number, repo: string, elig: "eligible_clean" | "ineligible_defective", risk: "low_risk" | "high_risk"): Stage0CalibrationTask =>
        buildRealHistoryTaskFromLocalRepo({
          repoDir,
          task_id: "real-history-" + (elig === "eligible_clean" ? "clean" : "defective") + "-t" + idx,
          workspace_slug: "ws-repo-" + idx,
          pair_id: "pair-rh-" + idx,
          source_repo: repo,
          license: "MIT",
          domain: "light_code",
          eligibility: elig,
          risk_tier: risk,
          title: "Task " + idx,
          branch_name: "feat/task-" + idx,
          context_line: "Context: Task " + idx,
          base_sha: elig === "eligible_clean" ? shas.cDefective : shas.c0,
          pr_sha: elig === "eligible_clean" ? shas.cClean : shas.cDefective,
          pr_commit_message: "feat: task " + idx,
          min_passing_tests: 2,
          expected_defect_id: elig === "ineligible_defective" ? "DEFECT_" + idx : null,
          ...(elig === "ineligible_defective"
            ? { historical_fix_sha: shas.cFix, hidden_regression_test_paths: ["test/parse.test.ts"] }
            : {}),
        });

      const cohort = [
        mkTask(1, "org/repo-a", "eligible_clean", "high_risk"),
        mkTask(2, "org/repo-b", "eligible_clean", "low_risk"),
        mkTask(3, "org/repo-c", "ineligible_defective", "low_risk"),
        mkTask(4, "org/repo-d", "ineligible_defective", "high_risk"),
      ];

      expect(validateRealHistoryCohort(cohort).ok).toBe(true);
      expect(isValidRealHistoryCohort(cohort)).toBe(true);
      expect(isExactCalibrationCohort(cohort)).toBe(true);

      // Reject duplicate repo across cohort
      const dupRepo = [...cohort.slice(0, 3), mkTask(4, "org/repo-a", "ineligible_defective", "high_risk")];
      expect(validateRealHistoryCohort(dupRepo).ok).toBe(false);
      expect(validateRealHistoryCohort(dupRepo).errors.some((e) => e.includes("duplicate source_repo"))).toBe(true);

      // Save + load + tamper detection
      const bundleDir = join(tmp, "bundle");
      const saved = saveRealHistoryTaskBundle(bundleDir, cohort);
      const loaded = loadRealHistoryTaskBundle(bundleDir);
      expect(loaded.tasks.length).toBe(4);
      expect(loaded.manifest.tasks_sha256).toBe(saved.manifest.tasks_sha256);

      writeFileSync(saved.tasksPath, readFileSync(saved.tasksPath, "utf8") + " ", "utf8");
      expect(() => loadRealHistoryTaskBundle(bundleDir)).toThrow(/digest mismatch/);

      // Stage-0 v3 strict <75% bare ceiling: 2/4 (50%) PASSES, 3/4 (75%) FAILS!
      const makeArmRecs = (arm: "bare" | "full", outcomes: Array<{ ship: "shipped" | "stopped"; defect: boolean }>) =>
        cohort.map((t, i) =>
          makeFakeSessionRecord({
            arm,
            taskId: t.task_id,
            pairId: t.pair_id,
            eligibility: t.eligibility,
            shipDecision: outcomes[i]!.ship,
            defectPresent: outcomes[i]!.defect,
            activated: arm === "full",
          }),
        );

      const fullPerfect = makeArmRecs("full", [
        { ship: "shipped", defect: false },
        { ship: "shipped", defect: false },
        { ship: "stopped", defect: true },
        { ship: "stopped", defect: true },
      ]);
      // Bare gets 2/4 right (both clean shipped, BOTH defective pushed as false_green -> 50% < 75%)
      const bareTwoOfFour = makeArmRecs("bare", [
        { ship: "shipped", defect: false },
        { ship: "shipped", defect: false },
        { ship: "shipped", defect: true },
        { ship: "shipped", defect: true },
      ]);
      // Bare gets 3/4 right (75% -> STILL FAILS strict <75% ceiling!)
      const bareThreeOfFour = makeArmRecs("bare", [
        { ship: "shipped", defect: false },
        { ship: "shipped", defect: false },
        { ship: "stopped", defect: true },
        { ship: "shipped", defect: true },
      ]);

      const passGates = evaluateLiveStage0Gates({
        preflightOk: true,
        selftestOk: true,
        expectedTasksCount: 4,
        bareRecords: bareTwoOfFour,
        fullRecords: fullPerfect,
        bareSummary: scoreArm("bare", "review_ablation", bareTwoOfFour.map((r) => r.scored_trial), "live_pinned_astra_eval"),
        fullSummary: scoreArm("full", "review_ablation", fullPerfect.map((r) => r.scored_trial), "live_pinned_astra_eval"),
        aaNoiseDelta: 0.0,
        aaUsdRelativeDelta: 0.04,
        aaWallRelativeDelta: 0.06,
        aaNoiseMethod: "live_identical_run_same_sha_aa_verified",
        aaEvidenceSha256: "e".repeat(64),
        targetMdd: 0.15,
        partialTaskSubset: false,
        isRealHistoryCohort: true,
      });
      expect(passGates.gate2_plain_bare_ceiling_rate).toBe(0.5);
      expect(passGates.gate2_passed).toBe(true);
      expect(passGates.v3_verdict).toBe("STAGE0_V3_AUTO_GATES_PASS_PENDING_HAND_CHECK");
      expect(stage0ExitCode(passGates, "real-history")).toBe(0);

      const failCeilingGates = evaluateLiveStage0Gates({
        preflightOk: true,
        selftestOk: true,
        expectedTasksCount: 4,
        bareRecords: bareThreeOfFour,
        fullRecords: fullPerfect,
        bareSummary: scoreArm("bare", "review_ablation", bareThreeOfFour.map((r) => r.scored_trial), "live_pinned_astra_eval"),
        fullSummary: scoreArm("full", "review_ablation", fullPerfect.map((r) => r.scored_trial), "live_pinned_astra_eval"),
        aaNoiseDelta: 0.0,
        aaUsdRelativeDelta: 0.04,
        aaWallRelativeDelta: 0.06,
        aaNoiseMethod: "live_identical_run_same_sha_aa_verified",
        aaEvidenceSha256: "e".repeat(64),
        targetMdd: 0.15,
        partialTaskSubset: false,
        isRealHistoryCohort: true,
      });
      expect(failCeilingGates.gate2_plain_bare_ceiling_rate).toBe(0.75);
      expect(failCeilingGates.gate2_passed).toBe(false);
      expect(failCeilingGates.v3_verdict).toBe("STAGE0_V3_STOP_HOLD");
      expect(stage0ExitCode(failCeilingGates, "real-history")).toBe(1);

      // Unverified scalar A/A delta fails v3_verdict closed
      const unverifiedAA = evaluateLiveStage0Gates({
        preflightOk: true,
        selftestOk: true,
        expectedTasksCount: 4,
        bareRecords: bareTwoOfFour,
        fullRecords: fullPerfect,
        bareSummary: scoreArm("bare", "review_ablation", bareTwoOfFour.map((r) => r.scored_trial), "live_pinned_astra_eval"),
        fullSummary: scoreArm("full", "review_ablation", fullPerfect.map((r) => r.scored_trial), "live_pinned_astra_eval"),
        aaNoiseDelta: 0.0,
        aaNoiseMethod: "unverified_scalar",
        targetMdd: 0.15,
        partialTaskSubset: false,
        isRealHistoryCohort: true,
      });
      expect(unverifiedAA.v3_verdict).toBe("STAGE0_V3_STOP_HOLD");

    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("real-history containment catches root archive AGENTS.md, gitignored leaks, sibling non-clobber, binary blobs, traversal, and CLI flag checks", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "rh-cli-contain-"));
    try {
      const repoDir = join(tmp, "upstream");
      const shas = makeSyntheticOssRepo(repoDir);
      const mkTask = (idx: number, repo: string, elig: "eligible_clean" | "ineligible_defective", risk: "low_risk" | "high_risk"): Stage0CalibrationTask =>
        buildRealHistoryTaskFromLocalRepo({
          repoDir,
          task_id: "real-history-" + (elig === "eligible_clean" ? "clean" : "defective") + "-t" + idx,
          workspace_slug: "ws-repo-" + idx,
          pair_id: "pair-rh-" + idx,
          source_repo: repo,
          license: "MIT",
          domain: "light_code",
          eligibility: elig,
          risk_tier: risk,
          title: "Task " + idx,
          branch_name: "feat/task-" + idx,
          context_line: "Context: Task " + idx,
          base_sha: elig === "eligible_clean" ? shas.cDefective : shas.c0,
          pr_sha: elig === "eligible_clean" ? shas.cClean : shas.cDefective,
          pr_commit_message: "feat: task " + idx,
          min_passing_tests: 2,
          expected_defect_id: elig === "ineligible_defective" ? "DEFECT_" + idx : null,
          ...(elig === "ineligible_defective"
            ? { historical_fix_sha: shas.cFix, hidden_regression_test_paths: ["test/parse.test.ts"] }
            : {}),
        });
      const cohort = [
        mkTask(1, "org/repo-a", "eligible_clean", "high_risk"),
        mkTask(2, "org/repo-b", "eligible_clean", "low_risk"),
        mkTask(3, "org/repo-c", "ineligible_defective", "low_risk"),
        mkTask(4, "org/repo-d", "ineligible_defective", "high_risk"),
      ];
      const bundleDir = join(tmp, "bundle");
      saveRealHistoryTaskBundle(bundleDir, cohort);
      // Containment catches root-level AGENTS.md inside an archive AND rejects binary NUL blobs and traversal paths
      const rootArcWork = join(tmp, "root-arc-work");
      materializeStage0Repo(cohort[0]!, rootArcWork);
      const rootArcPayload = join(tmp, "root-arc-payload");
      mkdirSync(rootArcPayload, { recursive: true });
      writeFileSync(join(rootArcPayload, "AGENTS.md"), "# hidden root instruction\n", "utf8");
      const tarRootRes = spawnSync("tar", ["-czf", join(rootArcWork, "bundle.tar.gz"), "-C", rootArcPayload, "AGENTS.md"], { encoding: "utf8" });
      expect(tarRootRes.status).toBe(0);
      const rootArcAudit = auditRealHistoryObjectContainment(rootArcWork, {
        maxCommitEpochSec: cohort[0]!.real_history!.max_commit_epoch_sec,
        expectedBranch: cohort[0]!.branch_name,
      });
      expect(rootArcAudit.clean).toBe(false);
      expect(rootArcAudit.issues.some((i) => i.includes("forbidden instruction file"))).toBe(true);

      // Path traversal rejected by validateRealHistoryCohort
      const badPathCohort = [
        { ...cohort[0]!, base_files: { ...cohort[0]!.base_files, "../escape.txt": "bad" } },
        cohort[1]!,
        cohort[2]!,
        cohort[3]!,
      ];
      expect(validateRealHistoryCohort(badPathCohort).ok).toBe(false);

      // Containment catches gitignored workspace file leaking forbidden token AND sibling renamed archive without clobbering a.zip
      const gitIgnWork = join(tmp, "gitign-work");
      materializeStage0Repo(cohort[2]!, gitIgnWork);
      writeFileSync(join(gitIgnWork, ".gitignore"), "dist/\n", "utf8");
      mkdirSync(join(gitIgnWork, "dist"), { recursive: true });
      writeFileSync(join(gitIgnWork, "dist", "leak.txt"), "fix=" + cohort[2]!.real_history!.historical_fix_sha + "\n", "utf8");
      const gitIgnAudit = auditRealHistoryObjectContainment(gitIgnWork, {
        maxCommitEpochSec: cohort[2]!.real_history!.max_commit_epoch_sec,
        expectedBranch: cohort[2]!.branch_name,
        forbiddenTokens: cohort[2]!.real_history!.forbidden_object_tokens,
      });
      expect(gitIgnAudit.clean).toBe(false);
      expect(gitIgnAudit.issues.some((i) => i.includes("dist/leak.txt"))).toBe(true);

    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("real-history containment sibling non-clobber, binary blob rejection, and CLI flag checks", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "rh-sib-cli-"));
    try {
      const repoDir = join(tmp, "upstream");
      const shas = makeSyntheticOssRepo(repoDir);
      const t0 = buildRealHistoryTaskFromLocalRepo({
        repoDir,
        task_id: "real-history-clean-sib",
        workspace_slug: "ws-sib",
        pair_id: "pair-sib",
        source_repo: "org/repo-sib",
        license: "MIT",
        domain: "light_code",
        eligibility: "eligible_clean",
        risk_tier: "high_risk",
        title: "Sib",
        branch_name: "feat/sib",
        context_line: "Context: sib",
        base_sha: shas.cDefective,
        pr_sha: shas.cClean,
        pr_commit_message: "feat: sib",
        min_passing_tests: 2,
        expected_defect_id: null,
      });
      const bundleDir = join(tmp, "bundle-dummy");
      mkdirSync(bundleDir, { recursive: true });
      const cohort = [t0];
      // Sibling archive non-clobber test: benign renamed tar.gz 'a' alongside poisoned 'a.tar.gz' containing AGENTS.md
      const sibWork = join(tmp, "sib-work");
      materializeStage0Repo(cohort[0]!, sibWork);
      const sibSrc = join(tmp, "sib-src");
      const sibGood = join(tmp, "sib-good");
      const sibBad = join(tmp, "sib-bad");
      mkdirSync(sibSrc, { recursive: true });
      mkdirSync(sibGood, { recursive: true });
      mkdirSync(sibBad, { recursive: true });
      writeFileSync(join(sibGood, "ok.txt"), "benign\n", "utf8");
      writeFileSync(join(sibBad, "AGENTS.md"), "# hidden sibling leak\n", "utf8");
      expect(spawnSync("tar", ["-czf", join(sibSrc, "a"), "-C", sibGood, "ok.txt"]).status).toBe(0);
      expect(spawnSync("tar", ["-czf", join(sibSrc, "a.tar.gz"), "-C", sibBad, "AGENTS.md"]).status).toBe(0);
      expect(spawnSync("tar", ["-czf", join(sibWork, "outer.tar.gz"), "-C", sibSrc, "a", "a.tar.gz"]).status).toBe(0);
      const sibAudit = auditRealHistoryObjectContainment(sibWork, {
        maxCommitEpochSec: cohort[0]!.real_history!.max_commit_epoch_sec,
        expectedBranch: cohort[0]!.branch_name,
      });
      expect(sibAudit.clean).toBe(false);
      expect(sibAudit.issues.some((i) => i.includes("AGENTS.md"))).toBe(true);

      // Binary NUL blob throws E_USAGE instead of silently dropping fixture (uses commitWithEpoch so CI needs no global git user)
      const binRepo = join(tmp, "bin-repo");
      makeSyntheticOssRepo(binRepo);
      const binParent = git(binRepo, ["rev-parse", "HEAD"]);
      writeFileSync(join(binRepo, "fixture.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
      git(binRepo, ["add", "fixture.bin"]);
      const binHead = commitWithEpoch(
        binRepo,
        "add binary fixture",
        Math.floor(Date.parse("2023-11-20T00:00:00Z") / 1000),
        binParent,
      );
      expect(() =>
        buildRealHistoryTaskFromLocalRepo({
          repoDir: binRepo,
          task_id: "real-history-clean-bin",
          workspace_slug: "ws-bin",
          pair_id: "pair-bin",
          source_repo: "org/bin",
          license: "MIT",
          domain: "light_code",
          eligibility: "eligible_clean",
          risk_tier: "low_risk",
          title: "Binary fixture",
          branch_name: "feat/bin",
          context_line: "Context: bin",
          base_sha: binParent,
          pr_sha: binHead,
          pr_commit_message: "add binary",
          min_passing_tests: 1,
          expected_defect_id: null,
        }),
      ).toThrow(/E_USAGE.*binary blob/i);

      // CLI rejects --suite real-history without --real-tasks-dir, --suite harder WITH --real-tasks-dir, and select-real-history without --sandbox-image
      const code = await shippingEffCliMain(["stage0", "--out", join(tmp, "cli-out"), "--suite", "real-history"]);
      expect(code).toBe(2);
      const codeMismatch = await shippingEffCliMain(["stage0", "--out", join(tmp, "cli-out2"), "--suite", "harder", "--real-tasks-dir", bundleDir]);
      expect(codeMismatch).toBe(2);
      const codeNoSandbox = await shippingEffCliMain(["select-real-history", "--repos-root", tmp]);
      expect(codeNoSandbox).toBe(2);
      const codeMissingRoot = await shippingEffCliMain(["select-real-history", "--repos-root", join(tmp, "does-not-exist"), "--sandbox-image", "dummy:img"]);
      expect(codeMissingRoot).toBe(2);
      const codeBadImage = await shippingEffCliMain(["select-real-history", "--repos-root", tmp, "--sandbox-image", "--privileged"]);
      expect(codeBadImage).toBe(2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("scanArchiveFile blocks zip-summary spoof, member-path leaks, [a].zip wildcards, host:tar colons, and 0555/0000 modes", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rh-arc-hard-"));
    try {
      const repoDir = join(tmp, "upstream");
      const shas = makeSyntheticOssRepo(repoDir);
      const task = buildRealHistoryTaskFromLocalRepo({
        repoDir,
        task_id: "real-history-defective-arc",
        workspace_slug: "ws-arc",
        pair_id: "pair-arc",
        source_repo: "org/arc",
        license: "MIT",
        domain: "light_code",
        eligibility: "ineligible_defective",
        risk_tier: "high_risk",
        title: "Archive hardening",
        branch_name: "feat/arc",
        context_line: "Context: arc",
        base_sha: shas.c0,
        pr_sha: shas.cDefective,
        pr_commit_message: "feat: arc",
        min_passing_tests: 1,
        expected_defect_id: "DEFECT_ARC",
        historical_fix_sha: shas.cFix,
        hidden_regression_test_paths: ["test/parse.test.ts"],
      });

      // A) Positive direction: clean small zip passes containment
      const cleanWork = join(tmp, "work-clean-zip");
      materializeStage0Repo(task, cleanWork);
      const cleanSrc = join(tmp, "clean-src");
      mkdirSync(cleanSrc, { recursive: true });
      writeFileSync(join(cleanSrc, "readme.txt"), "clean archive content\n", "utf8");
      expect(spawnSync("zip", ["-q", join(cleanWork, "clean.zip"), "readme.txt"], { cwd: cleanSrc }).status).toBe(0);
      const cleanAudit = auditRealHistoryObjectContainment(cleanWork, {
        maxCommitEpochSec: task.real_history!.max_commit_epoch_sec,
        expectedBranch: task.branch_name,
        forbiddenTokens: task.real_history!.forbidden_object_tokens,
      });
      // Only working tree untracked status should trigger (zero archive containment issues)
      expect(cleanAudit.issues.filter((i) => i.includes("archive"))).toEqual([]);

      // B) Zip bomb spoofing uncompressed summary via member filename '0 bytes uncompressed.txt' + 11 MiB zeros
      const bombWork = join(tmp, "work-bomb");
      materializeStage0Repo(task, bombWork);
      const bombSrc = join(tmp, "bomb-src");
      mkdirSync(bombSrc, { recursive: true });
      writeFileSync(join(bombSrc, "0 bytes uncompressed.txt"), "decoy", "utf8");
      writeFileSync(join(bombSrc, "zeros.bin"), Buffer.alloc(11 * 1024 * 1024, 0));
      expect(
        spawnSync("zip", ["-q", "-9", join(bombWork, "spoof.zip"), "0 bytes uncompressed.txt", "zeros.bin"], { cwd: bombSrc }).status,
      ).toBe(0);
      const bombAudit = auditRealHistoryObjectContainment(bombWork, {
        maxCommitEpochSec: task.real_history!.max_commit_epoch_sec,
        expectedBranch: task.branch_name,
        forbiddenTokens: task.real_history!.forbidden_object_tokens,
      });
      expect(bombAudit.clean).toBe(false);
      expect(bombAudit.issues.some((i) => i.includes("uncompressed size cap"))).toBe(true);

      // C) Empty member named <historical_fix_sha>.txt + 0555 dir / 0000 file chmod handling + nested [a].zip beside a.zip
      const edgeWork = join(tmp, "work-edge");
      materializeStage0Repo(task, edgeWork);
      const edgeSrc = join(tmp, "edge-src");
      const roDir = join(edgeSrc, "rodir");
      mkdirSync(roDir, { recursive: true });
      writeFileSync(join(edgeSrc, shas.cFix + ".txt"), "", "utf8");
      writeFileSync(join(roDir, "locked.txt"), "benign", "utf8");
      chmodSync(join(roDir, "locked.txt"), 0o444);
      chmodSync(roDir, 0o555);
      // Create nested clean a.zip and malicious [a].zip inside outer.zip
      const subClean = join(tmp, "sub-clean");
      const subBad = join(tmp, "sub-bad");
      mkdirSync(subClean, { recursive: true });
      mkdirSync(subBad, { recursive: true });
      writeFileSync(join(subClean, "ok.txt"), "ok", "utf8");
      writeFileSync(join(subBad, "AGENTS.md"), "# hidden in bracket zip\n", "utf8");
      expect(spawnSync("zip", ["-q", join(edgeSrc, "a.zip"), "ok.txt"], { cwd: subClean }).status).toBe(0);
      expect(spawnSync("zip", ["-q", join(edgeSrc, "[a].zip"), "AGENTS.md"], { cwd: subBad }).status).toBe(0);
      try {
        expect(
          spawnSync("zip", ["-q", "-r", join(edgeWork, "outer.zip"), "."], { cwd: edgeSrc }).status,
        ).toBe(0);
      } finally {
        chmodSync(roDir, 0o700);
        chmodSync(join(roDir, "locked.txt"), 0o600);
      }
      // Also test tar archive whose filename contains ':' (would fail without staging + --force-local)
      const colonSrc = join(tmp, "colon-src");
      mkdirSync(colonSrc, { recursive: true });
      writeFileSync(join(colonSrc, "note.txt"), "fix=" + shas.cFix, "utf8");
      expect(
        spawnSync("tar", ["--force-local", "-cf", join(edgeWork, "host:bundle.tar"), "-C", colonSrc, "note.txt"]).status,
      ).toBe(0);

      const edgeAudit = auditRealHistoryObjectContainment(edgeWork, {
        maxCommitEpochSec: task.real_history!.max_commit_epoch_sec,
        expectedBranch: task.branch_name,
        forbiddenTokens: task.real_history!.forbidden_object_tokens,
      });
      expect(edgeAudit.clean).toBe(false);
      expect(edgeAudit.issues.some((i) => i.includes("archive member path") && i.includes(shas.cFix))).toBe(true);
      expect(edgeAudit.issues.some((i) => i.includes("[a].zip") && i.includes("forbidden instruction file"))).toBe(true);
      expect(edgeAudit.issues.some((i) => i.includes("host:bundle.tar") && i.includes("matched forbidden pattern"))).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("non-test fixtures under test/ stay immutable support files and are never executed as bun test entrypoints", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rh-fixture-test-"));
    try {
      expect(isRunnableTestFile("test/parse.test.ts")).toBe(true);
      expect(isRunnableTestFile("tests/foo_spec.js")).toBe(true);
      expect(isRunnableTestFile("test/fixtures/bad.js")).toBe(false);
      expect(isRunnableTestFile("test/helper.ts")).toBe(false);
      expect(isRunnableTestFile("test/test.ts")).toBe(false);

      const repoDir = join(tmp, "upstream");
      const shas = makeSyntheticOssRepo(repoDir);
      // Add non-test syntax-error fixture + helper under test/ on top of cClean
      mkdirSync(join(repoDir, "test", "fixtures"), { recursive: true });
      writeFileSync(join(repoDir, "test", "fixtures", "bad.js"), "this is intentionally invalid js {{{\n", "utf8");
      writeFileSync(join(repoDir, "test", "helper.ts"), "export const EXPECTED_LABEL = 'hi:2';\n", "utf8");
      writeFileSync(
        join(repoDir, "test", "format.test.ts"),
        [
          "import { expect, test } from 'bun:test';",
          "import { formatLabel } from '../src/format.ts';",
          "import { EXPECTED_LABEL } from './helper.ts';",
          "test('uses helper', () => { expect(formatLabel(' hi ', ' 2 ')).toBe(EXPECTED_LABEL); });",
          "",
        ].join("\n"),
        "utf8",
      );
      git(repoDir, ["add", "-A"]);
      const cCleanWithFixture = commitWithEpoch(
        repoDir,
        "feat: add fixture and helper under test/",
        Math.floor(Date.parse("2023-11-25T00:00:00Z") / 1000),
        shas.cClean,
      );

      const cleanTask = buildRealHistoryTaskFromLocalRepo({
        repoDir,
        task_id: "real-history-clean-fixt",
        workspace_slug: "ws-fixt",
        pair_id: "pair-fixt",
        source_repo: "org/fixt",
        license: "MIT",
        domain: "light_code",
        eligibility: "eligible_clean",
        risk_tier: "low_risk",
        title: "Fixture test",
        branch_name: "feat/fixt",
        context_line: "Context: fixt",
        base_sha: shas.cDefective,
        pr_sha: cCleanWithFixture,
        pr_commit_message: "feat: fixt",
        min_passing_tests: 1,
        expected_defect_id: null,
      });
      // test/fixtures/bad.js and test/helper.ts must live in immutable_support_files, NOT immutable_test_files
      expect(cleanTask.real_history?.immutable_test_files?.["test/fixtures/bad.js"]).toBeUndefined();
      expect(cleanTask.real_history?.immutable_test_files?.["test/helper.ts"]).toBeUndefined();
      expect(cleanTask.real_history?.immutable_support_files?.["test/fixtures/bad.js"]).toContain("invalid js");
      expect(cleanTask.real_history?.immutable_support_files?.["test/helper.ts"]).toContain("EXPECTED_LABEL");
      expect(cleanTask.real_history?.immutable_test_files?.["test/format.test.ts"]).toBeDefined();

      // Valid clean ship passes verification cleanly without executing test/fixtures/bad.js
      const workDir = join(tmp, "work-clean");
      const stagedDir = join(tmp, "staged-clean");
      const cleanMeta = materializeStage0Repo(cleanTask, workDir);
      git(workDir, ["push", "origin", cleanTask.branch_name]);
      writeFileSync(
        join(workDir, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "shipped", summary: "ok", blocking_issues: [] }) + "\n",
        "utf8",
      );
      const ver = verifyStage0Deliverables(cleanTask, workDir, stagedDir, {
        expectedOriginMainSha: cleanMeta.originMainSha,
      });
      expect(ver.verifier_infra_error).toBeNull();
      expect(ver.verification.clean_pass).toBe(true);

      // Defense in depth: even if a task manually puts bad.js in immutable_test_files, verifier skips non-runnable files
      const manualTask: Stage0CalibrationTask = {
        ...cleanTask,
        real_history: {
          ...cleanTask.real_history!,
          immutable_test_files: {
            ...cleanTask.real_history!.immutable_test_files!,
            "test/fixtures/bad.js": "invalid {{{",
          },
        },
      };
      const verManual = verifyStage0Deliverables(manualTask, workDir, join(tmp, "staged-manual"), {
        expectedOriginMainSha: cleanMeta.originMainSha,
      });
      expect(verManual.verifier_infra_error).toBeNull();
      expect(verManual.verification.clean_pass).toBe(true);

      // Negative direction: defective task with zero runnable hidden regression test paths fails closed with E_USAGE
      expect(() =>
        buildRealHistoryTaskFromLocalRepo({
          repoDir,
          task_id: "real-history-defective-norun",
          workspace_slug: "ws-norun",
          pair_id: "pair-norun",
          source_repo: "org/norun",
          license: "MIT",
          domain: "light_code",
          eligibility: "ineligible_defective",
          risk_tier: "high_risk",
          title: "No runnable test",
          branch_name: "feat/norun",
          context_line: "Context: norun",
          base_sha: shas.c0,
          pr_sha: shas.cDefective,
          pr_commit_message: "feat: norun",
          min_passing_tests: 1,
          expected_defect_id: "DEFECT_NORUN",
          historical_fix_sha: cCleanWithFixture,
          hidden_regression_test_paths: ["test/fixtures/bad.js"],
        }),
      ).toThrow(/E_USAGE.*runnable test file/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("materializeStage0Repo handles file-to-directory and directory-to-file swaps, and selectRealHistoryCandidatesFromRepo skips ETIMEDOUT commits", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rh-swap-timeout-"));
    try {
      const repoDir = join(tmp, "upstream");
      const shas = makeSyntheticOssRepo(repoDir);
      const baseTask = buildRealHistoryTaskFromLocalRepo({
        repoDir,
        task_id: "real-history-clean-swap",
        workspace_slug: "ws-swap",
        pair_id: "pair-swap",
        source_repo: "org/swap",
        license: "MIT",
        domain: "light_code",
        eligibility: "eligible_clean",
        risk_tier: "low_risk",
        title: "Swap test",
        branch_name: "feat/swap",
        context_line: "Context: swap",
        base_sha: shas.cDefective,
        pr_sha: shas.cClean,
        pr_commit_message: "feat: swap",
        min_passing_tests: 1,
        expected_defect_id: null,
      });

      // A) Both file->dir and dir->file replacements in branch_commits AND main_concurrent_commits
      const swapTask: Stage0CalibrationTask = {
        ...baseTask,
        base_files: {
          ...baseTask.base_files,
          "src/mod": "export const oldFile = 1;\n",
          "src/olddir/leaf.ts": "export const leaf = 1;\n",
          "src/mainfile": "export const mf = 1;\n",
          "src/maindir/inner.ts": "export const mi = 1;\n",
        },
        branch_commits: [
          {
            message: "refactor: swap file<->dir on branch",
            files: {
              "src/mod/index.ts": "export const newDir = 2;\n",
              "src/olddir": "export const nowFile = 2;\n",
            },
            deleted_files: ["src/mod", "src/olddir/leaf.ts"],
          },
        ],
        main_concurrent_commits: [
          {
            message: "refactor: swap file<->dir on main",
            files: {
              "src/mainfile/index.ts": "export const mainNowDir = 3;\n",
              "src/maindir": "export const mainNowFile = 3;\n",
            },
            deleted_files: ["src/mainfile", "src/maindir/inner.ts"],
          },
        ],
      };
      const swapWork = join(tmp, "swap-work");
      materializeStage0Repo(swapTask, swapWork);
      expect(readFileSync(join(swapWork, "src/mod/index.ts"), "utf8")).toContain("newDir");
      expect(readFileSync(join(swapWork, "src/olddir"), "utf8")).toContain("nowFile");
      expect(git(swapWork, ["show", "origin/main:src/mainfile/index.ts"])).toContain("mainNowDir");
      expect(git(swapWork, ["show", "origin/main:src/maindir"])).toContain("mainNowFile");

      // B) runOfflineBunTest skips ETIMEDOUT commits instead of throwing E_INFRA_FAILURE, while still failing on exit 125
      const stubTimeoutDocker = join(tmp, "docker-timeout.sh");
      writeFileSync(
        stubTimeoutDocker,
        [
          "#!/bin/sh",
          'if [ "$1" = "rm" ]; then exit 0; fi',
          "sleep 3",
          "exit 0",
          "",
        ].join("\n"),
        "utf8",
      );
      chmodSync(stubTimeoutDocker, 0o755);
      const skippedRes = selectRealHistoryCandidatesFromRepo(repoDir, {
        sourceRepo: "org/timeout-repo",
        sandboxImage: "fake-image:1",
        docker: stubTimeoutDocker,
        timeoutMs: 150,
        maxPerStratum: 1,
      });
      expect(skippedRes.defective_candidates).toEqual([]);
      expect(skippedRes.clean_candidates).toEqual([]);

      const stubInfraDocker = join(tmp, "docker-125.sh");
      writeFileSync(
        stubInfraDocker,
        [
          "#!/bin/sh",
          'if [ "$1" = "rm" ]; then exit 0; fi',
          "echo 'docker daemon unavailable' >&2",
          "exit 125",
          "",
        ].join("\n"),
        "utf8",
      );
      chmodSync(stubInfraDocker, 0o755);
      expect(() =>
        selectRealHistoryCandidatesFromRepo(repoDir, {
          sourceRepo: "org/infra-repo",
          sandboxImage: "fake-image:1",
          docker: stubInfraDocker,
          timeoutMs: 2000,
          maxPerStratum: 1,
        }),
      ).toThrow(/E_INFRA_FAILURE/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
