// Copyright (c) 2026 Garry Tan. MIT License.
// Reading a judge's JSON answer and its labels (workbench plan section 3.3, GST-3226). Three lanes carried copies of these
// readers. Each reader here keeps the exact rule of the copy it came from, so a lane that imports it scores the same
// replies the same way; they differ on purpose and the tests pin where.
// - lastJson: the whole reply, then each fenced block from last to first (any language tag), then the span from the first
//   { to the last }; the first that parses to an object or array wins (lanes/autoplan-audit/judge.ts and
//   lanes/product-value/judge.ts).
// - replyJson: the whole reply, then only the last fenced block tagged json or untagged; any JSON value counts
//   (lanes/outcome-skills/cso/judge/schema.ts).
// - labelledBlock: the last fenced block with an exact label such as ```labels, read strictly: no block, or a last block that
//   is not JSON, is a named failure (lanes/day-one/judge.ts).
// - strictLabel and exactlyOnce: a label from a closed set after case, space and dash folding, and one valid entry per
//   expected id, where an unknown id, a repeated id or an invalid entry is garbled and a missing id is missing.

/** The last JSON object or array in a reply: whole, in a code fence (last first), or bare between the first { and last }. */
export function lastJson(text: string): any {
  const trimmed = text.trim();
  const fences = [...trimmed.matchAll(/\x60\x60\x60[a-zA-Z]*\n([\s\S]*?)\x60\x60\x60/g)].map((m) => m[1]!);
  for (const cand of [trimmed, ...fences.reverse(), trimmed.slice(trimmed.indexOf("{"), trimmed.lastIndexOf("}") + 1)]) {
    try {
      const v = JSON.parse(cand);
      if (v && typeof v === "object") return v;
    } catch {}
  }
  return null;
}

/** The JSON value in a reply: the whole text, or the last fenced json block; undefined when neither parses. */
export function replyJson(text: string): unknown {
  const fences = [...text.matchAll(/\x60\x60\x60(?:json)?\s*\n([\s\S]*?)\n\x60\x60\x60/g)];
  for (const t of [text.trim(), fences.length ? fences[fences.length - 1]![1]! : null]) {
    if (t === null) continue;
    try {
      return JSON.parse(t);
    } catch {
      continue;
    }
  }
  return undefined;
}

export type Block = { kind: "ok"; value: unknown } | { kind: "bad"; reason: string };

/** The last fenced block labelled exactly `label`, parsed; a missing block or a last block that is not JSON is bad. */
export function labelledBlock(text: string | null, label: string): Block {
  const fence = new RegExp("\x60\x60\x60[ \\t]*" + label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[ \\t]*\\n([\\s\\S]*?)\\n[ \\t]*\x60\x60\x60", "g");
  const blocks = text ? [...text.matchAll(fence)] : [];
  if (!blocks.length) return { kind: "bad", reason: "no fenced block labelled " + label };
  try {
    return { kind: "ok", value: JSON.parse(blocks.at(-1)![1]!) };
  } catch {
    return { kind: "bad", reason: "the last " + label + " block is not JSON" };
  }
}

/** A label from a closed set: trimmed, upper-cased, runs of spaces and dashes made one underscore; null when off the set. */
export function strictLabel<L extends string>(value: unknown, labels: readonly L[]): L | null {
  if (typeof value !== "string") return null;
  const l = value.trim().toUpperCase().replace(/[\s-]+/g, "_");
  return (labels as readonly string[]).includes(l) ? (l as L) : null;
}

export interface Cells<T> {
  /** The valid entries, in the order of ids. */
  cells: Array<{ id: string; value: T }>;
  /** Expected ids with no valid entry. */
  missing: string[];
  /** Entry ids that were unknown, repeated or invalid, as strings, first-seen order. */
  garbled: string[];
}

/** An entry id as text for the garbled list; an id String cannot convert (a null-prototype object, a throwing toString) reads as "<unprintable id>". */
function idText(id: unknown): string {
  try {
    return String(id);
  } catch {
    return "<unprintable id>";
  }
}

/** One valid entry per expected id. read returns the entry's value, or null when the entry is invalid. */
export function exactlyOnce<T>(entries: unknown, ids: readonly string[], idOf: (e: any) => unknown, read: (e: any) => T | null): Cells<T> {
  const list = Array.isArray(entries) ? entries : [];
  const times = new Map<unknown, number>();
  for (const e of list) times.set(idOf(e), (times.get(idOf(e)) ?? 0) + 1);
  const seen = new Map<string, T>(), garbled: string[] = [];
  for (const e of list) {
    const id = idOf(e);
    const v = typeof id === "string" && ids.includes(id) && times.get(id) === 1 ? read(e) : null;
    if (v === null) {
      const text = idText(id);
      if (!garbled.includes(text)) garbled.push(text);
      continue;
    }
    seen.set(id as string, v);
  }
  return { cells: ids.filter((id) => seen.has(id)).map((id) => ({ id, value: seen.get(id)! })), missing: ids.filter((id) => !seen.has(id) && !garbled.includes(id)), garbled };
}
