// Copyright (c) 2026 Garry Tan. MIT License.
// Pre-run change 7: Sol is on, so a week resolves both models; and a Sol build that failed before ./setup leaves Sol's parts
// out of the launch guard's projection, so Opus alone is read against what it will really spend.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { toMicros, type Row } from "../../quick/laneb/runner/ledger.ts";
import { NEON_ENABLED, PART_CAPS, SOL_ENABLED, solEnabled, weekModels, weekStop } from "../../lanes/weekly-stable/pins.ts";
import { guard, itemsOf, partItems, taskLists, weekBase, weekPlan, weekSeed } from "../../lanes/weekly-stable/plan.ts";

const L = taskLists(), SEED = weekSeed("2026-12-04"), BASE = weekBase("2026-12-04"), OPUS = itemsOf(BASE, "opus"), SOL = itemsOf(BASE, "sol");
const roots: string[] = [];
afterAll(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }); });
const plans = Object.fromEntries([...OPUS, ...SOL].map((i) => [i, { parts: weekPlan(i, L.run, L.pilot, [], SEED), finished: [] as string[] }]));
const approval = (item: string, usd: number): Row => ({ ts: "t", item, kind: "approval", id: "approval", usd_micros: toMicros(usd) } as Row);
const ledgers = Object.fromEntries([...OPUS.map((i, k) => [i, [approval(i, PART_CAPS.opus[k]!)]]), ...SOL.map((i, k) => [i, [approval(i, PART_CAPS.sol[k]!)]])]);

describe("Sol opt-in and default wings (pre-run change 7, calibrated in change 10, Opus alone by default from change 15)", () => {
  test("SOL_ENABLED and NEON_ENABLED default false ($645 Opus alone), and SOL_ENABLED=true resolves Opus+Sol under $1020", () => {
    expect([SOL_ENABLED, NEON_ENABLED]).toEqual([false, false]);
    expect(solEnabled({ SOL_ENABLED: "true" })).toBe(true); // pregate-literal: SOL_ENABLED=true env override test
    expect(weekModels()).toEqual(["opus"]);
    expect(weekStop(weekModels())).toBe(645);
    expect(weekStop(weekModels(false, true))).toBe(1145);
    expect(weekModels(true, false)).toEqual(["opus", "sol"]);
    expect(weekStop(weekModels(true, false))).toBe(1020);
    expect(partItems(BASE, weekModels(true, false))).toEqual([...OPUS, ...SOL]);
  });
  test("with both switches off, a week still resolves Opus alone under the $645 stop", () => {
    expect(weekModels(false, false)).toEqual(["opus"]);
    expect(weekStop(weekModels(false, false))).toBe(645);
  });
});

describe("a Sol build that failed before ./setup leaves Sol's parts out of the guard", () => {
  test("Sol's unrun parts count nothing once its build failed; what Sol already spent still counts", () => {
    const meter = 200;
    expect(guard(OPUS[0]!, ledgers, plans, meter, undefined, ["opus", "sol"]).ok).toBe(false);
    const g = guard(OPUS[0]!, ledgers, plans, meter, undefined, ["opus", "sol"], ["sol"]);
    expect(g.ok).toBe(true);
    expect(g.lines[0]).toContain("of $1020");
    expect(g.lines.filter((l) => /^  ws-2026-12-04-sol-\d build failed, no parts left: settled \$0\.00, open \$0\.00, counted \$0\.00$/.test(l))).toHaveLength(3);
    const spent = { ...ledgers, [SOL[0]!]: [...ledgers[SOL[0]!]!, { ts: "t", item: SOL[0]!, kind: "settle", id: "x", usd_micros: toMicros(400) } as Row] };
    expect(guard(OPUS[0]!, spent, plans, meter, undefined, ["opus", "sol"], ["sol"]).why[0]).toMatch(/\$1020 week stop/);
  });
  test("weekly guard on an Opus part reads build_failed from week.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "weekly-c7-")), meter = join(dir, "meter.json");
    roots.push(dir);
    mkdirSync(join(dir, "p1"));
    writeFileSync(join(dir, "p1", "plan.json"), JSON.stringify({ item: OPUS[0], parts: plans[OPUS[0]!]!.parts, inputs: { "week:dropped": "-" } }));
    writeFileSync(meter, JSON.stringify({ as_of: new Date().toISOString(), usd: 200 }));
    const week = (o: object) => writeFileSync(join(dir, "week.json"), JSON.stringify({ date: "2026-12-04", base: BASE, seed: SEED, candidate: "c".repeat(40), stable: "s".repeat(40), stable_tag: "v1", dropped: [], setup_failed: [], models: ["opus", "sol"], ...o }));
    const run = () => spawnSync(process.execPath, [join(import.meta.dir, "../../lanes/weekly-stable/cli.ts"), "guard", join(dir, "p1")], { encoding: "utf8", env: { PATH: process.env.PATH, WEEKLY_METER: meter } });
    week({});
    const before = run();
    expect([before.status, before.stderr]).toEqual([2, expect.stringContaining("passes the $1020 week stop")]);
    week({ build_failed: ["cx-candidate"] });
    const after = run();
    expect([after.status, after.stdout.split("\n")[0]]).toEqual([0, expect.stringMatching(/^WEEKLY_LAUNCH PASS ws-2026-12-04-1: .*; all-in \$735\.\d\d of \$1020$/)]);
  });
});
