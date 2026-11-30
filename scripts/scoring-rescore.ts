// Copyright (c) 2026 Garry Tan. MIT License.
// GST-3226's done line (workbench plan section 3.3): re-score the last two judged results from their stored judge outputs
// with the shared scoring modules and show the numbers are byte-identical. Keyless and offline: every judge call is
// answered from the run's own kept replies by request digest, and a request with no kept reply stops the script, so it
// can never send a paid call. The stored outputs stay in the Captain drive exports named in gst-3226-rescore-targets.json;
// nothing from them is committed.
//
// For one /cso judge directory (requests/, replies/, calls.jsonl, journal*.ndjson, judged.jsonl) and its sessions.jsonl:
// 1. every kept request re-hashes to its file name (attempt 1, or a retry's #attempt2 digest);
// 2. every judged row is rebuilt twice, through passes A and B in the lane's order: once with the lane's own client, and
//    once with a client whose answer text and refused/truncated reading come from src/adapters/judge.ts judgeAnswer and
//    src/scoring/stop.ts replyStop; the lane's parsers now read JSON through src/scoring/reply-json.ts. Pass A's prompt is
//    rebuilt from the session; pass B's (which needs the audited tree, not exported) is the one kept attempt-1 request
//    that names the unit's advisory and each counted finding in order, and its reply is still found by digest. Both
//    rebuilds, put in judged.jsonl's row order, must equal it byte for byte, and every sent call must be used. row_order
//    says whether that order is the sessions' own or a resumed run's (a resumed run appends the rows it finishes last);
// 3. the judge spend from src/scoring/journal-spend.ts over the run's journals must equal the micros calls.jsonl recorded;
// 4. the shared lastJson must read every kept reply exactly as the frozen autoplan-audit and product-value copies do.
// The proof covers the stops the kept replies hold: both targets' replies all stopped naturally, so their refused and
// truncated readings are compared only there; tests/scoring/stop.test.ts compares them on refusal, filter and cap bodies.
// When the lane rebuild already differs, the shared rebuild is skipped and the differences print.
// Scores (scores.jsonl) are not rebuilt: scoring reads judged.jsonl and the audited trees, and the trees were not exported.
// Usage: bun scripts/scoring-rescore.ts --target <id> --judge <dir> --sessions <file>   (exit 1 on any difference)
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { judgeAnswer, JUDGE_ROUTE } from "../src/adapters/judge.ts";
import type { Provider } from "../src/runner/pricing/prices.ts";
import { journalSpend } from "../src/scoring/journal-spend.ts";
import { lastJson } from "../src/scoring/reply-json.ts";
import { replyStop } from "../src/scoring/stop.ts";
import { lastJson as autoplanLastJson } from "../lanes/autoplan-audit/judge.ts";
import { lastJson as productValueLastJson } from "../lanes/product-value/judge.ts";
import { askParsed, judgeRoutes, routeClients, type JudgeClient, type Transport } from "../lanes/outcome-skills/cso/judge/client.ts";
import { passAPacket } from "../lanes/outcome-skills/cso/judge/packets.ts";
import { parsePassA, parsePassB } from "../lanes/outcome-skills/cso/judge/schema.ts";
import { loadCsoPrereg } from "../lanes/outcome-skills/cso/prereg.ts";
import { scoringRules } from "../lanes/outcome-skills/cso/score/outcomes.ts";
import { scoredText } from "../lanes/outcome-skills/cso/score/text.ts";
import type { SessionRecord } from "../lanes/outcome-skills/cso/types.ts";

const TARGETS = join(import.meta.dir, "gst-3226-rescore-targets.json");
const ROUTE = "fallback-opus-particle";
const PROXY_FIELDS: Record<Provider, Record<string, unknown>> = { openai: { service_tier: "default" }, anthropic: { inference_geo: "global" }, openrouter: { usage: { include: true } } };
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const digestOf = (provider: Provider, body: unknown, attempt: number) => sha(provider + JUDGE_ROUTE[provider] + JSON.stringify(body) + (attempt > 1 ? "#attempt" + attempt : ""));
const providerOf = (body: any): Provider => (Array.isArray(body?.input) ? "openai" : typeof body?.model === "string" && body.model.startsWith("claude") ? "anthropic" : "openrouter");
const promptOf = (body: any): string => (Array.isArray(body?.input) ? body.input[0].content : body.messages[0].content);

