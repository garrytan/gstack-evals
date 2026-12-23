import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../src/cli.ts";
import { chatPrice } from "../../src/runner/pricing/prices.ts";
import { DEFAULT_POLICY, familyOf, loadPolicy, modelProblem, ROLES, type LoadedPolicy } from "../../src/skill-eval/cli/policy.ts";
import { TMP } from "./helpers.ts";

const load = (path: string): LoadedPolicy => {
  const p = loadPolicy(path);
  if ("problem" in p) throw new Error(p.problem);
  return p;
};
const def = load(DEFAULT_POLICY);
const subject = (p: LoadedPolicy, model: string, smoke = false) => modelProblem(p, model, "subject", { smoke });
const judge = (p: LoadedPolicy, model: string) => modelProblem(p, model, "judge", { smoke: false });

function custom(name: string, models: Record<string, unknown>): LoadedPolicy {
  const path = join(TMP, name + ".json");
  writeFileSync(path, JSON.stringify({ ...def.policy, name, source: "a test policy", models }));
  return load(path);
}

describe("the default model policy", () => {
  // Value: protects=Garry's last 2026-10-29 ruling: the default refuses Sonnet 5.5 in no role the other current models hold; fails_when=the default refuses Sonnet as a subject, judge or adjudicator; why_new=the ruling replaced the subject-only rule; seam=policy/models.json; no_claim=which judge a preregistration picks
  test("it allows Sonnet 5.5 as a subject, judge and adjudicator", () => {
    expect(subject(def, "claude-sonnet-5-5")).toBeNull();
    expect(judge(def, "claude-sonnet-5-5")).toBeNull();
    expect(modelProblem(def, "claude-sonnet-5-5", "adjudicator", { smoke: false })).toBeNull();
    expect(def.policy.models["claude-sonnet-5-5"]!.roles).toEqual(def.policy.models["claude-opus-5-5"]!.roles);
  });

  // Value: protects=CREW.md's other model rules in the default: newest generation only, never gpt-5.4-mini, Fable only in smoke; fails_when=an older generation, gpt-5.4-mini or a non-smoke Fable passes; why_new=new; seam=none; no_claim=none beyond protects
  test("it refuses older generations, gpt-5.4-mini, and Fable outside smoke runs", () => {
    expect(subject(def, "claude-opus-5")).toContain("not in the policy");
    expect(subject(def, "claude-sonnet-4-6")).toContain("not in the policy");
    expect(subject(def, "gpt-5.4-mini")).toContain("Never gpt-5.4-mini");
    expect(judge(def, "gpt-5.4-mini")).toContain("Never gpt-5.4-mini");
    expect(subject(def, "claude-fable-5-1")).toContain("only in smoke runs");
    expect(subject(def, "claude-fable-5-1", true)).toBeNull();
    for (const m of ["claude-opus-5-5", "claude-haiku-5-5", "gpt-6-astra", "gpt-6.1-sol", "gpt-6-luna"]) expect(subject(def, m)).toBeNull();
    for (const m of ["claude-opus-5-5", "gpt-6.1-sol"]) expect(judge(def, m)).toBeNull();
  });

  // Value: protects=particle-1 is a subject (GST-225) that passes now the proxy routes and prices OpenRouter (GST-227), and a model the proxy cannot route is still refused; fails_when=particle-1 is refused or missing, or an unroutable OpenRouter row passes; why_new=the proxy's OpenRouter route landed in #50; seam=routable() in the metering proxy; no_claim=what particle-1 scores
  test("it lists particle-1 as a subject, allowed now the metering proxy routes OpenRouter", () => {
    expect(def.policy.models["particle-ai/particle-1"]).toEqual({ provider: "openrouter", roles: ["subject"] });
    expect(subject(def, "particle-ai/particle-1")).toBeNull();
    const unrouted = custom("unrouted", { ...def.policy.models, "someone/unpriced-model": { provider: "openrouter", roles: ["subject"] } });
    expect(subject(unrouted, "someone/unpriced-model")).toBe("someone/unpriced-model as a model under test: the metering proxy has no route or no price row for openrouter:someone/unpriced-model, so its spend could not be held against a cap");
  });

  // Value: protects=DeepSeek V4.1 Flash, particle-1's base and a fixed ladder rung (CREW.md), is listed beside it as a subject and passes the same way; fails_when=the row is missing or refused; why_new=GSTA-28's note on GST-227; seam=routable() in the metering proxy; no_claim=what it scores
  test("it lists DeepSeek V4.1 Flash beside particle-1, allowed the same way", () => {
    expect(def.policy.models["deepseek/deepseek-v4.1-flash-1017"]).toEqual({ provider: "openrouter", roles: ["subject"] });
    expect(subject(def, "deepseek/deepseek-v4.1-flash-1017")).toBeNull();
  });

  // Value: protects=Gemini 4 Neon and current-generation frontier models are first-class policy entries with non-Google default judges for Neon and smoke gating on Fable 5.2; fails_when=Neon or a current-generation model is missing, unroutable, or gets a Google default judge; why_new=adding Gemini 4 Neon and updating stale policy rows to current pricing; seam=policy/models.json, modelProblem and familyOf; no_claim=live provider availability
  test("it lists Gemini 4 Neon and current-generation frontier models with non-Google defaults for Neon", () => {
    for (const id of ["google/gemini-4-neon", "google/gemini-4-carbon", "x-ai/grok-4.7"]) {
      expect(def.policy.models[id]).toEqual({ provider: "openrouter", roles: ["subject", "judge", "adjudicator"] });
      for (const role of ["subject", "judge", "adjudicator"] as const) expect(modelProblem(def, id, role, { smoke: false })).toBeNull();
      expect(modelProblem(def, id, "usersim", { smoke: false })).toContain("allows it only as subject, judge, adjudicator");
    }
    for (const id of ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra"]) {
      expect(def.policy.models[id]).toEqual({ provider: "openai", roles: ["subject", "judge", "adjudicator"] });
      for (const role of ["subject", "judge", "adjudicator"] as const) expect(modelProblem(def, id, role, { smoke: false })).toBeNull();
    }
    expect(def.policy.models["claude-fable-5-2"]).toEqual({ provider: "anthropic", roles: ["subject"], smoke_only: true });
    expect(subject(def, "claude-fable-5-2")).toContain("only in smoke runs");
    expect(subject(def, "claude-fable-5-2", true)).toBeNull();
    expect(familyOf(def, def.policy.defaults.judge.openrouter)).not.toBe("google");
    expect(familyOf(def, def.policy.defaults.adjudicator.openrouter)).not.toBe("google");
  });

  // Value: protects=active frontier subjects Opus 5.5 + Gemini 4 Neon (+ particle-1) have cross-family judges in policy/models.json while keeping backward-compatible policy defaults and file digest intact for existing locks and caches; fails_when=Neon or Opus loses cross-family judging, a Google judge is default for Neon, or policy defaults change unexpectedly; why_new=replacing GPT-6.2 Sol with Gemini 4 Neon across active eval defaults without breaking policy-hash locks; seam=policy/models.json, modelProblem and familyOf; no_claim=live provider routing
  test("supports Opus 5.5 and Gemini 4 Neon as primary frontier subjects with cross-family judging and backward-compatible defaults", () => {
    expect(def.policy.defaults.judge).toEqual({ anthropic: "gpt-6.3-astra", openai: "claude-opus-5-6", openrouter: "claude-opus-5-6" });
    expect(def.policy.defaults.adjudicator).toEqual({ anthropic: "gpt-6.3-astra", openai: "claude-opus-5-6", openrouter: "claude-opus-5-6" });
    expect(subject(def, "particle-ai/particle-1")).toBeNull();

    // Gemini 4 Neon as primary subject judged by non-Google frontier judges (Opus 5.5 default, GPT-6.3 Astra, retained GPT-6.2 Astra, or Grok 4.7).
    expect(subject(def, "google/gemini-4-neon")).toBeNull();
    for (const j of ["claude-opus-5-5", "gpt-6.3-astra", "gpt-6.2-astra", "x-ai/grok-4.7"]) {
      expect(judge(def, j)).toBeNull();
      expect(familyOf(def, j)).not.toBe(familyOf(def, "google/gemini-4-neon"));
    }

    // Claude Opus 5.5 as primary subject judged by Gemini 4 Neon, GPT-6.3 Astra, or retained GPT-6.2 Astra.
    expect(subject(def, "claude-opus-5-5")).toBeNull();
    for (const j of ["google/gemini-4-neon", "gpt-6.3-astra", "gpt-6.2-astra"]) {
      expect(judge(def, j)).toBeNull();
      expect(familyOf(def, j)).not.toBe(familyOf(def, "claude-opus-5-5"));
    }
  });

  // Value: protects=familyOf resolves upstream lab families across OpenRouter so Google models share one family while distinct OpenRouter labs stay distinct; fails_when=Neon and Carbon map to different families or non-Google OpenRouter labs collapse into the same family as Google; why_new=OpenRouter now hosts multiple judge and subject labs; seam=familyOf in policy.ts; no_claim=provider routing
  test("familyOf resolves upstream lab families across direct and OpenRouter routes", () => {
    expect(familyOf(def, "claude-opus-5-5")).toBe("anthropic");
    expect(familyOf(def, "gpt-6.3-astra")).toBe("openai");
    expect(familyOf(def, "gpt-6.2-astra")).toBe("openai");
    expect(familyOf(def, "gpt-6.2-sol")).toBe("openai");
    expect(familyOf(def, "openai/gpt-6.1-sol")).toBe("openai");
    expect(familyOf(def, "google/gemini-4-neon")).toBe("google");
    expect(familyOf(def, "google/gemini-4-carbon")).toBe("google");
    expect(familyOf(def, "x-ai/grok-4.7")).toBe("x-ai");
    expect(familyOf(def, "particle-ai/particle-1")).toBe("particle-ai");
    expect(familyOf(def, "deepseek/deepseek-v4.1-flash-1017")).toBe("deepseek");
    expect(familyOf(def, "missing-model")).toBeNull();
    const alias = custom("alias", {
      ...def.policy.models,
      "xai/grok-4.7": { provider: "openrouter", roles: ["subject"] },
      "openrouter/google/gemini-4-neon": { provider: "openrouter", roles: ["subject"] },
    });
    expect(familyOf(alias, "xai/grok-4.7")).toBe("x-ai");
    expect(familyOf(alias, "openrouter/google/gemini-4-neon")).toBe("google");
  });

  // Value: protects=every model the default lets a run call can be held against a cap; fails_when=a row the policy allows has no price table row; why_new=new; seam=U3's price table; no_claim=prices are current
  test("every model it allows for any role has a price row, and its defaults are allowed", () => {
    for (const [id, m] of Object.entries(def.policy.models)) if (m.roles.length) expect([id, chatPrice(m.provider + ":" + id) !== undefined]).toEqual([id, true]);
    for (const role of ["judge", "adjudicator"] as const) for (const model of Object.values(def.policy.defaults[role])) expect(modelProblem(def, model, role, { smoke: false })).toBeNull();
    expect(modelProblem(def, def.policy.defaults.usersim, "usersim", { smoke: false })).toBeNull();
    expect(ROLES).toEqual(["subject", "judge", "adjudicator", "usersim"]);
  });
});

