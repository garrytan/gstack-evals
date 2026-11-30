// Scoring the R131 panel (workbench plan v2, section 2.2, and plan decision H1). A label needs at least 2 real votes and
// more votes than any other label; an errored, refused, truncated, empty or unparsed reply is never a vote, so a 1-1 split
// with a voter missing is can't tell. Every failure class is counted apart and stays in its voter's denominator
// (cross-modal-eval methodology point 5). The gate: at least the floor of majority items (anchors excluded), a can't-tell
// rate of at most 20%, and Cohen's kappa between the judge and the panel majority of at least 0.6 on the majority items.
// Anchors report each voter's accuracy and flag a voter below the bar; a flag never drops a voter (that is the Captain's call).
import type { ProviderStop } from "../types.ts";
import type { PanelReceipt } from "./packets.ts";
import { bareModel, labOf } from "./roster.ts";

export const FAILURE_CLASSES = ["provider_error", "empty", "truncated", "parse_failure", "refusal"] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];
export const KAPPA_BAR = 0.6;
/** KAPPA_BAR as the fraction 3/5, so the gate compares whole counts and kappa of exactly 0.6 passes. */
const KAPPA_BAR_FRACTION = { num: 3n, den: 5n };
export const CANT_TELL_CAP = 0.2;
/** A voter whose anchor accuracy is below this is flagged in the result and the Judge check block. */
export const ANCHOR_BAR = 0.8;
export const CANT_TELL = "cant_tell";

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

/** The panel's label: the label with at least 2 votes and more votes than any other; otherwise can't tell. */
export function majority(votes: string[]): string {
  const counts = new Map<string, number>();
  for (const v of votes) counts.set(v, (counts.get(v) ?? 0) + 1);
  const ranked = [...counts].sort((a, b) => b[1] - a[1]);
  const [top, next] = ranked;
  return top && top[1] >= 2 && (!next || next[1] < top[1]) ? top[0] : CANT_TELL;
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
  return { po, pe, kappa: chance >= n * n ? null : (po - pe) / (1 - pe), n, agree, chance };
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

const zero = (): Record<FailureClass, number> => Object.fromEntries(FAILURE_CLASSES.map((c) => [c, 0])) as Record<FailureClass, number>;

export interface VoterReport {
  voter: string;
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
  voters: VoterReport[];
  items: number;
  anchors: number;
  majority_items: number;
  cant_tell: number;
  cant_tell_rate: number;
  floor: number;
  kappa: number | null;
  po: number;
  pe: number;
  prevalence: { judge: Record<string, number>; panel: Record<string, number> };
  pairwise: { a: string; b: string; both: number; agree: number; rate: number | null }[];
  arms: ArmReport[];
  flagged: string[];
  /** Voters whose replies came from the Capy-subagent route, whose spend is off the ledger. */
  off_ledger: string[];
}

/** Scores a panel run from its receipt, every voter's replies and the judge's labels. A voter with no reply to an item is refused, never read as a failure: the run is not finished. */
export function scorePanel(receipt: PanelReceipt, replies: Record<string, Reply[]>, judgeLabels: Record<string, string>): PanelResult {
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
    voters.push({
      voter: v,
      route: routes.has("capy-subagent") ? "capy-subagent" : "api",
      replies: receipt.items.length,
      votes: receipt.items.length - FAILURE_CLASSES.reduce((s, c) => s + failures[c], 0),
      failures,
      anchors: { correct: anchorsRight, total: anchorTotal, accuracy, flagged: accuracy < ANCHOR_BAR },
      kappa_vs_judge: k.kappa,
      kappa_items: k.n,
    });
  }

  const labelled = receipt.items.filter((it) => it.anchor === null);
  const panelLabel = new Map(labelled.map((it) => [it.label, majority(receipt.voters.flatMap((v) => { const c = votes[v]![it.label]!; return "vote" in c ? [c.vote] : []; }))]));
  const onMajority = labelled.filter((it) => panelLabel.get(it.label) !== CANT_TELL);
  const k = cohenKappa(onMajority.map((it) => [judgeLabels[it.id]!, panelLabel.get(it.label)!]));
  const cantTell = labelled.length - onMajority.length;
  const rate = cantTell / labelled.length;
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

  const reasons: string[] = [];
  let verdict: PanelResult["verdict"] = "pass";
  if (rate > CANT_TELL_CAP) reasons.push("can't tell on " + cantTell + " of " + labelled.length + " items (" + pct(rate) + "), above the 20% cap");
  if (onMajority.length < receipt.floor) reasons.push(onMajority.length + " items have a majority label, under the floor of " + receipt.floor);
  if (reasons.length) verdict = "incomplete";
  else if (k.kappa === null || !meetsKappaBar(k)) {
    verdict = "fail";
    reasons.push(k.kappa === null ? "kappa is undefined: the judge and the panel each used one label, so chance agreement is 1" : "kappa " + k.kappa.toFixed(3) + " is under " + KAPPA_BAR);
  }
  return {
    verdict, reasons, judge: receipt.judge, voters, items: labelled.length, anchors: receipt.items.length - labelled.length, majority_items: onMajority.length, cant_tell: cantTell, cant_tell_rate: rate, floor: receipt.floor,
    kappa: k.kappa, po: k.po, pe: k.pe, prevalence, pairwise, arms, flagged: voters.filter((v) => v.anchors.flagged).map((v) => v.voter), off_ledger: off,
  };
}

