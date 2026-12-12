import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { resolveCall, type Call } from "../../src/skill-eval/cli/call.ts";
import { skillEvalCommand } from "../../src/skill-eval/cli/skill-eval.ts";
import { allowanceMicros, JUDGE_ALLOWANCE, SESSION_ALLOWANCE, sessionAllowance } from "../../src/skill-eval/cli/dry-run.ts";
import { parseFlags, SKILL_EVAL_FLAGS, unbuiltFlags, type ParsedFlags } from "../../src/skill-eval/cli/flags.ts";
import { DEFAULT_POLICY, hasOutputCaps, loadPolicy, OUTPUT_CAP_DEFAULTS, outputCapsFor, type LoadedPolicy } from "../../src/skill-eval/cli/policy.ts";
import { JUDGE_MAX_OUTPUT_TOKENS } from "../../src/adapters/judge.ts";
import { DEFAULT_MAX_OUTPUT_TOKENS, MIN_SLOT_MAX_OUTPUT_TOKENS } from "../../src/runner/proxy/metering-proxy.ts";
import { tree } from "./helpers.ts";

const loose = tree({ "SKILL.md": "# demo\n\nNEVER guess.\n" });
const base = (model: string) => ["--arms", "before=" + loose + ",after=" + loose + ",none", "--tasks", join(loose, "tasks.json"), "--host", "claude", "--model", model];
const parsed = (argv: string[], env: Record<string, string> = {}): ParsedFlags => {
  const p = parseFlags(argv, SKILL_EVAL_FLAGS, env);
  if (typeof p === "string") throw new Error(p);
  return p;
};
const call = (argv: string[], env: Record<string, string> = {}) => resolveCall(parsed(argv, env), env, tree({ ".keep": "" }));
const ok = (argv: string[], env: Record<string, string> = {}): Call => {
  const c = call(argv, env);
  if ("code" in c) throw new Error(c.code + " " + c.message);
  return c;
};
const refused = (argv: string[], env: Record<string, string> = {}) => {
  const c = call(argv, env);
  return "code" in c ? c.code + " " + c.message : "ok";
};
const NEON = "google/gemini-4-neon";
const policy = loadPolicy(DEFAULT_POLICY) as LoadedPolicy;

describe("output cap defaults", () => {
  test("Neon runs under 28672 per request and 80000 per session; every other model under none", () => {
    expect(OUTPUT_CAP_DEFAULTS).toEqual({ [NEON]: { max_output_tokens: 28_672, session_output_cap: 80_000 } });
    expect(outputCapsFor(NEON)).toEqual({ max_output_tokens: 28_672, session_output_cap: 80_000 });
    for (const model of ["claude-opus-5-5", "gpt-6.2-sol", "particle-ai/particle-1", "google/gemini-4-carbon", "constructor", "__proto__"]) {
      expect([model, outputCapsFor(model), hasOutputCaps(outputCapsFor(model))]).toEqual([model, { max_output_tokens: null, session_output_cap: null }, false]);
    }
    expect(hasOutputCaps(outputCapsFor(NEON))).toBe(true);
  });

  test("the defaults live in code: the model policy file names no output cap", () => {
    expect(JSON.stringify(policy.policy)).not.toMatch(/output_cap|max_output_tokens|session_output/);
    expect(policy.sha256).toBe("56b8f132894a0c61f6c8753c75b78953abfa2cf85efc619ec3b99faf1b735fde");
  });

  test("a call's own value wins for every model, each cap on its own", () => {
    expect(outputCapsFor(NEON, { maxOutputTokens: 20_000 })).toEqual({ max_output_tokens: 20_000, session_output_cap: 80_000 });
    expect(outputCapsFor(NEON, { sessionOutputCap: 120_000 })).toEqual({ max_output_tokens: 28_672, session_output_cap: 120_000 });
    expect(outputCapsFor("claude-opus-5-5", { maxOutputTokens: 20_000, sessionOutputCap: 50_000 })).toEqual({ max_output_tokens: 20_000, session_output_cap: 50_000 });
    expect(outputCapsFor(NEON, { maxOutputTokens: null, sessionOutputCap: null })).toEqual(outputCapsFor(NEON));
  });
});

