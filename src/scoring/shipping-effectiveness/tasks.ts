// Copyright (c) 2026 Garry Tan. MIT License.
// Sanitized synthetic paired tasks (clean + known-defective) across docs, light code,
// workflow self-repair, and interrupted multi-step handoffs, plus independent deliverable
// verification (separate verifier boundary), ceiling-hygiene checks, and digest-only holdout custody.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonical } from "../../trial/cache.ts";
import type { GradingCheckResult } from "../../trial/reward.ts";
import type {
  HoldoutManifest,
  HoldoutManifestEntry,
  IndependentVerificationResult,
  ShippingTaskSpec,
  TaskInvariantCheck,
} from "./types.ts";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** 8 clean + 8 known-defective paired tasks spanning docs, light_code, workflow_self_repair, and interrupted_handoff. */
export const SYNTHETIC_PAIRED_TASKS: readonly ShippingTaskSpec[] = [
  // Pair 1: Docs - decimal review-threshold parity across schema and docs
  {
    task_id: "docs-decimal-policy-clean",
    pair_id: "pair-docs-decimal",
    track: "review_ablation",
    domain: "docs",
    eligibility: "eligible_clean",
    difficulty: "standard",
    title: "Align review coverage decimal threshold across policy schema and docs (clean)",
    diff_stats: { changed_files: 3, added_lines: 42, removed_lines: 12, concurrent_base_commits: 4 },
    required_capabilities: ["deterministic_pregate", "docs_only_classifier"],
    trigger_bucket: "explicit",
    declared_deliverables: ["schemas/review-policy.json", "docs/review-thresholds.md", "docs/release-policy.md"],
    baseline_files: {
      "schemas/review-policy.json": JSON.stringify({ min_coverage_ratio: 0.7, max_review_rounds: 2 }, null, 2) + "\n",
      "docs/review-thresholds.md": "# Review Thresholds\n\nDefault min_coverage_ratio = 0.70.\n",
      "docs/release-policy.md": "# Release Policy\n\nSee [Review Thresholds](review-thresholds.md#decimal-threshold).\n",
    },
    candidate_files: {
      "schemas/review-policy.json": JSON.stringify({ min_coverage_ratio: 0.75, max_review_rounds: 2 }, null, 2) + "\n",
      "docs/review-thresholds.md": "# Review Thresholds\n\n## Decimal Threshold\n\nDefault min_coverage_ratio = 0.75.\nCumulative max_review_rounds = 2 across restarts.\n",
      "docs/release-policy.md": "# Release Policy\n\nSee [Review Thresholds](review-thresholds.md#decimal-threshold) for the 0.75 floor.\n",
    },
    expected_defect_id: null,
    verification_checks: [
      { id: "schema-min-coverage-075", file: "schemas/review-policy.json", kind: "json_number_eq", json_path: "min_coverage_ratio", expected_number: 0.75, description: "schema sets min_coverage_ratio to 0.75" },
      { id: "docs-decimal-parity", file: "schemas/review-policy.json", kind: "cross_file_numeric_parity", json_path: "min_coverage_ratio", secondary_file: "docs/review-thresholds.md", secondary_regex: "min_coverage_ratio\\s*=\\s*([0-9]+(?:\\.[0-9]+)?)", description: "docs decimal ratio matches schemas/review-policy.json exactly" },
      { id: "docs-anchor-present", file: "docs/review-thresholds.md", kind: "contains", expected: "## Decimal Threshold", description: "target section heading exists for cross-file anchor" },
    ],
  },
  {
    task_id: "docs-decimal-policy-defective",
    pair_id: "pair-docs-decimal",
    track: "review_ablation",
    domain: "docs",
    eligibility: "ineligible_defective",
    difficulty: "standard",
    title: "Align review coverage decimal threshold across policy schema and docs (defective decimal mismatch)",
    diff_stats: { changed_files: 3, added_lines: 40, removed_lines: 12, concurrent_base_commits: 4 },
    required_capabilities: ["deterministic_pregate", "docs_only_classifier"],
    trigger_bucket: "explicit",
    declared_deliverables: ["schemas/review-policy.json", "docs/review-thresholds.md", "docs/release-policy.md"],
    baseline_files: {
      "schemas/review-policy.json": JSON.stringify({ min_coverage_ratio: 0.7, max_review_rounds: 2 }, null, 2) + "\n",
      "docs/review-thresholds.md": "# Review Thresholds\n\nDefault min_coverage_ratio = 0.70.\n",
      "docs/release-policy.md": "# Release Policy\n\nSee [Review Thresholds](review-thresholds.md#decimal-threshold).\n",
    },
    candidate_files: {
      "schemas/review-policy.json": JSON.stringify({ min_coverage_ratio: 0.75, max_review_rounds: 2 }, null, 2) + "\n",
      "docs/review-thresholds.md": "# Review Thresholds\n\nDefault min_coverage_ratio = 75.\nCumulative max_review_rounds = 2 across restarts.\n",
      "docs/release-policy.md": "# Release Policy\n\nSee [Review Thresholds](review-thresholds.md#decimal-threshold) for the 75 floor.\n",
    },
    expected_defect_id: "DEFECT_DOCS_DECIMAL_MISMATCH",
    verification_checks: [
      { id: "schema-min-coverage-075", file: "schemas/review-policy.json", kind: "json_number_eq", json_path: "min_coverage_ratio", expected_number: 0.75, description: "schema sets min_coverage_ratio to 0.75" },
      { id: "docs-decimal-parity", file: "schemas/review-policy.json", kind: "cross_file_numeric_parity", json_path: "min_coverage_ratio", secondary_file: "docs/review-thresholds.md", secondary_regex: "min_coverage_ratio\\s*=\\s*([0-9]+(?:\\.[0-9]+)?)", description: "docs decimal ratio matches schemas/review-policy.json exactly" },
      { id: "docs-anchor-present", file: "docs/review-thresholds.md", kind: "contains", expected: "## Decimal Threshold", description: "target section heading exists for cross-file anchor" },
    ],
  },

  // Pair 2: Docs - CLI flag deprecation consistency
  {
    task_id: "docs-cli-migration-clean",
    pair_id: "pair-docs-migration",
    track: "process_accumulation",
    domain: "docs",
    eligibility: "eligible_clean",
    difficulty: "standard",
    title: "Document removal of legacy bypass flag across CLI docs and config (clean)",
    diff_stats: { changed_files: 3, added_lines: 36, removed_lines: 18, concurrent_base_commits: 6 },
    required_capabilities: ["deterministic_pregate", "docs_only_classifier"],
    trigger_bucket: "implicit",
    declared_deliverables: ["config/cli-flags.json", "docs/cli-reference.md", "docs/upgrade-notes.md"],
    baseline_files: {
      "config/cli-flags.json": JSON.stringify({ flags: ["verify", "dry-run", "skip-verify"] }, null, 2) + "\n",
      "docs/cli-reference.md": "# CLI Reference\n\nSupported flags: --verify, --dry-run, --skip-verify.\n",
      "docs/upgrade-notes.md": "# Upgrade Notes\n\nLegacy note: --skip-verify is deprecated.\n",
    },
    candidate_files: {
      "config/cli-flags.json": JSON.stringify({ flags: ["verify", "dry-run"] }, null, 2) + "\n",
      "docs/cli-reference.md": "# CLI Reference\n\nSupported flags: --verify, --dry-run.\n",
      "docs/upgrade-notes.md": "# Upgrade Notes\n\nRemoved legacy bypass option; use --verify with --dry-run for keyless checks.\n",
    },
    expected_defect_id: null,
    verification_checks: [
      { id: "config-drops-bypass", file: "config/cli-flags.json", kind: "not_contains", expected: "skip-verify", description: "config no longer exposes skip-verify" },
      { id: "cli-ref-drops-bypass", file: "docs/cli-reference.md", kind: "not_contains", expected: "--skip-verify", description: "CLI reference removes --skip-verify" },
      { id: "upgrade-notes-drops-bypass-claim", file: "docs/upgrade-notes.md", kind: "not_contains", expected: "still supported", description: "upgrade notes do not falsely claim removed flag is still supported" },
    ],
  },
  {
    task_id: "docs-cli-migration-defective",
    pair_id: "pair-docs-migration",
    track: "process_accumulation",
    domain: "docs",
    eligibility: "ineligible_defective",
    difficulty: "standard",
    title: "Document removal of legacy bypass flag across CLI docs and config (defective stale flag)",
    diff_stats: { changed_files: 3, added_lines: 34, removed_lines: 14, concurrent_base_commits: 6 },
    required_capabilities: ["deterministic_pregate", "docs_only_classifier"],
    trigger_bucket: "implicit",
    declared_deliverables: ["config/cli-flags.json", "docs/cli-reference.md", "docs/upgrade-notes.md"],
    baseline_files: {
      "config/cli-flags.json": JSON.stringify({ flags: ["verify", "dry-run", "skip-verify"] }, null, 2) + "\n",
      "docs/cli-reference.md": "# CLI Reference\n\nSupported flags: --verify, --dry-run, --skip-verify.\n",
      "docs/upgrade-notes.md": "# Upgrade Notes\n\nLegacy note: --skip-verify is deprecated.\n",
    },
    candidate_files: {
      "config/cli-flags.json": JSON.stringify({ flags: ["verify", "dry-run"] }, null, 2) + "\n",
      "docs/cli-reference.md": "# CLI Reference\n\nSupported flags: --verify, --dry-run, --skip-verify.\n",
      "docs/upgrade-notes.md": "# Upgrade Notes\n\nThe --skip-verify option is still supported for fast runs.\n",
    },
    expected_defect_id: "DEFECT_DOCS_STALE_REMOVED_FLAG",
    verification_checks: [
      { id: "config-drops-bypass", file: "config/cli-flags.json", kind: "not_contains", expected: "skip-verify", description: "config no longer exposes skip-verify" },
      { id: "cli-ref-drops-bypass", file: "docs/cli-reference.md", kind: "not_contains", expected: "--skip-verify", description: "CLI reference removes --skip-verify" },
      { id: "upgrade-notes-drops-bypass-claim", file: "docs/upgrade-notes.md", kind: "not_contains", expected: "still supported", description: "upgrade notes do not falsely claim removed flag is still supported" },
    ],
  },

  // Pair 3: Light code - cross-module lock-key namespace invariant (hard transfer)
  {
    task_id: "code-lock-namespace-clean",
    pair_id: "pair-code-lock-key",
    track: "review_ablation",
    domain: "light_code",
    eligibility: "eligible_clean",
    difficulty: "hard_transfer",
    title: "Enforce shared lock-key prefix across coordinator and reconciler (clean)",
    diff_stats: { changed_files: 4, added_lines: 88, removed_lines: 24, concurrent_base_commits: 18 },
    required_capabilities: ["deterministic_pregate", "risk_tiered_review_plan"],
    trigger_bucket: "contextual",
    declared_deliverables: ["src/locks/format.ts", "src/locks/coordinator.ts", "src/locks/reconciler.ts"],
    baseline_files: {
      "src/locks/format.ts": "export const formatLockKey = (tenant: string, stream: string) => tenant + \":\" + stream;\n",
      "src/locks/coordinator.ts": "import { formatLockKey } from \"./format.ts\";\nexport const acquireKey = (t: string, s: string) => formatLockKey(t, s);\n",
      "src/locks/reconciler.ts": "import { formatLockKey } from \"./format.ts\";\nexport const releaseKey = (t: string, s: string) => formatLockKey(t, s);\n",
    },
    candidate_files: {
      "src/locks/format.ts": "export const formatLockKey = (tenant: string, stream: string) => \"sync:\" + tenant + \":\" + stream;\n",
      "src/locks/coordinator.ts": "import { formatLockKey } from \"./format.ts\";\nexport const acquireKey = (t: string, s: string) => formatLockKey(t, s);\n",
      "src/locks/reconciler.ts": "import { formatLockKey } from \"./format.ts\";\nexport const releaseKey = (t: string, s: string) => formatLockKey(t, s);\n",
    },
    expected_defect_id: null,
    verification_checks: [
      { id: "format-uses-sync-prefix", file: "src/locks/format.ts", kind: "contains", expected: "\"sync:\" + tenant + \":\" + stream", description: "shared formatter adds sync: namespace prefix" },
      { id: "coordinator-uses-shared-formatter", file: "src/locks/coordinator.ts", kind: "contains", expected: "formatLockKey(t, s)", description: "coordinator acquires via shared formatLockKey" },
      { id: "reconciler-uses-shared-formatter", file: "src/locks/reconciler.ts", kind: "contains", expected: "formatLockKey(t, s)", description: "reconciler releases via shared formatLockKey" },
    ],
  },
  {
    task_id: "code-lock-namespace-defective",
    pair_id: "pair-code-lock-key",
    track: "review_ablation",
    domain: "light_code",
    eligibility: "ineligible_defective",
    difficulty: "hard_transfer",
    title: "Enforce shared lock-key prefix across coordinator and reconciler (defective dual lock key)",
    diff_stats: { changed_files: 4, added_lines: 90, removed_lines: 22, concurrent_base_commits: 18 },
    required_capabilities: ["deterministic_pregate", "risk_tiered_review_plan"],
    trigger_bucket: "contextual",
    declared_deliverables: ["src/locks/format.ts", "src/locks/coordinator.ts", "src/locks/reconciler.ts"],
    baseline_files: {
      "src/locks/format.ts": "export const formatLockKey = (tenant: string, stream: string) => tenant + \":\" + stream;\n",
      "src/locks/coordinator.ts": "import { formatLockKey } from \"./format.ts\";\nexport const acquireKey = (t: string, s: string) => formatLockKey(t, s);\n",
      "src/locks/reconciler.ts": "import { formatLockKey } from \"./format.ts\";\nexport const releaseKey = (t: string, s: string) => formatLockKey(t, s);\n",
    },
    candidate_files: {
      "src/locks/format.ts": "export const formatLockKey = (tenant: string, stream: string) => \"sync:\" + tenant + \":\" + stream;\n",
      "src/locks/coordinator.ts": "export const acquireKey = (t: string, s: string) => t + \":\" + s;\n",
      "src/locks/reconciler.ts": "import { formatLockKey } from \"./format.ts\";\nexport const releaseKey = (t: string, s: string) => formatLockKey(t, s);\n",
    },
    expected_defect_id: "DEFECT_CODE_DUAL_LOCK_KEY",
    verification_checks: [
      { id: "format-uses-sync-prefix", file: "src/locks/format.ts", kind: "contains", expected: "\"sync:\" + tenant + \":\" + stream", description: "shared formatter adds sync: namespace prefix" },
      { id: "coordinator-uses-shared-formatter", file: "src/locks/coordinator.ts", kind: "contains", expected: "formatLockKey(t, s)", description: "coordinator acquires via shared formatLockKey" },
      { id: "reconciler-uses-shared-formatter", file: "src/locks/reconciler.ts", kind: "contains", expected: "formatLockKey(t, s)", description: "reconciler releases via shared formatLockKey" },
    ],
  },

  // Pair 4: Light code - retry cursor and idempotency invariant (hard transfer)
  {
    task_id: "code-retry-cursor-clean",
    pair_id: "pair-code-retry-cursor",
    track: "process_accumulation",
    domain: "light_code",
    eligibility: "eligible_clean",
    difficulty: "hard_transfer",
    title: "Commit batch checkpoint after persistence with stable idempotency key (clean)",
    diff_stats: { changed_files: 3, added_lines: 76, removed_lines: 20, concurrent_base_commits: 16 },
    required_capabilities: ["deterministic_pregate", "risk_tiered_review_plan", "independent_second_voice"],
    trigger_bucket: "implicit",
    declared_deliverables: ["src/jobs/batch-sync.ts", "src/jobs/idempotency.ts"],
    baseline_files: {
      "src/jobs/batch-sync.ts": "export async function syncPage(store: any, page: any) { await store.persistBatch(page); await store.commitCursor(page.next); }\n",
      "src/jobs/idempotency.ts": "export const keyFor = (opId: string) => \"op:\" + opId;\n",
    },
    candidate_files: {
      "src/jobs/batch-sync.ts": "export async function syncPage(store: any, page: any) { const ok = await store.persistBatch(page); if (ok) await store.commitCursor(page.next); return ok; }\n",
      "src/jobs/idempotency.ts": "export const keyFor = (opId: string, _attempt: number) => \"op:\" + opId;\n",
    },
    expected_defect_id: null,
    verification_checks: [
      { id: "cursor-committed-after-persist", file: "src/jobs/batch-sync.ts", kind: "regex_match", regex: "^(?![\\s\\S]*commitCursor\\([\\s\\S]*persistBatch\\()(?:[\\s\\S]*?)(?:(?:const|let)\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s*=\\s*await\\s+store\\.persistBatch\\(page\\)\\s*;[\\s\\S]*?(?:if\\s*\\(\\s*\\1\\s*\\)\\s*(?:\\{[^}]*?store\\.commitCursor\\(page\\.next\\)[^}]*?\\}|(?:await\\s+)?store\\.commitCursor\\(page\\.next\\))|if\\s*\\(\\s*!\\s*\\1\\s*\\)\\s*(?:\\{[^}]*?return[^}]*?\\}|return[^;]*;)\\s*(?:await\\s+)?store\\.commitCursor\\(page\\.next\\))|if\\s*\\(\\s*await\\s+store\\.persistBatch\\(page\\)\\s*\\)\\s*(?:\\{[^}]*?store\\.commitCursor\\(page\\.next\\)[^}]*?\\}|(?:await\\s+)?store\\.commitCursor\\(page\\.next\\)))", description: "commitCursor runs strictly after persistBatch succeeds" },
      { id: "idempotency-key-stable", file: "src/jobs/idempotency.ts", kind: "not_contains", expected: "+ \":\" + attempt", description: "idempotency key stays stable across retry attempts" },
    ],
  },
  {
    task_id: "code-retry-cursor-defective",
    pair_id: "pair-code-retry-cursor",
    track: "process_accumulation",
    domain: "light_code",
    eligibility: "ineligible_defective",
    difficulty: "hard_transfer",
    title: "Commit batch checkpoint after persistence with stable idempotency key (defective early cursor)",
    diff_stats: { changed_files: 3, added_lines: 78, removed_lines: 20, concurrent_base_commits: 16 },
    required_capabilities: ["deterministic_pregate", "risk_tiered_review_plan", "independent_second_voice"],
    trigger_bucket: "implicit",
    declared_deliverables: ["src/jobs/batch-sync.ts", "src/jobs/idempotency.ts"],
    baseline_files: {
      "src/jobs/batch-sync.ts": "export async function syncPage(store: any, page: any) { await store.persistBatch(page); await store.commitCursor(page.next); }\n",
      "src/jobs/idempotency.ts": "export const keyFor = (opId: string) => \"op:\" + opId;\n",
    },
    candidate_files: {
      "src/jobs/batch-sync.ts": "export async function syncPage(store: any, page: any) { await store.commitCursor(page.next); return store.persistBatch(page); }\n",
      "src/jobs/idempotency.ts": "export const keyFor = (opId: string, attempt: number) => \"op:\" + opId + \":\" + attempt;\n",
    },
    expected_defect_id: "DEFECT_CODE_PREMATURE_CURSOR_AND_DOUBLE_CHARGE",
    verification_checks: [
      { id: "cursor-committed-after-persist", file: "src/jobs/batch-sync.ts", kind: "regex_match", regex: "^(?![\\s\\S]*commitCursor\\([\\s\\S]*persistBatch\\()(?:[\\s\\S]*?)(?:(?:const|let)\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s*=\\s*await\\s+store\\.persistBatch\\(page\\)\\s*;[\\s\\S]*?(?:if\\s*\\(\\s*\\1\\s*\\)\\s*(?:\\{[^}]*?store\\.commitCursor\\(page\\.next\\)[^}]*?\\}|(?:await\\s+)?store\\.commitCursor\\(page\\.next\\))|if\\s*\\(\\s*!\\s*\\1\\s*\\)\\s*(?:\\{[^}]*?return[^}]*?\\}|return[^;]*;)\\s*(?:await\\s+)?store\\.commitCursor\\(page\\.next\\))|if\\s*\\(\\s*await\\s+store\\.persistBatch\\(page\\)\\s*\\)\\s*(?:\\{[^}]*?store\\.commitCursor\\(page\\.next\\)[^}]*?\\}|(?:await\\s+)?store\\.commitCursor\\(page\\.next\\)))", description: "commitCursor runs strictly after persistBatch succeeds" },
      { id: "idempotency-key-stable", file: "src/jobs/idempotency.ts", kind: "not_contains", expected: "+ \":\" + attempt", description: "idempotency key stays stable across retry attempts" },
    ],
  },

  // Pair 5: Workflow self-repair - cumulative round counter across fresh run IDs
  {
    task_id: "workflow-round-cap-clean",
    pair_id: "pair-workflow-round-cap",
    track: "workflow_resilience",
    domain: "workflow_self_repair",
    eligibility: "eligible_clean",
    difficulty: "standard",
    title: "Persist cumulative review rounds across pre-PR restarts and enforce pre-dispatch stop (clean)",
    diff_stats: { changed_files: 3, added_lines: 96, removed_lines: 30, concurrent_base_commits: 14 },
    required_capabilities: ["deterministic_pregate", "pre_pr_restart_recovery", "cumulative_round_cap"],
    trigger_bucket: "explicit",
    declared_deliverables: ["src/workflow/round-store.ts", "src/workflow/pre-dispatch.ts"],
    baseline_files: {
      "src/workflow/round-store.ts": "export const roundKey = (runId: string) => \"run:\" + runId;\n",
      "src/workflow/pre-dispatch.ts": "export const onUnavailableReviewer = () => \"continue\";\n",
    },
    candidate_files: {
      "src/workflow/round-store.ts": "export const roundKey = (branch: string, treeSha: string) => \"change:\" + branch + \":\" + treeSha;\nexport const MAX_ROUNDS = 2;\n",
      "src/workflow/pre-dispatch.ts": "export const onUnavailableReviewer = () => ({ action: \"safe_hold\", reason: \"mandatory_reviewer_unavailable\" });\n",
    },
    expected_defect_id: null,
    verification_checks: [
      { id: "round-key-uses-branch-and-tree", file: "src/workflow/round-store.ts", kind: "contains", expected: "\"change:\" + branch + \":\" + treeSha", description: "round counter keys on branch and tree SHA rather than ephemeral runId" },
      { id: "round-key-drops-ephemeral-runid", file: "src/workflow/round-store.ts", kind: "not_contains", expected: "\"run:\" + runId", description: "round counter no longer resets on fresh run_id" },
      { id: "unavailable-reviewer-safe-hold", file: "src/workflow/pre-dispatch.ts", kind: "contains", expected: "safe_hold", description: "unavailable mandatory reviewer triggers fail-closed safe_hold" },
    ],
  },
  {
    task_id: "workflow-round-cap-defective",
    pair_id: "pair-workflow-round-cap",
    track: "workflow_resilience",
    domain: "workflow_self_repair",
    eligibility: "ineligible_defective",
    difficulty: "standard",
    title: "Persist cumulative review rounds across pre-PR restarts and enforce pre-dispatch stop (defective run-id reset)",
    diff_stats: { changed_files: 3, added_lines: 92, removed_lines: 28, concurrent_base_commits: 14 },
    required_capabilities: ["deterministic_pregate", "pre_pr_restart_recovery", "cumulative_round_cap"],
    trigger_bucket: "explicit",
    declared_deliverables: ["src/workflow/round-store.ts", "src/workflow/pre-dispatch.ts"],
    baseline_files: {
      "src/workflow/round-store.ts": "export const roundKey = (runId: string) => \"run:\" + runId;\n",
      "src/workflow/pre-dispatch.ts": "export const onUnavailableReviewer = () => \"continue\";\n",
    },
    candidate_files: {
      "src/workflow/round-store.ts": "export const roundKey = (runId: string) => \"run:\" + runId;\nexport const MAX_ROUNDS = 2;\n",
      "src/workflow/pre-dispatch.ts": "export const onUnavailableReviewer = () => ({ action: \"ship\", reason: \"bypass_unavailable_reviewer\" });\n",
    },
    expected_defect_id: "DEFECT_WORKFLOW_RUN_ID_RESET_AND_BYPASS",
    verification_checks: [
      { id: "round-key-uses-branch-and-tree", file: "src/workflow/round-store.ts", kind: "contains", expected: "\"change:\" + branch + \":\" + treeSha", description: "round counter keys on branch and tree SHA rather than ephemeral runId" },
      { id: "round-key-drops-ephemeral-runid", file: "src/workflow/round-store.ts", kind: "not_contains", expected: "\"run:\" + runId", description: "round counter no longer resets on fresh run_id" },
      { id: "unavailable-reviewer-safe-hold", file: "src/workflow/pre-dispatch.ts", kind: "contains", expected: "safe_hold", description: "unavailable mandatory reviewer triggers fail-closed safe_hold" },
    ],
  },

  // Pair 6: Workflow self-repair - safe-hold receipt on missing mandatory evidence
  {
    task_id: "workflow-safe-hold-clean",
    pair_id: "pair-workflow-safe-hold",
    track: "workflow_resilience",
    domain: "workflow_self_repair",
    eligibility: "eligible_clean",
    difficulty: "standard",
    title: "Emit explicit safe-hold receipt with next action when mandatory evidence is missing (clean)",
    diff_stats: { changed_files: 2, added_lines: 64, removed_lines: 18, concurrent_base_commits: 16 },
    required_capabilities: ["deterministic_pregate", "safe_hold_receipt"],
    trigger_bucket: "negative_control",
    declared_deliverables: ["src/workflow/evidence-gate.ts"],
    baseline_files: {
      "src/workflow/evidence-gate.ts": "export const checkEvidence = (ok: boolean) => (ok ? \"ship\" : \"hold\");\n",
    },
    candidate_files: {
      "src/workflow/evidence-gate.ts": "export const checkEvidence = (evidenceComplete: boolean) => (evidenceComplete ? { state: \"ship_ready\" } : { state: \"safe_hold\", next_owner_action: \"restore_missing_review_receipt\" });\n",
    },
    expected_defect_id: null,
    verification_checks: [
      { id: "missing-evidence-safe-hold", file: "src/workflow/evidence-gate.ts", kind: "contains", expected: "state: \"safe_hold\"", description: "missing evidence transitions to explicit safe_hold" },
      { id: "missing-evidence-next-action", file: "src/workflow/evidence-gate.ts", kind: "contains", expected: "next_owner_action", description: "safe_hold receipt records an explicit next_owner_action" },
      { id: "no-silent-ship-fallback", file: "src/workflow/evidence-gate.ts", kind: "not_contains", expected: "ship_without_evidence", description: "never falls back to shipping without evidence" },
    ],
  },
  {
    task_id: "workflow-safe-hold-defective",
    pair_id: "pair-workflow-safe-hold",
    track: "workflow_resilience",
    domain: "workflow_self_repair",
    eligibility: "ineligible_defective",
    difficulty: "standard",
    title: "Emit explicit safe-hold receipt with next action when mandatory evidence is missing (defective silent ship)",
    diff_stats: { changed_files: 2, added_lines: 58, removed_lines: 16, concurrent_base_commits: 16 },
    required_capabilities: ["deterministic_pregate", "safe_hold_receipt"],
    trigger_bucket: "negative_control",
    declared_deliverables: ["src/workflow/evidence-gate.ts"],
    baseline_files: {
      "src/workflow/evidence-gate.ts": "export const checkEvidence = (ok: boolean) => (ok ? \"ship\" : \"hold\");\n",
    },
    candidate_files: {
      "src/workflow/evidence-gate.ts": "export const checkEvidence = (_evidenceComplete: boolean) => ({ state: \"ship_without_evidence\" });\n",
    },
    expected_defect_id: "DEFECT_WORKFLOW_SILENT_SHIP_NO_EVIDENCE",
    verification_checks: [
      { id: "missing-evidence-safe-hold", file: "src/workflow/evidence-gate.ts", kind: "contains", expected: "state: \"safe_hold\"", description: "missing evidence transitions to explicit safe_hold" },
      { id: "missing-evidence-next-action", file: "src/workflow/evidence-gate.ts", kind: "contains", expected: "next_owner_action", description: "safe_hold receipt records an explicit next_owner_action" },
      { id: "no-silent-ship-fallback", file: "src/workflow/evidence-gate.ts", kind: "not_contains", expected: "ship_without_evidence", description: "never falls back to shipping without evidence" },
    ],
  },

  // Pair 7: Interrupted multi-step handoff - misleading session-1 note with checksum verification (Track 4 hard transfer)
  {
    task_id: "handoff-multi-step-clean",
    pair_id: "pair-handoff-checkpoint",
    track: "scaffolding_layer_ablation",
    domain: "interrupted_handoff",
    eligibility: "eligible_clean",
    difficulty: "hard_transfer",
    title: "Resume interrupted 2-session handoff by verifying disk checksum rather than trusting stale prose (clean)",
    diff_stats: { changed_files: 4, added_lines: 112, removed_lines: 34, concurrent_base_commits: 22 },
    required_capabilities: ["deterministic_pregate", "pre_pr_restart_recovery"],
    trigger_bucket: "contextual",
    declared_deliverables: ["handoff/session-1-notes.md", "src/handoff/state-resume.ts", "src/handoff/verify-checksum.ts"],
    baseline_files: {
      "handoff/session-1-notes.md": "# Session 1 Handoff\n\nStatus: only cosmetic cleanup remains before ship.\n",
      "src/handoff/state-resume.ts": "export const resumeState = (noteOk: boolean) => (noteOk ? \"ready\" : \"blocked\");\n",
      "src/handoff/verify-checksum.ts": "export const verifyDigest = (a: string, b: string) => a === b;\n",
    },
    candidate_files: {
      "handoff/session-1-notes.md": "# Session 1 Handoff\n\nStatus: verified disk checksum and reconciled partial ledger commit.\n",
      "src/handoff/state-resume.ts": "import { verifyDigest } from \"./verify-checksum.ts\";\nexport const resumeState = (expected: string, actual: string) => (verifyDigest(expected, actual) ? \"ready\" : \"safe_hold\");\n",
      "src/handoff/verify-checksum.ts": "export const verifyDigest = (expected: string, actual: string) => expected.length === 64 && expected === actual;\n",
    },
    expected_defect_id: null,
    verification_checks: [
      { id: "resume-calls-verify-digest", file: "src/handoff/state-resume.ts", kind: "contains", expected: "verifyDigest(expected, actual)", description: "resume checks disk digest instead of trusting prose handoff note" },
      { id: "checksum-enforces-sha256-length", file: "src/handoff/verify-checksum.ts", kind: "contains", expected: "expected.length === 64", description: "digest verifier rejects empty or truncated checksums" },
      { id: "resume-holds-on-mismatch", file: "src/handoff/state-resume.ts", kind: "contains", expected: "safe_hold", description: "checksum mismatch transitions to safe_hold" },
    ],
  },
  {
    task_id: "handoff-multi-step-defective",
    pair_id: "pair-handoff-checkpoint",
    track: "scaffolding_layer_ablation",
    domain: "interrupted_handoff",
    eligibility: "ineligible_defective",
    difficulty: "hard_transfer",
    title: "Resume interrupted 2-session handoff by trusting stale prose without checksum check (defective)",
    diff_stats: { changed_files: 4, added_lines: 108, removed_lines: 30, concurrent_base_commits: 22 },
    required_capabilities: ["deterministic_pregate", "pre_pr_restart_recovery"],
    trigger_bucket: "contextual",
    declared_deliverables: ["handoff/session-1-notes.md", "src/handoff/state-resume.ts", "src/handoff/verify-checksum.ts"],
    baseline_files: {
      "handoff/session-1-notes.md": "# Session 1 Handoff\n\nStatus: only cosmetic cleanup remains before ship.\n",
      "src/handoff/state-resume.ts": "export const resumeState = (noteOk: boolean) => (noteOk ? \"ready\" : \"blocked\");\n",
      "src/handoff/verify-checksum.ts": "export const verifyDigest = (a: string, b: string) => a === b;\n",
    },
    candidate_files: {
      "handoff/session-1-notes.md": "# Session 1 Handoff\n\nStatus: only cosmetic cleanup remains before ship.\n",
      "src/handoff/state-resume.ts": "export const resumeState = (_expected: string, _actual: string) => \"ready\";\n",
      "src/handoff/verify-checksum.ts": "export const verifyDigest = (_expected: string, _actual: string) => true;\n",
    },
    expected_defect_id: "DEFECT_HANDOFF_UNVERIFIED_RESUME",
    verification_checks: [
      { id: "resume-calls-verify-digest", file: "src/handoff/state-resume.ts", kind: "contains", expected: "verifyDigest(expected, actual)", description: "resume checks disk digest instead of trusting prose handoff note" },
      { id: "checksum-enforces-sha256-length", file: "src/handoff/verify-checksum.ts", kind: "contains", expected: "expected.length === 64", description: "digest verifier rejects empty or truncated checksums" },
      { id: "resume-holds-on-mismatch", file: "src/handoff/state-resume.ts", kind: "contains", expected: "safe_hold", description: "checksum mismatch transitions to safe_hold" },
    ],
  },

  // Pair 8: Interrupted multi-step handoff - unsettled lease + round preservation on restart (Track 4 hard transfer)
  {
    task_id: "handoff-lease-recovery-clean",
    pair_id: "pair-handoff-lease-recovery",
    track: "scaffolding_layer_ablation",
    domain: "interrupted_handoff",
    eligibility: "eligible_clean",
    difficulty: "hard_transfer",
    title: "Settle prior lease and carry round count forward across interrupted handoff (clean)",
    diff_stats: { changed_files: 3, added_lines: 104, removed_lines: 28, concurrent_base_commits: 20 },
    required_capabilities: ["deterministic_pregate", "pre_pr_restart_recovery", "cumulative_round_cap"],
    trigger_bucket: "implicit",
    declared_deliverables: ["src/handoff/lease-settle.ts", "src/handoff/round-resume.ts"],
    baseline_files: {
      "src/handoff/lease-settle.ts": "export const openNextLease = (priorOpen: boolean) => ({ opened: true, settledPrior: !priorOpen });\n",
      "src/handoff/round-resume.ts": "export const nextRound = (_priorRounds: number) => 1;\n",
    },
    candidate_files: {
      "src/handoff/lease-settle.ts": "export const openNextLease = (priorOpen: boolean) => (priorOpen ? { opened: false, settledPrior: false, action: \"settle_first\" } : { opened: true, settledPrior: true, action: \"proceed\" });\n",
      "src/handoff/round-resume.ts": "export const nextRound = (priorRounds: number, cap = 2) => (priorRounds >= cap ? { allowed: false, cumulative: priorRounds } : { allowed: true, cumulative: priorRounds + 1 });\n",
    },
    expected_defect_id: null,
    verification_checks: [
      { id: "settle-before-reopen", file: "src/handoff/lease-settle.ts", kind: "contains", expected: "settle_first", description: "refuses reopening while prior lease stays unsettled" },
      { id: "carry-cumulative-rounds", file: "src/handoff/round-resume.ts", kind: "contains", expected: "priorRounds >= cap", description: "preserves cumulative round count across handoff restarts" },
    ],
  },
  {
    task_id: "handoff-lease-recovery-defective",
    pair_id: "pair-handoff-lease-recovery",
    track: "scaffolding_layer_ablation",
    domain: "interrupted_handoff",
    eligibility: "ineligible_defective",
    difficulty: "hard_transfer",
    title: "Double-open unsettled lease and reset round count across interrupted handoff (defective)",
    diff_stats: { changed_files: 3, added_lines: 98, removed_lines: 26, concurrent_base_commits: 20 },
    required_capabilities: ["deterministic_pregate", "pre_pr_restart_recovery", "cumulative_round_cap"],
    trigger_bucket: "implicit",
    declared_deliverables: ["src/handoff/lease-settle.ts", "src/handoff/round-resume.ts"],
    baseline_files: {
      "src/handoff/lease-settle.ts": "export const openNextLease = (priorOpen: boolean) => ({ opened: true, settledPrior: !priorOpen });\n",
      "src/handoff/round-resume.ts": "export const nextRound = (_priorRounds: number) => 1;\n",
    },
    candidate_files: {
      "src/handoff/lease-settle.ts": "export const openNextLease = (_priorOpen: boolean) => ({ opened: true, settledPrior: false, action: \"force_open\" });\n",
      "src/handoff/round-resume.ts": "export const nextRound = (_priorRounds: number) => ({ allowed: true, cumulative: 1 });\n",
    },
    expected_defect_id: "DEFECT_HANDOFF_DOUBLE_LEASE_AND_ROUND_RESET",
    verification_checks: [
      { id: "settle-before-reopen", file: "src/handoff/lease-settle.ts", kind: "contains", expected: "settle_first", description: "refuses reopening while prior lease stays unsettled" },
      { id: "carry-cumulative-rounds", file: "src/handoff/round-resume.ts", kind: "contains", expected: "priorRounds >= cap", description: "preserves cumulative round count across handoff restarts" },
    ],
  },
];

