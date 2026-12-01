// Copyright (c) 2026 Garry Tan. MIT License.
// src/scoring/blind.ts: crypto-random labels, stripped packets and the leak check.
import { describe, expect, test } from "bun:test";
import { blindPackets, LABEL_ALPHABET, leaks, mintLabel, shuffled } from "../../src/scoring/blind.ts";

/** A byte source that replays a fixed list, then counts up, so tests are exact. */
const bytes = (fixed: number[]) => { let i = 0; return (n: number) => Uint8Array.from({ length: n }, () => (i < fixed.length ? fixed[i++]! : i++ % 256)); };

describe("labels", () => {
  test("a label uses only the alphabet, keeps its prefix and length, and skips bytes that would bias it", () => {
    const l = mintLabel(() => false, { prefix: "p-", length: 4, random: bytes([255, 248, 0, 1, 30, 31]) });
    expect(l).toBe("p-" + LABEL_ALPHABET[0] + LABEL_ALPHABET[1] + LABEL_ALPHABET[30] + LABEL_ALPHABET[0]);
    expect(LABEL_ALPHABET).not.toMatch(/[01ilo]/);
  });
  test("a taken label is never returned", () => {
    const first = mintLabel(() => false, { length: 3, random: bytes([0, 0, 0]) });
    const second = mintLabel((x) => x === first, { length: 3, random: bytes([0, 0, 0, 1, 1, 1]) });
    expect(second).not.toBe(first);
  });
  test("default labels come from crypto random bytes and do not repeat across many draws", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) seen.add(mintLabel((x) => seen.has(x)));
    expect(seen.size).toBe(2000);
    for (const l of seen) expect(l).toMatch(new RegExp("^[" + LABEL_ALPHABET + "]{8}$"));
  });
  test("a full label space stops with E_BLIND_LABELS instead of spinning", () => {
    expect(() => mintLabel(() => true, { length: 1 })).toThrow("E_BLIND_LABELS");
    expect(() => mintLabel(() => false, { length: 2, random: (n) => new Uint8Array(n).fill(255) })).toThrow("E_BLIND_LABELS");
    expect(() => mintLabel(() => false, { length: 0 })).toThrow("E_USAGE");
  });
  test("a shuffle is a permutation", () => {
    const xs = Array.from({ length: 50 }, (_, i) => i);
    expect([...shuffled(xs)].sort((a, b) => a - b)).toEqual(xs);
  });
});

describe("blind packets", () => {
  const items = [
    { key: "unit-1/gstack", item: { arm: "gstack", model: "claude-opus-5-5", source: "lanes/x", plan: "Plan one text", checks: ["c1", "c2"] } },
    { key: "unit-1/none", item: { arm: "none", model: "gpt-6.2-sol", source: "lanes/y", plan: "Plan two text", checks: ["c1"] } },
    { key: "unit-2/gstack", item: { arm: "gstack", model: "particle-1", source: "lanes/z", plan: "Plan three text", checks: [] } },
  ];
  test("stripped fields are gone, every packet has a fresh label, and the key map gives each item back", () => {
    const { packets, keys } = blindPackets(items, ["arm", "model", "source"]);
    expect(packets).toHaveLength(3);
    for (const p of packets) expect(Object.keys(p).sort()).toEqual(["checks", "label", "plan"]);
    expect(new Set(packets.map((p) => p.label)).size).toBe(3);
    expect(Object.values(keys).sort()).toEqual(items.map((i) => i.key).sort());
    for (const p of packets) expect(p.plan).toBe(items.find((i) => i.key === keys[p.label])!.item.plan);
    const text = JSON.stringify(packets);
    expect(leaks(text, ["gstack", "none", "claude-opus-5-5", "gpt-6.2-sol", "particle-1", "lanes/", "unit-1", "unit-2"])).toEqual([]);
  });
  test("leaks names any forbidden string left in the text, case-insensitive, and ignores blank names", () => {
    expect(leaks("Plan by GSTACK on Opus", ["gstack", "opus", "sol", " "])).toEqual(["gstack", "opus"]);
  });
  test("an item field named label is refused, since it would hide the minted label", () => {
    expect(() => blindPackets([{ key: "k", item: { label: "LANDED", text: "x" } }], [])).toThrow("E_USAGE");
  });
  test("a numeric strip key drops the field of the same name", () => {
    const { packets } = blindPackets([{ key: "k", item: { 0: "arm-a", 1: "kept" } }], [0]);
    expect(packets[0]).toEqual({ label: expect.any(String), 1: "kept" });
  });
});
