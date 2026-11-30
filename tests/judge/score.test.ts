// Keyless tests for the R131/R138 panel's family-weighted vote, gates, kappa, anchors and failure classes (src/judge/score.ts).
import { describe, expect, test } from "bun:test";
import type { PanelReceipt, ReceiptItem } from "../../src/judge/packets.ts";
import { seatVoters, voterWeights, WEIGHTING_SCHEME } from "../../src/judge/roster.ts";
import { belowAnchorBar, CANT_TELL, classify, cohenKappa, exceedsCantTellCap, familyWeightedMajority, judgeCheckBlock, meetsKappaBar, scorePanel, type Reply } from "../../src/judge/score.ts";
import type { ProviderStop } from "../../src/types.ts";

const ASTRA_VOTERS = seatVoters("openai/gpt-6.2-astra");
const OPUS_VOTERS = seatVoters("anthropic/claude-opus-5-5");
const NEON_VOTERS = seatVoters("google/gemini-4-neon");
const CARBON_VOTERS = seatVoters("google/gemini-4-carbon");
const GROK_VOTERS = seatVoters("x-ai/grok-4.7");
const SOL_VOTERS = seatVoters("openai/gpt-6.2-sol");

const LABELS = ["pass", "fail"];
const natural: ProviderStop = { class: "natural", signal: "stop", refusal_part: false };
const D = "0".repeat(64);

function receipt(items: ReceiptItem[], floor = 100, judge = "openai/gpt-6.2-astra", scores = ["anthropic/claude-opus-5-5"]): PanelReceipt {
  const voters = seatVoters(judge);
  return {
    schema: 1,
    judge,
    scores,
    voters,
    weighting: WEIGHTING_SCHEME,
    voter_weights: voterWeights(voters),
    labels: LABELS,
    manifest_sha256: D,
    rubric_sha256: D,
    judge_labels: { path: "labels.json", sha256: D },
    effort: "medium",
    max_tokens: 8000,
    floor,
    frozen: null,
    minted_with: "crypto.randomBytes",
    items,
    orders: Object.fromEntries(voters.map((v) => [v, { seed: D, order: items.map((i) => i.label) }])),
    created_at: "2026-11-30T00:00:00Z",
  };
}

const vote = (label: string, voter: string, v: string): Reply => ({ label, voter, route: "api", status: 200, stop: natural, text: JSON.stringify({ label: v }), cache_key: D, micros: 1 });
const err = (label: string, voter: string): Reply => ({ label, voter, route: "api", status: 500, stop: null, text: "", error: "upstream", cache_key: D, micros: null });

/** n labelled items in two arms, plus two anchors; votes(i, voter, label) gives each voter's reply for item i. */
function world(n: number, votes: (i: number, voter: string, label: string) => Reply, judgeFn: (i: number) => string, floor = 100, judgeModel = "openai/gpt-6.2-astra", scores = ["anthropic/claude-opus-5-5"]) {
  const rec = receipt(
    [
      ...Array.from({ length: n }, (_, i) => ({ label: "L" + i, id: "t" + i, arm: i % 2 ? "gstack" : "none", anchor: null, output_digest: D })),
      { label: "A0", id: "a0", arm: null, anchor: "pass", output_digest: D },
      { label: "A1", id: "a1", arm: null, anchor: "fail", output_digest: D },
    ],
    floor,
    judgeModel,
    scores,
  );
  const replies = Object.fromEntries(rec.voters.map((v) => [v, rec.items.map((it, i) => (it.anchor ? vote(it.label, v, it.anchor) : votes(i, v, it.label)))]));
  return scorePanel(rec, replies, Object.fromEntries(rec.items.filter((i) => !i.anchor).map((it, i) => [it.id, judgeFn(i)])));
}

