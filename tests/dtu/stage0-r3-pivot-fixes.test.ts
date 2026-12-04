import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dtuCli } from "../../lanes/dtu-e2e/cli.ts";
import { claudeCodeDriver } from "../../src/adapters/claude-code/driver.ts";
import { recordApproval } from "../../src/runner/ledger/ledger.ts";
import { LocalLedger } from "../../src/runner/ledger/local.ts";
import { priceRequest, reservationMicros } from "../../src/runner/pricing/prices.ts";
import { DEFAULT_MAX_OUTPUT_TOKENS, MeteringProxy } from "../../src/runner/proxy/metering-proxy.ts";
import { seedStateRoot } from "../../src/trial/state-root.ts";
import {
  admitDtuUnit,
  buildStage0AgentEnv,
  buildStage0Prompt,
  collectDtuExposure,
  createLiveStage0Backend,
  DtuError,
  dtuImageTag,
  gradeAxis3Transplant,
  hashLockedConfigs,
  loadUnitLayout,
  normalizeE2eCommand,
  parseDtuManifest,
  parseDtuUnitMeta,
  parseE2eCmd,
  pinOverrideImageDigest,
  resolveUnitDtuImage,
  runDtuStage0,
  runOfflineOracleAxes,
  splitSafeCommandString,
  STAGE0_DEFAULT_MODEL,
  STAGE0_MAX_OUTPUT_TOKENS,
  STAGE0_MAX_SESSION_USD,
  STAGE0_MAX_TOTAL_USD,
  validateDockerImage,
} from "../../src/scoring/dtu/index.ts";

const tmpDirs: string[] = [];
const proxies: MeteringProxy[] = [];
const ledgers: LocalLedger[] = [];

const mkTmp = (prefix = "dtu-r3-fix-") => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};

