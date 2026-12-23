// Keyless tests for the panel's roster, blinding, random-byte labels and seeded orders (src/judge/roster.ts,
// src/judge/packets.ts), and the adapter's panel routes and judge cache key (src/adapters/judge.ts).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judgeCacheKey, judgeRequest, panelRequest, PANEL_ROUTES } from "../../src/adapters/judge.ts";
import { blindText, buildPackets, loadJudgeLabels, loadManifest, mintLabel, PanelError, REDACTED, shuffle, type PanelManifest } from "../../src/judge/packets.ts";
import { ASTRA_63_FROM, ASTRA_63_PANEL_ROSTER, capySubagentModel, LEGACY_PANEL_ROSTER, MIN_PANEL_FAMILIES, normalizeFamily, OPUS_56_FROM, PANEL_ALL_MODELS, PANEL_BACKUPS, PANEL_KNOWN_MODELS, PANEL_MODEL_ALIASES, PANEL_ROSTER, resolvePanelModelAlias, seatVoters, voterWeights, WEIGHTING_SCHEME } from "../../src/judge/roster.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "panel-"));
  dirs.push(d);
  return d;
};

describe("roster (amended R138)", () => {
  test("family-level judge exclusion plus automatic 4th-family backup seating guarantees >=3 distinct provider families", () => {
    expect([...PANEL_ROSTER]).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "openai/gpt-6.3-astra", "anthropic/claude-opus-5-6"]);
    expect([...ASTRA_63_PANEL_ROSTER]).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "openai/gpt-6.3-astra", "anthropic/claude-opus-5-5"]);
    expect([...LEGACY_PANEL_ROSTER]).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "openai/gpt-6.2-astra", "anthropic/claude-opus-5-5"]);
    expect(ASTRA_63_FROM).toBe("2026-12-11");
    expect(OPUS_56_FROM).toBe("2026-12-24");
    expect(PANEL_MODEL_ALIASES.astra).toBe("openai/gpt-6.3-astra");
    expect(resolvePanelModelAlias("astra")).toBe("openai/gpt-6.3-astra");
    expect(resolvePanelModelAlias("ASTRA")).toBe("openai/gpt-6.3-astra");
    expect(resolvePanelModelAlias("openai/gpt-6.2-astra")).toBe("openai/gpt-6.2-astra");
    expect(resolvePanelModelAlias("constructor")).toBe("constructor");
    expect(resolvePanelModelAlias("__proto__")).toBe("__proto__");
    expect([...PANEL_BACKUPS]).toEqual(["x-ai/grok-4.7", "deepseek/deepseek-v4-pro", "meta/muse-spark-1.3"]);
    expect(MIN_PANEL_FAMILIES).toBe(3);
    expect(PANEL_ALL_MODELS.some((m) => /fable/.test(m))).toBe(false);

    // Astra / Sol (openai): excludes OpenAI entirely, backfills x-ai/grok-4.7 -> 3 families (google 0.5+0.5, anthropic 1.0, x-ai 1.0).
    expect(seatVoters("openai/gpt-6.3-astra")).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "anthropic/claude-opus-5-6", "x-ai/grok-4.7"]);
    expect(seatVoters("openai/gpt-6.3-astra:high")).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "anthropic/claude-opus-5-6", "x-ai/grok-4.7"]);
    expect(seatVoters("openai/gpt-6.2-astra")).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "anthropic/claude-opus-5-6", "x-ai/grok-4.7"]);
    expect(seatVoters("openai/gpt-6.2-astra:high")).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "anthropic/claude-opus-5-6", "x-ai/grok-4.7"]);
    expect(seatVoters("openai/gpt-6.2-sol")).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "anthropic/claude-opus-5-6", "x-ai/grok-4.7"]);

    // Opus / Fable (anthropic): excludes Anthropic entirely, seats active openai/gpt-6.3-astra and backfills x-ai/grok-4.7 -> 3 families (google 0.5+0.5, openai 1.0, x-ai 1.0).
    expect(seatVoters("anthropic/claude-opus-5-6")).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "openai/gpt-6.3-astra", "x-ai/grok-4.7"]);
    expect(seatVoters("anthropic/claude-opus-5-5")).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "openai/gpt-6.3-astra", "x-ai/grok-4.7"]);
    expect(seatVoters("anthropic/claude-opus-5.5")).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "openai/gpt-6.3-astra", "x-ai/grok-4.7"]);
    expect(seatVoters("openrouter/anthropic/claude-opus-5-5-20261101")).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "openai/gpt-6.3-astra", "x-ai/grok-4.7"]);

    // Neon and Carbon (google): excludes Google ENTIRELY (never seats sibling Google model), seats active openai/gpt-6.3-astra + Opus + Grok -> 3 families.
    expect(seatVoters("google/gemini-4-neon")).toEqual(["openai/gpt-6.3-astra", "anthropic/claude-opus-5-6", "x-ai/grok-4.7"]);
    expect(seatVoters("google/gemini-4-carbon")).toEqual(["openai/gpt-6.3-astra", "anthropic/claude-opus-5-6", "x-ai/grok-4.7"]);
    expect(seatVoters("openrouter/google/gemini-4-neon-preview")).toEqual(["openai/gpt-6.3-astra", "anthropic/claude-opus-5-6", "x-ai/grok-4.7"]);

    // Grok (x-ai): core 4 already span 3 families (google, openai, anthropic), preserving Carbon and seating GPT-6.3 Astra.
    expect(seatVoters("x-ai/grok-4.7")).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "openai/gpt-6.3-astra", "anthropic/claude-opus-5-6"]);
    expect(seatVoters("xai/grok-4.7")).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "openai/gpt-6.3-astra", "anthropic/claude-opus-5-6"]);

    expect(() => seatVoters("gpt-6.3-astra")).toThrow("<lab>/<model>");
    expect(() => seatVoters("gpt-6.2-astra")).toThrow("<lab>/<model>");
    expect(() => seatVoters("openrouter/claude-opus-5-5")).toThrow("openrouter/<lab>/<model>");
    // Price-table ids and mistyped provider labs for known panel models must never seat the judge's own family.
    expect(() => seatVoters("openrouter:google/gemini-4-neon")).toThrow("openrouter/<lab>/<model>");
    expect(() => seatVoters("gooogle/gemini-4-neon")).toThrow("whose provider lab is google, not gooogle");
    expect(() => seatVoters("antropic/claude-opus-5-6")).toThrow("whose provider lab is anthropic, not antropic");
    expect(() => seatVoters("antropic/claude-opus-5-5")).toThrow("whose provider lab is anthropic, not antropic");
    expect(() => seatVoters("google/gpt-6.3-astra")).toThrow("whose provider lab is openai, not google");
    expect(() => seatVoters("google/gpt-6.2-astra")).toThrow("whose provider lab is openai, not google");
    // Pre-2026-12-01 frozen plans with no excludeFamilies preserve the pre-amendment core roster (with gpt-6.2-astra).
    expect(seatVoters("openai/gpt-6.2-astra", { frozen: "2026-11-30" })).toEqual([
      "google/gemini-4-neon",
      "google/gemini-4-carbon",
      "anthropic/claude-opus-5-5",
    ]);
    expect(seatVoters("anthropic/claude-opus-5-5", { frozen: "2026-11-30" })).toEqual([
      "google/gemini-4-neon",
      "google/gemini-4-carbon",
      "openai/gpt-6.2-astra",
    ]);
    // Plans/receipts dated 2026-12-01..2026-12-10 retain gpt-6.2-astra; 2026-12-11+ seat gpt-6.3-astra.
    expect(seatVoters("google/gemini-4-neon", { frozen: "2026-12-01" })).toEqual(["openai/gpt-6.2-astra", "anthropic/claude-opus-5-5", "x-ai/grok-4.7"]);
    expect(seatVoters("google/gemini-4-neon", { rosterDate: "2026-12-10" })).toEqual(["openai/gpt-6.2-astra", "anthropic/claude-opus-5-5", "x-ai/grok-4.7"]);
    expect(seatVoters("google/gemini-4-neon", { frozen: "2026-12-11" })).toEqual(["openai/gpt-6.3-astra", "anthropic/claude-opus-5-5", "x-ai/grok-4.7"]);
    // Plans and receipts dated before 2026-12-24 retain claude-opus-5-5; from that day claude-opus-5-6 sits.
    expect(seatVoters("google/gemini-4-neon", { rosterDate: "2026-12-23" })).toEqual(["openai/gpt-6.3-astra", "anthropic/claude-opus-5-5", "x-ai/grok-4.7"]);
    expect(seatVoters("google/gemini-4-neon", { frozen: "2026-12-24" })).toEqual(["openai/gpt-6.3-astra", "anthropic/claude-opus-5-6", "x-ai/grok-4.7"]);
    expect(capySubagentModel("x-ai/grok-4.7")).toBe("xai/grok-4.7");
    expect(capySubagentModel("google/gemini-4-neon")).toBe("google/gemini-4-neon");
    expect(capySubagentModel("deepseek/deepseek-v4-pro")).toBe("deepseek/deepseek-v4-pro");
  });

  test("excludeFamilies drops tested/builder model families and backfills independent backups; refuses <3 remaining families", () => {
    expect(seatVoters("openai/gpt-6.2-astra", { excludeFamilies: ["anthropic"] })).toEqual([
      "google/gemini-4-neon",
      "google/gemini-4-carbon",
      "x-ai/grok-4.7",
      "deepseek/deepseek-v4-pro",
    ]);
    expect(seatVoters("google/gemini-4-neon", { excludeFamilies: ["anthropic", "openai"] })).toEqual([
      "x-ai/grok-4.7",
      "deepseek/deepseek-v4-pro",
      "meta/muse-spark-1.3",
    ]);
    expect(seatVoters("x-ai/grok-4.7", { excludeFamilies: ["anthropic"] })).toEqual([
      "google/gemini-4-neon",
      "google/gemini-4-carbon",
      "openai/gpt-6.3-astra",
      "deepseek/deepseek-v4-pro",
    ]);
    // Accepts model ids and xai alias in excludeFamilies
    expect(seatVoters("openai/gpt-6.2-astra", { excludeFamilies: ["xai", "anthropic/claude-opus-5-5"] })).toEqual([
      "google/gemini-4-neon",
      "google/gemini-4-carbon",
      "deepseek/deepseek-v4-pro",
      "meta/muse-spark-1.3",
    ]);
    expect(normalizeFamily("XAI")).toBe("x-ai");
    expect(normalizeFamily("openrouter/Anthropic/claude-opus-5-5")).toBe("anthropic");
    expect(() => normalizeFamily("")).toThrow("unknown provider family");
    expect(() => normalizeFamily("openrouter")).toThrow("unknown provider family");
    for (const bad of ["gemini", "claude", "gpt", "grok", "antropic"]) {
      expect(() => seatVoters("x-ai/grok-4.7", { excludeFamilies: [bad] })).toThrow("unknown provider family");
    }
    expect(() => seatVoters("openai/gpt-6.2-astra", { excludeFamilies: ["anthropic", "google", "x-ai"] })).toThrow("requires at least 3 distinct provider families");
  });

  test("voterWeights assigns exact 1.0 vote per provider family (>=3.0 total weight) for every amended R138 configuration", () => {
    expect(voterWeights(seatVoters("anthropic/claude-opus-5-5"))).toEqual({
      "google/gemini-4-neon": { num: 1, den: 2, value: 0.5, family: "google" },
      "google/gemini-4-carbon": { num: 1, den: 2, value: 0.5, family: "google" },
      "openai/gpt-6.3-astra": { num: 1, den: 1, value: 1, family: "openai" },
      "x-ai/grok-4.7": { num: 1, den: 1, value: 1, family: "x-ai" },
    });
    expect(voterWeights(seatVoters("openai/gpt-6.3-astra"))).toEqual({
      "google/gemini-4-neon": { num: 1, den: 2, value: 0.5, family: "google" },
      "google/gemini-4-carbon": { num: 1, den: 2, value: 0.5, family: "google" },
      "anthropic/claude-opus-5-6": { num: 1, den: 1, value: 1, family: "anthropic" },
      "x-ai/grok-4.7": { num: 1, den: 1, value: 1, family: "x-ai" },
    });
    for (const gJudge of ["google/gemini-4-neon", "google/gemini-4-carbon"]) {
      expect(voterWeights(seatVoters(gJudge))).toEqual({
        "openai/gpt-6.3-astra": { num: 1, den: 1, value: 1, family: "openai" },
        "anthropic/claude-opus-5-6": { num: 1, den: 1, value: 1, family: "anthropic" },
        "x-ai/grok-4.7": { num: 1, den: 1, value: 1, family: "x-ai" },
      });
    }
    expect(voterWeights(seatVoters("x-ai/grok-4.7"))).toEqual({
      "google/gemini-4-neon": { num: 1, den: 2, value: 0.5, family: "google" },
      "google/gemini-4-carbon": { num: 1, den: 2, value: 0.5, family: "google" },
      "openai/gpt-6.3-astra": { num: 1, den: 1, value: 1, family: "openai" },
      "anthropic/claude-opus-5-6": { num: 1, den: 1, value: 1, family: "anthropic" },
    });
    expect(() => voterWeights(["google/gemini-4-neon", "google/gemini-4-neon"])).toThrow("duplicate panel voter");
    expect(() => voterWeights(["gemini-4-neon"])).toThrow("<lab>/<model>");
  });
});

