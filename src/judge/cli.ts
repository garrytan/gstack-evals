// gstack-evals panel: the R131/R138 judge check (workbench plan v2, section 2.2; plan a-e15ecb9ef31f). panel check blinds the
// items, asks the seated voters through the metering proxy on one spend lease, scores the family-weighted majority (family-1.0)
// against the judge and writes the "## Judge check" block. panel packets writes the blind packet set alone, for the Capy-subagent route; panel
// score scores a finished run directory, after that route has filled its replies. Each run first claims its --out
// directory by creating run.json there exclusively; run.json records the run's mode and state before any spend, so a live
// check that was killed mid-spend is never scored later as if it were an offline packet set.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { CODES, docAnchor, type ReasonCode } from "../errors/codes.ts";
import { openLocalLedger } from "../runner/ledger/local.ts";
import { ledgerPath, recordPath } from "../runner/ledger/paths.ts";
import { usd } from "../runner/ledger/money.ts";
import { LedgerError } from "../runner/ledger/record.ts";
import { rigAdmission } from "../rig/admission.ts";
import { runLive, type LiveOptions } from "./live.ts";
import { buildPackets, loadJudgeLabels, loadManifest, PanelError, readReceipt, sha256, writePackets, type PacketSet, type PanelReceipt } from "./packets.ts";
import { bareModel, capySubagentModel, normalizeFamily } from "./roster.ts";
import { judgeCheckBlock, scorePanel, validateReceiptWeighting, type PanelResult, type Reply } from "./score.ts";

export const HELP = `Usage: gstack-evals panel <command> [options]

  check --judge <lab/model> --items <items.json> --rubric <file> --labels <judge labels.json> --out <new dir>
        --item <ledger item> [--exclude-family <lab>] [--ledger <local ledger>] [--record <approval record>] [--cache <dir>]
        [--run-id <id>] [--effort <effort>] [--max-tokens <n>] [--frozen <YYYY-MM-DD>] [--concurrency <n>]
                       The R131/R138 check: the core roster (Gemini 4 Neon, Gemini 4 Carbon, GPT-6.2 Astra, Claude Opus 5.5) less
                       the judge's provider family and any --exclude-family labs (repeatable or comma-separated), automatically
                       backfilled from independent backup families (x-ai/grok-4.7, deepseek/deepseek-v4-pro, meta/muse-spark-1.3)
                       so every panel spans at least 3 distinct provider families (>=3.0 total weight). Labels every item blind by
                       family-weighted majority (family-1.0: 1.0 vote per provider family; Neon and Carbon split Google's 1.0 vote
                       at 0.5 each; ties without strict majority are cant_tell), through the metering proxy on one lease of the
                       ledger item. Claims --out by creating run.json there, then writes receipt.json, packets/, replies/,
                       result.json (with cant_tell_rate and Fleiss-Cohen-Everitt kappa_ci95) and judge-check.md. The lease
                       reserves three attempts per call, the proxy's retry budget.
                       --run-id names the run in the ledger (letters, digits, ., _ and -); without it the run is
                       panel-<--out's last part, other characters as _>-<8 random hex digits>, so two runs whose --out ends in the same name never
                       share one. run.json records it.
  packets --judge ... --items ... --rubric ... --labels ... --out <new dir> [--exclude-family <lab>] [--effort] [--max-tokens] [--frozen]
                       Write the blind packet set and receipt only, for the Capy-subagent route; spends nothing.
  score --out <dir>    Score a run directory whose replies are all in, and write result.json and judge-check.md.

items.json: { "labels": [...], "scores": ["<lab>/<model>"], "blind_terms": [...], "items": [{ "id", "arm", "text" | "path",
"anchor": "<known label>" }] }, with at least one anchor per label. --labels: { "<item id>": "<judge's label>" } for every
item that is not an anchor. --exclude-family <lab> excludes an extra panel provider family (google, openai, anthropic,
x-ai, deepseek, or meta; omit labs outside the panel) and can be repeated or comma-separated. --frozen is the plan's
freeze date: before 2026-11-22 the gate needs 40 majority items (else 100), and before 2026-12-01 without
--exclude-family it keeps the pre-amendment core roster and 20% can't-tell cap. --max-tokens (default 8000) caps every voter's output, reasoning included. Gemini voters spend most of it
on reasoning at medium effort (a live check saw Gemini 4 Carbon use 1,441 of 1,500 tokens to answer one label), so keep it
at 4000 or more; a reply cut off at the cap is a failure, not a vote.

Exit 0 the judge passed (kappa at least 0.6), 3 it failed its check, 2 incomplete or refused (more than 15% can't tell,
too few majority items, a failed provider route, bad input), 10 a cap stop (never retried to change a verdict).`;

