// Copyright (c) 2026 Garry Tan. MIT License.
// src/scoring/agreement.ts against hand-computed fixtures and the lane copies it replaces.
import { describe, expect, test } from "bun:test";
import { binaryKappa, cohenKappa, pairwiseAgreement, perVoterKappa, prevalence, rawAgreement } from "../../src/scoring/agreement.ts";
import { kappa as autoplanKappa } from "../../lanes/autoplan-audit/stats.ts";
import { kappa as productValueKappa } from "../../lanes/product-value/stats.ts";
import { cohenKappa as stateMachinesKappa } from "../../lanes/outcome-skills/statemachines/packets.ts";

const rep = <T>(n: number, x: T): T[] => Array.from({ length: n }, () => x);
// A 2x2 table: 20 yes-yes, 5 yes-no, 10 no-yes, 15 no-no. po = 35/50 = 0.7; pa = 0.5, pb = 0.6; pe = 0.5*0.6 + 0.5*0.4 = 0.5; kappa = 0.2/0.5 = 0.4.
const table: Array<[boolean, boolean]> = [...rep(20, [true, true] as [boolean, boolean]), ...rep(5, [true, false] as [boolean, boolean]), ...rep(10, [false, true] as [boolean, boolean]), ...rep(15, [false, false] as [boolean, boolean])];
// Three labels over 10 items: a-a x3, b-b x2, a-b x1, c-c x2, c-a x2. po = 0.7; rater 1 a .4 b .2 c .4, rater 2 a .5 b .3 c .2; pe = .2 + .06 + .08 = .34; kappa = .36/.66 = 6/11.
const three: Array<[string, string]> = [...rep(3, ["a", "a"] as [string, string]), ...rep(2, ["b", "b"] as [string, string]), ["a", "b"], ...rep(2, ["c", "c"] as [string, string]), ...rep(2, ["c", "a"] as [string, string])];

describe("Cohen's kappa", () => {
  test("hand-computed binary and three-label fixtures", () => {
    expect(cohenKappa(table)).toBeCloseTo(0.4, 12);
    expect(binaryKappa(table)).toBeCloseTo(0.4, 12);
    expect(cohenKappa(three)).toBeCloseTo(6 / 11, 12);
    expect(binaryKappa([[true, false], [false, true]])).toBe(-1);
  });
  test("no pairs, or chance agreement of 1, is null, never NaN", () => {
    expect(cohenKappa([])).toBeNull();
    expect(binaryKappa([])).toBeNull();
    expect(cohenKappa(rep(4, ["x", "x"] as [string, string]))).toBeNull();
    expect(binaryKappa(rep(4, [true, true] as [boolean, boolean]))).toBeNull();
  });
  test("cohenKappa equals the state-machines copy and binaryKappa the autoplan-audit and product-value copies, bit for bit, on random tables", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let t = 0; t < 300; t++) {
      const n = 1 + Math.floor(rnd() * 60);
      const cat = Array.from({ length: n }, () => [String(Math.floor(rnd() * 3)), String(Math.floor(rnd() * 3))] as [string, string]);
      const bin = Array.from({ length: n }, () => [rnd() < 0.6, rnd() < 0.5] as [boolean, boolean]);
      expect(cohenKappa(cat)).toBe(stateMachinesKappa(cat));
      expect(binaryKappa(bin)).toBe(autoplanKappa(bin));
      expect(binaryKappa(bin)).toBe(productValueKappa(bin));
      const k = cohenKappa(bin), b = binaryKappa(bin);
      if (k === null || b === null) expect(k).toBe(b);
      else expect(k).toBeCloseTo(b, 12);
    }
  });
});

describe("prevalence and agreement", () => {
  test("prevalence counts each label's share in first-seen order", () => {
    expect(prevalence(["b", "a", "b", "b"])).toEqual([{ label: "b", count: 3, share: 0.75 }, { label: "a", count: 1, share: 0.25 }]);
    expect(prevalence([])).toEqual([]);
    expect(rawAgreement(three)).toBe(0.7);
    expect(rawAgreement([])).toBeNull();
  });
  test("per-voter kappa and pairwise agreement use only items both sides labelled", () => {
    const judge = new Map([["1", "y"], ["2", "n"], ["3", "y"], ["4", "n"]]);
    const voters = { astra: new Map([["1", "y"], ["2", "n"], ["3", "n"], ["4", "n"]]), opus: new Map([["1", "y"], ["2", "n"], ["4", "n"]]), carbon: new Map([["5", "y"]]) };
    expect(perVoterKappa(judge, voters)).toEqual([
      { voter: "astra", items: 4, agreement: 0.75, kappa: 0.5 },
      { voter: "opus", items: 3, agreement: 1, kappa: 1 },
      { voter: "carbon", items: 0, agreement: null, kappa: null },
    ]);
    expect(pairwiseAgreement(voters)).toEqual([
      { a: "astra", b: "opus", items: 3, agreement: 1, kappa: 1 },
      { a: "astra", b: "carbon", items: 0, agreement: null, kappa: null },
      { a: "opus", b: "carbon", items: 0, agreement: null, kappa: null },
    ]);
  });
});
