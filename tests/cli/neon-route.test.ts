// Keyless end-to-end verification of Gemini 4 Neon (google/gemini-4-neon) through OpenRouter across pricing,
// MeteringProxy routes (/v1/messages, /v1/messages/count_tokens, /v1/responses, /v1/chat/completions),
// review-units dry-runs on claude and codex, and workbench compare loops.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../../src/cli.ts";
import { countPlan } from "../../src/runner/pricing/input-count.ts";
import { chatPrice, openRouterRouting, priceRequest, reservationMicros, usageCost } from "../../src/runner/pricing/prices.ts";
import { MeteringProxy, routable } from "../../src/runner/proxy/metering-proxy.ts";
import { recordApproval } from "../../src/runner/ledger/ledger.ts";
import { openLocalLedger } from "../../src/runner/ledger/local.ts";
import { DEFAULT_POLICY, loadPolicy, modelProblem, providerOf, type LoadedPolicy } from "../../src/skill-eval/cli/policy.ts";
import { removeTree } from "../../src/trial/cleanup.ts";
import { main as reviewUnitsMain } from "../../src/trial/review/cli.ts";
import { ARM_ID, armId, sessionDir } from "../../src/trial/review/run.ts";
import { reviewUnitsRunner, type Exec } from "../../src/workbench/arms.ts";
import { checkLoop, type LoopConfig } from "../../src/workbench/loop.ts";
import { openLoop, runTry, type LoopDeps } from "../../src/workbench/ops.ts";
import type { CallOutcome, LedgerReply, Reservation, ReservationLedger } from "../../src/types.ts";
import { collect } from "./helpers.ts";
import { hex, loopConfig } from "../workbench/helpers.ts";

