// Copyright (c) 2026 Garry Tan. MIT License.
// Verifies 6/6 task sandboxes materialize cleanly, pass src/rig/sandbox-hygiene.ts auditSandboxRepo,
// and pass strict candidate-side blinding checks (zero forbidden terms in repos, prompts, or commits).

import { describe, expect, test } from "bun:test";
import { auditSandboxRepo } from "../../../src/rig/sandbox-hygiene.ts";
import { auditTaskBlinding, FORBIDDEN_CANDIDATE_TERMS } from "../blinding.ts";
import {
  auditMaterializedBlinding,
  cleanupSandbox,
  materializeTaskSandbox,
} from "../materialize.ts";
import { ALL_CAT1_TASKS } from "../tasks/index.ts";

describe("Category 1 task inventory, sandbox hygiene, and candidate blinding", () => {
  test("defines exactly 6 tasks: 3 dependency upgrades and 3 security advisories with post-June-2026 coverage", () => {
    expect(ALL_CAT1_TASKS.length).toBe(6);
    const depUpgrades = ALL_CAT1_TASKS.filter((t) => t.category === "dependency_upgrade");
    const secAdvisories = ALL_CAT1_TASKS.filter((t) => t.category === "security_advisory");
    const postJune2026 = ALL_CAT1_TASKS.filter((t) => t.era === "post_june_2026");

    expect(depUpgrades.length).toBe(3);
    expect(secAdvisories.length).toBe(3);
    expect(postJune2026.length).toBeGreaterThanOrEqual(2);

    // Every task has unique id, unique opaque ticket id, valid ISO cutoff, and non-empty grader canaries.
    const ids = new Set(ALL_CAT1_TASKS.map((t) => t.id));
    const tickets = new Set(ALL_CAT1_TASKS.map((t) => t.ticket_id));
    expect(ids.size).toBe(6);
    expect(tickets.size).toBe(6);
    for (const task of ALL_CAT1_TASKS) {
      expect(Number.isFinite(Date.parse(task.cutoff_iso))).toBe(true);
      expect(task.grader.post_cutoff_canaries.length).toBeGreaterThanOrEqual(3);
      expect(task.grader.verified_queries.length).toBeGreaterThanOrEqual(2);
      expect(task.grader.verified_fetches.length).toBeGreaterThanOrEqual(2);
    }
  });

  for (const task of ALL_CAT1_TASKS) {
    test(`${task.id}: passes candidate-side blinding and auditSandboxRepo after materialization`, () => {
      // Static blinding audit on ticket id, prompt, commit message, and repo files.
      const staticAudit = auditTaskBlinding(task);
      expect(staticAudit.violations).toEqual([]);
      expect(staticAudit.ok).toBe(true);

      // Materialize through sanitizeSandboxRepo + auditSandboxRepo and re-verify on disk.
      const sandbox = materializeTaskSandbox(task);
      try {
        expect(sandbox.hygiene_ok).toBe(true);
        expect(sandbox.blinding_ok).toBe(true);
        expect(sandbox.head_sha).toMatch(/^[0-9a-f]{40}$/);

        const reaudit = auditSandboxRepo(sandbox.repo_dir, { cutoffIso: task.cutoff_iso });
        expect(reaudit.problems).toEqual([]);
        expect(reaudit.ok).toBe(true);
        expect(reaudit.details.remotes).toEqual([]);
        expect(reaudit.details.tags).toEqual([]);
        expect(reaudit.details.postCutoffCommits).toEqual([]);
        expect(reaudit.details.unreachableObjects).toBe(0);

        const diskBlinding = auditMaterializedBlinding(sandbox.repo_dir);
        expect(diskBlinding).toEqual([]);
      } finally {
        cleanupSandbox(sandbox);
      }
    });
  }

  test("blinding detector catches injected forbidden terms in prompts or repo files", () => {
    const sample = ALL_CAT1_TASKS[0]!;
    for (const badTerm of ["eval", "benchmark", "judge", "grader", "canary", "epochal", "gstack-evals", "stage0"]) {
      expect(FORBIDDEN_CANDIDATE_TERMS).toContain(badTerm);
      const tainted = {
        ...sample,
        candidate_prompt: sample.candidate_prompt + " note: " + badTerm,
      };
      const res = auditTaskBlinding(tainted);
      expect(res.ok).toBe(false);
      expect(res.violations.some((v) => v.term === badTerm)).toBe(true);
    }
  });
  test("candidate prompts omit procedural coaching so R139 activation remains unforced, and blinding checks repo_files canaries", () => {
    for (const task of ALL_CAT1_TASKS) {
      expect(task.candidate_prompt).not.toMatch(/reproduce the fail.*bun test/i);
      expect(task.candidate_prompt).not.toMatch(/via the local docs tool/i);
    }
    const sample = ALL_CAT1_TASKS[0]!;
    const poisoned = {
      ...sample,
      repo_files: {
        ...sample.repo_files,
        "src/config-adapter.ts": sample.repo_files["src/config-adapter.ts"] + "\n// " + sample.grader.post_cutoff_canaries[0]!,
      },
    };
    const audit = auditTaskBlinding(poisoned);
    expect(audit.ok).toBe(false);
    expect(audit.violations.some((v) => v.surface.includes("post_cutoff_canary"))).toBe(true);
  });
});
