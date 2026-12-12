import { describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import {
  catalogEffort,
  codexArgs,
  codexDriver,
  defaultCodexCatalogPath,
  GPT63_ASTRA_CATALOG_SHA256,
  GPT63_ASTRA_LANEB_CATALOG_PATH,
  GPT63_ASTRA_MODEL,
  GPT63_ASTRA_TRIAL_CATALOG_PATH,
  GPT63_ASTRA_TRIAL_CODEX_BIN,
  needsGpt63AstraCatalog,
  offersAsyncQuestion,
  PROJECT_DOC_MAX_BYTES_KEY,
  resolveCodexSettings,
  verifyCodexCatalogJson,
} from "../../src/adapters/codex/driver.ts";
import { codexHostVersion, codexSessionFor } from "../../src/adapters/host.ts";
import { dockerDirFindings } from "../../src/rig/pins.ts";
import { captureArgv, isPlainCodexArm, parseCodexArms } from "../../src/trial/review/codex.ts";
import { main as reviewUnitsMain } from "../../src/trial/review/cli.ts";
import type { AgentSession } from "../../src/trial/sandbox.ts";

const REPO = resolve(import.meta.dir, "../..");
const PROXY = { baseUrl: "http://127.0.0.1:8787", slot: "s1", token: "tok" };

function fakeSpawn(code: number, stdout = "", stderr = ""): ChildProcess {
  const proc = new EventEmitter() as ChildProcess;
  const out = new PassThrough();
  const err = new PassThrough();
  const inp = new PassThrough();
  (proc as unknown as { stdout: PassThrough }).stdout = out;
  (proc as unknown as { stderr: PassThrough }).stderr = err;
  (proc as unknown as { stdin: PassThrough }).stdin = inp;
  proc.kill = () => true;
  queueMicrotask(() => {
    if (stdout) out.write(stdout);
    out.end();
    if (stderr) err.write(stderr);
    err.end();
    proc.emit("close", code, null);
  });
  return proc;
}

function makeFakeSession(handler: (argv: string[]) => ChildProcess): { session: AgentSession; calls: string[][] } {
  const calls: string[][] = [];
  const session: AgentSession = {
    exec() {
      throw new Error("unexpected exec");
    },
    spawn(argv: string[]) {
      calls.push([...argv]);
      return handler(argv);
    },
    stop() {},
  };
  return { session, calls };
}

describe("GPT-6.3 Astra Codex catalog override (keyless, two-way)", () => {
  test("auto-injects baked model_catalog_json for gpt-6.3-astra and validates explicit overrides", () => {
    expect(needsGpt63AstraCatalog("gpt-6.3-astra")).toBe(true);
    expect(needsGpt63AstraCatalog("openai/gpt-6.3-astra")).toBe(true);
    expect(needsGpt63AstraCatalog("gpt-6.2-sol")).toBe(false);
    expect(catalogEffort("gpt-6.3-astra")).toBe("low");
    expect(catalogEffort("openai/gpt-6.3-astra")).toBe("low");
    expect(offersAsyncQuestion("gpt-6.3-astra")).toBe(true);

    // 0.166.0 tables stay untouched for gpt-6.2-sol / gpt-6.2-astra
    expect(catalogEffort("gpt-6.2-sol")).toBeNull();
    expect(offersAsyncQuestion("gpt-6.2-sol")).toBe(false);

    expect(defaultCodexCatalogPath("gpt-6.3-astra", "/opt/codex-0.170.0/bin/codex")).toBe(GPT63_ASTRA_TRIAL_CATALOG_PATH);
    expect(defaultCodexCatalogPath("gpt-6.3-astra", "/opt/laneb/codex/bin/codex")).toBe(GPT63_ASTRA_LANEB_CATALOG_PATH);
    expect(defaultCodexCatalogPath("gpt-6.3-astra")).toBeNull();
    expect(defaultCodexCatalogPath("gpt-6.3-astra", "codex")).toBeNull();
    expect(defaultCodexCatalogPath("gpt-6.2-sol", "/opt/codex-0.170.0/bin/codex")).toBeNull();
    expect(() => resolveCodexSettings({ model: GPT63_ASTRA_MODEL, settings: {} })).toThrow(/E_USAGE.*0.170.0/);

    const trialArgv = codexArgs({ model: GPT63_ASTRA_MODEL, provider: "openai", proxy: PROXY, effort: "high", bin: "/opt/codex-0.170.0/bin/codex" });
    expect(trialArgv).toContain('model_catalog_json="/opt/codex-0.170.0/model_catalog_gpt63.json"');
    const lanebArgv = codexArgs({ model: GPT63_ASTRA_MODEL, provider: "openai", proxy: PROXY, effort: "high", bin: "/opt/laneb/codex/bin/codex" }, "thr-1");
    expect(lanebArgv).toContain('model_catalog_json="/opt/laneb/codex/model_catalog_gpt63.json"');
    expect(lanebArgv.slice(-3)).toEqual(["resume", "thr-1", "-"]);

    const solArgv = codexArgs({ model: "gpt-6.2-sol", provider: "openai", proxy: PROXY, effort: "high" });
    expect(solArgv.some((a) => a.startsWith("model_catalog_json="))).toBe(false);

    // Planted-bad overrides fail closed
    expect(() => resolveCodexSettings({ model: GPT63_ASTRA_MODEL, modelCatalogJson: "/a.json", settings: { model_catalog_json: "/b.json" } })).toThrow(/not both/);
    expect(() => resolveCodexSettings({ model: GPT63_ASTRA_MODEL, modelCatalogJson: "relative.json" })).toThrow(/single-line absolute path/);
    expect(() => resolveCodexSettings({ model: GPT63_ASTRA_MODEL, settings: { model_catalog_json: "/bad\npath.json" } })).toThrow(/single-line absolute path/);
    expect(() => resolveCodexSettings({ model: GPT63_ASTRA_MODEL, settings: { model_catalog_json: 123 } })).toThrow(/single-line absolute path/);
  });

  test("verifyCodexCatalogJson accepts valid Code Mode catalog and rejects tampered, missing-slug, or degraded catalogs", () => {
    const validCustom = Buffer.from(JSON.stringify({
      models: [{ slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", apply_patch_tool_type: "freeform", shell_type: "unified_exec" }],
    }));
    const ok = verifyCodexCatalogJson(validCustom, "gpt-6.3-astra", "/tmp/custom-catalog.json");
    expect(ok.ok).toBe(true);

    // Baked path enforces exact pinned sha256
    const tamperedBaked = verifyCodexCatalogJson(validCustom, "gpt-6.3-astra", GPT63_ASTRA_TRIAL_CATALOG_PATH);
    expect(tamperedBaked.ok).toBe(false);
    if (!tamperedBaked.ok) expect(tamperedBaked.reason).toContain("not pinned " + GPT63_ASTRA_CATALOG_SHA256);

    // Missing gpt-6.3-astra slug rejected
    const missingSlug = verifyCodexCatalogJson(Buffer.from(JSON.stringify({ models: [{ slug: "gpt-6.2-sol" }] })), "gpt-6.3-astra", "/tmp/custom.json");
    expect(missingSlug.ok).toBe(false);
    if (!missingSlug.ok) expect(missingSlug.reason).toContain("no entry for gpt-6.3-astra");

    // Degraded non-Code-Mode entry rejected
    const degraded = verifyCodexCatalogJson(Buffer.from(JSON.stringify({
      models: [{ slug: "gpt-6.3-astra", apply_patch_tool_type: "json", shell_type: "legacy" }],
    })), "gpt-6.3-astra", "/tmp/custom.json");
    expect(degraded.ok).toBe(false);
    if (!degraded.ok) expect(degraded.reason).toContain("GPT-6 Code Mode");

    // Invalid JSON rejected
    const badJson = verifyCodexCatalogJson(Buffer.from("{not json"), "gpt-6.3-astra", "/tmp/custom.json");
    expect(badJson.ok).toBe(false);
  });

  test("codexDriver fails closed before spawning codex exec when catalog is missing or invalid, and runs when valid", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-astra-drv-"));
    try {
      const task = { id: "t1", prompt: "Fix it." } as any;

      // Planted-bad: catalog missing in container -> E_INFRA_FAILURE, zero codex exec spawns
      const missingOut = join(dir, "missing");
      const missing = makeFakeSession((argv) => {
        if (argv[1] === "--version") return fakeSpawn(0, "codex-cli 0.170.0\n");
        if (argv[0] === "sh" && argv[2]?.includes("hooks.json")) return fakeSpawn(3);
        if (argv[0] === "sh" && argv[4] === GPT63_ASTRA_TRIAL_CATALOG_PATH) return fakeSpawn(1);
        if (argv[0] === "sh" && argv[2]?.includes("find sessions")) return fakeSpawn(0, "");
        throw new Error("unexpected spawn: " + JSON.stringify(argv));
      });
      const rMissing = await codexDriver({
        model: GPT63_ASTRA_MODEL,
        provider: "openai",
        proxy: PROXY,
        effort: "high",
        bin: "/opt/codex-0.170.0/bin/codex",
        skill: null,
        out: missingOut,
      }).run(missing.session, task, 10_000);
      expect(rMissing.termination).toEqual({ kind: "missing", code: "E_INFRA_FAILURE" });
      expect(missing.calls.some((c) => c[1] === "exec")).toBe(false);
      const initMissing = JSON.parse(readFileSync(join(missingOut, "init.json"), "utf8"));
      expect(initMissing.model_catalog_json).toBe(GPT63_ASTRA_TRIAL_CATALOG_PATH);
      expect(initMissing.model_catalog_sha256).toBeNull();
      expect(initMissing.model_catalog_error).toContain("missing or unreadable");
      expect(readFileSync(join(missingOut, "cli-stderr.log"), "utf8")).toContain("model_catalog_json missing or unreadable");

      // Planted-bad: wrong CLI version (0.166.0) with baked 0.170.0 catalog fails closed before exec
      const wrongVerOut = join(dir, "wrong-ver");
      const wrongVer = makeFakeSession((argv) => {
        if (argv[1] === "--version") return fakeSpawn(0, "codex-cli 0.166.0\n");
        if (argv[0] === "sh" && argv[2]?.includes("hooks.json")) return fakeSpawn(3);
        if (argv[0] === "sh" && argv[2]?.includes("find sessions")) return fakeSpawn(0, "");
        throw new Error("unexpected spawn: " + JSON.stringify(argv));
      });
      const rWrongVer = await codexDriver({
        model: GPT63_ASTRA_MODEL,
        provider: "openai",
        proxy: PROXY,
        effort: "high",
        bin: "/opt/codex-0.170.0/bin/codex",
        skill: null,
        out: wrongVerOut,
      }).run(wrongVer.session, task, 10_000);
      expect(rWrongVer.termination).toEqual({ kind: "missing", code: "E_INFRA_FAILURE" });
      expect(wrongVer.calls.some((c) => c[1] === "exec")).toBe(false);
      expect(JSON.parse(readFileSync(join(wrongVerOut, "init.json"), "utf8")).model_catalog_error).toContain("requires codex-cli 0.170.0");

      // Known-good: custom valid catalog -> spawns codex exec with -c model_catalog_json and records sha256 in init.json
      const goodOut = join(dir, "good");
      const customPath = "/opt/custom/astra.json";
      const customBody = JSON.stringify({
        models: [{ slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", apply_patch_tool_type: "freeform", shell_type: "unified_exec" }],
      }) + "\n";
      const customSha = createHash("sha256").update(customBody).digest("hex");
      const rollout = JSON.stringify({ type: "session_meta", payload: { id: "thr-ok" } }) + "\n";
      const good = makeFakeSession((argv) => {
        if (argv[1] === "--version") return fakeSpawn(0, "codex-cli 0.170.0\n");
        if (argv[0] === "sh" && argv[2]?.includes("hooks.json")) return fakeSpawn(3);
        if (argv[0] === "sh" && argv[4] === customPath) return fakeSpawn(0, customBody);
        if (argv[1] === "exec") {
          const events = [
            JSON.stringify({ type: "thread.started", thread_id: "thr-ok" }),
            JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Fixed." } }),
            JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } }),
          ].join("\n") + "\n";
          return fakeSpawn(0, events);
        }
        if (argv[0] === "sh" && argv[4] === "thr-ok") return fakeSpawn(0, rollout);
        if (argv[0] === "sh" && argv[2]?.includes("find sessions")) return fakeSpawn(0, "");
        throw new Error("unexpected spawn: " + JSON.stringify(argv));
      });
      const rGood = await codexDriver({
        model: GPT63_ASTRA_MODEL,
        provider: "openai",
        proxy: PROXY,
        effort: "high",
        bin: "/opt/codex-0.170.0/bin/codex",
        modelCatalogJson: customPath,
        skill: null,
        out: goodOut,
      }).run(good.session, task, 10_000);
      expect(rGood.termination).toEqual({ kind: "completed" });
      const execCall = good.calls.find((c) => c[1] === "exec");
      expect(execCall).toBeDefined();
      expect(execCall!).toContain('model_catalog_json="/opt/custom/astra.json"');
      const initGood = JSON.parse(readFileSync(join(goodOut, "init.json"), "utf8"));
      expect(initGood.model_catalog_json).toBe(customPath);
      expect(initGood.model_catalog_sha256).toBe(customSha);
      expect(initGood.model_catalog_error).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("review-units --host codex wires model_catalog_json in captureArgv, parseCodexArms, and dry-run for gpt-6.3-astra", async () => {
    const cap = captureArgv("/opt/codex-0.170.0/bin/codex", "gpt-6.3-astra", { settings: { "features.sleep_tool": false } }, "Review diff.");
    expect(cap).toContain('model_catalog_json="/opt/codex-0.170.0/model_catalog_gpt63.json"');

    const armsPath = join(REPO, "wiki/plans/2026-12-12-astra63-coding-and-review-prereg/codex-arms-astra-review.json");
    const raw = readFileSync(armsPath, "utf8");
    const parsed = parseCodexArms(raw, ["astra-review", "astra-none"]);
    expect(parsed.bin).toBe("/opt/codex-0.170.0/bin/codex");
    expect(parsed.arms["astra-review"]!.settings.model_catalog_json).toBe(GPT63_ASTRA_TRIAL_CATALOG_PATH);
    expect(parsed.arms["astra-none"]!.settings.model_catalog_json).toBe(GPT63_ASTRA_TRIAL_CATALOG_PATH);

    // Planted-bad relative catalog path rejected by parseCodexArms
    const bad = JSON.parse(raw);
    bad.arms["astra-none"].settings.model_catalog_json = "relative.json";
    expect(() => parseCodexArms(JSON.stringify(bad), ["astra-review", "astra-none"])).toThrow(/E_USAGE: --codex-arms arm astra-none: settings.model_catalog_json/);

    // Dry run of Wing 2 command exits 0 without touching out dir
    const dir = mkdtempSync(join(REPO, ".review-astra-dry-"));
    const out = join(dir, "out");
    let stdout = "";
    let stderr = "";
    try {
      const code = await reviewUnitsMain(
        [
          "--suite", "gsta167-14pr",
          "--units", "3593",
          "--models", "gpt-6.3-astra",
          "--out", out,
          "--source", "garrytan/gstack=/nowhere",
          "--host", "codex",
          "--arms", "astra-review=garrytan/gstack@735065bcd832f862d73feb5e9f8bbc9199a572eb", "astra-none=none",
          "--codex-arms", armsPath,
          "--spend-cap", "250",
          "--allowance", "4",
          "--dry-run",
        ],
        { out: (s) => { stdout += s + "\n"; }, err: (s) => { stderr += s + "\n"; } },
        {},
      );
      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(stdout).toContain("gpt-6.3-astra");
      expect(stdout).toContain("model_catalog_gpt63.json");
      expect(stdout).toContain("effort high");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("docker/trial.Dockerfile bakes sha256-verified catalog cleanly and frozen codex-hooks task-setup stays untouched", () => {
    const df = readFileSync(join(REPO, "docker/trial.Dockerfile"), "utf8");
    expect(df).toContain("/opt/codex-0.170.0/model_catalog_gpt63.json");
    expect(df).toContain(GPT63_ASTRA_CATALOG_SHA256 + "  /opt/codex-0.170.0/model_catalog_gpt63.json");
    expect(dockerDirFindings()).toEqual([]);

    // Frozen codex-hooks task-setup.Dockerfile must never be modified
    const frozenHash = createHash("sha256").update(readFileSync(join(REPO, "lanes/codex-hooks/r/task-setup.Dockerfile"))).digest("hex");
    expect(frozenHash).toBe("153dca92670706a3c13c8d45167a78712073472cb5b4410506f04136a3146488");
  });

  test("skill-eval --host codex runs gpt-6.3-astra on the trial image's pinned Codex 0.170.0 and its baked catalog, and an explicit pin wins", () => {
    expect(() => resolveCodexSettings({ model: GPT63_ASTRA_MODEL })).toThrow(/E_USAGE/);
    const pinned = codexSessionFor(GPT63_ASTRA_MODEL, undefined)!;
    expect(pinned.bin).toBe(GPT63_ASTRA_TRIAL_CODEX_BIN);
    expect(resolveCodexSettings({ model: GPT63_ASTRA_MODEL, ...pinned })).toEqual({ model_catalog_json: GPT63_ASTRA_TRIAL_CATALOG_PATH });
    expect(codexSessionFor("openai/" + GPT63_ASTRA_MODEL, { hookTrust: true })).toEqual({ hookTrust: true, bin: GPT63_ASTRA_TRIAL_CODEX_BIN });
    expect(codexSessionFor("gpt-6.2-sol", undefined)).toBeUndefined();
    expect(codexSessionFor("gpt-6.2-sol", { hookTrust: true })).toEqual({ hookTrust: true });
    expect(codexHostVersion([GPT63_ASTRA_MODEL], "0.166.0")).toBe("0.170.0");
    expect(codexHostVersion(["gpt-6.2-sol"], "0.166.0")).toBe("0.166.0");
    expect(codexHostVersion(["gpt-6.2-sol", "openai/" + GPT63_ASTRA_MODEL], "0.166.0")).toBe("0.166.0+0.170.0 (gpt-6.3-astra)");
    expect(codexSessionFor(GPT63_ASTRA_MODEL, { bin: "/opt/laneb/codex/bin/codex" })).toEqual({ bin: "/opt/laneb/codex/bin/codex" });
    expect(codexSessionFor(GPT63_ASTRA_MODEL, { modelCatalogJson: "/x/catalog.json" })).toEqual({ modelCatalogJson: "/x/catalog.json" });
    expect(codexSessionFor(GPT63_ASTRA_MODEL, { settings: { model_catalog_json: "/x/catalog.json" } })).toEqual({ settings: { model_catalog_json: "/x/catalog.json" } });
    const tampered = Buffer.from(JSON.stringify({ models: [{ slug: GPT63_ASTRA_MODEL }] }));
    expect(verifyCodexCatalogJson(tampered, GPT63_ASTRA_MODEL, GPT63_ASTRA_TRIAL_CATALOG_PATH).ok).toBe(false);
  });

  test("plain Codex baseline enforces -c project_doc_max_bytes=0 while candidate arm stays intact, and review-units accepts --allowance 8.00 for gpt-6.3-astra", async () => {
    expect(isPlainCodexArm({ told: "none" })).toBe(true);
    expect(isPlainCodexArm({ told: "gstack" })).toBe(false);

    // Plain baseline resolves project_doc_max_bytes=0 on both exec and resume, and in captureArgv
    const plainSettings = resolveCodexSettings({ model: GPT63_ASTRA_MODEL, bin: GPT63_ASTRA_TRIAL_CODEX_BIN, disableProjectDocs: true });
    expect(plainSettings).toEqual({ [PROJECT_DOC_MAX_BYTES_KEY]: 0, model_catalog_json: GPT63_ASTRA_TRIAL_CATALOG_PATH });
    const plainArgv = codexArgs({ model: GPT63_ASTRA_MODEL, provider: "openai", proxy: PROXY, effort: "high", bin: GPT63_ASTRA_TRIAL_CODEX_BIN, disableProjectDocs: true });
    expect(plainArgv).toContain("project_doc_max_bytes=0");
    const plainResume = codexArgs({ model: GPT63_ASTRA_MODEL, provider: "openai", proxy: PROXY, effort: "high", bin: GPT63_ASTRA_TRIAL_CODEX_BIN, disableProjectDocs: true }, "thr-plain");
    expect(plainResume).toContain("project_doc_max_bytes=0");
    const plainCap = captureArgv(GPT63_ASTRA_TRIAL_CODEX_BIN, GPT63_ASTRA_MODEL, { settings: { "features.sleep_tool": false } }, "Review.", { disableProjectDocs: true });
    expect(plainCap).toContain("project_doc_max_bytes=0");

    // Candidate gstack arm leaves project_doc_max_bytes unset
    const candidateArgv = codexArgs({ model: GPT63_ASTRA_MODEL, provider: "openai", proxy: PROXY, effort: "high", bin: GPT63_ASTRA_TRIAL_CODEX_BIN });
    expect(candidateArgv.some((a) => a.startsWith("project_doc_max_bytes="))).toBe(false);
    const candidateCap = captureArgv(GPT63_ASTRA_TRIAL_CODEX_BIN, GPT63_ASTRA_MODEL, { settings: { "features.sleep_tool": false } }, "Review.");
    expect(candidateCap.some((a) => a.startsWith("project_doc_max_bytes="))).toBe(false);

    // Planted-bad overrides fail closed
    expect(() => resolveCodexSettings({ model: GPT63_ASTRA_MODEL, bin: GPT63_ASTRA_TRIAL_CODEX_BIN, disableProjectDocs: true, settings: { project_doc_max_bytes: 1024 } })).toThrow(/disableProjectDocs conflicts/);
    expect(() => resolveCodexSettings({ model: GPT63_ASTRA_MODEL, bin: GPT63_ASTRA_TRIAL_CODEX_BIN, settings: { project_doc_max_bytes: -1 } })).toThrow(/non-negative integer/);
    expect(() => resolveCodexSettings({ model: GPT63_ASTRA_MODEL, bin: GPT63_ASTRA_TRIAL_CODEX_BIN, settings: { project_doc_max_bytes: 1.5 } })).toThrow(/non-negative integer/);

    const armsPath = join(REPO, "wiki/plans/2026-12-12-astra63-coding-and-review-prereg/codex-arms-astra-review.json");
    const badArms = JSON.parse(readFileSync(armsPath, "utf8"));
    badArms.arms["astra-none"].settings.project_doc_max_bytes = -5;
    expect(() => parseCodexArms(JSON.stringify(badArms), ["astra-review", "astra-none"])).toThrow(/E_USAGE.*project_doc_max_bytes/);

    // codexDriver records settings.project_doc_max_bytes=0 in init.json and spawns codex exec with it
    const drvDir = mkdtempSync(join(tmpdir(), "codex-plain-drv-"));
    try {
      const customPath = "/opt/custom/astra.json";
      const customBody = JSON.stringify({ models: [{ slug: "gpt-6.3-astra", apply_patch_tool_type: "freeform", shell_type: "unified_exec" }] }) + "\n";
      const rollout = JSON.stringify({ type: "session_meta", payload: { id: "thr-p" } }) + "\n";
      const fake = makeFakeSession((argv) => {
        if (argv[1] === "--version") return fakeSpawn(0, "codex-cli 0.170.0\n");
        if (argv[0] === "sh" && argv[2]?.includes("hooks.json")) return fakeSpawn(3);
        if (argv[0] === "sh" && argv[4] === customPath) return fakeSpawn(0, customBody);
        if (argv[1] === "exec") {
          return fakeSpawn(0, [
            JSON.stringify({ type: "thread.started", thread_id: "thr-p" }),
            JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Done." } }),
            JSON.stringify({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 10 } }),
          ].join("\n") + "\n");
        }
        if (argv[0] === "sh" && argv[4] === "thr-p") return fakeSpawn(0, rollout);
        if (argv[0] === "sh" && argv[2]?.includes("find sessions")) return fakeSpawn(0, "");
        throw new Error("unexpected spawn: " + JSON.stringify(argv));
      });
      const res = await codexDriver({
        model: GPT63_ASTRA_MODEL,
        provider: "openai",
        proxy: PROXY,
        effort: "high",
        bin: GPT63_ASTRA_TRIAL_CODEX_BIN,
        modelCatalogJson: customPath,
        disableProjectDocs: true,
        skill: null,
        out: drvDir,
      }).run(fake.session, { id: "t-plain", prompt: "Review." } as any, 10_000);
      expect(res.termination).toEqual({ kind: "completed" });
      const execCall = fake.calls.find((c) => c[1] === "exec")!;
      expect(execCall).toContain("project_doc_max_bytes=0");
      const init = JSON.parse(readFileSync(join(drvDir, "init.json"), "utf8"));
      expect(init.settings.project_doc_max_bytes).toBe(0);
    } finally {
      rmSync(drvDir, { recursive: true, force: true });
    }

    // review-units --host codex accepts --allowance 8.00 for gpt-6.3-astra and computes worst case at $8/session
    const dryDir = mkdtempSync(join(REPO, ".review-astra-allow8-"));
    let stdout = "";
    let stderr = "";
    try {
      const code = await reviewUnitsMain(
        [
          "--suite", "gsta167-14pr",
          "--units", "3593",
          "--models", "gpt-6.3-astra",
          "--out", join(dryDir, "out"),
          "--source", "garrytan/gstack=/nowhere",
          "--host", "codex",
          "--arms", "astra-review=garrytan/gstack@735065bcd832f862d73feb5e9f8bbc9199a572eb", "astra-none=none",
          "--codex-arms", armsPath,
          "--spend-cap", "24",
          "--allowance", "8.00",
          "--dry-run",
        ],
        { out: (s) => { stdout += s + "\n"; }, err: (s) => { stderr += s + "\n"; } },
        {},
      );
      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(stdout).toContain("worst case at the allowance: $16.00; spend cap $24.00");
    } finally {
      rmSync(dryDir, { recursive: true, force: true });
    }
  });
});
