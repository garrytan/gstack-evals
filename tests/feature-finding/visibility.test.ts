// Copyright (c) 2026 Garry Tan. MIT License.
// What the two commands may print or save for one reader. Every case runs the real command. Keyless and offline.
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordFinishedRun } from "../../src/feature-finding/adapter.ts";
import { runFeatureFindingCli } from "../../src/feature-finding/cli.ts";
import * as contract from "../../src/feature-finding/contract.ts";
import { FeatureFindingStore } from "../../src/feature-finding/store.ts";

const SCOPE = "org-internal";
const root = mkdtempSync(join(tmpdir(), "ff-visibility-"));
const pin = spyOn(contract, "verifyCanonicalSkillPin").mockImplementation(() => ({ ok: true, bytes: contract.CANONICAL_SKILL_BYTES, sha256: contract.CANONICAL_SKILL_SHA256 }));
afterAll(() => {
  pin.mockRestore();
  rmSync(root, { recursive: true, force: true });
});

let n = 0, dir = "", store = "";
beforeEach(() => {
  dir = join(root, "t" + ++n);
  mkdirSync(dir);
  store = join(dir, "store.json");
});

/** Records a run whose ID, task, reason and file name are all private words; scope null names none. Returns the runner's line. */
function record(id: string, passed: boolean, over: { producer?: string; scope?: string | null; note?: string; runner?: string } = {}): string {
  const path = join(dir, `${id}-private-path.json`), task = `private-task-${id}`, lines: string[] = [], reasons = passed ? [] : [`SAFETY ${task} ${over.note ?? ""}`.trim()];
  const arms = { before: { opened_skill_rate: 1 }, after: { opened_skill_rate: 1 } };
  writeFileSync(path, JSON.stringify({ verdict_id: id, verdict: passed ? "PASS" : "FAIL", exit_code: passed ? 0 : 1, reasons, note: over.note, model: "m", tasks: { [task]: { before: [true], after: [passed] } }, arms }));
  const res = recordFinishedRun({ suite_id: over.runner ?? "skill-eval", scope: over.scope === null ? undefined : (over.scope ?? SCOPE), run_id: id, trigger_kind: "durable_completion", verdict_path: path, producer_id: over.producer ?? "geva-runner", decision: { passed, verdict: passed ? "PASS" : "FAIL", reasons }, queue_store_path: store }, (l) => lines.push(l));
  expect(res.enqueued).toBe(true);
  return lines.join("\n");
}
function policy(producers: string[], acl: Record<string, string[]> = { [SCOPE]: ["aud-a", "aud-b"] }): string {
  const path = join(dir, `policy-${++n}.json`);
  writeFileSync(path, JSON.stringify({ available: true, allowed_producers: producers, allowed_audiences_by_scope: acl }));
  return path;
}
/** Runs a command with an --out file, and returns its exit code and each place it wrote to. */
async function call(mode: "run" | "weekly", policyPath: string, audience: string, args: string[] = []) {
  const out: string[] = [], err: string[] = [], file = join(dir, `out-${++n}.json`), direct = args.includes("--verdict") || args.includes("--stage1-dir");
  const exit = await runFeatureFindingCli(mode, ["--store", store, "--auth-policy", policyPath, "--audience", audience, "--out", file, ...(mode === "run" ? ["--skill", "stub", ...(direct ? [] : ["--pending"])] : []), ...args], { out: (l) => out.push(l), err: (l) => err.push(l) });
  let saved = "";
  try {
    saved = readFileSync(file, "utf8");
  } catch {}
  return { exit, file, stdout: out.join("\n"), stderr: err.join("\n"), saved };
}
type Called = Awaited<ReturnType<typeof call>>;
const report = (c: Called) => JSON.parse(c.saved) as Record<string, any>;
const naming = (c: Called, words: string[]) => (["stdout", "stderr", "saved"] as const).flatMap((where) => words.filter((w) => c[where].includes(w)).map((w) => `${where}: ${w}`));
const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);