const pct = (x: number) => (x * 100).toFixed(1) + "%";
const fixed = (x: number | null) => (x === null ? "undefined" : x.toFixed(3));
const failLine = (f: Record<FailureClass, number>) => FAILURE_CLASSES.map((c) => c + " " + f[c]).join(", ");

/**
 * The "## Judge check" block for a preregistration or results page, in the format wiki:check reads (wiki/README.md, Eval
 * plans and results): the judge line, labelled outputs, the kappa bar, errors read per arm, Labels by: panel with its
 * Panel and Panel vote lines, the line "checked by a model panel, not people", and the R131 limits.
 */
export function judgeCheckBlock(r: PanelResult, receipt: PanelReceipt): string {
  const families = new Set(receipt.voters.map(labOf));
  const lines = [
    "## Judge check",
    "",
    "Judge: " + receipt.judge + " scores " + receipt.scores.join(", "),
    "Labelled outputs: " + r.majority_items,
    "Kappa at least: " + KAPPA_BAR,
    "Errors read: per arm",
    "Labels by: panel",
    "Panel: " + receipt.voters.map(bareModel).join(", "),
    "Panel vote: majority",
    "Label notes: checked by a model panel, not people",
    "Panel check: " + r.verdict,
    "Panel floor: " + receipt.floor + " majority items" + (receipt.frozen ? ", plan frozen " + receipt.frozen : ""),
    "",
    "Result: " + r.verdict + (r.reasons.length ? " (" + r.reasons.join("; ") + ")" : "") + ". Kappa " + fixed(r.kappa) + " between the judge and the panel majority on " + r.majority_items + " majority items; can't tell on " + r.cant_tell + " of " + r.items + " (" + pct(r.cant_tell_rate) + "); " + r.anchors + " anchors excluded from the gate.",
    "Prevalence on majority items: judge " + receipt.labels.map((l) => l + " " + r.prevalence.judge[l]).join(", ") + "; panel " + receipt.labels.map((l) => l + " " + r.prevalence.panel[l]).join(", ") + ".",
    "",
    "| Voter | Votes | Failures | Anchors | Kappa vs judge |",
    "|---|---|---|---|---|",
    ...r.voters.map((v) => "| " + bareModel(v.voter) + (v.route === "api" ? "" : " (" + v.route + ")") + " | " + v.votes + " of " + v.replies + " | " + failLine(v.failures) + " | " + v.anchors.correct + " of " + v.anchors.total + (v.anchors.flagged ? ", flagged" : "") + " | " + fixed(v.kappa_vs_judge) + " on " + v.kappa_items + " |"),
    "",
    "Pairwise voter agreement: " + r.pairwise.map((p) => bareModel(p.a) + " and " + bareModel(p.b) + " " + (p.rate === null ? "none shared" : p.agree + " of " + p.both)).join("; ") + ".",
    "",
    "| Arm | Items | Majority | Can't tell | Judge differs | Voter failures |",
    "|---|---|---|---|---|---|",
    ...r.arms.map((a) => "| " + a.arm + " | " + a.items + " | " + a.majority + " | " + a.cant_tell + " | " + a.disagree + " | " + failLine(a.failures) + " |"),
    "",
    ...(r.flagged.length ? ["Flagged: " + r.flagged.map(bareModel).join(", ") + " scored under " + ANCHOR_BAR * 100 + "% on the known-answer anchors. The vote still counts it; dropping a voter is the Captain's call.", ""] : []),
    ...(r.off_ledger.length ? ["Off the ledger: " + r.off_ledger.map(bareModel).join(", ") + " answered through Capy subagents, so that spend is not on the ledger.", ""] : []),
    "Limits: " + (families.size < receipt.voters.length ? "the " + receipt.voters.length + " voters span " + families.size + " provider families (" + [...families].join(", ") + "), so two voters share a provider" : "the voters span " + families.size + " provider families") + "; the cross-modal-eval skill's copied Wintermute roster seats Fable 5.2 where R131 names Carbon, and this panel seats Carbon.",
  ];
  return lines.join("\n") + "\n";
}
