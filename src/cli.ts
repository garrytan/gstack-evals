// The gstack-evals command table and dispatcher. bin/gstack-evals calls run().
//
// A command runs once its module exists at the path below and exports main (CommandMain in src/types.ts). Until
// then it exits 2 with E_USAGE "not built yet". A unit that builds a command creates its module; it edits its row
// here only to move the path or the summary.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CODES, docAnchor } from "./errors/codes.ts";
import { scrubSecrets } from "./skill-eval/verdict/error-record.ts";
import type { CommandMain } from "./types.ts";

export const REPO_ROOT = join(import.meta.dir, "..");

export interface Command {
  name: string;
  summary: string;
  /** Repo-relative path of the module that exports main. */
  module: string;
  /** The unit that builds it, and its milestone; v1.1 commands have no unit yet. */
  owner: string;
}

export const COMMANDS: Command[] = [
  { name: "skill-eval", summary: "Before/after skill eval (Lane A): did an edited skill lose anything? Also init, --lock and --example.", module: "src/skill-eval/cli/skill-eval.ts", owner: "U7, M1a" },
  { name: "validate", summary: "Check a tasks file with the same rules as gstack's checkEvalTasks.", module: "src/skill-eval/contract/validate-cli.ts", owner: "U5, M1a" },
  { name: "doctor", summary: "Check Bun, Docker, the trial image, the host CLI, keys by name and both ledger paths.", module: "src/skill-eval/cli/doctor.ts", owner: "U7, M1a" },
  { name: "preflight", summary: "Run preflight checks before a paid command: keys, host, policy, lock, ledger, vacuity, keyless selftest, and 1-call provider probe at >=$100.", module: "src/skill-eval/cli/preflight.ts", owner: "U7, M1a" },
  { name: "preflight-gate", summary: "Run the keyless planted-bug selftest ($0 API) and 1-call live provider API key/quota preflight before Ubicloud boots or >=$100 paid waves.", module: "src/rig/preflight-gate.ts", owner: "U20" },
  { name: "explain", summary: "Print a reason code's meaning, fix, side effects, retry safety and resumability.", module: "src/skill-eval/cli/explain.ts", owner: "U7, M1a" },
  { name: "ledger", summary: "Record approved caps and line items with the owner's words; settle and reconcile leases.", module: "src/runner/ledger/cli.ts", owner: "U4, M0" },
  { name: "rig", summary: "Run the Docker tier, run the keyless rig probes, and admit a line item's next lease (docs/rig.md).", module: "src/rig/cli.ts", owner: "U20, M1b" },
  { name: "tokens", summary: "Export the review token table for gstack's review-dispatch-compare.", module: "lanes/review-replay/tokens-cli.ts", owner: "U13, M1c" },
  { name: "noloss", summary: "Review no-loss category: suites, arm ingest, paired scoring, export, power and blinded judge packets.", module: "lanes/review-noloss/cli.ts", owner: "U13, GSTA-43, GSTA-45" },
  { name: "review-units", summary: "Run review units as Lane A trials: unit repos from head-only fetches, the told prompt, the findings parser and cost.tsv.", module: "src/trial/review/cli.ts", owner: "U9, GST-381" },
  { name: "ceo", summary: "CEO outcome eval: rows from review-units runs (--checks replays every check), blind judge packets and the readings ceo-rule.ts reads.", module: "src/trial/review/ceo-cli.ts", owner: "B1" },
  { name: "waste", summary: "Count wasted work in crew logs: re-runs, polls and waits in thread exports, review rounds past the cap in /ship receipts, per-PR replay data.", module: "src/waste/crewlog.ts", owner: "GST-1114" },
  { name: "real", summary: "Real-world outcome lane: mining, task format, ship sandbox, arms and scoring (plan 2026-11-01-geva-87).", module: "lanes/real-outcome/cli.ts", owner: "RO-B1 to RO-B7, GST-690" },
  { name: "outcome", summary: "Outcome-skills lane: the session driver that serves an admission batch's stages on U4 leases.", module: "lanes/outcome-skills/cli.ts", owner: "GST-1381" },
  { name: "ar", summary: "Autoplan record audit: the frame check, stage 1 readings, told custody, the keyless dry run, the paid smoke, re-projection, stage 2 panel and the report.", module: "lanes/autoplan-audit/cli.ts", owner: "GEVA-437" },
  { name: "pv", summary: "Product-value eval: authoring under custody, the plan and brief review arms, judge packets, labels, scoring and the frozen readings.", module: "lanes/product-value/cli.ts", owner: "GEVA-406" },
  { name: "er", summary: "Plan-eng-review authoring and review sessions, ported for the eng-review build read: mining, keys, set draws, the eng phase render and the exposure detectors.", module: "lanes/eng-review/cli.ts", owner: "GEVA-522" },
  { name: "tbv", summary: "Trust-but-verify eval: the scorer, history assemblers, shape and splice capture, the report driver, keys, packets, judges, readings, and the handoff and leak checks.", module: "lanes/tbv/cli.ts", owner: "GEVA-330" },
  { name: "hm", summary: "Harness mechanics eval: frozen pins, item and part plans, the launcher on L1's host and part machinery, the session table, the report and the dry run.", module: "lanes/harness-mechanics/cli.ts", owner: "harness mechanics build" },
  { name: "b1", summary: "Delivery route eval: the four arm tars, the scripted sessions, the plan and caps, the launcher on L1's host and part machinery, the test-first detector, the session table and the report.", module: "lanes/delivery-route/cli.ts", owner: "U20, delivery route build" },
  { name: "eb", summary: "Eng-review build read: build units with later-fix tests, the review and build arms, the verifier, the pilot and exposure gates, the frozen readings and the keyless dry run.", module: "lanes/eng-build/cli.ts", owner: "GEVA-522" },
  { name: "ep", summary: "Planted-unit eng-review read: units built from real fixes, authoring, the plain, eng phase and standalone review arms, the builds, the pilot, exposure and judge checks, the frozen readings and the keyless dry run.", module: "lanes/eng-planted/cli.ts", owner: "GEVA-537" },
  { name: "h2h", summary: "Skill-pack head-to-head: the O frame and draw, scoring additions, the analysis, the sealed stage 1 readout, the ledger dry run and rerun (plan 2026-11-15-geva-538).", module: "lanes/outcome-skills/h2h/cli.ts", owner: "U20, GEVA-538" },
  { name: "cso", summary: "/cso real-advisory eval: the unit build and draw, the arms' verification and containment, the rerun with its ledger dry run, and the no-model VM preflight (plan 2026-11-19-geva-561).", module: "lanes/outcome-skills/cso/cli.ts", owner: "U20, GEVA-561" },
  { name: "of", summary: "Office-hours founder eval: the simulated founder and its audit, constructed and real-history units, the arm sessions, packets, judges, scoring, the frozen readings and the keyless dry run.", module: "lanes/office-hours-founder/cli.ts", owner: "U20" },
  { name: "ohr", summary: "Office-hours rewrite eval: authoring under custody, the simulator audit, the arm sessions on two pins and none, packets, judges, the judge check, the frozen readings, and the keyless dry run, end to end and preflight.", module: "lanes/office-hours-rewrite/cli.ts", owner: "U20" },
  { name: "decision-routing", summary: "Decision-routing lane: scoring and verdicts, admission, tuning and the pin, grounded labels, dry run and runs (plan 2026-11-09 decision-routing prereg).", module: "lanes/decision-routing/cli.ts", owner: "decision-routing B5 to B8" },
  { name: "b2", summary: "B2 test-first eval: the eight arm tars on Claude Code and Codex CLI, the plan and caps, the launch guard, the image check, the launcher on L1's host and part machinery, the session table, the interim look and the report.", module: "lanes/test-first/cli.ts", owner: "GEVA-569" },
  { name: "weekly", summary: "Weekly stable number: the candidate from gstack's release gate, the two gstack arm builds and checks, the contamination search, the plan and caps, the launcher on L1's host and part machinery, the session table, the look, the verdict and the public weekly record.", module: "lanes/weekly-stable/cli.ts", owner: "GEVA-573" },
  { name: "codex-hooks", summary: "Codex hooks eval: routing on against off on B1's bug tasks (part R) and the /review contract on against off with an effort arm on R2's units (part C), for GPT-6.1 Sol in Codex CLI.", module: "lanes/codex-hooks/cli.ts", owner: "GEVA-562" },
  { name: "ask-replay", summary: "Ask replay eval: the custody builder, the synthetic set, the arm prompts, the ask ledger, the paid driver under custody, scoring, the free S1 and chain reads, and the keyless dry run (plan 2026-11-15-geva-539).", module: "lanes/ask-replay/cli.ts", owner: "GEVA-539" },
  { name: "day-one", summary: "Day-one usefulness eval: the frozen texts, units under custody, the plan, build and check stages, the simulated owner, the judge, gold, the frozen readings and the keyless dry run.", module: "lanes/day-one/cli.ts", owner: "GEVA-546" },
  { name: "rm-supply", summary: "Review-models eval unit supply: P and B unit gates, SZZ, containment, the visibility read and the draw (plan 2026-11-24-geva-590).", module: "src/trial/review/supply/cli.ts", owner: "GEVA-590" },
  { name: "rm-run", summary: "Review-models eval pilot path: ledger items with recorded words, the pilot plan and the pilot run (plan 2026-11-24-geva-590).", module: "src/trial/review/rm-run.ts", owner: "GEVA-590" },
  { name: "rm-post", summary: "Review-models pilot after its sessions: the post key, contamination and its second read, the Carbon judge, the labels and adjudication, and the pilot readout (plan 2026-11-24-geva-590).", module: "lanes/review-models/post/cli.ts", owner: "GEVA-590" },
  { name: "plan", summary: "Check a preregistration and its commit order before a counted run.", module: "src/runner/prereg/cli.ts", owner: "v1.1" },
  { name: "run", summary: "Run a preregistered Lane B matrix.", module: "src/runner/run.ts", owner: "v1.1" },
  { name: "score", summary: "Grade finished trials from their receipts.", module: "src/grade/cli.ts", owner: "v1.1" },
  { name: "report", summary: "Write a run's report from its receipts.", module: "src/runner/report.ts", owner: "v1.1" },
  { name: "compare", summary: "The R132 loop: open a skill loop, run quick-look tries against the current best and no gstack, log, graduate and close (plan a-e15ecb9ef31f).", module: "src/runner/compare.ts", owner: "Workbench step 1, GST-4271" },
  { name: "smoke", summary: "The inner-loop smoke tier: keyless checks on every non-frozen lane's arms and judge and every open loop (tier 0), and one loop's real-model smoke inside its try cap (tier 1).", module: "src/smoke/cli.ts", owner: "Workbench step 6, GST-3227" },
  { name: "panel", summary: "The R131/R138 judge check: a blind model panel (core four less the judge's family and any excluded families, backfilled from Grok 4.7, DeepSeek V4 Pro and Muse Spark 1.3 to at least 3 provider families) labels items by family-weighted majority (1.0 vote per provider family, <=15% cant_tell cap) and checks the judge's kappa with a 95% CI (plan a-e15ecb9ef31f).", module: "src/judge/cli.ts", owner: "Workbench step 2, GST-4294" },
  { name: "dtu", summary: "Digital-twin and behavior-first testing benchmark: check --example, admit, transplant, stage0, pilot, run, score and dryrun.", module: "lanes/dtu-e2e/cli.ts", owner: "U20" },
  { name: "shipping-eff", summary: "End-to-end shipping effectiveness harness on pinned openai/gpt-6.3-astra in Codex CLI 0.170.0: selftest, preflight, capture, stage0, aa, verify-bundle, and verify-aa.", module: "src/scoring/shipping-effectiveness/cli.ts", owner: "shipping-eff" },
  { name: "seal", summary: "Seal a held-out set: digests and metadata into sealed/<set>/MANIFEST.json.", module: "src/runner/seal.ts", owner: "v1.1" },
  { name: "feature-finding:run", summary: "Run the eval-feature-finding adapter on a permitted eval verdict or sealed result directory without mutating frozen verdicts.", module: "src/feature-finding/cli-run.ts", owner: "U20" },
  { name: "feature-finding:reconcile", summary: "Reconcile missing terminal eval manifests against the eval-feature-finding store (nightly catch-up).", module: "src/feature-finding/cli-reconcile.ts", owner: "U20" },
  { name: "feature-finding:weekly", summary: "Run weekly cross-suite eval-feature-finding synthesis over active common-audience cleared findings.", module: "src/feature-finding/cli-weekly.ts", owner: "U20" },
];

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

