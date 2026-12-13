import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { parseArm } from "../../../lanes/review-noloss/contract.ts";
import type { Suite } from "../../../lanes/review-noloss/suite.ts";
import { REPO_ROOT } from "../../../src/cli.ts";
import { DEFAULT_POLICY, loadPolicy, type LoadedPolicy } from "../../../src/skill-eval/cli/policy.ts";
import type { HostRig } from "../../../src/skill-eval/cli/run-host.ts";
import { dirTreeSha256 } from "../../../src/trial/cache.ts";
import { removeTree } from "../../../src/trial/cleanup.ts";
import type { AgentOutcome } from "../../../src/trial/trial.ts";
import { reviewUnitsExit } from "../../../src/trial/review/cli.ts";
import { appendReviewJournal, ARM_ID, armId, JournalCorruptError, modelTag, readReviewJournal, readReviewJournalEntries, runReviewUnits, type PreparedUnit, type ReviewEntry, type ReviewRunInput } from "../../../src/trial/review/run.ts";
import { TOLD_SHA256, TOLD_TEMPLATE } from "../../../src/trial/review/told.ts";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { buildUnitRepo, unitTaskId } from "../../../src/trial/review/unit.ts";
import { GPT63_ASTRA_MODEL, GPT63_ASTRA_TRIAL_CATALOG_PATH, GPT63_ASTRA_TRIAL_CODEX_BIN } from "../../../src/adapters/codex/driver.ts";
import { createHash } from "node:crypto";
import type { HostDriverOptions } from "../../../src/adapters/host.ts";
import { git, tree } from "../../cli/helpers.ts";
import { harness, localSandbox } from "../../adapters/harness.ts";
import { sourceRepo } from "./helpers.ts";

const OPUS = "claude-opus-5-5";
const HAIKU = "claude-haiku-5-5";
const policy = loadPolicy(DEFAULT_POLICY) as LoadedPolicy;
const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
const roots: string[] = [];
afterAll(() => roots.forEach((r) => removeTree(r)));
const durable = () => {
  const dir = mkdtempSync(join(REPO_ROOT, ".review-units-test-"));
  roots.push(dir);
  return dir;
};
const files = (dir: string) => {
  const map = new Map<string, Buffer>();
  const walk = (d: string) => {
    for (const n of readdirSync(d)) statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : map.set(relative(dir, join(d, n)), readFileSync(join(d, n)));
  };
  walk(dir);
  return map;
};

describe("arm ids", () => {
  // Value: protects=every model in the default policy, the DeepSeek and particle rungs included, gets an arm id that fits contract v1 with each told arm; fails_when=a model tag keeps a provider prefix or grows past 24 characters.
  test("every policy model fits ARM_ID with each told arm", () => {
    for (const m of Object.keys(policy.policy.models)) for (const arm of ["none", "gstack", "pstack", "tstack"]) expect(armId(arm, m)).toMatch(ARM_ID);
    expect(modelTag("deepseek/deepseek-v4.1-flash-1017")).toBe("deepseek-v4-1-flash-1017");
    expect(modelTag("particle-ai/particle-1")).toBe("particle-1");
    expect(modelTag(OPUS)).toBe("opus");
    const long = modelTag("vendor/" + "x".repeat(40));
    expect(long).toHaveLength(24);
    expect(long).not.toBe(modelTag("vendor/" + "x".repeat(41)));
  });
});

describe("receipts sink", () => {
  // Value: protects=receipts copied to the sink survive the run; fails_when=a sink equal to the out dir, under <out>/arms, or a symlink into <out>/arms is accepted, so the run-level removal of <out>/arms wipes it before the copy; why_new=native adversarial pass at 21c444c on #93; seam=runReviewUnits, sinkOverlapProblem
  test("a sink that is the out dir or sits under its arms/ is refused before anything is removed", async () => {
    const out = durable();
    const kept = join(out, "arms", "keep", "receipt.json");
    mkdirSync(dirname(kept), { recursive: true });
    writeFileSync(kept, "{}");
    const link = join(durable(), "link");
    symlinkSync(join(out, "arms"), link);
    const input: ReviewRunInput = { host: "claude", suite: { id: "review-test", sha256: null }, units: [], arms: [{ name: "none", told: "none" }], models: [OPUS], passes: 1, parallel: 1, timeoutS: 120, cap: 0, runId: "review-sink", out, date: "2026-10-31", policy, keyBase: { image_digest: null, recipe: "test", host_version: null, adapter_sha256: "test", isolation: "process" }, journal: join(out, "journal.ndjson") };
    for (const sink of [out, join(out, "arms"), join(out, "arms", "keep"), join(link, "keep")]) {
      await expect(runReviewUnits({ ...input, env: { GSTACK_EVALS_EPHEMERAL: "1", GSTACK_EVALS_RECEIPTS: sink } }, {} as HostRig)).rejects.toThrow("E_USAGE: the receipts sink");
    }
    expect(existsSync(kept)).toBe(true);
  });
});

