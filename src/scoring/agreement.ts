// Copyright (c) 2026 Garry Tan. MIT License.
// Agreement between raters (workbench plan section 3.3, GST-3226; section 3.2's panel reports these beside its kappa).
// - cohenKappa: Cohen's kappa over any label type, categories in first-seen order of the flattened pairs, null with no
//   pairs or when chance agreement reaches 1 (the copy in lanes/outcome-skills/cso/judge/check.ts; the state-machines and
//   codex-hooks copies are the same formula, the latter rounded).
// - binaryKappa: the two-rater boolean form, chance agreement pa*pb + (1-pa)(1-pb) (lanes/product-value/stats.ts and
//   lanes/autoplan-audit/stats.ts). It gives the same kappa as cohenKappa up to the last bits of a double, so a lane
//   whose frozen numbers came from one form keeps that form.
// - prevalence: each label's share of a list. rawAgreement: the share of pairs that match.
// - perVoterKappa and pairwiseAgreement: over items both sides labelled, keyed by item id; a voter with no label on an
//   item (missing, errored) is left out of that item rather than counted as a disagreement.

export function cohenKappa<T>(pairs: ReadonlyArray<readonly [T, T]>): number | null {
  if (!pairs.length) return null;
  const n = pairs.length, cats = [...new Set(pairs.flat())];
  const po = pairs.filter(([a, b]) => a === b).length / n;
  const pe = cats.reduce((s, c) => s + (pairs.filter(([a]) => a === c).length / n) * (pairs.filter(([, b]) => b === c).length / n), 0);
  return pe >= 1 ? null : (po - pe) / (1 - pe);
}

export function binaryKappa(pairs: ReadonlyArray<readonly [boolean, boolean]>): number | null {
  const n = pairs.length;
  if (!n) return null;
  const agree = pairs.filter(([a, b]) => a === b).length / n;
  const pa = pairs.filter(([a]) => a).length / n;
  const pb = pairs.filter(([, b]) => b).length / n;
  const pe = pa * pb + (1 - pa) * (1 - pb);
  return pe >= 1 ? null : (agree - pe) / (1 - pe);
}

/** Each label's share of labels, labels in first-seen order; empty for no labels. */
export function prevalence<T>(labels: readonly T[]): Array<{ label: T; count: number; share: number }> {
  const counts = new Map<T, number>();
  for (const l of labels) counts.set(l, (counts.get(l) ?? 0) + 1);
  return [...counts].map(([label, count]) => ({ label, count, share: count / labels.length }));
}

/** The share of pairs whose two labels match; null with no pairs. */
export function rawAgreement<T>(pairs: ReadonlyArray<readonly [T, T]>): number | null {
  return pairs.length ? pairs.filter(([a, b]) => a === b).length / pairs.length : null;
}

/** The pairs of two raters' labels on the items both labelled, in a's item order. */
export function paired<T>(a: ReadonlyMap<string, T>, b: ReadonlyMap<string, T>): Array<[T, T]> {
  return [...a.keys()].filter((k) => b.has(k)).map((k) => [a.get(k)!, b.get(k)!]);
}

/** Each voter's kappa and raw agreement against the judge, over items both labelled. */
export function perVoterKappa<T>(judge: ReadonlyMap<string, T>, voters: Readonly<Record<string, ReadonlyMap<string, T>>>): Array<{ voter: string; items: number; agreement: number | null; kappa: number | null }> {
  return Object.entries(voters).map(([voter, labels]) => {
    const p = paired(judge, labels);
    return { voter, items: p.length, agreement: rawAgreement(p), kappa: cohenKappa(p) };
  });
}

/** Raw agreement and kappa for every pair of voters, in the voters' order, over items both labelled. */
export function pairwiseAgreement<T>(voters: Readonly<Record<string, ReadonlyMap<string, T>>>): Array<{ a: string; b: string; items: number; agreement: number | null; kappa: number | null }> {
  const names = Object.keys(voters), out: Array<{ a: string; b: string; items: number; agreement: number | null; kappa: number | null }> = [];
  for (let i = 0; i < names.length; i++)
    for (let j = i + 1; j < names.length; j++) {
      const p = paired(voters[names[i]!]!, voters[names[j]!]!);
      out.push({ a: names[i]!, b: names[j]!, items: p.length, agreement: rawAgreement(p), kappa: cohenKappa(p) });
    }
  return out;
}
