// Copyright (c) 2026 Garry Tan. MIT License.
// A judge metering journal's money (workbench plan section 3.3, GST-3226), from lanes/harness-mechanics/judge-check.ts. The
// journal is the metering proxy's ndjson (src/runner/proxy/metering-proxy.ts): a request line carries the call's
// reservation id and its reserved maximum, an outcome line its settled outcome. measured_usd sums the spent outcomes;
// unknown_count and unknown_usd count calls whose outcome is anything but spent, or whose request has no outcome line, at
// their reserved maximum, which is where the ledger settles them. A line that does not parse is skipped, and a missing
// file is no spend.
import { existsSync, readFileSync } from "node:fs";

export type JudgeSpend = { measured_usd: number; unknown_count: number; unknown_usd: number };

/** journalSpendText over a journal file; a missing file is all zeros. */
export function journalSpend(path: string): JudgeSpend {
  return journalSpendText(existsSync(path) ? readFileSync(path, "utf8") : "");
}

export function journalSpendText(text: string): JudgeSpend {
  const max = new Map<string, number>(), outcomes = new Map<string, { kind?: string; spent_micros?: number }>();
  for (const l of text.split("\n")) {
    let e: any;
    try { e = JSON.parse(l); } catch { continue; }
    if (e?.kind === "request" && typeof e.reservation_id === "string") max.set(e.reservation_id, Number(e.max_micros) || 0);
    if (e?.kind === "outcome" && typeof e.reservation_id === "string") outcomes.set(e.reservation_id, e.outcome ?? {});
  }
  let measured = 0, unknown = 0, unknownMicros = 0;
  for (const [rid, o] of outcomes) {
    if (o.kind === "spent") measured += Number(o.spent_micros) || 0;
    else { unknown++; unknownMicros += max.get(rid) ?? 0; }
  }
  for (const [rid, m] of max) if (!outcomes.has(rid)) { unknown++; unknownMicros += m; }
  return { measured_usd: measured / 1e6, unknown_count: unknown, unknown_usd: unknownMicros / 1e6 };
}
