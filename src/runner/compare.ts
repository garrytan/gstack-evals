// gstack-evals compare: the R132 loop (workbench plan v2, section 1). One loop per skill, up to 20 quick looks at $100 and
// one day each, logged in a hash-chained attempt log. The operations live in src/workbench/ops.ts.
import { resolve } from "node:path";
import { REPO_ROOT } from "../cli.ts";
import { openLocalLedger } from "./ledger/local.ts";
import { ledgerPath, recordPath } from "./ledger/paths.ts";
import { closeLoop, graduate, openLoop, runTry, showLog, type LoopDeps } from "../workbench/ops.ts";
import { indexLoopsCli, regradeTryCli } from "../workbench/replay.ts";

export const HELP = `Usage: gstack-evals compare <command> [options]

  open <loop.json> --root <dir>       Check a loop config and record it at <dir>/<skill>/<loop id>: refuses a loop with no
                                      none arm, no exposure detector, overlapping slices, a try cap over $100 or a day, or
                                      a per-try MDD above the decision effect.
  try <loop dir> --skill <sha> --plan "<question>|<decision>|<stop rule>" [--next "<text>"] [--dry-run]
      [--override "<words>" --by <who> --source <where>]
                                      One quick look. The first try is try 0, the current best against itself. The stop
                                      rule is numeric: "keep if ci_low > 0", "keep if delta > noise" or "keep if delta > <x>".
                                      A 21st try needs --override with the owner's words.
  log <loop dir>                      Verify the attempt log's chain and print the attempt table.
  index <loops-root> [--out <file>]   Verify attempt logs across loops under <loops-root> and print deterministic JSON
                                      lookup rows and spend totals (or write to --out outside <loops-root> and loop dirs).
                                      Read-only; opens no ledger.
  regrade <loop dir> --try <n> --out <empty-dir> [--anchor <log-head-row-sha256>]
                                      Restore archived try inputs into an empty directory, run the frozen command grader
                                      under env -i (with --no-env-file for bun) and zero credentials, and byte-compare
                                      scores.jsonl against the archive. Requires the original --suite file on disk at its
                                      recorded path to preserve sealed-suite custody (never archives --suite in plaintext).
                                      Refuses hillclimb.grader_lock loops (E_REGRADE_GRADER_LOCK).
  graduate <loop dir> --try <n> --out <draft.md>
                                      Draft a preregistration for a kept try, sized from the frozen decision effect.
  close <loop dir> --reason "<text>"  End the loop with a verdict line.

Ledger: --ledger <local ledger> and --record <approval record>, as for gstack-evals ledger (not used by index or
regrade). Exit 0 done, 2 refused or incomplete, 10 a cap stop (never retried to change a verdict).`;

type Env = Record<string, string | undefined>;

function flagsOf(argv: string[], allowed: string[], bools: string[] = []): Map<string, string> | string {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (bools.includes(a)) flags.set(a, "");
    else if (allowed.includes(a)) {
      const v = argv[++i];
      if (v === undefined) return a + " needs a value";
      if (flags.has(a)) return a + " is given twice";
      flags.set(a, v);
    } else return "unknown argument " + JSON.stringify(a);
  }
  return flags;
}

export async function compareCli(argv: string[], io: { out: (s: string) => void; err: (s: string) => void }, env: Env = process.env, root = REPO_ROOT): Promise<number> {
  const [cmd, target, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h") {
    io.out(HELP);
    return cmd ? 0 : 2;
  }
  const spec: Record<string, { values: string[]; bools?: string[]; offline?: boolean }> = {
    open: { values: ["--root"] },
    try: { values: ["--skill", "--plan", "--next", "--override", "--by", "--source"], bools: ["--dry-run"] },
    log: { values: [] },
    index: { values: ["--out"], offline: true },
    regrade: { values: ["--try", "--out", "--anchor"], offline: true },
    graduate: { values: ["--try", "--out"] },
    close: { values: ["--reason"] },
  };
  const s = spec[cmd];
  if (!s) {
    io.err("E_USAGE unknown compare command " + JSON.stringify(cmd) + "; gstack-evals compare --help");
    return 2;
  }
  if (!target || target.startsWith("--")) {
    const targetName = cmd === "open" ? "<loop.json>" : cmd === "index" ? "<loops-root>" : "<loop dir>";
    io.err("E_USAGE compare " + cmd + " needs its " + targetName + " argument; gstack-evals compare --help");
    return 2;
  }
  const common = s.offline ? [] : ["--ledger", "--record"];
  const flags = flagsOf(rest, [...s.values, ...common], s.bools);
  if (typeof flags === "string") {
    io.err("E_USAGE " + flags);
    return 2;
  }
  const need = (...names: string[]) => {
    const missing = names.filter((n) => !flags.get(n));
    if (missing.length) io.err("E_USAGE compare " + cmd + " needs " + missing.join(" and "));
    return missing.length === 0;
  };
  const dir = resolve(target);
  if (cmd === "index") {
    const outFile = flags.get("--out");
    return indexLoopsCli(dir, outFile !== undefined ? { outFile } : {}, io);
  }
  if (cmd === "regrade") {
    if (!need("--try", "--out")) return 2;
    const rawTry = flags.get("--try")!;
    if (!/^(0|[1-9]\d*)$/.test(rawTry)) {
      io.err("E_USAGE --try takes a whole number from 0");
      return 2;
    }
    const n = Number(rawTry);
    if (!Number.isSafeInteger(n) || n < 0) {
      io.err("E_USAGE --try takes a whole number from 0");
      return 2;
    }
    const anchor = flags.get("--anchor");
    return regradeTryCli(dir, { tryN: n, outDir: resolve(flags.get("--out")!), ...(anchor !== undefined ? { anchor } : {}), root, env }, io);
  }
  const ledger = ledgerPath(flags.get("--ledger"), env).path;
  let local: ReturnType<typeof openLocalLedger> | null = null;
  const deps: LoopDeps = { root, record: recordPath(flags.get("--record"), env).path, ledger, local: () => (local ??= openLocalLedger(ledgerPath(flags.get("--ledger"), env))), env, out: io.out, err: io.err };
  try {
    if (cmd === "open") return need("--root") ? openLoop(resolve(target), resolve(flags.get("--root")!), deps) : 2;
    if (cmd === "log") return showLog(dir, deps);
    if (cmd === "close") return need("--reason") ? closeLoop(dir, flags.get("--reason")!, deps) : 2;
    if (cmd === "graduate") {
      if (!need("--try", "--out")) return 2;
      const n = Number(flags.get("--try"));
      if (!Number.isSafeInteger(n) || n < 1) {
        io.err("E_USAGE --try takes a try number from 1");
        return 2;
      }
      return graduate(dir, n, resolve(flags.get("--out")!), deps);
    }
    if (!need("--skill", "--plan")) return 2;
    const override = flags.get("--override");
    if (override !== undefined && !(flags.get("--by") && flags.get("--source"))) {
      io.err("E_USAGE --override needs --by and --source: who gave the words and where");
      return 2;
    }
    return await runTry(dir, { skill_sha: flags.get("--skill")!, plan: flags.get("--plan")!, ...(flags.has("--next") ? { next_action: flags.get("--next")! } : {}), ...(override !== undefined ? { override: { words: override, by: flags.get("--by")!, source: flags.get("--source")! } } : {}), dry_run: flags.has("--dry-run") }, deps);
  } finally {
    (local as ReturnType<typeof openLocalLedger> | null)?.close();
  }
}

export async function main(argv: string[]): Promise<number> {
  return compareCli(argv, { out: (s) => console.log(s), err: (s) => console.error(s) });
}
