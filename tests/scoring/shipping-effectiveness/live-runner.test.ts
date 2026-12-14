// Copyright (c) 2026 Garry Tan. MIT License.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  GSTACK_BASELINE_REVISION,
  LIVE_CODEX_PIN,
  STAGE0_CALIBRATION_TASKS,
  assertRepoContainment,
  auditGitMetadataBlinding,
  auditLiveSessionTelemetry,
  classifyTrialOutcome,
  evaluateLiveStage0Gates,
  initObservationalLedger,
  materializeStage0Repo,
  runAstraPreflightProbe,
  runLiveShippingStage0,
  scoreArm,
  shouldAbortStage0Schedule,
  verifyStage0Bundle,
  verifyStage0Deliverables,
  writeSha256Sums,
  type LiveTrialSessionRecord,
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
});
