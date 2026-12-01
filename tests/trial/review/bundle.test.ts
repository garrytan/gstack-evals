import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installArms, localInstaller } from "../../../src/arms/install.ts";
import { removeTree } from "../../../src/trial/cleanup.ts";
import { gstackArmInstall, stripGstackBundle } from "../../../src/trial/review/bundle.ts";

function makeTemp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function write(root: string, rel: string, body: string, mode?: number) {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, body, mode ? { mode } : undefined);
}

function makeFakeGstackRepo(dir: string): string {
  write(dir, "VERSION", "1.106.2.0\n");
  write(dir, "ETHOS.md", "# Ethos\n");
  write(dir, "package.json", JSON.stringify({ name: "gstack", version: "1.106.2.0" }) + "\n");
  write(dir, "CHANGELOG.md", "## 1.106.2.0\n- fixed PR #3596 in lib/ship-budget.ts\n");
  write(dir, "TODOS.md", "- secret future todo\n");
  write(dir, "README.md", "# gstack\n");
  write(dir, "AGENTS.md", "# repo agents\n");
  write(dir, "CLAUDE.md", "# repo claude\n");
  write(dir, "docs/architecture.md", "# internal doc\n");
  write(dir, "test/ship-budget.test.ts", "expect(fixedBug).toBe(true);\n");
  write(dir, "browse/test/cookie.test.ts", "expect(cookieFix).toBe(true);\n");
  write(dir, "review/SKILL.md", "---\nname: review\ndescription: review skill\n---\nRun bin/gstack-review-log and bin/gstack-skill-start\n");
  write(dir, "review/SKILL.md.tmpl", "TEMPLATE SOURCE MUST NOT SHIP\n");
  write(dir, "review/sections/review-army.md", "# Review Army\n");
  write(dir, "review/sections/review-army.md.tmpl", "SECTION TEMPLATE MUST NOT SHIP\n");
  write(dir, "review/specialists/security.md", "# Security specialist\n");
  write(dir, "autoplan/SKILL.md", "---\nname: autoplan\ndescription: unrelated skill\n---\n");
  write(dir, "hosts/claude/hooks/route-hook", "#!/usr/bin/env bun\nimport { sharedHelper } from '../../../lib/hook-helper.ts';\nconsole.log(sharedHelper());\n", 0o755);
  write(dir, "hosts/codex/hooks/codex-hook.ts", "export const ok = true;\n");
  write(dir, "lib/hook-helper.ts", "export const sharedHelper = () => 'hook-ok';\n");
  write(dir, "lib/review-helper.ts", "export const reviewHelper = () => 'review-ok';\n");
  write(dir, "lib/ship-budget.ts", "// post-fix production code from another PR\nexport const leak = true;\n");
  write(dir, "lib/pregate/import-graph.ts", "export const unrelated = true;\n");
  write(dir, "scripts/question-registry.ts", "export const QUESTIONS = [];\n");
  write(dir, "scripts/skill-bin-drift.ts", "// post-fix script from another PR\nexport const drift = true;\n");
  write(dir, "bin/gstack-state-root.sh", "GSTACK_STATE_ROOT=ok\n", 0o755);
  write(dir, "bin/gstack-skill-start", "#!/usr/bin/env bash\n. \"\$(dirname \"\$0\")/gstack-state-root.sh\"\nexec bun \"\$SCRIPT_DIR/../lib/review-helper.ts\"\n", 0o755);
  write(dir, "bin/gstack-review-log", "#!/usr/bin/env bun\nimport { reviewHelper } from '../lib/review-helper.ts';\nconsole.log(reviewHelper());\n", 0o755);
  write(dir, "bin/gstack-review-plan", "#!/usr/bin/env bun\nimport '../lib/ship-budget.ts';\n", 0o755);
  write(dir, "bin/gstack-doctor", "#!/usr/bin/env bun\nimport '../scripts/skill-bin-drift.ts';\n", 0o755);
  write(
    dir,
    "setup",
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "host=claude",
      "while [[ \$# -gt 0 ]]; do",
      "  case \$1 in",
      "    --host) host=\$2; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "ROOT=\$(pwd)",
      "if [[ \$host == claude ]]; then",
      "  mkdir -p \"\$HOME/.claude/skills\"",
      "  ln -sfn \"\$ROOT\" \"\$HOME/.claude/skills/gstack\"",
      "  ln -sfn \"\$ROOT/review\" \"\$HOME/.claude/skills/review\"",
      "  ln -sfn \"\$ROOT/autoplan\" \"\$HOME/.claude/skills/autoplan\"",
      "  printf '{\"hooks\":{\"PreToolUse\":[\"~/.local/share/gstack/hosts/claude/hooks/route-hook\"]}}\n' > \"\$HOME/.claude/settings.json\"",
      "else",
      "  mkdir -p \"\$ROOT/.agents/skills/gstack-review\" \"\$ROOT/.agents/skills/gstack-autoplan\" \"\$HOME/.codex/skills\"",
      "  cp \"\$ROOT/review/SKILL.md\" \"\$ROOT/.agents/skills/gstack-review/SKILL.md\"",
      "  cp -r \"\$ROOT/review/sections\" \"\$ROOT/.agents/skills/gstack-review/sections\"",
      "  cp \"\$ROOT/autoplan/SKILL.md\" \"\$ROOT/.agents/skills/gstack-autoplan/SKILL.md\"",
      "  ln -sfn \"\$ROOT\" \"\$HOME/.codex/skills/gstack\"",
      "  ln -sfn \"\$ROOT/.agents/skills/gstack-review\" \"\$HOME/.codex/skills/gstack-review\"",
      "  ln -sfn \"\$ROOT/.agents/skills/gstack-autoplan\" \"\$HOME/.codex/skills/gstack-autoplan\"",
      "  printf '{\"hooks\":[\"~/.local/share/gstack/hosts/codex/hooks/codex-hook.ts\"]}\n' > \"\$HOME/.codex/hooks.json\"",
      "fi",
    ].join("\n") + "\n",
    0o755,
  );

  const git = (args: string[]) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" } });
    if (r.status !== 0) throw new Error("git " + args.join(" ") + " failed: " + r.stderr);
    return r.stdout.trim();
  };
  git(["init", "-q"]);
  git(["add", "."]);
  git(["commit", "-q", "-m", "fake gstack"]);
  return git(["rev-parse", "HEAD"]);
}

