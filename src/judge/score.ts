// Scoring the R131/R138 panel (workbench plan v2, section 2.2, plan decision H1, and amended R138). Each seated provider
// family holds 1.0 vote, split equally across its seated voters (Neon and Carbon each hold 1/2 when Google is seated),
// with at least 3 distinct provider families seated. A label wins only with a strict majority of the seated family weight
// (> total_family_weight / 2), compared in exact BigInt rational arithmetic; an errored, refused, truncated, empty,
// unparsed or cant_tell reply contributes 0 weight while keeping its family's seated share in the denominator, so failures
// never hand a single family or single voter a win. Every failure class is counted apart and stays in its voter's
// denominator (cross-modal-eval methodology point 5). The gate: at least the floor of majority items (anchors excluded), a
// can't-tell rate of at most 15% (3/20), and Cohen's kappa between the judge and the family-weighted panel majority of at
// least 0.6 (3/5) on the majority items, reported alongside its Fleiss-Cohen-Everitt (1969) large-sample 95% CI. Anchors
// report each voter's accuracy and flag a voter below 80% (4/5); a flag never drops a voter (that is the Captain's call).
import type { ProviderStop } from "../types.ts";
import type { PanelReceipt, PanelRegime } from "./packets.ts";
import { AMENDED_R138_FROM, bareModel, isCalendarDay, labOf, MIN_PANEL_FAMILIES, normalizeLabName, PANEL_KNOWN_FAMILIES, sameModel, seatVoters, validateJudgeId, voterWeights, WEIGHTING_SCHEME } from "./roster.ts";

export const FAILURE_CLASSES = ["provider_error", "empty", "truncated", "parse_failure", "refusal"] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];
export const KAPPA_BAR = 0.6;
/** KAPPA_BAR as the fraction 3/5, so the gate compares whole counts and kappa of exactly 0.6 passes. */
const KAPPA_BAR_FRACTION = { num: 3n, den: 5n };
export const CANT_TELL_CAP = 0.15;
const CANT_TELL_CAP_FRACTION = { num: 3n, den: 20n };
/** Pre-2026-12-01 legacy can't-tell cap preserved for plans/receipts frozen or created before amended R138 took effect. */
export const CANT_TELL_CAP_LEGACY = 0.2;
const CANT_TELL_CAP_LEGACY_FRACTION = { num: 1n, den: 5n };

/**
 * Validates receipt date and regime discriminators and returns "amended" or "legacy". Refuses missing/undefined or
 * malformed frozen/created_at fields and refuses an explicit regime that contradicts frozen or excluded_families.
 */
export function receiptRegime(receipt: Pick<PanelReceipt, "regime" | "frozen" | "created_at" | "excluded_families">): PanelRegime {
  if (receipt.frozen !== null && (typeof receipt.frozen !== "string" || !isCalendarDay(receipt.frozen)))
    throw new Error("receipt frozen must be null or a real YYYY-MM-DD date, not " + JSON.stringify(receipt.frozen));
  if (typeof receipt.created_at !== "string" || !isCalendarDay(receipt.created_at.slice(0, 10)) || !Number.isFinite(Date.parse(receipt.created_at)))
    throw new Error("receipt created_at must be a valid ISO-8601 timestamp, not " + JSON.stringify(receipt.created_at));
  const hasExcludes = Array.isArray(receipt.excluded_families) && receipt.excluded_families.length > 0;
  const pinned: PanelRegime | null = hasExcludes ? "amended" : receipt.frozen !== null ? (receipt.frozen >= AMENDED_R138_FROM ? "amended" : "legacy") : receipt.created_at.slice(0, 10) >= AMENDED_R138_FROM ? "amended" : null;
  if (receipt.regime !== undefined) {
    if (receipt.regime !== "legacy" && receipt.regime !== "amended")
      throw new Error("unsupported receipt regime " + JSON.stringify(receipt.regime) + "; expected \"legacy\" or \"amended\"");
    if (pinned !== null && receipt.regime !== pinned)
      throw new Error("receipt regime " + JSON.stringify(receipt.regime) + " contradicts receipt dates/exclusions (expected " + JSON.stringify(pinned) + ")");
    return receipt.regime;
  }
  return pinned ?? (receipt.created_at.slice(0, 10) >= AMENDED_R138_FROM ? "amended" : "legacy");
}

