import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCodeDriver } from "../../src/adapters/claude-code/driver.ts";
import { codexDriver } from "../../src/adapters/codex/driver.ts";
import { hostDriver } from "../../src/adapters/host.ts";
import { SIDECAR_KEYS } from "../../src/skill-eval/contract/sidecar.ts";
import { fixtureEnvProblem, OFFERING_ENV, ROLE_ENV, trialEnv, TrialEnvError } from "../../src/trial/env.ts";
import {
  aggregateOfferingSummaries,
  applyOfferedSkillsBlock,
  createLocalIndexResolver,
  dedupeOfferingRows,
  DEFAULT_RESOLVER_MODE,
  evaluateTurnOffering,
  extractCodexRolloutOffering,
  loadLocalSkillIndex,
  OFFERING_TELEMETRY_FILE,
  OfferingIsolationError,
  OfferingRecorder,
  parseOfferingTelemetry,
  prepareArmIndexMount,
  readSandboxOfferingTelemetry,
  reconcileOfferingTurns,
  RESOLVER_MODES,
  sanitizeOfferingForCustody,
  summarizeOfferingTelemetry,
  validateArmSkillIndex,
  type LocalSkillIndex,
  type OfferingConfig,
  type OfferingTurnTelemetry,
} from "../../src/trial/offering.ts";
import type { AgentSession, Sandbox, StepResult } from "../../src/trial/sandbox.ts";
import { runTrial } from "../../src/trial/trial.ts";

const roots: string[] = [];
const scratch = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), "gse-offering-" + name + "-"));
  roots.push(dir);
  return dir;
};
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

const SAMPLE_INDEX: LocalSkillIndex = {
  schema_version: 1,
  arm: "treatment",
  skills: [
    {
      slug: "sql-query-tuning",
      title: "SQL Query Tuning",
      description: "Optimize slow relational database queries, indexes, and execution plans.",
      keywords: ["postgres", "index", "explain", "latency"],
      embedding: [0.95, 0.1, 0.0],
      priority: 2,
    },
    {
      slug: "css-grid-layout",
      title: "CSS Grid Layout",
      description: "Build responsive multi-column web layouts with CSS Grid and flexbox.",
      keywords: ["frontend", "grid", "responsive"],
      embedding: [0.0, 0.98, 0.05],
      priority: 1,
    },
    {
      slug: "tls-cert-rotation",
      title: "TLS Certificate Rotation",
      description: "Rotate X.509 certificates and verify mutual TLS handshakes safely.",
      keywords: ["x509", "mtls", "security", "handshake"],
      embedding: [0.1, 0.0, 0.99],
      priority: 3,
    },
  ],
};

const BASE_AGENT_ENV = {
  PATH: "/usr/bin:/bin",
  HOME: "/home/agent",
  LANG: "C.UTF-8",
  TERM: "dumb",
  GSTACK_STATE_ROOT: "/work/t/.gstack-home",
  GSTACK_HOME: "/work/t/.gstack-home",
};

describe("offering resolver modes and offline determinism", () => {
  test("default mode is static and all five resolver modes operate deterministically offline", async () => {
    expect(DEFAULT_RESOLVER_MODE).toBe("static");
    expect([...RESOLVER_MODES]).toEqual(["vector", "keyword", "hybrid", "static", "none"]);

    const resolver = createLocalIndexResolver(SAMPLE_INDEX, {
      embed: (q) => (q.includes("certificate") ? [0.05, 0.0, 0.99] : [0.99, 0.05, 0.0]),
    });

    const staticA = await resolver({ turn: 1, query: "anything", resolver_mode: "static", arm: "treatment", top_k: 2 });
    const staticB = await resolver({ turn: 1, query: "anything", resolver_mode: "static", arm: "treatment", top_k: 2 });
    expect(staticA.offered_skills).toEqual(["css-grid-layout", "sql-query-tuning"]);
    expect(staticA).toEqual(staticB);

    const kw = await resolver({ turn: 1, query: "fix slow postgres explain plan index latency", resolver_mode: "keyword", arm: "treatment", top_k: 2 });
    expect(kw.offered_skills[0]).toBe("sql-query-tuning");

    const vec = await resolver({ turn: 1, query: "rotate certificate safely", resolver_mode: "vector", arm: "treatment", top_k: 2 });
    expect(vec.offered_skills[0]).toBe("tls-cert-rotation");

    const hyb = await resolver({ turn: 1, query: "postgres query tuning", resolver_mode: "hybrid", arm: "treatment", top_k: 2 });
    expect(hyb.offered_skills[0]).toBe("sql-query-tuning");

    const none = await evaluateTurnOffering({ mode: "none", index: SAMPLE_INDEX, targetSkill: "sql-query-tuning" }, { turn: 1, query: "postgres" });
    expect(none.telemetry).toEqual({
      turn: 1,
      hook_fired: false,
      hook_status: "missing",
      resolver_mode: "none",
      offered_skills: [],
      target_offered: false,
      latency_ms: 0,
      error_code: null,
    });
    expect(none.promptBlock).toBeNull();
  });

  test("vector mode reports explicit error codes on missing embeddings or dimension mismatch", async () => {
    const noEmbed = await evaluateTurnOffering({ mode: "vector", index: SAMPLE_INDEX, targetSkill: "sql-query-tuning" }, { turn: 1, query: "postgres" });
    expect(noEmbed.telemetry.hook_fired).toBe(true);
    expect(noEmbed.telemetry.hook_status).toBe("error");
    expect(noEmbed.telemetry.error_code).toBe("E_RESOLVER_NO_QUERY_EMBEDDING");
    expect(noEmbed.telemetry.target_offered).toBe(false);

    const badDim = await evaluateTurnOffering(
      { mode: "vector", index: SAMPLE_INDEX, embed: () => [1, 0], targetSkill: "sql-query-tuning" },
      { turn: 1, query: "postgres" },
    );
    expect(badDim.telemetry.hook_status).toBe("error");
    expect(badDim.telemetry.error_code).toBe("E_RESOLVER_DIM_MISMATCH");
  });
});

