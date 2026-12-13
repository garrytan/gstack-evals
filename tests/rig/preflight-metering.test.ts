import { afterEach, describe, expect, mock, test } from "bun:test";
import Ajv from "ajv/dist/2020";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PROBE_MODELS,
  type FetchLike,
  type SelftestReport,
} from "../../src/rig/preflight-gate.ts";
import { readItem } from "../../src/runner/ledger/record.ts";
import { LocalLedger } from "../../src/runner/ledger/local.ts";
import { openLease, recordApproval, settleLease } from "../../src/runner/ledger/ledger.ts";
import { journalCapStops } from "../../src/runner/proxy/metering-proxy.ts";
import { journalSpend } from "../../src/scoring/journal-spend.ts";
import { mirrorRun } from "../../src/skill-eval/cli/mirror.ts";
import { parseFlags, SKILL_EVAL_FLAGS } from "../../src/skill-eval/cli/flags.ts";
import { resolveCall } from "../../src/skill-eval/cli/call.ts";
import { preflight, preflightTargets } from "../../src/skill-eval/cli/preflight.ts";
import {
  runOnRealHost,
  skillEvalCommand,
  type PreflightReceipt,
} from "../../src/skill-eval/cli/skill-eval.ts";
import type { HostRig } from "../../src/skill-eval/cli/run-host.ts";
import { localSandbox } from "../adapters/harness.ts";
import { lockCommand } from "../../src/skill-eval/lock/cli.ts";
import { recipeHash, recipeInputs } from "../../src/rig/recipe.ts";
import { trialTag } from "../../src/trial/image.ts";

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

async function lockWorkspace(ws: FixtureWorkspace, judged = true): Promise<void> {
  const lockCode = await lockCommand(
    [
      "--tasks",
      ws.contractPath,
      ...(judged ? ["--ext", ws.extPath] : []),
      "--before",
      ws.skillDir,
    ],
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
    ["add", "tasks.json", "tasks.lock.json", ...(judged ? ["tasks.ext.json"] : [])],
    ["commit", "-q", "-m", "lock tasks"],
  ]) {
    const r = spawnSync("git", args, { cwd: ws.dir, env: gitEnv, encoding: "utf8" });
    if (r.status !== 0) throw new Error("git " + args.join(" ") + " failed: " + r.stderr);
  }
}

function stubEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    ANTHROPIC_API_KEY: "sk-ant-stub-preflight-metering-test-key",
    OPENAI_API_KEY: "sk-openai-stub-preflight-metering-test-key",
    OPENROUTER_API_KEY: "sk-or-v1-stub-preflight-metering-test-key",
    ...overrides,
  };
}

interface MockServerHit {
  method: string;
  pathname: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/**
 * Starts a real loopback HTTP server and returns a URL-rewriting fetchImpl so MeteringProxy exercises
 * real HTTP transport, headers, body cloning, and status handling with zero outbound network traffic.
 */
function startMockProviderServer(
  handler: (hit: MockServerHit) => Response,
): { server: ReturnType<typeof Bun.serve>; hits: MockServerHit[]; fetchImpl: FetchLike } {
  const hits: MockServerHit[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const rawBody = await req.text();
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {}
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      const hit: MockServerHit = { method: req.method, pathname: url.pathname, headers, body };
      hits.push(hit);
      return handler(hit);
    },
  });
  activeServers.push(server);
  const fetchImpl: FetchLike = (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const localUrl = "http://127.0.0.1:" + server.port + parsed.pathname + parsed.search;
    return fetch(localUrl, init);
  };
  return { server, hits, fetchImpl };
}

function anthropicOkResponse(inputTokens = 18, outputTokens = 4): Response {
  return Response.json({
    id: "msg_mock_preflight_1",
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
    id: "resp_mock_preflight_1",
    object: "response",
    status: "completed",
    model: "gpt-6.3-astra",
    output: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "OK" }],
      },
    ],
    usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
  });
}

interface FixtureWorkspace {
  dir: string;
  skillDir: string;
  contractPath: string;
  extPath: string;
  ledgerPath: string;
  recordPath: string;
  outDir: string;
}

function setupJudgedWorkspace(opts: {
  item: string;
  capMicros?: number;
  approve?: boolean;
  judged?: boolean;
} = { item: "preflight-meter-item" }): FixtureWorkspace {
  const dir = makeTempDir("preflight-metering-");
  const skillDir = join(dir, "skill");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), "---\nname: demo-skill\ndescription: demo\n---\n# Demo\n");
  const contractPath = join(dir, "tasks.json");
  const extPath = join(dir, "tasks.ext.json");
  writeFileSync(
    contractPath,
    JSON.stringify([
      {
        id: "t1",
        prompt: "SECRET_TASK_BODY_MUST_NOT_ENTER_PREFLIGHT_PROBE_JOURNAL",
        must: ["OK"],
      },
    ]),
  );
  if (opts.judged !== false) {
    writeFileSync(
      extPath,
      JSON.stringify({
        schema_version: 1,
        tasks: {
          t1: {
            judge: "Pass if the response says OK.",
          },
        },
      }),
    );
  }
  const ledgerPath = join(dir, "ledger.sqlite");
  const recordPath = join(dir, "record");
  const outDir = join(dir, "out");
  if (opts.approve !== false) {
    recordApproval(recordPath, {
      action: "init",
      item: opts.item,
      cap_micros: opts.capMicros ?? 200_000_000,
      quotes: [{ by: "test", source: "test", words: "approved for keyless preflight metering test" }],
      admission: "warn",
    });
  }
  return { dir, skillDir, contractPath, extPath, ledgerPath, recordPath, outDir };
}

function buildCallAndReport(
  ws: FixtureWorkspace,
  opts: {
    spendCap: string;
    item: string;
    host?: string;
    model?: string;
    env?: Record<string, string | undefined>;
    judged?: boolean;
    resume?: string;
    stage?: string;
    outDir?: string;
    extraFlags?: string[];
  },
) {
  const env = opts.env ?? stubEnv();
  const argv = [
    "--arms",
    "before=" + ws.skillDir + ",after=" + ws.skillDir + ",none",
    "--tasks",
    ws.contractPath,
    ...(opts.judged !== false ? ["--ext", ws.extPath] : []),
    "--host",
    opts.host ?? "claude",
    "--model",
    opts.model ?? "claude-opus-5-5",
    "--judge-model",
    "gpt-6.3-astra",
    "--trials",
    "1",
    "--spend-cap",
    opts.spendCap,
    "--item",
    opts.item,
    "--ledger",
    ws.ledgerPath,
    "--ledger-record",
    ws.recordPath,
    "--isolation",
    "docker",
    "--no-noise-floor",
    "--out",
    opts.outDir ?? ws.outDir,
    ...(opts.resume ? ["--resume", opts.resume] : []),
    ...(opts.stage ? ["--stage", opts.stage] : []),
    ...(opts.extraFlags ?? []),
  ];
  const parsed = parseFlags(argv, SKILL_EVAL_FLAGS, env);
  if (typeof parsed === "string") throw new Error("parseFlags failed: " + parsed);
  const call = resolveCall(parsed, env);
  if ("code" in call) throw new Error("resolveCall failed: " + call.code + " " + call.message);
  const report = preflight(call, {
    env,
    disk: [
      { what: "state", path: ws.dir, free: 50e9, need: 10e9 },
      { what: "docker", path: ws.dir, free: 50e9, need: 10e9 },
    ],
    host: () => null,
  });
  return { call, report, argv };
}

