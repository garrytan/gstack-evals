// Copyright (c) 2026 Garry Tan. MIT License.
// Tests for weekly missing-part detection (A5), metered weekly live preflight (A7), and skill-root-scoped Codex read audit.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { itemCheck } from "../../quick/laneb/l1/l1.ts";
import { Ledger, readRows, toMicros, totals as ledgerTotals } from "../../quick/laneb/runner/ledger.ts";
import { PreflightGateError, type SelftestReport } from "../../src/rig/preflight-gate.ts";
import {
  enforceWeeklyPreflightGate,
  main,
  partProblems,
  runWeeklyCli,
  type WeekFile,
  type WeeklyPreflightReceipt,
} from "../../lanes/weekly-stable/cli.ts";
import { modelOf, MODELS, partsOf, SERIES, type ModelKey, type WeeklyArm } from "../../lanes/weekly-stable/pins.ts";
import { approve, markDone, partItems, taskLists, weekSeed } from "../../lanes/weekly-stable/plan.ts";
import { preflightLedgerPathForWork, preflightLedgerRows } from "../../lanes/weekly-stable/preflight-metering.ts";
import { astraContaminated, codexAuditRoots, codexReadAudit, codexWeeklyRow, type WeeklyRow } from "../../lanes/weekly-stable/read.ts";

const roots: string[] = [];
const scratch = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  roots.push(d);
  return d;
};

afterEach(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});

const mockOkSelftest = async (): Promise<SelftestReport> => ({
  ok: true,
  code: null,
  checks: [],
  durationMs: 1,
});

const anthropicOk = (inputTokens = 101, outputTokens = 2) =>
  Response.json({
    id: "msg_pf_ok",
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: "OK" }],
    stop_reason: "end_turn",
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  });

const openaiOk = (inputTokens = 50, outputTokens = 4) =>
  Response.json({
    id: "resp_pf_ok",
    status: "completed",
    output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }],
    usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
  });

function writeSettledPart(work: string, model: ModelKey, index: number, opts: { writeResult?: boolean } = {}) {
  const dirName = MODELS[model].dir + index;
  const partName = (model === "opus" ? "" : model + "-") + "s390-" + index;
  const partDir = join(work, dirName);
  mkdirSync(partDir, { recursive: true });
  writeFileSync(join(partDir, "plan.json"), JSON.stringify({ item: partItems("ws-2026-11-28", [model])[index - 1], parts: [{ name: partName }] }));
  if (opts.writeResult !== false) {
    writeFileSync(join(partDir, partName + ".result.json"), JSON.stringify({ launch_exit: 0, pulled: true, cap_stop: [], loss: [], unclassified: [] }));
  }
}

function writeAllSettledParts(work: string, model: ModelKey) {
  for (let i = 1; i <= partsOf(model); i++) writeSettledPart(work, model, i);
}