describe("the flags", () => {
  test("a call without them resolves as before, with no caps of its own and no stage", () => {
    const c = ok(base("claude-opus-5-5"));
    expect([c.maxOutputTokens, c.sessionOutputCap, c.stage]).toEqual([null, null, null]);
    expect(c.effective.map((s) => s.name).filter((n) => /cap|stage/.test(n))).toEqual(["spend cap"]);
  });

  test("a Neon call prints both defaults with their source, and a flag replaces the default", () => {
    const by = (c: Call) => Object.fromEntries(c.effective.map((s) => [s.name, s]));
    const plain = by(ok(base(NEON)));
    expect(plain["output cap"]).toEqual({ name: "output cap", value: "28672 per request of a google/gemini-4-neon session", source: "the default for google/gemini-4-neon; --max-output-tokens changes it" });
    expect(plain["session cap"]).toEqual({ name: "session cap", value: "80000 output and reasoning tokens per google/gemini-4-neon session", source: "the default for google/gemini-4-neon; --session-output-cap changes it" });
    const given = ok([...base(NEON), "--max-output-tokens", "20000", "--session-output-cap", "60000"]);
    expect([given.maxOutputTokens, given.sessionOutputCap]).toEqual([20_000, 60_000]);
    expect([by(given)["output cap"], by(given)["session cap"]]).toEqual([{ name: "output cap", value: "20000 per request of a google/gemini-4-neon session", source: "flag" }, { name: "session cap", value: "60000 output and reasoning tokens per google/gemini-4-neon session", source: "flag" }]);
    const opus = by(ok([...base("claude-opus-5-5"), "--session-output-cap", "50000"]));
    expect(["output cap" in opus, opus["session cap"]?.value]).toEqual([false, "50000 output and reasoning tokens per claude-opus-5-5 session"]);
  });

  test("--max-output-tokens under 16384 is refused: a smaller cap can leave a reasoning model no room to answer", () => {
    expect(MIN_SLOT_MAX_OUTPUT_TOKENS).toBe(16_384);
    expect(refused([...base(NEON), "--max-output-tokens", "16383"])).toStartWith("E_USAGE --max-output-tokens must be at least 16384");
    expect(refused([...base(NEON), "--max-output-tokens", "16384"])).toBe("ok");
    expect(typeof parseFlags([...base(NEON), "--max-output-tokens", "many"], SKILL_EVAL_FLAGS, {})).toBe("string");
    expect(typeof parseFlags([...base(NEON), "--session-output-cap", "1.5"], SKILL_EVAL_FLAGS, {})).toBe("string");
  });

  test("--stage names a stage of a line item's shared budget, from the flag or GSTACK_EVALS_STAGE, and needs the item", () => {
    const item = ["--item", "pilot-lane", "--spend-cap", "25"];
    expect(ok([...base("claude-opus-5-5"), ...item, "--stage", "smoke"]).stage).toBe("smoke");
    expect(ok([...base("claude-opus-5-5"), ...item], { GSTACK_EVALS_STAGE: "pilot" }).stage).toBe("pilot");
    expect(ok([...base("claude-opus-5-5"), ...item, "--stage", "smoke"], { GSTACK_EVALS_STAGE: "pilot" }).stage).toBe("smoke");
    expect(ok([...base("claude-opus-5-5"), ...item, "--stage", "smoke"]).effective.find((s) => s.name === "stage")).toEqual({ name: "stage", value: "smoke of the shared budget on line item pilot-lane", source: "flag" });
    expect(refused([...base("claude-opus-5-5"), "--stage", "smoke"])).toStartWith("E_USAGE --stage names a stage of a line item's shared budget; give the item with --item");
    for (const bad of ["Smoke", "a b", "a+b", "-x", "x".repeat(65)]) expect([bad, refused([...base("claude-opus-5-5"), ...item, "--stage", bad]).startsWith("E_USAGE --stage names a stage in lowercase")]).toEqual([bad, true]);
  });

  test("the offering and artifact flags are built, honor flags and env variables, and resolve cleanly", () => {
    const rows = Object.fromEntries(SKILL_EVAL_FLAGS.map((f) => [f.name, f]));
    expect(["--max-output-tokens", "--session-output-cap", "--stage"].map((n) => [rows[n]!.kind, rows[n]!.built, rows[n]!.owner])).toEqual([["int", true, "U3"], ["int", true, "U3"], ["string", true, "U4"]]);
    expect(rows["--resolver-mode"]).toMatchObject({ kind: "enum", values: ["vector", "keyword", "hybrid", "static", "none"], default: "static", built: true });
    expect(rows["--max-tool-output-bytes"]).toMatchObject({ kind: "int", env: "GSTACK_EVALS_MAX_TOOL_OUTPUT_BYTES", default: 262_144, built: true });
    expect(rows["--artifact-max-bytes"]).toMatchObject({ kind: "int", env: "GSTACK_EVALS_ARTIFACT_MAX_BYTES", default: null, built: true });
    expect(unbuiltFlags(parsed([...base(NEON), "--max-output-tokens", "20000", "--session-output-cap", "60000", "--item", "x", "--stage", "smoke", "--resolver-mode", "vector", "--max-tool-output-bytes", "1024", "--artifact-max-bytes", "8192"]))).toEqual([]);
    const fromFlags = ok([...base("claude-opus-5-5"), "--resolver-mode", "hybrid", "--max-tool-output-bytes", "4096", "--artifact-max-bytes", "1048576"]);
    expect([fromFlags.resolverMode, fromFlags.maxToolOutputBytes, fromFlags.artifactMaxBytes]).toEqual(["hybrid", 4096, 1_048_576]);
    expect(fromFlags.effective.find((s) => s.name === "resolver mode")).toEqual({ name: "resolver mode", value: "hybrid", source: "flag" });
    expect(fromFlags.effective.find((s) => s.name === "max tool output")).toEqual({ name: "max tool output", value: "4096 bytes per stored tool output blob", source: "flag" });
    expect(fromFlags.effective.find((s) => s.name === "artifact max")).toEqual({ name: "artifact max", value: "1048576 uncompressed bytes per trial", source: "flag" });
    const fromEnv = ok(base("claude-opus-5-5"), { GSTACK_EVALS_MAX_TOOL_OUTPUT_BYTES: "8192", GSTACK_EVALS_ARTIFACT_MAX_BYTES: "2097152" });
    expect([fromEnv.resolverMode, fromEnv.maxToolOutputBytes, fromEnv.artifactMaxBytes]).toEqual(["static", 8192, 2_097_152]);
    expect(fromEnv.effective.find((s) => s.name === "max tool output")?.source).toBe("GSTACK_EVALS_MAX_TOOL_OUTPUT_BYTES");
    expect(fromEnv.effective.find((s) => s.name === "artifact max")?.source).toBe("GSTACK_EVALS_ARTIFACT_MAX_BYTES");
    const override = ok([...base("claude-opus-5-5"), "--max-tool-output-bytes", "512"], { GSTACK_EVALS_MAX_TOOL_OUTPUT_BYTES: "8192" });
    expect(override.maxToolOutputBytes).toBe(512);
    expect(parseFlags([...base("claude-opus-5-5"), "--resolver-mode", "bogus"], SKILL_EVAL_FLAGS, {})).toContain("one of vector, keyword, hybrid, static, none");
    expect(parseFlags([...base("claude-opus-5-5"), "--max-tool-output-bytes", "0"], SKILL_EVAL_FLAGS, {})).toContain("positive whole number");
    expect(parseFlags([...base("claude-opus-5-5"), "--artifact-max-bytes", "-5"], SKILL_EVAL_FLAGS, {})).toContain("positive whole number");
    expect(refused([...base("claude-opus-5-5"), "--artifact-max-bytes", String(70 * 1024 * 1024)])).toContain("64 MiB");
  });

  test("standalone skillEvalCommand refuses vector, keyword and hybrid before spending, while static and none proceed", async () => {
    for (const mode of ["vector", "keyword", "hybrid"] as const) {
      const out: string[] = [];
      const err: string[] = [];
      const code = await skillEvalCommand(
        [...base("claude-opus-5-5"), "--resolver-mode", mode, "--dry-run"],
        { out: (s) => out.push(s), err: (s) => err.push(s) },
        {},
      );
      expect(code).toBe(2);
      expect(err.join("\n")).toContain("E_USAGE");
      expect(err.join("\n")).toContain("--resolver-mode " + mode);
      expect(out).toEqual([]);
    }
  });
});

