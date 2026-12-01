// Keyless tests for the panel's roster, blinding, random-byte labels and seeded orders (src/judge/roster.ts,
// src/judge/packets.ts), and the adapter's panel routes and judge cache key (src/adapters/judge.ts).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judgeCacheKey, judgeRequest, panelRequest, PANEL_ROUTES } from "../../src/adapters/judge.ts";
import { blindText, buildPackets, loadJudgeLabels, loadManifest, mintLabel, PanelError, REDACTED, shuffle, type PanelManifest } from "../../src/judge/packets.ts";
import { PANEL_ROSTER, seatVoters, voterWeights, WEIGHTING_SCHEME } from "../../src/judge/roster.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "panel-"));
  dirs.push(d);
  return d;
};

describe("roster", () => {
  test("the roster is R131's four models, and the judge's own model sits out", () => {
    expect([...PANEL_ROSTER]).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "openai/gpt-6.2-astra", "anthropic/claude-opus-5-5"]);
    expect(PANEL_ROSTER.some((m) => /fable/.test(m))).toBe(false);
    expect(seatVoters("openai/gpt-6.2-astra")).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "anthropic/claude-opus-5-5"]);
    expect(seatVoters("openai/gpt-6.2-astra:high")).toHaveLength(3);
    expect(seatVoters("anthropic/claude-opus-5.5")).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "openai/gpt-6.2-astra"]);
    expect(seatVoters("openrouter/anthropic/claude-opus-5-5-20261101")).toHaveLength(3);
    expect(seatVoters("google/gemini-4-carbon")).toEqual(["google/gemini-4-neon", "openai/gpt-6.2-astra", "anthropic/claude-opus-5-5"]);
    expect(seatVoters("x-ai/grok-4.7")).toHaveLength(4);
    expect(() => seatVoters("gpt-6.2-astra")).toThrow("<lab>/<model>");
  });

  test("voterWeights assigns exact 1.0 vote per provider family for every judge configuration", () => {
    expect(voterWeights(seatVoters("anthropic/claude-opus-5-5"))).toEqual({
      "google/gemini-4-neon": { num: 1, den: 2, value: 0.5, family: "google" },
      "google/gemini-4-carbon": { num: 1, den: 2, value: 0.5, family: "google" },
      "openai/gpt-6.2-astra": { num: 1, den: 1, value: 1, family: "openai" },
    });
    expect(voterWeights(seatVoters("openai/gpt-6.2-astra"))).toEqual({
      "google/gemini-4-neon": { num: 1, den: 2, value: 0.5, family: "google" },
      "google/gemini-4-carbon": { num: 1, den: 2, value: 0.5, family: "google" },
      "anthropic/claude-opus-5-5": { num: 1, den: 1, value: 1, family: "anthropic" },
    });
    expect(voterWeights(seatVoters("google/gemini-4-neon"))).toEqual({
      "google/gemini-4-carbon": { num: 1, den: 1, value: 1, family: "google" },
      "openai/gpt-6.2-astra": { num: 1, den: 1, value: 1, family: "openai" },
      "anthropic/claude-opus-5-5": { num: 1, den: 1, value: 1, family: "anthropic" },
    });
    expect(voterWeights(seatVoters("google/gemini-4-carbon"))).toEqual({
      "google/gemini-4-neon": { num: 1, den: 1, value: 1, family: "google" },
      "openai/gpt-6.2-astra": { num: 1, den: 1, value: 1, family: "openai" },
      "anthropic/claude-opus-5-5": { num: 1, den: 1, value: 1, family: "anthropic" },
    });
    expect(voterWeights(seatVoters("x-ai/grok-4.7"))).toEqual({
      "google/gemini-4-neon": { num: 1, den: 2, value: 0.5, family: "google" },
      "google/gemini-4-carbon": { num: 1, den: 2, value: 0.5, family: "google" },
      "openai/gpt-6.2-astra": { num: 1, den: 1, value: 1, family: "openai" },
      "anthropic/claude-opus-5-5": { num: 1, den: 1, value: 1, family: "anthropic" },
    });
    expect(() => voterWeights(["google/gemini-4-neon", "google/gemini-4-neon"])).toThrow("duplicate panel voter");
    expect(() => voterWeights(["gemini-4-neon"])).toThrow("<lab>/<model>");
  });

  test("a judge is a member by its exact id or a dated or tagged id of it; any other id sharing a member's prefix is refused, never guessed", () => {
    expect(() => seatVoters("openai/gpt-6.2-astra-mini")).toThrow("starts with panel member openai/gpt-6.2-astra's");
    expect(() => seatVoters("google/gemini-4-neon-lite")).toThrow("name the judge by its exact model id");
    for (const id of ["google/gemini-4-neon-001", "google/gemini-4-neon-preview-06-05", "google/gemini-4-neon-exp-1120"]) expect(seatVoters(id)).not.toContain("google/gemini-4-neon");
    expect(seatVoters("anthropic/claude-opus-5-5-2026-11-01")).toHaveLength(3);
    expect(seatVoters("openrouter/anthropic/claude-opus-5.5-preview")).toHaveLength(3);
    expect(seatVoters("openai/gpt-6.2-astra-latest")).toHaveLength(3);
  });
});

