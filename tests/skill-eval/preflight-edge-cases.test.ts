import { afterEach, describe, expect, test } from "bun:test";
import Ajv from "ajv/dist/2020";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FetchLike, SelftestReport } from "../../src/rig/preflight-gate.ts";
import { openLease, recordApproval } from "../../src/runner/ledger/ledger.ts";
import { LocalLedger } from "../../src/runner/ledger/local.ts";
import { readItem } from "../../src/runner/ledger/record.ts";
import { recipeHash, recipeInputs } from "../../src/rig/recipe.ts";
import { parseFlags, SKILL_EVAL_FLAGS } from "../../src/skill-eval/cli/flags.ts";
import { resolveCall } from "../../src/skill-eval/cli/call.ts";
import { preflight } from "../../src/skill-eval/cli/preflight.ts";
import type { HostRig } from "../../src/skill-eval/cli/run-host.ts";
import { internal, runOnRealHost, skillEvalCommand, type PreflightReceipt } from "../../src/skill-eval/cli/skill-eval.ts";
import { lockCommand } from "../../src/skill-eval/lock/cli.ts";
import { trialTag } from "../../src/trial/image.ts";
import { localSandbox } from "../adapters/harness.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const VERDICT_SCHEMA = JSON.parse(readFileSync(join(REPO_ROOT, "schema", "verdict.schema.json"), "utf8"));
const ajv = new Ajv({ allErrors: true, strict: false });
const validateVerdict = ajv.compile(VERDICT_SCHEMA);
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

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

const mockOkSelftest = async (): Promise<SelftestReport> => ({
  ok: true,
  code: null,
  checks: [],
  durationMs: 1,
});

function setupFakeDockerEnv(baseDir: string): Record<string, string> {
  const xdg = join(baseDir, "xdg-state");
  const state = join(xdg, "gstack-evals");
  const recipe = recipeHash(recipeInputs(REPO_ROOT));
  const digest = "sha256:" + "d".repeat(64);
  const tag = trialTag(recipe);
  const pinPath = join(state, "images", "trial-" + recipe + ".json");
  mkdirSync(join(state, "images"), { recursive: true });
  writeFileSync(
    pinPath,
    JSON.stringify({ schema_version: 1, recipe_sha256: recipe, tag, digest, built_at: new Date().toISOString(), from_pins: [] }, null, 2) + "\n",
  );
  const binPath = join(baseDir, "fake-docker.sh");
  writeFileSync(
    binPath,
    [
      "#!/usr/bin/env bash",
      'if [ "$1" = "version" ]; then echo "28.0.0"; exit 0; fi',
      'if [ "$1" = "info" ]; then echo "' + state + '"; exit 0; fi',
      'if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then echo "' + digest + " " + recipe + '"; exit 0; fi',
      "exit 1",
    ].join("\n") + "\n",
  );
  chmodSync(binPath, 0o755);
  return {
    XDG_STATE_HOME: xdg,
    GSTACK_EVALS_DOCKER_BIN: binPath,
  };
}

function startMockProviderServer(
  handler: (pathname: string) => Response,
): { hits: string[]; fetchImpl: FetchLike } {
  const hits: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      hits.push(url.pathname);
      return handler(url.pathname);
    },
  });
  activeServers.push(server);
  const fetchImpl: FetchLike = (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    return fetch("http://127.0.0.1:" + server.port + parsed.pathname + parsed.search, init);
  };
  return { hits, fetchImpl };
}

function anthropicOkResponse(inputTokens = 18, outputTokens = 4): Response {
  return Response.json({
    id: "msg_mock_pf_edge",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content: [{ type: "text", text: "OK" }],
    stop_reason: "end_turn",
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  });
}

function openaiOkResponse(inputTokens = 14, outputTokens = 5): Response {
  return Response.json({
    id: "resp_mock_pf_edge",
    object: "response",
    status: "completed",
    model: "gpt-6.3-astra",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
    usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
  });
}

