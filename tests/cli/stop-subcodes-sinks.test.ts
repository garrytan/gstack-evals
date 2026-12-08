import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../../src/cli.ts";
import { MIRROR_FILES, mirrorRun, SCRUB_KEYS } from "../../src/skill-eval/cli/mirror.ts";
import { skillEvalCommand } from "../../src/skill-eval/cli/skill-eval.ts";
import { STOP_SUBCODES } from "../../src/trial/stop-codes.ts";
import { approvalRecord, collect, learnRepo, TMP } from "./helpers.ts";

// What a run publishes about its stopped trials: one STOP_SUBCODES line and the verdict's aggregate, with sub-code names
// and counts only. The negative tests plant a sealed token in every place a record can hold one and read every public
// sink for it: stdout, stderr, the verdict's aggregate and the mirror.

const SEALED = "sealed-7f3a91c2";
const KEYS = { ANTHROPIC_API_KEY: "fake-anthropic-value", OPENAI_API_KEY: "fake-openai-value" };
const LINE = /^STOP_SUBCODES: \{("(?:incomplete:[a-z_]+|ambiguous_send|budget_exhausted|skipped_math)":\d+,?)+\}$/;

describe("the STOP_SUBCODES line on a run", () => {
  function setup() {
    const repo = learnRepo();
    const bin = join(REPO_ROOT, "bin", "gstack-evals");
    const tasks = "test/fixtures/skill-evals/learn/tasks.json";
    expect(spawnSync(bin, ["skill-eval", "--lock", "--tasks", tasks], { cwd: repo.root, encoding: "utf8" }).status).toBe(0);
    expect(spawnSync("bash", ["-c", 'git add test/fixtures/skill-evals/learn/ && git commit -m "test: lock learn eval tasks"'], { cwd: repo.root, encoding: "utf8" }).status).toBe(0);
    const record = approvalRecord("learn-stops", 500);
    const call = (out: string, extra: string[] = []) => ["--arms", "before=" + repo.skill + ",after=" + repo.skill + ",none", "--tasks", join(repo.root, tasks), "--host", "claude", "--model", "claude-opus-5-5", "--trials", "3", "--spend-cap", "300", "--out", out, "--item", "learn-stops", "--ledger", join(TMP, "stops-ledger.sqlite"), "--ledger-record", record, "--isolation", "process", ...extra];
    return { call };
  }

  test("a run with stopped trials prints the aggregate once, before the summary; --json carries it in the verdict; a clean run prints none", async () => {
    const { call } = setup();
    const script = join(TMP, "stops-script.json");
    writeFileSync(script, JSON.stringify({ arms: { before: "1", after: "1", none: "0" }, tasks: { search: { after: "1t1", none: "t00" } } }));
    const io = collect();
    const out = join(TMP, "stops-run");
    await skillEvalCommand(call(out), io, { GSTACK_EVALS_FAKE_HOST: script, ...KEYS });
    const lines = io.text().out.split("\n");
    const stops = lines.filter((l) => l.startsWith("STOP_SUBCODES"));
    expect(stops).toHaveLength(1);
    expect(stops[0]).toMatch(LINE);
    const counts = JSON.parse(stops[0]!.slice("STOP_SUBCODES: ".length)) as Record<string, number>;
    expect(Object.keys(counts)).toEqual(["incomplete:timeout"]);
    expect(counts["incomplete:timeout"]).toBeGreaterThanOrEqual(2);
    expect(lines.indexOf(stops[0]!)).toBeLessThan(lines.findIndex((l) => l.startsWith("VERDICT: ")));
    expect(io.text().err).not.toContain("STOP_SUBCODES");
    const verdict = JSON.parse(readFileSync(join(out, "verdict.json"), "utf8"));
    expect([verdict.stop_subcodes, verdict.judge_format_drops]).toEqual([counts, 0]);
    // The line names no task: search is the task that stopped.
    expect(stops[0]).not.toContain("search");

    const json = collect();
    await skillEvalCommand(call(join(TMP, "stops-json"), ["--json"]), json, { GSTACK_EVALS_FAKE_HOST: script, ...KEYS });
    expect(json.text().out).not.toContain("STOP_SUBCODES:");
    expect(JSON.parse(json.text().out).stop_subcodes).toEqual(counts);

    const clean = collect();
    await skillEvalCommand(call(join(TMP, "stops-clean")), clean, { GSTACK_EVALS_FAKE_HOST: "1", ...KEYS });
    expect(clean.text().out).not.toContain("STOP_SUBCODES");
    expect(JSON.parse(readFileSync(join(TMP, "stops-clean", "verdict.json"), "utf8")).stop_subcodes).toEqual({});
  }, 120_000);
});