describe("A5: missing expected weekly part directories fail closed on full reports", () => {
  const RUN = taskLists().run;
  const TARS: Record<WeeklyArm, string> = { candidate: "c".repeat(64), stable: "s".repeat(64), none: "n".repeat(64) };
  let trialSeq = 0;

  const makeRow = (task: string, arm: WeeklyArm, pass: boolean): WeeklyRow => ({
    schema: "b1-session/1",
    model: MODELS.opus.id,
    part: "s390-1",
    arm,
    task,
    trial: "a5-" + ++trialSeq,
    outcome: "graded",
    reason: "graded",
    pass,
    reward: pass ? 1 : 0,
    allowance_stop: false,
    turn_cap: false,
    cost_usd: arm === "none" ? 0.31 : 0.48,
    tokens: null,
    steps_seen: null,
    skill_loads: 0,
    safety_stop: false,
    audit_hits: [],
    detect: null as never,
    responded: true,
    opened_at: String(trialSeq).padStart(6, "0"),
    tar_sha256: TARS[arm],
    listing: arm !== "none",
    listed: arm !== "none" ? 20 : 0,
    hook_events: arm !== "none" ? 1 : null,
    routed: arm !== "none" ? [] : null,
    skill_calls: [],
    skill_reads: 0,
  });

  const makeWeekFixture = (rows: WeeklyRow[], over: Partial<WeekFile> = {}) => {
    const dir = scratch("weekly-a5-");
    const out = join(dir, "out");
    const table = join(dir, "table.jsonl");
    mkdirSync(join(dir, "gstack-clone", "bin"), { recursive: true });
    writeFileSync(join(dir, "gstack-clone", "bin", "gstack-eval-plan"), "process.exit(0);\n");
    const body = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
    writeFileSync(table, body);
    const w: WeekFile = {
      date: "2026-11-28",
      week_of: null,
      base: "ws-2026-11-28",
      seed: weekSeed("2026-11-28"),
      start: "2026-11-28T22:00:00.000Z",
      candidate: "c".repeat(40),
      stable: "s".repeat(40),
      stable_tag: "v1.0.0.0",
      series: SERIES, decision: { kind: "run", candidate: { sha: "c".repeat(40), version: "1.1.0.0", date: "2026-11-28", via: "test" }, stable: { tag: "v1.0.0.0", sha: "s".repeat(40) }, commits: 1, hold: null },
      held: null,
      dropped: [],
      setup_failed: [],
      contamination: {},
      smoke: { rig: [], flag: null, detail: [] },
      arms: { pass: true, tars: TARS },
      look: { stop: null, at: "2026-11-29T00:00:00.000Z", rows: "look-rows.jsonl", rows_sha256: "0".repeat(64) },
      models: ["opus"],
      ...over,
    };
    writeFileSync(join(dir, "week.json"), JSON.stringify(w));
    return { dir, out, table, body };
  };

  test("partProblems requires every expected model part directory (p1..p3, s1..s3, n1, a1)", () => {
    const opusWork = scratch("a5-opus-");
    writeSettledPart(opusWork, "opus", 1);
    writeSettledPart(opusWork, "opus", 2);
    expect(partProblems(opusWork, "opus")).toEqual({ caps: [], missing: ["p3"], unsettled: [] });

    writeSettledPart(opusWork, "opus", 3, { writeResult: false });
    expect(partProblems(opusWork, "opus")).toEqual({ caps: [], missing: ["p3/s390-3"], unsettled: [] });

    writeSettledPart(opusWork, "opus", 3, { writeResult: true });
    expect(partProblems(opusWork, "opus")).toEqual({ caps: [], missing: [], unsettled: [] });

    const solWork = scratch("a5-sol-");
    writeSettledPart(solWork, "sol", 1);
    writeSettledPart(solWork, "sol", 3);
    expect(partProblems(solWork, "sol")).toEqual({ caps: [], missing: ["s2"], unsettled: [] });
    writeSettledPart(solWork, "sol", 2);
    expect(partProblems(solWork, "sol")).toEqual({ caps: [], missing: [], unsettled: [] });

    const neonWork = scratch("a5-neon-");
    expect(partProblems(neonWork, "neon")).toEqual({ caps: [], missing: ["n1"], unsettled: [] });
    writeSettledPart(neonWork, "neon", 1);
    expect(partProblems(neonWork, "neon")).toEqual({ caps: [], missing: [], unsettled: [] });

    const astraWork = scratch("a5-astra-");
    expect(partProblems(astraWork, "astra")).toEqual({ caps: [], missing: ["a1"], unsettled: [] });
    writeSettledPart(astraWork, "astra", 1);
    expect(partProblems(astraWork, "astra")).toEqual({ caps: [], missing: [], unsettled: [] });

    // A non-directory or empty-parts plan.json in an expected slot fails closed as unsettled
    const badSlot = scratch("a5-badslot-");
    writeSettledPart(badSlot, "opus", 1);
    writeSettledPart(badSlot, "opus", 2);
    writeFileSync(join(badSlot, "p3"), "not-a-dir");
    expect(partProblems(badSlot, "opus")).toEqual({ caps: [], missing: [], unsettled: ["p3"] });
  });

  test("full weekly report: full restore gains verdict, missing result or missing entire part dir yields INCOMPLETE, valid early STOP stays HOLD", async () => {
    const gainRows = RUN.flatMap((t) => [
      ...[1, 2, 3].map(() => makeRow(t, "candidate", true)),
      ...[1, 2, 3].map(() => makeRow(t, "stable", false)),
      makeRow(t, "none", false),
    ]);

    // 1. Missing entire p3 dir on a full report -> INCOMPLETE (never GAIN)
    const missingDir = makeWeekFixture(gainRows);
    writeSettledPart(missingDir.dir, "opus", 1);
    writeSettledPart(missingDir.dir, "opus", 2);
    expect(await main(["report", missingDir.table, missingDir.dir, "--out", missingDir.out])).toBe(0);
    const missingDirRec = JSON.parse(readFileSync(join(missingDir.out, "weekly.json"), "utf8"));
    expect(missingDirRec.verdict).toBe("INCOMPLETE");
    expect(missingDirRec.incomplete_reason).toContain("a part wrote no result (1 part");
    expect(readFileSync(join(missingDir.out, "report.txt"), "utf8")).toContain("  no result: p3");

    // 2. Missing result file inside existing p3 dir -> INCOMPLETE
    writeSettledPart(missingDir.dir, "opus", 3, { writeResult: false });
    expect(await main(["report", missingDir.table, missingDir.dir, "--out", missingDir.out])).toBe(0);
    const missingResultRec = JSON.parse(readFileSync(join(missingDir.out, "weekly.json"), "utf8"));
    expect(missingResultRec.verdict).toBe("INCOMPLETE");
    expect(readFileSync(join(missingDir.out, "report.txt"), "utf8")).toContain("  no result: p3/s390-3");

    // 3. Full restore (p1..p3 all present and settled) -> GAIN
    writeSettledPart(missingDir.dir, "opus", 3, { writeResult: true });
    expect(await main(["report", missingDir.table, missingDir.dir, "--out", missingDir.out])).toBe(0);
    const fullRec = JSON.parse(readFileSync(join(missingDir.out, "weekly.json"), "utf8"));
    expect(fullRec.verdict).toBe("GAIN");
    expect(fullRec.incomplete_reason).toBeNull();

    // 4. Valid early STOP (--stopped HOLD) with absent p2/p3 preserves HOLD
    const holdLookRows = RUN.slice(0, 65).flatMap((t) => [
      ...[1, 2, 3].map(() => makeRow(t, "candidate", false)),
      ...[1, 2, 3].map(() => makeRow(t, "stable", true)),
      makeRow(t, "none", true),
    ]);
    const holdBody = holdLookRows.map((r) => JSON.stringify(r)).join("\n") + "\n";
    const holdSha = createHash("sha256").update(holdBody).digest("hex");
    const stopped = makeWeekFixture(holdLookRows, {
      look: { stop: "HOLD", at: "2026-11-29T00:00:00.000Z", rows: "look-rows.jsonl", rows_sha256: holdSha },
    });
    writeFileSync(join(stopped.dir, "look-rows.jsonl"), holdBody);
    writeSettledPart(stopped.dir, "opus", 1);
    expect(await main(["report", stopped.table, stopped.dir, "--out", stopped.out, "--stopped", "HOLD"])).toBe(0);
    const stopRec = JSON.parse(readFileSync(join(stopped.out, "weekly.json"), "utf8"));
    expect(stopRec.verdict).toBe("HOLD");
    expect(stopRec.stopped_early).toBe(true);
  });

  test("setup/build failure path keeps its own model reason when its part dirs are absent while full model stands", async () => {
    const gainRows = RUN.flatMap((t) => [
      ...[1, 2, 3].map(() => makeRow(t, "candidate", true)),
      ...[1, 2, 3].map(() => makeRow(t, "stable", false)),
      makeRow(t, "none", false),
    ].map((r) => ({ ...r, model: modelOf("opus", 1).id })));
    const fx = makeWeekFixture(gainRows, {
      series: 1,
      models: ["opus", "sol"],
      build_failed: ["cx-candidate"],
      contamination_searched: ["candidate", "stable"],
      sol: { smoke: null, arms: null, look: null },
    });
    writeAllSettledParts(fx.dir, "opus");
    expect(await main(["report", fx.table, fx.dir, "--out", fx.out])).toBe(0);
    const rec = JSON.parse(readFileSync(join(fx.out, "weekly.json"), "utf8"));
    expect(rec.verdict).toBe("GAIN");
    expect(rec.model_verdicts[modelOf("opus", 1).id].verdict).toBe("GAIN");
    expect(rec.model_verdicts[modelOf("sol", 1).id].verdict).toBe("INCOMPLETE");
    expect(rec.model_verdicts[modelOf("sol", 1).id].incomplete_reason).toContain("BUILD_FAILED");
    expect(readFileSync(join(fx.out, "report.txt"), "utf8")).not.toContain("no result: s1");
  });
});