describe("the session allowance under output caps", () => {
  test("a session with no cap, or a cap at or under 32k, keeps the allowance it had", () => {
    for (const caps of [outputCapsFor("claude-opus-5-5"), { max_output_tokens: 28_672, session_output_cap: null }, { max_output_tokens: null, session_output_cap: 32_000 }, { max_output_tokens: 16_384, session_output_cap: 20_000 }]) expect(sessionAllowance(caps)).toBe(SESSION_ALLOWANCE);
    expect(SESSION_ALLOWANCE).toEqual({ input: 1_600_000, output: 32_000 });
  });

  test("a higher session cap raises the output allowance to the cap plus one request's cap, so the allowance never stops a session before its output cap does", () => {
    expect(sessionAllowance(outputCapsFor(NEON))).toEqual({ input: 1_600_000, output: 80_000 + 28_672 });
    expect(sessionAllowance({ max_output_tokens: null, session_output_cap: 80_000 })).toEqual({ input: 1_600_000, output: 80_000 + DEFAULT_MAX_OUTPUT_TOKENS });
    // Neon at $3 input and $15 output per million tokens.
    expect(allowanceMicros({ policy }, NEON, sessionAllowance(outputCapsFor(NEON)))).toBe(1_600_000 * 3 + 108_672 * 15);
    expect(allowanceMicros({ policy }, NEON, SESSION_ALLOWANCE)).toBe(1_600_000 * 3 + 32_000 * 15);
  });

  test("the judge's first request and its one retry fit its output allowance together", () => {
    expect(JUDGE_MAX_OUTPUT_TOKENS).toBe(8192);
    expect(2 * JUDGE_MAX_OUTPUT_TOKENS).toBeLessThanOrEqual(JUDGE_ALLOWANCE.output);
    expect(2 * DEFAULT_MAX_OUTPUT_TOKENS).toBeGreaterThan(JUDGE_ALLOWANCE.output);
  });
});
