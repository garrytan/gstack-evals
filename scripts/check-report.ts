// How wiki:check and errors:check report what they find. A blocking problem fails the check; a warning is something a later
// change can fix, so it is shown and the check passes. Strict mode (--strict, or CHECK_STRICT set to anything but false or 0)
// makes every warning block; ci.yml's checks job holds the one line that turns it on. In GitHub Actions each warning is also
// an annotation on its file, and the job summary gives the count and the full list.
import { appendFileSync } from "node:fs";

export type Severity = "block" | "warn";
export type Problem = { file: string; line?: number; message: string; severity: Severity };

type Env = Record<string, string | undefined>;

export const isStrict = (args: string[], env: Env = process.env): boolean => args.includes("--strict") || !["", "0", "false"].includes((env.CHECK_STRICT ?? "").trim().toLowerCase());

const data = (s: string) => s.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const property = (s: string) => data(s).replaceAll(":", "%3A").replaceAll(",", "%2C");
const html = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;");

/** Prints every problem to stderr and returns how many block and how many only warn. */
export function report(check: string, problems: Problem[], strict: boolean, env: Env = process.env): { blocking: number; warnings: number } {
  const warned: string[] = [];
  for (const p of problems) {
    const text = p.file + (p.line ? ":" + p.line : "") + ": " + p.message;
    if (strict || p.severity === "block") {
      console.error(text);
      continue;
    }
    warned.push(text);
    if (env.GITHUB_ACTIONS === "true") console.error("::warning file=" + property(p.file) + (p.line ? ",line=" + p.line : "") + ",title=" + property(check) + "::" + data(text));
    else console.error("warning: " + text);
  }
  if (warned.length && env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, "### " + check + ": " + warned.length + " warning(s), not blocking\n\n<pre>\n" + warned.map(html).join("\n") + "\n</pre>\n\n");
  }
  return { blocking: problems.length - warned.length, warnings: warned.length };
}