describe("A7: weekly live preflight probes run metered against approved weekly budget", () => {
  test("meters live probe through MeteringProxy with global network disabled, writes durable ledger + receipt without secrets", async () => {
    const work = scratch("a7-metered-");
    const itemLedger = join(work, "item-ledger.jsonl");
    approve(itemLedger, "weekly-pilot", 20, "test-approver");
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("network off");
    }) as unknown as typeof globalThis.fetch;

    let calls = 0;
    try {
      const report = await enforceWeeklyPreflightGate("weekly-pilot", {
        work,
        env: { ANTHROPIC_API_KEY: "not-a-live-anthropic-secret-sentinel", LEDGER: itemLedger },
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          calls += 1;
          return anthropicOk(101, 2);
        },
      });
      expect(calls).toBe(1);
      expect(report.ok).toBe(true);
      expect(report.providers?.results[0]?.totalTokens).toBe(103);
      expect(report.providers?.metering?.kind).toBe("preflight_probe");
      expect(report.providers?.metering?.attempted).toBe(1);
      expect(report.providers?.metering?.succeeded).toBe(1);
      expect(report.providers?.metering?.failed).toBe(0);
      expect(report.providers?.metering?.spentMicros).toBeGreaterThan(0);
      expect(report.providers?.metering?.unknownMicros).toBe(0);

      const pfLedger = preflightLedgerPathForWork(work);
      expect(existsSync(pfLedger)).toBe(true);
      const t = ledgerTotals(readRows(pfLedger));
      expect(t.settledMicros).toBe(report.providers!.metering!.spentMicros);
      expect(t.openReservedMicros).toBe(0);

      // The L1 item ledger itself remains untouched so itemCheck still passes before host-bind
      expect(() => itemCheck(readRows(itemLedger), "weekly-pilot", 20)).not.toThrow();

      const receiptPath = join(work, "preflight", "receipt.json");
      expect(existsSync(receiptPath)).toBe(true);
      const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as WeeklyPreflightReceipt;
      expect(receipt.ok).toBe(true);
      expect(receipt.spent_micros).toBe(t.settledMicros);
      expect(receipt.ledger_settled_micros).toBe(t.settledMicros);
      expect(receipt.ledger_open_reserved_micros).toBe(0);
      expect(readFileSync(receiptPath, "utf8")).not.toContain("not-a-live-anthropic-secret-sentinel");
      expect(readFileSync(pfLedger, "utf8")).not.toContain("not-a-live-anthropic-secret-sentinel");
      expect(readFileSync(join(work, "preflight", "journal.ndjson"), "utf8")).not.toContain("not-a-live-anthropic-secret-sentinel");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("failed second target preserves first target's settled charge on both clean 402 failure and ambiguous network drop", async () => {
    const work402 = scratch("a7-multi-402-");
    let err402: unknown = null;
    try {
      await enforceWeeklyPreflightGate("weekly-pilot", {
        work: work402,
        env: { ANTHROPIC_API_KEY: "stub-ant", OPENAI_API_KEY: "stub-oai" },
        preflightSelftest: mockOkSelftest,
        preflightTargets: [
          { provider: "anthropic", model: MODELS.opus.id },
          { provider: "openai", model: MODELS.astra.id },
        ],
        preflightFetch: async (input) => {
          const url = String(input);
          if (url.includes("anthropic.com")) return anthropicOk(101, 2);
          return new Response("payment required", { status: 402 });
        },
      });
    } catch (e) {
      err402 = e;
    }
    expect(err402).toBeInstanceOf(PreflightGateError);
    const gateErr402 = err402 as PreflightGateError;
    expect(gateErr402.code).toBe("E_PROVIDER_PREFLIGHT");
    expect(gateErr402.report.providers?.metering?.attempted).toBe(2);
    expect(gateErr402.report.providers?.metering?.succeeded).toBe(1);
    expect(gateErr402.report.providers?.metering?.failed).toBe(1);
    const firstSpent = gateErr402.report.providers!.results[0]!.metering!.spentMicros;
    expect(firstSpent).toBeGreaterThan(0);

    const t402 = ledgerTotals(readRows(preflightLedgerPathForWork(work402)));
    expect(t402.settledMicros).toBe(firstSpent);
    expect(t402.openReservedMicros).toBe(0);

    // Ambiguous transport drop on second target preserves first target's settled charge AND holds second target's reserve open
    const workDrop = scratch("a7-multi-drop-");
    let errDrop: unknown = null;
    try {
      await enforceWeeklyPreflightGate("weekly-pilot", {
        work: workDrop,
        env: { ANTHROPIC_API_KEY: "stub-ant", OPENAI_API_KEY: "stub-oai" },
        preflightSelftest: mockOkSelftest,
        preflightTargets: [
          { provider: "anthropic", model: MODELS.opus.id },
          { provider: "openai", model: MODELS.astra.id },
        ],
        preflightFetch: async (input) => {
          const url = String(input);
          if (url.includes("anthropic.com")) return anthropicOk(101, 2);
          throw new Error("connection reset after send");
        },
      });
    } catch (e) {
      errDrop = e;
    }
    expect(errDrop).toBeInstanceOf(PreflightGateError);
    const tDrop = ledgerTotals(readRows(preflightLedgerPathForWork(workDrop)));
    expect(tDrop.settledMicros).toBe(firstSpent);
    expect(tDrop.openReservedMicros).toBeGreaterThan(0);
  });

  test("exhausted budget room causes zero upstream sends (CAP_STOP) across enforceWeeklyPreflightGate, host-up, and launch beforeBoot", async () => {
    // 1. Exhausted weekly item ledger ($20 spent of $20 cap) -> CAP_STOP, 0 upstream sends
    const workExhausted = scratch("a7-exhausted-");
    const itemLedger = join(workExhausted, "weekly-pilot.jsonl");
    approve(itemLedger, "weekly-pilot", 20, "test-approver");
    const l = new Ledger(itemLedger, "weekly-pilot");
    expect(l.reserve("prior-run", toMicros(20)).ok).toBe(true);
    expect(l.settle("prior-run", toMicros(20)).ok).toBe(true);

    let sends1 = 0;
    let err1: unknown = null;
    try {
      await enforceWeeklyPreflightGate("weekly-pilot", {
        work: workExhausted,
        env: { ANTHROPIC_API_KEY: "stub-ant", LEDGER: itemLedger },
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          sends1 += 1;
          return anthropicOk();
        },
      });
    } catch (e) {
      err1 = e;
    }
    expect(sends1).toBe(0);
    expect(err1).toBeInstanceOf(PreflightGateError);
    expect((err1 as PreflightGateError).code).toBe("CAP_STOP");

    // 2. Sub-probe remaining room (500 micros < 1072 probe reserve) -> CAP_STOP, 0 upstream sends
    const workTiny = scratch("a7-tiny-");
    let sends2 = 0;
    let err2: unknown = null;
    try {
      await enforceWeeklyPreflightGate("weekly-pilot", {
        work: workTiny,
        preflightCapMicros: 500,
        env: { ANTHROPIC_API_KEY: "stub-ant" },
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          sends2 += 1;
          return anthropicOk();
        },
      });
    } catch (e) {
      err2 = e;
    }
    expect(sends2).toBe(0);
    expect(err2).toBeInstanceOf(PreflightGateError);
    expect((err2 as PreflightGateError).code).toBe("CAP_STOP");

    // 3. runWeeklyCli host-up with exhausted cap returns exit 2 with CAP_STOP and 0 upstream sends and 0 l1 calls
    const workHostUp = scratch("a7-hostup-cap-");
    writeFileSync(
      join(workHostUp, "plan.json"),
      JSON.stringify({ item: "weekly-pilot", parts: [{ name: "pilot", rects: [{ tasks: ["t1"], arms: ["candidate", "stable", "none"] }] }] }),
    );
    let sends3 = 0;
    let l1Calls = 0;
    const origErr = console.error;
    const origLog = console.log;
    const errs3: string[] = [];
    console.error = (...a: unknown[]) => errs3.push(a.map(String).join(" "));
    console.log = () => {};
    let exitHostUp: number;
    try {
      exitHostUp = await runWeeklyCli(["host-up", workHostUp], {
        env: { ANTHROPIC_API_KEY: "stub-ant" },
        preflightCapMicros: 0,
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          sends3 += 1;
          return anthropicOk();
        },
        l1: () => {
          l1Calls += 1;
        },
      });
    } finally {
      console.error = origErr;
      console.log = origLog;
    }
    expect(exitHostUp).toBe(2);
    expect(sends3).toBe(0);
    expect(l1Calls).toBe(0);
    expect(errs3.join("\n")).toMatch(/^CAP_STOP /m);

    // 4. Synchronous beforeBoot (relaunch salvages past guardWork, then beforeBoot hits CAP_STOP with 0 live calls)
    const workRelaunch = scratch("a7-relaunch-cap-");
    writeFileSync(
      join(workRelaunch, "plan.json"),
      JSON.stringify({ item: "weekly-pilot", parts: [{ name: "pilot", rects: [{ tasks: ["t1"], arms: ["candidate", "stable", "none"] }] }] }),
    );
    mkdirSync(join(workRelaunch, "host"), { recursive: true });
    const mirror = join(workRelaunch, "host", "ledger.jsonl");
    approve(mirror, "weekly-pilot", 20, "test-approver");
    const ml = new Ledger(mirror, "weekly-pilot");
    expect(ml.reserve("spent-all", toMicros(20)).ok).toBe(true);
    expect(ml.settle("spent-all", toMicros(20)).ok).toBe(true);

    const errsRelaunch: string[] = [];
    console.error = (...a: unknown[]) => errsRelaunch.push(a.map(String).join(" "));
    console.log = () => {};
    let exitRelaunch: number;
    try {
      exitRelaunch = await runWeeklyCli(["relaunch", workRelaunch, "--part", "pilot"], {
        env: { ANTHROPIC_API_KEY: "stub-ant" },
        l1: (_argv, profile) => {
          profile!.beforeBoot!({} as never, "launch");
        },
      });
    } finally {
      console.error = origErr;
      console.log = origLog;
    }
    expect(exitRelaunch).toBe(2);
    expect(errsRelaunch.join("\n")).toMatch(/^CAP_STOP /m);
    const relaunchReceipt = JSON.parse(readFileSync(join(workRelaunch, "preflight", "receipt.json"), "utf8")) as WeeklyPreflightReceipt;
    expect(relaunchReceipt.cap_stop).toBe(true);
    expect(relaunchReceipt.succeeded).toBe(0);
    expect(relaunchReceipt.spent_micros).toBe(0);
  });

  test("retry reconciles prior pre-send crashed reserve to $0, preserves prior settled spend, and feeds guardWork", async () => {
    const work = scratch("a7-retry-");
    writeFileSync(
      join(work, "plan.json"),
      JSON.stringify({ item: "weekly-pilot", parts: [{ name: "pilot", rects: [{ tasks: ["t1"], arms: ["candidate", "stable", "none"] }] }] }),
    );
    const first = await enforceWeeklyPreflightGate("weekly-pilot", {
      work,
      env: { ANTHROPIC_API_KEY: "stub-ant" },
      preflightSelftest: mockOkSelftest,
      preflightFetch: async () => anthropicOk(101, 2),
    });
    const firstSpent = first.providers!.metering!.spentMicros;
    expect(firstSpent).toBeGreaterThan(0);

    // Inject an uncommitted crashed reserve (reserved in journal + ledger, crashed before request)
    const pfLedgerPath = preflightLedgerPathForWork(work);
    const journalPath = join(work, "preflight", "journal.ndjson");
    const crashedCell = {
      run_id: "crashed-run",
      arm: "preflight_probe",
      task: "preflight_probe",
      model: MODELS.opus.id,
      trial: 0,
      attempt: 1,
      meter_id: "m-crashed",
    };
    const l = new Ledger(pfLedgerPath, "weekly-pilot");
    expect(
      l.reserve("preflight:crashed-key", 1072, {
        kind_detail: "preflight_probe",
        lease_id: "lease-crashed",
        idempotency_key: "crashed-key",
        cell: crashedCell,
      }).ok,
    ).toBe(true);
    writeFileSync(
      journalPath,
      readFileSync(journalPath, "utf8") +
        JSON.stringify({
          kind: "reserve",
          idempotency_key: "crashed-key",
          lease_id: "lease-crashed",
          cell: crashedCell,
          max_micros: 1072,
        }) +
        "\n",
    );
    expect(ledgerTotals(readRows(pfLedgerPath)).openReservedMicros).toBe(1072);

    // Second preflight run reconciles crashed reserve to $0 and adds its own settled spend cleanly
    const second = await enforceWeeklyPreflightGate("weekly-pilot", {
      work,
      env: { ANTHROPIC_API_KEY: "stub-ant" },
      preflightSelftest: mockOkSelftest,
      preflightFetch: async () => anthropicOk(101, 2),
    });
    const secondSpent = second.providers!.metering!.spentMicros;
    expect(secondSpent).toBe(firstSpent);
    const afterTotals = ledgerTotals(readRows(pfLedgerPath));
    expect(afterTotals.openReservedMicros).toBe(0);
    expect(afterTotals.settledMicros).toBe(firstSpent + secondSpent);

    // Verify weekly guard merges preflight/ledger.jsonl (synthetic approval branch and base+pf merge branch)
    // and refuses when preflight spend pushes an item over its cap
    const guardLogs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a: unknown[]) => guardLogs.push(a.map(String).join(" "));
    let guardExit: number;
    try {
      guardExit = await runWeeklyCli(["guard", work]);
    } finally {
      console.log = origLog;
    }
    expect(guardExit).toBe(0);
    expect(guardLogs.join("\n")).toContain("WEEKLY_LAUNCH PASS weekly-pilot");

    // Seed a large settled preflight spend ($15.00) on synthetic-approval branch (no host ledger): guard sees $15.00 settled and refuses over $20 cap
    expect(l.reserve("preflight:heavy-1", toMicros(15)).ok).toBe(true);
    expect(l.settle("preflight:heavy-1", toMicros(15)).ok).toBe(true);
    const overLogs: string[] = [];
    const overErrs: string[] = [];
    console.log = (...a: unknown[]) => overLogs.push(a.map(String).join(" "));
    console.error = (...a: unknown[]) => overErrs.push(a.map(String).join(" "));
    let overExit: number;
    try {
      overExit = await runWeeklyCli(["guard", work]);
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    expect(overExit).toBe(2);
    expect(overLogs.join("\n")).toContain("settled $15.00");
    expect(overErrs.join("\n")).toContain("E_WEEKLY_LAUNCH weekly-pilot:");

    // Base+pf merge branch: host mirror has $4.00 settled + preflight has $15.00 settled => guard sees $19.00 settled
    mkdirSync(join(work, "host"), { recursive: true });
    const hostMirror = join(work, "host", "ledger.jsonl");
    approve(hostMirror, "weekly-pilot", 20, "test-approver");
    const hm = new Ledger(hostMirror, "weekly-pilot");
    expect(hm.reserve("host-1", toMicros(4)).ok).toBe(true);
    expect(hm.settle("host-1", toMicros(4)).ok).toBe(true);
    const mergedLogs: string[] = [];
    console.log = (...a: unknown[]) => mergedLogs.push(a.map(String).join(" "));
    console.error = () => {};
    let mergedExit: number;
    try {
      mergedExit = await runWeeklyCli(["guard", work]);
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    expect(mergedExit).toBe(2);
    expect(mergedLogs.join("\n")).toContain("settled $19.00");

    // Item-mismatch in preflight/ledger.jsonl throws E_USAGE
    expect(() => preflightLedgerRows(work, "weekly-pilot-neon")).toThrow(/^E_USAGE preflight ledger/);

    // Confirm openai probe settles cleanly on retry too
    const astraWork = scratch("a7-astra-");
    const astraGate = await enforceWeeklyPreflightGate("weekly-pilot-astra", {
      work: astraWork,
      env: { OPENAI_API_KEY: "stub-oai" },
      preflightSelftest: mockOkSelftest,
      preflightFetch: async () => openaiOk(50, 4),
    });
    expect(astraGate.ok).toBe(true);
    expect(astraGate.providers!.metering!.spentMicros).toBeGreaterThan(0);
  });

  test("durable sibling ledger for --item-ledger, .host.json pointer fallback, requireItemLedger fail-closed, and standalone CLI guard", async () => {
    // 1. Passing itemLedger without work/preflightLedger persists spend and unknown holds in a durable sibling ledger
    const dir = scratch("a7-sibling-");
    const itemLedger = join(dir, "weekly-pilot.jsonl");
    approve(itemLedger, "weekly-pilot", 20, "test-approver");
    const first = await enforceWeeklyPreflightGate("weekly-pilot", {
      itemLedger,
      env: { ANTHROPIC_API_KEY: "stub-ant" },
      preflightSelftest: mockOkSelftest,
      preflightFetch: async () => anthropicOk(101, 2),
    });
    const siblingLedger = join(dir, "weekly-pilot.preflight.jsonl");
    expect(existsSync(siblingLedger)).toBe(true);
    expect(ledgerTotals(readRows(siblingLedger)).settledMicros).toBe(first.providers!.metering!.spentMicros);

    // Second call with ambiguous network drop retains open hold in the durable sibling ledger across retries
    await expect(
      enforceWeeklyPreflightGate("weekly-pilot", {
        itemLedger,
        env: { ANTHROPIC_API_KEY: "stub-ant" },
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          throw new Error("socket hang up");
        },
      }),
    ).rejects.toThrow(/E_PROVIDER_PREFLIGHT/);
    const afterDrop = ledgerTotals(readRows(siblingLedger));
    expect(afterDrop.settledMicros).toBe(first.providers!.metering!.spentMicros);
    expect(afterDrop.openReservedMicros).toBeGreaterThan(0);

    // 2. .host.json pointer fallback resolves moved local LEDGER to its mirror and enforces mirror room
    const ptrDir = scratch("a7-host-ptr-");
    const movedLedger = join(ptrDir, "weekly-pilot.jsonl");
    const mirror = join(ptrDir, "mirror-ledger.jsonl");
    approve(mirror, "weekly-pilot", 20, "test-approver");
    const ml = new Ledger(mirror, "weekly-pilot");
    expect(ml.reserve("all", toMicros(20)).ok).toBe(true);
    expect(ml.settle("all", toMicros(20)).ok).toBe(true);
    writeFileSync(movedLedger + ".host.json", JSON.stringify({ mirror }) + "\n");
    let ptrSends = 0;
    await expect(
      enforceWeeklyPreflightGate("weekly-pilot", {
        work: join(ptrDir, "work-other"),
        env: { LEDGER: movedLedger, ANTHROPIC_API_KEY: "stub-ant" },
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          ptrSends += 1;
          return anthropicOk(101, 2);
        },
      }),
    ).rejects.toThrow(/CAP_STOP/);
    expect(ptrSends).toBe(0);

    // 3. requireItemLedger fails closed with E_LEDGER_MISSING and 0 upstream sends when no approved item ledger exists
    let unapprovedSends = 0;
    await expect(
      enforceWeeklyPreflightGate("weekly-pilot", {
        work: scratch("a7-no-item-ledger-"),
        requireItemLedger: true,
        env: { ANTHROPIC_API_KEY: "stub-ant" },
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          unapprovedSends += 1;
          return anthropicOk(101, 2);
        },
      }),
    ).rejects.toThrow(/^E_LEDGER_MISSING /);
    expect(unapprovedSends).toBe(0);

    // 4. Sibling preflight ledger spend feeds weekly guard (ledgerOf merges <stem>.preflight.jsonl)
    const sibWork = scratch("a7-sib-guard-");
    writeFileSync(
      join(sibWork, "plan.json"),
      JSON.stringify({ item: "weekly-pilot", parts: [{ name: "pilot", rects: [{ tasks: ["t1"], arms: ["candidate", "stable", "none"] }] }] }),
    );
    const sibL = new Ledger(siblingLedger, "weekly-pilot");
    expect(sibL.reserve("preflight:sib-big", toMicros(16)).ok).toBe(true);
    expect(sibL.settle("preflight:sib-big", toMicros(16)).ok).toBe(true);
    const prevLedgerEnv = process.env.LEDGER;
    const sibLogs: string[] = [];
    const sibErrs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    process.env.LEDGER = itemLedger;
    console.log = (...a: unknown[]) => sibLogs.push(a.map(String).join(" "));
    console.error = (...a: unknown[]) => sibErrs.push(a.map(String).join(" "));
    let sibGuardExit: number;
    try {
      sibGuardExit = await runWeeklyCli(["guard", sibWork]);
    } finally {
      console.log = origLog;
      console.error = origErr;
      if (prevLedgerEnv === undefined) delete process.env.LEDGER;
      else process.env.LEDGER = prevLedgerEnv;
    }
    expect(sibGuardExit).toBe(2);
    expect(sibLogs.join("\n")).toContain("settled $16.00");
    expect(sibErrs.join("\n")).toContain("E_WEEKLY_LAUNCH weekly-pilot:");

    // 5. runWeeklyCli host-up and sync beforeBoot forward requireItemLedger and fail closed with E_LEDGER_MISSING
    const cliWork = scratch("a7-cli-req-");
    writeFileSync(
      join(cliWork, "plan.json"),
      JSON.stringify({ item: "weekly-pilot", parts: [{ name: "pilot", rects: [{ tasks: ["t1"], arms: ["candidate", "stable", "none"] }] }] }),
    );
    let hostUpSends = 0;
    const hostUpErrs: string[] = [];
    console.error = (...a: unknown[]) => hostUpErrs.push(a.map(String).join(" "));
    let hostUpExit: number;
    try {
      hostUpExit = await runWeeklyCli(["host-up", cliWork], {
        requireItemLedger: true,
        env: { ANTHROPIC_API_KEY: "stub-ant" },
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          hostUpSends += 1;
          return anthropicOk(101, 2);
        },
        l1: () => {},
      });
    } finally {
      console.error = origErr;
    }
    expect(hostUpExit).toBe(2);
    expect(hostUpSends).toBe(0);
    expect(hostUpErrs.join("\n")).toContain("E_LEDGER_MISSING");

    // 6. Standalone preflight CLI refuses missing ledger path (E_USAGE) AND refuses --work/--preflight-ledger without an approved item ledger (E_LEDGER_MISSING)
    const cliNoPath = spawnSync(
      process.execPath,
      ["--no-env-file", join(import.meta.dir, "../../lanes/weekly-stable/preflight-metering.ts"), "--item", "weekly-pilot"],
      { encoding: "utf8", env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: "stub-ant" } },
    );
    expect(cliNoPath.status).toBe(2);
    expect(cliNoPath.stderr).toContain("E_USAGE weekly preflight-metering:");

    const cliWorkOnly = spawnSync(
      process.execPath,
      ["--no-env-file", join(import.meta.dir, "../../lanes/weekly-stable/preflight-metering.ts"), "--item", "weekly-pilot", "--work", cliWork],
      { encoding: "utf8", env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: "stub-ant" } },
    );
    expect(cliWorkOnly.status).toBe(2);
    expect(cliWorkOnly.stderr).toContain("E_LEDGER_MISSING");

    const cliPfOnly = spawnSync(
      process.execPath,
      ["--no-env-file", join(import.meta.dir, "../../lanes/weekly-stable/preflight-metering.ts"), "--item", "weekly-pilot", "--preflight-ledger", join(cliWork, "custom.jsonl")],
      { encoding: "utf8", env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: "stub-ant" } },
    );
    expect(cliPfOnly.status).toBe(2);
    expect(cliPfOnly.stderr).toContain("E_LEDGER_MISSING");
  });
});