/** True when a receipt is governed by amended R138 (>=3 provider families, family-level judge exclusion, <=15% can't-tell cap). */
export const isAmendedReceipt = (receipt: Pick<PanelReceipt, "regime" | "frozen" | "created_at" | "excluded_families">): boolean =>
  receiptRegime(receipt) === "amended";
/** Two-sided 95% normal quantile Phi^-1(0.975) for the Fleiss-Cohen-Everitt (1969) large-sample kappa CI. */
const Z_975 = 1.959963984540054;
/** A voter whose anchor accuracy is below this is flagged in the result and the Judge check block. */
export const ANCHOR_BAR = 0.8;
const ANCHOR_BAR_FRACTION = { num: 4n, den: 5n };
export const CANT_TELL = "cant_tell";

export interface KappaCi95 {
  low: number;
  high: number;
  se: number;
  method: "fleiss-cohen-everitt-1969";
}

/** One voter's reply to one item, as stored in replies/<voter>.jsonl. status and stop are null on the Capy-subagent route, which has no provider response. */
export interface Reply {
  label: string;
  voter: string;
  route: "api" | "capy-subagent";
  status: number | null;
  stop: ProviderStop | null;
  text: string;
  /** A non-200 body's first 2,000 characters, or a 200 body's error object, read for a provider safety code. */
  error?: string;
  /** The Capy-subagent route's own refusal mark. */
  refused?: boolean;
  cache_key: string;
  /** sha256 of the exact blinded prompt the reply answered; a cached reply is reused only for the same prompt. */
  prompt_sha256?: string;
  micros: number | null;
}

export type Vote = { vote: string } | { failure: FailureClass };

/** A provider's safety refusal sent as an error (OpenAI's cyber_policy, a content filter), as lanes/codex-hooks reads it. */
const SAFETY = /cyber_policy|content_policy|content_filter|safety|invalid_prompt/i;

/** The label a reply parses to: the last JSON object in the text with a label field from the label set, matched without case. */
export function parseLabel(text: string, labels: string[]): string | null {
  const objects = text.match(/\{[^{}]*\}/g) ?? [];
  for (const o of objects.reverse()) {
    let j: any;
    try {
      j = JSON.parse(o);
    } catch {
      continue;
    }
    if (typeof j?.label !== "string") continue;
    return labels.find((l) => l.toLowerCase() === j.label.trim().toLowerCase()) ?? null;
  }
  return null;
}

/**
 * What one reply counts as, in this order: an HTTP error (a refusal when its body carries a safety code), a refusal or
 * filter stop, a truncation, any other stop the provider did not call natural (an error), an empty answer, an answer with
 * no label from the set, and only then a vote.
 */
export function classify(r: Reply, labels: string[]): Vote {
  if (r.route === "api") {
    const safety = SAFETY.test(r.error ?? "");
    if (r.status !== 200) return { failure: safety ? "refusal" : "provider_error" };
    const c = r.stop?.class ?? "unavailable";
    if (c === "refusal" || c === "filtered") return { failure: "refusal" };
    if (c === "truncated") return { failure: "truncated" };
    if (c !== "natural") return { failure: safety ? "refusal" : "provider_error" };
  } else if (r.refused) return { failure: "refusal" };
  if (!r.text.trim()) return { failure: "empty" };
  const vote = parseLabel(r.text, labels);
  return vote === null ? { failure: "parse_failure" } : { vote };
}

const gcd = (a: bigint, b: bigint): bigint => {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
};

const lcm = (a: bigint, b: bigint): bigint => (a === 0n || b === 0n ? 0n : (a / gcd(a, b)) * b);

export interface WeightedVote {
  voter: string;
  /** Parsed label from the label set, or null when the voter failed or abstained. */
  vote: string | null;
}

export interface FamilyMajorityResult {
  winner: string;
  tie: boolean;
  family_scores: Record<string, { num: number; den: number; value: number }>;
  raw_counts: Record<string, number>;
  total_weight: number;
}

