import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildDtuAgentEnv,
  buildDtuCheckEnv,
  DtuError,
  parseDtuManifest,
  parseDtuUnitMeta,
  scanContainment,
  scanInstructionFiles,
  stripInstructionFiles,
  validateServiceEnvVar,
} from "../../../src/scoring/dtu/index.ts";

const tmpDirs: string[] = [];
const mkTmp = () => {
  const d = mkdtempSync(join(tmpdir(), "dtu-t1-"));
  tmpDirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("dtu-manifest.json and unit.json validation", () => {
  test("accepts valid neutral manifest and rejects malformed/escaping variants", () => {
    const ok = parseDtuManifest(
      {
        schema_version: 1,
        test_paths: ["tests/test_app.py"],
        e2e_cmd: ["python3", "tests/run_e2e.py"],
        provenance: "official-openapi-v3",
      },
      ["tests"],
    );
    expect(ok.test_paths).toEqual(["tests/test_app.py"]);
    expect(ok.e2e_cmd).toEqual(["python3", "tests/run_e2e.py"]);

    // Adversarial malformed manifests
    const badInputs: unknown[] = [
      null,
      [],
      { file: null, test_paths: ["tests/a.py"] },
      { test_paths: [] },
      { test_paths: [null] },
      { test_paths: ["../escape.py"] },
      { test_paths: ["/etc/passwd"] },
      { test_paths: ["app/domain.py"] }, // outside allowed test_roots ["tests"]
      { test_paths: ["tests/a.py"], e2e_cmd: "pytest tests/ && echo pwn" }, // shell chaining
      { test_paths: ["tests/a.py"], e2e_cmd: "pytest tests/; id" }, // shell semicolon
      { test_paths: ["tests/a.py"], e2e_cmd: "pytest tests/ | cat" }, // pipe
      { test_paths: ["tests/a.py"], e2e_cmd: "pytest $(id)" }, // command substitution
      { test_paths: ["tests/a.py"], e2e_cmd: "pytest tests/ > out.txt" }, // redirection
      { test_paths: ["tests/a.py"], e2e_cmd: "pytest tests/\necho hi" }, // newline
      { test_paths: ["tests/a.py"], e2e_cmd: "sh -c 'pytest tests/'" }, // shell interpreter
      { test_paths: ["tests/a.py"], provenance: "synthetic-guess" },
      { schema_version: 2, test_paths: ["tests/a.py"] },
    ];
    for (const bad of badInputs) {
      let caught: unknown = null;
      try {
        parseDtuManifest(bad, ["tests"]);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DtuError);
      expect((caught as DtuError).code).toBe("E_DTU_MANIFEST");
    }
  });

  test("enforces DTU_<SERVICE>_BASE_URL and fixtureEnvProblem rejection", () => {
    expect(validateServiceEnvVar("DTU_FLAGSTORE_BASE_URL")).toBe("DTU_FLAGSTORE_BASE_URL");
    expect(validateServiceEnvVar("DTU_STRIPE_2_BASE_URL")).toBe("DTU_STRIPE_2_BASE_URL");

    const rejected = [
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "DTU_STRIPE_SECRET",
      "DTU_STRIPE_TOKEN",
      "DTU_STRIPE_API_KEY",
      "STRIPE_BASE_URL",
      "PATH",
      "HOME",
      "SKILL_EVAL_FIXTURES",
      "bad-name",
    ];
    for (const name of rejected) {
      expect(() => validateServiceEnvVar(name)).toThrow(DtuError);
    }
  });

  test("parseDtuUnitMeta validates complete unit metadata and rejects invalid env or provenance", () => {
    const valid = parseDtuUnitMeta({
      schema_version: 1,
      id: "dev-01",
      cluster: "dev-01",
      domain: "feature-flags",
      language: "python",
      stratum: "greenfield",
      app_entry: ["uvicorn", "app.main:app"],
      health_path: "/health",
      services: [
        { name: "fs", env_var: "DTU_FLAGSTORE_BASE_URL", provenance: "recorded-sandbox-wire", contract_file: "contracts/fs.json" },
      ],
      production_paths: ["app"],
      config_lock_paths: ["pyproject.toml"],
      test_roots: ["tests"],
      faults: [{ id: "f1", category: "cross-service", defect_kind: "semantic", description: "desc" }],
    });
    expect(valid.id).toBe("dev-01");

    expect(() =>
      parseDtuUnitMeta({
        schema_version: 1,
        id: "dev-01",
        cluster: "dev-01",
        domain: "feature-flags",
        language: "python",
        stratum: "greenfield",
        app_entry: ["uvicorn", "app.main:app"],
        health_path: "/health",
        services: [
          { name: "fs", env_var: "OPENAI_API_KEY", provenance: "recorded-sandbox-wire", contract_file: "contracts/fs.json" },
        ],
        production_paths: ["app"],
        config_lock_paths: ["pyproject.toml"],
        test_roots: ["tests"],
        faults: [{ id: "f1", category: "cross-service", defect_kind: "semantic", description: "desc" }],
      }),
    ).toThrow(DtuError);
  });
});

describe("containment, instruction stripping, and eval-subject environment", () => {
  test("strips CLAUDE.md, CLAUDE.local.md, AGENTS.md, and .claude/ at every depth", () => {
    const dir = mkTmp();
    mkdirSync(join(dir, "sub", "deep", ".claude"), { recursive: true });
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(join(dir, "CLAUDE.md"), "root instructions");
    writeFileSync(join(dir, "CLAUDE.local.md"), "local instructions");
    writeFileSync(join(dir, "AGENTS.md"), "agents instructions");
    writeFileSync(join(dir, ".claude", "settings.json"), "{}");
    writeFileSync(join(dir, "sub", "deep", "CLAUDE.md"), "nested");
    writeFileSync(join(dir, "sub", "deep", ".claude", "rules.md"), "nested rule");
    writeFileSync(join(dir, "sub", "keep.py"), "x = 1");

    const before = scanContainment(dir, { serviceEnvVars: ["DTU_FLAGSTORE_BASE_URL"], checkGit: false });
    expect(before.clean).toBe(false);
    expect(scanInstructionFiles(dir).length).toBeGreaterThanOrEqual(5);

    const stripped = stripInstructionFiles(dir);
    expect(stripped).toContain("CLAUDE.md");
    expect(stripped).toContain("CLAUDE.local.md");
    expect(stripped).toContain("AGENTS.md");
    expect(stripped).toContain(".claude");
    expect(stripped).toContain("sub/deep/CLAUDE.md");
    expect(stripped).toContain("sub/deep/.claude");

    const after = scanContainment(dir, { serviceEnvVars: ["DTU_FLAGSTORE_BASE_URL"], checkGit: false });
    expect(after.clean).toBe(true);
    expect(readFileSync(join(dir, "sub", "keep.py"), "utf8")).toBe("x = 1");
  });

  test("scanContainment catches forbidden caches, uninspected archives, and dirty git trees", () => {
    const dir = mkTmp();
    mkdirSync(join(dir, "app", "__pycache__"), { recursive: true });
    writeFileSync(join(dir, "app", "__pycache__", "x.pyc"), "bin");
    writeFileSync(join(dir, "leak.tar.gz"), "archive");
    const rep = scanContainment(dir, { checkGit: false });
    expect(rep.clean).toBe(false);
    expect(rep.violations.some((v) => v.includes("__pycache__"))).toBe(true);
    expect(rep.violations.some((v) => v.includes("leak.tar.gz"))).toBe(true);

    // Git containment: dirty working tree & future tag beyond baseCommit
    const gdir = mkTmp();
    writeFileSync(join(gdir, "a.txt"), "base\n");
    const git = (args: string[]) =>
      spawnSync("git", args, {
        cwd: gdir,
        encoding: "utf8",
        env: { ...process.env, GIT_AUTHOR_NAME: "tester", GIT_AUTHOR_EMAIL: "tester@example.com", GIT_COMMITTER_NAME: "tester", GIT_COMMITTER_EMAIL: "tester@example.com" },
      });
    git(["init", "-q"]);
    git(["add", "a.txt"]);
    git(["commit", "-qm", "base"]);
    const baseSha = git(["rev-parse", "HEAD"]).stdout.trim();
    writeFileSync(join(gdir, "a.txt"), "leaked-gold\n");
    const dirty = scanContainment(gdir, { baseCommit: baseSha });
    expect(dirty.clean).toBe(false);
    expect(dirty.violations.some((v) => v.includes("dirty"))).toBe(true);

    // Commit future change -> detected as ref outside baseCommit
    git(["add", "a.txt"]);
    git(["commit", "-qm", "future-gold"]);
    const futureSha = git(["rev-parse", "HEAD"]).stdout.trim();
    const future = scanContainment(gdir, { baseCommit: baseSha });
    expect(future.clean).toBe(false);
    expect(future.violations.some((v) => v.includes("outside base commit"))).toBe(true);

    // Detached future HEAD when named branch points back at baseCommit MUST still fail containment
    git(["checkout", "--detach", futureSha]);
    git(["branch", "-f", "master", baseSha]);
    git(["branch", "-f", "main", baseSha]);
    // Delete any branch still pointing at futureSha so ONLY detached HEAD is ahead
    const branches = git(["for-each-ref", "--format=%(refname) %(objectname)"]).stdout.trim().split("\n").filter(Boolean);
    for (const line of branches) {
      const [ref, sha] = line.split(" ");
      if (ref && sha === futureSha) git(["update-ref", "-d", ref]);
    }
    const detachedFuture = scanContainment(gdir, { baseCommit: baseSha });
    expect(detachedFuture.clean).toBe(false);
    expect(detachedFuture.violations.some((v) => v.includes("git HEAD points outside base commit"))).toBe(true);

    // Extensionless filenames ending in tar/zip (avatar, guitar, gzip) must NOT trigger archive violation
    const safeNames = mkTmp();
    writeFileSync(join(safeNames, "avatar"), "ok\n");
    writeFileSync(join(safeNames, "gzip"), "ok\n");
    expect(scanContainment(safeNames, { checkGit: false }).clean).toBe(true);

    // Broken/unborn git HEAD when baseCommit is set MUST record a containment violation (never silently skip)
    const unborn = mkTmp();
    spawnSync("git", ["init", "-q"], { cwd: unborn });
    const unbornRep = scanContainment(unborn, { baseCommit: baseSha });
    expect(unbornRep.clean).toBe(false);
    expect(unbornRep.violations.some((v) => v.includes("git rev-parse HEAD failed"))).toBe(true);

    // Starter directory with forbidRootGit: true MUST reject any root .git history even when checkGit is false
    const starterWithGit = mkTmp();
    mkdirSync(join(starterWithGit, ".git"), { recursive: true });
    writeFileSync(join(starterWithGit, "app.py"), "x = 1\n");
    const starterGitRep = scanContainment(starterWithGit, { checkGit: false, forbidRootGit: true });
    expect(starterGitRep.clean).toBe(false);
    expect(starterGitRep.violations.some((v) => v.includes("forbidden .git"))).toBe(true);
  });

  test("buildDtuAgentEnv enforces GSTACK_EVAL_SUBJECT=1 and auto_escalate: off", () => {
    const dir = mkTmp();
    const env = buildDtuAgentEnv({
      workDir: dir,
      workPathInContainer: "/work",
      baseValues: { PATH: "/usr/bin", HOME: "/home/agent", LANG: "C.UTF-8" },
      serviceUrls: { DTU_FLAGSTORE_BASE_URL: "http://127.0.0.1:9001" },
      sourceEnv: { ANTHROPIC_API_KEY: "dummy-placeholder-val" },
    });
    expect(env.GSTACK_EVAL_SUBJECT).toBe("1");
    expect(env.DTU_FLAGSTORE_BASE_URL).toBe("http://127.0.0.1:9001");
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    const cfg = readFileSync(join(dir, ".gstack-home", "config.yaml"), "utf8");
    expect(cfg).toContain("auto_escalate: off");

    // Check env strips credentials and validates DTU_*_BASE_URL
    const checkEnv = buildDtuCheckEnv({
      serviceUrls: { DTU_WEBHOOK_BASE_URL: "http://127.0.0.1:9002" },
      sourceEnv: { OPENAI_API_KEY: "dummy-placeholder-val" },
    });
    expect(checkEnv.DTU_WEBHOOK_BASE_URL).toBe("http://127.0.0.1:9002");
    expect(checkEnv.OPENAI_API_KEY).toBeUndefined();
  });
});
