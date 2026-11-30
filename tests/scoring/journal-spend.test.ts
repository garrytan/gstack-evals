// Copyright (c) 2026 Garry Tan. MIT License.
// src/scoring/journal-spend.ts: the metering journal's measured and unknown spend, as the harness-mechanics judge check reads it.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { journalSpend, journalSpendText } from "../../src/scoring/journal-spend.ts";
import { journalSpend as harnessJournalSpend } from "../../lanes/harness-mechanics/judge-check.ts";

const lines = [
  { kind: "reserve", lease_id: "l1", max_micros: 999 },
  { kind: "request", reservation_id: "r1", max_micros: 300000 },
  { kind: "outcome", reservation_id: "r1", outcome: { kind: "spent", spent_micros: 120000 } },
  { kind: "request", reservation_id: "r2", max_micros: 200000 },
  { kind: "outcome", reservation_id: "r2", outcome: { kind: "unknown" } },
  { kind: "request", reservation_id: "r3", max_micros: 250000 },
  { kind: "request", reservation_id: "r4", max_micros: 50000 },
  { kind: "outcome", reservation_id: "r4", outcome: { kind: "spent", spent_micros: 30000 } },
];
const text = lines.map((l) => JSON.stringify(l)).join("\n") + "\n{not json\n\n";

describe("journal spend", () => {
  test("spent outcomes are measured; an unknown outcome and an unanswered request count at their reserved maximum", () => {
    expect(journalSpendText(text)).toEqual({ measured_usd: 0.15, unknown_count: 2, unknown_usd: 0.45 });
  });
  test("an outcome with no request line is unknown at zero; an empty or missing journal is no spend", () => {
    expect(journalSpendText(JSON.stringify({ kind: "outcome", reservation_id: "x", outcome: { kind: "error" } }))).toEqual({ measured_usd: 0, unknown_count: 1, unknown_usd: 0 });
    expect(journalSpendText("")).toEqual({ measured_usd: 0, unknown_count: 0, unknown_usd: 0 });
    expect(journalSpend(join(tmpdir(), "no-such-journal-" + Date.now() + ".ndjson"))).toEqual({ measured_usd: 0, unknown_count: 0, unknown_usd: 0 });
  });
  test("the file reader matches the text reader, and harness-mechanics now reads through it", () => {
    const d = mkdtempSync(join(tmpdir(), "journal-spend-"));
    writeFileSync(join(d, "j.ndjson"), text);
    expect(journalSpend(join(d, "j.ndjson"))).toEqual(journalSpendText(text));
    expect(harnessJournalSpend).toBe(journalSpend);
  });
});