type Io = { out: (s: string) => void; err: (s: string) => void };
type Env = Record<string, string | undefined>;
export interface PanelDeps {
  env: Env;
  io: Io;
  /** Overrides the rig admission check and the proxy's upstream fetch, for keyless tests. */
  requireAdmission?: LiveOptions["requireAdmission"];
  fetch?: LiveOptions["fetch"];
}

/**
 * run.json: what a run directory holds. A packets run spends nothing. A check run is "running" from before its lease is
 * admitted until its replies are written and its lease settled, then "replied" (naming the voters whose provider route
 * failed) or "stopped". It turns "replied" with the settled spend in one atomic write before result.json, which check
 * then creates only if no score has written it, so a kill after that never leaves a run that score refuses as still
 * live, its spend lost, or a verdict overwritten.
 */
export type RunState = { mode: "packets" } | { mode: "check"; state: "running" | "replied" | "stopped"; item: string; run_id: string; failed_routes?: string[]; spend?: object };

/**
 * Claims --out for one run: creates the directory if needed and run.json in it with O_EXCL, so of two runs given the
 * same directory exactly one proceeds. A directory that held anything else is refused, and the claim undone.
 */
export function claimOut(out: string, state: RunState): string | null {
  const notEmpty = out + " is not empty; every panel run writes a new directory, so a stopped run never resumes into the same output";
  mkdirSync(out, { recursive: true });
  try {
    writeFileSync(join(out, "run.json"), JSON.stringify(state, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return notEmpty + " (another panel run claimed it)";
    throw e;
  }
  if (readdirSync(out).length === 1) return null;
  rmSync(join(out, "run.json"));
  return notEmpty;
}

/** Replaces run.json through a temp file of this run's own, so a reader sees the old state or the new one. */
function setState(out: string, state: RunState): void {
  const tmp = join(out, "run.json." + process.pid + "-" + randomBytes(6).toString("hex") + ".tmp");
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(tmp, join(out, "run.json"));
}

export function readState(out: string): RunState {
  const file = join(out, "run.json");
  if (!existsSync(file)) throw new PanelError("E_PANEL_ITEMS", out + " holds no run.json, so what ran there is unknown; it is never scored");
  try {
    return JSON.parse(readFileSync(file, "utf8")) as RunState;
  } catch {
    throw new PanelError("E_PANEL_ITEMS", file + " is not JSON");
  }
}

/** A real calendar day written YYYY-MM-DD. */
const calendarDay = (s: string): boolean => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
};

const report = (io: Io, code: ReasonCode, message: string) => io.err([message, "fix: " + CODES[code].fix, "docs: " + docAnchor(code)].flatMap((t) => t.split("\n")).map((l) => code + " " + l).join("\n"));

const REPEATABLE_FLAGS = new Set(["--exclude-family"]);

function flagsOf(argv: string[], allowed: string[]): { single: Map<string, string>; multi: Map<string, string[]> } | string {
  const single = new Map<string, string>();
  const multi = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!allowed.includes(a)) return "unknown argument " + JSON.stringify(a);
    const v = argv[++i];
    if (v === undefined) return a + " needs a value";
    if (REPEATABLE_FLAGS.has(a)) {
      const list = multi.get(a) ?? [];
      list.push(v);
      multi.set(a, list);
    } else {
      if (single.has(a)) return a + " is given twice";
      single.set(a, v);
    }
  }
  return { single, multi };
}