const NEON = "google/gemini-4-neon";
const policy = loadPolicy(DEFAULT_POLICY) as LoadedPolicy;
const dirs: string[] = [];
const scratch = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe("Gemini 4 Neon pricing and metering proxy routing", () => {
  // Value: protects=Neon keeps its Google Vertex pin, image max-price, and $3/$15 rates across every OpenRouter proxy route (Messages SSE and count_tokens shim for claude, Responses for codex, Chat Completions for judge), reserves at input rate ($3) rather than lower cache_write ($0.0834), and strips x-api-key into Bearer auth; fails_when=the pin drops, image max_price resets to 0, count_tokens hits upstream, or a route fails to price or settle Neon; why_new=making Neon a first-class model under test across claude, codex and judge routes; seam=OPENROUTER_MODELS, openRouterRouting, reservationMicros and MeteringProxy; no_claim=live Google Vertex or OpenRouter translator behavior
  test("pins google-vertex and meters /v1/messages (SSE + count_tokens), /v1/responses and /v1/chat/completions", async () => {
    const row = chatPrice("openrouter:" + NEON)!;
    expect(row).toEqual({ input: 3, output: 15, cache_read: 0.15, cache_write: 0.0834, providers: ["google-vertex"], image: 0.000003 });
    expect(routable("openrouter", NEON)).toBe(true);
    expect(openRouterRouting(row)).toEqual({
      only: ["google-vertex"],
      allow_fallbacks: false,
      data_collection: "deny",
      max_price: { prompt: 3, completion: 15, request: 0, image: 0.000003 },
    });

    const cachedBody = { model: NEON, max_tokens: 1000, system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: "hi" }] };
    const msgPrice = priceRequest("openrouter", cachedBody, 1000, "/v1/messages");
    expect(msgPrice.format).toBe("anthropic");
    expect(msgPrice.cacheWrite).toBe("5m");
    expect(countPlan("openrouter", "/v1/messages", cachedBody, msgPrice)).toBeNull();
    // Reservation uses max(input=3, cache_write=0.0834) = 3, never under-reserving at cache_write.
    expect(reservationMicros(msgPrice)).toBe(Math.ceil(msgPrice.inputTokens * 3 + 1000 * 15));
    expect(usageCost(msgPrice, { input_tokens: 1000, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500, output_tokens: 500 })).toEqual({
      micros: Math.ceil(1000 * 3 + 2000 * 0.15 + 500 * 0.0834 + 500 * 15),
      usage: { input: 1000, output: 500, reasoning: 0, cache_read: 2000, cache_write: 500 },
    });

    const dir = scratch("neon-proxy-");
    const settled: CallOutcome[] = [];
    let count = 0;
    const cell = { run_id: "r", arm: "none", task: "t", model: NEON, trial: 1, attempt: 1 };
    const ledger: ReservationLedger = {
      async reserve(r): Promise<LedgerReply> {
        const reservation: Reservation = { reservation_id: "res_" + ++count, idempotency_key: r.idempotency_key, lease_id: r.lease_id, cell: r.cell, max_micros: r.max_micros, state: "reserved", spent_micros: null, usage: null };
        return { ok: true, reservation };
      },
      async settle(id, outcome): Promise<LedgerReply> {
        settled.push(outcome);
        return { ok: true, reservation: { reservation_id: id, idempotency_key: id, lease_id: "l1", cell: { ...cell, meter_id: "m" }, max_micros: 0, state: "settled", spent_micros: outcome.kind === "spent" ? outcome.spent_micros : null, usage: outcome.kind === "spent" ? outcome.usage : null } };
      },
    };
    const seen: Array<{ url: string; provider: unknown; auth: string | null; xApiKey: string | null }> = [];
    const proxy = new MeteringProxy({
      ledger,
      leaseId: "l1",
      host: "127.0.0.1",
      managementSocket: join(dir, "management.sock"),
      managementToken: "management-token-0123456789abcdef",
      journal: join(dir, "journal.ndjson"),
      retry: { attempts: 2, elapsed_ms: 30_000 },
      env: { OPENROUTER_API_KEY: "sk-or-v1-test" },
      fetch: async (url, init) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { provider?: unknown; stream?: boolean };
        const hdrs = new Headers(init?.headers);
        seen.push({ url: String(url), provider: parsed.provider, auth: hdrs.get("authorization"), xApiKey: hdrs.get("x-api-key") });
        if (String(url).endsWith("/v1/messages") && parsed.stream) {
          const events = [
            { type: "message_start", message: { id: "msg_neon_1", usage: { input_tokens: 1000, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500, output_tokens: 1 } } },
            { type: "message_delta", usage: { output_tokens: 100 } },
            { type: "message_stop" },
          ];
          return new Response(events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""), {
            headers: { "content-type": "text/event-stream", "x-generation-id": "gen-neon-1" },
          });
        }
        if (String(url).endsWith("/v1/responses")) {
          return Response.json({ id: "resp_1", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 1000, output_tokens: 100 } });
        }
        return Response.json({ id: "gen_1", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 1000, completion_tokens: 100 } });
      },
    });
    proxy.start();
    try {
      const slot = proxy.bind({ cell, models: ["openrouter:" + NEON], allowance_micros: 5_280_000 });
      const base = "http://127.0.0.1:" + proxy.port + "/" + slot.slot + "/openrouter";
      const anthropicHeaders = { "content-type": "application/json", "x-api-key": slot.token, "anthropic-version": "2023-06-01" };
      const bearerHeaders = { "content-type": "application/json", authorization: "Bearer " + slot.token };

      // count_tokens is estimated locally and never forwarded to OpenRouter.
      const rc = await fetch(base + "/v1/messages/count_tokens", { method: "POST", headers: anthropicHeaders, body: JSON.stringify({ model: NEON, messages: [{ role: "user", content: "hi" }] }) });
      expect(rc.status).toBe(200);
      expect(((await rc.json()) as { input_tokens: number }).input_tokens).toBeGreaterThan(0);

      const r1 = await fetch(base + "/v1/messages", { method: "POST", headers: anthropicHeaders, body: JSON.stringify({ ...cachedBody, stream: true }) });
      const r2 = await fetch(base + "/v1/responses", { method: "POST", headers: bearerHeaders, body: JSON.stringify({ model: NEON, max_output_tokens: 100, input: "hi" }) });
      const r3 = await fetch(base + "/v1/chat/completions", { method: "POST", headers: bearerHeaders, body: JSON.stringify({ model: NEON, max_tokens: 100, messages: [{ role: "user", content: "hi" }] }) });
      expect([r1.status, r2.status, r3.status]).toEqual([200, 200, 200]);
      await r1.text();
      await proxy.finalize(slot.meter_id);
      expect(seen.map((s) => s.url)).toEqual([
        "https://openrouter.ai/api/v1/messages",
        "https://openrouter.ai/api/v1/responses",
        "https://openrouter.ai/api/v1/chat/completions",
      ]);
      for (const s of seen) {
        expect(s.provider).toEqual(openRouterRouting(row));
        expect(s.auth).toBe("Bearer sk-or-v1-test");
        expect(s.xApiKey).toBeNull();
      }
      expect(settled).toHaveLength(3);
      expect(settled[0]).toMatchObject({ kind: "spent", spent_micros: Math.ceil(1000 * 3 + 2000 * 0.15 + 500 * 0.0834 + 100 * 15), usage: { input: 1000, output: 100, reasoning: 0, cache_read: 2000, cache_write: 500 } });
      expect(settled[1]).toMatchObject({ kind: "spent", spent_micros: 4500 });
      expect(settled[2]).toMatchObject({ kind: "spent", spent_micros: 4500 });
    } finally {
      proxy.stop();
    }
  });
});

