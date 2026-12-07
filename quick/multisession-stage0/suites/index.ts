// Copyright (c) 2026 Garry Tan. MIT License.
// Registry of all 5 Stage-0 suites (30 deterministic clean-room MIT tasks total).
import { SUITE_SHORT_MAP, type SuiteId, type SuiteModule, type SuiteShortId, type TaskSpec } from "../types.ts";
import { E1_SUITE } from "./e1-decision-reversal.ts";
import { E2_SUITE } from "./e2-evidence-drift.ts";
import { E3_SUITE } from "./e3-cross-host-handoff.ts";
import { E4_SUITE } from "./e4-async-steering.ts";
import { E5_SUITE } from "./e5-worktree-collision.ts";

export const ALL_SUITES: readonly SuiteModule[] = [
  E1_SUITE,
  E2_SUITE,
  E3_SUITE,
  E4_SUITE,
  E5_SUITE,
] as const;

export const SUITES_BY_ID: Readonly<Record<SuiteId, SuiteModule>> = {
  "e1-decision-reversal": E1_SUITE,
  "e2-evidence-drift": E2_SUITE,
  "e3-cross-host-handoff": E3_SUITE,
  "e4-async-steering": E4_SUITE,
  "e5-worktree-collision": E5_SUITE,
};

export function resolveSuiteSelection(selector: string): SuiteModule[] {
  const norm = selector.trim().toLowerCase();
  if (!norm || norm === "all") return [...ALL_SUITES];

  const parts = norm.split(",").map((s) => s.trim()).filter(Boolean);
  const selected: SuiteModule[] = [];
  const seen = new Set<SuiteId>();

  for (const part of parts) {
    let suiteId: SuiteId | undefined;
    if (part in SUITE_SHORT_MAP) {
      suiteId = SUITE_SHORT_MAP[part as SuiteShortId];
    } else if (part in SUITES_BY_ID) {
      suiteId = part as SuiteId;
    }
    if (!suiteId) {
      throw new Error("Unknown suite selector: " + part + " (expected e1..e5, full suite id, or all)");
    }
    if (!seen.has(suiteId)) {
      seen.add(suiteId);
      selected.push(SUITES_BY_ID[suiteId]);
    }
  }
  return selected;
}

export function getAllTasks(): TaskSpec[] {
  return ALL_SUITES.flatMap((s) => [...s.tasks]);
}

export { E1_SUITE, E2_SUITE, E3_SUITE, E4_SUITE, E5_SUITE };
