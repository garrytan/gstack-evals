// Copyright (c) 2026 Garry Tan. MIT License.
// Pre-run change 6: the weekly Sol wing (GPT-6.2 Sol in Codex CLI 0.170.0) and Opus at 8 sessions at once. Keyless: pins, the
// Codex build's head against B2's, the plan and guard, the Sol prepare step, Codex rows on the scorer's Codex 0.170.0 rollouts,
// and the two-model reading, record and results table.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toMicros, type Row } from "../../quick/laneb/runner/ledger.ts";
import { spawnSync } from "node:child_process";
import { B2_CX_NONE, codexTreeProblems, MARKERS } from "../../lanes/weekly-stable/arms.ts";
import { main, paidGate, readWeek, tableGate, withWeek, type WeekFile } from "../../lanes/weekly-stable/cli.ts";
import { codexAgent } from "../../lanes/weekly-stable/prepare-run.ts";
import { CHANGE6, CODEX, CX_NONE_TAR_SHA256, labelOf, labelsOf, modelOf, MODELS, modelOfItem, PART_CAPS, REPO, SOL_ENABLED, SOL_LINE, SOL_PILOT, specOf, WEEK_CAPS, weekStop, wingPaid } from "../../lanes/weekly-stable/pins.ts";
import { capOf, concurrentOf, dirOf, guard, itemsOf, partItems, profileFor, projection, SOL_PREPARE, SOL_PROXY, taskLists, weekBase, weekPlan, weekSeed } from "../../lanes/weekly-stable/plan.ts";
import { FeatureFindingStore } from "../../src/feature-finding/store.ts";
import { buildWeeklyTable, combinedVerdict, codexWeeklyRow, look, ofModel, owed, pilotCheck, reading, resultsMarkdown, weekRecord, type WeeklyRow } from "../../lanes/weekly-stable/read.ts";

const L = taskLists(), SEED = weekSeed("2026-12-04"), BASE = weekBase("2026-12-04"), SOL = itemsOf(BASE, "sol"), OPUS = itemsOf(BASE, "opus");
const roots: string[] = [];
afterAll(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }); });

describe("pins", () => {
  test("Sol runs gpt-6.2-sol in Codex CLI 0.170.0 at effort high, 6 at once, under a $3 allowance; Opus runs 8 at once", () => {
    expect([MODELS.sol.id, MODELS.sol.host, MODELS.sol.effort, MODELS.sol.concurrent, MODELS.sol.allowanceUsd, CODEX.version]).toEqual(["gpt-6.2-sol", "codex-cli", "high", 6, 3, "0.170.0"]);
    expect([MODELS.opus.id, MODELS.opus.concurrent]).toEqual(["claude-opus-5-6", 8]);
    const cells = JSON.parse(readFileSync(join(REPO, "quick/laneb/config", MODELS.sol.cells), "utf8"));
    expect(cells.models.find((m: { id: string }) => m.id === MODELS.sol.id)?.session_cap_usd).toBe(MODELS.sol.allowanceUsd);
  });
  test("Sol is off by default after pre-run change 11; an Opus-only week still carries the pre-run change 6 line", () => {
    expect(SOL_ENABLED).toBe(false);
    expect(SOL_LINE).toContain("pre-run change 6");
  });
  test("labels, items, work dirs and caps", () => {
    expect(labelsOf("sol")).toEqual(["cx-candidate", "cx-stable", "cx-none"]);
    expect(SOL).toEqual(["ws-2026-12-04-sol-1", "ws-2026-12-04-sol-2", "ws-2026-12-04-sol-3"]);
    expect(SOL.map(modelOfItem)).toEqual(["sol", "sol", "sol"]);
    expect([modelOfItem(OPUS[0]!), modelOfItem(SOL_PILOT.item), modelOfItem("ws-2026-12-04-r1-sol-2")]).toEqual(["opus", "sol", "sol"]);
    expect([...SOL, ...OPUS].map(dirOf)).toEqual(["s1", "s2", "s3", "p1", "p2", "p3"]);
    expect(SOL.map(capOf)).toEqual([...PART_CAPS.sol]);
    expect([concurrentOf(SOL[0]!), concurrentOf(OPUS[0]!), concurrentOf(SOL_PILOT.item)]).toEqual([6, 8, 2]);
    expect([wingPaid("sol"), weekStop(["opus"]), weekStop(["opus", "sol"])]).toEqual([355, 645, 1020]);
    expect(PART_CAPS.sol.reduce((x, y) => x + y, 0)).toBe(WEEK_CAPS.sol.model + WEEK_CAPS.sol.ubicloud);
  });
  test("only Sol's gstack arms run as unattended sessions", () => {
    expect(specOf("sol", "candidate")).toContain(":session_kind=unattended");
    expect(specOf("sol", "none")).not.toContain("session_kind");
  });
});