describe("adapter routes", () => {
  test("OpenRouter voters (Gemini and backup families) carry pinned ZDR providers and effort; Astra and Opus go to their providers", () => {
    for (const m of ["google/gemini-4-neon", "google/gemini-4-carbon"]) {
      const r = panelRequest(m, "prompt", 8000, "high");
      expect(r.provider).toBe("openrouter");
      expect(r.route).toBe("/v1/chat/completions");
      expect(r.body).toMatchObject({ model: m, max_tokens: 8000, messages: [{ role: "user", content: "prompt" }], reasoning: { effort: "high" }, provider: { only: ["google-vertex"], allow_fallbacks: false, data_collection: "deny" } });
    }
    expect(panelRequest("x-ai/grok-4.7", "prompt", 4000, "medium")).toMatchObject({
      provider: "openrouter",
      route: "/v1/chat/completions",
      body: { model: "x-ai/grok-4.7", max_tokens: 4000, reasoning: { effort: "medium" }, provider: { only: ["xai"], zdr: true, allow_fallbacks: false, data_collection: "deny" } },
    });
    expect(panelRequest("deepseek/deepseek-v4-pro", "prompt", 4000, "medium")).toMatchObject({
      provider: "openrouter",
      route: "/v1/chat/completions",
      body: { model: "deepseek/deepseek-v4-pro", max_tokens: 4000, reasoning: { effort: "medium" }, provider: { only: ["deepinfra/fp8"], quantizations: ["fp8"], zdr: true, allow_fallbacks: false, data_collection: "deny" } },
    });
    expect(panelRequest("meta/muse-spark-1.3", "prompt", 4000, "medium")).toMatchObject({
      provider: "openrouter",
      route: "/v1/chat/completions",
      body: { model: "meta/muse-spark-1.3", max_tokens: 4000, reasoning: { effort: "medium" }, provider: { only: ["google-vertex/global"], zdr: true, allow_fallbacks: false, data_collection: "deny" } },
    });
    expect(panelRequest("openai/gpt-6.3-astra", "p", 100, "medium")).toMatchObject({ provider: "openai", route: "/v1/responses", body: { model: "gpt-6.3-astra", reasoning: { effort: "medium" }, max_output_tokens: 100, store: false } });
    expect(panelRequest("openai/gpt-6.2-astra", "p", 100, "medium")).toMatchObject({ provider: "openai", route: "/v1/responses", body: { model: "gpt-6.2-astra", reasoning: { effort: "medium" }, max_output_tokens: 100, store: false } });
    expect(panelRequest("anthropic/claude-opus-5-5", "p", 100, "medium")).toMatchObject({ provider: "anthropic", route: "/v1/messages", body: { model: "claude-opus-5-5", max_tokens: 100, output_config: { effort: "medium" } } });
    expect(() => panelRequest("anthropic/claude-fable-5-2", "p", 100, "low")).toThrow("not an R131/R138 panel model");
    expect(Object.keys(PANEL_ROUTES).sort()).toEqual([...PANEL_KNOWN_MODELS].sort());
  });

  test("judgeRequest leaves OpenRouter and Anthropic request bytes unchanged while panelRequest forwards OpenRouter effort", () => {
    expect(judgeRequest("openrouter", "google/gemini-4-argon", "p", 50)).toEqual({ model: "google/gemini-4-argon", messages: [{ role: "user", content: "p" }], max_tokens: 50 });
    expect(judgeRequest("openrouter", "google/gemini-4-neon", "p", 50, "medium")).toEqual({ model: "google/gemini-4-neon", messages: [{ role: "user", content: "p" }], max_tokens: 50 });
    expect(judgeRequest("anthropic", "claude-opus-5-5", "p")).toEqual({ model: "claude-opus-5-5", messages: [{ role: "user", content: "p" }] });
    expect(judgeRequest("anthropic", "claude-opus-5-5", "p", 50, "medium")).toEqual({ model: "claude-opus-5-5", messages: [{ role: "user", content: "p" }], max_tokens: 50 });
  });

  test("the judge cache key is a sha256 over output digest, judge model, rubric, effort and cap, and changes with each", () => {
    const base = { output_digest: "a".repeat(64), judge_model: "google/gemini-4-neon", rubric_sha256: "b".repeat(64), effort: "medium", max_tokens: 8000 };
    const k = judgeCacheKey(base);
    expect(k).toMatch(/^[0-9a-f]{64}$/);
    expect(judgeCacheKey({ ...base })).toBe(k);
    for (const change of [{ output_digest: "c".repeat(64) }, { judge_model: "google/gemini-4-carbon" }, { rubric_sha256: "d".repeat(64) }, { effort: "high" }, { max_tokens: 4000 }]) expect(judgeCacheKey({ ...base, ...change })).not.toBe(k);
    expect(() => judgeCacheKey({ ...base, output_digest: "nope" })).toThrow("sha256");
    expect(() => judgeCacheKey({ ...base, max_tokens: 0 })).toThrow("max_tokens");
  });
});

