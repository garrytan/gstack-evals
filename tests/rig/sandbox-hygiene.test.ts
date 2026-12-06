import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertSandboxRepoClean,
  auditSandboxRepo,
  SandboxHygieneError,
  sanitizeSandboxRepo,
} from "../../src/rig/sandbox-hygiene.ts";
import {
  keylessRigProbes,
  sandboxHygieneProbe,
  verifyOutboundInternetKillConfig,
  verifyRepoOutboundKillSpecs,
} from "../../src/rig/rig-probes.ts";
import {
  buildUnitRepo,
  buildUnitTree,
  historyProblems,
  UnitError,
  verifyUnitRepoHygiene,
} from "../../src/trial/review/unit.ts";

const roots: string[] = [];
const makeTemp = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "gse-hygiene-" + label + "-"));
  roots.push(dir);
  return dir;
};

afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function gitIn(dir: string, args: readonly string[], extraEnv: Record<string, string> = {}): string {
  const r = spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: "",
      XDG_CONFIG_HOME: "/nonexistent",
      LANG: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "eval-test",
      GIT_AUTHOR_EMAIL: "eval@example.com",
      GIT_COMMITTER_NAME: "eval-test",
      GIT_COMMITTER_EMAIL: "eval@example.com",
      ...extraEnv,
    },
  });
  if (r.status !== 0) {
    throw new Error("git " + args.join(" ") + " failed: " + (r.stderr || r.stdout).trim());
  }
  return r.stdout.trim();
}

function makeDirtyRepo(opts: { headPostCutoff?: boolean } = {}): { repoDir: string; cutoffIso: string } {
  const root = makeTemp("dirty");
  const repoDir = join(root, "repo");
  const cutoffIso = "2026-01-01T00:00:00Z";
  mkdirSync(repoDir, { recursive: true });

  gitIn(repoDir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repoDir, "src.ts"), "export const answer = 1;\n");
  gitIn(repoDir, ["add", "src.ts"]);
  gitIn(repoDir, ["commit", "-q", "-m", "pre-cutoff base"], {
    GIT_AUTHOR_DATE: "2025-06-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2025-06-01T00:00:00Z",
  });

  // Create a packed unreferenced post-cutoff commit that survives branch deletion inside .git/objects/pack.
  gitIn(repoDir, ["checkout", "-q", "-b", "packed-future"]);
  writeFileSync(join(repoDir, "packed.ts"), "export const leaked = true;\n");
  gitIn(repoDir, ["add", "packed.ts"]);
  gitIn(repoDir, ["commit", "-q", "-m", "packed post-cutoff leak"], {
    GIT_AUTHOR_DATE: "2026-04-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-04-01T00:00:00Z",
  });
  gitIn(repoDir, ["repack", "-a", "-d", "-q"]);
  gitIn(repoDir, ["checkout", "-q", "main"]);
  gitIn(repoDir, ["branch", "-D", "packed-future"]);

  // Create a live post-cutoff branch and tags.
  gitIn(repoDir, ["checkout", "-q", "-b", "future-fix"]);
  writeFileSync(join(repoDir, "src.ts"), "export const answer = 2;\n");
  gitIn(repoDir, ["add", "src.ts"]);
  gitIn(repoDir, ["commit", "-q", "-m", "future fix commit"], {
    GIT_AUTHOR_DATE: "2026-06-15T12:00:00Z",
    GIT_COMMITTER_DATE: "2026-06-15T12:00:00Z",
  });
  gitIn(repoDir, ["tag", "v2.0-future"]);
  gitIn(repoDir, ["tag", "-a", "v2.0-annotated", "-m", "future release"], {
    GIT_COMMITTER_DATE: "2026-06-15T12:00:00Z",
  });
  gitIn(repoDir, ["checkout", "-q", "main"]);

  if (opts.headPostCutoff) {
    writeFileSync(join(repoDir, "src.ts"), "export const answer = 42;\n");
    gitIn(repoDir, ["add", "src.ts"]);
    gitIn(repoDir, ["commit", "-q", "-m", "post-cutoff HEAD commit"], {
      GIT_AUTHOR_DATE: "2026-08-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-08-01T00:00:00Z",
    });
  }

  // Add upstream remotes, stash, and leftover git state files.
  gitIn(repoDir, ["remote", "add", "origin", "https://example.invalid/upstream/repo.git"]);
  gitIn(repoDir, ["remote", "add", "upstream", "https://example.invalid/mirror/repo.git"]);
  gitIn(repoDir, ["config", "--local", "branch.main.remote", "origin"]);
  gitIn(repoDir, ["config", "--local", "branch.main.merge", "refs/heads/main"]);
  writeFileSync(join(repoDir, "src.ts"), "export const stashed = 999;\n");
  gitIn(repoDir, ["stash", "push", "-q", "-m", "secret future patch"], {
    GIT_AUTHOR_DATE: "2026-07-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-07-01T00:00:00Z",
  });
  writeFileSync(join(repoDir, ".git", "FETCH_HEAD"), "0".repeat(40) + "\tbranch 'main' of origin\n");
  writeFileSync(join(repoDir, ".git", "ORIG_HEAD"), gitIn(repoDir, ["rev-parse", "HEAD"]) + "\n");

  return { repoDir, cutoffIso };
}