const built = (root: string, c: Command) => existsSync(join(root, c.module));

function version(root: string): string {
  try {
    return readFileSync(join(root, "VERSION"), "utf8").trim();
  } catch {
    return "unknown";
  }
}

export function helpText(root = REPO_ROOT): string {
  const width = Math.max(...COMMANDS.map((c) => c.name.length));
  const lines = [
    "gstack-evals " + version(root) + ": an outcome-graded eval rig for gstack",
    "",
    "Usage: gstack-evals <command> [options]",
    "",
    "Commands:",
  ];
  for (const c of COMMANDS) {
    lines.push("  " + c.name.padEnd(width) + "  " + c.summary + (built(root, c) ? "" : " [not built yet: " + c.owner + "]"));
  }
  lines.push("", "Reason codes: docs/errors.md. Every error line on stderr starts with its code.");
  return lines.join("\n");
}

function errorLines(code: "E_USAGE" | "E_INTERNAL", message: string, fix: string = CODES[code].fix): string {
  return [message, "fix: " + fix, "docs: " + docAnchor(code)]
    .flatMap((text) => text.split(/\r\n|\r|\n/))
    .map((line) => code + " " + line)
    .join("\n");
}

function usageError(io: Io, message: string): number {
  io.err(errorLines("E_USAGE", message));
  return 2;
}