/**
 * R138 family-weighted strict majority in exact BigInt rational arithmetic. Every seated provider family holds 1.0 vote,
 * split equally across its seated voters (e.g. Neon and Carbon each hold 1/2). A label wins only when its exact weight
 * strictly exceeds half of the seated family total (2 * score > total_weight). Failed replies (null) and cant_tell
 * abstentions add 0 weight to any label while the seated family total stays fixed, so missing voters never let one family
 * or one voter carry a vote. Panels with fewer than 2 seated voters or fewer than 2 seated families always return cant_tell.
 */
export function familyWeightedMajority(seatedVoters: readonly string[], votes: readonly WeightedVote[]): FamilyMajorityResult {
  const weights = voterWeights(seatedVoters);
  const seated = new Set(seatedVoters);
  const seen = new Set<string>();
  for (const v of votes) {
    if (!seated.has(v.voter)) throw new Error("vote from unseated panel voter " + JSON.stringify(v.voter));
    if (seen.has(v.voter)) throw new Error("duplicate vote from panel voter " + JSON.stringify(v.voter));
    seen.add(v.voter);
  }
  const familyDens = new Map<string, bigint>();
  for (const v of seatedVoters) {
    const w = weights[v]!;
    familyDens.set(w.family, BigInt(w.den));
  }
  const totalFamilies = BigInt(familyDens.size);
  let commonDen = 1n;
  for (const den of familyDens.values()) commonDen = lcm(commonDen, den);
  const totalScaled = totalFamilies * commonDen;

  const scaledScores = new Map<string, bigint>();
  const rawCounts = new Map<string, number>();
  for (const v of votes) {
    if (v.vote === null) continue;
    const trimmed = v.vote.trim();
    if (!trimmed || trimmed.toLowerCase() === CANT_TELL) continue;
    const w = weights[v.voter]!;
    const scaled = commonDen / BigInt(w.den);
    scaledScores.set(v.vote, (scaledScores.get(v.vote) ?? 0n) + scaled);
    rawCounts.set(v.vote, (rawCounts.get(v.vote) ?? 0) + 1);
  }

  const familyScoreEntries: [string, { num: number; den: number; value: number }][] = [];
  let winner = CANT_TELL;
  const eligible = seatedVoters.length >= 2 && totalFamilies >= 2n;
  for (const [label, score] of scaledScores) {
    const g = gcd(score, commonDen);
    const num = Number(score / g);
    const den = Number(commonDen / g);
    familyScoreEntries.push([label, { num, den, value: num / den }]);
    if (eligible && 2n * score > totalScaled) winner = label;
  }
  return { winner, tie: winner === CANT_TELL, family_scores: Object.fromEntries(familyScoreEntries), raw_counts: Object.fromEntries(rawCounts), total_weight: Number(totalFamilies) };
}

/**
 * Cohen's kappa for paired labels. null when chance agreement is 1 (both raters used one label), so a single-class set
 * never passes. agree and chance are the whole counts behind po and pe: po = agree / n and pe = chance / n².
 */
export function cohenKappa(pairs: [string, string][]): { po: number; pe: number; kappa: number | null; n: number; agree: number; chance: number } {
  const n = pairs.length;
  if (!n) return { po: 0, pe: 0, kappa: null, n, agree: 0, chance: 0 };
  const a = new Map<string, number>();
  const b = new Map<string, number>();
  let agree = 0;
  for (const [x, y] of pairs) {
    a.set(x, (a.get(x) ?? 0) + 1);
    b.set(y, (b.get(y) ?? 0) + 1);
    if (x === y) agree++;
  }
  let chance = 0;
  for (const [l, c] of a) chance += c * (b.get(l) ?? 0);
  const po = agree / n;
  const pe = chance / (n * n);
  const nBig = BigInt(n);
  const chanceBig = BigInt(chance);
  const den = nBig * nBig - chanceBig;
  return { po, pe, kappa: den <= 0n ? null : Number(BigInt(agree) * nBig - chanceBig) / Number(den), n, agree, chance };
}

/**
 * True when kappa is at least the bar, from whole counts: (agree·n − chance) / (n² − chance) ≥ 3/5. Floats put a kappa of
 * exactly 0.6 (17, 6, 9 and 72 in a 2x2 table) at 0.5999999999999999, under the bar.
 */
