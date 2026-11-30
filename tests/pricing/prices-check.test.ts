// Keyless tests for bun run prices:check (scripts/prices-check.ts, plan F17): it reads code as a syntax tree, finds a
// per-token price literal outside src/runner/pricing/prices.ts, and skips frozen lanes, test files and allowlisted files.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkPrices } from "../../scripts/prices-check.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "prices-check-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const found = (root: string) => checkPrices(root).findings.map((f) => f.code + " " + f.path + (f.line ? ":" + f.line : ""));

describe("prices:check", () => {
  test("a rogue per-token price row in src/ fails with its file and line", () => {
    const root = repo({ "src/runner/pricing/prices.ts": "export const CHAT_PRICES = { a: { input: 4, output: 20 } };\n", "src/judge/rogue.ts": "const x = 1;\nexport const JUDGE_PRICES = {\n  opus: { input: 4, output: 20, cache_read: 0.2 },\n};\n" });
    expect(found(root)).toEqual(["E_PRICE_LITERAL src/judge/rogue.ts:3"]);
  });

  test("the same numbers as token usage, in a comment or in a string pass", () => {
    const root = repo({
      "src/usage.ts": "const ZERO = { input: 0, output: 0, reasoning: 0 };\nconst usage = { input: 100, output: 20, cache_read: 5 };\n// const PRICES = { opus: { input: 4, output: 20 } };\nconst s = \"price: { input: 4, output: 20 }\";\nexport { ZERO, usage, s };\n",
    });
    expect(found(root)).toEqual([]);
  });

  test("a fractional rate is a price whatever it is named; a per-million name with a number is one too", () => {
    const root = repo({ "scripts/a.ts": "export const SPEC = { model: 'x', input: 0.3, output: 1.2 };\n", "quick/q/b.ts": "export const PLANNING_USD_PER_MTOK = 0.45;\nexport const m = { inPerM: 2.0 };\n" });
    expect(found(root).sort()).toEqual(["E_PRICE_LITERAL quick/q/b.ts:1", "E_PRICE_LITERAL quick/q/b.ts:2", "E_PRICE_LITERAL scripts/a.ts:1"]);
  });

  test("whatever the layout: a reformatted, cast or negative copy is still found", () => {
    const root = repo({ "src/a.ts": "export const rates = {\n  in:\n    4,\n  out: -20,\n} as const;\nclass C { price = { prompt: 1, completion: 2 } }\nexport { C };\n" });
    expect(found(root)).toEqual(["E_PRICE_LITERAL src/a.ts:1", "E_PRICE_LITERAL src/a.ts:6"]);
  });

  test("JSON configs are read as data: a price_per_mtok row is found", () => {
    const root = repo({ "quick/laneb/config/proxy.json": JSON.stringify({ models: { opus: { price_per_mtok: { input: 4, output: 20 } } }, usage: { input: 10, output: 2 } }) });
    expect(found(root)).toEqual(["E_PRICE_LITERAL quick/laneb/config/proxy.json"]);
  });

  test("a lane scripts/frozen-lanes.txt lists is skipped; the same file in an active lane fails", () => {
    const lane = "export const PRICES = { opus: { in: 4, out: 20 } };\n";
    const root = repo({ "scripts/frozen-lanes.txt": "# frozen\nold-lane\n", "lanes/old-lane/run.ts": lane, "lanes/new-lane/run.ts": lane });
    expect(found(root)).toEqual(["E_PRICE_LITERAL lanes/new-lane/run.ts:1"]);
  });

  test("test files and prices.ts are skipped", () => {
    const row = "export const price = { input: 5, output: 25 };\n";
    const root = repo({ "src/runner/pricing/prices.ts": row, "quick/laneb/tests/a.test.ts": row, "quick/lanea/test/helpers.ts": row, "src/x.spec.ts": row });
    expect(found(root)).toEqual([]);
  });

  test("an allowlisted file passes; an allowlist entry whose file holds no literal fails as stale", () => {
    const root = repo({ "quick/q/plan.ts": "export const PLANNING_USD_PER_MTOK = 0.45;\n", "scripts/prices-allow.txt": "quick/q/plan.ts # 2026-11-30: planning rate\nquick/q/gone.ts # 2026-11-30: removed since\n" });
    expect(found(root)).toEqual(["E_PRICE_ALLOW quick/q/gone.ts"]);
  });

  test("the CLI exits 2 and names the code on a finding, and 0 on a clean tree", async () => {
    const bad = repo({ "src/a.ts": "export const PRICES = { m: { input: 4, output: 20 } };\n" });
    const clean = repo({ "src/a.ts": "export const n = 1;\n" });
    const run = (root: string) => Bun.spawnSync(["bun", join(import.meta.dir, "../../scripts/prices-check.ts"), "--root", root]);
    const r1 = run(bad);
    expect([r1.exitCode, r1.stderr.toString()]).toEqual([2, expect.stringContaining("E_PRICE_LITERAL src/a.ts:1")]);
    const r2 = run(clean);
    expect([r2.exitCode, r2.stdout.toString().trim()]).toEqual([0, "prices:check: ok, 1 files scanned"]);
  });
});