describe("a caller's own policy", () => {
  // Value: protects=Fable 5.1 runs as a capped rung only under a ledger item its policy row names (Garry approved B1 on 2026-10-31) and stays smoke_only everywhere else; fails_when=a lane whose prereg does not name the rung can run Fable as a subject; why_new=new; seam=modelProblem; no_claim=the lanes' own checks (preflight, review-units)
  test("a smoke_only model runs as a subject only in smoke runs or under a ledger item its rungs name", () => {
    const rung = custom("rung", { ...def.policy.models, "claude-fable-5-1": { ...def.policy.models["claude-fable-5-1"]!, rungs: ["planning-r1a"] } });
    const as = (p: LoadedPolicy, item: string | null) => modelProblem(p, "claude-fable-5-1", "subject", { smoke: false, item });
    expect(as(rung, "planning-r1a")).toBeNull();
    expect(as(rung, "stacks-r1")).toContain("only in smoke runs (--smoke) or as a capped rung of ledger item planning-r1a; ledger item stacks-r1 is not named");
    expect(as(rung, null)).toContain("only in smoke runs");
    expect(as(def, "planning-r1a")).toContain("ledger item planning-r1a is not named, so its prereg does not name this rung");
  });

  // Value: protects=--policy lets another project narrow or widen the subject list (brief item 1, GST-225); fails_when=a custom policy cannot drop a model or allow one the default refuses; why_new=new; seam=none; no_claim=preflight's use (tests/cli/preflight.test.ts)
  test("it can narrow or widen the subject list", () => {
    const narrow = custom("narrow", { "claude-opus-5-5": { provider: "anthropic", roles: ["subject", "judge", "adjudicator"] }, "gpt-6.1-sol": { provider: "openai", roles: ["judge", "adjudicator", "usersim"] }, "gpt-6-luna": { provider: "openai", roles: ["usersim"] } });
    expect(subject(narrow, "claude-haiku-5-5")).toContain("not in the policy");
    expect(subject(narrow, "claude-opus-5-5")).toBeNull();
    const wide = custom("wide", { ...def.policy.models, "gpt-5.5": { provider: "openai", roles: ["subject"] } });
    expect(subject(def, "gpt-5.5")).toContain("not in the policy");
    expect(subject(wide, "gpt-5.5")).toBeNull();
  });

  // Value: protects=the committed example for other projects loads with its own narrower ladder; fails_when=the example breaks the policy shape; why_new=new; seam=none; no_claim=none beyond protects
  test("policy/examples/gbrain.json loads, allows Sonnet as a subject and judges with Opus or gpt-6.1-sol", () => {
    const example = load(join(REPO_ROOT, "policy", "examples", "gbrain.json"));
    expect(subject(example, "claude-sonnet-5-5")).toBeNull();
    expect(judge(example, "claude-opus-5-5")).toBeNull();
    expect(subject(example, "claude-haiku-5-5")).toContain("not in the policy");
  });

  // Value: protects=a malformed policy is refused with the field that breaks it; fails_when=an unknown role, provider or key loads; why_new=new; seam=none; no_claim=none beyond protects
  test("a malformed policy is refused with the field that breaks it", () => {
    const bad = (name: string, v: unknown) => {
      const path = join(TMP, name + ".json");
      writeFileSync(path, typeof v === "string" ? v : JSON.stringify(v));
      const p = loadPolicy(path);
      return "problem" in p ? p.problem : "loaded";
    };
    expect(bad("not-json", "{")).toContain("not valid JSON");
    expect(bad("role", { ...def.policy, models: { x: { provider: "anthropic", roles: ["agent"] } } })).toContain("x: roles must be");
    expect(bad("provider", { ...def.policy, models: { x: { provider: "gemini", roles: [] } } })).toContain("x: provider must be");
    expect(bad("key", { ...def.policy, extra: 1 })).toContain("unknown key extra");
    expect(bad("defaults", { ...def.policy, defaults: { judge: { anthropic: "a" }, adjudicator: def.policy.defaults.adjudicator, usersim: "u" } })).toContain("defaults.judge must name a model");
    expect(loadPolicy(join(TMP, "missing.json"))).toMatchObject({ problem: expect.stringContaining("cannot read") });
  });
});