export function meetsKappaBar(k: { n: number; agree: number; chance: number }): boolean {
  const n = BigInt(k.n);
  const chance = BigInt(k.chance);
  const denominator = n * n - chance;
  if (denominator <= 0n) return false;
  return KAPPA_BAR_FRACTION.den * (BigInt(k.agree) * n - chance) >= KAPPA_BAR_FRACTION.num * denominator;
}

/**
 * Large-sample 95% confidence interval for unweighted Cohen's kappa using the asymptotic standard error of Fleiss,
 * Cohen and Everitt (1969, Psychological Bulletin 72(5):323-327, eq. 13), clamped to [-1, 1]. Returns null whenever
 * Cohen's kappa is undefined (no pairs, or chance agreement equals 1).
 */
export function cohenKappaCi95(pairs: [string, string][]): KappaCi95 | null {
  const k = cohenKappa(pairs);
  if (k.kappa === null || k.n === 0) return null;
  const n = k.n;
  const rowCounts = new Map<string, number>();
  const colCounts = new Map<string, number>();
  const cellCounts = new Map<string, Map<string, number>>();
  for (const [x, y] of pairs) {
    rowCounts.set(x, (rowCounts.get(x) ?? 0) + 1);
    colCounts.set(y, (colCounts.get(y) ?? 0) + 1);
    let row = cellCounts.get(x);
    if (!row) {
      row = new Map<string, number>();
      cellCounts.set(x, row);
    }
    row.set(y, (row.get(y) ?? 0) + 1);
  }
  const oneMinusPe = 1 - k.pe;
  const oneMinusPo = 1 - k.po;
  let diag = 0;
  let off = 0;
  for (const [x, row] of cellCounts) {
    const rowP = (rowCounts.get(x) ?? 0) / n;
    const colP = (colCounts.get(x) ?? 0) / n;
    for (const [y, count] of row) {
      const pij = count / n;
      if (x === y) {
        const term = oneMinusPe - (rowP + colP) * oneMinusPo;
        diag += pij * term * term;
      } else {
        const term = colP + (rowCounts.get(y) ?? 0) / n;
        off += pij * term * term;
      }
    }
  }
  const offWeighted = oneMinusPo * oneMinusPo * off;
  const bias = (k.po * k.pe - 2 * k.pe + k.po) ** 2;
  const denom = n * oneMinusPe ** 4;
  if (denom <= 0) return null;
  const variance = Math.max(0, (diag + offWeighted - bias) / denom);
  const se = Math.sqrt(variance);
  return {
    low: Math.max(-1, k.kappa - Z_975 * se),
    high: Math.min(1, k.kappa + Z_975 * se),
    se,
    method: "fleiss-cohen-everitt-1969",
  };
}

/** True when cantTell / total exceeds the cap fraction (default amended R138 3/20 = 15%), compared on whole counts so exact boundary rates pass. */
export const exceedsCantTellCap = (cantTell: number, total: number, cap: { num: bigint; den: bigint } = CANT_TELL_CAP_FRACTION): boolean =>
  total > 0 && BigInt(cantTell) * cap.den > BigInt(total) * cap.num;

/** True when correct / total < 4/5, compared on whole counts so exactly 80% is not flagged. */
export const belowAnchorBar = (correct: number, total: number): boolean =>
  total === 0 || BigInt(correct) * ANCHOR_BAR_FRACTION.den < BigInt(total) * ANCHOR_BAR_FRACTION.num;

const zero = (): Record<FailureClass, number> => Object.fromEntries(FAILURE_CLASSES.map((c) => [c, 0])) as Record<FailureClass, number>;

export interface VoterReport {
  voter: string;
  family: string;
  weight: { num: number; den: number; value: number };
  route: "api" | "capy-subagent";
  replies: number;
  votes: number;
  failures: Record<FailureClass, number>;
  anchors: { correct: number; total: number; accuracy: number; flagged: boolean };
  /** Kappa against the judge on the labelled items this voter voted on. */
  kappa_vs_judge: number | null;
  kappa_items: number;
}

export interface ArmReport {
  arm: string;
  items: number;
  majority: number;
  cant_tell: number;
  /** Majority items where the judge's label differs from the panel's. */
  disagree: number;
  failures: Record<FailureClass, number>;
}

