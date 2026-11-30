// Copyright (c) 2026 Garry Tan. MIT License.
// src/scoring/quote.ts: evidence quotes found in the judged text after normalization.
import { describe, expect, test } from "bun:test";
import { normalize, quoteFound } from "../../src/scoring/quote.ts";
import { quoteFound as autoplanQuoteFound } from "../../lanes/autoplan-audit/judge.ts";

const text = "## Plan\n\nWe **add** a \u201cretry\u201d loop \u2014 the `fetch` call waits 2s.\n| col | val |\nThen we ship it.";

describe("quote found", () => {
  test("curly quotes, dashes, markdown marks, case and whitespace are normalized on both sides", () => {
    expect(normalize("## Head\n  A  \u2018b\u2019 \u2013 *c*")).toBe("head a 'b' - c");
    expect(quoteFound('we add a "retry" loop - the fetch call', text)).toBe(true);
    expect(quoteFound("WE   ADD", text)).toBe(true);
  });
  test("an ellipsis splits the quote into parts that must appear in order, without overlap", () => {
    expect(quoteFound("we add ... then we ship", text)).toBe(true);
    expect(quoteFound("we add\u2026ship it", text)).toBe(true);
    expect(quoteFound("then we ship ... we add", text)).toBe(false);
    expect(quoteFound("ship ... ship", text)).toBe(false);
  });
  test("an empty quote, or one made only of an ellipsis, is never found", () => {
    expect(quoteFound("", text)).toBe(false);
    expect(quoteFound(" ... ", text)).toBe(false);
    expect(quoteFound("not there", text)).toBe(false);
  });
  test("it answers as the frozen autoplan-audit copy does", () => {
    for (const q of ["we add", "then we ship ... we add", "", "loop \u2014 the", "| col |", "2s. then"]) expect(quoteFound(q, text)).toBe(autoplanQuoteFound(q, text));
  });
});