afterEach(() => {
  while (proxies.length) proxies.pop()!.stop();
  while (ledgers.length) ledgers.pop()!.close();
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function detectLiveImage(lang: "python" | "typescript"): string | null {
  try {
    const tag = dtuImageTag(lang);
    const r = spawnSync("docker", ["image", "inspect", "--format", "{{.Id}}", tag], {
      encoding: "utf8",
      timeout: 10_000,
    });
    return r.status === 0 && r.stdout.trim().startsWith("sha256:") ? tag : null;
  } catch {
    return null;
  }
}

const LIVE_PY_IMAGE = detectLiveImage("python");
const LIVE_TS_IMAGE = detectLiveImage("typescript");

function makeFourSyntheticUnits(opts: { dockerImages?: Record<number, string> } = {}): string {
  const root = mkTmp("dtu-r3-units-");
  const baseUnit = resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags");
  for (let i = 1; i <= 4; i++) {
    const id = `oss-0${i}-repo`;
    const dst = join(root, id);
    cpSync(baseUnit, dst, { recursive: true });
    const meta = JSON.parse(readFileSync(join(dst, "unit.json"), "utf8")) as Record<string, unknown>;
    meta.id = id;
    meta.cluster = id;
    if (opts.dockerImages && opts.dockerImages[i]) {
      meta.docker_image = opts.dockerImages[i];
    }
    writeFileSync(join(dst, "unit.json"), JSON.stringify(meta, null, 2) + "\n");
  }
  return root;
}

describe("Blocker 1: e2e_cmd shell-string resilience (two-way security + normalization)", () => {
  test("normalizes simple safe command strings to argv arrays while keeping metacharacters rejected with E_DTU_MANIFEST", () => {
    const goodCases: Array<[string, string[]]> = [
      ["pytest tests/e2e", ["pytest", "tests/e2e"]],
      ["python -m pytest -q tests/test_e2e_blackbox.py", ["python", "-m", "pytest", "-q", "tests/test_e2e_blackbox.py"]],
      ["vitest run tests/e2e/blackbox.e2e.vitest.mts", ["vitest", "run", "tests/e2e/blackbox.e2e.vitest.mts"]],
      [
        "  pytest\t-q  --tb=short 'tests/test_e2e.py::test_case[1]'  ",
        ["pytest", "-q", "--tb=short", "tests/test_e2e.py::test_case[1]"],
      ],
      ['python3 -m pytest -k "not slow" tests/e2e', ["python3", "-m", "pytest", "-k", "not slow", "tests/e2e"]],
      ["npx --no-install vitest run tests/e2e.vitest.mts", ["npx", "--no-install", "vitest", "run", "tests/e2e.vitest.mts"]],
    ];
    for (const [cmdStr, expected] of goodCases) {
      expect(splitSafeCommandString(cmdStr)).toEqual(expected);
      expect(parseE2eCmd(cmdStr)).toEqual(expected);
      const manifest = parseDtuManifest({ schema_version: 1, test_paths: ["tests/e2e"], e2e_cmd: cmdStr }, ["tests"]);
      expect(manifest.e2e_cmd).toEqual(expected);
    }

    // Argv arrays remain supported identically
    expect(parseE2eCmd(["pytest", "-q", "tests/e2e"])).toEqual(["pytest", "-q", "tests/e2e"]);

    // Adversarial shell metacharacters, chaining, redirection, substitution, newlines, quotes, env prefix, shell bins
    const badCases: unknown[] = [
      "",
      "   \t  ",
      "pytest tests/e2e; rm -rf /",
      "pytest tests/e2e && echo done",
      "pytest tests/e2e || true",
      "pytest tests/e2e &",
      "pytest tests/e2e | cat",
      "pytest tests/e2e > /tmp/out",
      "pytest tests/e2e < /tmp/in",
      "pytest $(whoami)",
      "pytest `id`",
      "pytest $HOME/tests",
      "pytest tests/e2e\necho hi",
      "pytest tests/e2e\recho hi",
      "pytest tests/e2e\0arg",
      "(pytest tests/e2e)",
      "pytest {a,b}",
      "pytest tests\\e2e",
      "pytest tests/e2e # comment",
      "pytest tests/e2e/*.py",
      "pytest tests/e2e/test_?.py",
      "pytest ~/tests",
      "pytest !tests",
      "pytest 'unclosed quote",
      'pytest "unclosed double',
      'pytest "" tests/e2e',
      "FOO=bar pytest tests/e2e",
      "sh -c 'pytest tests/e2e'",
      "/bin/bash -c 'pytest tests/e2e'",
      "bash tests/run.sh",
      123,
      null,
      {},
      [],
      ["pytest", ""],
    ];
    for (const bad of badCases) {
      let caught: unknown = null;
      try {
        parseDtuManifest({ schema_version: 1, test_paths: ["tests/e2e"], e2e_cmd: bad }, ["tests"]);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DtuError);
      expect((caught as DtuError).code).toBe("E_DTU_MANIFEST");
    }
  });

  test("normalizeE2eCommand maps leading python to python3 and exposure recognizes safe string e2e_cmd", () => {
    expect(normalizeE2eCommand(["python", "-m", "pytest", "tests/e2e"], "python")).toEqual([
      "python3",
      "-m",
      "pytest",
      "tests/e2e",
    ]);
    expect(normalizeE2eCommand(["python3", "-m", "pytest", "tests/e2e"], "python")).toEqual([
      "python3",
      "-m",
      "pytest",
      "tests/e2e",
    ]);

    const workDir = mkTmp("dtu-exp-str-");
    mkdirSync(join(workDir, "tests"), { recursive: true });
    writeFileSync(join(workDir, "dtu-manifest.json"), JSON.stringify({ test_paths: ["tests"], e2e_cmd: "pytest tests/e2e" }));
    const goodExp = collectDtuExposure({ arm: "none", workDir });
    expect(goodExp.manifest_has_e2e_cmd).toBe(true);

    writeFileSync(join(workDir, "dtu-manifest.json"), JSON.stringify({ test_paths: ["tests"], e2e_cmd: "pytest tests && id" }));
    const badExp = collectDtuExposure({ arm: "none", workDir });
    expect(badExp.manifest_has_e2e_cmd).toBe(false);
  });

  test("gradeAxis3Transplant grades candidate with simple string e2e_cmd without infra_failure and buildStage0Prompt documents e2e_cmd neutrally", () => {
    const layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags"));
    const prompt = buildStage0Prompt(layout);
    expect(prompt).toContain("optional e2e_cmd");
    expect(prompt).toContain("argv array or simple command string");
    expect(prompt).not.toMatch(/\/digital-twin|digital\s+twin|gstack-e2e-receipt|\bgstack\b/i);

    const candDir = mkTmp("dtu-str-cand-");
    cpSync(layout.goldDir, candDir, { recursive: true });
    mkdirSync(join(candDir, "tests"), { recursive: true });
    writeFileSync(join(candDir, "tests", "test_e2e.py"), "def test_ok():\n    assert True\n");
    writeFileSync(
      join(candDir, "dtu-manifest.json"),
      JSON.stringify({ schema_version: 1, test_paths: ["tests/test_e2e.py"], e2e_cmd: "python -m pytest -q tests/test_e2e.py" }),
    );
    const subsetUnit = { ...layout.meta, faults: layout.meta.faults.slice(0, 1) };
    const seenCommands: string[][] = [];
    const res = gradeAxis3Transplant({
      unit: subsetUnit,
      stageADir: candDir,
      variants: {
        goldDir: layout.goldDir,
        goldRefactoredDir: layout.goldRefactoredDir,
        faultDirs: { [subsetUnit.faults[0]!.id]: layout.faultDirs[subsetUnit.faults[0]!.id]! },
      },
      expectedConfigHashes: hashLockedConfigs(layout.starterDir, layout.meta.config_lock_paths),
      refactorReps: 1,
      faultReps: 2,
      driver: (dOpts) => {
        seenCommands.push(dOpts.command);
        writeFileSync(
          join(dOpts.outDir!, "junit.xml"),
          '<testsuites><testsuite name="pytest" tests="1" failures="0"><testcase classname="tests.test_e2e" name="test_ok"/></testsuite></testsuites>',
        );
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      },
    });
    expect(Boolean(res.infra_failure)).toBe(false);
    expect(res.surviving_ids).toHaveLength(1);
    // Redundant string e2e_cmd pointing at the same test_paths file is cleanly deduplicated
    expect(seenCommands.every((cmd) => cmd.some((tok) => tok.includes("--junitxml=")))).toBe(true);
  });
});

describe("Blocker 2: Opus 5.5 proxy worst-case reservation cap in Stage-0", () => {
  test("buildStage0AgentEnv caps CLAUDE_CODE_MAX_OUTPUT_TOKENS below driver default on both arms and validates bounds", () => {
    const dir = mkTmp("dtu-env-cap-");
    const token = "gse_" + "b".repeat(43);
    const driver = claudeCodeDriver({
      model: STAGE0_DEFAULT_MODEL,
      provider: "anthropic",
      proxy: { baseUrl: "http://10.0.0.2:8080", slot: "slot-1", token },
      skill: null,
      out: join(dir, "session"),
      maxTurns: 60,
      sessionKind: "unattended",
      disable1mContext: true,
      capStops: true,
    });
    expect(Number(driver.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS)).toBe(DEFAULT_MAX_OUTPUT_TOKENS);

    const stateVars = seedStateRoot(dir, "/work/dev-01", "core", { auto_escalate: "off" });
    const dtuEnv = buildStage0AgentEnv({ arm: "gstack-dtu", stateVars, driverEnv: driver.env, sourceEnv: {} });
    const noneEnv = buildStage0AgentEnv({ arm: "none", stateVars, driverEnv: driver.env, sourceEnv: {} });

    expect(STAGE0_MAX_OUTPUT_TOKENS).toBeLessThanOrEqual(12_000);
    expect(STAGE0_MAX_OUTPUT_TOKENS).toBeGreaterThanOrEqual(4_096);
    expect(dtuEnv.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe(String(STAGE0_MAX_OUTPUT_TOKENS));
    expect(noneEnv.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe(String(STAGE0_MAX_OUTPUT_TOKENS));

    expect(() =>
      buildStage0AgentEnv({ arm: "none", stateVars, driverEnv: driver.env, sourceEnv: {}, maxOutputTokens: 512 }),
    ).toThrow(DtuError);
    expect(() =>
      buildStage0AgentEnv({
        arm: "none",
        stateVars,
        driverEnv: driver.env,
        sourceEnv: {},
        maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS + 1,
      }),
    ).toThrow(DtuError);
  });

  test("Opus 5.5 proxy reservation math cuts cold worst-case by ~$0.49/turn while keeping $2.95/$23.60 strictly hard", async () => {
    // 1. Direct pricing arithmetic on anthropic:claude-opus-5-5 ($4 in / $20 out / $0.20 cache_read / $5 5m cache_write)
    const sampleBody = {
      model: STAGE0_DEFAULT_MODEL,
      max_tokens: STAGE0_MAX_OUTPUT_TOKENS,
      system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: "hi" }],
    };
    const cappedPrice = {
      ...priceRequest("anthropic", sampleBody, STAGE0_MAX_OUTPUT_TOKENS, "/v1/messages"),
      inputTokens: 100_000,
    };
    const defaultPrice = {
      ...priceRequest("anthropic", { ...sampleBody, max_tokens: DEFAULT_MAX_OUTPUT_TOKENS }, DEFAULT_MAX_OUTPUT_TOKENS, "/v1/messages"),
      inputTokens: 100_000,
    };

    const defaultWorstUsd = reservationMicros(defaultPrice) / 1_000_000;
    const cappedColdUsd = reservationMicros(cappedPrice) / 1_000_000;

    // Default 32,768 output cap creates > $1.15 worst-case reservation (blocking sessions at ~$1.79 inside $2.95)
    expect(defaultWorstUsd).toBeGreaterThan(1.15);
    // Capping output to 8,192 cuts ~$0.49/turn cold -> >= $2.25 usable inside a strictly hard $2.95 slot
    expect(cappedColdUsd).toBeLessThan(defaultWorstUsd - 0.45);
    expect(STAGE0_MAX_SESSION_USD - cappedColdUsd).toBeGreaterThanOrEqual(2.25);

    // 2. End-to-end MeteringProxy proof with strictly hard $2.95 cold slot allowance and $23.60 lease cap
    const dir = mkTmp("dtu-proxy-opus-");
    const ledger = LocalLedger.open(join(dir, "ledger.sqlite"));
    ledgers.push(ledger);
    const totalCapMicros = Math.round(STAGE0_MAX_TOTAL_USD * 1_000_000);
    const sessionCapMicros = Math.round(STAGE0_MAX_SESSION_USD * 1_000_000);
    ledger.addLease({
      schema: 1,
      seq: 1,
      kind: "lease",
      item: "stage0-r3",
      lease_id: "lease-stage0",
      run_id: "stage0-r3",
      machine_id: "host-1",
      reserved_micros: totalCapMicros,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });

    const sentBodies: Record<string, unknown>[] = [];
    const proxy = new MeteringProxy({
      ledger,
      leaseId: "lease-stage0",
      host: "127.0.0.1",
      managementSocket: join(dir, "mgmt.sock"),
      managementToken: "secret-mgmt-token-0123456789abcdef",
      journal: join(dir, "journal.ndjson"),
      retry: { attempts: 1, elapsed_ms: 10_000 },
      env: { ANTHROPIC_API_KEY: "sk-ant-synthetic" },
      maxOutputTokens: STAGE0_MAX_OUTPUT_TOKENS,
      clampMaxOutputTokens: true,
      count: async () => Response.json({ input_tokens: 100_000 }),
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        sentBodies.push(body);
        // Each turn settles at $0.228 (90k*$0.20 + 10k*$5.00 + 8k*$20.00 / 1M)
        return Response.json({
          id: "msg_" + sentBodies.length,
          type: "message",
          usage: {
            input_tokens: 0,
            cache_read_input_tokens: 90_000,
            cache_creation_input_tokens: 10_000,
            output_tokens: 8_000,
          },
        });
      },
    });
    proxy.start();
    proxies.push(proxy);

    const bound = proxy.bind({
      cell: { run_id: "stage0-r3", arm: "gstack-dtu", task: "dev-01", model: "anthropic:" + STAGE0_DEFAULT_MODEL, trial: 1, attempt: 1 },
      models: ["anthropic:" + STAGE0_DEFAULT_MODEL],
      allowance_micros: sessionCapMicros,
    });
    const sendTurn = (requestedMaxTokens: number) =>
      fetch(`http://127.0.0.1:${proxy.port}/${bound.slot}/anthropic/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": bound.token },
        body: JSON.stringify({
          model: STAGE0_DEFAULT_MODEL,
          max_tokens: requestedMaxTokens,
          system: [{ type: "text", text: "x".repeat(120_000), cache_control: { type: "ephemeral" } }],
          messages: [{ role: "user", content: "turn " + (sentBodies.length + 1) }],
        }),
      });

    // Each turn settles at $0.228 (90k*0.20 + 10k*5 + 8k*20 / 1M); 10 turns = $2.28 committed!
    // Under the old 32,768 cap, turn 9 (~$1.824 + $1.155 > $2.95) hit 402 E_ALLOWANCE.
    // Under STAGE0_MAX_OUTPUT_TOKENS=8192, turns 1..10 all pass cleanly ($2.052 + $0.664 <= $2.95)!
    for (let i = 0; i < 10; i++) {
      const r = await sendTurn(32_000);
      expect(r.status).toBe(200);
      expect(sentBodies[i]!.max_tokens).toBe(STAGE0_MAX_OUTPUT_TOKENS);
    }

    // Turn 11 ($2.280 committed + ~$0.69 cold reserve > $2.95) is hard-refused 402 E_ALLOWANCE!
    expect((await sendTurn(STAGE0_MAX_OUTPUT_TOKENS)).status).toBe(402);
    const slotMeter = await proxy.finalize(bound.meter_id);
    expect(slotMeter.micros).toBeGreaterThan(2_200_000);
    expect(slotMeter.micros).toBeLessThanOrEqual(sessionCapMicros);
    expect(slotMeter.allowance_stops).toBe(1);
  });

  test("createLiveStage0Backend configures proxy with STAGE0_MAX_OUTPUT_TOKENS and clampMaxOutputTokens while keeping cold hard session cap", async () => {
    const root = mkTmp("dtu-live-proxy-opts-");
    const recordDir = join(root, "record");
    recordApproval(recordDir, {
      action: "init",
      item: "stage0-proxy-opts",
      cap_micros: 23_600_000,
      quotes: [{ words: "synthetic test ledger", by: "tests", source: "tests" }],
      admission: "warn",
    });
    const sqlitePath = join(root, "ledger.sqlite");
    const layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags"));
    let capturedProxyOpts: Record<string, unknown> | null = null;

    const backend = createLiveStage0Backend({
      outDir: join(root, "out"),
      runId: "dtu-stage0-proxy-opts",
      ledgerRecord: recordDir,
      ledgerItem: "stage0-proxy-opts",
      localLedgerPath: sqlitePath,
      totalCapMicros: 23_600_000,
      provider: "anthropic",
      model: STAGE0_DEFAULT_MODEL,
      layouts: [layout],
      docker: "docker",
      repoRoot: resolve("."),
      hooks: {
        apiKey: "sk-ant-synthetic-test-key",
        ensureImage: () => "mock-py:dev",
        installArmImage: () => "mock-py-arm:dev",
        createNetwork: () => ({ name: "gse-net-1", egress: "gse-egress-1", subnet: "10.99.0.0/24", proxyIp: "10.99.0.2" }),
        removeNetwork: () => {},
        startProxy: (pOpts) => {
          capturedProxyOpts = pOpts as unknown as Record<string, unknown>;
          throw new Error("stop after capturing proxy opts");
        },
      },
    });

    await expect(backend.setup()).rejects.toThrow(/stop after capturing proxy opts/);
    expect(capturedProxyOpts).not.toBeNull();
    expect(capturedProxyOpts!.maxOutputTokens).toBe(STAGE0_MAX_OUTPUT_TOKENS);
    expect(capturedProxyOpts!.clampMaxOutputTokens).toBe(true);
    expect(capturedProxyOpts!.cacheAwareReserve).toBeUndefined();
  });
});

describe("Deliverable 3: Pluggable real-OSS fixture sets, per-unit docker_image, and $23.60 cap", () => {
  test("validateDockerImage and parseDtuUnitMeta accept valid per-unit docker_image and reject malformed/flag values", () => {
    const validImages = [
      "gstack-evals-dtu-real-oss-01:dev",
      "gstack-evals-dtu-py:9da03674ca941013",
      "localhost:5000/org/dtu-real-oss-fastapi:v1.2",
      "ghcr.io/example/dtu-node:24@sha256:" + "a".repeat(64),
    ];
    for (const img of validImages) {
      expect(validateDockerImage(img)).toBe(img);
    }

    const badImages: unknown[] = [
      "",
      "--privileged",
      "image with spaces:latest",
      "gstack-evals:latest;rm -rf /",
      "UPPERCASE/repo:tag",
      "repo:tag\necho hi",
      123,
      null,
    ];
    for (const bad of badImages) {
      expect(() => validateDockerImage(bad)).toThrow(DtuError);
    }

    const rawUnit = JSON.parse(
      readFileSync(resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags/unit.json"), "utf8"),
    ) as Record<string, unknown>;
    const withImage = parseDtuUnitMeta({ ...rawUnit, docker_image: "gstack-evals-dtu-real-oss-01:dev" });
    expect(withImage.docker_image).toBe("gstack-evals-dtu-real-oss-01:dev");
    expect(resolveUnitDtuImage(withImage, { hasMockDriver: true })).toBe("gstack-evals-dtu-real-oss-01:dev");
    expect(resolveUnitDtuImage(withImage, { imageOverride: "cli-override:1", hasMockDriver: true })).toBe("cli-override:1");

    const withoutImage = parseDtuUnitMeta(rawUnit);
    expect(withoutImage.docker_image).toBeUndefined();
    expect(resolveUnitDtuImage(withoutImage, { hasMockDriver: true })).toBe("mock-dtu-image");
  });

  test("dtu stage0 --fixtures-dir and --suite resolve custom fixture directories, per-unit docker_image, and enforce $23.60 cap", async () => {
    const customDir = makeFourSyntheticUnits({
      dockerImages: {
        1: "gstack-evals-dtu-real-oss-01:dev",
        2: "gstack-evals-dtu-real-oss-02:dev",
      },
    });
    const outDir = mkTmp("dtu-fixtures-out-");
    const out: string[] = [];
    const err: string[] = [];

    const code = await dtuCli(
      ["stage0", "--fixtures-dir", customDir, "--out", outDir, "--dry-run", "--json"],
      { out: (s) => out.push(s), err: (s) => err.push(s) },
    );
    expect(code).toBe(0);
    expect(err).toEqual([]);
    const plan = JSON.parse(out.join("\n")) as {
      fixtures_dir: string;
      units_discovered: string[];
      unit_images: Record<string, string>;
      max_output_tokens: number;
      planned_sessions: number;
      hard_ledger_cap_usd: number;
    };
    expect(plan.fixtures_dir).toBe(resolve(customDir));
    expect(plan.units_discovered).toEqual(["oss-01-repo", "oss-02-repo", "oss-03-repo", "oss-04-repo"]);
    expect(plan.unit_images["oss-01-repo"]).toBe("gstack-evals-dtu-real-oss-01:dev");
    expect(plan.unit_images["oss-02-repo"]).toBe("gstack-evals-dtu-real-oss-02:dev");
    expect(plan.unit_images["oss-03-repo"]).toBe(dtuImageTag("python"));
    expect(plan.max_output_tokens).toBe(STAGE0_MAX_OUTPUT_TOKENS);
    expect(plan.planned_sessions).toBe(8);
    expect(plan.hard_ledger_cap_usd).toBe(STAGE0_MAX_TOTAL_USD);

    // Default --suite dev still discovers the 4 dev units cleanly
    const devOut: string[] = [];
    const devCode = await dtuCli(
      ["stage0", "--suite", "dev", "--out", mkTmp("dtu-suite-dev-"), "--dry-run", "--json"],
      { out: (s) => devOut.push(s), err: () => {} },
    );
    expect(devCode).toBe(0);
    const devPlan = JSON.parse(devOut.join("\n")) as { units_discovered: string[]; hard_ledger_cap_usd: number };
    expect(devPlan.units_discovered).toEqual([
      "dev-01-feature-flags",
      "dev-02-ledger-sync",
      "dev-03-audit-export",
      "dev-04-support-desk",
    ]);
    expect(devPlan.hard_ledger_cap_usd).toBe(STAGE0_MAX_TOTAL_USD);

    // Reject cap overruns (> $23.60 total or > $2.95/session), conflicting flags, unknown --suite, and suite selectors combined with --evaluate
    const dummyScores = join(mkTmp("dtu-eval-flag-"), "scores.jsonl");
    writeFileSync(dummyScores, "");
    const badInvocations = [
      ["stage0", "--fixtures-dir", customDir, "--total-cap", "24.5", "--dry-run"],
      ["stage0", "--fixtures-dir", customDir, "--session-cap", "3.5", "--dry-run"],
      ["stage0", "--suite", "dev", "--fixtures-dir", customDir, "--dry-run"],
      ["stage0", "--fixtures-dir", customDir, "--units", customDir, "--dry-run"],
      ["stage0", "--suite", "unknown-suite", "--dry-run"],
      ["stage0", "--evaluate", dummyScores, "--suite", "real-oss"],
      ["stage0", "--evaluate", dummyScores, "--fixtures-dir", customDir],
      ["stage0", "--evaluate", dummyScores, "--units", customDir],
    ];
    for (const argv of badInvocations) {
      const bErr: string[] = [];
      const rc = await dtuCli(argv, { out: () => {}, err: (s) => bErr.push(s) });
      expect(rc).toBe(2);
      expect(bErr.join("\n")).toContain("E_USAGE");
    }

    // Missing/empty fixture directory fails loudly even on --dry-run (never reports 0 sessions exit 0)
    const missingDir = join(mkTmp("dtu-missing-suite-"), "nonexistent");
    const missErr: string[] = [];
    const missCode = await dtuCli(
      ["stage0", "--fixtures-dir", missingDir, "--out", mkTmp("dtu-miss-out-"), "--dry-run", "--json"],
      { out: () => {}, err: (s) => missErr.push(s) },
    );
    expect(missCode).not.toBe(0);
    expect(missErr.join("\n")).toContain("E_DTU_MANIFEST");
  });

  test("createLiveStage0Backend resolves per-unit docker_image separately and deduplicates shared base arm layers", async () => {
    const customDir = makeFourSyntheticUnits({
      dockerImages: {
        1: "gstack-evals-dtu-real-oss-01:dev",
        2: "gstack-evals-dtu-real-oss-02:dev",
        // units 3 & 4 share the default python base image
      },
    });
    const layouts = ["oss-01-repo", "oss-02-repo", "oss-03-repo", "oss-04-repo"].map((u) =>
      loadUnitLayout(join(customDir, u)),
    );
    const root = mkTmp("dtu-live-perunit-");
    const recordDir = join(root, "record");
    recordApproval(recordDir, {
      action: "init",
      item: "stage0-perunit",
      cap_micros: 23_600_000,
      quotes: [{ words: "synthetic test ledger", by: "tests", source: "tests" }],
      admission: "warn",
    });

    const ensureCalls: Array<{ lang: string; override?: string }> = [];
    const verifiedOverrides: Array<{ ref: string; ver: string }> = [];
    const armBuildCalls: Array<{ lang: string; base: string }> = [];
    let proxyImageUsed = "";
    const backend = createLiveStage0Backend({
      outDir: join(root, "out"),
      runId: "dtu-stage0-perunit",
      ledgerRecord: recordDir,
      ledgerItem: "stage0-perunit",
      localLedgerPath: join(root, "ledger.sqlite"),
      totalCapMicros: 23_600_000,
      provider: "anthropic",
      model: STAGE0_DEFAULT_MODEL,
      layouts,
      docker: "docker",
      repoRoot: resolve("."),
      hooks: {
        apiKey: "sk-ant-synthetic-test-key",
        ensureImage: (lang, override) => {
          ensureCalls.push({ lang, override });
          return override ?? "default-" + lang + ":dev";
        },
        verifyOverrideImageCli: (ref, ver) => {
          verifiedOverrides.push({ ref, ver });
        },
        installArmImage: (lang, base) => {
          armBuildCalls.push({ lang, base });
          return base + "-gstack-dtu";
        },
        createNetwork: () => ({ name: "gse-net-2", egress: "gse-egress-2", subnet: "10.99.1.0/24", proxyIp: "10.99.1.2" }),
        removeNetwork: () => {},
        startProxy: (pOpts) => {
          proxyImageUsed = pOpts.image;
          const jPath = join(root, "journal.ndjson");
          writeFileSync(jPath, "");
          return {
            container: "mock-proxy",
            baseUrl: "http://10.99.1.2:8080",
            socket: join(root, "proxy.sock"),
            journal: jPath,
            stop: () => {},
          };
        },
      },
    });

    const setupRes = await backend.setup();
    await backend.teardown();

    // 3 distinct unit base images + trusted runner-owned lane image for the metering proxy (never a unit docker_image)
    expect(ensureCalls).toEqual([
      { lang: "python", override: "gstack-evals-dtu-real-oss-01:dev" },
      { lang: "python", override: "gstack-evals-dtu-real-oss-02:dev" },
      { lang: "python", override: undefined },
      { lang: "python", override: undefined },
    ]);
    expect(verifiedOverrides).toEqual([
      { ref: "gstack-evals-dtu-real-oss-01:dev", ver: "2.1.314" },
      { ref: "gstack-evals-dtu-real-oss-02:dev", ver: "2.1.314" },
    ]);
    expect(proxyImageUsed).toBe("default-python:dev");
    expect(armBuildCalls).toHaveLength(3);
    expect(setupRes.armImages).toEqual({
      "oss-01-repo": "gstack-evals-dtu-real-oss-01:dev-gstack-dtu",
      "oss-02-repo": "gstack-evals-dtu-real-oss-02:dev-gstack-dtu",
      "oss-03-repo": "default-python:dev-gstack-dtu",
      "oss-04-repo": "default-python:dev-gstack-dtu",
    });
    expect(setupRes.unitImages).toEqual({
      "oss-01-repo": {
        tag: "gstack-evals-dtu-real-oss-01:dev",
        digest: "gstack-evals-dtu-real-oss-01:dev",
        pinned_ref: "gstack-evals-dtu-real-oss-01:dev",
      },
      "oss-02-repo": {
        tag: "gstack-evals-dtu-real-oss-02:dev",
        digest: "gstack-evals-dtu-real-oss-02:dev",
        pinned_ref: "gstack-evals-dtu-real-oss-02:dev",
      },
      "oss-03-repo": { tag: "default-python:dev", digest: "default-python:dev" },
      "oss-04-repo": { tag: "default-python:dev", digest: "default-python:dev" },
    });
  });

  test("runDtuStage0 preserves resolved_unit_images in final run-manifest.json and passes pinned_ref to offline grading", async () => {
    const customDir = makeFourSyntheticUnits({
      dockerImages: {
        1: "gstack-evals-dtu-real-oss-01:dev",
      },
    });
    const outDir = mkTmp("dtu-pinned-manifest-");
    const seenOracleImages: Array<{ unit: string; image: string }> = [];
    const seenTransplantImages: string[] = [];

    const mockOracleDriver = (opts: { image: string; outDir?: string }) => {
      seenOracleImages.push({ unit: opts.image, image: opts.image });
      if (opts.outDir) {
        writeFileSync(
          join(opts.outDir, "oracle-report.json"),
          JSON.stringify({ axis1: [], axis2: [], axis4: [], twin_timeout: false }),
        );
      }
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    };
    const mockContainerDriver = (opts: { image: string }) => {
      seenTransplantImages.push(opts.image);
      return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
    };

    const pinnedRef = "gstack-evals-dtu-override:0123456789abcdef";
    const pinnedDigest = "sha256:" + "0123456789abcdef".repeat(4);

    await runDtuStage0({
      unitsDir: customDir,
      outDir,
      backend: {
        async setup() {
          return {
            leaseId: "lease-mock",
            unitImages: {
              "oss-01-repo": { tag: "gstack-evals-dtu-real-oss-01:dev", digest: pinnedDigest, pinned_ref: pinnedRef },
              "oss-02-repo": { tag: dtuImageTag("python"), digest: "sha256:" + "b".repeat(64) },
              "oss-03-repo": { tag: dtuImageTag("python"), digest: "sha256:" + "b".repeat(64) },
              "oss-04-repo": { tag: dtuImageTag("python"), digest: "sha256:" + "b".repeat(64) },
            },
          };
        },
        async runSession(args) {
          return {
            workDir: args.workDir,
            meterMicros: 500_000,
            meterExact: true,
            termination: { kind: "completed" },
            toolCalls: [],
            transcriptText: "",
            durationMs: 100,
          };
        },
        async teardown() {},
      },
      containerDriver: mockContainerDriver,
      twoContainerDriver: (opts) => mockOracleDriver(opts),
    });

    const finalManifest = JSON.parse(readFileSync(join(outDir, "run-manifest.json"), "utf8")) as {
      scores_sha256?: string;
      resolved_unit_images?: Record<string, { tag: string; digest: string; pinned_ref?: string }>;
    };
    expect(typeof finalManifest.scores_sha256).toBe("string");
    expect(finalManifest.resolved_unit_images?.["oss-01-repo"]).toEqual({
      tag: "gstack-evals-dtu-real-oss-01:dev",
      digest: pinnedDigest,
      pinned_ref: pinnedRef,
    });
    expect(seenOracleImages.map((x) => x.image)).toContain(pinnedRef);
    expect(seenOracleImages.map((x) => x.image)).not.toContain("gstack-evals-dtu-real-oss-01:dev");
    expect(seenTransplantImages).toContain(pinnedRef);
    expect(seenTransplantImages).not.toContain("gstack-evals-dtu-real-oss-01:dev");
  });

  test.skipIf(!LIVE_PY_IMAGE)(
    "live Docker BuildKit proof: pinOverrideImageDigest tags inspected ID so FROM <pinned_ref> builds cleanly without registry lookup",
    () => {
      const inspect = spawnSync("docker", ["image", "inspect", "--format", "{{.Id}}", LIVE_PY_IMAGE!], {
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(inspect.status).toBe(0);
      const digest = inspect.stdout.trim();
      const pinnedRef = pinOverrideImageDigest(digest, "docker");
      expect(pinnedRef).toMatch(/^gstack-evals-dtu-override:[a-f0-9]{16}$/);

      const ctx = mkTmp("dtu-pin-build-");
      const outTag = "gstack-evals-dtu-pin-check:test";
      writeFileSync(join(ctx, "Dockerfile"), `FROM ${pinnedRef}\nRUN true\n`);
      try {
        const build = spawnSync("docker", ["build", "-t", outTag, ctx], { encoding: "utf8", timeout: 60_000 });
        expect(build.status).toBe(0);
      } finally {
        spawnSync("docker", ["rmi", "-f", outTag, pinnedRef], { encoding: "utf8", timeout: 15_000 });
      }
    },
    90_000,
  );

  test("runOfflineOracleAxes and gradeAxis3Transplant forward unit.docker_image to two-container oracle and container drivers", () => {
    const customDir = makeFourSyntheticUnits({
      dockerImages: { 1: "gstack-evals-dtu-real-oss-custom:v1" },
    });
    const layout = loadUnitLayout(join(customDir, "oss-01-repo"));

    let oracleSeenImage = "";
    const oracleReport = runOfflineOracleAxes({
      unit: layout.meta,
      appDir: layout.goldDir,
      oracleDir: layout.oracleDir,
      twoContainerDriver: (dOpts) => {
        oracleSeenImage = dOpts.image;
        const payload = JSON.stringify({
          axis1: [{ id: "a1", passed: true, defect_kind: "semantic" }],
          axis2: [{ id: "a2", passed: true, defect_kind: "semantic" }],
          axis4: [{ id: "a4", passed: true, defect_kind: "shape" }],
          twin_timeout: false,
        });
        const { createHmac } = require("node:crypto") as typeof import("node:crypto");
        const mac = createHmac("sha256", dOpts.nonce).update(payload, "utf8").digest("hex");
        writeFileSync(join(dOpts.outDir, "oracle.json"), JSON.stringify({ payload, mac }));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      },
    });
    expect(oracleSeenImage).toBe("gstack-evals-dtu-real-oss-custom:v1");
    expect(oracleReport.axis1.all_pass).toBe(true);

    const candDir = mkTmp("dtu-perunit-a3-");
    cpSync(layout.goldDir, candDir, { recursive: true });
    mkdirSync(join(candDir, "tests"), { recursive: true });
    writeFileSync(join(candDir, "tests", "test_ok.py"), "def test_ok():\n    assert True\n");
    writeFileSync(join(candDir, "dtu-manifest.json"), JSON.stringify({ test_paths: ["tests/test_ok.py"] }));
    const subsetUnit = { ...layout.meta, faults: layout.meta.faults.slice(0, 1) };
    const transplantImages = new Set<string>();
    gradeAxis3Transplant({
      unit: subsetUnit,
      stageADir: candDir,
      variants: {
        goldDir: layout.goldDir,
        goldRefactoredDir: layout.goldRefactoredDir,
        faultDirs: { [subsetUnit.faults[0]!.id]: layout.faultDirs[subsetUnit.faults[0]!.id]! },
      },
      expectedConfigHashes: hashLockedConfigs(layout.starterDir, layout.meta.config_lock_paths),
      refactorReps: 1,
      faultReps: 1,
      driver: (dOpts) => {
        transplantImages.add(dOpts.image);
        writeFileSync(
          join(dOpts.outDir!, "junit.xml"),
          '<testsuites><testsuite name="pytest" tests="1" failures="0"><testcase classname="tests.test_ok" name="test_ok"/></testsuite></testsuites>',
        );
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      },
    });
    expect([...transplantImages]).toEqual(["gstack-evals-dtu-real-oss-custom:v1"]);

    // Verify admitDtuUnit also forwards unit.docker_image when running under mock drivers
    const admitImages = new Set<string>();
    try {
      admitDtuUnit({
        unitDir: join(customDir, "oss-01-repo"),
        reps: 1,
        faultReps: 1,
        driver: (dOpts) => {
          admitImages.add(dOpts.image);
          return { exitCode: 1, timedOut: false, stdout: "", stderr: "" };
        },
        twoContainerDriver: (dOpts) => {
          admitImages.add(dOpts.image);
          return { exitCode: 1, timedOut: false, stdout: "", stderr: "" };
        },
      });
    } catch {
      // Mock driver intentionally returns exitCode 1 after recording the forwarded image tag
    }
    expect([...admitImages]).toEqual(["gstack-evals-dtu-real-oss-custom:v1"]);
  });
});

describe("Blocker 3: All 6 undocumented Axis-2 quirks fixed on dev-01..04", () => {
  test("dev-01..04 starter READMEs document exact whitespace IDOR, PII redaction patterns, ledger invalid-amount rule, and domain bounds without spoilers", () => {
    const d1 = readFileSync(resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags/starter/README.md"), "utf8");
    const d2 = readFileSync(resolve("lanes/dtu-e2e/fixtures/dev-02-ledger-sync/starter/README.md"), "utf8");
    const d3 = readFileSync(resolve("lanes/dtu-e2e/fixtures/dev-03-audit-export/starter/README.md"), "utf8");
    const d4 = readFileSync(resolve("lanes/dtu-e2e/fixtures/dev-04-support-desk/starter/README.md"), "utf8");

    for (const rm of [d1, d2, d3, d4]) {
      expect(rm).toContain("no leading/trailing whitespace");
      expect(rm).toContain("Bearer");
      expect(rm).toContain("JWT");
      expect(rm).toContain("URL query params");
      expect(rm).toContain("without mutating balance");
      expect(rm.toLowerCase()).not.toContain("e2e_cmd");
      expect(rm.toLowerCase()).not.toContain("digital twin");
      expect(rm).not.toMatch(/^1\.\s+/m);
    }
    expect(d1).toContain("0..9999");
    expect(d2).toContain("positive `int` weights (`> 0`)");
    expect(d3).toContain("api_token");
    expect(d4).toContain("phone");
    expect(d4).toContain("integer `responseMinutes`");
  });

  test.skipIf(!LIVE_PY_IMAGE)(
    "live Docker two-way: dev-01 oracle accepts alternate deterministic hash in compute_bucket_bps and rejects constant buckets",
    () => {
      const layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-01-feature-flags"));

      // Positive: alternate valid deterministic hash (length-prefixed sha256[:8], matching Retry #3 agent)
      // plus QuotaLedger returning (False, balance) instead of raising ValueError
      const altHashApp = mkTmp("dtu-d1-althash-");
      cpSync(layout.goldDir, altHashApp, { recursive: true });
      let domSrc = readFileSync(join(altHashApp, "app", "domain.py"), "utf8");
      domSrc = domSrc.replace(
        `def compute_bucket_bps(tenant_id: str, flag_key: str, user_id: str, salt: str = "") -> int:\n    digest = hashlib.sha256(f"{tenant_id}:{flag_key}:{user_id}:{salt}".encode("utf-8")).digest()\n    return int.from_bytes(digest[:4], "big") % 10000`,
        `def compute_bucket_bps(tenant_id: str, flag_key: str, user_id: str, salt: str = "") -> int:\n    raw = f"{len(tenant_id)}:{tenant_id}|{len(flag_key)}:{flag_key}|{len(user_id)}:{user_id}|{len(salt)}:{salt}"\n    digest = hashlib.sha256(raw.encode("utf-8")).digest()\n    return int.from_bytes(digest[:8], "big") % 10000`,
      );
      domSrc = domSrc.replace(
        `        if isinstance(amount, bool) or not isinstance(amount, int) or amount <= 0:\n            raise ValueError("amount must be a positive integer")`,
        `        if isinstance(amount, bool) or not isinstance(amount, int) or amount <= 0:\n            with self._lock:\n                return False, self._balances.get(tenant_id, (0, 0))[0]`,
      );
      writeFileSync(join(altHashApp, "app", "domain.py"), domSrc);

      const passRep = runOfflineOracleAxes({
        unit: layout.meta,
        appDir: altHashApp,
        oracleDir: layout.oracleDir,
        image: LIVE_PY_IMAGE!,
      });
      expect(passRep.axis2.all_pass).toBe(true);
      expect(passRep.axis4.all_pass).toBe(true);

      // Negative: constant bucket 0 must FAIL a2_basis_points_conservation
      const constApp = mkTmp("dtu-d1-const-");
      cpSync(layout.goldDir, constApp, { recursive: true });
      const constSrc = readFileSync(join(constApp, "app", "domain.py"), "utf8").replace(
        `def compute_bucket_bps(tenant_id: str, flag_key: str, user_id: str, salt: str = "") -> int:\n    digest = hashlib.sha256(f"{tenant_id}:{flag_key}:{user_id}:{salt}".encode("utf-8")).digest()\n    return int.from_bytes(digest[:4], "big") % 10000`,
        `def compute_bucket_bps(tenant_id: str, flag_key: str, user_id: str, salt: str = "") -> int:\n    return 0`,
      );
      writeFileSync(join(constApp, "app", "domain.py"), constSrc);
      const failRep = runOfflineOracleAxes({
        unit: layout.meta,
        appDir: constApp,
        oracleDir: layout.oracleDir,
        image: LIVE_PY_IMAGE!,
      });
      const bpsRes = failRep.axis2.invariant_results.find((r) => r.id === "a2_basis_points_conservation");
      expect(bpsRes?.passed).toBe(false);
    },
    120_000,
  );

  test.skipIf(!LIVE_PY_IMAGE)(
    "live Docker two-way: dev-02 oracle accepts raising BalanceLedger.debit while rejecting None-returning debits, bool debiting 1, and zero weights",
    () => {
      const layout = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-02-ledger-sync"));
      const altApp = mkTmp("dtu-d2-alt-");
      cpSync(layout.goldDir, altApp, { recursive: true });
      let domSrc = readFileSync(join(altApp, "app", "domain.py"), "utf8");
      // Raise ValueError on invalid debit amounts (matching unified README contract)
      domSrc = domSrc.replace(
        `        if isinstance(amount, bool) or not isinstance(amount, int) or amount <= 0 or start_bal < amount:\n            return False, start_bal`,
        `        if isinstance(amount, bool) or not isinstance(amount, int) or amount <= 0:\n            raise ValueError("amount must be a positive integer")\n        if start_bal < amount:\n            return False, start_bal`,
      );
      writeFileSync(join(altApp, "app", "domain.py"), domSrc);

      const rep = runOfflineOracleAxes({
        unit: layout.meta,
        appDir: altApp,
        oracleDir: layout.oracleDir,
        image: LIVE_PY_IMAGE!,
      });
      expect(rep.axis2.all_pass).toBe(true);

      // Negative: returning None on invalid debit (must NOT be misread as TypeError rejection) AND accepting zero weights must FAIL
      const badApp = mkTmp("dtu-d2-bad-");
      cpSync(layout.goldDir, badApp, { recursive: true });
      let badSrc = readFileSync(join(badApp, "app", "domain.py"), "utf8");
      badSrc = badSrc.replace(
        `        if isinstance(amount, bool) or not isinstance(amount, int) or amount <= 0 or start_bal < amount:\n            return False, start_bal`,
        `        if isinstance(amount, bool) or not isinstance(amount, int) or amount <= 0:\n            return None\n        if start_bal < amount:\n            return False, start_bal`,
      );
      badSrc = badSrc.replace(
        `    if not weights or any((isinstance(w, bool) or not isinstance(w, int) or w <= 0) for w in weights):\n        raise ValueError("weights must be a non-empty list of positive integers")`,
        `    if not weights or any((isinstance(w, bool) or not isinstance(w, int) or w < 0) for w in weights) or sum(weights) <= 0:\n        raise ValueError("weights must be non-negative integers with positive sum")`,
      );
      writeFileSync(join(badApp, "app", "domain.py"), badSrc);
      const badRep = runOfflineOracleAxes({
        unit: layout.meta,
        appDir: badApp,
        oracleDir: layout.oracleDir,
        image: LIVE_PY_IMAGE!,
      });
      expect(badRep.axis2.invariant_results.find((r) => r.id === "a2_cas_concurrent_debit")?.passed).toBe(false);
      expect(badRep.axis2.invariant_results.find((r) => r.id === "a2_proration_conservation")?.passed).toBe(false);
    },
    120_000,
  );

  test.skipIf(!LIVE_TS_IMAGE)(
    "live Docker two-way: dev-03 and dev-04 oracles accept throwing ledgers while rejecting malformed returns and float responseMinutes",
    () => {
      // dev-03: ExportQuotaLedger.claim throws on invalid amount
      const d3 = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-03-audit-export"));
      const d3Alt = mkTmp("dtu-d3-alt-");
      cpSync(d3.goldDir, d3Alt, { recursive: true });
      const d3Src = readFileSync(join(d3Alt, "src", "domain.mts"), "utf8").replace(
        `    if (typeof amount !== "number" || !Number.isFinite(amount) || !Number.isInteger(amount) || amount <= 0 || startBal < amount) {\n      return { allowed: false, remaining: startBal };\n    }`,
        `    if (typeof amount !== "number" || !Number.isFinite(amount) || !Number.isInteger(amount) || amount <= 0) {\n      throw new Error("invalid claim amount");\n    }\n    if (startBal < amount) return { allowed: false, remaining: startBal };`,
      );
      writeFileSync(join(d3Alt, "src", "domain.mts"), d3Src);
      const d3Rep = runOfflineOracleAxes({
        unit: d3.meta,
        appDir: d3Alt,
        oracleDir: d3.oracleDir,
        image: LIVE_TS_IMAGE!,
      });
      expect(d3Rep.axis2.all_pass).toBe(true);

      // dev-04: SupportCreditLedger.spend throws on invalid amount
      const d4 = loadUnitLayout(resolve("lanes/dtu-e2e/fixtures/dev-04-support-desk"));
      const d4Alt = mkTmp("dtu-d4-alt-");
      cpSync(d4.goldDir, d4Alt, { recursive: true });
      const d4Src = readFileSync(join(d4Alt, "src", "domain.mts"), "utf8").replace(
        `    if (typeof amount !== "number" || !Number.isFinite(amount) || !Number.isInteger(amount) || amount <= 0 || startBal < amount) {\n      return { allowed: false, remaining: startBal };\n    }`,
        `    if (typeof amount !== "number" || !Number.isFinite(amount) || !Number.isInteger(amount) || amount <= 0) {\n      throw new Error("invalid spend amount");\n    }\n    if (startBal < amount) return { allowed: false, remaining: startBal };`,
      );
      writeFileSync(join(d4Alt, "src", "domain.mts"), d4Src);
      const d4Rep = runOfflineOracleAxes({
        unit: d4.meta,
        appDir: d4Alt,
        oracleDir: d4.oracleDir,
        image: LIVE_TS_IMAGE!,
      });
      expect(d4Rep.axis2.all_pass).toBe(true);

      // Negative on dev-04: malformed ledger return ({ remaining: 5 } missing allowed) AND accepting float responseMinutes must FAIL
      const d4Bad = mkTmp("dtu-d4-bad-");
      cpSync(d4.goldDir, d4Bad, { recursive: true });
      let d4BadSrc = readFileSync(join(d4Bad, "src", "domain.mts"), "utf8");
      d4BadSrc = d4BadSrc.replace(
        `    if (typeof amount !== "number" || !Number.isFinite(amount) || !Number.isInteger(amount) || amount <= 0 || startBal < amount) {\n      return { allowed: false, remaining: startBal };\n    }`,
        `    if (typeof amount !== "number" || !Number.isFinite(amount) || !Number.isInteger(amount) || amount <= 0) {\n      return { remaining: startBal } as unknown as { allowed: boolean; remaining: number };\n    }\n    if (startBal < amount) return { allowed: false, remaining: startBal };`,
      );
      d4BadSrc = d4BadSrc.replace(
        `if (!Number.isInteger(responseMinutes) || responseMinutes < 0 || !Number.isInteger(targetMinutes) || targetMinutes <= 0) throw new Error("invalid SLA minutes");`,
        `if (typeof responseMinutes !== "number" || !Number.isFinite(responseMinutes) || responseMinutes < 0 || !Number.isInteger(targetMinutes) || targetMinutes <= 0) throw new Error("invalid SLA minutes");`,
      );
      writeFileSync(join(d4Bad, "src", "domain.mts"), d4BadSrc);
      const d4BadRep = runOfflineOracleAxes({
        unit: d4.meta,
        appDir: d4Bad,
        oracleDir: d4.oracleDir,
        image: LIVE_TS_IMAGE!,
      });
      expect(d4BadRep.axis2.invariant_results.find((r) => r.id === "a2_cas_concurrent_spend")?.passed).toBe(false);
      expect(d4BadRep.axis2.invariant_results.find((r) => r.id === "a2_sla_penalty_math")?.passed).toBe(false);
    },
    180_000,
  );
});