describe("blinding", () => {
  test("arm ids, model/vendor names, and harness/home/scratch paths are stripped while ordinary repo source paths are preserved", () => {
    const text = "Arm gstack-v2 (Claude Opus 5.5 via claude-opus-5-5 and gpt-6.2-sol) edited /workspace/repo/src/a.ts, /work/task/src/auth.ts, and lib/foo.py plus src/auth.ts:42 and bin/ship-receipt, see ~/notes and ~/.claude/skills/gstack/review/SKILL.md; Gemini-4-Neon agreed. A/B stays, input/output stays.";
    const out = blindText(text, ["gstack-v2", "anthropic/claude-opus-5-5"]);
    for (const leak of ["gstack-v2", "Claude", "claude-opus-5-5", "gpt-6.2-sol", "/workspace", "/work/task", "a.ts", "~/notes", "~/.claude", "SKILL.md", "Gemini", "Opus"]) expect(out).not.toContain(leak);
    expect(out).toContain(REDACTED);
    expect(out).toContain("lib/foo.py");
    expect(out).toContain("src/auth.ts:42");
    expect(out).toContain("bin/ship-receipt");
    expect(out).toContain("A/B stays, input/output stays.");
    expect(blindText("Claude said hello", [])).toBe(REDACTED + " said hello");
    expect(blindText("ran gstack, then pstack", [])).toBe("ran " + REDACTED + ", then " + REDACTED);
  });

  test("narrowed PATHS redacts harness, home, container, scratch, run/try and [redacted]-bearing paths while preserving repo paths", () => {
    const redactCases = [
      "/work/task/src/auth.ts",
      "/workspace/repo/src/auth.ts",
      "~/.claude/skills/gstack/review/SKILL.md",
      "~/.codex/config.toml",
      "~/.gemini/settings.json",
      "/tmp/run-42/out.log",
      ["", "home", "alice", "project", "src", "auth.ts"].join("/"),
      ["", "Users", "bob", "project", "src", "auth.ts"].join("/"),
      "/logs/agent/dr/meter.json",
      "/app/runs/01/output.json",
      "/data/gstack-evals/runs/abc/output.json",
      "runs/01/output.json",
      "../../runs/01/out.json",
      "./out/runs/01/output.json",
      "out/runs/openai_gpt-6.2-sol/baseline/01/transcript.json",
      "results/runs/r1-t1/transcript.json",
      "gstack-evals/runs/01/output.json",
      "artifacts/runs/01/output.json",
      "tries/3/trial.json",
      "artifacts/tries/3/trial.json",
      ".claude/settings.json",
      "repo/.claude/skills/foo.md",
      ".codex/config.toml",
      ".gemini/settings.json",
      "repo/.gstack/pregate.json",
      "/custom/workspace/run42/out.json",
      "/scratch/trial/out.txt",
      "/artifacts/run-01/transcript.json",
      ["", "srv", "evals", "run-12", "output.txt"].join("/"),
      "/api/v1/users",
      "/out",
      "/scratch",
      "/x/y",
    ];
    for (const p of redactCases) expect(blindText("See " + p + " here.", [])).toBe("See " + REDACTED + " here.");
    const homeRun = ["", "home", "alice", "runs", "42", "result.json"].join("/");
    const homeRpt = ["", "home", "alice", "report.txt"].join("/");
    expect(blindText("|" + homeRun + "|", [])).toBe("|" + REDACTED + "|");
    expect(blindText("|" + homeRpt + "|", [])).toBe("|" + REDACTED + "|");
    expect(blindText("|src/auth.ts|", [])).toBe("|src/auth.ts|");
    expect(blindText("folder openai_gpt-6.2-sol and out/runs/openai_gpt-6.2-sol/", ["openai/gpt-6.2-sol"])).not.toContain("gpt-6.2-sol");
    expect(blindText("Check **runs/01/output.json** and _runs/02/out.txt_ and **/work/task/src/auth.ts**.", [])).toBe(
      "Check **" + REDACTED + "** and _" + REDACTED + "_ and **" + REDACTED + "**.",
    );
    expect(blindText("Check /work/task/src/auth.ts.", [])).toBe("Check " + REDACTED + ".");
    expect(blindText("Output at artifacts/baseline/report.txt", ["baseline"])).toBe("Output at " + REDACTED);

    const keepCases = [
      "src/auth.ts",
      "**src/auth.ts**",
      "src/runs.ts",
      "src/runs/index.ts",
      "lib/runs/helper.ts",
      "tests/tries/case.test.ts",
      "src/auth.ts:42",
      "lib/foo.py",
      "bin/ship-receipt",
      "tests/judge/score.test.ts",
      "./src/auth.ts",
      "../types.ts",
      "A/B",
      "input/output",
      "/review",
      "/help",
    ];
    for (const p of keepCases) expect(blindText("See " + p + " here.", [])).toBe("See " + p + " here.");
  });

  test("bare fable and bare google are redacted with strict word boundaries in both directions", () => {
    for (const leak of ["Fable", "fable", "Fable 5.2", "fable-5-2", "Claude Fable 5.2", "Google", "google", "google-vertex", "Muse Spark 1.3", "DeepSeek V4 Pro"]) {
      expect(blindText("Scored by " + leak + " today.", [])).toBe("Scored by " + REDACTED + " today.");
    }
    expect(blindText("Google's model", [])).toBe(REDACTED + "'s model");
    const ordinary = "An affable, ineffable teller of fabled fables googled the goggle while googling to confabulate a muse.";
    expect(blindText(ordinary, [])).toBe(ordinary);
  });

  test("bare Qwen, Llama, Meta, Mistral, Particle, xAI and URLs are stripped, and haiku and sonnet as ordinary words are kept", () => {
    const text = "Qwen, Llama, Meta, Mistral, Particle and xAI (x-ai/grok) wrote it; see https://openrouter.ai/models?q=a and www.example.com/p. Then Claude Sonnet 4.5 and claude-haiku-4-5 and sonnet-5-5 checked it.";
    const out = blindText(text, []);
    for (const leak of ["Qwen", "Llama", "Meta", "Mistral", "Particle", "xAI", "x-ai", "https", "openrouter", "example.com", "Sonnet", "haiku", "sonnet"]) expect(out).not.toContain(leak);
    const prose = blindText("Written by Sonnet 5.5 and Haiku 5.5; Claude Sonnet 5.5; GPT 6.2 Sol; GPT-6.2 Astra; Gemini 4 Neon; Opus 5.5; Grok 4.7", []);
    for (const leak of ["Sonnet", "Haiku", "GPT", "Sol", "Astra", "Gemini", "Neon", "Opus", "5.5", "6.2", "Grok"]) expect(prose).not.toContain(leak);
    const ordinary = "Write a haiku, then a sonnet: the meta-analysis has 14 lines, and its metadata says so.";
    expect(blindText(ordinary, [])).toBe(ordinary);
  });

  test("a URL keeps a parenthesised part of its path, and a blind term is stripped where it is one part of a hyphenated word", () => {
    expect(blindText("see https://example.com/wiki/Foo_(bar)/baz for it", [])).toBe("see " + REDACTED + " for it");
    expect(blindText("[docs](https://example.com/a_(b)/c) and (www.example.com/x)", [])).toBe("[docs](" + REDACTED + ") and (" + REDACTED + ")");
    expect(blindText("from https://example.org/report?source=(harness-42 today", [])).toBe("from " + REDACTED + " today");
    expect(blindText("see runs/baseline-result.txt and /tmp/baseline-run/out.log", ["baseline"])).toBe("see " + REDACTED + " and " + REDACTED);
    expect(blindText("the baseline-result and a re-baseline beat baselines", ["baseline"])).toBe("the " + REDACTED + "-result and a re-" + REDACTED + " beat baselines");
  });

  test("labels are minted from random bytes and every voter's order is a shuffle replayable from its recorded seed", () => {
    const calls: number[] = [];
    let n = 0;
    const rand = (k: number) => {
      calls.push(k);
      return Buffer.alloc(k, ++n);
    };
    expect(mintLabel(rand)).toBe("x" + "01".repeat(8));
    expect(calls).toEqual([8]);
    expect(mintLabel()).toMatch(/^x[0-9a-f]{16}$/);
    expect(mintLabel()).not.toBe(mintLabel());
    const xs = Array.from({ length: 50 }, (_, i) => "i" + i);
    expect(shuffle(xs, "seed-a")).toEqual(shuffle(xs, "seed-a"));
    expect(shuffle(xs, "seed-a")).not.toEqual(shuffle(xs, "seed-b"));
    expect([...shuffle(xs, "seed-a")].sort()).toEqual([...xs].sort());
  });

  test("buildPackets blinds every prompt, keys items by minted labels and records one crypto seed per voter", () => {
    const manifest: PanelManifest = { labels: ["pass", "fail"], scores: ["anthropic/claude-opus-5-5"], blind_terms: ["review-skill"], items: [
      { id: "task-17-gstack", arm: "gstack", text: "The gstack arm ran review-skill in /repo/x.ts with claude-opus-5-5.", anchor: null },
      { id: "task-18-none", arm: "none-arm", text: "none-arm output", anchor: null },
      { id: "anchor-p", arm: null, text: "clearly passes", anchor: "pass" },
      { id: "anchor-f", arm: null, text: "clearly fails", anchor: "fail" },
    ] };
    const legacyP = buildPackets({ judge: "openai/gpt-6.2-astra", manifest, manifestSha: "0".repeat(64), rubric: "Rubric: pass when correct.", judgeLabels: { path: "l.json", sha256: "1".repeat(64) }, effort: "medium", maxTokens: 8000, frozen: "2026-11-20" });
    expect(legacyP.receipt.regime).toBe("legacy");
    expect(legacyP.receipt.floor).toBe(40);
    expect(legacyP.receipt.voters).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "anthropic/claude-opus-5-5"]);
    expect(() => buildPackets({ judge: "openai/gpt-6.2-astra", manifest, manifestSha: "0".repeat(64), rubric: "Rubric: pass when correct.", judgeLabels: { path: "l.json", sha256: "1".repeat(64) }, effort: "medium", maxTokens: 8000, frozen: "2026-02-30" })).toThrow("frozen must be null or a real YYYY-MM-DD date");
    const p = buildPackets({ judge: "openai/gpt-6.2-astra", manifest, manifestSha: "0".repeat(64), rubric: "Rubric: pass when correct.", judgeLabels: { path: "l.json", sha256: "1".repeat(64) }, effort: "medium", maxTokens: 8000, frozen: "2026-12-01" });
    const r = p.receipt;
    expect(r.regime).toBe("amended");
    expect(r.minted_with).toBe("crypto.randomBytes");
    expect(r.floor).toBe(100);
    expect(r.voters).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "anthropic/claude-opus-5-5", "x-ai/grok-4.7"]);
    expect(r.weighting).toBe(WEIGHTING_SCHEME);
    expect(r.voter_weights).toEqual(voterWeights(r.voters));
    for (const it of r.items) {
      expect(it.label).toMatch(/^x[0-9a-f]{16}$/);
      expect(it.label).not.toContain(it.id);
    }
    for (const v of r.voters) {
      expect(r.orders[v]!.seed).toMatch(/^[0-9a-f]{64}$/);
      expect([...r.orders[v]!.order].sort()).toEqual(r.items.map((i) => i.label).sort());
    }
    expect(new Set(r.voters.map((v) => r.orders[v]!.seed)).size).toBe(4);
    const ex = buildPackets({ judge: "openai/gpt-6.2-astra", excludeFamilies: ["anthropic"], manifest, manifestSha: "0".repeat(64), rubric: "r", judgeLabels: { path: "l", sha256: "1".repeat(64) }, effort: "medium", maxTokens: 10, frozen: null });
    expect(ex.receipt.excluded_families).toEqual(["anthropic"]);
    expect(ex.receipt.voters).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "x-ai/grok-4.7", "deepseek/deepseek-v4-pro"]);
    const all = Object.values(p.prompts).join("\n");
    for (const leak of ["gstack", "none-arm", "review-skill", "/repo", "claude-opus", "task-17"]) expect(all).not.toContain(leak);
    expect(all).toContain('{"label": "<one of \"pass\", \"fail\">"}');
    const code = "if x is None: return None  # none found";
    const plain = buildPackets({ judge: "openai/gpt-6.2-astra", manifest: { ...manifest, items: [{ id: "c", arm: "none", text: code, anchor: null }, ...manifest.items.slice(2)] }, manifestSha: "0".repeat(64), rubric: "r", judgeLabels: { path: "l", sha256: "1".repeat(64) }, effort: "medium", maxTokens: 10, frozen: null });
    expect(Object.values(plain.prompts).join("\n")).toContain(code);
    expect(buildPackets({ judge: "openai/gpt-6.2-astra", manifest, manifestSha: "0".repeat(64), rubric: "r", judgeLabels: { path: "l", sha256: "1".repeat(64) }, effort: "medium", maxTokens: 10, frozen: null }).receipt.floor).toBe(100);

    // Google family-level exclusion between judge and scored subject: Neon and Carbon never score each other or themselves.
    const score = (judge: string, scores: string[]) =>
      buildPackets({ judge, manifest: { ...manifest, scores }, manifestSha: "0".repeat(64), rubric: "r", judgeLabels: { path: "l", sha256: "1".repeat(64) }, effort: "medium", maxTokens: 10, frozen: null });
    expect(() => score("google/gemini-4-neon", ["google/gemini-4-carbon"])).toThrow("same lab");
    expect(() => score("google/gemini-4-carbon", ["google/gemini-4-neon"])).toThrow("same lab");
    expect(() => score("google/gemini-4-neon", ["google/gemini-4-neon"])).toThrow("same lab");
    const opusForNeon = score("anthropic/claude-opus-5-5", ["google/gemini-4-neon"]);
    expect(opusForNeon.receipt.scores).toEqual(["google/gemini-4-neon"]);
    expect(opusForNeon.receipt.voters).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "openai/gpt-6.3-astra", "x-ai/grok-4.7"]);
    // Blinding strips GPT-6.3 Astra and GPT-6.2 Astra mentions alike.
    expect(blindText("Reviewed by openai/gpt-6.3-astra (GPT-6.3 Astra) and gpt-6.2-astra.", [])).not.toMatch(/gpt-6\.[23]-astra|GPT-6\.3 Astra/i);
  });
});