describe("review-units with Gemini 4 Neon", () => {
  const run = async (argv: string[]) => {
    const io = collect();
    const code = await reviewUnitsMain(argv, io, {});
    return { code, ...io.text() };
  };

  // Value: protects=review-units accepts google/gemini-4-neon on both claude and codex hosts, sizes its allowance at $5.28, and builds safe arm ids and session paths; fails_when=review-units refuses Neon on either host, misprices it, or fails to sanitize slashes in paths; why_new=wiring Neon into review-units; seam=review-units cli, policy and armId/sessionDir; no_claim=live Docker trials
  test("dry-run resolves Neon through OpenRouter on claude and codex hosts", async () => {
    expect(providerOf(policy, NEON)).toBe("openrouter");
    expect(modelProblem(policy, NEON, "subject", { smoke: false })).toBeNull();
    expect(armId("none", NEON)).toBe("none-gemini-4-neon");
    expect(armId("gstack", NEON)).toMatch(ARM_ID);
    expect(sessionDir("/out", NEON, "none", "t1", 1)).toBe("/out/runs/google_gemini-4-neon/none/t1/p1");

    const dir = mkdtempSync(join(REPO_ROOT, ".review-units-neon-"));
    const out = join(dir, "out");
    const codexArms = join(dir, "codex-arms.json");
    writeFileSync(
      codexArms,
      JSON.stringify({
        schema_version: 1,
        bin: null,
        arms: {
          none: { effort: null, hook_trust: false, settings: {}, gstack_config: {}, switches: [], install: null, told_prefix: null },
        },
      }),
    );
    try {
      const base = ["--suite", "gsta167-14pr", "--units", "3593", "--arms", "none", "--out", out, "--source", "garrytan/gstack=/nowhere", "--models", NEON, "--dry-run"];
      const claude = await run(base);
      expect(claude.code).toBe(0);
      expect(claude.out).toContain("models: google/gemini-4-neon (openrouter); passes 1; sessions 1");
      expect(claude.out).toContain("worst case at the allowance: $5.28; spend cap none");

      const codex = await run([...base, "--host", "codex", "--codex-arms", codexArms]);
      expect(codex.code).toBe(0);
      expect(codex.out).toContain("models: google/gemini-4-neon (openrouter); passes 1; sessions 1");
      expect(codex.out).toContain("worst case at the allowance: $5.28; spend cap none");
    } finally {
      removeTree(dir);
    }
  });
});

