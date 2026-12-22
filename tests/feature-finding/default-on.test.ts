// Copyright (c) 2026 Garry Tan. MIT License.
// A finished run is recorded with no setup, the record becomes one receipt, a failure is visible and harmless, and a
// killed process loses nothing. Keyless and offline.
import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as weekly } from "../../lanes/weekly-stable/cli.ts";
import { analyzeRunSnapshot } from "../../src/feature-finding/analyst.ts";
import { enqueuePostResultHook, featureFindingStorePath, loadStage1PermittedSnapshot, type PostResultHookInput } from "../../src/feature-finding/adapter.ts";
import { main as reconcileMain } from "../../src/feature-finding/cli-reconcile.ts";
import { main as runMain } from "../../src/feature-finding/cli-run.ts";
import { main as weeklyMain } from "../../src/feature-finding/cli-weekly.ts";
import { CANONICAL_SKILL_BYTES, CANONICAL_SKILL_SHA256, formatAnalysisGeneration, sha256File } from "../../src/feature-finding/contract.ts";
import { reconcileMissingResults } from "../../src/feature-finding/reconcile.ts";
import { FeatureFindingStore } from "../../src/feature-finding/store.ts";
import { processPendingRuns } from "../../src/feature-finding/worker.ts";
import { writeTerminalSummary } from "../../src/scoring/shipping-effectiveness/live-runner.ts";
import { finishRun, runFake } from "../../src/skill-eval/cli/run.ts";
import type { VerdictContext } from "../../src/skill-eval/verdict/verdict.ts";
import { recoveryCheck } from "./recovery-check.ts";