describe("the mirror", () => {
  test("judge_detail is on the scrub list, and diagnostics/ is not a mirrored record", () => {
    expect(Object.keys(SCRUB_KEYS)).toContain("judge_detail");
    expect(MIRROR_FILES.some((f) => f.includes("diagnostics") || f.includes("/"))).toBe(false);
  });

  test("a sealed token planted in a judge's reason, quotes, fault and diagnostics reaches no mirrored file; the counts do", () => {
    const root = mkdtempSync(join(tmpdir(), "gse-sinks-"));
    const out = join(root, "out");
    mkdirSync(join(out, "diagnostics", "judge-format"), { recursive: true });
    const snippet = join("diagnostics", "judge-format", "0b7c.json");
    writeFileSync(join(out, snippet), JSON.stringify({ cell: { task: SEALED }, error: "the reply is empty", replies: [{ chars: 40, redacted_start: SEALED + " said the judge" }] }));
    const detail = { mode: "absolute", format: "dropped", attempts: 2, verdict: null, reason: SEALED, evidence_quotes: [SEALED + " quote"], criteria: [{ id: SEALED, passed: false, note: SEALED }], error: SEALED, snippet };
    const record = { model: "m", arm: "after", task: "t", round: 1, trial: 0, termination: { kind: "completed" }, turns: [SEALED + " transcript"], judge: "unknown", judge_detail: detail, outcome_state: "incomplete:judge_format", output_caps: { max_output_tokens: 28672, session_output_cap: 80000, output_tokens: 1234 }, cost_micros: 77 };
    writeFileSync(join(out, "cells.ndjson"), JSON.stringify({ cell: { model: "m", arm: "after", task: "t", round: 1, trial: 0 }, record }) + "\n");
    writeFileSync(join(out, "adjudication.ndjson"), JSON.stringify({ cell: { model: "m", arm: "after", task: "t" }, judgment: "unknown", parse: "malformed", format: "dropped", verdict: null, attempts: 2, judge_detail: detail }) + "\n");
    writeFileSync(join(out, "verdict.json"), JSON.stringify({ verdict: "INCOMPLETE", stop_subcodes: { "incomplete:judge_format": 1, "incomplete:output_cap": 2 }, judge_format_drops: 1, effective: { output_caps: { m: { max_output_tokens: 28672, session_output_cap: 80000 } } } }));
    const dest = join(root, "mirror");
    const written = mirrorRun(out, dest);
    expect(readdirSync(dest).sort()).toEqual(["adjudication.ndjson", "cells.ndjson", "verdict.json"]);
    expect(existsSync(join(dest, "diagnostics"))).toBe(false);
    for (const file of written) {
      const text = readFileSync(file, "utf8");
      expect([file, text.includes(SEALED), text.includes("sealed"), text.includes("0b7c")]).toEqual([file, false, false, false]);
    }
    const cells = JSON.parse(readFileSync(join(dest, "cells.ndjson"), "utf8").trim());
    expect([cells.record.judge_detail, cells.record.turns, cells.record.outcome_state, cells.record.output_caps, cells.record.cost_micros]).toEqual([null, [], "incomplete:judge_format", { max_output_tokens: 28672, session_output_cap: 80000, output_tokens: 1234 }, 77]);
    const adjudication = JSON.parse(readFileSync(join(dest, "adjudication.ndjson"), "utf8").trim());
    expect([adjudication.format, adjudication.verdict, adjudication.attempts, adjudication.judge_detail]).toEqual(["dropped", null, 2, null]);
    const verdict = JSON.parse(readFileSync(join(dest, "verdict.json"), "utf8"));
    expect([verdict.stop_subcodes, verdict.judge_format_drops, verdict.effective.output_caps]).toEqual([{ "incomplete:judge_format": 1, "incomplete:output_cap": 2 }, 1, { m: { max_output_tokens: 28672, session_output_cap: 80000 } }]);
    for (const key of Object.keys(verdict.stop_subcodes)) expect(STOP_SUBCODES as readonly string[]).toContain(key);
  });
});
