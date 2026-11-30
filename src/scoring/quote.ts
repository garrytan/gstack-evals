// Copyright (c) 2026 Garry Tan. MIT License.
// Whether a judge's evidence quote appears in the text it was given (workbench plan section 3.3, GST-3226), from
// lanes/autoplan-audit/judge.ts. Both sides are normalized first: curly quotes, primes and dashes made plain, markdown
// heading marks dropped, emphasis, code and table marks made spaces, whitespace folded and case lowered. A quote cut by an
// ellipsis (three dots or the single character) matches when each part appears in order without overlap.

export const normalize = (t: string): string =>
  t
    .replace(/[\u2018\u2019\u201a\u201b\u2032]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/[*_\x60|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** True when every ellipsis-separated part of quote appears in text, in order. An empty quote is never found. */
export function quoteFound(quote: string, text: string): boolean {
  const hay = normalize(text);
  const parts = quote.split(/\.\.\.|\u2026/).map(normalize).filter(Boolean);
  if (!parts.length) return false;
  let at = 0;
  for (const p of parts) {
    const i = hay.indexOf(p, at);
    if (i < 0) return false;
    at = i + p.length;
  }
  return true;
}
