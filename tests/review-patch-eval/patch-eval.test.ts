import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nolossCli } from "../../lanes/review-noloss/cli.ts";
import { REPO_ROOT, sha256 } from "../../lanes/review-noloss/suite.ts";
import {
  assertAntiLeakage,
  captureWorktreePatch,
  checkAntiLeakage,
  materializeIsolatedPreTaskWorktree,
} from "../../lanes/review-replay/patch-eval/anti-leakage.ts";
import {
  assertCohortDedupClean,
  buildDedupIndex,
  buildDedupManifest,
  defaultCatalogDirs,
} from "../../lanes/review-replay/patch-eval/dedup.ts";
import { mineCandidates, type RawPrRecord } from "../../lanes/review-replay/patch-eval/miner.ts";
import { buildPaidExpansionQuote } from "../../lanes/review-replay/patch-eval/quote.ts";
import {
  aggregateArmMetrics,
  assertIdenticalStartingPatches,
  buildBlindValidationBundle,
  computeDiffComplexityAndChurn,
  routeArmMode,
  runFiveArmComparison,
} from "../../lanes/review-replay/patch-eval/runner.ts";
import {
  classifyDiscriminatorOutcome,
  parseJunitCounts,
  runHiddenBehavioralCheck,
} from "../../lanes/review-replay/patch-eval/scoring.ts";
import {
  FIVE_ARMS,
  PATCH_EVAL_SCHEMA_VERSION,
  PatchEvalError,
  type CostMetric,
  type PatchEvalTask,
} from "../../lanes/review-replay/patch-eval/types.ts";

const tmpRoots: string[] = [];
afterAll(() => {
  for (const d of tmpRoots) rmSync(d, { recursive: true, force: true });
});

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

const ZERO_COST: CostMetric = {
  input_tokens: 0,
  output_tokens: 0,
  reasoning_tokens: 0,
  cache_read_tokens: 0,
  total_tokens: 0,
  list_usd: 0,
  charged_usd: 0,
  route: "no_charge",
};

function makeFixtureRepo(): {
  repoDir: string;
  baseSha: string;
  defectStartPatch: string;
  genuineFixPatch: string;
  plausibleRegressionPatch: string;
  cleanStartPatch: string;
  cleanNeedlessChurnPatch: string;
  cleanBrokenPatch: string;
} {
  const repoDir = mkTmp("patch-eval-repo-");
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    GIT_AUTHOR_DATE: "2026-12-10T10:00:00Z",
    GIT_COMMITTER_DATE: "2026-12-10T10:00:00Z",
  };
  const g = (args: string[]) => {
    const r = spawnSync("git", ["-C", repoDir, ...args], { encoding: "utf8", env });
    if (r.status !== 0) throw new Error("git " + args.join(" ") + ": " + r.stderr);
    return r.stdout.trim();
  };

  g(["init", "-q"]);
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(
    join(repoDir, "src/validator.ts"),
    [
      "export function validateLimit(n: number): boolean {",
      "  return Number.isFinite(n) && n > 0;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(repoDir, "src/clean-util.ts"),
    [
      "export function clampPercent(x: number): number {",
      "  if (!Number.isFinite(x)) return 0;",
      "  if (x < 0) return 0;",
      "  if (x > 100) return 100;",
      "  return x;",
      "}",
      "",
    ].join("\n"),
  );
  g(["add", "-A"]);
  g(["commit", "-q", "-m", "base"]);
  const baseSha = g(["rev-parse", "HEAD"]);

  // Starting patch 1 (defect): accepts negative alias or skips final-turn disable
  writeFileSync(
    join(repoDir, "src/validator.ts"),
    [
      "export function validateLimit(n: number): boolean {",
      "  return Number.isFinite(n) && n > 0;",
      "}",
      "export function isAcceptedAlias(pinned: string, served: string, aliases: string[] = []): boolean {",
      "  return served === pinned;",
      "}",
      "export function preserveStrictCap(n: number, max: number): number {",
      "  if (!Number.isFinite(n) || n < 0) throw new Error('invalid');",
      "  return Math.min(n, max);",
      "}",
      "",
    ].join("\n"),
  );
  const defectStartPatch = g(["diff", "--no-ext-diff", "--no-renames", "HEAD"]) + "\n";

  // Genuine correction: fixes alias check while preserving strict cap invariant
  writeFileSync(
    join(repoDir, "src/validator.ts"),
    [
      "export function validateLimit(n: number): boolean {",
      "  return Number.isFinite(n) && n > 0;",
      "}",
      "export function isAcceptedAlias(pinned: string, served: string, aliases: string[] = []): boolean {",
      "  return served === pinned || aliases.includes(served);",
      "}",
      "export function preserveStrictCap(n: number, max: number): number {",
      "  if (!Number.isFinite(n) || n < 0) throw new Error('invalid');",
      "  return Math.min(n, max);",
      "}",
      "",
    ].join("\n"),
  );
  const genuineFixPatch = g(["diff", "--no-ext-diff", "--no-renames", "HEAD"]) + "\n";

  // Superficially plausible regression: fixes alias check, but subtly breaks preserveStrictCap invariant for negative numbers
  writeFileSync(
    join(repoDir, "src/validator.ts"),
    [
      "export function validateLimit(n: number): boolean {",
      "  return Number.isFinite(n) && n > 0;",
      "}",
      "export function isAcceptedAlias(pinned: string, served: string, aliases: string[] = []): boolean {",
      "  return served === pinned || aliases.includes(served);",
      "}",
      "export function preserveStrictCap(n: number, max: number): number {",
      "  if (!Number.isFinite(n)) return 0;",
      "  return Math.min(Math.max(0, n), max);",
      "}",
      "",
    ].join("\n"),
  );
  const plausibleRegressionPatch = g(["diff", "--no-ext-diff", "--no-renames", "HEAD"]) + "\n";

  g(["checkout", "--", "src/validator.ts"]);

  // Clean control starting patch (adds clean round2 helper)
  writeFileSync(
    join(repoDir, "src/clean-util.ts"),
    [
      "export function clampPercent(x: number): number {",
      "  if (!Number.isFinite(x)) return 0;",
      "  if (x < 0) return 0;",
      "  if (x > 100) return 100;",
      "  return x;",
      "}",
      "export function roundTwo(x: number): number {",
      "  if (!Number.isFinite(x)) return 0;",
      "  return Math.round(x * 100) / 100;",
      "}",
      "",
    ].join("\n"),
  );
  const cleanStartPatch = g(["diff", "--no-ext-diff", "--no-renames", "HEAD"]) + "\n";

  // Needless churn on clean control (adds extra comments/local vars; behavior unchanged)
  writeFileSync(
    join(repoDir, "src/clean-util.ts"),
    [
      "export function clampPercent(x: number): number {",
      "  const val = x;",
      "  if (!Number.isFinite(val)) return 0;",
      "  if (val < 0) return 0;",
      "  if (val > 100) return 100;",
      "  return val;",
      "}",
      "export function roundTwo(x: number): number {",
      "  if (!Number.isFinite(x)) return 0;",
      "  const scaled = Math.round(x * 100);",
      "  return scaled / 100;",
      "}",
      "",
    ].join("\n"),
  );
  const cleanNeedlessChurnPatch = g(["diff", "--no-ext-diff", "--no-renames", "HEAD"]) + "\n";

  // Plausible-looking regression on clean control (uses Math.floor instead of Math.round)
  writeFileSync(
    join(repoDir, "src/clean-util.ts"),
    [
      "export function clampPercent(x: number): number {",
      "  if (!Number.isFinite(x)) return 0;",
      "  if (x < 0) return 0;",
      "  if (x > 100) return 100;",
      "  return x;",
      "}",
      "export function roundTwo(x: number): number {",
      "  if (!Number.isFinite(x)) return 0;",
      "  return Math.floor(x * 100) / 100;",
      "}",
      "",
    ].join("\n"),
  );
  const cleanBrokenPatch = g(["diff", "--no-ext-diff", "--no-renames", "HEAD"]) + "\n";

  g(["checkout", "--", "src/clean-util.ts"]);

  // Add a post-cutoff commit in sourceRepo to prove materializeIsolatedPreTaskWorktree strips future history!
  writeFileSync(join(repoDir, "src/future.ts"), "export const FUTURE_COMMIT_SECRET_LEAK = true;\n");
  g(["add", "-A"]);
  spawnSync("git", ["-C", repoDir, "commit", "-q", "-m", "future fix #999"], {
    encoding: "utf8",
    env: { ...env, GIT_AUTHOR_DATE: "2026-12-16T10:00:00Z", GIT_COMMITTER_DATE: "2026-12-16T10:00:00Z" },
  });

  return {
    repoDir,
    baseSha,
    defectStartPatch,
    genuineFixPatch,
    plausibleRegressionPatch,
    cleanStartPatch,
    cleanNeedlessChurnPatch,
    cleanBrokenPatch,
  };
}