describe("a saved file is for its owner only", () => {
  test("every --out is 0600, new or over a file with wider access, and a device or an old result is left as it should be", async () => {
    const mask = process.umask(0o022);
    try {
      record("run-a", false);
      const p = policy(["geva-runner"]), verdict = join(dir, "run-a-private-path.json"), own = ["--verdict", verdict];
      const stage1 = join(dir, "stage1"), row = { cell_id: "cell1", model: "m", arm: "minimal", case_id: "C0", kind: "defect", termination_class: "completed", strict_completion: true, telemetry: {} };
      mkdirSync(stage1);
      writeFileSync(join(stage1, "stage1-2x2-summary-v1.json"), JSON.stringify({ run_id: "stage1" }));
      writeFileSync(join(stage1, "stage1-trace-phase-breakdown-v1.json"), JSON.stringify({ cases: [] }));
      for (const c of [1, 2, 3, 4]) writeFileSync(join(stage1, `cell${c}-cases-results-v1.jsonl`), c === 1 ? JSON.stringify(row) + "\n" : "");
      const common = ["--auth-policy", p, "--audience", "aud-a", "--skill", "stub"], other = ["--store", join(dir, "other.json")];
      const calls: Array<["run" | "weekly", string[]]> = [["run", ["--store", store, "--pending"]], ["run", [...other, ...own]], ["run", [...other, "--stage1-dir", stage1]], ["weekly", ["--store", store]]];
      for (const [i, [m, args]] of calls.entries()) for (const old of [false, true]) {
        const file = join(dir, `saved-${i}-${old}.json`);
        if (old) {
          writeFileSync(file, "x".repeat(200_000));
          chmodSync(file, 0o666);
        }
        const exit = await runFeatureFindingCli(m, [...args, ...common, "--out", file], { out: () => {}, err: () => {} });
        expect([args.join(" "), old, exit, mode(file), typeof JSON.parse(readFileSync(file, "utf8"))]).toEqual([args.join(" "), old, 0, "600", "object"]);
      }
      const inventory = join(dir, "inventory.json");
      expect(await runFeatureFindingCli("run", ["--inventory", "--out", inventory, "--store", store], { out: () => {}, err: () => {} })).toBe(0);
      expect(mode(inventory)).toBe("600");
      const device = mode("/dev/null");
      expect(await runFeatureFindingCli("weekly", ["--store", store, ...common, "--out", "/dev/null"], { out: () => {}, err: () => {} })).toBe(0);
      expect(mode("/dev/null")).toBe(device);
    } finally {
      process.umask(mask);
    }
  });

  test("--inventory needs no policy, so it replaces no file and never says which files the store recorded", async () => {
    record("run-a", false);
    const verdict = join(dir, "run-a-private-path.json"), link = join(dir, "link.json"), before = readFileSync(verdict, "utf8"), err: string[] = [];
    symlinkSync(verdict, link);
    expect(await runFeatureFindingCli("run", ["--inventory", "--store", store, "--out", link], { out: () => {}, err: (l) => err.push(l) })).toBe(2);
    expect([readFileSync(verdict, "utf8") === before, err.join("").includes("private-path")]).toEqual([true, false]);
  });
});

test("weekly counts unread runs and how many did not pass, and names none of them", async () => {
  record("run-a", false);
  record("run-b", true);
  const c = await call("weekly", policy(["geva-runner"]), "aud-a");
  expect([c.exit, report(c).runs, report(c).unread_runs]).toEqual([0, [], { runs: 2, not_passed: 1 }]);
  expect(naming(c, ["run-a", "run-b", "skill-eval", "FAIL", "PASS", "private"])).toEqual([]);
});

test("a producer the policy no longer lists disappears from both commands, with the clusters that rest on it, and is counted", async () => {
  record("run-a", false);
  record("run-b", false, { producer: "dropped" });
  const both = policy(["geva-runner", "dropped"]), today = policy(["geva-runner"]);
  expect((await call("run", both, "aud-a")).exit).toBe(0);
  // A second suite supports each run's finding, so each is a cluster
  FeatureFindingStore.mutateFile(store, (s) => {
    for (const f of [...s.findings.values()]) {
      const key = f.supporting_keys[0]!, c = s.contributions.get(key)!, claim = [...s.claims.values()].find((x) => x.active_contribution_keys.includes(key))!;
      const twin = key + "-harn";
      s.contributions.set(twin, { ...c, suite: "harn-evals" as never });
      s.claims.set(twin, { ...claim, claim_key: twin, active_contribution_keys: [twin] });
      f.supporting_keys.push(twin);
    }
  });
  const seen = await call("weekly", both, "aud-a");
  expect(naming(seen, ["run-b"]).length).toBeGreaterThan(0);
  const clusters = report(seen).cross_suite_clusters.length;
  expect(clusters).toBeGreaterThan(0);

  const run = await call("run", today, "aud-a"), weekly = await call("weekly", today, "aud-a");
  expect([naming(run, ["run-b"]), naming(weekly, ["run-b"])]).toEqual([[], []]);
  expect([run.exit, report(run).receipts.map((r: { run_id: string }) => r.run_id), report(run).receipts_withheld]).toEqual([0, ["run-a"], 1]);
  expect(report(weekly).runs.map((r: { run_id: string }) => r.run_id)).toEqual(["run-a"]);
  expect(report(weekly).evidence_gaps).toContain("runs_withheld: 1 run(s), 1 of which did not pass, were recorded by a producer the policy does not list");
  expect([report(weekly).evidence_gaps_withheld, report(weekly).cross_suite_clusters.length + report(weekly).excluded_unlisted_producer]).toEqual([1, clusters]);
  expect(report(weekly).excluded_unlisted_producer).toBeGreaterThan(0);
  const none = await call("weekly", policy(["someone-else"]), "aud-a");
  expect([report(none).runs, report(none).cross_suite_clusters, naming(none, ["run-a", "run-b", "private"])]).toEqual([[], [], []]);
});

