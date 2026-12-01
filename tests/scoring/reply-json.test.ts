// Copyright (c) 2026 Garry Tan. MIT License.
// src/scoring/reply-json.ts: the three JSON readers, each pinned to the copy it replaces, and strict label parsing.
import { describe, expect, test } from "bun:test";
import { exactlyOnce, labelledBlock, lastJson, replyJson, strictLabel } from "../../src/scoring/reply-json.ts";
import { lastJson as autoplanLastJson } from "../../lanes/autoplan-audit/judge.ts";
import { lastJson as productValueLastJson } from "../../lanes/product-value/judge.ts";
import { parseLabels as dayOneParseLabels } from "../../lanes/day-one/judge.ts";
import { replyJson as csoReplyJson } from "../../lanes/outcome-skills/cso/judge/schema.ts";

const F = "\x60\x60\x60";
const corpus = [
  '{"label":"LANDED"}',
  "Reasoning first.\n" + F + 'json\n{"label":"PARTLY","quote":"a } b"}\n' + F + "\nDone.",
  F + 'json\n{"label":"A"}\n' + F + "\nthen\n" + F + '\n{"label":"B"}\n' + F,
  'The answer is {"label": "NOT_LANDED", "quote": "x"} as stated.',
  "[1, 2, 3]",
  '"just a string"',
  "42",
  F + "json\n{broken\n" + F + '\n{"ok": true}',
  "nothing here",
  "",
  F + 'js\n{"lang":"js"}\n' + F,
  'two {"a":1} objects {"b":2}',
];

describe("lastJson", () => {
  test("whole reply, then fences last first, then the outer brace span; objects and arrays only", () => {
    expect(lastJson('{"label":"LANDED"}')).toEqual({ label: "LANDED" });
    expect(lastJson(corpus[2]!)).toEqual({ label: "B" });
    expect(lastJson(corpus[3]!)).toEqual({ label: "NOT_LANDED", quote: "x" });
    expect(lastJson(corpus[1]!)).toEqual({ label: "PARTLY", quote: "a } b" });
    expect(lastJson("[1, 2, 3]")).toEqual([1, 2, 3]);
    expect(lastJson('"just a string"')).toBeNull();
    expect(lastJson("42")).toBeNull();
    expect(lastJson(corpus[11]!)).toBeNull();
  });
  test("it reads every case exactly as the frozen autoplan-audit and product-value copies do", () => {
    for (const t of corpus) {
      expect(JSON.stringify(lastJson(t))).toBe(JSON.stringify(autoplanLastJson(t)));
      expect(JSON.stringify(lastJson(t))).toBe(JSON.stringify(productValueLastJson(t)));
    }
  });
});

describe("replyJson", () => {
  test("whole reply, then only the last json or untagged fence; any JSON value counts", () => {
    expect(replyJson("42")).toBe(42);
    expect(replyJson(corpus[2]!)).toEqual({ label: "B" });
    expect(replyJson(corpus[1]!)).toEqual({ label: "PARTLY", quote: "a } b" });
    expect(replyJson(corpus[3]!)).toBeUndefined();
    expect(replyJson(corpus[10]!)).toBeUndefined();
    expect(replyJson("nothing here")).toBeUndefined();
  });
  test("the cso lane's parsers read through it", () => {
    expect(csoReplyJson).toBe(replyJson);
  });
});

describe("labelledBlock", () => {
  test("the last block with the exact label is read; a missing block or a non-JSON last block is bad", () => {
    const two = F + 'labels\n{"items":[1]}\n' + F + "\n" + F + 'json\n{"x":1}\n' + F + "\n" + F + ' labels \n{"items":[2]}\n' + F;
    expect(labelledBlock(two, "labels")).toEqual({ kind: "ok", value: { items: [2] } });
    expect(labelledBlock(F + 'json\n{"items":[]}\n' + F, "labels")).toEqual({ kind: "bad", reason: "no fenced block labelled labels" });
    expect(labelledBlock(F + 'labels\n{"items":[1]}\n' + F + "\n" + F + "labels\n{oops\n" + F, "labels")).toEqual({ kind: "bad", reason: "the last labels block is not JSON" });
    expect(labelledBlock(null, "labels").kind).toBe("bad");
  });
  test("it finds the block the frozen day-one reader finds", () => {
    const ok = F + 'labels\n{"items":[{"id":"c1","covered":true,"usable":false}]}\n' + F;
    const block = labelledBlock(ok, "labels");
    expect(block).toEqual({ kind: "ok", value: { items: [{ id: "c1", covered: true, usable: false }] } });
    expect(dayOneParseLabels(ok, ["c1"]).kind).toBe("ok");
    expect(dayOneParseLabels(F + "labels\n{oops\n" + F, ["c1"])).toMatchObject({ kind: "bad", reason: "the last labels block is not JSON" });
  });
});

describe("strict labels", () => {
  test("labels fold case, spaces and dashes and must be on the set", () => {
    const L = ["LANDED", "PARTLY", "NOT_LANDED"] as const;
    expect(strictLabel(" not landed ", L)).toBe("NOT_LANDED");
    expect(strictLabel("Not-Landed", L)).toBe("NOT_LANDED");
    expect(strictLabel("landed!", L)).toBeNull();
    expect(strictLabel(3, L)).toBeNull();
  });
  test("exactlyOnce keeps one valid entry per id; unknown, repeated and invalid ids are garbled, absent ids missing", () => {
    const entries = [{ id: "a", v: true }, { id: "b", v: "no" }, { id: "c", v: true }, { id: "c", v: false }, { id: "z", v: true }, null];
    const r = exactlyOnce(entries, ["a", "b", "c", "d"], (e) => e?.id, (e) => (typeof e?.v === "boolean" ? e.v : null));
    expect(r).toEqual({ cells: [{ id: "a", value: true }], missing: ["d"], garbled: ["b", "c", "z", "undefined"] });
    expect(exactlyOnce("not a list", ["a"], (e) => e.id, () => 1)).toEqual({ cells: [], missing: ["a"], garbled: [] });
  });
  test("exactlyOnce lists an id String cannot convert as garbled instead of throwing", () => {
    const odd = [{ id: Object.create(null) }, { id: { toString: () => { throw new Error("no"); } } }, { id: "a" }];
    expect(exactlyOnce(odd, ["a"], (e) => e.id, () => true)).toEqual({ cells: [{ id: "a", value: true }], missing: [], garbled: ["<unprintable id>"] });
  });
});
