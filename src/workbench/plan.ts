// A try's three-line plan, "<question>|<decision>|<stop rule>", hashed into the attempt log before the try spends
// (workbench plan v2, section 1; T3). The stop rule must be numeric. A keep needs one of:
//   ci_low > 0        the paired 95% interval's lower end is above zero
//   delta > noise     the paired delta is above the noise floor try 0 measured
//   delta > <number>  the paired delta is above a number, itself at least try 0's noise
// with an optional "keep if" in front. Anything else is a free-text rule and is refused.
import { createHash } from "node:crypto";

export type StopRule = { kind: "ci_low_above_zero" } | { kind: "delta_above_noise" } | { kind: "delta_above"; threshold: number };

export interface TryPlan {
  question: string;
  decision: string;
  stop_rule: string;
  rule: StopRule;
  sha256: string;
}

const RULE = /^(?:keep\s+if\s+)?(ci_low|delta)\s*>\s*(noise|[0-9]+(?:\.[0-9]+)?)$/i;

export function parseStopRule(text: string): StopRule | null {
  const m = RULE.exec(text.trim());
  if (!m) return null;
  const [, lhs, rhs] = m;
  if (lhs!.toLowerCase() === "ci_low") return rhs === "0" || Number(rhs) === 0 ? { kind: "ci_low_above_zero" } : null;
  if (rhs!.toLowerCase() === "noise") return { kind: "delta_above_noise" };
  const threshold = Number(rhs);
  return threshold > 0 ? { kind: "delta_above", threshold } : null;
}

export function parsePlan(text: string): { ok: true; plan: TryPlan } | { ok: false; message: string } {
  const parts = text.split("|").map((p) => p.trim());
  if (parts.length !== 3 || parts.some((p) => !p)) return { ok: false, message: "--plan takes three parts, \"<question>|<decision>|<stop rule>\", none empty" };
  const [question, decision, stop_rule] = parts as [string, string, string];
  const rule = parseStopRule(stop_rule);
  if (!rule) return { ok: false, message: "the stop rule " + JSON.stringify(stop_rule) + " is not numeric; write \"keep if ci_low > 0\", \"keep if delta > noise\" or \"keep if delta > <number>\"" };
  return { ok: true, plan: { question, decision, stop_rule, rule, sha256: createHash("sha256").update(question + "\n" + decision + "\n" + stop_rule).digest("hex") } };
}