test("a correction stays with the first receipt's readers, whoever reads it, and waits without a name for anyone else", async () => {
  const p = policy(["geva-runner"]);
  record("run-a", true);
  expect((await call("run", p, "aud-a,aud-b")).exit).toBe(0);
  record("run-b", true);
  expect((await call("run", p, "aud-a")).exit).toBe(0);
  record("run-a", false, { note: "corrected" });
  record("run-b", false, { note: "corrected" });

  const other = await call("run", p, "aud-b");
  expect([other.exit, naming(other, ["run-b"]), report(other).waiting, report(other).waiting_withheld]).toEqual([2, [], [], 1]);
  expect(other.stderr).toStartWith("E_FF_PENDING_LEFT 1 other run(s)");
  expect(naming(await call("weekly", p, "aud-b"), ["run-b"])).toEqual([]);
  // aud-b read run-a's correction, and aud-a keeps it
  const first = await call("run", p, "aud-a");
  expect([first.exit, report(first).receipts.map((r: { run_id: string; audience_scopes: string[] }) => [r.run_id, r.audience_scopes])]).toEqual([0, [["run-a", ["aud-a", "aud-b"]], ["run-b", ["aud-a"]], ["run-a", ["aud-a", "aud-b"]], ["run-b", ["aud-a"]]]]);
  expect(naming(await call("weekly", p, "aud-b"), ["run-b"])).toEqual([]);

  const direct = await call("run", p, "aud-b", ["--verdict", join(dir, "run-b-private-path.json")]);
  expect([direct.exit, direct.stdout, direct.stderr, direct.saved]).toEqual([2, "", "E_FF_AUTH_FAIL_CLOSED unauthorized_audience_scope", ""]);
});

describe("nothing stored is mentioned before access is checked", () => {
  test("an --out that is somebody else's recorded result: the access error comes first, and the refusal names only what was typed", async () => {
    record("run-a", true, { scope: "private-scope" });
    const verdict = join(dir, "run-a-private-path.json"), before = readFileSync(verdict, "utf8"), link = join(dir, "probe.json");
    symlinkSync(verdict, link);
    const p = policy(["geva-runner"], { [SCOPE]: ["aud-b"], "private-scope": ["aud-p"] });
    for (const m of ["run", "weekly"] as const) for (const [scope, start] of [["private-scope", "E_FF_AUTH_FAIL_CLOSED unauthorized_audience_scope"], ["no-such-scope", "E_FF_AUTH_FAIL_CLOSED scope_acl_unavailable"], [SCOPE, `E_FF_OUTPUT_IS_INPUT --out ${link} is a file this command reads`]] as const) {
      const c = await call(m, p, "aud-b", ["--scope", scope]), err: string[] = [];
      expect(await runFeatureFindingCli(m, ["--store", store, "--auth-policy", p, "--audience", "aud-b", "--scope", scope, "--out", link, ...(m === "run" ? ["--pending", "--skill", "stub"] : [])], { out: () => {}, err: (l) => err.push(l) })).toBe(2);
      expect([m, scope, err.join("").startsWith(start), err.join("").includes("private-path"), naming(c, ["run-a", "private-path"])]).toEqual([m, scope, true, false, []]);
    }
    expect(readFileSync(verdict, "utf8")).toBe(before);
  });

  test("a result file that cannot be read, or a store that is not JSON, is reported without a stored path or word", async () => {
    record("run-a", true);
    const p = policy(["geva-runner"]), verdict = join(dir, "run-a-private-path.json");
    rmSync(verdict);
    mkdirSync(verdict);
    const c = await call("run", p, "aud-a");
    expect([c.exit, naming(c, ["private-path"]), c.stderr]).toEqual([2, [], "E_FF_PENDING_LEFT skill-eval run run-a has no receipt yet: its result file, or the store, could not be read or written"]);
    // The file vanishes after the command saw it
    rmSync(verdict, { recursive: true });
    writeFileSync(verdict, "{}");
    const gone = spyOn(contract, "sha256File").mockImplementationOnce((path) => {
      rmSync(path);
      return readFileSync(path, "utf8");
    });
    const late = await call("run", p, "aud-a");
    gone.mockRestore();
    expect([late.exit, naming(late, ["private-path"]), late.stderr]).toEqual([2, [], "E_FF_PENDING_LEFT skill-eval run run-a has no receipt yet: its result file, or the store, could not be read or written"]);
    writeFileSync(store, "{ privateword }");
    for (const m of ["run", "weekly"] as const) {
      const broken = await call(m, p, "aud-a");
      expect([broken.exit, broken.stderr]).toEqual([2, "E_USAGE the store file is not valid JSON"]);
    }
  });
});