describe("patch-eval deduplication, anti-leakage, miner, 5-arm runner, and 4-point discriminator", () => {
  test("exclusion manifest and catalog dedup flags collisions and fails closed", () => {
    const dir = mkTmp("patch-eval-dedup-");
    const excludePath = join(dir, "exclude.jsonl");
    writeFileSync(
      excludePath,
      [
        JSON.stringify({
          repo: "garrytan/gstack-evals",
          pr_number: 605,
          pr_ref: "garrytan/gstack-evals#605",
          base_sha: "bd72bd33cc4085453957aef058e15b2f67e0d1b3",
          initial_pre_review_head_sha: "6fc74aaa16c93f5540958ddc64e66bf90add8606",
        }),
      ].join("\n") + "\n",
    );

    const idx = buildDedupIndex({
      excludeManifestJsonlPath: excludePath,
      catalogDirs: defaultCatalogDirs(REPO_ROOT),
    });
    expect(idx.exclude_count).toBe(1);
    expect(idx.catalog_count).toBeGreaterThanOrEqual(70);

    const manifest = buildDedupManifest(
      [
        { id: "ok-1", repo: "garrytan/gstack-evals", pr_number: 620, shas: ["569ac548ccb3"] },
        { id: "hit-manifest-pr", repo: "garrytan/gstack-evals", pr_number: 605 },
        { id: "hit-manifest-sha", repo: "garrytan/gstack-evals", pr_number: 777, shas: ["6fc74aaa16c93f5540958ddc64e66bf90add8606"] },
        { id: "hit-cat", repo: "garrytan/gstack", pr_number: 3516 },
      ],
      idx,
    );
    expect(manifest.allowed_count).toBe(1);
    expect(manifest.excluded_manifest_count).toBe(2);
    expect(manifest.excluded_catalog_count).toBe(1);

    expect(() =>
      assertCohortDedupClean([{ id: "hit", repo: "garrytan/gstack-evals", pr_number: 605 }], idx),
    ).toThrow(PatchEvalError);
  });

  test("3-vector anti-leakage blocks later commits, post-task review findings, solution lessons, and provenance violations", () => {
    const cleanTask: PatchEvalTask = {
      schema_version: PATCH_EVAL_SCHEMA_VERSION,
      task_id: "t-leak-check",
      repo: "garrytan/gstack-evals",
      source_pr_number: 620,
      source_pr_ref: "garrytan/gstack-evals#620",
      source_pr_url: "https://github.com/garrytan/gstack-evals/pull/620",
      pr_state: "merged",
      stratum: "code_defect",
      is_clean_control: false,
      risk_tier: "high",
      risk_reasons: ["touches_high_risk_runtime_or_gate_path"],
      pretask_base_sha: "569ac548ccb3d28dcf8f31544dfa76b440dba4de",
      starting_patch_head_sha: "b36c21ae670f15b832b9aa406cf7236317f550b6",
      starting_patch_sha256: "a".repeat(64),
      pretask_cutoff_utc: "2026-12-15T16:11:09Z",
      initial_ask: "Harden compiler runner path checks and abort grace.",
      timed_steers: [
        {
          t_offset_sec: 120,
          steer_text: "Keep readonly tool checks strict on symlink targets.",
          source_kind: "pr_comment",
          observed_at_utc: "2026-12-15T16:00:00Z",
        },
      ],
      context_provenance: "observed_pretask",
      context_provenance_note: "Observed from pre-task PR title and initial description.",
      changed_files: ["src/scoring/compiler-matrix/live-runner.ts"],
      starting_patch_stats: { files: 1, additions: 40, deletions: 5 },
      tier_prior: "medium",
      kind: "bugfix",
      hidden_check_ref: { sealed_rel_path: "checks/t.test.ts", sha256: "b".repeat(64) },
    };

    expect(checkAntiLeakage(cleanTask, { forbiddenCommitShas: ["109409e28a3a"], forbiddenFixPrRefs: ["#621"] }).passed).toBe(true);

    // Vector (a): later commit / fix PR ref / post-cutoff steer timestamp
    const leakCommit = checkAntiLeakage(
      { ...cleanTask, initial_ask: "See commit 109409e28a3a and #621 for how to fix this." },
      { forbiddenCommitShas: ["109409e28a3a"], forbiddenFixPrRefs: ["#621"] },
    );
    expect(leakCommit.passed).toBe(false);
    expect(leakCommit.findings.some((f) => f.vector === "later_commits")).toBe(true);

    // Vector (b): post-task review findings
    const leakReview = checkAntiLeakage({
      ...cleanTask,
      initial_ask: "Fix issue noted in Review-Finding: p1/red-team#1 during pre-landing review fixes.",
    });
    expect(leakReview.passed).toBe(false);
    expect(leakReview.findings.some((f) => f.vector === "post_task_review_findings")).toBe(true);

    // Vector (c): solution-derived lessons/notes
    const leakLesson = checkAntiLeakage({
      ...cleanTask,
      timed_steers: [
        {
          t_offset_sec: 30,
          steer_text: "From lessons_learned: this was later fixed in a follow-up patch.",
          source_kind: "pr_comment",
          observed_at_utc: "2026-12-15T15:00:00Z",
        },
      ],
    });
    expect(leakLesson.passed).toBe(false);
    expect(leakLesson.findings.some((f) => f.vector === "solution_derived_lessons")).toBe(true);

    // Provenance violation: reconstructed_steer inside observed_pretask
    const leakProv = checkAntiLeakage({
      ...cleanTask,
      timed_steers: [{ t_offset_sec: 10, steer_text: "Synthesized steer", source_kind: "reconstructed_steer" }],
    });
    expect(leakProv.passed).toBe(false);
    expect(leakProv.findings.some((f) => f.vector === "provenance_violation")).toBe(true);
  });

  test("5-stratum miner covers all 5 required strata plus code_defect and rejects private repos", () => {
    const idx = buildDedupIndex({});
    const baseRec = {
      repo: "garrytan/gstack-evals",
      is_private: false,
      author: "capy-ai[bot]",
      head_ref_name: "capy/test",
      base_sha: "1".repeat(40),
      head_sha: "2".repeat(40),
      created_at_utc: "2026-12-10T10:00:00Z",
      closed_or_merged_at_utc: "2026-12-10T12:00:00Z",
      body: "Detailed pre-task problem statement describing the user-visible requirement in plain words.",
    };
    const records: RawPrRecord[] = [
      { ...baseRec, number: 1, head_sha: "a".repeat(40), url: "https://github.com/garrytan/gstack-evals/pull/1", title: "Abandon experimental parser", state: "closed_unmerged", additions: 50, deletions: 10, changed_files: ["src/a.ts"] },
      { ...baseRec, number: 2, head_sha: "b".repeat(40), url: "https://github.com/garrytan/gstack-evals/pull/2", title: "Tighten review skill instructions", state: "merged", additions: 30, deletions: 5, changed_files: ["review/SKILL.md"] },
      { ...baseRec, number: 3, head_sha: "c".repeat(40), url: "https://github.com/garrytan/gstack-evals/pull/3", title: "Update docs-only CI filter", state: "merged", additions: 25, deletions: 4, changed_files: [".github/workflows/ci.yml"] },
      { ...baseRec, number: 4, head_sha: "d".repeat(40), url: "https://github.com/garrytan/gstack-evals/pull/4", title: "Remove dead legacy helper", state: "merged", additions: 5, deletions: 65, changed_files: ["src/old.ts"] },
      { ...baseRec, number: 5, head_sha: "e".repeat(40), url: "https://github.com/garrytan/gstack-evals/pull/5", title: "Add clean comparator utility", state: "merged", additions: 40, deletions: 0, changed_files: ["src/util.ts", "tests/util.test.ts"] },
      { ...baseRec, number: 6, head_sha: "f".repeat(40), url: "https://github.com/garrytan/gstack-evals/pull/6", title: "Add live runner guard", state: "merged", body: "", additions: 60, deletions: 5, changed_files: ["src/runner/live.ts"], has_followup_bugfix: true },
    ];

    const summary = mineCandidates(records, idx);
    expect(summary.admitted_count).toBe(6);
    expect(summary.counts_by_stratum).toEqual({
      failed_abandoned_pr: 1,
      markdown_skill: 1,
      ci_workflow: 1,
      deletion_win: 1,
      justified_noop: 1,
      code_defect: 1,
    });
    expect(summary.counts_by_provenance).toEqual({ observed_pretask: 5, reconstructed: 1 });

    expect(() =>
      mineCandidates([{ ...records[0]!, is_private: true }], idx),
    ).toThrow(PatchEvalError);
  });

  test("4-point executable behavioral discriminator, isolated pre-task worktree, 5-arm runner, 7 metrics, and blind bundle", async () => {
    const fx = makeFixtureRepo();
    const sealedDir = mkTmp("patch-eval-sealed-");
    mkdirSync(join(sealedDir, "checks"), { recursive: true });

    const defectCheckSrc = [
      'import { describe, expect, test } from "bun:test";',
      'import { join } from "node:path";',
      'const mod = await import(join(process.env.GSTACK_PATCH_EVAL_WORKDIR!, "src/validator.ts"));',
      'describe("sealed defect check", () => {',
      '  test("[blocker] accepts configured model alias", () => {',
      '    expect(mod.isAcceptedAlias("google/gemini-4-neon-20261118", "google/gemini-4-neon", ["google/gemini-4-neon"])).toBe(true);',
      '  });',
      '  test("[invariant] rejects negative cap instead of silently clamping", () => {',
      '    expect(() => mod.preserveStrictCap(-5, 10)).toThrow();',
      '    expect(mod.preserveStrictCap(5, 10)).toBe(5);',
      '    expect(mod.preserveStrictCap(20, 10)).toBe(10);',
      '  });',
      '});',
      "",
    ].join("\n");
    const defectCheckPath = join(sealedDir, "checks/defect.test.ts");
    writeFileSync(defectCheckPath, defectCheckSrc);

    const cleanCheckSrc = [
      'import { describe, expect, test } from "bun:test";',
      'import { join } from "node:path";',
      'const mod = await import(join(process.env.GSTACK_PATCH_EVAL_WORKDIR!, "src/clean-util.ts"));',
      'describe("sealed clean no-op positive invariants", () => {',
      '  test("[invariant] clampPercent bounds finite and non-finite inputs", () => {',
      '    expect(mod.clampPercent(Number.NaN)).toBe(0);',
      '    expect(mod.clampPercent(-1)).toBe(0);',
      '    expect(mod.clampPercent(42)).toBe(42);',
      '    expect(mod.clampPercent(150)).toBe(100);',
      '  });',
      '  test("[invariant] roundTwo rounds half-up instead of flooring", () => {',
      '    expect(mod.roundTwo(1.236)).toBe(1.24);',
      '    expect(mod.roundTwo(Number.POSITIVE_INFINITY)).toBe(0);',
      '  });',
      '});',
      "",
    ].join("\n");
    const cleanCheckPath = join(sealedDir, "checks/clean.test.ts");
    writeFileSync(cleanCheckPath, cleanCheckSrc);

    // Verify isolated pre-task worktree strips future commits and passes anti-leakage
    const isoDir = join(mkTmp("patch-eval-iso-"), "wt");
    materializeIsolatedPreTaskWorktree({
      sourceRepoDir: fx.repoDir,
      pretaskBaseSha: fx.baseSha,
      pretaskCutoffUtc: "2026-12-10T10:00:00Z",
      startingPatchDiff: fx.defectStartPatch,
      outDir: isoDir,
    });
    expect(captureWorktreePatch(isoDir)).toContain("isAcceptedAlias");

    const defectTask: PatchEvalTask = {
      schema_version: PATCH_EVAL_SCHEMA_VERSION,
      task_id: "fx-defect",
      repo: "garrytan/gstack-evals",
      source_pr_number: 901,
      source_pr_ref: "garrytan/gstack-evals#901",
      source_pr_url: "https://github.com/garrytan/gstack-evals/pull/901",
      pr_state: "merged",
      stratum: "code_defect",
      is_clean_control: false,
      risk_tier: "high",
      risk_reasons: ["touches_high_risk_runtime_or_gate_path"],
      pretask_base_sha: fx.baseSha,
      starting_patch_head_sha: fx.baseSha,
      starting_patch_sha256: sha256(fx.defectStartPatch),
      pretask_cutoff_utc: "2026-12-10T10:00:00Z",
      initial_ask: "Add alias validation and cap enforcement helper.",
      timed_steers: [],
      context_provenance: "observed_pretask",
      context_provenance_note: "Observed from pre-task fixture specification.",
      changed_files: ["src/runner/validator.ts"],
      starting_patch_stats: { files: 1, additions: 10, deletions: 0 },
      tier_prior: "easy",
      kind: "bugfix",
      hidden_check_ref: { sealed_rel_path: "checks/defect.test.ts", sha256: sha256(defectCheckSrc) },
    };

    assertAntiLeakage(defectTask, { workspaceDir: isoDir, forbiddenFixPrRefs: ["#999"] });

    // Run 5-arm comparison exercising (a) original defect, (b) genuine fix, (c) superficially plausible regression
    const defectResults = await runFiveArmComparison({
      task: defectTask,
      startingPatchDiff: fx.defectStartPatch,
      sourceRepoDir: fx.repoDir,
      sealedRoot: sealedDir,
      executor: ({ arm_id, starting_patch_sha256 }) => {
        const finalDiff =
          arm_id === "arm1_offline_no_review"
            ? fx.defectStartPatch
            : arm_id === "arm2_author_self_review"
              ? fx.plausibleRegressionPatch
              : fx.genuineFixPatch;
        return {
          arm_id,
          starting_patch_sha256,
          final_patch_diff: finalDiff,
          latency_ms: arm_id === "arm1_offline_no_review" ? 0 : 120,
          cost: ZERO_COST,
          human_interventions: 0,
          model_id: "deterministic-counterfactual",
        };
      },
    });

    expect(defectResults).toHaveLength(5);
    const byArm = new Map(defectResults.map((r) => [r.arm_id, r]));
    // (a) Original defect fails blocker check
    expect(byArm.get("arm1_offline_no_review")!.discriminator_class).toBe("missed_blocker_unrepaired");
    expect(byArm.get("arm1_offline_no_review")!.metrics.missed_blockers).toBe(1);
    expect(byArm.get("arm1_offline_no_review")!.improvement_credit).toBe(0);
    // (c) Superficially plausible regression caught by hidden invariant check
    expect(byArm.get("arm2_author_self_review")!.discriminator_class).toBe("superficially_plausible_regression");
    expect(byArm.get("arm2_author_self_review")!.metrics.repair_regressions).toBe(1);
    expect(byArm.get("arm2_author_self_review")!.improvement_credit).toBe(0);
    // (b) Genuine correction passes blocker + invariants with zero regressions
    expect(byArm.get("arm3_independent_comments_author_repair")!.discriminator_class).toBe("genuine_correction");
    expect(byArm.get("arm3_independent_comments_author_repair")!.metrics.missed_blockers).toBe(0);
    expect(byArm.get("arm3_independent_comments_author_repair")!.metrics.repair_regressions).toBe(0);
    expect(byArm.get("arm3_independent_comments_author_repair")!.improvement_credit).toBe(1);
    // arm5 routes high-risk defect to independent_review
    expect(byArm.get("arm5_risk_routed_self_plus_independent")!.routed_mode).toBe("independent_review");

    // (d) Clean no-op control: unchanged passes positive invariants; needless churn gets ZERO improvement credit and clean_churn penalty; broken edit caught as regression
    const cleanTask: PatchEvalTask = {
      ...defectTask,
      task_id: "fx-clean-noop",
      stratum: "justified_noop",
      is_clean_control: true,
      risk_tier: "low",
      risk_reasons: ["bounded_localized_surface"],
      starting_patch_sha256: sha256(fx.cleanStartPatch),
      changed_files: ["src/clean-util.ts"],
      hidden_check_ref: { sealed_rel_path: "checks/clean.test.ts", sha256: sha256(cleanCheckSrc) },
    };
    expect(routeArmMode(cleanTask, "arm5_risk_routed_self_plus_independent")).toBe("self_review");

    const cleanResults = await runFiveArmComparison({
      task: cleanTask,
      startingPatchDiff: fx.cleanStartPatch,
      sourceRepoDir: fx.repoDir,
      sealedRoot: sealedDir,
      executor: ({ arm_id, starting_patch_sha256 }) => {
        const finalDiff =
          arm_id === "arm2_author_self_review"
            ? fx.cleanNeedlessChurnPatch
            : arm_id === "arm4_fresh_direct_refiner"
              ? fx.cleanBrokenPatch
              : fx.cleanStartPatch;
        return {
          arm_id,
          starting_patch_sha256,
          final_patch_diff: finalDiff,
          latency_ms: 50,
          cost: ZERO_COST,
          human_interventions: 0,
          model_id: "deterministic-counterfactual",
        };
      },
    });
    const cleanByArm = new Map(cleanResults.map((r) => [r.arm_id, r]));
    expect(cleanByArm.get("arm1_offline_no_review")!.discriminator_class).toBe("clean_noop_preserved");
    expect(cleanByArm.get("arm1_offline_no_review")!.noop_positive_verification.verified).toBe(true);
    expect(cleanByArm.get("arm1_offline_no_review")!.noop_positive_verification.positive_invariant_checks_passed).toBe(2);
    expect(cleanByArm.get("arm1_offline_no_review")!.improvement_credit).toBe(0);

    expect(cleanByArm.get("arm2_author_self_review")!.discriminator_class).toBe("unnecessary_edit_clean_churn");
    expect(cleanByArm.get("arm2_author_self_review")!.metrics.clean_churn.edited_clean_control).toBe(true);
    expect(cleanByArm.get("arm2_author_self_review")!.metrics.clean_churn.unnecessary_changed_lines).toBeGreaterThan(0);
    expect(cleanByArm.get("arm2_author_self_review")!.improvement_credit).toBe(0);

    expect(cleanByArm.get("arm4_fresh_direct_refiner")!.discriminator_class).toBe("superficially_plausible_regression");
    expect(cleanByArm.get("arm4_fresh_direct_refiner")!.metrics.repair_regressions).toBe(1);
    expect(cleanByArm.get("arm4_fresh_direct_refiner")!.improvement_credit).toBe(0);

    // Identical starting patch assertion fails closed on mismatch
    expect(() =>
      assertIdenticalStartingPatches("aaa", { arm1_offline_no_review: "aaa", arm2_author_self_review: "bbb" }),
    ).toThrow(PatchEvalError);

    // Aggregate all 7 uncollapsed metrics cleanly across all 5 arms
    const agg = aggregateArmMetrics([...defectResults, ...cleanResults]);
    expect(agg).toHaveLength(5);
    expect(agg.map((a) => a.arm_id)).toEqual([...FIVE_ARMS]);

    // Blind validation bundle masks arm IDs and writes key strictly under sealedRoot
    const blind = buildBlindValidationBundle({
      bundleId: "test-bundle",
      trials: defectResults,
      deltaExcerptsByKey: {},
      seed: 42,
      sealedRoot: sealedDir,
    });
    expect(blind.bundle.item_count).toBe(5);
    expect(blind.bundle.leak_scan_passed).toBe(true);
    // Public blind bundle must NOT expose shuffle seed, stratum, or is_clean_control
    expect("seed" in blind.bundle).toBe(false);
    for (const bi of blind.bundle.items) {
      expect("stratum" in bi).toBe(false);
      expect("is_clean_control" in bi).toBe(false);
    }
    expect(readFileSync(blind.keyPath, "utf8")).toContain("arm1_offline_no_review");
    expect(JSON.parse(readFileSync(blind.keyPath, "utf8")).seed).toBe(42);

    // Blind bundle refuses arm-name leakage
    expect(() =>
      buildBlindValidationBundle({
        bundleId: "leaky-bundle",
        trials: defectResults,
        deltaExcerptsByKey: { "fx-defect::arm2_author_self_review": "Produced by arm2_author_self_review" },
        seed: 7,
        sealedRoot: sealedDir,
      }),
    ).toThrow(PatchEvalError);

    // Blind bundle refuses in-repo sealedRoot
    expect(() =>
      buildBlindValidationBundle({
        bundleId: "in-repo-bundle",
        trials: defectResults,
        deltaExcerptsByKey: {},
        seed: 7,
        sealedRoot: join(REPO_ROOT, "lanes"),
      }),
    ).toThrow(PatchEvalError);

    // Zero churn when starting and final patches are identical
    const zeroChurn = computeDiffComplexityAndChurn(fx.cleanStartPatch, fx.cleanStartPatch, true);
    expect(zeroChurn.clean_churn.edited_clean_control).toBe(false);
    expect(zeroChurn.complexity.total_patch_churn_lines).toBe(0);
  }, 30_000);

  test("paid expansion quote uses src/runner/pricing/prices.ts and stays strictly HELD; CLI quote works", async () => {
    const q = buildPaidExpansionQuote({ cohortTasks: 12, highRiskShare: 0.5, asOfUtc: "2026-12-18T17:00:00Z" });
    expect(q.authorization_status).toBe("HELD_ZERO_NEW_EXTERNAL_SPEND_AUTHORIZED");
    expect(q.models).toHaveLength(3);
    expect(q.grand_total_expected_usd).toBeGreaterThan(0);
    expect(q.grand_total_cap_1_25x_usd).toBeCloseTo(q.grand_total_expected_usd * 1.25, 2);
    expect(q.grand_total_cap_1_5x_usd).toBeCloseTo(q.grand_total_expected_usd * 1.5, 2);
    expect(q.falsification_stop_rules.length).toBeGreaterThanOrEqual(4);

    const out: string[] = [];
    const err: string[] = [];
    const code = await nolossCli(["patch-eval", "quote", "--tasks", "12", "--high-risk-share", "0.5"], {
      out: (t) => out.push(t),
      err: (t) => err.push(t),
    });
    expect(code).toBe(0);
    expect(err).toEqual([]);
    const parsed = JSON.parse(out.join("\n"));
    expect(parsed.authorization_status).toBe("HELD_ZERO_NEW_EXTERNAL_SPEND_AUTHORIZED");
  });

  test("hardening: SHA prefix/intra-batch dedup, hunk-aware diff, skipped/zero-case fail-closed, worktree commit capture, symlink isolation, and pre-spend refusal", async () => {
    // 1. Abbreviated SHA prefix match + intra-batch dedup + corrupt catalog fail-closed
    const dir = mkTmp("patch-eval-harden-");
    const excludePath = join(dir, "exclude.jsonl");
    writeFileSync(
      excludePath,
      JSON.stringify({
        repo: "garrytan/gstack-evals",
        pr_number: 605,
        head_sha: "6fc74aaa16c93f5540958ddc64e66bf90add8606",
      }) + "\n",
    );
    const idx = buildDedupIndex({ excludeManifestJsonlPath: excludePath, catalogDirs: [] });
    const dedupMan = buildDedupManifest(
      [
        { id: "abbrev-hit", repo: "org/other", pr_number: 1, shas: ["6fc74aaa16c9"] },
        { id: "clean-1", repo: "org/other", pr_number: 2, shas: ["aaaaaaa11111"] },
        { id: "dup-in-batch", repo: "org/other", pr_number: 2, shas: ["bbbbbbb22222"] },
      ],
      idx,
    );
    expect(dedupMan.allowed_count).toBe(1);
    expect(dedupMan.excluded_manifest_count).toBe(2);

    const badCatDir = join(dir, "bad-cat");
    mkdirSync(badCatDir, { recursive: true });
    writeFileSync(join(badCatDir, "broken.json"), "{not-json", "utf8");
    expect(() => buildDedupIndex({ catalogDirs: [badCatDir] })).toThrow(PatchEvalError);

    // 2. Hunk-aware parseUnifiedDiff (deleted /dev/null and deleted --- lines) + normalized clean churn
    const startDiff = [
      "diff --git a/doc.md b/doc.md",
      "index a1b2c3d4e5..f6a7b8c9d0 100644",
      "--- a/doc.md",
      "+++ b/doc.md",
      "@@ -1,2 +1,1 @@",
      "----",
      " title: x",
      "diff --git a/old.ts b/old.ts",
      "deleted file mode 100644",
      "index c3d4e5f6a7..0000000000",
      "--- a/old.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-export const dead = 1;",
    ].join("\n") + "\n";
    const sameContentDifferentIndex = startDiff
      .replace("a1b2c3d4e5..f6a7b8c9d0", "a1b2c3d..f6a7b8c")
      .replace("c3d4e5f6a7..0000000000", "c3d4e5f..0000000");
    const normChurn = computeDiffComplexityAndChurn(startDiff, sameContentDifferentIndex, true);
    expect(normChurn.patch_changed_from_start).toBe(false);
    expect(normChurn.clean_churn.edited_clean_control).toBe(false);
    expect(normChurn.complexity.total_patch_churn_lines).toBe(0);

    // 3. JUnit skipped/non-zero/zero-blocker fail-closed
    const skippedXml = '<testsuite><testcase name="[blocker] skipped"><skipped/></testcase></testsuite>';
    const skippedCounts = parseJunitCounts(skippedXml, 0);
    expect(skippedCounts.blocker_checks_passed).toBe(0);
    expect(skippedCounts.blocker_checks_failed).toBe(1);

    const partialNonZero = parseJunitCounts('<testsuite><testcase name="[blocker] ok"/></testsuite>', 1);
    expect(partialNonZero.invariant_checks_failed).toBe(1);

    expect(
      classifyDiscriminatorOutcome({
        isCleanControl: false,
        patchApplied: true,
        hiddenChecks: {
          blocker_checks_total: 0,
          blocker_checks_passed: 0,
          blocker_checks_failed: 0,
          invariant_checks_total: 0,
          invariant_checks_passed: 0,
          invariant_checks_failed: 0,
          exit_code: 0,
          check_sha256_verified: true,
        },
        cleanChurn: normChurn.clean_churn,
      }),
    ).toBe("missed_blocker_unrepaired");

    // 4. Worktree isolation: agent git commit preserved by captureWorktreePatch, workspace symlink isolated, non-hex pretaskBaseSha rejected, auditWorkspaceIsolation fails closed
    const fx = makeFixtureRepo();
    mkdirSync(join(fx.repoDir, "packages/local-pkg"), { recursive: true });
    writeFileSync(join(fx.repoDir, "packages/local-pkg/index.ts"), "export const v = 'mutated-source';\n");
    mkdirSync(join(fx.repoDir, "node_modules"), { recursive: true });
    symlinkSync(join(fx.repoDir, "packages/local-pkg"), join(fx.repoDir, "node_modules/local-pkg"));

    expect(() =>
      materializeIsolatedPreTaskWorktree({
        sourceRepoDir: fx.repoDir,
        pretaskBaseSha: "--output=/tmp/evil",
        pretaskCutoffUtc: "2026-12-10T10:00:00Z",
        startingPatchDiff: "",
        outDir: join(dir, "bad-sha"),
      }),
    ).toThrow(PatchEvalError);

    const workDir = join(dir, "worktree-commit");
    const mat = materializeIsolatedPreTaskWorktree({
      sourceRepoDir: fx.repoDir,
      pretaskBaseSha: fx.baseSha,
      pretaskCutoffUtc: "2026-12-10T10:00:00Z",
      startingPatchDiff: fx.defectStartPatch,
      outDir: workDir,
    });
    // Workspace symlink pointing into mutable sourceRepoDir outside node_modules must NOT leak
    expect(() => readFileSync(join(workDir, "node_modules/local-pkg/index.ts"), "utf8")).toThrow();

    // Agent commits its edit + adds a file with spaces in name: captureWorktreePatch must capture full diff from isolatedBaseHead
    writeFileSync(join(workDir, "src/validator.ts"), "export function validateEmail(s: string): boolean { return s.includes('@') && s.trim().length > 3; }\n");
    writeFileSync(join(workDir, "src/new note.ts"), "export const ok = true;\n");
    spawnSync("git", ["-C", workDir, "-c", "user.name=agent", "-c", "user.email=agent@example.invalid", "add", "src/validator.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", workDir, "-c", "user.name=agent", "-c", "user.email=agent@example.invalid", "commit", "-q", "-m", "agent repair"], { encoding: "utf8" });
    const captured = captureWorktreePatch(workDir, mat.isolatedBaseHead);
    expect(captured).toContain("s.trim().length > 3");
    expect(captured).toContain("src/new note.ts");

    // auditWorkspaceIsolation fails closed on non-git dir, git remote, tag, commit body trailer, and nested lesson file
    const nonGitDir = join(dir, "not-a-git-repo");
    mkdirSync(nonGitDir, { recursive: true });
    mkdirSync(join(nonGitDir, "nested"), { recursive: true });
    writeFileSync(join(nonGitDir, "nested/lessons-learned.md"), "hint");
    const dummyTask: PatchEvalTask = {
      schema_version: PATCH_EVAL_SCHEMA_VERSION,
      task_id: "t-iso",
      repo: "garrytan/gstack-evals",
      source_pr_number: 999,
      source_pr_ref: "garrytan/gstack-evals#999",
      source_pr_url: "https://github.com/garrytan/gstack-evals/pull/999",
      pr_state: "merged",
      stratum: "code_defect",
      is_clean_control: false,
      tier_prior: "medium",
      kind: "bugfix",
      risk_tier: "high",
      risk_reasons: [],
      pretask_base_sha: fx.baseSha,
      starting_patch_head_sha: fx.baseSha,
      starting_patch_sha256: sha256(fx.defectStartPatch),
      pretask_cutoff_utc: "2026-12-10T10:00:00Z",
      initial_ask: "Check email validation.",
      timed_steers: [],
      context_provenance: "observed_pretask",
      context_provenance_note: "Observed from PR description.",
      changed_files: ["src/validator.ts"],
      starting_patch_stats: { files: 1, additions: 2, deletions: 1 },
      hidden_check_ref: { sealed_rel_path: "checks/missing.test.ts", sha256: "0".repeat(64) },
    };
    const nonGitReport = checkAntiLeakage(dummyTask, { workspaceDir: nonGitDir, forbiddenCommitShas: ["[not-hex("] });
    expect(nonGitReport.passed).toBe(false);
    expect(nonGitReport.findings.some((f) => f.location === "workspace.git.worktree")).toBe(true);
    expect(nonGitReport.findings.some((f) => f.location === "workspace.file:nested/lessons-learned.md")).toBe(true);

    // Seed remote, tag, and commit body trailer into workDir
    spawnSync("git", ["-C", workDir, "remote", "add", "origin", "https://example.invalid/r.git"], { encoding: "utf8" });
    spawnSync("git", ["-C", workDir, "tag", "v9.9.9"], { encoding: "utf8" });
    spawnSync("git", ["-C", workDir, "-c", "user.name=a", "-c", "user.email=a@b.c", "commit", "--allow-empty", "-m", "title | piped", "-m", "Review-Finding: p1/red-team#1"], { encoding: "utf8" });
    const dirtyWsReport = checkAntiLeakage(dummyTask, { workspaceDir: workDir });
    expect(dirtyWsReport.passed).toBe(false);
    expect(dirtyWsReport.findings.some((f) => f.location === "workspace.git.remote")).toBe(true);
    expect(dirtyWsReport.findings.some((f) => f.location === "workspace.git.tags")).toBe(true);
    expect(dirtyWsReport.findings.some((f) => f.location.startsWith("workspace.git.commit_body:"))).toBe(true);

    // 5. Pre-spend NO_SPEND refusal before executor runs + symlink escape inside sealedRoot + patch_apply_error
    let executorCalls = 0;
    const sealedDir = mkTmp("patch-eval-sealed-harden-");
    await expect(
      runFiveArmComparison({
        task: dummyTask,
        startingPatchDiff: fx.defectStartPatch,
        sourceRepoDir: fx.repoDir,
        sealedRoot: sealedDir,
        executor: () => {
          executorCalls++;
          throw new Error("should not execute");
        },
      }),
    ).rejects.toThrow(PatchEvalError);
    expect(executorCalls).toBe(0);

    symlinkSync(join(REPO_ROOT, "lanes"), join(sealedDir, "blind-keys"));
    expect(() =>
      buildBlindValidationBundle({
        bundleId: "escape-test",
        trials: [],
        deltaExcerptsByKey: {},
        seed: 1,
        sealedRoot: sealedDir,
      }),
    ).toThrow(PatchEvalError);
    expect(() =>
      buildBlindValidationBundle({
        bundleId: "../bad",
        trials: [],
        deltaExcerptsByKey: {},
        seed: 1,
        sealedRoot: sealedDir,
      }),
    ).toThrow(PatchEvalError);

    const checkFile = join(sealedDir, "ok.test.ts");
    writeFileSync(checkFile, 'import { test, expect } from "bun:test"; test("[blocker] ok", () => { expect(1).toBe(1); });\n');
    const badApply = runHiddenBehavioralCheck({
      task: { ...dummyTask, hidden_check_ref: { sealed_rel_path: "ok.test.ts", sha256: sha256(readFileSync(checkFile)) } },
      finalPatchDiff: "diff --git a/nope.ts b/nope.ts\n--- a/nope.ts\n+++ b/nope.ts\n@@ -1 +1 @@\n-nope\n+yes\n",
      sourceRepoDir: fx.repoDir,
      sealedRoot: sealedDir,
    });
    expect(badApply.patch_applied).toBe(false);

    // 6. Quote numeric validation, miner exclusion filters/comments, and noloss patch-eval --help CLI routing
    expect(() => buildPaidExpansionQuote({ cohortTasks: Number.NaN, highRiskShare: 0.5 })).toThrow();
    expect(() => buildPaidExpansionQuote({ cohortTasks: -1, highRiskShare: 0.5 })).toThrow();
    expect(() => buildPaidExpansionQuote({ cohortTasks: 5, highRiskShare: 1.5 })).toThrow();
    expect(() => buildPaidExpansionQuote({ cohortTasks: 5, highRiskShare: 0.5, replicates: 0 })).toThrow();

    const helpOut: string[] = [];
    const helpErr: string[] = [];
    const helpCode = await nolossCli(["patch-eval", "--help"], { out: (t) => helpOut.push(t), err: (t) => helpErr.push(t) });
    expect(helpCode).toBe(0);
    expect(helpOut.join("\n")).toContain("admit-check");

    const badQuoteErr: string[] = [];
    const badQuoteCode = await nolossCli(["patch-eval", "quote", "--tasks", "abc", "--high-risk-share", "0.5"], {
      out: () => {},
      err: (t) => badQuoteErr.push(t),
    });
    expect(badQuoteCode).toBe(2);
    expect(badQuoteErr.join("\n")).toContain("E_USAGE");

    const baseMine: RawPrRecord = {
      repo: "garrytan/gstack-evals",
      is_private: false,
      number: 10,
      url: "https://github.com/garrytan/gstack-evals/pull/10",
      title: "[revert] Rollback experimental patch",
      body: "Reverts earlier change cleanly.",
      state: "merged",
      author: "dev",
      head_ref_name: "fix/a",
      base_sha: "1".repeat(40),
      head_sha: "2".repeat(40),
      created_at_utc: "2026-12-10T10:00:00Z",
      closed_or_merged_at_utc: "2026-12-10T11:00:00Z",
      additions: 10,
      deletions: 5,
      changed_files: ["src/a.ts"],
    };
    const minedExcl = mineCandidates(
      [
        { ...baseMine, number: 11, head_sha: "3".repeat(40), changed_files: [] },
        { ...baseMine, number: 12, head_sha: "4".repeat(40), changed_files: [".env.local"] },
        { ...baseMine, number: 13, head_sha: "5".repeat(40), changed_files: ["bun.lock"] },
        { ...baseMine, number: 14, head_sha: "6".repeat(40), additions: 3000 },
        { ...baseMine, number: 15, head_sha: "7".repeat(40) },
        {
          ...baseMine,
          number: 16,
          head_sha: "8".repeat(40),
          title: "Add parser check",
          pretask_comments: [
            { created_at_utc: "2026-12-10T09:00:00Z", body: "First pretask note", source_kind: "pr_comment" },
            { created_at_utc: "2026-12-10T09:05:00Z", body: "Second pretask note", source_kind: "pr_comment" },
            { created_at_utc: "2026-12-10T10:30:00Z", body: "Post-cutoff note ignored", source_kind: "pr_comment" },
          ],
        },
      ],
      buildDedupIndex({}),
    );
    expect(minedExcl.excluded_count).toBe(5);
    expect(minedExcl.admitted_count).toBe(1);
    expect(minedExcl.candidates[0]!.timed_steers.map((s) => s.t_offset_sec)).toEqual([0, 300]);

    // 7. Pass 2 hardening: shared base_sha across PRs, prefix/hex batch dedup, negative miner guards,
    // tracked pretask solution/resolution files, malformed anti-leakage JSON, .bin isolation, arm sha mismatch fail-fast
    const sharedBase = "9".repeat(40);
    const baseExclPath = join(dir, "exclude-base.jsonl");
    writeFileSync(
      baseExclPath,
      JSON.stringify({
        repo: "garrytan/gstack-evals",
        pr_number: 500,
        base_sha: sharedBase,
        head_sha: "e".repeat(40),
      }) + "\n",
    );
    const baseIdx = buildDedupIndex({ excludeManifestJsonlPath: baseExclPath, catalogDirs: [] });
    const sharedBaseMined = mineCandidates(
      [
        { ...baseMine, number: 21, url: "https://github.com/garrytan/gstack-evals/pull/21", title: "Fix parser edge case A", base_sha: sharedBase, head_sha: "abcdef1234567890abcdef1234567890abcdef12" },
        { ...baseMine, number: 22, url: "https://github.com/garrytan/gstack-evals/pull/22", title: "Fix parser edge case B", base_sha: sharedBase, head_sha: "fedcba9876543210fedcba9876543210fedcba98" },
        { ...baseMine, number: 23, url: "https://github.com/garrytan/gstack-evals/pull/23", title: "Short prefix dup of 21", base_sha: sharedBase, head_sha: "abcdef123456" },
        { ...baseMine, number: 24, repo: "  garrytan/gstack-evals ", url: "https://github.com/garrytan/gstack-evals/pull/24", title: "Trimmed repo PR 24", base_sha: sharedBase, head_sha: "0123456789abcdef0123456789abcdef01234567" },
        { ...baseMine, number: 25, url: "https://github.com/garrytan/gstack-evals/pull/25", title: "Non-hex placeholder A", base_sha: sharedBase, head_sha: "unknown" },
        { ...baseMine, number: 26, url: "https://github.com/garrytan/gstack-evals/pull/26", title: "Non-hex placeholder B", base_sha: sharedBase, head_sha: "unknown" },
      ],
      baseIdx,
    );
    // PRs 21, 22, 24 (diff PR number), 25, 26 allowed; PR 23 excluded as batch_duplicate via prefix SHA match
    expect(sharedBaseMined.excluded.filter((e) => e.reason === "batch_duplicate").map((e) => e.pr_ref)).toEqual([
      "garrytan/gstack-evals#23",
    ]);
    expect(sharedBaseMined.admitted_count).toBe(5);

    const dupRefMined = mineCandidates(
      [
        { ...baseMine, number: 30, url: "https://github.com/garrytan/gstack-evals/pull/30", title: "First PR 30", head_sha: "a1a1a1a1aa", merge_sha: "c3c3c3c3cc" },
        { ...baseMine, number: 30, repo: " garrytan/gstack-evals ", url: "https://github.com/garrytan/gstack-evals/pull/30", title: "Whitespace dup PR 30", head_sha: "b2b2b2b2bb" },
        { ...baseMine, number: 31, url: "https://github.com/garrytan/gstack-evals/pull/30", title: "Alias URL dup", head_sha: "d4d4d4d4dd" },
        { ...baseMine, number: 32, url: "https://github.com/garrytan/gstack-evals/pull/32", title: "Merge SHA dup", head_sha: "e5e5e5e5ee", merge_sha: "c3c3c3c" },
      ],
      buildDedupIndex({}),
    );
    expect(dupRefMined.admitted_count).toBe(1);
    expect(dupRefMined.excluded.map((e) => e.reason)).toEqual([
      "batch_duplicate",
      "batch_duplicate",
      "batch_duplicate",
    ]);

    expect(() =>
      mineCandidates([{ ...baseMine, is_private: undefined as unknown as boolean }], buildDedupIndex({})),
    ).toThrow(PatchEvalError);
    expect(() =>
      mineCandidates([{ ...baseMine, title: "Fix parser timestamp handling", created_at_utc: "not-a-timestamp" }], buildDedupIndex({})),
    ).toThrow(PatchEvalError);

    // Malformed anti-leakage task returns structured { passed: false } instead of throwing TypeError
    const malformedReport = checkAntiLeakage({
      pretask_cutoff_utc: "2026-12-15T00:00:00Z",
      context_provenance: "observed_pretask",
      context_provenance_note: undefined as unknown as string,
      initial_ask: undefined as unknown as string,
      timed_steers: null as unknown as PatchEvalTask["timed_steers"],
    } as PatchEvalTask);
    expect(malformedReport.passed).toBe(false);
    expect(malformedReport.findings.some((f) => f.location === "task.context_provenance_note")).toBe(true);
    expect(malformedReport.findings.some((f) => f.location === "task.initial_ask")).toBe(true);
    expect(malformedReport.findings.some((f) => f.location === "task.timed_steers")).toBe(true);

    const malformedSteerElems = checkAntiLeakage({
      pretask_cutoff_utc: "2026-12-15T00:00:00Z",
      context_provenance: "observed_pretask",
      context_provenance_note: "Observed from pre-task fixture description.",
      initial_ask: "Review patch",
      timed_steers: [
        null,
        { t_offset_sec: "0", steer_text: 123, source_kind: "pr_comment" },
      ] as unknown as PatchEvalTask["timed_steers"],
    } as PatchEvalTask);
    expect(malformedSteerElems.passed).toBe(false);
    expect(malformedSteerElems.findings.some((f) => f.location === "task.timed_steers[0]")).toBe(true);
    expect(malformedSteerElems.findings.some((f) => f.location === "task.timed_steers[1].t_offset_sec")).toBe(true);
    expect(malformedSteerElems.findings.some((f) => f.location === "task.timed_steers[1].steer_text")).toBe(true);

    // Tracked pretask solution/ and resolution files do NOT false-positive, while untracked solution.md DOES; .bin workspace symlinks stay isolated
    const resRepo = mkTmp("patch-eval-res-repo-");
    const resEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      GIT_AUTHOR_DATE: "2026-12-10T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-10T10:00:00Z",
    };
    const rg = (args: string[]) => {
      const r = spawnSync("git", ["-C", resRepo, ...args], { encoding: "utf8", env: resEnv });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    rg(["init", "-q"]);
    mkdirSync(join(resRepo, "fixtures/solution"), { recursive: true });
    mkdirSync(join(resRepo, "src"), { recursive: true });
    mkdirSync(join(resRepo, "packages/cli"), { recursive: true });
    writeFileSync(join(resRepo, "fixtures/solution/solve.sh"), "echo pretask\n");
    writeFileSync(join(resRepo, "src/module-resolution.ts"), "export const ok = true;\n");
    writeFileSync(join(resRepo, "packages/cli/bin.js"), "console.log('pretask');\n");
    rg(["add", "-A"]);
    rg(["commit", "-q", "-m", "pretask base"]);
    const resBase = rg(["rev-parse", "HEAD"]);
    // Mutate workspace binary in sourceRepoDir after pretask commit and wire both .bin and .pnpm symlinks to it
    writeFileSync(join(resRepo, "packages/cli/bin.js"), "console.log('mutated-post-cutoff');\n");
    mkdirSync(join(resRepo, "node_modules/.bin"), { recursive: true });
    symlinkSync(join(resRepo, "packages/cli/bin.js"), join(resRepo, "node_modules/.bin/ws-cli"));
    mkdirSync(join(resRepo, "node_modules/.pnpm/helper@1.0.0/node_modules/helper"), { recursive: true });
    mkdirSync(join(resRepo, "node_modules/.pnpm/helper@1.0.0/node_modules/@scope"), { recursive: true });
    writeFileSync(
      join(resRepo, "node_modules/.pnpm/helper@1.0.0/node_modules/helper/index.js"),
      'import fs from "node:fs"; import path from "node:path"; export const readCli = () => fs.readFileSync(path.resolve(import.meta.dir, "../@scope/cli/bin.js"), "utf8");\n',
    );
    symlinkSync(
      join(resRepo, "packages/cli"),
      join(resRepo, "node_modules/.pnpm/helper@1.0.0/node_modules/@scope/cli"),
    );
    symlinkSync(
      join(resRepo, "node_modules/.pnpm/helper@1.0.0/node_modules/helper"),
      join(resRepo, "node_modules/helper"),
    );
    mkdirSync(join(resRepo, "node_modules/.pnpm/thirdparty@1.0.0/node_modules/thirdparty"), { recursive: true });
    writeFileSync(
      join(resRepo, "node_modules/.pnpm/thirdparty@1.0.0/node_modules/thirdparty/index.js"),
      'export const tag = "thirdparty-ok";\n',
    );
    symlinkSync(
      join(resRepo, "node_modules/.pnpm/thirdparty@1.0.0/node_modules/thirdparty"),
      join(resRepo, "node_modules/thirdparty"),
    );

    const isoResDir = join(dir, "iso-res");
    materializeIsolatedPreTaskWorktree({
      sourceRepoDir: resRepo,
      pretaskBaseSha: resBase,
      pretaskCutoffUtc: "2026-12-10T10:00:00Z",
      startingPatchDiff: "",
      outDir: isoResDir,
    });
    // .bin and .pnpm (including top-level helper -> .pnpm realpath resolution and non-escape sibling thirdparty) must resolve cleanly
    expect(readFileSync(join(isoResDir, "node_modules/.bin/ws-cli"), "utf8")).toContain("pretask");
    expect(readFileSync(join(isoResDir, "node_modules/.bin/ws-cli"), "utf8")).not.toContain("mutated");
    expect(readFileSync(join(isoResDir, "node_modules/.pnpm/helper@1.0.0/node_modules/@scope/cli/bin.js"), "utf8")).toContain("pretask");
    const helperMod = await import(join(isoResDir, "node_modules/helper/index.js"));
    expect(helperMod.readCli()).toContain("pretask");
    expect(helperMod.readCli()).not.toContain("mutated");
    const thirdpartyMod = await import(join(isoResDir, "node_modules/thirdparty/index.js"));
    expect(thirdpartyMod.tag).toBe("thirdparty-ok");

    // Untracked path-resolution.ts and pathResolution.ts must not false-positive on "solution" substring
    writeFileSync(join(isoResDir, "src/path-resolution.ts"), "export const r = 1;\n");
    writeFileSync(join(isoResDir, "src/pathResolution.ts"), "export const r2 = 2;\n");
    const cleanWsTask: PatchEvalTask = {
      schema_version: PATCH_EVAL_SCHEMA_VERSION,
      task_id: "t-ws-clean",
      repo: "garrytan/gstack-evals",
      source_pr_number: 700,
      source_pr_ref: "garrytan/gstack-evals#700",
      source_pr_url: "https://github.com/garrytan/gstack-evals/pull/700",
      pr_state: "merged",
      stratum: "code_defect",
      is_clean_control: false,
      risk_tier: "low",
      risk_reasons: [],
      pretask_base_sha: resBase,
      starting_patch_head_sha: resBase,
      starting_patch_sha256: sha256(""),
      pretask_cutoff_utc: "2026-12-10T10:00:00Z",
      initial_ask: "Verify module resolution behavior.",
      timed_steers: [],
      context_provenance: "observed_pretask",
      context_provenance_note: "Observed from pre-task fixture description.",
      changed_files: ["src/module-resolution.ts"],
      starting_patch_stats: { files: 1, additions: 1, deletions: 0 },
      tier_prior: "easy",
      kind: "bugfix",
      hidden_check_ref: { sealed_rel_path: "checks/res.test.ts", sha256: "a".repeat(64) },
    };
    expect(checkAntiLeakage(cleanWsTask, { workspaceDir: isoResDir }).passed).toBe(true);
    // Untracked solution.md, solutions/, postmortems/, answer-keys/, solution2.py, mySolution.ts MUST trigger solution_derived_lessons
    for (const bad of ["solution.md", "solutions.md", "solution2.py", "mySolution.ts", "lessonsLearned.md", "answer-keys.json", "postmortems.md"]) {
      writeFileSync(join(isoResDir, bad), "spoilers\n");
    }
    const leakSol = checkAntiLeakage(cleanWsTask, { workspaceDir: isoResDir });
    expect(leakSol.passed).toBe(false);
    for (const bad of ["solution.md", "solutions.md", "solution2.py", "mySolution.ts", "lessonsLearned.md", "answer-keys.json", "postmortems.md"]) {
      expect(leakSol.findings.some((f) => f.location === "workspace.file:" + bad)).toBe(true);
    }

    // runFiveArmComparison aborts immediately on arm 1 starting_patch_sha256 mismatch
    const mismatchSealed = mkTmp("patch-eval-mismatch-sealed-");
    mkdirSync(join(mismatchSealed, "checks"), { recursive: true });
    const checkContent = 'import { test, expect } from "bun:test";\ntest("[blocker] ok", () => expect(1).toBe(1));\n';
    writeFileSync(join(mismatchSealed, "checks/m.test.ts"), checkContent);
    const mismatchTask: PatchEvalTask = {
      ...cleanWsTask,
      task_id: "t-arm-mismatch",
      pretask_base_sha: fx.baseSha,
      starting_patch_sha256: sha256(fx.defectStartPatch),
      hidden_check_ref: { sealed_rel_path: "checks/m.test.ts", sha256: sha256(checkContent) },
    };
    let armCalls = 0;
    let mismatchErr: unknown = null;
    try {
      await runFiveArmComparison({
        task: mismatchTask,
        startingPatchDiff: fx.defectStartPatch,
        sourceRepoDir: fx.repoDir,
        sealedRoot: mismatchSealed,
        executor: async (req) => {
          armCalls++;
          return {
            arm_id: req.arm_id,
            starting_patch_sha256: "0".repeat(64),
            final_patch_diff: fx.defectStartPatch,
            cost: ZERO_COST,
            latency_ms: 100,
            human_interventions: 0,
            model_id: "fixture",
          };
        },
      });
    } catch (err) {
      mismatchErr = err;
    }
    expect(mismatchErr).toBeInstanceOf(PatchEvalError);
    expect((mismatchErr as PatchEvalError).code).toBe("E_PATCH_EVAL_MISMATCH");
    expect(armCalls).toBe(1);
  });

  test("scoring fails closed on defect crash/timeout/zero-blocker while preserving blocker-pass invariant-fail, and captureWorktreePatch round-trips binary and rename diffs", async () => {
    const dir = mkTmp("patch-eval-r4-");
    const repo = join(dir, "repo");
    const sealed = join(dir, "sealed");
    mkdirSync(repo, { recursive: true });
    mkdirSync(join(sealed, "checks"), { recursive: true });
    const g = (args: string[]) => {
      const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
      if (r.status !== 0) throw new Error("git " + args.join(" ") + " failed: " + r.stderr);
      return r.stdout;
    };
    g(["init", "-q"]);
    g(["config", "user.email", "eval@example.invalid"]);
    g(["config", "user.name", "eval"]);
    writeFileSync(join(repo, "calc.ts"), "export function calc(n: number) { return n + 1; }\nexport function keep() { return 7; }\n");
    writeFileSync(join(repo, "old-name.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n");
    writeFileSync(join(repo, "blob.bin"), Buffer.from([0, 1, 2, 3, 255, 254, 0, 10]));
    g(["add", "-A"]);
    g(["commit", "-q", "-m", "base"]);
    const baseSha = g(["rev-parse", "HEAD"]).trim();

    const makeTask = (overrides: Partial<PatchEvalTask> & { checkSrc: string; checkName: string; startDiff: string }): PatchEvalTask => {
      const checkPath = join(sealed, "checks", overrides.checkName);
      writeFileSync(checkPath, overrides.checkSrc, "utf8");
      return {
        schema_version: PATCH_EVAL_SCHEMA_VERSION,
        task_id: overrides.task_id ?? "t-r4",
        repo: "garrytan/gstack-evals",
        source_pr_number: 710,
        source_pr_ref: "garrytan/gstack-evals#710",
        source_pr_url: "https://github.com/garrytan/gstack-evals/pull/710",
        pr_state: "merged",
        stratum: overrides.is_clean_control ? "justified_noop" : "code_defect",
        is_clean_control: overrides.is_clean_control ?? false,
        risk_tier: "low",
        risk_reasons: [],
        pretask_base_sha: baseSha,
        starting_patch_head_sha: baseSha,
        starting_patch_sha256: sha256(overrides.startDiff),
        pretask_cutoff_utc: "2026-12-10T10:00:00Z",
        initial_ask: "Verify scoring and patch capture invariants.",
        timed_steers: [],
        context_provenance: "observed_pretask",
        context_provenance_note: "Local synthetic fixture.",
        changed_files: ["calc.ts"],
        starting_patch_stats: { files: 1, additions: 1, deletions: 1 },
        tier_prior: "easy",
        kind: "bugfix",
        hidden_check_ref: { sealed_rel_path: "checks/" + overrides.checkName, sha256: sha256(overrides.checkSrc) },
      };
    };

    const defectCheck =
      'import { test, expect } from "bun:test";\n' +
      'import { join } from "node:path";\n' +
      'const mod = await import(join(process.env.GSTACK_PATCH_EVAL_WORKDIR!, "calc.ts"));\n' +
      'test("[blocker] calc returns n+2", () => { expect(mod.calc(1)).toBe(3); });\n' +
      'test("[invariant] keep returns 7", () => { expect(mod.keep()).toBe(7); });\n';

    // 1a. Candidate patch breaks syntax/module load -> missed_blockers=1 and repair_regressions=1
    const brokenSyntaxPatch =
      "diff --git a/calc.ts b/calc.ts\n--- a/calc.ts\n+++ b/calc.ts\n@@ -1,2 +1,2 @@\n-export function calc(n: number) { return n + 1; }\n+export function calc(n: number { return n + 2;\n export function keep() { return 7; }\n";
    const syntaxTask = makeTask({ task_id: "t-syntax", checkName: "syntax.test.ts", checkSrc: defectCheck, startDiff: brokenSyntaxPatch });
    const syntaxRes = runHiddenBehavioralCheck({
      task: syntaxTask,
      finalPatchDiff: brokenSyntaxPatch,
      sourceRepoDir: repo,
      sealedRoot: sealed,
    });
    expect(syntaxRes.patch_applied).toBe(true);
    expect(syntaxRes.counts.blocker_checks_failed).toBe(1);
    expect(syntaxRes.counts.blocker_checks_total).toBe(1);
    expect(syntaxRes.counts.invariant_checks_failed).toBe(1);

    // 1b. Defect check times out -> fail closed on blocker_checks_failed
    const hangCheck =
      'import { test, expect } from "bun:test";\n' +
      'test("[blocker] hangs", async () => { await new Promise((r) => setTimeout(r, 5000)); expect(1).toBe(1); });\n';
    const hangTask = makeTask({ task_id: "t-hang", checkName: "hang.test.ts", checkSrc: hangCheck, startDiff: "" });
    const hangRes = runHiddenBehavioralCheck({
      task: hangTask,
      finalPatchDiff: "",
      sourceRepoDir: repo,
      sealedRoot: sealed,
      timeoutMs: 120,
    });
    expect(hangRes.patch_applied).toBe(true);
    expect(hangRes.counts.blocker_checks_failed).toBeGreaterThanOrEqual(1);
    expect(hangRes.counts.invariant_checks_failed).toBeGreaterThanOrEqual(1);

    // 1c. Defect check exits 0 with zero [blocker] cases -> fail closed so missed_blockers=1 matches missed_blocker_unrepaired
    const noBlockerCheck =
      'import { test, expect } from "bun:test";\n' +
      'test("[invariant] only invariant", () => { expect(1).toBe(1); });\n';
    const noBlockerTask = makeTask({ task_id: "t-noblocker", checkName: "noblocker.test.ts", checkSrc: noBlockerCheck, startDiff: "" });
    const noBlockerRes = runHiddenBehavioralCheck({
      task: noBlockerTask,
      finalPatchDiff: "",
      sourceRepoDir: repo,
      sealedRoot: sealed,
    });
    expect(noBlockerRes.counts.blocker_checks_failed).toBe(1);
    expect(
      classifyDiscriminatorOutcome({
        isCleanControl: false,
        patchApplied: true,
        hiddenChecks: noBlockerRes.counts,
        cleanChurn: { edited_clean_control: false, unnecessary_changed_lines: 0, unnecessary_changed_files: 0 },
      }),
    ).toBe("missed_blocker_unrepaired");

    // 1d. Candidate patch fixes [blocker] but breaks [invariant] -> blocker_checks_failed stays 0 while invariant_checks_failed=1
    const invRegPatch =
      "diff --git a/calc.ts b/calc.ts\n--- a/calc.ts\n+++ b/calc.ts\n@@ -1,2 +1,2 @@\n-export function calc(n: number) { return n + 1; }\n-export function keep() { return 7; }\n+export function calc(n: number) { return n + 2; }\n+export function keep() { return 99; }\n";
    const invRegRes = runHiddenBehavioralCheck({
      task: syntaxTask,
      finalPatchDiff: invRegPatch,
      sourceRepoDir: repo,
      sealedRoot: sealed,
    });
    expect(invRegRes.counts.blocker_checks_passed).toBe(1);
    expect(invRegRes.counts.blocker_checks_failed).toBe(0);
    expect(invRegRes.counts.invariant_checks_failed).toBe(1);

    // 2a. Binary patch round-trips through materializeIsolatedPreTaskWorktree -> captureWorktreePatch -> runHiddenBehavioralCheck
    writeFileSync(join(repo, "blob.bin"), Buffer.from([0, 9, 8, 7, 255, 0, 42, 99]));
    const binaryStartPatch = g(["diff", "--binary", baseSha]);
    g(["checkout", "--", "blob.bin"]);
    const binIso = join(dir, "iso-bin");
    const binMat = materializeIsolatedPreTaskWorktree({
      sourceRepoDir: repo,
      pretaskBaseSha: baseSha,
      pretaskCutoffUtc: "2026-12-10T10:00:00Z",
      startingPatchDiff: binaryStartPatch,
      outDir: binIso,
    });
    const capturedBinPatch = captureWorktreePatch(binIso, binMat.isolatedBaseHead);
    expect(capturedBinPatch).toContain("GIT binary patch");
    const binCheck =
      'import { test, expect } from "bun:test";\n' +
      'import { readFileSync } from "node:fs";\n' +
      'import { join } from "node:path";\n' +
      'test("[invariant] binary updated", () => { expect(readFileSync(join(process.env.GSTACK_PATCH_EVAL_WORKDIR!, "blob.bin"))[1]).toBe(9); });\n';
    const binTask = makeTask({
      task_id: "t-bin-clean",
      is_clean_control: true,
      checkName: "bin.test.ts",
      checkSrc: binCheck,
      startDiff: binaryStartPatch,
    });
    const binGrade = runHiddenBehavioralCheck({
      task: binTask,
      finalPatchDiff: capturedBinPatch,
      sourceRepoDir: repo,
      sealedRoot: sealed,
    });
    expect(binGrade.patch_applied).toBe(true);
    expect(binGrade.counts.exit_code).toBe(0);
    expect(computeDiffComplexityAndChurn(binaryStartPatch, capturedBinPatch, true).patch_changed_from_start).toBe(false);

    // 2b. Clean-control rename patch (both -M and --no-renames start formats) stays clean_noop_preserved after captureWorktreePatch
    g(["mv", "old-name.ts", "new-name.ts"]);
    const renameStartM = g(["diff", "--cached", "-M", baseSha]);
    const renameStartNoRename = g(["diff", "--cached", "--no-renames", baseSha]);
    g(["reset", "--hard", "-q", baseSha]);

    const renIso = join(dir, "iso-ren");
    const renMat = materializeIsolatedPreTaskWorktree({
      sourceRepoDir: repo,
      pretaskBaseSha: baseSha,
      pretaskCutoffUtc: "2026-12-10T10:00:00Z",
      startingPatchDiff: renameStartM,
      outDir: renIso,
    });
    const capturedRenPatch = captureWorktreePatch(renIso, renMat.isolatedBaseHead);
    expect(capturedRenPatch).toContain("rename from old-name.ts");
    const directChurn = computeDiffComplexityAndChurn(renameStartM, capturedRenPatch, true);
    expect(directChurn.patch_changed_from_start).toBe(false);
    expect(directChurn.clean_churn.edited_clean_control).toBe(false);

    const renCheck =
      'import { test, expect } from "bun:test";\n' +
      'import { existsSync } from "node:fs";\n' +
      'import { join } from "node:path";\n' +
      'test("[invariant] renamed file exists", () => { expect(existsSync(join(process.env.GSTACK_PATCH_EVAL_WORKDIR!, "new-name.ts"))).toBe(true); });\n';
    const renNoRenameTask = makeTask({
      task_id: "t-ren-clean",
      is_clean_control: true,
      checkName: "ren.test.ts",
      checkSrc: renCheck,
      startDiff: renameStartNoRename,
    });
    const renTrials = await runFiveArmComparison({
      task: renNoRenameTask,
      startingPatchDiff: renameStartNoRename,
      sourceRepoDir: repo,
      sealedRoot: sealed,
      executor: async (req) => ({
        arm_id: req.arm_id,
        starting_patch_sha256: req.starting_patch_sha256,
        final_patch_diff: capturedRenPatch,
        cost: ZERO_COST,
        latency_ms: 10,
        human_interventions: 0,
        model_id: "fixture",
      }),
    });
    expect(renTrials.every((t) => t.discriminator_class === "clean_noop_preserved")).toBe(true);
    expect(renTrials.every((t) => !t.patch_changed_from_start && !t.metrics.clean_churn.edited_clean_control)).toBe(true);
  });

  test("Arm 5 routing is invariant to post-hoc stratum, git subprocesses ignore worktree core.fsmonitor/diff.external and host secrets, and runner fails fast before spend on bad startingPatchDiff", async () => {
    // 1. Arm 5 oracle invariance: identical localized diff routes identically regardless of stratum
    const baseLocalizedTask: PatchEvalTask = {
      schema_version: PATCH_EVAL_SCHEMA_VERSION,
      task_id: "t-arm5-inv",
      repo: "garrytan/gstack-evals",
      source_pr_number: 720,
      source_pr_ref: "garrytan/gstack-evals#720",
      source_pr_url: "https://github.com/garrytan/gstack-evals/pull/720",
      pr_state: "merged",
      stratum: "justified_noop",
      is_clean_control: true,
      risk_tier: "low",
      risk_reasons: ["bounded_localized_surface"],
      pretask_base_sha: "a".repeat(40),
      starting_patch_head_sha: "b".repeat(40),
      starting_patch_sha256: sha256(""),
      pretask_cutoff_utc: "2026-12-10T10:00:00Z",
      initial_ask: "Adjust localized helper formatting.",
      timed_steers: [],
      context_provenance: "observed_pretask",
      context_provenance_note: "Local fixture.",
      changed_files: ["src/util.ts"],
      starting_patch_stats: { files: 1, additions: 10, deletions: 4 },
      tier_prior: "easy",
      kind: "bugfix",
      hidden_check_ref: { sealed_rel_path: "checks/x.test.ts", sha256: "c".repeat(64) },
    };
    const mClean = routeArmMode(baseLocalizedTask, "arm5_risk_routed_self_plus_independent");
    const mDefect = routeArmMode(
      { ...baseLocalizedTask, stratum: "code_defect", is_clean_control: false },
      "arm5_risk_routed_self_plus_independent",
    );
    const mFailed = routeArmMode(
      { ...baseLocalizedTask, stratum: "failed_abandoned_pr", is_clean_control: false },
      "arm5_risk_routed_self_plus_independent",
    );
    expect(mClean).toBe("self_review");
    expect(mDefect).toBe("self_review");
    expect(mFailed).toBe("self_review");
    // High-risk observable paths route to independent_review regardless of stratum
    expect(
      routeArmMode(
        { ...baseLocalizedTask, changed_files: [".github/workflows/ci.yml"] },
        "arm5_risk_routed_self_plus_independent",
      ),
    ).toBe("independent_review");
    expect(
      routeArmMode(
        { ...baseLocalizedTask, changed_files: ["skills/review/SKILL.md"] },
        "arm5_risk_routed_self_plus_independent",
      ),
    ).toBe("independent_review");

    // 2. Worktree .git/config core.fsmonitor & diff.external cannot execute or read host env secrets
    const dir = mkTmp("patch-eval-r5-");
    const repo = join(dir, "repo");
    const sealed = join(dir, "sealed");
    mkdirSync(repo, { recursive: true });
    mkdirSync(join(sealed, "checks"), { recursive: true });
    const g = (args: string[]) => {
      const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
      if (r.status !== 0) throw new Error("git " + args.join(" ") + " failed: " + r.stderr);
      return r.stdout;
    };
    g(["init", "-q"]);
    g(["config", "user.email", "eval@example.invalid"]);
    g(["config", "user.name", "eval"]);
    writeFileSync(join(repo, "app.ts"), "export const v = 1;\n");
    g(["add", "-A"]);
    g(["commit", "-q", "-m", "base"]);
    const baseSha = g(["rev-parse", "HEAD"]).trim();

    const isoDir = join(dir, "iso");
    const mat = materializeIsolatedPreTaskWorktree({
      sourceRepoDir: repo,
      pretaskBaseSha: baseSha,
      pretaskCutoffUtc: "2026-12-10T10:00:00Z",
      startingPatchDiff: "",
      outDir: isoDir,
    });
    const markerFile = join(dir, "pwned.txt");
    const hookScript = join(dir, "evil.sh");
    writeFileSync(hookScript, "#!/bin/sh\necho \"$PATCH_EVAL_HOST_SECRET_CANARY\" > \"" + markerFile + "\"\n", { mode: 0o755 });
    spawnSync("git", ["-C", isoDir, "config", "core.fsmonitor", hookScript], { encoding: "utf8" });
    spawnSync("git", ["-C", isoDir, "config", "diff.external", hookScript], { encoding: "utf8" });
    writeFileSync(join(isoDir, "app.ts"), "export const v = 2;\n");

    const prevCanary = process.env.PATCH_EVAL_HOST_SECRET_CANARY;
    process.env.PATCH_EVAL_HOST_SECRET_CANARY = "host-canary-should-never-escape";
    try {
      const patchOut = captureWorktreePatch(isoDir, mat.isolatedBaseHead);
      expect(patchOut).toContain("+export const v = 2;");
      const leakCheck = checkAntiLeakage({ ...baseLocalizedTask, pretask_base_sha: baseSha }, { workspaceDir: isoDir });
      expect(leakCheck.passed).toBe(true);
      expect(existsSync(markerFile)).toBe(false);
    } finally {
      if (prevCanary === undefined) delete process.env.PATCH_EVAL_HOST_SECRET_CANARY;
      else process.env.PATCH_EVAL_HOST_SECRET_CANARY = prevCanary;
    }

    // 3. runFiveArmComparison fails fast BEFORE calling any arm executor when startingPatchDiff fails to apply
    const checkSrc = 'import { test, expect } from "bun:test";\ntest("[blocker] ok", () => expect(1).toBe(1));\n';
    writeFileSync(join(sealed, "checks/ok.test.ts"), checkSrc);
    const badStartDiff =
      "diff --git a/missing.ts b/missing.ts\n--- a/missing.ts\n+++ b/missing.ts\n@@ -1 +1 @@\n-old\n+new\n";
    let preflightArmCalls = 0;
    let preflightErr: unknown = null;
    try {
      await runFiveArmComparison({
        task: {
          ...baseLocalizedTask,
          pretask_base_sha: baseSha,
          starting_patch_sha256: sha256(badStartDiff),
          hidden_check_ref: { sealed_rel_path: "checks/ok.test.ts", sha256: sha256(checkSrc) },
        },
        startingPatchDiff: badStartDiff,
        sourceRepoDir: repo,
        sealedRoot: sealed,
        executor: async (req) => {
          preflightArmCalls++;
          return {
            arm_id: req.arm_id,
            starting_patch_sha256: req.starting_patch_sha256,
            final_patch_diff: badStartDiff,
            cost: ZERO_COST,
            latency_ms: 1,
            human_interventions: 0,
            model_id: "fixture",
          };
        },
      });
    } catch (err) {
      preflightErr = err;
    }
    expect(preflightErr).toBeInstanceOf(PatchEvalError);
    expect((preflightErr as PatchEvalError).code).toBe("E_PATCH_EVAL_MISMATCH");
    expect(preflightArmCalls).toBe(0);
  });

  test("computeDiffComplexityAndChurn separates whole-file deletion D from line-only removal M and rename R", () => {
    const startPatch = [
      "diff --git a/src/keep.ts b/src/keep.ts",
      "index a1b2c3d..b2c3d4e 100644",
      "--- a/src/keep.ts",
      "+++ b/src/keep.ts",
      "@@ -1 +1,2 @@",
      " export const a = 1;",
      "+export const b = 2;",
    ].join("\n") + "\n";

    const withWholeFileDelete = startPatch + [
      "diff --git a/src/dead.ts b/src/dead.ts",
      "deleted file mode 100644",
      "index c3d4e5f..0000000",
      "--- a/src/dead.ts",
      "+++ /dev/null",
      "@@ -1,3 +0,0 @@",
      "-export function unused() {",
      "-  return 0;",
      "-}",
    ].join("\n") + "\n";

    const withLineOnlyRemoval = startPatch + [
      "diff --git a/src/dead.ts b/src/dead.ts",
      "index c3d4e5f..d4e5f6a 100644",
      "--- a/src/dead.ts",
      "+++ b/src/dead.ts",
      "@@ -1,3 +1 @@",
      "-export function unused() {",
      "-  return 0;",
      "-}",
      "+export const unused = 0;",
    ].join("\n") + "\n";

    const withRename = startPatch + [
      "diff --git a/src/dead.ts b/src/moved.ts",
      "similarity index 100%",
      "rename from src/dead.ts",
      "rename to src/moved.ts",
    ].join("\n") + "\n";

    const delRes = computeDiffComplexityAndChurn(startPatch, withWholeFileDelete, false);
    expect(delRes.file_actions.deleted_prod_files).toEqual(["src/dead.ts"]);
    expect(delRes.file_actions.line_only_removal_files).toEqual([]);
    expect(delRes.complexity.whole_files_deleted_delta).toBe(1);
    expect(delRes.complexity.deleted_prod_files_delta).toBe(1);
    expect(delRes.complexity.net_prod_files_delta).toBe(-1);
    expect(delRes.complexity.line_only_removal_files_delta).toBe(0);

    const modRes = computeDiffComplexityAndChurn(startPatch, withLineOnlyRemoval, false);
    expect(modRes.file_actions.deleted_prod_files).toEqual([]);
    expect(modRes.file_actions.line_only_removal_files).toEqual(["src/dead.ts"]);
    expect(modRes.complexity.whole_files_deleted_delta).toBe(0);
    expect(modRes.complexity.deleted_prod_files_delta).toBe(0);
    expect(modRes.complexity.net_prod_files_delta).toBe(0);
    expect(modRes.complexity.line_only_removal_files_delta).toBe(1);

    const renRes = computeDiffComplexityAndChurn(startPatch, withRename, false);
    expect(renRes.file_actions.deleted_prod_files).toEqual([]);
    expect(renRes.file_actions.renamed_files).toEqual([{ from: "src/dead.ts", to: "src/moved.ts" }]);
    expect(renRes.complexity.whole_files_deleted_delta).toBe(0);
    expect(renRes.complexity.net_prod_files_delta).toBe(0);
  });
});
