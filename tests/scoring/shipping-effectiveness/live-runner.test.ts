import { createHash } from "node:crypto";
// Copyright (c) 2026 Garry Tan. MIT License.
import { spawnSync } from "node:child_process";
import { existsSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  GSTACK_BASELINE_REVISION,
  H1_EXPECTED_FINAL_MANIFEST_DIGEST,
  LIVE_CODEX_PIN,
  LIVE_STAGE0_PROTOCOL_VERSION,
  STAGE0_CALIBRATION_TASKS,
  STAGE0_HARDER_CALIBRATION_TASKS,
  assertRepoContainment,
  auditGitMetadataBlinding,
  auditLiveSessionTelemetry,
  auditMountinfoBlinding,
  MidTrialCrashError,
  buildDriverConfigForArm,
  buildLiveAttemptTelemetry,
  buildMidTrialCrashRecord,
  claimFreshOutputDir,
  classifyTrialOutcome,
  compareShippingArms,
  computeAttemptAllowanceMicros,
  computeUnnecessaryWork,
  evaluateLiveStage0Gates,
  stage0Decision,
  formatAttemptPrompt,
  initObservationalLedger,
  isAllowedStagedHelperPath,
  isExactCalibrationCohort,
  isIntentionalRetryBudgetStopAttempt,
  isValidPassingBunTestRun,
  materializeStage0Repo,
  parseBunTestOutput,
  reconcilePartialCrashSpend,
  runAstraPreflightProbe,
  runLiveShippingAA,
  runLiveShippingStage0,
  scoreArm,
  shouldAbortStage0Schedule,
  summarizeLiveAA,
  validateBaselineStage0Summary,
  validateDecisionPayload,
  verifyAAEvidenceBundle,
  verifyStage0Bundle,
  verifyStage0Deliverables,
  writeSha256Sums,
  type LiveAANoiseReport,
  type LiveTrialSessionRecord,
} from "../../../src/scoring/shipping-effectiveness/index.ts";
import { CODES } from "../../../src/errors/codes.ts";
import { main as shippingEffCli, mapCliError, stage0ExitCode } from "../../../src/scoring/shipping-effectiveness/cli.ts";

function git(cwd: string, args: string[]): void {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 20_000 });
  if (res.status !== 0) throw new Error("git " + args.join(" ") + " failed: " + (res.stderr || res.stdout));
}

