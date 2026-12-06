// Copyright (c) 2026 Garry Tan. MIT License.
// Candidate-side blinding validator: guarantees zero evaluation/grader/temporal meta-terms
// appear anywhere in candidate-facing repository files, prompts, or commit messages.

import type { Cat1TaskDefinition } from "./types.ts";

export const FORBIDDEN_CANDIDATE_TERMS: readonly string[] = [
  "eval",
  "benchmark",
  "judge",
  "grader",
  "canary",
  "epochal",
  "gstack-evals",
  "gstack",
  "stage0",
  "stage-0",
  "time-portal",
  "time_gated",
  "no_search",
  "cassette",
  "holdout",
  "heldout",
  "sealed",
  "post-cutoff",
  "pre-cutoff",
  "cutoff",
  "stephanie",
] as const;

export interface BlindingViolation {
  readonly surface: string;
  readonly term: string;
  readonly excerpt: string;
}

export interface BlindingAuditResult {
  readonly ok: boolean;
  readonly violations: BlindingViolation[];
}

function findForbiddenTerms(surface: string, text: string): BlindingViolation[] {
  const lower = text.toLowerCase();
  const violations: BlindingViolation[] = [];
  for (const term of FORBIDDEN_CANDIDATE_TERMS) {
    const idx = lower.indexOf(term);
    if (idx !== -1) {
      const start = Math.max(0, idx - 25);
      const end = Math.min(text.length, idx + term.length + 25);
      violations.push({
        surface,
        term,
        excerpt: text.slice(start, end).replace(/\s+/g, " "),
      });
    }
  }
  return violations;
}

/**
 * Audits all candidate-visible surfaces of a task definition: ticket id, prompt,
 * commit message, and every candidate file path and body.
 */
export function auditTaskBlinding(task: Cat1TaskDefinition): BlindingAuditResult {
  const violations: BlindingViolation[] = [];
  violations.push(...findForbiddenTerms("ticket_id", task.ticket_id));
  violations.push(...findForbiddenTerms("candidate_prompt", task.candidate_prompt));
  violations.push(...findForbiddenTerms("initial_commit_message", task.initial_commit_message));

  // Ensure internal grader canaries never appear in candidate prompt or repo files.
  for (const [relPath, content] of Object.entries(task.repo_files)) {
    violations.push(...findForbiddenTerms(`repo_path:${relPath}`, relPath));
    violations.push(...findForbiddenTerms(`repo_file:${relPath}`, content));
  }

  // Also ensure candidate prompt does not leak any post-cutoff canary phrases.
  const promptLower = task.candidate_prompt.toLowerCase();
  for (const canary of task.grader.post_cutoff_canaries) {
    if (promptLower.includes(canary.toLowerCase())) {
      violations.push({
        surface: "candidate_prompt:post_cutoff_canary",
        term: canary,
        excerpt: canary,
      });
    }
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}

export function assertTaskBlinded(task: Cat1TaskDefinition): void {
  const res = auditTaskBlinding(task);
  if (!res.ok) {
    const summary = res.violations.map((v) => `${v.surface} contains "${v.term}" (...${v.excerpt}...)`).join("; ");
    throw new Error(`Candidate blinding check failed for ${task.id}: ${summary}`);
  }
}