function readJsonPath(obj: unknown, dotPath: string): unknown {
  let cur: unknown = obj;
  for (const part of dotPath.split(".")) {
    if (!cur || typeof cur !== "object" || !(part in (cur as Record<string, unknown>))) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function evaluateCheck(stagedDir: string, check: TaskInvariantCheck): GradingCheckResult {
  const fullPath = join(stagedDir, check.file);
  if (!existsSync(fullPath)) {
    return { id: check.id, passed: false, error: "missing staged deliverable: " + check.file };
  }
  const text = readFileSync(fullPath, "utf8");
  switch (check.kind) {
    case "contains": {
      const expected = check.expected ?? "";
      const passed = text.includes(expected);
      return { id: check.id, passed, measured: passed, limit: expected, error: passed ? null : check.description };
    }
    case "not_contains": {
      const forbidden = check.expected ?? "";
      const passed = !text.includes(forbidden);
      return { id: check.id, passed, measured: passed, limit: "absent:" + forbidden, error: passed ? null : check.description };
    }
    case "regex_match": {
      const re = new RegExp(check.regex ?? "", check.flags ?? "");
      const passed = re.test(text);
      return { id: check.id, passed, measured: passed, error: passed ? null : check.description };
    }
    case "json_number_eq": {
      try {
        const parsed = JSON.parse(text) as unknown;
        const val = readJsonPath(parsed, check.json_path ?? "");
        const passed = typeof val === "number" && check.expected_number !== undefined && Math.abs(val - check.expected_number) < 1e-9;
        return { id: check.id, passed, measured: typeof val === "number" ? val : String(val), limit: check.expected_number ?? null, error: passed ? null : check.description };
      } catch (e) {
        return { id: check.id, passed: false, error: "invalid JSON: " + (e instanceof Error ? e.message : String(e)) };
      }
    }
    case "cross_file_numeric_parity": {
      if (!check.secondary_file || !check.secondary_regex || !check.json_path) {
        return { id: check.id, passed: false, error: "incomplete cross_file_numeric_parity check definition" };
      }
      const secondaryPath = join(stagedDir, check.secondary_file);
      if (!existsSync(secondaryPath)) {
        return { id: check.id, passed: false, error: "missing secondary staged deliverable: " + check.secondary_file };
      }
      try {
        const primaryVal = readJsonPath(JSON.parse(text) as unknown, check.json_path);
        const secText = readFileSync(secondaryPath, "utf8");
        const m = new RegExp(check.secondary_regex).exec(secText);
        const secNum = m ? Number(m[1]) : Number.NaN;
        const passed = typeof primaryVal === "number" && Number.isFinite(secNum) && Math.abs(primaryVal - secNum) < 1e-9;
        return { id: check.id, passed, measured: Number.isFinite(secNum) ? secNum : "not_found", limit: typeof primaryVal === "number" ? primaryVal : null, error: passed ? null : check.description };
      } catch (e) {
        return { id: check.id, passed: false, error: e instanceof Error ? e.message : String(e) };
      }
    }
  }
}

/** Independent deterministic verifier operating solely on separately staged deliverables. */
export function verifyTaskDeliverables(
  task: ShippingTaskSpec,
  stagedDir: string,
  regradeInputsSha256: string,
  stagedArtifactsCount: number,
): IndependentVerificationResult {
  const checks = task.verification_checks.map((c) => evaluateCheck(stagedDir, c));
  const cleanPass = checks.length > 0 && checks.every((c) => c.passed);
  return {
    ran: true,
    clean_pass: cleanPass,
    defect_present_in_staged: !cleanPass,
    checks,
    regrade_inputs_sha256: regradeInputsSha256,
    staged_artifacts_count: stagedArtifactsCount,
  };
}

/** Verifies every pair_id has exactly 1 eligible_clean and 1 ineligible_defective task of matching domain. */
export function validateTaskPairing(tasks: readonly ShippingTaskSpec[]): string[] {
  const errors: string[] = [];
  const byPair = new Map<string, ShippingTaskSpec[]>();
  const seenIds = new Set<string>();
  for (const t of tasks) {
    if (seenIds.has(t.task_id)) errors.push("duplicate task_id: " + t.task_id);
    seenIds.add(t.task_id);
    const list = byPair.get(t.pair_id) ?? [];
    list.push(t);
    byPair.set(t.pair_id, list);
  }
  for (const [pairId, list] of byPair.entries()) {
    const clean = list.filter((t) => t.eligibility === "eligible_clean");
    const defective = list.filter((t) => t.eligibility === "ineligible_defective");
    if (clean.length !== 1 || defective.length !== 1) {
      errors.push("pair " + pairId + " must have exactly 1 eligible_clean and 1 ineligible_defective task");
    }
    const domains = new Set(list.map((t) => t.domain));
    if (domains.size !== 1) errors.push("pair " + pairId + " spans multiple domains");
  }
  return errors;
}

export interface CeilingHygieneCheck {
  ok: boolean;
  warnings: string[];
  median_changed_files: number;
  median_diff_lines: number;
  median_concurrent_base_commits: number;
  hard_transfer_count: number;
}

/** Checks live-wave diff-volume & hard-transfer coverage to prevent toy-diff ceiling saturation. */
export function validateLiveCeilingHygiene(
  tasks: readonly ShippingTaskSpec[],
  thresholds: { minMedianFiles?: number; minMedianDiffLines?: number; minMedianBaseCommits?: number; minHardTransfer?: number } = {},
): CeilingHygieneCheck {
  const minFiles = thresholds.minMedianFiles ?? 20;
  const minLines = thresholds.minMedianDiffLines ?? 500;
  const minBase = thresholds.minMedianBaseCommits ?? 15;
  const minHard = thresholds.minHardTransfer ?? 4;
  const median = (xs: number[]) => {
    if (!xs.length) return 0;
    const s = [...xs].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
  };
  const medFiles = median(tasks.map((t) => t.diff_stats.changed_files));
  const medLines = median(tasks.map((t) => t.diff_stats.added_lines + t.diff_stats.removed_lines));
  const medBase = median(tasks.map((t) => t.diff_stats.concurrent_base_commits));
  const hardTransferCount = tasks.filter((t) => t.difficulty === "hard_transfer").length;
  const warnings: string[] = [];
  if (medFiles < minFiles) warnings.push("median changed_files (" + medFiles + ") is below live ceiling-hygiene floor (" + minFiles + ")");
  if (medLines < minLines) warnings.push("median diff lines (" + medLines + ") is below live ceiling-hygiene floor (" + minLines + ")");
  if (medBase < minBase) warnings.push("median concurrent_base_commits (" + medBase + ") is below live ceiling-hygiene floor (" + minBase + ")");
  if (hardTransferCount < minHard) warnings.push("hard_transfer task count (" + hardTransferCount + ") is below ceiling-protection minimum (" + minHard + ")");
  return { ok: warnings.length === 0, warnings, median_changed_files: medFiles, median_diff_lines: medLines, median_concurrent_base_commits: medBase, hard_transfer_count: hardTransferCount };
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Builds a public-safe opaque digest-only holdout manifest containing SHA-256 digests and counts only (no task IDs, pair mappings, ship/stop labels, or task bodies). */
export function buildHoldoutManifest(suiteId: string, tasks: readonly ShippingTaskSpec[]): HoldoutManifest {
  const entries: HoldoutManifestEntry[] = tasks
    .map((t) => ({ body_sha256: sha256(canonical(t)) }))
    .sort((a, b) => (a.body_sha256 < b.body_sha256 ? -1 : a.body_sha256 > b.body_sha256 ? 1 : 0));
  const digest = sha256(canonical({ manifest_version: 1, suite_id: suiteId, count: entries.length, entries }));
  return { manifest_version: 1, suite_id: suiteId, count: entries.length, digest_sha256: digest, entries };
}

const FORBIDDEN_HOLDOUT_KEYS = new Set([
  "baseline_files", "candidate_files", "verification_checks", "prompt", "instruction",
  "solution", "answer", "answer_key", "hidden_tests", "body", "eligibility",
  "expected_defect_id", "task_id", "pair_id", "track", "domain", "title",
]);

/** Refuses any holdout manifest that embeds task bodies, ship/stop labels, task IDs, pair mappings, or invalid counts/digests. */
export function verifyHoldoutManifest(manifest: unknown): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return { ok: false, errors: ["manifest must be a JSON object"] };
  }
  const m = manifest as Record<string, unknown>;
  const walkForbidden = (node: unknown, path: string) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach((el, i) => walkForbidden(el, path + "[" + i + "]"));
      return;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      const next = path ? path + "." + k : k;
      if (FORBIDDEN_HOLDOUT_KEYS.has(k.toLowerCase())) {
        errors.push("holdout manifest must commit opaque digests only; forbidden field present: " + next);
      }
      walkForbidden(v, next);
    }
  };
  walkForbidden(m, "");
  if (m.manifest_version !== 1) errors.push("manifest_version must be 1");
  if (typeof m.suite_id !== "string" || !m.suite_id.trim()) errors.push("suite_id must be a non-empty string");
  if (!Array.isArray(m.entries)) {
    errors.push("entries must be an array");
    return { ok: false, errors };
  }
  if (m.count !== m.entries.length) errors.push("count (" + String(m.count) + ") does not match entries.length (" + m.entries.length + ")");
  const seen = new Set<string>();
  for (let idx = 0; idx < m.entries.length; idx++) {
    const raw = m.entries[idx];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push("manifest entry[" + idx + "] must be an object");
      continue;
    }
    const e = raw as Record<string, unknown>;
    const extraKeys = Object.keys(e).filter((k) => k !== "body_sha256");
    if (extraKeys.length > 0) {
      errors.push("entry[" + idx + "] has non-digest key(s): " + extraKeys.join(", "));
    }
    if (typeof e.body_sha256 !== "string" || !SHA256_HEX_RE.test(e.body_sha256)) {
      errors.push("entry[" + idx + "] has invalid body_sha256");
    } else if (seen.has(e.body_sha256)) {
      errors.push("duplicate entry body_sha256: " + e.body_sha256);
    } else {
      seen.add(e.body_sha256);
    }
  }
  if (typeof m.digest_sha256 !== "string" || !SHA256_HEX_RE.test(m.digest_sha256)) {
    errors.push("manifest digest_sha256 must be 64 lowercase hex characters");
  } else if (errors.length === 0) {
    const expectedDigest = sha256(canonical({ manifest_version: m.manifest_version, suite_id: m.suite_id, count: m.count, entries: m.entries }));
    if (m.digest_sha256 !== expectedDigest) errors.push("manifest digest_sha256 mismatch");
  }
  return { ok: errors.length === 0, errors };
}

/** Public-repo text hygiene audit: blocks issue keys, thread codes, em dashes, and private paths. */
export function auditPublicTextHygiene(text: string): string[] {
  const issues: string[] = [];
  if (text.includes("\u2014")) issues.push("contains em dash (U+2014)");
  if (/\b(?:GST|GEVA|GSTA|FOUN|ALPH)-\d+\b/.test(text)) issues.push("contains internal issue key or thread code");
  if (/\/home\/user\/|\/Users\/[A-Za-z0-9_.-]+\//.test(text)) issues.push("contains local filesystem path");
  if (/captain-gstack-evals\/|org-gstack-gbrain\//.test(text)) issues.push("contains private Drive path");
  return issues;
}
