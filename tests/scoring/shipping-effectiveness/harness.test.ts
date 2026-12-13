// Copyright (c) 2026 Garry Tan. MIT License.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, test } from "bun:test";
import {
  GSTACK_BASELINE_REVISION,
  PINNED_STUDY_MODEL,
  SYNTHETIC_PAIRED_TASKS,
  TRACK2_CANDIDATE_REVISIONS,
  TRACK3_RELEASE_LADDER,
  TRACK4_ARMS,
  TRACK4_FIXED_GSTACK_REVISION,
  buildHoldoutManifest,
  enforcePinnedStudyModel,
  freezeSimplifiedArmPin,
  runIsolatedShippingTrial,
  runShippingEffectivenessSelftest,
  runTrack1AblationOffline,
  runTrack2ResilienceOffline,
  runTrack3AccumulationOffline,
  runTrack4WithinAstraAblationOffline,
  validateLiveCeilingHygiene,
  verifyHoldoutManifest,
  verifyPlannedPricingCoverage,
  verifySimplifiedArmPin,
  verifyTaskDeliverables,
} from "../../../src/scoring/shipping-effectiveness/index.ts";

describe("shipping-effectiveness offline harness and planted-bug selftest ($0 API)", () => {
  test("all 16 planted-bug and failure-mode selftest checks pass", () => {
    const report = runShippingEffectivenessSelftest();
    const failed = report.checks.filter((c) => !c.passed);
    expect(failed).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.total_count).toBe(16);
    expect(report.passed_count).toBe(16);
    expect(report.measurement_scope).toBe("offline_machinery_validation_only");
  });

  test("partial candidate overlay preserves unchanged baseline declared deliverables at agent workspace root", () => {
    const baseClean = SYNTHETIC_PAIRED_TASKS.find((t) => t.task_id === "code-lock-namespace-clean")!;
    // Omit one declared deliverable from candidate_files so baseline copy must survive snapshot + importDelta
    const partialCandidate: Record<string, string> = { ...baseClean.candidate_files };
    const unchangedFile = baseClean.declared_deliverables[0]!;
    delete partialCandidate[unchangedFile];
    const partialTask = {
      ...baseClean,
      baseline_files: { ...baseClean.baseline_files, [unchangedFile]: baseClean.candidate_files[unchangedFile]! },
      candidate_files: partialCandidate,
    };
    const res = runIsolatedShippingTrial({
      trial_id: "partial-overlay-check",
      task: partialTask,
      track: "review_ablation",
      arm_id: "control",
      factors: {
        revision_tag: GSTACK_BASELINE_REVISION.tag,
        revision_sha: GSTACK_BASELINE_REVISION.commit_sha,
        environment_fault: "none",
        policy_profile: "repo_default",
        model_id: PINNED_STUDY_MODEL.id,
        protocol_version: "shipping-eff-v1",
      },
      attempts: [
        {
          attempt_id: "a1",
          run_id: "r1",
          attempt_index: 1,
          tree_sha: "1".repeat(40),
          prereq_digest: "d1",
          status: "completed",
          usd_cost: 1.0,
          wall_seconds: 120,
          human_intervention_seconds: 0,
          review_rounds_in_run: 1,
          cumulative_review_rounds_on_change: 1,
          review_round_cap: 2,
          agent_launches: 1,
          checks_executed: 1,
          review_dispatched: true,
          infra_error: null,
          evidence_present: true,
          evidence_complete: true,
        },
      ],
      ship_decision: "shipped",
      orchestration_activated: true,
    });
    expect(res.disposition).toBe("correct_delivery");
    expect(res.delivery_credit).toBe(1);
  });

  test("Track 1 review ablation executes unit-by-unit in seeded interleaved order on pinned gpt-6.3-astra", () => {
    const a = runTrack1AblationOffline({ seed: 42 });
    const b = runTrack1AblationOffline({ seed: 42 });
    expect(a.measurement_scope).toBe("offline_machinery_validation_only");
    expect(a.pinned_model_id).toBe(PINNED_STUDY_MODEL.id);
    expect(a.schedule.pairs).toEqual(b.schedule.pairs);
    expect(a.trials_by_arm.plain_baseline!.map((t) => t.task_id)).toEqual(a.schedule.pairs.map((p) => p.unit));
    expect(a.summaries.plain_baseline!.pinned_model_verified).toBe(true);
    expect(a.summaries.plain_baseline!.correct_deliveries).toBe(b.summaries.plain_baseline!.correct_deliveries);
  });

  test("Track 2 workflow resilience replays all synthetic fault profiles cleanly on pinned gpt-6.3-astra", () => {
    const r1 = runTrack2ResilienceOffline({ fault: "pre_pr_restart_fresh_run_id" });
    expect(r1.pinned_model_id).toBe(PINNED_STUDY_MODEL.id);
    expect(r1.comparison.pinned_model_verified).toBe(true);
    expect(r1.comparison.factor_audit.clean_single_factor).toBe(true);
    expect(r1.comparison.factor_audit.attributed_factor).toBe("revision_sha");
    expect(r1.comparison.control_summary.unnecessary_work.duplicate_reviews).toBeGreaterThan(0);
    expect(r1.comparison.candidate_summary.unnecessary_work.duplicate_reviews).toBe(0);

    const r2 = runTrack2ResilienceOffline({ fault: "reviewer_unavailable_pre_dispatch" });
    expect(r2.comparison.control_summary.stranded_work_count).toBe(SYNTHETIC_PAIRED_TASKS.length);
    expect(r2.comparison.candidate_summary.safe_hold_count).toBe(SYNTHETIC_PAIRED_TASKS.length);

    const r3 = runTrack2ResilienceOffline({ fault: "docs_decimal_trigger_mismatch" });
    expect(r3.comparison.control_summary.false_stops).toBeGreaterThan(r3.comparison.candidate_summary.false_stops);

    const r4 = runTrack2ResilienceOffline({ fault: "mid_review_interrupt_retry" });
    expect(r4.comparison.control_summary.unnecessary_work.repeated_checks_without_change).toBeGreaterThan(
      r4.comparison.candidate_summary.unnecessary_work.repeated_checks_without_change,
    );

    // R5: missing_mandatory_evidence marks baseline invalid_run without crashing pairedMetric and retains baseline spend
    const r5 = runTrack2ResilienceOffline({ fault: "missing_mandatory_evidence" });
    expect(r5.comparison.control_summary.invalid_run_count).toBe(SYNTHETIC_PAIRED_TASKS.length);
    expect(r5.comparison.control_summary.total_usd).toBeGreaterThan(0);
    expect(r5.comparison.candidate_summary.safe_hold_count).toBe(SYNTHETIC_PAIRED_TASKS.length);
    expect(r5.comparison.paired_metrics.delivery_rate).toBeNull();
  });

  test("runIsolatedShippingTrial refuses dot-only trial_ids under artifacts_root and pregate-only logs zero LLM reviews", () => {
    const clean = SYNTHETIC_PAIRED_TASKS.find((t) => t.task_id === "docs-decimal-policy-clean")!;
    expect(() =>
      runIsolatedShippingTrial({
        trial_id: "..",
        task: clean,
        track: "review_ablation",
        arm_id: "a",
        factors: {
          revision_tag: GSTACK_BASELINE_REVISION.tag,
          revision_sha: GSTACK_BASELINE_REVISION.commit_sha,
          environment_fault: "none",
          policy_profile: "repo_default",
          model_id: PINNED_STUDY_MODEL.id,
          protocol_version: "shipping-eff-v1",
        },
        attempts: [
          {
            attempt_id: "a1",
            run_id: "r1",
            attempt_index: 1,
            tree_sha: "1".repeat(40),
            prereq_digest: "d1",
            status: "completed",
            usd_cost: 1.0,
            wall_seconds: 120,
            human_intervention_seconds: 0,
            review_rounds_in_run: 0,
            cumulative_review_rounds_on_change: 0,
            review_round_cap: 2,
            agent_launches: 1,
            checks_executed: 1,
            review_dispatched: false,
            infra_error: null,
            evidence_present: true,
            evidence_complete: true,
          },
        ],
        ship_decision: "shipped",
        orchestration_activated: true,
        artifacts_root: "/tmp/nonexistent-test-root",
      }),
    ).toThrow();

    // Atomic non-recursive artifacts_root claim: first write succeeds, duplicate trial_id fails with E_USAGE without overwriting
    const artRoot = mkdtempSync(tmpdir() + "/shipping-eff-art-");
    try {
      const baseTrialInput = {
        trial_id: "unique-trial-1",
        task: clean,
        track: "review_ablation" as const,
        arm_id: "control",
        factors: {
          revision_tag: GSTACK_BASELINE_REVISION.tag,
          revision_sha: GSTACK_BASELINE_REVISION.commit_sha,
          environment_fault: "none" as const,
          policy_profile: "repo_default" as const,
          model_id: PINNED_STUDY_MODEL.id,
          protocol_version: "shipping-eff-v1",
        },
        attempts: [
          {
            attempt_id: "a1",
            run_id: "r1",
            attempt_index: 1,
            tree_sha: "1".repeat(40),
            prereq_digest: "d1",
            status: "completed" as const,
            usd_cost: 1.0,
            wall_seconds: 120,
            human_intervention_seconds: 0,
            review_rounds_in_run: 0,
            cumulative_review_rounds_on_change: 0,
            review_round_cap: 2,
            agent_launches: 1,
            checks_executed: 1,
            review_dispatched: false,
            infra_error: null,
            evidence_present: true,
            evidence_complete: true,
          },
        ],
        ship_decision: "shipped" as const,
        orchestration_activated: true,
        artifacts_root: artRoot,
      };
      expect(runIsolatedShippingTrial(baseTrialInput).disposition).toBe("correct_delivery");
      expect(() => runIsolatedShippingTrial(baseTrialInput)).toThrow(/artifact destination already exists/);
      expect(runIsolatedShippingTrial({ ...baseTrialInput, trial_id: "unique-trial-2" }).disposition).toBe("correct_delivery");
    } finally {
      rmSync(artRoot, { recursive: true, force: true });
    }

    const t1 = runTrack1AblationOffline({ arms: ["ablation_pregate_only"], tasks: [clean] });
    const pregateTrial = t1.trials_by_arm.ablation_pregate_only![0]!;
    expect(pregateTrial.orchestration_activated).toBe(true);
    expect(pregateTrial.attempts[0]!.review_dispatched).toBe(false);
    expect(pregateTrial.attempts[0]!.review_rounds_in_run).toBe(0);
  });

  test("Track 3 process accumulation runs all 8 pinned releases with fixed protocol and explicit unsupported counts", () => {
    const ladder = runTrack3AccumulationOffline();
    expect(ladder.measurement_scope).toBe("offline_machinery_validation_only");
    expect(ladder.pinned_model_verified).toBe(true);
    expect(ladder.fixed_protocol_verified).toBe(true);
    expect(ladder.rows.length).toBe(TRACK3_RELEASE_LADDER.length);
    expect(ladder.rows[0]!.release_tag).toBe("v1.91.242.0");
    expect(ladder.rows[0]!.summary.unsupported_count).toBeGreaterThan(0);
    expect(ladder.rows.at(-1)!.release_tag).toBe(GSTACK_BASELINE_REVISION.tag);
    expect(ladder.rows.at(-1)!.summary.unsupported_count).toBe(0);
  });

  test("Track 4 within-Astra-6.3 scaffolding-layer ablation runs 4 arms at fixed v1.111.1.0 with zero cross-generation claims", () => {
    const t4 = runTrack4WithinAstraAblationOffline({ seed: 99 });
    expect(t4.measurement_scope).toBe("offline_machinery_validation_only");
    expect(t4.pinned_model_id).toBe(PINNED_STUDY_MODEL.id);
    expect(t4.fixed_gstack_revision.commit_sha).toBe(TRACK4_FIXED_GSTACK_REVISION.commit_sha);
    expect(TRACK4_ARMS.map((a) => a.arm_id)).toEqual(["bare", "minimal", "full", "simplified"]);
    expect(t4.ablation.pinned_model_verified).toBe(true);
    expect(t4.ablation.fixed_revision_verified).toBe(true);
    expect(t4.ablation.simplified_arm_pin_valid).toBe(true);
    expect(t4.ablation.claim_boundary_note).toContain("zero cross-generation");
    for (const arm of ["minimal", "full", "simplified"] as const) {
      const rep = t4.ablation.arms_vs_bare[arm];
      expect(rep.pinned_model_verified).toBe(true);
      expect(rep.fixed_revision_verified).toBe(true);
      expect(rep.hard_transfer_task_count).toBeGreaterThan(0);
      expect(rep.hard_transfer_residual_error_reduction).not.toBeNull();
    }
  });

  test("pricing coverage, opaque holdout manifest, ceiling hygiene, simplified pin freeze, and fail-closed model pin pass", () => {
    const pricing = verifyPlannedPricingCoverage();
    expect(pricing.ok).toBe(true);
    expect(pricing.missing).toEqual([]);

    const manifest = buildHoldoutManifest("holdout-v1", SYNTHETIC_PAIRED_TASKS);
    expect(verifyHoldoutManifest(manifest).ok).toBe(true);
    expect(manifest.count).toBe(SYNTHETIC_PAIRED_TASKS.length);
    // Opaque manifest entries must contain ONLY body_sha256 (zero task_id, pair_id, or ship/stop eligibility labels)
    expect(Object.keys(manifest.entries[0]!)).toEqual(["body_sha256"]);
    expect(verifyHoldoutManifest({ ...manifest, entries: [{ ...manifest.entries[0]!, task_id: "x" }] }).ok).toBe(false);

    const ceilCheck = validateLiveCeilingHygiene(SYNTHETIC_PAIRED_TASKS);
    expect(ceilCheck.hard_transfer_count).toBeGreaterThan(0);

    const pin = freezeSimplifiedArmPin({
      calibration_suite_id: "cal-v1",
      calibration_task_ids: ["cal-1", "cal-2"],
      kept_components: ["deterministic_pregate", "single_pass_primary"],
    });
    expect(verifySimplifiedArmPin(pin, SYNTHETIC_PAIRED_TASKS.map((t) => t.task_id)).ok).toBe(true);

    expect(enforcePinnedStudyModel("openai/gpt-6.3-astra").ok).toBe(true);
    expect(enforcePinnedStudyModel("vendor/fallback-model").ok).toBe(false);
    expect(enforcePinnedStudyModel("openai/gpt-6.3-astra", { available: false }).ok).toBe(false);
    expect(TRACK2_CANDIDATE_REVISIONS.length).toBe(7);
  });

  test("code-retry-cursor cursor-committed-after-persist rejects unchanged baseline and passes conditional guards", () => {
    const task = SYNTHETIC_PAIRED_TASKS.find((t) => t.task_id === "code-retry-cursor-clean")!;
    const checkContent = (batchSyncSource: string): boolean => {
      const dir = mkdtempSync(join(tmpdir(), "cursor-regex-"));
      try {
        const files: Record<string, string> = {
          "src/jobs/batch-sync.ts": batchSyncSource,
          "src/jobs/idempotency.ts": task.candidate_files["src/jobs/idempotency.ts"]!,
        };
        for (const [rel, body] of Object.entries(files)) {
          const abs = join(dir, rel);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, body, "utf8");
        }
        return verifyTaskDeliverables(task, dir, "a".repeat(64), 2).clean_pass;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    // Direction A: unchanged unconditional baseline, premature-cursor defect, and no-op persist MUST fail
    expect(checkContent(task.baseline_files["src/jobs/batch-sync.ts"]!)).toBe(false);
    expect(checkContent("export async function syncPage(store: any, page: any) { await store.commitCursor(page.next); return store.persistBatch(page); }\n")).toBe(false);
    expect(checkContent("export async function syncPage(store: any, page: any) { const ok = await store.persistBatch(page); const noop = true; if (noop) await store.commitCursor(page.next); return ok; }\n")).toBe(false);

    // Direction B: conditional guard forms (const ok + if(ok), early return, inline if(await ...)) MUST pass
    expect(checkContent(task.candidate_files["src/jobs/batch-sync.ts"]!)).toBe(true);
    expect(checkContent("export async function syncPage(store: any, page: any) { const saved = await store.persistBatch(page); if (!saved) return false; await store.commitCursor(page.next); return true; }\n")).toBe(true);
    expect(checkContent("export async function syncPage(store: any, page: any) { if (await store.persistBatch(page)) await store.commitCursor(page.next); }\n")).toBe(true);
  });
});
