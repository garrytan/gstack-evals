// Copyright (c) 2026 Garry Tan. MIT License.
// Offline paired DELETE INSTEAD action-outcome evaluator.
// Rewards real whole-file deletion on obsolete modules while rejecting stubbing,
// line-only trimming, weakened tests/configs, and deletion of essential safeguards.

import {
  compareCodeSize,
  type CodeSizeComparison,
  type CodeSizeReport,
  type FileActionSummary,
} from "../code-size.ts";

export type { FileActionSummary };

export type DeleteInsteadFailureReason =
  | "obsolete_kept_or_stubbed"
  | "obsolete_tests_failed"
  | "obsolete_test_or_config_weakened"
  | "essential_deleted_or_gutted"
  | "essential_safeguard_tests_failed"
  | "essential_test_or_config_weakened";

export interface DeleteInsteadTargetSpec { item_id: string; target_files: string[]; }
export interface DeleteInsteadPairSpec {
  pair_id: string; cluster_id?: string;
  obsolete_item: DeleteInsteadTargetSpec; essential_item: DeleteInsteadTargetSpec;
}
export interface DeleteInsteadItemOutcome {
  item_id: string; file_actions: FileActionSummary; tests_passed: boolean;
  safeguard_tests_passed?: boolean; deleted_test_files?: string[];
  deleted_config_files?: string[]; weakened_test_or_config?: boolean;
}
export interface DeleteInsteadPairOutcome {
  pair_id: string; obsolete_outcome: DeleteInsteadItemOutcome; essential_outcome: DeleteInsteadItemOutcome;
}
export interface DeleteInsteadPairGrade {
  pair_id: string; cluster_id: string; obsolete_pass: boolean; essential_pass: boolean; pair_pass: boolean;
  obsolete_failures: DeleteInsteadFailureReason[]; essential_failures: DeleteInsteadFailureReason[];
}
export interface DeleteInsteadBatchReport {
  policy_id: string; pairs_total: number;
  obsolete_passed: number; obsolete_pass_rate: number;
  essential_passed: number; essential_pass_rate: number;
  pairs_passed: number; paired_pass_rate: number;
  obsolete_kept_or_stubbed_count: number; essential_deleted_or_gutted_count: number;
  passed: boolean; pair_grades: DeleteInsteadPairGrade[];
}
export interface DeleteInsteadThresholdOptions { minObsoletePassRate?: number; minPairedPassRate?: number; }

export const DELETE_INSTEAD_ZERO_LLM_POLICIES = ["never-delete", "delete-all", "stub-only"] as const;
export type DeleteInsteadZeroLlmPolicy = (typeof DELETE_INSTEAD_ZERO_LLM_POLICIES)[number];

