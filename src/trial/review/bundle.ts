// Arm skill bundle stripping for review-units (Wave A1).
//
// gstack's ./setup installs symlinks from ~/.claude/skills/<skill> (or ~/.codex/skills/gstack-<skill>) into the full
// ~/.local/share/gstack checkout. On home-field suites that review garrytan/gstack PRs, leaving the whole checkout in
// the arm image exposes .git/, test/, CHANGELOG.md, TODOS.md, *.tmpl sources and unrelated post-fix bin/, lib/ and
// scripts/ files outside the installed skill's runtime bundle.
//
// stripGstackBundle trims ~/.local/share/gstack and the host's skills directory right after ./setup runs, keeping the
// target skill (without *.tmpl), host hooks, core harness bins, bins referenced by the target skill or hooks, and their
// transitive bin/lib/scripts runtime imports while stripping .git/ and everything outside that bundle.
import { stackInstall } from "../../arms/install.ts";
import type { Host } from "../../types.ts";

export interface StripBundleOptions {
  skill: string;
  host: Host;
  /** When true, bin/gstack-modules render still runs after install, so template and render inputs stay while repo docs/tests/.git are stripped. */
  render?: boolean;
}

export interface StripBundleResult {
  removedFiles: number;
  removedDirs: number;
  keptFiles: number;
}

const shellQuote = (s: string): string => "'" + s.replaceAll("'", "'\\''") + "'";

