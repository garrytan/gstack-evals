import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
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
  write(dir, "docs/test-value-bar.md", "# Test value bar\n");
  write(dir, "test/ship-budget.test.ts", "expect(fixedBug).toBe(true);\n");
  write(dir, "browse/test/cookie.test.ts", "expect(cookieFix).toBe(true);\n");
  write(
    dir,
    "review/SKILL.md",
    [
      "---",
      "name: review",
      "description: review skill",
      "---",
      "Read ~/.claude/skills/gstack/docs/test-value-bar.md and ~/.claude/skills/gstack/review/checklist.md",
      "Run bin/gstack-review-log, bin/gstack-question-log, and bin/gstack-skill-start",
      "Never leak ~/.claude/skills/gstack/test/ship-budget.test.ts or ~/.claude/skills/gstack/CHANGELOG.md",
    ].join("\n") + "\n",
  );
  write(dir, "review/SKILL.md.tmpl", "TEMPLATE SOURCE MUST NOT SHIP\n");
  write(dir, "review/checklist.md", "# Review Checklist\n");
  write(dir, "review/sections/review-army.md", "# Review Army\n");
  write(dir, "review/sections/review-army.md.tmpl", "SECTION TEMPLATE MUST NOT SHIP\n");
  write(dir, "review/specialists/security.md", "# Security specialist\n");
  write(
    dir,
    "ship/SKILL.md",
    [
      "---",
      "name: ship",
      "description: ship skill",
      "---",
      "Read ~/.claude/skills/gstack/review/checklist.md and ~/.claude/skills/gstack/review/specialists/*.md",
    ].join("\n") + "\n",
  );
  write(
    dir,
    "autoplan/SKILL.md",
    [
      "---",
      "name: autoplan",
      "description: autoplan skill",
      "---",
      "Read ~/.claude/skills/gstack/plan-ceo-review/SKILL.md",
    ].join("\n") + "\n",
  );
  write(
    dir,
    "plan-ceo-review/SKILL.md",
    [
      "---",
      "name: plan-ceo-review",
      "description: ceo review skill",
      "---",
      "Read ~/.claude/skills/gstack/plan-ceo-review/sections/review-sections.md",
    ].join("\n") + "\n",
  );
  write(dir, "plan-ceo-review/sections/review-sections.md", "# CEO Review Sections\n");
  write(dir, "plan-ceo-review/SKILL.md.tmpl", "TEMPLATE MUST NOT SHIP\n");
  write(dir, "hosts/claude/hooks/route-hook", "#!/usr/bin/env bun\nimport '../../../lib/side-effect-init.ts';\nimport { sharedHelper } from '../../../lib/hook-helper.ts';\nconsole.log(sharedHelper());\n", 0o755);
  write(dir, "hosts/codex/hooks/codex-hook.ts", "export const ok = true;\n");
  write(dir, "lib/side-effect-init.ts", "export const sideEffectLoaded = true;\n");
  write(dir, "lib/hook-helper.ts", "export const sharedHelper = () => 'hook-ok';\n");
  write(dir, "lib/review-helper.ts", "export const reviewHelper = () => 'review-ok';\n");
  write(dir, "lib/ship-budget.ts", "// post-fix production code from another PR\nexport const leak = true;\n");
  write(dir, "lib/pregate/import-graph.ts", "export const unrelated = true;\n");
  write(dir, "scripts/question-registry.ts", "export const QUESTIONS = [];\n");
  write(dir, "scripts/psychographic-signals.ts", "export const SIGNALS = {};\n");
  write(dir, "scripts/skill-bin-drift.ts", "// post-fix script from another PR\nexport const drift = true;\n");
  write(dir, "bin/gstack-state-root.sh", "GSTACK_STATE_ROOT=ok\n", 0o755);
  write(dir, "bin/gstack-skill-start", "#!/usr/bin/env bash\n. \"\$(dirname \"\$0\")/gstack-state-root.sh\"\nexec bun \"\$SCRIPT_DIR/../lib/review-helper.ts\"\n", 0o755);
  write(dir, "bin/gstack-review-log", "#!/usr/bin/env bun\nimport '../lib/side-effect-init.ts';\nimport { reviewHelper } from '../lib/review-helper.ts';\nconsole.log(reviewHelper());\n", 0o755);
  write(dir, "bin/gstack-question-log", "#!/usr/bin/env bash\nGSTACK_SCRIPTS_DIR=\"\$SCRIPT_DIR/../scripts\" bun -e \"await import(process.env.GSTACK_SCRIPTS_DIR + '/psychographic-signals.ts'); await import(process.env.GSTACK_SCRIPTS_DIR + '/question-registry.ts');\"\n", 0o755);
  write(dir, "bin/gstack-hook-only", "#!/usr/bin/env bun\nconsole.log('hook-bin');\n", 0o755);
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
      "  ln -sfn \"\$ROOT/ship\" \"\$HOME/.claude/skills/ship\"",
      "  ln -sfn \"\$ROOT/autoplan\" \"\$HOME/.claude/skills/autoplan\"",
      "  printf '{\"hooks\":{\"PreToolUse\":[\"~/.local/share/gstack/hosts/claude/hooks/route-hook\",\"~/.local/share/gstack/bin/gstack-hook-only\"]}}\n' > \"\$HOME/.claude/settings.json\"",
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
  test("Claude installArms strips .git, tests, unreferenced docs, *.tmpl, and unrelated repo files while tracing side-effect imports, GSTACK_SCRIPTS_DIR, and single-file hook refs", () => {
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
      // Stripped: .git, tests, changelogs, unreferenced docs, templates, unrelated skills, unrelated bin/lib/scripts.
      // Even though settings.json referenced gstack/bin/gstack-hook-only, sibling bin/gstack-doctor and bin/gstack-review-plan stay stripped.
      for (const dropped of [
        ".git",
        "CHANGELOG.md",
        "TODOS.md",
        "README.md",
        "AGENTS.md",
        "CLAUDE.md",
        "docs/architecture.md",
        "test",
        "browse",
        "review/SKILL.md.tmpl",
        "review/sections/review-army.md.tmpl",
        "autoplan",
        "plan-ceo-review",
        "bin/gstack-review-plan",
        "bin/gstack-doctor",
        "lib/ship-budget.ts",
        "lib/pregate",
        "scripts/skill-bin-drift.ts",
      ]) {
        expect(existsSync(g(dropped))).toBe(false);
      }
      expect(existsSync(join(home, ".claude/skills/autoplan"))).toBe(false);

      // Retained: target skill, referenced docs, hooks, exact referenced hook bin, side-effect import, GSTACK_SCRIPTS_DIR deps, core + referenced bins, and metadata.
      for (const kept of [
        "VERSION",
        "ETHOS.md",
        "package.json",
        "docs/test-value-bar.md",
        "review/SKILL.md",
        "review/checklist.md",
        "review/sections/review-army.md",
        "review/specialists/security.md",
        "hosts/claude/hooks/route-hook",
        "bin/gstack-hook-only",
        "lib/side-effect-init.ts",
        "lib/hook-helper.ts",
        "lib/review-helper.ts",
        "scripts/question-registry.ts",
        "scripts/psychographic-signals.ts",
        "bin/gstack-skill-start",
        "bin/gstack-state-root.sh",
        "bin/gstack-review-log",
        "bin/gstack-question-log",
      ]) {
        expect(existsSync(g(kept))).toBe(true);
      }
      expect(existsSync(join(home, ".claude/skills/gstack/review/SKILL.md"))).toBe(true);
      expect(existsSync(join(home, ".claude/skills/review/SKILL.md"))).toBe(true);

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

  test("traces cross-skill markdown references transitively for ship and autoplan without keeping templates", () => {
    const root = makeTemp("gse-bundle-cross-");
    try {
      const repoDir = join(root, "gstack");
      const sha = makeFakeGstackRepo(repoDir);
      const state = join(root, "state");

      const [shipInstalled] = installArms({
        host: "claude",
        skill: null,
        base: null,
        skills: { gstack: "ship" },
        arms: [{ name: "gstack", kind: "stack", stack: { repo: "garrytan/gstack", sha }, install: { claude: gstackArmInstall("claude", { skill: "ship" }) } }],
        sources: [repoDir],
        state,
        runner: localInstaller(join(state, "ship")),
      });
      const shipG = (p: string) => join(shipInstalled!.layers[0]!.src, ".local/share/gstack", p);
      expect(existsSync(shipG("ship/SKILL.md"))).toBe(true);
      expect(existsSync(shipG("review/checklist.md"))).toBe(true);
      expect(existsSync(shipG("review/specialists/security.md"))).toBe(true);
      expect(existsSync(shipG("plan-ceo-review"))).toBe(false);

      const [autoInstalled] = installArms({
        host: "claude",
        skill: null,
        base: null,
        skills: { gstack: "autoplan" },
        arms: [{ name: "gstack", kind: "stack", stack: { repo: "garrytan/gstack", sha }, install: { claude: gstackArmInstall("claude", { skill: "autoplan" }) } }],
        sources: [repoDir],
        state,
        runner: localInstaller(join(state, "autoplan")),
      });
      const autoG = (p: string) => join(autoInstalled!.layers[0]!.src, ".local/share/gstack", p);
      expect(existsSync(autoG("autoplan/SKILL.md"))).toBe(true);
      expect(existsSync(autoG("plan-ceo-review/SKILL.md"))).toBe(true);
      expect(existsSync(autoG("plan-ceo-review/sections/review-sections.md"))).toBe(true);
      expect(existsSync(autoG("plan-ceo-review/SKILL.md.tmpl"))).toBe(false);
      expect(existsSync(autoG("review/specialists/security.md"))).toBe(false);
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

  test("gstackArmInstall preserves set -e across compound baseCommand in sh -eu and sh", () => {
    const home = makeTemp("gse-bundle-sete-");
    try {
      const root = join(home, ".local/share/gstack");
      write(root, "CHANGELOG.md", "should-stay-if-base-fails\n");
      write(root, "review/SKILL.md", "---\nname: review\n---\n");
      const cmd = gstackArmInstall("claude", { skill: "review", baseCommand: "false; echo SHOULD_NOT_RUN" });
      for (const flags of [["-eu", "-c", cmd], ["-c", cmd]]) {
        const res = spawnSync("sh", flags, { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home }, encoding: "utf8" });
        expect(res.status).toBe(1);
        expect(res.stdout).toBe("");
        expect(existsSync(join(root, "CHANGELOG.md"))).toBe(true);
      }
    } finally {
      removeTree(home);
    }
  });

  test("stripGstackBundle strips nested .git inside node_modules while preserving package files", () => {
    const home = makeTemp("gse-bundle-nm-");
    try {
      const root = join(home, ".local/share/gstack");
      write(root, ".git/HEAD", "ref: refs/heads/main\n");
      write(root, "node_modules/pkg/.git/HEAD", "ref: refs/heads/main\n");
      write(root, "node_modules/pkg/index.js", "module.exports = 1;\n");
      write(root, "review/SKILL.md", "---\nname: review\n---\n");
      mkdirSync(join(home, ".claude/skills"), { recursive: true });
      symlinkSync(join(root, "review"), join(home, ".claude/skills/review"));

      const res = stripGstackBundle(home, { skill: "review", host: "claude" });
      expect(res.removedFiles).toBeGreaterThan(0);
      expect(existsSync(join(root, ".git"))).toBe(false);
      expect(existsSync(join(root, "node_modules/pkg/.git"))).toBe(false);
      expect(existsSync(join(root, "node_modules/pkg/index.js"))).toBe(true);
      expect(existsSync(join(root, "review/SKILL.md"))).toBe(true);
    } finally {
      removeTree(home);
    }
  });

  test("preserves transitive TS imports from env -S bun bins and shebang .ts files while stripping unrelated bins, .git, and skills", () => {
    const home = makeTemp("gse-bundle-env-s-");
    try {
      const root = join(home, ".local/share/gstack");
      write(root, ".git/HEAD", "ref: refs/heads/main\n");
      write(root, "CHANGELOG.md", "## secret changelog\n");
      write(root, "test/leak.test.ts", "export const leaked = true;\n");
      write(root, "autoplan/SKILL.md", "---\nname: autoplan\n---\n");
      write(
        root,
        "review/SKILL.md",
        [
          "---",
          "name: review",
          "---",
          "Run bin/gstack-review-precision, bin/gstack-state-matrix, and bin/gstack-design-md.ts",
        ].join("\n") + "\n",
      );
      write(
        root,
        "bin/gstack-review-precision",
        [
          "#!/usr/bin/env -S bun --no-env-file --config=/dev/null",
          "import {",
          "  selectSpecialists,",
          "} from '../lib/review-precision';",
          "console.log(selectSpecialists());",
        ].join("\n") + "\n",
        0o755,
      );
      write(
        root,
        "bin/gstack-state-matrix",
        [
          "#!/usr/bin/env -S bun --no-env-file --config=/dev/null",
          "import { mapStateMatrixOutput } from '../lib/review-scope';",
          "console.log(mapStateMatrixOutput());",
        ].join("\n") + "\n",
        0o755,
      );
      write(
        root,
        "bin/gstack-design-md.ts",
        [
          "#!/usr/bin/env -S bun --no-env-file --config=/dev/null",
          "import {",
          "  renderDesign,",
          "} from '../lib/design-md';",
          "console.log(renderDesign());",
        ].join("\n") + "\n",
        0o755,
      );
      write(
        root,
        "bin/gstack-unrelated",
        [
          "#!/usr/bin/env -S bun --no-env-file --config=/dev/null",
          "import { secret } from '../lib/unrelated-secret';",
          "console.log(secret());",
        ].join("\n") + "\n",
        0o755,
      );
      write(root, "lib/review-precision.ts", "export const selectSpecialists = () => 'precision-ok';\n");
      write(root, "lib/review-scope.ts", "import { ledgerTag } from './review-ledger';\nexport const mapStateMatrixOutput = () => 'scope-' + ledgerTag();\n");
      write(root, "lib/review-ledger.ts", "export const ledgerTag = () => 'ledger-ok';\n");
      write(root, "lib/design-md.ts", "export const renderDesign = () => 'design-ok';\n");
      write(root, "lib/unrelated-secret.ts", "export const secret = () => 'must-strip';\n");
      mkdirSync(join(home, ".claude/skills"), { recursive: true });
      symlinkSync(root, join(home, ".claude/skills/gstack"));
      symlinkSync(join(root, "review"), join(home, ".claude/skills/review"));
      symlinkSync(join(root, "autoplan"), join(home, ".claude/skills/autoplan"));

      stripGstackBundle(home, { skill: "review", host: "claude" });

      for (const kept of [
        "bin/gstack-review-precision",
        "bin/gstack-state-matrix",
        "bin/gstack-design-md.ts",
        "lib/review-precision.ts",
        "lib/review-scope.ts",
        "lib/review-ledger.ts",
        "lib/design-md.ts",
      ]) {
        expect(existsSync(join(root, kept))).toBe(true);
      }
      const precRun = spawnSync(process.execPath, [join(root, "bin/gstack-review-precision")], { encoding: "utf8" });
      expect(precRun.status).toBe(0);
      expect(precRun.stdout.trim()).toBe("precision-ok");
      const matrixRun = spawnSync(process.execPath, [join(root, "bin/gstack-state-matrix")], { encoding: "utf8" });
      expect(matrixRun.status).toBe(0);
      expect(matrixRun.stdout.trim()).toBe("scope-ledger-ok");
      const designRun = spawnSync(process.execPath, [join(root, "bin/gstack-design-md.ts")], { encoding: "utf8" });
      expect(designRun.status).toBe(0);
      expect(designRun.stdout.trim()).toBe("design-ok");

      for (const dropped of [
        ".git",
        "CHANGELOG.md",
        "test",
        "autoplan",
        "bin/gstack-unrelated",
        "lib/unrelated-secret.ts",
      ]) {
        expect(existsSync(join(root, dropped))).toBe(false);
      }
      expect(existsSync(join(home, ".claude/skills/autoplan"))).toBe(false);
    } finally {
      removeTree(home);
    }
  });

  test("preserves shell helpers sourced via BASH_SOURCE, cd-dirname-pwd, prefixed vars, and explicit source without leaking unrelated skills or throwing ENOTDIR", () => {
    const home = makeTemp("gse-bundle-shell-helpers-");
    try {
      const root = join(home, ".local/share/gstack");
      write(root, ".git/HEAD", "ref: refs/heads/main\n");
      write(root, "setup", "#!/usr/bin/env bash\necho setup\n", 0o755);
      write(root, "gstack-upgrade/SKILL.md", "---\nname: gstack-upgrade\n---\n");
      write(root, "autoplan/SKILL.md", "---\nname: autoplan\n---\n");
      write(root, "bin/gstack-upgrade", "#!/usr/bin/env bash\necho upgrade\n", 0o755);
      write(root, "bin/gstack-unused.sh", "unused_fn() { echo nope; }\n", 0o755);
      write(
        root,
        "review/SKILL.md",
        [
          "---",
          "name: review",
          "---",
          "Run bin/gstack-wtree, bin/gstack-install-registry.sh, bin/gstack-diff-scope, bin/gstack-codex-probe, bin/gstack-bun-version.sh, and bin/gstack-developer-profile",
        ].join("\n") + "\n",
      );
      write(root, "bin/gstack-path-spelling.sh", "gstack_path_shell() { printf 'spelled:%s\n' \"$1\"; }\n", 0o755);
      write(root, "bin/gstack-sanitize-echo.sh", "gstack_sanitize_echo() { printf '%s' \"$1\"; }\n", 0o755);
      write(root, "lib/default-base.ts", "console.log('main');\n");
      write(root, "scripts/resolve-codex-generation-model.ts", "console.log('gpt-6.2-sol');\n");
      write(root, "scripts/archetypes.ts", "export const ARCHETYPES = ['builder'];\n");
      write(
        root,
        "bin/gstack-wtree",
        [
          "#!/usr/bin/env bash",
          "set -euo pipefail",
          '. "$(cd "$(dirname "$0")" && pwd)/gstack-path-spelling.sh"',
          'gstack_path_shell "$1"',
        ].join("\n") + "\n",
        0o755,
      );
      write(
        root,
        "bin/gstack-install-registry.sh",
        [
          "# shellcheck shell=bash",
          '. "$(dirname "${BASH_SOURCE[0]}")/gstack-path-spelling.sh" 2>/dev/null || true',
          'test -f "$DIR/gstack-upgrade/SKILL.md" || true',
          'test -f "$ROOT/setup" || true',
        ].join("\n") + "\n",
        0o755,
      );
      write(
        root,
        "bin/gstack-diff-scope",
        [
          "#!/usr/bin/env bash",
          '_default_base_ts() { bun "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd)/lib/default-base.ts" "$@"; }',
        ].join("\n") + "\n",
        0o755,
      );
      write(
        root,
        "bin/gstack-codex-probe",
        [
          "#!/usr/bin/env bash",
          '_line=$(bun run "$_GSTACK_CODEX_BIN/../scripts/resolve-codex-generation-model.ts" "$@")',
        ].join("\n") + "\n",
        0o755,
      );
      write(
        root,
        "bin/gstack-bun-version.sh",
        [
          "# shellcheck shell=bash",
          'echo "$( (. "$1/bin/gstack-sanitize-echo.sh" && gstack_sanitize_echo ok) 2>/dev/null)"',
        ].join("\n") + "\n",
        0o755,
      );
      write(
        root,
        "bin/gstack-developer-profile",
        [
          "#!/usr/bin/env bash",
          'bun -e "const mod = await import(\'./scripts/archetypes.ts\'); console.log(mod.ARCHETYPES[0]);"',
        ].join("\n") + "\n",
        0o755,
      );
      mkdirSync(join(home, ".claude/skills"), { recursive: true });
      symlinkSync(root, join(home, ".claude/skills/gstack"));
      symlinkSync(join(root, "review"), join(home, ".claude/skills/review"));
      symlinkSync(join(root, "autoplan"), join(home, ".claude/skills/autoplan"));
      symlinkSync(join(root, "gstack-upgrade"), join(home, ".claude/skills/gstack-upgrade"));

      stripGstackBundle(home, { skill: "review", host: "claude" });

      for (const kept of [
        "bin/gstack-path-spelling.sh",
        "bin/gstack-sanitize-echo.sh",
        "lib/default-base.ts",
        "scripts/resolve-codex-generation-model.ts",
        "scripts/archetypes.ts",
      ]) {
        expect(existsSync(join(root, kept))).toBe(true);
      }
      const wtreeRun = spawnSync("bash", [join(root, "bin/gstack-wtree"), "/tmp/demo"], { encoding: "utf8" });
      expect(wtreeRun.status).toBe(0);
      expect(wtreeRun.stdout.trim()).toBe("spelled:/tmp/demo");

      for (const dropped of [
        ".git",
        "setup",
        "gstack-upgrade",
        "autoplan",
        "bin/gstack-upgrade",
        "bin/gstack-unused.sh",
      ]) {
        expect(existsSync(join(root, dropped))).toBe(false);
      }
      expect(existsSync(join(home, ".claude/skills/gstack-upgrade"))).toBe(false);
      expect(existsSync(join(home, ".claude/skills/autoplan"))).toBe(false);
    } finally {
      removeTree(home);
    }
  });

  test("gstackArmInstall inline stripper keeps env -S bun imports and BASH_SOURCE sourced helpers end-to-end", () => {
    const home = makeTemp("gse-bundle-inline-");
    try {
      const root = join(home, ".local/share/gstack");
      write(root, ".git/HEAD", "ref: refs/heads/main\n");
      write(root, "autoplan/SKILL.md", "---\nname: autoplan\n---\n");
      write(root, "review/SKILL.md", "---\nname: review\n---\nRun bin/gstack-state-matrix and bin/gstack-install-registry.sh\n");
      write(
        root,
        "bin/gstack-state-matrix",
        "#!/usr/bin/env -S bun --no-env-file --config=/dev/null\nimport {\n  mapStateMatrixOutput,\n} from '../lib/review-scope';\nconsole.log(mapStateMatrixOutput());\n",
        0o755,
      );
      write(root, "lib/review-scope.ts", "export const mapStateMatrixOutput = () => 'inline-scope-ok';\n");
      write(
        root,
        "bin/gstack-install-registry.sh",
        '# shellcheck shell=bash\n. "$(dirname "${BASH_SOURCE[0]}")/gstack-path-spelling.sh"\n',
        0o755,
      );
      write(root, "bin/gstack-path-spelling.sh", "gstack_path_shell() { printf '%s\n' \"$1\"; }\n", 0o755);
      mkdirSync(join(home, ".claude/skills"), { recursive: true });
      symlinkSync(root, join(home, ".claude/skills/gstack"));
      symlinkSync(join(root, "review"), join(home, ".claude/skills/review"));
      symlinkSync(join(root, "autoplan"), join(home, ".claude/skills/autoplan"));

      const cmd = gstackArmInstall("claude", { skill: "review", baseCommand: "true" });
      const res = spawnSync("sh", ["-eu", "-c", cmd], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home }, encoding: "utf8" });
      expect(res.status).toBe(0);
      expect(existsSync(join(root, "lib/review-scope.ts"))).toBe(true);
      expect(existsSync(join(root, "bin/gstack-path-spelling.sh"))).toBe(true);
      expect(existsSync(join(root, ".git"))).toBe(false);
      expect(existsSync(join(root, "autoplan"))).toBe(false);
      expect(existsSync(join(home, ".claude/skills/autoplan"))).toBe(false);
    } finally {
      removeTree(home);
    }
  });

  test("preserves indented nested shell source paths and multi-hop JS symlink chains while stopping on cycles and forbidden targets", () => {
    const home = makeTemp("gse-bundle-nested-symlink-");
    try {
      const root = join(home, ".local/share/gstack");
      write(root, ".git/HEAD", "ref: refs/heads/main\n");
      write(root, "test/secret.ts", "export const secret = 'nope';\n");
      write(
        root,
        "review/SKILL.md",
        [
          "---",
          "name: review",
          "---",
          "Run bin/gstack-nested-sh, bin/gstack-symlink-bin, bin/gstack-cycle-bin, and bin/gstack-forbidden-link",
        ].join("\n") + "\n",
      );
      write(root, "lib/deps/common.sh", "nested_common() { echo nested-ok; }\n", 0o755);
      write(root, "lib/deps/sub.sh", "nested_sub() { echo sub-ok; }\n", 0o755);
      write(root, "lib/setup-redir.sh", "redir_helper() { echo redir-ok; }\n", 0o755);
      write(
        root,
        "bin/gstack-nested-sh",
        [
          "#!/usr/bin/env bash",
          "set -euo pipefail",
          "if true; then",
          '  source "./lib/deps/common.sh"',
          '  . "$1/lib/deps/sub.sh"',
          "  source ./lib/setup-redir.sh>/dev/null",
          "fi",
          "nested_common",
          "nested_sub",
          "redir_helper",
        ].join("\n") + "\n",
        0o755,
      );
      write(root, "lib/real-target.ts", "export const targetVal = () => 'chain-ok';\n");
      symlinkSync("./real-target.ts", join(root, "lib/hop-two.ts"));
      symlinkSync("./hop-two.ts", join(root, "lib/hop-one.ts"));
      write(root, "lib/real-dir/used.ts", "export const usedVal = () => 'dir-link-ok';\n");
      write(root, "lib/real-dir/unused.ts", "export const unusedVal = () => 'must-strip';\n");
      symlinkSync("./real-dir", join(root, "lib/alias-dir"));
      write(
        root,
        "bin/gstack-symlink-bin",
        [
          "#!/usr/bin/env -S bun --no-env-file --config=/dev/null",
          "import { targetVal } from '../lib/hop-one';",
          "import { usedVal } from '../lib/alias-dir/used';",
          "console.log(targetVal() + ':' + usedVal());",
        ].join("\n") + "\n",
        0o755,
      );
      symlinkSync("./loop-b.ts", join(root, "lib/loop-a.ts"));
      symlinkSync("./loop-a.ts", join(root, "lib/loop-b.ts"));
      write(
        root,
        "bin/gstack-cycle-bin",
        "#!/usr/bin/env -S bun --no-env-file --config=/dev/null\nimport '../lib/loop-a';\n",
        0o755,
      );
      symlinkSync("../test/secret.ts", join(root, "lib/to-test.ts"));
      write(
        root,
        "bin/gstack-forbidden-link",
        "#!/usr/bin/env -S bun --no-env-file --config=/dev/null\nimport '../lib/to-test';\n",
        0o755,
      );
      mkdirSync(join(home, ".claude/skills"), { recursive: true });
      symlinkSync(root, join(home, ".claude/skills/gstack"));
      symlinkSync(join(root, "review"), join(home, ".claude/skills/review"));

      stripGstackBundle(home, { skill: "review", host: "claude" });

      expect(existsSync(join(root, "lib/deps/common.sh"))).toBe(true);
      expect(existsSync(join(root, "lib/deps/sub.sh"))).toBe(true);
      expect(existsSync(join(root, "lib/setup-redir.sh"))).toBe(true);
      const shRun = spawnSync("bash", [join(root, "bin/gstack-nested-sh"), root], { cwd: root, encoding: "utf8" });
      expect(shRun.status).toBe(0);
      expect(shRun.stdout.trim()).toBe("nested-ok\nsub-ok\nredir-ok");

      expect(existsSync(join(root, "lib/hop-one.ts"))).toBe(true);
      expect(existsSync(join(root, "lib/hop-two.ts"))).toBe(true);
      expect(existsSync(join(root, "lib/real-target.ts"))).toBe(true);
      expect(existsSync(join(root, "lib/alias-dir/used.ts"))).toBe(true);
      expect(existsSync(join(root, "lib/real-dir/used.ts"))).toBe(true);
      expect(existsSync(join(root, "lib/real-dir/unused.ts"))).toBe(false);
      const linkRun = spawnSync(process.execPath, [join(root, "bin/gstack-symlink-bin")], { encoding: "utf8" });
      expect(linkRun.status).toBe(0);
      expect(linkRun.stdout.trim()).toBe("chain-ok:dir-link-ok");

      expect(existsSync(join(root, "test/secret.ts"))).toBe(false);
      expect(existsSync(join(root, ".git"))).toBe(false);
    } finally {
      removeTree(home);
    }
  });
});