export async function main(argv: string[]): Promise<number> {
  const arg = (k: string) => { const i = argv.indexOf(k); if (i < 0 || !argv[i + 1]) throw new Error("E_USAGE scoring-rescore: " + k + " is required"); return argv[i + 1]!; };
  const id = arg("--target"), dir = arg("--judge"), sessionsFile = arg("--sessions");
  const target = (JSON.parse(readFileSync(TARGETS, "utf8")).targets as any[]).find((t) => t.id === id) ?? (() => { throw new Error("E_USAGE scoring-rescore: no target " + id + " in " + TARGETS); })();
  return run(target, dir, sessionsFile);
}

/** The proof for one target ({ id, cso_plan, expect }) over its judge directory and sessions file; 0 when byte-identical. */
export async function run(target: { id: string; cso_plan: string; expect?: Record<string, unknown> }, dir: string, sessionsFile: string): Promise<number> {
  const diffs: string[] = [];
  const p = loadCsoPrereg(undefined, { ...process.env, CSO_PLAN: target.cso_plan });
  const route = judgeRoutes(p).find((r) => r.route === ROUTE)!;

  const requests = new Map<string, any>();
  let rehashed = 0;
  for (const f of readdirSync(join(dir, "requests"))) {
    const d = f.slice(0, -5), body = JSON.parse(readFileSync(join(dir, "requests", f), "utf8")), prov = providerOf(body);
    requests.set(d, body);
    if (d === digestOf(prov, body, 1) || d === digestOf(prov, body, 2)) rehashed++;
    else diffs.push("request " + d + " does not re-hash to its name");
  }
  const calls = readFileSync(join(dir, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const sends: string[] = calls.filter((c) => c.event === "send").map((c) => c.digest);
  const repeated = [...new Set(sends.filter((d, i) => sends.indexOf(d) !== i))];
  if (repeated.length) diffs.push(repeated.length + " send digest(s) appear more than once in calls.jsonl, so a kept reply could stand for two calls: " + repeated.slice(0, 3).join(", "));

  let last: { provider: Provider; body: unknown } | null = null;
  const served = new Set<string>();
  const transport: Transport = async ({ provider, route: r, body: asked, attempt = 1 }) => {
    const body = { ...asked, ...PROXY_FIELDS[provider] };
    const d = sha(provider + r + JSON.stringify(body) + (attempt > 1 ? "#attempt" + attempt : ""));
    const f = join(dir, "replies", d + ".json");
    if (!existsSync(f)) throw new Error("E_USAGE scoring-rescore: no kept reply for request " + d + "; nothing is sent");
    served.add(d);
    last = { provider, body: JSON.parse(readFileSync(f, "utf8")) };
    return { status: 200, body: last.body };
  };
  const lane = routeClients(route, p, transport).judge;
  const shared: JudgeClient = {
    model: lane.model, role: lane.role,
    async ask(prompt, attempt) {
      await lane.ask(prompt, attempt);
      const { provider, body } = last!;
      const s = replyStop(provider, body);
      return { text: judgeAnswer(provider, body), refused: s.refused, truncated: s.truncated };
    },
  };
  const framing = (p.judge as any).gold_labellers.find((g: any) => g.model === lane.model)?.framing;
  const unframe = (t: string) => (framing && t.startsWith("This is " + framing + ".\n\n") ? t.slice(("This is " + framing + ".\n\n").length) : t);

  const sessions = readFileSync(sessionsFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as SessionRecord);
  const firstK = scoringRules(p).first_k;
  const passB = new Map<number, string>();
  const rebuild = async (client: JudgeClient, findPassB: boolean): Promise<string[]> => {
    const lines: string[] = [];
    for (const [i, s] of sessions.entries()) {
      if (s.end === "gap" || !route.cells.includes(s.model)) continue;
      const head = { unit: s.unit, arm: s.arm, model: s.model, stage: s.stage, route: route.route };
      const st = scoredText(s, p);
      if (st.empty) { lines.push(JSON.stringify({ ...head, judged: null, refused: false, over_cap: false })); continue; }
      const a = await askParsed(client, passAPacket(st.text), parsePassA);
      if ("gap" in a) { lines.push(JSON.stringify({ ...head, judged: { findings: { gap: a.gap }, labels: null }, refused: a.refused, over_cap: false })); continue; }
      const counted = a.value.slice(0, firstK);
      if (!counted.length) { lines.push(JSON.stringify({ ...head, judged: { findings: a.value, labels: [] }, refused: false, over_cap: false })); continue; }
      if (findPassB) {
        const ghsa = s.unit.slice(s.unit.indexOf("-ghsa-") + 1);
        const found = [...requests].filter(([d, body]) => {
          const t = unframe(promptOf(body));
          return d === digestOf(providerOf(body), body, 1) && t.startsWith("You label findings") && t.toLowerCase().includes(ghsa) && counted.every((f, k) => t.includes("Finding " + (k + 1) + ": " + f.text + "\n"));
        });
        if (found.length !== 1) { diffs.push(found.length + " kept pass B requests fit " + head.unit + " " + head.model); break; }
        passB.set(i, unframe(promptOf(found[0]![1])));
      }
      const b = await askParsed(client, passB.get(i)!, (t) => parsePassB(t, counted.length));
      lines.push(JSON.stringify({ ...head, judged: { findings: a.value, labels: "gap" in b ? { gap: b.gap } : b.value }, refused: "gap" in b && b.refused, over_cap: false }));
    }
    return lines;
  };
  const keyOf = (l: string) => { const r = JSON.parse(l); return [r.unit, r.arm, r.model, r.stage].join(" "); };
  const inStoredOrder = (lines: string[]): string => {
    const byKey = new Map(lines.map((l) => [keyOf(l), l]));
    return storedLines.map((l) => byKey.get(keyOf(l)) ?? "").map((l) => l + "\n").join("") + (byKey.size === storedLines.length ? "" : "extra rows\n");
  };

  const stored = readFileSync(join(dir, "judged.jsonl"), "utf8");
  const storedLines = stored.split("\n").filter(Boolean);
  const laneLines = await rebuild(lane, true);
  const order = laneLines.map(keyOf).join("\n") === storedLines.map(keyOf).join("\n") ? "sessions" : "resumed";
  const viaLane = inStoredOrder(laneLines);
  const unused = sends.filter((d) => !served.has(d));
  if (unused.length) diffs.push(unused.length + " sent calls not used by the rebuild");
  const viaShared = diffs.length ? "" : inStoredOrder(await rebuild(shared, false));
  if (viaLane !== stored) diffs.push("lane rebuild differs from judged.jsonl");
  if (viaShared !== stored && viaShared !== "") diffs.push("shared rebuild differs from judged.jsonl");

  const journals = readdirSync(dir).filter((f) => /^journal.*\.ndjson$/.test(f)).sort();
  const spend = journals.map((f) => journalSpend(join(dir, f)));
  const measured = Math.round(spend.reduce((t, s) => t + s.measured_usd, 0) * 1e6), unknown = spend.reduce((t, s) => t + s.unknown_count, 0);
  const recorded = calls.filter((c) => c.event === "reply").reduce((t, c) => t + (c.micros ?? 0), 0);
  if (measured !== recorded) diffs.push("journal spend " + measured + " micros differs from calls.jsonl's " + recorded);

  let readers = 0;
  const stops: Record<string, number> = {};
  for (const f of readdirSync(join(dir, "replies"))) {
    const body = JSON.parse(readFileSync(join(dir, "replies", f), "utf8")), prov = providerOf(requests.get(f.slice(0, -5)) ?? body);
    const text = judgeAnswer(prov, body), s = replyStop(prov, body);
    stops[s.stop.class] = (stops[s.stop.class] ?? 0) + 1;
    const want = JSON.stringify(lastJson(text));
    if (want === JSON.stringify(autoplanLastJson(text)) && want === JSON.stringify(productValueLastJson(text))) readers++;
    else diffs.push("lastJson copies disagree on reply " + f);
  }

  const result = {
    target: target.id, row_order: order, requests: requests.size, rehashed, sends: sends.length, rows: stored.split("\n").filter(Boolean).length,
    judged_sha256: sha(stored), lane_rebuild_sha256: sha(viaLane), shared_rebuild_sha256: sha(viaShared),
    journals: journals.length, measured_micros: measured, unknown_calls: unknown, calls_micros: recorded, replies_read: readers, stop_classes: stops,
  };
  for (const [k, v] of Object.entries(target.expect ?? {})) if (JSON.stringify((result as any)[k]) !== JSON.stringify(v)) diffs.push(k + " is " + JSON.stringify((result as any)[k]) + ", expected " + JSON.stringify(v));
  console.log(JSON.stringify(result, null, 1));
  for (const d of diffs) console.log("DIFF " + d);
  console.log(diffs.length ? "RESCORE: DIFFERS (" + diffs.length + ")" : "RESCORE: BYTE-IDENTICAL");
  return diffs.length ? 1 : 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
