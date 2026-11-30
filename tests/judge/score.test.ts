// Keyless tests for the R131 panel's vote, gates, kappa, anchors and failure classes (src/judge/score.ts).
import { describe, expect, test } from "bun:test";
import type { PanelReceipt, ReceiptItem } from "../../src/judge/packets.ts";
import { CANT_TELL, classify, cohenKappa, majority, meetsKappaBar, scorePanel, type Reply } from "../../src/judge/score.ts";
import type { ProviderStop } from "../../src/types.ts";

const VOTERS = ["google/gemini-4-neon", "google/gemini-4-carbon", "anthropic/claude-opus-5-5"];
const LABELS = ["pass", "fail"];
const natural: ProviderStop = { class: "natural", signal: "stop", refusal_part: false };
const D = "0".repeat(64);

function receipt(items: ReceiptItem[], floor = 100): PanelReceipt {
  return {
    schema: 1, judge: "openai/gpt-6.2-astra", scores: ["anthropic/claude-opus-5-5"], voters: VOTERS, labels: LABELS, manifest_sha256: D, rubric_sha256: D,
    judge_labels: { path: "labels.json", sha256: D }, effort: "medium", max_tokens: 8000, floor, frozen: null, minted_with: "crypto.randomBytes", items,
    orders: Object.fromEntries(VOTERS.map((v) => [v, { seed: D, order: items.map((i) => i.label) }])), created_at: "2026-11-30T00:00:00Z",
  };
}
const vote = (label: string, voter: string, v: string): Reply => ({ label, voter, route: "api", status: 200, stop: natural, text: JSON.stringify({ label: v }), cache_key: D, micros: 1 });
const err = (label: string, voter: string): Reply => ({ label, voter, route: "api", status: 500, stop: null, text: "", error: "upstream", cache_key: D, micros: null });

/** n labelled items in arm a, plus two anchors; votes(i) gives each voter's reply for item i. */
function world(n: number, votes: (i: number, voter: string, label: string) => Reply, judge: (i: number) => string, floor = 100) {
  const items: ReceiptItem[] = [
    ...Array.from({ length: n }, (_, i) => ({ label: "L" + i, id: "t" + i, arm: i % 2 ? "gstack" : "none", anchor: null, output_digest: D })),
    { label: "A0", id: "a0", arm: null, anchor: "pass", output_digest: D },
    { label: "A1", id: "a1", arm: null, anchor: "fail", output_digest: D },
  ];
  const replies = Object.fromEntries(VOTERS.map((v) => [v, items.map((it, i) => (it.anchor ? vote(it.label, v, it.anchor) : votes(i, v, it.label)))]));
  return scorePanel(receipt(items, floor), replies, Object.fromEntries(items.filter((i) => !i.anchor).map((it, i) => [it.id, judge(i)])));
}

describe("vote", () => {
  test("2 of 3 is a majority; a 1-1 split with a voter missing is can't tell, never a majority", () => {
    expect(majority(["pass", "pass", "fail"])).toBe("pass");
    expect(majority(["pass", "pass"])).toBe("pass");
    expect(majority(["pass", "fail"])).toBe(CANT_TELL);
    expect(majority(["pass"])).toBe(CANT_TELL);
    expect(majority([])).toBe(CANT_TELL);
    expect(majority(["pass", "pass", "fail", "fail"])).toBe(CANT_TELL);
    expect(majority(["pass", "pass", "fail", "maybe"])).toBe("pass");
  });

  test("each failure class is its own outcome, and none of them is a vote", () => {
    const base = vote("L", VOTERS[0]!, "pass");
    expect(classify(base, LABELS)).toEqual({ vote: "pass" });
    expect(classify({ ...base, text: 'reasoning... {"label": "FAIL"}' }, LABELS)).toEqual({ vote: "fail" });
    expect(classify({ ...base, status: 503, stop: null, text: "", error: "overloaded" }, LABELS)).toEqual({ failure: "provider_error" });
    expect(classify({ ...base, status: 400, stop: null, text: "", error: '{"error":{"code":"cyber_policy"}}' }, LABELS)).toEqual({ failure: "refusal" });
    expect(classify({ ...base, stop: { class: "refusal", signal: "refusal", refusal_part: true } }, LABELS)).toEqual({ failure: "refusal" });
    expect(classify({ ...base, stop: { class: "filtered", signal: "content_filter", refusal_part: false } }, LABELS)).toEqual({ failure: "refusal" });
    expect(classify({ ...base, stop: { class: "truncated", signal: "length", refusal_part: false } }, LABELS)).toEqual({ failure: "truncated" });
    expect(classify({ ...base, stop: { class: "other", signal: "error", refusal_part: false } }, LABELS)).toEqual({ failure: "provider_error" });
    expect(classify({ ...base, stop: { class: "unavailable", signal: null, refusal_part: false } }, LABELS)).toEqual({ failure: "provider_error" });
    expect(classify({ ...base, text: "   " }, LABELS)).toEqual({ failure: "empty" });
    expect(classify({ ...base, text: "pass" }, LABELS)).toEqual({ failure: "parse_failure" });
    expect(classify({ ...base, text: '{"label": "maybe"}' }, LABELS)).toEqual({ failure: "parse_failure" });
    expect(classify({ ...base, route: "capy-subagent", status: null, stop: null, refused: true }, LABELS)).toEqual({ failure: "refusal" });
    expect(classify({ ...base, route: "capy-subagent", status: null, stop: null }, LABELS)).toEqual({ vote: "pass" });
  });
});

