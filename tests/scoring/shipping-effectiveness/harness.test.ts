// Copyright (c) 2026 Garry Tan. MIT License.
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
  runShippingEffectivenessSelftest,
  runTrack1AblationOffline,
  runTrack2ResilienceOffline,
  runTrack3AccumulationOffline,
  runTrack4WithinAstraAblationOffline,
  verifyHoldoutManifest,
  verifyPlannedPricingCoverage,
  verifySimplifiedArmPin,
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

  test("Track 1 review ablation offline harness runs deterministically on pinned gpt-6.3-astra with interleaved schedule", () => {
    const a = runTrack1AblationOffline({ seed: 42 });
    const b = runTrack1AblationOffline({ seed: 42 });
    expect(a.measurement_scope).toBe("offline_machinery_validation_only");
    expect(a.pinned_model_id).toBe(PINNED_STUDY_MODEL.id);
    expect(a.schedule.pairs).toEqual(b.schedule.pairs);
    expect(a.schedule.units.length).toBe(SYNTHETIC_PAIRED_TASKS.length);
    expect(Object.keys(a.summaries)).toContain("plain_baseline");
    expect(Object.keys(a.summaries)).toContain("ablation_full_risk_tiered_panel");
    expect(a.summaries.plain_baseline!.pinned_model_verified).toBe(true);
    expect(a.summaries.plain_baseline!.correct_deliveries).toBe(b.summaries.plain_baseline!.correct_deliveries);
    expect(a.summaries.ablation_full_risk_tiered_panel!.total_trials).toBe(SYNTHETIC_PAIRED_TASKS.length);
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
    expect(t4.ablation.minimal_vs_full.pinned_model_verified).toBe(true);
    expect(t4.ablation.simplified_vs_full.pinned_model_verified).toBe(true);
  });

  test("pricing coverage, holdout manifest custody, simplified pin freeze, and fail-closed model pin pass", () => {
    const pricing = verifyPlannedPricingCoverage();
    expect(pricing.ok).toBe(true);
    expect(pricing.missing).toEqual([]);

    const manifest = buildHoldoutManifest("holdout-v1", SYNTHETIC_PAIRED_TASKS);
    expect(verifyHoldoutManifest(manifest).ok).toBe(true);
    expect(manifest.count).toBe(SYNTHETIC_PAIRED_TASKS.length);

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
});
