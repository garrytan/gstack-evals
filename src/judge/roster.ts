// The R131 judge-check panel (workbench plan v2, section 2.2): one roster, less the judge's own model. A roster change is
// a code change, with the owner's words in its commit. R131 (2026-11-29) names Gemini 4 Neon, Gemini 4 Carbon, GPT-6.2
// Astra and Claude Opus 5.5, newest versions; the cross-modal-eval skill's copied roster seats Fable 5.2 where R131 names
// Carbon, and this roster follows R131.
import { PANEL_ROUTES } from "../adapters/judge.ts";

export const PANEL_ROSTER = ["google/gemini-4-neon", "google/gemini-4-carbon", "openai/gpt-6.2-astra", "anthropic/claude-opus-5-5"] as const;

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