describe("kappa", () => {
  test("Cohen's kappa matches hand-computed fixtures", () => {
    // 10 pairs: 4 pass/pass, 1 pass/fail, 2 fail/pass, 3 fail/fail. po = 0.7; pe = 0.5*0.6 + 0.5*0.4 = 0.5; kappa = 0.4.
    const pairs: [string, string][] = [...Array(4).fill(["pass", "pass"]), ["pass", "fail"], ...Array(2).fill(["fail", "pass"]), ...Array(3).fill(["fail", "fail"])];
    const k = cohenKappa(pairs);
    expect(k.po).toBeCloseTo(0.7, 12);
    expect(k.pe).toBeCloseTo(0.5, 12);
    expect(k.kappa).toBeCloseTo(0.4, 12);
    // 20 pairs: 9 a/a, 1 a/b, 2 b/a, 8 b/b. po = 0.85; pe = 0.5*0.55 + 0.5*0.45 = 0.5; kappa = 0.7.
    const k2 = cohenKappa([...Array(9).fill(["a", "a"]), ["a", "b"], ...Array(2).fill(["b", "a"]), ...Array(8).fill(["b", "b"])]);
    expect(k2.kappa).toBeCloseTo(0.7, 12);
    expect(cohenKappa([["a", "a"], ["b", "b"]]).kappa).toBe(1);
    expect(cohenKappa([["a", "a"], ["a", "a"]]).kappa).toBeNull();
    expect(cohenKappa([]).kappa).toBeNull();
  });
});

