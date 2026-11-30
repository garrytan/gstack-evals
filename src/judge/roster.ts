// The R131 judge-check panel (workbench plan v2, section 2.2): one roster, less the judge's own model. A roster change is
// a code change, with the owner's words in its commit. R131 (2026-11-29) names Gemini 4 Neon, Gemini 4 Carbon, GPT-6.2
// Astra and Claude Opus 5.5, newest versions; the cross-modal-eval skill's copied roster seats Fable 5.2 where R131 names
// Carbon, and this roster follows R131.
import { PANEL_ROUTES } from "../adapters/judge.ts";

export const PANEL_ROSTER = ["google/gemini-4-neon", "google/gemini-4-carbon", "openai/gpt-6.2-astra", "anthropic/claude-opus-5-5"] as const;

/** A model's bare id as wiki:check compares it: the last path segment, lowercased, without an :effort or @version suffix, with dots read as dashes. */
export const bareModel = (id: string): string => (id.toLowerCase().split("/").pop() ?? "").replace(/[:@].*$/, "").replaceAll(".", "-");

/** True when the judge is this panel member: the same bare id, or a dated or variant id of it (claude-opus-5-5-20261101). */
export const sameModel = (judge: string, member: string): boolean => {
  const j = bareModel(judge);
  const m = bareModel(member);
  return j === m || j.startsWith(m + "-");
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
  const seated = PANEL_ROSTER.filter((m) => !sameModel(judge, m));
  for (const m of seated) if (!PANEL_ROUTES[m]) throw new Error(m + " has no route in src/adapters/judge.ts");
  return seated;
}
