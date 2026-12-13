import { afterEach, describe, expect, test } from "bun:test";
import Ajv from "ajv/dist/2020";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FetchLike, SelftestReport } from "../../src/rig/preflight-gate.ts";
import { recordApproval } from "../../src/runner/ledger/ledger.ts";
import { recipeHash, recipeInputs } from "../../src/rig/recipe.ts";
import { parseFlags, SKILL_EVAL_FLAGS } from "../../src/skill-eval/cli/flags.ts";
import { resolveCall } from "../../src/skill-eval/cli/call.ts";
import { preflight } from "../../src/skill-eval/cli/preflight.ts";
import {
  appendJournal,
  isValidJournalEntry,
  JournalCorruptError,
  readJournal,
  readJournalEntries,
  runOnHost,
  type HostRig,
  type JournalEntry,
} from "../../src/skill-eval/cli/run-host.ts";
import { runOnRealHost, skillEvalCommand } from "../../src/skill-eval/cli/skill-eval.ts";
import { lockCommand } from "../../src/skill-eval/lock/cli.ts";
import { trialTag } from "../../src/trial/image.ts";
import { localSandbox } from "../adapters/harness.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const VERDICT_SCHEMA = JSON.parse(readFileSync(join(REPO_ROOT, "schema", "verdict.schema.json"), "utf8"));
const ajv = new Ajv({ allErrors: true, strict: false });
const validateErrorRecord = ajv.compile({
  $schema: VERDICT_SCHEMA.$schema,
  $defs: VERDICT_SCHEMA.$defs,
  $ref: "#/$defs/error",
});

