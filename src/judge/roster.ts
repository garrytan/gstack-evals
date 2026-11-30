// The R131/R138 judge-check panel (workbench plan v2, section 2.2): one roster, less the judge's own model, weighted
// 1.0 vote per provider family. A roster change is a code change, with the owner's words in its commit. R131 (2026-11-29)
// names Gemini 4 Neon, Gemini 4 Carbon, GPT-6.2 Astra and Claude Opus 5.5, newest versions. Under R138 (2026-11-30),
// seated voters from the same provider family split that family's 1.0 vote equally (Neon and Carbon each hold 1/2).
import { PANEL_ROUTES } from "../adapters/judge.ts";

export const PANEL_ROSTER = ["google/gemini-4-neon", "google/gemini-4-carbon", "openai/gpt-6.2-astra", "anthropic/claude-opus-5-5"] as const;
export const WEIGHTING_SCHEME = "family-1.0" as const;

export interface RationalWeight {
  num: number;
  den: number;
  value: number;
  family: string;
}

/** A model's bare id as wiki:check compares it: the last path segment, lowercased, without an :effort or @version suffix, with dots read as dashes. */
export const bareModel = (id: string): string => (id.toLowerCase().split("/").pop() ?? "").replace(/[:@].*$/, "").replaceAll(".", "-");

/** What may follow a member's bare id in the same model's id: a date or version stamp, or a preview, latest or exp tag. scripts/wiki.ts keeps a copy. */
const SAME_MODEL_TAIL = /^(?:-(?:\d{3,8}|\d{2}-\d{2}|preview|latest|exp))+$/;

/**
 * True when the judge is this panel member: the same bare id, or that id with a date or version stamp or a preview,
 * latest or exp tag (claude-opus-5-5-20261101, gemini-4-neon-preview-06-05). Any other id that starts with a member's,
 * such as gpt-6.2-astra-mini, is not the member, and seatVoters refuses it rather than guess.
 */
export const sameModel = (judge: string, member: string): boolean => {
  const j = bareModel(judge);
  const m = bareModel(member);
  return j === m || (j.startsWith(m) && SAME_MODEL_TAIL.test(j.slice(m.length)));
};

/** The model's lab: the first path segment, or the second after an openrouter/ prefix; xai and x-ai are one lab. */
export const labOf = (id: string): string => {
  const parts = id.toLowerCase().split("/").filter(Boolean);
  const lab = (parts[0] === "openrouter" && parts.length > 2 ? parts[1] : parts[0]) ?? "";
  return lab === "xai" ? "x-ai" : lab;
};

/** The voters seated for a judge: the roster less the judge's own model, so three when the judge is a member and four otherwise. */
export function seatVoters(judge: string): string[] {
  if (!/^\S+\/\S+$/.test(judge)) throw new Error("the judge must be written <lab>/<model>, such as openai/gpt-6.2-astra, not " + JSON.stringify(judge));
  for (const m of PANEL_ROSTER)
    if (!sameModel(judge, m) && bareModel(judge).startsWith(bareModel(m) + "-"))
      throw new Error("the judge " + judge + " has an id that starts with panel member " + m + "'s but is not that model or a dated or tagged id of it, so the panel cannot tell whether it is the judge's own model; name the judge by its exact model id");
  const seated = PANEL_ROSTER.filter((m) => !sameModel(judge, m));
  for (const m of seated) if (!PANEL_ROUTES[m]) throw new Error(m + " has no route in src/adapters/judge.ts");
  return seated;
}

/**
 * R138 family-1.0 weights for a seated voter list: each distinct provider family holds 1.0 vote, split equally across its
 * seated voters as exact reduced rationals 1 / k. Refuses duplicate voters or voters without a lab prefix.
 */
export function voterWeights(voters: readonly string[]): Record<string, RationalWeight> {
  const seen = new Set<string>();
  const familyCounts = new Map<string, number>();
  for (const v of voters) {
    if (seen.has(v)) throw new Error("duplicate panel voter " + JSON.stringify(v));
    seen.add(v);
    const family = labOf(v);
    if (!family || !v.includes("/")) throw new Error("panel voter must be written <lab>/<model>, not " + JSON.stringify(v));
    familyCounts.set(family, (familyCounts.get(family) ?? 0) + 1);
  }
  const out: Record<string, RationalWeight> = {};
  for (const v of voters) {
    const family = labOf(v);
    const den = familyCounts.get(family)!;
    out[v] = { num: 1, den, value: 1 / den, family };
  }
  return out;
}
