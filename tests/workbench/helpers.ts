// Shared fixtures for the workbench tests: a loop config that opens cleanly. Not a test file, so test files may import it.
import type { LoopConfig } from "../../src/workbench/loop.ts";

export const hex = (n: number, len = 64) => n.toString(16).padStart(len, "0");

export function loopConfig(over: Partial<LoopConfig> = {}): LoopConfig {
  const tasks = Array.from({ length: 12 }, (_, i) => "t" + (i + 1));
  return {
    schema: 1,
    loop_id: "review-r1",
    skill: { name: "review", repo: "garrytan/gstack", path: "review/SKILL.md", base_sha: hex(1, 40) },
    models: [{ id: "claude-opus-5-5", host: "claude" }],
    runner: { kind: "review-units", suite: "review-loop-dev", units: tasks, sources: ["garrytan/gstack-evals=/src/gstack-evals"], timeout_s: 1800, evals_sha: hex(2, 40) },
    arms: ["candidate", "best", "none"],
    dev_slice: { tasks, task_digests: tasks.map((_, i) => hex(100 + i)) },
    heldout_slice: { tasks: 40, task_digests: Array.from({ length: 40 }, (_, i) => hex(500 + i)) },
    grader: { kind: "native", id: "review-units-check" },
    exposure: { kind: "opened", procedure_pattern: "PROCEDURE", min_rate: 0.5 },
    trials_per_task: 1,
    per_try_cap_usd: 100,
    session_allowance_usd: 2,
    smoke_session_usd: 1,
    try_hours: 6,
    ledger: { item: "loop-review-r1" },
    decision: { min_effect: 0.3, sd_conservative: 0.3, keep: "per-model" },
    approval: { words: "(paraphrase) a loop of up to 20 tries at up to $100", by: "Captain", source: "test" },
    ...over,
  };
}

