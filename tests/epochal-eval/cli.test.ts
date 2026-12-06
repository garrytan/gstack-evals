import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MissingApiKeyError, RequestBudgetExceededError } from "../../lanes/epochal-eval/client.ts";
import { parseCliArgs, runCli } from "../../lanes/epochal-eval/run-trial.ts";

const ROOT = join(import.meta.dir, "..", "..");
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "epochal-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("run-trial CLI argument parsing and keyless execution", () => {
  test("parses flags and rejects incompatible record+replay combination", () => {
    const parsed = parseCliArgs(["--mode", "leak-gate", "--max-requests", "50", "--providers", "epochal_time_portal,epochal_live"]);
    expect(parsed.mode).toBe("leak-gate");
    expect(parsed.maxRequests).toBe(50);
    expect(parsed.providers).toEqual(["epochal_time_portal", "epochal_live"]);

    expect(parseCliArgs(["--replay", "recorded.jsonl"]).mode).toBe("leak-gate");
    expect(() => parseCliArgs(["--record", "a.jsonl", "--replay", "b.jsonl"])).toThrow();
    expect(() => parseCliArgs(["--mode", "invalid"])).toThrow();
    expect(() => parseCliArgs(["--max-requests", "0"])).toThrow();
  });

  test("executes --mode dry-run keylessly, writes JSON+Markdown outputs, and round-trips cassette replay", async () => {
    const dir = makeTempDir();
    const outDry = join(dir, "dry-out");
    const cassettePath = join(dir, "recorded.jsonl");
    const outReplay = join(dir, "replay-out");
    const lines: string[] = [];

    const dry = await runCli(
      ["--mode", "dry-run", "--out", outDry, "--record", cassettePath],
      { stdout: (line) => lines.push(line) },
    );

    expect(dry.exitCode).toBe(0);
    expect(dry.summary?.dry_run).toBe(true);
    expect(dry.summary?.requests_used).toBe(72); // 12*2 TP + 12*2 Exa + 12*1 Live + 6*2 3-mode
    expect(dry.summary?.requests_used).toBeLessThanOrEqual(100);
    expect(lines.join("\n")).toContain("DRY-RUN");

    for (const file of ["leak-gate.json", "leak-gate.md", "three-mode.json", "three-mode.md", "summary.json"]) {
      expect(existsSync(join(outDry, file))).toBe(true);
    }

    const lgMd = readFileSync(join(outDry, "leak-gate.md"), "utf8");
    const tmMd = readFileSync(join(outDry, "three-mode.md"), "utf8");
    expect(lgMd).toContain("SYNTHETIC DRY-RUN");
    expect(tmMd).toContain("SYNTHETIC DRY-RUN");

    const lg = JSON.parse(readFileSync(join(outDry, "leak-gate.json"), "utf8"));
    expect(lg.dry_run).toBe(true);
    const tpSummary = lg.summaries.find((s: { provider: string }) => s.provider === "epochal_time_portal");
    const exaSummary = lg.summaries.find((s: { provider: string }) => s.provider === "exa_date_filtered");
    const liveSummary = lg.summaries.find((s: { provider: string }) => s.provider === "epochal_live");
    expect(tpSummary.leak_rate_before).toBe(0);
    expect(tpSummary.coverage_after).toBe(1);
    expect(exaSummary.leak_rate_before).toBeCloseTo(7 / 12, 5);
    expect(liveSummary.coverage_after).toBe(1);

    // Ensure recorded cassette contains zero api keys
    const cassetteRaw = readFileSync(cassettePath, "utf8");
    expect(cassetteRaw).not.toContain("dry-run-only");
    expect(cassetteRaw.toLowerCase()).not.toContain("x-api-key");

    // Replay the exact recorded cassette keylessly in compare mode
    const prevEpochal = process.env["EPOCHAL_API_KEY"];
    const prevExa = process.env["EXA_API_KEY"];
    delete process.env["EPOCHAL_API_KEY"];
    delete process.env["EXA_API_KEY"];
    try {
      const replay = await runCli(
        ["--mode", "compare", "--replay", cassettePath, "--out", outReplay],
        { stdout: () => {} },
      );
      expect(replay.exitCode).toBe(0);
      expect(replay.summary?.replayed).toBe(true);
      expect(replay.summary?.dry_run).toBe(true);
      expect(replay.summary?.requests_used).toBe(72);
      expect(readFileSync(join(outReplay, "leak-gate.md"), "utf8")).toContain("SYNTHETIC DRY-RUN");
      expect(replay.summary?.three_mode?.decomposition.verdict).toBe("RETRIEVAL_ONLY_NO_MODEL");
      expect(replay.summary?.three_mode?.decomposition.time_gated_pass_rate).toBe(1);
      expect(replay.summary?.three_mode?.decomposition.time_gated_leak_rate).toBe(0);
      expect(replay.summary?.three_mode?.decomposition.live_or_exa_leak_rate).toBe(1);
      expect(replay.summary?.three_mode?.decomposition.flags).toContain("future_leak_confirmed");
    } finally {
      if (prevEpochal !== undefined) process.env["EPOCHAL_API_KEY"] = prevEpochal;
      if (prevExa !== undefined) process.env["EXA_API_KEY"] = prevExa;
    }
  });

  test("enforces --max-requests cap and fails fast without keys in live mode", async () => {
    await expect(
      runCli(["--mode", "dry-run", "--max-requests", "5"], { stdout: () => {} }),
    ).rejects.toBeInstanceOf(RequestBudgetExceededError);

    const prevEpochal = process.env["EPOCHAL_API_KEY"];
    const prevExa = process.env["EXA_API_KEY"];
    delete process.env["EPOCHAL_API_KEY"];
    delete process.env["EXA_API_KEY"];
    const dir = makeTempDir();
    const cassettePath = join(dir, "existing.jsonl");
    try {
      await expect(
        runCli(["--mode", "leak-gate", "--providers", "epochal_time_portal"], { stdout: () => {} }),
      ).rejects.toBeInstanceOf(MissingApiKeyError);

      // Upfront key check rejects missing EXA_API_KEY before making ANY Epochal call or creating --record
      process.env["EPOCHAL_API_KEY"] = "unit-" + "ep-key-only";
      let calls = 0;
      await expect(
        runCli(["--mode", "leak-gate", "--record", cassettePath], {
          stdout: () => {},
          fetchImpl: async () => {
            calls += 1;
            return new Response("{}", { status: 200 });
          },
        }),
      ).rejects.toBeInstanceOf(MissingApiKeyError);
      expect(calls).toBe(0);
      expect(existsSync(cassettePath)).toBe(false);
    } finally {
      if (prevEpochal !== undefined) process.env["EPOCHAL_API_KEY"] = prevEpochal;
      else delete process.env["EPOCHAL_API_KEY"];
      if (prevExa !== undefined) process.env["EXA_API_KEY"] = prevExa;
    }
  });

  test("refuses to overwrite an existing non-empty cassette unless --force is passed", async () => {
    const dir = makeTempDir();
    const cassettePath = join(dir, "keep.jsonl");
    await runCli(["--mode", "dry-run", "--record", cassettePath], { stdout: () => {} });
    await expect(
      runCli(["--mode", "dry-run", "--record", cassettePath], { stdout: () => {} }),
    ).rejects.toThrow("Refusing to overwrite existing cassette");

    const forced = await runCli(["--mode", "dry-run", "--record", cassettePath, "--force"], {
      stdout: () => {},
    });
    expect(forced.exitCode).toBe(0);
  });

  test("subprocess execution of --dry-run succeeds with all API keys cleared", () => {
    const dir = makeTempDir();
    const outDir = join(dir, "subproc-out");
    const childEnv: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      EPOCHAL_API_KEY: "",
      EXA_API_KEY: "",
    };
    const proc = spawnSync(
      "bun",
      ["run", "lanes/epochal-eval/run-trial.ts", "--dry-run", "--out", outDir],
      { cwd: ROOT, env: childEnv, encoding: "utf8" },
    );
    expect(proc.status).toBe(0);
    expect(proc.stdout).toContain("DRY-RUN");
    expect(proc.stdout).toContain("Requests used: 72/100");
    expect(existsSync(join(outDir, "summary.json"))).toBe(true);
  });

  test("rejects live --mode compare without a solver, incompatible --providers, and --record/--out path collisions before spending", async () => {
    const dir = makeTempDir();
    const outDir = join(dir, "out");
    const cassettePath = join(dir, "never-created.jsonl");

    // 1. Live --mode compare refuses without a solver BEFORE checking keys or creating cassette
    await expect(
      runCli(["--mode", "compare", "--record", cassettePath], { stdout: () => {} }),
    ).rejects.toThrow("explicit model solver");
    expect(existsSync(cassettePath)).toBe(false);

    // 2. Incompatible --providers in compare/dry-run fails before spending
    await expect(
      runCli(["--mode", "dry-run", "--providers", "epochal_time_portal"], { stdout: () => {} }),
    ).rejects.toThrow("requires exa_date_filtered or epochal_live");
    await expect(
      runCli(["--mode", "dry-run", "--providers", "exa_date_filtered"], { stdout: () => {} }),
    ).rejects.toThrow("requires epochal_time_portal");

    // 3. Path collision between --record / --replay and --out report files is rejected
    await expect(
      runCli(["--mode", "dry-run", "--record", join(outDir, "leak-gate.json"), "--out", outDir], { stdout: () => {} }),
    ).rejects.toThrow("collides with report file leak-gate.json");
    await expect(
      runCli(["--mode", "dry-run", "--record", outDir, "--out", outDir], { stdout: () => {} }),
    ).rejects.toThrow("collides with --out directory");
  });

  test("documented leak-gate record followed by default --replay succeeds cleanly and cap stop preserves leak-gate outputs", async () => {
    const dir = makeTempDir();
    const lgCassette = join(dir, "lg-only.jsonl");
    const outRec = join(dir, "out-rec");
    const outRep = join(dir, "out-rep");
    const outCapped = join(dir, "out-capped");

    // Record leak-gate (60 requests) using dry-run fetcher via fetchImpl, then replay without --mode (defaults to leak-gate)
    const { createDryRunFetch } = await import("../../lanes/epochal-eval/run-trial.ts");
    const prevEp = process.env["EPOCHAL_API_KEY"];
    const prevExa = process.env["EXA_API_KEY"];
    process.env["EPOCHAL_API_KEY"] = "unit-" + "ep-rec";
    process.env["EXA_API_KEY"] = "unit-" + "exa-rec";
    try {
      const rec = await runCli(
        ["--mode", "leak-gate", "--record", lgCassette, "--out", outRec],
        { fetchImpl: createDryRunFetch(), nowMs: () => Date.UTC(2026, 11, 6, 3, 0, 0), stdout: () => {} },
      );
      expect(rec.summary?.requests_used).toBe(60);
    } finally {
      if (prevEp !== undefined) process.env["EPOCHAL_API_KEY"] = prevEp;
      else delete process.env["EPOCHAL_API_KEY"];
      if (prevExa !== undefined) process.env["EXA_API_KEY"] = prevExa;
      else delete process.env["EXA_API_KEY"];
    }

    const rep = await runCli(["--replay", lgCassette, "--out", outRep], { stdout: () => {} });
    expect(rep.exitCode).toBe(0);
    expect(rep.summary?.mode).toBe("leak-gate");
    expect(rep.summary?.requests_used).toBe(60);
    expect(existsSync(join(outRep, "leak-gate.json"))).toBe(true);

    // Cap stop during three-mode still preserves completed leak-gate report on disk
    await expect(
      runCli(["--mode", "dry-run", "--max-requests", "62", "--out", outCapped], { stdout: () => {} }),
    ).rejects.toBeInstanceOf(RequestBudgetExceededError);
    expect(existsSync(join(outCapped, "leak-gate.json"))).toBe(true);
    expect(existsSync(join(outCapped, "leak-gate.md"))).toBe(true);
  });
});