describe("review units in the run loop (keyless)", () => {
  // Value: protects=each review is a trial on its own proxy slot: findings files and cost.tsv with usd from the real journal, the voice admitted only in its cell, missing and malformed outputs counted apart (a malformed or incomplete pass stops its arm with a coverage gap, so it is never scored as an empty review; a missing block stays a flagged zero), resume reusing every cell with no spend, a changed key refused with E_CACHE_STALE, receipts copied to the sink, and arms that parse under contract v1; fails_when=any of those regress; why_new=GEVA-70 build step 2; seam=runReviewUnits on a test rig with the harness proxy; no_claim=Claude Code and the Docker rig, which the canary and the Docker tier cover
  test("findings, cost, voice, resume and a changed key", async () => {
    const h = harness(() => [{ type: "text", text: "ok" }]);
    roots.push(h.dir);
    const s = sourceRepo();
    const unit = { id: "garrytan/gstack#7@" + s.head.slice(0, 12), repo: "garrytan/gstack", pr: 7, head: s.head, base: s.base };
    const repoDir = join(mkdtempSync(join(tmpdir(), "gse-rununit-")), "repo");
    roots.push(repoDir);
    const repo = buildUnitRepo({ unit, source: s.root, dest: repoDir });
    const prepared: PreparedUnit = { unit, task: unitTaskId(unit), base_branch: repo.base_branch, merge_base: repo.merge_base, tree: repoDir, tree_sha256: dirTreeSha256(repoDir), instructions: repo.instructions };
    const slots = new Map<string, { arm: string; model: string }>();
    const prompts: string[] = [];
    const output: Record<string, string> = { ["gstack " + OPUS]: fixture("gstack.md"), ["gstack " + HAIKU]: fixture("empty.md"), ["none " + OPUS]: fixture("malformed-bad-json.md"), ["none " + HAIKU]: fixture("missing.md") };
    const post = (base: string, token: string, route: string, body: unknown) => fetch(base + route, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", authorization: "Bearer " + token }, body: JSON.stringify(body) });
    const rig: HostRig = {
      baseUrl: h.baseUrl, network: null, imageDigest: null,
      bind: async (request) => {
        const b = h.proxy.bind(request);
        slots.set(b.slot, { arm: request.cell.arm, model: request.cell.model });
        return b;
      },
      finalize: (m) => h.proxy.finalize(m),
      arms: { none: { tree_sha256: "none-tree", skill: null, gstack: null, plugins: [] }, gstack: { tree_sha256: "gstack-tree", skill: null, gstack: null, plugins: [] } },
      cells: { gstack: { [OPUS]: { cell: { model: OPUS, voice: "gpt-6.1-sol" }, layer: null, gstack_config: { codex_reviews: "enabled" }, codex: { model: "gpt-6.1-sol" }, tree_sha256: "gstack-opus" }, [HAIKU]: { cell: { model: HAIKU, voice: null }, layer: null, gstack_config: { codex_reviews: "disabled" }, codex: null, tree_sha256: "gstack-haiku" } } },
      sandbox: () => localSandbox(() => {}),
      judgeSandbox: () => localSandbox(() => {}),
      egress: () => ({ open: false, detail: "test rig" }),
      close: async () => ({ committed: 0, unknown: 0, lease_id: null }),
      recovery: null,
      driver: (o) => ({
        async run(session, task): Promise<AgentOutcome> {
          const cell = slots.get(o.proxy.slot)!;
          prompts.push(task.prompt);
          const base = o.proxy.baseUrl + "/" + o.proxy.slot;
          const main = await post(base + "/anthropic", o.proxy.token, "/v1/messages", { model: o.model, max_tokens: 64, messages: [{ role: "user", content: task.prompt }] });
          await main.text();
          if (cell.arm === "gstack") (await post(base + "/openai", o.proxy.token, "/v1/responses", { model: "gpt-6.1-sol", input: "second opinion", max_output_tokens: 64 })).text();
          const config = session.exec('cat "$GSTACK_STATE_ROOT/config.yaml"', 10_000).stdout;
          if (cell.arm === "gstack" && !config.includes("codex_reviews: " + (o.codex ? "enabled" : "disabled"))) throw new Error("the cell's gstack config did not reach the state root");
          return { turns: ["working", output[cell.arm + " " + cell.model]!], termination: { kind: "completed" }, opened: null, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: 2, loaded_bytes: null };
        },
      }),
    };
    const out = durable();
    const sink = durable();
    const input: ReviewRunInput = { host: "claude", suite: { id: "review-test", sha256: null }, units: [prepared], arms: [{ name: "none", told: "none" }, { name: "gstack", told: "gstack" }], models: [OPUS, HAIKU], passes: 1, parallel: 2, timeoutS: 120, cap: 50_000_000, runId: "review-run", out, date: "2026-10-30", policy, keyBase: { image_digest: null, recipe: "test", host_version: null, adapter_sha256: "test", isolation: "process" }, journal: join(h.dir, "journal.ndjson"), env: { GSTACK_EVALS_EPHEMERAL: "1", GSTACK_EVALS_RECEIPTS: sink } };
    writeFileSync(join(out, "run.json"), JSON.stringify({ run_id: input.runId, max_turns: 60, session_kind: null }) + "\n");
    try {
      const first = await runReviewUnits(input, rig);
      const gapStop = [{ code: "E_COVERAGE_GAP" as const, message: expect.stringMatching(new RegExp("^arm none-opus stopped with 1 coverage gap, so it gets no verdict: " + unit.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + " pass 1: malformed, ")) }];
      expect(first.stops).toEqual(gapStop);
      expect(first.spent).toBeGreaterThan(0);
      expect(prompts.filter((p) => p.startsWith("/review Review the changes on this branch against the base branch main")).length).toBe(2);
      expect(first.outcomes).toEqual({ "none-opus": { findings: 0, empty: 0, missing: 0, malformed: 1, incomplete: 0, not_run: 0 }, "none-haiku": { findings: 0, empty: 0, missing: 1, malformed: 0, incomplete: 0, not_run: 0 }, "gstack-opus": { findings: 1, empty: 0, missing: 0, malformed: 0, incomplete: 0, not_run: 0 }, "gstack-haiku": { findings: 0, empty: 1, missing: 0, malformed: 0, incomplete: 0, not_run: 0 } });
      const file = "findings/garrytan__gstack#7@" + s.head.slice(0, 12) + ".jsonl";
      const findings = readFileSync(join(out, "arms", "gstack-opus", file), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(findings.map((f) => [f.severity, f.path, f.line, f.pass, f.id])).toEqual([["CRITICAL", "src/parse.ts", 17, 1, "p1-1"], ["INFORMATIONAL", "README.md", null, 1, "p1-2"]]);
      expect(readFileSync(join(out, "arms", "none-opus", file), "utf8")).toBe("");
      const cost = (arm: string) => readFileSync(join(out, "arms", arm, "cost.tsv"), "utf8").trim().split("\n").slice(1).map((l) => l.split("\t"));
      const opus = cost("gstack-opus");
      expect(opus.map((r) => r[1])).toEqual(["all", "voice"]);
      expect(Number(opus[0]![9])).toBeGreaterThan(0);
      expect(opus[0]![11]).toBe("proxy-journal");
      expect(opus[1]!.slice(12, 15)).toEqual(["1", "", "0"]);
      expect(Number(opus[1]![9])).toBeGreaterThan(0);
      const haiku = cost("gstack-haiku");
      expect(haiku.length).toBe(1);
      expect(haiku[0]!.slice(12, 15)).toEqual(["1", "1", "0"]);
      expect(Number(haiku[0]![9])).toBeGreaterThan(0);
      const refusals = readFileSync(join(out, "refusals.tsv"), "utf8");
      expect(refusals).toContain("gstack-haiku\tgstack\t" + HAIKU + "\t1\t1\t1\t0.5000\tyes");
      expect(readFileSync(join(out, "parses.tsv"), "utf8")).toContain("none-opus\tnone\t" + OPUS + "\t" + unit.id + "\t1\tmalformed\t\t");
      const units = JSON.parse(readFileSync(join(out, "units.json"), "utf8"));
      expect(units.units[0]).toMatchObject({ id: unit.id, task: unitTaskId(unit), merge_base: s.mergeBase, base_branch: "main", tree_sha256: prepared.tree_sha256 });
      const suite = { schema_version: 1, id: "review-test", title: "t", kind: "noloss", units: [{ ...unit, cluster: "garrytan/gstack#7", group: null, blockers: [] }] } as unknown as Suite;
      for (const id of ["none-opus", "none-haiku", "gstack-opus", "gstack-haiku"]) expect(() => parseArm(files(join(out, "arms", id)), suite)).not.toThrow();
      const malformed = JSON.parse(readFileSync(join(out, "arms", "none-opus", "arm.json"), "utf8"));
      expect(malformed.status).toBe("stopped");
      expect(malformed.coverage_gaps).toEqual([expect.stringMatching(new RegExp("^" + unit.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + " pass 1: malformed, "))]);
      expect(JSON.parse(readFileSync(join(out, "arms", "none-haiku", "arm.json"), "utf8"))).toMatchObject({ status: "complete" });
      expect(JSON.parse(readFileSync(join(out, "arms", "none-haiku", "arm.json"), "utf8")).coverage_gaps).toBeUndefined();
      expect(JSON.parse(readFileSync(join(out, "arms", "gstack-opus", "arm.json"), "utf8"))).toMatchObject({ id: "gstack-opus", passes: 1, status: "complete", models: [{ role: "driver", model: OPUS }, { role: "voice", model: "gpt-6.1-sol" }], cell_tree_sha256: "gstack-opus" });
      expect(existsSync(join(sink, "arms", "gstack-opus", "cost.tsv"))).toBe(true);
      expect(existsSync(join(sink, "cells.ndjson"))).toBe(true);
      expect(readFileSync(join(sink, "run.json"), "utf8")).toBe(readFileSync(join(out, "run.json"), "utf8"));

      const calls = h.upstream.length;
      mkdirSync(join(out, "arms", "none-particle-ai-particle-1"), { recursive: true });
      const again = await runReviewUnits({ ...input, reuse: readReviewJournal(out), env: {} }, rig);
      expect(existsSync(join(out, "arms", "none-particle-ai-particle-1"))).toBe(false);
      expect(again.stops).toEqual(gapStop);
      expect(again.spent).toBe(0);
      expect(h.upstream.length).toBe(calls);
      expect(readFileSync(join(out, "arms", "gstack-opus", file), "utf8").trim().split("\n").length).toBe(2);
      expect(cost("gstack-opus")).toEqual(opus);

      const changed = await runReviewUnits({ ...input, units: [{ ...prepared, tree_sha256: "0".repeat(64) }], reuse: readReviewJournal(out), env: {} }, rig);
      expect(changed.stale.length).toBe(4);
      expect(changed.stops.every((x) => x.code === "E_CACHE_STALE")).toBe(true);
      expect(changed.stale[0]!.message).toContain("fixture_tree");
      expect(changed.spent).toBe(0);
      expect(h.upstream.length).toBe(calls);

      const volatile = await runReviewUnits({ ...input, out: join(tmpdir(), "gse-review-volatile"), env: {} }, rig);
      expect(volatile.stops.map((x) => x.code)).toEqual(["E_RECEIPTS_VOLATILE"]);
    } finally {
      h.proxy.stop();
    }
  }, 120_000);
});

// Value: protects=GEVA-109's per-arm settings in the run loop: an arm's told prefix override reaches its prompt and arm.json's told block with its sha256, an arm without one keeps today's told block and prompt byte for byte, and the system prompt, turn cap and session kind reach the driver and arm.json; fails_when=an override leaks into another arm, the default told block changes, or a setting never reaches the driver; why_new=GEVA-108 and R2; seam=runReviewUnits' taskOf, session and arm.json
describe("GEVA-109: per-arm told prefix and system prompt in the run loop (keyless)", () => {
  test("the override arm records its prefix and digest; the default arm is unchanged", async () => {
    const R2 = "/review Run the full review procedure: dispatch the Review Army specialists your plan selects and run the adversarial pass. Do not make Fix-First edits; report findings only. Writes to gstack's own state (its learnings, timeline and review log) are allowed.";
    const h = harness(() => [{ type: "text", text: "ok" }]);
    roots.push(h.dir);
    const s = sourceRepo();
    const unit = { id: "garrytan/gstack#7@" + s.head.slice(0, 12), repo: "garrytan/gstack", pr: 7, head: s.head, base: s.base };
    const repoDir = join(mkdtempSync(join(tmpdir(), "gse-rununit-")), "repo");
    roots.push(repoDir);
    const repo = buildUnitRepo({ unit, source: s.root, dest: repoDir });
    const prepared: PreparedUnit = { unit, task: unitTaskId(unit), base_branch: repo.base_branch, merge_base: repo.merge_base, tree: repoDir, tree_sha256: dirTreeSha256(repoDir), instructions: repo.instructions };
    const seen: { arm: string; prompt: string; o: HostDriverOptions }[] = [];
    const slots = new Map<string, string>();
    const rig: HostRig = {
      baseUrl: h.baseUrl, network: null, imageDigest: null,
      bind: async (request) => {
        const b = h.proxy.bind(request);
        slots.set(b.slot, request.cell.arm);
        return b;
      },
      finalize: (m) => h.proxy.finalize(m),
      arms: { gstack: { tree_sha256: "gstack-tree", skill: null, gstack: null, plugins: [] }, r2: { tree_sha256: "gstack-tree", skill: null, gstack: null, plugins: [] } },
      sandbox: () => localSandbox(() => {}),
      judgeSandbox: () => localSandbox(() => {}),
      egress: () => ({ open: false, detail: "test rig" }),
      close: async () => ({ committed: 0, unknown: 0, lease_id: null }),
      recovery: null,
      driver: (o) => ({
        async run(_session, task): Promise<AgentOutcome> {
          seen.push({ arm: slots.get(o.proxy.slot)!, prompt: task.prompt, o });
          return { turns: [fixture("gstack.md")], termination: { kind: "completed" }, opened: null, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: 1, loaded_bytes: null };
        },
      }),
    };
    const out = durable();
    const input: ReviewRunInput = { host: "claude", suite: { id: "review-test", sha256: null }, units: [prepared], arms: [{ name: "gstack", told: "gstack" }, { name: "r2", told: "gstack", toldPrefix: R2, systemPrompt: "claude-code-preset" }], models: [OPUS], passes: 1, parallel: 1, timeoutS: 120, cap: 50_000_000, runId: "review-geva109", out, date: "2026-11-01", policy, keyBase: { image_digest: null, recipe: "test", host_version: null, adapter_sha256: "test", isolation: "process" }, journal: null, maxTurns: 80, sessionKind: "unattended", env: {} };
    await runReviewUnits(input, rig);
    const by = (arm: string) => seen.find((x) => x.arm === arm)!;
    const text = TOLD_TEMPLATE.replaceAll("{base}", "main");
    expect([by("gstack").prompt, by("r2").prompt]).toEqual(["/review " + text, R2 + " " + text]);
    expect([by("gstack").o.systemPrompt, by("r2").o.systemPrompt, by("r2").o.maxTurns, by("gstack").o.sessionKind]).toEqual([undefined, "claude-code-preset", 80, "unattended"]);
    const arm = (id: string) => JSON.parse(readFileSync(join(out, "arms", id, "arm.json"), "utf8"));
    expect(arm("gstack-opus").told).toEqual({ arm: "gstack", prefix: "/review", template_sha256: TOLD_SHA256 });
    expect(JSON.stringify(arm("gstack-opus").told)).toBe(JSON.stringify({ arm: "gstack", prefix: "/review", template_sha256: TOLD_SHA256 }));
    expect(arm("r2-opus").told).toEqual({ arm: "gstack", prefix: R2, prefix_sha256: createHash("sha256").update(R2).digest("hex"), template_sha256: TOLD_SHA256 });
    expect([arm("gstack-opus").arm_provenance.system_prompt, arm("r2-opus").arm_provenance.system_prompt]).toEqual(["sdk-default", "claude-code-preset"]);
  }, 120_000);

  test("allowCoverageGaps records coverage_gaps in arm.json without pushing E_COVERAGE_GAP to stops, while default still stops (GST-4361)", async () => {
    const h = harness(() => [{ type: "text", text: "ok" }]);
    roots.push(h.dir);
    const s = sourceRepo();
    const unit = { id: "garrytan/gstack#7@" + s.head.slice(0, 12), repo: "garrytan/gstack", pr: 7, head: s.head, base: s.base };
    const repoDir = join(mkdtempSync(join(tmpdir(), "gse-gapunit-")), "repo");
    roots.push(repoDir);
    const repo = buildUnitRepo({ unit, source: s.root, dest: repoDir });
    const prepared: PreparedUnit = { unit, task: unitTaskId(unit), base_branch: repo.base_branch, merge_base: repo.merge_base, tree: repoDir, tree_sha256: dirTreeSha256(repoDir), instructions: repo.instructions };
    const rig: HostRig = {
      baseUrl: h.baseUrl, network: null, imageDigest: null,
      bind: async (request) => h.proxy.bind(request),
      finalize: (m) => h.proxy.finalize(m),
      arms: { none: { tree_sha256: "none-tree", skill: null, gstack: null, plugins: [] } },
      sandbox: () => localSandbox(() => {}),
      judgeSandbox: () => localSandbox(() => {}),
      egress: () => ({ open: false, detail: "test rig" }),
      close: async () => ({ committed: 0, unknown: 0, lease_id: null }),
      recovery: null,
      driver: () => ({
        async run(): Promise<AgentOutcome> {
          return { turns: [], termination: { kind: "timeout" }, opened: false, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: 0, loaded_bytes: null };
        },
      }),
    };
    try {
      const baseInput = (out: string): ReviewRunInput => ({ host: "claude", suite: { id: "review-test", sha256: null }, units: [prepared], arms: [{ name: "none", told: "none" }], models: [OPUS], passes: 1, parallel: 1, timeoutS: 120, cap: 50_000_000, runId: "review-gap", out, date: "2026-11-30", policy, keyBase: { image_digest: null, recipe: "test", host_version: null, adapter_sha256: "test", isolation: "process" }, journal: null, env: {} });
      const strictOut = durable();
      const strict = await runReviewUnits(baseInput(strictOut), rig);
      expect(strict.stops.map((x) => x.code)).toEqual(["E_COVERAGE_GAP"]);
      expect(reviewUnitsExit(strict, true)).toBe(2);
      const allowedOut = durable();
      const logs: string[] = [];
      const allowed = await runReviewUnits({ ...baseInput(allowedOut), allowCoverageGaps: true }, rig, (line) => logs.push(line));
      expect(allowed.stops).toEqual([]);
      expect(reviewUnitsExit(allowed, true)).toBe(0);
      expect(logs.some((l) => l.startsWith("GAPS none-opus:"))).toBe(true);
      const armJson = JSON.parse(readFileSync(join(allowedOut, "arms", "none-opus", "arm.json"), "utf8"));
      expect(armJson.status).toBe("stopped");
      expect(armJson.coverage_gaps).toHaveLength(1);
    } finally {
      h.proxy.stop();
    }
  }, 120_000);

  test("review-units sessions inject GSTACK_EVAL_SUBJECT=1 and seed auto_escalate: off, and refuse falsy driver overrides", async () => {
    const h = harness(() => [{ type: "text", text: "ok" }]);
    roots.push(h.dir);
    const s = sourceRepo();
    const unit = { id: "garrytan/gstack#7@" + s.head.slice(0, 12), repo: "garrytan/gstack", pr: 7, head: s.head, base: s.base };
    const repoDir = join(mkdtempSync(join(tmpdir(), "gse-immunit-")), "repo");
    roots.push(repoDir);
    const repo = buildUnitRepo({ unit, source: s.root, dest: repoDir });
    const prepared: PreparedUnit = { unit, task: unitTaskId(unit), base_branch: repo.base_branch, merge_base: repo.merge_base, tree: repoDir, tree_sha256: dirTreeSha256(repoDir), instructions: repo.instructions };
    const seenEnvs: Record<string, string>[] = [];
    const seenConfigs: string[] = [];
    const makeRig = (overrideEnv?: Record<string, string>): HostRig => ({
      baseUrl: h.baseUrl, network: null, imageDigest: null,
      bind: async (request) => h.proxy.bind(request),
      finalize: (m) => h.proxy.finalize(m),
      arms: { gstack: { tree_sha256: "gstack-tree", skill: null, gstack: null, plugins: [] } },
      sandbox: () => {
        const inner = localSandbox(() => {});
        return {
          ...inner,
          agent: (taskId, opts) => {
            seenEnvs.push({ ...opts.env });
            seenConfigs.push(readFileSync(join(opts.work, ".gstack-home", "config.yaml"), "utf8"));
            return inner.agent(taskId, opts);
          },
        };
      },
      judgeSandbox: () => localSandbox(() => {}),
      egress: () => ({ open: false, detail: "test rig" }),
      close: async () => ({ committed: 0, unknown: 0, lease_id: null }),
      recovery: null,
      driver: () => ({
        ...(overrideEnv ? { env: overrideEnv } : {}),
        async run(): Promise<AgentOutcome> {
          return { turns: [fixture("gstack.md")], termination: { kind: "completed" }, opened: null, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: 1, loaded_bytes: null };
        },
      }),
    });
    try {
      const okOut = durable();
      await runReviewUnits({ host: "claude", suite: { id: "review-test", sha256: null }, units: [prepared], arms: [{ name: "gstack", told: "gstack" }], models: [OPUS], passes: 1, parallel: 1, timeoutS: 120, cap: 50_000_000, runId: "review-imm-ok", out: okOut, date: "2026-12-02", policy, keyBase: { image_digest: null, recipe: "test", host_version: null, adapter_sha256: "test", isolation: "process" }, journal: null, env: {} }, makeRig());
      expect(seenEnvs).toHaveLength(1);
      expect(seenEnvs[0]!.GSTACK_EVAL_SUBJECT).toBe("1");
      expect(seenConfigs[0]).toContain("auto_escalate: off\n");

      const badOut = durable();
      const bad = await runReviewUnits({ host: "claude", suite: { id: "review-test", sha256: null }, units: [prepared], arms: [{ name: "gstack", told: "gstack" }], models: [OPUS], passes: 1, parallel: 1, timeoutS: 120, cap: 50_000_000, runId: "review-imm-bad", out: badOut, date: "2026-12-02", policy, keyBase: { image_digest: null, recipe: "test", host_version: null, adapter_sha256: "test", isolation: "process" }, journal: null, env: {} }, makeRig({ GSTACK_EVAL_SUBJECT: "0" }));
      expect(seenEnvs).toHaveLength(1);
      expect(bad.outcomes["gstack-opus"]?.incomplete).toBe(1);
      const badJournal = readReviewJournal(badOut);
      expect([...badJournal.values()][0]!.record.termination).toEqual({ kind: "missing", code: "E_TASKS_INVALID" });
    } finally {
      h.proxy.stop();
    }
  }, 120_000);

  test("Codex review-units isolates plain none arm (project_doc_max_bytes=0 + untouched instruction strip), leaves gstack arm intact, and enforces --allowance 8.00 against cap", async () => {
    const h = harness(() => [{ type: "text", text: "ok" }]);
    roots.push(h.dir);

    const makeUnit = (pr: number, touchAgents: boolean): PreparedUnit => {
      const root = tree({
        "src/app.ts": "export const v = 1;\n",
        "AGENTS.md": "# Repo agents\n",
        "CLAUDE.md": "# Repo claude\n",
        ".claude/settings.json": "{}\n",
        ".agents/skills/gstack-review/SKILL.md": "# Skill\n",
      });
      roots.push(root);
      spawnSync("git", ["-C", root, "init", "-q", "-b", "main"]);
      git(root, "config", "user.email", "eval@example.com");
      git(root, "config", "user.name", "eval");
      git(root, "add", "-A");
      git(root, "commit", "-q", "-m", "base");
      const base = git(root, "rev-parse", "HEAD");
      git(root, "checkout", "-q", "-b", "pr-" + pr);
      writeFileSync(join(root, "src/app.ts"), "export const v = " + pr + ";\n");
      if (touchAgents) writeFileSync(join(root, "AGENTS.md"), "# Modified in PR\n");
      git(root, "add", "-A");
      git(root, "commit", "-q", "-m", "pr");
      const head = git(root, "rev-parse", "HEAD");
      git(root, "checkout", "-q", "main");
      const unit = { id: "garrytan/gstack#" + pr + "@" + head.slice(0, 12), repo: "garrytan/gstack", pr, head, base };
      const repoDir = join(mkdtempSync(join(tmpdir(), "gse-cxunit-")), "repo");
      roots.push(repoDir);
      const repo = buildUnitRepo({ unit, source: root, dest: repoDir });
      return { unit, task: unitTaskId(unit), base_branch: repo.base_branch, merge_base: repo.merge_base, tree: repoDir, tree_sha256: dirTreeSha256(repoDir), instructions: repo.instructions };
    };

    const uUntouched = makeUnit(101, false);
    const uTouched = makeUnit(102, true);
    const codexArms = {
      bin: GPT63_ASTRA_TRIAL_CODEX_BIN,
      sha256: "a".repeat(64),
      arms: {
        "astra-review": { effort: "high", hook_trust: true, settings: { model_catalog_json: GPT63_ASTRA_TRIAL_CATALOG_PATH }, gstack_config: {}, switches: [], install: null, told_prefix: "$review" },
        "astra-none": { effort: "high", hook_trust: false, settings: { model_catalog_json: GPT63_ASTRA_TRIAL_CATALOG_PATH }, gstack_config: {}, switches: [], install: null, told_prefix: null },
      },
    };

    const seenBindAllowances: Array<{ arm: string; allowance: number | undefined }> = [];
    const seenDriverOpts: Array<{ arm: string; disableProjectDocs: boolean | undefined }> = [];
    const seenWorkState: Array<{ arm: string; task: string; hasAgents: boolean; hasClaude: boolean; hasClaudeDir: boolean; hasAgentsDir: boolean; clean: boolean }> = [];
    const slots = new Map<string, string>();
    const captureArgvs: string[][] = [];

    const rig: HostRig = {
      baseUrl: h.baseUrl, network: null, imageDigest: null,
      bind: async (request) => {
        const b = h.proxy.bind(request);
        slots.set(b.slot, request.cell.arm);
        seenBindAllowances.push({ arm: request.cell.arm, allowance: request.allowance_micros });
        return b;
      },
      finalize: (m) => h.proxy.finalize(m),
      arms: {
        "astra-review": { tree_sha256: "rev-tree", skill: null, gstack: null, plugins: [] },
        "astra-none": { tree_sha256: "none-tree", skill: null, gstack: null, plugins: [] },
      },
      sandbox: (armName) => {
        const inner = localSandbox(() => {});
        return {
          ...inner,
          agent: (taskId, opts) => {
            if (taskId === "capture") {
              return {
                exec() { throw new Error("unexpected exec"); },
                spawn(argv: string[]) {
                  captureArgvs.push([...argv]);
                  const proc = new EventEmitter() as any;
                  const out = new PassThrough();
                  const err = new PassThrough();
                  const inp = new PassThrough();
                  proc.stdout = out; proc.stderr = err; proc.stdin = inp;
                  proc.kill = () => true;
                  queueMicrotask(() => { out.write("captured-" + armName + "\n"); out.end(); err.end(); proc.emit("close", 0, null); });
                  return proc;
                },
                stop() {},
              };
            }
            seenWorkState.push({
              arm: armName,
              task: taskId,
              hasAgents: existsSync(join(opts.work, "AGENTS.md")),
              hasClaude: existsSync(join(opts.work, "CLAUDE.md")),
              hasClaudeDir: existsSync(join(opts.work, ".claude")),
              hasAgentsDir: existsSync(join(opts.work, ".agents")),
              clean: git(opts.work, "status", "--porcelain") === "",
            });
            return inner.agent(taskId, opts);
          },
        };
      },
      judgeSandbox: () => localSandbox(() => {}),
      egress: () => ({ open: false, detail: "test rig" }),
      close: async () => ({ committed: 0, unknown: 0, lease_id: null }),
      recovery: null,
      driver: (o) => ({
        async run(): Promise<AgentOutcome> {
          seenDriverOpts.push({ arm: slots.get(o.proxy.slot)!, disableProjectDocs: o.codexSession?.disableProjectDocs });
          return { turns: [fixture("empty.md")], termination: { kind: "completed" }, opened: null, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: 1, loaded_bytes: null };
        },
      }),
    };

    try {
      const out = durable();
      const baseInput: ReviewRunInput = {
        host: "codex",
        codex: codexArms,
        suite: { id: "review-codex-test", sha256: null },
        units: [uUntouched, uTouched],
        arms: [{ name: "astra-review", told: "gstack", toldPrefix: "$review" }, { name: "astra-none", told: "none" }],
        models: [GPT63_ASTRA_MODEL],
        passes: 1,
        parallel: 2,
        timeoutS: 120,
        allowanceMicros: 8_000_000,
        cap: 24_000_000,
        runId: "review-codex-plain-fix",
        out,
        date: "2026-12-12",
        policy,
        keyBase: { image_digest: null, recipe: "test", host_version: null, adapter_sha256: "test", isolation: "process" },
        journal: null,
        env: {},
      };

      const res = await runReviewUnits(baseInput, rig);
      expect(res.stops).toEqual([]);
      expect(seenBindAllowances).toHaveLength(4);
      expect(seenBindAllowances.every((b) => b.allowance === 8_000_000)).toBe(true);
      const noneOpts = seenDriverOpts.filter((d) => d.arm === "astra-none");
      const revOpts = seenDriverOpts.filter((d) => d.arm === "astra-review");
      expect(noneOpts).toHaveLength(2);
      expect(revOpts).toHaveLength(2);
      expect(noneOpts.every((d) => d.disableProjectDocs === true)).toBe(true);
      expect(revOpts.every((d) => d.disableProjectDocs === undefined)).toBe(true);

      // Keyless captures record project_doc_max_bytes=0 only on astra-none
      const capMeta = JSON.parse(readFileSync(join(out, "captures", "captures.json"), "utf8"));
      expect(capMeta.captures["astra-none-gpt-6-3-astra"].argv).toContain("project_doc_max_bytes=0");
      expect(capMeta.captures["astra-review-gpt-6-3-astra"].argv.some((a: string) => a.startsWith("project_doc_max_bytes="))).toBe(false);

      // Plain arm strips untouched instruction files while keeping diff-touched AGENTS.md; gstack arm stays intact
      const stateOf = (arm: string, task: string) => seenWorkState.find((w) => w.arm === arm && w.task === task)!;
      expect(stateOf("astra-none", uUntouched.task)).toEqual({ arm: "astra-none", task: uUntouched.task, hasAgents: false, hasClaude: false, hasClaudeDir: false, hasAgentsDir: false, clean: true });
      expect(stateOf("astra-none", uTouched.task)).toEqual({ arm: "astra-none", task: uTouched.task, hasAgents: true, hasClaude: false, hasClaudeDir: false, hasAgentsDir: false, clean: true });
      expect(stateOf("astra-review", uUntouched.task)).toEqual({ arm: "astra-review", task: uUntouched.task, hasAgents: true, hasClaude: true, hasClaudeDir: true, hasAgentsDir: true, clean: true });
      expect(stateOf("astra-review", uTouched.task)).toEqual({ arm: "astra-review", task: uTouched.task, hasAgents: true, hasClaude: true, hasClaudeDir: true, hasAgentsDir: true, clean: true });

      // Shared seed unit tree was never mutated
      expect(existsSync(join(uUntouched.tree, "AGENTS.md"))).toBe(true);
      expect(existsSync(join(uUntouched.tree, ".agents/skills/gstack-review/SKILL.md"))).toBe(true);

      // Cap enforcement with --allowance 8.00: round worst-case is $16.00 (2 arms x $8.00), so cap $12.00 stops before binding
      const beforeBinds = seenBindAllowances.length;
      const capOut = durable();
      const capped = await runReviewUnits({ ...baseInput, out: capOut, cap: 12_000_000, units: [uUntouched] }, rig);
      expect(capped.stops.map((s) => s.code)).toEqual(["CAP_STOP"]);
      expect(seenBindAllowances.length).toBe(beforeBinds);
      expect(capped.spent).toBe(0);
    } finally {
      h.proxy.stop();
    }
  }, 120_000);
});

describe("cells.ndjson journal integrity and interrupted-write recovery (keyless)", () => {
  const sampleEntry = (arm: string, unit: string, pass = 1, extra: Record<string, unknown> = {}): ReviewEntry =>
    ({
      cell: { model: OPUS, arm, unit, pass },
      key: { sha256: "a".repeat(64), parts: {} },
      meter_id: "m-" + arm + "-" + pass,
      record: { turns: ["ok"], termination: { kind: "completed" }, opened: null, files_read: [], asked: [], usage: null, cost_micros: 0, agent_turns: 1, loaded_bytes: null, wall_ms: 10 },
      parse: { kind: "findings", findings: [] },
      cost: null,
      ...extra,
    }) as unknown as ReviewEntry;

  test("clean newline-terminated cells.ndjson reads with zero warnings and appends without blank lines", () => {
    const out = durable();
    const file = join(out, "cells.ndjson");
    const e1 = sampleEntry("none", "org/repo#1@aaaa", 1);
    const e2 = sampleEntry("gstack", "org/repo#1@aaaa", 1);
    appendReviewJournal(file, e1);
    appendReviewJournal(file, e2);

    const warnings: string[] = [];
    const read = readReviewJournalEntries(out, (w) => warnings.push(w));
    expect(warnings).toEqual([]);
    expect(read.unterminated).toBeNull();
    expect(read.entries.map((e) => e.cell.arm)).toEqual(["none", "gstack"]);
    expect(readFileSync(file, "utf8").split("\n")).toHaveLength(3);
  });

  test("mid-file or terminated corrupt lines throw E_JOURNAL_CORRUPT naming the 1-based line without leaking content", () => {
    const secret = "SEALED_UNIT_CANARY_98765";
    const ok1 = JSON.stringify(sampleEntry("none", "org/repo#1@aaaa", 1));
    const ok2 = JSON.stringify(sampleEntry("gstack", "org/repo#1@aaaa", 1));

    const cases: { name: string; content: string; expectedLine: number }[] = [
      { name: "mid-file bad JSON", content: ok1 + "\n" + '{"secret":"' + secret + '" broken\n' + ok2 + "\n", expectedLine: 2 },
      { name: "terminated corrupt final line", content: ok1 + "\n" + '{"secret":"' + secret + '" broken\n', expectedLine: 2 },
      { name: "blank line before corrupt line preserves physical line number", content: ok1 + "\n\n" + '{"secret":"' + secret + '" broken\n' + ok2 + "\n", expectedLine: 3 },
      { name: "terminated valid JSON missing cell identity", content: ok1 + "\n" + JSON.stringify({ secret }) + "\n", expectedLine: 2 },
      { name: "terminated valid JSON with cell but missing record", content: ok1 + "\n" + JSON.stringify({ cell: { model: OPUS, arm: "none", unit: secret, pass: 1 } }) + "\n", expectedLine: 2 },
      { name: "terminated row missing key for resume", content: ok1 + "\n" + JSON.stringify({ cell: { model: OPUS, arm: "none", unit: secret, pass: 1 }, record: { termination: { kind: "completed" } }, parse: { kind: "missing" } }) + "\n", expectedLine: 2 },
      { name: "terminated row missing parse for resume", content: ok1 + "\n" + JSON.stringify({ cell: { model: OPUS, arm: "none", unit: secret, pass: 1 }, key: { sha256: "a".repeat(64), parts: {} }, record: { termination: { kind: "completed" } } }) + "\n", expectedLine: 2 },
      { name: "terminated row with findings parse missing findings array", content: ok1 + "\n" + JSON.stringify({ cell: { model: OPUS, arm: "none", unit: secret, pass: 1 }, key: { sha256: "a".repeat(64), parts: {} }, record: { termination: { kind: "completed" } }, parse: { kind: "findings" } }) + "\n", expectedLine: 2 },
      { name: "terminated row with malformed parse missing reason", content: ok1 + "\n" + JSON.stringify({ cell: { model: OPUS, arm: "none", unit: secret, pass: 1 }, key: { sha256: "a".repeat(64), parts: {} }, record: { termination: { kind: "completed" } }, parse: { kind: "malformed" } }) + "\n", expectedLine: 2 },
      { name: "terminated row with unknown parse kind", content: ok1 + "\n" + JSON.stringify({ cell: { model: OPUS, arm: "none", unit: secret, pass: 1 }, key: { sha256: "a".repeat(64), parts: {} }, record: { termination: { kind: "completed" } }, parse: { kind: "bogus" } }) + "\n", expectedLine: 2 },
      { name: "terminated row with null item in findings array", content: ok1 + "\n" + JSON.stringify(sampleEntry("none", secret, 1, { parse: { kind: "findings", findings: [null] } })) + "\n", expectedLine: 2 },
      { name: "terminated row with non-string item in changes array", content: ok1 + "\n" + JSON.stringify(sampleEntry("none", secret, 1, { parse: { kind: "changes", changes: [123] } })) + "\n", expectedLine: 2 },
      { name: "terminated row with null item in ceo block top array", content: ok1 + "\n" + JSON.stringify(sampleEntry("none", secret, 1, { parse: { kind: "block", top: [null] } })) + "\n", expectedLine: 2 },
      { name: "unterminated complete JSON object missing key fails closed as shape corruption", content: ok1 + "\n" + JSON.stringify({ cell: { model: OPUS, arm: "none", unit: secret, pass: 1 }, record: { termination: { kind: "completed" } }, parse: { kind: "missing" } }), expectedLine: 2 },
    ];

    for (const tc of cases) {
      const out = durable();
      writeFileSync(join(out, "cells.ndjson"), tc.content);
      let caught: unknown = null;
      try {
        readReviewJournal(out, () => {});
      } catch (err) {
        caught = err;
      }
      expect(caught, tc.name).toBeInstanceOf(JournalCorruptError);
      const err = caught as JournalCorruptError;
      expect(err.code, tc.name).toBe("E_JOURNAL_CORRUPT");
      expect(err.line, tc.name).toBe(tc.expectedLine);
      expect(err.message, tc.name).toMatch(/^E_JOURNAL_CORRUPT: /);
      expect(err.message, tc.name).toContain("line " + tc.expectedLine);
      expect(err.message, tc.name).not.toContain(secret);
    }
  });

  test("valid unterminated final line is preserved and reported, and appending isolates both rows across reopen", () => {
    const out = durable();
    const file = join(out, "cells.ndjson");
    const e1 = sampleEntry("none", "org/repo#1@aaaa", 1);
    const e2 = sampleEntry("gstack", "org/repo#1@aaaa", 1);
    const e3 = sampleEntry("none", "org/repo#1@aaaa", 2);
    writeFileSync(file, JSON.stringify(e1) + "\n" + JSON.stringify(e2));

    const warnings: string[] = [];
    const firstRead = readReviewJournalEntries(out, (w) => warnings.push(w));
    expect(firstRead.entries.map((e) => [e.cell.arm, e.cell.pass])).toEqual([["none", 1], ["gstack", 1]]);
    expect(firstRead.unterminated).toEqual({ line: 2, valid: true });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("line 2");
    expect(warnings[0]).not.toContain("org/repo#1@aaaa");

    appendReviewJournal(file, e3);
    const warningsAfter: string[] = [];
    const reopened = readReviewJournalEntries(out, (w) => warningsAfter.push(w));
    expect(warningsAfter).toEqual([]);
    expect(reopened.unterminated).toBeNull();
    expect(reopened.entries.map((e) => [e.cell.arm, e.cell.pass])).toEqual([["none", 1], ["gstack", 1], ["none", 2]]);
  });

  test("unterminated torn final line with multi-byte UTF-8 prefix is truncated cleanly on append", () => {
    const out = durable();
    const file = join(out, "cells.ndjson");
    const secret = "SEALED_UTF8_TORN_CANARY";
    const e1 = sampleEntry("none", "org/repo#1@aaaa", 1, { record: { turns: ["check ✓ 日本語"], termination: { kind: "completed" } } });
    const e2 = sampleEntry("gstack", "org/repo#1@aaaa", 1);
    writeFileSync(file, JSON.stringify(e1) + '\n{"cell":{"unit":"' + secret);

    const logs: string[] = [];
    appendReviewJournal(file, e2, (l) => logs.push(l));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("line 2");
    expect(logs[0]).not.toContain(secret);

    const warnings: string[] = [];
    const reopened = readReviewJournalEntries(out, (w) => warnings.push(w));
    expect(warnings).toEqual([]);
    expect(reopened.unterminated).toBeNull();
    expect(reopened.entries.map((e) => e.cell.arm)).toEqual(["none", "gstack"]);
    expect((reopened.entries[0]!.record as { turns: string[] }).turns).toEqual(["check ✓ 日本語"]);

    // Single-line torn file with no preceding newline also heals cleanly on append.
    const singleOut = durable();
    const singleFile = join(singleOut, "cells.ndjson");
    writeFileSync(singleFile, '{"cell":{"unit":"' + secret);
    const singleLogs: string[] = [];
    appendReviewJournal(singleFile, e1, (l) => singleLogs.push(l));
    expect(singleLogs).toHaveLength(1);
    expect(singleLogs[0]).toContain("line 1");
    expect(singleLogs[0]).not.toContain(secret);
    expect(readReviewJournalEntries(singleOut, () => {}).entries.map((e) => e.cell.arm)).toEqual(["none"]);

    // Unterminated complete JSON object that fails schema validation throws E_JOURNAL_CORRUPT on append without truncating the file.
    const shapeOut = durable();
    const shapeFile = join(shapeOut, "cells.ndjson");
    const shapeContent = JSON.stringify(e1) + "\n" + JSON.stringify({ cell: { model: OPUS, arm: "gstack", unit: secret, pass: 1 }, record: { termination: { kind: "completed" } }, parse: { kind: "missing" } });
    writeFileSync(shapeFile, shapeContent);
    let shapeErr: unknown = null;
    try {
      appendReviewJournal(shapeFile, e2);
    } catch (err) {
      shapeErr = err;
    }
    expect(shapeErr).toBeInstanceOf(JournalCorruptError);
    expect((shapeErr as JournalCorruptError).code).toBe("E_JOURNAL_CORRUPT");
    expect((shapeErr as JournalCorruptError).line).toBe(2);
    expect(readFileSync(shapeFile, "utf8")).toBe(shapeContent);
  });

  test("invalid UTF-8 bytes fail closed on terminated lines and heal cleanly on an unterminated final line", () => {
    const out = durable();
    const file = join(out, "cells.ndjson");
    const e1 = sampleEntry("none", "org/repo#1@aaaa", 1);
    const e2 = sampleEntry("gstack", "org/repo#1@aaaa", 1);
    const ok1 = Buffer.from(JSON.stringify(e1) + "\n", "utf8");
    const ok2 = Buffer.from(JSON.stringify(e2) + "\n", "utf8");

    // Terminated line with invalid UTF-8 bytes inside a JSON string throws E_JOURNAL_CORRUPT instead of silently decoding to U+FFFD.
    const badUtf8Line = Buffer.concat([
      Buffer.from('{"cell":{"model":"' + OPUS + '","arm":"bad","unit":"', "utf8"),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('","pass":1},"key":{"sha256":"' + "a".repeat(64) + '","parts":{}},"record":{"termination":{"kind":"completed"}},"parse":{"kind":"missing"}}\n', "utf8"),
    ]);
    writeFileSync(file, Buffer.concat([ok1, badUtf8Line, ok2]));
    let caught: unknown = null;
    try {
      readReviewJournal(out, () => {});
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(JournalCorruptError);
    expect((caught as JournalCorruptError).code).toBe("E_JOURNAL_CORRUPT");
    expect((caught as JournalCorruptError).line).toBe(2);
    expect((caught as JournalCorruptError).message).toContain("is not valid UTF-8");

    // Unterminated final line cut mid-codepoint (leading bytes of a 3-byte UTF-8 character without newline) is tolerated and truncated on append.
    const tornOut = durable();
    const tornFile = join(tornOut, "cells.ndjson");
    const tornTail = Buffer.concat([Buffer.from('{"cell":{"unit":"', "utf8"), Buffer.from([0xe6, 0x97])]);
    writeFileSync(tornFile, Buffer.concat([ok1, tornTail]));
    const warnings: string[] = [];
    const read = readReviewJournalEntries(tornOut, (w) => warnings.push(w));
    expect(read.entries.map((e) => e.cell.arm)).toEqual(["none"]);
    expect(read.unterminated).toEqual({ line: 2, valid: false });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("line 2");

    const healLogs: string[] = [];
    appendReviewJournal(tornFile, e2, (l) => healLogs.push(l));
    expect(healLogs).toHaveLength(1);
    const afterWarnings: string[] = [];
    const reopened = readReviewJournalEntries(tornOut, (w) => afterWarnings.push(w));
    expect(afterWarnings).toEqual([]);
    expect(reopened.unterminated).toBeNull();
    expect(reopened.entries.map((e) => e.cell.arm)).toEqual(["none", "gstack"]);
  });

  test("concurrent multi-process appendReviewJournal calls serialize tail healing and preserve every appended row", async () => {
    const out = durable();
    const file = join(out, "cells.ndjson");
    const seed = sampleEntry("seed", "org/repo#1@aaaa", 1);
    writeFileSync(file, JSON.stringify(seed) + '\n{"cell":{"unit":"torn-by-crash');

    const runMod = join(process.cwd(), "src/trial/review/run.ts");
    const workerScript = [
      'import { appendReviewJournal } from ' + JSON.stringify(runMod) + ';',
      'const [file, arm, countStr] = process.argv.slice(2);',
      'const count = Number(countStr);',
      'for (let pass = 1; pass <= count; pass++) {',
      '  appendReviewJournal(file, {',
      '    cell: { model: ' + JSON.stringify(OPUS) + ', arm, unit: "org/repo#1@aaaa", pass },',
      '    key: { sha256: "a".repeat(64), parts: {} },',
      '    meter_id: "m-" + arm + "-" + pass,',
      '    record: { turns: ["ok"], termination: { kind: "completed" }, opened: null, files_read: [], asked: [], usage: null, cost_micros: 0, agent_turns: 1, loaded_bytes: null, wall_ms: 5 },',
      '    parse: { kind: "findings", findings: [] },',
      '    cost: null,',
      '  } as any);',
      '}',
    ].join("\n");

    const scriptPath = join(out, "worker.ts");
    writeFileSync(scriptPath, workerScript);
    const p1 = Bun.spawn(["bun", "run", scriptPath, file, "procA", "5"], { stdout: "pipe", stderr: "pipe" });
    const p2 = Bun.spawn(["bun", "run", scriptPath, file, "procB", "5"], { stdout: "pipe", stderr: "pipe" });
    const [c1, c2] = await Promise.all([p1.exited, p2.exited]);
    expect(c1).toBe(0);
    expect(c2).toBe(0);

    const warnings: string[] = [];
    const read = readReviewJournalEntries(out, (w) => warnings.push(w));
    expect(warnings).toEqual([]);
    expect(read.unterminated).toBeNull();
    expect(read.entries).toHaveLength(11);
    const byArm = new Map<string, number[]>();
    for (const e of read.entries) {
      const list = byArm.get(e.cell.arm) ?? [];
      list.push(e.cell.pass);
      byArm.set(e.cell.arm, list);
    }
    expect(byArm.get("seed")).toEqual([1]);
    expect(byArm.get("procA")?.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect(byArm.get("procB")?.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
  }, 30_000);

  test("unterminated torn final line on resume preserves completed cells and survives a second read and resume", async () => {
    const h = harness(() => [{ type: "text", text: "ok" }]);
    roots.push(h.dir);
    const s = sourceRepo();
    const unit = { id: "garrytan/gstack#7@" + s.head.slice(0, 12), repo: "garrytan/gstack", pr: 7, head: s.head, base: s.base };
    const repoDir = join(mkdtempSync(join(tmpdir(), "gse-tornresume-")), "repo");
    roots.push(repoDir);
    const repo = buildUnitRepo({ unit, source: s.root, dest: repoDir });
    const prepared: PreparedUnit = { unit, task: unitTaskId(unit), base_branch: repo.base_branch, merge_base: repo.merge_base, tree: repoDir, tree_sha256: dirTreeSha256(repoDir), instructions: repo.instructions };
    let driverCalls = 0;
    const rig: HostRig = {
      baseUrl: h.baseUrl, network: null, imageDigest: null,
      bind: async (request) => h.proxy.bind(request),
      finalize: (m) => h.proxy.finalize(m),
      arms: { none: { tree_sha256: "none-tree", skill: null, gstack: null, plugins: [] }, gstack: { tree_sha256: "gstack-tree", skill: null, gstack: null, plugins: [] } },
      sandbox: () => localSandbox(() => {}),
      judgeSandbox: () => localSandbox(() => {}),
      egress: () => ({ open: false, detail: "test rig" }),
      close: async () => ({ committed: 0, unknown: 0, lease_id: null }),
      recovery: null,
      driver: () => ({
        async run(): Promise<AgentOutcome> {
          driverCalls++;
          return { turns: [fixture("empty.md")], termination: { kind: "completed" }, opened: null, files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: 1, loaded_bytes: null };
        },
      }),
    };

    try {
      const out = durable();
      const base: ReviewRunInput = {
        host: "claude",
        suite: { id: "review-test", sha256: null },
        units: [prepared],
        arms: [{ name: "none", told: "none" }, { name: "gstack", told: "gstack" }],
        models: [OPUS],
        passes: 1,
        parallel: 1,
        timeoutS: 120,
        cap: 50_000_000,
        runId: "review-torn-resume",
        out,
        date: "2026-12-12",
        policy,
        keyBase: { image_digest: null, recipe: "test", host_version: null, adapter_sha256: "test", isolation: "process" },
        journal: null,
        env: {},
      };

      // Complete the first arm cleanly, then simulate a crash leaving an unterminated partial JSON line for the second arm.
      await runReviewUnits({ ...base, arms: [{ name: "none", told: "none" }] }, rig);
      expect(driverCalls).toBe(1);
      const tornSecret = "SEALED_CRASH_TAIL_CANARY_555";
      const journalFile = join(out, "cells.ndjson");
      writeFileSync(journalFile, readFileSync(journalFile, "utf8") + '{"cell":{"model":"' + OPUS + '","arm":"gstack","unit":"' + tornSecret);

      // Default 1-arg readReviewJournal (as called by cli.ts and pv-cli.ts) reports the torn tail visibly via console.error without leaking content.
      const stderrLines: string[] = [];
      const origErr = console.error;
      console.error = (...args: unknown[]) => {
        stderrLines.push(args.map(String).join(" "));
      };
      let reused: Map<string, ReviewEntry>;
      try {
        reused = readReviewJournal(out);
      } finally {
        console.error = origErr;
      }
      expect(reused.size).toBe(1);
      expect([...reused.values()][0]!.cell.arm).toBe("none");
      expect(stderrLines).toHaveLength(1);
      expect(stderrLines[0]).toContain("line 2");
      expect(stderrLines[0]).not.toContain(tornSecret);

      // Resume runs only the unfinished arm, reuses the completed arm, and cleanly replaces the torn tail.
      const resumeLogs: string[] = [];
      const resumed = await runReviewUnits({ ...base, reuse: reused }, rig, (l) => resumeLogs.push(l));
      expect(resumed.stops).toEqual([]);
      expect(driverCalls).toBe(2);
      expect(resumeLogs.some((l) => l.includes("line 2") && !l.includes(tornSecret))).toBe(true);

      // A second read and second resume succeed with zero warnings, zero errors, and zero new driver calls.
      const secondWarnings: string[] = [];
      const reopened = readReviewJournal(out, (w) => secondWarnings.push(w));
      expect(secondWarnings).toEqual([]);
      expect(reopened.size).toBe(2);
      expect([...reopened.values()].map((e) => e.cell.arm).sort()).toEqual(["gstack", "none"]);

      const secondResume = await runReviewUnits({ ...base, reuse: reopened }, rig);
      expect(secondResume.stops).toEqual([]);
      expect(driverCalls).toBe(2);
    } finally {
      h.proxy.stop();
    }
  }, 120_000);
});
