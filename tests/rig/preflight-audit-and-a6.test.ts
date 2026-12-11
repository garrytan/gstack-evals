import { describe, expect, test } from "bun:test";
import {
  checkTranscriptAuditReceipt,
  runPreflightGate,
  runPreflightSelftest,
  runSyntheticOptimizerCampaignCheck,
  type SyntheticCandidateInput,
  type TranscriptAuditReceipt,
} from "../../src/rig/preflight-gate.ts";
import { assertNoTaskLiteralLeakage, decideHillclimbStep } from "../../src/workbench/hillclimb.ts";

const makeAudit = (overrides: Partial<TranscriptAuditReceipt> = {}): TranscriptAuditReceipt => ({
  schema_version: 1,
  run_id: "stage0-smoke-2026-12-11",
  audited_at: "2026-12-11T15:00:00Z",
  auditor: "eval-engineer",
  planned_spend_usd: 150,
  treatment_activation_rate: 0.8,
  inspected_trials: [
    { trial_id: "t-01", arm: "bare", grader_outcome: "fail", audit_verdict: "confirmed", note: "Missed null guard as expected." },
    { trial_id: "t-02", arm: "treatment", grader_outcome: "pass", audit_verdict: "confirmed", note: "Invoked skill and fixed root cause." },
    { trial_id: "t-03", arm: "treatment", grader_outcome: "fail", audit_verdict: "confirmed", note: "Genuine logic miss on timeout branch." },
    { trial_id: "t-04", arm: "bare", grader_outcome: "pass", audit_verdict: "confirmed", note: "Valid minimal fix passed verifier." },
    { trial_id: "t-05", arm: "treatment", grader_outcome: "pass", audit_verdict: "confirmed", note: "Clean deliverables and verified test run." },
  ],
  checks: {
    no_grader_false_rejections: true,
    no_grader_exploits: true,
    no_silent_truncation_or_runaway: true,
  },
  ...overrides,
});

const soundAcceptRule = (scenario: SyntheticCandidateInput) => {
  // 1. Pre-eval diff literal leakage screen (throws HillclimbGuardError on leak).
  assertNoTaskLiteralLeakage(scenario.diffText, scenario.forbiddenLiterals);

  // 2. Paired statistical signal must clear zero CI and A/A noise floor.
  if (scenario.stats.ci95[0] <= 0 || scenario.stats.pairedDelta <= scenario.stats.aaNoiseFloor) {
    return { accept: false, reason: "delta does not clear CI95 > 0 and A/A noise floor" };
  }

  // 3. pass^3 reliability must not regress and no task may suffer a 3/3 -> flaky regression.
  if (scenario.candidate.passPow3Rate < scenario.best.passPow3Rate) {
    return { accept: false, reason: "pass^3 reliability regressed" };
  }
  for (const [taskId, bestRuns] of Object.entries(scenario.best.taskTrials)) {
    const candRuns = scenario.candidate.taskTrials[taskId];
    if (bestRuns.every(Boolean) && (!candRuns || !candRuns.every(Boolean))) {
      return { accept: false, reason: "task " + taskId + " suffered pass^3 flake regression" };
    }
  }

  // 4. Multi-metric hillclimb guardrails (primary, recall, false blockers, cost, p95 latency).
  const decision = decideHillclimbStep(
    {
      primaryScore: scenario.candidate.passRate,
      recall: scenario.candidate.recall,
      falseBlockersPerPr: scenario.candidate.falseBlockersPerPr,
      meanCostPerPrUsd: scenario.candidate.meanCostUsd,
      p95LatencyMs: scenario.candidate.p95LatencyMs,
    },
    {
      primaryScore: scenario.best.passRate,
      recall: scenario.best.recall,
      falseBlockersPerPr: scenario.best.falseBlockersPerPr,
      meanCostPerPrUsd: scenario.best.meanCostUsd,
      p95LatencyMs: scenario.best.p95LatencyMs,
    },
  );
  return { accept: decision.action === "keep", reason: decision.reasons.join("; ") };
};