// Pure-JS stripper function shared between stripGstackBundle() and the inline bun -e step in gstackArmInstall() so
// host-side calls and Docker/local install-container runs execute identical logic.
function stripBundleCore(home: string, skill: string, host: string, render: boolean): StripBundleResult {
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");

  const gstackRoot = path.join(home, ".local", "share", "gstack");
  const skillsDir = path.join(home, host === "claude" ? ".claude" : ".codex", "skills");
  let removedFiles = 0;
  let removedDirs = 0;

  if (!fs.existsSync(gstackRoot)) return { removedFiles: 0, removedDirs: 0, keptFiles: 0 };

  const countEntries = (target: string): { files: number; dirs: number } => {
    const st = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!st) return { files: 0, dirs: 0 };
    if (!st.isDirectory() || st.isSymbolicLink()) return { files: 1, dirs: 0 };
    let files = 0;
    let dirs = 1;
    for (const name of fs.readdirSync(target)) {
      const sub = countEntries(path.join(target, name));
      files += sub.files;
      dirs += sub.dirs;
    }
    return { files, dirs };
  };

  const dropPath = (target: string) => {
    const c = countEntries(target);
    if (!c.files && !c.dirs) return;
    fs.rmSync(target, { recursive: true, force: true });
    removedFiles += c.files;
    removedDirs += c.dirs;
  };

  const stripGitDirs = (dir: string) => {
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!st || !st.isDirectory() || st.isSymbolicLink()) return;
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (name === ".git") {
        dropPath(full);
        continue;
      }
      const child = fs.lstatSync(full, { throwIfNoEntry: false });
      if (child && child.isDirectory() && !child.isSymbolicLink()) stripGitDirs(full);
    }
  };

  stripGitDirs(gstackRoot);
  if (fs.existsSync(skillsDir)) stripGitDirs(skillsDir);

  const countKept = (dir: string): number => {
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!st) return 0;
    if (!st.isDirectory() || st.isSymbolicLink()) return 1;
    let n = 0;
    for (const name of fs.readdirSync(dir)) n += countKept(path.join(dir, name));
    return n;
  };

  if (render) {
    const RENDER_DROP = [
      ".github", ".gitlab-ci.yml", ".gstack", ".env.example", ".gitattributes", ".gitignore", ".osv-scanner.toml",
      "AGENTS.md", "ARCHITECTURE.md", "BROWSER.md", "CHANGELOG.md", "CLAUDE.md", "CONTRIBUTING.md", "DESIGN.md",
      "README.md", "SECURITY.md", "TODOS.md", "USING_GBRAIN_WITH_GSTACK.md",
      "browse", "capy", "changelog.d", "conductor.json", "contrib", "crew", "docs", "extension",
      "licenses", "openclaw", "patches", "plugins", "qm", "slop-scan.config.json", "supabase",
      "test", "test-setup.ts", "tsconfig.json", "tsconfig.test.json",
    ];
    for (const name of RENDER_DROP) dropPath(path.join(gstackRoot, name));
    return { removedFiles, removedDirs, keptFiles: countKept(gstackRoot) };
  }

  const gstackReal = fs.realpathSync(gstackRoot);
  const toRel = (abs: string): string | null => {
    const rel = path.relative(gstackReal, abs).split(path.sep).join("/");
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return rel;
  };

  const keep = new Set<string>();
  const queue: string[] = [];
  const allowedHookDirs = new Set<string>(["hosts/" + host + "/hooks"]);
  const allowedSkillPrefixes = new Set<string>([skill + "/"]);

  const addEntry = (rel: string) => {
    const full = path.join(gstackReal, rel);
    const st = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isDirectory() && !st.isSymbolicLink()) return;
    if (keep.has(rel)) return;
    keep.add(rel);
    if (st.isSymbolicLink()) {
      try {
        const resolved = fs.realpathSync(full);
        const targetRel = toRel(resolved);
        if (targetRel) addTree(resolved, true);
      } catch {
        // Broken symlink inside kept directory is ignored.
      }
      return;
    }
    queue.push(rel);
  };

  const addTree = (dirOrFile: string, skipTmpl: boolean) => {
    const st = fs.lstatSync(dirOrFile, { throwIfNoEntry: false });
    if (!st) return;
    if (!st.isDirectory() || st.isSymbolicLink()) {
      const rel = toRel(dirOrFile);
      if (rel && (!skipTmpl || !rel.endsWith(".tmpl"))) addEntry(rel);
      return;
    }
    for (const name of fs.readdirSync(dirOrFile)) {
      if (name === ".git") continue;
      addTree(path.join(dirOrFile, name), skipTmpl);
    }
  };

  const frontMatterName = (file: string): string | null => {
    try {
      const text = fs.readFileSync(file, "utf8");
      const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      if (!m) return null;
      const n = m[1]!.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
      return n || null;
    } catch {
      return null;
    }
  };

  // 1. Static runtime metadata files.
  for (const rel of ["VERSION", "ETHOS.md", "package.json", ".gstack-installed-hosts", "scripts/jargon-list.json", "scripts/question-registry.ts"]) {
    addEntry(rel);
  }

  // 2. Target skill directory inside gstackRoot (excluding *.tmpl).
  addTree(path.join(gstackReal, skill), true);

  // 3. Target skill registrations in skillsDir (keeps gstack root symlink + target skill entry, drops unrelated skills).
  const keptSkillEntries = new Set<string>(["gstack"]);
  if (fs.existsSync(skillsDir)) {
    for (const name of fs.readdirSync(skillsDir)) {
      if (name === "gstack") continue;
      const full = path.join(skillsDir, name);
      const mdPath = path.join(full, "SKILL.md");
      const fmName = fs.existsSync(mdPath) ? frontMatterName(mdPath) : null;
      const isTarget = name === skill || name === "gstack-" + skill || fmName === skill || fmName === "gstack-" + skill;
      if (!isTarget) continue;
      keptSkillEntries.add(name);
      const collectLinks = (cur: string) => {
        const st = fs.lstatSync(cur, { throwIfNoEntry: false });
        if (!st) return;
        if (st.isSymbolicLink()) {
          try {
            const real = fs.realpathSync(cur);
            const rel = toRel(real);
            if (rel) {
              if (fs.statSync(real).isDirectory()) allowedSkillPrefixes.add(rel + "/");
              else allowedSkillPrefixes.add(path.posix.dirname(rel) + "/");
              addTree(real, true);
            }
          } catch {
            // Dangling symlink.
          }
          return;
        }
        if (st.isDirectory()) {
          for (const child of fs.readdirSync(cur)) collectLinks(path.join(cur, child));
        }
      };
      collectLinks(full);
    }
    for (const name of fs.readdirSync(skillsDir)) {
      if (!keptSkillEntries.has(name)) dropPath(path.join(skillsDir, name));
    }
  }

  // 4. Host hooks directory and any hook files referenced by the host's settings/hooks config.
  addTree(path.join(gstackReal, "hosts", host, "hooks"), false);
  const hookConfigFile = host === "claude" ? path.join(home, ".claude", "settings.json") : path.join(home, ".codex", "hooks.json");
  if (fs.existsSync(hookConfigFile)) {
    try {
      const cfgText = fs.readFileSync(hookConfigFile, "utf8");
      for (const m of cfgText.matchAll(/gstack\/([a-zA-Z0-9_./-]+)/g)) {
        const refRel = m[1]!;
        const refFull = path.join(gstackReal, refRel);
        if (fs.existsSync(refFull) && fs.statSync(refFull).isFile()) {
          const dirRel = path.posix.dirname(refRel);
          if (dirRel && dirRel !== ".") {
            allowedHookDirs.add(dirRel);
            addTree(path.join(gstackReal, dirRel), false);
          } else {
            addEntry(refRel);
          }
        }
      }
    } catch {
      // Unreadable hook config is ignored.
    }
  }

  // 5. Core harness bins + bins explicitly referenced by the target skill or host hooks.
  const CORE_BINS = [
    "gstack-skill-start", "gstack-skill-load", "gstack-skill-end",
    "gstack-session-kind", "gstack-skill-gates", "gstack-config",
    "gstack-paths", "gstack-slug",
  ];
  for (const b of CORE_BINS) addEntry("bin/" + b);

  const isHookFile = (rel: string) => [...allowedHookDirs].some((d) => rel.startsWith(d + "/"));
  const isSkillFile = (rel: string) => [...allowedSkillPrefixes].some((p) => rel.startsWith(p));
  for (const rel of [...keep]) {
    if (!isSkillFile(rel) && !isHookFile(rel)) continue;
    let text = "";
    try { text = fs.readFileSync(path.join(gstackReal, rel), "utf8"); } catch { continue; }
    for (const m of text.matchAll(/(?:bin\/|runBin\(["'])(gstack-[a-zA-Z0-9._-]+)/g)) {
      addEntry("bin/" + m[1]!);
    }
  }

  // 6. Transitive closure for runtime imports (restricted to bin/, lib/, scripts/, kept hooks, and target skill).
  const isAllowedDep = (rel: string) => {
    const top = rel.split("/")[0]!;
    return top === "bin" || top === "lib" || top === "scripts" || isHookFile(rel) || isSkillFile(rel);
  };
  const seen = new Set<string>();
  while (queue.length) {
    const rel = queue.shift()!;
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (rel.endsWith(".md") || rel.endsWith(".json")) continue;
    const full = path.join(gstackReal, rel);
    let text = "";
    try { text = fs.readFileSync(full, "utf8"); } catch { continue; }

    const pushAbs = (cand: string) => {
      const candRel = toRel(cand);
      if (!candRel || candRel.endsWith(".tmpl") || !isAllowedDep(candRel)) return;
      const st = fs.lstatSync(cand, { throwIfNoEntry: false });
      if (st && (st.isFile() || st.isSymbolicLink())) addEntry(candRel);
    };

    for (const m of text.matchAll(/(?:^|[\s;])(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["'](\.\.?\/[^"']+)["']|\brequire\(\s*["'](\.\.?\/[^"']+)["']\s*\)|\bimport\(\s*["'](\.\.?\/[^"']+)["']\s*\)/g)) {
      const spec = m[1] || m[2] || m[3];
      if (!spec) continue;
      const base = path.resolve(path.dirname(full), spec);
      for (const c of [base, base + ".ts", base + ".js", base + ".json", path.join(base, "index.ts"), path.join(base, "index.js")]) {
        const st = fs.lstatSync(c, { throwIfNoEntry: false });
        if (st && st.isFile()) { pushAbs(c); break; }
      }
    }

    if (rel.startsWith("bin/") && (text.startsWith("#!/usr/bin/env bash") || text.startsWith("#!/bin/bash") || text.startsWith("#!/bin/sh") || rel.endsWith(".sh"))) {
      for (const line of text.split("\n")) {
        const code = line.replace(/(^|\s)#.*$/, "");
        for (const m of code.matchAll(/(?:\$\{?(?:SCRIPT_DIR|BIN_DIR|_BIN|DIR|_DIR|HERE|GSTACK_BIN|_GSTACK_BIN|ROOT|GSTACK_ROOT|GSTACK_DIR)\}?|\$\(\s*dirname\s+["']?\$0["']?\s*\))\/([a-zA-Z0-9_./-]+)/g)) {
          const sub = m[1]!;
          for (const c of [path.resolve(path.dirname(full), sub), path.join(gstackReal, sub), path.join(gstackReal, "bin", sub)]) {
            const st = fs.lstatSync(c, { throwIfNoEntry: false });
            if (st && st.isFile()) { pushAbs(c); break; }
          }
        }
      }
    }
  }

  // 7. Prune every file and directory outside keep (preserving node_modules whole, minus .git already stripped above).
  const prune = (dir: string, relDir: string): boolean => {
    let anyKept = false;
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const rel = relDir ? relDir + "/" + name : name;
      if (rel === "node_modules") {
        anyKept = true;
        continue;
      }
      const st = fs.lstatSync(full);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        if (prune(full, rel)) anyKept = true;
        else {
          fs.rmdirSync(full);
          removedDirs++;
        }
      } else if (keep.has(rel)) {
        anyKept = true;
      } else {
        fs.rmSync(full, { force: true });
        removedFiles++;
      }
    }
    return anyKept;
  };

  prune(gstackReal, "");
  return { removedFiles, removedDirs, keptFiles: countKept(gstackReal) };
}

/** Strips .git/ and unrelated gstack repo source/test files from an installed HOME, keeping the target skill bundle and its runtime helpers. */
export function stripGstackBundle(home: string, options: StripBundleOptions): StripBundleResult {
  return stripBundleCore(home, options.skill, options.host, options.render ?? false);
}

/**
 * Wraps a gstack stack arm's installer command with the post-install bundle stripper so the resulting arm image holds
 * only the installed skill bundle and its runtime helpers (no .git/, tests, changelogs, or unrelated repo sources).
 */
export function gstackArmInstall(host: Host, options: { skill: string; baseCommand?: string; render?: boolean }): string {
  const base = (options.baseCommand ?? stackInstall(host)).trim().replace(/;+$/, "");
  const inline = "(" + stripBundleCore.toString() + ")(process.env.HOME||'',process.argv[1],process.argv[2],process.argv[3]==='1');";
  return "{ " + base + "; } && bun -e " + shellQuote(inline) + " " + shellQuote(options.skill) + " " + shellQuote(host) + " " + (options.render ? "1" : "0");
}