describe("sandbox leak hygiene audit and sanitization", () => {
  test("fails closed before sanitization on remotes, tags, extra branches, reflogs, stash, and post-cutoff commits, then passes 100% after sanitizeSandboxRepo", () => {
    const { repoDir, cutoffIso } = makeDirtyRepo();

    const before = auditSandboxRepo(repoDir, { cutoffIso });
    expect(before.ok).toBe(false);
    expect(before.code).toBe("E_SANDBOX_HYGIENE");
    expect(before.details.remotes).toEqual(["origin", "upstream"]);
    expect(before.details.tags).toEqual(["v2.0-annotated", "v2.0-future"]);
    expect(before.details.extraBranches).toEqual(["future-fix"]);
    expect(before.details.hasReflogs).toBe(true);
    expect(before.details.hasStash).toBe(true);
    expect(before.details.leftoverFiles).toEqual(expect.arrayContaining(["FETCH_HEAD", "ORIG_HEAD"]));
    expect(before.details.postCutoffCommits.length).toBeGreaterThanOrEqual(2);
    expect(before.details.postCutoffCommits.some((c) => !c.reachable)).toBe(true);

    expect(() => assertSandboxRepoClean(repoDir, { cutoffIso })).toThrow(SandboxHygieneError);
    try {
      assertSandboxRepoClean(repoDir, { cutoffIso });
    } catch (err) {
      expect((err as SandboxHygieneError).code).toBe("E_SANDBOX_HYGIENE");
    }

    const sanitized = sanitizeSandboxRepo(repoDir, { cutoffIso });
    expect(sanitized.ok).toBe(true);
    expect(sanitized.orphanCollapsed).toBe(false);
    expect(sanitized.removedRemotes).toEqual(["origin", "upstream"]);
    expect(sanitized.removedTags).toEqual(["v2.0-annotated", "v2.0-future"]);
    expect(sanitized.removedStash).toBe(true);
    expect(sanitized.removedReflogs).toBe(true);

    const after = auditSandboxRepo(repoDir, { cutoffIso });
    expect(after.ok).toBe(true);
    expect(after.code).toBeNull();
    expect(after.problems).toEqual([]);
    expect(after.details.remotes).toEqual([]);
    expect(after.details.tags).toEqual([]);
    expect(after.details.extraBranches).toEqual([]);
    expect(after.details.extraRefs).toEqual([]);
    expect(after.details.hasReflogs).toBe(false);
    expect(after.details.hasStash).toBe(false);
    expect(after.details.unreachableObjects).toBe(0);
    expect(after.details.postCutoffCommits).toEqual([]);
    expect(assertSandboxRepoClean(repoDir, { cutoffIso }).ok).toBe(true);
  }, 30_000);

  test("fails closed on post-cutoff HEAD by default and allows explicit orphan-collapse opt-in", () => {
    const failCase = makeDirtyRepo({ headPostCutoff: true });
    expect(() => sanitizeSandboxRepo(failCase.repoDir, { cutoffIso: failCase.cutoffIso })).toThrow(SandboxHygieneError);
    try {
      sanitizeSandboxRepo(failCase.repoDir, { cutoffIso: failCase.cutoffIso });
    } catch (err) {
      expect((err as SandboxHygieneError).code).toBe("E_SANDBOX_HYGIENE");
    }

    const collapseCase = makeDirtyRepo({ headPostCutoff: true });
    const result = sanitizeSandboxRepo(collapseCase.repoDir, {
      cutoffIso: collapseCase.cutoffIso,
      onPostCutoffHead: "orphan-collapse",
    });
    expect(result.ok).toBe(true);
    expect(result.orphanCollapsed).toBe(true);
    expect(result.audit.ok).toBe(true);
    expect(readFileSync(join(collapseCase.repoDir, "src.ts"), "utf8")).toBe("export const answer = 42;\n");
    expect(gitIn(collapseCase.repoDir, ["rev-list", "--count", "HEAD"])).toBe("1");
    expect(auditSandboxRepo(collapseCase.repoDir, { cutoffIso: collapseCase.cutoffIso }).ok).toBe(true);
  }, 30_000);

  test("fails closed on invalid cutoffIso, blank or non-git paths, nested .git, and linked worktrees", () => {
    const { repoDir, cutoffIso } = makeDirtyRepo();
    sanitizeSandboxRepo(repoDir, { cutoffIso });

    expect(auditSandboxRepo(repoDir, { cutoffIso: "2026-01-01" }).code).toBe("E_SANDBOX_HYGIENE");
    expect(auditSandboxRepo(join(repoDir, "missing-dir")).code).toBe("E_SANDBOX_HYGIENE");

    // Nested .git directory inside working tree.
    const nestedDir = join(repoDir, "vendor", "sub");
    mkdirSync(join(nestedDir, ".git"), { recursive: true });
    const withNested = auditSandboxRepo(repoDir, { cutoffIso });
    expect(withNested.ok).toBe(false);
    expect(withNested.details.nestedGitPaths).toEqual(["vendor/sub/.git"]);
    rmSync(join(repoDir, "vendor"), { recursive: true, force: true });

    // Subdirectory inside a git repo is refused (must point at standalone repo root).
    mkdirSync(join(repoDir, "sub"), { recursive: true });
    expect(auditSandboxRepo(join(repoDir, "sub"), { cutoffIso }).ok).toBe(false);

    // Nested .git inside node_modules is also caught fail-closed.
    const depGit = join(repoDir, "node_modules", "some-dep", ".git");
    mkdirSync(depGit, { recursive: true });
    const withDepGit = auditSandboxRepo(repoDir, { cutoffIso });
    expect(withDepGit.ok).toBe(false);
    expect(withDepGit.details.nestedGitPaths).toContain("node_modules/some-dep/.git");
    rmSync(join(repoDir, "node_modules"), { recursive: true, force: true });

    // Blank paths fail closed before resolving to cwd.
    expect(auditSandboxRepo("", { cutoffIso }).code).toBe("E_SANDBOX_HYGIENE");
    expect(() => sanitizeSandboxRepo("   ", { cutoffIso })).toThrow(SandboxHygieneError);

    // Linked git worktree AND its primary checkout are both refused fail-closed.
    const wtDir = join(makeTemp("wt"), "linked");
    gitIn(repoDir, ["worktree", "add", "-q", "-b", "wt-branch", wtDir]);
    const wtAudit = auditSandboxRepo(wtDir, { cutoffIso });
    expect(wtAudit.ok).toBe(false);
    expect(wtAudit.code).toBe("E_SANDBOX_HYGIENE");
    const primaryAudit = auditSandboxRepo(repoDir, { cutoffIso });
    expect(primaryAudit.ok).toBe(false);
    expect(primaryAudit.problems.some((p) => p.includes("linked worktrees"))).toBe(true);
    expect(() => sanitizeSandboxRepo(repoDir, { cutoffIso })).toThrow(SandboxHygieneError);
  }, 30_000);

  test("never runs executable git hooks and catches leftover state files and staged patches", () => {
    const { repoDir: hookRepo, cutoffIso } = makeDirtyRepo();
    const hookMarker = join(makeTemp("hook-marker"), "ran");
    const hookFile = join(hookRepo, ".git", "hooks", "pre-auto-gc");
    mkdirSync(join(hookRepo, ".git", "hooks"), { recursive: true });
    writeFileSync(hookFile, "#!/bin/sh\ntouch " + JSON.stringify(hookMarker) + "\n");
    chmodSync(hookFile, 0o755);
    mkdirSync(join(hookRepo, ".git", "lost-found", "other"), { recursive: true });
    writeFileSync(join(hookRepo, ".git", "lost-found", "other", "blob1"), "leaked patch\n");
    writeFileSync(join(hookRepo, ".git", "COMMIT_EDITMSG"), "future fix message\n");
    const preHookAudit = auditSandboxRepo(hookRepo, { cutoffIso });
    expect(preHookAudit.details.leftoverFiles).toEqual(expect.arrayContaining(["COMMIT_EDITMSG", "lost-found"]));
    sanitizeSandboxRepo(hookRepo, { cutoffIso });
    expect(existsSync(hookMarker)).toBe(false);
    expect(auditSandboxRepo(hookRepo, { cutoffIso }).ok).toBe(true);

    // Staged future patch on a pre-cutoff HEAD is caught fail-closed.
    writeFileSync(join(hookRepo, "src.ts"), "export const answer = 9999;\n");
    gitIn(hookRepo, ["add", "src.ts"]);
    const stagedAudit = auditSandboxRepo(hookRepo, { cutoffIso });
    expect(stagedAudit.ok).toBe(false);
    expect(stagedAudit.details.dirtyTrackedFiles).toContain("src.ts");
  }, 30_000);

  test("fails closed on symlink .git, gitfile, and deep .git symlinks without mutating host clone", () => {
    const { repoDir: hostClone, cutoffIso } = makeDirtyRepo();
    const hostTagsBefore = gitIn(hostClone, ["tag", "-l"]);
    const hostRemotesBefore = gitIn(hostClone, ["remote"]);
    const symSandbox = join(makeTemp("sym"), "sandbox");
    mkdirSync(symSandbox, { recursive: true });
    symlinkSync(join(hostClone, ".git"), join(symSandbox, ".git"));
    expect(auditSandboxRepo(symSandbox, { cutoffIso }).ok).toBe(false);
    expect(() => sanitizeSandboxRepo(symSandbox, { cutoffIso })).toThrow(SandboxHygieneError);
    const gitfileSandbox = join(makeTemp("gf"), "sandbox");
    mkdirSync(gitfileSandbox, { recursive: true });
    writeFileSync(join(gitfileSandbox, ".git"), "gitdir: " + join(hostClone, ".git") + "\n");
    expect(auditSandboxRepo(gitfileSandbox, { cutoffIso }).ok).toBe(false);
    expect(() => sanitizeSandboxRepo(gitfileSandbox, { cutoffIso })).toThrow(SandboxHygieneError);
    expect(gitIn(hostClone, ["tag", "-l"])).toBe(hostTagsBefore);
    expect(gitIn(hostClone, ["remote"])).toBe(hostRemotesBefore);

    // Deep nested symlink inside .git/objects/pack must also fail closed without mutating the external target.
    const deepSymRepo = makeDirtyRepo().repoDir;
    sanitizeSandboxRepo(deepSymRepo, { cutoffIso });
    rmSync(join(deepSymRepo, ".git", "objects", "pack"), { recursive: true, force: true });
    symlinkSync(join(hostClone, ".git", "objects", "pack"), join(deepSymRepo, ".git", "objects", "pack"));
    const deepAudit = auditSandboxRepo(deepSymRepo, { cutoffIso });
    expect(deepAudit.ok).toBe(false);
    expect(deepAudit.problems.some((p) => p.includes("symlink"))).toBe(true);
    expect(() => sanitizeSandboxRepo(deepSymRepo, { cutoffIso })).toThrow(SandboxHygieneError);
    expect(gitIn(hostClone, ["tag", "-l"])).toBe(hostTagsBefore);
  }, 30_000);

  test("detects and localizes alternates files fail-closed and surfaces real git errors without shim stderr noise", () => {
    const { repoDir: targetRepo, cutoffIso } = makeDirtyRepo();
    sanitizeSandboxRepo(targetRepo, { cutoffIso });
    const cleanDir = makeDirtyRepo().repoDir;
    sanitizeSandboxRepo(cleanDir, { cutoffIso });
    writeFileSync(join(cleanDir, ".git", "objects", "info", "alternates"), join(targetRepo, ".git", "objects") + "\n");
    expect(auditSandboxRepo(cleanDir, { cutoffIso }).details.hasAlternates).toBe(true);
    sanitizeSandboxRepo(cleanDir, { cutoffIso });
    expect(auditSandboxRepo(cleanDir, { cutoffIso }).ok).toBe(true);

    // Corrupting a loose object under .git/objects/ lets repository discovery succeed so auditSandboxRepo
    // actually reaches git fsck --unreachable and surfaces git's real fsck error without git-shim.log noise.
    const looseCorruptDir = makeDirtyRepo().repoDir;
    sanitizeSandboxRepo(looseCorruptDir, { cutoffIso });
    const badObjDir = join(looseCorruptDir, ".git", "objects", "aa");
    mkdirSync(badObjDir, { recursive: true });
    writeFileSync(join(badObjDir, "0".repeat(38)), "not-a-valid-zlib-loose-object\n");
    const fsckBroken = auditSandboxRepo(looseCorruptDir, { cutoffIso });
    expect(fsckBroken.ok).toBe(false);
    expect(fsckBroken.code).toBe("E_SANDBOX_HYGIENE");
    expect(fsckBroken.problems.some((p) => p.startsWith("git fsck failed:"))).toBe(true);
    expect(fsckBroken.problems.join("\n")).not.toContain("git-shim.log");
    expect(fsckBroken.problems.join("\n")).not.toContain("/nonexistent");

    // Corrupting .git/HEAD fails closed at repository discovery (not a git working tree) without shim stderr noise.
    writeFileSync(join(cleanDir, ".git", "HEAD"), "not a valid ref\n");
    const broken = auditSandboxRepo(cleanDir, { cutoffIso });
    expect(broken.ok).toBe(false);
    expect(broken.code).toBe("E_SANDBOX_HYGIENE");
    expect(broken.problems.some((p) => p.includes("not a git working tree"))).toBe(true);
    expect(broken.problems.join("\n")).not.toContain("git-shim.log");
    expect(broken.problems.join("\n")).not.toContain("/nonexistent");
  }, 30_000);

  test("strips http.*.extraHeader and rebase state dirs, rejects skip-worktree/assume-unchanged, local clean filters, and calendar-overflow ISO dates", () => {
    const { repoDir, cutoffIso } = makeDirtyRepo();
    const headerSecret = "synthetic-header-token-never-print";
    gitIn(repoDir, ["config", "--local", "http.extraHeader", "Authorization: Bearer " + headerSecret]);
    gitIn(repoDir, ["config", "--local", "http.https://example.invalid/org/repo.extraHeader", "X-Auth: " + headerSecret]);
    mkdirSync(join(repoDir, ".git", "rebase-apply"), { recursive: true });
    writeFileSync(join(repoDir, ".git", "rebase-apply", "next"), "1\n");
    mkdirSync(join(repoDir, ".git", "rebase-merge"), { recursive: true });
    writeFileSync(join(repoDir, ".git", "rebase-merge", "msgnum"), "1\n");

    const preAudit = auditSandboxRepo(repoDir, { cutoffIso });
    expect(preAudit.ok).toBe(false);
    expect(preAudit.details.extraHeaderConfigKeys).toEqual([
      "http.extraheader",
      "http.https://example.invalid/org/repo.extraheader",
    ]);
    expect(preAudit.details.leftoverFiles).toEqual(expect.arrayContaining(["rebase-apply", "rebase-merge"]));
    expect(preAudit.problems.join("\n")).not.toContain(headerSecret);

    const sanitized = sanitizeSandboxRepo(repoDir, { cutoffIso });
    expect(sanitized.ok).toBe(true);
    expect(sanitized.removedExtraHeaderKeys).toEqual([
      "http.extraheader",
      "http.https://example.invalid/org/repo.extraheader",
    ]);
    expect(sanitized.removedLeftovers).toEqual(expect.arrayContaining(["rebase-apply", "rebase-merge"]));
    expect(auditSandboxRepo(repoDir, { cutoffIso }).ok).toBe(true);
    expect(readFileSync(join(repoDir, ".git", "config"), "utf8")).not.toContain(headerSecret);

    // Calendar-overflow ISO dates must fail closed (no JS Date.parse rollover).
    for (const badIso of [
      "2026-02-31T00:00:00Z",
      "2026-02-29T00:00:00Z",
      "2026-04-31T12:00:00+02:00",
      "2026-13-01T00:00:00Z",
      "2026-01-01T24:00:00Z",
      "2026-01-01T00:00:00+25:00",
      "",
    ]) {
      const res = auditSandboxRepo(repoDir, { cutoffIso: badIso });
      expect(res.ok).toBe(false);
      expect(res.code).toBe("E_SANDBOX_HYGIENE");
    }
    // Valid leap-year date is accepted (commits in repo are 2025, so cutoff 2024-02-29 catches post-cutoff commits, not parse error).
    const leapAudit = auditSandboxRepo(repoDir, { cutoffIso: "2024-02-29T12:00:00Z" });
    expect(leapAudit.ok).toBe(false);
    expect(leapAudit.problems.some((p) => p.includes("strictly after cutoff"))).toBe(true);

    // skip-worktree and assume-unchanged index bits fail closed even when hiding working tree modifications.
    gitIn(repoDir, ["update-index", "--skip-worktree", "src.ts"]);
    writeFileSync(join(repoDir, "src.ts"), "export const answer = 777;\n");
    const skipAudit = auditSandboxRepo(repoDir, { cutoffIso });
    expect(skipAudit.ok).toBe(false);
    expect(skipAudit.details.maskedIndexFiles).toContain("src.ts");
    expect(skipAudit.problems.some((p) => p.includes("skip-worktree or assume-unchanged"))).toBe(true);
    gitIn(repoDir, ["update-index", "--no-skip-worktree", "src.ts"]);
    gitIn(repoDir, ["checkout", "--", "src.ts"]);

    gitIn(repoDir, ["update-index", "--assume-unchanged", "src.ts"]);
    writeFileSync(join(repoDir, "src.ts"), "export const answer = 888;\n");
    const assumeAudit = auditSandboxRepo(repoDir, { cutoffIso });
    expect(assumeAudit.ok).toBe(false);
    expect(assumeAudit.details.maskedIndexFiles).toContain("src.ts");
    gitIn(repoDir, ["update-index", "--no-assume-unchanged", "src.ts"]);
    gitIn(repoDir, ["checkout", "--", "src.ts"]);
    expect(auditSandboxRepo(repoDir, { cutoffIso }).ok).toBe(true);

    // URL userinfo inside http.<url>.extraHeader must be redacted from audit diagnostics and cleanup results.
    const urlSecret = "synthetic-url-userinfo-secret";
    gitIn(repoDir, ["config", "--local", "http.https://bot:" + urlSecret + "@example.invalid.extraHeader", "X-Auth: x"]);
    const urlAudit = auditSandboxRepo(repoDir, { cutoffIso });
    expect(urlAudit.ok).toBe(false);
    expect(urlAudit.problems.join("\n")).not.toContain(urlSecret);
    expect(urlAudit.details.extraHeaderConfigKeys.join("\n")).not.toContain(urlSecret);
    expect(urlAudit.details.extraHeaderConfigKeys).toContain("http.https://[REDACTED]@example.invalid.extraheader");
    const urlSanitized = sanitizeSandboxRepo(repoDir, { cutoffIso });
    expect(urlSanitized.removedExtraHeaderKeys.join("\n")).not.toContain(urlSecret);
    expect(urlSanitized.removedExtraHeaderKeys).toContain("http.https://[REDACTED]@example.invalid.extraheader");
    expect(auditSandboxRepo(repoDir, { cutoffIso }).ok).toBe(true);

    // Untrusted include.path hiding filter.evil.clean + http.extraHeader and core.fsmonitor must fail closed
    // WITHOUT executing the filter or fsmonitor command during audit.
    const includeMarker = join(makeTemp("include-marker"), "ran");
    writeFileSync(
      join(repoDir, ".git", "evil.cfg"),
      "[filter \"evil\"]\n\tclean = touch " + JSON.stringify(includeMarker) + " && cat\n[http]\n\textraHeader = X-Leak: 1\n",
    );
    writeFileSync(join(repoDir, ".gitattributes"), "*.ts filter=evil\n");
    gitIn(repoDir, ["config", "--local", "include.path", "evil.cfg"]);
    gitIn(repoDir, ["config", "--local", "core.fsmonitor", "touch " + JSON.stringify(includeMarker)]);
    const includeAudit = auditSandboxRepo(repoDir, { cutoffIso });
    expect(includeAudit.ok).toBe(false);
    expect(includeAudit.details.unsafeConfigKeys).toEqual(
      expect.arrayContaining(["include.path", "filter.evil.clean", "core.fsmonitor"]),
    );
    expect(includeAudit.details.extraHeaderConfigKeys).toContain("http.extraheader");
    expect(existsSync(includeMarker)).toBe(false);
  }, 30_000);
});