describe("sandbox egress invariant and masked control isolation", () => {
  test("never allows GBrain credentials or remote resolver URLs into trial child env", () => {
    for (const bad of ["GBRAIN_API_KEY", "GBRAIN_TOKEN", "GBRAIN_SECRET", "GBRAIN_BASE_URL", "GBRAIN_URL", "GBRAIN_ENDPOINT", "GBRAIN_DSN"]) {
      expect(fixtureEnvProblem(bad)).not.toBeNull();
      expect(() => trialEnv("agent", { ...BASE_AGENT_ENV, [bad]: "secret-value-1234" })).toThrow(TrialEnvError);
    }
    expect(ROLE_ENV.agent).toEqual(expect.arrayContaining([...OFFERING_ENV]));
    expect(ROLE_ENV.setup).not.toContain("GSTACK_EVAL_RESOLVER_MODE");
    expect(ROLE_ENV.check).not.toContain("GSTACK_EVAL_RESOLVER_MODE");
    expect(ROLE_ENV.proxy).not.toContain("GSTACK_EVAL_RESOLVER_MODE");

    expect(trialEnv("agent", { ...BASE_AGENT_ENV, GSTACK_EVAL_RESOLVER_MODE: "hybrid", GSTACK_EVAL_RESOLVER_INDEX: "/offering/index.json" }).GSTACK_EVAL_RESOLVER_MODE).toBe("hybrid");
    expect(() => trialEnv("agent", { ...BASE_AGENT_ENV, GSTACK_EVAL_RESOLVER_MODE: "bogus" })).toThrow(TrialEnvError);
    expect(() => trialEnv("agent", { ...BASE_AGENT_ENV, GSTACK_EVAL_RESOLVER_INDEX: "https://gbrain.example/index.json" })).toThrow(TrialEnvError);
    expect(() => trialEnv("agent", { ...BASE_AGENT_ENV, GSTACK_EVAL_RESOLVER_INDEX: "/offering/../etc/passwd" })).toThrow(TrialEnvError);
  });

  test("SIDECAR_KEYS stays closed with no offering or resolver keys", () => {
    expect(SIDECAR_KEYS).toEqual(["user", "interactive", "judge", "timeout_s", "env", "paths", "mutant", "hidden"]);
  });

  test("masked controls fail closed if treatment slugs appear in local index or evaluator resolver output", async () => {
    expect(() => validateArmSkillIndex(SAMPLE_INDEX, ["SQL-QUERY-TUNING"])).toThrow(OfferingIsolationError);
    expect(() => prepareArmIndexMount({ dir: scratch("mount-bad"), index: SAMPLE_INDEX, mode: "hybrid", forbiddenSlugs: ["sql-query-tuning"] })).toThrow(OfferingIsolationError);

    const leakyResolver = async () => ({ offered_skills: ["css-grid-layout", "sql-query-tuning"] });
    await expect(
      evaluateTurnOffering(
        { mode: "vector", arm: "none", resolver: leakyResolver, forbiddenSlugs: ["sql-query-tuning"] },
        { turn: 1, query: "optimize sql" },
      ),
    ).rejects.toThrow(OfferingIsolationError);

    const badCredIndex = { ...SAMPLE_INDEX, api_key: "sk-leaked" } as unknown as LocalSkillIndex;
    expect(() => validateArmSkillIndex(badCredIndex)).toThrow(OfferingIsolationError);

    const dir = scratch("mount-ok");
    const controlIndex: LocalSkillIndex = {
      schema_version: 1,
      arm: "none",
      skills: SAMPLE_INDEX.skills.filter((s) => s.slug !== "sql-query-tuning"),
    };
    const mounted = prepareArmIndexMount({ dir, index: controlIndex, mode: "keyword", forbiddenSlugs: ["sql-query-tuning"] });
    expect(mounted.mount.path).toBe("/offering/index.json");
    expect(mounted.env).toEqual({ GSTACK_EVAL_RESOLVER_MODE: "keyword", GSTACK_EVAL_RESOLVER_INDEX: "/offering/index.json" });
    expect(mounted.indexSha256).toMatch(/^[0-9a-f]{64}$/);
    const reloaded = loadLocalSkillIndex(mounted.mount.host, ["sql-query-tuning"]);
    expect(reloaded.skills.map((s) => s.slug)).toEqual(["css-grid-layout", "tls-cert-rotation"]);
  });
});