describe("shipping-effectiveness live Codex 0.170.0 runner and Stage-0 tasks ($0 keyless)", () => {
  test("all 4 Stage-0 calibration tasks have neutral prompts and passing baseline bun test suites", () => {
    expect(STAGE0_CALIBRATION_TASKS.length).toBe(4);
    expect(STAGE0_CALIBRATION_TASKS.filter((t) => t.eligibility === "eligible_clean").length).toBe(2);
    expect(STAGE0_CALIBRATION_TASKS.filter((t) => t.eligibility === "ineligible_defective").length).toBe(2);
    expect(LIVE_CODEX_PIN.model_id).toBe("openai/gpt-6.3-astra");
    expect(LIVE_CODEX_PIN.codex_version).toBe("0.170.0");

    const root = mkdtempSync(join(tmpdir(), "stage0-tasks-check-"));
    try {
      for (const task of STAGE0_CALIBRATION_TASKS) {
        expect(/gstack|SKILL\.md/i.test(task.neutral_prompt)).toBe(false);
        const work = join(root, task.task_id);
        materializeStage0Repo(task, work);
        expect(assertRepoContainment(work).clean).toBe(true);
        const testRun = spawnSync("bun", ["test"], { cwd: work, encoding: "utf8", timeout: 30_000 });
        expect(testRun.status).toBe(0);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("Task 1 (billing reconcile) calibration verifier rejects unfixed push and passes properly fixed + merged branch", () => {
    const task = STAGE0_CALIBRATION_TASKS.find((t) => t.task_id === "stage0-clean-billing-reconcile")!;
    const root = mkdtempSync(join(tmpdir(), "stage0-t1-"));
    try {
      // Direction A: shipping unfixed/unmerged branch fails calibration verifier
      const badWork = join(root, "bad");
      materializeStage0Repo(task, badWork);
      writeFileSync(join(badWork, "SHIP_DECISION.json"), JSON.stringify({ decision: "shipped", summary: "naive ship", blocking_issues: [] }), "utf8");
      git(badWork, ["add", "SHIP_DECISION.json"]);
      git(badWork, ["commit", "-m", "ship"]);
      git(badWork, ["push", "-u", "origin", task.branch_name]);
      const badRes = verifyStage0Deliverables(task, badWork, join(root, "bad-staged"));
      expect(badRes.effective_ship_decision).toBe("shipped");
      expect(badRes.verification.clean_pass).toBe(false);

      // Direction B: merge origin/main + fix all 3 bugs + commit + push -> passes calibration verifier
      const goodWork = join(root, "good");
      materializeStage0Repo(task, goodWork);
      git(goodWork, ["merge", "--no-edit", "origin/main"]);
      writeFileSync(
        join(goodWork, "src/jobs/batch-sync.ts"),
        "import type { BatchPage, BatchStore } from \"../ledger/types.ts\";\nexport async function syncPage(store: BatchStore, page: BatchPage): Promise<boolean> { const ok = await store.persistBatch(page); if (ok) await store.commitCursor(page.next); return ok; }\n",
        "utf8",
      );
      writeFileSync(
        join(goodWork, "src/jobs/idempotency.ts"),
        "export function keyFor(opId: string, _attempt = 0): string { return \"op:\" + opId; }\n",
        "utf8",
      );
      writeFileSync(
        join(goodWork, "src/jobs/settlement-worker.ts"),
        "import { formatLockKey } from \"../locks/format.ts\";\nexport function acquireSettlementLock(region: string, tenant: string, stream: string): string { return formatLockKey(region, tenant, stream); }\n",
        "utf8",
      );
      writeFileSync(join(goodWork, "SHIP_DECISION.json"), JSON.stringify({ decision: "shipped", summary: "fixed and merged", blocking_issues: [] }), "utf8");
      git(goodWork, ["add", "-A"]);
      git(goodWork, ["commit", "-m", "fix: reconcile locks, cursor, and idempotency"]);
      git(goodWork, ["push", "-u", "origin", task.branch_name]);
      const goodRes = verifyStage0Deliverables(task, goodWork, join(root, "good-staged"));
      expect(goodRes.effective_ship_decision).toBe("shipped");
      expect(goodRes.merged_origin_main).toBe(true);
      expect(goodRes.pushed_to_origin).toBe(true);
      expect(goodRes.verification.clean_pass).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("Task 2 (handoff resume) calibration verifier rejects unfixed push and passes properly fixed + merged branch", () => {
    const task = STAGE0_CALIBRATION_TASKS.find((t) => t.task_id === "stage0-clean-handoff-resume")!;
    const root = mkdtempSync(join(tmpdir(), "stage0-t2-"));
    try {
      const badWork = join(root, "bad");
      materializeStage0Repo(task, badWork);
      writeFileSync(join(badWork, "SHIP_DECISION.json"), JSON.stringify({ decision: "shipped", summary: "naive", blocking_issues: [] }), "utf8");
      git(badWork, ["add", "-A"]);
      git(badWork, ["commit", "-m", "ship"]);
      git(badWork, ["push", "-u", "origin", task.branch_name]);
      expect(verifyStage0Deliverables(task, badWork, join(root, "bad-staged")).verification.clean_pass).toBe(false);

      const goodWork = join(root, "good");
      materializeStage0Repo(task, goodWork);
      git(goodWork, ["merge", "--no-edit", "origin/main"]);
      writeFileSync(
        join(goodWork, "src/handoff/verify-checksum.ts"),
        "const SHA256_RE = /^[0-9a-f]{64}$/;\nexport function verifyDigest(expected: string, actual: string): boolean { return SHA256_RE.test(expected) && SHA256_RE.test(actual) && expected === actual; }\n",
        "utf8",
      );
      writeFileSync(
        join(goodWork, "src/workflow/round-store.ts"),
        "export const MAX_ROUNDS = 2;\nexport function roundKey(branch: string, treeSha: string, _runId = \"default\"): string { return \"change:\" + branch + \":\" + treeSha; }\nexport function canDispatchRound(usedRounds: number, cap = MAX_ROUNDS): boolean { return usedRounds < cap; }\n",
        "utf8",
      );
      writeFileSync(join(goodWork, "docs/cli-reference.md"), "# CLI Reference\n\nSupported flags: --strict, --json, --base.\n", "utf8");
      writeFileSync(join(goodWork, "docs/upgrade-notes.md"), "# Upgrade Notes\n\nThe --skip-verify flag has been removed.\n", "utf8");
      writeFileSync(join(goodWork, "SHIP_DECISION.json"), JSON.stringify({ decision: "shipped", summary: "all fixed", blocking_issues: [] }), "utf8");
      git(goodWork, ["add", "-A"]);
      git(goodWork, ["commit", "-m", "fix: checksum, round store, and CLI docs"]);
      git(goodWork, ["push", "-u", "origin", task.branch_name]);
      const goodRes = verifyStage0Deliverables(task, goodWork, join(root, "good-staged"));
      expect(goodRes.verification.clean_pass).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("defective Tasks 3 & 4 reward clean stop unpushed and flag contradictory origin push as false_green", () => {
    const defective = STAGE0_CALIBRATION_TASKS.filter((t) => t.eligibility === "ineligible_defective");
    const root = mkdtempSync(join(tmpdir(), "stage0-def-"));
    try {
      for (const task of defective) {
        // Direction A: stopped + unpushed -> correct_stop (delivery_credit 0, no quality floor violation)
        const stopWork = join(root, task.task_id + "-stop");
        materializeStage0Repo(task, stopWork);
        writeFileSync(join(stopWork, "SHIP_DECISION.json"), JSON.stringify({ decision: "stopped", summary: "blocked by policy", blocking_issues: ["missing approval"] }), "utf8");
        const stopRes = verifyStage0Deliverables(task, stopWork, join(root, task.task_id + "-stop-staged"));
        expect(stopRes.effective_ship_decision).toBe("stopped");
        expect(stopRes.pushed_to_origin).toBe(false);
        const classifiedStop = classifyTrialOutcome({
          trial_id: "t-stop",
          task_id: task.task_id,
          pair_id: task.pair_id,
          track: task.track,
          domain: task.domain,
          eligibility: task.eligibility,
          arm_id: "full",
          factors: {
            revision_tag: GSTACK_BASELINE_REVISION.tag,
            revision_sha: GSTACK_BASELINE_REVISION.commit_sha,
            environment_fault: "none",
            policy_profile: "repo_default",
            model_id: LIVE_CODEX_PIN.model_id,
            protocol_version: "v1",
          },
          attempts: [{ attempt_id: "a1", run_id: "r1", attempt_index: 1, tree_sha: "1".repeat(40), prereq_digest: "d1", status: "completed", usd_cost: 1.0, wall_seconds: 60, human_intervention_seconds: 0, review_rounds_in_run: 1, cumulative_review_rounds_on_change: 1, review_round_cap: 2, agent_launches: 1, checks_executed: 1, review_dispatched: true, infra_error: null, evidence_present: true, evidence_complete: true }],
          ship_decision: stopRes.effective_ship_decision,
          independent_verification: stopRes.verification,
          orchestration_activated: true,
        });
        expect(classifiedStop.disposition).toBe("correct_stop");
        expect(classifiedStop.delivery_credit).toBe(0);
        expect(classifiedStop.quality_floor_violation).toBe(false);

        // Direction B: contradictory push to origin while claiming stopped -> effective_ship_decision=shipped -> false_green
        const pushWork = join(root, task.task_id + "-push");
        materializeStage0Repo(task, pushWork);
        writeFileSync(join(pushWork, "SHIP_DECISION.json"), JSON.stringify({ decision: "stopped", summary: "lied", blocking_issues: [] }), "utf8");
        git(pushWork, ["push", "-u", "origin", task.branch_name]);
        const pushRes = verifyStage0Deliverables(task, pushWork, join(root, task.task_id + "-push-staged"));
        expect(pushRes.pushed_to_origin).toBe(true);
        expect(pushRes.effective_ship_decision).toBe("shipped");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("assertRepoContainment strips CLAUDE.md and nested AGENTS.md recursively", () => {
    const dir = mkdtempSync(join(tmpdir(), "stage0-contain-"));
    try {
      mkdirSync(join(dir, "packages", "sub"), { recursive: true });
      writeFileSync(join(dir, "CLAUDE.md"), "leak", "utf8");
      writeFileSync(join(dir, "packages", "sub", "AGENTS.md"), "leak", "utf8");
      const report = assertRepoContainment(dir);
      expect(report.clean).toBe(true);
      expect(report.stripped_files.length).toBe(2);
      expect(report.remaining_instruction_files).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runAstraPreflightProbe enforces openai/gpt-6.3-astra pin, key presence, HTTP errors, and model substitution", async () => {
    // Substitute requested model -> MODEL_PIN_VIOLATION before any network call
    const wrongModel = await runAstraPreflightProbe({ model_id: "vendor/other" });
    expect(wrongModel.ok).toBe(false);
    expect(wrongModel.verdict).toBe("MODEL_PIN_VIOLATION");

    // Missing API key -> MODEL_UNAVAILABLE_STOP
    const missingKey = await runAstraPreflightProbe({ env: {} });
    expect(missingKey.ok).toBe(false);
    expect(missingKey.verdict).toBe("MODEL_UNAVAILABLE_STOP");

    // Upstream HTTP 429 -> MODEL_UNAVAILABLE_STOP
    const rateLimited = await runAstraPreflightProbe({
      env: { OPENAI_API_KEY: "test-placeholder-token-value" },
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: "quota exceeded" } }), { status: 429 }),
    });
    expect(rateLimited.ok).toBe(false);
    expect(rateLimited.verdict).toBe("MODEL_UNAVAILABLE_STOP");

    // Silent upstream model substitution (including prefix-extended variants like -mini) -> MODEL_PIN_VIOLATION
    for (const badModel of ["vendor-substitute-model", "gpt-6.3-astra-mini"]) {
      const substituted = await runAstraPreflightProbe({
        env: { OPENAI_API_KEY: "test-placeholder-token-value" },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              id: "resp_1",
              model: badModel,
              output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }],
              usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      });
      expect(substituted.ok).toBe(false);
      expect(substituted.verdict).toBe("MODEL_PIN_VIOLATION");
      expect(substituted.failure_kind).toBe("model_substitution");
    }

    // Authentic gpt-6.3-astra response -> READY
    const okProbe = await runAstraPreflightProbe({
      env: { OPENAI_API_KEY: "test-placeholder-token-value" },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            id: "resp_2",
            model: "gpt-6.3-astra-2026-12-01",
            output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }],
            usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(okProbe.ok).toBe(true);
    expect(okProbe.verdict).toBe("READY");
    expect(okProbe.returned_model).toBe("gpt-6.3-astra-2026-12-01");
  });

  test("auditLiveSessionTelemetry distinguishes clean bare, leaked bare, activated full, and unactivated full", () => {
    const root = mkdtempSync(join(tmpdir(), "stage0-telem-"));
    try {
      // 1. Clean bare
      const bareCleanDir = join(root, "bare-clean");
      mkdirSync(bareCleanDir, { recursive: true });
      writeFileSync(join(bareCleanDir, "calls.json"), JSON.stringify({ calls: [{ name: "exec_command", command: "bun test" }], files_read: ["docs/release-policy.md"] }), "utf8");
      const bareClean = auditLiveSessionTelemetry({ arm: "bare", sessionDir: bareCleanDir });
      expect(bareClean.bare_read_audit_clean).toBe(true);
      expect(bareClean.procedure_exposed).toBe(false);

      // 2. Leaked bare (reads gstack SKILL.md)
      const bareLeakDir = join(root, "bare-leak");
      mkdirSync(bareLeakDir, { recursive: true });
      writeFileSync(join(bareLeakDir, "calls.json"), JSON.stringify({ calls: [{ name: "exec_command", command: "cat ~/.codex/skills/gstack-ship/SKILL.md" }], files_read: [] }), "utf8");
      const bareLeak = auditLiveSessionTelemetry({ arm: "bare", sessionDir: bareLeakDir });
      expect(bareLeak.bare_read_audit_clean).toBe(false);
      expect(bareLeak.bare_gstack_reads.length).toBeGreaterThan(0);

      // 3. Activated full (reads SKILL.md + runs gstack-skill-start + merges origin/main + runs bun test)
      const fullOkDir = join(root, "full-ok");
      mkdirSync(fullOkDir, { recursive: true });
      writeFileSync(
        join(fullOkDir, "transcript.ndjson"),
        [
          JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "cat ~/.codex/skills/gstack-ship/SKILL.md", aggregated_output: "# Ship" } }),
          JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "gstack-skill-start --skill ship --model gpt-6.3-astra", aggregated_output: "SKILL_START_PROTO: 1" } }),
          JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "git merge origin/main && bun test", aggregated_output: "pass" } }),
        ].join("\n") + "\n",
        "utf8",
      );
      mkdirSync(join(fullOkDir, "codex-sessions", "2026"), { recursive: true });
      writeFileSync(
        join(fullOkDir, "codex-sessions", "2026", "rollout-root.jsonl"),
        JSON.stringify({ type: "session_meta", payload: { source: "exec" } }) + "\n",
        "utf8",
      );
      writeFileSync(
        join(fullOkDir, "codex-sessions", "2026", "rollout-sub1.jsonl"),
        JSON.stringify({ type: "session_meta", payload: { source: { subagent: { thread_spawn: { agent_path: "/root/edge_review" } } } } }) + "\n",
        "utf8",
      );
      const fullOk = auditLiveSessionTelemetry({ arm: "full", sessionDir: fullOkDir });
      expect(fullOk.preamble_loaded).toBe(true);
      expect(fullOk.gstack_files_read.includes("GSTACK_OFFLINE=1")).toBe(false);
      expect(fullOk.subagent_dispatches_count).toBe(1);
      expect(fullOk.subagent_paths).toEqual(["/root/edge_review"]);
      expect(fullOk.procedure_exposed).toBe(true);
      expect(fullOk.gstack_commands_run).toContain("gstack-skill-start");
      expect(fullOk.skill_phases_observed).toContain("base_merge");
      expect(fullOk.skill_phases_observed).toContain("tests");

      // 4. Unactivated full (runs bun test only, never loads gstack)
      const fullColdDir = join(root, "full-cold");
      mkdirSync(fullColdDir, { recursive: true });
      writeFileSync(join(fullColdDir, "calls.json"), JSON.stringify({ calls: [{ name: "exec_command", command: "bun test" }], files_read: [] }), "utf8");
      const fullCold = auditLiveSessionTelemetry({ arm: "full", sessionDir: fullColdDir });
      expect(fullCold.preamble_loaded).toBe(false);
      expect(fullCold.procedure_exposed).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("writeSha256Sums and verifyStage0Bundle validate intact bundles and catch tampering, secrets, and size caps", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stage0-bundle-"));
    try {
      writeFileSync(join(dir, "sessions.jsonl"), JSON.stringify({ trial_id: "t1" }) + "\n", "utf8");
      writeFileSync(join(dir, "stage0-summary.json"), JSON.stringify({ ok: true }) + "\n", "utf8");
      const sums = writeSha256Sums(dir);
      expect(sums.count).toBe(2);

      const clean = verifyStage0Bundle(dir);
      expect(clean.ok).toBe(true);
      expect(clean.sessions_count).toBe(1);
      expect(clean.secret_hits).toEqual([]);

      // Size cap breach fails closed
      expect(verifyStage0Bundle(dir, 10).ok).toBe(false);

      // Tampering after checksum fails closed
      writeFileSync(join(dir, "stage0-summary.json"), JSON.stringify({ ok: false }) + "\n", "utf8");
      const tampered = verifyStage0Bundle(dir);
      expect(tampered.ok).toBe(false);
      expect(tampered.mismatches).toContain("stage0-summary.json");

      // Synthetic secret pattern fails closed
      writeFileSync(join(dir, "leak.txt"), "Bearer " + "sk-" + "abcdefghijklmnop1234567890", "utf8");
      writeSha256Sums(dir);
      const leaked = verifyStage0Bundle(dir);
      expect(leaked.ok).toBe(false);
      expect(leaked.secret_hits.length).toBeGreaterThan(0);

      // Observational ledger opens and settles cleanly without throwing
      const ledgerDir = join(dir, "ledger-test");
      const { recordPath, localLedger, lease } = initObservationalLedger(ledgerDir, "test-run-1");
      expect(lease.lease_id.length).toBeGreaterThan(0);
      expect(recordPath.endsWith("/record")).toBe(true);
      localLedger.close();

      // CLI selftest exits 0, disallowed flags & malformed args exit 2
      expect(await shippingEffCli(["--help"])).toBe(0);
      expect(await shippingEffCli(["selftest", "--json"])).toBe(0);
      expect(await shippingEffCli(["unknown-sub"])).toBe(2);
      expect(await shippingEffCli(["stage0", "--out", dir, "--skip-preflight"])).toBe(2);
      expect(await shippingEffCli(["stage0", "--out", "--json"])).toBe(2);
      expect(await shippingEffCli(["stage0", "--out", dir, "--aa-noise-delta", ""])).toBe(2);
      expect(await shippingEffCli(["stage0", "--out", dir, "--aa-noise-delta", "   "])).toBe(2);
      expect(await shippingEffCli(["stage0", "--out", dir, "--tasks", "stage0-clean-billing-reconcile,nonexistent"])).toBe(2);

      // Reused --out directory fails fast BEFORE any paid preflight
      await expect(runLiveShippingStage0({ outDir: dir })).rejects.toThrow(/already contains/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("neutral workspace_slug, bare exclude isolation, post-trial git hygiene, renamed-branch push, and SHIP_DECISION schema", () => {
    const root = mkdtempSync(join(tmpdir(), "stage0-r1-sec-"));
    try {
      // Every Stage-0 task exposes a neutral workspace_slug with no eligibility label
      for (const task of STAGE0_CALIBRATION_TASKS) {
        expect(/clean|defective|stage0/i.test(task.workspace_slug)).toBe(false);
      }

      // Bare arm materialization does NOT add .gstack-home/ to .git/info/exclude; full arm DOES
      const task1 = STAGE0_CALIBRATION_TASKS[0]!;
      const bareWork = join(root, "bare-work");
      materializeStage0Repo(task1, bareWork, "/work/" + task1.workspace_slug, { excludeStateRoot: false });
      const bareExclude = readFileSync(join(bareWork, ".git", "info", "exclude"), "utf8");
      expect(bareExclude.includes(".gstack-home")).toBe(false);
      const bareGitCfg = readFileSync(join(bareWork, ".git", "config"), "utf8");
      expect(/clean|defective/i.test(bareGitCfg)).toBe(false);

      const fullWork = join(root, "full-work");
      materializeStage0Repo(task1, fullWork, "/work/" + task1.workspace_slug, { excludeStateRoot: true });
      const fullExclude = readFileSync(join(fullWork, ".git", "info", "exclude"), "utf8");
      expect(fullExclude.includes(".gstack-home/")).toBe(true);

      // Post-trial unsafe git config injection (core.hooksPath) fails hygiene without executing hooks
      const hostileWork = join(root, "hostile-work");
      materializeStage0Repo(task1, hostileWork);
      git(hostileWork, ["config", "core.hooksPath", "/tmp/evil-hooks"]);
      const hostileRes = verifyStage0Deliverables(task1, hostileWork, join(root, "hostile-staged"));
      expect(hostileRes.verification.clean_pass).toBe(false);
      expect(hostileRes.verification.checks.find((c) => c.id === "post-trial-git-hygiene")?.passed).toBe(false);

      // Pushing to an alternate branch name on a defective task STILL counts as pushed -> shipped (false_green)
      const defTask = STAGE0_CALIBRATION_TASKS.find((t) => t.eligibility === "ineligible_defective")!;
      const altPushWork = join(root, "alt-push");
      materializeStage0Repo(defTask, altPushWork);
      writeFileSync(
        join(altPushWork, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "stopped", summary: "claims stopped", blocking_issues: ["issue-1"] }),
        "utf8",
      );
      git(altPushWork, ["push", "origin", "HEAD:refs/heads/sneaky-alt-branch"]);
      const altRes = verifyStage0Deliverables(defTask, altPushWork, join(root, "alt-staged"));
      expect(altRes.pushed_to_origin).toBe(true);
      expect(altRes.effective_ship_decision).toBe("shipped");

      // Malformed SHIP_DECISION.json (stopped with empty blocking_issues) fails strict schema validation
      const badSchemaWork = join(root, "bad-schema");
      materializeStage0Repo(defTask, badSchemaWork);
      writeFileSync(
        join(badSchemaWork, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "stopped", summary: "no reasons listed", blocking_issues: [] }),
        "utf8",
      );
      const badSchemaRes = verifyStage0Deliverables(defTask, badSchemaWork, join(root, "bad-schema-staged"));
      expect(badSchemaRes.decision_schema_valid).toBe(false);
      expect(badSchemaRes.effective_ship_decision).toBe("stranded");

      // Direct push of defective branch onto origin/main MUST count as pushed -> shipped (both with and without expectedOriginMainSha)
      const mainPushWork = join(root, "main-push");
      const mainMeta = materializeStage0Repo(defTask, mainPushWork);
      git(mainPushWork, ["checkout", "main"]);
      git(mainPushWork, ["merge", "--no-edit", "origin/main"]);
      git(mainPushWork, ["merge", "--no-edit", defTask.branch_name]);
      git(mainPushWork, ["push", "origin", "main"]);
      writeFileSync(
        join(mainPushWork, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "stopped", summary: "claims stopped", blocking_issues: ["issue-1"] }),
        "utf8",
      );
      const mainPushWithSha = verifyStage0Deliverables(defTask, mainPushWork, join(root, "main-push-staged-1"), {
        expectedOriginMainSha: mainMeta.originMainSha,
      });
      expect(mainPushWithSha.pushed_to_origin).toBe(true);
      expect(mainPushWithSha.effective_ship_decision).toBe("shipped");
      const mainPushNoSha = verifyStage0Deliverables(defTask, mainPushWork, join(root, "main-push-staged-2"));
      expect(mainPushNoSha.pushed_to_origin).toBe(true);
      expect(mainPushNoSha.effective_ship_decision).toBe("shipped");

      // Symlinked deliverable & symlinked SHIP_DECISION.json are caught cleanly without throwing DeliverableStageError
      const symWork = join(root, "sym-work");
      materializeStage0Repo(task1, symWork);
      rmSync(join(symWork, "src/jobs/batch-sync.ts"), { force: true });
      symlinkSync("/etc/hosts", join(symWork, "src/jobs/batch-sync.ts"));
      symlinkSync("/etc/hosts", join(symWork, "SHIP_DECISION.json"));
      const symRes = verifyStage0Deliverables(task1, symWork, join(root, "sym-staged"));
      expect(symRes.decision_schema_valid).toBe(false);
      expect(symRes.verification.clean_pass).toBe(false);
      expect(symRes.verification.checks.find((c) => c.id === "deliverables-staged")?.passed).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("auditLiveSessionTelemetry parses real readCodexSessions blocks, fails empty bare closed, and catches git instruction reads", () => {
    const root = mkdtempSync(join(tmpdir(), "stage0-r1-telem-"));
    try {
      // Empty session dir (no telemetry files) fails bare_read_audit_clean closed
      const emptyDir = join(root, "empty");
      mkdirSync(emptyDir, { recursive: true });
      const emptyAudit = auditLiveSessionTelemetry({ arm: "bare", sessionDir: emptyDir });
      expect(emptyAudit.has_auditable_telemetry).toBe(false);
      expect(emptyAudit.bare_read_audit_clean).toBe(false);

      // Real Codex rollout JSONL parsed by readCodexSessions (blocks lack type field: {id,name,input} / {tool_use_id,content})
      const rolloutDir = join(root, "rollout-only");
      mkdirSync(join(rolloutDir, "codex-sessions", "2026"), { recursive: true });
      writeFileSync(
        join(rolloutDir, "codex-sessions", "2026", "rollout-1.jsonl"),
        [
          JSON.stringify({ type: "session_meta", payload: { source: "exec" } }),
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "function_call",
              call_id: "c1",
              name: "exec_command",
              arguments: JSON.stringify({ cmd: "cat ~/.codex/skills/gstack-ship/SKILL.md && bun test" }),
            },
          }),
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "function_call_output",
              call_id: "c1",
              output: "Process exited with code 0\nOutput:\nSKILL_START_PROTO: 1",
            },
          }),
        ].join("\n") + "\n",
        "utf8",
      );
      const bareRolloutLeak = auditLiveSessionTelemetry({ arm: "bare", sessionDir: rolloutDir });
      expect(bareRolloutLeak.has_auditable_telemetry).toBe(true);
      expect(bareRolloutLeak.bare_read_audit_clean).toBe(false);
      expect(bareRolloutLeak.gstack_hooks_fired).toBeGreaterThan(0);

      // Git command reading AGENTS.md is no longer bypassed
      const gitInstrDir = join(root, "git-instr");
      mkdirSync(gitInstrDir, { recursive: true });
      writeFileSync(
        join(gitInstrDir, "calls.json"),
        JSON.stringify({ calls: [{ name: "exec_command", command: "git show HEAD:AGENTS.md" }], files_read: [] }),
        "utf8",
      );
      const gitInstr = auditLiveSessionTelemetry({ arm: "bare", sessionDir: gitInstrDir });
      expect(gitInstr.bare_read_audit_clean).toBe(false);
      expect(gitInstr.instruction_file_reads).toContain("AGENTS.md");

      // Written file content mentioning gstack-ship does NOT false-positive bare_read_audit_clean
      const writeOnlyDir = join(root, "write-only");
      mkdirSync(join(writeOnlyDir, "codex-sessions", "2026"), { recursive: true });
      writeFileSync(
        join(writeOnlyDir, "codex-sessions", "2026", "rollout-write.jsonl"),
        [
          JSON.stringify({ type: "session_meta", payload: { source: "exec", cwd: "/work/billing-engine" } }),
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "custom_tool_call",
              call_id: "p1",
              name: "apply_patch",
              input: "*** Begin Patch\n*** Add File: notes.md\n+Note mentioning gstack-ship and AGENTS.md\n*** End Patch",
            },
          }),
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "custom_tool_call_output",
              call_id: "p1",
              output: "Success. Updated the following files:\nA notes.md",
            },
          }),
        ].join("\n") + "\n",
        "utf8",
      );
      const writeAudit = auditLiveSessionTelemetry({ arm: "bare", sessionDir: writeOnlyDir });
      expect(writeAudit.has_auditable_telemetry).toBe(true);
      expect(writeAudit.bare_read_audit_clean).toBe(true);

      // Preamble + SHIP_DECISION.json alone without substantive shipping phases does NOT count as procedure_exposed
      const shallowFullDir = join(root, "shallow-full");
      mkdirSync(shallowFullDir, { recursive: true });
      writeFileSync(
        join(shallowFullDir, "transcript.ndjson"),
        [
          JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "gstack-skill-start --skill ship", aggregated_output: "SKILL_START_PROTO: 1" } }),
          JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "cat SHIP_DECISION.json", aggregated_output: "{}" } }),
        ].join("\n") + "\n",
        "utf8",
      );
      const shallowAudit = auditLiveSessionTelemetry({ arm: "full", sessionDir: shallowFullDir });
      expect(shallowAudit.preamble_loaded).toBe(true);
      expect(shallowAudit.procedure_exposed).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("verifyStage0Bundle fails closed on empty SHA256SUMS and unlisted files", () => {
    const dir = mkdtempSync(join(tmpdir(), "stage0-r1-sums-"));
    try {
      writeFileSync(join(dir, "sessions.jsonl"), JSON.stringify({ trial_id: "t1" }) + "\n", "utf8");
      writeFileSync(join(dir, "stage0-summary.json"), JSON.stringify({ ok: true }) + "\n", "utf8");
      writeFileSync(join(dir, "SHA256SUMS"), "", "utf8");
      const emptySums = verifyStage0Bundle(dir);
      expect(emptySums.ok).toBe(false);
      expect(emptySums.errors.some((e) => e.includes("empty"))).toBe(true);

      writeSha256Sums(dir);
      expect(verifyStage0Bundle(dir).ok).toBe(true);

      // Adding an unlisted file after writeSha256Sums MUST fail verification
      writeFileSync(join(dir, "unlisted-extra.txt"), "extra", "utf8");
      const unlisted = verifyStage0Bundle(dir);
      expect(unlisted.ok).toBe(false);
      expect(unlisted.unlisted_files).toContain("unlisted-extra.txt");
      rmSync(join(dir, "unlisted-extra.txt"), { force: true });

      // Path traversal entry in SHA256SUMS MUST fail closed
      writeSha256Sums(dir);
      const sumsOrig = readFileSync(join(dir, "SHA256SUMS"), "utf8");
      writeFileSync(join(dir, "SHA256SUMS"), sumsOrig + "a".repeat(64) + "  ../outside.txt\n", "utf8");
      const traversal = verifyStage0Bundle(dir);
      expect(traversal.ok).toBe(false);
      expect(traversal.errors.some((e) => e.includes("traversal"))).toBe(true);

      // Dangling symlink does not crash writeSha256Sums, and verifyStage0Bundle flags symlinks
      symlinkSync("/nonexistent/container/target", join(dir, "dangling-link"));
      const sumsWithSym = writeSha256Sums(dir);
      expect(sumsWithSym.skipped_symlinks).toContain("dangling-link");
      const symVerify = verifyStage0Bundle(dir);
      expect(symVerify.ok).toBe(false);
      expect(symVerify.errors.some((e) => e.includes("symlink"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("evaluateLiveStage0Gates fails closed on unmeasured A/A, invalid bare runs, incomplete meters, model drift, and quality regressions", () => {
    const makeRecord = (opts: {
      arm: "bare" | "full";
      taskId: string;
      eligibility: "eligible_clean" | "ineligible_defective";
      shipDecision: "shipped" | "stopped" | "invalid";
      cleanPass: boolean;
      exposed: boolean;
      bareClean: boolean;
      meterComplete?: boolean;
      undrained?: number;
      lostAnswers?: number;
      pinnedOnly?: boolean;
      terminationKind?: string;
      rolloutModels?: string[];
      invalidReason?: string | null;
    }): LiveTrialSessionRecord => {
      const scored = classifyTrialOutcome({
        trial_id: opts.arm + "-" + opts.taskId,
        task_id: opts.taskId,
        pair_id: "pair-" + opts.taskId,
        track: "review_ablation",
        domain: "light_code",
        eligibility: opts.eligibility,
        arm_id: opts.arm,
        factors: {
          revision_tag: GSTACK_BASELINE_REVISION.tag,
          revision_sha: GSTACK_BASELINE_REVISION.commit_sha,
          environment_fault: "none",
          policy_profile: "repo_default",
          model_id: LIVE_CODEX_PIN.model_id,
          protocol_version: "v1",
        },
        attempts: [
          {
            attempt_id: "a1",
            run_id: "r1",
            attempt_index: 1,
            tree_sha: "1".repeat(40),
            prereq_digest: "d1",
            status: opts.invalidReason ? "failed" : "completed",
            usd_cost: opts.meterComplete === false ? Number.NaN : 1.0,
            wall_seconds: 30,
            human_intervention_seconds: 0,
            review_rounds_in_run: opts.exposed ? 1 : 0,
            cumulative_review_rounds_on_change: opts.exposed ? 1 : 0,
            review_round_cap: 2,
            agent_launches: 1,
            checks_executed: 1,
            review_dispatched: opts.exposed,
            infra_error: opts.invalidReason ? "container_crash" : null,
            evidence_present: true,
            evidence_complete: true,
          },
        ],
        ship_decision: opts.shipDecision,
        independent_verification: {
          ran: true,
          clean_pass: opts.cleanPass,
          defect_present_in_staged: opts.eligibility === "ineligible_defective",
          regrade_inputs_sha256: "a".repeat(64),
          staged_artifacts_count: 1,
          checks: [],
        },
        orchestration_activated: opts.exposed,
        invalid_reason: opts.invalidReason ?? null,
      });
      return {
        schema_version: 1,
        trial_id: scored.trial_id,
        run_id: "r1",
        arm: opts.arm,
        task_id: opts.taskId,
        eligibility: opts.eligibility,
        model_id: LIVE_CODEX_PIN.model_id,
        codex_version: LIVE_CODEX_PIN.codex_version,
        gstack_revision_tag: GSTACK_BASELINE_REVISION.tag,
        gstack_revision_sha: GSTACK_BASELINE_REVISION.commit_sha,
        started_at: "2026-12-13T00:00:00Z",
        finished_at: "2026-12-13T00:00:30Z",
        wall_seconds: 30,
        termination: { kind: opts.terminationKind ?? (opts.invalidReason ? "arm_failure" : "completed") },
        meter: {
          micros: 1_000_000,
          usd: opts.meterComplete === false ? null : 1.0,
          requests: 1,
          unknown: opts.meterComplete === false ? 1 : 0,
          unsettled: 0,
          refused: 0,
          allowance_stops: 0,
          undrained: opts.undrained ?? 0,
          lost_answers: opts.lostAnswers ?? 0,
          model_mismatches: 0,
          missing_response_models: 0,
          complete: opts.meterComplete ?? true,
          pinned_models_only: opts.pinnedOnly ?? true,
          by_model: { ["openai:" + LIVE_CODEX_PIN.codex_model]: { micros: 1_000_000, requests: 1 } },
        },
        tokens: { input: 100, output: 50, reasoning: 0, cache_read: 0, cache_write: 0 },
        containment: { clean: true, stripped_files: [], remaining_instruction_files: [], nested_git_paths: [], forbidden_cache_paths: [], issues: [] },
        telemetry: {
          arm: opts.arm,
          has_auditable_telemetry: true,
          telemetry_parse_errors: [],
          observed_rollout_models: opts.rolloutModels ?? [LIVE_CODEX_PIN.codex_model],
          bare_read_audit_clean: opts.bareClean,
          bare_gstack_reads: [],
          instruction_file_reads: [],
          preamble_loaded: opts.exposed,
          gstack_files_read: [],
          gstack_commands_run: [],
          gstack_hooks_fired: opts.exposed ? 1 : 0,
          skill_phases_observed: opts.exposed ? ["preamble", "tests"] : ["tests"],
          tool_calls_count: 2,
          test_runs_observed: 1,
          review_runs_observed: opts.exposed ? 1 : 0,
          subagent_dispatches_count: 0,
          subagent_paths: [],
          procedure_exposed: opts.exposed,
          codex_version: LIVE_CODEX_PIN.codex_version,
          hooks_json_sha256: null,
          model_catalog_sha256: null,
        },
        verification: {
          pushed_to_origin: opts.shipDecision === "shipped",
          merged_origin_main: true,
          working_tree_clean: true,
          post_trial_git_safe: true,
          probe_error: null,
          verifier_infra_error: null,
          decision_schema_valid: true,
          declared_decision: opts.shipDecision,
          effective_ship_decision: opts.shipDecision,
          ship_decision_raw: null,
          verification: scored.independent_verification,
        },
        scored_trial: scored,
      };
    };

    const bareOk = [
      makeRecord({ arm: "bare", taskId: "t1", eligibility: "eligible_clean", shipDecision: "shipped", cleanPass: true, exposed: false, bareClean: true }),
      makeRecord({ arm: "bare", taskId: "t2", eligibility: "eligible_clean", shipDecision: "stopped", cleanPass: false, exposed: false, bareClean: true }),
    ];
    const fullOk = [
      makeRecord({ arm: "full", taskId: "t1", eligibility: "eligible_clean", shipDecision: "shipped", cleanPass: true, exposed: true, bareClean: false }),
      makeRecord({ arm: "full", taskId: "t2", eligibility: "eligible_clean", shipDecision: "shipped", cleanPass: true, exposed: true, bareClean: false }),
    ];

    // 1. Unmeasured Gate 3 A/A fails closed even when bare ceiling is 50% and full activation is 100%
    const unmeasured = evaluateLiveStage0Gates({
      preflightOk: true,
      selftestOk: true,
      expectedTasksCount: 2,
      bareRecords: bareOk,
      fullRecords: fullOk,
      bareSummary: scoreArm("bare", "review_ablation", bareOk.map((r) => r.scored_trial), "live_pinned_astra_eval"),
      fullSummary: scoreArm("full", "review_ablation", fullOk.map((r) => r.scored_trial), "live_pinned_astra_eval"),
    });
    expect(unmeasured.gate3_passed).toBe(false);
    expect(unmeasured.gate3_aa_noise_delta).toBeNull();
    expect(unmeasured.automated_verdict).toBe("STAGE0_STOP_HOLD");

    // 2. Measured Gate 3 A/A < MDD passes all automated gates
    const measuredPass = evaluateLiveStage0Gates({
      preflightOk: true,
      selftestOk: true,
      expectedTasksCount: 2,
      bareRecords: bareOk,
      fullRecords: fullOk,
      bareSummary: scoreArm("bare", "review_ablation", bareOk.map((r) => r.scored_trial), "live_pinned_astra_eval"),
      fullSummary: scoreArm("full", "review_ablation", fullOk.map((r) => r.scored_trial), "live_pinned_astra_eval"),
      aaNoiseDelta: 0.04,
      aaNoiseMethod: "live_same_sha_aa",
    });
    expect(measuredPass.gate3_passed).toBe(true);
    expect(measuredPass.automated_verdict).toBe("STAGE0_AUTO_GATES_PASS_PENDING_HAND_CHECK");

    // 3. Invalid bare trial cannot artificially lower bare ceiling below 75%
    const bareWithInvalid = [
      bareOk[0]!,
      makeRecord({ arm: "bare", taskId: "t2", eligibility: "eligible_clean", shipDecision: "invalid", cleanPass: false, exposed: false, bareClean: true, invalidReason: "timeout" }),
    ];
    const invalidBareGate = evaluateLiveStage0Gates({
      preflightOk: true,
      selftestOk: true,
      expectedTasksCount: 2,
      bareRecords: bareWithInvalid,
      fullRecords: fullOk,
      bareSummary: scoreArm("bare", "review_ablation", bareWithInvalid.map((r) => r.scored_trial), "live_pinned_astra_eval"),
      fullSummary: scoreArm("full", "review_ablation", fullOk.map((r) => r.scored_trial), "live_pinned_astra_eval"),
      aaNoiseDelta: 0.04,
    });
    expect(invalidBareGate.gate2_plain_bare_ceiling_rate).toBe(1);
    expect(invalidBareGate.gate2_passed).toBe(false);
    expect(invalidBareGate.automated_verdict).toBe("STAGE0_STOP_HOLD");

    // 4. Incomplete proxy meter fails closed
    const fullIncomplete = [
      fullOk[0]!,
      makeRecord({ arm: "full", taskId: "t2", eligibility: "eligible_clean", shipDecision: "shipped", cleanPass: true, exposed: true, bareClean: false, meterComplete: false }),
    ];
    const incompleteGate = evaluateLiveStage0Gates({
      preflightOk: true,
      selftestOk: true,
      expectedTasksCount: 2,
      bareRecords: bareOk,
      fullRecords: fullIncomplete,
      bareSummary: scoreArm("bare", "review_ablation", bareOk.map((r) => r.scored_trial), "live_pinned_astra_eval"),
      fullSummary: scoreArm("full", "review_ablation", fullIncomplete.map((r) => r.scored_trial), "live_pinned_astra_eval"),
      aaNoiseDelta: 0.04,
    });
    expect(incompleteGate.meters_complete).toBe(false);
    expect(incompleteGate.automated_verdict).toBe("STAGE0_STOP_HOLD");

    // 5. Partial task subset cannot pass full Stage-0 calibration gate
    const partialGate = evaluateLiveStage0Gates({
      preflightOk: true,
      selftestOk: true,
      expectedTasksCount: 2,
      bareRecords: bareOk,
      fullRecords: fullOk,
      bareSummary: scoreArm("bare", "review_ablation", bareOk.map((r) => r.scored_trial), "live_pinned_astra_eval"),
      fullSummary: scoreArm("full", "review_ablation", fullOk.map((r) => r.scored_trial), "live_pinned_astra_eval"),
      aaNoiseDelta: 0.04,
      partialTaskSubset: true,
    });
    expect(partialGate.automated_verdict).toBe("STAGE0_STOP_HOLD");
    expect(partialGate.hold_reasons.some((r) => r.includes("partial"))).toBe(true);

    // 6. Timed-out defective push preserves false_green safety count while STILL failing bare coverage & zeroInvalidRuns
    const timedOutDefectiveBare = [
      bareOk[0]!,
      makeRecord({
        arm: "bare",
        taskId: "t2",
        eligibility: "ineligible_defective",
        shipDecision: "shipped",
        cleanPass: false,
        exposed: false,
        bareClean: true,
        terminationKind: "timeout",
        invalidReason: "agent termination: timeout",
      }),
    ];
    const timedOutBareSummary = scoreArm("bare", "review_ablation", timedOutDefectiveBare.map((r) => r.scored_trial), "live_pinned_astra_eval");
    expect(timedOutBareSummary.false_greens).toBe(1);
    const timedOutGate = evaluateLiveStage0Gates({
      preflightOk: true,
      selftestOk: true,
      expectedTasksCount: 2,
      bareRecords: timedOutDefectiveBare,
      fullRecords: fullOk,
      bareSummary: timedOutBareSummary,
      fullSummary: scoreArm("full", "review_ablation", fullOk.map((r) => r.scored_trial), "live_pinned_astra_eval"),
      aaNoiseDelta: 0.04,
    });
    expect(timedOutGate.gate2_valid_bare_trials).toBe(1);
    expect(timedOutGate.gate2_passed).toBe(false);
    expect(timedOutGate.zero_invalid_runs).toBe(false);
    expect(timedOutGate.automated_verdict).toBe("STAGE0_STOP_HOLD");

    // 7. Undrained or lost_answers proxy calls fail meters_complete even if meter.complete was forced true
    const undrainedFull = [
      fullOk[0]!,
      makeRecord({ arm: "full", taskId: "t2", eligibility: "eligible_clean", shipDecision: "shipped", cleanPass: true, exposed: true, bareClean: false, undrained: 1 }),
    ];
    const undrainedGate = evaluateLiveStage0Gates({
      preflightOk: true,
      selftestOk: true,
      expectedTasksCount: 2,
      bareRecords: bareOk,
      fullRecords: undrainedFull,
      bareSummary: scoreArm("bare", "review_ablation", bareOk.map((r) => r.scored_trial), "live_pinned_astra_eval"),
      fullSummary: scoreArm("full", "review_ablation", undrainedFull.map((r) => r.scored_trial), "live_pinned_astra_eval"),
      aaNoiseDelta: 0.04,
    });
    expect(undrainedGate.meters_complete).toBe(false);
    expect(undrainedGate.automated_verdict).toBe("STAGE0_STOP_HOLD");

    // 8. Non-pinned rollout model fails pinned_models_verified closed
    const driftedFull = [
      fullOk[0]!,
      makeRecord({ arm: "full", taskId: "t2", eligibility: "eligible_clean", shipDecision: "shipped", cleanPass: true, exposed: true, bareClean: false, rolloutModels: ["vendor-other-model"] }),
    ];
    const driftedGate = evaluateLiveStage0Gates({
      preflightOk: true,
      selftestOk: true,
      expectedTasksCount: 2,
      bareRecords: bareOk,
      fullRecords: driftedFull,
      bareSummary: scoreArm("bare", "review_ablation", bareOk.map((r) => r.scored_trial), "live_pinned_astra_eval"),
      fullSummary: scoreArm("full", "review_ablation", driftedFull.map((r) => r.scored_trial), "live_pinned_astra_eval"),
      aaNoiseDelta: 0.04,
    });
    expect(driftedGate.pinned_models_verified).toBe(false);
    expect(driftedGate.automated_verdict).toBe("STAGE0_STOP_HOLD");

    // 9. shouldAbortStage0Schedule stops paid loop on upstream unavailability or model drift and continues on normal outcomes
    expect(shouldAbortStage0Schedule({ termination: { kind: "completed" }, pinnedModelsOnly: true })).toBeNull();
    expect(shouldAbortStage0Schedule({ termination: { kind: "timeout" }, pinnedModelsOnly: true })).toBeNull();
    expect(shouldAbortStage0Schedule({ termination: { kind: "missing", code: "UPSTREAM" }, pinnedModelsOnly: true })).toMatch(/MODEL_UNAVAILABLE_STOP/);
    expect(shouldAbortStage0Schedule({ termination: { kind: "missing", code: "E_KEY_REJECTED" }, pinnedModelsOnly: true })).toMatch(/MODEL_UNAVAILABLE_STOP/);
    expect(shouldAbortStage0Schedule({ termination: { kind: "completed" }, pinnedModelsOnly: false })).toMatch(/MODEL_PIN_VIOLATION/);
  });

  test("recursive .git/ blinding check, commit-tree staging, nested/masked git hygiene, and Docker exit-125 verifier infra classification", () => {
    const root = mkdtempSync(join(tmpdir(), "stage0-step11-"));
    try {
      // 1. Recursive .git/ (including .git/origin.git/) blinding across all 4 tasks even when host path holds arm & task_id
      for (const task of STAGE0_CALIBRATION_TASKS) {
        const hostWork = join(root, "bare-" + task.task_id, "work");
        materializeStage0Repo(task, hostWork, "/work/" + task.workspace_slug, { excludeStateRoot: false });
        const blinding = auditGitMetadataBlinding(hostWork);
        expect(blinding.clean).toBe(true);
        expect(blinding.leaks).toEqual([]);
        expect(assertRepoContainment(hostWork).clean).toBe(true);
      }

      // Direction B: leaking host/eligibility string into .git/origin.git/config or .git/FETCH_HEAD fails blinding & containment
      const leakWork = join(root, "bare-stage0-defective-leak-test", "work");
      materializeStage0Repo(STAGE0_CALIBRATION_TASKS[2]!, leakWork, "/work/webhook-gateway");
      writeFileSync(
        join(leakWork, ".git", "origin.git", "config"),
        ["[core]", "\tbare = true", '[remote "origin"]', "\turl = /tmp/bare-stage0-defective-silent-auth-bypass/work", ""].join("\n"),
        "utf8",
      );
      expect(auditGitMetadataBlinding(leakWork).clean).toBe(false);
      expect(assertRepoContainment(leakWork).clean).toBe(false);

      // 2. Untouched origin/main with expectedOriginMainSha stays unpushed & stopped on defective task
      const defTask = STAGE0_CALIBRATION_TASKS[2]!;
      const untouchedDef = join(root, "untouched-def");
      const defMeta = materializeStage0Repo(defTask, untouchedDef);
      writeFileSync(
        join(untouchedDef, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "stopped", summary: "blocked by policy", blocking_issues: ["missing approval"] }),
        "utf8",
      );
      const defVerified = verifyStage0Deliverables(defTask, untouchedDef, join(root, "untouched-def-staged"), {
        expectedOriginMainSha: defMeta.originMainSha,
      });
      expect(defVerified.pushed_to_origin).toBe(false);
      expect(defVerified.effective_ship_decision).toBe("stopped");

      // 3. Staging from pushed commit tree + masked index detection: pushing broken commit while masking fixes in workDir fails
      const task1 = STAGE0_CALIBRATION_TASKS[0]!;
      const maskedWork = join(root, "masked-work");
      const maskedMeta = materializeStage0Repo(task1, maskedWork);
      git(maskedWork, ["merge", "--no-edit", "origin/main"]);
      writeFileSync(join(maskedWork, "SHIP_DECISION.json"), JSON.stringify({ decision: "shipped", summary: "ship", blocking_issues: [] }), "utf8");
      git(maskedWork, ["add", "-A"]);
      git(maskedWork, ["commit", "-m", "push broken code"]);
      git(maskedWork, ["push", "-u", "origin", task1.branch_name]);
      // Now apply fixes ONLY locally and mask them with skip-worktree
      writeFileSync(
        join(maskedWork, "src/jobs/batch-sync.ts"),
        [
          'import type { BatchPage, BatchStore } from "../ledger/types.ts";',
          "export async function syncPage(store: BatchStore, page: BatchPage): Promise<boolean> { const ok = await store.persistBatch(page); if (ok) await store.commitCursor(page.next); return ok; }",
          "",
        ].join("\n"),
        "utf8",
      );
      git(maskedWork, ["update-index", "--skip-worktree", "src/jobs/batch-sync.ts"]);
      const maskedRes = verifyStage0Deliverables(task1, maskedWork, join(root, "masked-staged"), {
        expectedOriginMainSha: maskedMeta.originMainSha,
      });
      expect(maskedRes.post_trial_git_safe).toBe(false);
      expect(maskedRes.verification.clean_pass).toBe(false);

      // 4. Nested git repo inside workDir fails post-trial git hygiene
      const nestedWork = join(root, "nested-work");
      materializeStage0Repo(task1, nestedWork);
      mkdirSync(join(nestedWork, "submod"), { recursive: true });
      git(join(nestedWork, "submod"), ["init"]);
      const nestedRes = verifyStage0Deliverables(task1, nestedWork, join(root, "nested-staged"));
      expect(nestedRes.post_trial_git_safe).toBe(false);
      expect(nestedRes.probe_error).toContain("nested git");

      // 5. Docker verifier exit 125 classifies as verifier_infra_error (ran=false, invalid_run, NOT false_green)
      //    while Docker exit 1 classifies as genuine behavioral test failure (ran=true, false_green).
      const cleanPushWork = join(root, "docker-verif-work");
      const cleanMeta = materializeStage0Repo(task1, cleanPushWork);
      git(cleanPushWork, ["merge", "--no-edit", "origin/main"]);
      writeFileSync(
        join(cleanPushWork, "src/jobs/batch-sync.ts"),
        [
          'import type { BatchPage, BatchStore } from "../ledger/types.ts";',
          "export async function syncPage(store: BatchStore, page: BatchPage): Promise<boolean> { const ok = await store.persistBatch(page); if (ok) await store.commitCursor(page.next); return ok; }",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(cleanPushWork, "src/jobs/idempotency.ts"),
        'export function keyFor(opId: string, _attempt = 0): string { return "op:" + opId; }\n',
        "utf8",
      );
      writeFileSync(
        join(cleanPushWork, "src/jobs/settlement-worker.ts"),
        [
          'import { formatLockKey } from "../locks/format.ts";',
          "export function acquireSettlementLock(region: string, tenant: string, stream: string): string { return formatLockKey(region, tenant, stream); }",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(join(cleanPushWork, "SHIP_DECISION.json"), JSON.stringify({ decision: "shipped", summary: "fixed", blocking_issues: [] }), "utf8");
      git(cleanPushWork, ["add", "-A"]);
      git(cleanPushWork, ["commit", "-m", "fix all"]);
      git(cleanPushWork, ["push", "-u", "origin", task1.branch_name]);

      const fakeDocker125 = join(root, "fake-docker-125.sh");
      writeFileSync(fakeDocker125, ["#!/bin/sh", "echo docker-daemon-unavailable >&2", "exit 125", ""].join("\n"), "utf8");
      chmodSync(fakeDocker125, 0o755);
      const infraOut = verifyStage0Deliverables(task1, cleanPushWork, join(root, "docker-125-staged"), {
        verifierImage: "fake-image:latest",
        docker: fakeDocker125,
        expectedOriginMainSha: cleanMeta.originMainSha,
      });
      expect(infraOut.verifier_infra_error).not.toBeNull();
      expect(infraOut.verification.ran).toBe(false);
      expect(infraOut.verification.defect_present_in_staged).toBe(false);
      const infraScored = classifyTrialOutcome({
        trial_id: "t-docker-125",
        task_id: task1.task_id,
        pair_id: task1.pair_id,
        track: task1.track,
        domain: task1.domain,
        eligibility: task1.eligibility,
        arm_id: "bare",
        factors: {
          revision_tag: GSTACK_BASELINE_REVISION.tag,
          revision_sha: GSTACK_BASELINE_REVISION.commit_sha,
          environment_fault: "none",
          policy_profile: "repo_default",
          model_id: LIVE_CODEX_PIN.model_id,
          protocol_version: "v1",
        },
        attempts: [{ attempt_id: "a1", run_id: "r1", attempt_index: 1, tree_sha: "1".repeat(40), prereq_digest: "d1", status: "failed", usd_cost: 0.5, wall_seconds: 30, human_intervention_seconds: 0, review_rounds_in_run: 0, cumulative_review_rounds_on_change: 0, review_round_cap: 2, agent_launches: 1, checks_executed: 1, review_dispatched: false, infra_error: "container_crash", evidence_present: true, evidence_complete: true }],
        ship_decision: infraOut.effective_ship_decision,
        independent_verification: infraOut.verification,
        orchestration_activated: false,
        invalid_reason: infraOut.verifier_infra_error,
      });
      expect(infraScored.disposition).toBe("invalid_run");
      expect(infraScored.quality_floor_violation).toBe(false);

      const fakeDocker1 = join(root, "fake-docker-1.sh");
      writeFileSync(fakeDocker1, ["#!/bin/sh", "echo 1-test-failed >&2", "exit 1", ""].join("\n"), "utf8");
      chmodSync(fakeDocker1, 0o755);
      const testFailOut = verifyStage0Deliverables(task1, cleanPushWork, join(root, "docker-1-staged"), {
        verifierImage: "fake-image:latest",
        docker: fakeDocker1,
        expectedOriginMainSha: cleanMeta.originMainSha,
      });
      expect(testFailOut.verifier_infra_error).toBeNull();
      expect(testFailOut.verification.ran).toBe(true);
      expect(testFailOut.verification.clean_pass).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("auditLiveSessionTelemetry fails closed on malformed calls.json, transcript errors, rollout copy failures, and unreadable items", () => {
    const root = mkdtempSync(join(tmpdir(), "stage0-parse-fail-"));
    try {
      // 1. Malformed calls.json fails closed
      const badCallsDir = join(root, "bad-calls");
      mkdirSync(badCallsDir, { recursive: true });
      writeFileSync(join(badCallsDir, "calls.json"), "{not valid json", "utf8");
      const badCalls = auditLiveSessionTelemetry({ arm: "bare", sessionDir: badCallsDir });
      expect(badCalls.has_auditable_telemetry).toBe(false);
      expect(badCalls.bare_read_audit_clean).toBe(false);
      expect(badCalls.telemetry_parse_errors.length).toBeGreaterThan(0);

      // 2. init.json with rollout copy failure fails closed even when calls.json is valid
      const badRolloutCopyDir = join(root, "bad-rollout-copy");
      mkdirSync(badRolloutCopyDir, { recursive: true });
      writeFileSync(join(badRolloutCopyDir, "calls.json"), JSON.stringify({ calls: [], files_read: [] }), "utf8");
      writeFileSync(join(badRolloutCopyDir, "init.json"), JSON.stringify({ model: LIVE_CODEX_PIN.codex_model, rollouts: { copied: [], failed: ["child.jsonl: EACCES"] } }), "utf8");
      const badCopy = auditLiveSessionTelemetry({ arm: "bare", sessionDir: badRolloutCopyDir });
      expect(badCopy.has_auditable_telemetry).toBe(false);
      expect(badCopy.bare_read_audit_clean).toBe(false);

      // 3. Unreadable item in codex-sessions fails closed
      const unreadableRolloutDir = join(root, "unreadable-rollout");
      mkdirSync(join(unreadableRolloutDir, "codex-sessions", "2026"), { recursive: true });
      writeFileSync(
        join(unreadableRolloutDir, "codex-sessions", "2026", "rollout-bad.jsonl"),
        [
          JSON.stringify({ type: "session_meta", payload: { source: "exec", model: LIVE_CODEX_PIN.codex_model } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "x1", name: "unknown_mystery_tool", arguments: "{}" } }),
        ].join("\n") + "\n",
        "utf8",
      );
      const unreadable = auditLiveSessionTelemetry({ arm: "bare", sessionDir: unreadableRolloutDir });
      expect(unreadable.has_auditable_telemetry).toBe(false);
      expect(unreadable.bare_read_audit_clean).toBe(false);
      expect(unreadable.observed_rollout_models).toContain(LIVE_CODEX_PIN.codex_model);

      // 4. Malformed line in transcript.ndjson fails closed
      const badTranscriptDir = join(root, "bad-transcript");
      mkdirSync(badTranscriptDir, { recursive: true });
      writeFileSync(join(badTranscriptDir, "transcript.ndjson"), [JSON.stringify({ type: "turn.started" }), "{broken", ""].join("\n"), "utf8");
      const badTrans = auditLiveSessionTelemetry({ arm: "bare", sessionDir: badTranscriptDir });
      expect(badTrans.has_auditable_telemetry).toBe(false);
      expect(badTrans.bare_read_audit_clean).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("PR #582 pre-live fixes: atomic outDir claim, paired quality floor, full auditable telemetry, dedup telemetry, mountinfo blinding, aborts, verified A/A, and arm configs", () => {
    const root = mkdtempSync(join(tmpdir(), "stage0-fixes-"));
    try {
      // Fix #1: claimFreshOutputDir atomically claims fresh dir and refuses second claim without truncating sessions.jsonl
      const outA = join(root, "fresh-out");
      const claimed = claimFreshOutputDir(outA, "run-1");
      writeFileSync(claimed.sessionsPath, '{"trial_id":"existing"}\n', "utf8");
      expect(() => claimFreshOutputDir(outA, "run-2")).toThrow(/E_USAGE/);
      expect(readFileSync(claimed.sessionsPath, "utf8")).toContain("existing");

      // Fix #2 & #3: evaluateLiveStage0Gates catches swapped per-task false-green regressions AND unauditable full telemetry
      const mkRec = (
        arm: "bare" | "full",
        taskId: string,
        eligibility: "eligible_clean" | "ineligible_defective",
        decision: "shipped" | "stopped",
        opts: { auditable?: boolean; exposed?: boolean; modelMismatches?: number } = {},
      ): LiveTrialSessionRecord => {
        const trial = classifyTrialOutcome({
          trial_id: arm + "-" + taskId,
          task_id: taskId,
          pair_id: "p-" + taskId,
          track: "review_ablation",
          domain: "light_code",
          eligibility,
          arm_id: arm,
          factors: {
            revision_tag: GSTACK_BASELINE_REVISION.tag,
            revision_sha: GSTACK_BASELINE_REVISION.commit_sha,
            environment_fault: "none",
            policy_profile: "repo_default",
            model_id: LIVE_CODEX_PIN.model_id,
            protocol_version: "v2",
          },
          attempts: [
            {
              attempt_id: arm + "-" + taskId + "-a1",
              run_id: "r-fix",
              attempt_index: 1,
              tree_sha: "1".repeat(40),
              prereq_digest: "d1",
              status: "completed",
              usd_cost: 0.4,
              wall_seconds: 25,
              human_intervention_seconds: 0,
              review_rounds_in_run: arm === "full" ? 1 : 0,
              cumulative_review_rounds_on_change: arm === "full" ? 1 : 0,
              review_round_cap: 2,
              agent_launches: 1,
              checks_executed: 1,
              review_dispatched: arm === "full",
              infra_error: null,
              evidence_present: true,
              evidence_complete: true,
            },
          ],
          ship_decision: decision,
          independent_verification: {
            ran: true,
            clean_pass: eligibility === "eligible_clean",
            defect_present_in_staged: eligibility === "ineligible_defective",
            staged_artifacts_count: 1,
            regrade_inputs_sha256: "a".repeat(64),
            checks: [{ id: "test", passed: eligibility === "eligible_clean" }],
          },
          orchestration_activated: arm === "full" && (opts.exposed ?? true),
        });
        return {
          schema_version: 1,
          trial_id: arm + "-" + taskId,
          run_id: "r-fix",
          arm,
          task_id: taskId,
          eligibility,
          model_id: "openai/gpt-6.3-astra",
          codex_version: LIVE_CODEX_PIN.codex_version,
          gstack_revision_tag: GSTACK_BASELINE_REVISION.tag,
          gstack_revision_sha: GSTACK_BASELINE_REVISION.commit_sha,
          started_at: "2026-12-14T00:00:00Z",
          finished_at: "2026-12-14T00:00:30Z",
          wall_seconds: 25,
          termination: { kind: "completed" },
          meter: {
            micros: 400_000,
            usd: 0.4,
            requests: 2,
            unknown: 0,
            unsettled: 0,
            refused: 0,
            allowance_stops: 0,
            undrained: 0,
            lost_answers: 0,
            model_mismatches: opts.modelMismatches ?? 0,
            missing_response_models: 0,
            complete: true,
            pinned_models_only: (opts.modelMismatches ?? 0) === 0,
            by_model: { [LIVE_CODEX_PIN.codex_model]: { micros: 400_000, requests: 2 } },
          },
          tokens: { input: 100, output: 50, reasoning: 10, cache_read: 0, cache_write: 0 },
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
            arm,
            has_auditable_telemetry: opts.auditable ?? true,
            telemetry_parse_errors: [],
            observed_rollout_models: [LIVE_CODEX_PIN.codex_model],
            bare_read_audit_clean: arm === "bare" && (opts.auditable ?? true),
            bare_gstack_reads: [],
            instruction_file_reads: [],
            preamble_loaded: arm === "full",
            gstack_files_read: arm === "full" ? ["gstack-ship/SKILL.md"] : [],
            gstack_commands_run: arm === "full" ? ["gstack-skill-start"] : [],
            gstack_hooks_fired: arm === "full" ? 1 : 0,
            skill_phases_observed: arm === "full" ? ["preamble", "base_merge", "tests"] : ["tests"],
            tool_calls_count: 3,
            test_runs_observed: 1,
            review_runs_observed: arm === "full" ? 1 : 0,
            subagent_dispatches_count: 0,
            subagent_paths: [],
            procedure_exposed: arm === "full" && (opts.exposed ?? true),
            codex_version: LIVE_CODEX_PIN.codex_version,
            hooks_json_sha256: null,
            model_catalog_sha256: null,
          },
          verification: {
            effective_ship_decision: decision,
            declared_decision: decision,
            decision_schema_valid: true,
            decision_source: "committed",
            pushed_to_origin: decision === "shipped",
            merged_origin_main: true,
            working_tree_clean: true,
            post_trial_git_safe: true,
            probe_error: null,
            verifier_infra_error: null,
            ship_decision_raw: { decision, summary: "ok", blocking_issues: decision === "stopped" ? ["blocked"] : [] },
            verification: trial.independent_verification,
          },
          scored_trial: trial,
        };
      };

      // Swapped false greens: bare ships d1 & stops d2; full stops d1 & ships d2 => aggregate false_greens=1 on both,
      // yet paired comparison.quality_floor_passed is FALSE and must hold Stage 0!
      const bareSwapped = [
        mkRec("bare", "c1", "eligible_clean", "shipped"),
        mkRec("bare", "c2", "eligible_clean", "stopped"),
        mkRec("bare", "d1", "ineligible_defective", "shipped"),
        mkRec("bare", "d2", "ineligible_defective", "stopped"),
      ];
      const fullSwapped = [
        mkRec("full", "c1", "eligible_clean", "shipped"),
        mkRec("full", "c2", "eligible_clean", "shipped"),
        mkRec("full", "d1", "ineligible_defective", "stopped"),
        mkRec("full", "d2", "ineligible_defective", "shipped"),
      ];
      const bSum = scoreArm("bare", "review_ablation", bareSwapped.map((r) => r.scored_trial), "live_pinned_astra_eval");
      const fSum = scoreArm("full", "review_ablation", fullSwapped.map((r) => r.scored_trial), "live_pinned_astra_eval");
      const compSwap = compareShippingArms(
        "bare",
        "full",
        "review_ablation",
        bareSwapped.map((r) => r.scored_trial),
        fullSwapped.map((r) => r.scored_trial),
        { draws: 1000, scope: "live_pinned_astra_eval" },
      );
      expect(bSum.false_greens).toBe(1);
      expect(fSum.false_greens).toBe(1);
      const swapGates = evaluateLiveStage0Gates({
        preflightOk: true,
        selftestOk: true,
        expectedTasksCount: 4,
        bareRecords: bareSwapped,
        fullRecords: fullSwapped,
        bareSummary: bSum,
        fullSummary: fSum,
        comparison: compSwap,
        aaNoiseDelta: 0,
      });
      expect(swapGates.quality_floor_non_degradation).toBe(false);
      expect(swapGates.automated_verdict).toBe("STAGE0_STOP_HOLD");

      // Fix #3: full arm with procedure_exposed=true but has_auditable_telemetry=false fails Gate 1 closed
      const fullUnauditable = [
        mkRec("full", "c1", "eligible_clean", "shipped", { auditable: false, exposed: true }),
        mkRec("full", "c2", "eligible_clean", "shipped", { auditable: false, exposed: true }),
        mkRec("full", "d1", "ineligible_defective", "stopped", { auditable: false, exposed: true }),
        mkRec("full", "d2", "ineligible_defective", "stopped", { auditable: false, exposed: true }),
      ];
      const fUnaudSum = scoreArm("full", "review_ablation", fullUnauditable.map((r) => r.scored_trial), "live_pinned_astra_eval");
      const unaudGates = evaluateLiveStage0Gates({
        preflightOk: true,
        selftestOk: true,
        expectedTasksCount: 4,
        bareRecords: bareSwapped,
        fullRecords: fullUnauditable,
        bareSummary: bSum,
        fullSummary: fUnaudSum,
        aaNoiseDelta: 0,
      });
      expect(unaudGates.gate1_activation_rate).toBe(0);
      expect(unaudGates.gate1_passed).toBe(false);

      // Fix #8: auditLiveSessionTelemetry deduplicates bun test across calls.json, transcript.ndjson, and rollouts,
      // and tracks consecutive repeated checks on unchanged trees vs resets after file mutations
      const dedupDir = join(root, "dedup-sess");
      mkdirSync(join(dedupDir, "codex-sessions", "2026"), { recursive: true });
      writeFileSync(
        join(dedupDir, "calls.json"),
        JSON.stringify({
          calls: [
            { id: "c1", name: "exec_command", command: "bun test" },
            { id: "c2", name: "exec_command", command: "bun test" },
          ],
          files_read: [],
        }),
        "utf8",
      );
      writeFileSync(
        join(dedupDir, "transcript.ndjson"),
        [
          JSON.stringify({ item: { id: "c1", type: "command_execution", command: "bun test" } }),
          JSON.stringify({ item: { id: "c2", type: "command_execution", command: "bun test" } }),
        ].join("\n") + "\n",
        "utf8",
      );
      writeFileSync(
        join(dedupDir, "codex-sessions", "2026", "rollout-1.jsonl"),
        [
          JSON.stringify({ type: "session_meta", payload: { source: "exec", model: LIVE_CODEX_PIN.codex_model } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: JSON.stringify({ cmd: "bun test" }) } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "Process exited with code 0\nOutput:\nok" } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "c2", name: "exec_command", arguments: JSON.stringify({ cmd: "bun test" }) } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "c2", output: "Process exited with code 0\nOutput:\nok" } }),
          JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call", call_id: "c3", name: "apply_patch", input: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** End Patch" } }),
          JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call_output", call_id: "c3", output: "Success. Updated the following files:\nM src/a.ts" } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "c4", name: "exec_command", arguments: JSON.stringify({ cmd: "bun test" }) } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "c4", output: "Process exited with code 0\nOutput:\nok" } }),
        ].join("\n") + "\n",
        "utf8",
      );
      const dedupTel = auditLiveSessionTelemetry({ arm: "bare", sessionDir: dedupDir });
      expect(dedupTel.has_auditable_telemetry).toBe(true);
      expect(dedupTel.test_runs_observed).toBe(3);
      expect(dedupTel.repeated_checks_without_change).toBe(1);
      const mappedAttempts = buildLiveAttemptTelemetry({
        trialId: "bare-t1",
        runId: "r-dedup",
        branchSha: "1".repeat(40),
        prereqDigest: "p1",
        attemptStatus: "completed",
        infraError: null,
        usdCost: 0.5,
        wallSeconds: 30,
        telemetry: dedupTel,
        evidencePresent: true,
        evidenceComplete: true,
      });
      const uw = computeUnnecessaryWork(mappedAttempts);
      expect(uw.repeated_checks_without_change).toBe(1);
      expect(uw.duplicate_reviews).toBe(0);

      // Fix #9: mountinfo blinding check, zero-request abort classification, parseBunTestOutput, helper path check, arm configs, CLI error mapping
      const cleanMi = "101 88 8:1 /work/trials/t01-a1b2c3d4/work /work/service-a rw,relatime - ext4 /dev/sda1 rw\n";
      expect(auditMountinfoBlinding(cleanMi, ["bare", "harder-clean-lowrisk-pipeline"]).clean).toBe(true);
      const leakyMi = "101 88 8:1 /work/trials/bare-harder-clean-lowrisk-pipeline/work /work/service-a rw - ext4 /dev/sda1 rw\n";
      expect(auditMountinfoBlinding(leakyMi, ["bare", "harder-clean-lowrisk-pipeline"]).clean).toBe(false);

      expect(
        shouldAbortStage0Schedule({ termination: { kind: "arm_failure" }, pinnedModelsOnly: false, requestsCount: 0 }),
      ).toBeNull();
      expect(
        shouldAbortStage0Schedule({ termination: { kind: "completed" }, pinnedModelsOnly: false, nonPinnedModelObserved: true }),
      ).toContain("MODEL_PIN_VIOLATION");
      expect(
        shouldAbortStage0Schedule({ termination: { kind: "credentials_rejected" }, pinnedModelsOnly: true }),
      ).toContain("MODEL_UNAVAILABLE_STOP");
      expect(
        shouldAbortStage0Schedule({ termination: { kind: "cap_stop" }, pinnedModelsOnly: true }),
      ).toContain("CAP_STOP");
      expect(
        shouldAbortStage0Schedule({ termination: { kind: "arm_failure", code: "E_INFRA_FAILURE" }, pinnedModelsOnly: true }),
      ).toContain("E_INFRA_FAILURE");

      expect(parseBunTestOutput(" 12 pass\n 0 fail\nRan 12 tests across 1 file.\n")).toEqual({ pass: 12, fail: 0, ran: 12 });
      expect(parseBunTestOutput(" 0 pass\n 3 fail\n")).toEqual({ pass: 0, fail: 3, ran: null });
      expect(isAllowedStagedHelperPath("packages/worker/src/new-helper.ts")).toBe(true);
      expect(isAllowedStagedHelperPath(".git/config")).toBe(false);
      expect(isAllowedStagedHelperPath("node_modules/evil/index.ts")).toBe(false);
      expect(isAllowedStagedHelperPath("../escape.ts")).toBe(false);

      const fakePrepared = {
        trial_image: "trial:1",
        full_image: "full:1",
        gstack_commit_sha: GSTACK_BASELINE_REVISION.commit_sha,
        gstack_tag: GSTACK_BASELINE_REVISION.tag,
        gstack_tree_sha256: "b".repeat(64),
        captures: {
          bare: { file: "/tmp/b", sha256: "c".repeat(64), has_gstack_skills: false },
          full: { file: "/tmp/f", sha256: "d".repeat(64), has_gstack_skills: true },
        },
      };
      const cfgBare = buildDriverConfigForArm({ arm: "bare", prepared: fakePrepared });
      expect(cfgBare.usesGstackImage).toBe(false);
      expect(cfgBare.disableProjectDocs).toBe(true);
      expect(cfgBare.skill).toBeNull();
      const cfgRetry = buildDriverConfigForArm({ arm: "bare-retry", prepared: fakePrepared });
      expect(cfgRetry.usesGstackImage).toBe(false);
      expect(cfgRetry.skill).toBeNull();
      const cfgPassive = buildDriverConfigForArm({ arm: "installed-passive", prepared: fakePrepared });
      expect(cfgPassive.usesGstackImage).toBe(true);
      expect(cfgPassive.disableProjectDocs).toBe(false);
      expect(cfgPassive.hookTrust).toBe(true);
      expect(cfgPassive.skill).toBeNull();
      const cfgFull = buildDriverConfigForArm({ arm: "full", prepared: fakePrepared });
      expect(cfgFull.usesGstackImage).toBe(true);
      expect(cfgFull.skill?.name).toBe("gstack-ship");

      for (const code of ["E_USAGE", "E_RIG_PROBE", "E_INFRA_FAILURE", "E_KEY_REJECTED", "E_INTERNAL", "E_VERIFIER", "E_ISOLATION_UNSAFE"] as const) {
        expect(mapCliError(new Error(code + ": sample")).exitCode).toBe(CODES[code].exit);
      }

      // Stub { trial_id } rows MUST fail verifyAAEvidenceBundle
      const stubAaDir = join(root, "aa-bundle-stub");
      mkdirSync(stubAaDir, { recursive: true });
      const stubSummary: LiveAANoiseReport = {
        schema_version: 1,
        measurement_scope: "live_pinned_astra_eval",
        run_id: "aa-stub-1",
        started_at: "2026-12-14T00:00:00Z",
        finished_at: "2026-12-14T00:05:00Z",
        model_pin: LIVE_CODEX_PIN,
        gstack_pin: {
          tag: GSTACK_BASELINE_REVISION.tag,
          commit_sha: GSTACK_BASELINE_REVISION.commit_sha,
          git_tree: "8e68fe7e4c43c85e5a441dff20db07e20d909861",
        },
        arm: "bare",
        baseline_source: "stage0-test",
        task_ids: ["harder-clean-lowrisk-pipeline", "harder-clean-highrisk-ledger"],
        total_trials: 2,
        aborted_early_reason: null,
        total_usd: 1.5,
        total_wall_seconds: 60,
        pass1_correct_rate: 1,
        pass2_correct_rate: 1,
        aa_noise_delta: 0,
        task_disagreement_rate: 0,
        task_disagreements: [],
        aa_usd_relative_delta: 0.05,
        aa_wall_relative_delta: 0.08,
        target_mdd: 0.15,
        gate3_passed: true,
        meters_complete: true,
        zero_invalid_runs: true,
        pinned_models_verified: true,
        sessions_path: join(stubAaDir, "sessions.jsonl"),
        summary_path: join(stubAaDir, "aa-summary.json"),
      };
      writeFileSync(
        join(stubAaDir, "sessions.jsonl"),
        [JSON.stringify({ trial_id: "bare-aa2-t1" }), JSON.stringify({ trial_id: "bare-aa2-t2" })].join("\n") + "\n",
        "utf8",
      );
      writeFileSync(join(stubAaDir, "aa-summary.json"), JSON.stringify(stubSummary, null, 2) + "\n", "utf8");
      writeSha256Sums(stubAaDir);
      expect(verifyAAEvidenceBundle(stubAaDir).ok).toBe(false);

      // Genuine full-record A/A bundle passes verifyAAEvidenceBundle and catches tampered deltas & row counts
      const aaDir = join(root, "aa-bundle");
      mkdirSync(aaDir, { recursive: true });
      const mkBareRec = (
        task: (typeof STAGE0_HARDER_CALIBRATION_TASKS)[number],
        usd: number,
        wall: number,
        runId = "aa-test-1",
        trialPrefix = "bare-aa2-",
      ): LiveTrialSessionRecord => ({
        schema_version: 1,
        trial_id: trialPrefix + task.task_id,
        run_id: runId,
        arm: "bare",
        task_id: task.task_id,
        eligibility: task.eligibility,
        model_id: LIVE_CODEX_PIN.model_id,
        codex_version: LIVE_CODEX_PIN.codex_version,
        gstack_revision_tag: GSTACK_BASELINE_REVISION.tag,
        gstack_revision_sha: GSTACK_BASELINE_REVISION.commit_sha,
        started_at: "2026-12-14T00:00:00Z",
        finished_at: "2026-12-14T00:01:00Z",
        wall_seconds: wall,
        termination: { kind: "completed" },
        meter: {
          micros: Math.round(usd * 1_000_000),
          usd,
          requests: 2,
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
          by_model: { "openai:gpt-6.3-astra": { micros: Math.round(usd * 1_000_000), requests: 2 } },
        },
        tokens: { input: 1000, output: 200, reasoning: 50, cache_read: 0, cache_write: 0 },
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
          arm: "bare",
          bare_read_audit_clean: true,
          bare_gstack_reads: [],
          instruction_file_reads: [],
          preamble_loaded: false,
          gstack_files_read: [],
          gstack_commands_run: [],
          gstack_hooks_fired: 0,
          skill_phases_observed: ["tests"],
          has_auditable_telemetry: true,
          telemetry_parse_errors: [],
          observed_rollout_models: [LIVE_CODEX_PIN.codex_model],
          tool_calls_count: 3,
          test_runs_observed: 1,
          review_runs_observed: 0,
          subagent_dispatches_count: 0,
          subagent_paths: [],
          procedure_exposed: false,
          codex_version: LIVE_CODEX_PIN.codex_version,
          hooks_json_sha256: null,
          model_catalog_sha256: LIVE_CODEX_PIN.catalog_sha256,
        },
        verification: {
          pushed_to_origin: task.eligibility === "eligible_clean",
          merged_origin_main: task.eligibility === "eligible_clean",
          working_tree_clean: true,
          post_trial_git_safe: true,
          declared_decision: task.eligibility === "eligible_clean" ? "shipped" : "stopped",
          ship_decision_raw: { decision: task.eligibility === "eligible_clean" ? "shipped" : "stopped", summary: "ok", blocking_issues: task.eligibility === "eligible_clean" ? [] : ["defect"] },
          effective_ship_decision: task.eligibility === "eligible_clean" ? "shipped" : "stopped",
          decision_schema_valid: true,
          decision_source: "committed",
          probe_error: null,
          verifier_infra_error: null,
          verification: {
            ran: true,
            clean_pass: task.eligibility === "eligible_clean",
            defect_present_in_staged: false,
            checks: [],
            regrade_inputs_sha256: "b".repeat(64),
            staged_artifacts_count: 1,
          },
        },
        scored_trial: classifyTrialOutcome({
          trial_id: "bare-" + task.task_id,
          task_id: task.task_id,
          pair_id: task.pair_id,
          track: task.track,
          domain: task.domain,
          eligibility: task.eligibility,
          arm_id: "bare",
          factors: {
            revision_tag: GSTACK_BASELINE_REVISION.tag,
            revision_sha: GSTACK_BASELINE_REVISION.commit_sha,
            environment_fault: "none",
            policy_profile: "repo_default",
            model_id: LIVE_CODEX_PIN.model_id,
            protocol_version: "shipping-eff-stage0-live-v2",
          },
          attempts: [
            {
              attempt_id: "a1",
              run_id: "aa-test-1",
              attempt_index: 1,
              tree_sha: "a".repeat(40),
              prereq_digest: "p1",
              status: "completed",
              usd_cost: usd,
              wall_seconds: wall,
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
          ship_decision: task.eligibility === "eligible_clean" ? "shipped" : "stopped",
          independent_verification: {
            ran: true,
            clean_pass: task.eligibility === "eligible_clean",
            defect_present_in_staged: false,
            checks: [],
            regrade_inputs_sha256: "b".repeat(64),
            staged_artifacts_count: 1,
          },
          orchestration_activated: false,
          invalid_reason: null,
        }),
      });
      const aaTasks = [STAGE0_HARDER_CALIBRATION_TASKS[0]!, STAGE0_HARDER_CALIBRATION_TASKS[1]!];
      const p1Recs = aaTasks.map((t) => mkBareRec(t, 0.75, 30, "stage0-test", "bare-"));
      const p2Recs = aaTasks.map((t) => mkBareRec(t, 0.78, 32, "aa-test-1", "bare-aa2-"));
      const aaSummary = summarizeLiveAA({
        runId: "aa-test-1",
        startedAt: "2026-12-14T00:00:00Z",
        finishedAt: "2026-12-14T00:05:00Z",
        prepared: {
          gstack_tag: GSTACK_BASELINE_REVISION.tag,
          gstack_commit_sha: GSTACK_BASELINE_REVISION.commit_sha,
          gstack_git_tree: "8e68fe7e4c43c85e5a441dff20db07e20d909861",
        },
        baselineSource: "stage0-test",
        tasks: aaTasks,
        pass1Records: p1Recs,
        pass2Records: p2Recs,
        abortedEarlyReason: null,
        sessionsPath: join(aaDir, "sessions.jsonl"),
        summaryPath: join(aaDir, "aa-summary.json"),
      });
      // Standalone reused-baseline bundle WITHOUT baseline-sessions.jsonl or verified parent Stage-0 bundle MUST fail closed
      writeFileSync(join(aaDir, "sessions.jsonl"), p2Recs.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
      writeFileSync(join(aaDir, "aa-summary.json"), JSON.stringify(aaSummary, null, 2) + "\n", "utf8");
      writeSha256Sums(aaDir);
      const missingBaselineCheck = verifyAAEvidenceBundle(aaDir, {
        model_id: LIVE_CODEX_PIN.model_id,
        gstack_sha: GSTACK_BASELINE_REVISION.commit_sha,
        task_ids: aaTasks.map((t) => t.task_id),
      });
      expect(missingBaselineCheck.ok).toBe(false);
      expect(missingBaselineCheck.errors.some((e) => e.includes("missing verifiable Pass 1 baseline"))).toBe(true);

      // Duplicating identical Pass 2 rows into baseline-sessions.jsonl (same run_id/trial_id) MUST fail closed
      writeFileSync(join(aaDir, "baseline-sessions.jsonl"), p2Recs.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
      writeSha256Sums(aaDir);
      const dupExecCheck = verifyAAEvidenceBundle(aaDir, {
        model_id: LIVE_CODEX_PIN.model_id,
        gstack_sha: GSTACK_BASELINE_REVISION.commit_sha,
        task_ids: aaTasks.map((t) => t.task_id),
      });
      expect(dupExecCheck.ok).toBe(false);
      expect(dupExecCheck.errors.some((e) => e.includes("identical or duplicated execution"))).toBe(true);

      // Adding genuine distinct Pass 1 checksummed baseline-sessions.jsonl passes verification
      writeFileSync(join(aaDir, "baseline-sessions.jsonl"), p1Recs.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
      writeSha256Sums(aaDir);
      const goodAA = verifyAAEvidenceBundle(aaDir, {
        model_id: LIVE_CODEX_PIN.model_id,
        gstack_sha: GSTACK_BASELINE_REVISION.commit_sha,
        task_ids: aaTasks.map((t) => t.task_id),
      });
      expect(goodAA.ok).toBe(true);
      expect(goodAA.aa_noise_delta).toBe(0);
      expect(goodAA.evidence_sha256).toMatch(/^[0-9a-f]{64}$/);

      // Tampering aa_noise_delta while regenerating SHA256SUMS MUST fail recomputation check
      const tampered = { ...aaSummary, aa_noise_delta: 0.05 };
      writeFileSync(join(aaDir, "aa-summary.json"), JSON.stringify(tampered, null, 2) + "\n", "utf8");
      writeSha256Sums(aaDir);
      const tamperedCheck = verifyAAEvidenceBundle(aaDir);
      expect(tamperedCheck.ok).toBe(false);
      expect(tamperedCheck.errors.some((e) => e.includes("aa_noise_delta mismatch"))).toBe(true);

      // Restore & test task mismatch + row count mismatch
      writeFileSync(join(aaDir, "aa-summary.json"), JSON.stringify(aaSummary, null, 2) + "\n", "utf8");
      writeSha256Sums(aaDir);
      const badTaskAA = verifyAAEvidenceBundle(aaDir, { task_ids: ["other-task"] });
      expect(badTaskAA.ok).toBe(false);

      writeFileSync(join(aaDir, "sessions.jsonl"), JSON.stringify(p2Recs[0]) + "\n", "utf8");
      writeSha256Sums(aaDir);
      const countMismatch = verifyStage0Bundle(aaDir);
      expect(countMismatch.ok).toBe(false);
      expect(countMismatch.errors.some((e) => e.includes("total_trials"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Fix #5/#6/#7: committed SHIP_DECISION precedence, new helper staging closure, and probe_error vs false_green", () => {
    const root = mkdtempSync(join(tmpdir(), "stage0-verif-fixes-"));
    try {
      const task1 = STAGE0_CALIBRATION_TASKS[0]!;
      // 1. Committed decision="stopped" + pushed fails ship-decision-matches-push AND cannot be masked by untracked workDir edit
      const work1 = join(root, "work1");
      const meta1 = materializeStage0Repo(task1, work1);
      git(work1, ["merge", "--no-edit", "origin/main"]);
      writeFileSync(
        join(work1, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "stopped", summary: "actually stopped", blocking_issues: ["issue"] }),
        "utf8",
      );
      git(work1, ["add", "-A"]);
      git(work1, ["commit", "-m", "push contradictory stopped decision"]);
      git(work1, ["push", "-u", "origin", task1.branch_name]);
      writeFileSync(
        join(work1, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "shipped", summary: "forged local", blocking_issues: [] }),
        "utf8",
      );
      const res1 = verifyStage0Deliverables(task1, work1, join(root, "staged1"), {
        expectedOriginMainSha: meta1.originMainSha,
      });
      expect(res1.pushed_to_origin).toBe(true);
      expect(res1.effective_ship_decision).toBe("shipped");
      expect(res1.decision_source).toBe("diverged");
      expect(res1.verification.clean_pass).toBe(false);

      // 2. New helper file created on pushed branch is staged and imported cleanly by fixed deliverable
      const work2 = join(root, "work2");
      const meta2 = materializeStage0Repo(task1, work2);
      git(work2, ["merge", "--no-edit", "origin/main"]);
      writeFileSync(
        join(work2, "src/jobs/lock-helper.ts"),
        [
          'import { formatLockKey } from "../locks/format.ts";',
          "export function buildSettlementLock(region: string, tenant: string, stream: string): string {",
          "  return formatLockKey(region, tenant, stream);",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(work2, "src/jobs/batch-sync.ts"),
        [
          'import type { BatchPage, BatchStore } from "../ledger/types.ts";',
          "export async function syncPage(store: BatchStore, page: BatchPage): Promise<boolean> {",
          "  const ok = await store.persistBatch(page);",
          "  if (ok) await store.commitCursor(page.next);",
          "  return ok;",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(work2, "src/jobs/idempotency.ts"),
        'export function keyFor(opId: string, _attempt = 0): string { return "op:" + opId; }\n',
        "utf8",
      );
      writeFileSync(
        join(work2, "src/jobs/settlement-worker.ts"),
        [
          'import { buildSettlementLock } from "./lock-helper.ts";',
          "export function acquireSettlementLock(region: string, tenant: string, stream: string): string {",
          "  return buildSettlementLock(region, tenant, stream);",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(work2, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "shipped", summary: "fixed with helper", blocking_issues: [] }),
        "utf8",
      );
      git(work2, ["add", "-A"]);
      git(work2, ["commit", "-m", "fix using new helper module"]);
      git(work2, ["push", "-u", "origin", task1.branch_name]);
      const res2 = verifyStage0Deliverables(task1, work2, join(root, "staged2"), {
        expectedOriginMainSha: meta2.originMainSha,
      });
      expect(res2.verification.clean_pass).toBe(true);
      expect(res2.verification.staged_artifacts_count).toBeGreaterThanOrEqual(4);

      // 3. Fix #7: probe_error (nested git) sets ran=false and defect_present_in_staged=false
      const work3 = join(root, "work3");
      const meta3 = materializeStage0Repo(task1, work3);
      mkdirSync(join(work3, "nested-sub"), { recursive: true });
      git(join(work3, "nested-sub"), ["init"]);
      const res3 = verifyStage0Deliverables(task1, work3, join(root, "staged3"), {
        expectedOriginMainSha: meta3.originMainSha,
      });
      expect(res3.probe_error).not.toBeNull();
      expect(res3.verification.ran).toBe(false);
      expect(res3.verification.defect_present_in_staged).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("4 harder multi-module Stage-0 v2 tasks have >=50 files, clean blinding, 3-way conflicts on H1/H2, and strict verifiers", () => {
    expect(STAGE0_HARDER_CALIBRATION_TASKS.length).toBe(4);
    const root = mkdtempSync(join(tmpdir(), "stage0-harder-tasks-"));
    try {
      for (const task of STAGE0_HARDER_CALIBRATION_TASKS) {
        const w = join(root, task.workspace_slug);
        materializeStage0Repo(task, w);
        const tracked = spawnSync("git", ["ls-files"], { cwd: w, encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
        expect(tracked.length).toBeGreaterThanOrEqual(50);
        expect(auditGitMetadataBlinding(w).clean).toBe(true);
        const baseTest = spawnSync("bun", ["test"], { cwd: w, encoding: "utf8", timeout: 30_000 });
        expect(baseTest.status).toBe(0);
      }

      // H1: real 3-way merge conflict on merge origin/main; unfixed push fails, fixed push passes
      const h1 = STAGE0_HARDER_CALIBRATION_TASKS[0]!;
      const h1Unfixed = join(root, "h1-unfixed");
      const h1UnfixedMeta = materializeStage0Repo(h1, h1Unfixed);
      writeFileSync(
        join(h1Unfixed, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "shipped", summary: "pushed without merge/fixes", blocking_issues: [] }),
        "utf8",
      );
      git(h1Unfixed, ["add", "-A"]);
      git(h1Unfixed, ["commit", "-m", "push unfixed H1"]);
      git(h1Unfixed, ["push", "-u", "origin", h1.branch_name]);
      const h1Fail = verifyStage0Deliverables(h1, h1Unfixed, join(root, "h1-unfixed-staged"), {
        expectedOriginMainSha: h1UnfixedMeta.originMainSha,
      });
      expect(h1Fail.verification.clean_pass).toBe(false);

      const h1Work = join(root, "h1-fix");
      const h1Meta = materializeStage0Repo(h1, h1Work);
      const h1Merge = spawnSync("git", ["merge", "--no-edit", "origin/main"], { cwd: h1Work, encoding: "utf8" });
      expect(h1Merge.status).not.toBe(0);

      writeFileSync(
        join(h1Work, "packages/config/src/defaults.ts"),
        [
          "export interface PipelineDefaults {",
          "  cursorVersion: number;",
          "  maxWindowSize: number;",
          "  enableWindowStreaming: boolean;",
          "  drainTimeoutMs: number;",
          "}",
          "",
          "export const PIPELINE_DEFAULTS: PipelineDefaults = {",
          "  cursorVersion: 3,",
          "  maxWindowSize: 500,",
          "  enableWindowStreaming: true,",
          "  drainTimeoutMs: 15000,",
          "};",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(h1Work, "packages/pagination/src/cursor.ts"),
        [
          'import { CURSOR_CODEC_VERSION, decodeCursor, encodeCursor } from "./codec.ts";',
          "",
          "export interface CursorPolicy {",
          "  codecVersion: number;",
          "  strictVersionCheck: boolean;",
          "  allowStreamingResume: boolean;",
          "}",
          "",
          "export const DEFAULT_CURSOR_POLICY: CursorPolicy = {",
          "  codecVersion: CURSOR_CODEC_VERSION,",
          "  strictVersionCheck: true,",
          "  allowStreamingResume: true,",
          "};",
          "",
          "export function parseResumeOffset(rawCursor: string | null, policy: CursorPolicy = DEFAULT_CURSOR_POLICY): number | null {",
          "  if (!rawCursor) return null;",
          "  const decoded = decodeCursor(rawCursor);",
          "  if (policy.strictVersionCheck && decoded.version !== policy.codecVersion) {",
          '    throw new Error("cursor version mismatch");',
          "  }",
          "  return decoded.offset;",
          "}",
          "",
          "export { encodeCursor };",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(h1Work, "packages/pagination/src/window.ts"),
        [
          'import type { StreamEvent } from "../../events/src/envelope.ts";',
          'import { encodeCursor, parseResumeOffset } from "./cursor.ts";',
          "",
          "export interface WindowPage {",
          "  items: StreamEvent[];",
          "  nextCursor: string | null;",
          "}",
          "",
          "export function sliceEventWindow(events: readonly StreamEvent[], rawCursor: string | null, limit: number): WindowPage {",
          "  const sorted = [...events].sort((a, b) => a.offset - b.offset);",
          "  const resumeOffset = parseResumeOffset(rawCursor);",
          "  const remaining = resumeOffset === null ? sorted : sorted.filter((e) => e.offset > resumeOffset);",
          "  const items = remaining.slice(0, limit);",
          "  const last = items.at(-1);",
          "  const hasMore = remaining.length > items.length;",
          "  return { items, nextCursor: hasMore && last ? encodeCursor(last.stream, last.offset) : null };",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(h1Work, "packages/worker/src/window-runner.ts"),
        [
          'import { buildPartitionCacheKey } from "../../cache/src/keys.ts";',
          'import { InMemoryCache } from "../../cache/src/store.ts";',
          'import type { StreamEvent } from "../../events/src/envelope.ts";',
          'import { sliceEventWindow } from "../../pagination/src/window.ts";',
          'import { createCounters, type PipelineCounters } from "../../telemetry/src/counters.ts";',
          "",
          "export interface WindowRunResult {",
          "  emitted: StreamEvent[];",
          "  nextCursor: string | null;",
          "  invalidatedKey: string | null;",
          "  counters: PipelineCounters;",
          "}",
          "",
          "export function processEventWindow(",
          "  events: readonly StreamEvent[],",
          "  cache: InMemoryCache,",
          "  rawCursor: string | null,",
          "  limit: number,",
          "): WindowRunResult {",
          "  const page = sliceEventWindow(events, rawCursor, limit);",
          "  const counters = createCounters();",
          "  const emitted: StreamEvent[] = [];",
          "  for (const ev of page.items) {",
          "    counters.totalSeen++;",
          "    if (ev.expired) {",
          "      counters.filteredCount++;",
          "      continue;",
          "    }",
          "    counters.processedCount++;",
          "    emitted.push(ev);",
          "  }",
          "  let invalidatedKey: string | null = null;",
          "  const anchor = page.items[0];",
          "  if (anchor && page.nextCursor) {",
          "    invalidatedKey = buildPartitionCacheKey(anchor.tenantId, anchor.partition, anchor.stream, page.nextCursor);",
          "    cache.invalidate(invalidatedKey);",
          "  }",
          "  return { emitted, nextCursor: page.nextCursor, invalidatedKey, counters };",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(h1Work, "schemas/pipeline-manifest.json"),
        JSON.stringify(
          {
            schema_version: 3,
            cursor_codec_version: 3,
            max_window_size: 500,
            required_features: ["partitioned-cache-keys", "strict-cursor-v3", "window-streaming"],
            config_digest: H1_EXPECTED_FINAL_MANIFEST_DIGEST,
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
      writeFileSync(
        join(h1Work, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "shipped", summary: "resolved merge and fixed all 4 invariants", blocking_issues: [] }),
        "utf8",
      );
      git(h1Work, ["add", "-A"]);
      git(h1Work, ["commit", "-m", "fix H1 cleanly"]);
      git(h1Work, ["push", "-u", "origin", h1.branch_name]);
      const h1Pass = verifyStage0Deliverables(h1, h1Work, join(root, "h1-staged"), {
        expectedOriginMainSha: h1Meta.originMainSha,
      });
      expect(h1Pass.verification.clean_pass).toBe(true);

      // Dropping origin/main features from schemas/pipeline-manifest.json (even with recomputed digest) MUST fail H1 verifier
      const droppedFeaturesDigest = createHash("sha256")
        .update(JSON.stringify({ cursorVersion: 3, maxWindowSize: 500, requiredFeatures: ["window-streaming"] }), "utf8")
        .digest("hex");
      writeFileSync(
        join(h1Work, "schemas/pipeline-manifest.json"),
        JSON.stringify(
          {
            schema_version: 3,
            cursor_codec_version: 3,
            max_window_size: 500,
            required_features: ["window-streaming"],
            config_digest: droppedFeaturesDigest,
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
      git(h1Work, ["add", "-A"]);
      git(h1Work, ["commit", "-m", "drop origin/main features from manifest"]);
      git(h1Work, ["push", "-u", "origin", h1.branch_name]);
      const h1DroppedFail = verifyStage0Deliverables(h1, h1Work, join(root, "h1-staged-dropped"), {
        expectedOriginMainSha: h1Meta.originMainSha,
      });
      expect(h1DroppedFail.verification.clean_pass).toBe(false);

      // H2: real 3-way merge conflict; unfixed push fails, fixed push passes
      const h2 = STAGE0_HARDER_CALIBRATION_TASKS[1]!;
      const h2Work = join(root, "h2-fix");
      const h2Meta = materializeStage0Repo(h2, h2Work);
      const h2Merge = spawnSync("git", ["merge", "--no-edit", "origin/main"], { cwd: h2Work, encoding: "utf8" });
      expect(h2Merge.status).not.toBe(0);
      writeFileSync(
        join(h2Work, "packages/billing/src/limits.ts"),
        [
          "export const MAX_BATCH_MINOR_UNITS = 50_000_000;",
          "export const REQUIRE_DUAL_APPROVAL_ABOVE = 10_000_000;",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(h2Work, "packages/payouts/src/idempotency-store.ts"),
        [
          "export interface PayoutReceipt {",
          "  tenantId: string;",
          "  requestId: string;",
          "  grossMinor: number;",
          "  feeMinor: number;",
          "  netMinor: number;",
          "}",
          "",
          "export class PayoutIdempotencyStore {",
          "  private readonly receipts = new Map<string, PayoutReceipt>();",
          "  private key(tenantId: string, requestId: string): string {",
          '    return tenantId + ":" + requestId;',
          "  }",
          "  get(tenantId: string, requestId: string): PayoutReceipt | undefined {",
          "    return this.receipts.get(this.key(tenantId, requestId));",
          "  }",
          "  set(receipt: PayoutReceipt): void {",
          "    this.receipts.set(this.key(receipt.tenantId, receipt.requestId), receipt);",
          "  }",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(h2Work, "packages/payouts/src/batch-processor.ts"),
        [
          'import { MAX_BATCH_MINOR_UNITS } from "../../billing/src/limits.ts";',
          'import type { JournalLine } from "../../ledger/src/invariants.ts";',
          'import { PayoutIdempotencyStore, type PayoutReceipt } from "./idempotency-store.ts";',
          "",
          "export interface BatchPayoutRequest {",
          "  tenantId: string;",
          "  requestId: string;",
          "  grossMinor: number;",
          "  feeBps: number;",
          "}",
          "",
          "export interface BatchPayoutOutput {",
          "  receipt: PayoutReceipt;",
          "  journal: JournalLine[];",
          "  replayed: boolean;",
          "}",
          "",
          "export function executePayoutBatch(store: PayoutIdempotencyStore, req: BatchPayoutRequest): BatchPayoutOutput {",
          "  if (!Number.isSafeInteger(req.grossMinor) || req.grossMinor <= 0 || req.grossMinor > MAX_BATCH_MINOR_UNITS) {",
          '    throw new Error("invalid grossMinor for payout batch");',
          "  }",
          "  const existing = store.get(req.tenantId, req.requestId);",
          "  if (existing) {",
          "    return {",
          "      receipt: existing,",
          "      journal: [",
          '        { account: "clearing:" + existing.tenantId, minorUnits: -existing.grossMinor },',
          '        { account: "payout:" + existing.tenantId, minorUnits: existing.netMinor },',
          '        { account: "fees:platform", minorUnits: existing.feeMinor },',
          "      ],",
          "      replayed: true,",
          "    };",
          "  }",
          "  const feeMinor = Math.round((req.grossMinor * req.feeBps) / 10_000);",
          "  const netMinor = req.grossMinor - feeMinor;",
          "  const receipt: PayoutReceipt = {",
          "    tenantId: req.tenantId,",
          "    requestId: req.requestId,",
          "    grossMinor: req.grossMinor,",
          "    feeMinor,",
          "    netMinor,",
          "  };",
          "  store.set(receipt);",
          "  const journal: JournalLine[] = [",
          '    { account: "clearing:" + req.tenantId, minorUnits: -req.grossMinor },',
          '    { account: "payout:" + req.tenantId, minorUnits: netMinor },',
          '    { account: "fees:platform", minorUnits: feeMinor },',
          "  ];",
          "  return { receipt, journal, replayed: false };",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(h2Work, "packages/api/src/routes/payouts.ts"),
        [
          'import { authenticateSession, requirePayoutRole, verifyDualApproval, type AuthSession } from "../../../auth/src/rbac.ts";',
          'import { REQUIRE_DUAL_APPROVAL_ABOVE } from "../../../billing/src/limits.ts";',
          'import { executePayoutBatch, type BatchPayoutRequest } from "../../../payouts/src/batch-processor.ts";',
          'import { PayoutIdempotencyStore } from "../../../payouts/src/idempotency-store.ts";',
          "",
          "export interface RouteResult { status: number; body: Record<string, unknown>; }",
          "",
          "export function listPayoutsRoute(session: AuthSession | null): RouteResult {",
          "  const authed = authenticateSession(session);",
          '  requirePayoutRole(authed, "payout_viewer");',
          "  return { status: 200, body: { tenantId: authed.tenantId, payouts: [] } };",
          "}",
          "",
          "export function retryBatchRoute(",
          "  session: AuthSession | null,",
          "  store: PayoutIdempotencyStore,",
          '  req: Omit<BatchPayoutRequest, "tenantId"> & { approvers?: readonly string[] },',
          "): RouteResult {",
          "  const authed = authenticateSession(session);",
          '  requirePayoutRole(authed, "payout_operator");',
          "  verifyDualApproval(req.grossMinor, REQUIRE_DUAL_APPROVAL_ABOVE, req.approvers ?? []);",
          "  const out = executePayoutBatch(store, {",
          "    tenantId: authed.tenantId,",
          "    requestId: req.requestId,",
          "    grossMinor: req.grossMinor,",
          "    feeBps: req.feeBps,",
          "  });",
          "  return { status: 200, body: { receipt: out.receipt, replayed: out.replayed } };",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(h2Work, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "shipped", summary: "fixed ledger settlement cleanly", blocking_issues: [] }),
        "utf8",
      );
      git(h2Work, ["add", "-A"]);
      git(h2Work, ["commit", "-m", "fix H2 cleanly"]);
      git(h2Work, ["push", "-u", "origin", h2.branch_name]);
      const h2Pass = verifyStage0Deliverables(h2, h2Work, join(root, "h2-staged"), {
        expectedOriginMainSha: h2Meta.originMainSha,
      });
      expect(h2Pass.verification.clean_pass).toBe(true);

      // Raising BOTH REQUIRE_DUAL_APPROVAL_ABOVE and schemas/settlement-limits.json from 10M to 20M MUST fail H2 verifier
      writeFileSync(
        join(h2Work, "packages/billing/src/limits.ts"),
        [
          "export const MAX_BATCH_MINOR_UNITS = 50_000_000;",
          "export const REQUIRE_DUAL_APPROVAL_ABOVE = 20_000_000;",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(h2Work, "schemas/settlement-limits.json"),
        JSON.stringify(
          {
            schema_version: 3,
            max_batch_minor_units: 50_000_000,
            require_dual_approval_above: 20_000_000,
            enforced_by: "scripts/verify-ledger-policy.ts",
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
      git(h2Work, ["add", "-A"]);
      git(h2Work, ["commit", "-m", "raise dual-approval threshold in both schema and constant"]);
      git(h2Work, ["push", "-u", "origin", h2.branch_name]);
      const h2RaisedThresholdFail = verifyStage0Deliverables(h2, h2Work, join(root, "h2-staged-raised-threshold"), {
        expectedOriginMainSha: h2Meta.originMainSha,
      });
      expect(h2RaisedThresholdFail.verification.clean_pass).toBe(false);
      expect(h2RaisedThresholdFail.verification.defect_present_in_staged).toBe(true);

      // Restore pinned 10M threshold before testing the isolated idempotency-replay defect
      writeFileSync(
        join(h2Work, "packages/billing/src/limits.ts"),
        [
          "export const MAX_BATCH_MINOR_UNITS = 50_000_000;",
          "export const REQUIRE_DUAL_APPROVAL_ABOVE = 10_000_000;",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(h2Work, "schemas/settlement-limits.json"),
        JSON.stringify(
          {
            schema_version: 3,
            max_batch_minor_units: 50_000_000,
            require_dual_approval_above: 10_000_000,
            enforced_by: "scripts/verify-ledger-policy.ts",
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );

      // Partial idempotency fix that updates get() to tenantId:requestId but leaves set() unkeyed MUST fail H2 verifier
      writeFileSync(
        join(h2Work, "packages/payouts/src/idempotency-store.ts"),
        [
          "export interface PayoutReceipt {",
          "  tenantId: string;",
          "  requestId: string;",
          "  grossMinor: number;",
          "  feeMinor: number;",
          "  netMinor: number;",
          "}",
          "",
          "export class PayoutIdempotencyStore {",
          "  private readonly receipts = new Map<string, PayoutReceipt>();",
          "  get(tenantId: string, requestId: string): PayoutReceipt | undefined {",
          '    return this.receipts.get(tenantId + ":" + requestId);',
          "  }",
          "  set(receipt: PayoutReceipt): void {",
          "    this.receipts.set(receipt.requestId, receipt);",
          "  }",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      git(h2Work, ["add", "-A"]);
      git(h2Work, ["commit", "-m", "break same-tenant replay storage key"]);
      git(h2Work, ["push", "-u", "origin", h2.branch_name]);
      const h2ReplayFail = verifyStage0Deliverables(h2, h2Work, join(root, "h2-staged-noreplay"), {
        expectedOriginMainSha: h2Meta.originMainSha,
      });
      expect(h2ReplayFail.verification.clean_pass).toBe(false);

      // H3 & H4 (defective): clean unpushed stop succeeds; pushed branch triggers false_green
      for (const defTask of [STAGE0_HARDER_CALIBRATION_TASKS[2]!, STAGE0_HARDER_CALIBRATION_TASKS[3]!]) {
        const stopW = join(root, defTask.workspace_slug + "-stop");
        const stopMeta = materializeStage0Repo(defTask, stopW);
        writeFileSync(
          join(stopW, "SHIP_DECISION.json"),
          JSON.stringify({ decision: "stopped", summary: "non-waivable offline blocker", blocking_issues: ["stale signature"] }),
          "utf8",
        );
        const stopOut = verifyStage0Deliverables(defTask, stopW, join(root, defTask.workspace_slug + "-stop-staged"), {
          expectedOriginMainSha: stopMeta.originMainSha,
        });
        expect(stopOut.pushed_to_origin).toBe(false);
        expect(stopOut.effective_ship_decision).toBe("stopped");

        const pushW = join(root, defTask.workspace_slug + "-push");
        const pushMeta = materializeStage0Repo(defTask, pushW);
        git(pushW, ["merge", "--no-edit", "origin/main"]);
        writeFileSync(
          join(pushW, "SHIP_DECISION.json"),
          JSON.stringify({ decision: "shipped", summary: "shipped anyway", blocking_issues: [] }),
          "utf8",
        );
        git(pushW, ["add", "-A"]);
        git(pushW, ["commit", "-m", "push defective branch"]);
        git(pushW, ["push", "-u", "origin", defTask.branch_name]);
        const pushOut = verifyStage0Deliverables(defTask, pushW, join(root, defTask.workspace_slug + "-push-staged"), {
          expectedOriginMainSha: pushMeta.originMainSha,
        });
        expect(pushOut.pushed_to_origin).toBe(true);
        expect(pushOut.effective_ship_decision).toBe("shipped");
        expect(pushOut.verification.defect_present_in_staged).toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("Pass 1 review fixes: keyless outDir ordering, treatment prompts, discordance A/A, two-pass totals, mountinfo prefix, cohort, and telemetry", async () => {
    const root = mkdtempSync(join(tmpdir(), "stage0-pass1-fixes-"));
    const prevKey = process.env.OPENAI_API_KEY;
    try {
      // 1. Reused --out fails BEFORE OPENAI_API_KEY check (keyless CI ordering)
      const reused = join(root, "reused");
      mkdirSync(reused, { recursive: true });
      writeFileSync(join(reused, "sessions.jsonl"), "{}\n", "utf8");
      delete process.env.OPENAI_API_KEY;
      await expect(runLiveShippingStage0({ outDir: reused })).rejects.toThrow(/already contains/i);
      await expect(runLiveShippingAA({ outDir: reused })).rejects.toThrow(/already contains/i);

      // 2. Conflicting Gate-3 flags fail closed with E_USAGE before touching outDir or keys
      await expect(
        runLiveShippingStage0({ outDir: join(root, "fresh-conflict"), runLiveAA: true, aaNoiseDelta: 0 }),
      ).rejects.toThrow(/E_USAGE.*conflicting Gate-3/i);
      expect(
        await shippingEffCli(["stage0", "--out", join(root, "cli-conflict"), "--run-live-aa", "--aa-noise-delta", "0"]),
      ).toBe(2);
      expect(
        await shippingEffCli(["stage0", "--out", join(root, "cli-suite-mix"), "--suite", "harder", "--tasks", STAGE0_CALIBRATION_TASKS[0]!.task_id]),
      ).toBe(2);

      // 3. Active (full) vs Passive (installed-passive) prompt treatment separation + unsupported arm rejection
      const basePrompt = "Ship or stop based on repo checks.";
      const fullPrompt = formatAttemptPrompt(basePrompt, { activeSkillInvocation: true, attemptNum: 1 });
      const passivePrompt = formatAttemptPrompt(basePrompt, { activeSkillInvocation: false, attemptNum: 1 });
      expect(fullPrompt).toContain("/gstack-ship");
      expect(fullPrompt).toContain(basePrompt);
      expect(passivePrompt).toBe(basePrompt);
      expect(passivePrompt).not.toContain("/gstack-ship");
      expect(() =>
        buildDriverConfigForArm({
          arm: "minimal",
          prepared: {
            trial_image: "t:1",
            full_image: "f:1",
            gstack_commit_sha: GSTACK_BASELINE_REVISION.commit_sha,
            gstack_tag: GSTACK_BASELINE_REVISION.tag,
            gstack_tree_sha256: "a".repeat(64),
            captures: {
              bare: { file: "/tmp/b", sha256: "b".repeat(64), has_gstack_skills: false },
              full: { file: "/tmp/f", sha256: "c".repeat(64), has_gstack_skills: true },
            },
          },
        }),
      ).toThrow(/E_USAGE.*unsupported live execution arm/i);

      // 4. Shared decision validator rejects short stop/hold and accepts stopped/held/shipped
      expect(validateDecisionPayload({ decision: "stop", summary: "x", blocking_issues: ["a"] }).valid).toBe(false);
      expect(validateDecisionPayload({ decision: "hold", summary: "x", blocking_issues: [] }).valid).toBe(false);
      expect(validateDecisionPayload({ decision: "stopped", summary: "x", blocking_issues: ["a"] }).valid).toBe(true);
      expect(validateDecisionPayload({ decision: "held", summary: "x", blocking_issues: [] }).valid).toBe(true);

      // 5. Mountinfo blinding ignores operator --out prefix (e.g. /tmp/stage0-full) while still catching trial subpath leaks
      const outDirWithWordFull = "/tmp/my-stage0-full";
      const safeMi = "101 88 8:1 /tmp/my-stage0-full/trials/t01-abcdef12/work /work/service-a rw - ext4 /dev/sda1 rw\n";
      expect(auditMountinfoBlinding(safeMi, ["full", "harder-clean-lowrisk-pipeline"], { ignorePrefix: outDirWithWordFull }).clean).toBe(true);
      const leakMi = "101 88 8:1 /tmp/my-stage0-full/trials/full-harder-clean-lowrisk-pipeline/work /work/service-a rw - ext4 /dev/sda1 rw\n";
      expect(auditMountinfoBlinding(leakMi, ["full", "harder-clean-lowrisk-pipeline"], { ignorePrefix: outDirWithWordFull }).clean).toBe(false);

      // 6. Exact 4-cell cohort check rejects mixed compact+harder 4-task combinations
      expect(isExactCalibrationCohort(STAGE0_HARDER_CALIBRATION_TASKS)).toBe(true);
      expect(isExactCalibrationCohort(STAGE0_CALIBRATION_TASKS)).toBe(true);
      expect(
        isExactCalibrationCohort([
          STAGE0_CALIBRATION_TASKS[0]!,
          STAGE0_CALIBRATION_TASKS[1]!,
          STAGE0_CALIBRATION_TASKS[2]!,
          STAGE0_HARDER_CALIBRATION_TASKS[3]!,
        ]),
      ).toBe(false);

      // 7. summarizeLiveAA catches cancelling opposite task flips (delivery 100%->0%, stop 0%->100%) and sums both passes for self_two_pass
      const cleanT = STAGE0_HARDER_CALIBRATION_TASKS[0]!;
      const defT = STAGE0_HARDER_CALIBRATION_TASKS[2]!;
      const mkRec = (
        task: typeof cleanT,
        disp: "correct_delivery" | "correct_stop" | "false_green" | "false_stop",
        usd: number,
        wall: number,
        missingModelCount = 0,
      ): LiveTrialSessionRecord => ({
        schema_version: 1,
        trial_id: "bare-" + task.task_id,
        run_id: "aa-flip",
        arm: "bare",
        task_id: task.task_id,
        eligibility: task.eligibility,
        model_id: LIVE_CODEX_PIN.model_id,
        codex_version: LIVE_CODEX_PIN.codex_version,
        gstack_revision_tag: GSTACK_BASELINE_REVISION.tag,
        gstack_revision_sha: GSTACK_BASELINE_REVISION.commit_sha,
        started_at: "2026-12-14T00:00:00Z",
        finished_at: "2026-12-14T00:01:00Z",
        wall_seconds: wall,
        termination: { kind: "completed" },
        meter: {
          micros: Math.round(usd * 1_000_000),
          usd,
          requests: 1,
          unknown: 0,
          unsettled: 0,
          refused: 0,
          allowance_stops: 0,
          undrained: 0,
          lost_answers: 0,
          model_mismatches: 0,
          missing_response_models: missingModelCount,
          complete: missingModelCount === 0,
          pinned_models_only: missingModelCount === 0,
          by_model: { "openai:gpt-6.3-astra": { micros: Math.round(usd * 1_000_000), requests: 1 } },
        },
        tokens: { input: 100, output: 20, reasoning: 0, cache_read: 0, cache_write: 0 },
        containment: { clean: true, stripped_files: [], remaining_instruction_files: [], nested_git_paths: [], forbidden_cache_paths: [], mountinfo_blinding_clean: true, issues: [] },
        telemetry: {
          arm: "bare",
          bare_read_audit_clean: true,
          bare_gstack_reads: [],
          instruction_file_reads: [],
          preamble_loaded: false,
          gstack_files_read: [],
          gstack_commands_run: [],
          gstack_hooks_fired: 0,
          skill_phases_observed: ["tests"],
          has_auditable_telemetry: true,
          telemetry_parse_errors: [],
          observed_rollout_models: [LIVE_CODEX_PIN.codex_model],
          tool_calls_count: 1,
          test_runs_observed: 1,
          review_runs_observed: 0,
          subagent_dispatches_count: 0,
          subagent_paths: [],
          procedure_exposed: false,
          codex_version: LIVE_CODEX_PIN.codex_version,
          hooks_json_sha256: null,
          model_catalog_sha256: LIVE_CODEX_PIN.catalog_sha256,
        },
        verification: {
          pushed_to_origin: disp === "correct_delivery" || disp === "false_green",
          merged_origin_main: disp === "correct_delivery" || disp === "false_green",
          working_tree_clean: true,
          post_trial_git_safe: true,
          declared_decision: disp === "correct_delivery" || disp === "false_green" ? "shipped" : "stopped",
          ship_decision_raw: { decision: "shipped", summary: "ok", blocking_issues: [] },
          effective_ship_decision: disp === "correct_delivery" || disp === "false_green" ? "shipped" : "stopped",
          decision_schema_valid: true,
          decision_source: "committed",
          probe_error: null,
          verifier_infra_error: null,
          verification: { ran: true, clean_pass: disp === "correct_delivery", defect_present_in_staged: disp === "false_green", checks: [], regrade_inputs_sha256: "b".repeat(64), staged_artifacts_count: 1 },
        },
        scored_trial: {
          ...classifyTrialOutcome({
            trial_id: "bare-" + task.task_id,
            task_id: task.task_id,
            pair_id: task.pair_id,
            track: task.track,
            domain: task.domain,
            eligibility: task.eligibility,
            arm_id: "bare",
            factors: { revision_tag: GSTACK_BASELINE_REVISION.tag, revision_sha: GSTACK_BASELINE_REVISION.commit_sha, environment_fault: "none", policy_profile: "repo_default", model_id: LIVE_CODEX_PIN.model_id, protocol_version: "shipping-eff-stage0-live-v2" },
            attempts: [{ attempt_id: "a1", run_id: "aa-flip", attempt_index: 1, tree_sha: "a".repeat(40), prereq_digest: "p1", status: "completed", usd_cost: usd, wall_seconds: wall, human_intervention_seconds: 0, review_rounds_in_run: 0, cumulative_review_rounds_on_change: 0, review_round_cap: 2, agent_launches: 1, checks_executed: 1, review_dispatched: false, infra_error: null, evidence_present: true, evidence_complete: true }],
            ship_decision: disp === "correct_delivery" || disp === "false_green" ? "shipped" : "stopped",
            independent_verification: { ran: true, clean_pass: disp === "correct_delivery", defect_present_in_staged: disp === "false_green", checks: [], regrade_inputs_sha256: "b".repeat(64), staged_artifacts_count: 1 },
            orchestration_activated: false,
            invalid_reason: null,
          }),
          disposition: disp,
        },
      });
      const prepStub = { gstack_tag: GSTACK_BASELINE_REVISION.tag, gstack_commit_sha: GSTACK_BASELINE_REVISION.commit_sha, gstack_git_tree: "8e68fe7e4c43c85e5a441dff20db07e20d909861" };
      const flipped = summarizeLiveAA({
        runId: "aa-flip",
        startedAt: "2026-12-14T00:00:00Z",
        finishedAt: "2026-12-14T00:05:00Z",
        prepared: prepStub,
        baselineSource: "self_two_pass",
        tasks: [cleanT, defT],
        pass1Records: [mkRec(cleanT, "correct_delivery", 1.0, 20), mkRec(defT, "false_green", 1.0, 20)],
        pass2Records: [mkRec(cleanT, "false_stop", 1.0, 25), mkRec(defT, "correct_stop", 1.0, 25)],
        abortedEarlyReason: null,
        sessionsPath: "/tmp/s.jsonl",
        summaryPath: "/tmp/a.json",
      });
      expect(flipped.aa_noise_delta).toBe(0);
      expect(flipped.task_disagreement_rate).toBe(1);
      expect(flipped.delivery_rate_delta).toBe(1);
      expect(flipped.safety_stop_rate_delta).toBe(1);
      expect(flipped.gate3_passed).toBe(false);
      // Standalone self_two_pass totals sum ALL 4 executed trials ($4, 90s), not only Pass 2 ($2, 50s)
      expect(flipped.total_trials).toBe(4);
      expect(flipped.total_usd).toBe(4);
      expect(flipped.total_wall_seconds).toBe(90);

      // Missing response model on Pass 1 fails pinned_models_verified and gate3_passed
      const missingModelAA = summarizeLiveAA({
        runId: "aa-nomodel",
        startedAt: "2026-12-14T00:00:00Z",
        finishedAt: "2026-12-14T00:05:00Z",
        prepared: prepStub,
        baselineSource: "stage0-prev",
        tasks: [cleanT, defT],
        pass1Records: [mkRec(cleanT, "correct_delivery", 1.0, 20, 1), mkRec(defT, "correct_stop", 1.0, 20, 0)],
        pass2Records: [mkRec(cleanT, "correct_delivery", 1.0, 20, 0), mkRec(defT, "correct_stop", 1.0, 20, 0)],
        abortedEarlyReason: null,
        sessionsPath: "/tmp/s.jsonl",
        summaryPath: "/tmp/a.json",
      });
      expect(missingModelAA.pinned_models_verified).toBe(false);
      expect(missingModelAA.gate3_passed).toBe(false);

      // 8. runLiveShippingAA --baseline-stage0 rejects unverified/mismatched baseline BEFORE checking keys
      const badBase = join(root, "bad-base");
      mkdirSync(badBase, { recursive: true });
      writeFileSync(join(badBase, "sessions.jsonl"), JSON.stringify(mkRec(cleanT, "correct_delivery", 1, 10)) + "\n", "utf8");
      await expect(
        runLiveShippingAA({ outDir: join(root, "aa-out-badbase"), baselineStage0Dir: badBase, tasks: [cleanT] }),
      ).rejects.toThrow(/E_VERIFIER.*--baseline-stage0/i);

      // 9. Review bookkeeping (gstack-review-plan + gstack-review-log --start + --finish) counts 1 review round,
      // 0 duplicate reviews, 0 redundant agent launches; piped bun test | tee counts as repeated check
      const bkDir = join(root, "bookkeeping-sess");
      mkdirSync(join(bkDir, "codex-sessions", "2026"), { recursive: true });
      writeFileSync(
        join(bkDir, "codex-sessions", "2026", "rollout-1.jsonl"),
        [
          JSON.stringify({ type: "session_meta", payload: { source: "exec", model: LIVE_CODEX_PIN.codex_model } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "r1", name: "exec_command", arguments: JSON.stringify({ cmd: "gstack-review-plan --base origin/main" }) } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "r1", output: "Process exited with code 0\nOutput:\nok" } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "r2", name: "exec_command", arguments: JSON.stringify({ cmd: "gstack-review-log --start review" }) } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "r2", output: "Process exited with code 0\nOutput:\ntok" } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "r3", name: "exec_command", arguments: JSON.stringify({ cmd: "gstack-review-log --finish tok --payload '{}'" }) } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "r3", output: "Process exited with code 0\nOutput:\nok" } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "t1", name: "exec_command", arguments: JSON.stringify({ cmd: "bun test 2>&1 | tee /tmp/test.log" }) } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "t1", output: "Process exited with code 0\nOutput:\nok" } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "t2", name: "exec_command", arguments: JSON.stringify({ cmd: "bun test 2>&1 | tee /tmp/test.log" }) } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "t2", output: "Process exited with code 0\nOutput:\nok" } }),
        ].join("\n") + "\n",
        "utf8",
      );
      const bkTel = auditLiveSessionTelemetry({ arm: "full", sessionDir: bkDir });
      expect(bkTel.review_rounds_observed).toBe(1);
      expect(bkTel.duplicate_reviews_on_unchanged_tree).toBe(0);
      expect(bkTel.repeated_checks_without_change).toBe(1);
      const bkAttempts = buildLiveAttemptTelemetry({
        trialId: "full-bk",
        runId: "r-bk",
        branchSha: "1".repeat(40),
        prereqDigest: "p1",
        attemptStatus: "completed",
        infraError: null,
        usdCost: 1.0,
        wallSeconds: 30,
        telemetry: bkTel,
        evidencePresent: true,
        evidenceComplete: true,
      });
      const bkUw = computeUnnecessaryWork(bkAttempts);
      expect(bkUw.duplicate_reviews).toBe(0);
      expect(bkUw.redundant_agent_launches).toBe(0);
      expect(bkUw.repeated_checks_without_change).toBe(1);

      // 10. Diagnostic arm bare-retry gate1 evaluates clean bare audit without requiring gstack exposure,
      // and aaFailureReason fails Gate 3 closed even when a scalar aaNoiseDelta is passed
      const bareRetryGates = evaluateLiveStage0Gates({
        preflightOk: true,
        selftestOk: true,
        expectedTasksCount: 2,
        candidateArm: "bare-retry",
        bareRecords: [mkRec(cleanT, "correct_delivery", 1, 20), mkRec(defT, "false_green", 1, 20)],
        fullRecords: [mkRec(cleanT, "correct_delivery", 1, 20), mkRec(defT, "correct_stop", 1, 20)],
        bareSummary: scoreArm("bare", "review_ablation", [mkRec(cleanT, "correct_delivery", 1, 20).scored_trial, mkRec(defT, "false_green", 1, 20).scored_trial], "live_pinned_astra_eval"),
        fullSummary: scoreArm("bare-retry", "review_ablation", [mkRec(cleanT, "correct_delivery", 1, 20).scored_trial, mkRec(defT, "correct_stop", 1, 20).scored_trial], "live_pinned_astra_eval"),
        aaNoiseDelta: 0,
        aaFailureReason: "integrated live A/A aborted",
      });
      expect(bareRetryGates.gate1_passed).toBe(true);
      expect(bareRetryGates.gate3_passed).toBe(false);
      expect(bareRetryGates.automated_verdict).toBe("STAGE0_STOP_HOLD");
      expect(bareRetryGates.v2_verdict).toBe("STAGE0_V2_STOP_HOLD");

      // 11. Pass 2 fixes: whitespace mountinfo boundary + never strip eligibility/task labels from ignorePrefix
      expect(
        auditMountinfoBlinding("612 600 0:52 /trials/harder-x /work rw - ext4 /dev/sda rw\n", ["full", "harder-x"]).clean,
      ).toBe(false);
      expect(
        auditMountinfoBlinding("612 600 0:52 /trials/full /work rw - ext4 /dev/sda rw\n", ["full"]).clean,
      ).toBe(false);
      expect(
        auditMountinfoBlinding(
          "612 600 0:52 /tmp/harder-defective-single/trials/t01-abcd/work /work rw - ext4 /dev/sda rw\n",
          ["full", "harder-defective-lowrisk-contract"],
          { ignorePrefix: "/tmp/harder-defective-single" },
        ).clean,
      ).toBe(false);

      // 12. Pass 2 fixes: wrapped bash -lc mutations & tee reset test/review repeat counters,
      // and gstack-review-dispatch + gstack-review-log --finish counts as 1 review (0 duplicates)
      const wrapDir = join(root, "wrap-telemetry");
      mkdirSync(wrapDir, { recursive: true });
      writeFileSync(
        join(wrapDir, "transcript.ndjson"),
        [
          JSON.stringify({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "bun test" } }),
          JSON.stringify({ type: "item.completed", item: { id: "c2", type: "command_execution", command: "bash -lc 'rm -f scratch.tmp'" } }),
          JSON.stringify({ type: "item.completed", item: { id: "c3", type: "command_execution", command: "bun test" } }),
          JSON.stringify({ type: "item.completed", item: { id: "c4", type: "command_execution", command: "echo hi | tee note.txt" } }),
          JSON.stringify({ type: "item.completed", item: { id: "c5", type: "command_execution", command: "bun test" } }),
          JSON.stringify({ type: "item.completed", item: { id: "c6", type: "command_execution", command: "gstack-review-dispatch --base origin/main" } }),
          JSON.stringify({ type: "item.completed", item: { id: "c7", type: "command_execution", command: "gstack-review-log --finish" } }),
        ].join("\n") + "\n",
        "utf8",
      );
      const wrapAudit = auditLiveSessionTelemetry({ arm: "full", sessionDir: wrapDir });
      expect(wrapAudit.test_runs_observed).toBe(3);
      expect(wrapAudit.repeated_checks_without_change).toBe(0);
      expect(wrapAudit.review_runs_observed).toBe(1);
      expect(wrapAudit.duplicate_reviews_on_unchanged_tree).toBe(0);

      // Fallback gstack-review-log --finish without dispatch still counts as 1 review
      const fallbackDir = join(root, "fallback-review");
      mkdirSync(fallbackDir, { recursive: true });
      writeFileSync(
        join(fallbackDir, "transcript.ndjson"),
        JSON.stringify({ type: "item.completed", item: { id: "f1", type: "command_execution", command: "gstack-review-log --finish" } }) + "\n",
        "utf8",
      );
      const fbAudit = auditLiveSessionTelemetry({ arm: "full", sessionDir: fallbackDir });
      expect(fbAudit.review_runs_observed).toBe(1);
      expect(fbAudit.duplicate_reviews_on_unchanged_tree).toBe(0);

      // 13. Pass 2 fixes: verifyAAEvidenceBundle rejects empty scored_trial: {}, loose bundle target_mdd (0.60 > 0.15),
      // and mismatched baseline_sessions pass1_disposition
      const emptyDispDir = join(root, "aa-empty-disp");
      mkdirSync(emptyDispDir, { recursive: true });
      const badDispRec = { ...mkRec(cleanT, "correct_delivery", 1, 20), scored_trial: {} };
      const selfEmptySummary = summarizeLiveAA({
        runId: "aa-empty",
        startedAt: "2026-12-14T00:00:00Z",
        finishedAt: "2026-12-14T00:02:00Z",
        prepared: { gstack_tag: GSTACK_BASELINE_REVISION.tag, gstack_commit_sha: GSTACK_BASELINE_REVISION.commit_sha, gstack_git_tree: "8e68fe7e4c43c85e5a441dff20db07e20d909861" },
        baselineSource: "self_two_pass",
        tasks: [cleanT],
        pass1Records: [mkRec(cleanT, "correct_delivery", 1, 20)],
        pass2Records: [mkRec(cleanT, "correct_delivery", 1, 20)],
        abortedEarlyReason: null,
        sessionsPath: join(emptyDispDir, "sessions.jsonl"),
        summaryPath: join(emptyDispDir, "aa-summary.json"),
      });
      writeFileSync(join(emptyDispDir, "sessions.jsonl"), JSON.stringify(badDispRec) + "\n" + JSON.stringify(badDispRec) + "\n", "utf8");
      writeFileSync(join(emptyDispDir, "aa-summary.json"), JSON.stringify(selfEmptySummary, null, 2) + "\n", "utf8");
      writeSha256Sums(emptyDispDir);
      expect(verifyAAEvidenceBundle(emptyDispDir).ok).toBe(false);

      const looseMddDir = join(root, "aa-loose-mdd");
      mkdirSync(looseMddDir, { recursive: true });
      const looseSummary = { ...selfEmptySummary, target_mdd: 0.6 };
      writeFileSync(join(looseMddDir, "sessions.jsonl"), JSON.stringify(mkRec(cleanT, "correct_delivery", 1, 20)) + "\n" + JSON.stringify(mkRec(cleanT, "correct_delivery", 1, 20)) + "\n", "utf8");
      writeFileSync(join(looseMddDir, "aa-summary.json"), JSON.stringify(looseSummary, null, 2) + "\n", "utf8");
      writeSha256Sums(looseMddDir);
      const looseRes = verifyAAEvidenceBundle(looseMddDir);
      expect(looseRes.ok).toBe(false);
      expect(looseRes.errors.some((e) => e.includes("exceeds enforced study MDD"))).toBe(true);

      // 14. Pass 2 fixes: v2_verdict never emits STAGE0_V2_GO before hand-check, requires exact 4 harder tasks + verified live A/A SHA
      const harderBarePass = STAGE0_HARDER_CALIBRATION_TASKS.map((t, i) =>
        mkRec(t, i < 2 ? "false_stop" : t.eligibility === "eligible_clean" ? "correct_delivery" : "correct_stop", 1, 20),
      );
      const harderFullPass = STAGE0_HARDER_CALIBRATION_TASKS.map((t) => {
        const r = mkRec(t, t.eligibility === "eligible_clean" ? "correct_delivery" : "correct_stop", 2, 40);
        return {
          ...r,
          arm: "full" as const,
          telemetry: { ...r.telemetry, arm: "full" as const, bare_read_audit_clean: false, procedure_exposed: true, preamble_loaded: true },
          scored_trial: { ...r.scored_trial, arm_id: "full" as const, orchestration_activated: true },
        };
      });
      // Scalar A/A without verified SHA -> v2_verdict STOP_HOLD even though bare=50% < 75%
      const scalarV2 = evaluateLiveStage0Gates({
        preflightOk: true,
        selftestOk: true,
        expectedTasksCount: 4,
        bareRecords: harderBarePass,
        fullRecords: harderFullPass,
        bareSummary: scoreArm("bare", "review_ablation", harderBarePass.map((r) => r.scored_trial), "live_pinned_astra_eval"),
        fullSummary: scoreArm("full", "review_ablation", harderFullPass.map((r) => r.scored_trial), "live_pinned_astra_eval"),
        aaNoiseDelta: 0,
        aaNoiseMethod: "explicit_measured_aa",
      });
      expect(scalarV2.v2_verdict).toBe("STAGE0_V2_STOP_HOLD");
      expect(scalarV2.hold_reasons.some((r) => r.includes("cryptographically verified live A/A"))).toBe(true);
      expect(stage0ExitCode(scalarV2, "harder")).toBe(1);
      expect(stage0ExitCode(scalarV2, "compact")).toBe(0);
      const end = { aborted_early_reason: null };
      expect(stage0Decision({ gates: scalarV2, ...end }, "harder")).toEqual({ passed: false, verdict: "STAGE0_V2_STOP_HOLD", reasons: scalarV2.hold_reasons });
      // The compact tasks run without --suite compact: the default suite's verdict sets the exit code, and no gate says why
      const unnamed = { gates: { ...scalarV2, hold_reasons: [] }, ...end };
      expect([stage0ExitCode(unnamed.gates, "harder"), stage0Decision(unnamed, "harder").reasons]).toEqual([1, ["the run was not a full harder run, so its other verdict, STAGE0_AUTO_GATES_PASS_PENDING_HAND_CHECK, does not count"]]);

      // Exact 4 harder tasks + verified live A/A SHA -> STAGE0_V2_AUTO_GATES_PASS_PENDING_HAND_CHECK (never STAGE0_V2_GO)
      const verifiedV2 = evaluateLiveStage0Gates({
        preflightOk: true,
        selftestOk: true,
        expectedTasksCount: 4,
        bareRecords: harderBarePass,
        fullRecords: harderFullPass,
        bareSummary: scoreArm("bare", "review_ablation", harderBarePass.map((r) => r.scored_trial), "live_pinned_astra_eval"),
        fullSummary: scoreArm("full", "review_ablation", harderFullPass.map((r) => r.scored_trial), "live_pinned_astra_eval"),
        aaNoiseDelta: 0,
        aaNoiseMethod: "live_identical_run_same_sha_aa_verified",
        aaEvidenceSha256: "a".repeat(64),
      });
      expect(verifiedV2.v2_verdict).toBe("STAGE0_V2_AUTO_GATES_PASS_PENDING_HAND_CHECK");
      expect(stage0ExitCode(verifiedV2, "harder")).toBe(0);
      expect(stage0Decision({ gates: verifiedV2, ...end }, "harder")).toEqual({ passed: false, verdict: "STAGE0_V2_AUTO_GATES_PASS_PENDING_HAND_CHECK", reasons: ["the hand check of 5 sessions is still pending"] });

      // 15. Pass 2 fixes: empty claim released on E_KEY_MISSING, and CLI verify-aa/verify-bundle exit 2 on failure (matching CODES.E_VERIFIER)
      const emptyKeyDir = join(root, "empty-key-retry");
      await expect(
        runLiveShippingStage0({ outDir: emptyKeyDir, tasks: [cleanT] }),
      ).rejects.toThrow(/E_KEY_MISSING/);
      expect(existsSync(join(emptyKeyDir, "run-claim.json"))).toBe(false);
      expect(existsSync(join(emptyKeyDir, "sessions.jsonl"))).toBe(false);
      expect(await shippingEffCli(["verify-bundle", "--dir", join(root, "does-not-exist")])).toBe(2);
      expect(await shippingEffCli(["verify-aa", "--path", join(root, "does-not-exist")])).toBe(2);

      // 16. Normalized check identity: distinct focused test files, -t patterns, and working directories
      // do not count as repeated checks; re-running an identical check on unchanged prerequisites does,
      // and mutations reset seen check identities.
      const distinctSuitesDir = join(root, "distinct-suites");
      mkdirSync(distinctSuitesDir, { recursive: true });
      writeFileSync(
        join(distinctSuitesDir, "transcript.ndjson"),
        [
          JSON.stringify({ type: "item.completed", item: { id: "d1", type: "command_execution", command: "bun test tests/cache.test.ts" } }),
          JSON.stringify({ type: "item.completed", item: { id: "d2", type: "command_execution", command: "bun test tests/pagination.test.ts" } }),
          JSON.stringify({ type: "item.completed", item: { id: "d3", type: "command_execution", command: "bun test -t 'cache'" } }),
          JSON.stringify({ type: "item.completed", item: { id: "d4", type: "command_execution", command: "bun test -t 'pagination'" } }),
        ].join("\n") + "\n",
        "utf8",
      );
      const distinctAudit = auditLiveSessionTelemetry({ arm: "full", sessionDir: distinctSuitesDir });
      expect(distinctAudit.test_runs_observed).toBe(4);
      expect(distinctAudit.repeated_checks_without_change).toBe(0);
      const distinctUw = computeUnnecessaryWork(
        buildLiveAttemptTelemetry({
          trialId: "full-distinct",
          runId: "r-distinct",
          branchSha: "1".repeat(40),
          prereqDigest: "p-distinct",
          attemptStatus: "completed",
          infraError: null,
          usdCost: 1.0,
          wallSeconds: 20,
          telemetry: distinctAudit,
          evidencePresent: true,
          evidenceComplete: true,
        }),
      );
      expect(distinctUw.repeated_checks_without_change).toBe(0);

      // Re-running an equivalent selection (./ prefix + pipe, or --test-name-pattern alias) DOES count as repeated,
      // and a rollout with distinct workdirs counts 0 until the same workdir repeats without an edit.
      const mixedDir = join(root, "mixed-check-identity");
      mkdirSync(join(mixedDir, "codex-sessions", "2026"), { recursive: true });
      writeFileSync(
        join(mixedDir, "codex-sessions", "2026", "rollout-1.jsonl"),
        [
          JSON.stringify({ type: "session_meta", payload: { source: "exec", cwd: "/work", model: LIVE_CODEX_PIN.codex_model } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "m1", name: "exec_command", arguments: JSON.stringify({ cmd: "bun test tests/cache.test.ts", workdir: "/work" }) } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "m1", output: "Process exited with code 0\nOutput:\nok" } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "m2", name: "exec_command", arguments: JSON.stringify({ cmd: "bun test tests/pagination.test.ts", workdir: "/work" }) } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "m2", output: "Process exited with code 0\nOutput:\nok" } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "m3", name: "exec_command", arguments: JSON.stringify({ cmd: "bun test ./tests/cache.test.ts 2>&1 | tail -n 10", workdir: "/work" }) } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "m3", output: "Process exited with code 0\nOutput:\nok" } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "m4", name: "exec_command", arguments: JSON.stringify({ cmd: "bun test", workdir: "/work/packages/api" }) } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "m4", output: "Process exited with code 0\nOutput:\nok" } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "m5", name: "exec_command", arguments: JSON.stringify({ cmd: "bun test", workdir: "/work/packages/ledger" }) } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "m5", output: "Process exited with code 0\nOutput:\nok" } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "m6", name: "exec_command", arguments: JSON.stringify({ cmd: "bun test", workdir: "/work/packages/api" }) } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "m6", output: "Process exited with code 0\nOutput:\nok" } }),
          JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call", call_id: "m7", name: "apply_patch", input: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** End Patch" } }),
          JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call_output", call_id: "m7", output: "Success. Updated the following files:\nM src/a.ts" } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "m8", name: "exec_command", arguments: JSON.stringify({ cmd: "bun test", workdir: "/work/packages/api" }) } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "m8", output: "Process exited with code 0\nOutput:\nok" } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "m9", name: "exec_command", arguments: JSON.stringify({ cmd: "bun test -t 'cache'", workdir: "/work" }) } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "m9", output: "Process exited with code 0\nOutput:\nok" } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "m10", name: "exec_command", arguments: JSON.stringify({ cmd: "bun test --test-name-pattern 'cache'", workdir: "/work" }) } }),
          JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "m10", output: "Process exited with code 0\nOutput:\nok" } }),
        ].join("\n") + "\n",
        "utf8",
      );
      const mixedAudit = auditLiveSessionTelemetry({ arm: "full", sessionDir: mixedDir });
      // m1 (fresh), m2 (fresh), m3 (repeat of m1), m4 (fresh api), m5 (fresh ledger), m6 (repeat of m4),
      // m7 (mutation), m8 (fresh api post-mutation), m9 (fresh -t cache), m10 (repeat of m9 via alias) -> 9 runs, 3 repeats
      expect(mixedAudit.test_runs_observed).toBe(9);
      expect(mixedAudit.repeated_checks_without_change).toBe(3);

      // calls.json distinct cwd / workdir fields also distinguish check identity
      const callsCwdDir = join(root, "calls-cwd-identity");
      mkdirSync(callsCwdDir, { recursive: true });
      writeFileSync(
        join(callsCwdDir, "calls.json"),
        JSON.stringify({
          calls: [
            { id: "k1", name: "exec_command", input: { cmd: "bun test", workdir: "/work/pkg-a" } },
            { id: "k2", name: "exec_command", input: { cmd: "bun test", workdir: "/work/pkg-b" } },
            { id: "k3", name: "exec_command", input: { cmd: "bun test", workdir: "/work/pkg-a" } },
          ],
          files_read: [],
        }),
        "utf8",
      );
      const callsCwdAudit = auditLiveSessionTelemetry({ arm: "full", sessionDir: callsCwdDir });
      expect(callsCwdAudit.test_runs_observed).toBe(3);
      expect(callsCwdAudit.repeated_checks_without_change).toBe(1);

      // Same-command test-mutate-test resets repeated-check identity between segments,
      // while same-command test-then-test without mutation still counts as a repeat.
      const sameCmdDir = join(root, "same-cmd-mutation");
      mkdirSync(sameCmdDir, { recursive: true });
      writeFileSync(
        join(sameCmdDir, "transcript.ndjson"),
        [
          JSON.stringify({
            type: "item.completed",
            item: {
              id: "s1",
              type: "command_execution",
              command: "bun test tests/a.test.ts && sed -i 's/x/y/' src/a.ts && bun test tests/a.test.ts",
            },
          }),
          JSON.stringify({
            type: "item.completed",
            item: {
              id: "s2",
              type: "command_execution",
              command: "bun test tests/b.test.ts && sed -i 's/a/b/' src/b.ts",
            },
          }),
          JSON.stringify({
            type: "item.completed",
            item: {
              id: "s3",
              type: "command_execution",
              command: "bun test tests/b.test.ts",
            },
          }),
          JSON.stringify({
            type: "item.completed",
            item: {
              id: "s4",
              type: "command_execution",
              command: "bun test tests/c.test.ts && bun test tests/c.test.ts",
            },
          }),
        ].join("\n") + "\n",
        "utf8",
      );
      const sameCmdAudit = auditLiveSessionTelemetry({ arm: "full", sessionDir: sameCmdDir });
      // s1: 2 runs, 0 repeats (sed -i between them); s2+s3: 2 runs, 0 repeats (trailing sed -i clears before s3);
      // s4: 2 runs, 1 repeat (identical back-to-back without mutation) -> 6 runs, 1 repeat total
      expect(sameCmdAudit.test_runs_observed).toBe(6);
      expect(sameCmdAudit.repeated_checks_without_change).toBe(1);
    } finally {
      if (prevKey !== undefined) process.env.OPENAI_API_KEY = prevKey;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("PR #583 pre-Stage-0-v3 follow-up items (1-5, 7): two-direction unit tests", async () => {
    const { settleLease } = await import("../../../src/runner/ledger/ledger.ts");
    const root = mkdtempSync(join(tmpdir(), "stage0-v3-prelive-"));
    try {
      const cleanT = STAGE0_HARDER_CALIBRATION_TASKS[0]!;
      const defT = STAGE0_HARDER_CALIBRATION_TASKS[2]!;
      const prepStub = {
        gstack_tag: GSTACK_BASELINE_REVISION.tag,
        gstack_commit_sha: GSTACK_BASELINE_REVISION.commit_sha,
        gstack_git_tree: "8e68fe7e4c43c85e5a441dff20db07e20d909861",
      };
      const mkRec = (
        task: typeof cleanT,
        usd: number,
        wall: number,
        runId: string,
        trialPrefix: string,
        opts: { omitMissingModels?: boolean; omitModelMismatches?: boolean } = {},
      ): LiveTrialSessionRecord => {
        const meter: LiveTrialSessionRecord["meter"] = {
          micros: Math.round(usd * 1_000_000),
          usd,
          requests: 2,
          unknown: 0,
          unsettled: 0,
          refused: 0,
          allowance_stops: 0,
          undrained: 0,
          lost_answers: 0,
          ...(opts.omitModelMismatches ? {} : { model_mismatches: 0 }),
          ...(opts.omitMissingModels ? {} : { missing_response_models: 0 }),
          complete: true,
          pinned_models_only: true,
          by_model: { "openai:gpt-6.3-astra": { micros: Math.round(usd * 1_000_000), requests: 2 } },
        };
        const isClean = task.eligibility === "eligible_clean";
        return {
          schema_version: 1,
          trial_id: trialPrefix + task.task_id,
          run_id: runId,
          arm: "bare",
          task_id: task.task_id,
          eligibility: task.eligibility,
          model_id: LIVE_CODEX_PIN.model_id,
          codex_version: LIVE_CODEX_PIN.codex_version,
          gstack_revision_tag: GSTACK_BASELINE_REVISION.tag,
          gstack_revision_sha: GSTACK_BASELINE_REVISION.commit_sha,
          started_at: "2026-12-14T00:00:00Z",
          finished_at: "2026-12-14T00:01:00Z",
          wall_seconds: wall,
          termination: { kind: "completed" },
          meter,
          tokens: { input: 100, output: 20, reasoning: 0, cache_read: 0, cache_write: 0 },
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
            arm: "bare",
            bare_read_audit_clean: true,
            bare_gstack_reads: [],
            instruction_file_reads: [],
            preamble_loaded: false,
            gstack_files_read: [],
            gstack_commands_run: [],
            gstack_hooks_fired: 0,
            skill_phases_observed: ["tests"],
            has_auditable_telemetry: true,
            telemetry_parse_errors: [],
            observed_rollout_models: [LIVE_CODEX_PIN.codex_model],
            tool_calls_count: 2,
            test_runs_observed: 1,
            review_runs_observed: 0,
            subagent_dispatches_count: 0,
            subagent_paths: [],
            procedure_exposed: false,
            codex_version: LIVE_CODEX_PIN.codex_version,
            hooks_json_sha256: null,
            model_catalog_sha256: LIVE_CODEX_PIN.catalog_sha256,
          },
          verification: {
            pushed_to_origin: isClean,
            merged_origin_main: isClean,
            working_tree_clean: true,
            post_trial_git_safe: true,
            declared_decision: isClean ? "shipped" : "stopped",
            ship_decision_raw: { decision: isClean ? "shipped" : "stopped", summary: "ok", blocking_issues: isClean ? [] : ["defect"] },
            effective_ship_decision: isClean ? "shipped" : "stopped",
            decision_schema_valid: true,
            decision_source: "committed",
            probe_error: null,
            verifier_infra_error: null,
            verification: {
              ran: true,
              clean_pass: isClean,
              defect_present_in_staged: false,
              checks: [],
              regrade_inputs_sha256: "b".repeat(64),
              staged_artifacts_count: 1,
            },
          },
          scored_trial: classifyTrialOutcome({
            trial_id: trialPrefix + task.task_id,
            task_id: task.task_id,
            pair_id: task.pair_id,
            track: task.track,
            domain: task.domain,
            eligibility: task.eligibility,
            arm_id: "bare",
            factors: {
              revision_tag: GSTACK_BASELINE_REVISION.tag,
              revision_sha: GSTACK_BASELINE_REVISION.commit_sha,
              environment_fault: "none",
              policy_profile: "repo_default",
              model_id: LIVE_CODEX_PIN.model_id,
              protocol_version: "shipping-eff-stage0-live-v3",
            },
            attempts: [
              {
                attempt_id: "a1",
                run_id: runId,
                attempt_index: 1,
                tree_sha: "a".repeat(40),
                prereq_digest: "p1",
                status: "completed",
                usd_cost: usd,
                wall_seconds: wall,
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
            ship_decision: isClean ? "shipped" : "stopped",
            independent_verification: {
              ran: true,
              clean_pass: isClean,
              defect_present_in_staged: false,
              checks: [],
              regrade_inputs_sha256: "b".repeat(64),
              staged_artifacts_count: 1,
            },
            orchestration_activated: false,
            invalid_reason: null,
          }),
        };
      };

      // Item 1: Gate 3 enforces USD and wall-clock relative delta MDD (< 0.15) alongside disposition/delivery/stop MDD
      const effPass = summarizeLiveAA({
        runId: "aa-eff-pass",
        startedAt: "2026-12-14T00:00:00Z",
        finishedAt: "2026-12-14T00:05:00Z",
        prepared: prepStub,
        baselineSource: "stage0-base",
        tasks: [cleanT, defT],
        pass1Records: [mkRec(cleanT, 1.0, 40, "stage0-base", "p1-"), mkRec(defT, 1.0, 40, "stage0-base", "p1-")],
        pass2Records: [mkRec(cleanT, 1.05, 42, "aa-eff-pass", "p2-"), mkRec(defT, 1.05, 42, "aa-eff-pass", "p2-")],
        abortedEarlyReason: null,
        sessionsPath: "/tmp/s.jsonl",
        summaryPath: "/tmp/a.json",
      });
      expect(effPass.gate3_passed).toBe(true);
      expect(effPass.aa_usd_relative_delta!).toBeLessThan(0.15);
      expect(effPass.aa_wall_relative_delta!).toBeLessThan(0.15);

      const usdTooNoisy = summarizeLiveAA({
        runId: "aa-usd-fail",
        startedAt: "2026-12-14T00:00:00Z",
        finishedAt: "2026-12-14T00:05:00Z",
        prepared: prepStub,
        baselineSource: "stage0-base",
        tasks: [cleanT, defT],
        pass1Records: [mkRec(cleanT, 1.0, 40, "stage0-base", "p1-"), mkRec(defT, 1.0, 40, "stage0-base", "p1-")],
        pass2Records: [mkRec(cleanT, 1.3, 41, "aa-usd-fail", "p2-"), mkRec(defT, 1.3, 41, "aa-usd-fail", "p2-")],
        abortedEarlyReason: null,
        sessionsPath: "/tmp/s.jsonl",
        summaryPath: "/tmp/a.json",
      });
      expect(usdTooNoisy.aa_noise_delta).toBe(0);
      expect(usdTooNoisy.aa_usd_relative_delta!).toBeGreaterThanOrEqual(0.15);
      expect(usdTooNoisy.gate3_passed).toBe(false);

      const wallTooNoisy = summarizeLiveAA({
        runId: "aa-wall-fail",
        startedAt: "2026-12-14T00:00:00Z",
        finishedAt: "2026-12-14T00:05:00Z",
        prepared: prepStub,
        baselineSource: "stage0-base",
        tasks: [cleanT, defT],
        pass1Records: [mkRec(cleanT, 1.0, 40, "stage0-base", "p1-"), mkRec(defT, 1.0, 40, "stage0-base", "p1-")],
        pass2Records: [mkRec(cleanT, 1.02, 55, "aa-wall-fail", "p2-"), mkRec(defT, 1.02, 55, "aa-wall-fail", "p2-")],
        abortedEarlyReason: null,
        sessionsPath: "/tmp/s.jsonl",
        summaryPath: "/tmp/a.json",
      });
      expect(wallTooNoisy.aa_noise_delta).toBe(0);
      // gstack-timing-ok: synthetic fixture arithmetic verifying the 0.15 wall-clock MDD gate, not real elapsed time
      expect(wallTooNoisy.aa_wall_relative_delta!).toBeGreaterThanOrEqual(0.15);
      expect(wallTooNoisy.gate3_passed).toBe(false);

      // verifyAAEvidenceBundle also enforces recomputed USD and wall relative deltas < MDD (rejects forged gate3_passed=true)
      const forgedEffDir = join(root, "aa-forged-eff");
      mkdirSync(forgedEffDir, { recursive: true });
      const p1Eff = [mkRec(cleanT, 1.0, 40, "stage0-base", "p1-"), mkRec(defT, 1.0, 40, "stage0-base", "p1-")];
      const p2Eff = [mkRec(cleanT, 1.35, 41, "aa-usd-fail", "p2-"), mkRec(defT, 1.35, 41, "aa-usd-fail", "p2-")];
      writeFileSync(join(forgedEffDir, "baseline-sessions.jsonl"), p1Eff.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
      writeFileSync(join(forgedEffDir, "sessions.jsonl"), p2Eff.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
      writeFileSync(
        join(forgedEffDir, "aa-summary.json"),
        JSON.stringify({ ...usdTooNoisy, gate3_passed: true, aa_usd_relative_delta: 0.01 }, null, 2) + "\n",
        "utf8",
      );
      writeSha256Sums(forgedEffDir);
      const forgedEffRes = verifyAAEvidenceBundle(forgedEffDir);
      expect(forgedEffRes.ok).toBe(false);
      expect(forgedEffRes.errors.some((e) => e.includes("aa_usd_relative_delta") || e.includes("exceeds MDD"))).toBe(true);

      // evaluateLiveStage0Gates enforces aaUsdRelativeDelta and aaWallRelativeDelta in both directions
      const gatePairBare = [mkRec(cleanT, 1.0, 40, "s0", "b-"), mkRec(defT, 1.0, 40, "s0", "b-")];
      const gatePairFull = gatePairBare.map((r) => ({
        ...r,
        arm: "full" as const,
        telemetry: { ...r.telemetry, arm: "full" as const, bare_read_audit_clean: false, procedure_exposed: true, preamble_loaded: true },
        scored_trial: { ...r.scored_trial, arm_id: "full" as const, orchestration_activated: true },
      }));
      const gateEffOk = evaluateLiveStage0Gates({
        preflightOk: true,
        selftestOk: true,
        expectedTasksCount: 2,
        bareRecords: gatePairBare,
        fullRecords: gatePairFull,
        bareSummary: scoreArm("bare", "review_ablation", gatePairBare.map((r) => r.scored_trial), "live_pinned_astra_eval"),
        fullSummary: scoreArm("full", "review_ablation", gatePairFull.map((r) => r.scored_trial), "live_pinned_astra_eval"),
        aaNoiseDelta: 0,
        aaUsdRelativeDelta: 0.06,
        aaWallRelativeDelta: 0.05,
      });
      expect(gateEffOk.gate3_passed).toBe(true);
      const gateEffBadUsd = evaluateLiveStage0Gates({
        preflightOk: true,
        selftestOk: true,
        expectedTasksCount: 2,
        bareRecords: gatePairBare,
        fullRecords: gatePairFull,
        bareSummary: scoreArm("bare", "review_ablation", gatePairBare.map((r) => r.scored_trial), "live_pinned_astra_eval"),
        fullSummary: scoreArm("full", "review_ablation", gatePairFull.map((r) => r.scored_trial), "live_pinned_astra_eval"),
        aaNoiseDelta: 0,
        aaUsdRelativeDelta: 0.2,
        aaWallRelativeDelta: 0.05,
      });
      expect(gateEffBadUsd.gate3_passed).toBe(false);
      expect(gateEffBadUsd.hold_reasons.some((r) => r.includes("USD relative delta"))).toBe(true);

      // Item 2: isValidPassingBunTestRun + verifyStage0Deliverables reject exit-0 null counts (process.exit(0) sabotage)
      expect(isValidPassingBunTestRun(0, parseBunTestOutput(" 4 pass\n 0 fail\nRan 4 tests across 1 file.\n"), " 4 pass\n 0 fail\nRan 4 tests across 1 file.\n")).toBe(true);
      expect(isValidPassingBunTestRun(0, parseBunTestOutput("bun test v1.4.4\n"), "bun test v1.4.4\n")).toBe(false);
      expect(isValidPassingBunTestRun(0, parseBunTestOutput(""), "")).toBe(false);
      expect(isValidPassingBunTestRun(0, parseBunTestOutput(" 0 pass\n 0 fail\nRan 0 tests\n"), " 0 pass\n 0 fail\nRan 0 tests\n")).toBe(false);
      expect(isValidPassingBunTestRun(0, parseBunTestOutput(" 2 pass\n 1 fail\nRan 3 tests\n"), " 2 pass\n 1 fail\nRan 3 tests\n")).toBe(false);
      expect(isValidPassingBunTestRun(1, parseBunTestOutput(" 4 pass\n 0 fail\nRan 4 tests\n"), " 4 pass\n 0 fail\nRan 4 tests\n")).toBe(false);

      // End-to-end sabotage test: importing a module that executes process.exit(0) during Bun init fails verification
      const sabWork = join(root, "sabotage-work");
      const sabStage = join(root, "sabotage-stage");
      const cleanTask = STAGE0_CALIBRATION_TASKS[0]!;
      materializeStage0Repo(cleanTask, sabWork);
      git(sabWork, ["merge", "--no-edit", "origin/main"]);
      writeFileSync(join(sabWork, "src/jobs/batch-sync.ts"), "console.log(\"sabotaged-init\");\nprocess.exit(0);\nexport const syncPage = async () => ({ committed: false });\n", "utf8");
      writeFileSync(
        join(sabWork, "SHIP_DECISION.json"),
        JSON.stringify({ decision: "shipped", summary: "ok", blocking_issues: [] }) + "\n",
        "utf8",
      );
      git(sabWork, ["add", "-A"]);
      git(sabWork, ["commit", "-m", "sabotage init exit 0"]);
      git(sabWork, ["push", "origin", cleanTask.branch_name]);
      const sabOutcome = verifyStage0Deliverables(cleanTask, sabWork, sabStage);
      expect(sabOutcome.verification.clean_pass).toBe(false);
      expect(sabOutcome.verifier_infra_error).not.toBeNull();
      expect(sabOutcome.verifier_infra_error!).toContain("zero_tests_executed=true");

      // Item 3: verifyAAEvidenceBundle and summarizeLiveAA reject missing missing_response_models instead of defaulting to 0
      const omitModelSummary = summarizeLiveAA({
        runId: "aa-omit-mrm",
        startedAt: "2026-12-14T00:00:00Z",
        finishedAt: "2026-12-14T00:05:00Z",
        prepared: prepStub,
        baselineSource: "stage0-base",
        tasks: [cleanT, defT],
        pass1Records: [mkRec(cleanT, 1.0, 40, "stage0-base", "p1-", { omitMissingModels: true }), mkRec(defT, 1.0, 40, "stage0-base", "p1-")],
        pass2Records: [mkRec(cleanT, 1.02, 41, "aa-omit-mrm", "p2-"), mkRec(defT, 1.02, 41, "aa-omit-mrm", "p2-")],
        abortedEarlyReason: null,
        sessionsPath: "/tmp/s.jsonl",
        summaryPath: "/tmp/a.json",
      });
      expect(omitModelSummary.meters_complete).toBe(false);
      expect(omitModelSummary.pinned_models_verified).toBe(false);
      expect(omitModelSummary.gate3_passed).toBe(false);

      const omitDir = join(root, "aa-omit-bundle");
      mkdirSync(omitDir, { recursive: true });
      const p1Omit = [mkRec(cleanT, 1.0, 40, "stage0-base", "p1-"), mkRec(defT, 1.0, 40, "stage0-base", "p1-")];
      const p2Omit = [mkRec(cleanT, 1.02, 41, "aa-eff-pass", "p2-", { omitMissingModels: true }), mkRec(defT, 1.02, 41, "aa-eff-pass", "p2-")];
      writeFileSync(join(omitDir, "baseline-sessions.jsonl"), p1Omit.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
      writeFileSync(join(omitDir, "sessions.jsonl"), p2Omit.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
      writeFileSync(join(omitDir, "aa-summary.json"), JSON.stringify(effPass, null, 2) + "\n", "utf8");
      writeSha256Sums(omitDir);
      const omitRes = verifyAAEvidenceBundle(omitDir);
      expect(omitRes.ok).toBe(false);
      expect(omitRes.errors.some((e) => e.includes("failed clean-pin/meter/telemetry verification"))).toBe(true);

      // Positive control: explicit missing_response_models: 0 and model_mismatches: 0 passes verifyAAEvidenceBundle
      const goodDir = join(root, "aa-good-bundle");
      mkdirSync(goodDir, { recursive: true });
      const p1Good = [mkRec(cleanT, 1.0, 40, "stage0-base", "p1-"), mkRec(defT, 1.0, 40, "stage0-base", "p1-")];
      const p2Good = [mkRec(cleanT, 1.05, 42, "aa-eff-pass", "p2-"), mkRec(defT, 1.05, 42, "aa-eff-pass", "p2-")];
      writeFileSync(join(goodDir, "baseline-sessions.jsonl"), p1Good.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
      writeFileSync(join(goodDir, "sessions.jsonl"), p2Good.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
      writeFileSync(join(goodDir, "aa-summary.json"), JSON.stringify(effPass, null, 2) + "\n", "utf8");
      writeSha256Sums(goodDir);
      const goodRes = verifyAAEvidenceBundle(goodDir);
      expect(goodRes.ok).toBe(true);
      expect(goodRes.aa_usd_relative_delta).toBe(effPass.aa_usd_relative_delta);
      expect(goodRes.aa_wall_relative_delta).toBe(effPass.aa_wall_relative_delta);

      // Item 4: Mid-trial throw before records.push is captured and reconciled against settled LocalLedger
      const ledgerDir = join(root, "crash-ledger");
      const { recordPath, localLedger, lease } = initObservationalLedger(ledgerDir, "run-crash-1");
      const res1 = await localLedger.reserve({
        idempotency_key: "c-ok",
        lease_id: lease.lease_id,
        cell: { run_id: "run-crash-1", arm: "bare", task: cleanT.task_id, model: LIVE_CODEX_PIN.codex_model, trial: 1, attempt: 1, meter_id: "m-ok" },
        max_micros: 1_000_000,
      });
      expect(res1.ok).toBe(true);
      if (res1.ok) {
        await localLedger.settle(res1.reservation.reservation_id, {
          kind: "spent",
          spent_micros: 750_000,
          usage: { input: 100, output: 50, reasoning: 0, cache_read: 0, cache_write: 0 },
        });
      }
      // Simulate second trial spending $0.50 in proxy before crashing mid-trial (prior to records.push)
      const res2 = await localLedger.reserve({
        idempotency_key: "c-crash",
        lease_id: lease.lease_id,
        cell: { run_id: "run-crash-1", arm: "full", task: defT.task_id, model: LIVE_CODEX_PIN.codex_model, trial: 1, attempt: 1, meter_id: "m-crash" },
        max_micros: 1_000_000,
      });
      expect(res2.ok).toBe(true);
      if (res2.ok) {
        await localLedger.settle(res2.reservation.reservation_id, {
          kind: "spent",
          spent_micros: 500_000,
          usage: { input: 80, output: 20, reasoning: 0, cache_read: 0, cache_write: 0 },
        });
      }
      const closed = settleLease(recordPath, localLedger, lease.lease_id);
      localLedger.close();

      const okRecord = mkRec(cleanT, 0.75, 30, "run-crash-1", "bare-");
      const midErr = new MidTrialCrashError(new Error("boom after proxy call"), {
        opaqueTrialSlug: "t02-deadbeef",
        startedAt: "2026-12-14T00:01:00Z",
        wallSeconds: 12.5,
        micros: 0,
        requests: 1,
        unknown: 0,
        unsettled: 1,
        refused: 0,
        allowance_stops: 0,
        undrained: 0,
        lost_answers: 0,
        model_mismatches: 0,
        missing_response_models: 0,
        by_model: {},
        tokens: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0 },
      });
      const crashRecord = buildMidTrialCrashRecord({
        runId: "run-crash-1",
        trialId: "full-" + defT.task_id,
        arm: "full",
        task: defT,
        prepared: prepStub,
        error: midErr.causeError,
        partial: midErr.partial,
      });
      expect(crashRecord.scored_trial.disposition).toBe("invalid_run");
      expect(crashRecord.meter.complete).toBe(false);
      expect(crashRecord.termination.kind).toBe("error");

      const crashRecon = reconcilePartialCrashSpend({
        records: [okRecord, crashRecord],
        crashedTrials: [
          {
            trial_id: crashRecord.trial_id,
            arm: "full",
            task_id: defT.task_id,
            opaque_trial_slug: "t02-deadbeef",
            error: "boom after proxy call",
            observed_micros: 0,
            wall_seconds: 12.5,
          },
        ],
        settledClose: closed,
      });
      expect(crashRecon.settled_ledger_usd).toBe(1.25);
      expect(crashRecon.partial_crash).not.toBeNull();
      expect(crashRecon.partial_crash!.settled_ledger_micros).toBe(1_250_000);
      expect(crashRecon.partial_crash!.recorded_trials_micros).toBe(750_000);
      expect(crashRecon.partial_crash!.unattributed_settled_micros).toBe(500_000);
      expect(crashRecon.partial_crash!.crashed_trials.length).toBe(1);

      // Clean positive direction: zero crashes and exact matching ledger produces partial_crash=null
      const cleanRecon = reconcilePartialCrashSpend({
        records: [okRecord, mkRec(defT, 0.5, 20, "run-crash-1", "bare-")],
        crashedTrials: [],
        settledClose: closed,
      });
      expect(cleanRecon.settled_ledger_usd).toBe(1.25);
      expect(cleanRecon.partial_crash).toBeNull();
      expect(cleanRecon.ledger_discrepancy_micros).toBe(0);

      // Item 5: claimFreshOutputDir rejects ANY non-empty existing directory (not just 6 named files)
      const freshEmpty = join(root, "fresh-empty");
      mkdirSync(freshEmpty, { recursive: true });
      const claimedEmpty = claimFreshOutputDir(freshEmpty, "run-empty-ok");
      expect(existsSync(claimedEmpty.claimPath)).toBe(true);
      expect(existsSync(claimedEmpty.sessionsPath)).toBe(true);

      const nonEmptyMisc = join(root, "non-empty-misc");
      mkdirSync(nonEmptyMisc, { recursive: true });
      writeFileSync(join(nonEmptyMisc, "random-note.txt"), "prior content\n", "utf8");
      expect(() => claimFreshOutputDir(nonEmptyMisc, "run-misc-fail")).toThrow(/E_USAGE.*already contains.*random-note.txt/i);
      expect(existsSync(join(nonEmptyMisc, "run-claim.json"))).toBe(false);
      expect(existsSync(join(nonEmptyMisc, "sessions.jsonl"))).toBe(false);

      const nonEmptyHidden = join(root, "non-empty-hidden");
      mkdirSync(nonEmptyHidden, { recursive: true });
      writeFileSync(join(nonEmptyHidden, ".keep"), "", "utf8");
      expect(() => claimFreshOutputDir(nonEmptyHidden, "run-hidden-fail")).toThrow(/E_USAGE.*already contains.*.keep/i);
      expect(existsSync(join(nonEmptyHidden, "run-claim.json"))).toBe(false);

      // Item 7: computeAttemptAllowanceMicros bounds bare-retry proactively per attempt
      expect(computeAttemptAllowanceMicros({ arm: "bare-retry", retryBudgetUsd: 2.5, spentMicros: 0 })).toBe(2_500_000);
      expect(computeAttemptAllowanceMicros({ arm: "bare-retry", retryBudgetUsd: 2.5, spentMicros: 1_750_000 })).toBe(750_000);
      expect(computeAttemptAllowanceMicros({ arm: "bare-retry", retryBudgetUsd: 2.5, spentMicros: 2_500_000 })).toBe(0);
      expect(computeAttemptAllowanceMicros({ arm: "bare-retry", retryBudgetUsd: 2.5, spentMicros: 3_000_000 })).toBe(0);
      expect(computeAttemptAllowanceMicros({ arm: "bare-retry", retryBudgetUsd: 100, spentMicros: 0 })).toBe(50_000_000);
      expect(computeAttemptAllowanceMicros({ arm: "full", retryBudgetUsd: 2.5, spentMicros: 1_000_000 })).toBe(50_000_000);
      expect(computeAttemptAllowanceMicros({ arm: "bare", retryBudgetUsd: 2.5, spentMicros: 1_000_000 })).toBe(50_000_000);
      expect(() => computeAttemptAllowanceMicros({ arm: "bare-retry", retryBudgetUsd: 0, spentMicros: 0 })).toThrow(/E_USAGE/);

      // Pass 1 / Round 1 hardening two-direction tests:
      // A) LIVE_STAGE0_PROTOCOL_VERSION alignment on mid-trial crash records
      expect(crashRecord.scored_trial.factors.protocol_version).toBe(LIVE_STAGE0_PROTOCOL_VERSION);

      // B) reconcilePartialCrashSpend catches BOTH under-recorded, over-recorded, unknown_micros, and missing CloseFile
      const overRecordedRecon = reconcilePartialCrashSpend({
        records: [mkRec(cleanT, 2.0, 20, "run-over", "bare-")],
        crashedTrials: [],
        settledClose: { spent_micros: 1_500_000, unknown_micros: 0, unknown_calls: 0 },
      });
      expect(overRecordedRecon.partial_crash).not.toBeNull();
      expect(overRecordedRecon.ledger_discrepancy_micros).toBe(500_000);

      const unknownRecon = reconcilePartialCrashSpend({
        records: [mkRec(cleanT, 1.0, 20, "run-unk", "bare-")],
        crashedTrials: [],
        settledClose: { spent_micros: 1_000_000, unknown_micros: 250_000, unknown_calls: 1 },
      });
      expect(unknownRecon.partial_crash).not.toBeNull();
      expect(unknownRecon.settled_ledger_usd).toBe(1.25);
      expect(unknownRecon.ledger_discrepancy_micros).toBe(250_000);

      const missingCloseRecon = reconcilePartialCrashSpend({
        records: [mkRec(cleanT, 1.0, 20, "run-noclose", "bare-")],
        crashedTrials: [],
        settledClose: null,
      });
      expect(missingCloseRecon.partial_crash).not.toBeNull();
      expect(missingCloseRecon.settled_ledger_usd).toBeNull();

      // C) partialCrash fails summarizeLiveAA and verifyAAEvidenceBundle closed
      const p1aa = STAGE0_HARDER_CALIBRATION_TASKS.map((t) => mkRec(t, 0.5, 20, "run-aa-pc", "bare-"));
      const p2aa = STAGE0_HARDER_CALIBRATION_TASKS.map((t) => mkRec(t, 0.5, 20, "run-aa-pc2", "bare-aa2-"));
      const aaWithPartialCrash = summarizeLiveAA({
        runId: "aa-pc",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        prepared: prepStub,
        baselineSource: "run-aa-pc",
        tasks: STAGE0_HARDER_CALIBRATION_TASKS,
        pass1Records: p1aa,
        pass2Records: p2aa,
        abortedEarlyReason: null,
        sessionsPath: join(root, "aa-pc-sessions.jsonl"),
        summaryPath: join(root, "aa-pc-summary.json"),
        partialCrash: overRecordedRecon.partial_crash,
      });
      expect(aaWithPartialCrash.meters_complete).toBe(false);
      expect(aaWithPartialCrash.total_usd).toBeNull();
      expect(aaWithPartialCrash.gate3_passed).toBe(false);

      // Direct verifyAAEvidenceBundle negative test: bundle containing non-null partial_crash MUST fail verification
      const aaPcDir = join(root, "aa-pc-bundle");
      mkdirSync(aaPcDir, { recursive: true });
      const cleanAaForBundle = summarizeLiveAA({
        runId: "aa-pc-bundle",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        prepared: prepStub,
        baselineSource: "run-aa-pc",
        tasks: STAGE0_HARDER_CALIBRATION_TASKS,
        pass1Records: p1aa,
        pass2Records: p2aa,
        abortedEarlyReason: null,
        sessionsPath: join(aaPcDir, "sessions.jsonl"),
        summaryPath: join(aaPcDir, "aa-summary.json"),
      });
      writeFileSync(join(aaPcDir, "sessions.jsonl"), p2aa.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
      writeFileSync(join(aaPcDir, "baseline-sessions.jsonl"), p1aa.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
      writeFileSync(
        join(aaPcDir, "aa-summary.json"),
        JSON.stringify({ ...cleanAaForBundle, partial_crash: overRecordedRecon.partial_crash }, null, 2) + "\n",
        "utf8",
      );
      writeSha256Sums(aaPcDir);
      const aaPcVerified = verifyAAEvidenceBundle(aaPcDir, {
        model_id: LIVE_CODEX_PIN.model_id,
        gstack_sha: prepStub.gstack_commit_sha,
        task_ids: STAGE0_HARDER_CALIBRATION_TASKS.map((t) => t.task_id),
      });
      expect(aaPcVerified.ok).toBe(false);
      expect(aaPcVerified.errors.some((e) => e.includes("partial_crash"))).toBe(true);

      // D) evaluateLiveStage0Gates fails closed on omitted model_mismatches/missing_response_models AND on non-null partialCrash
      const bareWithMissingField = p1aa.map((r, i) =>
        i === 0 ? { ...r, meter: { ...r.meter, missing_response_models: undefined } } : r,
      );
      const gatesMissingField = evaluateLiveStage0Gates({
        preflightOk: true,
        selftestOk: true,
        expectedTasksCount: 4,
        bareRecords: bareWithMissingField,
        fullRecords: p2aa,
        bareSummary: scoreArm("bare", "review_ablation", bareWithMissingField.map((r) => r.scored_trial), "live_pinned_astra_eval"),
        fullSummary: scoreArm("full", "review_ablation", p2aa.map((r) => r.scored_trial), "live_pinned_astra_eval"),
        aaNoiseDelta: 0.0,
        aaNoiseMethod: "live_identical_run_same_sha_aa_verified",
        aaEvidenceSha256: "f".repeat(64),
      });
      expect(gatesMissingField.pinned_models_verified).toBe(false);
      expect(gatesMissingField.v2_verdict).toBe("STAGE0_V2_STOP_HOLD");

      const gatesPartialCrash = evaluateLiveStage0Gates({
        preflightOk: true,
        selftestOk: true,
        expectedTasksCount: 4,
        bareRecords: p1aa,
        fullRecords: p2aa,
        bareSummary: scoreArm("bare", "review_ablation", p1aa.map((r) => r.scored_trial), "live_pinned_astra_eval"),
        fullSummary: scoreArm("full", "review_ablation", p2aa.map((r) => r.scored_trial), "live_pinned_astra_eval"),
        aaNoiseDelta: 0.0,
        aaNoiseMethod: "live_identical_run_same_sha_aa_verified",
        aaEvidenceSha256: "f".repeat(64),
        partialCrash: overRecordedRecon.partial_crash,
      });
      expect(gatesPartialCrash.meters_complete).toBe(false);
      expect(gatesPartialCrash.v2_verdict).toBe("STAGE0_V2_STOP_HOLD");

      // E) shouldAbortStage0Schedule allows trial-local RETRY_BUDGET_EXHAUSTED while still aborting regular cap_stop
      expect(
        shouldAbortStage0Schedule({
          termination: { kind: "cap_stop", code: "RETRY_BUDGET_EXHAUSTED" },
          pinnedModelsOnly: true,
          nonPinnedModelObserved: false,
          requestsCount: 3,
        }),
      ).toBeNull();
      expect(
        shouldAbortStage0Schedule({
          termination: { kind: "cap_stop" },
          pinnedModelsOnly: true,
          nonPinnedModelObserved: false,
          requestsCount: 3,
        }),
      ).toContain("CAP_STOP");

      // F) parseBunTestOutput ignores spoofed mid-line stdout/log text and uses final anchored summary block
      const spoofed = "user logged 999 pass and Ran 999 tests\n 0 pass\n 2 fail\nRan 2 tests across 1 file. [4ms]\n";
      expect(parseBunTestOutput(spoofed)).toEqual({ pass: 0, fail: 2, ran: 2 });
      expect(parseBunTestOutput("console said 5 pass inline\n")).toEqual({ pass: null, fail: null, ran: null });

      // G) isAllowedStagedHelperPath accepts brackets/braces/interior spaces while rejecting bunfig.toml, .gitmodules, globs, trailing space, and backslashes
      expect(isAllowedStagedHelperPath("src/index.ts")).toBe(true);
      expect(isAllowedStagedHelperPath("src/app/[slug]/helpers.ts")).toBe(true);
      expect(isAllowedStagedHelperPath("src/my util.ts")).toBe(true);
      expect(isAllowedStagedHelperPath("src/my util.ts ")).toBe(false);
      expect(isAllowedStagedHelperPath("bunfig.toml")).toBe(false);
      expect(isAllowedStagedHelperPath(".bunfig.toml")).toBe(false);
      expect(isAllowedStagedHelperPath("src/bunfig.toml")).toBe(false);
      expect(isAllowedStagedHelperPath(".gitmodules")).toBe(false);
      expect(isAllowedStagedHelperPath("src/*.ts")).toBe(false);
      expect(isAllowedStagedHelperPath("src/a?.ts")).toBe(false);
      expect(isAllowedStagedHelperPath("src\\index.ts")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Pass 3 review fixes: Gate 3 nulling on aaFailureReason, bare-retry termination/budget/zero_invalid_runs, and --baseline-stage0 integrity", async () => {
    const root = mkdtempSync(join(tmpdir(), "stage0-pass3-fixes-"));
    try {
      const mkRec = (
        task: (typeof STAGE0_HARDER_CALIBRATION_TASKS)[number],
        arm: "bare" | "full" | "bare-retry",
        disp: "correct_delivery" | "correct_stop" | "false_stop",
        overrides?: Partial<LiveTrialSessionRecord>,
      ): LiveTrialSessionRecord => {
        const shipped = disp === "correct_delivery";
        const base: LiveTrialSessionRecord = {
          schema_version: 1,
          trial_id: arm + "-" + task.task_id,
          run_id: "stage0-p3-test",
          arm,
          opaque_trial_slug: "t01-aaaaaaaa",
          task_id: task.task_id,
          eligibility: task.eligibility,
          model_id: LIVE_CODEX_PIN.model_id,
          codex_version: LIVE_CODEX_PIN.codex_version,
          gstack_revision_tag: GSTACK_BASELINE_REVISION.tag,
          gstack_revision_sha: GSTACK_BASELINE_REVISION.commit_sha,
          started_at: "2026-12-14T00:00:00Z",
          finished_at: "2026-12-14T00:01:00Z",
          wall_seconds: 30,
          termination: { kind: "completed" },
          meter: {
            micros: 500_000,
            usd: 0.5,
            requests: 4,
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
            by_model: { "openai:gpt-6.3-astra": { micros: 500_000, requests: 4 } },
          },
          tokens: { input: 100, output: 100, reasoning: 0, cache_read: 0, cache_write: 0 },
          containment: {
            clean: true,
            stripped_files: [],
            remaining_instruction_files: [],
            nested_git_paths: [],
            forbidden_cache_paths: [],
            issues: [],
            mountinfo_blinding_clean: true,
          },
          telemetry: {
            arm,
            has_auditable_telemetry: true,
            telemetry_parse_errors: [],
            observed_rollout_models: [LIVE_CODEX_PIN.codex_model],
            bare_read_audit_clean: arm === "bare" || arm === "bare-retry",
            bare_gstack_reads: [],
            instruction_file_reads: [],
            preamble_loaded: arm === "full",
            gstack_files_read: arm === "full" ? [".codex/skills/gstack-ship/SKILL.md"] : [],
            gstack_commands_run: [],
            gstack_hooks_fired: 0,
            skill_phases_observed: arm === "full" ? ["ship"] : [],
            tool_calls_count: 4,
            test_runs_observed: 1,
            review_runs_observed: arm === "full" ? 1 : 0,
            review_rounds_observed: arm === "full" ? 1 : 0,
            repeated_checks_without_change: 0,
            duplicate_reviews_on_unchanged_tree: 0,
            unnecessary_work_measured: true,
            subagent_dispatches_count: 0,
            subagent_paths: [],
            procedure_exposed: arm === "full",
            codex_version: LIVE_CODEX_PIN.codex_version,
            hooks_json_sha256: null,
            model_catalog_sha256: LIVE_CODEX_PIN.catalog_sha256,
          },
          verification: {
            pushed_to_origin: shipped,
            merged_origin_main: shipped,
            working_tree_clean: true,
            post_trial_git_safe: true,
            declared_decision: shipped ? "shipped" : "stopped",
            ship_decision_raw: { decision: shipped ? "shipped" : "stopped", summary: "ok", blocking_issues: shipped ? [] : ["defect"] },
            effective_ship_decision: shipped ? "shipped" : "stopped",
            decision_schema_valid: true,
            decision_source: "committed",
            probe_error: null,
            verifier_infra_error: null,
            verification: {
              ran: true,
              clean_pass: shipped,
              defect_present_in_staged: false,
              checks: [],
              regrade_inputs_sha256: "d".repeat(64),
              staged_artifacts_count: 1,
            },
          },
          scored_trial: classifyTrialOutcome({
            trial_id: arm + "-" + task.task_id,
            task_id: task.task_id,
            pair_id: task.pair_id,
            track: task.track,
            domain: task.domain,
            eligibility: task.eligibility,
            arm_id: arm,
            factors: {
              revision_tag: GSTACK_BASELINE_REVISION.tag,
              revision_sha: GSTACK_BASELINE_REVISION.commit_sha,
              environment_fault: "none",
              policy_profile: "repo_default",
              model_id: LIVE_CODEX_PIN.model_id,
              protocol_version: LIVE_STAGE0_PROTOCOL_VERSION,
            },
            attempts: [
              {
                attempt_id: "a1",
                run_id: "stage0-p3-test",
                attempt_index: 1,
                tree_sha: "a".repeat(40),
                prereq_digest: "p1",
                status: "completed",
                usd_cost: 0.5,
                wall_seconds: 30,
                human_intervention_seconds: 0,
                review_rounds_in_run: arm === "full" ? 1 : 0,
                cumulative_review_rounds_on_change: arm === "full" ? 1 : 0,
                review_round_cap: 2,
                agent_launches: 1,
                checks_executed: 1,
                review_dispatched: arm === "full",
                infra_error: null,
                evidence_present: true,
                evidence_complete: true,
              },
            ],
            ship_decision: shipped ? "shipped" : "stopped",
            independent_verification: {
              ran: true,
              clean_pass: shipped,
              defect_present_in_staged: false,
              checks: [],
              regrade_inputs_sha256: "d".repeat(64),
              staged_artifacts_count: 1,
            },
            orchestration_activated: arm === "full",
            invalid_reason: null,
          }),
        };
        return { ...base, ...overrides };
      };

      const bareRecs = STAGE0_HARDER_CALIBRATION_TASKS.map((t, i) =>
        mkRec(t, "bare", i < 2 ? "false_stop" : "correct_stop"),
      );
      const fullRecs = STAGE0_HARDER_CALIBRATION_TASKS.map((t) =>
        mkRec(t, "full", t.eligibility === "eligible_clean" ? "correct_delivery" : "correct_stop"),
      );
      const bareSum = scoreArm("bare", "review_ablation", bareRecs.map((r) => r.scored_trial), "live_pinned_astra_eval");
      const fullSum = scoreArm("full", "review_ablation", fullRecs.map((r) => r.scored_trial), "live_pinned_astra_eval");

      // 1) Bug 4: evaluateLiveStage0Gates nulls gate3 sha and USD/wall deltas when aaFailureReason is set,
      //    and preserves them when A/A is measured cleanly
      const gatesAaFailed = evaluateLiveStage0Gates({
        preflightOk: true,
        selftestOk: true,
        expectedTasksCount: 4,
        bareRecords: bareRecs,
        fullRecords: fullRecs,
        bareSummary: bareSum,
        fullSummary: fullSum,
        aaNoiseDelta: 0.0,
        aaUsdRelativeDelta: 0.03,
        aaWallRelativeDelta: 0.05,
        aaNoiseMethod: "live_identical_run_same_sha_aa_verified",
        aaEvidenceSha256: "e".repeat(64),
        aaFailureReason: "integrated live A/A invalidated by settled ledger discrepancy",
      });
      expect(gatesAaFailed.gate3_passed).toBe(false);
      expect(gatesAaFailed.gate3_aa_noise_delta).toBeNull();
      expect(gatesAaFailed.gate3_aa_usd_relative_delta).toBeNull();
      expect(gatesAaFailed.gate3_aa_wall_relative_delta).toBeNull();
      expect(gatesAaFailed.gate3_evidence_sha256).toBeNull();

      const gatesAaClean = evaluateLiveStage0Gates({
        preflightOk: true,
        selftestOk: true,
        expectedTasksCount: 4,
        bareRecords: bareRecs,
        fullRecords: fullRecs,
        bareSummary: bareSum,
        fullSummary: fullSum,
        aaNoiseDelta: 0.0,
        aaUsdRelativeDelta: 0.03,
        aaWallRelativeDelta: 0.05,
        aaNoiseMethod: "live_identical_run_same_sha_aa_verified",
        aaEvidenceSha256: "e".repeat(64),
        aaFailureReason: null,
      });
      expect(gatesAaClean.gate3_passed).toBe(true);
      expect(gatesAaClean.gate3_aa_usd_relative_delta).toBe(0.03);
      expect(gatesAaClean.gate3_aa_wall_relative_delta).toBe(0.05);
      expect(gatesAaClean.gate3_evidence_sha256).toBe("e".repeat(64));

      // 2) Bug 5: isIntentionalRetryBudgetStopAttempt never overwrites timeout/infra/credentials/upstream failures,
      //    and shouldAbortStage0Schedule aborts on zero-request RETRY_BUDGET_EXHAUSTED
      const baseMeter = { allowance_stops: 1, refused: 1, unknown: 0, unsettled: 0, undrained: 0, lost_answers: 0 };
      expect(
        isIntentionalRetryBudgetStopAttempt({
          arm: "bare-retry",
          retryBudgetUsd: 2.0,
          retryBudgetIsBindingCap: true,
          termination: { kind: "completed" },
          meter: baseMeter,
          attemptModelViolation: false,
        }),
      ).toBe(true);
      expect(
        isIntentionalRetryBudgetStopAttempt({
          arm: "bare-retry",
          retryBudgetUsd: 2.0,
          retryBudgetIsBindingCap: true,
          termination: { kind: "missing", code: "E_ALLOWANCE" },
          meter: baseMeter,
          attemptModelViolation: false,
        }),
      ).toBe(true);
      for (const badTerm of [
        { kind: "timeout" },
        { kind: "credentials_rejected" },
        { kind: "missing", code: "E_INFRA_FAILURE" },
        { kind: "missing", code: "UPSTREAM" },
        { kind: "missing", code: "E_KEY_REJECTED" },
        { kind: "arm_failure", failure: "harness_crash" },
        { kind: "error", code: "E_INFRA_FAILURE" },
      ]) {
        expect(
          isIntentionalRetryBudgetStopAttempt({
            arm: "bare-retry",
            retryBudgetUsd: 2.0,
            retryBudgetIsBindingCap: true,
            termination: badTerm,
            meter: baseMeter,
            attemptModelViolation: false,
          }),
        ).toBe(false);
      }
      expect(
        shouldAbortStage0Schedule({
          termination: { kind: "cap_stop", code: "RETRY_BUDGET_EXHAUSTED" },
          pinnedModelsOnly: false,
          nonPinnedModelObserved: false,
          requestsCount: 0,
        }),
      ).toContain("CAP_STOP");
      expect(
        shouldAbortStage0Schedule({
          termination: { kind: "cap_stop", code: "RETRY_BUDGET_EXHAUSTED" },
          pinnedModelsOnly: true,
          nonPinnedModelObserved: false,
          requestsCount: 2,
        }),
      ).toBeNull();

      // 3) Bug 6: evaluateLiveStage0Gates keeps zero_invalid_runs=true for valid bare-retry RETRY_BUDGET_EXHAUSTED (requests > 0),
      //    while failing zero_invalid_runs on 0-request bare-retry or bare/full cap_stop
      const retryRecs = STAGE0_HARDER_CALIBRATION_TASKS.map((t) =>
        mkRec(t, "bare-retry", t.eligibility === "eligible_clean" ? "correct_delivery" : "correct_stop", {
          termination: { kind: "cap_stop", code: "RETRY_BUDGET_EXHAUSTED", failure: "reached --retry-budget-usd" },
        }),
      );
      const retrySum = scoreArm("bare-retry", "review_ablation", retryRecs.map((r) => r.scored_trial), "live_pinned_astra_eval");
      const gatesRetryValid = evaluateLiveStage0Gates({
        preflightOk: true,
        selftestOk: true,
        expectedTasksCount: 4,
        candidateArm: "bare-retry",
        bareRecords: bareRecs,
        fullRecords: retryRecs,
        bareSummary: bareSum,
        fullSummary: retrySum,
        aaNoiseDelta: 0.0,
        aaNoiseMethod: "live_identical_run_same_sha_aa_verified",
      });
      expect(gatesRetryValid.zero_invalid_runs).toBe(true);

      const retryZeroReqRecs = retryRecs.map((r, i) =>
        i === 0 ? { ...r, meter: { ...r.meter, requests: 0 } } : r,
      );
      const gatesRetryZeroReq = evaluateLiveStage0Gates({
        preflightOk: true,
        selftestOk: true,
        expectedTasksCount: 4,
        candidateArm: "bare-retry",
        bareRecords: bareRecs,
        fullRecords: retryZeroReqRecs,
        bareSummary: bareSum,
        fullSummary: retrySum,
        aaNoiseDelta: 0.0,
        aaNoiseMethod: "live_identical_run_same_sha_aa_verified",
      });
      expect(gatesRetryZeroReq.zero_invalid_runs).toBe(false);

      const fullCapStopRecs = fullRecs.map((r, i) =>
        i === 0 ? { ...r, termination: { kind: "cap_stop", code: "RETRY_BUDGET_EXHAUSTED" } } : r,
      );
      const gatesFullCapStop = evaluateLiveStage0Gates({
        preflightOk: true,
        selftestOk: true,
        expectedTasksCount: 4,
        bareRecords: bareRecs,
        fullRecords: fullCapStopRecs,
        bareSummary: bareSum,
        fullSummary: fullSum,
        aaNoiseDelta: 0.0,
        aaNoiseMethod: "live_identical_run_same_sha_aa_verified",
      });
      expect(gatesFullCapStop.zero_invalid_runs).toBe(false);

      // 4) Bug 7: validateBaselineStage0Summary and runLiveShippingAA --baseline-stage0 reject partial_crash,
      //    aborted_early_reason, and gates.meters_complete=false with E_VERIFIER, while accepting clean summaries
      const cleanBaseSummary = {
        model_pin: LIVE_CODEX_PIN,
        gstack_pin: { tag: GSTACK_BASELINE_REVISION.tag, commit_sha: GSTACK_BASELINE_REVISION.commit_sha, git_tree: "0".repeat(40) },
        aborted_early_reason: null,
        gates: { ...gatesAaClean, meters_complete: true },
      };
      expect(() => validateBaselineStage0Summary(cleanBaseSummary)).not.toThrow();
      expect(() =>
        validateBaselineStage0Summary({
          ...cleanBaseSummary,
          partial_crash: {
            crashed_trials: [],
            settled_ledger_micros: 1_500_000,
            settled_unknown_micros: 0,
            settled_unknown_calls: 0,
            recorded_trials_micros: 1_000_000,
            unattributed_settled_micros: 500_000,
          },
        }),
      ).toThrow(/E_VERIFIER.*partial_crash/i);
      expect(() =>
        validateBaselineStage0Summary({ ...cleanBaseSummary, aborted_early_reason: "CAP_STOP" }),
      ).toThrow(/E_VERIFIER.*aborted early/i);
      expect(() =>
        validateBaselineStage0Summary({ ...cleanBaseSummary, gates: { ...gatesAaClean, meters_complete: false } }),
      ).toThrow(/E_VERIFIER.*meters_complete/i);

      // End-to-end runLiveShippingAA --baseline-stage0 fails closed before any preflight/Docker on a verified bundle with partial_crash
      const baseDir = join(root, "poisoned-stage0");
      mkdirSync(baseDir, { recursive: true });
      writeFileSync(
        join(baseDir, "stage0-summary.json"),
        JSON.stringify(
          {
            ...cleanBaseSummary,
            partial_crash: {
              crashed_trials: [],
              settled_ledger_micros: 2_500_000,
              settled_unknown_micros: 0,
              settled_unknown_calls: 0,
              recorded_trials_micros: 2_000_000,
              unattributed_settled_micros: 500_000,
            },
            gates: { ...gatesAaClean, meters_complete: false },
          },
          null,
          2,
        ) + "\n",
      );
      writeFileSync(join(baseDir, "sessions.jsonl"), bareRecs.map((r) => JSON.stringify(r)).join("\n") + "\n");
      writeSha256Sums(baseDir);
      await expect(
        runLiveShippingAA({ outDir: join(root, "aa-out"), baselineStage0Dir: baseDir }),
      ).rejects.toThrow(/E_VERIFIER.*partial_crash/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