describe("familyWeightedMajority (R138)", () => {
  test("Opus judge (Neon 0.5, Carbon 0.5, Astra 1.0; total 2.0): Google alone ties at 1.0 vs 1.0, Astra + either Gemini wins at 1.5", () => {
    expect(OPUS_VOTERS).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "openai/gpt-6.2-astra"]);

    // Neon + Carbon vs Astra -> 1.0 vs 1.0 -> exact tie -> cant_tell
    const googleVsAstra = familyWeightedMajority(OPUS_VOTERS, [
      { voter: "google/gemini-4-neon", vote: "pass" },
      { voter: "google/gemini-4-carbon", vote: "pass" },
      { voter: "openai/gpt-6.2-astra", vote: "fail" },
    ]);
    expect(googleVsAstra).toEqual({
      winner: CANT_TELL,
      tie: true,
      family_scores: { pass: { num: 1, den: 1, value: 1 }, fail: { num: 1, den: 1, value: 1 } },
      raw_counts: { pass: 2, fail: 1 },
      total_weight: 2,
    });

    // Astra + Neon vs Carbon -> 1.5 vs 0.5 -> strict majority -> pass
    const astraPlusNeon = familyWeightedMajority(OPUS_VOTERS, [
      { voter: "google/gemini-4-neon", vote: "pass" },
      { voter: "google/gemini-4-carbon", vote: "fail" },
      { voter: "openai/gpt-6.2-astra", vote: "pass" },
    ]);
    expect(astraPlusNeon).toEqual({
      winner: "pass",
      tie: false,
      family_scores: { pass: { num: 3, den: 2, value: 1.5 }, fail: { num: 1, den: 2, value: 0.5 } },
      raw_counts: { pass: 2, fail: 1 },
      total_weight: 2,
    });

    // Astra + Carbon vs Neon -> 1.5 vs 0.5 -> strict majority -> pass
    const astraPlusCarbon = familyWeightedMajority(OPUS_VOTERS, [
      { voter: "google/gemini-4-neon", vote: "fail" },
      { voter: "google/gemini-4-carbon", vote: "pass" },
      { voter: "openai/gpt-6.2-astra", vote: "pass" },
    ]);
    expect(astraPlusCarbon.winner).toBe("pass");
    expect(astraPlusCarbon.tie).toBe(false);

    // Unanimous -> 2.0 > 1.0 -> pass
    const unanimous = familyWeightedMajority(OPUS_VOTERS, [
      { voter: "google/gemini-4-neon", vote: "pass" },
      { voter: "google/gemini-4-carbon", vote: "pass" },
      { voter: "openai/gpt-6.2-astra", vote: "pass" },
    ]);
    expect(unanimous).toMatchObject({ winner: "pass", tie: false, family_scores: { pass: { num: 2, den: 1, value: 2 } }, total_weight: 2 });

    // 3-label split -> 1.0 vs 0.5 vs 0.5 -> no label > 1.0 -> cant_tell
    const threeWay = familyWeightedMajority(OPUS_VOTERS, [
      { voter: "google/gemini-4-neon", vote: "pass" },
      { voter: "google/gemini-4-carbon", vote: "maybe" },
      { voter: "openai/gpt-6.2-astra", vote: "fail" },
    ]);
    expect(threeWay).toMatchObject({ winner: CANT_TELL, tie: true, total_weight: 2 });
  });

  test("Astra judge (Neon 0.5, Carbon 0.5, Opus 1.0; total 2.0): symmetric with Opus judge", () => {
    expect(ASTRA_VOTERS).toEqual(["google/gemini-4-neon", "google/gemini-4-carbon", "anthropic/claude-opus-5-5"]);
    expect(
      familyWeightedMajority(ASTRA_VOTERS, [
        { voter: "google/gemini-4-neon", vote: "pass" },
        { voter: "google/gemini-4-carbon", vote: "pass" },
        { voter: "anthropic/claude-opus-5-5", vote: "fail" },
      ]),
    ).toMatchObject({ winner: CANT_TELL, tie: true, total_weight: 2 });

    expect(
      familyWeightedMajority(ASTRA_VOTERS, [
        { voter: "google/gemini-4-neon", vote: "pass" },
        { voter: "google/gemini-4-carbon", vote: "fail" },
        { voter: "anthropic/claude-opus-5-5", vote: "pass" },
      ]),
    ).toMatchObject({ winner: "pass", tie: false, family_scores: { pass: { num: 3, den: 2, value: 1.5 }, fail: { num: 1, den: 2, value: 0.5 } } });

    expect(
      familyWeightedMajority(ASTRA_VOTERS, [
        { voter: "google/gemini-4-neon", vote: "fail" },
        { voter: "google/gemini-4-carbon", vote: "pass" },
        { voter: "anthropic/claude-opus-5-5", vote: "pass" },
      ]),
    ).toMatchObject({ winner: "pass", tie: false });
  });

  test("Neon and Carbon judges (other Google 1.0, Astra 1.0, Opus 1.0; total 3.0): any 2 of 3 win, 3-way split is cant_tell", () => {
    for (const [voters, googleVoter] of [
      [NEON_VOTERS, "google/gemini-4-carbon"],
      [CARBON_VOTERS, "google/gemini-4-neon"],
    ] as const) {
      expect(voters).toEqual([googleVoter, "openai/gpt-6.2-astra", "anthropic/claude-opus-5-5"]);
      expect(
        familyWeightedMajority(voters, [
          { voter: googleVoter, vote: "pass" },
          { voter: "openai/gpt-6.2-astra", vote: "pass" },
          { voter: "anthropic/claude-opus-5-5", vote: "fail" },
        ]),
      ).toEqual({
        winner: "pass",
        tie: false,
        family_scores: { pass: { num: 2, den: 1, value: 2 }, fail: { num: 1, den: 1, value: 1 } },
        raw_counts: { pass: 2, fail: 1 },
        total_weight: 3,
      });

      expect(
        familyWeightedMajority(voters, [
          { voter: googleVoter, vote: "pass" },
          { voter: "openai/gpt-6.2-astra", vote: "fail" },
          { voter: "anthropic/claude-opus-5-5", vote: "maybe" },
        ]),
      ).toMatchObject({ winner: CANT_TELL, tie: true, total_weight: 3 });

      // 1 voter failed, remaining 2 agree -> 2 > 1.5 -> winner; disagree -> 1 vs 1 -> cant_tell
      expect(
        familyWeightedMajority(voters, [
          { voter: googleVoter, vote: null },
          { voter: "openai/gpt-6.2-astra", vote: "pass" },
          { voter: "anthropic/claude-opus-5-5", vote: "pass" },
        ]),
      ).toMatchObject({ winner: "pass", tie: false });
      expect(
        familyWeightedMajority(voters, [
          { voter: googleVoter, vote: null },
          { voter: "openai/gpt-6.2-astra", vote: "pass" },
          { voter: "anthropic/claude-opus-5-5", vote: "fail" },
        ]),
      ).toMatchObject({ winner: CANT_TELL, tie: true });
    }
  });

  test("third-party judges like Grok and Sol seat all 4 voters (0.5, 0.5, 1.0, 1.0; total 3.0): 2 families beat 1, 1.5 vs 1.5 ties", () => {
    expect(GROK_VOTERS).toEqual(SOL_VOTERS);
    expect(GROK_VOTERS).toHaveLength(4);

    // Astra + Opus (2.0) beat Neon + Carbon (1.0): 2 families beat 1 family
    expect(
      familyWeightedMajority(GROK_VOTERS, [
        { voter: "google/gemini-4-neon", vote: "fail" },
        { voter: "google/gemini-4-carbon", vote: "fail" },
        { voter: "openai/gpt-6.2-astra", vote: "pass" },
        { voter: "anthropic/claude-opus-5-5", vote: "pass" },
      ]),
    ).toEqual({
      winner: "pass",
      tie: false,
      family_scores: { fail: { num: 1, den: 1, value: 1 }, pass: { num: 2, den: 1, value: 2 } },
      raw_counts: { fail: 2, pass: 2 },
      total_weight: 3,
    });

    // Astra + Neon + Carbon (2.0) beat Opus (1.0)
    expect(
      familyWeightedMajority(GROK_VOTERS, [
        { voter: "google/gemini-4-neon", vote: "pass" },
        { voter: "google/gemini-4-carbon", vote: "pass" },
        { voter: "openai/gpt-6.2-astra", vote: "pass" },
        { voter: "anthropic/claude-opus-5-5", vote: "fail" },
      ]),
    ).toMatchObject({ winner: "pass", tie: false, family_scores: { pass: { num: 2, den: 1, value: 2 }, fail: { num: 1, den: 1, value: 1 } } });

    // Astra + Neon (1.5) vs Opus + Carbon (1.5) -> exact tie -> cant_tell
    expect(
      familyWeightedMajority(GROK_VOTERS, [
        { voter: "google/gemini-4-neon", vote: "pass" },
        { voter: "google/gemini-4-carbon", vote: "fail" },
        { voter: "openai/gpt-6.2-astra", vote: "pass" },
        { voter: "anthropic/claude-opus-5-5", vote: "fail" },
      ]),
    ).toMatchObject({ winner: CANT_TELL, tie: true, family_scores: { pass: { num: 3, den: 2, value: 1.5 }, fail: { num: 3, den: 2, value: 1.5 } } });

    // 3-label split: Astra + Neon (1.5) vs Opus (1.0) vs Carbon (0.5) -> 1.5 is NOT > 1.5 -> cant_tell
    expect(
      familyWeightedMajority(GROK_VOTERS, [
        { voter: "google/gemini-4-neon", vote: "pass" },
        { voter: "google/gemini-4-carbon", vote: "maybe" },
        { voter: "openai/gpt-6.2-astra", vote: "pass" },
        { voter: "anthropic/claude-opus-5-5", vote: "fail" },
      ]),
    ).toMatchObject({ winner: CANT_TELL, tie: true, family_scores: { pass: { num: 3, den: 2, value: 1.5 }, maybe: { num: 1, den: 2, value: 0.5 }, fail: { num: 1, den: 1, value: 1 } } });
  });

  test("abstention (cant_tell) and voter failure (null or omitted) keep seated denominator fixed so missing voters never flip a result", () => {
    // 3-voter Opus judge: Carbon fails/abstains, Neon + Astra agree -> 0.5 + 1.0 = 1.5 > 1.0 -> pass
    for (const carbonVote of [null, CANT_TELL, "CANT_TELL"]) {
      expect(
        familyWeightedMajority(OPUS_VOTERS, [
          { voter: "google/gemini-4-neon", vote: "pass" },
          { voter: "google/gemini-4-carbon", vote: carbonVote },
          { voter: "openai/gpt-6.2-astra", vote: "pass" },
        ]),
      ).toMatchObject({ winner: "pass", tie: false, family_scores: { pass: { num: 3, den: 2, value: 1.5 } } });
    }
    // Omitting Carbon behaves identically to null
    expect(
      familyWeightedMajority(OPUS_VOTERS, [
        { voter: "google/gemini-4-neon", vote: "pass" },
        { voter: "openai/gpt-6.2-astra", vote: "pass" },
      ]),
    ).toMatchObject({ winner: "pass", tie: false, family_scores: { pass: { num: 3, den: 2, value: 1.5 } } });

    // 3-voter Opus judge: Carbon fails/abstains, Neon disagrees with Astra -> 0.5 vs 1.0, neither > 1.0 -> cant_tell
    expect(
      familyWeightedMajority(OPUS_VOTERS, [
        { voter: "google/gemini-4-neon", vote: "fail" },
        { voter: "google/gemini-4-carbon", vote: null },
        { voter: "openai/gpt-6.2-astra", vote: "pass" },
      ]),
    ).toMatchObject({ winner: CANT_TELL, tie: true, family_scores: { fail: { num: 1, den: 2, value: 0.5 }, pass: { num: 1, den: 1, value: 1 } } });

    // 3-voter Opus judge: Astra fails/abstains, Neon + Carbon agree -> 1.0 <= 1.0 -> cant_tell (Google alone still cannot win)
    for (const astraVote of [null, CANT_TELL]) {
      expect(
        familyWeightedMajority(OPUS_VOTERS, [
          { voter: "google/gemini-4-neon", vote: "pass" },
          { voter: "google/gemini-4-carbon", vote: "pass" },
          { voter: "openai/gpt-6.2-astra", vote: astraVote },
        ]),
      ).toMatchObject({ winner: CANT_TELL, tie: true, family_scores: { pass: { num: 1, den: 1, value: 1 } } });
    }

    // Single surviving voter never carries a vote
    expect(familyWeightedMajority(OPUS_VOTERS, [{ voter: "openai/gpt-6.2-astra", vote: "pass" }])).toMatchObject({ winner: CANT_TELL, tie: true });
    expect(familyWeightedMajority(OPUS_VOTERS, [{ voter: "google/gemini-4-neon", vote: "pass" }])).toMatchObject({ winner: CANT_TELL, tie: true });

    // All abstentions or all failures never claim cant_tell as a non-tie winner
    expect(
      familyWeightedMajority(OPUS_VOTERS, [
        { voter: "google/gemini-4-neon", vote: CANT_TELL },
        { voter: "google/gemini-4-carbon", vote: CANT_TELL },
        { voter: "openai/gpt-6.2-astra", vote: CANT_TELL },
      ]),
    ).toEqual({ winner: CANT_TELL, tie: true, family_scores: {}, raw_counts: {}, total_weight: 2 });
    expect(familyWeightedMajority(OPUS_VOTERS, [])).toEqual({ winner: CANT_TELL, tie: true, family_scores: {}, raw_counts: {}, total_weight: 2 });

    // 4-voter panel: Carbon fails -> Astra + Opus = 2.0 > 1.5 wins, while Neon + Astra = 1.5 <= 1.5 is cant_tell (missing Carbon could tie 1.5 vs 1.5)
    expect(
      familyWeightedMajority(GROK_VOTERS, [
        { voter: "google/gemini-4-neon", vote: "fail" },
        { voter: "google/gemini-4-carbon", vote: null },
        { voter: "openai/gpt-6.2-astra", vote: "pass" },
        { voter: "anthropic/claude-opus-5-5", vote: "pass" },
      ]),
    ).toMatchObject({ winner: "pass", tie: false, family_scores: { pass: { num: 2, den: 1, value: 2 }, fail: { num: 1, den: 2, value: 0.5 } } });
    expect(
      familyWeightedMajority(GROK_VOTERS, [
        { voter: "google/gemini-4-neon", vote: "pass" },
        { voter: "google/gemini-4-carbon", vote: null },
        { voter: "openai/gpt-6.2-astra", vote: "pass" },
        { voter: "anthropic/claude-opus-5-5", vote: "fail" },
      ]),
    ).toMatchObject({ winner: CANT_TELL, tie: true, family_scores: { pass: { num: 3, den: 2, value: 1.5 }, fail: { num: 1, den: 1, value: 1 } } });

    // 4-voter panel: Opus fails -> Astra + Neon + Carbon = 2.0 > 1.5 wins; Astra + Neon vs Carbon = 1.5 <= 1.5 is cant_tell
    expect(
      familyWeightedMajority(GROK_VOTERS, [
        { voter: "google/gemini-4-neon", vote: "pass" },
        { voter: "google/gemini-4-carbon", vote: "pass" },
        { voter: "openai/gpt-6.2-astra", vote: "pass" },
        { voter: "anthropic/claude-opus-5-5", vote: null },
      ]),
    ).toMatchObject({ winner: "pass", tie: false });
    expect(
      familyWeightedMajority(GROK_VOTERS, [
        { voter: "google/gemini-4-neon", vote: "pass" },
        { voter: "google/gemini-4-carbon", vote: "fail" },
        { voter: "openai/gpt-6.2-astra", vote: "pass" },
        { voter: "anthropic/claude-opus-5-5", vote: null },
      ]),
    ).toMatchObject({ winner: CANT_TELL, tie: true });

    // 4-voter panel: both Google voters fail, Astra + Opus agree -> 2.0 > 1.5 wins; Astra + Opus fail, both Google voters agree -> 1.0 <= 1.5 cant_tell
    expect(
      familyWeightedMajority(GROK_VOTERS, [
        { voter: "openai/gpt-6.2-astra", vote: "pass" },
        { voter: "anthropic/claude-opus-5-5", vote: "pass" },
      ]),
    ).toMatchObject({ winner: "pass", tie: false });
    expect(
      familyWeightedMajority(GROK_VOTERS, [
        { voter: "google/gemini-4-neon", vote: "pass" },
        { voter: "google/gemini-4-carbon", vote: "pass" },
      ]),
    ).toMatchObject({ winner: CANT_TELL, tie: true });
  });

  test("exact BigInt rational arithmetic avoids floating-point drift for non-dyadic family splits (1/3 + 1/3 + 1/3 and lcm(2, 3) = 6)", () => {
    const thirds = ["google/m1", "google/m2", "google/m3", "openai/a1"];
    // 1/3 + 1/3 + 1/3 === 1 exactly vs 1 -> tie (cant_tell), never 1.0000000000000002 or 0.9999999999999999
    expect(
      familyWeightedMajority(thirds, [
        { voter: "google/m1", vote: "pass" },
        { voter: "google/m2", vote: "pass" },
        { voter: "google/m3", vote: "pass" },
        { voter: "openai/a1", vote: "fail" },
      ]),
    ).toEqual({
      winner: CANT_TELL,
      tie: true,
      family_scores: { pass: { num: 1, den: 1, value: 1 }, fail: { num: 1, den: 1, value: 1 } },
      raw_counts: { pass: 3, fail: 1 },
      total_weight: 2,
    });

    // 1/3 + 1 = 4/3 > 1 -> pass
    expect(
      familyWeightedMajority(thirds, [
        { voter: "google/m1", vote: "pass" },
        { voter: "google/m2", vote: "fail" },
        { voter: "google/m3", vote: "fail" },
        { voter: "openai/a1", vote: "pass" },
      ]),
    ).toMatchObject({
      winner: "pass",
      tie: false,
      family_scores: { pass: { num: 4, den: 3, value: 4 / 3 }, fail: { num: 2, den: 3, value: 2 / 3 } },
    });

    // lcm(2, 3) = 6: 2/3 + 1/2 = 7/6 > 1 wins; 1/3 + 1/2 = 5/6 < 1 ties/loses
    const mixed = ["google/m1", "google/m2", "google/m3", "openai/a1", "openai/a2"];
    expect(
      familyWeightedMajority(mixed, [
        { voter: "google/m1", vote: "pass" },
        { voter: "google/m2", vote: "pass" },
        { voter: "google/m3", vote: "fail" },
        { voter: "openai/a1", vote: "pass" },
        { voter: "openai/a2", vote: "fail" },
      ]),
    ).toMatchObject({
      winner: "pass",
      tie: false,
      family_scores: { pass: { num: 7, den: 6, value: 7 / 6 }, fail: { num: 5, den: 6, value: 5 / 6 } },
    });
  });

  test("rejects unseated or duplicate voters and returns cant_tell for single-family panels", () => {
    expect(() => familyWeightedMajority(["google/gemini-4-neon", "google/gemini-4-neon"], [])).toThrow("duplicate panel voter");
    expect(() => familyWeightedMajority(OPUS_VOTERS, [{ voter: "anthropic/claude-opus-5-5", vote: "pass" }])).toThrow("unseated panel voter");
    expect(() =>
      familyWeightedMajority(OPUS_VOTERS, [
        { voter: "google/gemini-4-neon", vote: "pass" },
        { voter: "google/gemini-4-neon", vote: "fail" },
      ]),
    ).toThrow("duplicate vote");
    expect(
      familyWeightedMajority(["google/gemini-4-neon", "google/gemini-4-carbon"], [
        { voter: "google/gemini-4-neon", vote: "pass" },
        { voter: "google/gemini-4-carbon", vote: "pass" },
      ]),
    ).toMatchObject({ winner: CANT_TELL, tie: true, total_weight: 1 });
  });
});