function internalError(io: Io, command: Command, message: string): number {
  io.err(errorLines("E_INTERNAL", "gstack-evals " + command.name + ": " + scrubSecrets(message), "this is a defect in " + command.module + ", not in your input. File an issue with these lines."));
  return 2;
}

export async function run(argv: string[], io: Io = { out: console.log, err: console.error }, root = REPO_ROOT): Promise<number> {
  const [name, ...rest] = argv;
  if (name === "--help" || name === "-h" || name === "help") {
    io.out(helpText(root));
    return 0;
  }
  if (name === "--version" || name === "-V") {
    io.out(version(root));
    return 0;
  }
  if (name === undefined) return usageError(io, "no command given; gstack-evals --help lists them");
  const command = COMMANDS.find((c) => c.name === name);
  if (!command) return usageError(io, "unknown command " + JSON.stringify(name) + "; gstack-evals --help lists the commands");
  if (!built(root, command)) return usageError(io, "gstack-evals " + command.name + " is not built yet (" + command.owner + "; it will live at " + command.module + ")");
  let code: unknown;
  try {
    const mod = (await import(join(root, command.module))) as { main?: CommandMain };
    if (typeof mod.main !== "function") throw new Error(command.module + " does not export main");
    code = await mod.main(rest);
  } catch (error) {
    return internalError(io, command, error instanceof Error ? error.message : String(error));
  }
  if (code === 0 || code === 1 || code === 2 || code === 3 || code === 10 || code === 12) return code;
  return internalError(io, command, "main returned " + String(code) + ", not an exit code from 0 to 3, 10 (a cap stop) or 12 (a containment stop)");
}