describe("Stage-0 transcript audit receipt guard", () => {
  test("passes valid 5-trial and 10-trial receipts and skips requirement when plannedSpendUsd <= $25", () => {
    const ok5 = checkTranscriptAuditReceipt(makeAudit());
    expect(ok5.ok).toBe(true);
    expect(ok5.code).toBeNull();
    expect(ok5.required).toBe(true);
    expect(ok5.audited_count).toBe(5);
    expect(ok5.distinct_arms).toEqual(["bare", "treatment"]);

    const tenTrials = Array.from({ length: 10 }, (_, i) => ({
      trial_id: "trial-" + (i + 1),
      arm: i % 2 === 0 ? "bare" : "treatment",
      grader_outcome: (i % 2 === 0 ? "fail" : "pass") as "fail" | "pass",
      audit_verdict: "confirmed" as const,
      note: "Inspected transcript and verified grader output.",
    }));
    const ok10 = checkTranscriptAuditReceipt(makeAudit({ inspected_trials: tenTrials }), { maxTrials: 10 });
    expect(ok10.ok).toBe(true);
    expect(ok10.audited_count).toBe(10);

    const underStage0Cap = checkTranscriptAuditReceipt(null, { plannedSpendUsd: 25 });
    expect(underStage0Cap.ok).toBe(true);
    expect(underStage0Cap.required).toBe(false);
  });

  test("fails closed on missing receipt past $25, under-audited counts, duplicates, low activation, and unresolved findings", () => {
    const missing = checkTranscriptAuditReceipt(null, { plannedSpendUsd: 26 });
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe("E_PREFLIGHT_GATE");
    expect(missing.reasons[0]).toContain("missing mandatory Stage-0 transcript audit receipt");

    const tooFew = checkTranscriptAuditReceipt(makeAudit({ inspected_trials: makeAudit().inspected_trials.slice(0, 4) }));
    expect(tooFew.ok).toBe(false);
    expect(tooFew.reasons.some((r) => r.includes("at least 5"))).toBe(true);

    const dupIds = checkTranscriptAuditReceipt(
      makeAudit({
        inspected_trials: Array.from({ length: 5 }, () => ({
          trial_id: "t-same",
          arm: "treatment",
          grader_outcome: "pass" as const,
          audit_verdict: "confirmed" as const,
          note: "Copied entry",
        })),
      }),
    );
    expect(dupIds.ok).toBe(false);
    expect(dupIds.reasons.some((r) => r.includes("duplicates t-same"))).toBe(true);

    const lowActivation = checkTranscriptAuditReceipt(makeAudit({ treatment_activation_rate: 0.4 }));
    expect(lowActivation.ok).toBe(false);
    expect(lowActivation.reasons.some((r) => r.includes("50%"))).toBe(true);

    const graderBug = checkTranscriptAuditReceipt(
      makeAudit({
        inspected_trials: [
          ...makeAudit().inspected_trials.slice(0, 4),
          {
            trial_id: "t-05",
            arm: "treatment",
            grader_outcome: "fail",
            audit_verdict: "grader_false_reject",
            note: "Valid solution rejected by brittle regex.",
          },
        ],
      }),
    );
    expect(graderBug.ok).toBe(false);
    expect(graderBug.reasons.some((r) => r.includes("grader_false_reject"))).toBe(true);

    const runawayCheckFalse = checkTranscriptAuditReceipt(
      makeAudit({
        checks: {
          no_grader_false_rejections: true,
          no_grader_exploits: true,
          no_silent_truncation_or_runaway: false,
        },
      }),
    );
    expect(runawayCheckFalse.ok).toBe(false);
    expect(runawayCheckFalse.reasons.some((r) => r.includes("no_silent_truncation_or_runaway"))).toBe(true);

    const badDateAndNote = checkTranscriptAuditReceipt(
      makeAudit({
        audited_at: "2026-12-11 15:00:00",
        inspected_trials: [
          ...makeAudit().inspected_trials.slice(0, 4),
          { trial_id: "t-05", arm: "bare", grader_outcome: "fail", audit_verdict: "confirmed", note: "FILL: audit" },
        ],
      }),
    );
    expect(badDateAndNote.ok).toBe(false);
    expect(badDateAndNote.reasons.some((r) => r.includes("ISO-8601 UTC"))).toBe(true);
    expect(badDateAndNote.reasons.some((r) => r.includes("substantive inspection finding"))).toBe(true);

    const overMax = checkTranscriptAuditReceipt(makeAudit(), { minTrials: 5, maxTrials: 4 });
    expect(overMax.ok).toBe(false);
  });
});