describe("classify", () => {
  test("each failure class is its own outcome, and none of them is a vote", () => {
    const base = vote("L", ASTRA_VOTERS[0]!, "pass");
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
    expect(classify({ ...base, text: '{"label": "cant_tell"}' }, LABELS)).toEqual({ failure: "parse_failure" });
    expect(classify({ ...base, route: "capy-subagent", status: null, stop: null, refused: true }, LABELS)).toEqual({ failure: "refusal" });
    expect(classify({ ...base, route: "capy-subagent", status: null, stop: null }, LABELS)).toEqual({ vote: "pass" });
  });
});

describe("kappa and exact BigInt boundaries", () => {
  test("Cohen's kappa matches hand-computed fixtures deterministically", () => {
    // 10 pairs: 4 pass/pass, 1 pass/fail, 2 fail/pass, 3 fail/fail. po = 0.7; pe = 0.5*0.6 + 0.5*0.4 = 0.5; kappa = 0.4.
    const pairs: [string, string][] = [...Array(4).fill(["pass", "pass"]), ["pass", "fail"], ...Array(2).fill(["fail", "pass"]), ...Array(3).fill(["fail", "fail"])];
    const k = cohenKappa(pairs);
    expect(k.po).toBeCloseTo(0.7, 12);
    expect(k.pe).toBeCloseTo(0.5, 12);
    expect(k.kappa).toBeCloseTo(0.4, 12);
    expect(cohenKappa(pairs)).toEqual(k);
    // 20 pairs: 9 a/a, 1 a/b, 2 b/a, 8 b/b. po = 0.85; pe = 0.5*0.55 + 0.5*0.45 = 0.5; kappa = 0.7.
    const k2 = cohenKappa([...Array(9).fill(["a", "a"]), ["a", "b"], ...Array(2).fill(["b", "a"]), ...Array(8).fill(["b", "b"])]);
    expect(k2.kappa).toBeCloseTo(0.7, 12);
    expect(cohenKappa([["a", "a"], ["b", "b"]]).kappa).toBe(1);
    expect(cohenKappa([["a", "a"], ["a", "a"]]).kappa).toBeNull();
    expect(cohenKappa([]).kappa).toBeNull();
  });

  test("exact BigInt comparisons handle kappa 0.6, cant_tell 20% and anchor 80% without float drift", () => {
    // 104 items: 17 pass/pass, 6 pass/fail, 9 fail/pass, 72 fail/fail -> kappa = 2340/3900 = 0.6 exactly.
    const cell = (i: number) => (i < 17 ? ["pass", "pass"] : i < 23 ? ["pass", "fail"] : i < 32 ? ["fail", "pass"] : ["fail", "fail"]);
    const pairs = Array.from({ length: 104 }, (_, i) => cell(i) as [string, string]);
    const k = cohenKappa(pairs);
    expect([k.n, k.agree, k.chance, k.kappa]).toEqual([104, 89, 6916, 0.6]);
    const shares = (89 / 104 - ((23 / 104) * (26 / 104) + (81 / 104) * (78 / 104))) / (1 - ((23 / 104) * (26 / 104) + (81 / 104) * (78 / 104)));
    expect(shares).toBeLessThan(0.6);
    expect(meetsKappaBar(k)).toBe(true);
    expect(meetsKappaBar({ n: 104, agree: 88, chance: 6916 })).toBe(false);
    expect(meetsKappaBar({ n: 2, agree: 2, chance: 4 })).toBe(false);

    // 20% cant_tell cap: exact 1/5 passes, 1 above fails
    expect(exceedsCantTellCap(26, 130)).toBe(false);
    expect(exceedsCantTellCap(27, 130)).toBe(true);
    expect(exceedsCantTellCap(29, 145)).toBe(false);
    expect(exceedsCantTellCap(30, 145)).toBe(true);
    expect(exceedsCantTellCap(0, 0)).toBe(false);

    // 80% anchor bar: exact 4/5 is not flagged, below 4/5 is flagged
    expect(belowAnchorBar(4, 5)).toBe(false);
    expect(belowAnchorBar(3, 5)).toBe(true);
    expect(belowAnchorBar(0, 0)).toBe(true);
  });
});

