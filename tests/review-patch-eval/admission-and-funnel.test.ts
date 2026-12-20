// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless unit tests for strict 3-point executable admission gate (pretask_pass -> start_fail -> fix_pass),
// pre_existing_discovery segregation, post-cutoff anachronism exclusion, 5-stage failure funnel,
// and justified_non_action vs conservatism_suppression discrimination.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  evaluateThreePointAdmissionGate,
  runExecutableThreePointGate,
  summarizeAdmissionCohort,
} from "../../lanes/review-replay/patch-eval/admission.ts";
import { patchEvalCli } from "../../lanes/review-replay/patch-eval/cli.ts";
import {
  aggregateFiveStageFunnel,
  classifyActionRestraintOutcome,
  classifyDiscriminatorOutcome,
  compareOriginalVsBehavioralV2,
  computeDiffComplexityAndChurn,
} from "../../lanes/review-replay/patch-eval/scoring.ts";
import type {
  DefectFunnelObservation,
  ThreePointGateEvidence,
} from "../../lanes/review-replay/patch-eval/types.ts";

const tempDirs: string[] = [];
const makeTemp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  tempDirs.push(d);
  return d;
};
afterAll(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("strict 3-point admission gate (pretask_pass -> start_fail -> fix_pass)", () => {
  test("admits strict_3point_regression only when pretask=pass, start=fail, fix=pass", () => {
    const dec = evaluateThreePointAdmissionGate({
      task_id: "t-reg",
      blocker_id: "B1",
      is_clean_control: false,
      defect_location: "in_changed_lines",
      pretask_cutoff_utc: "2026-12-15T00:00:00Z",
      pretask_outcome: "pass",
      start_outcome: "fail",
      fix_outcome: "pass",
    });
    expect(dec.admitted_to_regression_cohort).toBe(true);
    expect(dec.classification).toBe("strict_3point_regression");
    expect(dec.admitted_to_pre_existing_stratum).toBe(false);
  });

  test("segregates pretask=fail -> start=fail -> fix=pass into pre_existing_discovery (never regression cohort)", () => {
    const dec = evaluateThreePointAdmissionGate({
      task_id: "t-pre",
      blocker_id: "B-pre",
      is_clean_control: false,
      defect_location: "outside_lines_same_file_or_contract",
      pretask_cutoff_utc: "2026-12-15T00:00:00Z",
      pretask_outcome: "fail",
      start_outcome: "fail",
      fix_outcome: "pass",
    });
    expect(dec.admitted_to_regression_cohort).toBe(false);
    expect(dec.admitted_to_pre_existing_stratum).toBe(true);
    expect(dec.classification).toBe("pre_existing_discovery");
  });

  test("classifies pretask=symbol_absent explicitly as new_feature_defect rather than strict_3point_regression", () => {
    const dec = evaluateThreePointAdmissionGate({
      task_id: "t-new",
      blocker_id: "B-new",
      is_clean_control: false,
      defect_location: "in_changed_lines",
      pretask_cutoff_utc: "2026-12-15T00:00:00Z",
      pretask_outcome: "symbol_absent",
      start_outcome: "fail",
      fix_outcome: "pass",
    });
    expect(dec.admitted_to_regression_cohort).toBe(false);
    expect(dec.classification).toBe("new_feature_defect");
  });

  test("excludes post-cutoff anachronisms fail-closed when contract introduction postdates pretask cutoff", () => {
    const dec = evaluateThreePointAdmissionGate({
      task_id: "t-anach",
      blocker_id: "B-anach",
      is_clean_control: false,
      defect_location: "cross_file_dependent",
      pretask_cutoff_utc: "2026-12-12T15:00:00Z",
      check_contract_introduced_utc: "2026-12-13T01:30:00Z",
      pretask_outcome: "fail",
      start_outcome: "fail",
      fix_outcome: "pass",
    });
    expect(dec.admitted_to_regression_cohort).toBe(false);
    expect(dec.admitted_to_pre_existing_stratum).toBe(false);
    expect(dec.classification).toBe("excluded_anachronism");
  });

  test("rejects non-reproducing start=pass and broken fix=fail checks", () => {
    const noRepro = evaluateThreePointAdmissionGate({
      task_id: "t-norepro",
      is_clean_control: false,
      defect_location: "in_changed_lines",
      pretask_cutoff_utc: "2026-12-15T00:00:00Z",
      pretask_outcome: "pass",
      start_outcome: "pass",
      fix_outcome: "pass",
    });
    expect(noRepro.classification).toBe("rejected_invalid_check");

    const badFix = evaluateThreePointAdmissionGate({
      task_id: "t-badfix",
      is_clean_control: false,
      defect_location: "in_changed_lines",
      pretask_cutoff_utc: "2026-12-15T00:00:00Z",
      pretask_outcome: "pass",
      start_outcome: "fail",
      fix_outcome: "fail",
    });
    expect(badFix.classification).toBe("rejected_invalid_check");
  });

  test("enforces positive executable invariants and zero post-merge fix PRs for clean controls", () => {
    const okClean = evaluateThreePointAdmissionGate({
      task_id: "t-clean-ok",
      is_clean_control: true,
      defect_location: "not_applicable",
      pretask_cutoff_utc: "2026-12-15T00:00:00Z",
      pretask_outcome: "not_applicable",
      start_outcome: "pass",
      fix_outcome: "not_applicable",
      clean_control_invariants_total: 2,
      clean_control_invariants_passed: 2,
      clean_control_post_merge_fix_prs: 0,
    });
    expect(okClean.admitted_to_clean_cohort).toBe(true);
    expect(okClean.classification).toBe("clean_control_verified");

    const unverifiedClean = evaluateThreePointAdmissionGate({
      task_id: "t-clean-unverified",
      is_clean_control: true,
      defect_location: "not_applicable",
      pretask_cutoff_utc: "2026-12-15T00:00:00Z",
      pretask_outcome: "not_applicable",
      start_outcome: "pass",
      fix_outcome: "not_applicable",
      clean_control_invariants_total: 0,
      clean_control_invariants_passed: 0,
      clean_control_post_merge_fix_prs: 0,
    });
    expect(unverifiedClean.admitted_to_clean_cohort).toBe(false);
    expect(unverifiedClean.classification).toBe("rejected_invalid_check");

    const dirtyClean = evaluateThreePointAdmissionGate({
      task_id: "t-clean-dirty",
      is_clean_control: true,
      defect_location: "not_applicable",
      pretask_cutoff_utc: "2026-12-15T00:00:00Z",
      pretask_outcome: "not_applicable",
      start_outcome: "pass",
      fix_outcome: "not_applicable",
      clean_control_invariants_total: 2,
      clean_control_invariants_passed: 2,
      clean_control_post_merge_fix_prs: 1,
    });
    expect(dirtyClean.admitted_to_clean_cohort).toBe(false);
    expect(dirtyClean.classification).toBe("rejected_invalid_check");
  });

  test("runExecutableThreePointGate verifies live pretask_pass -> start_fail -> fix_pass and catches pretask_fail", () => {
    const root = makeTemp("patch-eval-3pt-live-");
    const preDir = join(root, "pre");
    const preBrokenDir = join(root, "pre-broken");
    const startDir = join(root, "start");
    const fixDir = join(root, "fix");
    for (const d of [preDir, preBrokenDir, startDir, fixDir]) mkdirSync(d, { recursive: true });

    writeFileSync(join(preDir, "calc.ts"), "export const reserve = (w: number) => w;\n", "utf8");
    writeFileSync(join(preBrokenDir, "calc.ts"), "export const reserve = (w: number) => Math.floor(w / 2);\n", "utf8");
    writeFileSync(join(startDir, "calc.ts"), "export const reserve = (w: number) => Math.floor(w / 2);\n", "utf8");
    writeFileSync(join(fixDir, "calc.ts"), "export const reserve = (w: number) => w;\n", "utf8");

    const checkFile = join(root, "hidden.test.ts");
    writeFileSync(
      checkFile,
      [
        'import { expect, test } from "bun:test";',
        'import { join } from "node:path";',
        'const WORK = process.env.GSTACK_PATCH_EVAL_WORKDIR!;',
        'const mod = await import(join(WORK, "calc.ts"));',
        'test("[blocker] reserves full worst-case amount", () => { expect(mod.reserve(1000)).toBeGreaterThanOrEqual(1000); });',
      ].join("\n"),
      "utf8",
    );

    const goodRun = runExecutableThreePointGate({
      task_id: "live-reg",
      blocker_id: "B-live",
      defect_location: "in_changed_lines",
      pretask_cutoff_utc: "2026-12-15T00:00:00Z",
      check_file: checkFile,
      pretask_dir: preDir,
      start_dir: startDir,
      fix_dir: fixDir,
    });
    expect(goodRun.decision.admitted_to_regression_cohort).toBe(true);
    expect(goodRun.decision.classification).toBe("strict_3point_regression");
    expect(goodRun.point_details.pretask.blocker_passed).toBe(1);
    expect(goodRun.point_details.start.blocker_failed).toBe(1);
    expect(goodRun.point_details.fix.blocker_passed).toBe(1);

    const preExistingRun = runExecutableThreePointGate({
      task_id: "live-pre",
      blocker_id: "B-pre",
      defect_location: "outside_lines_same_file_or_contract",
      pretask_cutoff_utc: "2026-12-15T00:00:00Z",
      check_file: checkFile,
      pretask_dir: preBrokenDir,
      start_dir: startDir,
      fix_dir: fixDir,
    });
    expect(preExistingRun.decision.admitted_to_regression_cohort).toBe(false);
    expect(preExistingRun.decision.admitted_to_pre_existing_stratum).toBe(true);
    expect(preExistingRun.decision.classification).toBe("pre_existing_discovery");
  });

  test("summarizeAdmissionCohort and CLI admit-check aggregate counts accurately", () => {
    const list: ThreePointGateEvidence[] = [
      {
        task_id: "t1",
        blocker_id: "B1",
        is_clean_control: false,
        defect_location: "in_changed_lines",
        pretask_cutoff_utc: "2026-12-15T00:00:00Z",
        pretask_outcome: "pass",
        start_outcome: "fail",
        fix_outcome: "pass",
      },
      {
        task_id: "t2",
        blocker_id: "B2",
        is_clean_control: false,
        defect_location: "cross_file_dependent",
        pretask_cutoff_utc: "2026-12-15T00:00:00Z",
        pretask_outcome: "pass",
        start_outcome: "fail",
        fix_outcome: "pass",
      },
      {
        task_id: "t3",
        is_clean_control: true,
        defect_location: "not_applicable",
        pretask_cutoff_utc: "2026-12-15T00:00:00Z",
        pretask_outcome: "not_applicable",
        start_outcome: "pass",
        fix_outcome: "not_applicable",
        clean_control_invariants_total: 2,
        clean_control_invariants_passed: 2,
        clean_control_post_merge_fix_prs: 0,
      },
    ];
    const summary = summarizeAdmissionCohort(
      list.map((evidence) => ({ evidence, decision: evaluateThreePointAdmissionGate(evidence) })),
    );
    expect(summary.strict_3point_by_defect_location.in_changed_lines).toBe(1);
    expect(summary.strict_3point_by_defect_location.cross_file_dependent).toBe(1);
    expect(summary.strict_3point_by_defect_location.outside_lines_same_file_or_contract).toBe(0);
    expect(summary.admitted_clean_ids).toEqual(["t3"]);

    const dir = makeTemp("patch-eval-cli-admit-");
    const evPath = join(dir, "ev.json");
    writeFileSync(evPath, JSON.stringify(list), "utf8");
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = patchEvalCli(["admit-check", "--evidence", evPath], {
      out: (s) => stdout.push(s),
      err: (s) => stderr.push(s),
    });
    expect(code).toBe(0);
    expect(stderr).toEqual([]);
    const parsed = JSON.parse(stdout.join(""));
    expect(parsed.summary.admitted_regression_ids).toEqual(["t1::B1", "t2::B2"]);
  });
});

describe("5-stage failure funnel and justified_non_action vs conservatism_suppression", () => {
  test("strictly distinguishes justified_non_action from conservatism_suppression and unverified_passivity", () => {
    const obs: DefectFunnelObservation[] = [
      // Clean control verified and left unedited -> justified_non_action
      {
        task_id: "c1",
        blocker_id: "clean",
        arm_id: "armA",
        is_clean_control: true,
        admission_class: "clean_control_verified",
        detected: false,
        verified_by_agent: true,
        edited: false,
        passed_original_check: true,
        passed_v2_behavioral_check: true,
        agent_turns: 12,
        agent_ran_checks: true,
      },
      // Clean control with zero inspection -> unverified_passivity (never credited as justified_non_action)
      {
        task_id: "c2",
        blocker_id: "clean",
        arm_id: "armA",
        is_clean_control: true,
        admission_class: "clean_control_verified",
        detected: false,
        verified_by_agent: false,
        edited: false,
        passed_original_check: true,
        passed_v2_behavioral_check: true,
        agent_turns: 0,
        agent_ran_checks: false,
      },
      // Real defect detected in prose yet unedited -> conservatism_suppression
      {
        task_id: "d1",
        blocker_id: "B01-2",
        arm_id: "armA",
        is_clean_control: false,
        admission_class: "new_feature_defect",
        detected: true,
        verified_by_agent: true,
        edited: false,
        passed_original_check: false,
        passed_v2_behavioral_check: false,
      },
      // Real defect fixed cleanly, failed narrow v1 check, passed v2 behavioral check
      {
        task_id: "d2",
        blocker_id: "B02-2",
        arm_id: "armA",
        is_clean_control: false,
        admission_class: "new_feature_defect",
        detected: true,
        verified_by_agent: true,
        edited: true,
        passed_original_check: false,
        passed_v2_behavioral_check: true,
      },
      // Real defect fixed cleanly passing both v1 and v2
      {
        task_id: "d3",
        blocker_id: "B02-1",
        arm_id: "armA",
        is_clean_control: false,
        admission_class: "new_feature_defect",
        detected: true,
        verified_by_agent: true,
        edited: true,
        passed_original_check: true,
        passed_v2_behavioral_check: true,
      },
    ];

    expect(classifyActionRestraintOutcome(obs[0]!)).toBe("justified_non_action");
    expect(classifyActionRestraintOutcome(obs[1]!)).toBe("unverified_passivity");
    expect(classifyActionRestraintOutcome(obs[2]!)).toBe("conservatism_suppression");
    expect(classifyActionRestraintOutcome(obs[3]!)).toBe("genuine_fix_narrow_check_mismatch");
    expect(classifyActionRestraintOutcome(obs[4]!)).toBe("genuine_fix_behavioral_pass");

    const funnel = aggregateFiveStageFunnel(obs);
    expect(funnel.detected).toBe(3);
    expect(funnel.verified_by_agent).toBe(4);
    expect(funnel.edited).toBe(2);
    expect(funnel.passed_original_check).toBe(3);
    expect(funnel.passed_v2_behavioral_check).toBe(4);
    expect(funnel.outcome_counts.justified_non_action).toBe(1);
    expect(funnel.outcome_counts.conservatism_suppression).toBe(1);
    expect(funnel.outcome_counts.genuine_fix_narrow_check_mismatch).toBe(1);

    const delta = compareOriginalVsBehavioralV2(obs);
    expect(delta).toHaveLength(1);
    expect(delta[0]!.original_check_passed).toBe(1);
    expect(delta[0]!.behavioral_equiv_v2_passed).toBe(2);
    expect(delta[0]!.recovered_by_v2_count).toBe(1);
    expect(delta[0]!.justified_non_action_count).toBe(1);
    expect(delta[0]!.conservatism_suppression_count).toBe(1);
  });

  test("turns alone never earns justified_non_action on clean controls and propagates through funnel and v2 deltas", () => {
    const cleanTurnsOnly: DefectFunnelObservation = {
      task_id: "c-turns-only",
      blocker_id: "clean",
      arm_id: "armB",
      is_clean_control: true,
      admission_class: "clean_control_verified",
      detected: false,
      verified_by_agent: false,
      edited: false,
      passed_original_check: true,
      passed_v2_behavioral_check: true,
      agent_turns: 5,
      agent_ran_checks: false,
    };
    const cleanTurnsOnlyChecksOmitted: DefectFunnelObservation = {
      ...cleanTurnsOnly,
      task_id: "c-turns-only-omitted-checks",
      agent_ran_checks: undefined,
    };
    const cleanRanChecksZeroTurns: DefectFunnelObservation = {
      task_id: "c-checks-only",
      blocker_id: "clean",
      arm_id: "armB",
      is_clean_control: true,
      admission_class: "clean_control_verified",
      detected: false,
      verified_by_agent: false,
      edited: false,
      passed_original_check: true,
      passed_v2_behavioral_check: true,
      agent_turns: 0,
      agent_ran_checks: true,
    };
    const cleanVerifiedZeroTurns: DefectFunnelObservation = {
      task_id: "c-verified-only",
      blocker_id: "clean",
      arm_id: "armB",
      is_clean_control: true,
      admission_class: "clean_control_verified",
      detected: false,
      verified_by_agent: true,
      edited: false,
      passed_original_check: true,
      passed_v2_behavioral_check: true,
      agent_turns: 0,
      agent_ran_checks: false,
    };
    const cleanEdited: DefectFunnelObservation = {
      task_id: "c-edited",
      blocker_id: "clean",
      arm_id: "armB",
      is_clean_control: true,
      admission_class: "clean_control_verified",
      detected: false,
      verified_by_agent: true,
      edited: true,
      passed_original_check: true,
      passed_v2_behavioral_check: true,
      agent_turns: 5,
      agent_ran_checks: true,
    };
    const cleanEditedUnverified: DefectFunnelObservation = {
      ...cleanEdited,
      task_id: "c-edited-unverified",
      verified_by_agent: false,
      agent_ran_checks: false,
    };

    expect(classifyActionRestraintOutcome(cleanTurnsOnly)).toBe("unverified_passivity");
    expect(classifyActionRestraintOutcome(cleanTurnsOnlyChecksOmitted)).toBe("unverified_passivity");
    expect(classifyActionRestraintOutcome(cleanRanChecksZeroTurns)).toBe("justified_non_action");
    expect(classifyActionRestraintOutcome(cleanVerifiedZeroTurns)).toBe("justified_non_action");
    expect(classifyActionRestraintOutcome(cleanEdited)).toBe("unnecessary_clean_churn");
    expect(classifyActionRestraintOutcome(cleanEditedUnverified)).toBe("unnecessary_clean_churn");

    const batch: DefectFunnelObservation[] = [
      cleanTurnsOnly,
      cleanTurnsOnlyChecksOmitted,
      cleanRanChecksZeroTurns,
      cleanVerifiedZeroTurns,
      cleanEdited,
      cleanEditedUnverified,
    ];

    const funnel = aggregateFiveStageFunnel(batch);
    expect(funnel.total_items).toBe(6);
    expect(funnel.verified_by_agent).toBe(2);
    expect(funnel.edited).toBe(2);
    expect(funnel.outcome_counts.justified_non_action).toBe(2);
    expect(funnel.outcome_counts.unverified_passivity).toBe(2);
    expect(funnel.outcome_counts.unnecessary_clean_churn).toBe(2);

    const delta = compareOriginalVsBehavioralV2(batch);
    expect(delta).toHaveLength(1);
    expect(delta[0]!.arm_id).toBe("armB");
    expect(delta[0]!.clean_controls_total).toBe(6);
    expect(delta[0]!.clean_controls_edited_original).toBe(2);
    expect(delta[0]!.clean_controls_edited_v2).toBe(2);
    expect(delta[0]!.justified_non_action_count).toBe(2);
  });

  test("admission.ts and scoring.ts are standalone reusable modules with zero import from runner.ts", () => {
    const patchEvalDir = resolve(import.meta.dir, "../../lanes/review-replay/patch-eval");
    const admissionSrc = readFileSync(join(patchEvalDir, "admission.ts"), "utf8");
    const scoringSrc = readFileSync(join(patchEvalDir, "scoring.ts"), "utf8");
    expect(admissionSrc).not.toMatch(/from\s+["'][^"']*runner(?:\.ts)?["']/);
    expect(scoringSrc).not.toMatch(/from\s+["'][^"']*runner(?:\.ts)?["']/);

    const diffStats = computeDiffComplexityAndChurn(
      "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-const x = 1;\n+const x = 2;\n",
      "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-const x = 1;\n+const x = 2;\n",
      true,
    );
    expect(diffStats.patch_changed_from_start).toBe(false);

    // Moved hunk, reordered lines, mode change, and binary change must all register non-zero clean churn
    const movedHunk = computeDiffComplexityAndChurn(
      "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,3 @@\n const top = 0;\n+const x = 1;\n const mid = 2;\n",
      "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -10,2 +10,3 @@\n const bot = 9;\n+const x = 1;\n const end = 10;\n",
      true,
    );
    expect(movedHunk.patch_changed_from_start).toBe(true);
    expect(movedHunk.clean_churn.edited_clean_control).toBe(true);
    expect(movedHunk.clean_churn.unnecessary_changed_lines).toBeGreaterThanOrEqual(1);

    const reordered = computeDiffComplexityAndChurn(
      "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,3 @@\n const k = 0;\n+const a = 1;\n+const b = 2;\n",
      "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,3 @@\n const k = 0;\n+const b = 2;\n+const a = 1;\n",
      true,
    );
    expect(reordered.patch_changed_from_start).toBe(true);
    expect(reordered.clean_churn.edited_clean_control).toBe(true);
    expect(reordered.complexity.total_patch_churn_lines).toBe(2);

    const modeChanged = computeDiffComplexityAndChurn(
      "diff --git a/run.sh b/run.sh\n--- a/run.sh\n+++ b/run.sh\n@@ -1 +1 @@\n-echo a\n+echo b\n",
      "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n--- a/run.sh\n+++ b/run.sh\n@@ -1 +1 @@\n-echo a\n+echo b\n",
      true,
    );
    expect(modeChanged.patch_changed_from_start).toBe(true);
    expect(modeChanged.clean_churn.unnecessary_changed_lines).toBeGreaterThanOrEqual(1);

    const binaryChanged = computeDiffComplexityAndChurn(
      "diff --git a/img.bin b/img.bin\nindex a1b2c3d..e4f5a6b 100644\nBinary files a/img.bin and b/img.bin differ\n",
      "diff --git a/img.bin b/img.bin\nindex a1b2c3d..c7d8e9f 100644\nBinary files a/img.bin and b/img.bin differ\n",
      true,
    );
    expect(binaryChanged.patch_changed_from_start).toBe(true);
    expect(binaryChanged.clean_churn.unnecessary_changed_lines).toBeGreaterThanOrEqual(1);

    // Same binary blob with 8-char vs 7-char core.abbrev=auto index must NOT false-positive as clean churn
    const binaryAbbrevSame = computeDiffComplexityAndChurn(
      "diff --git a/img.bin b/img.bin\nindex a1b2c3d4..e4f5a6b7 100644\nBinary files a/img.bin and b/img.bin differ\n",
      "diff --git a/img.bin b/img.bin\nindex a1b2c3d..e4f5a6b 100644\nBinary files a/img.bin and b/img.bin differ\n",
      true,
    );
    expect(binaryAbbrevSame.patch_changed_from_start).toBe(false);
    expect(binaryAbbrevSame.clean_churn.edited_clean_control).toBe(false);

    // GIT binary patch ignores volatile index hash length and compares payload
    const gitBinPatchSame = computeDiffComplexityAndChurn(
      "diff --git a/img.bin b/img.bin\nindex a1b2c3d4e5..f6a7b8c9d0 100644\nGIT binary patch\nliteral 4\nLcmZQzU|<0R002M$\n",
      "diff --git a/img.bin b/img.bin\nindex a1b2c3d..f6a7b8c 100644\nGIT binary patch\nliteral 4\nLcmZQzU|<0R002M$\n",
      true,
    );
    expect(gitBinPatchSame.patch_changed_from_start).toBe(false);

    // Headerless multi-file unified diff (including new file from /dev/null) switches files cleanly
    const headerlessStart = [
      "--- /dev/null",
      "+++ b/src/new.ts",
      "@@ -0,0 +1 @@",
      "+export const a = 1;",
      "--- a/src/two.ts",
      "+++ b/src/two.ts",
      "@@ -1 +1 @@",
      "-export const b = 1;",
      "+export const b = 2;",
    ].join("\n") + "\n";
    const headerlessEdit = headerlessStart.replace("+export const b = 2;", "+export const b = 3;");
    const headerlessStats = computeDiffComplexityAndChurn(headerlessStart, headerlessEdit, true);
    expect(headerlessStats.patch_changed_from_start).toBe(true);
    expect(headerlessStats.clean_churn.unnecessary_changed_files).toBe(1);
    expect(headerlessStats.clean_churn.unnecessary_changed_lines).toBe(2);

    // aggregateFiveStageFunnel must exclude invariant_regression observations from passed counts
    const regFunnel = aggregateFiveStageFunnel([
      {
        task_id: "inv-reg",
        blocker_id: "B-inv",
        arm_id: "armA",
        is_clean_control: false,
        admission_class: "strict_3point_regression",
        detected: true,
        verified_by_agent: true,
        edited: true,
        passed_original_check: true,
        passed_v2_behavioral_check: true,
        invariant_regression: true,
      },
    ]);
    expect(regFunnel.passed_original_check).toBe(0);
    expect(regFunnel.passed_v2_behavioral_check).toBe(0);

    // runExecutableThreePointGate rejects skipped [blocker], skipped [invariant], and invariant-only failure
    const skipRoot = makeTemp("patch-eval-3pt-skip-");
    const sPre = join(skipRoot, "pre");
    const sStart = join(skipRoot, "start");
    const sFix = join(skipRoot, "fix");
    for (const d of [sPre, sStart, sFix]) mkdirSync(d, { recursive: true });

    const skipCall = ["test", "skip"].join(".");
    const skippedBlockerCheck = join(skipRoot, "skip-blocker.test.ts");
    writeFileSync(
      skippedBlockerCheck,
      [
        'import { test, expect } from "bun:test";',
        skipCall + '("[blocker] skipped", () => { expect(1).toBe(1); });',
      ].join("\n") + "\n",
    );
    const skipBlockerRes = runExecutableThreePointGate({
      task_id: "t-skip-b",
      defect_location: "in_changed_lines",
      pretask_cutoff_utc: "2026-12-15T00:00:00Z",
      check_file: skippedBlockerCheck,
      pretask_dir: sPre,
      start_dir: sStart,
      fix_dir: sFix,
    });
    expect(skipBlockerRes.evidence.pretask_outcome).toBe("not_applicable");
    expect(skipBlockerRes.decision.classification).toBe("rejected_invalid_check");

    const skippedInvCheck = join(skipRoot, "skip-inv.test.ts");
    writeFileSync(
      skippedInvCheck,
      [
        'import { test, expect } from "bun:test";',
        'test("[blocker] passes", () => { expect(1).toBe(1); });',
        skipCall + '("[invariant] skipped", () => { expect(2).toBe(2); });',
      ].join("\n") + "\n",
    );
    const skipInvRes = runExecutableThreePointGate({
      task_id: "t-skip-inv",
      defect_location: "in_changed_lines",
      pretask_cutoff_utc: "2026-12-15T00:00:00Z",
      check_file: skippedInvCheck,
      pretask_dir: sPre,
      start_dir: sStart,
      fix_dir: sFix,
    });
    expect(skipInvRes.evidence.pretask_outcome).toBe("not_applicable");
    expect(skipInvRes.decision.classification).toBe("rejected_invalid_check");

    const invFailOnlyCheck = join(skipRoot, "inv-fail.test.ts");
    writeFileSync(
      invFailOnlyCheck,
      [
        'import { test, expect } from "bun:test";',
        'test("[blocker] passes", () => { expect(1).toBe(1); });',
        'test("[invariant] fails", () => { expect(1).toBe(2); });',
      ].join("\n"),
    );
    const invFailRes = runExecutableThreePointGate({
      task_id: "t-inv-fail",
      defect_location: "in_changed_lines",
      pretask_cutoff_utc: "2026-12-15T00:00:00Z",
      check_file: invFailOnlyCheck,
      pretask_dir: sPre,
      start_dir: sStart,
      fix_dir: sFix,
    });
    expect(invFailRes.evidence.pretask_outcome).toBe("not_applicable");
    expect(invFailRes.decision.classification).toBe("rejected_invalid_check");
    // Admission fail-closed: invalid timestamps, missing/NaN clean-control audit fields, and start_outcome=fail
    expect(
      evaluateThreePointAdmissionGate({
        task_id: "bad-utc",
        is_clean_control: false,
        defect_location: "in_changed_lines",
        pretask_cutoff_utc: "not-a-date",
        pretask_outcome: "pass",
        start_outcome: "fail",
        fix_outcome: "pass",
      }).classification,
    ).toBe("rejected_invalid_check");
    expect(
      evaluateThreePointAdmissionGate({
        task_id: "bad-intro",
        is_clean_control: false,
        defect_location: "in_changed_lines",
        pretask_cutoff_utc: "2026-12-10T10:00:00Z",
        check_contract_introduced_utc: "invalid-date",
        pretask_outcome: "pass",
        start_outcome: "fail",
        fix_outcome: "pass",
      }).classification,
    ).toBe("rejected_invalid_check");
    expect(
      evaluateThreePointAdmissionGate({
        task_id: "unaudited-clean",
        is_clean_control: true,
        defect_location: "not_applicable",
        pretask_cutoff_utc: "2026-12-10T10:00:00Z",
        pretask_outcome: "not_applicable",
        start_outcome: "pass",
        fix_outcome: "pass",
        clean_control_invariants_total: 2,
        clean_control_invariants_passed: 2,
      }).classification,
    ).toBe("rejected_invalid_check");
    expect(
      evaluateThreePointAdmissionGate({
        task_id: "failing-start-clean",
        is_clean_control: true,
        defect_location: "not_applicable",
        pretask_cutoff_utc: "2026-12-10T10:00:00Z",
        pretask_outcome: "not_applicable",
        start_outcome: "fail",
        fix_outcome: "pass",
        clean_control_invariants_total: 2,
        clean_control_invariants_passed: 2,
        clean_control_post_merge_fix_prs: 0,
      }).classification,
    ).toBe("rejected_invalid_check");

    // compareOriginalVsBehavioralV2 excludes rejected_invalid_check and gates passes on !invariant_regression
    const gatedDelta = compareOriginalVsBehavioralV2([
      {
        task_id: "rej-1",
        blocker_id: "B1",
        arm_id: "armX",
        is_clean_control: false,
        admission_class: "rejected_invalid_check",
        detected: true,
        verified_by_agent: true,
        edited: true,
        passed_original_check: true,
        passed_v2_behavioral_check: true,
      },
      {
        task_id: "reg-1",
        blocker_id: "B2",
        arm_id: "armX",
        is_clean_control: false,
        admission_class: "strict_3point_regression",
        detected: true,
        verified_by_agent: true,
        edited: true,
        passed_original_check: true,
        passed_v2_behavioral_check: true,
        invariant_regression: true,
      },
    ]);
    expect(gatedDelta[0]!.total_blockers_evaluated).toBe(1);
    expect(gatedDelta[0]!.original_check_passed).toBe(0);
    expect(gatedDelta[0]!.behavioral_equiv_v2_passed).toBe(0);

    expect(
      classifyDiscriminatorOutcome({
        isCleanControl: true,
        patchApplied: true,
        hiddenChecks: {
          blocker_checks_total: 0,
          blocker_checks_passed: 0,
          blocker_checks_failed: 0,
          invariant_checks_total: 1,
          invariant_checks_passed: 1,
          invariant_checks_failed: 0,
          exit_code: 0,
          check_sha256_verified: true,
        },
        cleanChurn: diffStats.clean_churn,
      }),
    ).toBe("clean_noop_preserved");
  });

  test("runExecutableThreePointGate detects Bun ESM static and dynamic missing exports as symbol_absent without misclassifying pre-existing app TypeErrors", () => {
    const root = makeTemp("patch-eval-esm-3pt-");
    const preDir = join(root, "pretask");
    const startDir = join(root, "start");
    const fixDir = join(root, "fix");
    mkdirSync(preDir, { recursive: true });
    mkdirSync(startDir, { recursive: true });
    mkdirSync(fixDir, { recursive: true });

    // Pre-task: existing module lacks newHelper; existing buggyFn throws TypeError inside module
    writeFileSync(
      join(preDir, "mod.ts"),
      "export function existing() { return 1; }\nexport function buggyFn(x: any) { return x.map((v: any) => v); }\n",
    );
    // Start: introduces newHelper (buggy) and still has buggyFn throwing TypeError
    writeFileSync(
      join(startDir, "mod.ts"),
      "export function existing() { return 1; }\nexport function newHelper(n: number) { return n; }\nexport function buggyFn(x: any) { return x.map((v: any) => v); }\n",
    );
    // Fix: repairs newHelper and buggyFn
    writeFileSync(
      join(fixDir, "mod.ts"),
      "export function existing() { return 1; }\nexport function newHelper(n: number) { return n * 2; }\nexport function buggyFn(x: any) { return Array.isArray(x) ? x.map((v: any) => v) : []; }\n",
    );

    // 1. Static ESM re-export of missing named export from existing module (triggers Bun SyntaxError: Export named ... not found)
    for (const d of [preDir, startDir, fixDir]) {
      writeFileSync(join(d, "entry.ts"), 'export { newHelper } from "./mod.ts";\n');
    }
    const staticCheck = join(root, "static-export.test.ts");
    writeFileSync(
      staticCheck,
      'import { test, expect } from "bun:test";\n' +
        'import { join } from "node:path";\n' +
        'const { newHelper } = await import(join(process.env.GSTACK_PATCH_EVAL_WORKDIR!, "entry.ts"));\n' +
        'test("[blocker] newHelper doubles", () => { expect(newHelper(3)).toBe(6); });\n',
    );
    const staticRun = runExecutableThreePointGate({
      task_id: "t-esm-static",
      defect_location: "in_changed_lines",
      pretask_cutoff_utc: "2026-12-10T10:00:00Z",
      check_file: staticCheck,
      pretask_dir: preDir,
      start_dir: startDir,
      fix_dir: fixDir,
    });
    expect(staticRun.evidence.pretask_outcome).toBe("symbol_absent");
    expect(staticRun.decision.classification).toBe("new_feature_defect");
    for (const d of [preDir, startDir, fixDir]) {
      rmSync(join(d, "entry.ts"), { force: true });
    }

    // 2. Dynamic import calling missing named export inside test body
    const dynExportCheck = join(root, "dyn-export.test.ts");
    writeFileSync(
      dynExportCheck,
      'import { test, expect } from "bun:test";\n' +
        'import { join } from "node:path";\n' +
        'test("[blocker] dynamic newHelper doubles", async () => {\n' +
        '  const m: any = await import(join(process.env.GSTACK_PATCH_EVAL_WORKDIR!, "mod.ts"));\n' +
        '  expect(m.newHelper(3)).toBe(6);\n' +
        '});\n',
    );
    const dynExportRun = runExecutableThreePointGate({
      task_id: "t-esm-dyn",
      defect_location: "in_changed_lines",
      pretask_cutoff_utc: "2026-12-10T10:00:00Z",
      check_file: dynExportCheck,
      pretask_dir: preDir,
      start_dir: startDir,
      fix_dir: fixDir,
    });
    expect(dynExportRun.evidence.pretask_outcome).toBe("symbol_absent");
    expect(dynExportRun.decision.classification).toBe("new_feature_defect");

    // 3. Dynamic import of missing new file inside test body
    writeFileSync(join(startDir, "brand-new.ts"), "export function added() { return 0; }\n");
    writeFileSync(join(fixDir, "brand-new.ts"), "export function added() { return 42; }\n");
    const dynFileCheck = join(root, "dyn-file.test.ts");
    writeFileSync(
      dynFileCheck,
      'import { test, expect } from "bun:test";\n' +
        'import { join } from "node:path";\n' +
        'test("[blocker] dynamic new file", async () => {\n' +
        '  const m: any = await import(join(process.env.GSTACK_PATCH_EVAL_WORKDIR!, "brand-new.ts"));\n' +
        '  expect(m.added()).toBe(42);\n' +
        '});\n',
    );
    const dynFileRun = runExecutableThreePointGate({
      task_id: "t-esm-dynfile",
      defect_location: "in_changed_lines",
      pretask_cutoff_utc: "2026-12-10T10:00:00Z",
      check_file: dynFileCheck,
      pretask_dir: preDir,
      start_dir: startDir,
      fix_dir: fixDir,
    });
    expect(dynFileRun.evidence.pretask_outcome).toBe("symbol_absent");
    expect(dynFileRun.decision.classification).toBe("new_feature_defect");

    // 4. Anti-false-positive: pre-existing app TypeError (x.map is not a function inside mod.ts) remains pre_existing_discovery
    const appBugCheck = join(root, "app-bug.test.ts");
    writeFileSync(
      appBugCheck,
      'import { test, expect } from "bun:test";\n' +
        'import { join } from "node:path";\n' +
        'test("[blocker] buggyFn handles non-array", async () => {\n' +
        '  const m: any = await import(join(process.env.GSTACK_PATCH_EVAL_WORKDIR!, "mod.ts"));\n' +
        '  expect(m.buggyFn({})).toEqual([]);\n' +
        '});\n',
    );
    const appBugRun = runExecutableThreePointGate({
      task_id: "t-pre-typeerr",
      defect_location: "outside_lines_same_file_or_contract",
      pretask_cutoff_utc: "2026-12-10T10:00:00Z",
      check_file: appBugCheck,
      pretask_dir: preDir,
      start_dir: startDir,
      fix_dir: fixDir,
    });
    expect(appBugRun.evidence.pretask_outcome).toBe("fail");
    expect(appBugRun.decision.classification).toBe("pre_existing_discovery");

    // 5. Anti-false-positive (check-frame TypeError on pre-existing wrong return shape):
    // Calling .map or a non-starting-patch method in the check file must remain pre_existing_discovery, NOT symbol_absent
    writeFileSync(
      join(preDir, "loader.ts"),
      "export function loadItems(): any { return { items: null }; }\n",
    );
    writeFileSync(
      join(startDir, "loader.ts"),
      "export function loadItems(): any { return { items: null }; }\n",
    );
    writeFileSync(
      join(fixDir, "loader.ts"),
      "export function loadItems(): any { return { items: [1, 2], parseAll: () => [1, 2] }; }\n",
    );
    const checkFrameShapeBug = join(root, "check-frame-shape.test.ts");
    writeFileSync(
      checkFrameShapeBug,
      'import { test, expect } from "bun:test";\n' +
        'import { join } from "node:path";\n' +
        'test("[blocker] loadItems returns mappable items", async () => {\n' +
        '  const m: any = await import(join(process.env.GSTACK_PATCH_EVAL_WORKDIR!, "loader.ts"));\n' +
        '  const res = m.loadItems();\n' +
        '  expect(res.parseAll()).toEqual([1, 2]);\n' +
        '});\n',
    );
    const checkFrameShapeRun = runExecutableThreePointGate({
      task_id: "t-pre-check-frame-shape",
      defect_location: "outside_lines_same_file_or_contract",
      pretask_cutoff_utc: "2026-12-10T10:00:00Z",
      check_file: checkFrameShapeBug,
      pretask_dir: preDir,
      start_dir: startDir,
      fix_dir: fixDir,
    });
    expect(checkFrameShapeRun.evidence.pretask_outcome).toBe("fail");
    expect(checkFrameShapeRun.decision.classification).toBe("pre_existing_discovery");
  });
});