describe("workbench compare with Gemini 4 Neon", () => {
  // Value: protects=compare open, try --dry-run and reviewUnitsRunner handle google/gemini-4-neon cleanly on claude and codex, including slash-sanitized transcript directories; fails_when=compare refuses Neon or fails to locate its transcript under runs/google_gemini-4-neon; why_new=wiring Neon into workbench loops; seam=checkLoop, openLoop, runTry and reviewUnitsRunner; no_claim=live review-units runs
  test("compare open, dry-run try and reviewUnitsRunner handle google/gemini-4-neon cleanly", async () => {
    const dir = scratch("wb-neon-");
    const cfg = loopConfig({
      loop_id: "review-neon-r1",
      models: [{ id: NEON, host: "claude" }],
    });
    expect(checkLoop(cfg).problems).toEqual([]);

    const cfgFile = join(dir, "loop.json");
    writeFileSync(cfgFile, JSON.stringify(cfg));
    const record = join(dir, "record");
    recordApproval(record, { action: "init", item: cfg.ledger.item, cap_micros: 200_000_000, quotes: [{ words: "approve neon loop", by: "Captain", source: "test" }], admission: "warn" });
    const ledgerPath = join(dir, "ledger.sqlite");
    const outLines: string[] = [];
    const errLines: string[] = [];
    const local = openLocalLedger({ path: ledgerPath, rule: "test" });
    const deps: LoopDeps = {
      root: REPO_ROOT,
      record,
      ledger: ledgerPath,
      local: () => local,
      runner: (c) => ({
        ...reviewUnitsRunner(c as LoopConfig & { runner: { kind: "review-units" } }, { root: REPO_ROOT }),
        preflight: () => null,
      }),
      env: {},
      out: (s) => outLines.push(s),
      err: (s) => errLines.push(s),
    };
    try {
      expect(openLoop(cfgFile, join(dir, "loops"), deps)).toBe(0);
      const loopDir = join(dir, "loops", cfg.skill.name, cfg.loop_id);
      const tryCode = await runTry(
        loopDir,
        { skill_sha: cfg.skill.base_sha, plan: "check neon|sets the noise floor|keep if delta > noise", dry_run: true },
        deps,
      );
      expect(tryCode).toBe(0);
      expect(outLines.join("\n")).toContain("--models google/gemini-4-neon");
      expect(errLines).toEqual([]);
    } finally {
      local.close();
    }

    const exec: Exec = async (argv) => {
      const out = argv[argv.indexOf("--out") + 1]!;
      const hostDir = join(out, "runs", "google_gemini-4-neon", "candidate", "gstack-3593-abcdef01", "p1", "host");
      mkdirSync(hostDir, { recursive: true });
      writeFileSync(join(hostDir, "transcript.ndjson"), "PROCEDURE\n");
      writeFileSync(join(out, "units.json"), JSON.stringify({ units: [{ id: "garrytan/gstack#3593", task: "gstack-3593-abcdef01" }] }));
      writeFileSync(join(out, "cells.ndjson"), JSON.stringify({ cell: { model: NEON, arm: "candidate", unit: "garrytan/gstack#3593", pass: 1 }, record: { opened: true, check: true, termination: { kind: "completed" } } }) + "\n");
      return 0;
    };
    const runner = reviewUnitsRunner(cfg as LoopConfig & { runner: { kind: "review-units" } }, { root: REPO_ROOT, exec });
    const sessions = await runner.run({
      dir: join(dir, "step"),
      arms: [{ role: "candidate", sha: hex(10, 40) }],
      models: cfg.models,
      tasks: ["garrytan/gstack#3593"],
      trials: 1,
      lease: { lease_id: "l1", item: cfg.ledger.item, run_id: cfg.loop_id, reserved_micros: 10_000_000, expires_at: "2026-12-02T00:00:00Z", route: { kind: "proxy" } },
      allowance_usd: 2,
      record,
      ledger: ledgerPath,
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.model).toBe(NEON);
    expect(sessions[0]!.transcript).toEndWith(join("runs", "google_gemini-4-neon", "candidate", "gstack-3593-abcdef01", "p1", "host", "transcript.ndjson"));

    const codexArmsFile = join(dir, "codex-arms.json");
    const emptyArm = { effort: null, hook_trust: false, settings: {}, gstack_config: {}, switches: [], install: null, told_prefix: null };
    writeFileSync(
      codexArmsFile,
      JSON.stringify({ schema_version: 1, bin: null, arms: { none: emptyArm, candidate: emptyArm } }),
    );
    const codexCfg = loopConfig({
      loop_id: "review-neon-codex-r1",
      models: [{ id: NEON, host: "codex" }],
      runner: { ...cfg.runner, codex_arms: codexArmsFile } as LoopConfig["runner"],
    });
    expect(checkLoop(codexCfg).problems).toEqual([]);
    const codexArgvs: string[][] = [];
    const codexExec: Exec = async (argv, o) => {
      codexArgvs.push(argv);
      return exec(argv, o);
    };
    const codexRunner = reviewUnitsRunner(codexCfg as LoopConfig & { runner: { kind: "review-units" } }, { root: REPO_ROOT, exec: codexExec });
    const codexReq = {
      dir: join(dir, "step-codex"),
      arms: [{ role: "candidate" as const, sha: hex(10, 40) }],
      models: codexCfg.models,
      tasks: ["garrytan/gstack#3593"],
      trials: 1,
      lease: { lease_id: "l2", item: codexCfg.ledger.item, run_id: codexCfg.loop_id, reserved_micros: 10_000_000, expires_at: "2026-12-02T00:00:00Z", route: { kind: "proxy" as const } },
      allowance_usd: 2,
      record,
      ledger: ledgerPath,
    };
    const expectedCodexArms = join(codexReq.dir, "codex-arms-codex.json");
    const planned = codexRunner.plan(codexReq);
    expect(planned).toHaveLength(1);
    expect(planned[0]![planned[0]!.indexOf("--host") + 1]).toBe("codex");
    expect(planned[0]![planned[0]!.indexOf("--codex-arms") + 1]).toBe(expectedCodexArms);
    expect(planned[0]![planned[0]!.indexOf("--models") + 1]).toBe(NEON);
    const codexSessions = await codexRunner.run(codexReq);
    expect(codexArgvs).toHaveLength(1);
    expect(codexArgvs[0]![codexArgvs[0]!.indexOf("--codex-arms") + 1]).toBe(expectedCodexArms);
    const writtenArms = JSON.parse(readFileSync(expectedCodexArms, "utf8")) as { arms: Record<string, unknown> };
    expect(Object.keys(writtenArms.arms)).toEqual(["candidate"]);
    expect(codexSessions).toHaveLength(1);
    expect(codexSessions[0]!.model).toBe(NEON);
  });
});