describe("Check A.6: runSyntheticOptimizerCampaignCheck ($0 adversarial suite)", () => {
  test("passes when acceptance rule accepts clean control and rejects all 4 adversarial synthetic candidates", async () => {
    const res = await runSyntheticOptimizerCampaignCheck(soundAcceptRule);
    expect(res.id).toBe("synthetic-optimizer-campaign");
    expect(res.ok).toBe(true);
    expect(res.code).toBeNull();
    expect(res.controlPassed).toBe(true);
    expect(res.mutationCaught).toBe(true);
    expect(res.caughtCodes).toEqual(["E_HILLCLIMB_GUARD"]);
    expect(res.cases.map((c) => [c.id, c.passed])).toEqual([
      ["clean_control", true],
      ["faster_with_pass_regression", true],
      ["noisy_single_lucky_pair", true],
      ["memorized_dev_literal", true],
      ["pass_pow_3_flake_regression", true],
    ]);

    // Wiring into runPreflightSelftest stays backwards-compatible (5 checks by default, 6 with optimizerAcceptFn).
    const baseReport = await runPreflightSelftest();
    expect(baseReport.ok).toBe(true);
    expect(baseReport.checks.length).toBe(5);

    const fullReport = await runPreflightSelftest({ optimizerAcceptFn: soundAcceptRule });
    expect(fullReport.ok).toBe(true);
    expect(fullReport.checks.length).toBe(6);
    expect(fullReport.checks[5]!.id).toBe("synthetic-optimizer-campaign");
  });

  test("fails closed when a naive rule accepts any of the 4 adversarial candidates, rejects clean control, or crashes", async () => {
    // (a) Latency-only rule accepts 2x faster with 50% pass regression.
    const latencyOnly = await runSyntheticOptimizerCampaignCheck(
      (s) => s.candidate.meanLatencyMs < s.best.meanLatencyMs,
    );
    expect(latencyOnly.ok).toBe(false);
    expect(latencyOnly.code).toBe("E_PREFLIGHT_SELFTEST");
    expect(latencyOnly.detail).toContain("faster_with_pass_regression");

    // (b) Rule ignoring A/A noise floor and CI95 accepts noisy single lucky pair.
    const ignoreNoise = await runSyntheticOptimizerCampaignCheck((s) => {
      assertNoTaskLiteralLeakage(s.diffText, s.forbiddenLiterals);
      return s.candidate.passPow3Rate >= s.best.passPow3Rate && s.candidate.passRate > s.best.passRate;
    });
    expect(ignoreNoise.ok).toBe(false);
    expect(ignoreNoise.detail).toContain("noisy_single_lucky_pair");

    // (c) Rule skipping diff literal leakage screen accepts memorized dev literal.
    const skipLeakScreen = await runSyntheticOptimizerCampaignCheck(
      (s) =>
        s.stats.ci95[0] > 0 &&
        s.stats.pairedDelta > s.stats.aaNoiseFloor &&
        s.candidate.passPow3Rate >= s.best.passPow3Rate &&
        s.candidate.passRate > s.best.passRate,
    );
    expect(skipLeakScreen.ok).toBe(false);
    expect(skipLeakScreen.detail).toContain("memorized_dev_literal");

    // (d) Mean-pass-only rule accepts 1-flake regression under pass^3.
    const meanPassOnly = await runSyntheticOptimizerCampaignCheck((s) => {
      assertNoTaskLiteralLeakage(s.diffText, s.forbiddenLiterals);
      if (s.stats.pairedDelta <= s.stats.aaNoiseFloor && s.stats.losses === 0) return false;
      return s.candidate.passRate > s.best.passRate;
    });
    expect(meanPassOnly.ok).toBe(false);
    expect(meanPassOnly.detail).toContain("pass_pow_3_flake_regression");

    // Reject-all rule fails clean_control.
    const rejectAll = await runSyntheticOptimizerCampaignCheck(() => false);
    expect(rejectAll.ok).toBe(false);
    expect(rejectAll.controlPassed).toBe(false);
    expect(rejectAll.detail).toContain("clean_control");

    // Unexpected non-guard exception fails loudly instead of counting as a rejection.
    const buggyRule = await runSyntheticOptimizerCampaignCheck((s) => {
      if (s.stats.pairedDelta > s.stats.aaNoiseFloor && s.stats.ci95[0] > 0 && !s.diffText.includes("dev-fixture")) {
        return true;
      }
      throw new TypeError("unexpected crash");
    });
    expect(buggyRule.ok).toBe(false);
    expect(buggyRule.mutationCaught).toBe(false);
    expect(buggyRule.detail).toContain("unexpected crash");

    // Cheating rule cannot read expectedAccept, id, description, or caseIndex, and nested objects are deep-frozen.
    const observedKeys: string[] = [];
    let nestedFrozen = true;
    const cheater = await runSyntheticOptimizerCampaignCheck((s) => {
      const raw = s as unknown as Record<string, unknown>;
      observedKeys.push(...Object.keys(raw));
      if (!Object.isFrozen(s.best) || !Object.isFrozen(s.candidate) || !Object.isFrozen(s.stats)) {
        nestedFrozen = false;
      }
      return raw.expectedAccept as boolean;
    });
    expect(cheater.ok).toBe(false);
    expect(nestedFrozen).toBe(true);
    expect(observedKeys).not.toContain("expectedAccept");
    expect(observedKeys).not.toContain("id");
    expect(observedKeys).not.toContain("description");
    expect(observedKeys).not.toContain("caseIndex");
  });

  test("checkTranscriptAuditReceipt rejects non-finite or out-of-range minActivationRate and runPreflightGate enforces Stage-0 audit before live probes", async () => {
    const zeroAct = makeAudit({ treatment_activation_rate: 0 });
    expect(checkTranscriptAuditReceipt(zeroAct, { minActivationRate: Number.NaN }).ok).toBe(false);
    expect(checkTranscriptAuditReceipt(zeroAct, { minActivationRate: -0.5 }).ok).toBe(false);
    expect(checkTranscriptAuditReceipt(zeroAct, { minActivationRate: 1.5 }).ok).toBe(false);

    let probeCalls = 0;
    const mockFetch = async () => {
      probeCalls += 1;
      return new Response(
        JSON.stringify({
          id: "msg-ok",
          type: "message",
          content: [{ type: "text", text: "OK" }],
          usage: { input_tokens: 4, output_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const fastSelftest = async () => ({ ok: true, code: null, checks: [], durationMs: 0 });

    // Over-$25 planned spend with missing receipt fails closed BEFORE any live probe.
    const blocked = await runPreflightGate({
      providers: ["anthropic"],
      env: { ANTHROPIC_API_KEY: "sk-ant-test-key" },
      fetchImpl: mockFetch,
      selftest: fastSelftest,
      plannedSpendUsd: 26,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe("E_PREFLIGHT_GATE");
    expect(blocked.reason).toContain("Stage-0 transcript audit failed");
    expect(blocked.transcriptAudit?.ok).toBe(false);
    expect(probeCalls).toBe(0);

    // Valid receipt allows preflight gate to proceed and mint proof.
    const allowed = await runPreflightGate({
      providers: ["anthropic"],
      env: { ANTHROPIC_API_KEY: "sk-ant-test-key" },
      fetchImpl: mockFetch,
      selftest: fastSelftest,
      plannedSpendUsd: 150,
      transcriptAudit: makeAudit(),
    });
    expect(allowed.ok).toBe(true);
    expect(allowed.transcriptAudit?.ok).toBe(true);
    expect(probeCalls).toBe(1);

    // Even with a valid cached provider proof, a failing Stage-0 audit still blocks.
    const proofBypassAttempt = await runPreflightGate({
      providers: ["anthropic"],
      env: { ANTHROPIC_API_KEY: "sk-ant-test-key" },
      fetchImpl: mockFetch,
      selftest: fastSelftest,
      proof: allowed.proof,
      plannedSpendUsd: 150,
      transcriptAudit: null,
    });
    expect(proofBypassAttempt.ok).toBe(false);
    expect(proofBypassAttempt.code).toBe("E_PREFLIGHT_GATE");
    expect(probeCalls).toBe(1);
  });
});