const cleanupDirs: string[] = [];
const activeServers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(() => {
  for (const s of activeServers.splice(0)) {
    try {
      s.stop(true);
    } catch {}
  }
  for (const d of cleanupDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function scratch(prefix = "skill-eval-journal-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

const OPUS = "claude-opus-5-5";

function sampleEntry(
  arm: string,
  task: string,
  trial: number,
  overrides: Partial<JournalEntry> = {},
): JournalEntry {
  return {
    cell: { model: OPUS, arm, task, round: 1, trial },
    key: { sha256: "a".repeat(64), parts: {} as JournalEntry["key"]["parts"] },
    record: {
      model: OPUS,
      arm,
      task,
      round: 1,
      trial,
      termination: { kind: "completed" },
      turns: ["ok"],
      opened: arm !== "none",
      files_read: [],
      asked: [],
      usage: null,
      cost_micros: 0,
      check: true,
      judge: null,
      agent_turns: 1,
      loaded_bytes: null,
      wall_ms: 10,
      metrics: {},
    },
    delta: null,
    judge_key: null,
    ...overrides,
  };
}

describe("skill-eval cells.ndjson journal integrity and interrupted-write recovery (keyless)", () => {
  test("readJournal preserves compat arity and clean newline-terminated journals read with zero warnings", () => {
    expect(readJournal.length).toBe(1);
    const out = scratch();
    const file = join(out, "cells.ndjson");
    const e1 = sampleEntry("before", "t1", 0);
    const e2 = sampleEntry("after", "t1", 0);
    appendJournal(file, e1);
    appendJournal(file, e2);

    const warnings: string[] = [];
    const read = readJournalEntries(out, (w) => warnings.push(w));
    expect(warnings).toEqual([]);
    expect(read.unterminated).toBeNull();
    expect(read.entries.map((e) => e.cell.arm)).toEqual(["before", "after"]);
    expect(readFileSync(file, "utf8").split("\n")).toHaveLength(3);
  });

  test("valid unterminated final line is preserved, separated on append, and survives two consecutive resumes", () => {
    const out = scratch();
    const file = join(out, "cells.ndjson");
    const canary = "SEALED_SKILL_TASK_CANARY_42";
    const e1 = sampleEntry("before", canary, 0);
    const e2 = sampleEntry("after", canary, 0);
    const e3 = sampleEntry("none", canary, 0);
    writeFileSync(file, JSON.stringify(e1));

    // Resume 1 read: valid unterminated last row is kept and visibly reported without leaking row text
    const warnings1: string[] = [];
    const read1 = readJournalEntries(out, (w) => warnings1.push(w));
    expect(read1.entries).toHaveLength(1);
    expect(read1.unterminated).toEqual({ line: 1, valid: true });
    expect(warnings1).toHaveLength(1);
    expect(warnings1[0]).toContain("line 1");
    expect(warnings1[0]).not.toContain(canary);

    // Resume 1 append: inserts a leading newline separator so e1 and e2 never glue together
    appendJournal(file, e2);
    const warnings2: string[] = [];
    const read2 = readJournalEntries(out, (w) => warnings2.push(w));
    expect(warnings2).toEqual([]);
    expect(read2.unterminated).toBeNull();
    expect(read2.entries.map((e) => e.cell.arm)).toEqual(["before", "after"]);

    // Resume 2 append + read: all three entries preserved with zero warnings
    appendJournal(file, e3);
    const warnings3: string[] = [];
    const read3 = readJournalEntries(out, (w) => warnings3.push(w));
    expect(warnings3).toEqual([]);
    expect(read3.unterminated).toBeNull();
    expect(read3.entries.map((e) => e.cell.arm)).toEqual(["before", "after", "none"]);
  });

  test("partial torn final fragment (including after multi-byte UTF-8) is truncated cleanly across two consecutive resumes", () => {
    const out = scratch();
    const file = join(out, "cells.ndjson");
    const secret = "SEALED_TORN_CANARY_UTF8";
    const e1 = sampleEntry("before", "t1", 0, {
      record: { ...sampleEntry("before", "t1", 0).record, turns: ["verified ✓ 日本語"] },
    });
    const e2 = sampleEntry("after", "t1", 0);
    const e3 = sampleEntry("none", "t1", 0);
    writeFileSync(file, JSON.stringify(e1) + '\n{"cell":{"task":"' + secret);

    const readWarnings: string[] = [];
    const read1 = readJournalEntries(out, (w) => readWarnings.push(w));
    expect(read1.entries).toHaveLength(1);
    expect(read1.unterminated).toEqual({ line: 2, valid: false });
    expect(readWarnings).toHaveLength(1);
    expect(readWarnings[0]).toContain("line 2");
    expect(readWarnings[0]).not.toContain(secret);

    const appendLogs: string[] = [];
    appendJournal(file, e2, (l) => appendLogs.push(l));
    expect(appendLogs).toHaveLength(1);
    expect(appendLogs[0]).toContain("line 2");
    expect(appendLogs[0]).not.toContain(secret);

    const warningsAfter1: string[] = [];
    const read2 = readJournalEntries(out, (w) => warningsAfter1.push(w));
    expect(warningsAfter1).toEqual([]);
    expect(read2.unterminated).toBeNull();
    expect(read2.entries.map((e) => e.cell.arm)).toEqual(["before", "after"]);
    expect(read2.entries[0]!.record.turns).toEqual(["verified ✓ 日本語"]);

    // Second consecutive resume appends cleanly
    appendJournal(file, e3);
    const read3 = readJournal(out, () => {});
    expect(read3.size).toBe(3);

    // Single-line torn file with no preceding newline also truncates to byte 0 and heals cleanly
    const singleOut = scratch();
    const singleFile = join(singleOut, "cells.ndjson");
    writeFileSync(singleFile, '{"cell":{"task":"' + secret);
    const singleLogs: string[] = [];
    appendJournal(singleFile, e1, (l) => singleLogs.push(l));
    expect(singleLogs).toHaveLength(1);
    expect(singleLogs[0]).toContain("line 1");
    expect(singleLogs[0]).not.toContain(secret);
    expect(readJournal(singleOut, () => {}).size).toBe(1);
  });

  test("interior or terminated corrupt lines and invalid shapes throw E_JOURNAL_CORRUPT naming physical 1-based line without leaking content", () => {
    const secret = "SEALED_INTERIOR_CANARY_999";
    const ok1 = JSON.stringify(sampleEntry("before", "t1", 0));
    const ok2 = JSON.stringify(sampleEntry("after", "t1", 0));

    const cases: Array<{ name: string; content: string; expectedLine: number }> = [
      { name: "mid-file bad JSON", content: ok1 + "\n" + '{"secret":"' + secret + '" broken\n' + ok2 + "\n", expectedLine: 2 },
      { name: "terminated corrupt final line", content: ok1 + "\n" + '{"secret":"' + secret + '" broken\n', expectedLine: 2 },
      { name: "blank line preserves physical line number", content: ok1 + "\n\n" + '{"secret":"' + secret + '" broken\n' + ok2 + "\n", expectedLine: 3 },
      { name: "terminated JSON missing cell", content: ok1 + "\n" + JSON.stringify({ secret }) + "\n", expectedLine: 2 },
      { name: "terminated JSON missing key.sha256", content: ok1 + "\n" + JSON.stringify({ cell: { model: OPUS, arm: "before", task: secret, round: 1, trial: 0 }, key: {}, record: { termination: { kind: "completed" } } }) + "\n", expectedLine: 2 },
      { name: "terminated JSON missing record.termination", content: ok1 + "\n" + JSON.stringify({ cell: { model: OPUS, arm: "before", task: secret, round: 1, trial: 0 }, key: { sha256: "a".repeat(64), parts: {} }, record: {} }) + "\n", expectedLine: 2 },
      { name: "terminated JSON invalid cell.round", content: ok1 + "\n" + JSON.stringify({ ...sampleEntry("before", secret, 0), cell: { model: OPUS, arm: "before", task: secret, round: 3, trial: 0 } }) + "\n", expectedLine: 2 },
      { name: "terminated JSON negative cell.trial", content: ok1 + "\n" + JSON.stringify({ ...sampleEntry("before", secret, 0), cell: { model: OPUS, arm: "before", task: secret, round: 1, trial: -1 } }) + "\n", expectedLine: 2 },
      { name: "terminated JSON malformed delta", content: ok1 + "\n" + JSON.stringify({ ...sampleEntry("before", secret, 0), delta: { added: [123], changed: [], deleted: [] } }) + "\n", expectedLine: 2 },
      { name: "terminated JSON non-string judge_key", content: ok1 + "\n" + JSON.stringify({ ...sampleEntry("before", secret, 0), judge_key: 42 }) + "\n", expectedLine: 2 },
      { name: "unterminated complete JSON with invalid shape fails closed", content: ok1 + "\n" + JSON.stringify({ cell: { model: OPUS, arm: "before", task: secret, round: 1, trial: 0 }, key: {}, record: {} }), expectedLine: 2 },
      {
        name: "terminated JSON missing record.check fails closed",
        content: ok1 + "\n" + JSON.stringify({ ...sampleEntry("before", secret, 0), record: { ...sampleEntry("before", secret, 0).record, check: undefined } }) + "\n",
        expectedLine: 2,
      },
      {
        name: "terminated JSON missing record.turns fails closed",
        content: ok1 + "\n" + JSON.stringify({ ...sampleEntry("before", secret, 0), record: { ...sampleEntry("before", secret, 0).record, turns: undefined } }) + "\n",
        expectedLine: 2,
      },
      {
        name: "terminated JSON with mismatched record.arm vs cell.arm fails closed",
        content: ok1 + "\n" + JSON.stringify({ ...sampleEntry("before", secret, 0), record: { ...sampleEntry("before", secret, 0).record, arm: "after" } }) + "\n",
        expectedLine: 2,
      },
      {
        name: "terminated JSON with unknown termination.kind fails closed",
        content: ok1 + "\n" + JSON.stringify({ ...sampleEntry("before", secret, 0), record: { ...sampleEntry("before", secret, 0).record, termination: { kind: "bogus" } } }) + "\n",
        expectedLine: 2,
      },
    ];

    for (const tc of cases) {
      const out = scratch();
      writeFileSync(join(out, "cells.ndjson"), tc.content);
      let caught: unknown = null;
      try {
        readJournal(out, () => {});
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

    // appendJournal refuses an unterminated complete JSON line with invalid shape without truncating the file
    const shapeOut = scratch();
    const shapeFile = join(shapeOut, "cells.ndjson");
    const shapeContent = ok1 + "\n" + JSON.stringify({ cell: { model: OPUS, arm: "after", task: secret, round: 1, trial: 0 }, key: {}, record: {} });
    writeFileSync(shapeFile, shapeContent);
    expect(() => appendJournal(shapeFile, sampleEntry("none", "t1", 0))).toThrow(JournalCorruptError);
    expect(readFileSync(shapeFile, "utf8")).toBe(shapeContent);

    // Positive control on validator
    expect(isValidJournalEntry(sampleEntry("before", "t1", 0, { delta: { added: ["a.txt"], changed: [], deleted: [] }, judge_key: "abc" }))).toBe(true);
  });

  test("invalid UTF-8 bytes fail closed on terminated lines and heal cleanly on an unterminated final line", () => {
    const out = scratch();
    const file = join(out, "cells.ndjson");
    const e1 = sampleEntry("before", "t1", 0);
    const e2 = sampleEntry("after", "t1", 0);
    const ok1 = Buffer.from(JSON.stringify(e1) + "\n", "utf8");

    // Terminated invalid UTF-8 throws E_JOURNAL_CORRUPT
    writeFileSync(file, Buffer.concat([ok1, Buffer.from([0xff, 0xfe, 0x0a])]));
    let caught: unknown = null;
    try {
      readJournal(out, () => {});
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(JournalCorruptError);
    expect((caught as JournalCorruptError).line).toBe(2);

    // Unterminated invalid UTF-8 warns on read and truncates cleanly on append
    writeFileSync(file, Buffer.concat([ok1, Buffer.from('{"cell":', "utf8"), Buffer.from([0xe2, 0x82])]));
    const warnings: string[] = [];
    const read = readJournalEntries(out, (w) => warnings.push(w));
    expect(read.entries).toHaveLength(1);
    expect(read.unterminated).toEqual({ line: 2, valid: false });
    expect(warnings).toHaveLength(1);

    const logs: string[] = [];
    appendJournal(file, e2, (l) => logs.push(l));
    expect(logs).toHaveLength(1);
    const reopened = readJournalEntries(out, () => {});
    expect(reopened.unterminated).toBeNull();
    expect(reopened.entries.map((e) => e.cell.arm)).toEqual(["before", "after"]);
  });

  test("runOnRealHost --resume handles torn tails across consecutive resumes and stops with E_JOURNAL_CORRUPT before preflight spend on interior corruption", async () => {
    const dir = scratch("skill-eval-resume-");
    const skillDir = join(dir, "skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: demo\ndescription: demo\n---\n# Demo\n");
    const tasksPath = join(dir, "tasks.json");
    writeFileSync(tasksPath, JSON.stringify([{ id: "t1", prompt: "say ok", must: ["OK"] }]));
    expect(await lockCommand(["--tasks", tasksPath, "--before", skillDir], { out: () => {}, err: () => {} })).toBe(0);
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    };
    for (const args of [["init", "-q", "."], ["add", "tasks.json", "tasks.lock.json"], ["commit", "-q", "-m", "lock"]]) {
      const r = spawnSync("git", args, { cwd: dir, env: gitEnv, encoding: "utf8" });
      if (r.status !== 0) throw new Error(r.stderr);
    }
    const ledgerPath = join(dir, "ledger.sqlite");
    const recordPath = join(dir, "record");
    recordApproval(recordPath, {
      action: "init",
      item: "journal-resume-test",
      cap_micros: 200_000_000,
      quotes: [{ by: "test", source: "test", words: "keyless resume journal test" }],
      admission: "warn",
    });

    const outDir = join(dir, "out");
    mkdirSync(outDir, { recursive: true });
    const env = { ANTHROPIC_API_KEY: "sk-ant-stub-journal-resume-0001", OPENAI_API_KEY: "sk-openai-stub-journal-resume-0001" };

    // 1. Interior corrupt line on --resume stops with E_JOURNAL_CORRUPT BEFORE any preflight probe or rig build
    const secret = "SEALED_RESUME_CANARY_77";
    writeFileSync(
      join(outDir, "run.json"),
      JSON.stringify({
        schema_version: 1,
        run_id: "r_corrupt",
        verdict_id: "r_corrupt",
        started_at: "2026-12-13T00:00:00.000Z",
        committed_before: 0,
        repair: null,
        recovery: null,
        ended: { exit_code: 2, reasons: ["CAP_STOP"], committed: 0 },
      }) + "\n",
    );
    writeFileSync(
      join(outDir, "cells.ndjson"),
      JSON.stringify(sampleEntry("before", "t1", 0)) + '\n{"corrupt":"' + secret + '"\n' + JSON.stringify(sampleEntry("after", "t1", 0)) + "\n",
    );

    let probeHits = 0;
    let rigBuilds = 0;
    const mockFetch: FetchLike = async () => {
      probeHits += 1;
      return Response.json({ id: "m1", content: [{ type: "text", text: "OK" }], usage: { input_tokens: 10, output_tokens: 2 } });
    };
    const mockSelftest = async (): Promise<SelftestReport> => ({ ok: true, code: null, checks: [], durationMs: 1 });
    const argv = [
      "--arms", "before=" + skillDir + ",after=" + skillDir + ",none",
      "--tasks", tasksPath,
      "--host", "claude",
      "--model", OPUS,
      "--judge-model", "gpt-6.3-astra",
      "--trials", "1",
      "--spend-cap", "110",
      "--item", "journal-resume-test",
      "--ledger", ledgerPath,
      "--ledger-record", recordPath,
      "--isolation", "docker",
      "--no-noise-floor",
      "--resume", outDir,
      "--json",
    ];
    const parsed = parseFlags(argv, SKILL_EVAL_FLAGS, env);
    if (typeof parsed === "string") throw new Error(parsed);
    const call = resolveCall(parsed, env);
    if ("code" in call) throw new Error(call.message);
    const report = preflight(call, {
      env,
      disk: [
        { what: "state", path: dir, free: 50e9, need: 10e9 },
        { what: "docker", path: dir, free: 50e9, need: 10e9 },
      ],
      host: () => null,
    });
    const errLines: string[] = [];
    const exit = await runOnRealHost(
      call,
      report,
      { out: () => {}, err: (s) => errLines.push(s) },
      env,
      true,
      (() => {
        rigBuilds += 1;
        throw new Error("rig must not build on corrupt journal");
      }) as unknown as typeof import("../../src/skill-eval/cli/run-host.ts").dockerRig,
      { preflightSelftest: mockSelftest, preflightFetch: mockFetch },
    );
    expect(exit).toBe(2);
    expect(probeHits).toBe(0);
    expect(rigBuilds).toBe(0);
    expect(errLines.join("\n")).toContain("E_JOURNAL_CORRUPT");
    expect(errLines.join("\n")).toContain("line 2");
    expect(errLines.join("\n")).not.toContain(secret);
    const errRecord = JSON.parse(readFileSync(join(outDir, "error.json"), "utf8"));
    expect(validateErrorRecord(errRecord)).toBe(true);
    expect(errRecord.code).toBe("E_JOURNAL_CORRUPT");
    expect(JSON.stringify(errRecord)).not.toContain(secret);

    // 2. Standalone preflight --resume on interior corrupt journal also refuses E_JOURNAL_CORRUPT before sending any probe
    const xdg = join(dir, "xdg-state");
    const state = join(xdg, "gstack-evals");
    const recipe = recipeHash(recipeInputs(REPO_ROOT));
    const digest = "sha256:" + "d".repeat(64);
    mkdirSync(join(state, "images"), { recursive: true });
    writeFileSync(
      join(state, "images", "trial-" + recipe + ".json"),
      JSON.stringify({ schema_version: 1, recipe_sha256: recipe, tag: trialTag(recipe), digest, built_at: new Date().toISOString(), from_pins: [] }) + "\n",
    );
    const fakeDocker = join(dir, "fake-docker.sh");
    writeFileSync(
      fakeDocker,
      [
        "#!/usr/bin/env bash",
        'if [ "$1" = "version" ]; then echo "28.0.0"; exit 0; fi',
        'if [ "$1" = "info" ]; then echo "' + state + '"; exit 0; fi',
        'if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then echo "' + digest + " " + recipe + '"; exit 0; fi',
        "exit 1",
      ].join("\n") + "\n",
    );
    chmodSync(fakeDocker, 0o755);
    const pfErr: string[] = [];
    const pfExit = await skillEvalCommand(
      argv,
      { out: () => {}, err: (s) => pfErr.push(s) },
      { ...env, XDG_STATE_HOME: xdg, GSTACK_EVALS_DOCKER_BIN: fakeDocker },
      "preflight",
      { preflightSelftest: mockSelftest, preflightFetch: mockFetch },
    );
    expect(pfExit).toBe(2);
    expect(probeHits).toBe(0);
    expect(pfErr.join("\n")).toContain("E_JOURNAL_CORRUPT");

    // 3. runOnHost end-to-end across two consecutive resumes with valid unterminated ("") and partial torn ('\n{"cell":') tails
    for (const tail of ["\n", "", '\n{"cell":'] as const) {
      const runOut = scratch("run-on-host-tail-");
      let taskRuns = 0;
      const makeRig = (): HostRig => {
        let slot = 0;
        const sb = localSandbox(() => {});
        const arms = Object.fromEntries(
          ["before", "after", "none"].map((name) => [name, { tree_sha256: "b".repeat(64), skill: null, gstack: "" }]),
        );
        return {
          baseUrl: "http://127.0.0.1:1",
          network: null,
          imageDigest: null,
          recovery: null,
          arms,
          bind: async () => ({ slot: "s" + ++slot, token: "tok", meter_id: "m_" + String(slot).padStart(24, "0") }),
          finalize: async (meterId) => ({
            meter_id: meterId,
            micros: 0,
            requests: 1,
            unknown: 0,
            refused: 0,
            refusals: [],
            allowance_stops: 0,
            unsettled: 0,
            by_model: {},
            upstream: { statuses: { "200": 1 }, failed: 0 },
            undrained: 0,
            peak_inflight_micros: 0,
            peak_inflight_calls: 0,
            largest_prompt: null,
            bytes_per_token: null,
            cache_write: [],
          }),
          sandbox: () => sb,
          judgeSandbox: () => sb,
          egress: () => ({ open: false, detail: "blocked" }),
          driver: (driverOpts) => ({
            run: async (_session, task) => {
              if (task.id.startsWith("calibration-none-")) {
                return {
                  turns: ["NO-SKILL"],
                  termination: { kind: "completed" as const },
                  opened: false,
                  files_read: [],
                  asked: [],
                  usage: { input: 10, output: 5, reasoning: 0, cache_read: 0, cache_write: 0 },
                  cost_micros: 0,
                  agent_turns: 1,
                  loaded_bytes: 0,
                  model_output: true,
                  text_output: true,
                };
              }
              if (task.id === "calibration-shell") {
                mkdirSync(driverOpts.out, { recursive: true });
                writeFileSync(
                  join(driverOpts.out, "calls.json"),
                  JSON.stringify({
                    calls: [{ id: "c1", tool: "Bash", input: { command: "echo 12345678-$((6*7))" }, ok: true, subagent: false }],
                  }),
                );
                return {
                  turns: ["12345678-42"],
                  termination: { kind: "completed" as const },
                  opened: false,
                  files_read: [],
                  asked: [],
                  usage: { input: 10, output: 5, reasoning: 0, cache_read: 0, cache_write: 0 },
                  cost_micros: 0,
                  agent_turns: 1,
                  loaded_bytes: 0,
                  model_output: true,
                  text_output: true,
                };
              }
              taskRuns += 1;
              return {
                turns: ["OK"],
                termination: { kind: "completed" as const },
                opened: false,
                files_read: [],
                asked: [],
                usage: { input: 10, output: 5, reasoning: 0, cache_read: 0, cache_write: 0 },
                cost_micros: 0,
                agent_turns: 1,
                loaded_bytes: 0,
                model_output: true,
                text_output: true,
              };
            },
          }),
          close: async () => ({ committed: 0, unknown: 0, lease_id: null }),
        };
      };
      const baseInput = {
        host: "claude" as const,
        models: [OPUS],
        trials: 1,
        parallel: 1,
        timeoutS: 30,
        cap: null,
        runId: "r_tail",
        out: runOut,
        tasksDir: dir,
        policy: call.policy,
        arms: call.arms.arms,
        skill: null,
        tasks: report.tasks,
        verdict: [{ id: "t1", safety: false, interactive: false, judge: false, must: ["OK"], must_not: [], check: false }],
        entries: {},
        nonce: "12345678",
        judgeModel: "gpt-6.3-astra",
        usersimModel: call.usersimModel,
        keyBase: {
          image_digest: null,
          recipe: "r",
          host_version: "1.0.0",
          adapter_sha256: "a".repeat(64),
          isolation: "docker",
          verifier: "v".repeat(64),
        },
      };

      // Run 1: populates all 3 arms (before, after, none)
      const r1 = await runOnHost(baseInput, makeRig());
      expect(r1.calibrationFailures).toEqual([]);
      expect(taskRuns).toBe(3);
      const fullLines = readFileSync(join(runOut, "cells.ndjson"), "utf8").trim().split("\n");
      expect(fullLines).toHaveLength(3);

      // Simulate crash after writing row 1 with the target tail suffix (dropping rows 2 and 3)
      writeFileSync(join(runOut, "cells.ndjson"), fullLines[0]! + tail);

      // Resume 1: reuses row 1, runs rows 2 and 3, heals cells.ndjson
      taskRuns = 0;
      const warningsR1: string[] = [];
      const reuse1 = readJournal(runOut, (w) => warningsR1.push(w));
      expect(reuse1.size, "tail=" + JSON.stringify(tail)).toBe(1);
      if (tail === "\n") expect(warningsR1).toEqual([]);
      else expect(warningsR1.length).toBeGreaterThan(0);

      const logsR1: string[] = [];
      await runOnHost({ ...baseInput, reuse: reuse1 }, makeRig(), (l) => logsR1.push(l));
      expect(taskRuns, "resume 1 runs only the 2 missing cells for tail=" + JSON.stringify(tail)).toBe(2);
      if (tail === '\n{"cell":') expect(logsR1.some((l) => l.includes("cells.ndjson warning:"))).toBe(true);
      const warningsAfterR1: string[] = [];
      const reuse2 = readJournal(runOut, (w) => warningsAfterR1.push(w));
      expect(warningsAfterR1, "after resume 1 tail=" + JSON.stringify(tail)).toEqual([]);
      expect(reuse2.size, "after resume 1 tail=" + JSON.stringify(tail)).toBe(3);

      // Resume 2: reuses ALL 3 cells (zero task sessions re-executed)
      taskRuns = 0;
      await runOnHost({ ...baseInput, reuse: reuse2 }, makeRig());
      expect(taskRuns, "resume 2 skips all 3 cached cells for tail=" + JSON.stringify(tail)).toBe(0);
      expect(readJournal(runOut, () => {}).size).toBe(3);
    }
  });

  test("rejects malformed usage objects (including usage: {}) and negative numeric counters while accepting complete usage and null", () => {
    // Reject direction: empty usage, partial usage, negative usage field, negative cost_micros / wall_ms / agent_turns / loaded_bytes
    const badCases: Array<{ name: string; mutate: (e: JournalEntry) => Record<string, unknown> }> = [
      {
        name: "empty usage object",
        mutate: (e) => ({ ...e, record: { ...e.record, usage: {} } }),
      },
      {
        name: "partial usage missing reasoning/cache counters",
        mutate: (e) => ({ ...e, record: { ...e.record, usage: { input: 10, output: 5 } } }),
      },
      {
        name: "negative usage counter",
        mutate: (e) => ({
          ...e,
          record: { ...e.record, usage: { input: -1, output: 5, reasoning: 0, cache_read: 0, cache_write: 0 } },
        }),
      },
      {
        name: "negative cost_micros",
        mutate: (e) => ({ ...e, record: { ...e.record, cost_micros: -1 } }),
      },
      {
        name: "negative wall_ms",
        mutate: (e) => ({ ...e, record: { ...e.record, wall_ms: -5 } }),
      },
      {
        name: "negative agent_turns",
        mutate: (e) => ({ ...e, record: { ...e.record, agent_turns: -1 } }),
      },
      {
        name: "negative loaded_bytes",
        mutate: (e) => ({ ...e, record: { ...e.record, loaded_bytes: -1 } }),
      },
    ];

    for (const tc of badCases) {
      const dir = scratch("journal-bad-usage-");
      const entry = sampleEntry("after", "t1", 0);
      const raw = JSON.stringify(tc.mutate(entry)) + "\n";
      writeFileSync(join(dir, "cells.ndjson"), raw);
      let caught: unknown = null;
      try {
        readJournal(dir, () => {});
      } catch (err) {
        caught = err;
      }
      expect(caught, tc.name).toBeInstanceOf(JournalCorruptError);
      expect((caught as JournalCorruptError).line, tc.name).toBe(1);
      expect((caught as JournalCorruptError).message, tc.name).toContain("is not a valid skill-eval journal entry");
    }

    // Also verify appendJournal refuses an unterminated row with usage: {}
    const appendDir = scratch("journal-bad-usage-append-");
    const badUnterminated = { ...sampleEntry("after", "t1", 0), record: { ...sampleEntry("after", "t1", 0).record, usage: {} } };
    writeFileSync(join(appendDir, "cells.ndjson"), JSON.stringify(badUnterminated));
    expect(() => appendJournal(join(appendDir, "cells.ndjson"), sampleEntry("before", "t1", 0))).toThrow(JournalCorruptError);

    // Accept direction: complete 5-field usage with zeros/positives and null usage/cost_micros
    const goodDir = scratch("journal-good-usage-");
    const e1 = sampleEntry("after", "t1", 0);
    const e2: JournalEntry = {
      ...sampleEntry("before", "t1", 0),
      record: { ...sampleEntry("before", "t1", 0).record, usage: null, cost_micros: null, wall_ms: 0, agent_turns: 0, loaded_bytes: 0 },
    };
    writeFileSync(join(goodDir, "cells.ndjson"), JSON.stringify(e1) + "\n" + JSON.stringify(e2) + "\n");
    const warnings: string[] = [];
    const loaded = readJournal(goodDir, (w) => warnings.push(w));
    expect(warnings).toEqual([]);
    expect(loaded.size).toBe(2);
  });
});