describe("gates", () => {
  const agree = (_i: number, v: string, l: string) => vote(l, v, Number(l.slice(1)) % 3 ? "pass" : "fail");
  const judgeOf = (i: number) => (i % 3 ? "pass" : "fail");

  test("100 majority items, no can't tell and full agreement pass, with family-1.0 weighting recorded", () => {
    const r = world(100, agree, judgeOf);
    expect(r.verdict).toBe("pass");
    expect(r.weighting).toBe(WEIGHTING_SCHEME);
    expect(r.total_family_weight).toBe(2);
    expect([r.majority_items, r.cant_tell, r.anchors, r.kappa]).toEqual([100, 0, 2, 1]);
    expect(r.prevalence).toEqual({ judge: { pass: 66, fail: 34 }, panel: { pass: 66, fail: 34 } });
    expect(r.voters.map((v) => [v.voter, v.family, v.weight, v.votes, v.kappa_vs_judge, v.anchors.flagged])).toEqual([
      ["google/gemini-4-neon", "google", { num: 1, den: 2, value: 0.5 }, 102, 1, false],
      ["google/gemini-4-carbon", "google", { num: 1, den: 2, value: 0.5 }, 102, 1, false],
      ["anthropic/claude-opus-5-5", "anthropic", { num: 1, den: 1, value: 1 }, 102, 1, false],
    ]);
    expect(r.pairwise.every((p) => p.both === 100 && p.agree === 100)).toBe(true);
    expect(r.arms.map((a) => [a.arm, a.items])).toEqual([["gstack", 50], ["none", 50]]);
  });

  test("under 100 majority items is incomplete, and 40 is the floor for a plan frozen before 2026-11-22", () => {
    expect(world(99, agree, judgeOf)).toMatchObject({ verdict: "incomplete", majority_items: 99 });
    expect(world(40, agree, judgeOf, 40)).toMatchObject({ verdict: "pass", majority_items: 40, floor: 40 });
    expect(world(39, agree, judgeOf, 40)).toMatchObject({ verdict: "incomplete" });
  });

  test("Google-only agreement against Opus/Astra is cant_tell under R138; above 20% cant_tell is incomplete, at 20% passes", () => {
    const googleTie = (bad: number) => (i: number, v: string, l: string) =>
      i < bad ? vote(l, v, v === "anthropic/claude-opus-5-5" ? "fail" : "pass") : agree(i, v, l);
    const at = world(130, googleTie(26), judgeOf);
    expect([at.cant_tell, at.cant_tell_rate, at.majority_items, at.verdict]).toEqual([26, 0.2, 104, "pass"]);
    const over = world(130, googleTie(27), judgeOf);
    expect([over.cant_tell, over.verdict]).toEqual([27, "incomplete"]);
    expect(over.reasons[0]).toContain("above the 20% cap");
  });

  test("every failure class stays in its voter's denominator and in the arm table; Opus failing leaves Google at 1.0 (cant_tell) while Carbon failing still passes when Neon + Opus agree (1.5 > 1.0)", () => {
    const fiveFails = (target: string) => (i: number, v: string, l: string): Reply => {
      if (v !== target || i >= 5) return agree(i, v, l);
      const base = vote(l, v, "pass");
      return [
        err(l, v),
        { ...base, text: "" },
        { ...base, stop: { class: "truncated", signal: "max_tokens", refusal_part: false } as ProviderStop },
        { ...base, text: "no json" },
        { ...base, stop: { class: "refusal", signal: "refusal", refusal_part: false } as ProviderStop },
      ][i]!;
    };

    // Opus fails on 5 items -> Neon (0.5) + Carbon (0.5) = 1.0 <= 1.0 -> those 5 items are cant_tell
    const opusFail = world(105, fiveFails("anthropic/claude-opus-5-5"), judgeOf);
    const opus = opusFail.voters.find((v) => v.voter === "anthropic/claude-opus-5-5")!;
    expect(opus.failures).toEqual({ provider_error: 1, empty: 1, truncated: 1, parse_failure: 1, refusal: 1 });
    expect([opus.replies, opus.votes, opus.kappa_items]).toEqual([107, 102, 100]);
    expect(opusFail.arms.reduce((s, a) => s + Object.values(a.failures).reduce((x, y) => x + y, 0), 0)).toBe(5);
    expect([opusFail.majority_items, opusFail.cant_tell, opusFail.verdict]).toEqual([100, 5, "pass"]);

    // Carbon fails on 5 items -> Neon (0.5) + Opus (1.0) = 1.5 > 1.0 -> all 100 items keep strict majority
    const carbonFail = world(100, fiveFails("google/gemini-4-carbon"), judgeOf);
    const carbon = carbonFail.voters.find((v) => v.voter === "google/gemini-4-carbon")!;
    expect(carbon.failures).toEqual({ provider_error: 1, empty: 1, truncated: 1, parse_failure: 1, refusal: 1 });
    expect([carbonFail.majority_items, carbonFail.cant_tell, carbonFail.verdict]).toEqual([100, 0, "pass"]);
  });

  test("scorePanel works across Opus, Neon, Carbon and third-party (Grok/Sol) judges with accurate Judge check blocks", () => {
    // Opus judge: Astra + Neon (1.5) wins even when Carbon disagrees; Neon + Carbon vs Astra is cant_tell
    const opusRes = world(
      100,
      (i, v, l) => vote(l, v, v === "google/gemini-4-carbon" ? (judgeOf(i) === "pass" ? "fail" : "pass") : judgeOf(i)),
      judgeOf,
      100,
      "anthropic/claude-opus-5-5",
      ["openai/gpt-6.2-sol"],
    );
    expect([opusRes.verdict, opusRes.total_family_weight, opusRes.majority_items, opusRes.cant_tell]).toEqual(["pass", 2, 100, 0]);

    // Neon judge: 3 families, weight 1 each, any 2 of 3 win
    const neonRes = world(
      100,
      (i, v, l) => vote(l, v, v === "google/gemini-4-carbon" ? (judgeOf(i) === "pass" ? "fail" : "pass") : judgeOf(i)),
      judgeOf,
      100,
      "google/gemini-4-neon",
      ["anthropic/claude-opus-5-5"],
    );
    expect([neonRes.verdict, neonRes.total_family_weight, neonRes.majority_items]).toEqual(["pass", 3, 100]);
    expect(neonRes.voters.map((v) => v.weight.value)).toEqual([1, 1, 1]);

    // Grok judge (4 voters, 3 families): Astra + Opus (2.0) beat Neon + Carbon (1.0) on every item
    const grokItems: ReceiptItem[] = [
      ...Array.from({ length: 100 }, (_, i) => ({ label: "L" + i, id: "t" + i, arm: "none", anchor: null, output_digest: D })),
      { label: "A0", id: "a0", arm: null, anchor: "pass", output_digest: D },
      { label: "A1", id: "a1", arm: null, anchor: "fail", output_digest: D },
    ];
    const grokRec = receipt(grokItems, 100, "x-ai/grok-4.7", ["anthropic/claude-opus-5-5"]);
    const grokReplies = Object.fromEntries(
      grokRec.voters.map((v) => [
        v,
        grokItems.map((it, i) => {
          if (it.anchor) return vote(it.label, v, it.anchor);
          const want = judgeOf(i);
          const flipped = want === "pass" ? "fail" : "pass";
          return vote(it.label, v, v.startsWith("google/") ? flipped : want);
        }),
      ]),
    );
    const grokRes = scorePanel(grokRec, grokReplies, Object.fromEntries(grokItems.filter((i) => !i.anchor).map((it, i) => [it.id, judgeOf(i)])));
    expect([grokRes.verdict, grokRes.total_family_weight, grokRes.majority_items, grokRes.cant_tell, grokRes.kappa]).toEqual(["pass", 3, 100, 0, 1]);

    const grokBlock = judgeCheckBlock(grokRes, grokRec);
    expect(grokBlock).toContain("Panel vote: family-weighted majority");
    expect(grokBlock).toContain("Panel weighting: family-1.0 (1.0 per provider family; total weight 3)");
    expect(grokBlock).toContain("the 4 voters span 3 provider families (google, openai, anthropic); weighted 1.0 vote per provider family (google (2 voters split 1.0 at 1/2 each)).");

    const neonRec = receipt(grokItems, 100, "google/gemini-4-neon", ["anthropic/claude-opus-5-5"]);
    const neonBlock = judgeCheckBlock(neonRes, neonRec);
    expect(neonBlock).toContain("the 3 voters span 3 provider families (google, openai, anthropic), weighted 1.0 vote per provider family (1 each).");
  });

  test("kappa under 0.6 fails; a single-label set has undefined kappa and fails", () => {
    const r = world(100, agree, (i) => (i % 2 ? "pass" : "fail"));
    expect(r.verdict).toBe("fail");
    expect(r.kappa!).toBeLessThan(0.6);
    const flat = world(100, (_i, v, l) => vote(l, v, "pass"), () => "pass");
    expect([flat.verdict, flat.kappa]).toEqual(["fail", null]);
  });

  test("kappa of exactly 0.6 passes in full scorePanel via BigInt comparison", () => {
    const cell = (i: number) => (i < 17 ? ["pass", "pass"] : i < 23 ? ["pass", "fail"] : i < 32 ? ["fail", "pass"] : ["fail", "fail"]);
    const r = world(104, (i, v, l) => vote(l, v, cell(i)[1]!), (i) => cell(i)[0]!);
    expect(r.verdict).toBe("pass");
    expect(r.kappa).toBe(0.6);
    expect(r.reasons).toEqual([]);
  });

  test("a voter failing its anchors is flagged and still votes; nothing drops it", () => {
    const items: ReceiptItem[] = [
      ...Array.from({ length: 100 }, (_, i) => ({ label: "L" + i, id: "t" + i, arm: "none", anchor: null, output_digest: D })),
      ...Array.from({ length: 5 }, (_, i) => ({ label: "A" + i, id: "a" + i, arm: null, anchor: i % 2 ? "fail" : "pass", output_digest: D })),
    ];
    const replies = Object.fromEntries(ASTRA_VOTERS.map((v) => [v, items.map((it, i) => (it.anchor ? vote(it.label, v, v === ASTRA_VOTERS[0] ? (it.anchor === "pass" ? "fail" : "pass") : it.anchor) : vote(it.label, v, i % 3 ? "pass" : "fail")))]));
    const r = scorePanel(receipt(items), replies, Object.fromEntries(items.filter((i) => !i.anchor).map((it, i) => [it.id, i % 3 ? "pass" : "fail"])));
    expect(r.flagged).toEqual([ASTRA_VOTERS[0]!]);
    const neon = r.voters[0]!;
    expect(neon.anchors).toEqual({ correct: 0, total: 5, accuracy: 0, flagged: true });
    expect(neon.votes).toBe(105);
    expect(r.voters.length).toBe(3);
    expect(r.verdict).toBe("pass");
  });

  test("handles prototype property names (constructor, __proto__) as rubric labels safely in familyWeightedMajority", () => {
    const res = familyWeightedMajority(OPUS_VOTERS, [
      { voter: "google/gemini-4-neon", vote: "constructor" },
      { voter: "google/gemini-4-carbon", vote: "__proto__" },
      { voter: "openai/gpt-6.2-astra", vote: "constructor" },
    ]);
    expect(res.winner).toBe("constructor");
    expect(res.tie).toBe(false);
    expect(Object.hasOwn(res.raw_counts, "constructor")).toBe(true);
    expect(res.raw_counts["constructor"]).toBe(2);
    expect(Object.hasOwn(res.raw_counts, "__proto__")).toBe(true);
    expect(res.raw_counts["__proto__"]).toBe(1);
    expect(Object.hasOwn(res.family_scores, "constructor")).toBe(true);
    expect(res.family_scores["constructor"]).toEqual({ num: 3, den: 2, value: 1.5 });
    expect(Object.hasOwn(res.family_scores, "__proto__")).toBe(true);
    expect(res.family_scores["__proto__"]).toEqual({ num: 1, den: 2, value: 0.5 });

    const protoWins = familyWeightedMajority(OPUS_VOTERS, [
      { voter: "google/gemini-4-neon", vote: "__proto__" },
      { voter: "google/gemini-4-carbon", vote: "constructor" },
      { voter: "openai/gpt-6.2-astra", vote: "__proto__" },
    ]);
    expect(protoWins.winner).toBe("__proto__");
    expect(Object.hasOwn(protoWins.family_scores, "__proto__")).toBe(true);
    expect(protoWins.family_scores["__proto__"]).toEqual({ num: 3, den: 2, value: 1.5 });
  });

  test("refuses missing replies, legacy receipts without weighting or voter_weights, unsupported weighting, or tampered voter_weights", () => {
    const items: ReceiptItem[] = [{ label: "L0", id: "t0", arm: "none", anchor: null, output_digest: D }, { label: "A0", id: "a0", arm: null, anchor: "pass", output_digest: D }];
    const rec = receipt(items);
    expect(() => scorePanel(rec, { [ASTRA_VOTERS[0]!]: [], [ASTRA_VOTERS[1]!]: [], [ASTRA_VOTERS[2]!]: [] }, { t0: "pass" })).toThrow("has no reply");
    const okReplies = Object.fromEntries(ASTRA_VOTERS.map((v) => [v, items.map((it) => vote(it.label, v, "pass"))]));
    const { weighting: _w, ...legacyNoWeighting } = rec;
    expect(() => scorePanel(legacyNoWeighting as PanelReceipt, okReplies, { t0: "pass" })).toThrow("missing or unsupported panel weighting");
    const { voter_weights: _vw, ...legacyNoVoterWeights } = rec;
    expect(() => scorePanel(legacyNoVoterWeights as PanelReceipt, okReplies, { t0: "pass" })).toThrow("receipt voter_weights is missing");
    expect(() => scorePanel({ ...rec, weighting: "unweighted" as never }, okReplies, { t0: "pass" })).toThrow("missing or unsupported panel weighting");
    expect(() =>
      scorePanel({ ...rec, voter_weights: { ...rec.voter_weights, "google/gemini-4-neon": { num: 1, den: 1, value: 1, family: "google" } } }, okReplies, { t0: "pass" }),
    ).toThrow("does not match family-1.0");
    expect(() =>
      scorePanel({ ...rec, voter_weights: { ...rec.voter_weights, "google/gemini-4-neon": { num: 1, den: 2, value: 0.9, family: "google" } } }, okReplies, { t0: "pass" }),
    ).toThrow("does not match family-1.0");
  });
});