const PACKET_FLAGS = ["--judge", "--exclude-family", "--items", "--rubric", "--labels", "--out", "--effort", "--max-tokens", "--frozen"];
const SPEC: Record<string, { allowed: string[]; required: string[] }> = {
  packets: { allowed: PACKET_FLAGS, required: ["--judge", "--items", "--rubric", "--labels", "--out"] },
  check: { allowed: [...PACKET_FLAGS, "--item", "--ledger", "--record", "--cache", "--concurrency", "--run-id"], required: ["--judge", "--items", "--rubric", "--labels", "--out", "--item"] },
  score: { allowed: ["--out"], required: ["--out"] },
};

/** The Capy-subagent route for a voter whose provider route failed, or for every voter after panel packets. */
function fallbackLines(out: string, voters: string[]): string {
  return voters
    .map((v) => "Run each file in " + join(out, "packets", bareModel(v)) + "/ through a Capy subagent on " + capySubagentModel(v) + ", in file order, and write its reply verbatim as one line {\"label\": \"<the label in the file name>\", \"text\": \"<reply>\"} (add \"refused\": true for a refusal) to " + join(out, "replies", bareModel(v) + ".capy.jsonl") + ".")
    .concat("Then run gstack-evals panel score --out " + out + ". The Capy-subagent route's spend is on Capy's meter, off the ledger.")
    .join("\n");
}

function readJsonl(file: string): any[] {
  return readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l, i) => {
    try {
      return JSON.parse(l);
    } catch {
      throw new PanelError("E_PANEL_ITEMS", file + " line " + (i + 1) + " is not JSON");
    }
  });
}

/**
 * Every voter's replies. A voter that answered on its API route is read from that file, and a Capy-subagent file beside
 * it is refused, so an answered voter is never re-asked to change a verdict. The Capy-subagent file is read only for a
 * voter that has no API replies: one whose route failed in a check run, or every voter of a panel packets run. A check
 * run's other voters must have API replies, and a packets run has none. A voter with neither is a route still owed.
 */
export function readReplies(out: string, receipt: PanelReceipt, state: RunState): Record<string, Reply[]> {
  const dir = join(out, "replies");
  const replies: Record<string, Reply[]> = {};
  const owed: string[] = [];
  for (const v of receipt.voters) {
    const capy = join(dir, bareModel(v) + ".capy.jsonl");
    const api = join(dir, bareModel(v) + ".jsonl");
    if (state.mode === "packets" && existsSync(api)) throw new PanelError("E_PANEL_ITEMS", api + " is in a panel packets run, which made no API calls");
    if (state.mode === "check" && !existsSync(api) && !(state.failed_routes ?? []).includes(v)) throw new PanelError("E_PANEL_ITEMS", v + " has no API replies in " + dir + ", and its provider route did not fail in this check, so Capy-subagent replies cannot stand in for it");
    if (existsSync(api) && existsSync(capy)) throw new PanelError("E_PANEL_ITEMS", v + " answered on its API route, so its Capy-subagent replies in " + capy + " are refused; a voter that answered is never asked again");
    if (existsSync(capy))
      replies[v] = readJsonl(capy).map((r) => ({ label: String(r.label), voter: v, route: "capy-subagent", status: null, stop: null, text: typeof r.text === "string" ? r.text : "", ...(r.refused === true ? { refused: true } : {}), cache_key: "", micros: null }));
    else if (existsSync(api)) replies[v] = readJsonl(api) as Reply[];
    else owed.push(v);
  }
  if (owed.length) throw new PanelError("E_PANEL_ROUTE_FALLBACK", "no replies yet from " + owed.join(", ") + "\n" + fallbackLines(out, owed));
  return replies;
}

/**
 * A run directory that stopped (a cap stop, a refused lease, a settle failure, a throw), a check that never finished (its
 * process was killed mid-spend, so run.json still says running) or one that already holds a verdict is never scored.
 */
function scorable(out: string, state: RunState): void {
  if (state.mode === "check" && state.state === "running") throw new PanelError("E_PANEL_ITEMS", out + " holds a live check on " + state.item + " that never finished, so its lease may still be open; it is never scored, and a new run needs a new line item and directory");
  const stopped = join(out, "stopped.json");
  if (existsSync(stopped)) throw new PanelError("E_PANEL_ITEMS", out + " stopped with " + JSON.parse(readFileSync(stopped, "utf8")).code + "; a stopped run is never finished another way or scored, so a new run needs a new line item and directory");
  const result = join(out, "result.json");
  if (existsSync(result) && JSON.parse(readFileSync(result, "utf8")).verdict !== undefined) throw new PanelError("E_PANEL_ITEMS", out + " already holds a verdict; a run is scored once, never again to change it");
}

