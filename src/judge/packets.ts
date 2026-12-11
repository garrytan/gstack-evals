// Blind packets for the R131/R138 panel (workbench plan v2, section 2.2). Each item loses its arm id (an id made only of
// letters, such as none, is an ordinary word and is stripped only when blind_terms lists it, so loadManifest refuses one
// that blinding would leave), model, vendor and stack names, URLs and file paths before any voter sees it; each item is named by a label minted from random bytes, never from an id, sha or path
// (the 2026-11-02 rule); and each voter gets its own order, shuffled from a seed drawn from crypto.randomBytes. The seeds,
// the label map and every output's digest go in the receipt, which no voter sees.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { AMENDED_R138_FROM, bareModel, isCalendarDay, labOf, LEGACY_PANEL_ROSTER, normalizeFamily, PANEL_ALL_MODELS, seatVoters, voterWeights, WEIGHTING_SCHEME, type RationalWeight } from "./roster.ts";
import { CANT_TELL } from "./score.ts";

export class PanelError extends Error {
  constructor(readonly code: "E_PANEL_ITEMS" | "E_PANEL_ROUTE_FALLBACK", message: string) {
    super(message);
  }
}

export const sha256 = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");

/** One output to label. An anchor carries its known label and counts only toward anchor accuracy, never the gate. */
export interface PanelItem {
  id: string;
  arm: string | null;
  text: string;
  anchor: string | null;
}

export interface PanelManifest {
  labels: string[];
  /** The models whose outputs the judge scores, written <lab>/<model>, for the Judge line. */
  scores: string[];
  /** More strings to strip, such as a skill or harness name that would reveal the arm. An arm id made only of letters (none, placebo) is an ordinary word, so it is stripped only when listed here, and loadManifest refuses one that is not. */
  blind_terms: string[];
  items: PanelItem[];
}

/**
 * Reads items.json: { labels, scores, blind_terms?, items: [{ id, arm?, text | path, anchor? }] }. A path is read
 * relative to the manifest. Every label needs at least one anchor, so each voter's anchor accuracy covers every label.
 */
export function loadManifest(path: string): { manifest: PanelManifest; sha256: string } {
  const raw = readFileSync(path, "utf8");
  let j: any;
  try {
    j = JSON.parse(raw);
  } catch {
    throw new PanelError("E_PANEL_ITEMS", path + " is not JSON");
  }
  const bad = (m: string): never => {
    throw new PanelError("E_PANEL_ITEMS", path + ": " + m);
  };
  const strings = (v: unknown, name: string, min: number): string[] => (Array.isArray(v) && v.length >= min && v.every((x) => typeof x === "string" && x.trim() !== "") ? (v as string[]) : bad(name + " must be a list of at least " + min + " non-empty strings"));
  const labels = strings(j?.labels, "labels", 2);
  const folded = labels.map((l) => l.trim().toLowerCase());
  if (new Set(folded).size !== labels.length) bad("labels repeats a label, ignoring case and spaces, as a voter's reply is read");
  for (const l of labels) if (l !== l.trim()) bad("label " + JSON.stringify(l) + " has leading or trailing whitespace; write it bare, as the judge's labels and the anchors name it");
  if (folded.includes(CANT_TELL)) bad("labels uses " + JSON.stringify(CANT_TELL) + ", which the panel keeps for an item with no majority");
  const scores = strings(j?.scores, "scores", 1);
  for (const s of scores) if (!/^\S+\/\S+$/.test(s)) bad("scored model " + JSON.stringify(s) + " must be written <lab>/<model>");
  const blind_terms = j?.blind_terms === undefined ? [] : strings(j.blind_terms, "blind_terms", 0);
  if (!Array.isArray(j?.items) || !j.items.length) bad("items must be a non-empty list");
  const seen = new Set<string>();
  const items = (j.items as any[]).map((it, i): PanelItem => {
    const at = "item " + (i + 1);
    if (typeof it?.id !== "string" || !it.id) bad(at + " has no id");
    if (seen.has(it.id)) bad("item id " + JSON.stringify(it.id) + " is repeated");
    seen.add(it.id);
    if ((typeof it.text === "string") === (typeof it.path === "string")) bad(at + " needs exactly one of text and path");
    const file = typeof it.path === "string" ? (isAbsolute(it.path) ? it.path : resolve(dirname(path), it.path)) : null;
    if (file !== null && !existsSync(file)) bad(at + "'s path does not exist");
    const text = file !== null ? readFileSync(file, "utf8") : (it.text as string);
    const anchor = it.anchor === undefined || it.anchor === null ? null : String(it.anchor);
    if (anchor !== null && !labels.includes(anchor)) bad(at + "'s anchor label is not one of the labels");
    if (anchor === null && (typeof it.arm !== "string" || !it.arm)) bad(at + " is not an anchor, so it needs its arm for the per-arm error read");
    return { id: it.id, arm: typeof it.arm === "string" && it.arm ? it.arm : null, text, anchor };
  });
  for (const [i, it] of items.entries())
    if (it.arm !== null && blindText(it.arm, [...(/[^A-Za-z]/.test(it.arm) ? [it.arm] : []), ...blind_terms]) !== REDACTED)
      bad("item " + (i + 1) + "'s arm " + JSON.stringify(it.arm) + " would reach the voters: an arm id made only of letters is an ordinary word, so list it in blind_terms (an id of one character is never stripped)");
  for (const l of labels) if (!items.some((it) => it.anchor === l)) bad("no anchor item carries the label " + JSON.stringify(l) + "; every label needs a known-answer anchor");
  if (!items.some((it) => it.anchor === null)) bad("every item is an anchor, so nothing is labelled");
  return { manifest: { labels, scores, blind_terms, items }, sha256: sha256(raw) };
}

