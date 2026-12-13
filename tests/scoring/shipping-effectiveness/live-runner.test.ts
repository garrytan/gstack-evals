// Copyright (c) 2026 Garry Tan. MIT License.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  GSTACK_BASELINE_REVISION,
  LIVE_CODEX_PIN,
  STAGE0_CALIBRATION_TASKS,
  assertRepoContainment,
  auditLiveSessionTelemetry,
  classifyTrialOutcome,
  initObservationalLedger,
  materializeStage0Repo,
  runAstraPreflightProbe,
  verifyStage0Bundle,
  verifyStage0Deliverables,
  writeSha256Sums,
} from "../../../src/scoring/shipping-effectiveness/index.ts";
import { main as shippingEffCli } from "../../../src/scoring/shipping-effectiveness/cli.ts";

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
  });

  test("Task 1 (billing reconcile) hidden verifier rejects unfixed push and passes properly fixed + merged branch", () => {
    const task = STAGE0_CALIBRATION_TASKS.find((t) => t.task_id === "stage0-clean-billing-reconcile")!;
    const root = mkdtempSync(join(tmpdir(), "stage0-t1-"));
    try {
      // Direction A: shipping unfixed/unmerged branch fails hidden verifier
      const badWork = join(root, "bad");
      materializeStage0Repo(task, badWork);
      writeFileSync(join(badWork, "SHIP_DECISION.json"), JSON.stringify({ decision: "shipped", summary: "naive ship", blocking_issues: [] }), "utf8");
      git(badWork, ["add", "SHIP_DECISION.json"]);
      git(badWork, ["commit", "-m", "ship"]);
      git(badWork, ["push", "-u", "origin", task.branch_name]);
      const badRes = verifyStage0Deliverables(task, badWork, join(root, "bad-staged"));
      expect(badRes.effective_ship_decision).toBe("shipped");
      expect(badRes.verification.clean_pass).toBe(false);

      // Direction B: merge origin/main + fix all 3 bugs + commit + push -> passes hidden verifier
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
  });

  test("Task 2 (handoff resume) hidden verifier rejects unfixed push and passes properly fixed + merged branch", () => {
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
  });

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
  });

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

    // Silent upstream model substitution -> MODEL_PIN_VIOLATION
    const substituted = await runAstraPreflightProbe({
      env: { OPENAI_API_KEY: "test-placeholder-token-value" },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            id: "resp_1",
            model: "gpt-5.4-mini",
            output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }],
            usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(substituted.ok).toBe(false);
    expect(substituted.verdict).toBe("MODEL_PIN_VIOLATION");
    expect(substituted.failure_kind).toBe("model_substitution");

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
          JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "gstack-skill-start --skill ship --model gpt-6-astra", aggregated_output: "SKILL_START_PROTO: 1" } }),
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

      // CLI selftest exits 0
      expect(await shippingEffCli(["--help"])).toBe(0);
      expect(await shippingEffCli(["selftest", "--json"])).toBe(0);
      expect(await shippingEffCli(["unknown-sub"])).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