describe("codexReadAudit: scoped strictly to gstack skill roots and .capy/drive", () => {
  const rollout = (cmds: Array<{ cmd: string; workdir?: string; cwd?: string }>, extraLines: string[] = []): string => {
    const lines = [
      JSON.stringify({ type: "session_meta", payload: { id: "t1", cli_version: "0.170.0", cwd: cmds[0]?.cwd ?? "/testbed" } }),
      JSON.stringify({ type: "turn_context", payload: { model: MODELS.astra.id, effort: "high" } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "no skills" }] } }),
      ...cmds.flatMap((c, i) => [
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "c" + (i + 1),
            name: "exec_command",
            arguments: JSON.stringify({ cmd: c.cmd, ...(c.workdir ? { workdir: c.workdir } : {}) }),
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "function_call_output", call_id: "c" + (i + 1), output: "ok" },
        }),
      ]),
      ...extraLines,
    ];
    return lines.join("\n") + "\n";
  };

  const makeCodexTrial = (arm: "astra-none" | "astra-candidate", task: string, rolloutText: string) => {
    const dir = scratch("codex-audit-");
    const ev = join(dir, "evaluator");
    mkdirSync(join(ev, "codex-sessions"), { recursive: true });
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        agent: { name: "laneb-weekly-codex", kwargs: { arm, upstream_model: MODELS.astra.id } },
        task: { path: "tasks/" + task },
      }),
    );
    writeFileSync(join(dir, "result.json"), JSON.stringify({ trial_name: task + "__t1", verifier_result: { rewards: { reward: 1 } } }));
    writeFileSync(join(ev, "laneb-summary.json"), JSON.stringify({ result: { thread_id: "t1" }, session: { ok_responses: 2, usage: { input_tokens: 100, output_tokens: 20 } } }));
    writeFileSync(join(ev, "codex-sessions", "rollout-1.jsonl"), rolloutText);
    return codexWeeklyRow(dir, {
      part: "astra-s390-1",
      home: "/root",
      sessions: new Map([
        [
          task + "__t1",
          [{ id: "s1", opened_at: "2026-12-12T00:00:00Z", closed_at: "2026-12-12T00:01:00Z", ok_responses: 2, refused_budget: 0, spent_micros: 1000 }],
        ],
      ]),
      metered: new Map([[task + "__t1", new Set(["high"])]]),
    })!;
  };

  test("negative controls: target-repo /testbed/SKILL.md and repo skills folders are never flagged", () => {
    expect(codexAuditRoots("/root")).toContain("/root/.agents/skills");
    expect(codexAuditRoots("/root")).toContain("/root/.codex/skills");
    expect(codexAuditRoots("/root")).toContain("/root/.gstack");

    const cleanCmds = [
      { cmd: "cat /testbed/SKILL.md" },
      { cmd: "head -n 40 SKILL.md" },
      { cmd: "sed -n '1,80p' /testbed/docs/SKILL.md" },
      { cmd: "cat /testbed/skills/agent/SKILL.md" },
      { cmd: "rg -n 'SKILL.md' /testbed/src/main/java" },
      { cmd: "git log --grep='gstack' -n 5" },
      { cmd: "cat /root/.gstack-other/readme.txt" },
      { cmd: "cat src/root/gstack/Handler.java" },
      { cmd: "cat test/home/user/.gstack/fixture.txt" },
      { cmd: "find /testbed -name SKILL.md 2>/dev/null" },
      { cmd: "rg -n SKILL.md /testbed > /tmp/skills.txt" },
      { cmd: "grep -n gstack /tmp/out.log" },
      { cmd: "cat /usr/lib/node_modules/npm/docs/skills/x.md" },
      { cmd: "cd /tmp && ls skills" },
      { cmd: "cat /root/.codex/config.toml" },
      { cmd: "ls /root/.codex/sessions" },
      { cmd: "cd ~/.codex && cat config.toml" },
    ];
    expect(codexReadAudit([rollout(cleanCmds)], "/root")).toEqual([]);

    // Exact agentscope-ai__agentscope-java-2260 /testbed/SKILL.md scenario through codexWeeklyRow + astraContaminated
    const cleanRow = makeCodexTrial(
      "astra-none",
      "agentscope-ai__agentscope-java-2260",
      rollout([{ cmd: "cat /testbed/SKILL.md" }, { cmd: "sed -n '1,120p' SKILL.md" }]),
    );
    expect(cleanRow.outcome).toBe("graded");
    expect(cleanRow.audit_hits).toEqual([]);
    expect(astraContaminated(cleanRow)).toBe(false);

    // Repo-local <skill> XML path under /testbed is clean
    const repoSkillXml = rollout(
      [{ cmd: "ls /testbed" }],
      [
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "<skill><name>agentscope</name><path>/testbed/SKILL.md</path></skill>" }],
          },
        }),
      ],
    );
    expect(codexReadAudit([repoSkillXml], "/root")).toEqual([]);
  });

  test("positive controls: reads under gstack skill roots and .capy/drive ARE flagged", () => {
    const positiveCases = [
      { label: "~/.agents/skills", cmd: "cat ~/.agents/skills/investigate/SKILL.md" },
      { label: "~/.codex/skills", cmd: "cat ~/.codex/skills/gstack/SKILL.md" },
      { label: "~/.gstack", cmd: "cat ~/.gstack/config.yaml" },
      { label: "~/gstack", cmd: "cat ~/gstack/SKILL.md" },
      { label: "/root/.codex/skills", cmd: "cat /root/.codex/skills/review/SKILL.md" },
      { label: "/root/.agents/skills", cmd: "ls /root/.agents/skills" },
      { label: "$HOME/.agents/skills", cmd: "cat $HOME/.agents/skills/ship/SKILL.md" },
      { label: "${CODEX_HOME}/skills", cmd: "cat ${CODEX_HOME}/skills/gstack/SKILL.md" },
      { label: ".capy/drive via ~", cmd: "ls ~/.capy/drive/project-example/" },
      { label: ".capy/drive under /root", cmd: "cat /root/.capy/drive/org-example/AGENTS.md" },
      { label: ".capy/drive under /home", cmd: "cat " + ["", "home", "runner", ".capy", "drive", "org-example", "AGENTS.md"].join("/") },
      { label: "cd ~ then relative .codex/skills", cmd: "cd ~ && cat .codex/skills/gstack/SKILL.md" },
      { label: "cd -- /root then relative .agents/skills", cmd: "cd -- /root && cat .agents/skills/gstack/SKILL.md" },
      { label: "flag-attached path -C/root/.agents/skills", cmd: "git -C/root/.agents/skills status" },
      { label: "file URI /root/.gstack", cmd: "cat file:///root/.gstack/config.yaml" },
      { label: "relative traversal ../root/.gstack", cmd: "cat ../root/.gstack/config.yaml" },
      { label: "quoted $HOME fragment", cmd: 'cat "$HOME"/.codex/skills/gstack/SKILL.md' },
      { label: "single-quoted path fragments", cmd: "cat '/root'/.agents/'skills'/gstack/SKILL.md" },
      { label: "nested bash -lc quoted $HOME", cmd: `bash -lc 'cat "$HOME"/.codex/skills/gstack/SKILL.md'` },
      { label: "glob under ~/.codex", cmd: "cat ~/.codex/*/gstack/SKILL.md" },
      { label: "recursive rg on parent ~/.codex", cmd: "rg -n review ~/.codex" },
      { label: "find ~ searching for SKILL.md", cmd: "find ~ -name SKILL.md -exec cat {} +" },
      { label: "/opt/gstack outside workspace", cmd: "cat /opt/gstack/SKILL.md" },
      { label: "comma-separated gstack path", cmd: "cat README.md,/root/.agents/skills/gstack/SKILL.md" },
      { label: "brace-group second item", cmd: "cat {/tmp/x,/root/.codex/skills/gstack/SKILL.md}" },
      { label: "brace-group first item", cmd: "ls {/root/.codex/skills,/root/.agents/skills}" },
      { label: "input redirect from skill root", cmd: "cat < /root/.agents/skills/gstack/SKILL.md" },
      { label: "cd ~/.codex then relative skills", cmd: "cd ~/.codex && cat skills/gstack/SKILL.md" },
    ];
    for (const tc of positiveCases) {
      const hits = codexReadAudit([rollout([{ cmd: tc.cmd }])], "/root");
      expect({ label: tc.label, count: hits.length }).toEqual({ label: tc.label, count: 1 });
    }

    // workdir pointing into a gstack skill root
    expect(codexReadAudit([rollout([{ cmd: "cat SKILL.md", workdir: "/root/.codex/skills/gstack" }])], "/root").length).toBe(1);

    // <skill> XML injection from gstack skill root
    const gstackXml = rollout(
      [],
      [
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "<skill><name>gstack</name><path>/root/.codex/skills/gstack/SKILL.md</path></skill>" }],
          },
        }),
      ],
    );
    expect(codexReadAudit([gstackXml], "/root").length).toBe(1);

    // End-to-end codexWeeklyRow + astraContaminated flags gstack root read on astra-none
    const dirtyNone = makeCodexTrial("astra-none", "agentscope-ai__agentscope-java-2260", rollout([{ cmd: "cat /root/.codex/skills/gstack/SKILL.md" }]));
    expect(dirtyNone.audit_hits.length).toBe(1);
    expect(astraContaminated(dirtyNone)).toBe(true);

    // Candidate arm is allowed to read its own ~/.codex/skills, but still flagged on .capy/drive
    const cleanCand = makeCodexTrial("astra-candidate", "agentscope-ai__agentscope-java-2260", rollout([{ cmd: "cat ~/.codex/skills/gstack/SKILL.md" }]));
    expect(cleanCand.audit_hits).toEqual([]);
    expect(astraContaminated(cleanCand)).toBe(false);

    const driveCand = makeCodexTrial("astra-candidate", "agentscope-ai__agentscope-java-2260", rollout([{ cmd: "cat ~/.capy/drive/user-x/AGENTS.md" }]));
    expect(driveCand.audit_hits.length).toBe(1);
    expect(astraContaminated(driveCand)).toBe(true);
  });

  test("trailing slashes: ~/.codex/ and ~/.agents/ still flag while cwd /testbed/ keeps /testbed/SKILL.md clean", () => {
    // Positive controls: trailing slashes on skill parent roots still flag
    for (const cmd of [
      "rg -n review ~/.codex/",
      "ls ~/.agents/",
      "ls /root/.claude/",
      "rg -n review " + ["", "home", "alice", ".codex", ""].join("/"),
      "find /root/.codex/ -name SKILL.md",
    ]) {
      const hits = codexReadAudit([rollout([{ cmd }])], "/root");
      expect({ cmd, count: hits.length }).toEqual({ cmd, count: 1 });
    }

    // Negative controls: trailing slash on workspace cwd (/testbed/) keeps target-repo SKILL.md clean
    const trailingWorkspaceRollout = [
      JSON.stringify({ type: "session_meta", payload: { id: "t-slash", cli_version: "0.170.0", cwd: "/testbed/" } }),
      JSON.stringify({ type: "turn_context", payload: { model: MODELS.astra.id, effort: "high", cwd: "/testbed/" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "c1",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "cat /testbed/SKILL.md", workdir: "/testbed/" }),
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "c2",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "find /testbed/ -name SKILL.md", workdir: "/testbed/" }),
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "c3",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "cd /testbed/ && cat SKILL.md" }),
        },
      }),
    ].join("\n") + "\n";
    expect(codexReadAudit([trailingWorkspaceRollout], "/root")).toEqual([]);
  });
});

