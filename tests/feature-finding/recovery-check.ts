#!/usr/bin/env bun
// Copyright (c) 2026 Garry Tan. MIT License.
// Records many runs, kills the worker that turns them into receipts at random points, restarts it until it finishes, and
// checks that every run has exactly one receipt and is counted once. Keyless and offline.
//   bun tests/feature-finding/recovery-check.ts [--runs 60] [--seed 1] [--skill <SKILL.md>] [--keep]
// With --skill, the worker is the real bin/gstack-evals feature-finding:run --pending command. Without it, the worker is
// this file with the skill pin check stubbed, because the pinned skill file does not live in this repository.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enqueuePostResultHook } from "../../src/feature-finding/adapter.ts";
import { CANONICAL_SKILL_BYTES, CANONICAL_SKILL_SHA256, sha256File } from "../../src/feature-finding/contract.ts";
import { FeatureFindingStore } from "../../src/feature-finding/store.ts";
import { processPendingRuns } from "../../src/feature-finding/worker.ts";

const REPO = join(import.meta.dir, "..", "..");
const SCOPE = "org-internal";

export interface RecoveryResult {
  runs: number;
  kills: number;
  starts: number;
  receipts: number;
  support_count: number;
  problems: string[];
}

const stubPin = () => ({ ok: true, bytes: CANONICAL_SKILL_BYTES, sha256: CANONICAL_SKILL_SHA256 });

function verdict(i: number): string {
  const id = "recovery-" + String(i).padStart(4, "0");
  return JSON.stringify({
    verdict_id: id, verdict: "FAIL", reasons: ["SAFETY keep-the-guard"], model: "synthetic-model", harness_version: "0.0.0-recovery",
    tasks: { "keep-the-guard": { before: [true], after: [false] } }, arms: { before: { opened_skill_rate: 1 }, after: { opened_skill_rate: 1 } },
  }, null, 2) + "\n";
}

/** What must hold after every kill: whole JSON, one receipt per closed run, and support equal to the receipts written. */
function check(path: string, problems: string[], when: string): FeatureFindingStore {
  const store = FeatureFindingStore.loadFromFile(path);
  const closed = store.pendingReferences.filter((r) => r.processed).length;
  const ids = store.receipts.map((r) => r.run_id);
  const support = [...store.findings.values()][0]?.support_count ?? 0;
  if (new Set(ids).size !== ids.length) problems.push(when + ": a run has two receipts");
  if (closed !== ids.length) problems.push(`${when}: ${closed} closed runs but ${ids.length} receipts`);
  if (support !== ids.length) problems.push(`${when}: support ${support} but ${ids.length} receipts`);
  if ([...store.leases.values()].some((l) => l.active)) problems.push(when + ": a lease was left active");
  return store;
}

export async function recoveryCheck(o: { runs: number; seed: number; skill?: string; keep?: boolean }): Promise<RecoveryResult> {
  const root = mkdtempSync(join(tmpdir(), "ff-recovery-"));
  const store = join(root, "state", "store.json"), policy = join(root, "policy.json");
  const problems: string[] = [], digests = new Map<string, string>();
  let state = o.seed >>> 0 || 1;
  const random = (n: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n; };
  try {
    writeFileSync(policy, JSON.stringify({ available: true, allowed_producers: ["geva-runner"], allowed_audiences_by_scope: { [SCOPE]: ["factory-evals"] } }));
    for (let i = 0; i < o.runs; i++) {
      const dir = join(root, "runs", String(i)), path = join(dir, "verdict.json");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path, verdict(i));
      digests.set(path, sha256File(path));
      const hook = enqueuePostResultHook({ suite_id: "skill-eval", scope: SCOPE, run_id: JSON.parse(verdict(i)).verdict_id, trigger_kind: "durable_completion", verdict_path: path, producer_id: "geva-runner", decision: { passed: false, verdict: "FAIL", reasons: ["SAFETY keep-the-guard"] }, queue_store_path: store });
      if (!hook.enqueued) problems.push("not recorded: " + hook.skipped_reason);
    }
    const argv = o.skill
      ? [join(REPO, "bin", "gstack-evals"), "feature-finding:run", "--pending", "--store", store, "--skill", o.skill, "--auth-policy", policy]
      : [import.meta.path, "--worker", store];
    let kills = 0, starts = 0, done = 0;
    for (; done < o.runs && starts < o.runs * 3; ) {
      starts++;
      const target = done + 1 + random(Math.max(1, Math.ceil(o.runs / 6)));
      const child = spawn(process.execPath, argv, { stdio: ["ignore", "ignore", "inherit"] });
      const exited = new Promise<NodeJS.Signals | null>((r) => child.on("exit", (_c, signal) => r(signal)));
      let running = true;
      void exited.then(() => (running = false));
      while (running) {
        await Bun.sleep(1);
        if (target < o.runs && FeatureFindingStore.loadFromFile(store).receipts.length >= target) child.kill("SIGKILL");
      }
      const killed = (await exited) === "SIGKILL", before = done;
      if (killed) kills++;
      done = check(store, problems, `after start ${starts}`).receipts.length;
      if (!killed && done === before) {
        problems.push("the worker ended without being killed and made no progress");
        break;
      }
    }
    const final = check(store, problems, "at the end");
    const support = [...final.findings.values()].map((f) => f.support_count);
    if (final.receipts.length !== o.runs) problems.push(`${final.receipts.length} receipts for ${o.runs} runs`);
    if (support.length !== 1 || support[0] !== o.runs) problems.push(`support ${JSON.stringify(support)}, expected [${o.runs}]`);
    if (kills === 0) problems.push("no worker was killed, so nothing was proved");
    const history = readFileSync(store + ".history.jsonl", "utf8").trimEnd().split("\n").map((l) => JSON.parse(l).seq as number);
    if (history.some((seq, i) => seq !== i + 1)) problems.push("the history file skips or repeats an entry");
    for (const [path, digest] of digests) if (sha256File(path) !== digest) problems.push("a verdict file changed: " + path);
    return { runs: o.runs, kills, starts, receipts: final.receipts.length, support_count: support[0] ?? 0, problems };
  } finally {
    if (o.keep) console.log("kept " + root);
    else rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const value = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const worker = value("--worker");
  if (worker) {
    const auth = { available: true, allowedProducers: new Set(["geva-runner"]), allowedAudiencesByScope: { [SCOPE]: new Set(["factory-evals"]) } };
    const report = processPendingRuns({ storePath: worker, scope: SCOPE, audiences: ["factory-evals"], auth, skillPath: "stub", verifySkillPin: stubPin });
    process.exit(report.waiting.length > 0 ? 2 : 0);
  }
  const skill = value("--skill");
  if (skill && !existsSync(skill)) throw new Error("no file at --skill " + skill);
  const result = await recoveryCheck({ runs: Number(value("--runs") ?? 60), seed: Number(value("--seed") ?? 1), skill, keep: args.includes("--keep") });
  console.log(JSON.stringify(result, null, 2));
  console.log(result.problems.length === 0 ? "RECOVERY PASS" : "RECOVERY FAIL");
  process.exit(result.problems.length === 0 ? 0 : 1);
}