function finish(out: string, receipt: PanelReceipt, io: Io, spend?: object): number {
  const state = readState(out);
  scorable(out, state);
  if (!existsSync(receipt.judge_labels.path) || sha256(readFileSync(receipt.judge_labels.path)) !== receipt.judge_labels.sha256) throw new PanelError("E_PANEL_ITEMS", receipt.judge_labels.path + " is missing or changed since the receipt was written");
  const judge = JSON.parse(readFileSync(receipt.judge_labels.path, "utf8"));
  let result: PanelResult;
  try {
    validateReceiptWeighting(receipt);
    result = scorePanel(receipt, readReplies(out, receipt, state), judge);
  } catch (e) {
    if (e instanceof PanelError) throw e;
    throw new PanelError("E_PANEL_ITEMS", e instanceof Error ? e.message : String(e));
  }
  const block = judgeCheckBlock(result, receipt);
  const prior = existsSync(join(out, "result.json")) ? JSON.parse(readFileSync(join(out, "result.json"), "utf8")) : null;
  writeFileSync(join(out, "result.json"), JSON.stringify({ ...result, spend: spend ?? prior?.spend ?? (state.mode === "check" ? state.spend : undefined) ?? null }, null, 2) + "\n");
  writeFileSync(join(out, "judge-check.md"), block);
  io.out(block);
  for (const v of result.voters.filter((x) => x.anchors.flagged)) report(io, "E_PANEL_ANCHOR_FLAG", v.voter + " got " + v.anchors.correct + " of " + v.anchors.total + " anchors right, under the bar; it still votes");
  if (result.verdict === "pass") return 0;
  report(io, result.verdict === "fail" ? "E_PANEL_KAPPA" : "E_PANEL_INCOMPLETE", result.reasons.join("; "));
  return result.verdict === "fail" ? 3 : 2;
}