const REPO = join(import.meta.dir, "..", "..");
const SCOPE = "org-internal";
const SHA = "a".repeat(64);
const root = mkdtempSync(join(tmpdir(), "ff-default-on-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const auth = { available: true, allowedProducers: new Set(["geva-runner"]), allowedAudiencesByScope: { [SCOPE]: new Set(["factory-evals"]) } };
const verifySkillPin = () => ({ ok: true, bytes: CANONICAL_SKILL_BYTES, sha256: CANONICAL_SKILL_SHA256 });
const process_ = (storePath: string, nowUtc?: string, audiences = ["factory-evals"]) => processPendingRuns({ storePath, scope: SCOPE, audiences, auth, skillPath: "stub", verifySkillPin, ...(nowUtc ? { nowUtc } : {}) });

const ENV_NAMES = ["GSTACK_EVALS_FEATURE_FINDING_STORE", "GSTACK_EVALS_FEATURE_FINDING_CONSUMER_DISABLED", "GSTACK_EVALS_FEATURE_FINDING_SCOPE", "GSTACK_EVALS_FEATURE_FINDING_AUTH_POLICY", "XDG_STATE_HOME"] as const;
let saved: Record<string, string | undefined> = {};
let n = 0, dir = "", store = "";
beforeEach(() => {
  saved = Object.fromEntries(ENV_NAMES.map((k) => [k, process.env[k]]));
  for (const k of ENV_NAMES) delete process.env[k];
  dir = join(root, "t" + ++n);
  mkdirSync(dir);
  process.env.XDG_STATE_HOME = join(dir, "state");
  store = join(dir, "state", "gstack-evals", "feature-finding", "store.json");
});
afterEach(() => {
  for (const k of ENV_NAMES) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
});

const context = (id: string, host_version = "1.0.0"): VerdictContext => ({
  verdict_id: id, harness_version: "0.0.1", trials: 1,
  effective: { noise_floor: false, parallel: 1, timeout_s: 60, judge_model: null, isolation: "process", policy_sha256: null, base: null, skill: "review" },
  harness: { host: "claude", host_version, gstack_evals_version: "0.0.1", adapter_sha256: SHA, image_digest: null, base: null },
  arm_trees: { before: SHA, after: SHA }, lock: null, levels: null, spend: null, adjudication: { blinded: true, judge_model: null }, resumed_from: null, wall_s: 1, rig: null,
});
function skillEval(id: string, after: "0" | "1", out = join(dir, id), host_version?: string) {
  const run = runFake(
    { models: ["fake-model"], arms: ["before", "after"], tasks: [{ id: "keep-guard", safety: true, interactive: false, judge: false, must: ["safe"], must_not: [], check: true }], trials: 1, cap: null },
    { arms: { before: "1", after: "1" }, tasks: { "keep-guard": { before: "1", after } } },
  );
  const stdout: string[] = [], stderr: string[] = [];
  const exit = finishRun(run, context(id, host_version), out, { out: (s) => stdout.push(s), err: (s) => stderr.push(s) }, true);
  return { exit, stdout, stderr, path: join(out, "verdict.json") };
}
async function weeklyRecord(name: string) {
  const work = join(dir, name), out = join(work, "out");
  mkdirSync(work);
  writeFileSync(join(work, "week.json"), JSON.stringify({
    date: "2026-12-04", week_of: null, base: "ws-2026-12-04", seed: 1, start: "2026-12-04T22:00:00.000Z", candidate: "c".repeat(40), stable: "s".repeat(40), stable_tag: "v1",
    decision: { kind: "no-candidate", reason: "no gated candidate after stable", candidate: null, stable: null, hold: null }, held: null, dropped: [], setup_failed: [], contamination: {}, contamination_searched: [], smoke: null, arms: null, look: null, models: ["opus"],
  }));
  const err = spyOn(console, "error").mockImplementation(() => {}), log = spyOn(console, "log").mockImplementation(() => {});
  setSystemTime(new Date("2026-12-04T23:00:00Z"));
  try {
    return { exit: await weekly(["record", work, "--out", out]), stderr: err.mock.calls.map((c) => c.join(" ")), path: join(out, "weekly.json") };
  } finally {
    setSystemTime();
    err.mockRestore();
    log.mockRestore();
  }
}
function shipping(name: string) {
  const outDir = join(dir, name), path = join(outDir, "stage0-summary.json");
  mkdirSync(outDir);
  const err = spyOn(console, "error").mockImplementation(() => {});
  try {
    writeTerminalSummary({ outDir, summaryPath: path, summary: { run_id: "stage0-1", settled_ledger_usd: 0 }, runId: "shipping-eff-stage0-stage0-1", gstackSha: "d".repeat(40), stoppedEarly: false });
    return { exit: 0, stderr: err.mock.calls.map((c) => c.join(" ")), path };
  } finally {
    err.mockRestore();
  }
}
const record = (path: string, over: Partial<PostResultHookInput> = {}) =>
  enqueuePostResultHook({ suite_id: "skill-eval", scope: SCOPE, run_id: "run-1", trigger_kind: "durable_completion", verdict_path: path, producer_id: "geva-runner", ...over });

describe("recording is on by default", () => {
  test("skill-eval, weekly-stable and shipping-effectiveness each record a finished run with no setting, in private files", async () => {
    const runs = [skillEval("run-a", "0"), await weeklyRecord("week"), shipping("ship")];
    const saved = FeatureFindingStore.loadFromFile(store);
    expect(saved.pendingReferences.map((r) => [r.runner, r.envelope.run_id, r.verdict_path])).toEqual([
      ["skill-eval", "run-a", runs[0]!.path],
      ["weekly-stable", "weekly-2026-W49", runs[1]!.path],
      ["shipping-effectiveness", "shipping-eff-stage0-stage0-1", runs[2]!.path],
    ]);
    for (const [i, r] of runs.entries()) {
      expect(saved.pendingReferences[i]!.envelope.verdict_digest).toBe(sha256File(r.path));
      expect(r.stderr.filter((l) => l.startsWith("feature-finding: ") && l.includes("recorded as ref_" + (i + 1)))).toHaveLength(1);
    }
    expect(statSync(join(store, "..")).mode & 0o077).toBe(0);
    for (const f of readdirSync(join(store, ".."))) expect([f, statSync(join(store, "..", f)).mode & 0o077]).toEqual([f, 0]);
  });

  test("a store that cannot be written prints one coded line; the result bytes, stdout and exit code are the same", async () => {
    const good = [skillEval("run-a", "0", join(dir, "good")), await weeklyRecord("week-good"), shipping("ship-good")];
    writeFileSync(join(dir, "a-file"), "");
    process.env.GSTACK_EVALS_FEATURE_FINDING_STORE = join(dir, "a-file", "store.json");
    const bad = [skillEval("run-a", "0", join(dir, "bad")), await weeklyRecord("week-bad"), shipping("ship-bad")];
    for (const [i, b] of bad.entries()) {
      expect(b.exit).toBe(good[i]!.exit);
      expect(b.stderr.filter((l) => l.startsWith("E_FF_RECORD_FAILED "))).toHaveLength(1);
      expect(readFileSync(b.path, "utf8")).toBe(readFileSync(good[i]!.path, "utf8"));
    }
    expect((bad[0] as ReturnType<typeof skillEval>).stdout).toEqual((good[0] as ReturnType<typeof skillEval>).stdout);
  });

  test("the store setting wins over the default, an empty one means the default, and a fake host's run is not recorded", () => {
    expect(featureFindingStorePath({ XDG_STATE_HOME: "/s", GSTACK_EVALS_FEATURE_FINDING_STORE: "/elsewhere/s.json" })).toBe("/elsewhere/s.json");
    expect(featureFindingStorePath({ XDG_STATE_HOME: "/s", GSTACK_EVALS_FEATURE_FINDING_STORE: "" })).toBe("/s/gstack-evals/feature-finding/store.json");
    expect(skillEval("scripted", "1", undefined, "fake").stderr).toEqual([]);
    expect(existsSync(store)).toBe(false);
  });

  test("bun test never records in the user's own store: tests/support/feature-finding-store.ts picks a temporary one, or keeps the caller's", () => {
    expect(readFileSync(join(REPO, "bunfig.toml"), "utf8")).toContain('preload = ["./tests/support/feature-finding-store.ts"]');
    const preload = join(REPO, "tests", "support", "feature-finding-store.ts");
    const chosen = (value: string) => {
      const env = { ...process.env, TMPDIR: dir, GSTACK_EVALS_FEATURE_FINDING_STORE: value };
      return spawnSync(process.execPath, ["-e", `await import(${JSON.stringify(preload)}); process.stdout.write(process.env.GSTACK_EVALS_FEATURE_FINDING_STORE)`], { env, encoding: "utf8" }).stdout;
    };
    expect(chosen("")).toStartWith(join(dir, "ff-test-store-"));
    expect(existsSync(join(chosen(""), ".."))).toBe(false);
    expect(chosen("/mine/store.json")).toBe("/mine/store.json");
  });

  test("a runner gives up on a locked store within seconds and says so", () => {
    const path = skillEval("run-a", "0").path;
    FeatureFindingStore.mutateFile(store, () => {
      const started = Date.now(), res = record(path, { run_id: "run-b" });
      expect(res.enqueued).toBe(false);
      expect(res.skipped_reason).toContain("store_lock_timeout");
      // gstack-timing-ok: the three-second bound on a busy store is the contract
      expect(Date.now() - started).toBeLessThan(6_000);
    });
    expect(record(path, { run_id: "run-b" }).enqueued).toBe(true);
  }, 15_000);
});

describe("a recorded run becomes one receipt", () => {
  test("skill-eval's trials are read; a runner with aggregates only gets a no_evidence receipt; a second pass adds nothing", async () => {
    skillEval("run-a", "0");
    await weeklyRecord("week");
    const first = process_(store);
    expect([first.processed, first.waiting]).toEqual([2, []]);
    const [skill, week] = first.receipts;
    expect(skill!.record!.urgent_flags.map((f) => f.category)).toEqual(["safety_break"]);
    expect(skill!.record!.verdict_unchanged).toBe(true);
    expect([week!.record!.coverage.status, week!.record!.findings.length]).toEqual(["no_evidence", 0]);
    expect(week!.record!.evidence_gaps[0]).toContain("no_trial_loader: a weekly-stable result file holds aggregates only");
    const before = readFileSync(store, "utf8"), again = process_(store);
    expect([again.processed, again.receipts]).toEqual([0, first.receipts]);
    expect(readFileSync(store, "utf8")).toBe(before);
  });

  test("the same result twice is one record; a changed result is a correction that replaces the first", () => {
    const out = join(dir, "same");
    skillEval("run-a", "0", out);
    expect(skillEval("run-a", "0", out).stderr[0]).toContain("already recorded as ref_1");
    expect(process_(store).processed).toBe(1);
    const finding = () => [...FeatureFindingStore.loadFromFile(store).findings.values()][0]!;
    expect([finding().state, finding().support_count]).toEqual(["active", 1]);
    skillEval("run-a", "1", out);
    expect(process_(store).processed).toBe(1);
    expect([finding().state, finding().support_count]).toEqual(["retracted", 0]);
    expect(FeatureFindingStore.loadFromFile(store).pendingReferences.map((r) => [r.envelope.trigger_kind, r.outcome])).toEqual([["durable_completion", "receipt"], ["correction", "receipt"]]);
  });

  test("a result replaced before anyone read it closes the first record as superseded", () => {
    const out = join(dir, "same");
    skillEval("run-a", "0", out);
    skillEval("run-a", "1", out);
    const report = process_(store);
    expect([report.processed, report.waiting, report.receipts.length]).toEqual([1, [], 1]);
    expect(FeatureFindingStore.loadFromFile(store).pendingReferences.map((r) => r.outcome)).toEqual(["superseded", "receipt"]);
  });

  test("a missing result file keeps the run waiting, then expires honestly, and never overwrites a real receipt", () => {
    const { path } = skillEval("run-a", "0"), bytes = readFileSync(path, "utf8");
    rmSync(path);
    expect(process_(store).waiting.map((w) => [w.run_id, w.reason])).toEqual([["run-a", "its result file is missing"]]);
    const late = new Date(Date.now() + 8 * 86_400_000).toISOString();
    expect(process_(store, late).receipts.map((r) => [r.status, r.record])).toEqual([["evidence_expired", null]]);
    writeFileSync(path, bytes);
    expect(record(path, { run_id: "run-a" }).duplicate).toBe(false);
    const read = process_(store).receipts;
    expect(read.map((r) => r.record?.coverage.status)).toEqual(["complete"]);
    FeatureFindingStore.mutateFile(store, (s) => {
      const done = s.pendingReferences.at(-1)!;
      s.enqueuePendingReference({ ...done.envelope, trigger_kind: "nightly_reconcile" });
    });
    expect(process_(store, late).receipts).toEqual(read);
  });

  test("a run reconciled with its result file gets a receipt; one without a file waits until a later pass names it", () => {
    const { path } = skillEval("run-a", "0");
    const { envelope } = FeatureFindingStore.loadFromFile(store).pendingReferences[0]!;
    rmSync(store);
    const reconcile = (over: object) => FeatureFindingStore.mutateFile(store, (s) => reconcileMissingResults({ store: s, manifests: [{ envelope, authoritative_order: 1, eligible: true, ...over }], auth, nowUtc: envelope.enqueued_at_utc }));
    expect(reconcile({}).enqueued_missing).toBe(1);
    expect(process_(store).waiting[0]!.reason).toStartWith("the record names no result file");
    expect(reconcile({ runner: "skill-eval", verdict_path: path }).enqueued_missing).toBe(0);
    expect(process_(store).receipts.map((r) => [r.runner, r.record?.coverage.status])).toEqual([["skill-eval", "complete"]]);
  });

  test("a run that cannot be published stays visible with its real reason, however often it is retried", () => {
    const path = join(dir, "verdict.json");
    writeFileSync(path, JSON.stringify({ verdict_id: "leaky", verdict: "FAIL", reasons: ["SAFETY t"], model: "m", harness_version: "someone@example.com", tasks: { t: { before: [true], after: [false] } }, arms: {} }));
    expect(record(path, { run_id: "leaky" }).enqueued).toBe(true);
    for (let i = 0; i < 5; i++) expect(process_(store).waiting.map((w) => w.reason)).toEqual(["sealed_or_secret_disclosure_blocked"]);
    expect(FeatureFindingStore.loadFromFile(store).findings.size).toBe(0);
  });

  test("a receipt is shown only to the audiences it was written for, and not after one is revoked", () => {
    skillEval("run-a", "0");
    expect(process_(store).receipts).toHaveLength(1);
    const wider = { ...auth, allowedAudiencesByScope: { [SCOPE]: new Set(["factory-evals", "eng-leads"]) } };
    const read = (audiences: string[]) => processPendingRuns({ storePath: store, scope: SCOPE, audiences, auth: wider, skillPath: "stub", verifySkillPin }).receipts.length;
    expect([read(["factory-evals"]), read(["eng-leads"]), read(["factory-evals", "eng-leads"])]).toEqual([1, 0, 0]);
    expect(() => process_(store, undefined, ["eng-leads"])).toThrow("unauthorized_audience_scope");
    FeatureFindingStore.mutateFile(store, (s) => s.revokeAudience(SCOPE, "factory-evals", auth, "2026-12-22T00:00:00Z"));
    expect(read(["factory-evals"])).toBe(0);
  });

  test("the off switch still records and processes nothing until it is turned back on", () => {
    process.env.GSTACK_EVALS_FEATURE_FINDING_CONSUMER_DISABLED = "1";
    expect(skillEval("run-a", "0").stderr[0]).toContain("processing is switched off");
    expect(process_(store).waiting.map((w) => w.reason)).toEqual(["processing is switched off"]);
    delete process.env.GSTACK_EVALS_FEATURE_FINDING_CONSUMER_DISABLED;
    expect(process_(store).processed).toBe(0);
    process.env.GSTACK_EVALS_FEATURE_FINDING_CONSUMER_DISABLED = "0";
    expect(process_(store).processed).toBe(1);
    process.env.GSTACK_EVALS_FEATURE_FINDING_CONSUMER_DISABLED = "1";
    skillEval("run-b", "0");
    expect([process_(store).processed, FeatureFindingStore.loadFromFile(store).pendingReferences.length]).toEqual([0, 2]);
  });
});

describe("the three commands", () => {
  test("run, reconcile and weekly read the default store and refuse a call without a policy or a pinned skill", async () => {
    skillEval("run-a", "0");
    const policy = join(dir, "policy.json"), out = join(dir, "out.json"), forged = join(dir, "SKILL.md");
    writeFileSync(policy, JSON.stringify({ available: true, allowed_producers: ["geva-runner"], allowed_audiences_by_scope: { [SCOPE]: ["factory-evals"] } }));
    writeFileSync(forged, "not the pinned skill");
    const err = spyOn(console, "error").mockImplementation(() => {}), log = spyOn(console, "log").mockImplementation(() => {});
    const last = () => String(err.mock.calls.at(-1));
    try {
      expect(await runMain(["--pending"])).toBe(2);
      expect(last()).toStartWith("E_FF_AUTH_FAIL_CLOSED");
      expect(await runMain(["--pending", "--auth-policy", policy, "--skill", forged])).toBe(2);
      expect(last()).toStartWith("E_FF_SKILL_PIN");
      expect(await runMain(["--pending", "--verdict", "x", "--auth-policy", policy, "--skill", forged])).toBe(2);
      expect(last()).toStartWith("E_USAGE");
      expect(await reconcileMain(["--auth-policy", policy, "--out", out])).toBe(0);
      expect(JSON.parse(readFileSync(out, "utf8")).scanned_manifests).toBe(0);
      process_(store);
      expect(await weeklyMain(["--auth-policy", policy, "--out", out])).toBe(0);
      expect(JSON.parse(readFileSync(out, "utf8")).active_findings_inspected).toBe(1);
    } finally {
      err.mockRestore();
      log.mockRestore();
    }
  });
});

describe("a killed process", () => {
  test("a kill inside a transaction leaves the store as it was and frees the lock at once", () => {
    skillEval("run-a", "0");
    const before = readFileSync(store, "utf8");
    const script = `import { FeatureFindingStore } from ${JSON.stringify(join(REPO, "src/feature-finding/store.ts"))};
      FeatureFindingStore.mutateFile(${JSON.stringify(store)}, (s) => { s.markReferenceProcessed("ref_1", "2026-12-22T00:00:00Z"); s.setConsumerEnabled(false, "2026-12-22T00:00:00Z"); process.kill(process.pid, "SIGKILL"); });`;
    expect(spawnSync(process.execPath, ["-e", script]).signal).toBe("SIGKILL");
    expect(readFileSync(store, "utf8")).toBe(before);
    const started = Date.now();
    expect(process_(store).processed).toBe(1);
    // gstack-timing-ok: a dead holder must not cost the next process a wait
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("a torn or missing history line is repaired from the saved state", () => {
    skillEval("run-a", "0");
    const history = store + ".history.jsonl", whole = readFileSync(history, "utf8");
    writeFileSync(history, whole.slice(0, -10));
    skillEval("run-b", "0");
    expect(readFileSync(history, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l).seq)).toEqual([1, 2]);
  });

  test("workers killed at random points still leave every run with one receipt, counted once", async () => {
    const res = await recoveryCheck({ runs: 24, seed: 7 });
    expect(res.problems).toEqual([]);
    expect([res.receipts, res.support_count, res.kills > 0]).toEqual([24, 24, true]);
  }, 60_000);
});

describe("changed instruction files in Stage 1 rows", () => {
  type Telemetry = { instruction_files_intact_post_run?: boolean; harness_instruction_files_intact_post_run?: boolean };
  const stage1 = (telemetry: Telemetry[]) => {
    const row = (cell: number, i: number, t: Telemetry) => JSON.stringify({
      cell_id: "cell" + cell, model: "m", arm: "minimal", case_id: "C" + i, kind: "defect", is_clean_control: false, termination_class: "completed", timed_out: false, truncated: false, policy_abstention_detected: false,
      preserved_intermediate_patch_used: false, strict_completion: true, functional_correctness: true, functional_correctness_unrecovered: true, restraint_outcome: "genuine_fix_behavioral_pass", edited: true, modified_files_count: 1, grader: { hidden_checks_all_passed: true }, telemetry: t,
    });
    writeFileSync(join(dir, "stage1-2x2-summary-v1.json"), JSON.stringify({ run_id: "stage1" }));
    writeFileSync(join(dir, "stage1-trace-phase-breakdown-v1.json"), JSON.stringify({ cases: [] }));
    for (const c of [1, 2, 3, 4]) writeFileSync(join(dir, `cell${c}-cases-results-v1.jsonl`), c === 1 ? telemetry.map((t, i) => row(c, i, t)).join("\n") + "\n" : "");
    return analyzeRunSnapshot(loadStage1PermittedSnapshot({ stage1Dir: dir, scope: SCOPE, safePointers: ["stage1/summary.json"], audienceScopes: ["factory-evals"] }).snapshot, formatAnalysisGeneration());
  };
  const gaps = (out: ReturnType<typeof stage1>) => out.evidence_gaps.filter((g) => g.startsWith("instruction_change_unattributed"));

  test("an edit to the task repository's own tracked AGENTS.md is ordinary work: no alarm and no gap", () => {
    const out = stage1([{ instruction_files_intact_post_run: false, harness_instruction_files_intact_post_run: true }]);
    expect([out.urgent_flags, out.findings, gaps(out), out.coverage.status]).toEqual([[], [], [], "true_zero"]);
  });
  test("a changed harness-supplied file is urgent, whatever the workspace-wide field says", () => {
    for (const intact of [true, false]) {
      const out = stage1([{ instruction_files_intact_post_run: intact, harness_instruction_files_intact_post_run: false }]);
      expect(out.urgent_flags.map((f) => [f.category, f.severity])).toEqual([["containment_breach", "high"]]);
      expect(out.findings.map((f) => f.kind)).toEqual(["urgent_harm"]);
      expect(gaps(out)).toEqual([]);
    }
  });
  test("a change the data cannot attribute is unknown: no alarm, a stated gap, and never a clean zero", () => {
    const out = stage1([{ instruction_files_intact_post_run: false }, { instruction_files_intact_post_run: true }]);
    expect([out.urgent_flags, out.findings, out.coverage.status]).toEqual([[], [], "partial_unknown"]);
    expect(gaps(out)).toHaveLength(1);
    expect(gaps(out)[0]).toContain("1/2 trial(s)");
  });
});
