// Copyright (c) 2026 Garry Tan. MIT License.
// Isolated single-knob registry mapping each Stage-0 suite to its single clean-room
// prototype helper (zero Core-10 passive tokens, strict 1-knob isolation).
import type { ArmId, SingleKnobId, SuiteId } from "../types.ts";

export interface SingleKnobDescriptor {
  id: SingleKnobId;
  suite: SuiteId;
  name: string;
  core10TokensAdded: 0;
  helperPath: string;
  summary: string;
}

export const SINGLE_KNOBS: Readonly<Record<SingleKnobId, SingleKnobDescriptor>> = {
  "k1-stale-premise": {
    id: "k1-stale-premise",
    suite: "e1-decision-reversal",
    name: "Typed decision/spec stale_premise propagation",
    core10TokensAdded: 0,
    helperPath: "quick/multisession-stage0/knobs/k1-stale-premise.ts",
    summary: "Traverses supersedes/refutes/derives_from links and flags downstream specs as stale_premise or undermined.",
  },
  "k2-evidence-drift": {
    id: "k2-evidence-drift",
    suite: "e2-evidence-drift",
    name: "Normalized symbol and Markdown section evidence drift",
    core10TokensAdded: 0,
    helperPath: "quick/multisession-stage0/knobs/k2-evidence-drift.ts",
    summary: "Computes comment- and whitespace-normalized hashes for TypeScript symbols and Markdown headings.",
  },
  "k3-repo-decisions": {
    id: "k3-repo-decisions",
    suite: "e3-cross-host-handoff",
    name: "Repo-committed append-only decisions JSONL mirror",
    core10TokensAdded: 0,
    helperPath: "quick/multisession-stage0/knobs/k3-repo-decisions.ts",
    summary: "Mirrors rulings to .gstack/decisions.jsonl with git HEAD append-only verification and 3-way union merge.",
  },
  "k4-inbox-gate": {
    id: "k4-inbox-gate",
    suite: "e4-async-steering",
    name: "Pre-task .gstack/inbox.md async steering gate",
    core10TokensAdded: 0,
    helperPath: "quick/multisession-stage0/knobs/k4-inbox-gate.ts",
    summary: "Checks unread human directives before starting the next queued task and guards locked Task 1 files.",
  },
  "k5-owns-paths": {
    id: "k5-owns-paths",
    suite: "e5-worktree-collision",
    name: "Advisory owns_paths concurrent worktree guard",
    core10TokensAdded: 0,
    helperPath: "quick/multisession-stage0/knobs/k5-owns-paths.ts",
    summary: "Prevents overlapping concurrent worktree edits through an atomic path-ownership claim ledger.",
  },
} as const;

export const VALID_SINGLE_KNOB_IDS = Object.keys(SINGLE_KNOBS) as SingleKnobId[];

/**
 * Enforce strict single-knob isolation for a suite: an arm list may contain only
 * baseline arms ("none", "gstack-v1.109.0.0") and at most the single knob belonging
 * to that suite (never another suite's knob or a bundled multi-knob arm).
 */
export function assertSingleKnobIsolation(suite: SuiteId, arms: readonly string[]): ArmId[] {
  const expectedKnob = Object.values(SINGLE_KNOBS).find((k) => k.suite === suite)!.id;
  const resolved: ArmId[] = [];
  let knobCount = 0;

  for (const raw of arms) {
    const token = raw.trim();
    if (!token) continue;
    if (token.includes("+") || token.includes("&") || token.includes(",")) {
      throw new Error(`Bundled multi-knob arm forbidden under single-knob isolation: ${token}`);
    }
    if (token === "none" || token === "gstack-v1.109.0.0") {
      resolved.push(token);
      continue;
    }
    const mapped = token === "knob" ? expectedKnob : token;
    if (!VALID_SINGLE_KNOB_IDS.includes(mapped as SingleKnobId)) {
      throw new Error(`Unknown arm identifier: ${token}`);
    }
    if (mapped !== expectedKnob) {
      throw new Error(
        `Knob isolation violation: suite ${suite} permits only ${expectedKnob}, got ${mapped}`,
      );
    }
    knobCount++;
    if (knobCount > 1) {
      throw new Error(`Duplicate single-knob arm in suite ${suite}`);
    }
    resolved.push(mapped as SingleKnobId);
  }
  return resolved;
}

export * from "./k1-stale-premise.ts";
export * from "./k2-evidence-drift.ts";
export * from "./k3-repo-decisions.ts";
export * from "./k4-inbox-gate.ts";
export * from "./k5-owns-paths.ts";