export interface PanelResult {
  verdict: "pass" | "fail" | "incomplete";
  reasons: string[];
  judge: string;
  weighting: typeof WEIGHTING_SCHEME;
  total_family_weight: number;
  voters: VoterReport[];
  items: number;
  anchors: number;
  majority_items: number;
  cant_tell: number;
  cant_tell_rate: number;
  cant_tell_cap: number;
  floor: number;
  kappa: number | null;
  kappa_ci95: KappaCi95 | null;
  po: number;
  pe: number;
  prevalence: { judge: Record<string, number>; panel: Record<string, number> };
  pairwise: { a: string; b: string; both: number; agree: number; rate: number | null }[];
  arms: ArmReport[];
  flagged: string[];
  /** Voters whose replies came from the Capy-subagent route, whose spend is off the ledger. */
  off_ledger: string[];
}

/** Validates that a receipt carries valid judge/voter identities, R138 family-1.0 weighting, exact voter_weights, and family/exclusion rules for its regime (amended >= 2026-12-01 vs pre-amendment frozen receipts). */
export function validateReceiptWeighting(receipt: PanelReceipt) {
  const judgeLab = validateJudgeId(receipt.judge);
  if (receipt.weighting !== WEIGHTING_SCHEME)
    throw new Error("missing or unsupported panel weighting " + JSON.stringify(receipt.weighting ?? null) + "; expected " + WEIGHTING_SCHEME + " (start a new run)");
  const weights = voterWeights(receipt.voters);
  if (!receipt.voter_weights || typeof receipt.voter_weights !== "object" || Object.keys(receipt.voter_weights).length !== receipt.voters.length)
    throw new Error("receipt voter_weights is missing or does not match seated voters");
  for (const v of receipt.voters) {
    const got = Object.hasOwn(receipt.voter_weights, v) ? receipt.voter_weights[v] : undefined;
    const want = weights[v]!;
    if (!got || got.num !== want.num || got.den !== want.den || got.family !== want.family || got.value !== want.value)
      throw new Error("receipt voter_weights for " + v + " does not match " + WEIGHTING_SCHEME);
  }
  const excludedExtras = new Set<string>();
  if (receipt.excluded_families !== undefined) {
    if (!Array.isArray(receipt.excluded_families) || !receipt.excluded_families.every((f) => typeof f === "string"))
      throw new Error("receipt excluded_families must be a list of provider family names");
    for (const f of receipt.excluded_families) excludedExtras.add(normalizeLabName(f));
  }
  const bareSeen = new Set<string>();
  for (const v of receipt.voters) {
    const bare = bareModel(v);
    if (bareSeen.has(bare)) throw new Error("duplicate panel voter bare model " + JSON.stringify(bare) + " (" + v + ")");
    bareSeen.add(bare);
  }
  const regime = receiptRegime(receipt);
  const families = new Set(receipt.voters.map(labOf));
  if (regime === "amended") {
    if (families.size < MIN_PANEL_FAMILIES)
      throw new Error("panel spans only " + families.size + " provider " + (families.size === 1 ? "family" : "families") + "; amended R138 requires at least " + MIN_PANEL_FAMILIES + " distinct provider families");
    const excluded = new Set<string>([judgeLab, ...excludedExtras]);
    for (const v of receipt.voters) {
      const fam = labOf(v);
      if (excluded.has(fam)) throw new Error("seated voter " + v + " belongs to excluded provider family " + fam);
    }
    const panelExcludes = [...excludedExtras].filter((f) => PANEL_KNOWN_FAMILIES.has(f));
    const expected = seatVoters(receipt.judge, {
      excludeFamilies: panelExcludes,
      rosterDate: receipt.frozen ?? receipt.created_at.slice(0, 10),
    });
    const gotSet = new Set(receipt.voters);
    if (gotSet.size !== expected.length || expected.some((v) => !gotSet.has(v)))
      throw new Error("receipt voters [" + receipt.voters.join(", ") + "] do not match the expected amended roster [" + expected.join(", ") + "] for judge " + receipt.judge);
  } else {
    if (families.size < 2 || receipt.voters.length < 3)
      throw new Error("pre-amendment panel requires at least 3 voters across 2 provider families");
    for (const v of receipt.voters) {
      if (sameModel(receipt.judge, v)) throw new Error("seated voter " + v + " is the judge itself (" + receipt.judge + ")");
    }
    const expected = seatVoters(receipt.judge, { frozen: receipt.frozen ?? "2026-11-30" });
    const gotSet = new Set(receipt.voters);
    if (gotSet.size !== expected.length || expected.some((v) => !gotSet.has(v)))
      throw new Error("receipt voters [" + receipt.voters.join(", ") + "] do not match the expected legacy roster [" + expected.join(", ") + "] for judge " + receipt.judge);
  }
  return weights;
}