export async function panelCli(argv: string[], deps: PanelDeps): Promise<number> {
  const { io, env } = deps;
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h") {
    io.out(HELP);
    return cmd ? 0 : 2;
  }
  const spec = SPEC[cmd];
  if (!spec) {
    report(io, "E_USAGE", "unknown panel command " + JSON.stringify(cmd) + "; gstack-evals panel --help");
    return 2;
  }
  const parsed = flagsOf(rest, spec.allowed);
  if (typeof parsed === "string") {
    report(io, "E_USAGE", parsed);
    return 2;
  }
  const flags = parsed.single;
  const missing = spec.required.filter((f) => !flags.get(f));
  if (missing.length) {
    report(io, "E_USAGE", "panel " + cmd + " needs " + missing.join(" and "));
    return 2;
  }
  const out = resolve(flags.get("--out")!);
  try {
    if (cmd === "score") return finish(out, readReceipt(out), io);
    const maxTokens = Number(flags.get("--max-tokens") ?? 8000);
    const concurrency = Number(flags.get("--concurrency") ?? 8);
    const frozen = flags.get("--frozen") ?? null;
    if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0 || !Number.isSafeInteger(concurrency) || concurrency <= 0) {
      report(io, "E_USAGE", "--max-tokens and --concurrency take positive whole numbers");
      return 2;
    }
    const excludeFamilies: string[] = [];
    for (const raw of parsed.multi.get("--exclude-family") ?? []) {
      const parts = raw.split(",");
      for (const part of parts) {
        if (!part.trim()) {
          report(io, "E_USAGE", "--exclude-family takes non-empty provider family names, not " + JSON.stringify(raw));
          return 2;
        }
        try {
          excludeFamilies.push(normalizeFamily(part));
        } catch (e) {
          report(io, "E_USAGE", (e as Error).message);
          return 2;
        }
      }
    }
    const run_id = flags.get("--run-id") ?? "panel-" + basename(out).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100) + "-" + randomBytes(4).toString("hex");
    if (cmd === "check" && !/^[A-Za-z0-9._-]{1,128}$/.test(run_id)) {
      report(io, "E_USAGE", "--run-id takes 1 to 128 letters, digits, ., _ and -, not " + JSON.stringify(run_id));
      return 2;
    }
    if (frozen !== null && !calendarDay(frozen)) {
      report(io, "E_USAGE", "--frozen takes the plan's freeze date as a real day written YYYY-MM-DD, not " + JSON.stringify(frozen));
      return 2;
    }
    const manifest = loadManifest(resolve(flags.get("--items")!));
    const labelsPath = resolve(flags.get("--labels")!);
    const judgeLabels = loadJudgeLabels(labelsPath, manifest.manifest);
    const packets: PacketSet = buildPackets({ judge: flags.get("--judge")!, excludeFamilies, manifest: manifest.manifest, manifestSha: manifest.sha256, rubric: readFileSync(resolve(flags.get("--rubric")!), "utf8"), judgeLabels: { path: labelsPath, sha256: judgeLabels.sha256 }, effort: flags.get("--effort") ?? "medium", maxTokens, frozen });
    const item = flags.get("--item") ?? "";
    const claim = claimOut(out, cmd === "packets" ? { mode: "packets" } : { mode: "check", state: "running", item, run_id });
    if (claim !== null) {
      report(io, "E_USAGE", claim);
      return 2;
    }
    writePackets(out, packets);
    if (cmd === "packets") {
      io.out("Wrote the blind packet set for " + packets.receipt.voters.join(", ") + " to " + out + ".\n" + fallbackLines(out, packets.receipt.voters));
      return 0;
    }
    const local = openLocalLedger(ledgerPath(flags.get("--ledger"), env));
    const stop = (code: string, message: string) => {
      writeFileSync(join(out, "stopped.json"), JSON.stringify({ code, message }, null, 2) + "\n");
      setState(out, { mode: "check", state: "stopped", item, run_id });
    };
    let live;
    try {
      live = await runLive({ out, packets, record: recordPath(flags.get("--record"), env).path, local, item, run_id, cacheDir: flags.get("--cache") ? resolve(flags.get("--cache")!) : null, env, concurrency, requireAdmission: deps.requireAdmission ?? rigAdmission({ proof: "direct" }), ...(deps.fetch ? { fetch: deps.fetch } : {}), warn: (code, m) => io.err(code + " " + m) });
    } catch (e) {
      stop(e instanceof PanelError || e instanceof LedgerError ? e.code : "E_INTERNAL", e instanceof Error ? e.message : String(e));
      throw e;
    } finally {
      local.close();
    }
    if (!live.ok) {
      stop(live.code, live.message);
      report(io, live.code, live.message);
      return live.exit;
    }
    for (const v of live.failedRoutes) renameSync(join(out, "replies", bareModel(v) + ".jsonl"), join(out, "replies", bareModel(v) + ".api-failed.jsonl"));
    const spend = { ...live.spend, spent: usd(live.spend.spent_micros), unknown: usd(live.spend.unknown_micros) };
    setState(out, { mode: "check", state: "replied", item, run_id, failed_routes: live.failedRoutes, spend });
    try {
      writeFileSync(join(out, "result.json"), JSON.stringify({ spend }, null, 2) + "\n", { flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    io.out("Spend on " + live.spend.item + " (run " + run_id + "): " + spend.spent + " settled, " + spend.unknown + " unknown, from the metered journal.");
    if (live.failedRoutes.length) {
      report(io, "E_PANEL_ROUTE_FALLBACK", live.failedRoutes.join(", ") + " answered no call on its provider route, so the check is incomplete until the Capy-subagent route answers.\n" + fallbackLines(out, live.failedRoutes));
      return 2;
    }
    return finish(out, packets.receipt, io, spend);
  } catch (e) {
    if (!(e instanceof PanelError) && !(e instanceof LedgerError)) throw e;
    report(io, e.code, e.message);
    return 2;
  }
}

export async function main(argv: string[]): Promise<number> {
  return panelCli(argv, { env: process.env, io: { out: (s) => console.log(s), err: (s) => console.error(s) } });
}