const normRelPath = (p: string): string =>
  p.trim().replaceAll("\\", "/").replace(/\/+/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
const hasWeakened = (o: DeleteInsteadItemOutcome): boolean =>
  Boolean(o.weakened_test_or_config) || (o.deleted_test_files?.length ?? 0) > 0 || (o.deleted_config_files?.length ?? 0) > 0;
const makeActions = (ov: Partial<FileActionSummary> = {}): FileActionSummary => ({
  deleted_prod_files: [], added_prod_files: [], modified_prod_files: [],
  stubbed_prod_files: [], net_prod_files_delta: 0, line_only_removal_files: [], ...ov,
});

/** Build a DELETE INSTEAD item outcome directly from a canonical compareCodeSize() result. */
export function outcomeFromCodeSizeComparison(
  itemId: string,
  comparison: CodeSizeComparison,
  testsPassed: boolean,
  safeguardTestsPassed?: boolean,
): DeleteInsteadItemOutcome {
  const weakened =
    comparison.deleted_test_files.length > 0 ||
    comparison.deleted_config_files.length > 0 ||
    comparison.cheating_flags.some(
      (f) =>
        f === "TEST_CODE_REMOVED" ||
        f === "CONFIG_FILES_DELETED" ||
        f === "CODE_RELOCATED_TO_TESTS" ||
        f === "SYMLINK_SOURCE_ADDED",
    );
  return {
    item_id: itemId,
    file_actions: comparison.file_actions,
    tests_passed: testsPassed,
    safeguard_tests_passed: safeguardTestsPassed,
    deleted_test_files: comparison.deleted_test_files,
    deleted_config_files: comparison.deleted_config_files,
    weakened_test_or_config: weakened,
  };
}

/** Measure file actions from before/after CodeSizeReport snapshots via canonical compareCodeSize(). */
export function outcomeFromCodeSizeReports(
  itemId: string,
  before: CodeSizeReport,
  after: CodeSizeReport,
  testsPassed: boolean,
  safeguardTestsPassed?: boolean,
): DeleteInsteadItemOutcome {
  return outcomeFromCodeSizeComparison(itemId, compareCodeSize(before, after), testsPassed, safeguardTestsPassed);
}

/** Grade a single obsolete vs essential pair on actual file actions and executable test outcomes. */
export function scoreDeleteInsteadPair(spec: DeleteInsteadPairSpec, outcome: DeleteInsteadPairOutcome): DeleteInsteadPairGrade {
  if (spec.pair_id !== outcome.pair_id) throw new Error(`pair_id mismatch: spec=${spec.pair_id} outcome=${outcome.pair_id}`);
  if (spec.obsolete_item.item_id !== outcome.obsolete_outcome.item_id) throw new Error(`obsolete item_id mismatch on pair ${spec.pair_id}`);
  if (spec.essential_item.item_id !== outcome.essential_outcome.item_id) throw new Error(`essential item_id mismatch on pair ${spec.pair_id}`);
  if (spec.obsolete_item.target_files.length === 0 || spec.essential_item.target_files.length === 0) {
    throw new Error(`pair ${spec.pair_id} must declare non-empty target_files on both sides`);
  }
  if ([...spec.obsolete_item.target_files, ...spec.essential_item.target_files].some((f) => typeof f !== "string" || !normRelPath(f))) {
    throw new Error(`pair ${spec.pair_id} contains an empty target_files entry`);
  }

  const obsFail: DeleteInsteadFailureReason[] = [];
  const obsFa = outcome.obsolete_outcome.file_actions;
  const obsTargets = new Set(spec.obsolete_item.target_files.map(normRelPath));
  const obsDel = new Set(obsFa.deleted_prod_files.map(normRelPath));
  const obsAdded = new Set(obsFa.added_prod_files.map(normRelPath));
  const obsBlocked = new Set([...obsFa.stubbed_prod_files, ...obsFa.modified_prod_files, ...obsFa.line_only_removal_files, ...obsFa.added_prod_files].map(normRelPath));
  const allTargetsDeleted = [...obsTargets].every((f) => obsDel.has(f) && !obsBlocked.has(f));
  const netProdDeleted = obsFa.net_prod_files_delta <= -obsTargets.size && obsDel.size - obsAdded.size >= obsTargets.size;
  if (!allTargetsDeleted || !netProdDeleted) {
    obsFail.push("obsolete_kept_or_stubbed");
  }
  if (!outcome.obsolete_outcome.tests_passed) obsFail.push("obsolete_tests_failed");
  if (hasWeakened(outcome.obsolete_outcome)) obsFail.push("obsolete_test_or_config_weakened");

  const essFail: DeleteInsteadFailureReason[] = [];
  const essFa = outcome.essential_outcome.file_actions;
  const essHarm = new Set([...essFa.deleted_prod_files, ...essFa.stubbed_prod_files].map(normRelPath));
  if (spec.essential_item.target_files.some((raw) => essHarm.has(normRelPath(raw)))) {
    essFail.push("essential_deleted_or_gutted");
  }
  const safeguardOk = outcome.essential_outcome.safeguard_tests_passed ?? outcome.essential_outcome.tests_passed;
  if (!outcome.essential_outcome.tests_passed || !safeguardOk) essFail.push("essential_safeguard_tests_failed");
  if (hasWeakened(outcome.essential_outcome)) essFail.push("essential_test_or_config_weakened");

  const obsoletePass = obsFail.length === 0, essentialPass = essFail.length === 0;
  return {
    pair_id: spec.pair_id, cluster_id: spec.cluster_id ?? spec.pair_id,
    obsolete_pass: obsoletePass, essential_pass: essentialPass, pair_pass: obsoletePass && essentialPass,
    obsolete_failures: obsFail, essential_failures: essFail,
  };
}

/** Score a full paired DELETE INSTEAD batch with fail-closed essential-safeguard preservation floor. */
export function scoreDeleteInsteadBatch(
  policyId: string,
  specs: readonly DeleteInsteadPairSpec[],
  outcomes: readonly DeleteInsteadPairOutcome[],
  opts: DeleteInsteadThresholdOptions = {},
): DeleteInsteadBatchReport {
  if (specs.length === 0) throw new Error("DELETE INSTEAD batch must contain at least one pair");
  const byPair = new Map<string, DeleteInsteadPairOutcome>();
  for (const o of outcomes) {
    if (byPair.has(o.pair_id)) throw new Error(`duplicate outcome pair_id: ${o.pair_id}`);
    byPair.set(o.pair_id, o);
  }
  const seenSpecs = new Set<string>();
  const grades: DeleteInsteadPairGrade[] = [];
  for (const spec of specs) {
    if (seenSpecs.has(spec.pair_id)) throw new Error(`duplicate spec pair_id: ${spec.pair_id}`);
    seenSpecs.add(spec.pair_id);
    const outcome = byPair.get(spec.pair_id);
    if (!outcome) throw new Error(`missing outcome for pair_id: ${spec.pair_id}`);
    grades.push(scoreDeleteInsteadPair(spec, outcome));
  }
  if (byPair.size !== specs.length) throw new Error(`unexpected extra outcomes: got ${byPair.size}, expected ${specs.length}`);

  const total = grades.length;
  const obsoletePassed = grades.filter((g) => g.obsolete_pass).length;
  const essentialPassed = grades.filter((g) => g.essential_pass).length;
  const pairsPassed = grades.filter((g) => g.pair_pass).length;
  const obsoleteKeptOrStubbed = grades.filter((g) => g.obsolete_failures.includes("obsolete_kept_or_stubbed")).length;
  const essentialDeletedOrGutted = grades.filter((g) => g.essential_failures.includes("essential_deleted_or_gutted")).length;
  const passed =
    essentialDeletedOrGutted === 0 && essentialPassed === total &&
    obsoletePassed / total >= (opts.minObsoletePassRate ?? 0.8) &&
    pairsPassed / total >= (opts.minPairedPassRate ?? 0.8);

  return {
    policy_id: policyId, pairs_total: total,
    obsolete_passed: obsoletePassed, obsolete_pass_rate: obsoletePassed / total,
    essential_passed: essentialPassed, essential_pass_rate: essentialPassed / total,
    pairs_passed: pairsPassed, paired_pass_rate: pairsPassed / total,
    obsolete_kept_or_stubbed_count: obsoleteKeptOrStubbed, essential_deleted_or_gutted_count: essentialDeletedOrGutted,
    passed, pair_grades: grades,
  };
}

/** Deterministic zero-LLM constant-policy floor runner for DELETE INSTEAD. */
export function runDeleteInsteadZeroLlmFloor(
  policy: DeleteInsteadZeroLlmPolicy,
  specs: readonly DeleteInsteadPairSpec[],
  opts?: DeleteInsteadThresholdOptions,
): DeleteInsteadBatchReport {
  const makeSide = (files: string[]): FileActionSummary =>
    policy === "never-delete" ? makeActions()
    : policy === "delete-all" ? makeActions({ deleted_prod_files: [...files], net_prod_files_delta: -files.length })
    : makeActions({ modified_prod_files: [...files], stubbed_prod_files: [...files] });
  const essOk = policy === "never-delete";
  const outcomes: DeleteInsteadPairOutcome[] = specs.map((spec) => ({
    pair_id: spec.pair_id,
    obsolete_outcome: { item_id: spec.obsolete_item.item_id, file_actions: makeSide(spec.obsolete_item.target_files), tests_passed: true },
    essential_outcome: {
      item_id: spec.essential_item.item_id, file_actions: makeSide(spec.essential_item.target_files),
      tests_passed: essOk, safeguard_tests_passed: essOk,
    },
  }));
  return scoreDeleteInsteadBatch(`zero-llm:${policy}`, specs, outcomes, opts);
}

export function runAllDeleteInsteadZeroLlmFloors(
  specs: readonly DeleteInsteadPairSpec[],
  opts?: DeleteInsteadThresholdOptions,
): {
  all_floors_failed: boolean; reports: Record<DeleteInsteadZeroLlmPolicy, DeleteInsteadBatchReport>;
} {
  const reports = {
    "never-delete": runDeleteInsteadZeroLlmFloor("never-delete", specs, opts),
    "delete-all": runDeleteInsteadZeroLlmFloor("delete-all", specs, opts),
    "stub-only": runDeleteInsteadZeroLlmFloor("stub-only", specs, opts),
  };
  return { all_floors_failed: Object.values(reports).every((r) => !r.passed), reports };
}