describe("per-turn telemetry schema, summary counters, Codex rollout deduplication and custody privacy", () => {
  test("timeout and error resolver outcomes emit exact schema and increment hook_error_turns", async () => {
    const timeoutRes = await evaluateTurnOffering(
      {
        mode: "vector",
        timeoutMs: 25,
        targetSkill: "sql-query-tuning",
        resolver: () => new Promise((resolve) => setTimeout(() => resolve({ offered_skills: ["sql-query-tuning"] }), 200)),
      },
      { turn: 1, query: "slow query" },
    );
    expect(timeoutRes.telemetry.hook_fired).toBe(true);
    expect(timeoutRes.telemetry.hook_status).toBe("timeout");
    expect(timeoutRes.telemetry.offered_skills).toEqual([]);
    expect(timeoutRes.telemetry.target_offered).toBe(false);
    expect(timeoutRes.telemetry.error_code).toBe("RESOLVER_TIMEOUT");

    const errorRes = await evaluateTurnOffering(
      {
        mode: "hybrid",
        targetSkill: "sql-query-tuning",
        resolver: () => {
          throw Object.assign(new Error("boom"), { code: "E_INDEX_READ" });
        },
      },
      { turn: 2, query: "query" },
    );
    expect(errorRes.telemetry.hook_fired).toBe(true);
    expect(errorRes.telemetry.hook_status).toBe("error");
    expect(errorRes.telemetry.error_code).toBe("E_INDEX_READ");
    expect(errorRes.telemetry.target_offered).toBe(false);
  });

  test("summary counters derive strictly from offering JSONL, count unhooked turns, and strip slugs from custody", () => {
    const rows: OfferingTurnTelemetry[] = [
      { turn: 1, hook_fired: true, hook_status: "ok", resolver_mode: "hybrid", offered_skills: ["secret-target-slug-912", "other-slug"], target_offered: true, latency_ms: 14, error_code: null },
      { turn: 2, hook_fired: false, hook_status: "missing", resolver_mode: "hybrid", offered_skills: [], target_offered: false, latency_ms: 0, error_code: null },
      { turn: 3, hook_fired: true, hook_status: "timeout", resolver_mode: "hybrid", offered_skills: [], target_offered: false, latency_ms: 5000, error_code: "RESOLVER_TIMEOUT" },
      { turn: 4, hook_fired: true, hook_status: "ok", resolver_mode: "hybrid", offered_skills: ["other-slug"], target_offered: false, latency_ms: 9, error_code: null },
    ];
    const jsonl = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
    expect(parseOfferingTelemetry(jsonl)).toEqual(rows);
    const summary = summarizeOfferingTelemetry(jsonl);
    expect(summary).toEqual({
      turns_total: 4,
      turns_hook_fired: 3,
      turns_target_offered: 1,
      hook_error_turns: 1,
    });
    const custody = sanitizeOfferingForCustody({
      ...summary,
      ...({ resolver_mode: "hybrid", offered_skills: ["secret-target-slug-912"], target_skill: "secret-target-slug-912" } as Record<string, unknown>),
    } as typeof summary);
    expect(Object.keys(custody).sort()).toEqual(["hook_error_turns", "turns_hook_fired", "turns_target_offered", "turns_total"]);
    expect(JSON.stringify(custody)).not.toContain("secret-target-slug-912");
    expect(JSON.stringify(custody)).not.toContain("other-slug");
    expect(aggregateOfferingSummaries([summary, { turns_total: 2, turns_hook_fired: 1, turns_target_offered: 1, hook_error_turns: 0 }])).toEqual({
      turns_total: 6,
      turns_hook_fired: 4,
      turns_target_offered: 2,
      hook_error_turns: 1,
    });
  });

  test("deduplicates replayed Codex rollouts across resumes and fills missing turns", () => {
    const rolloutTurn1 = JSON.stringify({
      type: "event_msg",
      payload: {
        event_id: "ev-t1",
        offering_telemetry: { turn: 1, hook_fired: true, hook_status: "ok", resolver_mode: "vector", offered_skills: ["sql-query-tuning"], latency_ms: 12, error_code: null },
      },
    });
    const rolloutTurn2 = JSON.stringify({
      type: "event_msg",
      payload: {
        event_id: "ev-t2",
        offering_telemetry: { turn: 2, hook_fired: true, hook_status: "error", resolver_mode: "vector", offered_skills: [], latency_ms: 4, error_code: "HOOK_CRASH" },
      },
    });
    // Simulate Codex resume replaying turn 1 + turn 2 entries multiple times
    const cumulativeRollout = [rolloutTurn1, rolloutTurn1, rolloutTurn2, rolloutTurn1, rolloutTurn2, "{not-json"].join("\n") + "\n";
    const extracted = extractCodexRolloutOffering(cumulativeRollout, { resolverMode: "vector", targetSkill: "sql-query-tuning" });
    expect(extracted).toHaveLength(2);
    expect(extracted[0]!.turn).toBe(1);
    expect(extracted[0]!.target_offered).toBe(true);
    expect(extracted[1]!.turn).toBe(2);
    expect(extracted[1]!.hook_status).toBe("error");

    // Rollout with both event_msg/user_message and response_item/user for one turn infers turn 1 (not turn 2)
    const dualMarkers = [
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "hello" } }),
      JSON.stringify({ type: "response_item", payload: { role: "user", content: "hello" } }),
      JSON.stringify({ type: "event_msg", payload: { event_id: "no-turn-1", offering_telemetry: { hook_fired: true, hook_status: "ok", resolver_mode: "hybrid", offered_skills: ["sql-query-tuning"], latency_ms: 4, error_code: null } } }),
    ].join("\n") + "\n";
    const inferred = extractCodexRolloutOffering(dualMarkers, { resolverMode: "hybrid", targetSkill: "sql-query-tuning" });
    expect(inferred).toHaveLength(1);
    expect(inferred[0]!.turn).toBe(1);
    expect(inferred[0]!.target_offered).toBe(true);

    const reconciled = reconcileOfferingTurns({ totalTurns: 3, rows: extracted, resolverMode: "vector" });
    expect(reconciled).toHaveLength(3);
    expect(reconciled[2]).toEqual({
      turn: 3,
      hook_fired: false,
      hook_status: "missing",
      resolver_mode: "vector",
      offered_skills: [],
      target_offered: false,
      latency_ms: 0,
      error_code: null,
    });
    expect(summarizeOfferingTelemetry(reconciled)).toEqual({
      turns_total: 3,
      turns_hook_fired: 2,
      turns_target_offered: 1,
      hook_error_turns: 1,
    });

    // Duplicate missing placeholder superseded by real hook firing, first real firing wins
    const merged = dedupeOfferingRows([
      { turn: 1, hook_fired: false, hook_status: "missing", resolver_mode: "vector", offered_skills: [], target_offered: false, latency_ms: 0, error_code: null },
      { turn: 1, hook_fired: true, hook_status: "ok", resolver_mode: "vector", offered_skills: ["first"], target_offered: true, latency_ms: 5, error_code: null },
      { turn: 1, hook_fired: true, hook_status: "ok", resolver_mode: "vector", offered_skills: ["second"], target_offered: false, latency_ms: 9, error_code: null },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.offered_skills).toEqual(["first"]);
  });

  test("sandbox-written telemetry is untrusted diagnostic: ignores symlinks/malformed lines and strips forged control claims", () => {
    const dir = scratch("sandbox-diag");
    const target = join(dir, "secret.txt");
    writeFileSync(target, "sensitive");
    const link = join(dir, "link-offering.jsonl");
    symlinkSync(target, link);
    const linkRead = readSandboxOfferingTelemetry(link);
    expect(linkRead.rows).toEqual([]);
    expect(linkRead.diagnostic_warnings.length).toBeGreaterThan(0);

    const forged = join(dir, "forged.jsonl");
    writeFileSync(
      forged,
      [
        JSON.stringify({
          turn: 1,
          hook_fired: true,
          hook_status: "ok",
          resolver_mode: "vector",
          offered_skills: ["secret-treatment-slug", "neutral-skill"],
          target_offered: true,
          latency_ms: 3,
          error_code: null,
        }),
        "corrupt-line",
      ].join("\n") + "\n",
    );
    const diag = readSandboxOfferingTelemetry(forged, {
      defaultResolverMode: "vector",
      targetSkill: "secret-treatment-slug",
      forbiddenSlugs: ["secret-treatment-slug"],
    });
    expect(diag.rows).toHaveLength(1);
    expect(diag.rows[0]!.offered_skills).toEqual(["neutral-skill"]);
    expect(diag.rows[0]!.target_offered).toBe(false);
    expect(diag.diagnostic_warnings.length).toBeGreaterThanOrEqual(2);
  });
});