/** Reads the judge's labels: a JSON object from item id to label. Every item that is not an anchor needs one, from the label set. */
export function loadJudgeLabels(path: string, m: PanelManifest): { labels: Record<string, string>; sha256: string } {
  const raw = readFileSync(path, "utf8");
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    throw new PanelError("E_PANEL_ITEMS", path + " is not JSON");
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) throw new PanelError("E_PANEL_ITEMS", path + " must be a JSON object from item id to the judge's label");
  const labels = j as Record<string, unknown>;
  for (const it of m.items) {
    if (it.anchor !== null) continue;
    const l = labels[it.id];
    if (typeof l !== "string" || !m.labels.includes(l)) throw new PanelError("E_PANEL_ITEMS", path + ": item " + JSON.stringify(it.id) + " has no judge label from " + m.labels.join(", "));
  }
  return { labels: labels as Record<string, string>, sha256: sha256(raw) };
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * Vendor and model family names that would tell a voter which model wrote an output, with a version and variant written
 * after them in prose (GPT 6.2 Sol, Gemini 4 Neon). Sonnet and haiku are ordinary words, so they go only after Claude or
 * with a version (Sonnet 5.5, sonnet-5-5); meta goes alone or as meta-llama, never in meta-analysis.
 */
const FAMILIES = /\b(?:gstack|gbrain|pstack|tstack|superpowers|claude\s+(?:\d[\d.]*\s+)?(?:opus|sonnet|haiku|fable)(?:\s+\d+(?:\.\d+)*)?|claude(?:-[\w.-]*\w)?|anthropic|openai|chatgpt|gpt(?:-[\w.-]*\w|\s+\d+(?:\.\d+)*)(?:\s+(?:sol|astra|luna|terra|pro|mini|nano))?|codex|gemini(?:-[\w.-]*\w)?(?:\s+\d+(?:\.\d+)*)?(?:\s+(?:neon|carbon|argon|hydrogen|flash|pro|ultra|nano))?|google(?:-vertex|-ai-studio)?|deepmind|(?:opus|fable)(?:-\d[\w.-]*|\s+\d+(?:\.\d+)*)?|(?:sonnet|haiku)(?:-\d[\w.-]*|\s+\d+(?:\.\d+)*)|grok(?:-[\w.-]*\w|\s+\d+(?:\.\d+)*)?|x-?ai|kimi(?:-[\w.-]*\w)?|deepseek(?:-[\w.-]*\w|\s+v?\d[\w.-]*(?:\s+(?:pro|flash))?)?|qwen(?:[\w.-]*\w)?|llama(?:[\w.-]*\w)?|meta(?:-llama[\w.-]*\w)?(?![\w-])|muse(?:[\s-]+(?:spark|glimmer)(?:-[\w.-]*\w|\s+\d+(?:\.\d+)*)?)|(?:mistral|mixtral|codestral|devstral|magistral)(?:-[\w.-]*\w)?|particle(?:-[\w.-]*\w)?)\b/gi;
/** A URL, with or without its scheme. A parenthesised part inside it, as in a wiki path, is kept, and so is an opening parenthesis it never closes; a closing parenthesis it never opened ends it. */
const URLS = /\b(?:(?:https?|ftp|wss?):\/\/|www\.)(?:[^\s<>"'`()\]]|\([^\s<>"'`()\]]*\)?)+/gi;
const PATH_SEG = "(?:[\\w.@+-]|\\[redacted\\])";
const PATH_LEAD = "(?<=^|[\\s\"'`(\\[=:,*<;{|])";
const ABS_SINGLE_ROOT = /^\/(?:work|workspace|tmp|home|Users|root|var|etc|opt|dev|mnt|srv|private|repo|logs|app|data|out|scratch)(?:\/|$)/;
const HARNESS_DOTDIR = /(?:^|\/)\.(?:claude|codex|gemini|gstack|capy|agents|local)(?:\/|$)/i;
const HARNESS_RUN_SEGMENT = /(?:^|\/)(?:runs|tries)\//i;
const SOURCE_PATH_PREFIX = /^(?:\.\.?\/)?(?:src|lib|pkg|packages|apps|cmd|internal|tests?|spec|__tests__|scripts|docs|wiki|components|pages|routes|services|modules|utils|helpers)\//i;
/** Slash-bearing paths (absolute paths, home paths, harness dotdirs, non-source runs/tries, or [redacted]-bearing paths); ordinary relative repo source paths stay readable. */
const PATH_TOKEN = new RegExp(
  PATH_LEAD +
    "(?:~\\/(?:" +
    PATH_SEG +
    "+(?:\\/" +
    PATH_SEG +
    "*)*)?|\\/" +
    PATH_SEG +
    "+(?:\\/" +
    PATH_SEG +
    "*)*|(?:" +
    PATH_SEG +
    "+)?(?:\\/" +
    PATH_SEG +
    "+)+\\/?)",
  "g",
);
export const REDACTED = "[redacted]";

const redactMatch = (m: string): string => {
  let end = m.length;
  while (end > 0 && m[end - 1] === ".") end--;
  return REDACTED + m.slice(end);
};

const redactPathToken = (m: string): string => {
  let lead = 0;
  let trail = m.length;
  while (lead < trail && m[lead] === "_" && m[trail - 1] === "_") {
    lead++;
    trail--;
  }
  const inner = m.slice(lead, trail);
  const isAbsPath = inner.startsWith("/") && (inner.indexOf("/", 1) !== -1 || ABS_SINGLE_ROOT.test(inner));
  const isHarnessRun = HARNESS_RUN_SEGMENT.test(inner) && !SOURCE_PATH_PREFIX.test(inner);
  if (inner.includes(REDACTED) || inner.startsWith("~/") || isAbsPath || HARNESS_DOTDIR.test(inner) || isHarnessRun) {
    return m.slice(0, lead) + redactMatch(inner) + m.slice(trail);
  }
  return m;
};

/**
 * The text a voter sees: every URL, every given term (arm ids, model ids, their bare forms and slash-to-underscore folder
 * names) as a whole word, a hyphenated part such as baseline in baseline-result included, every model/vendor family name,
 * and harness, home, scratch, run/try or [redacted]-bearing paths replaced by [redacted]. Ordinary repo source paths such
 * as src/auth.ts or lib/foo.py are preserved so code and review voters can read them.
 */
export function blindText(text: string, terms: string[]): string {
  let out = text.replace(URLS, REDACTED);
  const words = [
    ...new Set(
      terms
        .flatMap((t) => (t.includes("/") ? [t, t.replaceAll("/", "_"), t.split("/").pop() ?? t] : [t]))
        .filter((t) => t.trim().length > 1),
    ),
  ].sort((a, b) => b.length - a.length);
  for (const w of words) out = out.replace(new RegExp("(?<!\\w)" + escape(w) + "(?!\\w)", "gi"), REDACTED);
  out = out.replace(FAMILIES, REDACTED);
  out = out.replace(PATH_TOKEN, redactPathToken);
  return out;
}

export type RandomBytes = (n: number) => Buffer;

/** A label minted from 8 random bytes, such as x3f9a0c1e7b2d4a56; never derived from an id, sha or path. */
export const mintLabel = (rand: RandomBytes = randomBytes): string => "x" + rand(8).toString("hex");

/** A Fisher-Yates shuffle driven by sha256(seed, counter), so the receipt's seed replays the exact order. */
export function shuffle<T>(xs: readonly T[], seed: string): T[] {
  const out = [...xs];
  let counter = 0;
  for (let i = out.length - 1; i > 0; i--) {
    const r = createHash("sha256").update(seed + ":" + counter++).digest().readUIntBE(0, 6);
    const k = r % (i + 1);
    [out[i], out[k]] = [out[k]!, out[i]!];
  }
  return out;
}

/** The start every prompt shares (cached where the provider caches): the rubric and the strict JSON contract. */
export const promptPrefix = (rubric: string, labels: string[]): string =>
  rubric.trimEnd() + "\n\nLabel the output below by the rubric above. Answer with one JSON object and nothing else: {\"label\": \"<one of " + labels.map((l) => JSON.stringify(l)).join(", ") + ">\"}\n\n";
export const promptFor = (prefix: string, blinded: string): string => prefix + "Output to label:\n<<<\n" + blinded + "\n>>>\n";

export interface ReceiptItem {
  label: string;
  id: string;
  arm: string | null;
  anchor: string | null;
  /** sha256 of the output as archived, before blinding: the judge cache key's output digest. */
  output_digest: string;
}

export type PanelRegime = "legacy" | "amended";

export interface PanelReceipt {
  schema: 1;
  regime?: PanelRegime;
  judge: string;
  scores: string[];
  excluded_families?: string[];
  voters: string[];
  weighting: typeof WEIGHTING_SCHEME;
  voter_weights: Record<string, RationalWeight>;
  labels: string[];
  manifest_sha256: string;
  rubric_sha256: string;
  judge_labels: { path: string; sha256: string };
  effort: string;
  max_tokens: number;
  /** Majority items the gate needs: 100, or 40 for a plan frozen before 2026-11-22. */
  floor: number;
  frozen: string | null;
  minted_with: "crypto.randomBytes";
  items: ReceiptItem[];
  /** Per voter: the seed its order was shuffled from, and that order as minted labels. */
  orders: Record<string, { seed: string; order: string[] }>;
  created_at: string;
}

export const LATER_FLOOR_FROM = "2026-11-22";

export interface PacketSet {
  receipt: PanelReceipt;
  prefix: string;
  /** Minted label to the prompt every voter is sent for it. */
  prompts: Record<string, string>;
}

/** Blinds the items, mints their labels and each voter's seed, and builds every prompt. Spends nothing. */
export function buildPackets(o: { judge: string; excludeFamilies?: readonly string[]; manifest: PanelManifest; manifestSha: string; rubric: string; judgeLabels: { path: string; sha256: string }; effort: string; maxTokens: number; frozen: string | null; rand?: RandomBytes; now?: Date }): PacketSet {
  const rand = o.rand ?? randomBytes;
  const now = o.now ?? new Date();
  if (o.frozen !== null && !isCalendarDay(o.frozen)) throw new PanelError("E_PANEL_ITEMS", "frozen must be null or a real YYYY-MM-DD date, not " + JSON.stringify(o.frozen));
  let excludedFamilies: string[];
  let voters: string[];
  try {
    excludedFamilies = [...new Set((o.excludeFamilies ?? []).map(normalizeFamily))];
    voters = seatVoters(o.judge, { excludeFamilies: excludedFamilies, frozen: o.frozen, rosterDate: o.frozen ?? now.toISOString().slice(0, 10) });
  } catch (e) {
    throw new PanelError("E_PANEL_ITEMS", (e as Error).message);
  }
  for (const s of o.manifest.scores) if (labOf(s) === labOf(o.judge)) throw new PanelError("E_PANEL_ITEMS", "the judge " + o.judge + " is from the same lab as " + s + ", which it scores; use a judge from another lab");
  const terms = [...o.manifest.items.flatMap((it) => (it.arm && /[^A-Za-z]/.test(it.arm) ? [it.arm] : [])), ...o.manifest.scores, ...PANEL_ALL_MODELS, ...PANEL_ALL_MODELS.map(bareModel), ...LEGACY_PANEL_ROSTER, ...LEGACY_PANEL_ROSTER.map(bareModel), o.judge, ...o.manifest.blind_terms];
  const prefix = promptPrefix(o.rubric, o.manifest.labels);
  const used = new Set<string>();
  const items: ReceiptItem[] = [];
  const prompts: Record<string, string> = {};
  for (const it of o.manifest.items) {
    let label = mintLabel(rand);
    while (used.has(label)) label = mintLabel(rand);
    used.add(label);
    items.push({ label, id: it.id, arm: it.arm, anchor: it.anchor, output_digest: sha256(it.text) });
    prompts[label] = promptFor(prefix, blindText(it.text, terms));
  }
  const orders: PanelReceipt["orders"] = {};
  for (const v of voters) {
    const seed = rand(32).toString("hex");
    orders[v] = { seed, order: shuffle(items.map((i) => i.label), seed) };
  }
  const regime: PanelRegime = o.frozen !== null && o.frozen < AMENDED_R138_FROM && excludedFamilies.length === 0 ? "legacy" : "amended";
  const receipt: PanelReceipt = {
    schema: 1,
    regime,
    judge: o.judge,
    scores: o.manifest.scores,
    ...(excludedFamilies.length ? { excluded_families: excludedFamilies } : {}),
    voters,
    weighting: WEIGHTING_SCHEME,
    voter_weights: voterWeights(voters),
    labels: o.manifest.labels,
    manifest_sha256: o.manifestSha,
    rubric_sha256: sha256(o.rubric),
    judge_labels: o.judgeLabels,
    effort: o.effort,
    max_tokens: o.maxTokens,
    floor: o.frozen !== null && o.frozen < LATER_FLOOR_FROM ? 40 : 100,
    frozen: o.frozen,
    minted_with: "crypto.randomBytes",
    items,
    orders,
    created_at: now.toISOString(),
  };
  return { receipt, prefix, prompts };
}

/** Writes receipt.json and one packet file per voter and item, numbered in that voter's order: the set the Capy-subagent route runs when a provider route fails. */
export function writePackets(out: string, p: PacketSet): void {
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "receipt.json"), JSON.stringify(p.receipt, null, 2) + "\n", { mode: 0o600 });
  for (const v of p.receipt.voters) {
    const dir = join(out, "packets", bareModel(v));
    mkdirSync(dir, { recursive: true });
    p.receipt.orders[v]!.order.forEach((label, i) => writeFileSync(join(dir, String(i + 1).padStart(4, "0") + "-" + label + ".txt"), p.prompts[label]!));
  }
}

export function readReceipt(out: string): PanelReceipt {
  const file = join(out, "receipt.json");
  if (!existsSync(file)) throw new PanelError("E_PANEL_ITEMS", out + " holds no receipt.json; run panel packets or panel check first");
  return JSON.parse(readFileSync(file, "utf8")) as PanelReceipt;
}