/** Scores a panel run from its receipt, every voter's replies and the judge's labels. A voter with no reply to an item is refused, never read as a failure: the run is not finished. */
export function scorePanel(receipt: PanelReceipt, replies: Record<string, Reply[]>, judgeLabels: Record<string, string>): PanelResult {
  const weights = validateReceiptWeighting(receipt);
  const totalFamilyWeight = new Set(receipt.voters.map(labOf)).size;
  const votes: Record<string, Record<string, Vote>> = {};
  const voters: VoterReport[] = [];
  const off: string[] = [];
  for (const v of receipt.voters) {
    const mine = new Map((replies[v] ?? []).map((r) => [r.label, r]));
    const missing = receipt.items.filter((it) => !mine.has(it.label));
    if (missing.length) throw new Error(v + " has no reply for " + missing.length + " of " + receipt.items.length + " items");
    const failures = zero();
    const cast: Record<string, Vote> = {};
    let anchorsRight = 0;
    const routes = new Set<string>();
    for (const it of receipt.items) {
      const r = mine.get(it.label)!;
      routes.add(r.route);
      const vote = classify(r, receipt.labels);
      cast[it.label] = vote;
      if ("failure" in vote) failures[vote.failure]++;
      else if (it.anchor !== null && vote.vote === it.anchor) anchorsRight++;
    }
    votes[v] = cast;
    if (routes.has("capy-subagent")) off.push(v);
    const anchorTotal = receipt.items.filter((it) => it.anchor !== null).length;
    const accuracy = anchorTotal ? anchorsRight / anchorTotal : 0;
    const paired = receipt.items.flatMap((it): [string, string][] => {
      const c = cast[it.label]!;
      return it.anchor === null && "vote" in c ? [[judgeLabels[it.id]!, c.vote]] : [];
    });
    const k = cohenKappa(paired);
    const w = weights[v]!;
    voters.push({
      voter: v,
      family: w.family,
      weight: { num: w.num, den: w.den, value: w.value },
      route: routes.has("capy-subagent") ? "capy-subagent" : "api",
      replies: receipt.items.length,
      votes: receipt.items.length - FAILURE_CLASSES.reduce((s, c) => s + failures[c], 0),
      failures,
      anchors: { correct: anchorsRight, total: anchorTotal, accuracy, flagged: belowAnchorBar(anchorsRight, anchorTotal) },
      kappa_vs_judge: k.kappa,
      kappa_items: k.n,
    });
  }

  const labelled = receipt.items.filter((it) => it.anchor === null);
  const panelLabel = new Map(
    labelled.map((it) => [
      it.label,
      familyWeightedMajority(
        receipt.voters,
        receipt.voters.map((v) => {
          const c = votes[v]![it.label]!;
          return { voter: v, vote: "vote" in c ? c.vote : null };
        }),
      ).winner,
    ]),
  );
  const onMajority = labelled.filter((it) => panelLabel.get(it.label) !== CANT_TELL);
  const majorityPairs = onMajority.map((it): [string, string] => [judgeLabels[it.id]!, panelLabel.get(it.label)!]);
  const k = cohenKappa(majorityPairs);
  const kappaCi95 = cohenKappaCi95(majorityPairs);
  const cantTell = labelled.length - onMajority.length;
  const rate = labelled.length ? cantTell / labelled.length : 0;
  const prevalence = { judge: Object.fromEntries(receipt.labels.map((l) => [l, onMajority.filter((it) => judgeLabels[it.id] === l).length])), panel: Object.fromEntries(receipt.labels.map((l) => [l, onMajority.filter((it) => panelLabel.get(it.label) === l).length])) };

  const pairwise: PanelResult["pairwise"] = [];
  for (let i = 0; i < receipt.voters.length; i++)
    for (let j = i + 1; j < receipt.voters.length; j++) {
      const a = receipt.voters[i]!;
      const b = receipt.voters[j]!;
      let both = 0;
      let agree = 0;
      for (const it of labelled) {
        const x = votes[a]![it.label]!;
        const y = votes[b]![it.label]!;
        if (!("vote" in x) || !("vote" in y)) continue;
        both++;
        if (x.vote === y.vote) agree++;
      }
      pairwise.push({ a, b, both, agree, rate: both ? agree / both : null });
    }

  const arms = [...new Set(labelled.map((it) => it.arm!))].sort().map((arm): ArmReport => {
    const mine = labelled.filter((it) => it.arm === arm);
    const failures = zero();
    for (const it of mine) for (const v of receipt.voters) { const c = votes[v]![it.label]!; if ("failure" in c) failures[c.failure]++; }
    const maj = mine.filter((it) => panelLabel.get(it.label) !== CANT_TELL);
    return { arm, items: mine.length, majority: maj.length, cant_tell: mine.length - maj.length, disagree: maj.filter((it) => judgeLabels[it.id] !== panelLabel.get(it.label)).length, failures };
  });

  const amended = isAmendedReceipt(receipt);
  const cantTellCap = amended ? CANT_TELL_CAP : CANT_TELL_CAP_LEGACY;
  const cantTellCapFraction = amended ? CANT_TELL_CAP_FRACTION : CANT_TELL_CAP_LEGACY_FRACTION;
  const reasons: string[] = [];
  let verdict: PanelResult["verdict"] = "pass";
  if (exceedsCantTellCap(cantTell, labelled.length, cantTellCapFraction))
    reasons.push("can't tell on " + cantTell + " of " + labelled.length + " items (" + pct(rate) + "), above the " + Math.round(cantTellCap * 100) + "% cap");
  if (onMajority.length < receipt.floor) reasons.push(onMajority.length + " items have a majority label, under the floor of " + receipt.floor);
  if (reasons.length) verdict = "incomplete";
  else if (k.kappa === null || !meetsKappaBar(k)) {
    verdict = "fail";
    reasons.push(k.kappa === null ? "kappa is undefined: the judge and the panel each used one label, so chance agreement is 1" : "kappa " + k.kappa.toFixed(3) + " is under " + KAPPA_BAR);
  }
  return {
    verdict, reasons, judge: receipt.judge, weighting: WEIGHTING_SCHEME, total_family_weight: totalFamilyWeight, voters, items: labelled.length, anchors: receipt.items.length - labelled.length, majority_items: onMajority.length, cant_tell: cantTell, cant_tell_rate: rate, cant_tell_cap: cantTellCap, floor: receipt.floor,
    kappa: k.kappa, kappa_ci95: kappaCi95, po: k.po, pe: k.pe, prevalence, pairwise, arms, flagged: voters.filter((v) => v.anchors.flagged).map((v) => v.voter), off_ledger: off,
  };
}