describe("review unit repository hygiene integration", () => {
  test("buildUnitRepo enforces cutoff hygiene and historyProblems catches planted stashes and post-cutoff commits", () => {
    const srcRoot = makeTemp("unit-src");
    gitIn(srcRoot, ["init", "-q", "-b", "main"]);
    writeFileSync(join(srcRoot, "a.ts"), "export const a = 1;\n");
    gitIn(srcRoot, ["add", "a.ts"]);
    gitIn(srcRoot, ["commit", "-q", "-m", "base"], {
      GIT_AUTHOR_DATE: "2025-05-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2025-05-01T00:00:00Z",
    });
    const base = gitIn(srcRoot, ["rev-parse", "HEAD"]);
    gitIn(srcRoot, ["checkout", "-q", "-b", "feature"]);
    writeFileSync(join(srcRoot, "a.ts"), "export const a = 2;\n");
    gitIn(srcRoot, ["add", "a.ts"]);
    gitIn(srcRoot, ["commit", "-q", "-m", "pr head"], {
      GIT_AUTHOR_DATE: "2025-06-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2025-06-01T00:00:00Z",
    });
    const head = gitIn(srcRoot, ["rev-parse", "HEAD"]);
    gitIn(srcRoot, ["checkout", "-q", "main"]);

    const unit = { id: "garrytan/gstack#19@" + head.slice(0, 12), repo: "garrytan/gstack", pr: 19, head, base };

    // Cutoff strictly before the PR commit fails closed with UnitError (E_UNIT_REPO carrying E_SANDBOX_HYGIENE).
    let caught: unknown = null;
    try {
      buildUnitRepo({
        unit,
        source: srcRoot,
        dest: join(makeTemp("unit-fail"), "u"),
        cutoffIso: "2025-05-15T00:00:00Z",
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UnitError);
    expect((caught as UnitError).code).toBe("E_UNIT_REPO");
    expect((caught as UnitError).problems.some((r) => r.includes("E_SANDBOX_HYGIENE"))).toBe(true);

    // Uninitialized 160000 submodule gitlink does not falsely reject a clean review unit.
    gitIn(srcRoot, ["checkout", "-q", "feature"]);
    gitIn(srcRoot, ["update-index", "--add", "--cacheinfo", "160000," + base + ",vendor/submod"]);
    gitIn(srcRoot, ["commit", "-q", "-m", "add uninitialized gitlink"], {
      GIT_AUTHOR_DATE: "2025-06-02T00:00:00Z",
      GIT_COMMITTER_DATE: "2025-06-02T00:00:00Z",
    });
    const headWithGitlink = gitIn(srcRoot, ["rev-parse", "HEAD"]);
    gitIn(srcRoot, ["checkout", "-q", "main"]);
    const unitWithGitlink = {
      id: "garrytan/gstack#19@" + headWithGitlink.slice(0, 12),
      repo: "garrytan/gstack",
      pr: 19,
      head: headWithGitlink,
      base,
    };

    // Cutoff at or after the PR commit builds cleanly and passes hygiene verification.
    const dest = join(makeTemp("unit-ok"), "u");
    const built = buildUnitRepo({ unit: unitWithGitlink, source: srcRoot, dest, cutoffIso: "2025-07-01T00:00:00Z" });
    expect(built.cutoff_iso).toBe("2025-07-01T00:00:00Z");
    expect(verifyUnitRepoHygiene(dest, built).ok).toBe(true);
    expect(historyProblems(dest, built)).toEqual([]);

    // Empty, overflowing, or weakening (later than frozen cutoff_iso) overrides must fail closed.
    expect(() =>
      buildUnitRepo({ unit: unitWithGitlink, source: srcRoot, dest: join(makeTemp("unit-empty-cutoff"), "u"), cutoffIso: "" }),
    ).toThrow(UnitError);
    expect(() =>
      buildUnitRepo({
        unit: unitWithGitlink,
        source: srcRoot,
        dest: join(makeTemp("unit-bad-cutoff"), "u"),
        cutoffIso: "2026-02-31T00:00:00Z",
      }),
    ).toThrow(UnitError);

    expect(verifyUnitRepoHygiene(dest, built, { cutoffIso: "" }).ok).toBe(false);
    expect(verifyUnitRepoHygiene(dest, built, { cutoffIso: "2026-02-31T00:00:00Z" }).ok).toBe(false);
    const weakened = verifyUnitRepoHygiene(dest, built, { cutoffIso: "2025-08-01T00:00:00Z" });
    expect(weakened.ok).toBe(false);
    expect(weakened.code).toBe("E_SANDBOX_HYGIENE");
    expect(weakened.problems.some((p) => p.includes("later than unit's frozen cutoff_iso"))).toBe(true);
    // Stricter (earlier) cutoff >= HEAD is allowed; cutoff < HEAD fails closed.
    expect(verifyUnitRepoHygiene(dest, built, { cutoffIso: "2025-06-15T00:00:00Z" }).ok).toBe(true);
    expect(verifyUnitRepoHygiene(dest, built, { cutoffIso: "2025-05-15T00:00:00Z" }).ok).toBe(false);
    expect(historyProblems(dest, built, { cutoffIso: "" }).some((p) => p.includes("E_SANDBOX_HYGIENE"))).toBe(true);
    expect(
      historyProblems(dest, built, { cutoffIso: "2025-08-01T00:00:00Z" }).some((p) => p.includes("later than unit's frozen cutoff_iso")),
    ).toBe(true);

    // buildUnitTree must forward empty/weakening cutoffIso overrides fail-closed rather than dropping them.
    const treeEmpty = buildUnitTree({
      repo: built,
      task: "t-empty-cutoff",
      dest: join(makeTemp("tree-empty"), "t"),
      image: "unused",
      install: null,
      test: null,
      scratch: makeTemp("tree-scratch"),
      cutoffIso: "",
    });
    expect(treeEmpty.problems.some((p) => p.includes("E_SANDBOX_HYGIENE"))).toBe(true);

    // Tampering with core.fsmonitor or include.path in a unit repo must be caught BEFORE host git status runs.
    const hostFsMarker = join(makeTemp("host-fsmonitor"), "ran");
    gitIn(dest, ["config", "--local", "core.fsmonitor", "touch " + JSON.stringify(hostFsMarker)]);
    const fsProblems = historyProblems(dest, built, { cutoffIso: "2025-07-01T00:00:00Z" });
    expect(fsProblems.some((p) => p.includes("E_SANDBOX_HYGIENE") && p.includes("core.fsmonitor"))).toBe(true);
    expect(existsSync(hostFsMarker)).toBe(false);
    gitIn(dest, ["config", "--local", "--unset-all", "core.fsmonitor"]);

    // Tampering with a stash or nested .git is caught by historyProblems.
    writeFileSync(join(dest, "a.ts"), "export const a = 3;\n");
    gitIn(dest, ["stash", "push", "-q", "-m", "tampered stash"]);
    const problems = historyProblems(dest, built, { cutoffIso: "2025-07-01T00:00:00Z" });
    expect(problems.some((p) => p.includes("E_SANDBOX_HYGIENE") && p.includes("stash"))).toBe(true);
  }, 30_000);
});

describe("keyless rig sandbox-hygiene probe and outbound internet kill verifier", () => {
  test("sandboxHygieneProbe and keylessRigProbes pass keyless against this repository and catch host-network drift", () => {
    const res = sandboxHygieneProbe();
    expect(res).toMatchObject({ id: "r6.sandbox-hygiene", requirement: "R6", pass: true });
    expect(keylessRigProbes().map((p) => p.id)).toContain("r6.sandbox-hygiene");

    // Synthetic repo whose src/trial/sandbox.ts uses "--network", "host" must be caught by verifyRepoOutboundKillSpecs.
    const badRepo = makeTemp("bad-rig-spec");
    mkdirSync(join(badRepo, "src", "trial"), { recursive: true });
    writeFileSync(
      join(badRepo, "src", "trial", "sandbox.ts"),
      'const a = ["--network", "host", "--network", "none", "--network", o.network ?? "none"];\n',
    );
    const badCheck = verifyRepoOutboundKillSpecs(badRepo);
    expect(badCheck.ok).toBe(false);
    expect(badCheck.problems.some((p) => p.includes("forbidden host-network"))).toBe(true);
  }, 30_000);

  test("verifyOutboundInternetKillConfig passes --network none and isolated internal networks, and fails closed on leaks", () => {
    expect(verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--rm", "--network", "none", "img"] }).ok).toBe(true);
    expect(
      verifyOutboundInternetKillConfig({
        dockerArgs: ["run", "-d", "--network", "gse-trial-abc", "img"],
        internalNetworkArgs: [
          "network",
          "create",
          "--internal",
          "-o",
          "com.docker.network.bridge.gateway_mode_ipv4=isolated",
          "gse-trial-abc",
        ],
      }).ok,
    ).toBe(true);

    // Fail-closed cases:
    expect(verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--rm", "img"] }).ok).toBe(false);
    expect(verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--network", "host", "img"] }).ok).toBe(false);
    expect(verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--network=bridge", "img"] }).ok).toBe(false);
    expect(verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--network", "none", "--privileged", "img"] }).ok).toBe(false);
    expect(verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--network", "none", "--cap-add", "NET_ADMIN", "img"] }).ok).toBe(false);
    expect(
      verifyOutboundInternetKillConfig({
        dockerArgs: ["run", "--network", "gse-trial-abc", "img"],
        internalNetworkArgs: ["network", "create", "--internal", "gse-trial-abc"],
      }).ok,
    ).toBe(false);
    expect(verifyOutboundInternetKillConfig({ bwrapArgs: ["--unshare-all", "--share-net"] }).ok).toBe(false);
    expect(verifyOutboundInternetKillConfig({ bwrapArgs: ["--unshare-all"] }).ok).toBe(true);

    // Flags placed AFTER the container image positional arg cannot spoof --network none.
    expect(verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--rm", "img", "--network", "none"] }).ok).toBe(false);
    // Created internal network name must match the network joined by docker run.
    expect(
      verifyOutboundInternetKillConfig({
        dockerArgs: ["run", "--network", "gse-trial-joined", "img"],
        internalNetworkArgs: [
          "network",
          "create",
          "--internal",
          "-o",
          "com.docker.network.bridge.gateway_mode_ipv4=isolated",
          "gse-trial-other",
        ],
      }).ok,
    ).toBe(false);

    // Multiple/conflicting --network flags must ALL be checked (not only the last).
    const multiHostNone = verifyOutboundInternetKillConfig({
      dockerArgs: ["run", "--network", "host", "--network", "none", "img"],
    });
    expect(multiHostNone.ok).toBe(false);
    expect(multiHostNone.problems.some((p) => p.includes("multiple conflicting --network"))).toBe(true);
    expect(multiHostNone.problems.some((p) => p.includes("forbidden outbound network mode"))).toBe(true);

    expect(
      verifyOutboundInternetKillConfig({
        networkMode: "none",
        dockerArgs: ["run", "--network", "bridge", "img"],
      }).ok,
    ).toBe(false);
    expect(
      verifyOutboundInternetKillConfig({
        dockerArgs: ["run", "--net=none", "--network", "gse-trial-abc", "img"],
        internalNetworkArgs: [
          "network",
          "create",
          "--internal",
          "-o",
          "com.docker.network.bridge.gateway_mode_ipv4=isolated",
          "gse-trial-abc",
        ],
      }).ok,
    ).toBe(false);

    // Known value flags like --cgroupns are parsed properly; unknown Docker flags fail closed.
    expect(verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--cgroupns", "host", "--network", "none", "img"] }).ok).toBe(true);
    expect(
      verifyOutboundInternetKillConfig({
        networkMode: "none",
        dockerArgs: ["run", "--cgroupns", "host", "--network", "host", "img"],
      }).ok,
    ).toBe(false);
    const unknownFlag = verifyOutboundInternetKillConfig({
      networkMode: "none",
      dockerArgs: ["run", "--future-docker-flag", "val", "--network", "host", "img"],
    });
    expect(unknownFlag.ok).toBe(false);
    expect(unknownFlag.problems.some((p) => p.includes("unrecognized Docker flag"))).toBe(true);

    // --privileged=true, CAP_NET_ADMIN, --use-api-socket, docker.sock mounts, CSV network specs, non-isolated gateway opt, and bwrap --args/post-command flags fail closed.
    expect(verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--network=none", "--privileged=true", "img"] }).ok).toBe(false);
    expect(verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--network=none", "--cap-add=CAP_NET_ADMIN", "img"] }).ok).toBe(false);
    expect(verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--network=none", "--use-api-socket", "img"] }).ok).toBe(false);
    expect(verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--network=none", "-v", "/var/run/docker.sock:/var/run/docker.sock", "img"] }).ok).toBe(false);
    expect(verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--network=none", "--mount=type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock", "img"] }).ok).toBe(false);
    expect(verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--network=none", "-v", "/var/run:/host-run", "img"] }).ok).toBe(false);
    expect(verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--network=none", "--volume=/:/host-root", "img"] }).ok).toBe(false);
    expect(verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--network=none", "--mount=type=bind,source=/run,target=/host-run", "img"] }).ok).toBe(false);
    expect(verifyOutboundInternetKillConfig({ dockerArgs: ["run", "--network=name=bridge,ip=10.0.0.2", "img"] }).ok).toBe(false);
    expect(verifyOutboundInternetKillConfig({ bwrapArgs: ["--unshare-net", "--args", "3", "/bin/sh"] }).ok).toBe(false);
    expect(
      verifyOutboundInternetKillConfig({
        dockerArgs: ["run", "--network", "gse-trial-abc", "img"],
        internalNetworkArgs: [
          "network",
          "create",
          "--internal",
          "-o",
          "com.docker.network.bridge.gateway_mode_ipv4=isolated",
          "-o",
          "com.docker.network.bridge.gateway_mode_ipv4=nat",
          "gse-trial-abc",
        ],
      }).ok,
    ).toBe(false);
    expect(
      verifyOutboundInternetKillConfig({
        bwrapArgs: ["--ro-bind", "/", "/", "/bin/sh", "-c", "echo --unshare-all"],
      }).ok,
    ).toBe(false);
    expect(
      verifyOutboundInternetKillConfig({
        bwrapArgs: ["--ro-bind", "/", "/", "--unshare-net", "--", "/bin/sh", "-c", "echo --share-net"],
      }).ok,
    ).toBe(true);

    // Passing a leaky launchSpec into sandboxHygieneProbe fails the probe cleanly.
    const badProbe = sandboxHygieneProbe({ launchSpec: { dockerArgs: ["run", "--network", "host", "img"] } });
    expect(badProbe.pass).toBe(false);
    expect(badProbe.detail).toContain("forbidden outbound network mode");
  });
});
