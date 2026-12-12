import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { removeTree } from "../../../src/trial/cleanup.ts";
import type { Runner } from "../../../src/trial/image.ts";
import { buildTrialImage, stateRoot } from "../../../src/trial/image.ts";
import { createTrialNetwork, removeTrialNetwork } from "../../../src/trial/proxy.ts";
import { dockerSandbox } from "../../../src/trial/sandbox.ts";
import { buildUnitRepo, buildUnitTree, historyProblems, isPlainArmInstructionPath, stripPlainArmInstructionFiles, unitTaskId, verifyUnitRepoHygiene } from "../../../src/trial/review/unit.ts";
import { git, tree } from "../../cli/helpers.ts";
import { sourceRepo } from "./helpers.ts";

const roots: string[] = [];
const scratch = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), "gse-unit-" + name + "-"));
  roots.push(dir);
  return dir;
};
afterAll(() => roots.forEach((r) => removeTree(r)));

const unitOf = (s: { head: string; base: string }) => ({ id: "garrytan/gstack#7@" + s.head.slice(0, 12), repo: "garrytan/gstack", pr: 7, head: s.head, base: s.base });

describe("unit repositories from head-only fetches (T5)", () => {
  // Value: protects=a unit repo holds the head's ancestry only, with no tags, remotes, reflog or unreachable objects, origin/main, main and origin/HEAD at the merge-base so a review finds the PR's diff, and instruction digests recorded; fails_when=a later fix, a tag or a remote reaches the agent, or gstack /review cannot find its base; why_new=GEVA-70 build step 2 (plan section 6, T5); seam=buildUnitRepo, historyProblems; no_claim=the Docker view, which the Docker tier checks
  test("build, history check and tamper detection", () => {
    const s = sourceRepo();
    const dest = join(scratch("repo"), "unit");
    const repo = buildUnitRepo({ unit: unitOf(s), source: s.root, dest });
    expect(repo).toMatchObject({ head: s.head, base: s.base, merge_base: s.mergeBase, head_branch: "pr-7", base_branch: "main", ancestry: { count: 3 } });
    expect(Object.keys(repo.instructions)).toEqual([".gstack/config.json", "AGENTS.md", "CLAUDE.md"]);
    expect(historyProblems(dest, repo)).toEqual([]);
    expect(git(dest, "merge-base", "HEAD", "origin/HEAD")).toBe(s.mergeBase);
    expect(git(dest, "diff", "--name-only", "main...HEAD").split("\n").sort()).toEqual([".gstack/config.json", "AGENTS.md", "src/a.ts", "src/b.ts"]);
    expect(spawnSync("git", ["-C", dest, "cat-file", "-e", s.base]).status).not.toBe(0);
  });

  test("the history check names every problem", () => {
    const s = sourceRepo();
    const dest = join(scratch("tamper"), "unit");
    const repo = buildUnitRepo({ unit: unitOf(s), source: s.root, dest });
    git(dest, "tag", "leak");
    git(dest, "remote", "add", "origin", s.root);
    writeFileSync(join(dest, "src/a.ts"), "edited\n");
    const problems = historyProblems(dest, repo);
    expect(problems.some((p) => p.startsWith("tags present"))).toBe(true);
    expect(problems.some((p) => p.startsWith("remotes configured"))).toBe(true);
    expect(problems.some((p) => p.startsWith("refs are"))).toBe(true);
    expect(problems.some((p) => p.startsWith("the working tree is not clean"))).toBe(true);
    expect(() => buildUnitRepo({ unit: { ...unitOf(s), repo: "someone/else" }, source: s.root, dest: join(scratch("x"), "u") })).toThrow(/^E_UNIT_REPO: .*no default branch/);
    expect(unitTaskId(unitOf(s))).toBe("gstack-7-" + s.head.slice(0, 8));
  });

  // Value: protects=a source clone named by a relative path is fetched from where the caller named it, not from inside the new unit repository; fails_when=git fetch resolves the path against the unit's directory and cannot find the clone; why_new=Capy review of #93 (a relative --source failed at the fetch); seam=buildUnitRepo; no_claim=none
  test("a relative source path", () => {
    const s = sourceRepo();
    const dest = join(scratch("relative"), "unit");
    const repo = buildUnitRepo({ unit: unitOf(s), source: relative(process.cwd(), s.root), dest });
    expect(historyProblems(dest, repo)).toEqual([]);
  });

  test("plain-arm instruction stripping removes untouched AGENTS.md/CLAUDE.md/.claude/.agents, preserves PR-touched instruction paths, and leaves candidate arm intact", () => {
    expect(isPlainArmInstructionPath("AGENTS.md")).toBe(true);
    expect(isPlainArmInstructionPath("AGENTS.override.md")).toBe(true);
    expect(isPlainArmInstructionPath("docs/CLAUDE.md")).toBe(true);
    expect(isPlainArmInstructionPath("CLAUDE.local.md")).toBe(true);
    expect(isPlainArmInstructionPath(".claude/settings.json")).toBe(true);
    expect(isPlainArmInstructionPath(".agents/skills/gstack-review/SKILL.md")).toBe(true);
    expect(isPlainArmInstructionPath(".codex/skills/review/SKILL.md")).toBe(true);
    expect(isPlainArmInstructionPath("src/a.ts")).toBe(false);

    // Helper: source clone where base carries all harness instruction files, and PR optionally touches AGENTS.md + .claude/rules.md
    const makeClone = (touchAgentsInPr: boolean) => {
      const root = tree({
        "src/a.ts": "export const a = 1;\n",
        "AGENTS.md": "# Repo agents\n",
        "docs/AGENTS.md": "# Nested agents\n",
        "CLAUDE.md": "# Repo claude\n",
        "CLAUDE.local.md": "# Local claude\n",
        ".claude/settings.json": "{\"hooks\":{}}\n",
        ".claude/rules.md": "# Rules\n",
        ".agents/skills/gstack-review/SKILL.md": "# Skill\n",
      });
      roots.push(root);
      spawnSync("git", ["-C", root, "init", "-q", "-b", "main"]);
      git(root, "config", "user.email", "eval@example.com");
      git(root, "config", "user.name", "eval");
      git(root, "add", "-A");
      git(root, "commit", "-q", "-m", "base");
      const base = git(root, "rev-parse", "HEAD");
      git(root, "checkout", "-q", "-b", "pr");
      writeFileSync(join(root, "src/a.ts"), "export const a = 2;\n");
      if (touchAgentsInPr) {
        writeFileSync(join(root, "AGENTS.md"), "# Updated agents in PR\n");
        writeFileSync(join(root, ".claude/rules.md"), "# Updated rules in PR\n");
      }
      git(root, "add", "-A");
      git(root, "commit", "-q", "-m", "pr");
      const head = git(root, "rev-parse", "HEAD");
      git(root, "checkout", "-q", "main");
      return { root, base, head };
    };

    // Case 1: PR does not touch any instruction files -> plain arm strips all of them and keeps git status/diff clean
    const untouched = makeClone(false);
    const plainUntouched = join(scratch("plain-untouched"), "unit");
    const plainRepo = buildUnitRepo({ unit: unitOf(untouched), source: untouched.root, dest: plainUntouched, stripPlainArmInstructions: true });
    for (const p of ["AGENTS.md", "docs/AGENTS.md", "CLAUDE.md", "CLAUDE.local.md", ".claude", ".agents"]) {
      expect(existsSync(join(plainUntouched, p))).toBe(false);
    }
    expect(existsSync(join(plainUntouched, "src/a.ts"))).toBe(true);
    expect(plainRepo.instructions).toEqual({});
    expect(git(plainUntouched, "status", "--porcelain")).toBe("");
    expect(git(plainUntouched, "diff")).toBe("");
    expect(historyProblems(plainUntouched, plainRepo, { allowStrippedPlainInstructions: true })).toEqual([]);
    // Planted-bad: strict unstripped audit rejects skip-worktree bits unless explicitly opted in
    expect(historyProblems(plainUntouched, plainRepo).some((p) => p.includes("skip-worktree"))).toBe(true);
    // Planted-bad: masking a non-instruction file fails closed even when allowStrippedPlainInstructions is true
    git(plainUntouched, "update-index", "--skip-worktree", "--", "src/a.ts");
    expect(verifyUnitRepoHygiene(plainUntouched, plainRepo, { allowStrippedPlainInstructions: true }).ok).toBe(false);

    // Case 2: PR modifies AGENTS.md and .claude/rules.md -> those stay, untouched tracked + untracked/ignored instruction files strip cleanly (while node_modules stays untouched)
    const touched = makeClone(true);
    const plainTouched = join(scratch("plain-touched"), "unit");
    const touchedRepo = buildUnitRepo({ unit: unitOf(touched), source: touched.root, dest: plainTouched });
    tree({ ".agents/skills/generated/SKILL.md": "# Generated\n", "AGENTS.override.md": "# Override\n", ".codex/skills/x/SKILL.md": "# Codex\n", "node_modules/pkg/AGENTS.md": "# Dep\n" }, plainTouched);
    const res = stripPlainArmInstructionFiles(plainTouched, touchedRepo.base_branch);
    expect(res.preserved_in_diff).toEqual([".claude/rules.md", "AGENTS.md"]);
    expect(res.stripped).toEqual([".agents/skills/generated/SKILL.md", ".agents/skills/gstack-review/SKILL.md", ".claude/settings.json", ".codex/skills/x/SKILL.md", "AGENTS.override.md", "CLAUDE.local.md", "CLAUDE.md", "docs/AGENTS.md"]);
    expect(existsSync(join(plainTouched, "AGENTS.override.md"))).toBe(false);
    expect(existsSync(join(plainTouched, ".codex"))).toBe(false);
    expect(existsSync(join(plainTouched, "node_modules/pkg/AGENTS.md"))).toBe(true);
    expect(existsSync(join(plainTouched, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(plainTouched, ".claude/rules.md"))).toBe(true);
    expect(existsSync(join(plainTouched, ".claude/settings.json"))).toBe(false);
    expect(existsSync(join(plainTouched, ".agents"))).toBe(false);
    expect(existsSync(join(plainTouched, "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(plainTouched, "CLAUDE.local.md"))).toBe(false);
    expect(existsSync(join(plainTouched, "docs/AGENTS.md"))).toBe(false);
    expect(git(plainTouched, "status", "--porcelain", "--untracked-files=no")).toBe("");
    // Planted-bad: masking a PR-touched AGENTS.md behind skip-worktree fails closed even with allowStrippedPlainInstructions
    const tamperedTouched = join(scratch("tampered-touched"), "unit");
    const tamperedRepo = buildUnitRepo({ unit: unitOf(touched), source: touched.root, dest: tamperedTouched, stripPlainArmInstructions: true });
    expect(historyProblems(tamperedTouched, tamperedRepo, { allowStrippedPlainInstructions: true })).toEqual([]);
    removeTree(join(tamperedTouched, "AGENTS.md"));
    git(tamperedTouched, "update-index", "--skip-worktree", "--", "AGENTS.md");
    expect(verifyUnitRepoHygiene(tamperedTouched, tamperedRepo, { allowStrippedPlainInstructions: true }).ok).toBe(false);

    // Case 3: candidate gstack arm (default stripPlainArmInstructions=false) keeps all instruction files intact
    const candidateDest = join(scratch("candidate-intact"), "unit");
    const candidateRepo = buildUnitRepo({ unit: unitOf(untouched), source: untouched.root, dest: candidateDest });
    for (const p of ["AGENTS.md", "docs/AGENTS.md", "CLAUDE.md", "CLAUDE.local.md", ".claude/settings.json", ".agents/skills/gstack-review/SKILL.md"]) {
      expect(existsSync(join(candidateDest, p))).toBe(true);
    }
    expect(historyProblems(candidateDest, candidateRepo)).toEqual([]);
  });
});

describe("unit trees", () => {
  // Value: protects=the install runs with egress and the unit's own test runs with --network none on a throwaway copy, at the agent's path, and a failing test is a problem; fails_when=the test runs online, writes into the kept tree, or a failure passes; why_new=GEVA-70 build step 2 (unit-image check); seam=buildUnitTree; no_claim=bun install itself, which the step-5 build runs
  test("install, offline test and digest, with a fake docker runner", () => {
    const s = sourceRepo();
    const dir = scratch("tree");
    const repo = buildUnitRepo({ unit: unitOf(s), source: s.root, dest: join(dir, "repo") });
    const calls: string[][] = [];
    const run: Runner = (_cmd, args) => {
      calls.push(args);
      const mount = args[args.indexOf("-v") + 1]!.split(":")[0]!;
      const r = spawnSync("sh", ["-c", args.at(-1)!.replace('mkdir -p "$HOME" && ', "")], { cwd: mount, encoding: "utf8" });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    };
    const task = unitTaskId(unitOf(s));
    const ok = buildUnitTree({ repo, task, dest: join(dir, "tree"), image: "trial:test", install: "mkdir -p node_modules/x && echo 1 > node_modules/x/i.js", test: "test -f node_modules/x/i.js && touch made-by-test", scratch: join(dir, "scratch"), retain: join(dir, "retain"), run });
    expect(ok.problems).toEqual([]);
    expect(ok.test?.passed).toBe(true);
    expect(calls[0]).not.toContain("none");
    expect(calls[1]!.slice(calls[1]!.indexOf("--network"), calls[1]!.indexOf("--network") + 2)).toEqual(["--network", "none"]);
    expect(calls[0]).toContain(join(dir, "tree") + ":/work/" + task);
    expect(existsSync(join(dir, "tree", "made-by-test"))).toBe(false);
    expect(existsSync(join(dir, "retain", "trees", ok.tree_sha256 + ".tar"))).toBe(true);
    const bad = buildUnitTree({ repo, task, dest: join(dir, "tree2"), image: "trial:test", install: "true", test: "exit 3", scratch: join(dir, "scratch"), run });
    expect(bad.problems.some((p) => p.includes("exited 3 offline"))).toBe(true);
  });
});

describe.skipIf(process.env.GSTACK_EVALS_DOCKER !== "1")("unit repositories in the agent container (Docker tier, GSTACK_EVALS_DOCKER=1)", () => {
  // Value: protects=inside an agent container on the trial network the seeded unit's git history is the head's ancestry and DNS fails; fails_when=the container sees other commits or can resolve names; why_new=GEVA-70 build step 2 (plan section 6 history and DNS test); seam=buildUnitRepo with dockerSandbox and createTrialNetwork; no_claim=a model call
  test("rev-list --all is the head's ancestry and DNS fails", () => {
    const built = buildTrialImage({ state: stateRoot() });
    if (!built.ok) throw new Error(built.message);
    const s = sourceRepo();
    const work = join(scratch("docker"), "unit");
    buildUnitRepo({ unit: unitOf(s), source: s.root, dest: work });
    const net = createTrialNetwork();
    const agent = dockerSandbox({ trialImage: built.tag }).agent(unitTaskId(unitOf(s)), { work, env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/home/agent" }, network: net.name });
    try {
      const inside = agent.exec("git rev-list --all | sort", 60_000);
      expect(inside.exitCode).toBe(0);
      expect(inside.stdout.trim()).toBe(git(s.root, "rev-list", s.head).split("\n").sort().join("\n"));
      expect(agent.exec("getent hosts example.com", 30_000).exitCode).not.toBe(0);
    } finally {
      agent.stop();
      removeTrialNetwork(net);
    }
  }, 1_800_000);
});