const pct = (x: number) => (x * 100).toFixed(1) + "%";
const fixed = (x: number | null) => (x === null ? "undefined" : x.toFixed(3));
const failLine = (f: Record<FailureClass, number>) => FAILURE_CLASSES.map((c) => c + " " + f[c]).join(", ");
const fmtWeight = (w: { num: number; den: number }) => (w.den === 1 ? String(w.num) : w.num + "/" + w.den);

/**
 * The "## Judge check" block for a preregistration or results page, in the format wiki:check reads (wiki/README.md, Eval
 * plans and results): the judge line, labelled outputs, the kappa bar, errors read per arm, Labels by: panel with its
 * Panel and Panel vote lines, the weighting scheme, the line "checked by a model panel, not people", and the R131/R138 limits.
 */
export function judgeCheckBlock(r: PanelResult, receipt: PanelReceipt): string {
  const byFamily = new Map<string, number>();
  for (const v of receipt.voters) byFamily.set(labOf(v), (byFamily.get(labOf(v)) ?? 0) + 1);
  const families = [...byFamily.keys()];
  const shared = [...byFamily.entries()].filter(([, n]) => n > 1).map(([f, n]) => f + " (" + n + " voters split 1.0 at 1/" + n + " each)");
  const limitLine =
    families.length < 3
      ? "the " + receipt.voters.length + " voters span " + families.length + " provider families (" + families.join(", ") + "); weighted 1.0 vote per provider family so " + shared.join(", ") + " cannot carry a vote alone, though coverage is still " + families.length + " provider families rather than 3."
      : shared.length
        ? "the " + receipt.voters.length + " voters span " + families.length + " provider families (" + families.join(", ") + "); weighted 1.0 vote per provider family (" + shared.join(", ") + ")."
        : "the " + receipt.voters.length + " voters span " + families.length + " provider families (" + families.join(", ") + "), weighted 1.0 vote per provider family (1 each).";
  const lines = [
    "## Judge check",
    "",
    "Judge: " + receipt.judge + " scores " + receipt.scores.join(", "),
    "Labelled outputs: " + r.majority_items,
    "Kappa at least: " + KAPPA_BAR,
    "Errors read: per arm",
    "Labels by: panel",
    "Panel: " + receipt.voters.map(bareModel).join(", "),
    ...(receipt.excluded_families?.length ? ["Panel exclude: " + receipt.excluded_families.join(", ")] : []),
    "Panel vote: family-weighted majority",
    "Panel weighting: " + r.weighting + " (1.0 per provider family; total weight " + r.total_family_weight + ")",
    "Label notes: checked by a model panel, not people",
    "Panel check: " + r.verdict,
    "Panel floor: " + receipt.floor + " majority items" + (receipt.frozen ? ", plan frozen " + receipt.frozen : ""),
    "",
    "Result: " + r.verdict + (r.reasons.length ? " (" + r.reasons.join("; ") + ")" : "") + ". Kappa " + fixed(r.kappa) + (r.kappa_ci95 ? " (95% CI [" + r.kappa_ci95.low.toFixed(3) + ", " + r.kappa_ci95.high.toFixed(3) + "])" : "") + " between the judge and the family-weighted panel majority on " + r.majority_items + " majority items; can't tell on " + r.cant_tell + " of " + r.items + " (" + pct(r.cant_tell_rate) + ", cap " + Math.round(r.cant_tell_cap * 100) + "%); " + r.anchors + " anchors excluded from the gate.",
    "Prevalence on majority items: judge " + receipt.labels.map((l) => l + " " + r.prevalence.judge[l]).join(", ") + "; panel " + receipt.labels.map((l) => l + " " + r.prevalence.panel[l]).join(", ") + ".",
    "",
    "| Voter | Family | Weight | Votes | Failures | Anchors | Kappa vs judge |",
    "|---|---|---|---|---|---|---|",
    ...r.voters.map((v) => "| " + bareModel(v.voter) + (v.route === "api" ? "" : " (" + v.route + ")") + " | " + v.family + " | " + fmtWeight(v.weight) + " | " + v.votes + " of " + v.replies + " | " + failLine(v.failures) + " | " + v.anchors.correct + " of " + v.anchors.total + (v.anchors.flagged ? ", flagged" : "") + " | " + fixed(v.kappa_vs_judge) + " on " + v.kappa_items + " |"),
    "",
    "Pairwise voter agreement: " + r.pairwise.map((p) => bareModel(p.a) + " and " + bareModel(p.b) + " " + (p.rate === null ? "none shared" : p.agree + " of " + p.both)).join("; ") + ".",
    "",
    "| Arm | Items | Majority | Can't tell | Judge differs | Voter failures |",
    "|---|---|---|---|---|---|",
    ...r.arms.map((a) => "| " + a.arm + " | " + a.items + " | " + a.majority + " | " + a.cant_tell + " | " + a.disagree + " | " + failLine(a.failures) + " |"),
    "",
    ...(r.flagged.length ? ["Flagged: " + r.flagged.map(bareModel).join(", ") + " scored under " + ANCHOR_BAR * 100 + "% on the known-answer anchors. The vote still counts it; dropping a voter is the Captain's call.", ""] : []),
    ...(r.off_ledger.length ? ["Off the ledger: " + r.off_ledger.map(bareModel).join(", ") + " answered through Capy subagents, so that spend is not on the ledger.", ""] : []),
    "Limits: " + limitLine,
  ];
  return lines.join("\n") + "\n";
}