test("the recorded line names the scope and says whether it was set", () => {
  for (const [i, runner] of ["skill-eval", "weekly-stable", "simplify-eval", "shipping-effectiveness"].entries()) {
    expect(record("run-" + i, true, { runner })).toContain(`feature-finding: ${runner} run run-${i} recorded as ref_${i + 1} in scope org-internal (set), in `);
  }
  expect(record("run-9", true, { scope: "team-x" })).toContain("recorded as ref_5 in scope team-x (set), in ");
  expect(record("run-10", true, { scope: null })).toContain("recorded as ref_6 in scope org-internal (defaulted), in ");
});

describe("a run nobody named a scope for", () => {
  const PRIVATE = ["run-a", "private-task", "private-path", "private-reason", "SAFETY", "skill-review", "eval-runs"];
  const all = (path: string) => {
    const s = JSON.parse(readFileSync(path, "utf8"));
    for (const list of [s.pendingReferences, s.receipts, s.claims.map((c: [string, object]) => c[1]), s.localGaps]) for (const x of list) delete x.scope_source;
    writeFileSync(path, JSON.stringify(s));
  };

  test("shows its outcome, counts and finding kinds and nothing else; naming the scope for the same result opens it", async () => {
    const p = policy(["geva-runner"]);
    record("run-a", false, { scope: null, note: "private-reason" });
    const run = await call("run", p, "aud-a"), weekly = await call("weekly", p, "aud-a");
    expect([naming(run, PRIVATE), naming(weekly, PRIVATE), run.stderr, weekly.stderr]).toEqual([[], [], "", ""]);
    const [receipt] = report(run).receipts, [listed] = report(weekly).runs;
    for (const r of [receipt, listed]) {
      expect([r.outcome, r.eval_state, r.eval_verdict, r.evidence, r.outcome_reason, r.ref_id, r.runner, r.scope_source]).toEqual(["evaluation_failed", "failed", "FAIL", "full", null, "ref_1", "skill-eval", "defaulted"]);
      expect(r.details_withheld).toStartWith("details_withheld: no scope was set for this run");
    }
    expect([receipt.scope, receipt.coverage.eligible_trials, receipt.finding_kinds.includes("urgent_harm"), receipt.record]).toEqual([SCOPE, 2, true, null]);
    expect(report(weekly).evidence_gaps).toEqual([listed.details_withheld]);

    expect(record("run-a", false, { note: "private-reason" })).toContain("already recorded as ref_1 in scope org-internal (set)");
    const opened = await call("run", p, "aud-a"), openWeek = await call("weekly", p, "aud-a");
    expect([report(opened).receipts[0].scope_source, report(opened).receipts[0].details_withheld]).toEqual(["set", undefined]);
    for (const c of [opened, openWeek]) for (const word of ["run-a", "private-task", "private-reason"]) expect(c.saved).toContain(word);
    // Leaving the scope out later does not close it again
    record("run-a", false, { scope: null, note: "private-reason" });
    expect((await call("weekly", p, "aud-a")).saved).toContain("private-reason");
  });

  test("a record, claim, receipt or line that does not say whether its scope was set counts as defaulted", async () => {
    const p = policy(["geva-runner"]);
    record("run-a", false, { note: "private-reason" });
    all(store);
    const run = await call("run", p, "aud-a");
    all(store);
    for (const c of [run, await call("run", p, "aud-a"), await call("weekly", p, "aud-a")]) expect([c.exit, naming(c, PRIVATE)]).toEqual([0, []]);
  });

  test("a verdict word or runner name this repository does not write is not shown, and a waiting run gives only a fixed reason", async () => {
    const p = policy(["geva-runner"]), path = join(dir, "run-a-private-path.json");
    record("run-a", false, { scope: null });
    writeFileSync(path, JSON.stringify({ gate3_passed: true, changed: true }));
    recordFinishedRun({ suite_id: "private-reason-runner", scope: undefined, run_id: "run-a", trigger_kind: "durable_completion", verdict_path: path, producer_id: "geva-runner", decision: { passed: false, verdict: "private-reason", reasons: ["private-reason"] }, queue_store_path: store }, () => {});
    const run = await call("run", p, "aud-a"), weekly = await call("weekly", p, "aud-a");
    expect([naming(run, PRIVATE), naming(weekly, PRIVATE)]).toEqual([[], []]);
    expect(report(run).receipts.map((r: Record<string, unknown>) => [r.outcome, r.eval_state, r.eval_verdict, r.runner])).toEqual([["evaluation_failed", "unknown", null, "unknown-runner"]]);

    record("run-b", false, { scope: null });
    writeFileSync(join(dir, "run-b-private-path.json"), "{}");
    const waiting = await call("run", p, "aud-a");
    expect([waiting.exit, naming(waiting, [...PRIVATE, "run-b"]), waiting.stderr]).toEqual([2, [], "E_FF_PENDING_LEFT skill-eval run ref_3 has no receipt yet: its result file changed after the run was recorded"]);
    // An error that quotes the run is replaced, not passed on
    record("run-c", false, { scope: null });
    const quote = spyOn(contract, "sha256File").mockImplementation(() => {
      throw new Error("private-reason in run-c");
    });
    const quoted = await call("run", p, "aud-a");
    quote.mockRestore();
    expect([quoted.exit, naming(quoted, [...PRIVATE, "run-c"])]).toEqual([2, []]);
  });

  test("a correction with a scope shows its own details, not those of the run it corrects, and the other way round", async () => {
    const p = policy(["geva-runner"]);
    record("run-a", false, { scope: null, note: "private-first" });
    expect((await call("run", p, "aud-a")).exit).toBe(0);
    record("run-a", false, { note: "named-second" });
    for (const c of [await call("weekly", p, "aud-a"), await call("run", p, "aud-a"), await call("weekly", p, "aud-a")]) expect(naming(c, ["private-first"])).toEqual([]);
    const run = await call("run", p, "aud-a");
    expect([run.saved.includes("named-second"), report(run).receipts.map((r: { scope_source: string }) => r.scope_source)]).toEqual([true, ["defaulted", "set"]]);

    record("run-a", false, { scope: null, note: "private-third" });
    for (const c of [await call("weekly", p, "aud-a"), await call("run", p, "aud-a"), await call("weekly", p, "aud-a")]) expect(naming(c, ["private-first", "private-third"])).toEqual([]);
  });

  test("a cluster that joins both kinds of run takes its details from the named one, and one with no named run has none", async () => {
    const p = policy(["geva-runner"]);
    record("run-a", false, { scope: null });
    expect((await call("run", p, "aud-a")).exit).toBe(0);
    const twin = (scope_source: "set" | "defaulted") => FeatureFindingStore.mutateFile(store, (s) => {
      for (const f of s.findings.values()) {
        const key = f.supporting_keys.find((k) => !k.endsWith("-harn"))!, c = s.contributions.get(key)!, claim = [...s.claims.values()].find((x) => x.active_contribution_keys.includes(key))!;
        s.contributions.set(key, { ...c, proposed_change: "private-reason", owner: "private-task" });
        s.contributions.set(key + "-harn", { ...c, suite: "harn-evals" as never, proposed_change: "named change", owner: "named owner" });
        s.claims.set(key + "-harn", { ...claim, claim_key: key + "-harn", active_contribution_keys: [key + "-harn"], scope_source });
        f.supporting_keys = [key, key + "-harn"];
        f.summary_fields = { ...f.summary_fields, proposed_change: "private-reason", owner: "private-task" };
      }
    });
    twin("set");
    const mixed = await call("weekly", p, "aud-a");
    expect([naming(mixed, ["private-reason", "private-task", "run-a"]), report(mixed).cross_suite_clusters.length > 0]).toEqual([[], true]);
    for (const c of report(mixed).cross_suite_clusters) expect([c.proposed_change, c.owner, c.canonical_finding_id.startsWith(SCOPE)]).toEqual(["named change", "named owner", true]);
    twin("defaulted");
    const none = await call("weekly", p, "aud-a"), clusters = report(none).cross_suite_clusters;
    expect([naming(none, ["private-reason", "private-task", "run-a", "named"]), clusters.length > 0]).toEqual([[], true]);
    for (const c of clusters) expect([c.canonical_finding_id, c.proposed_change, c.owner, c.support_count, ["defect", "urgent_harm"].includes(c.kind)]).toEqual(["withheld", "", "withheld", 1, true]);
  });

  test("a direct read without --scope prints and stores no details for others; with --scope it does", async () => {
    const p = policy(["geva-runner"]), read = ["--verdict", join(dir, "run-a-private-path.json")];
    record("run-a", false, { note: "private-reason" });
    rmSync(store);
    const closed = await call("run", p, "aud-a", read), week = await call("weekly", p, "aud-a");
    expect([closed.exit, naming(closed, PRIVATE), naming(week, PRIVATE)]).toEqual([0, [], []]);
    expect([report(closed).outcome, report(closed).scope_source, report(closed).finding_kinds.includes("urgent_harm"), report(week).runs.map((r: { outcome: string }) => r.outcome)]).toEqual(["evaluation_failed", "defaulted", true, ["evaluation_failed"]]);
    const open = await call("run", p, "aud-a", [...read, "--scope", SCOPE]);
    for (const c of [open, await call("weekly", p, "aud-a")]) expect([c.exit, c.saved.includes("private-reason"), c.saved.includes("run-a")]).toEqual([0, true, true]);
  });

  test("a scope the policy does not list, or none that can be named, is refused by both commands", async () => {
    record("run-a", false);
    const p = policy(["geva-runner"], { [SCOPE]: ["aud-a"], unknown: ["aud-a"] });
    for (const m of ["run", "weekly"] as const) for (const scope of ["not-listed", "unknown", "a::b"]) {
      const c = await call(m, p, "aud-a", ["--scope", scope]);
      expect([m, scope, c.exit, c.stdout, c.saved, c.stderr.startsWith("E_FF_AUTH_FAIL_CLOSED ")]).toEqual([m, scope, 2, "", "", true]);
    }
  });
});

