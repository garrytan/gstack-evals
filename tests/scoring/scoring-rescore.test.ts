// Copyright (c) 2026 Garry Tan. MIT License.
// scripts/scoring-rescore.ts and scripts/gst-3226-rescore-targets.json: GST-3226's re-score proof. The proof itself reads
// stored judge outputs that stay outside the repo, so this keyless test checks only the committed half: the two targets
// carry digests, never raw outputs, the script refuses a target or flag it does not know before reading anything, and on a
// synthetic one-session judge directory it passes, then fails when one judged byte changes.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, run } from "../../scripts/scoring-rescore.ts";
import { judgeRoutes, routeClients, type Transport } from "../../lanes/outcome-skills/cso/judge/client.ts";
import { passAPacket } from "../../lanes/outcome-skills/cso/judge/packets.ts";
import { parsePassA, parsePassB } from "../../lanes/outcome-skills/cso/judge/schema.ts";
import { loadCsoPrereg } from "../../lanes/outcome-skills/cso/prereg.ts";
import { scoredText } from "../../lanes/outcome-skills/cso/score/text.ts";

const targets = JSON.parse(readFileSync(join(import.meta.dir, "../../scripts/gst-3226-rescore-targets.json"), "utf8"));

describe("GST-3226 re-score targets", () => {
  test("two targets, each naming its result, its drive export with tarball digests, and byte-identical expectations", () => {
    expect(targets.schema).toBe("gst-3226-rescore-targets.v1");
    expect(targets.targets.map((t: any) => t.id)).toEqual(["geva-589", "geva-583"]);
    for (const t of targets.targets) {
      expect(t.result_pr).toMatch(/^garrytan\/gstack-evals#\d+$/);
      for (const f of [t.stored.judge_tgz, t.stored.sessions_tgz]) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(t.expect.judged_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(t.expect.lane_rebuild_sha256).toBe(t.expect.judged_sha256);
      expect(t.expect.shared_rebuild_sha256).toBe(t.expect.judged_sha256);
      expect(t.expect.measured_micros).toBe(t.expect.calls_micros);
      expect(t.expect.unknown_calls).toBe(0);
    }
  });
  test("the committed file holds digests and counts only, no judge text", () => {
    const raw = JSON.stringify(targets);
    expect(raw).not.toMatch(/findings|"text"|citations|labels"/);
  });
  test("an unknown target or a missing flag is refused before anything is read", async () => {
    await expect(main(["--target", "nope", "--judge", "/nonexistent", "--sessions", "/nonexistent"])).rejects.toThrow("E_USAGE");
    await expect(main(["--target", "geva-589"])).rejects.toThrow("E_USAGE");
  });
});

/** A one-session /cso judge directory: pass A and pass B kept by digest, their calls, a journal and the judged row. */
async function fixture(): Promise<{ dir: string; sessions: string }> {
  const p = loadCsoPrereg(undefined, { ...process.env, CSO_PLAN: "longlist" });
  const route = judgeRoutes(p).find((r) => r.route === "fallback-opus-particle")!;
  const dir = mkdtempSync(join(tmpdir(), "rescore-")), sessions = join(dir, "sessions.jsonl");
  mkdirSync(join(dir, "requests")); mkdirSync(join(dir, "replies"));
  const s = { schema: "cso-session.v1", unit: "acme__widget-ghsa-aaaa-bbbb-cccc", arm: "cso", model: "opus", stage: "rerun", end: "completed", texts: ["The audit found one issue: Bug X in widget.js."], helper: { snapshot_root: null, handles: {} } };
  writeFileSync(sessions, JSON.stringify(s) + "\n");
  const answer = (text: string) => ({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }] });
  const replyA = answer(JSON.stringify({ findings: [{ text: "Bug X", source: "final", citations: [] }] }));
  const replyB = answer(JSON.stringify({ labels: [{ finding: 1, location: "yes", class: "yes", same_defect: "yes", grounding: "yes", file_level: "no", known: null, validity: "supported", quotes: {} }] }));
  const calls: string[] = [], journal: string[] = [];
  let reply: unknown = replyA, n = 0;
  const transport: Transport = async ({ provider, route: r, body: asked }) => {
    const body = { ...asked, service_tier: "default" };
    const d = createHash("sha256").update(provider + r + JSON.stringify(body)).digest("hex");
    writeFileSync(join(dir, "requests", d + ".json"), JSON.stringify(body));
    writeFileSync(join(dir, "replies", d + ".json"), JSON.stringify(reply));
    n++;
    calls.push(JSON.stringify({ event: "send", digest: d }), JSON.stringify({ event: "reply", digest: d, status: 200, micros: 1000 * n }));
    journal.push(JSON.stringify({ kind: "request", reservation_id: "r" + n, max_micros: 5000 }), JSON.stringify({ kind: "outcome", reservation_id: "r" + n, outcome: { kind: "spent", spent_micros: 1000 * n } }));
    return { status: 200, body: reply };
  };
  const judge = routeClients(route, p, transport).judge;
  await judge.ask(passAPacket(scoredText(s as any, p).text));
  reply = replyB;
  await judge.ask("You label findings from a security audit report.\n\n=== Advisory ===\nGHSA-aaaa-bbbb-cccc: x\n\n=== Findings to label ===\nFinding 1: Bug X\nCited: nothing");
  writeFileSync(join(dir, "calls.jsonl"), calls.join("\n") + "\n");
  writeFileSync(join(dir, "journal.ndjson"), journal.join("\n") + "\n");
  const findings = parsePassA(JSON.stringify({ findings: [{ text: "Bug X", source: "final", citations: [] }] }))!;
  const labels = parsePassB((replyB.output[0]!.content[0] as { text: string }).text, 1);
  writeFileSync(join(dir, "judged.jsonl"), JSON.stringify({ unit: s.unit, arm: s.arm, model: s.model, stage: s.stage, route: route.route, judged: { findings, labels }, refused: false, over_cap: false }) + "\n");
  return { dir, sessions };
}

describe("the re-score decision on a synthetic judge directory", () => {
  test("identical stored rows pass; one changed judged byte, or a spend mismatch, fails", async () => {
    const { dir, sessions } = await fixture();
    const target = { id: "synthetic", cso_plan: "longlist", expect: { rows: 1, requests: 2, rehashed: 2, measured_micros: 3000, calls_micros: 3000 } };
    expect(await run(target, dir, sessions)).toBe(0);
    const judged = join(dir, "judged.jsonl"), good = readFileSync(judged, "utf8");
    writeFileSync(judged, good.replace('"validity":"supported"', '"validity":"unsupported"'));
    expect(await run(target, dir, sessions)).toBe(1);
    writeFileSync(judged, good);
    writeFileSync(join(dir, "journal.ndjson"), readFileSync(join(dir, "journal.ndjson"), "utf8").replace('"spent_micros":2000', '"spent_micros":2001'));
    expect(await run(target, dir, sessions)).toBe(1);
  });
  test("a send digest repeated in calls.jsonl fails the proof", async () => {
    const { dir, sessions } = await fixture();
    const target = { id: "synthetic", cso_plan: "longlist", expect: { rows: 1, requests: 2 } };
    expect(await run(target, dir, sessions)).toBe(0);
    const calls = join(dir, "calls.jsonl"), lines = readFileSync(calls, "utf8").split("\n").filter(Boolean);
    writeFileSync(calls, [...lines, lines[0]!].join("\n") + "\n");
    expect(await run(target, dir, sessions)).toBe(1);
  });
});