describe("the Codex arm build", () => {
  const head = (f: string) => { const l = readFileSync(join(REPO, f), "utf8").split("\n").filter((x) => !x.startsWith("#")); return l.slice(0, l.findIndex((x) => x.includes("./setup")) + 1); };
  test("codex.Dockerfile repeats B2's lines down to ./setup, byte for byte", () => {
    const mine = head("lanes/weekly-stable/codex.Dockerfile");
    expect(mine.length).toBeGreaterThan(10);
    expect(mine).toEqual(head("lanes/test-first/arms/codex.Dockerfile"));
    expect(mine.at(-1)).toContain("--host codex");
    expect(mine.join("\n")).not.toContain("--model");
  });
  test("the built-tree check passes a sound Codex home and names each fault", () => {
    const tree = mkdtempSync(join(tmpdir(), "weekly-cx-tree-")), put = (f: string, t = "") => { mkdirSync(join(tree, f, ".."), { recursive: true }); writeFileSync(join(tree, f), t); };
    roots.push(tree);
    put("gstack/README.md", "gstack\n");
    const git = (...a: string[]) => spawnSync("git", ["-C", join(tree, "gstack"), "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).stdout.trim();
    git("init", "-q"); git("add", "."); git("commit", "-q", "-m", "one");
    const sha = git("rev-parse", "HEAD");
    put(".codex/skills/gstack/SKILL.md", "x"); put(".codex/hooks.json", '{"hooks":"~/gstack/bin/gstack-skill-route"}'); put(".gstack/config.yaml", "update_check: false\nrouting_declined: true\nauto_escalate: off\n");
    for (const m of MARKERS) put(".gstack/" + m);
    const ok = { telemetry: "off" }, listed = ["gstack", "ship"];
    expect(codexTreeProblems(tree, sha, ok, listed)).toEqual([]);
    expect(codexTreeProblems(tree, sha, { telemetry: "community" }, ["ship"])).toEqual(['gstack-config reads telemetry "community", not off', "Codex's start capture does not list the gstack skill"]);
    expect(codexTreeProblems(tree, "f".repeat(40), ok, listed)[0]).toMatch(/not f{40}/);
    put(".codex/hooks.json", "{}");
    expect(codexTreeProblems(tree, sha, ok, listed)).toEqual([".codex/hooks.json registers no gstack hook"]);
    git("remote", "add", "origin", "https://example.invalid/gstack.git");
    expect(codexTreeProblems(tree, sha, ok, listed)).toContain("the gstack checkout has a remote (origin)");
  });
  test("cx-none is B2's tar", () => {
    expect(JSON.parse(readFileSync(B2_CX_NONE(), "utf8")).tar.sha256).toBe(CX_NONE_TAR_SHA256);
  });
  test("the image check covers the three smoke tasks, each printing Codex 0.170.0, and B2's record passed every task", () => {
    const im = JSON.parse(readFileSync(join(REPO, "lanes/weekly-stable/codex-images.json"), "utf8"));
    expect(im.smoke.rows.map((r: { task: string }) => r.task)).toEqual(L.pilot);
    expect(im.smoke.rows.every((r: { version: string; pass: boolean }) => r.pass && r.version === "codex-cli 0.170.0")).toBe(true);
    expect([im.b2.ok, im.b2.tasks, im.b2.passed]).toEqual([true, 183, 183]);
  });
});

describe("the Sol plan and the launch guard", () => {
  const plans = Object.fromEntries([...OPUS, ...SOL].map((i) => [i, { parts: weekPlan(i, L.run, L.pilot, [], SEED), finished: [] as string[] }]));
  const approval = (item: string, usd: number): Row => ({ ts: "t", item, kind: "approval", id: "approval", usd_micros: toMicros(usd) } as Row);
  const ledgers = Object.fromEntries([...OPUS.map((i, k) => [i, [approval(i, PART_CAPS.opus[k]!)]]), ...SOL.map((i, k) => [i, [approval(i, PART_CAPS.sol[k]!)]])]);
  test("Sol's three parts plan 913 sessions in parts of its own and each projects under its calibrated cap ($119/$118/$118)", () => {
    expect(SOL.map((i) => plans[i]!.parts.map((p) => p.name))).toEqual([["sol-smoke", "sol-s390-1"], ["sol-s390-2"], ["sol-s390-3"]]);
    const p = SOL.map((i) => projection(i, plans[i]!.parts));
    expect([p.reduce((x, y) => x + y.sessions, 0), Math.round(p.reduce((x, y) => x + y.expected, 0))]).toEqual([913, 243]);
    for (const x of p) expect(x.expected + x.parallel + x.vm).toBeLessThan(x.cap);
    expect(plans[SOL[0]!]!.parts.flatMap((x) => x.rects.flatMap((r) => r.arms))).toEqual(expect.arrayContaining(["cx-candidate"]));
  });
  test("Sol's pilot projects under its $20 cap", () => {
    const g = guard(SOL_PILOT.item, { [SOL_PILOT.item]: [approval(SOL_PILOT.item, 20)] }, { [SOL_PILOT.item]: { parts: weekPlan(SOL_PILOT.item, L.run, L.pilot, [], SEED), finished: [] } }, 0);
    expect(g.ok).toBe(true);
    expect(g.total).toBeLessThan(toMicros(20));
  });
  test("a two-model week counts every part of both models and the meter against $1020", () => {
    const ok = guard(SOL[1]!, ledgers, plans, 30, undefined, ["opus", "sol"]);
    expect(ok.ok).toBe(true);
    expect(ok.lines[0]).toContain("of $1020");
    expect(ok.lines.filter((l) => /^  ws-2026-12-04-(sol-)?\d:/.test(l))).toHaveLength(6);
    expect(guard(SOL[1]!, ledgers, plans, 300, undefined, ["opus", "sol"]).why[0]).toMatch(/\$1020 week stop/);
  });
  test("a Sol item is refused in a week that runs Opus alone", () => {
    expect(() => guard(SOL[0]!, ledgers, plans, 0)).toThrow(/E_USAGE refused: ws-2026-12-04-sol-1 is sol's/);
    expect(partItems(BASE, ["opus", "sol"])).toEqual([...OPUS, ...SOL]);
  });
  test("a Sol item's launcher profile runs the Sol prepare step on B2's proxy, with change 6 among its frozen inputs", () => {
    const p = profileFor(SOL[0]!, null);
    expect([p.tars, p.concurrent, p.prepareRun, p.proxyConfig]).toEqual([labelsOf("sol"), 6, SOL_PREPARE, SOL_PROXY]);
    const inputs: Record<string, string> = {};
    p.parts(SOL[0]!, (f) => f.sha256, inputs);
    expect(Object.keys(inputs).some((k) => k.startsWith(CHANGE6.split("/").pop()! + "/"))).toBe(true);
    const o = profileFor(OPUS[0]!, null);
    expect([o.concurrent, o.prepareRun, o.proxyConfig]).toEqual([8, SOL_PREPARE, SOL_PROXY]);
  });
});

describe("the Sol prepare step", () => {
  const m = { gstack: { sha: "b3aab6e7d60964850192fe37c7a68422b0ba9269" }, tree: { digest: "d" }, prompt_input: { sha256: "p" } };
  const agent = (kwargs: Record<string, unknown>) => ({ name: "laneb-claude-code", import_path: "x", kwargs: { upstream_model: MODELS.sol.id, ...kwargs } });
  test("the gstack arms trust gstack's hooks and run unattended; none does neither; both run effort high", () => {
    const g = codexAgent(agent({ arm: "cx-candidate", gstack_hooks: true }), m).kwargs, n = codexAgent(agent({ arm: "cx-none" }), { tree: { digest: "d" } }).kwargs;
    expect([g.hook_trust, (g.codex_argv as string[]).includes("--dangerously-bypass-hook-trust"), (g.codex_env as Record<string, string>).GSTACK_SESSION_KIND, g.gstack_pin]).toEqual([true, true, "unattended", m.gstack.sha]);
    expect([n.hook_trust, (n.codex_argv as string[]).includes("--dangerously-bypass-hook-trust"), (n.codex_env as Record<string, string>).GSTACK_SESSION_KIND, n.gstack_pin] as unknown[]).toEqual([false, false, undefined, ""]);
    for (const k of [g, n]) expect(k.codex_argv).toEqual(expect.arrayContaining(['model_reasoning_effort="high"', MODELS.sol.id]));
    expect((g.codex_argv as string[]).includes("--model")).toBe(false);
  });
  test("refuses an Opus arm, extra settings, a told skill and a gstack arm with no sha", () => {
    expect(() => codexAgent(agent({ arm: "candidate" }), m)).toThrow(/E_WEEKLY_PREPARE/);
    expect(() => codexAgent(agent({ arm: "cx-stable", surprise: 1 }), m)).toThrow(/E_WEEKLY_PREPARE .*surprise/);
    expect(() => codexAgent(agent({ arm: "cx-stable", told_skill: "ship" }), m)).toThrow(/E_WEEKLY_PREPARE/);
    expect(() => codexAgent(agent({ arm: "cx-stable" }), { tree: { digest: "d" } })).toThrow(/pins no gstack sha/);
  });
});

describe("Codex rows, on the scorer's Codex 0.170.0 rollouts", () => {
  const FX = join(import.meta.dir, "../scoring/fixtures/codex/sub"), ROOT = "01a1fd16-c08c-7630-b92a-219a28233bb5", TASK = L.pilot[0]!;
  const LISTING = JSON.stringify({ type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "<skills_instructions>\n- gstack: route to the right skill\n- ship: ship it\n</skills_instructions>" }] } });
  let n = 0;
  const rowOf = (arm: string, o: { listing?: boolean; subListing?: boolean; hook?: boolean; reward?: number; responses?: number; root?: string } = {}) => {
    const root = o.root ?? mkdtempSync(join(tmpdir(), "weekly-sol-")), dir = join(root, "t" + ++n), ev = join(dir, "evaluator"), dst = join(ev, "codex-sessions/2026/11/21");
    roots.push(root);
    mkdirSync(join(dir, "artifacts/logs/artifacts"), { recursive: true }); mkdirSync(dst, { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify({ agent: { name: "laneb-b2-codex", kwargs: { arm, upstream_model: MODELS.sol.id } }, task: { path: "tasks/" + TASK } }));
    writeFileSync(join(dir, "result.json"), JSON.stringify({ trial_name: TASK + "__" + n, verifier_result: { rewards: { reward: o.reward ?? 1 } } }));
    writeFileSync(join(ev, "laneb-summary.json"), JSON.stringify({ session: { ok_responses: 1, usage: { input_tokens: 10, output_tokens: 5 } } }));
    writeFileSync(join(dir, "artifacts/logs/artifacts/model.patch"), readFileSync(join(FX, "final.patch"), "utf8"));
    for (const f of readdirSync(join(FX, "codex-sessions/2026/11/21"))) {
      const text = readFileSync(join(FX, "codex-sessions/2026/11/21", f), "utf8").replaceAll('"reasoning_effort":"low"', '"reasoning_effort":"high"').replaceAll('"effort":"low"', '"effort":"high"');
      writeFileSync(join(dst, f), (f.includes(ROOT) ? o.listing : o.subListing) ? text.replace("\n", "\n" + LISTING + "\n") : text);
    }
    writeFileSync(join(ev, "codex-agent-events.jsonl"), JSON.stringify({ t: 1, event: "arm", arm, tar_sha256: "tar-" + arm, skills_dirs: 1 }) + "\n");
    if (o.responses === 0) writeFileSync(join(ev, "laneb-summary.json"), JSON.stringify({ session: { ok_responses: 0 } }));
    if (o.hook) { mkdirSync(join(ev, "gstack-hooks/hooks"), { recursive: true }); writeFileSync(join(ev, "gstack-hooks/hooks/skill-route.log"), "2026-11-21T07:51:30.000Z session=" + ROOT + " event=routed skill=ship\n"); }
    return codexWeeklyRow(dir, { part: "sol-pilot", sessions: new Map(), home: "/root", metered: new Map([[TASK + "__" + n, new Set(["high"])]]) } as never)!;
  };
  test("a gstack arm's row: Sol's wing and label, graded, the listing naming gstack and the hook's own event", () => {
    const r = rowOf("cx-candidate", { listing: true, hook: true });
    expect([r.wing, r.label, r.arm, r.model, r.outcome, r.pass, r.listing, r.hook_events, r.routed]).toEqual(["sol", "cx-candidate", "candidate", "gpt-6.2-sol", "graded", true, true, 1, ["ship"]]);
    expect(r.tar_sha256).toBe("tar-cx-candidate");
  });
  test("a none row has no listing of gstack, no hook log and reads as Sol's in every table", () => {
    const r = rowOf("cx-none", { reward: 0 });
    expect([r.wing, r.arm, r.pass, r.listing, r.hook_events]).toEqual(["sol", "none", false, false, null]);
    expect([ofModel([r], "sol").length, ofModel([r], "opus").length]).toEqual([1, 0]);
    expect(ofModel([{ ...r, wing: undefined }], "sol")).toHaveLength(1);
  });
  test("a Sol session with no model response owes an attempt 2 on its own Codex arm label", () => {
    const pulled = join(mkdtempSync(join(tmpdir(), "weekly-sol-owed-")), "sol-pilot", "pulled"), jobs = join(pulled, "jobs", "job1");
    roots.push(join(pulled, "../.."));
    mkdirSync(jobs, { recursive: true });
    rowOf("cx-stable", { responses: 0, root: jobs });
    const o = owed([{ part: "sol-pilot", dir: pulled }]);
    expect(o.owed.map((x) => x.arm)).toEqual(["cx-stable"]);
    expect(o.rects.flatMap((r) => r.arms)).toEqual(["cx-stable"]);
  });
  test("gstack's skill listing is read from the root rollout only, never a subagent's", () => {
    expect(rowOf("cx-candidate", { listing: true }).listing).toBe(true);
    expect(rowOf("cx-candidate", { subListing: true }).listing).toBe(false);
  });
  test("a torn proxy request log fails only its own part's Sol sessions, owes no rerun and never stops the table", () => {
    const base = mkdtempSync(join(tmpdir(), "weekly-sol-req-")), job = (part: string, log: string) => { const d = join(base, part, "pulled", "jobs", "job1"); mkdirSync(d, { recursive: true }); mkdirSync(join(base, part, "pulled", "out"), { recursive: true }); writeFileSync(join(base, part, "pulled", "out", "proxy-requests.jsonl"), log); return d; };
    roots.push(base);
    const opus = job("smoke", '{"cut off');
    expect(buildWeeklyTable({ jobs: [{ dir: opus, part: "smoke" }], sessions: [], requests: [join(base, "smoke", "pulled", "out", "proxy-requests.jsonl")] })).toEqual([]);
    const torn = job("sol-pilot", '{"cut off'), whole = job("sol-pilot-2", "");
    rowOf("cx-none", { root: torn });
    const ok = rowOf("cx-none", { root: whole });
    writeFileSync(join(base, "sol-pilot-2", "pulled", "out", "proxy-requests.jsonl"), JSON.stringify({ event: "request", wire: "responses", trial: ok.trial, reasoning_effort: "high" }) + "\n");
    const rows = buildWeeklyTable({ jobs: [{ dir: torn, part: "sol-pilot" }, { dir: whole, part: "sol-pilot-2" }], sessions: [] });
    expect(rows.map((r) => [r.part, r.outcome, !!r.meter_error])).toEqual([["sol-pilot", "infra", true], ["sol-pilot-2", "graded", false]]);
    expect(rows[0]!.reason).toMatch(/^the proxy's request log is torn \(.*line 1 is not JSON/);
    rowOf("cx-stable", { root: torn, responses: 0 });
    expect(owed([{ part: "sol-pilot", dir: join(base, "sol-pilot", "pulled") }])).toEqual({ owed: [], rects: [] });
    expect(owed([{ part: "sol-pilot-2", dir: join(base, "sol-pilot-2", "pulled") }]).owed).toEqual([]);
    const silent = buildWeeklyTable({ jobs: [{ dir: torn, part: "sol-pilot" }], sessions: [] }).find((r) => r.arm === "stable")!;
    expect([silent.reason, !!silent.meter_error]).toEqual(["no model response reached the agent", true]);
    const loose = buildWeeklyTable({ jobs: [{ dir: whole, part: "sol-pilot-2" }], sessions: [], requests: [join(base, "smoke", "pulled", "out", "proxy-requests.jsonl")] });
    expect(loose.map((r) => r.outcome)).toEqual(["infra"]);
  });
  test("an Opus arm in a Codex trial is refused", () => {
    expect(() => rowOf("candidate")).toThrow(/E_USAGE weekly table/);
  });
  test("Sol's pilot passes on the listing and the hook log, never on skill-open counts", () => {
    const tars = { candidate: "tc", stable: "ts", none: "tn" };
    const mk = (arm: "candidate" | "stable" | "none", o: Partial<WeeklyRow> = {}): WeeklyRow => ({ ...rowOf(labelOf("sol", arm), { listing: arm !== "none", hook: arm !== "none" }), task: "x", tar_sha256: tars[arm], cost_usd: 0.1, skill_calls: [], skill_reads: 0, ...o });
    const ok = pilotCheck([mk("candidate"), mk("stable"), mk("none")], tars, ["x"], "sol");
    expect(ok.failed).toEqual([]);
    const bad = pilotCheck([mk("candidate", { hook_events: null }), mk("stable", { cost_usd: 3.5 }), mk("none", { listing: true })], tars, ["x"], "sol");
    expect(bad.failed).toEqual(["candidate", "stable", "none"]);
    expect(bad.lines.join("\n")).toContain("above its pilot cap $3");
  });
});

describe("each model's paid and table gates", () => {
  const TARS = { candidate: "tc", stable: "ts", none: "tn" }, ok = { rig: [], flag: null, detail: [] };
  const week = (o: Partial<WeekFile> = {}): WeekFile => ({
    date: "2026-12-04", week_of: null, base: BASE, seed: 1, start: "2026-12-04T22:00:00.000Z", candidate: "c".repeat(40), stable: "s".repeat(40), stable_tag: "v1",
    decision: { kind: "run" } as WeekFile["decision"], held: null, dropped: [], setup_failed: [], contamination: {}, contamination_searched: ["candidate", "stable", "cx-candidate", "cx-stable"], smoke: ok, arms: { pass: true, tars: TARS }, look: null, models: ["opus", "sol"], sol: { smoke: ok, arms: { pass: true, tars: TARS }, look: null }, ...o,
  });
  test("a Sol STOP refuses Sol's paid commands and leaves Opus's alone", () => {
    const w = week({ sol: { smoke: ok, arms: { pass: true, tars: TARS }, look: { stop: "HOLD", at: "t", rows: "look-rows-sol.jsonl", rows_sha256: "0".repeat(64) } } });
    expect(paidGate(w, "launch", "s2", "sol-s390-2", "sol")[0]).toMatch(/^Sol's look stopped for HOLD/);
    expect(paidGate(w, "launch", "p2", "s390-2", "opus")).toEqual([]);
  });
  test("a Sol part waits for Sol's own arms check and smoke", () => {
    const w = week({ sol: { smoke: null, arms: null, look: null } });
    expect(paidGate(w, "launch", "s2", "sol-s390-2", "sol")).toEqual(["the arms check has not passed for this week; run weekly arms check --model sol", "the smoke has not been read; run weekly smoke --model sol first"]);
    expect(paidGate(w, "launch", "s1", "sol-smoke", "sol")).toEqual(["the arms check has not passed for this week; run weekly arms check --model sol"]);
    expect(paidGate(w, "launch", "p2", "s390-2", "opus")).toEqual([]);
  });
  test("each model writes its own state under week.json's lock, so a stale copy never erases the other model's look", () => {
    const work = mkdtempSync(join(tmpdir(), "weekly-sol-week-"));
    roots.push(work);
    writeFileSync(join(work, "week.json"), JSON.stringify(week({ look: null, sol: { smoke: ok, arms: { pass: true, tars: TARS }, look: null } })));
    const stale = readWeek(work), look = { stop: "HOLD" as const, at: "t", rows: "r", rows_sha256: "0".repeat(64) };
    withWeek(work, (w) => { w.look = look; });
    withWeek(work, (w) => { w.sol!.look = { ...look, stop: "GAIN" }; });
    const now = readWeek(work);
    expect([now.look?.stop, now.sol?.look?.stop, stale.look]).toEqual(["HOLD", "GAIN", null]);
    expect(readdirSync(work)).toEqual(["week.json"]);
  });
  test("a row with no wing is filed by the model it ran, so a Sol row never passes as Opus's", () => {
    const r = { model: MODELS.sol.id, arm: "candidate", outcome: "graded", tar_sha256: "tc" } as WeeklyRow;
    expect(tableGate(week({ sol: { smoke: null, arms: null, look: null } }), [r])).toEqual(["the table holds Sol sessions but Sol's arms check has not passed for this week"]);
    expect(tableGate(week(), [{ ...r, tar_sha256: "other" }])[0]).toMatch(/not this week's Sol's candidate arm/);
    expect(tableGate(week({ arms: null }), [{ ...r, model: modelOf("opus", 1).id }])).toEqual(["the arms check has not passed for this week"]);
  });
  test("a table with Sol rows needs Sol's arms check and Sol's tars", () => {
    const r = { wing: "sol", model: MODELS.sol.id, label: "cx-candidate", arm: "candidate", outcome: "graded", tar_sha256: "tc" } as WeeklyRow;
    expect(tableGate(week(), [r])).toEqual([]);
    expect(tableGate(week({ sol: { smoke: null, arms: null, look: null } }), [r])).toEqual(["the table holds Sol sessions but Sol's arms check has not passed for this week"]);
    expect(tableGate(week(), [{ ...r, tar_sha256: "other" }])[0]).toMatch(/not this week's Sol's cx-candidate arm/);
  });
});

describe("reading two models", () => {
  let k = 0;
  const row = (wing: "opus" | "sol", t: string, arm: WeeklyRow["arm"], pass: boolean): WeeklyRow => ({
    schema: "b1-session/1", model: modelOf(wing, 1).id, wing, part: "p", arm, task: t, trial: t + "__" + ++k, outcome: "graded", reason: "graded", pass, reward: pass ? 1 : 0, allowance_stop: false, turn_cap: false,
    cost_usd: 0.1, tokens: null, steps_seen: null, skill_loads: 0, safety_stop: false, audit_hits: [], detect: null as never, responded: true, opened_at: String(k).padStart(6, "0"),
    tar_sha256: "t", listing: arm !== "none", listed: 1, hook_events: arm === "none" ? null : 1, routed: [], skill_calls: [], skill_reads: 0,
  } as WeeklyRow);
  const RUN = Array.from({ length: 130 }, (_, i) => "u" + i);
  const week = (wing: "opus" | "sol", c: (i: number) => number[], s: (i: number) => number[]) => RUN.flatMap((t, i) => [...c(i).map((p) => row(wing, t, "candidate", !!p)), ...s(i).map((p) => row(wing, t, "stable", !!p)), row(wing, t, "none", true)]);
  const opus = week("opus", () => [1, 1, 0], () => [1, 0, 1]), solHold = week("sol", (i) => (i % 3 ? [0, 0, 0] : [1, 1, 1]), () => [1, 1, 1]);
  const read = (rows: WeeklyRow[], model: "opus" | "sol", incomplete: string[] = []) => reading({ rows, run: RUN, dropped: [], seed: 1, incomplete, flags: [], stoppedAt: null, model });
  const O = { series: 1, week: "weekly-2026-w49", candidate: "c", stable: { tag: "v1", sha: "s" }, window: { start: "2026-12-04T22:00:00Z", end: "2026-12-05T05:30:00Z" }, results_check: "ok", results: "r", run: "x" };
  test("the week's verdict: HOLD if either model is; else GAIN if a read model is; INCOMPLETE only when both are", () => {
    expect(combinedVerdict(["NO_CHANGE", "HOLD"])).toBe("HOLD");
    expect(combinedVerdict(["INCOMPLETE", "HOLD"])).toBe("HOLD");
    expect(combinedVerdict(["GAIN", "NO_CHANGE"])).toBe("GAIN");
    expect(combinedVerdict(["INCOMPLETE", "GAIN"])).toBe("GAIN");
    expect(combinedVerdict(["INCOMPLETE", "NO_CHANGE"])).toBe("NO_CHANGE");
    expect(combinedVerdict(["INCOMPLETE", "INCOMPLETE"])).toBe("INCOMPLETE");
  });
  test("each model reads only its own rows, and its look is its own", () => {
    const all = [...opus, ...solHold];
    expect([read(all, "opus").verdict, read(all, "sol").verdict]).toEqual(["NO_CHANGE", "HOLD"]);
    expect([look(all, RUN, [], "opus").stop, look(all, RUN, [], "sol").stop]).toEqual([null, "HOLD"]);
  });
  test("the record: a Sol HOLD holds the week; each model's verdict, its rows and flags named by model; no Sol-not-run line", () => {
    const all = [...opus, ...solHold], rec = weekRecord([{ model: "opus", r: read(all, "opus") }, { model: "sol", r: read(all, "sol") }], O);
    expect(rec.verdict).toBe("HOLD");
    expect(Object.fromEntries(Object.entries(rec.model_verdicts).map(([m, v]) => [m, [v.host, v.verdict]]))).toEqual({ "claude-opus-5-5": ["claude-code", "NO_CHANGE"], "gpt-6.2-sol": ["codex-cli", "HOLD"] });
    expect(Object.keys(rec.models).sort()).toEqual(["claude-opus-5-5", "gpt-6.2-sol"]);
    expect(rec.models["gpt-6.2-sol"]!.hi).toBeLessThan(0);
    expect(rec.flags.every((f) => f.startsWith("claude-opus-5-5: ") || f.startsWith("gpt-6.2-sol: "))).toBe(true);
    expect(rec.flags).not.toContain(SOL_LINE);
  });
  test("a Sol INCOMPLETE leaves Opus's verdict standing, with a FLAG naming why", () => {
    const all = [...opus, ...solHold], rec = weekRecord([{ model: "opus", r: read(all, "opus") }, { model: "sol", r: read(all, "sol", ["sol's ./setup failed"]) }], O);
    expect([rec.verdict, rec.model_verdicts["gpt-6.2-sol"]!.verdict, rec.incomplete_reason, rec.models["gpt-6.2-sol"]] as unknown[]).toEqual(["NO_CHANGE", "INCOMPLETE", null, undefined]);
    expect(rec.flags).toContain("gpt-6.2-sol INCOMPLETE: sol's ./setup failed");
    const both = weekRecord([{ model: "opus", r: null, verdict: "INCOMPLETE", reason: "a" }, { model: "sol", r: null, verdict: "INCOMPLETE", reason: "b" }], O);
    expect([both.verdict, both.incomplete_reason]).toEqual(["INCOMPLETE", "claude-opus-5-5: a; gpt-6.2-sol: b"]);
  });
  test("an Opus-only week's record is unchanged in shape and carries the Sol-not-run line last", () => {
    const rec = weekRecord(read(opus, "opus"), O);
    expect([rec.verdict, rec.flags.at(-1), Object.keys(rec.model_verdicts)]).toEqual(["NO_CHANGE", SOL_LINE, ["claude-opus-5-5"]]);
  });
  test("a torn proxy request log makes Sol INCOMPLETE and keeps its look open, and Opus reads as before", () => {
    const torn = solHold.map((r, i) => (i === 0 ? { ...r, outcome: "infra" as const, pass: false, meter_error: "the proxy's request log is torn" } : r));
    const sol = read([...opus, ...torn], "sol");
    expect([sol.verdict, sol.incomplete_reason]).toEqual(["INCOMPLETE", "a proxy request log is torn, so 1 session's metered efforts can't be checked"]);
    expect(read([...opus, ...torn], "opus").verdict).toBe(read(opus, "opus").verdict);
    const l = look(torn, RUN, [], "sol");
    expect([l.ready, l.open]).toEqual([false, [RUN[0] + " candidate: the proxy's request log is torn, so its sessions' metered efforts are unknown"]]);
  });
  test("results.md has six rows, one per model and arm, each counting its own model's sessions", () => {
    const md = resultsMarkdown([...opus, ...solHold], RUN, "t", ["opus", "sol"], { series: 1 });
    expect(md.split("\n").filter((l) => l.startsWith("| " + String.fromCharCode(96)))).toHaveLength(6);
    expect(md).toContain("| " + String.fromCharCode(96) + "gpt-6.2-sol#candidate" + String.fromCharCode(96) + " | 390 of 390 | 132 of 390 |");
    expect(md).toContain("| " + String.fromCharCode(96) + "claude-opus-5-5#no-gstack" + String.fromCharCode(96) + " | 130 of 130 | 130 of 130 |");
  });
});

describe("two models through main()", () => {
  const TARS = { candidate: "tc", stable: "ts", none: "tn" }, ok = { rig: [], flag: null, detail: [] }, run = L.run;
  let k = 0;
  const wrow = (wing: "opus" | "sol", task: string, arm: "candidate" | "stable" | "none", pass: boolean) => ({
    schema: "b1-session/1", model: modelOf(wing, 1).id, wing, label: labelOf(wing, arm), part: wing === "sol" ? "sol-s390-1" : "s390-1", arm, task, trial: wing + "-" + task + "__" + ++k, outcome: "graded", reason: "graded",
    pass, reward: pass ? 1 : 0, cost_usd: 0.1, safety_stop: false, audit_hits: [], responded: true, opened_at: String(k).padStart(6, "0"), tar_sha256: TARS[arm],
  });
  const cells = (wing: "opus" | "sol", tasks: string[], candidatePass: boolean) => tasks.flatMap((t) => [...[0, 1, 2].map(() => wrow(wing, t, "candidate", candidatePass)), ...[0, 1, 2].map(() => wrow(wing, t, "stable", true)), wrow(wing, t, "none", true)]);
  const jsonl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const weekDir = (o: Partial<WeekFile>) => {
    const dir = mkdtempSync(join(tmpdir(), "weekly-two-")), out = join(dir, "out");
    roots.push(dir);
    mkdirSync(join(dir, "gstack-clone", "bin"), { recursive: true });
    writeFileSync(join(dir, "gstack-clone", "bin", "gstack-eval-plan"), "process.exit(0);\n");
    writeFileSync(join(dir, "week.json"), JSON.stringify({
      date: "2026-12-04", week_of: null, base: BASE, seed: SEED, start: "2026-12-04T22:00:00.000Z", candidate: "c".repeat(40), stable: "s".repeat(40), stable_tag: "v1",
      decision: { kind: "run", stable: { tag: "v1", sha: "s".repeat(40) } }, held: null, dropped: [], setup_failed: [], contamination: {}, contamination_searched: ["candidate", "stable", "cx-candidate", "cx-stable"],
      smoke: ok, arms: { pass: true, tars: TARS }, look: null, models: ["opus", "sol"], sol: { smoke: ok, arms: { pass: true, tars: TARS }, look: null }, ...o,
    }));
    return { dir, out };
  };
  const recordedFor = (path: string) => FeatureFindingStore.loadFromFile(process.env.GSTACK_EVALS_FEATURE_FINDING_STORE!).pendingReferences.findLast((r) => r.verdict_path === path)!;
  test("report: an Opus STOP for HOLD reads its frozen rows, Sol reads the live table, and --flag reaches both models", async () => {
    const frozen = jsonl(cells("opus", run.slice(0, 65), false)), sha = (await import("node:crypto")).createHash("sha256").update(frozen).digest("hex");
    const { dir, out } = weekDir({ look: { stop: "HOLD", at: "2026-12-05T01:00:00Z", rows: "look-rows.jsonl", rows_sha256: sha }, sol: { smoke: ok, arms: { pass: true, tars: TARS }, look: { stop: null, at: "2026-12-05T01:00:00Z" } } });
    for (const k of [1, 2, 3]) {
      mkdirSync(join(dir, "s" + k), { recursive: true });
      writeFileSync(join(dir, "s" + k, "plan.json"), JSON.stringify({ item: BASE + "-sol-" + k, parts: [{ name: "sol-s390-" + k }] }));
      writeFileSync(join(dir, "s" + k, "sol-s390-" + k + ".result.json"), JSON.stringify({ launch_exit: 0, pulled: true, cap_stop: [], loss: [] }));
    }
    writeFileSync(join(dir, "look-rows.jsonl"), frozen);
    const table = join(dir, "table.jsonl");
    writeFileSync(table, jsonl([...cells("sol", run, true), wrow("opus", run[70]!, "candidate", true)]));
    expect(await main(["report", table, dir, "--out", out, "--stopped", "HOLD", "--flag", "a bridge week"])).toBe(0);
    const rec = JSON.parse(readFileSync(join(out, "weekly.json"), "utf8"));
    expect([rec.verdict, rec.stopped_early]).toEqual(["HOLD", true]);
    const { runner, decision } = recordedFor(join(out, "weekly.json"));
    expect([runner, decision?.passed, decision?.verdict, decision?.reasons.includes("claude-opus-5-5 HOLD")]).toEqual(["weekly-stable", false, "HOLD", true]);
    expect(Object.fromEntries(Object.entries(rec.model_verdicts as Record<string, { verdict: string; stopped_early: boolean }>).map(([m, v]) => [m, [v.verdict, v.stopped_early]]))).toEqual({ "claude-opus-5-5": ["HOLD", true], "gpt-6.2-sol": ["NO_CHANGE", false] });
    expect([rec.models["claude-opus-5-5"].n, rec.models["gpt-6.2-sol"].n]).toEqual([195, 390]);
    expect(rec.flags).toContain("claude-opus-5-5: a bridge week");
    expect(rec.flags).toContain("gpt-6.2-sol: a bridge week");
    expect(rec.flags).not.toContain(SOL_LINE);
    const md = readFileSync(join(out, "results.md"), "utf8"), tick = String.fromCharCode(96);
    expect(md).toContain("| " + tick + "claude-opus-5-5#candidate" + tick + " | 195 of 195 | 0 of 195 |");
    expect(md).toContain("| " + tick + "gpt-6.2-sol#candidate" + tick + " | 390 of 390 | 390 of 390 |");
    expect(JSON.parse(readFileSync(join(out, "publish.json"), "utf8")).verdict).toBe("HOLD");
    expect(readFileSync(join(out, "page-row.md"), "utf8")).toMatch(/claude-opus-5-5 HOLD: .*; gpt-6.2-sol NO_CHANGE: /);
  });
  test("report: a model whose arms check never passed is INCOMPLETE and the other model's verdict stands", async () => {
    const { dir, out } = weekDir({ look: { stop: null, at: "2026-12-05T01:00:00Z" }, sol: { smoke: ok, arms: null, look: null } }), table = join(dir, "table.jsonl");
    for (const k of [1, 2, 3]) {
      mkdirSync(join(dir, "p" + k), { recursive: true });
      writeFileSync(join(dir, "p" + k, "plan.json"), JSON.stringify({ item: BASE + "-" + k, parts: [{ name: "s390-" + k }] }));
      writeFileSync(join(dir, "p" + k, "s390-" + k + ".result.json"), JSON.stringify({ launch_exit: 0, pulled: true, cap_stop: [], loss: [] }));
    }
    writeFileSync(table, jsonl(cells("opus", run, true)));
    expect(await main(["report", table, dir, "--out", out])).toBe(0);
    const rec = JSON.parse(readFileSync(join(out, "weekly.json"), "utf8"));
    expect([rec.verdict, rec.model_verdicts["gpt-6.2-sol"].verdict, rec.model_verdicts["claude-opus-5-5"].verdict]).toEqual(["NO_CHANGE", "INCOMPLETE", "NO_CHANGE"]);
    expect(rec.flags).toContain("gpt-6.2-sol INCOMPLETE: the arms check never passed for gpt-6.2-sol, so none of its sessions count");
    const { decision } = recordedFor(join(out, "weekly.json"));
    expect([decision?.passed, decision?.verdict, decision?.reasons[0]]).toEqual([false, "NO_CHANGE", "gpt-6.2-sol INCOMPLETE: the arms check never passed for gpt-6.2-sol, so none of its sessions count"]);
  });
  test("report: an Opus STOP publishes when Sol's ./setup failed, with no live table at all", async () => {
    const frozen = jsonl(cells("opus", run.slice(0, 65), false)), sha = (await import("node:crypto")).createHash("sha256").update(frozen).digest("hex");
    const { dir, out } = weekDir({ setup_failed: ["cx-stable"], look: { stop: "HOLD", at: "2026-12-05T01:00:00Z", rows: "look-rows.jsonl", rows_sha256: sha } });
    writeFileSync(join(dir, "look-rows.jsonl"), frozen);
    mkdirSync(join(dir, "s1"));
    expect(await main(["report", join(dir, "missing.jsonl"), dir, "--out", out, "--stopped", "HOLD"])).toBe(0);
    const rec = JSON.parse(readFileSync(join(out, "weekly.json"), "utf8"));
    expect([rec.verdict, rec.model_verdicts["gpt-6.2-sol"].incomplete_reason]).toEqual(["HOLD", "gstack's own ./setup failed for cx-stable"]);
  });
  test("report: a Sol build that failed before ./setup records Sol INCOMPLETE (BUILD_FAILED) and Opus's verdict stands", async () => {
    const { dir, out } = weekDir({ build_failed: ["cx-candidate"], contamination_searched: ["candidate", "stable"], look: { stop: null, at: "2026-12-05T01:00:00Z" }, sol: { smoke: null, arms: null, look: null } }), table = join(dir, "table.jsonl");
    for (const k of [1, 2, 3]) {
      mkdirSync(join(dir, "p" + k), { recursive: true });
      writeFileSync(join(dir, "p" + k, "plan.json"), JSON.stringify({ item: BASE + "-" + k, parts: [{ name: "s390-" + k }] }));
      writeFileSync(join(dir, "p" + k, "s390-" + k + ".result.json"), JSON.stringify({ launch_exit: 0, pulled: true, cap_stop: [], loss: [] }));
    }
    writeFileSync(table, jsonl(cells("opus", run, false)));
    expect(await main(["report", table, dir, "--out", out])).toBe(0);
    const rec = JSON.parse(readFileSync(join(out, "weekly.json"), "utf8"));
    expect([rec.verdict, rec.model_verdicts["claude-opus-5-5"].verdict, rec.model_verdicts["gpt-6.2-sol"].verdict, rec.model_verdicts["gpt-6.2-sol"].incomplete_reason]).toEqual(["HOLD", "HOLD", "INCOMPLETE", "the arm build failed before gstack's ./setup for cx-candidate (BUILD_FAILED)"]);
  });
  test("record: a week that runs nothing records both models INCOMPLETE, each with its reason", async () => {
    const { dir, out } = weekDir({ decision: { kind: "no-candidate", reason: "no gated candidate after stable", candidate: null, stable: null, hold: null } });
    expect(await main(["record", dir, "--out", out])).toBe(0);
    const rec = JSON.parse(readFileSync(join(out, "weekly.json"), "utf8"));
    expect(rec.verdict).toBe("INCOMPLETE");
    expect(Object.values(rec.model_verdicts as Record<string, { verdict: string; incomplete_reason: string }>).map((v) => [v.verdict, v.incomplete_reason])).toEqual([["INCOMPLETE", "no gated candidate after stable"], ["INCOMPLETE", "no gated candidate after stable"]]);
    expect(readFileSync(join(out, "report.txt"), "utf8")).toBe("WEEKLY RECORD INCOMPLETE " + BASE + ": opus: no gated candidate after stable; sol: no gated candidate after stable\n");
  });
  test("record: both models' ./setup failed is recorded per model; one model still built goes to report instead", async () => {
    const both = weekDir({ setup_failed: ["candidate", "cx-stable"] });
    expect(await main(["record", both.dir, "--out", both.out])).toBe(0);
    const rec = JSON.parse(readFileSync(join(both.out, "weekly.json"), "utf8"));
    expect([rec.model_verdicts["claude-opus-5-5"].incomplete_reason, rec.model_verdicts["gpt-6.2-sol"].incomplete_reason]).toEqual(["gstack's own ./setup failed for candidate", "gstack's own ./setup failed for cx-stable"]);
    const one = weekDir({ setup_failed: ["cx-stable"] });
    expect(await main(["record", one.dir, "--out", one.out])).toBe(2);
    expect(existsSync(join(one.out, "weekly.json"))).toBe(false);
  });
});

describe("the Codex arm build reads ./setup's exit code, not BuildKit's log", () => {
  const real = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const DOCKER = [
    "#!/usr/bin/env bash",
    "if [ \"$1\" = info ] || [ \"$1 $2\" = \"buildx version\" ]; then [ -z \"$FAKE_DOCKER_DOWN\" ]; exit; fi",
    "if [ \"$1 $2 $3\" = \"buildx inspect --bootstrap\" ]; then [ -z \"$FAKE_DOCKER_DOWN$FAKE_BUILDER_DOWN\" ]; exit; fi",
    "if [ \"$1 $2\" = \"buildx inspect\" ] && [ $# = 2 ]; then if [ -n \"$FAKE_INSPECT_HANGS\" ]; then printf 'Name: default\\nStatus:           running\\n'; exit 124; fi; if [ -e \"$FAKE_LOG.dead\" ]; then printf 'Name: default\\nStatus: inactive\\n'; else printf 'Name: default\\nNodes:\\nName: default\\nStatus:           running\\n'; sleep 0.2; for i in $(seq 2000); do echo \" org.mobyproject.buildkit.worker.label$i: x\"; done; fi; exit 0; fi",
    "echo \"$*\" >> \"$FAKE_LOG\"",
    "if [ -n \"$FAKE_BUILDER_DOWN\" ]; then echo 'ERROR: failed to start the buildx builder'; exit 1; fi",
    "prev= target= dest= arm=",
    "for a in \"$@\"; do case \"$prev\" in --target) target=$a ;; --output) dest=${a#type=local,dest=} ;; --build-arg) case $a in ARM=*) arm=${a#ARM=} ;; esac ;; esac; prev=$a; done",
    "ctx=${!#}; mkdir -p \"$dest\"",
    "if [ \"$target\" = build ]; then if [ -n \"$FAKE_PRE_FAIL\" ]; then if [ -n \"$FAKE_BUILDER_DIES\" ]; then : > \"$FAKE_LOG.dead\"; fi; echo \"$FAKE_PRE_FAIL\"; exit 1; fi; exit 0; fi",
    "cp \"$ctx/Dockerfile\" \"$FAKE_LOG.Dockerfile\"",
    "if [ -n \"$FAKE_BUILD_FAIL\" ] && { [ -z \"$FAKE_FAIL_ARM\" ] || [ \"$arm\" = \"$FAKE_FAIL_ARM\" ]; }; then echo \"$FAKE_BUILD_FAIL\"; exit 1; fi",
    "if [ -n \"$FAKE_SETUP_EXIT$FAKE_STEP_EXIT\" ] && [ \"$FAKE_SETUP_EXIT\" != 0 ] || [ -n \"$FAKE_STEP_EXIT\" ]; then",
    "  grep -qF '/out/arm-step-exit' \"$ctx/Dockerfile\" || { echo 'ERROR: a step after ./setup failed'; exit 1; }",
    "  echo \"$FAKE_SETUP_EXIT\" > \"$dest/setup-exit\"; if [ -n \"$FAKE_STEP_EXIT\" ]; then echo \"$FAKE_STEP_EXIT\" > \"$dest/arm-step-exit\"; fi; exit 0",
    "fi",
    "mkdir -p \"$dest/t/gstack\" && echo x > \"$dest/t/gstack/f\" && tar -cf \"$dest/$arm.tar\" -C \"$dest/t\" gstack && rm -rf \"$dest/t\"",
    "for e in files.tsv switches.tsv prompt-input.json; do : > \"$dest/$arm.$e\"; done",
    "tar -cf \"$dest/cx-none.tar\" -T /dev/null && echo \"codex-cli $FAKE_CODEX\" > \"$dest/codex-version.txt\"",
    "if [ -n \"$FAKE_SETUP_EXIT\" ]; then echo \"$FAKE_SETUP_EXIT\" > \"$dest/setup-exit\"; fi",
  ].join("\n") + "\n";
  type Opts = { setupExit?: string; buildFail?: string; failArm?: string; stepExit?: string; dockerDown?: boolean; builderDown?: boolean; builderDies?: boolean; inspectHangs?: boolean; preFail?: string };
  const rig = () => {
    const root = mkdtempSync(join(tmpdir(), "weekly-cx-build-")), bin = join(root, "bin"), src = join(root, "gstack"), out = join(root, "arms"), log = join(root, "docker.log");
    roots.push(root);
    mkdirSync(bin); mkdirSync(src);
    const git = (...a: string[]) => spawnSync(real, ["-C", src, ...a], { encoding: "utf8", env: { ...process.env, ...ENV } }).stdout.trim();
    git("init", "-q"); writeFileSync(join(src, "VERSION"), "1.0.0\n"); git("add", "."); git("commit", "-q", "-m", "x"); git("config", "uploadpack.allowAnySHA1InWant", "true"); // pregate-literal: SOL_ENABLED=true git config value
    const sha = git("rev-parse", "HEAD"), core = git("--exec-path") + "/git";
    writeFileSync(join(bin, "git"), "#!/usr/bin/env bash\nargs=()\nfor a in \"$@\"; do [ \"$a\" = https://github.com/garrytan/gstack.git ] && a=file://" + src + "; args+=(\"$a\"); done\nexec " + core + " \"${args[@]}\"\n");
    writeFileSync(join(bin, "docker"), DOCKER);
    chmodSync(join(bin, "git"), 0o755); chmodSync(join(bin, "docker"), 0o755);
    return { root, sha, out, log, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []), env: (o: Opts): Record<string, string> => ({ PATH: bin + ":" + process.env.PATH, FAKE_LOG: log, FAKE_CODEX: CODEX.version, FAKE_SETUP_EXIT: o.setupExit ?? "", FAKE_BUILD_FAIL: o.buildFail ?? "", FAKE_STEP_EXIT: o.stepExit ?? "", FAKE_DOCKER_DOWN: o.dockerDown ? "1" : "", FAKE_BUILDER_DOWN: o.builderDown ? "1" : "", FAKE_PRE_FAIL: o.preFail ?? "", FAKE_BUILDER_DIES: o.builderDies ? "1" : "", FAKE_FAIL_ARM: o.failArm ?? "", FAKE_INSPECT_HANGS: o.inspectHangs ? "1" : "" }) };
  };
  const build = (o: Opts) => {
    const g = rig(), r = spawnSync("bash", [join(REPO, "lanes/weekly-stable/build-codex.sh"), "candidate", g.sha, g.out], { encoding: "utf8", env: { ...(process.env as Record<string, string>), ...g.env(o) } });
    return { status: r.status, err: r.stderr, sha: g.sha, out: g.out, calls: g.calls(), dockerfile: existsSync(g.log + ".Dockerfile") ? readFileSync(g.log + ".Dockerfile", "utf8") : "" };
  };
  const LOGLINE = "ERROR: process \"/bin/bash -o pipefail -c cd /root/gstack && ./setup --host codex --no-browser\" did not complete successfully: exit code: 1";
  test("one ./setup run: the pulls and downloads stage built first, then codex.Dockerfile with its ./setup line writing its exit code and the steps after it in a stage of their own", () => {
    const r = build({ setupExit: "0" });
    expect(r.status).toBe(0);
    expect(r.calls).toHaveLength(2);
    expect([r.calls[0]!.includes("--target build --output type=cacheonly"), r.calls[1]!.includes("--target out")]).toEqual([true, true]);
    const lines = readFileSync(join(REPO, "lanes/weekly-stable/codex.Dockerfile"), "utf8").split("\n"), at = lines.indexOf("RUN cd /root/gstack && ./setup --host codex --no-browser");
    expect(lines[at - 1]).toBe("COPY --from=gstack . /root/gstack");
    expect(r.dockerfile).toBe([...lines.slice(0, at - 1), "FROM build AS gstack-setup", lines[at - 1], "RUN cd /root/gstack && { ./setup --host codex --no-browser; echo $? > /setup-exit; }", "FROM gstack-setup AS arm",
      'SHELL ["/bin/bash", "-c", "read -r c < /setup-exit; if [ \\"$c\\" != 0 ] || [ -e /out/arm-step-exit ]; then mkdir -p /out; exit 0; fi; /bin/bash -o pipefail -c \\"$1\\" && exit 0; e=$?; mkdir -p /out; echo $e > /out/arm-step-exit", "arm-step"]', ...lines.slice(at + 1, -3),
      "FROM scratch AS out", "COPY --from=arm /out/ /", "COPY --from=gstack-setup /setup-exit /", ""].join("\n"));
    for (const f of ["cx-candidate.tar", "cx-candidate.tar.gz", "cx-none.tar", "cx-candidate.build.log", "cx-candidate.pull.log"]) expect(existsSync(join(r.out, f))).toBe(true);
    expect(readdirSync(r.out).filter((f) => /^(src|ctx|export|status)-/.test(f))).toEqual([]);
  });
  test("a nonzero ./setup skips the steps after it, so the one build exports its exit code and exits 3 with no second ./setup run", () => {
    const r = build({ setupExit: "2" });
    expect([r.status, r.calls.length, r.calls[1]!.includes("--target out")]).toEqual([3, 2, true]);
    expect(r.err).toContain("SETUP_FAILED cx-candidate " + r.sha + ": ./setup exited 2");
    expect(existsSync(join(r.out, "cx-candidate.tar"))).toBe(false);
  });
  test("only the pulls and downloads stage failing exits 4 (BUILD_FAILED), before ./setup ever runs", () => {
    const r = build({ preFail: "ERROR: failed to resolve source metadata for docker.io/library/ubuntu:24.04: 503 Service Unavailable" });
    expect([r.status, r.calls.length, r.err.includes("SETUP_FAILED")]).toEqual([4, 1, false]);
    expect(r.err).toContain("E_WEEKLY_BUILD cx-candidate " + r.sha + ": the pulls and downloads before ./setup failed (BUILD_FAILED)");
  });
  test("a build that fails after its pulls and downloads passed (an export to a full disk, say) exits 1, never BUILD_FAILED, and never reruns ./setup", () => {
    for (const fail of [LOGLINE, "ERROR: failed to export: write /arms/export-cx-candidate/cx-candidate.tar: no space left on device"]) {
      const r = build({ setupExit: "0", buildFail: fail });
      expect([r.status, r.calls.length, r.err.includes("BUILD_FAILED"), r.err.includes("SETUP_FAILED")]).toEqual([1, 2, false, false]);
      expect(r.err).toContain("E_WEEKLY_BUILD cx-candidate " + r.sha + ": the build failed after its pulls and downloads passed; fix the cause and build again");
    }
  });
  test("a step after a passing ./setup that fails exits 1, never BUILD_FAILED, since those steps run gstack's own commands", () => {
    const r = build({ setupExit: "0", stepExit: "7" });
    expect([r.status, r.calls.length, r.err.includes("BUILD_FAILED")]).toEqual([1, 2, false]);
    expect(r.err).toContain("E_WEEKLY_BUILD cx-candidate " + r.sha + ": a step after ./setup exited 7");
    expect(existsSync(join(r.out, "cx-candidate.tar"))).toBe(false);
  });
  test("docker or buildx not working on the machine exits 1 before any build, never BUILD_FAILED", () => {
    const r = build({ dockerDown: true });
    expect([r.status, r.calls.length, r.err.includes("BUILD_FAILED")]).toEqual([1, 0, false]);
    expect(r.err).toContain("docker or buildx is not working on this machine");
  });
  test("a buildx builder that does not start exits 1 before the pulls stage, never BUILD_FAILED", () => {
    const r = build({ builderDown: true });
    expect([r.status, r.calls.length, r.err.includes("BUILD_FAILED")]).toEqual([1, 0, false]);
    expect(r.err).toContain("E_WEEKLY_BUILD cx-candidate " + r.sha + ": docker's buildx builder does not start on this machine (docker buildx inspect --bootstrap failed or took over 300 s); fix it and build again");
  });
  test("weekly build: a Sol build whose pulls and downloads fail is final for the week, Sol INCOMPLETE, and builds nothing more", async () => {
    const g = rig(), saved = { PATH: process.env.PATH, arms: process.env.WEEKLY_ARMS_DIR }, work = join(g.root, "week"), f = join(work, "week.json");
    mkdirSync(work);
    writeFileSync(f, JSON.stringify({ date: "2026-12-04", week_of: null, base: BASE, seed: SEED, start: "2026-12-04T22:00:00.000Z", candidate: g.sha, stable: g.sha, stable_tag: "v1",
      decision: { kind: "run", stable: { tag: "v1", sha: g.sha } }, held: null, dropped: [], setup_failed: [], contamination: null, smoke: null, arms: null, look: null, models: ["opus", "sol"], sol: { smoke: null, arms: null, look: null } }));
    Object.assign(process.env, g.env({ preFail: "ERROR: failed to resolve source metadata for docker.io/library/ubuntu:24.04: 503 Service Unavailable" }), { WEEKLY_ARMS_DIR: g.out });
    try {
      expect(await main(["build", work, "--model", "sol"])).toBe(1);
      expect([JSON.parse(readFileSync(f, "utf8")).build_failed, g.calls().length]).toEqual([["cx-candidate"], 1]);
      expect(await main(["build", work, "--model", "sol"])).toBe(1);
      expect([JSON.parse(readFileSync(f, "utf8")).build_failed, JSON.parse(readFileSync(f, "utf8")).setup_failed, g.calls().length]).toEqual([["cx-candidate"], [], 1]);
    } finally {
      process.env.PATH = saved.PATH;
      if (saved.arms === undefined) delete process.env.WEEKLY_ARMS_DIR; else process.env.WEEKLY_ARMS_DIR = saved.arms;
      for (const k of ["FAKE_LOG", "FAKE_CODEX", "FAKE_SETUP_EXIT", "FAKE_BUILD_FAIL", "FAKE_STEP_EXIT", "FAKE_DOCKER_DOWN", "FAKE_BUILDER_DOWN", "FAKE_PRE_FAIL"]) delete process.env[k];
    }
  });
  test("a buildx builder that dies during the pulls exits 1, retryable, never BUILD_FAILED", () => {
    const r = build({ preFail: "ERROR: failed to receive status: rpc error: code = Unavailable desc = error reading from server: EOF", builderDies: true });
    expect([r.status, r.calls.length, r.err.includes("BUILD_FAILED")]).toEqual([1, 1, false]);
    expect(r.err).toContain("E_WEEKLY_BUILD cx-candidate " + r.sha + ": docker's buildx builder stopped during the pulls");
  });
  const week = (g: ReturnType<typeof rig>) => {
    const work = join(g.root, "week"), f = join(work, "week.json");
    mkdirSync(work);
    writeFileSync(f, JSON.stringify({ date: "2026-12-04", week_of: null, base: BASE, seed: SEED, start: "2026-12-04T22:00:00.000Z", candidate: g.sha, stable: g.sha, stable_tag: "v1",
      decision: { kind: "run", stable: { tag: "v1", sha: g.sha } }, held: null, dropped: [], setup_failed: [], contamination: null, smoke: null, arms: null, look: null, models: ["opus", "sol"], sol: { smoke: null, arms: null, look: null } }));
    return { work, f };
  };
  const withEnv = async (g: ReturnType<typeof rig>, fn: (set: (o: Opts) => void) => Promise<void>) => {
    const saved = { PATH: process.env.PATH, arms: process.env.WEEKLY_ARMS_DIR }, keys = Object.keys(g.env({}));
    try { await fn((o) => Object.assign(process.env, g.env(o), { WEEKLY_ARMS_DIR: g.out })); } finally {
      process.env.PATH = saved.PATH;
      if (saved.arms === undefined) delete process.env.WEEKLY_ARMS_DIR; else process.env.WEEKLY_ARMS_DIR = saved.arms;
      for (const k of keys) if (k !== "PATH") delete process.env[k];
    }
  };
  test("weekly build reruns after a retryable failure: a finished arm is kept and an unfinished arm's partial tar is removed and rebuilt", async () => {
    const g = rig(), { work, f } = week(g);
    await withEnv(g, async (set) => {
      set({ setupExit: "0", buildFail: "ERROR: failed to export: no space left on device", failArm: "cx-stable" });
      expect(await main(["build", work, "--model", "sol"])).toBe(1);
      expect([JSON.parse(readFileSync(f, "utf8")).builds, g.calls().length]).toEqual([{ "cx-candidate": { state: "built", dir: g.out }, "cx-stable": { state: "started", dir: g.out } }, 4]);
      const kept = readFileSync(join(g.out, "cx-candidate.tar.gz"));
      writeFileSync(join(g.out, "cx-stable.tar"), "partial");
      set({ setupExit: "0" });
      expect(await main(["build", work, "--model", "sol"])).toBe(0);
      expect([JSON.parse(readFileSync(f, "utf8")).builds, g.calls().length]).toEqual([{ "cx-candidate": { state: "built", dir: g.out }, "cx-stable": { state: "built", dir: g.out } }, 6]);
      expect(existsSync(join(g.out, ".weekly-build.lock"))).toBe(false);
      expect(g.calls().slice(4).every((c) => !c.includes("ARM=cx-candidate"))).toBe(true);
      expect(readFileSync(join(g.out, "cx-candidate.tar.gz")).equals(kept)).toBe(true);
      expect(readFileSync(join(g.out, "cx-stable.tar"), "utf8")).not.toBe("partial");
    });
  });
  test("a running builder whose inspect output goes on after its Status line still reads as running, so a pull failure stays BUILD_FAILED", () => {
    const r = build({ preFail: "ERROR: failed to resolve source metadata for docker.io/library/ubuntu:24.04: 503 Service Unavailable" });
    expect([r.status, r.err.includes("BUILD_FAILED"), r.err.includes("stopped during the pulls")]).toEqual([4, true, false]);
  });
  test("weekly build rerun never rebuilds an arm whose ./setup failed earlier this week", async () => {
    const g = rig(), { work, f } = week(g);
    writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), setup_failed: ["cx-candidate"], builds: { "cx-candidate": { state: "started", dir: g.out }, "cx-stable": { state: "started", dir: g.out } } }));
    await withEnv(g, async (set) => {
      set({ setupExit: "0" });
      expect(await main(["build", work, "--model", "sol"])).toBe(1);
      const w = JSON.parse(readFileSync(f, "utf8"));
      expect([w.setup_failed, w.builds, g.calls().length, g.calls().some((c) => c.includes("ARM=cx-candidate"))]).toEqual([["cx-candidate"], { "cx-candidate": { state: "started", dir: g.out }, "cx-stable": { state: "built", dir: g.out } }, 2, false]);
    });
  });
  test("a builder check that times out after printing a running Status still exits 1, retryable, never BUILD_FAILED", () => {
    const r = build({ preFail: "ERROR: failed to resolve source metadata for docker.io/library/ubuntu:24.04: 503 Service Unavailable", inspectHangs: true });
    expect([r.status, r.err.includes("BUILD_FAILED")]).toEqual([1, false]);
    expect(r.err).toContain("docker's buildx builder stopped during the pulls");
  });
  test("weekly build refuses, and deletes nothing, when an arm it started this week was built in another arms folder", async () => {
    const g = rig(), { work, f } = week(g), other = join(g.root, "other-arms");
    writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), builds: { "cx-candidate": { state: "started", dir: other } } }));
    mkdirSync(g.out, { recursive: true });
    writeFileSync(join(g.out, "cx-candidate.tar"), "another week");
    await withEnv(g, async (set) => {
      set({ setupExit: "0" });
      expect(await main(["build", work, "--model", "sol"])).toBe(1);
      expect([readFileSync(join(g.out, "cx-candidate.tar"), "utf8"), g.calls().length, existsSync(join(g.out, ".weekly-build.lock"))]).toEqual(["another week", 0, false]);
    });
  });
  test("weekly build refuses while another weekly build holds the arms folder's lock, and deletes nothing", async () => {
    const g = rig(), { work, f } = week(g);
    writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), builds: { "cx-candidate": { state: "started", dir: g.out } } }));
    mkdirSync(g.out, { recursive: true });
    writeFileSync(join(g.out, "cx-candidate.tar"), "in progress");
    writeFileSync(join(g.out, ".weekly-build.lock"), "");
    await withEnv(g, async (set) => {
      set({ setupExit: "0" });
      expect(await main(["build", work, "--model", "sol"])).toBe(1);
      expect([readFileSync(join(g.out, "cx-candidate.tar"), "utf8"), g.calls().length, existsSync(join(g.out, ".weekly-build.lock"))]).toEqual(["in progress", 0, true]);
    });
  });
  test("weekly build still refuses a tar left by an arm this week never started", async () => {
    const g = rig(), { work, f } = week(g);
    mkdirSync(g.out, { recursive: true });
    writeFileSync(join(g.out, "cx-candidate.tar"), "last week");
    await withEnv(g, async (set) => {
      set({ setupExit: "0" });
      expect(await main(["build", work, "--model", "sol"])).toBe(1);
      expect([readFileSync(join(g.out, "cx-candidate.tar"), "utf8"), g.calls().length, JSON.parse(readFileSync(f, "utf8")).builds]).toEqual(["last week", 0, undefined]);
    });
  });
  test("a build that wrote no exit code is refused, never read as a pass or a setup failure", () => {
    const r = build({});
    expect([r.status, r.err]).toEqual([1, "refusing: the build wrote no ./setup exit code\n"]);
  });
});