function readJournalEntries(journalPath: string): Array<Record<string, unknown>> {
  if (!existsSync(journalPath)) return [];
  return readFileSync(journalPath, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function makeKeylessMockRig(opts: {
  onCreate?: (o: { cap: number; lease?: string }) => void;
  sessionSpentMicros?: number;
  settleSharedLease?: { recordPath: string; ledgerPath: string };
}): typeof import("../../src/skill-eval/cli/run-host.ts").dockerRig {
  return ((call: { arms: { arms: Array<{ name: string }> } }, o: { cap: number; lease?: string }): HostRig => {
    opts.onCreate?.(o);
    let slotCounter = 0;
    const sessionSpent = opts.sessionSpentMicros ?? 2_500;
    const leaseId = o.lease ?? "l_mock_session_1";
    const judgeServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({
          id: "resp_mock_judge",
          object: "response",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: JSON.stringify({ verdict: "pass", reason: "OK" }) }],
            },
          ],
          usage: { input_tokens: 10, output_tokens: 5 },
        });
      },
    });
    activeServers.push(judgeServer);
    const arms = Object.fromEntries(
      call.arms.arms.map((a) => [
        a.name,
        {
          tree_sha256: "a".repeat(64),
          skill: null,
          gstack: "",
        },
      ]),
    );
    return {
      baseUrl: "http://127.0.0.1:" + judgeServer.port,
      network: null,
      imageDigest: null,
      recovery: null,
      arms,
      bind: async () => {
        slotCounter += 1;
        return {
          slot: "s_mock_" + slotCounter,
          token: "tok_mock_" + slotCounter,
          meter_id: "m_" + String(slotCounter).padStart(24, "0"),
        };
      },
      finalize: async (meterId: string) => ({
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
      sandbox: () => localSandbox(() => {}),
      judgeSandbox: () => localSandbox(() => {}),
      driver: () => ({
        run: async (_session, task) => {
          const sentinelMatch = /prints:\s*(\S+)/.exec(task.prompt);
          const answer = sentinelMatch ? sentinelMatch[1]! : "OK";
          return {
            turns: [answer],
            termination: { kind: "completed" },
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
      egress: () => ({ open: false, detail: "keyless mock rig" }),
      close: async () => {
        judgeServer.stop(true);
        if (opts.settleSharedLease && o.lease) {
          const local = LocalLedger.open(opts.settleSharedLease.ledgerPath);
          try {
            const closed = settleLease(opts.settleSharedLease.recordPath, local, o.lease);
            return {
              committed: closed.spent_micros + sessionSpent,
              held: closed.unknown_micros,
              unknown: closed.unknown_calls,
              lease_id: o.lease,
            };
          } finally {
            local.close();
          }
        }
        return { committed: sessionSpent, held: 0, unknown: 0, lease_id: leaseId };
      },
    };
  }) as unknown as typeof import("../../src/skill-eval/cli/run-host.ts").dockerRig;
}

describe("metered and budgeted live preflight probes in skill-eval", () => {
  test("happy path (>$100 cap, Claude subject + gpt-6.3-astra judge via local HTTP): budgets, meters, journals, debits cap, rolls into verdict.json, and scrubs on --mirror", async () => {
    const ws = setupJudgedWorkspace({ item: "happy-preflight-custom" });
    const mock = startMockProviderServer((hit) => {
      if (hit.pathname === "/v1/messages") return anthropicOkResponse(18, 4);
      if (hit.pathname === "/v1/responses") return openaiOkResponse(14, 5);
      return new Response("unexpected route " + hit.pathname, { status: 404 });
    });

    const { call, report } = buildCallAndReport(ws, { spendCap: "110", item: "happy-preflight-custom" });
    const targets = preflightTargets(call, report);
    expect(targets.providers).toEqual(["anthropic", "openai"]);

    const receivedRigOpts: Array<{ cap: number; lease?: string }> = [];
    const outLines: string[] = [];
    const errLines: string[] = [];
    const sessionSpent = 2_500;
    const exit = await runOnRealHost(
      call,
      report,
      { out: (s) => outLines.push(s), err: (s) => errLines.push(s) },
      stubEnv(),
      true,
      makeKeylessMockRig({
        onCreate: (o) => receivedRigOpts.push(o),
        sessionSpentMicros: sessionSpent,
      }),
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: mock.fetchImpl,
      },
    );

    expect([0, 3]).toContain(exit);
    // Real HTTP server received exactly 1 Anthropic + 1 OpenAI probe with proper provider auth headers
    expect(mock.hits).toHaveLength(2);
    expect(mock.hits[0]!.pathname).toBe("/v1/messages");
    expect(mock.hits[0]!.headers["x-api-key"]).toBe("sk-ant-stub-preflight-metering-test-key");
    expect(mock.hits[1]!.pathname).toBe("/v1/responses");
    expect(mock.hits[1]!.headers["authorization"]).toBe("Bearer sk-openai-stub-preflight-metering-test-key");

    // Proxy journal carries distinct preflight_probe records with zero task body data
    const journalPath = join(ws.outDir, "proxy", "journal.ndjson");
    expect(existsSync(journalPath)).toBe(true);
    const journalRaw = readFileSync(journalPath, "utf8");
    expect(journalRaw).not.toContain("SECRET_TASK_BODY_MUST_NOT_ENTER_PREFLIGHT_PROBE_JOURNAL");
    expect(journalRaw).not.toContain("sk-ant-stub");
    expect(journalRaw).not.toContain("sk-openai-stub");

    const journalLines = readJournalEntries(journalPath);
    const probeSummaryLines = journalLines.filter((l) => l.kind === "preflight_probe");
    const requestLines = journalLines.filter((l) => l.kind === "request");
    const outcomeLines = journalLines.filter((l) => l.kind === "outcome");
    expect(probeSummaryLines).toHaveLength(2);
    expect(requestLines).toHaveLength(2);
    expect(outcomeLines).toHaveLength(2);
    for (const line of [...requestLines, ...outcomeLines]) {
      expect(line.call_kind).toBe("preflight_probe");
    }
    for (const line of requestLines) {
      const cell = line.cell as Record<string, unknown>;
      expect(cell.arm).toBe("preflight_probe");
      expect(cell.task).toBe("preflight_probe");
    }

    // Receipt file and ledger record agree exactly with journalSpend
    const receiptPath = join(ws.outDir, "preflight.json");
    expect(existsSync(receiptPath)).toBe(true);
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as PreflightReceipt;
    expect(receipt.kind).toBe("preflight_probe");
    expect(receipt.ok).toBe(true);
    expect(receipt.code).toBeNull();
    expect(receipt.attempted).toBe(2);
    expect(receipt.succeeded).toBe(2);
    expect(receipt.failed).toBe(0);
    expect(receipt.spent_micros).toBeGreaterThan(0);
    expect(receipt.unknown_micros).toBe(0);
    expect(receipt.probes).toHaveLength(2);
    expect(receipt.probes[0]!.spent_micros).toBeGreaterThan(0);
    expect(receipt.probes[1]!.spent_micros).toBeGreaterThan(0);
    expect(receipt.probes[0]!.spent_micros + receipt.probes[1]!.spent_micros).toBe(receipt.spent_micros);

    const js = journalSpend(journalPath);
    expect(Math.round(js.measured_usd * 1e6)).toBe(receipt.spent_micros);
    expect(js.unknown_count).toBe(0);

    // Ledger settled the preflight lease for the exact probe spend
    const ledgerState = readItem(ws.recordPath, "happy-preflight-custom");
    expect(ledgerState.open).toBeNull();
    expect(ledgerState.committed_micros).toBe(receipt.spent_micros);

    // Downstream rig received cap reduced by exact preflight spend
    expect(receivedRigOpts).toHaveLength(1);
    expect(receivedRigOpts[0]!.cap).toBe(110_000_000 - receipt.spent_micros);
    expect(receivedRigOpts[0]!.lease).toBeUndefined();

    // verdict.json validates against schema/verdict.schema.json and rolls preflight + session spend cleanly
    const verdict = JSON.parse(readFileSync(join(ws.outDir, "verdict.json"), "utf8"));
    expect(validateVerdict(verdict)).toBe(true);
    expect(verdict.spend.committed).toBe(receipt.spent_micros + sessionSpent);
    expect(verdict.spend.cap).toBe(110_000_000);

    // run.json records preflight summary and exact non-double-counted committed_before / ended.committed
    const runJson = JSON.parse(readFileSync(join(ws.outDir, "run.json"), "utf8"));
    expect(runJson.preflight.kind).toBe("preflight_probe");
    expect(runJson.preflight.spent_micros).toBe(receipt.spent_micros);
    expect(runJson.committed_before).toBe(receipt.spent_micros);
    expect(runJson.ended.committed).toBe(sessionSpent);

    // --mirror scrubs lease_id, journal, and machine paths from run.json while keeping preflight counts/spend
    const mirrorDir = join(ws.dir, "mirror");
    mirrorRun(ws.outDir, mirrorDir, [ws.dir]);
    const mirroredRunText = readFileSync(join(mirrorDir, "run.json"), "utf8");
    const mirroredRun = JSON.parse(mirroredRunText);
    expect(mirroredRun.preflight.lease_id).toBeNull();
    expect(mirroredRun.preflight.journal).toBeNull();
    expect(mirroredRun.preflight.spent_micros).toBe(receipt.spent_micros);
    expect(mirroredRunText).not.toContain(ws.dir);
    expect(mirroredRunText).not.toContain(receipt.lease_id);

    // Shared-lease path (reusePreflightLease: true, matching dockerRig's contract)
    const wsShared = setupJudgedWorkspace({ item: "happy-preflight-shared" });
    const sharedRigOpts: Array<{ cap: number; lease?: string }> = [];
    const { call: callShared, report: reportShared } = buildCallAndReport(wsShared, {
      spendCap: "110",
      item: "happy-preflight-shared",
    });
    const sharedExit = await runOnRealHost(
      callShared,
      reportShared,
      { out: () => {}, err: () => {} },
      stubEnv(),
      true,
      makeKeylessMockRig({
        onCreate: (o) => {
          sharedRigOpts.push(o);
          // Lease is open in SQLite right when makeRig starts and already holds probe spend
          const local = LocalLedger.open(wsShared.ledgerPath);
          try {
            const lease = local.getLease(o.lease!);
            expect(lease?.state).toBe("open");
            expect(local.held(o.lease!)).toBeGreaterThan(0);
          } finally {
            local.close();
          }
        },
        sessionSpentMicros: sessionSpent,
        settleSharedLease: { recordPath: wsShared.recordPath, ledgerPath: wsShared.ledgerPath },
      }),
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: mock.fetchImpl,
        reusePreflightLease: true,
      },
    );
    expect([0, 3]).toContain(sharedExit);
    const sharedReceipt = JSON.parse(readFileSync(join(wsShared.outDir, "preflight.json"), "utf8")) as PreflightReceipt;
    expect(sharedRigOpts[0]!.lease).toBe(sharedReceipt.lease_id);
    expect(sharedRigOpts[0]!.cap).toBe(110_000_000 - sharedReceipt.spent_micros);
    const sharedVerdict = JSON.parse(readFileSync(join(wsShared.outDir, "verdict.json"), "utf8"));
    expect(validateVerdict(sharedVerdict)).toBe(true);
    expect(sharedVerdict.spend.committed).toBe(sharedReceipt.spent_micros + sessionSpent);
    expect(sharedVerdict.spend.lease_id).toBe(sharedReceipt.lease_id);
    expect(readItem(wsShared.recordPath, "happy-preflight-shared").open).toBeNull();
  });

  test("standalone preflight mode (>= $100) meters probes on a settled lease and exposes exact receipt in JSON and plain stdout", async () => {
    const ws = setupJudgedWorkspace({ item: "standalone-preflight-110", capMicros: 110_000_000 });
    const mock = startMockProviderServer((hit) => {
      if (hit.pathname === "/v1/messages") return anthropicOkResponse(12, 3);
      if (hit.pathname === "/v1/responses") return openaiOkResponse(10, 4);
      return new Response("unexpected", { status: 404 });
    });
    await lockWorkspace(ws, true);
    const pfEnv = stubEnv(setupFakeDockerEnv(ws.dir));
    const { argv } = buildCallAndReport(ws, { spendCap: "110", item: "standalone-preflight-110", env: pfEnv, extraFlags: ["--json"] });
    const out: string[] = [];
    const err: string[] = [];
    const exit = await skillEvalCommand(
      argv,
      { out: (s) => out.push(s), err: (s) => err.push(s) },
      pfEnv,
      "preflight",
      { preflightSelftest: mockOkSelftest, preflightFetch: mock.fetchImpl },
    );
    expect({ exit, err: err.join("\n"), out: out.join("\n") }).toMatchObject({ exit: 0 });
    const payload = JSON.parse(out.join("\n"));
    expect(payload.preflight).toBe("pass");
    expect(payload.live_provider_probe).toBe(true);
    expect(payload.preflight_probes.kind).toBe("preflight_probe");
    expect(payload.preflight_probes.attempted).toBe(2);
    expect(payload.preflight_probes.succeeded).toBe(2);
    expect(payload.preflight_probes.spent_micros).toBeGreaterThan(0);
    expect(payload.run_id).toBeTruthy();
    expect(payload.resume_dir).toBe(ws.outDir);
    expect(existsSync(join(ws.outDir, "preflight.json"))).toBe(true);
    expect(existsSync(join(ws.outDir, "run.json"))).toBe(true);
    const pfRunJson = JSON.parse(readFileSync(join(ws.outDir, "run.json"), "utf8"));
    expect(pfRunJson.run_id).toBe(payload.run_id);
    expect(pfRunJson.recovery).toBeNull();
    expect(pfRunJson.ended.committed).toBe(payload.preflight_probes.spent_micros);
    expect(readItem(ws.recordPath, "standalone-preflight-110").committed_micros).toBe(payload.preflight_probes.spent_micros);
    expect(readItem(ws.recordPath, "standalone-preflight-110").open).toBeNull();

    // Continuing with --resume <out> after standalone preflight succeeds without E_ITEM_BOUND or E_NOT_RESUMABLE and carries spend forward
    const contRigCaps: number[] = [];
    const { call: contCall, report: contReport } = buildCallAndReport(ws, {
      spendCap: "110",
      item: "standalone-preflight-110",
      env: pfEnv,
      resume: ws.outDir,
    });
    expect(contReport.stops.filter((s) => s.code !== "E_ISOLATION_UNSAFE")).toEqual([]);
    const contExit = await runOnRealHost(
      contCall,
      contReport,
      { out: () => {}, err: () => {} },
      pfEnv,
      true,
      makeKeylessMockRig({
        onCreate: (o) => contRigCaps.push(o.cap),
        sessionSpentMicros: 2_000,
      }),
      { preflightSelftest: mockOkSelftest, preflightFetch: mock.fetchImpl },
    );
    expect([0, 3]).toContain(contExit);
    const contReceipt = JSON.parse(readFileSync(join(ws.outDir, "preflight.json"), "utf8")) as PreflightReceipt;
    expect(contRigCaps[0]).toBe(110_000_000 - payload.preflight_probes.spent_micros - contReceipt.spent_micros);
    const contVerdict = JSON.parse(readFileSync(join(ws.outDir, "verdict.json"), "utf8"));
    expect(validateVerdict(contVerdict)).toBe(true);
    expect(contVerdict.spend.committed).toBe(payload.preflight_probes.spent_micros + contReceipt.spent_micros + 2_000);
  });

  for (const failureCase of [
    { status: 401, expectedKind: "auth_rejected", body: '{"error":{"message":"invalid openai key"}}' },
    { status: 403, expectedKind: "auth_rejected", body: '{"error":{"message":"forbidden openai project"}}' },
    { status: 500, expectedKind: "upstream_5xx", body: '{"error":{"message":"internal upstream error"}}' },
  ]) {
    test(`partial failure (provider 1 HTTP 200 with usage, provider 2 fails ${failureCase.status}): fails closed, settles and surfaces provider 1 spend everywhere, and carries spend into --resume`, async () => {
      const item = "partial-fail-" + failureCase.status;
      const ws = setupJudgedWorkspace({ item });
      let failOpenAi = true;
      const mock = startMockProviderServer((hit) => {
        if (hit.pathname === "/v1/messages") return anthropicOkResponse(20, 6);
        if (hit.pathname === "/v1/responses") {
          if (failOpenAi) return new Response(failureCase.body, { status: failureCase.status, headers: { "content-type": "application/json" } });
          return openaiOkResponse(15, 5);
        }
        return new Response("unexpected", { status: 404 });
      });

      const { call, report } = buildCallAndReport(ws, { spendCap: "110", item });
      let rigCalls = 0;
      const out: string[] = [];
      const err: string[] = [];
      const exit = await runOnRealHost(
        call,
        report,
        { out: (s) => out.push(s), err: (s) => err.push(s) },
        stubEnv(),
        true,
        makeKeylessMockRig({
          onCreate: () => {
            rigCalls += 1;
          },
        }),
        { preflightSelftest: mockOkSelftest, preflightFetch: mock.fetchImpl },
      );

      expect(exit).toBe(2);
      expect(rigCalls).toBe(0);
      expect(mock.hits).toHaveLength(2);

      // Receipt records 1 succeeded (positive cost) + 1 failed ($0 cost)
      const receiptPath = join(ws.outDir, "preflight.json");
      const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as PreflightReceipt;
      expect(receipt.ok).toBe(false);
      expect(receipt.code).toBe("E_PROVIDER_PREFLIGHT");
      expect(receipt.attempted).toBe(2);
      expect(receipt.succeeded).toBe(1);
      expect(receipt.failed).toBe(1);
      expect(receipt.spent_micros).toBeGreaterThan(0);
      expect(receipt.unknown_micros).toBe(0);
      expect(receipt.probes[0]!.ok).toBe(true);
      expect(receipt.probes[0]!.spent_micros).toBe(receipt.spent_micros);
      expect(receipt.probes[1]!.ok).toBe(false);
      expect(receipt.probes[1]!.status).toBe(failureCase.status);
      expect(receipt.probes[1]!.failure_kind).toBe(failureCase.expectedKind);
      expect(receipt.probes[1]!.spent_micros).toBe(0);
      expect(receipt.probes[1]!.unknown_micros).toBe(0);

      // Ledger settled with exact provider-1 spend (never $0, never leaked open)
      const state = readItem(ws.recordPath, item);
      expect(state.open).toBeNull();
      expect(state.committed_micros).toBe(receipt.spent_micros);

      // Proxy journal matches exact provider-1 spend
      const journalPath = join(ws.outDir, "proxy", "journal.ndjson");
      expect(Math.round(journalSpend(journalPath).measured_usd * 1e6)).toBe(receipt.spent_micros);

      // error.json validates against schema/verdict.schema.json and NEVER implies zero sends or $0
      const errorJson = JSON.parse(readFileSync(join(ws.outDir, "error.json"), "utf8"));
      expect(validateErrorRecord(errorJson)).toBe(true);
      expect(errorJson.code).toBe("E_PROVIDER_PREFLIGHT");
      expect(errorJson.side_effects).toContain("1 succeeded, 1 failed");
      expect(errorJson.side_effects).toContain("$" + (receipt.spent_micros / 1e6).toFixed(6));
      expect(errorJson.side_effects).not.toMatch(/nothing was spent/i);
      expect(errorJson.context.resource_ids.preflight_receipt).toBe(receiptPath);
      expect(errorJson.context.resource_ids.proxy_journal).toBe(journalPath);
      expect(errorJson.context.resource_ids.preflight_lease_id).toBe(receipt.lease_id);
      expect(errorJson.context.resource_ids.preflight_spent_micros).toBe(String(receipt.spent_micros));
      expect(errorJson.context.resource_ids.preflight_probes_succeeded).toBe("1");
      expect(errorJson.context.resource_ids.preflight_probes_failed).toBe("1");

      // Every stderr line starts with its reason code and reports the metered spend
      const stderrLines = err.join("\n").split("\n").filter(Boolean);
      expect(stderrLines.length).toBeGreaterThan(0);
      for (const line of stderrLines) {
        expect(line.startsWith("E_PROVIDER_PREFLIGHT ")).toBe(true);
      }
      expect(err.join("\n")).toContain("$" + (receipt.spent_micros / 1e6).toFixed(6));
      expect(err.join("\n")).toContain("1 succeeded, 1 failed");

      // run.json recorded attempt 1's committed preflight spend so --resume deducts it cleanly
      const runJson = JSON.parse(readFileSync(join(ws.outDir, "run.json"), "utf8"));
      expect(runJson.ended.committed).toBe(receipt.spent_micros);

      // Fixing provider 2 and resuming carries attempt 1's spend forward without losing or double-counting it
      failOpenAi = false;
      const resumedRigCaps: number[] = [];
      const { call: resumeCall, report: resumeReport } = buildCallAndReport(ws, {
        spendCap: "110",
        item,
        resume: ws.outDir,
      });
      const resumeExit = await runOnRealHost(
        resumeCall,
        resumeReport,
        { out: () => {}, err: () => {} },
        stubEnv(),
        true,
        makeKeylessMockRig({
          onCreate: (o) => resumedRigCaps.push(o.cap),
          sessionSpentMicros: 3_000,
        }),
        { preflightSelftest: mockOkSelftest, preflightFetch: mock.fetchImpl },
      );
      expect([0, 3]).toContain(resumeExit);
      const receipt2 = JSON.parse(readFileSync(receiptPath, "utf8")) as PreflightReceipt;
      expect(resumedRigCaps[0]).toBe(110_000_000 - receipt.spent_micros - receipt2.spent_micros);
      const verdict = JSON.parse(readFileSync(join(ws.outDir, "verdict.json"), "utf8"));
      expect(validateVerdict(verdict)).toBe(true);
      expect(verdict.spend.committed).toBe(receipt.spent_micros + receipt2.spent_micros + 3_000);
    });
  }

  for (const firstFail of [
    { status: 401, expectedKind: "auth_rejected", body: '{"error":{"message":"bad anthropic key"}}' },
    { status: 500, expectedKind: "upstream_5xx", body: '{"error":{"message":"anthropic unavailable"}}' },
  ]) {
    test(`provider 1 failure (${firstFail.status}): fails fast without hitting provider 2 and settles with $0 false cost`, async () => {
      const item = "first-fail-" + firstFail.status;
      const ws = setupJudgedWorkspace({ item });
      const mock = startMockProviderServer((hit) => {
        if (hit.pathname === "/v1/messages") {
          return new Response(firstFail.body, { status: firstFail.status, headers: { "content-type": "application/json" } });
        }
        return openaiOkResponse();
      });

      const { call, report } = buildCallAndReport(ws, { spendCap: "110", item });
      let rigCalls = 0;
      const err: string[] = [];
      const exit = await runOnRealHost(
        call,
        report,
        { out: () => {}, err: (s) => err.push(s) },
        stubEnv(),
        true,
        makeKeylessMockRig({
          onCreate: () => {
            rigCalls += 1;
          },
        }),
        { preflightSelftest: mockOkSelftest, preflightFetch: mock.fetchImpl },
      );

      expect(exit).toBe(2);
      expect(rigCalls).toBe(0);
      // Fail-fast: only provider 1 was hit; provider 2 was never called
      expect(mock.hits).toHaveLength(1);
      expect(mock.hits[0]!.pathname).toBe("/v1/messages");

      // Zero false cost in ledger, journal, and receipt
      const receipt = JSON.parse(readFileSync(join(ws.outDir, "preflight.json"), "utf8")) as PreflightReceipt;
      expect(receipt.ok).toBe(false);
      expect(receipt.code).toBe("E_PROVIDER_PREFLIGHT");
      expect(receipt.attempted).toBe(1);
      expect(receipt.succeeded).toBe(0);
      expect(receipt.failed).toBe(1);
      expect(receipt.spent_micros).toBe(0);
      expect(receipt.unknown_micros).toBe(0);
      expect(receipt.probes[0]!.failure_kind).toBe(firstFail.expectedKind);

      const state = readItem(ws.recordPath, item);
      expect(state.open).toBeNull();
      expect(state.committed_micros).toBe(0);

      const journalLines = readJournalEntries(join(ws.outDir, "proxy", "journal.ndjson"));
      const outcomeLine = journalLines.find((l) => l.kind === "outcome");
      expect(outcomeLine).toBeDefined();
      if (firstFail.status === 500) {
        expect(outcomeLine!.no_usage_5xx).toBe(true);
        expect(Number(outcomeLine!.shadow_micros)).toBeGreaterThan(0);
      }

      const errorJson = JSON.parse(readFileSync(join(ws.outDir, "error.json"), "utf8"));
      expect(validateErrorRecord(errorJson)).toBe(true);
      expect(errorJson.context.resource_ids.preflight_spent_micros).toBe("0");
      expect(JSON.stringify(errorJson)).not.toContain("sk-ant-stub");
      expect(err.join("\n")).not.toContain("sk-ant-stub");
    });
  }

  test("empty HTTP 200 without usage fails closed and holds conservative unknown reserve; HTTP 200 with usage but empty content fails closed and bills real usage", async () => {
    // Case A: HTTP 200 with no usage -> conservative unknown charge
    const wsNoUsage = setupJudgedWorkspace({ item: "empty-200-no-usage", judged: false });
    const mockNoUsage = startMockProviderServer(() => Response.json({ id: "msg_empty", content: [] }));
    const { call: c1, report: r1 } = buildCallAndReport(wsNoUsage, { spendCap: "110", item: "empty-200-no-usage", judged: false });
    const exit1 = await runOnRealHost(
      c1,
      r1,
      { out: () => {}, err: () => {} },
      stubEnv(),
      true,
      makeKeylessMockRig({}),
      { preflightSelftest: mockOkSelftest, preflightFetch: mockNoUsage.fetchImpl },
    );
    expect(exit1).toBe(2);
    const rec1 = JSON.parse(readFileSync(join(wsNoUsage.outDir, "preflight.json"), "utf8")) as PreflightReceipt;
    expect(rec1.ok).toBe(false);
    expect(rec1.probes[0]!.failure_kind).toBe("empty_200");
    expect(rec1.spent_micros).toBe(0);
    expect(rec1.unknown_micros).toBeGreaterThan(0);
    expect(rec1.unknown_calls).toBe(1);
    expect(readItem(wsNoUsage.recordPath, "empty-200-no-usage").committed_micros).toBe(rec1.unknown_micros);

    // Case B: HTTP 200 with real usage but empty text -> fails closed AND bills exact usage
    const wsWithUsage = setupJudgedWorkspace({ item: "empty-200-with-usage", judged: false });
    const mockWithUsage = startMockProviderServer(() =>
      Response.json({
        id: "msg_empty_usage",
        content: [{ type: "text", text: "" }],
        usage: { input_tokens: 16, output_tokens: 2 },
      }),
    );
    const { call: c2, report: r2 } = buildCallAndReport(wsWithUsage, { spendCap: "110", item: "empty-200-with-usage", judged: false });
    const exit2 = await runOnRealHost(
      c2,
      r2,
      { out: () => {}, err: () => {} },
      stubEnv(),
      true,
      makeKeylessMockRig({}),
      { preflightSelftest: mockOkSelftest, preflightFetch: mockWithUsage.fetchImpl },
    );
    expect(exit2).toBe(2);
    const rec2 = JSON.parse(readFileSync(join(wsWithUsage.outDir, "preflight.json"), "utf8")) as PreflightReceipt;
    expect(rec2.ok).toBe(false);
    expect(rec2.probes[0]!.failure_kind).toBe("empty_200");
    expect(rec2.spent_micros).toBeGreaterThan(0);
    expect(rec2.unknown_micros).toBe(0);
    expect(readItem(wsWithUsage.recordPath, "empty-200-with-usage").committed_micros).toBe(rec2.spent_micros);
  });

  test("cap protection: unapproved item refuses E_LEDGER_MISSING (0 sends); tiny remaining cap stops probe 1 with CAP_STOP (0 sends); partial remaining cap stops probe 2 with CAP_STOP while surfacing probe 1 spend", async () => {
    // 1. Unapproved item sends zero probes
    const wsUnapproved = setupJudgedWorkspace({ item: "unapproved-item", approve: false });
    const mockUnapproved = startMockProviderServer(() => anthropicOkResponse());
    const { call: callU, report: reportU } = buildCallAndReport(wsUnapproved, { spendCap: "110", item: "unapproved-item" });
    const errU: string[] = [];
    const exitU = await runOnRealHost(
      callU,
      reportU,
      { out: () => {}, err: (s) => errU.push(s) },
      stubEnv(),
      true,
      makeKeylessMockRig({}),
      { preflightSelftest: mockOkSelftest, preflightFetch: mockUnapproved.fetchImpl },
    );
    expect(exitU).toBe(2);
    expect(errU.join("\n")).toContain("E_LEDGER_MISSING");
    expect(mockUnapproved.hits).toHaveLength(0);
    expect(existsSync(join(wsUnapproved.outDir, "preflight.json"))).toBe(false);

    // 2. Remaining cap of 100 micros ($0.0001) on a --resume of a $110 run stops probe 1 before upstream send
    const wsCap1 = setupJudgedWorkspace({ item: "cap-stop-probe-1" });
    mkdirSync(wsCap1.outDir, { recursive: true });
    writeFileSync(
      join(wsCap1.outDir, "run.json"),
      JSON.stringify({
        schema_version: 1,
        run_id: "r_cap1",
        verdict_id: "r_cap1",
        started_at: new Date().toISOString(),
        committed_before: 109_999_900,
        repair: null,
        recovery: null,
        ended: { exit_code: 2, reasons: [], committed: 0 },
      }),
    );
    const mockCap1 = startMockProviderServer(() => anthropicOkResponse());
    const { call: callC1, report: reportC1 } = buildCallAndReport(wsCap1, {
      spendCap: "110",
      item: "cap-stop-probe-1",
      resume: wsCap1.outDir,
    });
    const errC1: string[] = [];
    const exitC1 = await runOnRealHost(
      callC1,
      reportC1,
      { out: () => {}, err: (s) => errC1.push(s) },
      stubEnv(),
      true,
      makeKeylessMockRig({}),
      { preflightSelftest: mockOkSelftest, preflightFetch: mockCap1.fetchImpl },
    );
    expect(exitC1).toBe(2);
    expect(mockCap1.hits).toHaveLength(0);
    const recC1 = JSON.parse(readFileSync(join(wsCap1.outDir, "preflight.json"), "utf8")) as PreflightReceipt;
    expect(recC1.ok).toBe(false);
    expect(recC1.code).toBe("CAP_STOP");
    expect(recC1.spent_micros).toBe(0);
    expect(recC1.probes[0]!.failure_kind).toBe("cap_stop");
    const errJsonC1 = JSON.parse(readFileSync(join(wsCap1.outDir, "error.json"), "utf8"));
    expect(validateErrorRecord(errJsonC1)).toBe(true);
    expect(errJsonC1.code).toBe("CAP_STOP");
    expect(errC1.join("\n")).toContain("CAP_STOP");
    expect(journalCapStops(join(wsCap1.outDir, "proxy", "journal.ndjson"))).toContain(recC1.lease_id);

    // 3. Remaining cap of 2,000 micros ($0.002) fits probe 1 (Anthropic ~936 micros) and CAP_STOPs probe 2 (OpenAI >5,120 micros) before upstream send
    const wsCap2 = setupJudgedWorkspace({ item: "cap-stop-probe-2" });
    mkdirSync(wsCap2.outDir, { recursive: true });
    writeFileSync(
      join(wsCap2.outDir, "run.json"),
      JSON.stringify({
        schema_version: 1,
        run_id: "r_cap2",
        verdict_id: "r_cap2",
        started_at: new Date().toISOString(),
        committed_before: 109_998_000,
        repair: null,
        recovery: null,
        ended: { exit_code: 2, reasons: [], committed: 0 },
      }),
    );
    const mockCap2 = startMockProviderServer((hit) => {
      if (hit.pathname === "/v1/messages") return anthropicOkResponse(18, 4);
      return openaiOkResponse();
    });
    const { call: callC2, report: reportC2 } = buildCallAndReport(wsCap2, {
      spendCap: "110",
      item: "cap-stop-probe-2",
      resume: wsCap2.outDir,
    });
    const errC2: string[] = [];
    const exitC2 = await runOnRealHost(
      callC2,
      reportC2,
      { out: () => {}, err: (s) => errC2.push(s) },
      stubEnv(),
      true,
      makeKeylessMockRig({}),
      { preflightSelftest: mockOkSelftest, preflightFetch: mockCap2.fetchImpl },
    );
    expect(exitC2).toBe(2);
    // Probe 1 hit Anthropic; probe 2 was blocked by CAP_STOP BEFORE hitting OpenAI
    expect(mockCap2.hits).toHaveLength(1);
    expect(mockCap2.hits[0]!.pathname).toBe("/v1/messages");

    const recC2 = JSON.parse(readFileSync(join(wsCap2.outDir, "preflight.json"), "utf8")) as PreflightReceipt;
    expect(recC2.ok).toBe(false);
    expect(recC2.code).toBe("CAP_STOP");
    expect(recC2.attempted).toBe(2);
    expect(recC2.succeeded).toBe(1);
    expect(recC2.failed).toBe(1);
    expect(recC2.spent_micros).toBeGreaterThan(0);
    expect(recC2.probes[1]!.code).toBe("CAP_STOP");
    expect(recC2.probes[1]!.failure_kind).toBe("cap_stop");

    // Probe 1's spend was settled into the ledger and surfaced in error.json + stderr
    const stateC2 = readItem(wsCap2.recordPath, "cap-stop-probe-2");
    expect(stateC2.open).toBeNull();
    expect(stateC2.committed_micros).toBe(recC2.spent_micros);
    const errJsonC2 = JSON.parse(readFileSync(join(wsCap2.outDir, "error.json"), "utf8"));
    expect(validateErrorRecord(errJsonC2)).toBe(true);
    expect(errJsonC2.code).toBe("CAP_STOP");
    expect(errJsonC2.side_effects).toContain("1 succeeded, 1 failed");
    expect(errJsonC2.side_effects).toContain("$" + (recC2.spent_micros / 1e6).toFixed(6));
    expect(errC2.join("\n")).toContain("CAP_STOP");
  });

  test("regression: < $100 cap and --dry-run execute zero live preflight probes, while $100 exact boundary still enforces fail-closed", async () => {
    // 1. $99.99 cap executes zero live probes in both preflight and runOnRealHost
    const wsUnder = setupJudgedWorkspace({ item: "under-100-cap" });
    const mockUnder = startMockProviderServer(() => {
      throw new Error("no live preflight probe may fire below $100");
    });

    await lockWorkspace(wsUnder, true);
    const underEnv = stubEnv(setupFakeDockerEnv(wsUnder.dir));
    const { argv: underArgv, call: underCall, report: underReport } = buildCallAndReport(wsUnder, {
      spendCap: "99.99",
      item: "under-100-cap",
      env: underEnv,
    });
    const pfOut: string[] = [];
    const pfErr: string[] = [];
    const pfExit = await skillEvalCommand(
      underArgv,
      { out: (s) => pfOut.push(s), err: (s) => pfErr.push(s) },
      underEnv,
      "preflight",
      { preflightSelftest: mockOkSelftest, preflightFetch: mockUnder.fetchImpl },
    );
    expect({ pfExit, err: pfErr.join("\n") }).toMatchObject({ pfExit: 0 });
    expect(mockUnder.hits).toHaveLength(0);
    expect(pfOut.join("\n")).toContain("nothing was spent");
    expect(existsSync(join(wsUnder.outDir, "preflight.json"))).toBe(false);

    const runExit = await runOnRealHost(
      underCall,
      underReport,
      { out: () => {}, err: () => {} },
      stubEnv(),
      true,
      makeKeylessMockRig({ sessionSpentMicros: 1_000 }),
      { preflightSelftest: mockOkSelftest, preflightFetch: mockUnder.fetchImpl },
    );
    expect([0, 3]).toContain(runExit);
    expect(mockUnder.hits).toHaveLength(0);
    expect(existsSync(join(wsUnder.outDir, "preflight.json"))).toBe(false);
    expect(readItem(wsUnder.recordPath, "under-100-cap").committed_micros).toBe(0);

    // 2. --dry-run at $150 executes zero live probes and opens zero leases
    const wsDry = setupJudgedWorkspace({ item: "dry-run-150", approve: false });
    const { argv: dryArgv } = buildCallAndReport(wsDry, {
      spendCap: "150",
      item: "dry-run-150",
      extraFlags: ["--dry-run"],
    });
    const dryOut: string[] = [];
    const dryExit = await skillEvalCommand(
      dryArgv,
      { out: (s) => dryOut.push(s), err: () => {} },
      stubEnv(),
      "run",
      { preflightSelftest: mockOkSelftest, preflightFetch: mockUnder.fetchImpl },
    );
    expect(dryExit).toBe(0);
    expect(mockUnder.hits).toHaveLength(0);
    expect(existsSync(join(wsDry.outDir, "preflight.json"))).toBe(false);

    // 3. Exact $100 boundary still enforces metered live preflight fail-closed
    const wsAt100 = setupJudgedWorkspace({ item: "at-100-cap", judged: false });
    const mockAt100 = startMockProviderServer(() => new Response('{"error":{"message":"denied"}}', { status: 401 }));
    const { call: call100, report: report100 } = buildCallAndReport(wsAt100, {
      spendCap: "100",
      item: "at-100-cap",
      judged: false,
    });
    let rigCalls100 = 0;
    const exit100 = await runOnRealHost(
      call100,
      report100,
      { out: () => {}, err: () => {} },
      stubEnv(),
      true,
      makeKeylessMockRig({
        onCreate: () => {
          rigCalls100 += 1;
        },
      }),
      { preflightSelftest: mockOkSelftest, preflightFetch: mockAt100.fetchImpl },
    );
    expect(exit100).toBe(2);
    expect(rigCalls100).toBe(0);
    expect(mockAt100.hits).toHaveLength(1);
    expect(existsSync(join(wsAt100.outDir, "preflight.json"))).toBe(true);
    expect(DEFAULT_PROBE_MODELS.anthropic).toBe("claude-opus-5-5");
  });

  test("stage CAP_STOP during preflight blocks later stages and makeRig throw after preflight never leaks an open lease or drops spend", async () => {
    // 1. Mid-preflight CAP_STOP on --stage smoke propagates STAGE_STOP_SCOPE so --stage full is refused with 0 probes
    const wsStage = setupJudgedWorkspace({ item: "stage-preflight-cap", capMicros: 200_000_000 });
    mkdirSync(wsStage.outDir, { recursive: true });
    writeFileSync(
      join(wsStage.outDir, "run.json"),
      JSON.stringify({
        schema_version: 1,
        run_id: "r_stage_cap",
        verdict_id: "r_stage_cap",
        started_at: new Date().toISOString(),
        committed_before: 109_998_000,
        repair: null,
        recovery: null,
        ended: { exit_code: 2, reasons: [], committed: 0 },
      }),
    );
    const mockStage = startMockProviderServer((hit) => {
      if (hit.pathname === "/v1/messages") return anthropicOkResponse(18, 4);
      return openaiOkResponse();
    });
    const { call: cSmoke, report: rSmoke } = buildCallAndReport(wsStage, {
      spendCap: "110",
      item: "stage-preflight-cap",
      stage: "smoke",
      resume: wsStage.outDir,
    });
    const exitSmoke = await runOnRealHost(
      cSmoke,
      rSmoke,
      { out: () => {}, err: () => {} },
      stubEnv(),
      true,
      makeKeylessMockRig({}),
      { preflightSelftest: mockOkSelftest, preflightFetch: mockStage.fetchImpl },
    );
    expect(exitSmoke).toBe(2);
    expect(mockStage.hits).toHaveLength(1);
    const stageRec = JSON.parse(readFileSync(join(wsStage.outDir, "preflight.json"), "utf8")) as PreflightReceipt;
    expect(stageRec.code).toBe("CAP_STOP");
    expect(stageRec.spent_micros).toBeGreaterThan(0);

    // Attempting --stage full on the same item/budget must refuse CAP_STOP before any probe fires
    const errFull: string[] = [];
    const { call: cFull, report: rFull } = buildCallAndReport(wsStage, {
      spendCap: "110",
      item: "stage-preflight-cap",
      stage: "full",
      outDir: join(wsStage.dir, "out-full"),
    });
    const exitFull = await runOnRealHost(
      cFull,
      rFull,
      { out: () => {}, err: (s) => errFull.push(s) },
      stubEnv(),
      true,
      makeKeylessMockRig({}),
      { preflightSelftest: mockOkSelftest, preflightFetch: mockStage.fetchImpl },
    );
    expect(exitFull).toBe(2);
    expect(errFull.join("\n")).toContain("CAP_STOP");
    expect(mockStage.hits).toHaveLength(1);

    // 2. When makeRig throws after preflight passed with reusePreflightLease: true, the open shared lease is settled cleanly and run.json records the spend
    const wsThrow = setupJudgedWorkspace({ item: "rig-throw-cleanup", judged: false });
    const mockThrow = startMockProviderServer(() => anthropicOkResponse(18, 4));
    const { call: cThrow, report: rThrow } = buildCallAndReport(wsThrow, {
      spendCap: "110",
      item: "rig-throw-cleanup",
      judged: false,
    });
    const errThrow: string[] = [];
    const exitThrow = await runOnRealHost(
      cThrow,
      rThrow,
      { out: () => {}, err: (s) => errThrow.push(s) },
      stubEnv(),
      false,
      (() => {
        throw new Error("E_IMAGE_STALE: simulated pin check failure before rig undo");
      }) as unknown as typeof import("../../src/skill-eval/cli/run-host.ts").dockerRig,
      {
        preflightSelftest: mockOkSelftest,
        preflightFetch: mockThrow.fetchImpl,
        reusePreflightLease: true,
      },
    );
    expect(exitThrow).toBe(2);
    expect(errThrow.join("\n")).toContain("E_IMAGE_STALE");
    const throwReceipt = JSON.parse(readFileSync(join(wsThrow.outDir, "preflight.json"), "utf8")) as PreflightReceipt;
    expect(throwReceipt.ok).toBe(true);
    expect(throwReceipt.spent_micros).toBeGreaterThan(0);
    // Lease was settled (not leaked open) and committed the preflight spend
    const throwState = readItem(wsThrow.recordPath, "rig-throw-cleanup");
    expect(throwState.open).toBeNull();
    expect(throwState.committed_micros).toBe(throwReceipt.spent_micros);
    // run.json recorded the preflight spend so --resume does not lose it
    const throwRun = JSON.parse(readFileSync(join(wsThrow.outDir, "run.json"), "utf8"));
    expect(throwRun.ended.committed).toBe(throwReceipt.spent_micros);
  });

  test("crash recovery: run.json recovery pointer is written before probe 1 sends (fresh and resumed), and --resume settles a crashed mid-probe lease cleanly", async () => {
    const ws = setupJudgedWorkspace({ item: "crash-mid-probe" });
    let observedRunDuringProbe: Record<string, unknown> | null = null;
    const mock = startMockProviderServer((hit) => {
      if (hit.pathname === "/v1/messages") {
        // Observe run.json on disk RIGHT AS probe 1 reaches the upstream endpoint
        observedRunDuringProbe = JSON.parse(readFileSync(join(ws.outDir, "run.json"), "utf8")) as Record<string, unknown>;
        return anthropicOkResponse(18, 4);
      }
      return openaiOkResponse(14, 5);
    });

    // 1. Verify fresh run persists recovery metadata BEFORE probe 1 sends
    const { call, report } = buildCallAndReport(ws, { spendCap: "110", item: "crash-mid-probe" });
    const exit = await runOnRealHost(
      call,
      report,
      { out: () => {}, err: () => {} },
      stubEnv(),
      true,
      makeKeylessMockRig({ sessionSpentMicros: 1_000 }),
      { preflightSelftest: mockOkSelftest, preflightFetch: mock.fetchImpl },
    );
    expect([0, 3]).toContain(exit);
    expect(observedRunDuringProbe).not.toBeNull();
    expect(observedRunDuringProbe!.ended).toBeUndefined();
    const recMeta = observedRunDuringProbe!.recovery as { lease_id: string; proxy_container: string; journal: string };
    expect(recMeta.lease_id).toBeTruthy();
    expect(recMeta.proxy_container).toBe("");
    expect(recMeta.journal).toBe(join(ws.outDir, "proxy", "journal.ndjson"));

    // 2. Simulate a process SIGKILL mid-probe on a resumed run: open lease + journaled probe 1 outcome + run.json holding recovery with no ended
    const wsCrash = setupJudgedWorkspace({ item: "crash-mid-probe-resume" });
    const local = LocalLedger.open(wsCrash.ledgerPath);
    const { openLease: openLeaseFn } = await import("../../src/runner/ledger/ledger.ts");
    const { MeteringProxy } = await import("../../src/runner/proxy/metering-proxy.ts");
    const crashedLease = openLeaseFn(wsCrash.recordPath, local, {
      item: "crash-mid-probe-resume",
      run_id: "r_crashed_pf",
      amount_micros: 110_000_000 - 500,
    });
    const crashJournal = join(wsCrash.outDir, "proxy", "journal.ndjson");
    mkdirSync(join(wsCrash.outDir, "proxy"), { recursive: true });
    const crashProxy = new MeteringProxy({
      ledger: local,
      leaseId: crashedLease.lease_id,
      host: "127.0.0.1",
      port: 0,
      managementSocket: join(tmpdir(), "gse-crash-" + Math.random().toString(36).slice(2, 8) + ".sock"),
      managementToken: "crash-recovery-token-0123456789",
      journal: crashJournal,
      retry: { attempts: 1, elapsed_ms: 10_000 },
      env: stubEnv(),
      fetch: async () => anthropicOkResponse(20, 5),
    });
    crashProxy.start();
    const slot = crashProxy.bind({
      cell: { run_id: "r_crashed_pf", arm: "preflight_probe", task: "preflight_probe", model: "claude-opus-5-5", trial: 0, attempt: 1 },
      models: ["anthropic:claude-opus-5-5"],
      allowance_micros: 1_000_000,
      call_kind: "preflight_probe",
    });
    await fetch("http://127.0.0.1:" + crashProxy.port + "/" + slot.slot + "/anthropic/v1/messages", {
      method: "POST",
      headers: { authorization: "Bearer " + slot.token, "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 16, messages: [{ role: "user", content: "Reply with OK." }] }),
    });
    await crashProxy.finalize(slot.meter_id);
    const crashedProbeSpend = local.held(crashedLease.lease_id);
    expect(crashedProbeSpend).toBeGreaterThan(0);
    // Stop proxy (simulating OS process death releasing flock) WITHOUT settling crashedLease
    crashProxy.stop();
    local.close();

    // Write run.json exactly as runMeteredSkillEvalPreflight wrote it before probe 1 sent (with prior committed_before=500)
    writeFileSync(
      join(wsCrash.outDir, "run.json"),
      JSON.stringify({
        schema_version: 1,
        run_id: "r_crashed_pf",
        verdict_id: "r_crashed_pf",
        started_at: new Date().toISOString(),
        committed_before: 500,
        repair: null,
        recovery: { lease_id: crashedLease.lease_id, proxy_container: "", journal: crashJournal },
      }),
    );

    // Resuming settles crashedLease cleanly, writes new recovery metadata before new probe 1 sends, and accounts for 500 + crashedProbeSpend + newPreflightSpend + sessionSpend
    let observedResumedRunDuringProbe: Record<string, unknown> | null = null;
    const mockResume = startMockProviderServer((hit) => {
      if (hit.pathname === "/v1/messages") {
        observedResumedRunDuringProbe = JSON.parse(readFileSync(join(wsCrash.outDir, "run.json"), "utf8")) as Record<string, unknown>;
        return anthropicOkResponse(18, 4);
      }
      return openaiOkResponse(14, 5);
    });
    const resumedCaps: number[] = [];
    const { call: resumeCall, report: resumeReport } = buildCallAndReport(wsCrash, {
      spendCap: "110",
      item: "crash-mid-probe-resume",
      resume: wsCrash.outDir,
    });
    const resumeExit = await runOnRealHost(
      resumeCall,
      resumeReport,
      { out: () => {}, err: () => {} },
      stubEnv(),
      true,
      makeKeylessMockRig({
        onCreate: (o) => resumedCaps.push(o.cap),
        sessionSpentMicros: 1_500,
      }),
      { preflightSelftest: mockOkSelftest, preflightFetch: mockResume.fetchImpl },
    );
    expect([0, 3]).toContain(resumeExit);
    // Crashed lease is settled, no leases left open
    const crashItem = readItem(wsCrash.recordPath, "crash-mid-probe-resume");
    expect(crashItem.open).toBeNull();
    expect(crashItem.leases).toHaveLength(2);
    expect(crashItem.leases[0]!.close?.spent_micros).toBe(crashedProbeSpend);
    // On the resumed attempt, run.json ALREADY pointed at the new lease with committed_before = 500 + crashedProbeSpend BEFORE probe 1 hit upstream
    expect(observedResumedRunDuringProbe).not.toBeNull();
    expect(observedResumedRunDuringProbe!.ended).toBeUndefined();
    expect(observedResumedRunDuringProbe!.committed_before).toBe(500 + crashedProbeSpend);
    const newRec = observedResumedRunDuringProbe!.recovery as { lease_id: string };
    expect(newRec.lease_id).not.toBe(crashedLease.lease_id);
    // Final verdict accounts for every single micro-dollar across prior + crashed probe + resumed preflight + session
    const newPreflightReceipt = JSON.parse(readFileSync(join(wsCrash.outDir, "preflight.json"), "utf8")) as PreflightReceipt;
    expect(resumedCaps[0]).toBe(110_000_000 - 500 - crashedProbeSpend - newPreflightReceipt.spent_micros);
    const verdict = JSON.parse(readFileSync(join(wsCrash.outDir, "verdict.json"), "utf8"));
    expect(validateVerdict(verdict)).toBe(true);
    expect(verdict.spend.committed).toBe(500 + crashedProbeSpend + newPreflightReceipt.spent_micros + 1_500);
  });

  test("OpenRouter google/gemini-4-neon metered preflight routes through openrouter_messages on Claude host and openrouter_responses on Codex host", async () => {
    // 1. Claude host -> OpenRouter Messages (/api/v1/messages) + OpenAI judge (/v1/responses)
    const wsClaude = setupJudgedWorkspace({ item: "openrouter-messages-claude" });
    const mockClaude = startMockProviderServer((hit) => {
      if (hit.pathname === "/api/v1/messages") {
        return anthropicOkResponse(24, 6);
      }
      if (hit.pathname === "/v1/responses") {
        return openaiOkResponse(18, 5);
      }
      return new Response("unexpected " + hit.pathname, { status: 404 });
    });
    const orEnv = stubEnv({ OPENROUTER_API_KEY: "sk-or-stub-openrouter-0000000001" });
    const { call: claudeCall, report: claudeReport } = buildCallAndReport(wsClaude, {
      host: "claude",
      model: "google/gemini-4-neon",
      spendCap: "110",
      item: "openrouter-messages-claude",
      env: orEnv,
    });
    const claudeExit = await runOnRealHost(
      claudeCall,
      claudeReport,
      { out: () => {}, err: () => {} },
      orEnv,
      true,
      makeKeylessMockRig({ sessionSpentMicros: 2_500 }),
      { preflightSelftest: mockOkSelftest, preflightFetch: mockClaude.fetchImpl },
    );
    expect([0, 3]).toContain(claudeExit);
    expect(mockClaude.hits.map((h) => h.pathname)).toEqual(["/api/v1/messages", "/v1/responses"]);
    const claudeReceipt = JSON.parse(readFileSync(join(wsClaude.outDir, "preflight.json"), "utf8")) as PreflightReceipt;
    expect(claudeReceipt.ok).toBe(true);
    expect(claudeReceipt.probes[0]!.provider).toBe("openrouter");
    expect(claudeReceipt.probes[0]!.api_format).toBe("messages");
    expect(claudeReceipt.probes[0]!.spent_micros).toBeGreaterThan(0);
    expect(claudeReceipt.probes[1]!.provider).toBe("openai");
    expect(claudeReceipt.probes[1]!.spent_micros).toBeGreaterThan(0);
    const claudeJournal = readJournalEntries(join(wsClaude.outDir, "proxy", "journal.ndjson"));
    expect(
      claudeJournal.some(
        (l) => l.kind === "reserve" && l.call_kind === "preflight_probe" && l.provider === "openrouter" && l.route === "/v1/messages",
      ),
    ).toBe(true);
    expect(
      claudeJournal.some(
        (l) => l.kind === "preflight_probe" && l.provider === "openrouter" && l.api_format === "messages",
      ),
    ).toBe(true);

    // 2. Codex host -> OpenRouter Responses (/api/v1/responses) + OpenAI judge (/v1/responses)
    const wsCodex = setupJudgedWorkspace({ item: "openrouter-responses-codex" });
    const mockCodex = startMockProviderServer((hit) => {
      if (hit.pathname === "/api/v1/responses") {
        return new Response(
          JSON.stringify({
            id: "resp_or_1",
            output_text: "OK",
            output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }],
            usage: { input_tokens: 22, output_tokens: 7 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (hit.pathname === "/v1/responses") {
        return openaiOkResponse(16, 4);
      }
      return new Response("unexpected " + hit.pathname, { status: 404 });
    });
    const { call: codexCall, report: codexReport } = buildCallAndReport(wsCodex, {
      host: "codex",
      model: "google/gemini-4-neon",
      spendCap: "110",
      item: "openrouter-responses-codex",
      env: orEnv,
    });
    const codexExit = await runOnRealHost(
      codexCall,
      codexReport,
      { out: () => {}, err: () => {} },
      orEnv,
      true,
      makeKeylessMockRig({ sessionSpentMicros: 2_500 }),
      { preflightSelftest: mockOkSelftest, preflightFetch: mockCodex.fetchImpl },
    );
    expect([0, 3]).toContain(codexExit);
    expect(mockCodex.hits.map((h) => h.pathname)).toEqual(["/api/v1/responses", "/v1/responses"]);
    const codexReceipt = JSON.parse(readFileSync(join(wsCodex.outDir, "preflight.json"), "utf8")) as PreflightReceipt;
    expect(codexReceipt.ok).toBe(true);
    expect(codexReceipt.probes[0]!.provider).toBe("openrouter");
    expect(codexReceipt.probes[0]!.api_format).toBe("responses");
    expect(codexReceipt.probes[0]!.spent_micros).toBeGreaterThan(0);
    expect(codexReceipt.probes[1]!.provider).toBe("openai");
    expect(codexReceipt.probes[1]!.spent_micros).toBeGreaterThan(0);
    const codexJournal = readJournalEntries(join(wsCodex.outDir, "proxy", "journal.ndjson"));
    expect(
      codexJournal.some(
        (l) => l.kind === "reserve" && l.call_kind === "preflight_probe" && l.provider === "openrouter" && l.route === "/v1/responses",
      ),
    ).toBe(true);
    expect(
      codexJournal.some(
        (l) => l.kind === "preflight_probe" && l.provider === "openrouter" && l.api_format === "responses",
      ),
    ).toBe(true);
    const codexVerdict = JSON.parse(readFileSync(join(wsCodex.outDir, "verdict.json"), "utf8"));
    expect(validateVerdict(codexVerdict)).toBe(true);
    expect(codexVerdict.spend.committed).toBe(codexReceipt.spent_micros + 2_500);
  });

  test("non-resume fresh run and standalone preflight refuse an occupied --out holding an unrecovered or completed run.json without clobbering it", async () => {
    const ws = setupJudgedWorkspace({ item: "occupied-out-refusal" });
    await lockWorkspace(ws, true);
    mkdirSync(join(ws.outDir, "proxy"), { recursive: true });
    const unrecoveredRun = {
      schema_version: 1,
      run_id: "r_prior_unrecovered",
      verdict_id: "r_prior_unrecovered",
      started_at: "2026-12-12T00:00:00.000Z",
      committed_before: 1234,
      repair: null,
      recovery: { lease_id: "lease_prior_open", proxy_container: "", journal: join(ws.outDir, "proxy", "journal.ndjson") },
    };
    const originalBytes = JSON.stringify(unrecoveredRun, null, 2) + "\n";
    writeFileSync(join(ws.outDir, "run.json"), originalBytes);

    let providerHits = 0;
    const mock = startMockProviderServer(() => {
      providerHits += 1;
      return anthropicOkResponse();
    });

    // 1. Fresh runOnRealHost without --resume refuses with E_LEASE_UNSETTLED and leaves run.json byte-identical
    const { call: freshRunCall, report: freshRunReport } = buildCallAndReport(ws, {
      spendCap: "110",
      item: "occupied-out-refusal",
    });
    const runErr: string[] = [];
    const runExit = await runOnRealHost(
      freshRunCall,
      freshRunReport,
      { out: () => {}, err: (s) => runErr.push(s) },
      stubEnv(),
      true,
      makeKeylessMockRig({}),
      { preflightSelftest: mockOkSelftest, preflightFetch: mock.fetchImpl },
    );
    expect(runExit).toBe(2);
    expect(runErr.join("\n")).toContain("E_LEASE_UNSETTLED");
    expect(providerHits).toBe(0);
    expect(readFileSync(join(ws.outDir, "run.json"), "utf8")).toBe(originalBytes);
    expect(readItem(ws.recordPath, "occupied-out-refusal").leases).toHaveLength(0);

    // 2. Standalone preflight without --resume also refuses with E_LEASE_UNSETTLED and leaves run.json intact
    const pfEnv = stubEnv(setupFakeDockerEnv(ws.dir));
    const { argv: pfArgs } = buildCallAndReport(ws, {
      spendCap: "110",
      item: "occupied-out-refusal",
      env: pfEnv,
      extraFlags: ["--json"],
    });
    const pfErr: string[] = [];
    const pfExit = await skillEvalCommand(
      pfArgs,
      { out: () => {}, err: (s) => pfErr.push(s) },
      pfEnv,
      "preflight",
      { preflightSelftest: mockOkSelftest, preflightFetch: mock.fetchImpl },
    );
    expect(pfExit).toBe(2);
    expect(pfErr.join("\n")).toContain("E_LEASE_UNSETTLED");
    expect(providerHits).toBe(0);
    expect(readFileSync(join(ws.outDir, "run.json"), "utf8")).toBe(originalBytes);
    expect(readItem(ws.recordPath, "occupied-out-refusal").leases).toHaveLength(0);

    // 3. A completed run.json in --out also refuses fresh non-resume with E_USAGE without clobbering it
    const completedBytes =
      JSON.stringify({ ...unrecoveredRun, recovery: null, ended: { exit_code: 0, reasons: [], committed: 42 } }, null, 2) + "\n";
    writeFileSync(join(ws.outDir, "run.json"), completedBytes);
    const { call: freshRunCall2, report: freshRunReport2 } = buildCallAndReport(ws, {
      spendCap: "110",
      item: "occupied-out-refusal",
    });
    const runErr2: string[] = [];
    const runExit2 = await runOnRealHost(
      freshRunCall2,
      freshRunReport2,
      { out: () => {}, err: (s) => runErr2.push(s) },
      stubEnv(),
      true,
      makeKeylessMockRig({}),
      { preflightSelftest: mockOkSelftest, preflightFetch: mock.fetchImpl },
    );
    expect(runExit2).toBe(2);
    expect(runErr2.join("\n")).toContain("E_USAGE");
    expect(providerHits).toBe(0);
    expect(readFileSync(join(ws.outDir, "run.json"), "utf8")).toBe(completedBytes);
    expect(readItem(ws.recordPath, "occupied-out-refusal").leases).toHaveLength(0);
  });

  test("unknown-outcome call count and started_at persist across --resume into verdict.json.spend.unknown", async () => {
    const ws = setupJudgedWorkspace({ item: "unknown-count-resume" });
    let dropOpenAiUsage = true;
    const mock = startMockProviderServer((hit) => {
      if (hit.pathname === "/v1/messages") return anthropicOkResponse(18, 5);
      if (dropOpenAiUsage) {
        // HTTP 200 with empty body and no usage -> conservative unknown reserve + unknown_calls === 1
        return new Response("", { status: 200, headers: { "content-type": "application/json" } });
      }
      return openaiOkResponse(14, 4);
    });

    // Attempt 1: fails closed on provider 2 with 1 unknown-outcome call and emits --resume hint on stderr
    const { call: call1, report: report1 } = buildCallAndReport(ws, {
      spendCap: "110",
      item: "unknown-count-resume",
    });
    const err1: string[] = [];
    const exit1 = await runOnRealHost(
      call1,
      report1,
      { out: () => {}, err: (s) => err1.push(s) },
      stubEnv(),
      true,
      makeKeylessMockRig({}),
      { preflightSelftest: mockOkSelftest, preflightFetch: mock.fetchImpl },
    );
    expect(exit1).toBe(2);
    expect(err1.join("\n")).toContain("--resume " + ws.outDir);
    const receipt1 = JSON.parse(readFileSync(join(ws.outDir, "preflight.json"), "utf8")) as PreflightReceipt;
    expect(receipt1.unknown_calls).toBe(1);
    expect(receipt1.unknown_micros).toBeGreaterThan(0);
    const runAfter1 = JSON.parse(readFileSync(join(ws.outDir, "run.json"), "utf8"));
    expect(runAfter1.ended.unknown).toBe(1);
    expect(runAfter1.ended.held).toBe(receipt1.unknown_micros);
    const originalStartedAt = runAfter1.started_at;

    // Attempt 2: provider 2 fixed, --resume carries unknown call count and original started_at through to verdict.json
    dropOpenAiUsage = false;
    const { call: call2, report: report2 } = buildCallAndReport(ws, {
      spendCap: "110",
      item: "unknown-count-resume",
      resume: ws.outDir,
    });
    const exit2 = await runOnRealHost(
      call2,
      report2,
      { out: () => {}, err: () => {} },
      stubEnv(),
      true,
      makeKeylessMockRig({ sessionSpentMicros: 2_000 }),
      { preflightSelftest: mockOkSelftest, preflightFetch: mock.fetchImpl },
    );
    expect([0, 3]).toContain(exit2);
    const receipt2 = JSON.parse(readFileSync(join(ws.outDir, "preflight.json"), "utf8")) as PreflightReceipt;
    const verdict = JSON.parse(readFileSync(join(ws.outDir, "verdict.json"), "utf8"));
    expect(validateVerdict(verdict)).toBe(true);
    expect(verdict.spend.unknown).toBe(1);
    expect(verdict.spend.committed).toBe(receipt1.spent_micros + receipt2.spent_micros + 2_000);
    const runAfter2 = JSON.parse(readFileSync(join(ws.outDir, "run.json"), "utf8"));
    expect(runAfter2.started_at).toBe(originalStartedAt);
    expect(runAfter2.unknown_before).toBe(1);
  });

  test("OpenRouter 5xx with explicit positive usage.cost (no token counts) bills usage.cost instead of waiving to $0", async () => {
    const ws = setupJudgedWorkspace({ item: "openrouter-5xx-explicit-cost" });
    const mock = startMockProviderServer((hit) => {
      if (hit.pathname === "/api/v1/messages") {
        // Upstream 500 with missing token counts but explicit OpenRouter usage.cost = $0.0042 (4,200 micros)
        return new Response(
          JSON.stringify({
            error: { message: "upstream 500 after partial generation" },
            usage: { cost: 0.0042 },
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        );
      }
      return openaiOkResponse(14, 4);
    });
    const orEnv = stubEnv({ OPENROUTER_API_KEY: "sk-or-stub-openrouter-0000000001" });
    const { call, report } = buildCallAndReport(ws, {
      host: "claude",
      model: "google/gemini-4-neon",
      spendCap: "110",
      item: "openrouter-5xx-explicit-cost",
      env: orEnv,
    });
    const exit = await runOnRealHost(
      call,
      report,
      { out: () => {}, err: () => {} },
      orEnv,
      true,
      makeKeylessMockRig({}),
      { preflightSelftest: mockOkSelftest, preflightFetch: mock.fetchImpl },
    );
    expect(exit).toBe(2);
    const receipt = JSON.parse(readFileSync(join(ws.outDir, "preflight.json"), "utf8")) as PreflightReceipt;
    expect(receipt.ok).toBe(false);
    expect(receipt.spent_micros).toBe(4_200);
    expect(readItem(ws.recordPath, "openrouter-5xx-explicit-cost").committed_micros).toBe(4_200);
    const journalLines = readJournalEntries(join(ws.outDir, "proxy", "journal.ndjson"));
    const outcomeLine = journalLines.find((l) => l.kind === "outcome");
    expect(outcomeLine).toBeDefined();
    expect(outcomeLine!.no_usage_5xx).toBeUndefined();
    expect(outcomeLine!.billed_micros).toBe(4_200);
  });

  test("sub-threshold fresh run refuses occupied --out without touching files, and --mirror skips copying rival run or wiping prior mirror on pre-claim refusal", async () => {
    const ws = setupJudgedWorkspace({ item: "sub-threshold-occupied-mirror" });
    await lockWorkspace(ws, true);
    mkdirSync(join(ws.outDir, "proxy"), { recursive: true });
    const rivalRun = {
      schema_version: 1,
      run_id: "r_rival_live",
      verdict_id: "r_rival_live",
      started_at: "2026-12-12T00:00:00.000Z",
      committed_before: 777,
      repair: null,
      recovery: { lease_id: "lease_rival_open", proxy_container: "", journal: join(ws.outDir, "proxy", "journal.ndjson") },
    };
    const rivalRunBytes = JSON.stringify(rivalRun, null, 2) + "\n";
    writeFileSync(join(ws.outDir, "run.json"), rivalRunBytes);
    writeFileSync(join(ws.outDir, "verdict.json"), JSON.stringify({ verdict_id: "r_rival_live", secret_marker: "rival-data" }));

    const mirrorDir = join(ws.dir, "mirror");
    mkdirSync(mirrorDir, { recursive: true });
    const priorMirrorVerdict = JSON.stringify({ verdict_id: "prior-mirror-kept" });
    writeFileSync(join(mirrorDir, "verdict.json"), priorMirrorVerdict);

    // 1. Sub-threshold (< $100) fresh run via skillEvalCommand with --mirror refuses E_LEASE_UNSETTLED, leaves run.json + error.json untouched, and leaves mirrorDir untouched
    const fakeEnv = stubEnv(setupFakeDockerEnv(ws.dir));
    const { argv: subArgs } = buildCallAndReport(ws, {
      spendCap: "50",
      item: "sub-threshold-occupied-mirror",
      env: fakeEnv,
      extraFlags: ["--json", "--mirror", mirrorDir],
    });
    const subOut: string[] = [];
    const subErr: string[] = [];
    const subExit = await skillEvalCommand(
      subArgs,
      { out: (s) => subOut.push(s), err: (s) => subErr.push(s) },
      fakeEnv,
      "run",
      { preflightSelftest: mockOkSelftest },
    );
    expect(subExit).toBe(2);
    expect(subErr.join("\n")).toContain("E_LEASE_UNSETTLED");
    expect(readFileSync(join(ws.outDir, "run.json"), "utf8")).toBe(rivalRunBytes);
    expect(existsSync(join(ws.outDir, "error.json"))).toBe(false);
    // Mirror MUST still hold its prior verdict (neither overwritten with rival's verdict nor deleted)
    expect(readFileSync(join(mirrorDir, "verdict.json"), "utf8")).toBe(priorMirrorVerdict);

    // 2. Fresh run on empty --out that fails Check A selftest before claiming --out does NOT wipe existing mirror files
    const emptyOut = join(ws.dir, "empty-out");
    const { argv: failSelftestArgs } = buildCallAndReport(ws, {
      spendCap: "110",
      item: "sub-threshold-occupied-mirror",
      outDir: emptyOut,
      env: fakeEnv,
      extraFlags: ["--json", "--mirror", mirrorDir],
    });
    const sfExit = await skillEvalCommand(
      failSelftestArgs,
      { out: () => {}, err: () => {} },
      fakeEnv,
      "run",
      {
        preflightSelftest: async () => ({
          ok: false,
          code: "E_PREFLIGHT_SELFTEST" as const,
          durationMs: 1,
          checks: [
            {
              id: "grader-mutation",
              ok: false,
              code: "E_PREFLIGHT_SELFTEST" as const,
              controlPassed: true,
              mutationCaught: false,
              caughtCodes: [],
              detail: "planted selftest failure",
              durationMs: 1,
            },
          ],
        }),
      },
    );
    expect(sfExit).toBe(2);
    expect(readFileSync(join(mirrorDir, "verdict.json"), "utf8")).toBe(priorMirrorVerdict);
  });

  describe("before the first metered probe", () => {
    const item = "preflight-setup";

    function setup(resume = false, stage?: string) {
      const ws = setupJudgedWorkspace({ item });
      const runFile = join(ws.outDir, "run.json");
      const journal = join(ws.outDir, "proxy", "journal.ndjson");
      const runId = "r_setup";
      if (resume) {
        mkdirSync(join(ws.outDir, "proxy"), { recursive: true });
        writeFileSync(runFile, JSON.stringify({
          schema_version: 1, run_id: runId, verdict_id: runId, started_at: "2026-12-12T00:00:00.000Z",
          committed_before: 0, repair: null, recovery: null,
        }));
        writeFileSync(journal, "");
      }
      const errors: string[] = [];
      const preflightFetch = mock(async () => anthropicOkResponse());
      const run = (preflightSelftest = mockOkSelftest) => {
        const { call, report } = buildCallAndReport(ws, {
          item, spendCap: "110", stage, resume: resume ? ws.outDir : undefined,
        });
        return runOnRealHost(
          call, report, { out: () => {}, err: (s) => errors.push(s) }, stubEnv(), false,
          makeKeylessMockRig({}), { preflightSelftest, preflightFetch },
        );
      };
      return { ws, runFile, journal, runId, errors, preflightFetch, run };
    }

    test("a journal setup error releases the fresh run claim without opening a lease", async () => {
      const { ws, runFile, journal, preflightFetch, run } = setup();
      mkdirSync(journal, { recursive: true });
      await expect(run()).rejects.toMatchObject({ code: "EISDIR" });
      expect(readItem(ws.recordPath, item).leases).toHaveLength(0);
      expect(existsSync(runFile)).toBe(false);
      expect(preflightFetch).not.toHaveBeenCalled();
    });

    test("a failed recovery write settles at zero even if the prior journal cannot be locked", async () => {
      const { ws, runFile, journal, preflightFetch, run } = setup(true);
      const prior = '{"event":"prior"}\n';
      writeFileSync(journal, prior);
      mkdirSync(journal + ".lock");
      await expect(run(async () => {
        rmSync(runFile);
        mkdirSync(runFile);
        return mockOkSelftest();
      })).rejects.toMatchObject({ code: "EISDIR" });
      expect(preflightFetch).not.toHaveBeenCalled();
      expect(readFileSync(journal, "utf8")).toBe(prior);
      const state = readItem(ws.recordPath, item);
      expect(state.leases).toHaveLength(1);
      expect(state.open).toBeNull();
      expect(state.leases[0]!.close).toMatchObject({ spent_micros: 0, unknown_micros: 0, unknown_calls: 0 });
      const local = LocalLedger.open(ws.ledgerPath);
      try {
        expect(local.getLease(state.leases[0]!.lease.lease_id)?.state).toBe("settled");
      } finally {
        local.close();
      }
    });

    for (const stage of [undefined, "smoke"]) {
      const code = stage ? "E_STAGE_OPEN" : "E_LEASE_UNSETTLED";
      test(`SIGKILL after lease open but before saving recovery refuses resume with ${code}`, async () => {
        const { ws, runId, journal, errors, preflightFetch, run } = setup(true, stage);
        const local = LocalLedger.open(ws.ledgerPath);
        try {
          const lease = openLease(ws.recordPath, local, { item, run_id: runId, amount_micros: 110_000_000, stage });
          expect(await run()).toBe(2);
          expect(errors.join("\n")).toContain(code);
          expect(preflightFetch).not.toHaveBeenCalled();
          expect(readFileSync(journal, "utf8")).toBe("");
          const state = readItem(ws.recordPath, item);
          expect(state.leases).toHaveLength(1);
          expect(state.open).not.toBeNull();
          expect(local.getLease(lease.lease_id)?.state).toBe("open");
          expect(local.held(lease.lease_id)).toBe(0);
          if (stage) expect(local.stages(state.open!.lease_id)).toHaveLength(1);
        } finally {
          local.close();
        }
      });
    }
  });

  test("journal file exists on disk before probe 1 starts so pre-send SIGKILL recovers without ENOENT", async () => {
    const ws = setupJudgedWorkspace({ item: "pre-send-journal-exists" });
    // Verify that runMeteredSkillEvalPreflight creates journal.ndjson before probe 1 fires
    let journalExistedDuringProbe = false;
    const mock = startMockProviderServer((hit) => {
      if (hit.pathname === "/v1/messages") {
        journalExistedDuringProbe = existsSync(join(ws.outDir, "proxy", "journal.ndjson"));
        return anthropicOkResponse(12, 4);
      }
      return openaiOkResponse(10, 4);
    });
    const { call, report } = buildCallAndReport(ws, { spendCap: "110", item: "pre-send-journal-exists" });
    const exit = await runOnRealHost(
      call,
      report,
      { out: () => {}, err: () => {} },
      stubEnv(),
      true,
      makeKeylessMockRig({}),
      { preflightSelftest: mockOkSelftest, preflightFetch: mock.fetchImpl },
    );
    expect([0, 3]).toContain(exit);
    expect(journalExistedDuringProbe).toBe(true);

    // Simulate a SIGKILL right after atomicWriteJson(runFile) with an empty pre-created journal.ndjson and an open lease
    const wsKill = setupJudgedWorkspace({ item: "pre-send-sigkill-recover" });
    const local = LocalLedger.open(wsKill.ledgerPath);
    const openOnlyLease = openLease(wsKill.recordPath, local, {
      item: "pre-send-sigkill-recover",
      run_id: "r_presend_kill",
      amount_micros: 110_000_000,
    });
    local.close();
    const emptyJournal = join(wsKill.outDir, "proxy", "journal.ndjson");
    mkdirSync(join(wsKill.outDir, "proxy"), { recursive: true });
    writeFileSync(emptyJournal, "", { flag: "a" });
    writeFileSync(
      join(wsKill.outDir, "run.json"),
      JSON.stringify({
        schema_version: 1,
        run_id: "r_presend_kill",
        verdict_id: "r_presend_kill",
        started_at: "2026-12-12T00:00:00.000Z",
        committed_before: 0,
        repair: null,
        recovery: { lease_id: openOnlyLease.lease_id, proxy_container: "", journal: emptyJournal },
      }),
    );

    const mock2 = startMockProviderServer((hit) => {
      if (hit.pathname === "/v1/messages") return anthropicOkResponse(12, 4);
      return openaiOkResponse(10, 4);
    });
    const { call: rCall, report: rReport } = buildCallAndReport(wsKill, {
      spendCap: "110",
      item: "pre-send-sigkill-recover",
      resume: wsKill.outDir,
    });
    const rExit = await runOnRealHost(
      rCall,
      rReport,
      { out: () => {}, err: () => {} },
      stubEnv(),
      true,
      makeKeylessMockRig({}),
      { preflightSelftest: mockOkSelftest, preflightFetch: mock2.fetchImpl },
    );
    expect([0, 3]).toContain(rExit);
    const state = readItem(wsKill.recordPath, "pre-send-sigkill-recover");
    expect(state.open).toBeNull();
    expect(state.leases[0]!.close?.spent_micros).toBe(0);
  });
});
