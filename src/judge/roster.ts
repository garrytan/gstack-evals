// The R131/R138 judge-check panel (workbench plan v2, section 2.2; amended R138, 2026-12-01): core four-model roster
// less the judge's provider family (and any explicitly excluded tested/builder model families), automatically backfilled
// from independent provider families at weight 1.0 whenever exclusions leave fewer than three distinct provider families.
// Under R138, each seated provider family holds 1.0 vote, split equally across its seated voters (Neon and Carbon each
// hold 1/2 when Google is seated).
import { PANEL_ROUTES } from "../adapters/judge.ts";

export const PANEL_ROSTER = ["google/gemini-4-neon", "google/gemini-4-carbon", "openai/gpt-6.3-astra", "anthropic/claude-opus-5-6"] as const;
export const LEGACY_PANEL_ROSTER = ["google/gemini-4-neon", "google/gemini-4-carbon", "openai/gpt-6.2-astra", "anthropic/claude-opus-5-5"] as const;
/** The core roster from 2026-12-11 to 2026-12-23, kept so those plans and receipts still read with the panel they had. */
export const ASTRA_63_PANEL_ROSTER = ["google/gemini-4-neon", "google/gemini-4-carbon", "openai/gpt-6.3-astra", "anthropic/claude-opus-5-5"] as const;
export const PANEL_BACKUPS = ["x-ai/grok-4.7", "deepseek/deepseek-v4-pro", "meta/muse-spark-1.3"] as const;
export const PANEL_ALL_MODELS = [...PANEL_ROSTER, ...PANEL_BACKUPS] as const;
/** Every model that sits on a panel now or sat on one before. */
export const PANEL_KNOWN_MODELS = [...new Set<string>([...PANEL_ALL_MODELS, ...ASTRA_63_PANEL_ROSTER, ...LEGACY_PANEL_ROSTER])];
export const PANEL_MODEL_ALIASES: Readonly<Record<string, string>> = {
  astra: "openai/gpt-6.3-astra",
};
export const MIN_PANEL_FAMILIES = 3;
export const AMENDED_R138_FROM = "2026-12-01";
export const ASTRA_63_FROM = "2026-12-11";
export const OPUS_56_FROM = "2026-12-24";
export const WEIGHTING_SCHEME = "family-1.0" as const;

/** Resolves a short panel alias (such as "astra") to its active canonical <lab>/<model> id, leaving other ids unchanged. */
export const resolvePanelModelAlias = (id: string): string => {
  const key = id.trim().toLowerCase();
  return Object.hasOwn(PANEL_MODEL_ALIASES, key) ? PANEL_MODEL_ALIASES[key]! : id;
};

/** True when s is a real calendar day written YYYY-MM-DD. */
export const isCalendarDay = (s: string): boolean => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
};

/** Maps a seated panel voter's OpenRouter/canonical id to its Capy subagent model id (x-ai/* -> xai/*). */
export const capySubagentModel = (voter: string): string => (voter.startsWith("x-ai/") ? "xai/" + voter.slice("x-ai/".length) : voter);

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
 * latest or exp tag (claude-opus-5-5-20261101, gemini-4-neon-preview-06-05).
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

export const PANEL_KNOWN_FAMILIES = new Set<string>(PANEL_ALL_MODELS.map(labOf));

/** Normalizes any well-formed provider lab name (or <lab>/<model> id) without restricting to panel families, for stored receipts. */
export function normalizeLabName(familyOrModel: string): string {
  const trimmed = familyOrModel.trim().toLowerCase();
  if (!trimmed) throw new Error("invalid provider family " + JSON.stringify(familyOrModel));
  let lab: string;
  if (trimmed.includes("/")) {
    const parts = trimmed.split("/");
    if (parts.some((p) => !p) || parts.slice(0, -1).some((p) => p.includes(":")) || parts.length > 3 || (parts.length === 3 && parts[0] !== "openrouter"))
      throw new Error("invalid provider family " + JSON.stringify(familyOrModel));
    lab = labOf(trimmed);
  } else {
    lab = trimmed === "xai" ? "x-ai" : trimmed;
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(lab) || lab === "openrouter")
    throw new Error("invalid provider family " + JSON.stringify(familyOrModel));
  return lab;
}

/** Normalizes a provider family name (or <lab>/<model> id) to its canonical panel lab name; refuses empty, malformed or unknown names so typos never fail silently. */
export function normalizeFamily(familyOrModel: string): string {
  let lab: string;
  try {
    lab = normalizeLabName(familyOrModel);
  } catch {
    throw new Error(
      "unknown provider family " +
        JSON.stringify(familyOrModel) +
        "; valid panel families are " +
        [...PANEL_KNOWN_FAMILIES].join(", "),
    );
  }
  if (!PANEL_KNOWN_FAMILIES.has(lab))
    throw new Error(
      "unknown provider family " +
        JSON.stringify(familyOrModel) +
        "; valid panel families are " +
        [...PANEL_KNOWN_FAMILIES].join(", "),
    );
  return lab;
}

/**
 * Validates a judge id as <lab>/<model> (or openrouter/<lab>/<model>), rejects price-table prefixes such as
 * openrouter:<lab>/<model>, and rejects known panel models paired with the wrong provider lab (e.g. gooogle/gemini-4-neon).
 * Returns the canonical judge lab.
 */