describe("gates", () => {
  const agree = (_i: number, v: string, l: string) => vote(l, v, Number(l.slice(1)) % 3 ? "pass" : "fail");
  const judgeOf = (i: number) => (i % 3 ? "pass" : "fail");

  test("100 majority items, no can't tell and full agreement pass, with every report filled", () => {
    const r = world(100, agree, judgeOf);
    expect(r.verdict).toBe("pass");
    expect([r.majority_items, r.cant_tell, r.anchors, r.kappa]).toEqual([100, 0, 2, 1]);
    expect(r.prevalence).toEqual({ judge: { pass: 66, fail: 34 }, panel: { pass: 66, fail: 34 } });
    expect(r.voters.map((v) => [v.votes, v.kappa_vs_judge, v.anchors.flagged])).toEqual(VOTERS.map(() => [102, 1, false]));
    expect(r.pairwise.every((p) => p.both === 100 && p.agree === 100)).toBe(true);
    expect(r.arms.map((a) => [a.arm, a.items])).toEqual([["gstack", 50], ["none", 50]]);
  });

  test("under 100 majority items is incomplete, and 40 is the floor for a plan frozen before 2026-11-22", () => {
    expect(world(99, agree, judgeOf)).toMatchObject({ verdict: "incomplete", majority_items: 99 });
    expect(world(40, agree, judgeOf, 40)).toMatchObject({ verdict: "pass", majority_items: 40, floor: 40 });
    expect(world(39, agree, judgeOf, 40)).toMatchObject({ verdict: "incomplete" });
  });

  test("a 1-1 split with one voter errored is can't tell; above 20% can't tell the check is incomplete, at 20% it is not", () => {
    const split = (bad: number) => (i: number, v: string, l: string) => (i < bad ? (v === VOTERS[0] ? vote(l, v, "pass") : v === VOTERS[1] ? vote(l, v, "fail") : err(l, v)) : agree(i, v, l));
    const at = world(130, split(26), judgeOf);
    expect([at.cant_tell, at.cant_tell_rate, at.verdict]).toEqual([26, 0.2, "pass"]);
    const over = world(130, split(27), judgeOf);
    expect([over.cant_tell, over.verdict]).toEqual([27, "incomplete"]);
    expect(over.reasons[0]).toContain("above the 20% cap");
  });

  test("every failure class stays in its voter's denominator and in the arm table", () => {
    const fail = (i: number, v: string, l: string): Reply => {
      if (v !== VOTERS[2] || i >= 5) return agree(i, v, l);
      const base = vote(l, v, "pass");
      return [err(l, v), { ...base, text: "" }, { ...base, stop: { class: "truncated", signal: "max_tokens", refusal_part: false } as ProviderStop }, { ...base, text: "no json" }, { ...base, stop: { class: "refusal", signal: "refusal", refusal_part: false } as ProviderStop }][i]!;
    };
    const r = world(100, fail, judgeOf);
    const opus = r.voters.find((v) => v.voter === VOTERS[2])!;
    expect(opus.failures).toEqual({ provider_error: 1, empty: 1, truncated: 1, parse_failure: 1, refusal: 1 });
    expect([opus.replies, opus.votes, opus.kappa_items]).toEqual([102, 97, 95]);
    const arms = r.arms.reduce((s, a) => s + Object.values(a.failures).reduce((x, y) => x + y, 0), 0);
    expect(arms).toBe(5);
    expect(r.majority_items).toBe(100);
  });

  test("kappa under 0.6 fails; a single-label set has undefined kappa and fails", () => {
    const r = world(100, agree, (i) => (i % 2 ? "pass" : "fail"));
    expect(r.verdict).toBe("fail");
    expect(r.kappa!).toBeLessThan(0.6);
    const flat = world(100, (_i, v, l) => vote(l, v, "pass"), () => "pass");
    expect([flat.verdict, flat.kappa]).toEqual(["fail", null]);
  });

  test("kappa of exactly 0.6 passes, compared on whole counts; summed float shares put it at 0.5999999999999999", () => {
    // 104 items: judge and panel both pass on 17, judge pass and panel fail on 6, judge fail and panel pass on 9, both fail on 72.
    // agree = 89, chance = 23·26 + 81·78 = 6916, so kappa = (89·104 − 6916) / (104² − 6916) = 2340 / 3900 = 0.6 exactly.
    const cell = (i: number) => (i < 17 ? ["pass", "pass"] : i < 23 ? ["pass", "fail"] : i < 32 ? ["fail", "pass"] : ["fail", "fail"]);
    const k = cohenKappa(Array.from({ length: 104 }, (_, i) => cell(i) as [string, string]));
    expect([k.n, k.agree, k.chance]).toEqual([104, 89, 6916]);
    const shares = (89 / 104 - ((23 / 104) * (26 / 104) + (81 / 104) * (78 / 104))) / (1 - ((23 / 104) * (26 / 104) + (81 / 104) * (78 / 104)));
    expect(shares).toBeLessThan(0.6);
    expect(meetsKappaBar(k)).toBe(true);
    expect(meetsKappaBar({ n: 104, agree: 88, chance: 6916 })).toBe(false);
    expect(meetsKappaBar({ n: 2, agree: 2, chance: 4 })).toBe(false);
    const r = world(104, (i, v, l) => vote(l, v, cell(i)[1]!), (i) => cell(i)[0]!);
    expect(r.verdict).toBe("pass");
    expect(r.reasons).toEqual([]);
  });

  test("a voter failing its anchors is flagged and still votes; nothing drops it", () => {
    const items: ReceiptItem[] = [
      ...Array.from({ length: 100 }, (_, i) => ({ label: "L" + i, id: "t" + i, arm: "none", anchor: null, output_digest: D })),
      ...Array.from({ length: 5 }, (_, i) => ({ label: "A" + i, id: "a" + i, arm: null, anchor: i % 2 ? "fail" : "pass", output_digest: D })),
    ];
    const replies = Object.fromEntries(VOTERS.map((v) => [v, items.map((it, i) => (it.anchor ? vote(it.label, v, v === VOTERS[0] ? (it.anchor === "pass" ? "fail" : "pass") : it.anchor) : vote(it.label, v, i % 3 ? "pass" : "fail")))]));
    const r = scorePanel(receipt(items), replies, Object.fromEntries(items.filter((i) => !i.anchor).map((it, i) => [it.id, i % 3 ? "pass" : "fail"])));
    expect(r.flagged).toEqual([VOTERS[0]!]);
    const neon = r.voters[0]!;
    expect(neon.anchors).toEqual({ correct: 0, total: 5, accuracy: 0, flagged: true });
    expect(neon.votes).toBe(105);
    expect(r.voters.length).toBe(3);
    expect(r.verdict).toBe("pass");
  });

  test("a voter with no reply for an item is refused, not counted as a failure", () => {
    const items: ReceiptItem[] = [{ label: "L0", id: "t0", arm: "none", anchor: null, output_digest: D }, { label: "A0", id: "a0", arm: null, anchor: "pass", output_digest: D }];
    expect(() => scorePanel(receipt(items), { [VOTERS[0]!]: [], [VOTERS[1]!]: [], [VOTERS[2]!]: [] }, { t0: "pass" })).toThrow("has no reply");
  });
});