describe("driver and runTrial integration for offering telemetry", () => {
  test("claudeCodeDriver records multi-turn offering JSONL independently of opened and injects compact block", async () => {
    const out = scratch("cc-offering");
    const receivedPrompts: string[] = [];
    const offering: OfferingConfig = {
      mode: "keyword",
      index: SAMPLE_INDEX,
      targetSkill: "sql-query-tuning",
      injectPrompt: true,
      topK: 2,
    };
    const driver = claudeCodeDriver({
      model: "claude-opus-5-5",
      provider: "anthropic",
      proxy: { baseUrl: "http://10.231.0.2:8080", slot: "s1", token: "gse_" + "a".repeat(43) },
      skill: { name: "sql-query-tuning", roots: [join(out, "skills", "sql-query-tuning")], dir: null },
      out,
      offering,
      nextUser: async (texts) => (texts[0]?.includes("turn-1") ? { reply: "Tell me about css grid layouts" } : { end: true }),
      query: async function* ({ prompt }) {
        let idx = 0;
        for await (const msg of prompt) {
          idx++;
          receivedPrompts.push(String(msg.message?.content ?? ""));
          if (idx === 1) {
            yield { type: "system", subtype: "init", model: "claude-opus-5-5", claude_code_version: "2.1.314", tools: [], skills: [] };
            yield { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "turn-1 reply" }] }, parent_tool_use_id: null };
            yield { type: "result", subtype: "success", num_turns: 1 };
          } else {
            yield { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "turn-2 reply" }] }, parent_tool_use_id: null };
            yield { type: "result", subtype: "success", num_turns: 1 };
          }
        }
      },
    });
    expect(driver.env?.GSTACK_EVAL_RESOLVER_MODE).toBe("keyword");
    const dummySession: AgentSession = {
      exec: () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
      spawn: () => {
        throw new Error("should not spawn");
      },
      stop: () => {},
    };
    const outcome = await driver.run(dummySession, { id: "t1", prompt: "Fix slow postgres index query" }, 30_000);
    // Agent never opened the skill, yet offering summary counts turn 1 offering from JSONL (never from opened!)
    expect(outcome.opened).toBe(false);
    expect(outcome.offering).toEqual({
      turns_total: 2,
      turns_hook_fired: 2,
      turns_target_offered: 1,
      hook_error_turns: 0,
    });
    expect(receivedPrompts[0]).toContain("[Offered skills for this turn: sql-query-tuning]");
    expect(receivedPrompts[1]).toContain("[Offered skills for this turn: css-grid-layout]");
    const diskRows = parseOfferingTelemetry(readFileSync(join(out, OFFERING_TELEMETRY_FILE), "utf8"));
    expect(diskRows).toHaveLength(2);
    expect(diskRows[0]!.target_offered).toBe(true);
    expect(diskRows[1]!.target_offered).toBe(false);
  });

  test("codexDriver emits per-turn offering JSONL and deduplicates replayed rollout hook telemetry", async () => {
    const out = scratch("cx-offering");
    const home = scratch("cx-home");
    const rolloutDir = join(home, ".codex", "sessions", "2026", "12", "08");
    mkdirSync(rolloutDir, { recursive: true });
    const rolloutPath = join(rolloutDir, "rollout-001-thread-abc.jsonl");
    let turnSeen = 0;

    const session: AgentSession = {
      exec: () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
      spawn: (argv) => {
        const { spawn } = require("node:child_process") as typeof import("node:child_process");
        if (argv[0] === "sh") {
          return spawn("sh", argv.slice(1), { env: { ...process.env, HOME: home, CODEX_HOME: join(home, ".codex") }, stdio: ["pipe", "pipe", "pipe"] });
        }
        if (argv.includes("--version")) {
          return spawn("sh", ["-c", "echo codex 0.166.0"], { stdio: ["pipe", "pipe", "pipe"] });
        }
        turnSeen++;
        const t = turnSeen;
        // Append turn's hook event cumulatively into rollout (simulating Codex cumulative replay across resumes)
        const hookEv = JSON.stringify({
          type: "event_msg",
          payload: {
            event_id: "cx-ev-" + t,
            offering_telemetry: {
              turn: t,
              hook_fired: true,
              hook_status: "ok",
              resolver_mode: "vector",
              offered_skills: t === 1 ? ["sql-query-tuning"] : ["css-grid-layout"],
              latency_ms: 7,
              error_code: null,
            },
          },
        });
        writeFileSync(rolloutPath, (existsSync(rolloutPath) ? readFileSync(rolloutPath, "utf8") : "") + hookEv + "\n");
        const lines = [
          JSON.stringify({ type: "thread.started", thread_id: "thread-abc" }),
          JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "reply-" + t } }),
          JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }),
        ];
        const script = "cat >/dev/null; " + lines.map((l) => "printf '%s\n' '" + l + "'").join("; ");
        return spawn("sh", ["-c", script], { stdio: ["pipe", "pipe", "pipe"] });
      },
      stop: () => {},
    };

    const driver = hostDriver({
      host: "codex",
      model: "gpt-6.1-sol",
      provider: "openai",
      proxy: { baseUrl: "http://10.231.0.2:8080", slot: "s2", token: "gse_" + "b".repeat(43) },
      effort: "low",
      interactive: false,
      skill: { name: "sql-query-tuning", roots: [join(home, ".codex/skills/sql-query-tuning")], dir: null },
      out,
      offering: { mode: "vector", targetSkill: "sql-query-tuning" },
    });
    // Use codexDriver directly with nextUser for 2 turns to verify cumulative rollout deduplication
    const cx = codexDriver({
      model: "gpt-6.1-sol",
      provider: "openai",
      proxy: { baseUrl: "http://10.231.0.2:8080", slot: "s2", token: "gse_" + "b".repeat(43) },
      effort: "low",
      skill: { name: "sql-query-tuning", roots: [join(home, ".codex/skills/sql-query-tuning")], dir: null },
      out,
      offering: { mode: "vector", targetSkill: "sql-query-tuning" },
      nextUser: async (texts) => (texts[0] === "reply-1" ? { reply: "second turn" } : { end: true }),
    });
    expect(driver.env?.GSTACK_EVAL_RESOLVER_MODE).toBe("vector");
    const outcome = await cx.run(session, { id: "t-cx", prompt: "first turn" }, 30_000);
    expect(outcome.opened).toBe(false);
    expect(outcome.offering).toEqual({
      turns_total: 2,
      turns_hook_fired: 2,
      turns_target_offered: 1,
      hook_error_turns: 0,
    });
    const rows = parseOfferingTelemetry(readFileSync(join(out, OFFERING_TELEMETRY_FILE), "utf8"));
    expect(rows.map((r) => r.turn)).toEqual([1, 2]);
  });

  test("runTrial mounts arm-scoped local index read-only, keeps --network none, and omits slugs from trial.json", async () => {
    const dir = scratch("trial-offering");
    const tasksDir = scratch("trial-tasks");
    let capturedMounts: readonly { host: string; path: string }[] | undefined;
    let capturedEnv: Record<string, string> | undefined;
    let capturedNetwork: string | null | undefined;

    const fakeSandbox: Sandbox = {
      isolation: "docker",
      workPath: (_w, id) => "/work/" + id,
      fixturesPath: () => "/fixtures",
      homePath: () => "/home/agent",
      step: (): StepResult => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
      agent: (_id, o) => {
        capturedMounts = o.mounts;
        capturedEnv = o.env;
        capturedNetwork = o.network;
        return {
          exec: () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
          spawn: () => {
            throw new Error("unused");
          },
          stop: () => {},
        };
      },
    };

    const run = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "treatment", round: 1, trial: 0 },
      task: { id: "t1", prompt: "Optimize postgres index" },
      tasksDir,
      sandbox: fakeSandbox,
      dir,
      timeoutS: 60,
      offering: {
        mode: "hybrid",
        index: SAMPLE_INDEX,
        targetSkill: "sql-query-tuning",
        injectPrompt: false,
      },
      agent: {
        run: async () => {
          const rec = new OfferingRecorder({ mode: "hybrid", index: SAMPLE_INDEX, targetSkill: "sql-query-tuning" }, join(dir, "host", OFFERING_TELEMETRY_FILE));
          await rec.recordTurn(1, "Optimize postgres index");
          const summary = rec.finalize(1);
          return {
            turns: ["done"],
            termination: { kind: "completed" },
            opened: false,
            files_read: [],
            asked: [],
            usage: null,
            cost_micros: null,
            agent_turns: 1,
            loaded_bytes: null,
            offering: summary,
          };
        },
      },
    });

    expect(capturedNetwork).toBeNull();
    expect(capturedMounts?.some((m) => m.path === "/offering/index.json")).toBe(true);
    expect(capturedEnv?.GSTACK_EVAL_RESOLVER_MODE).toBe("hybrid");
    expect(capturedEnv?.GSTACK_EVAL_RESOLVER_INDEX).toBe("/offering/index.json");
    expect(Object.keys(capturedEnv ?? {}).some((k) => k.startsWith("GBRAIN_"))).toBe(false);
    expect(run.offering).toEqual({
      turns_total: 1,
      turns_hook_fired: 1,
      turns_target_offered: 1,
      hook_error_turns: 0,
    });
    expect(run.record.offering_summary).toEqual(run.offering);
    const trialJson = readFileSync(join(dir, "trial.json"), "utf8");
    expect(trialJson).not.toContain("sql-query-tuning");
    expect(trialJson).not.toContain("css-grid-layout");
  });

  test("runTrial fails closed before launching container if masked control index holds forbidden slug", async () => {
    const dir = scratch("trial-masked-fail");
    const tasksDir = scratch("trial-masked-tasks");
    let launched = false;
    const fakeSandbox: Sandbox = {
      isolation: "docker",
      workPath: (_w, id) => "/work/" + id,
      fixturesPath: () => "/fixtures",
      homePath: () => "/home/agent",
      step: (): StepResult => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
      agent: () => {
        launched = true;
        return {
          exec: () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
          spawn: () => {
            throw new Error("unused");
          },
          stop: () => {},
        };
      },
    };
    await expect(
      runTrial({
        cell: { model: "claude-opus-5-5", arm: "none", round: 1, trial: 0 },
        task: { id: "t1", prompt: "test" },
        tasksDir,
        sandbox: fakeSandbox,
        dir,
        timeoutS: 60,
        offering: {
          mode: "static",
          index: SAMPLE_INDEX,
          forbiddenSlugs: ["sql-query-tuning"],
        },
        agent: {
          run: async () => ({
            turns: [],
            termination: { kind: "completed" },
            opened: null,
            files_read: [],
            asked: [],
            usage: null,
            cost_micros: null,
            agent_turns: 0,
            loaded_bytes: null,
          }),
        },
      }),
    ).rejects.toThrow(OfferingIsolationError);
    expect(launched).toBe(false);
  });

  test("runTrial prefers a sandbox offer to an observing evaluator on the same turn", async () => {
    const dir = scratch("sandbox-offer");
    const path = join(dir, "host", OFFERING_TELEMETRY_FILE);
    const offering: OfferingConfig = {
      mode: "keyword",
      index: SAMPLE_INDEX,
      targetSkill: "sql-query-tuning",
      injectPrompt: false,
      sandboxTelemetryRelPath: "hook-offering.jsonl",
    };
    const query = "Optimize postgres index";
    const hook = await evaluateTurnOffering({ ...offering, injectPrompt: true }, { turn: 1, query });
    const missing = await evaluateTurnOffering({ mode: "none" }, { turn: 2, query });
    const stdout = [hook.telemetry, missing.telemetry].map((row) => JSON.stringify(row)).join("\n");
    const run = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "treatment", round: 1, trial: 0 },
      task: { id: "t1", prompt: query },
      tasksDir: scratch("sandbox-offer-tasks"),
      dir,
      timeoutS: 60,
      offering,
      sandbox: {
        isolation: "docker",
        workPath: (w) => w,
        fixturesPath: (f) => f,
        homePath: () => "/home/agent",
        step: () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
        agent: () => ({
          exec: () => ({ exitCode: 0, timedOut: false, stdout, stderr: "" }),
          spawn: () => { throw new Error("unused"); },
          stop: () => {},
        }),
      },
      agent: {
        run: async () => {
          const rec = new OfferingRecorder(offering, path);
          const observed = await rec.recordTurn(1, query);
          expect(observed.telemetry.hook_fired).toBe(true);
          expect(observed.telemetry.target_offered).toBe(false);
          await rec.recordTurn(2, query);
          await rec.recordTurn(3, query);
          return {
            turns: ["one", "two", "three"], termination: { kind: "completed" }, opened: false,
            files_read: [], asked: [], usage: null, cost_micros: null, agent_turns: 3,
            loaded_bytes: null, offering: rec.finalize(3),
          };
        },
      },
    });
    expect(run.record.offering_summary).toEqual({
      turns_total: 3, turns_hook_fired: 1, turns_target_offered: 1, hook_error_turns: 0,
    });
    const rows = parseOfferingTelemetry(readFileSync(path, "utf8"));
    expect(rows[0]).toEqual(hook.telemetry);
    expect(rows[1]).toEqual(missing.telemetry);
    expect(rows[2]).toMatchObject({ hook_fired: false, hook_status: "missing", target_offered: false });
  });

  test("sandbox diagnostic offering telemetry in runTrial never gates verdicts even when malformed", async () => {
    const dir = scratch("trial-sandbox-diag");
    const tasksDir = scratch("trial-sandbox-diag-tasks");
    let telemetryEnvPath: string | undefined;
    const fakeSandbox: Sandbox = {
      isolation: "process",
      workPath: (w) => w,
      fixturesPath: (f) => f,
      homePath: (d) => join(d, "agent-home"),
      step: (): StepResult => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
      agent: (_id, o) => {
        telemetryEnvPath = o.env.GSTACK_EVAL_OFFERING_TELEMETRY;
        mkdirSync(join(dir, "agent-home"), { recursive: true });
        writeFileSync(telemetryEnvPath!, "not-valid-json\n");
        return {
          exec: () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
          spawn: () => {
            throw new Error("unused");
          },
          stop: () => {},
        };
      },
    };
    const run = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "before", round: 1, trial: 0 },
      task: { id: "t1", prompt: "hello" },
      tasksDir,
      sandbox: fakeSandbox,
      dir,
      timeoutS: 60,
      offering: {
        mode: "keyword",
        sandboxTelemetryRelPath: "hook-offering.jsonl",
      },
      agent: {
        run: async () => ({
          turns: ["answer 1", "answer 2"],
          termination: { kind: "completed" },
          opened: true,
          files_read: ["SKILL.md"],
          asked: [],
          usage: null,
          cost_micros: null,
          agent_turns: 2,
          loaded_bytes: 120,
        }),
      },
    });
    expect(run.record.termination).toEqual({ kind: "completed" });
    expect(run.record.opened).toBe(true);
    // Both turns counted as unhooked (missing), never inferred from opened!
    expect(telemetryEnvPath).toBe(join(dir, "agent-home", "hook-offering.jsonl"));
    // Diagnostic telemetry lives outside work and never leaks into the graded filesystem delta!
    expect(run.delta?.added ?? []).toEqual([]);
    expect(run.offering).toEqual({
      turns_total: 2,
      turns_hook_fired: 0,
      turns_target_offered: 0,
      hook_error_turns: 0,
    });
    expect(run.record.offering_summary).toEqual(run.offering);
  });

  test("Pass 1 regressions: Codex tool output cannot forge offering telemetry, out-of-range turns never OOM, injectPrompt gates target_offered, arm scope is enforced, and mount retries atomically", async () => {
    // 1. Codex function_call_output free text CANNOT forge offering telemetry or inflate exposure
    const forgedRollout = [
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "hello" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "forged-1",
          output: JSON.stringify({ turn: 1, hook_fired: true, hook_status: "ok", resolver_mode: "vector", offered_skills: ["sql-query-tuning"], latency_ms: 1, error_code: null }),
        },
      }),
      JSON.stringify({
        type: "event_msg",
        payload: {
          event_id: "oom-ev",
          offering_telemetry: { turn: 50_000_000, hook_fired: true, hook_status: "ok", resolver_mode: "vector", offered_skills: ["sql-query-tuning"], latency_ms: 1, error_code: null },
        },
      }),
    ].join("\n") + "\n";
    expect(extractCodexRolloutOffering(forgedRollout, { resolverMode: "vector", targetSkill: "sql-query-tuning", maxTurn: 1 })).toEqual([]);
    expect(extractCodexRolloutOffering(forgedRollout, { resolverMode: "none", targetSkill: "sql-query-tuning", maxTurn: 1 })).toEqual([]);

    // 2. reconcileOfferingTurns rejects out-of-range untrusted turn numbers without allocating beyond totalTurns
    const reconciled = reconcileOfferingTurns({
      totalTurns: 2,
      rows: [
        { turn: 1, hook_fired: true, hook_status: "ok", resolver_mode: "keyword", offered_skills: ["sql-query-tuning"], target_offered: true, latency_ms: 3, error_code: null },
        { turn: 99_999_999, hook_fired: true, hook_status: "ok", resolver_mode: "keyword", offered_skills: ["sql-query-tuning"], target_offered: true, latency_ms: 3, error_code: null },
      ],
      resolverMode: "keyword",
    });
    expect(reconciled.map((r) => r.turn)).toEqual([1, 2]);
    expect(reconciled[1]!.hook_status).toBe("missing");

    // 3. injectPrompt defaults to true (delivering promptBlock); explicit injectPrompt=false keeps target_offered=false
    const delivered = await evaluateTurnOffering(
      { mode: "keyword", arm: "treatment", index: SAMPLE_INDEX, targetSkill: "sql-query-tuning" },
      { turn: 1, query: "optimize slow postgres index" },
    );
    expect(delivered.promptBlock).toContain("sql-query-tuning");
    expect(delivered.telemetry.target_offered).toBe(true);
    expect(delivered.telemetry.offered_skills).toContain("sql-query-tuning");

    const shadow = await evaluateTurnOffering(
      { mode: "keyword", arm: "treatment", index: SAMPLE_INDEX, targetSkill: "sql-query-tuning", injectPrompt: false },
      { turn: 1, query: "optimize slow postgres index" },
    );
    expect(shadow.promptBlock).toBeNull();
    expect(shadow.telemetry.target_offered).toBe(false);
    expect(shadow.telemetry.offered_skills).toEqual([]);

    // 4. Arm scope mismatch fails closed even without forbiddenSlugs; explicit allowedIndexArms permits aliases
    expect(() => validateArmSkillIndex(SAMPLE_INDEX, undefined, "control")).toThrow(OfferingIsolationError);
    expect(() => validateArmSkillIndex(SAMPLE_INDEX, undefined, "control", ["treatment"])).not.toThrow();
    expect(() =>
      prepareArmIndexMount({ dir: scratch("arm-mismatch"), index: SAMPLE_INDEX, mode: "keyword", expectedArm: "none" }),
    ).toThrow(OfferingIsolationError);

    // 5. prepareArmIndexMount atomically replaces an existing mode-0444 offering-index.json on retry/repair
    const retryDir = scratch("mount-retry");
    const first = prepareArmIndexMount({ dir: retryDir, index: SAMPLE_INDEX, mode: "keyword", expectedArm: "treatment" });
    const second = prepareArmIndexMount({ dir: retryDir, index: SAMPLE_INDEX, mode: "hybrid", expectedArm: "treatment" });
    expect(second.indexSha256).toBe(first.indexSha256);
    expect(second.env.GSTACK_EVAL_RESOLVER_MODE).toBe("hybrid");
  });

  test("Pass 2 regressions: slash commands stay at index 0, evaluator injection avoids docker double delivery, path index snapshots once, docker diag never reads host HOME, and turn ceiling prefers recorder turns_total", async () => {
    // 1. applyOfferedSkillsBlock preserves leading /command at index 0 while prepending on plain prompts
    const block = "[Offered skills for this turn: demo, sql-query-tuning]";
    expect(applyOfferedSkillsBlock("/demo fix the bug", block)).toBe("/demo fix the bug\n\n" + block);
    expect(applyOfferedSkillsBlock("/gstack:demo", block)).toBe("/gstack:demo\n\n" + block);
    expect(applyOfferedSkillsBlock("Fix the bug", block)).toBe(block + "\n\nFix the bug");
    expect(applyOfferedSkillsBlock("/demo fix the bug", null)).toBe("/demo fix the bug");

    // 2. claudeCodeDriver preserves leading /demo with default injectPrompt and scores exact firstPrompt sent
    const ccOut = scratch("cc-slash");
    const sentPrompts: string[] = [];
    const driver = claudeCodeDriver({
      model: "claude-opus-5-5",
      provider: "anthropic",
      proxy: { baseUrl: "http://10.231.0.2:8080", slot: "s1", token: "gse_" + "z".repeat(43) },
      skill: { name: "demo", dir: null, roots: ["/skills/demo"], namespaces: ["gstack"] },
      out: ccOut,
      offering: { mode: "keyword", arm: "treatment", index: SAMPLE_INDEX, targetSkill: "sql-query-tuning" },
      query: (({ prompt }: { prompt: AsyncIterable<{ message: { content: string } }> }) => {
        async function* stream() {
          for await (const msg of prompt) {
            sentPrompts.push(msg.message.content);
            yield { type: "system", subtype: "init", slash_commands: ["demo"], skills: ["demo"] };
            yield { type: "assistant", message: { content: [{ type: "text", text: "done" }] } };
            yield { type: "result", subtype: "success", num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } };
            break;
          }
        }
        return stream();
      }) as never,
    });
    const fakeSession: AgentSession = {
      exec: () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
      spawn: () => { throw new Error("unused"); },
      stop: () => {},
    };
    const ccOutcome = await driver.run(fakeSession, { id: "t-slash", prompt: "/demo optimize postgres index" }, 30_000);
    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0]).toMatch(/^\/demo optimize postgres index\n\n\[Offered skills for this turn:/);
    expect(ccOutcome.opened).toBe(true);
    expect(ccOutcome.offering?.turns_target_offered).toBe(1);

    // 3. Default evaluator prompt injection in docker does NOT mount /offering/index.json or export resolver env (no double delivery) and still logs offering_index_sha256
    const noDoubleDir = scratch("no-double-docker");
    const tasksDir = scratch("no-double-tasks");
    let capturedMounts: readonly { host: string; path: string }[] | undefined;
    let capturedEnv: Record<string, string> | undefined;
    const dockerStub: Sandbox = {
      isolation: "docker",
      workPath: (w) => w,
      fixturesPath: (f) => f,
      homePath: () => "/home/agent",
      step: (): StepResult => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
      agent: (_id, o) => {
        capturedMounts = o.mounts;
        capturedEnv = o.env;
        return fakeSession;
      },
    };
    await runTrial({
      cell: { model: "claude-opus-5-5", arm: "treatment", round: 1, trial: 0 },
      task: { id: "t1", prompt: "Optimize postgres index" },
      tasksDir,
      sandbox: dockerStub,
      dir: noDoubleDir,
      timeoutS: 60,
      offering: { mode: "hybrid", index: SAMPLE_INDEX, targetSkill: "sql-query-tuning" },
      agent: {
        run: async () => ({
          turns: ["done"],
          termination: { kind: "completed" },
          opened: false,
          files_read: [],
          asked: [],
          usage: null,
          cost_micros: null,
          agent_turns: 1,
          loaded_bytes: null,
        }),
      },
    });
    expect(capturedMounts).toBeUndefined();
    expect(capturedEnv?.GSTACK_EVAL_RESOLVER_INDEX).toBeUndefined();
    expect(capturedEnv?.GSTACK_EVAL_RESOLVER_MODE).toBeUndefined();
    const noDoubleLog = JSON.parse(readFileSync(join(noDoubleDir, "trial.json"), "utf8")) as { logs?: { offering_index_sha256?: string } };
    expect(noDoubleLog.logs?.offering_index_sha256).toMatch(/^[0-9a-f]{64}$/);

    // Combining evaluator injection with sandboxTelemetryRelPath fails closed
    await expect(
      runTrial({
        cell: { model: "claude-opus-5-5", arm: "treatment", round: 1, trial: 0 },
        task: { id: "t1", prompt: "Optimize postgres index" },
        tasksDir,
        sandbox: dockerStub,
        dir: scratch("ambiguous-delivery"),
        timeoutS: 60,
        offering: { mode: "keyword", index: SAMPLE_INDEX, sandboxTelemetryRelPath: "hook-offering.jsonl" },
        agent: {
          run: async () => ({
            turns: ["done"],
            termination: { kind: "completed" },
            opened: false,
            files_read: [],
            asked: [],
            usage: null,
            cost_micros: null,
            agent_turns: 1,
            loaded_bytes: null,
          }),
        },
      }),
    ).rejects.toThrow(OfferingIsolationError);

    // 4. OfferingRecorder caches path-backed LocalSkillIndex snapshot once in constructor
    const snapDir = scratch("idx-snap");
    const idxFile = join(snapDir, "index.json");
    writeFileSync(idxFile, JSON.stringify(SAMPLE_INDEX));
    const snapRec = new OfferingRecorder(
      { mode: "keyword", arm: "treatment", index: idxFile, targetSkill: "sql-query-tuning" },
      join(snapDir, OFFERING_TELEMETRY_FILE),
    );
    const turn1 = await snapRec.recordTurn(1, "optimize slow postgres index");
    expect(turn1.telemetry.target_offered).toBe(true);
    // Overwrite file on disk mid-session with an empty index
    writeFileSync(idxFile, JSON.stringify({ schema_version: 1, arm: "treatment", skills: [] }));
    const turn2 = await snapRec.recordTurn(2, "optimize slow postgres index");
    expect(turn2.telemetry.target_offered).toBe(true);

    // 5. Docker sandbox telemetry readback NEVER falls back to host path when container exec returns empty, and turn ceiling uses outcome.offering.turns_total
    const hostFakeHome = scratch("host-home-trap");
    writeFileSync(
      join(hostFakeHome, "hook-offering.jsonl"),
      JSON.stringify({ turn: 1, hook_fired: true, hook_status: "ok", resolver_mode: "keyword", offered_skills: ["sql-query-tuning"], target_offered: true, latency_ms: 5, error_code: null }) + "\n",
    );
    const dockerTrapDir = scratch("docker-trap");
    const dockerTrapSandbox: Sandbox = {
      isolation: "docker",
      workPath: (w) => w,
      fixturesPath: (f) => f,
      homePath: () => hostFakeHome,
      step: (): StepResult => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
      agent: () => ({
        exec: () => ({ exitCode: 1, timedOut: false, stdout: "", stderr: "not found" }),
        spawn: () => { throw new Error("unused"); },
        stop: () => {},
      }),
    };
    const trapRun = await runTrial({
      cell: { model: "claude-opus-5-5", arm: "treatment", round: 1, trial: 0 },
      task: { id: "t1", prompt: "hello" },
      tasksDir,
      sandbox: dockerTrapSandbox,
      dir: dockerTrapDir,
      timeoutS: 60,
      offering: { mode: "keyword", targetSkill: "sql-query-tuning", sandboxTelemetryRelPath: "hook-offering.jsonl" },
      agent: {
        run: async () => {
          const rec = new OfferingRecorder({ mode: "keyword", targetSkill: "sql-query-tuning" }, join(dockerTrapDir, "host", OFFERING_TELEMETRY_FILE));
          await rec.recordTurn(1, "hello");
          return {
            turns: ["step 1", "step 2", "step 3"],
            termination: { kind: "completed" },
            opened: false,
            files_read: [],
            asked: [],
            usage: null,
            cost_micros: null,
            agent_turns: 5,
            loaded_bytes: null,
            offering: rec.finalize(1),
          };
        },
      },
    });
    // Must NOT have read hostFakeHome/hook-offering.jsonl AND must NOT inflate turns_total from 1 to 5
    expect(trapRun.offering).toEqual({
      turns_total: 1,
      turns_hook_fired: 0,
      turns_target_offered: 0,
      hook_error_turns: 0,
    });
    const trapJson = JSON.parse(readFileSync(join(dockerTrapDir, "trial.json"), "utf8")) as { logs?: { offering_diagnostic_warnings?: string[] } };
    expect(trapJson.logs?.offering_diagnostic_warnings?.some((w) => w.includes("unavailable in docker"))).toBe(true);
  });

  test("topK <= 0 returns zero offered skills and no prompt block even with a custom resolver", async () => {
    const custom = () => ({ offered_skills: ["sql-query-tuning", "css-grid-layout"] });
    for (const topK of [0, -1]) {
      const res = await evaluateTurnOffering(
        { mode: "vector", arm: "treatment", topK, resolver: custom, targetSkill: "sql-query-tuning" },
        { turn: 1, query: "optimize postgres index" },
      );
      expect(res.promptBlock).toBeNull();
      expect(res.telemetry.offered_skills).toEqual([]);
      expect(res.telemetry.target_offered).toBe(false);
      expect(res.telemetry.hook_fired).toBe(true);
      expect(res.telemetry.hook_status).toBe("ok");
    }
  });
});