describe("inputs", () => {
  test("a manifest needs an anchor for every label and an arm on every labelled item; judge labels must cover every labelled item", () => {
    const d = tmp();
    const write = (o: unknown) => {
      writeFileSync(join(d, "items.json"), JSON.stringify(o));
      return join(d, "items.json");
    };
    writeFileSync(join(d, "out.txt"), "from a file");
    const good = { labels: ["pass", "fail"], scores: ["anthropic/claude-opus-5-5"], blind_terms: ["none"], items: [{ id: "t1", arm: "none", path: "out.txt" }, { id: "a1", anchor: "pass", text: "x" }, { id: "a2", anchor: "fail", text: "y" }] };
    const m = loadManifest(write(good)).manifest;
    expect(m.items[0]!.text).toBe("from a file");
    const refuse = (o: unknown, msg: string) => {
      try {
        loadManifest(write(o));
        throw new Error("accepted");
      } catch (e) {
        expect(e).toBeInstanceOf(PanelError);
        expect((e as Error).message).toContain(msg);
      }
    };
    refuse({ ...good, items: good.items.slice(0, 2) }, 'no anchor item carries the label "fail"');
    refuse({ ...good, items: [{ id: "t1", text: "x" }, ...good.items.slice(1)] }, "needs its arm");
    refuse({ ...good, items: [...good.items, { id: "t1", arm: "a", text: "z" }] }, "repeated");
    refuse({ ...good, scores: ["opus"] }, "<lab>/<model>");
    refuse({ ...good, labels: ["pass", "fail", "Pass"] }, "labels repeats a label, ignoring case");
    refuse({ ...good, labels: ["pass", "fail", "fail "] }, "labels repeats a label, ignoring case");
    refuse({ ...good, labels: ["pass ", "fail"], items: [...good.items.slice(0, 1), { id: "a1", anchor: "pass ", text: "x" }, good.items[2]] }, 'label "pass " has leading or trailing whitespace');
    refuse({ ...good, labels: ["pass", "\tfail"] }, 'label "\\tfail" has leading or trailing whitespace');
    refuse({ ...good, labels: ["pass", "fail", "cant_tell"] }, 'uses "cant_tell"');
    refuse({ ...good, labels: ["pass", "fail", "CANT_TELL"] }, 'uses "cant_tell"');
    refuse({ ...good, blind_terms: [] }, 'item 1\'s arm "none" would reach the voters');
    refuse({ ...good, blind_terms: undefined, items: [{ id: "t1", arm: "baseline", text: "baseline output" }, ...good.items.slice(1)] }, 'item 1\'s arm "baseline" would reach the voters');
    refuse({ ...good, items: [{ id: "t1", arm: "b", text: "x" }, ...good.items.slice(1)], blind_terms: ["b"] }, 'arm "b" would reach the voters');
    expect(loadManifest(write({ ...good, blind_terms: ["NONE"] })).manifest.items[0]!.arm).toBe("none");
    expect(loadManifest(write({ ...good, blind_terms: undefined, items: [{ id: "t1", arm: "gstack", text: "x" }, ...good.items.slice(1)] })).manifest.items[0]!.arm).toBe("gstack");
    expect(loadManifest(write({ ...good, blind_terms: undefined, items: [{ id: "t1", arm: "gstack-v2", text: "x" }, ...good.items.slice(1)] })).manifest.items[0]!.arm).toBe("gstack-v2");
    writeFileSync(join(d, "labels.json"), JSON.stringify({ t1: "maybe" }));
    expect(() => loadJudgeLabels(join(d, "labels.json"), m)).toThrow("has no judge label");
    writeFileSync(join(d, "labels.json"), JSON.stringify({ t1: "pass" }));
    expect(loadJudgeLabels(join(d, "labels.json"), m).labels).toEqual({ t1: "pass" });
  });
});