describe("adapter routes", () => {
  test("the Gemini voters go through OpenRouter's chat route pinned to Google Vertex with their effort; Astra and Opus go to their providers", () => {
    for (const m of ["google/gemini-4-neon", "google/gemini-4-carbon"]) {
      const r = panelRequest(m, "prompt", 8000, "high");
      expect(r.provider).toBe("openrouter");
      expect(r.route).toBe("/v1/chat/completions");
      expect(r.body).toMatchObject({ model: m, max_tokens: 8000, messages: [{ role: "user", content: "prompt" }], reasoning: { effort: "high" }, provider: { only: ["google-vertex"], allow_fallbacks: false, data_collection: "deny" } });
    }
    expect(panelRequest("openai/gpt-6.2-astra", "p", 100, "medium")).toMatchObject({ provider: "openai", route: "/v1/responses", body: { model: "gpt-6.2-astra", reasoning: { effort: "medium" }, max_output_tokens: 100, store: false } });
    expect(panelRequest("anthropic/claude-opus-5-5", "p", 100, "medium")).toMatchObject({ provider: "anthropic", route: "/v1/messages", body: { model: "claude-opus-5-5", max_tokens: 100, output_config: { effort: "medium" } } });
    expect(() => panelRequest("anthropic/claude-fable-5-2", "p", 100, "low")).toThrow("not an R131 panel model");
    expect(Object.keys(PANEL_ROUTES).sort()).toEqual([...PANEL_ROSTER].sort());
  });

  test("judgeRequest's existing routes send the bodies they always sent", () => {
    expect(judgeRequest("openrouter", "google/gemini-4-argon", "p", 50)).toEqual({ model: "google/gemini-4-argon", messages: [{ role: "user", content: "p" }], max_tokens: 50 });
    expect(judgeRequest("anthropic", "claude-opus-5-5", "p")).toEqual({ model: "claude-opus-5-5", messages: [{ role: "user", content: "p" }] });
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
  test("arm ids, model names and file paths are stripped", () => {
    const text = "Arm gstack-v2 (Claude Opus 5.5 via claude-opus-5-5 and gpt-6.2-sol) edited /workspace/repo/src/a.ts and lib/util.py, see ~/notes and ./x; Gemini-4-Neon agreed. A/B stays, input/output stays.";
    const out = blindText(text, ["gstack-v2", "anthropic/claude-opus-5-5"]);
    for (const leak of ["gstack-v2", "Claude", "claude-opus-5-5", "gpt-6.2-sol", "/workspace", "a.ts", "util.py", "~/notes", "./x", "Gemini", "Opus"]) expect(out).not.toContain(leak);
    expect(out).toContain(REDACTED);
    expect(out).toContain("A/B stays, input/output stays.");
    expect(blindText("Claude said hello", [])).toBe(REDACTED + " said hello");
    expect(blindText("ran gstack, then pstack", [])).toBe("ran " + REDACTED + ", then " + REDACTED);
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
    const p = buildPackets({ judge: "openai/gpt-6.2-astra", manifest, manifestSha: "0".repeat(64), rubric: "Rubric: pass when correct.", judgeLabels: { path: "l.json", sha256: "1".repeat(64) }, effort: "medium", maxTokens: 8000, frozen: "2026-11-20" });
    const r = p.receipt;
    expect(r.minted_with).toBe("crypto.randomBytes");
    expect(r.floor).toBe(40);
    expect(r.voters).toHaveLength(3);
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
    expect(new Set(r.voters.map((v) => r.orders[v]!.seed)).size).toBe(3);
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
    expect(score("anthropic/claude-opus-5-5", ["google/gemini-4-neon"]).receipt.scores).toEqual(["google/gemini-4-neon"]);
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