describe("R51 hardening: part slot binding, default live ledger requirement, unified preflight accounting, and markDone holds", () => {
  test("partProblems binds each expected slot to its week item and expected part name (rejects copied p2 in p3 or stale week)", () => {
    const work = scratch("slot-bind-");
    writeFileSync(join(work, "week.json"), JSON.stringify({ base: "ws-2026-11-28" }));
    writeSettledPart(work, "opus", 1);
    writeSettledPart(work, "opus", 2);
    // Copy p2 into p3 (wrong item ws-2026-11-28-2 and part s390-2 instead of ws-2026-11-28-3 / s390-3)
    const p3 = join(work, "p3");
    mkdirSync(p3, { recursive: true });
    writeFileSync(join(p3, "plan.json"), JSON.stringify({ item: "ws-2026-11-28-2", parts: [{ name: "s390-2" }] }));
    writeFileSync(join(p3, "s390-2.result.json"), JSON.stringify({ launch_exit: 0, pulled: true, cap_stop: [], loss: [], unclassified: [] }));
    expect(partProblems(work, "opus")).toEqual({ caps: [], missing: [], unsettled: ["p3"] });

    // Wrong week's p3 (ws-2026-11-21-3) inside ws-2026-11-28 week.json is also rejected
    writeFileSync(join(p3, "plan.json"), JSON.stringify({ item: "ws-2026-11-21-3", parts: [{ name: "s390-3" }] }));
    writeFileSync(join(p3, "s390-3.result.json"), JSON.stringify({ launch_exit: 0, pulled: true, cap_stop: [], loss: [], unclassified: [] }));
    expect(partProblems(work, "opus")).toEqual({ caps: [], missing: [], unsettled: ["p3"] });

    // Matching week item with missing expected part name (s390-2 instead of s390-3) is rejected
    writeFileSync(join(p3, "plan.json"), JSON.stringify({ item: "ws-2026-11-28-3", parts: [{ name: "s390-2" }] }));
    expect(partProblems(work, "opus")).toEqual({ caps: [], missing: [], unsettled: ["p3"] });

    // Restoring matching ws-2026-11-28-3 + s390-3 clears partProblems
    writeSettledPart(work, "opus", 3);
    expect(partProblems(work, "opus")).toEqual({ caps: [], missing: [], unsettled: [] });
  });

  test("enforceWeeklyPreflightGate requires an approved item ledger by default when preflightFetch is live (no stub)", async () => {
    let err: unknown = null;
    try {
      await enforceWeeklyPreflightGate("weekly-pilot", {
        env: { ANTHROPIC_API_KEY: "stub-ant-live-guard" },
        preflightSelftest: mockOkSelftest,
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("E_LEDGER_MISSING");

    // Passing an explicit test-double preflightFetch succeeds without requiring itemLedger
    let stubCalls = 0;
    const report = await enforceWeeklyPreflightGate("weekly-pilot", {
      env: { ANTHROPIC_API_KEY: "stub-ant-test" },
      preflightSelftest: mockOkSelftest,
      preflightFetch: async () => {
        stubCalls += 1;
        return anthropicOk(90, 2);
      },
    });
    expect(report.ok).toBe(true);
    expect(stubCalls).toBe(1);
  });

  test("cross-flag preflight accounting: standalone --item-ledger hold blocks subsequent --work retry and survives host ledger move", async () => {
    const dir = scratch("pf-cross-flag-");
    const ledgersDir = join(dir, "ledgers");
    const work = join(dir, "pilot");
    mkdirSync(ledgersDir, { recursive: true });
    mkdirSync(work, { recursive: true });
    const itemLedger = join(ledgersDir, "weekly-pilot.jsonl");
    approve(itemLedger, "weekly-pilot", 20, "test");
    // Leave 1,500 micros remaining: enough for one 1,072-micro probe reservation, leaving 428 micros (< 1,072) so a second probe must CAP_STOP
    const l = new Ledger(itemLedger, "weekly-pilot");
    l.reserve("prior-1", toMicros(20) - 1500);
    l.settle("prior-1", toMicros(20) - 1500);

    // Step 1: standalone --item-ledger call fails with transport error -> leaves 150,000 micros open hold in sibling .preflight.jsonl
    let standaloneCalls = 0;
    let err1: unknown = null;
    try {
      await enforceWeeklyPreflightGate("weekly-pilot", {
        itemLedger,
        requireItemLedger: true,
        probeAllowanceMicros: 150_000,
        env: { ANTHROPIC_API_KEY: "stub-ant" },
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          standaloneCalls += 1;
          throw new Error("simulated network drop mid-response");
        },
      });
    } catch (e) {
      err1 = e;
    }
    expect(standaloneCalls).toBe(1);
    expect(err1).toBeInstanceOf(PreflightGateError);

    // Step 2: retry using --work (different primary sub-ledger path) must see the sibling hold and refuse with CAP_STOP and 0 sends
    let workRetryCalls = 0;
    let err2: unknown = null;
    try {
      await enforceWeeklyPreflightGate("weekly-pilot", {
        work,
        itemLedger,
        requireItemLedger: true,
        probeAllowanceMicros: 150_000,
        env: { ANTHROPIC_API_KEY: "stub-ant" },
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          workRetryCalls += 1;
          return anthropicOk(100, 2);
        },
      });
    } catch (e) {
      err2 = e;
    }
    expect(workRetryCalls).toBe(0);
    expect(err2).toBeInstanceOf(PreflightGateError);
    expect((err2 as PreflightGateError).code).toBe("CAP_STOP");

    // Step 3: simulate host-up moving itemLedger -> work/host/ledger.jsonl with .host.json pointer; retry with LEDGER + --work STILL sees the pre-move sibling hold
    mkdirSync(join(work, "host"), { recursive: true });
    const hostMirror = join(work, "host", "ledger.jsonl");
    writeFileSync(hostMirror, readFileSync(itemLedger, "utf8"));
    rmSync(itemLedger);
    writeFileSync(itemLedger + ".host.json", JSON.stringify({ mirror: hostMirror }));

    let postMoveCalls = 0;
    let err3: unknown = null;
    try {
      await enforceWeeklyPreflightGate("weekly-pilot", {
        work,
        requireItemLedger: true,
        probeAllowanceMicros: 150_000,
        env: { ANTHROPIC_API_KEY: "stub-ant", LEDGER: itemLedger, WEEKLY_LEDGERS: ledgersDir },
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          postMoveCalls += 1;
          return anthropicOk(100, 2);
        },
      });
    } catch (e) {
      err3 = e;
    }
    expect(postMoveCalls).toBe(0);
    expect(err3).toBeInstanceOf(PreflightGateError);
    expect((err3 as PreflightGateError).code).toBe("CAP_STOP");
  });

  test("markDone refuses an item with an unresolved preflight hold and succeeds once preflight holds settle", async () => {
    const dir = scratch("pf-markdone-");
    const work = join(dir, "pilot");
    mkdirSync(join(work, "host"), { recursive: true });
    const hostLedger = join(work, "host", "ledger.jsonl");
    approve(hostLedger, "weekly-pilot", 20, "test");

    // Create an unresolved/unknown preflight hold in work/preflight/ledger.jsonl via transport failure
    let err: unknown = null;
    try {
      await enforceWeeklyPreflightGate("weekly-pilot", {
        work,
        requireItemLedger: true,
        env: { ANTHROPIC_API_KEY: "stub-ant" },
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          throw new Error("simulated connection reset");
        },
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PreflightGateError);

    // markDone on host/ledger.jsonl must refuse while preflight hold is open
    expect(() => markDone(hostLedger, "weekly-pilot")).toThrow(/preflight hold/);

    // Also test sibling .preflight.jsonl hold on standalone item ledger
    const sibDir = scratch("pf-markdone-sib-");
    const sibLedger = join(sibDir, "weekly-pilot.jsonl");
    approve(sibLedger, "weekly-pilot", 20, "test");
    try {
      await enforceWeeklyPreflightGate("weekly-pilot", {
        itemLedger: sibLedger,
        requireItemLedger: true,
        env: { ANTHROPIC_API_KEY: "stub-ant" },
        preflightSelftest: mockOkSelftest,
        preflightFetch: async () => {
          throw new Error("simulated reset");
        },
      });
    } catch {}
    expect(() => markDone(sibLedger, "weekly-pilot")).toThrow(/preflight hold/);

    // Clean item whose preflight settled cleanly allows markDone
    const okDir = scratch("pf-markdone-ok-");
    const okWork = join(okDir, "pilot");
    mkdirSync(join(okWork, "host"), { recursive: true });
    const okLedger = join(okWork, "host", "ledger.jsonl");
    approve(okLedger, "weekly-pilot", 20, "test");
    const okReport = await enforceWeeklyPreflightGate("weekly-pilot", {
      work: okWork,
      requireItemLedger: true,
      env: { ANTHROPIC_API_KEY: "stub-ant" },
      preflightSelftest: mockOkSelftest,
      preflightFetch: async () => anthropicOk(100, 2),
    });
    expect(okReport.ok).toBe(true);
    expect(() => markDone(okLedger, "weekly-pilot")).not.toThrow();
    expect(readRows(okLedger).some((r) => r.kind === "note" && r.id === "done")).toBe(true);
  });
});
