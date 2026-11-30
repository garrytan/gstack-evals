// gstack-evals panel: the R131 judge check (workbench plan v2, section 2.2; plan a-e15ecb9ef31f). panel check blinds the
// items, asks the seated voters through the metering proxy on one spend lease, scores the majority against the judge and
// writes the "## Judge check" block. panel packets writes the blind packet set alone, for the Capy-subagent route; panel
// score scores a finished run directory, after that route has filled its replies.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { CODES, docAnchor, type ReasonCode } from "../errors/codes.ts";
import { openLocalLedger } from "../runner/ledger/local.ts";
import { ledgerPath, recordPath } from "../runner/ledger/paths.ts";
import { usd } from "../runner/ledger/money.ts";
import { LedgerError } from "../runner/ledger/record.ts";
import { rigAdmission } from "../rig/admission.ts";
import { runLive, writeReplies, type LiveOptions } from "./live.ts";
import { buildPackets, loadJudgeLabels, loadManifest, PanelError, readReceipt, sha256, writePackets, type PacketSet, type PanelReceipt } from "./packets.ts";
import { bareModel } from "./roster.ts";
import { judgeCheckBlock, scorePanel, type PanelResult, type Reply } from "./score.ts";

export const HELP = `Usage: gstack-evals panel <command> [options]

  check --judge <lab/model> --items <items.json> --rubric <file> --labels <judge labels.json> --out <new dir>
        --item <ledger item> [--ledger <local ledger>] [--record <approval record>] [--cache <dir>]
        [--effort <effort>] [--max-tokens <n>] [--frozen <YYYY-MM-DD>] [--concurrency <n>]
                       The R131 check: the roster (Gemini 4 Neon, Gemini 4 Carbon, GPT-6.2 Astra, Claude Opus 5.5) less the
                       judge's own model labels every item blind, by majority, through the metering proxy on one lease of
                       the ledger item. Writes receipt.json, packets/, replies/, result.json and judge-check.md in --out.
  packets --judge ... --items ... --rubric ... --labels ... --out <new dir> [--effort] [--max-tokens] [--frozen]
                       Write the blind packet set and receipt only, for the Capy-subagent route; spends nothing.
  score --out <dir>    Score a run directory whose replies are all in, and write result.json and judge-check.md.

items.json: { "labels": [...], "scores": ["<lab>/<model>"], "blind_terms": [...], "items": [{ "id", "arm", "text" | "path",
"anchor": "<known label>" }] }, with at least one anchor per label. --labels: { "<item id>": "<judge's label>" } for every
item that is not an anchor. --frozen is the plan's freeze date: before 2026-11-22 the gate needs 40 majority items, else 100.

Exit 0 the judge passed (kappa at least 0.6), 3 it failed its check, 2 incomplete or refused (more than 20% can't tell,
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

const report = (io: Io, code: ReasonCode, message: string) => io.err([message, "fix: " + CODES[code].fix, "docs: " + docAnchor(code)].flatMap((t) => t.split("\n")).map((l) => code + " " + l).join("\n"));

function flagsOf(argv: string[], allowed: string[]): Map<string, string> | string {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!allowed.includes(a)) return "unknown argument " + JSON.stringify(a);
    const v = argv[++i];
    if (v === undefined) return a + " needs a value";
    if (flags.has(a)) return a + " is given twice";
    flags.set(a, v);
  }
  return flags;
}

const PACKET_FLAGS = ["--judge", "--items", "--rubric", "--labels", "--out", "--effort", "--max-tokens", "--frozen"];
const SPEC: Record<string, { allowed: string[]; required: string[] }> = {
  packets: { allowed: PACKET_FLAGS, required: ["--judge", "--items", "--rubric", "--labels", "--out"] },
  check: { allowed: [...PACKET_FLAGS, "--item", "--ledger", "--record", "--cache", "--concurrency"], required: ["--judge", "--items", "--rubric", "--labels", "--out", "--item"] },
  score: { allowed: ["--out"], required: ["--out"] },
};

/** The Capy-subagent route for a voter whose provider route failed, or for every voter after panel packets. */
function fallbackLines(out: string, voters: string[]): string {
  return voters
    .map((v) => "Run each file in " + join(out, "packets", bareModel(v)) + "/ through a Capy subagent on " + v + ", in file order, and write its reply verbatim as one line {\"label\": \"<the label in the file name>\", \"text\": \"<reply>\"} (add \"refused\": true for a refusal) to " + join(out, "replies", bareModel(v) + ".capy.jsonl") + ".")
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
 * voter that has no API replies: one whose route failed, or every voter of a panel packets run. A voter with neither is
 * a route still owed.
 */
export function readReplies(out: string, receipt: PanelReceipt): Record<string, Reply[]> {
  const dir = join(out, "replies");
  const replies: Record<string, Reply[]> = {};
  const owed: string[] = [];
  for (const v of receipt.voters) {
    const capy = join(dir, bareModel(v) + ".capy.jsonl");
    const api = join(dir, bareModel(v) + ".jsonl");
    if (existsSync(api) && existsSync(capy)) throw new PanelError("E_PANEL_ITEMS", v + " answered on its API route, so its Capy-subagent replies in " + capy + " are refused; a voter that answered is never asked again");
    if (existsSync(capy))
      replies[v] = readJsonl(capy).map((r) => ({ label: String(r.label), voter: v, route: "capy-subagent", status: null, stop: null, text: typeof r.text === "string" ? r.text : "", ...(r.refused === true ? { refused: true } : {}), cache_key: "", micros: null }));
    else if (existsSync(api)) replies[v] = readJsonl(api) as Reply[];
    else owed.push(v);
  }
  if (owed.length) throw new PanelError("E_PANEL_ROUTE_FALLBACK", "no replies yet from " + owed.join(", ") + "\n" + fallbackLines(out, owed));
  return replies;
}

/** A run directory that stopped (a cap stop, a refused lease, a settle failure) or already holds a verdict is never scored again. */
function scorable(out: string): void {
  const stopped = join(out, "stopped.json");
  if (existsSync(stopped)) throw new PanelError("E_PANEL_ITEMS", out + " stopped with " + JSON.parse(readFileSync(stopped, "utf8")).code + "; a stopped run is never finished another way or scored, so a new run needs a new line item and directory");
  const result = join(out, "result.json");
  if (existsSync(result) && JSON.parse(readFileSync(result, "utf8")).verdict !== undefined) throw new PanelError("E_PANEL_ITEMS", out + " already holds a verdict; a run is scored once, never again to change it");
}

function finish(out: string, receipt: PanelReceipt, io: Io, spend?: object): number {
  scorable(out);
  if (!existsSync(receipt.judge_labels.path) || sha256(readFileSync(receipt.judge_labels.path)) !== receipt.judge_labels.sha256) throw new PanelError("E_PANEL_ITEMS", receipt.judge_labels.path + " is missing or changed since the receipt was written");
  const judge = JSON.parse(readFileSync(receipt.judge_labels.path, "utf8"));
  let result: PanelResult;
  try {
    result = scorePanel(receipt, readReplies(out, receipt), judge);
  } catch (e) {
    if (e instanceof PanelError) throw e;
    throw new PanelError("E_PANEL_ITEMS", e instanceof Error ? e.message : String(e));
  }
  const block = judgeCheckBlock(result, receipt);
  const prior = existsSync(join(out, "result.json")) ? JSON.parse(readFileSync(join(out, "result.json"), "utf8")) : null;
  writeFileSync(join(out, "result.json"), JSON.stringify({ ...result, spend: spend ?? prior?.spend ?? null }, null, 2) + "\n");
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
  const flags = flagsOf(rest, spec.allowed);
  if (typeof flags === "string") {
    report(io, "E_USAGE", flags);
    return 2;
  }
  const missing = spec.required.filter((f) => !flags.get(f));
  if (missing.length) {
    report(io, "E_USAGE", "panel " + cmd + " needs " + missing.join(" and "));
    return 2;
  }
  const out = resolve(flags.get("--out")!);
  try {
    if (cmd === "score") return finish(out, readReceipt(out), io);
    if (existsSync(out) && readdirSync(out).length) {
      report(io, "E_USAGE", out + " is not empty; every panel run writes a new directory, so a stopped run never resumes into the same output");
      return 2;
    }
    const maxTokens = Number(flags.get("--max-tokens") ?? 8000);
    const concurrency = Number(flags.get("--concurrency") ?? 8);
    const frozen = flags.get("--frozen") ?? null;
    if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0 || !Number.isSafeInteger(concurrency) || concurrency <= 0) {
      report(io, "E_USAGE", "--max-tokens and --concurrency take positive whole numbers");
      return 2;
    }
    if (frozen !== null && !/^\d{4}-\d{2}-\d{2}$/.test(frozen)) {
      report(io, "E_USAGE", "--frozen takes the plan's freeze date as YYYY-MM-DD");
      return 2;
    }
    const manifest = loadManifest(resolve(flags.get("--items")!));
    const labelsPath = resolve(flags.get("--labels")!);
    const judgeLabels = loadJudgeLabels(labelsPath, manifest.manifest);
    const packets: PacketSet = buildPackets({ judge: flags.get("--judge")!, manifest: manifest.manifest, manifestSha: manifest.sha256, rubric: readFileSync(resolve(flags.get("--rubric")!), "utf8"), judgeLabels: { path: labelsPath, sha256: judgeLabels.sha256 }, effort: flags.get("--effort") ?? "medium", maxTokens, frozen });
    writePackets(out, packets);
    if (cmd === "packets") {
      io.out("Wrote the blind packet set for " + packets.receipt.voters.join(", ") + " to " + out + ".\n" + fallbackLines(out, packets.receipt.voters));
      return 0;
    }
    const local = openLocalLedger(ledgerPath(flags.get("--ledger"), env));
    let live;
    try {
      live = await runLive({ out, packets, record: recordPath(flags.get("--record"), env).path, local, item: flags.get("--item")!, run_id: "panel-" + basename(out), cacheDir: flags.get("--cache") ? resolve(flags.get("--cache")!) : null, env, concurrency, requireAdmission: deps.requireAdmission ?? rigAdmission({ proof: "direct" }), ...(deps.fetch ? { fetch: deps.fetch } : {}), warn: (code, m) => io.err(code + " " + m) });
    } finally {
      local.close();
    }
    if (!live.ok) {
      writeFileSync(join(out, "stopped.json"), JSON.stringify({ code: live.code, message: live.message }, null, 2) + "\n");
      report(io, live.code, live.message);
      return live.exit;
    }
    writeReplies(out, live.replies);
    const spend = { ...live.spend, spent: usd(live.spend.spent_micros), unknown: usd(live.spend.unknown_micros) };
    writeFileSync(join(out, "result.json"), JSON.stringify({ spend }, null, 2) + "\n");
    io.out("Spend on " + live.spend.item + ": " + spend.spent + " settled, " + spend.unknown + " unknown, from the metered journal.");
    if (live.failedRoutes.length) {
      for (const v of live.failedRoutes) renameSync(join(out, "replies", bareModel(v) + ".jsonl"), join(out, "replies", bareModel(v) + ".api-failed.jsonl"));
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