async function setupLockedWorkspace(opts: { item: string; judged?: boolean }) {
  const dir = makeTempDir("pf-edge-");
  const skillDir = join(dir, "skill");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), "---\nname: demo-skill\ndescription: demo\n---\n# Demo\n");
  const contractPath = join(dir, "tasks.json");
  const extPath = join(dir, "tasks.ext.json");
  writeFileSync(contractPath, JSON.stringify([{ id: "t1", prompt: "say ok", must: ["OK"] }]));
  if (opts.judged) {
    writeFileSync(extPath, JSON.stringify({ schema_version: 1, tasks: { t1: { judge: "Pass if OK." } } }));
  }
  const lockCode = await lockCommand(
    ["--tasks", contractPath, ...(opts.judged ? ["--ext", extPath] : []), "--before", skillDir],
    { out: () => {}, err: () => {} },
  );
  if (lockCode !== 0) throw new Error("lockCommand failed with " + lockCode);
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  for (const args of [
    ["init", "-q", "."],
    ["add", "tasks.json", "tasks.lock.json", ...(opts.judged ? ["tasks.ext.json"] : [])],
    ["commit", "-q", "-m", "lock"],
  ]) {
    const r = spawnSync("git", args, { cwd: dir, env: gitEnv, encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
  }
  const ledgerPath = join(dir, "ledger.sqlite");
  const recordPath = join(dir, "record");
  const outDir = join(dir, "out");
  recordApproval(recordPath, {
    action: "init",
    item: opts.item,
    cap_micros: 200_000_000,
    quotes: [{ by: "test", source: "test", words: "keyless preflight edge-case test" }],
    admission: "warn",
  });
  const dockerEnv = setupFakeDockerEnv(dir);
  const env: Record<string, string | undefined> = {
    ANTHROPIC_API_KEY: "sk-ant-stub-pf-edge-00001",
    OPENAI_API_KEY: "sk-openai-stub-pf-edge-00001",
    ...dockerEnv,
  };
  const argv = (extra: string[] = [], customOut = outDir) => [
    "--arms", "before=" + skillDir + ",after=" + skillDir + ",none",
    "--tasks", contractPath,
    ...(opts.judged ? ["--ext", extPath] : []),
    "--host", "claude",
    "--model", "claude-opus-5-5",
    "--judge-model", "gpt-6.3-astra",
    "--trials", "1",
    "--spend-cap", "110",
    "--item", opts.item,
    "--ledger", ledgerPath,
    "--ledger-record", recordPath,
    "--isolation", "docker",
    "--no-noise-floor",
    "--out", customOut,
    ...extra,
  ];
  return { dir, skillDir, contractPath, extPath, ledgerPath, recordPath, outDir, env, argv };
}

function makeMockRig(sessionSpentMicros = 2_000): typeof import("../../src/skill-eval/cli/run-host.ts").dockerRig {
  return ((call: { arms: { arms: Array<{ name: string }> } }, o: { cap: number; lease?: string }): HostRig => {
    let slot = 0;
    const sb = localSandbox(() => {});
    const arms = Object.fromEntries(call.arms.arms.map((a) => [a.name, { tree_sha256: "a".repeat(64), skill: null, gstack: "" }]));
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
      driver: () => ({
        run: async (_session, task) => {
          const sentinelMatch = /prints:\s*(\S+)/.exec(task.prompt);
          return {
            turns: [sentinelMatch ? sentinelMatch[1]! : "OK"],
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
      close: async () => ({ committed: sessionSpentMicros, unknown: 0, lease_id: o.lease ?? "l_mock" }),
    };
  }) as unknown as typeof import("../../src/skill-eval/cli/run-host.ts").dockerRig;
}

describe("standalone preflight --json occupied --out writes refusal to stdout only (keyless)", () => {
  test("unrecovered, completed, and unreadable rival run.json directories remain untouched while stdout receives valid error.json", async () => {
    const ws = await setupLockedWorkspace({ item: "occupied-stdout-only" });
    const mock = startMockProviderServer(() => anthropicOkResponse());

    const cases: Array<{ name: string; runJson: string; expectedCode: string }> = [
      {
        name: "unrecovered rival run",
        runJson: JSON.stringify({
          schema_version: 1,
          run_id: "r_rival_live",
          verdict_id: "r_rival_live",
          started_at: "2026-12-12T00:00:00.000Z",
          committed_before: 500,
          repair: null,
          recovery: { lease_id: "lease_rival", proxy_container: "", journal: join(ws.outDir, "proxy", "journal.ndjson") },
        }, null, 2) + "\n",
        expectedCode: "E_LEASE_UNSETTLED",
      },
      {
        name: "completed rival run",
        runJson: JSON.stringify({
          schema_version: 1,
          run_id: "r_rival_done",
          verdict_id: "r_rival_done",
          started_at: "2026-12-12T00:00:00.000Z",
          committed_before: 0,
          repair: null,
          recovery: null,
          ended: { exit_code: 0, reasons: [], committed: 42 },
        }, null, 2) + "\n",
        expectedCode: "E_USAGE",
      },
      {
        name: "unreadable rival run.json",
        runJson: "{corrupt-rival-run-json",
        expectedCode: "E_USAGE",
      },
    ];

    for (const tc of cases) {
      const rivalOut = join(ws.dir, "rival-" + tc.name.replaceAll(/[^a-z0-9]+/gi, "-"));
      mkdirSync(rivalOut, { recursive: true });
      writeFileSync(join(rivalOut, "run.json"), tc.runJson);
      const beforeEntries = readdirSync(rivalOut).sort();

      const stdout: string[] = [];
      const stderr: string[] = [];
      const exit = await skillEvalCommand(
        ws.argv(["--json"], rivalOut),
        { out: (s) => stdout.push(s), err: (s) => stderr.push(s) },
        ws.env,
        "preflight",
        { preflightSelftest: mockOkSelftest, preflightFetch: mock.fetchImpl },
      );

      expect(exit, tc.name).toBe(2);
      expect(mock.hits, tc.name).toHaveLength(0);
      expect(stderr.join("\n"), tc.name).toContain(tc.expectedCode);
      // Rival directory is completely untouched: no error.json, no preflight.json, no proxy/, run.json byte-identical
      expect(readdirSync(rivalOut).sort(), tc.name).toEqual(beforeEntries);
      expect(existsSync(join(rivalOut, "error.json")), tc.name).toBe(false);
      expect(readFileSync(join(rivalOut, "run.json"), "utf8"), tc.name).toBe(tc.runJson);
      expect(readItem(ws.recordPath, "occupied-stdout-only").leases, tc.name).toHaveLength(0);

      // Stdout carries the single schema-valid error record JSON
      expect(stdout, tc.name).toHaveLength(1);
      const errRec = JSON.parse(stdout[0]!);
      expect(validateErrorRecord(errRec), tc.name).toBe(true);
      expect(errRec.code, tc.name).toBe(tc.expectedCode);
      expect(errRec.operation, tc.name).toBe("preflight");
    }

    // Control: fresh empty --out with failing provider probe DOES write <out>/error.json
    const freshOut = join(ws.dir, "fresh-out-control");
    const failMock = startMockProviderServer(() => new Response('{"error":{"message":"denied"}}', { status: 401 }));
    const ctrlOut: string[] = [];
    const ctrlExit = await skillEvalCommand(
      ws.argv(["--json"], freshOut),
      { out: (s) => ctrlOut.push(s), err: () => {} },
      ws.env,
      "preflight",
      { preflightSelftest: mockOkSelftest, preflightFetch: failMock.fetchImpl },
    );
    expect(ctrlExit).toBe(2);
    expect(existsSync(join(freshOut, "error.json"))).toBe(true);
    expect(existsSync(join(freshOut, "preflight.json"))).toBe(true);
  });
});

describe("settled preflight spend persists in run.json before writing preflight.json (keyless)", () => {
  test("standalone preflight --json: filesystem error writing preflight.json preserves settled spend in run.json, reports actual spend (never zero-spend), and resumes cleanly", async () => {
    const ws = await setupLockedWorkspace({ item: "receipt-write-fail-pf" });
    // Pre-create preflight.json as a directory so atomicWriteJson(receiptPath, ...) fails on renameSync
    mkdirSync(join(ws.outDir, "preflight.json"), { recursive: true });
    const mock = startMockProviderServer(() => anthropicOkResponse(18, 4));

    const stdout: string[] = [];
    const stderr: string[] = [];
    const exit = await skillEvalCommand(
      ws.argv(["--json"]),
      { out: (s) => stdout.push(s), err: (s) => stderr.push(s) },
      ws.env,
      "preflight",
      { preflightSelftest: mockOkSelftest, preflightFetch: mock.fetchImpl },
    );

    expect(exit).toBe(2);
    expect(mock.hits).toHaveLength(1);

    // Ledger settled with exact probe spend
    const state = readItem(ws.recordPath, "receipt-write-fail-pf");
    expect(state.open).toBeNull();
    expect(state.committed_micros).toBeGreaterThan(0);
    const actualSpend = state.committed_micros;

    // run.json recorded settled spend and cleared recovery before receipt write failed; no stray tmp file remains
    const runJson = JSON.parse(readFileSync(join(ws.outDir, "run.json"), "utf8"));
    expect(runJson.recovery).toBeNull();
    expect(runJson.ended.exit_code).toBe(2);
    expect(runJson.ended.committed).toBe(actualSpend);
    expect(runJson.preflight).toBeUndefined();
    expect(readdirSync(ws.outDir).filter((f) => f.includes(".tmp-"))).toEqual([]);

    // error.json and stderr report actual spend rather than internal()'s zero-spend message
    const errRec = JSON.parse(readFileSync(join(ws.outDir, "error.json"), "utf8"));
    expect(validateErrorRecord(errRec)).toBe(true);
    expect(errRec.code).toBe("E_INTERNAL");
    expect(errRec.message).not.toMatch(/nothing was spent/i);
    expect(errRec.side_effects).not.toMatch(/nothing was spent/i);
    expect(errRec.side_effects).toContain("$" + (actualSpend / 1e6).toFixed(6));
    expect(errRec.side_effects).toContain("1 succeeded, 0 failed");
    expect(errRec.context.resource_ids.preflight_spent_micros).toBe(String(actualSpend));
    expect(stderr.join("\n")).not.toMatch(/nothing was spent/i);
    expect(stderr.join("\n")).toContain("$" + (actualSpend / 1e6).toFixed(6));

    // Removing the blocking directory and resuming carries attempt 1's spend cleanly into verdict.json without loss or double-count
    rmSync(join(ws.outDir, "preflight.json"), { recursive: true, force: true });
    const resumeArgs = ws.argv(["--resume", ws.outDir, "--json"]);
    const parsed = parseFlags(resumeArgs, SKILL_EVAL_FLAGS, ws.env);
    if (typeof parsed === "string") throw new Error(parsed);
    const call = resolveCall(parsed, ws.env);
    if ("code" in call) throw new Error(call.message);
    const report = preflight(call, {
      env: ws.env,
      disk: [
        { what: "state", path: ws.dir, free: 50e9, need: 10e9 },
        { what: "docker", path: ws.dir, free: 50e9, need: 10e9 },
      ],
      host: () => null,
    });
    const resumeExit = await runOnRealHost(
      call,
      report,
      { out: () => {}, err: () => {} },
      ws.env,
      true,
      makeMockRig(2_000),
      { preflightSelftest: mockOkSelftest, preflightFetch: mock.fetchImpl },
    );
    expect([0, 3]).toContain(resumeExit);
    const receipt2 = JSON.parse(readFileSync(join(ws.outDir, "preflight.json"), "utf8")) as PreflightReceipt;
    const verdict = JSON.parse(readFileSync(join(ws.outDir, "verdict.json"), "utf8"));
    expect(validateVerdict(verdict)).toBe(true);
    expect(verdict.spend.committed).toBe(actualSpend + receipt2.spent_micros + 2_000);
  });

  test("partial provider failure + preflight.json write error and shared-lease run path both settle, record run.json spend, and report actual spend", async () => {
    // 1. Judged run where provider 1 succeeds, provider 2 returns 500, AND preflight.json write fails
    const ws1 = await setupLockedWorkspace({ item: "receipt-fail-partial", judged: true });
    mkdirSync(join(ws1.outDir, "preflight.json"), { recursive: true });
    const partialMock = startMockProviderServer((pathname) => {
      if (pathname === "/v1/messages") return anthropicOkResponse(18, 4);
      return new Response('{"error":{"message":"boom"}}', { status: 500, headers: { "content-type": "application/json" } });
    });

    const err1: string[] = [];
    const exit1 = await skillEvalCommand(
      ws1.argv(["--json"]),
      { out: () => {}, err: (s) => err1.push(s) },
      ws1.env,
      "preflight",
      { preflightSelftest: mockOkSelftest, preflightFetch: partialMock.fetchImpl },
    );
    expect(exit1).toBe(2);
    const state1 = readItem(ws1.recordPath, "receipt-fail-partial");
    expect(state1.open).toBeNull();
    expect(state1.committed_micros).toBeGreaterThan(0);
    const run1 = JSON.parse(readFileSync(join(ws1.outDir, "run.json"), "utf8"));
    expect(run1.recovery).toBeNull();
    expect(run1.ended.committed).toBe(state1.committed_micros);
    const errJson1 = JSON.parse(readFileSync(join(ws1.outDir, "error.json"), "utf8"));
    expect(validateErrorRecord(errJson1)).toBe(true);
    expect(errJson1.code).toBe("E_INTERNAL");
    expect(errJson1.side_effects).toContain("1 succeeded, 1 failed");
    expect(errJson1.side_effects).toContain("$" + (state1.committed_micros / 1e6).toFixed(6));
    expect(err1.join("\n")).not.toMatch(/nothing was spent/i);

    // 2. skill-eval run with shared lease (reusePreflightLease: true) when preflight.json write fails
    const ws2 = await setupLockedWorkspace({ item: "receipt-fail-shared", judged: false });
    mkdirSync(join(ws2.outDir, "preflight.json"), { recursive: true });
    const sharedMock = startMockProviderServer(() => anthropicOkResponse(18, 4));
    const err2: string[] = [];
    const exit2 = await skillEvalCommand(
      ws2.argv(["--json"]),
      { out: () => {}, err: (s) => err2.push(s) },
      ws2.env,
      "run",
      { preflightSelftest: mockOkSelftest, preflightFetch: sharedMock.fetchImpl, reusePreflightLease: true },
    );
    expect(exit2).toBe(2);
    const state2 = readItem(ws2.recordPath, "receipt-fail-shared");
    expect(state2.open).toBeNull();
    expect(state2.committed_micros).toBeGreaterThan(0);
    const run2 = JSON.parse(readFileSync(join(ws2.outDir, "run.json"), "utf8"));
    expect(run2.recovery).toBeNull();
    expect(run2.ended.committed).toBe(state2.committed_micros);
    const errJson2 = JSON.parse(readFileSync(join(ws2.outDir, "error.json"), "utf8"));
    expect(validateErrorRecord(errJson2)).toBe(true);
    expect(errJson2.code).toBe("E_INTERNAL");
    expect(errJson2.message).not.toMatch(/nothing was spent/i);
    expect(errJson2.side_effects).toContain("$" + (state2.committed_micros / 1e6).toFixed(6));
    expect(err2.join("\n")).not.toMatch(/nothing was spent/i);
  });

  test("repeat failed paid preflight without --resume against same bound item preserves rival error.json and writes refusal to stdout only", async () => {
    const ws = await setupLockedWorkspace({ item: "repeat-bound-occupied" });
    const failMock = startMockProviderServer(() => new Response('{"error":{"message":"denied"}}', { status: 401 }));

    const firstOut: string[] = [];
    const firstExit = await skillEvalCommand(
      ws.argv(["--json"]),
      { out: (s) => firstOut.push(s), err: () => {} },
      ws.env,
      "preflight",
      { preflightSelftest: mockOkSelftest, preflightFetch: failMock.fetchImpl },
    );
    expect(firstExit).toBe(2);
    const originalErrorPath = join(ws.outDir, "error.json");
    expect(existsSync(originalErrorPath)).toBe(true);
    const originalErrorText = readFileSync(originalErrorPath, "utf8");
    const beforeFiles = readdirSync(ws.outDir).sort();

    // Retry WITHOUT --resume reusing the same --item and --out hits E_ITEM_BOUND in preflight.ts early
    const retryOut: string[] = [];
    const retryErr: string[] = [];
    const retryExit = await skillEvalCommand(
      ws.argv(["--json"]),
      { out: (s) => retryOut.push(s), err: (s) => retryErr.push(s) },
      ws.env,
      "preflight",
      { preflightSelftest: mockOkSelftest, preflightFetch: failMock.fetchImpl },
    );
    expect(retryExit).toBe(2);
    expect(retryErr.join("\n")).toContain("E_ITEM_BOUND");
    // Original error.json and directory entries remain byte-identical
    expect(readFileSync(originalErrorPath, "utf8")).toBe(originalErrorText);
    expect(readdirSync(ws.outDir).sort()).toEqual(beforeFiles);
    expect(retryOut).toHaveLength(1);
    const retryRec = JSON.parse(retryOut[0]!);
    expect(validateErrorRecord(retryRec)).toBe(true);
    expect(retryRec.code).toBe("E_ITEM_BOUND");
  });

  test("under-$100 preflight --resume --json rejects corrupt cells.ndjson and writes error.json into resumed directory", async () => {
    const ws = await setupLockedWorkspace({ item: "under100-resume-corrupt" });
    mkdirSync(ws.outDir, { recursive: true });
    writeFileSync(
      join(ws.outDir, "run.json"),
      JSON.stringify({
        schema_version: 1,
        run_id: "r_prior_under100",
        verdict_id: "r_prior_under100",
        started_at: "2026-12-12T00:00:00.000Z",
        committed_before: 0,
        repair: null,
        recovery: null,
        ended: { exit_code: 2, reasons: ["CAP_STOP"], committed: 0 },
      }, null, 2) + "\n",
    );
    writeFileSync(join(ws.outDir, "cells.ndjson"), "{corrupt-line\n");

    const stateRunsDir = join(ws.env.XDG_STATE_HOME!, "gstack-evals", "runs");
    const runsBefore = existsSync(stateRunsDir) ? readdirSync(stateRunsDir) : [];

    // Omit --out so call.out.path points at a fresh <stateRoot>/runs/<newRunId>; refusal must go to ws.outDir instead.
    const argsNoOut = ws.argv(["--resume", ws.outDir, "--json"]).filter((v, idx, arr) => v !== "--out" && arr[idx - 1] !== "--out");
    const spendIdx = argsNoOut.indexOf("--spend-cap");
    argsNoOut[spendIdx + 1] = "25";

    const stdout: string[] = [];
    const stderr: string[] = [];
    const exit = await skillEvalCommand(
      argsNoOut,
      { out: (s) => stdout.push(s), err: (s) => stderr.push(s) },
      ws.env,
      "preflight",
      { preflightSelftest: mockOkSelftest },
    );
    expect(exit).toBe(2);
    expect(stderr.join("\n")).toContain("E_JOURNAL_CORRUPT");
    // No phantom sibling run dir created under stateRoot/runs
    const runsAfter = existsSync(stateRunsDir) ? readdirSync(stateRunsDir) : [];
    expect(runsAfter).toEqual(runsBefore);
    // error.json written inside resumed dir with prior run_id
    expect(existsSync(join(ws.outDir, "error.json"))).toBe(true);
    const errRec = JSON.parse(readFileSync(join(ws.outDir, "error.json"), "utf8"));
    expect(validateErrorRecord(errRec)).toBe(true);
    expect(errRec.code).toBe("E_JOURNAL_CORRUPT");
    expect(errRec.context.resource_ids.out).toBe(ws.outDir);
    expect(errRec.context.resource_ids.run_id).toBe("r_prior_under100");
  });

  test("unexpected error after probes start when settlement cannot complete reports open lease and recovery instead of zero spend", async () => {
    const ws = await setupLockedWorkspace({ item: "open-lease-settle-fail" });
    // After the provider responds, replace proxy/journal.ndjson with an unreadable directory so reconcileJournal fails
    const corruptJournalMock = startMockProviderServer(() => {
      const journalPath = join(ws.outDir, "proxy", "journal.ndjson");
      rmSync(journalPath, { force: true });
      mkdirSync(journalPath, { recursive: true });
      return anthropicOkResponse(18, 4);
    });

    const stderr: string[] = [];
    const exit = await skillEvalCommand(
      ws.argv(["--json"]),
      { out: () => {}, err: (s) => stderr.push(s) },
      ws.env,
      "preflight",
      { preflightSelftest: mockOkSelftest, preflightFetch: corruptJournalMock.fetchImpl },
    );
    expect(exit).toBe(2);
    expect(stderr.join("\n")).not.toMatch(/nothing was spent/i);
    const errRec = JSON.parse(readFileSync(join(ws.outDir, "error.json"), "utf8"));
    expect(validateErrorRecord(errRec)).toBe(true);
    expect(errRec.code).toBe("E_INTERNAL");
    expect(errRec.message).not.toMatch(/nothing was spent/i);
    expect(errRec.side_effects).toContain("open lease");
    expect(errRec.side_effects).toContain("settlement pending");
    expect(errRec.side_effects).toContain("recovery metadata remains in");
    expect(errRec.side_effects).not.toContain("$0.000000 committed");
    expect(errRec.side_effects).not.toContain("spend recorded in");
    expect(errRec.context.resource_ids.preflight_lease_settled).toBe("false");
    expect(errRec.context.resource_ids.preflight_receipt).toBeUndefined();
    expect(errRec.context.resource_ids.preflight_spend_status).toBe("unknown_until_settled");
    expect(errRec.context.resource_ids.preflight_spent_micros).toBeUndefined();
    expect(errRec.context.resource_ids.preflight_cost_usd).toBeUndefined();
    // Local ledger recorded the metered probe before journal reconciliation failed, so its non-zero total is surfaced
    const ledgerSettled = Number(errRec.context.resource_ids.preflight_ledger_settled_micros ?? 0);
    const ledgerUnknown = Number(errRec.context.resource_ids.preflight_ledger_unknown_micros ?? 0);
    expect(ledgerSettled + ledgerUnknown).toBeGreaterThan(0);
    // run.json keeps recovery pointer intact for --resume
    const runJson = JSON.parse(readFileSync(join(ws.outDir, "run.json"), "utf8"));
    expect(runJson.recovery?.lease_id).toBe(errRec.context.resource_ids.preflight_lease_id);
  });

  test("open-lease fallback when no ledger reservation recorded yet marks spend unknown rather than $0 committed", async () => {
    const ws = await setupLockedWorkspace({ item: "open-lease-zero-ledger" });
    const failingFetch: FetchLike = async () => {
      const journalPath = join(ws.outDir, "proxy", "journal.ndjson");
      rmSync(journalPath, { force: true });
      mkdirSync(journalPath, { recursive: true });
      throw new Error("simulated pre-reservation transport failure");
    };
    const exit = await skillEvalCommand(
      ws.argv(["--json"]),
      { out: () => {}, err: () => {} },
      ws.env,
      "preflight",
      { preflightSelftest: mockOkSelftest, preflightFetch: failingFetch },
    );
    expect(exit).toBe(2);
    const errRec = JSON.parse(readFileSync(join(ws.outDir, "error.json"), "utf8"));
    expect(validateErrorRecord(errRec)).toBe(true);
    expect(errRec.code).toBe("E_INTERNAL");
    expect(errRec.side_effects).not.toContain("$0.000000 committed");
    expect(errRec.side_effects).toContain("recovery metadata remains in");
    expect(errRec.context.resource_ids.preflight_spend_status).toBe("unknown_until_settled");
    expect(errRec.context.resource_ids.preflight_spent_micros).toBeUndefined();
    expect(errRec.context.resource_ids.preflight_cost_usd).toBeUndefined();
  });

  test("internal() writes trace and error.json into a fresh run's own --out even after run.json and cells.ndjson exist, while sparing rival --out and allowing bare error.json overwrite", async () => {
    const ws = await setupLockedWorkspace({ item: "internal-own-out" });
    const parsed = parseFlags(ws.argv(["--json"]), SKILL_EVAL_FLAGS, ws.env);
    if (typeof parsed === "string") throw new Error(parsed);
    const call = resolveCall(parsed, ws.env);
    if ("code" in call) throw new Error(call.message);

    // Own run already wrote run.json (with recovery), preflight.json, and cells.ndjson
    mkdirSync(ws.outDir, { recursive: true });
    writeFileSync(
      join(ws.outDir, "run.json"),
      JSON.stringify({
        schema_version: 1,
        run_id: call.runId,
        verdict_id: call.runId,
        started_at: "2026-12-13T00:00:00.000Z",
        committed_before: 0,
        repair: null,
        recovery: { lease_id: "l_own", proxy_container: "", journal: join(ws.outDir, "proxy", "journal.ndjson") },
      }) + "\n",
    );
    writeFileSync(join(ws.outDir, "cells.ndjson"), "");
    writeFileSync(join(ws.outDir, "preflight.json"), "{}");

    const stdoutOwn: string[] = [];
    expect(internal({ out: (s) => stdoutOwn.push(s), err: () => {} }, call, new Error("own crash"), [], ws.env, true, "skill-eval")).toBe(2);
    expect(readdirSync(ws.outDir).some((f) => f.startsWith("trace-"))).toBe(true);
    expect(existsSync(join(ws.outDir, "error.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(ws.outDir, "error.json"), "utf8")).code).toBe("E_INTERNAL");

    // Rival run.json is NOT overwritten by internal()
    const rivalDir = join(ws.dir, "rival-internal");
    mkdirSync(rivalDir, { recursive: true });
    const rivalRun = JSON.stringify({
      schema_version: 1,
      run_id: "r_other",
      verdict_id: "r_other",
      started_at: "2026-12-13T00:00:00.000Z",
      committed_before: 0,
      repair: null,
      recovery: null,
      ended: { exit_code: 0, reasons: [], committed: 5 },
    }) + "\n";
    writeFileSync(join(rivalDir, "run.json"), rivalRun);
    const rivalCall = { ...call, out: { ...call.out, path: rivalDir } };
    const stdoutRival: string[] = [];
    expect(internal({ out: (s) => stdoutRival.push(s), err: () => {} }, rivalCall, new Error("boom"), [], ws.env, true, "skill-eval")).toBe(2);
    expect(readdirSync(rivalDir)).toEqual(["run.json"]);
    expect(readFileSync(join(rivalDir, "run.json"), "utf8")).toBe(rivalRun);
    expect(stdoutRival).toHaveLength(1);

    // Bare error.json (no run.json / preflight.json / cells.ndjson) from a prior pre-run refusal IS overwritten on rerun
    const bareDir = join(ws.dir, "bare-error-dir");
    mkdirSync(bareDir, { recursive: true });
    writeFileSync(join(bareDir, "error.json"), JSON.stringify({ code: "E_USAGE", context: { resource_ids: { run_id: "r_old_dryrun" } } }) + "\n");
    const rerunOut: string[] = [];
    const rerunExit = await skillEvalCommand(
      ws.argv(["--json"], bareDir),
      { out: (s) => rerunOut.push(s), err: () => {} },
      { ...ws.env, ANTHROPIC_API_KEY: "" },
      "preflight",
      { preflightSelftest: mockOkSelftest },
    );
    expect(rerunExit).toBe(2);
    const updatedErr = JSON.parse(readFileSync(join(bareDir, "error.json"), "utf8"));
    expect(updatedErr.code).toBe("E_KEY_MISSING");
  });

  test("sub-$100 preflight --resume refuses active/unsettled run without stopping proxy or settling lease, while passing on ended clean run", async () => {
    const ws = await setupLockedWorkspace({ item: "sub100-active-guard" });
    const local = LocalLedger.open(ws.ledgerPath);
    const lease = openLease(ws.recordPath, local, {
      item: "sub100-active-guard",
      run_id: "r_active_live",
      amount_micros: 25_000_000,
    });
    local.close();

    const dockerRmMarker = join(ws.dir, "docker-rm-called");
    const wrappedDocker = join(ws.dir, "docker-spy.sh");
    writeFileSync(
      wrappedDocker,
      [
        "#!/usr/bin/env bash",
        'if [ "$1" = "rm" ]; then echo "$@" >> "' + dockerRmMarker + '"; exit 0; fi',
        'exec "' + ws.env.GSTACK_EVALS_DOCKER_BIN + '" "$@"',
      ].join("\n") + "\n",
    );
    chmodSync(wrappedDocker, 0o755);
    const spyEnv = { ...ws.env, GSTACK_EVALS_DOCKER_BIN: wrappedDocker };

    mkdirSync(ws.outDir, { recursive: true });
    const activeRunJson =
      JSON.stringify({
        schema_version: 1,
        run_id: "r_active_live",
        verdict_id: "r_active_live",
        started_at: "2026-12-13T00:00:00.000Z",
        committed_before: 0,
        repair: null,
        recovery: {
          lease_id: lease.lease_id,
          proxy_container: "live-proxy-do-not-kill",
          journal: join(ws.outDir, "proxy", "journal.ndjson"),
        },
      }) + "\n";
    const sentinelError = JSON.stringify({ sentinel: "active-run-untouched" }) + "\n";
    writeFileSync(join(ws.outDir, "run.json"), activeRunJson);
    writeFileSync(join(ws.outDir, "error.json"), sentinelError);

    const sub100Args = ws.argv(["--resume", ws.outDir, "--json"]);
    sub100Args[sub100Args.indexOf("--spend-cap") + 1] = "25";

    const stdoutActive: string[] = [];
    const stderrActive: string[] = [];
    const exitActive = await skillEvalCommand(
      sub100Args,
      { out: (s) => stdoutActive.push(s), err: (s) => stderrActive.push(s) },
      spyEnv,
      "preflight",
      { preflightSelftest: mockOkSelftest },
    );
    expect(exitActive).toBe(2);
    expect(stderrActive.join("\n")).toContain("E_LEASE_UNSETTLED");
    // Proxy was never removed, lease stayed open, run.json & error.json stayed untouched, refusal emitted to stdout only
    expect(existsSync(dockerRmMarker)).toBe(false);
    const localCheck = LocalLedger.open(ws.ledgerPath);
    expect(localCheck.getLease(lease.lease_id)?.state).toBe("open");
    localCheck.close();
    expect(readFileSync(join(ws.outDir, "run.json"), "utf8")).toBe(activeRunJson);
    expect(readFileSync(join(ws.outDir, "error.json"), "utf8")).toBe(sentinelError);
    expect(stdoutActive).toHaveLength(1);
    const outErr = JSON.parse(stdoutActive[0]!);
    expect(validateErrorRecord(outErr)).toBe(true);
    expect(outErr.code).toBe("E_LEASE_UNSETTLED");

    // Opposite direction: ended clean run with recovery=null passes sub-$100 preflight --resume without calling docker rm
    writeFileSync(
      join(ws.outDir, "run.json"),
      JSON.stringify({
        schema_version: 1,
        run_id: "r_active_live",
        verdict_id: "r_active_live",
        started_at: "2026-12-13T00:00:00.000Z",
        committed_before: 0,
        repair: null,
        recovery: null,
        ended: { exit_code: 2, reasons: [], committed: 0 },
      }) + "\n",
    );
    const stdoutEnded: string[] = [];
    const exitEnded = await skillEvalCommand(
      sub100Args,
      { out: (s) => stdoutEnded.push(s), err: () => {} },
      spyEnv,
      "preflight",
      { preflightSelftest: mockOkSelftest },
    );
    expect(exitEnded).toBe(0);
    expect(existsSync(dockerRmMarker)).toBe(false);
    expect(JSON.parse(stdoutEnded[0]!).preflight).toBe("pass");
  });

  test("runOnRealHost closes rig when run.json write fails after makeRig, and succeeds when writable", async () => {
    const ws = await setupLockedWorkspace({ item: "rig-close-on-run-write" });
    const args = ws.argv();
    args[args.indexOf("--spend-cap") + 1] = "25";
    const parsed = parseFlags(args, SKILL_EVAL_FLAGS, ws.env);
    if (typeof parsed === "string") throw new Error(parsed);
    const call = resolveCall(parsed, ws.env);
    if ("code" in call) throw new Error(call.message);
    const report = preflight(call, {
      env: ws.env,
      host: () => null,
      disk: [
        { what: "state", path: ws.dir, free: 50e9, need: 10e9 },
        { what: "docker", path: ws.dir, free: 50e9, need: 10e9 },
      ],
    });

    // Failure direction: makeRig creates a directory at run.json so atomicWriteJson throws EISDIR; rig.close MUST still run
    let closeCallsFail = 0;
    const failingRigFactory = ((c: Parameters<typeof import("../../src/skill-eval/cli/run-host.ts").dockerRig>[0], o: Parameters<typeof import("../../src/skill-eval/cli/run-host.ts").dockerRig>[1]) => {
      mkdirSync(join(ws.outDir, "run.json"), { recursive: true });
      const rig = makeMockRig(0)(c, o);
      return {
        ...rig,
        close: async () => {
          closeCallsFail += 1;
          return { committed: 0, unknown: 0, lease_id: null };
        },
      };
    }) as typeof import("../../src/skill-eval/cli/run-host.ts").dockerRig;

    let writeFailure: unknown = null;
    try {
      await runOnRealHost(call, report, { out: () => {}, err: () => {} }, ws.env, true, failingRigFactory, {
        preflightSelftest: mockOkSelftest,
      });
    } catch (err) {
      writeFailure = err;
    }
    expect(writeFailure).not.toBeNull();
    expect(closeCallsFail).toBe(1);

    // Success direction: writable fresh directory writes run.json and calls rig.close once
    const okOut = join(ws.dir, "ok-rig-out");
    const okCall = { ...call, out: { ...call.out, path: okOut }, runId: "r_ok_rig" };
    let closeCallsOk = 0;
    const okRigFactory = ((c: Parameters<typeof import("../../src/skill-eval/cli/run-host.ts").dockerRig>[0], o: Parameters<typeof import("../../src/skill-eval/cli/run-host.ts").dockerRig>[1]) => {
      const rig = makeMockRig(0)(c, o);
      return {
        ...rig,
        close: async () => {
          closeCallsOk += 1;
          return { committed: 0, unknown: 0, lease_id: null };
        },
      };
    }) as typeof import("../../src/skill-eval/cli/run-host.ts").dockerRig;

    const exitOk = await runOnRealHost(okCall, report, { out: () => {}, err: () => {} }, ws.env, false, okRigFactory, {
      preflightSelftest: mockOkSelftest,
    });
    expect(closeCallsOk).toBe(1);
    expect(existsSync(join(okOut, "run.json"))).toBe(true);
    expect(existsSync(join(okOut, "verdict.json"))).toBe(true);
    expect([0, 1, 3]).toContain(exitOk);
    expect(JSON.parse(readFileSync(join(okOut, "run.json"), "utf8")).ended?.exit_code).toBe(exitOk);
  });

  test("malformed or run_id-less run.json on --resume stops with E_NOT_RESUMABLE without writing into unowned dir, while owned resume dir accepts internal() writes", async () => {
    const ws = await setupLockedWorkspace({ item: "malformed-resume-unowned" });
    const sentinelError = JSON.stringify({ sentinel: "do-not-clobber" }) + "\n";

    for (const tc of [
      { name: "malformed json", content: "{not-valid-json" },
      { name: "missing run_id", content: JSON.stringify({ schema_version: 1 }) + "\n" },
    ]) {
      const badDir = join(ws.dir, "bad-" + tc.name.replaceAll(/[^a-z0-9]+/gi, "-"));
      mkdirSync(badDir, { recursive: true });
      writeFileSync(join(badDir, "run.json"), tc.content);
      writeFileSync(join(badDir, "error.json"), sentinelError);

      for (const mode of ["preflight", "run"] as const) {
        const stdout: string[] = [];
        const stderr: string[] = [];
        const exit = await skillEvalCommand(
          ws.argv(["--resume", badDir, "--json"]),
          { out: (s) => stdout.push(s), err: (s) => stderr.push(s) },
          ws.env,
          mode,
          { preflightSelftest: mockOkSelftest },
        );
        expect(exit, tc.name + "/" + mode).toBe(2);
        expect(stderr.join("\n"), tc.name + "/" + mode).toContain("E_NOT_RESUMABLE");
        expect(readFileSync(join(badDir, "error.json"), "utf8"), tc.name + "/" + mode).toBe(sentinelError);
        expect(readdirSync(badDir).some((f) => f.startsWith("trace-")), tc.name + "/" + mode).toBe(false);
        expect(stdout, tc.name + "/" + mode).toHaveLength(1);
        const rec = JSON.parse(stdout[0]!);
        expect(validateErrorRecord(rec), tc.name + "/" + mode).toBe(true);
        expect(rec.code, tc.name + "/" + mode).toBe("E_NOT_RESUMABLE");
      }

      // Direct internal() call against unowned --resume dir must also write nothing there
      const parsedBad = parseFlags(ws.argv(["--resume", badDir, "--json"]), SKILL_EVAL_FLAGS, ws.env);
      if (typeof parsedBad === "string") throw new Error(parsedBad);
      const badCall = resolveCall(parsedBad, ws.env);
      if ("code" in badCall) throw new Error(badCall.message);
      const intOut: string[] = [];
      expect(internal({ out: (s) => intOut.push(s), err: () => {} }, badCall, new Error("unexpected"), [], ws.env, true, "preflight")).toBe(2);
      expect(readFileSync(join(badDir, "error.json"), "utf8"), tc.name + "/internal").toBe(sentinelError);
      expect(readdirSync(badDir).some((f) => f.startsWith("trace-")), tc.name + "/internal").toBe(false);
      expect(intOut, tc.name + "/internal").toHaveLength(1);
    }

    // Opposite direction: owned --resume dir with valid run.json DOES receive trace and error.json on internal()
    const ownedDir = join(ws.dir, "owned-resume-dir");
    mkdirSync(ownedDir, { recursive: true });
    writeFileSync(
      join(ownedDir, "run.json"),
      JSON.stringify({
        schema_version: 1,
        run_id: "r_owned_resume",
        verdict_id: "r_owned_resume",
        started_at: "2026-12-13T00:00:00.000Z",
        committed_before: 0,
        repair: null,
        recovery: null,
      }) + "\n",
    );
    const parsedOwned = parseFlags(ws.argv(["--resume", ownedDir, "--json"]), SKILL_EVAL_FLAGS, ws.env);
    if (typeof parsedOwned === "string") throw new Error(parsedOwned);
    const ownedCall = resolveCall(parsedOwned, ws.env);
    if ("code" in ownedCall) throw new Error(ownedCall.message);
    expect(internal({ out: () => {}, err: () => {} }, ownedCall, new Error("owned boom"), [], ws.env, true, "preflight")).toBe(2);
    expect(readdirSync(ownedDir).some((f) => f.startsWith("trace-"))).toBe(true);
    expect(JSON.parse(readFileSync(join(ownedDir, "error.json"), "utf8")).code).toBe("E_INTERNAL");
  });
});