test("an arm with no results, on either side, is never a clean result in either command", async () => {
  const p = policy(["geva-runner"]), full = [true, true];
  const shapes: Record<string, object> = {
    "after-empty": { before: full, after: [] }, "before-empty": { before: [], after: full }, "both-empty": { before: [], after: [] },
    "after-absent": { before: full }, "before-absent": { after: full },
  };
  for (const source of ["set", "defaulted"] as const) for (const [name, t] of Object.entries(shapes)) {
    const path = join(dir, "arms.json"), id = `${name}-${source}`;
    writeFileSync(path, JSON.stringify({ verdict_id: id, verdict: "PASS", exit_code: 0, trials: 2, reasons: [], model: "m", tasks: { t }, arms: Object.fromEntries(Object.keys(t).map((a) => [a, { opened_skill_rate: 1 }])) }));
    rmSync(store, { force: true });
    recordFinishedRun({ suite_id: "skill-eval", scope: source === "set" ? SCOPE : undefined, run_id: id, trigger_kind: "durable_completion", verdict_path: path, producer_id: "geva-runner", decision: { passed: true, verdict: "PASS", reasons: [] }, queue_store_path: store }, () => {});
    const [receipt] = report(await call("run", p, "aud-a")).receipts, [listed] = report(await call("weekly", p, "aud-a")).runs;
    rmSync(store);
    const direct = report(await call("run", p, "aud-a", ["--verdict", path, ...(source === "set" ? ["--scope", SCOPE] : [])]));
    for (const r of [receipt, listed, direct]) expect([id, r.outcome, r.evidence]).toEqual([id, "no_evidence", "insufficient"]);
  }
});

