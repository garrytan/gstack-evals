import { describe, expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../src/cli.ts";
import { decide, DEFAULT_OPTIONS } from "../../src/skill-eval/verdict/gates.ts";
import { buildVerdict, trialState, type VerdictContext } from "../../src/skill-eval/verdict/verdict.ts";
import { STOP_SUBCODES } from "../../src/trial/stop-codes.ts";
import type { TrialRecord } from "../../src/types.ts";
import { cell, grid, input, record, task } from "./helpers.ts";

// The verdict's run aggregate of stop sub-codes, the judge-format drop count, the output caps in its effective block,
// and the blocks the schema reserves.

const schema = JSON.parse(readFileSync(join(REPO_ROOT, "schema", "verdict.schema.json"), "utf8"));
const ajv = new Ajv2020({ strict: true, strictRequired: false, allowUnionTypes: true, allErrors: true });
ajv.addSchema(schema);
const check = ajv.getSchema(schema.$id)!;
const errors = (value: unknown) => (check(value) ? [] : (check.errors ?? []).map((e) => e.instancePath + " " + e.message));

const SHA = "a".repeat(64);
const context: VerdictContext = {
  verdict_id: "v-0001",
  harness_version: "0.0.1",
  trials: 3,
  effective: { noise_floor: true, parallel: 4, timeout_s: 600, judge_model: null, isolation: "docker", policy_sha256: SHA, base: null, skill: "learn" },
  harness: { host: "claude", host_version: "2.1.0", gstack_evals_version: "0.0.1", adapter_sha256: SHA, image_digest: "sha256:" + SHA, base: null },
  arm_trees: { before: SHA, before2: SHA, after: SHA, none: SHA },
  lock: null,
  levels: null,
  spend: null,
  adjudication: { blinded: true, judge_model: null },
  resumed_from: null,
  wall_s: 10,
  rig: null,
};
const options = { ...DEFAULT_OPTIONS, simulations: 200 };
const tasks = [task("a"), task("b")];
const build = (records: TrialRecord[], extra: Partial<VerdictContext> = {}, all = tasks) => {
  const inp = input(all, records);
  return buildVerdict(inp, decide(inp, options), { ...context, ...extra }, options);
};
const clean = () => grid("opus", { a: { before: "111", before2: "111", after: "111", none: "000" }, b: { before: "111", before2: "111", after: "111", none: "000" } });

describe("stop_subcodes in the verdict", () => {
  test("a run where nothing stopped has an empty aggregate and no drop, and validates", () => {
    const v = build(clean());
    expect([v.stop_subcodes, v.judge_format_drops]).toEqual([{}, 0]);
    expect(errors(v)).toEqual([]);
  });

  test("records with no stored state, such as the fake host's, are filed by the same classifier", () => {
    // t timeout, u upstream failure, m a check that never ran, x an arm failure (scored as a fail, so not a stop).
    const v = build(grid("opus", { a: { before: "1t1", before2: "111", after: "u11", none: "000" }, b: { before: "111", before2: "1m1", after: "11x", none: "t00" } }));
    expect(v.stop_subcodes).toEqual({ "incomplete:timeout": 2, "incomplete:provider_error": 1, "incomplete:precheck_error": 1 });
    expect(Object.keys(v.stop_subcodes)).toEqual(["incomplete:timeout", "incomplete:provider_error", "incomplete:precheck_error"]);
    expect(errors(v)).toEqual([]);
  });

  test("a record's stored state is what counts, and a dropped judgment is counted once in each figure", () => {
    const records = clean();
    records[0] = { ...records[0]!, outcome_state: "incomplete:judge_format", judge: "unknown", judge_detail: { mode: "absolute", format: "dropped", attempts: 2, verdict: null, reason: "", evidence_quotes: [], criteria: [], error: "the reply is empty" } };
    records[1] = { ...records[1]!, outcome_state: "incomplete:output_cap", termination: { kind: "output_cap" } };
    records[2] = { ...records[2]!, outcome_state: "ambiguous_send", termination: { kind: "unknown", reservation_id: "res_1" } };
    records[3] = { ...records[3]!, outcome_state: "budget_exhausted", termination: { kind: "cap_stop" } };
    const v = build(records);
    expect(v.stop_subcodes).toEqual({ "incomplete:output_cap": 1, "incomplete:judge_format": 1, ambiguous_send: 1, budget_exhausted: 1 });
    expect(v.judge_format_drops).toBe(1);
    expect(errors(v)).toEqual([]);
  });

  test("the aggregate names no task, model or cell, even when sealed tokens are planted in every field a record has", () => {
    const SEALED = "sealed-7f3a91c2";
    const sealedTask = task(SEALED + "-task");
    const MODEL = SEALED + "-model";
    const planted = [
      ...cell(MODEL, "before", sealedTask.id, "t1u"),
      record(MODEL, "after", sealedTask.id, 1, 0, { termination: { kind: "missing", code: (SEALED + "-code") as never }, turns: [SEALED + " transcript"], files_read: ["/private/" + SEALED + ".md"] }),
      record(MODEL, "after", sealedTask.id, 1, 1, { outcome_state: (SEALED + "-state") as never }),
      record(MODEL, "after", sealedTask.id, 1, 2, { outcome_state: ("incomplete:" + SEALED) as never, judge_detail: { mode: "absolute", format: "dropped", attempts: 2, verdict: null, reason: SEALED, evidence_quotes: [SEALED], criteria: [], error: SEALED, snippet: "/private/" + SEALED + ".json" } }),
    ];
    const v = build(planted, {}, [sealedTask]);
    const published = JSON.stringify({ stop_subcodes: v.stop_subcodes, judge_format_drops: v.judge_format_drops });
    expect(published).not.toContain(SEALED);
    expect(published).not.toContain("sealed");
    expect(v.stop_subcodes).toEqual({ "incomplete:timeout": 1, "incomplete:provider_error": 1, "incomplete:sandbox_error": 1 });
    for (const key of Object.keys(v.stop_subcodes)) expect(STOP_SUBCODES as readonly string[]).toContain(key);
    expect(v.judge_format_drops).toBe(1);
  });

  test("trialState is the classifier fed the task's own grade", () => {
    const [pass, fail] = cell("opus", "after", "a", "10");
    expect([trialState(tasks[0]!, pass!), trialState(tasks[0]!, fail!)]).toEqual(["pass", "fail"]);
    const judged = task("j", { judge: true });
    expect(trialState(judged, record("opus", "after", "j", 1, 0, { judge: "unknown" }))).toBeNull();
    expect(trialState(judged, record("opus", "after", "j", 1, 0, { judge: "done" }))).toBe("pass");
    expect(trialState(judged, record("opus", "after", "j", 1, 0, { judge: "unknown", judge_detail: { mode: "absolute", format: "dropped", attempts: 2, verdict: null, reason: "", evidence_quotes: [], criteria: [] } }))).toBe("incomplete:judge_format");
    expect(trialState(judged, record("opus", "after", "j", 1, 0, { judge: "unknown", judge_detail: { mode: "absolute", format: "json", attempts: 1, verdict: "cant_tell", reason: "The evidence does not show it.", evidence_quotes: [], criteria: [] } }))).toBeNull();
    expect(trialState(tasks[0]!, record("opus", "after", "a", 1, 0, { check: null }))).toBe("incomplete:precheck_error");
    // A record's own meter counts reach the classifier; a record without them is filed by its termination alone.
    const upstream = { kind: "missing", code: "UPSTREAM" } as const;
    expect(trialState(tasks[0]!, record("opus", "after", "a", 1, 0, { termination: upstream }))).toBe("incomplete:provider_error");
    expect(trialState(tasks[0]!, record("opus", "after", "a", 1, 0, { termination: upstream, meter_stops: { unknown_calls: 0, allowance_stops: 0 } }))).toBe("incomplete:provider_error");
    expect(trialState(tasks[0]!, record("opus", "after", "a", 1, 0, { termination: upstream, meter_stops: { unknown_calls: 1, allowance_stops: 0 } }))).toBe("ambiguous_send");
    expect(trialState(tasks[0]!, record("opus", "after", "a", 1, 0, { termination: { kind: "missing", code: "E_ALLOWANCE" }, meter_stops: { unknown_calls: 0, allowance_stops: 0 } }))).toBe("incomplete:sandbox_error");
  });
});

describe("the schema", () => {
  test("stop_subcodes takes only the ten sub-codes with whole counts of at least 1", () => {
    const v = build(clean());
    expect(errors({ ...v, stop_subcodes: Object.fromEntries(STOP_SUBCODES.map((s, i) => [s, i + 1])) })).toEqual([]);
    for (const bad of [{ pass: 1 }, { fail: 2 }, { "incomplete:other": 1 }, { "task-7": 1 }, { "incomplete:timeout": 0 }, { "incomplete:timeout": 1.5 }, { "incomplete:timeout": "2" }, ["incomplete:timeout"]]) expect([bad, errors({ ...v, stop_subcodes: bad }).length > 0]).toEqual([bad, true]);
    expect(errors({ ...v, judge_format_drops: -1 }).length).toBeGreaterThan(0);
  });

  // Value: protects=a verdict written before the two aggregates existed still validates, as a minor schema version promises; fails_when=the schema requires stop_subcodes or judge_format_drops of a reader's older verdict; why_new=the aggregates were first added as required; seam=schema/verdict.schema.json against a verdict without them; no_claim=that a new verdict may leave them out, since the engine always writes both
  test("a verdict written before the two aggregates existed still validates", () => {
    const v = build(clean());
    expect(Object.keys(v).slice(-4)).toEqual(["stop_subcodes", "judge_format_drops", "offering_summary", "artifacts"]);
    const { offering_summary: _o, artifacts: _a, ...v12 } = v;
    expect(errors(v12)).toEqual([]);
    const { stop_subcodes: _s, judge_format_drops: _d, ...older } = v12;
    expect(errors(older)).toEqual([]);
    const { rig: _r, ...broken } = older;
    expect(errors(broken).length).toBeGreaterThan(0);
  });

  test("effective.output_caps is optional and names both caps per model, null for none", () => {
    const capped = build(clean(), { effective: { ...context.effective, output_caps: { "google/gemini-4-neon": { max_output_tokens: 28_672, session_output_cap: 80_000 }, "claude-opus-5-5": { max_output_tokens: null, session_output_cap: null } } } });
    expect(capped.effective.output_caps).toEqual({ "google/gemini-4-neon": { max_output_tokens: 28_672, session_output_cap: 80_000 }, "claude-opus-5-5": { max_output_tokens: null, session_output_cap: null } });
    expect(errors(capped)).toEqual([]);
    expect("output_caps" in build(clean()).effective).toBe(false);
    for (const bad of [{ m: { max_output_tokens: 28_672 } }, { m: { max_output_tokens: 0, session_output_cap: null } }, { m: { max_output_tokens: 28_672, session_output_cap: 80_000, extra: 1 } }, { m: 28_672 }]) expect([bad, errors({ ...capped, effective: { ...capped.effective, output_caps: bad } }).length > 0]).toEqual([bad, true]);
  });

  test("offering_summary and artifacts are wired into the verdict schema, closed, and aggregated from trial records", () => {
    const defs = schema.$defs as Record<string, { required: string[]; additionalProperties: boolean; properties: Record<string, unknown> }>;
    expect([defs.offering_summary!.required, defs.offering_summary!.additionalProperties]).toEqual([["turns_total", "turns_hook_fired", "turns_target_offered", "hook_error_turns"], false]);
    expect([defs.artifacts!.required, defs.artifacts!.additionalProperties]).toEqual([["artifact_bytes_compressed", "artifact_bytes_raw", "artifact_sha256"], false]);
    const text = JSON.stringify(schema);
    for (const name of ["offering_summary", "artifacts"]) expect([name, text.includes("#/$defs/" + name)]).toEqual([name, true]);
    const offering = ajv.getSchema(schema.$id + "#/$defs/offering_summary")!;
    const artifacts = ajv.getSchema(schema.$id + "#/$defs/artifacts")!;
    expect([offering({ turns_total: 9, turns_hook_fired: 7, turns_target_offered: 3, hook_error_turns: 0 }), offering({ turns_total: 9 }), offering({ turns_total: 9, turns_hook_fired: 7, turns_target_offered: 3, hook_error_turns: 0, offered_skills: ["x"] })]).toEqual([true, false, false]);
    expect([artifacts({ artifact_bytes_compressed: 10, artifact_bytes_raw: 100, artifact_sha256: SHA }), artifacts({ artifact_bytes_compressed: 10, artifact_bytes_raw: 100 }), artifacts({ artifact_bytes_compressed: 10, artifact_bytes_raw: 100, artifact_sha256: "nope" })]).toEqual([true, false, false]);
    const baseVerdict = build(clean());
    expect([baseVerdict.offering_summary, baseVerdict.artifacts]).toEqual([null, null]);
    expect(errors(baseVerdict)).toEqual([]);
    const recs = clean().map((r, i) => ({
      ...r,
      offering_summary: { turns_total: 3, turns_hook_fired: 2, turns_target_offered: i % 2, hook_error_turns: i === 0 ? 1 : 0 },
      artifacts: { artifact_bytes_compressed: 100 + i, artifact_bytes_raw: 1000 + i, artifact_sha256: SHA },
    }));
    const full = build(recs, { effective: { ...context.effective, resolver_mode: "hybrid", max_tool_output_bytes: 262_144, artifact_max_bytes: 8_388_608 } });
    expect(errors(full)).toEqual([]);
    expect(full.offering_summary).toEqual({
      turns_total: recs.length * 3,
      turns_hook_fired: recs.length * 2,
      turns_target_offered: recs.filter((_, i) => i % 2 === 1).length,
      hook_error_turns: 1,
    });
    expect(full.artifacts?.artifact_bytes_compressed).toBe(recs.reduce((s, _, i) => s + 100 + i, 0));
    expect(full.artifacts?.artifact_bytes_raw).toBe(recs.reduce((s, _, i) => s + 1000 + i, 0));
    expect(full.artifacts?.artifact_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect([full.effective.resolver_mode, full.effective.max_tool_output_bytes, full.effective.artifact_max_bytes]).toEqual(["hybrid", 262_144, 8_388_608]);
  });
});