export function validateJudgeId(judge: string): string {
  if (!/^\S+\/\S+$/.test(judge)) throw new Error("the judge must be written <lab>/<model>, such as openai/gpt-6.3-astra, not " + JSON.stringify(judge));
  const parts = judge.toLowerCase().split("/");
  if (parts.some((p) => !p) || parts.slice(0, -1).some((p) => p.includes(":")) || parts.length > 3 || (parts.length === 3 && parts[0] !== "openrouter"))
    throw new Error("the judge must name its provider lab as <lab>/<model> (or openrouter/<lab>/<model>), not " + JSON.stringify(judge));
  const judgeLab = labOf(judge);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(judgeLab) || judgeLab === "openrouter")
    throw new Error("the judge must name its provider lab as <lab>/<model> (or openrouter/<lab>/<model>), not " + JSON.stringify(judge));
  const jb = bareModel(judge);
  for (const member of PANEL_KNOWN_MODELS) {
    const expectedLab = labOf(member);
    if ((sameModel(judge, member) || jb.startsWith(bareModel(member) + "-")) && expectedLab !== judgeLab) {
      throw new Error("judge " + JSON.stringify(judge) + " names panel model " + member + ", whose provider lab is " + expectedLab + ", not " + judgeLab);
    }
  }
  return judgeLab;
}

export interface SeatOptions {
  /** Extra panel provider families to exclude from voting (for example, a tested or builder model's panel family). */
  excludeFamilies?: readonly string[];
  /** Plan freeze date (YYYY-MM-DD). Before 2026-12-01 (with no excludeFamilies) keeps the pre-amendment core roster; before 2026-12-11 retains openai/gpt-6.2-astra, and before 2026-12-24 anthropic/claude-opus-5-5. */
  frozen?: string | null;
  /** Effective roster date (YYYY-MM-DD), e.g. a stored receipt's created_at day when frozen is null. Dates before 2026-12-11 retain openai/gpt-6.2-astra, and dates before 2026-12-24 anthropic/claude-opus-5-5. */
  rosterDate?: string | null;
}

/**
 * The voters seated for a judge under amended R138: the core roster less the judge's entire provider family and any
 * excluded families, then automatically backfilled from PANEL_BACKUPS in order until at least MIN_PANEL_FAMILIES (3)
 * distinct provider families are seated. Plans frozen before 2026-12-01 with no excludeFamilies keep the pre-amendment
 * core roster less the judge's own model, and plans/receipts dated before 2026-12-11 retain openai/gpt-6.2-astra
 * and those dated before 2026-12-24 anthropic/claude-opus-5-5.
 * Refuses if fewer than 3 distinct provider families remain available under amended R138.
 */
export function seatVoters(judge: string, options?: SeatOptions): string[] {
  const judgeLab = validateJudgeId(judge);
  const excludedExtras = (options?.excludeFamilies ?? []).map(normalizeFamily);
  if (options?.frozen != null && !isCalendarDay(options.frozen))
    throw new Error("frozen must be null or a real YYYY-MM-DD date, not " + JSON.stringify(options.frozen));
  if (options?.rosterDate != null && !isCalendarDay(options.rosterDate))
    throw new Error("rosterDate must be null or a real YYYY-MM-DD date, not " + JSON.stringify(options.rosterDate));
  const effectiveDate = options?.frozen ?? options?.rosterDate ?? null;
  const activeRoster = effectiveDate === null || effectiveDate >= OPUS_56_FROM ? PANEL_ROSTER : effectiveDate >= ASTRA_63_FROM ? ASTRA_63_PANEL_ROSTER : LEGACY_PANEL_ROSTER;
  if (options?.frozen != null && options.frozen < AMENDED_R138_FROM && excludedExtras.length === 0) {
    const jb = bareModel(judge);
    for (const member of activeRoster) {
      if (!sameModel(judge, member) && jb.startsWith(bareModel(member) + "-"))
        throw new Error("judge " + JSON.stringify(judge) + " starts with panel member " + member + "'s id without matching it; name the judge by its exact model id");
    }
    const legacy = activeRoster.filter((m) => !sameModel(judge, m));
    for (const m of legacy) if (!PANEL_ROUTES[m]) throw new Error(m + " has no route in src/adapters/judge.ts");
    return legacy;
  }
  const excluded = new Set<string>([judgeLab, ...excludedExtras]);

  const seated: string[] = activeRoster.filter((m) => !excluded.has(labOf(m)));
  const families = new Set<string>(seated.map(labOf));
  for (const backup of PANEL_BACKUPS) {
    if (families.size >= MIN_PANEL_FAMILIES) break;
    const fam = labOf(backup);
    if (excluded.has(fam) || families.has(fam)) continue;
    seated.push(backup);
    families.add(fam);
  }
  if (families.size < MIN_PANEL_FAMILIES)
    throw new Error(
      "excluding " +
        [...excluded].join(", ") +
        " leaves only " +
        families.size +
        " provider " +
        (families.size === 1 ? "family" : "families") +
        " (" +
        ([...families].join(", ") || "none") +
        "); amended R138 requires at least " +
        MIN_PANEL_FAMILIES +
        " distinct provider families",
    );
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