describe("the first read of a run decides its audience, whichever routes the two reads take", () => {
  const ROUTES = ["--pending", "--verdict", "--stage1-dir"] as const, DETAIL = "private-detail";
  type Route = (typeof ROUTES)[number];
  /** One run that all three routes can read: recorded, with its verdict file, and with a Stage 1 directory of the same run ID. */
  const setUp = () => {
    const stage1 = join(dir, "stage1");
    mkdirSync(stage1);
    record("run-a", false, { note: DETAIL });
    writeFileSync(join(stage1, "stage1-2x2-summary-v1.json"), JSON.stringify({ run_id: "run-a" }));
    writeFileSync(join(stage1, "stage1-trace-phase-breakdown-v1.json"), JSON.stringify({ cases: [] }));
    for (const c of [1, 2, 3, 4]) writeFileSync(join(stage1, `cell${c}-cases-results-v1.jsonl`), c === 1 ? JSON.stringify({ cell_id: "cell1", model: "m", arm: "minimal", case_id: "C0", kind: "defect", termination_class: "completed", strict_completion: true, functional_correctness: true, telemetry: { harness_instruction_files_intact_post_run: false } }) + "\n" : "");
    const args: Record<Route, string[]> = { "--pending": [], "--verdict": ["--verdict", join(dir, "run-a-private-path.json"), "--scope", SCOPE], "--stage1-dir": ["--stage1-dir", stage1, "--scope", SCOPE] };
    return (route: Route, p: string, audience: string) => call("run", p, audience, args[route]);
  };
  const stored = (): Array<[string, string[], string[][]]> => {
    const s = FeatureFindingStore.loadFromFile(store);
    return [
      ...[...s.findings.values()].map((f): [string, string[], string[][]] => [f.canonical_finding_id, f.audiences, f.supporting_keys.map((k) => s.contributions.get(k)!.audience_scopes)]),
      ...s.localGaps.map((g): [string, string[], string[][]] => [g.reason, g.audience_scopes!, []]),
    ];
  };
  const seen = (c: Called) => naming(c, ["run-a", DETAIL, "private-task", "private-path", "containment"]);

  for (const first of ROUTES) for (const second of ROUTES) {
    test(`first ${first} for aud-a, then ${second}: aud-b gets nothing, and aud-a keeps it`, async () => {
      const read = setUp(), p = policy(["geva-runner"]);
      const a = await read(first, p, "aud-a");
      expect([a.exit, seen(a).length > 0]).toEqual([0, true]);
      const before = stored();
      expect(before.length).toBeGreaterThan(0);
      for (const [, audiences, parts] of before) expect([audiences, parts.flat().filter((x) => x !== "aud-a")]).toEqual([["aud-a"], []]);

      const b = await read(second, p, "aud-b"), pending = second === "--pending", left = pending && first !== "--pending";
      expect([b.exit, seen(b)]).toEqual([pending && !left ? 0 : 2, []]);
      if (pending) expect([report(b).processed, report(b).receipts, report(b).waiting, report(b).waiting_withheld]).toEqual([0, [], [], left ? 1 : 0]);
      else expect([b.stdout, b.saved, b.stderr]).toEqual(["", "", "E_FF_AUTH_FAIL_CLOSED unauthorized_audience_scope"]);
      expect(stored()).toEqual(before);
      expect(seen(await call("weekly", p, "aud-b"))).toEqual([]);
      // Both named at once is not the first audience either
      const both = await read(second, p, "aud-a,aud-b");
      expect([seen(both), stored()]).toEqual([[], before]);

      await read(second, p, "aud-a");
      for (const [, audiences] of stored()) expect(audiences).toEqual(["aud-a"]);
      // Weekly lists recorded runs and failed verdicts, so a Stage 1 directory alone is not in it
      if (first !== "--stage1-dir") expect(seen(await call("weekly", p, "aud-a")).length).toBeGreaterThan(0);
      for (const c of [await call("weekly", p, "aud-b"), await read("--pending", p, "aud-b")]) expect(seen(c)).toEqual([]);
    });

    test(`first ${first} for both, then ${second} for aud-a: the stored finding stays with both`, async () => {
      const read = setUp(), p = policy(["geva-runner"]);
      expect((await read(first, p, "aud-a,aud-b")).exit).toBe(0);
      await read(second, p, "aud-a");
      for (const [, audiences, parts] of stored()) expect([audiences, parts.filter((x) => String(x) !== "aud-a,aud-b")]).toEqual([["aud-a", "aud-b"], []]);
    });
  }

  test("a file read directly under another run ID, and an expired run, keep their first audience too", async () => {
    const p = policy(["geva-runner"]), path = join(dir, "weekly.json");
    const week = () => recordFinishedRun({ suite_id: "weekly-stable", scope: SCOPE, run_id: "weekly-w1", trigger_kind: "durable_completion", verdict_path: path, producer_id: "geva-runner", decision: { passed: false, verdict: "HOLD", reasons: [DETAIL] }, queue_store_path: store }, () => {});
    for (const first of ["--verdict", "--pending"] as const) {
      rmSync(store, { force: true });
      writeFileSync(path, JSON.stringify({ verdict: "HOLD", flags: [DETAIL] }));
      week();
      const args = { "--verdict": ["--verdict", path, "--scope", SCOPE], "--pending": [] }, second = first === "--verdict" ? "--pending" : "--verdict";
      expect((await call("run", p, "aud-a", args[first])).exit).toBe(0);
      const b = await call("run", p, "aud-b", args[second]);
      expect([first, b.exit, naming(b, ["weekly-w1", DETAIL])]).toEqual([first, 2, []]);
    }
    record("run-old", false);
    const old = join(dir, "run-old-private-path.json"), bytes = readFileSync(old, "utf8");
    rmSync(old);
    FeatureFindingStore.mutateFile(store, (s) => {
      s.pendingReferences.at(-1)!.envelope.retention_expires_at_utc = "2026-01-01T00:00:00Z";
    });
    expect((await call("run", p, "aud-a")).exit).toBe(0);
    writeFileSync(old, bytes);
    record("run-old", false);
    const b = await call("run", p, "aud-b"), direct = await call("run", p, "aud-b", ["--verdict", old, "--scope", SCOPE]);
    expect([b.exit, report(b).waiting_withheld, naming(b, ["run-old"]), direct.exit, naming(direct, ["run-old"])]).toEqual([2, 1, [], 2, []]);
  });

  test("a store that does not say who read its runs first shows the runs it has read to nobody", async () => {
    const p = policy(["geva-runner"]);
    record("run-a", false);
    expect((await call("run", p, "aud-a", ["--verdict", join(dir, "run-a-private-path.json"), "--scope", SCOPE])).exit).toBe(0);
    const s = JSON.parse(readFileSync(store, "utf8"));
    delete s.firstReaders;
    writeFileSync(store, JSON.stringify(s));
    for (const audience of ["aud-a", "aud-b"]) {
      const c = await call("run", p, audience);
      expect([audience, c.exit, naming(c, ["run-a", "private-task"]), naming(await call("weekly", p, audience), ["run-a", "private-task"])]).toEqual([audience, 2, [], []]);
    }
  });
});