describe("gstack arm bundle stripping (Wave A1)", () => {
  test("Claude installArms strips .git, tests, docs, *.tmpl, and unrelated repo files while keeping /review runnable", () => {
    const root = makeTemp("gse-bundle-claude-");
    try {
      const repoDir = join(root, "gstack");
      const sha = makeFakeGstackRepo(repoDir);
      const state = join(root, "state");
      const [installed] = installArms({
        host: "claude",
        skill: null,
        base: null,
        skills: { gstack: "review" },
        arms: [{ name: "gstack", kind: "stack", stack: { repo: "garrytan/gstack", sha }, install: { claude: gstackArmInstall("claude", { skill: "review" }) } }],
        sources: [repoDir],
        state,
        runner: localInstaller(state),
      });

      const home = installed!.layers[0]!.src;
      const g = (p: string) => join(home, ".local/share/gstack", p);
      // Stripped: .git, tests, changelogs, docs, templates, unrelated skills, unrelated bin/lib/scripts.
      for (const dropped of [
        ".git",
        "CHANGELOG.md",
        "TODOS.md",
        "README.md",
        "AGENTS.md",
        "CLAUDE.md",
        "docs",
        "test",
        "browse",
        "review/SKILL.md.tmpl",
        "review/sections/review-army.md.tmpl",
        "autoplan",
        "bin/gstack-review-plan",
        "bin/gstack-doctor",
        "lib/ship-budget.ts",
        "lib/pregate",
        "scripts/skill-bin-drift.ts",
      ]) {
        expect(existsSync(g(dropped))).toBe(false);
      }
      expect(existsSync(join(home, ".claude/skills/autoplan"))).toBe(false);

      // Retained: target skill, hooks, core + referenced bins, transitive helpers, metadata, and target skill link.
      for (const kept of [
        "VERSION",
        "ETHOS.md",
        "package.json",
        "review/SKILL.md",
        "review/sections/review-army.md",
        "review/specialists/security.md",
        "hosts/claude/hooks/route-hook",
        "lib/hook-helper.ts",
        "lib/review-helper.ts",
        "scripts/question-registry.ts",
        "bin/gstack-skill-start",
        "bin/gstack-state-root.sh",
        "bin/gstack-review-log",
      ]) {
        expect(existsSync(g(kept))).toBe(true);
      }
      expect(existsSync(join(home, ".claude/skills/gstack/review/SKILL.md"))).toBe(true);
      expect(existsSync(join(home, ".claude/skills/review/SKILL.md"))).toBe(true);

      // Retained bin and hook execute cleanly inside the stripped tree.
      const binRun = spawnSync(process.execPath, [g("bin/gstack-review-log")], { encoding: "utf8" });
      expect(binRun.status).toBe(0);
      expect(binRun.stdout.trim()).toBe("review-ok");
      const hookRun = spawnSync(process.execPath, [g("hosts/claude/hooks/route-hook")], { encoding: "utf8" });
      expect(hookRun.status).toBe(0);
      expect(hookRun.stdout.trim()).toBe("hook-ok");
    } finally {
      removeTree(root);
    }
  });

  test("Codex installArms keeps .agents/skills/gstack-review and codex hooks while stripping repo sources", () => {
    const root = makeTemp("gse-bundle-codex-");
    try {
      const repoDir = join(root, "gstack");
      const sha = makeFakeGstackRepo(repoDir);
      const state = join(root, "state");
      const [installed] = installArms({
        host: "codex",
        skill: null,
        base: null,
        skills: { gstack: "review" },
        arms: [{ name: "gstack", kind: "stack", stack: { repo: "garrytan/gstack", sha }, install: { codex: gstackArmInstall("codex", { skill: "review" }) } }],
        sources: [repoDir],
        state,
        runner: localInstaller(state),
      });

      const home = installed!.layers[0]!.src;
      const g = (p: string) => join(home, ".local/share/gstack", p);
      expect(existsSync(join(home, ".codex/skills/gstack-review/SKILL.md"))).toBe(true);
      expect(existsSync(join(home, ".codex/skills/gstack-review/sections/review-army.md"))).toBe(true);
      expect(existsSync(join(home, ".codex/skills/gstack/bin/gstack-skill-start"))).toBe(true);
      expect(existsSync(g("hosts/codex/hooks/codex-hook.ts"))).toBe(true);
      expect(existsSync(join(home, ".codex/skills/gstack-autoplan"))).toBe(false);
      expect(existsSync(g(".agents/skills/gstack-autoplan"))).toBe(false);
      expect(existsSync(g(".git"))).toBe(false);
      expect(existsSync(g("test"))).toBe(false);
      expect(existsSync(g("CHANGELOG.md"))).toBe(false);
      expect(existsSync(g("lib/ship-budget.ts"))).toBe(false);
    } finally {
      removeTree(root);
    }
  });

  test("stripGstackBundle strips nested .git directories and preserves module render inputs when render=true", () => {
    const home = makeTemp("gse-bundle-render-");
    try {
      const root = join(home, ".local/share/gstack");
      write(root, ".git/HEAD", "ref: refs/heads/main\n");
      write(root, "node_modules/pkg/.git/HEAD", "ref: refs/heads/main\n");
      write(root, "node_modules/pkg/index.js", "module.exports = 1;\n");
      write(root, "CHANGELOG.md", "leak\n");
      write(root, "TODOS.md", "leak\n");
      write(root, "test/a.test.ts", "leak\n");
      write(root, "docs/guide.md", "leak\n");
      write(root, "bin/gstack-modules", "#!/usr/bin/env bun\n", 0o755);
      write(root, "review/SKILL.md.tmpl", "keep for render\n");
      write(root, "modules/core.md", "keep for render\n");
      mkdirSync(join(home, ".claude/skills"), { recursive: true });
      symlinkSync(join(root, "review"), join(home, ".claude/skills/review"));

      const res = stripGstackBundle(home, { skill: "review", host: "claude", render: true });
      expect(res.removedFiles).toBeGreaterThan(0);
      expect(existsSync(join(root, ".git"))).toBe(false);
      expect(existsSync(join(root, "node_modules/pkg/.git"))).toBe(false);
      expect(existsSync(join(root, "node_modules/pkg/index.js"))).toBe(true);
      expect(existsSync(join(root, "CHANGELOG.md"))).toBe(false);
      expect(existsSync(join(root, "TODOS.md"))).toBe(false);
      expect(existsSync(join(root, "test"))).toBe(false);
      expect(existsSync(join(root, "docs"))).toBe(false);
      expect(existsSync(join(root, "bin/gstack-modules"))).toBe(true);
      expect(existsSync(join(root, "review/SKILL.md.tmpl"))).toBe(true);
      expect(existsSync(join(root, "modules/core.md"))).toBe(true);
    } finally {
      removeTree(home);
    }
  });
});