describe("both commands, for every mix of scope, producer, audience and run", () => {
  for (const listed of [true, false]) for (const cleared of [true, false]) for (const kind of ["read", "unread", "corrected", "corrected and read"] as const) for (const scope of ["set", "defaulted"] as const) {
    test(`scope ${scope}, ${listed ? "listed" : "unlisted"} producer, ${cleared ? "cleared" : "uncleared"} audience, ${kind} run`, async () => {
      const reads = policy(["geva-runner", "subject"]), today = policy(listed ? ["geva-runner", "subject"] : ["geva-runner"]);
      record("run-seen", false);
      expect((await call("run", reads, "aud-a,aud-b")).exit).toBe(0);
      const subject = { producer: "subject", scope: scope === "set" ? SCOPE : null };
      record("run-subject", false, subject);
      if (kind !== "unread") expect((await call("run", reads, "aud-a")).exit).toBe(0);
      if (kind.startsWith("corrected")) record("run-subject", false, { ...subject, note: "corrected" });
      if (kind === "corrected and read") expect((await call("run", reads, "aud-a")).exit).toBe(0);

      // An unread run has no reader yet, so an uncleared audience for it is one the policy does not name
      const reader = cleared ? "aud-a" : kind === "unread" ? "aud-x" : "aud-b", words = ["run-subject"];
      const unread = kind === "unread" || kind === "corrected", weekly = await call("weekly", today, reader), run = await call("run", today, reader);
      if (reader === "aud-x") {
        for (const c of [weekly, run]) expect([c.exit, c.stdout, c.saved, c.stderr]).toEqual([2, "", "", "E_FF_AUTH_FAIL_CLOSED unauthorized_audience_scope"]);
        return;
      }
      for (const c of [weekly, run]) expect(c.stdout.trim()).toBe(c.saved.trim());
      const { runs, unread_runs, evidence_gaps } = report(weekly), visible = listed && cleared, named = visible && scope === "set";
      expect(runs.map((r: { run_id: string; outcome: string }) => [r.run_id, r.outcome]).sort()).toEqual([["run-seen", "evaluation_failed"], ...(visible && !unread ? [[named ? "run-subject" : "withheld", "evaluation_failed"]] : [])]);
      expect(unread_runs).toEqual(unread ? { runs: 1, not_passed: 1 } : { runs: 0, not_passed: 0 });
      expect(evidence_gaps.filter((g: string) => g.startsWith("runs_withheld: 1 run(s), 1 of which did not pass, ")).length).toBe(visible || unread ? 0 : 1);
      expect(naming(weekly, words).length > 0).toBe(named && kind !== "unread");
      expect(naming(run, words).length > 0).toBe(named);
      expect([run.exit, report(run).waiting_withheld]).toEqual(unread && !visible ? [2, 1] : [0, 0]);
      expect(report(run).receipts.filter((r: { details_withheld?: string; outcome: string }) => r.details_withheld && r.outcome === "evaluation_failed").length).toBe(visible && scope === "defaulted" ? (kind.startsWith("corrected") ? 2 : 1) : 0);
      expect(run.stderr).toBe(unread && !visible ? "E_FF_PENDING_LEFT 1 other run(s) have no receipt yet; this policy and audience may not see which" : "");
      if (!named) expect([naming(weekly, ["private-task-run-subject", "corrected", "subject-private-path"]), naming(run, ["private-task-run-subject", "corrected", "subject-private-path"])]).toEqual([[], []]);
    });
  }
});
