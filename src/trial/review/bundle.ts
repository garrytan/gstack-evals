// Opt-in arm skill bundle stripping for review-units (--strip-arm-bundles).
//
// gstack's ./setup installs symlinks from ~/.claude/skills/<skill> (or ~/.codex/skills/gstack-<skill>) into the full
// ~/.local/share/gstack checkout. On home-field suites that review garrytan/gstack PRs, leaving the whole checkout in
// the arm image exposes .git/, test/, CHANGELOG.md, TODOS.md, *.tmpl sources and unrelated post-fix bin/, lib/ and
// scripts/ files outside the installed skill's runtime bundle.
//
// stripGstackBundle trims ~/.local/share/gstack and the host's skills directory right after ./setup runs, keeping the
// target skill (without *.tmpl), transitively referenced cross-skill/docs/scripts/lib/bin files, host hooks, core
// harness bins, and their transitive runtime imports while stripping .git/ and everything outside that bundle.
import { stackInstall } from "../../arms/install.ts";
import type { Host } from "../../types.ts";

export interface StripBundleOptions {
  skill: string;
  host: Host;
}

export interface StripBundleResult {
  removedFiles: number;
  removedDirs: number;
  keptFiles: number;
}

const shellQuote = (s: string): string => "'" + s.replaceAll("'", "'\\''") + "'";

// Pure-JS stripper function shared between stripGstackBundle() and the inline bun -e step in gstackArmInstall() so
// host-side calls and Docker/local install-container runs execute identical logic.
function stripBundleCore(home: string, skill: string, host: string): StripBundleResult {
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");

  const gstackRoot = path.join(home, ".local", "share", "gstack");
  const skillsDir = path.join(home, host === "claude" ? ".claude" : ".codex", "skills");
  let removedFiles = 0;
  let removedDirs = 0;

  if (!fs.existsSync(gstackRoot)) return { removedFiles: 0, removedDirs: 0, keptFiles: 0 };

  const safeLstat = (target: string) => {
    try {
      return fs.lstatSync(target, { throwIfNoEntry: false });
    } catch {
      return undefined;
    }
  };

  const countEntries = (target: string): { files: number; dirs: number } => {
    const st = safeLstat(target);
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
    const st = safeLstat(dir);
    if (!st || !st.isDirectory() || st.isSymbolicLink()) return;
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (name === ".git") {
        dropPath(full);
        continue;
      }
      const child = safeLstat(full);
      if (child && child.isDirectory() && !child.isSymbolicLink()) stripGitDirs(full);
    }
  };

  stripGitDirs(gstackRoot);
  if (fs.existsSync(skillsDir)) stripGitDirs(skillsDir);

  const countKept = (dir: string): number => {
    const st = safeLstat(dir);
    if (!st) return 0;
    if (!st.isDirectory() || st.isSymbolicLink()) return 1;
    let n = 0;
    for (const name of fs.readdirSync(dir)) n += countKept(path.join(dir, name));
    return n;
  };

  const FORBIDDEN_TOP_DIRS = new Set([
    ".git", ".github", ".gstack", "test", "tests", "changelog.d", "licenses", "patches",
    "plugins", "contrib", "crew", "capy", "openclaw", "extension", "supabase", "qm",
  ]);
  const FORBIDDEN_ROOT_FILES = new Set([
    ".env.example", ".gitattributes", ".gitignore", ".gitlab-ci.yml", ".osv-scanner.toml",
    "AGENTS.md", "ARCHITECTURE.md", "BROWSER.md", "CHANGELOG.md", "CLAUDE.md", "CONTRIBUTING.md",
    "DESIGN.md", "README.md", "SECURITY.md", "TODOS.md", "USING_GBRAIN_WITH_GSTACK.md",
    "conductor.json", "slop-scan.config.json", "test-setup.ts", "tsconfig.json", "tsconfig.test.json",
  ]);
  const isForbidden = (rel: string): boolean => {
    const parts = rel.split("/");
    if (parts.includes(".git") || rel.endsWith(".tmpl")) return true;
    const top = parts[0]!;
    if (FORBIDDEN_TOP_DIRS.has(top)) return true;
    if (parts.length === 1 && FORBIDDEN_ROOT_FILES.has(top)) return true;
    return false;
  };

  const gstackReal = fs.realpathSync(gstackRoot);
  const toRel = (abs: string): string | null => {
    const rel = path.relative(gstackReal, abs).split(path.sep).join("/");
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return rel;
  };

  const keep = new Set<string>();
  const queue: string[] = [];

  const keepLinkChainOnly = (relLink: string, visited: Set<string>) => {
    let curRel: string | null = relLink;
    for (let hops = 0; hops < 40 && curRel; hops++) {
      if (visited.has(curRel) || isForbidden(curRel)) break;
      const curFull = path.join(gstackReal, curRel);
      const curSt = safeLstat(curFull);
      if (!curSt || !curSt.isSymbolicLink()) break;
      visited.add(curRel);
      keep.add(curRel);
      let nextFull: string;
      try {
        const linkTarget = fs.readlinkSync(curFull);
        const curDir = fs.realpathSync(path.dirname(curFull));
        nextFull = path.resolve(curDir, linkTarget);
      } catch {
        break;
      }
      const nextRel = toRel(nextFull);
      if (!nextRel || isForbidden(nextRel)) break;
      keepLinkParents(nextRel, visited);
      curRel = nextRel;
    }
  };

  const keepLinkParents = (relPath: string, visited: Set<string> = new Set()) => {
    const parts = relPath.split("/");
    let acc = "";
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? acc + "/" + parts[i] : parts[i]!;
      const pFull = path.join(gstackReal, acc);
      const pSt = safeLstat(pFull);
      if (pSt && pSt.isSymbolicLink() && !isForbidden(acc)) {
        keepLinkChainOnly(acc, visited);
      }
    }
  };

  const addEntry = (rel: string) => {
    const clean = rel.replace(/^\.\//, "").replace(/\/+/g, "/");
    if (!clean || isForbidden(clean)) return;
    const full = path.join(gstackReal, clean);
    const st = safeLstat(full);
    if (!st) return;
    if (st.isDirectory() && !st.isSymbolicLink()) return;
    if (!st.isSymbolicLink()) {
      let realRel = clean;
      try {
        const resolved = fs.realpathSync(full);
        const r = toRel(resolved);
        if (!r || isForbidden(r)) return;
        realRel = r;
      } catch {
        return;
      }
      keepLinkParents(clean);
      if (realRel !== clean) {
        addEntry(realRel);
        return;
      }
      if (keep.has(clean)) return;
      keep.add(clean);
      queue.push(clean);
      return;
    }
    if (keep.has(clean)) return;
    keep.add(clean);
    keepLinkParents(clean);
    const visited = new Set<string>([clean]);
    let curFull = full;
    for (let hops = 0; hops < 40; hops++) {
      let nextFull: string;
      try {
        const linkTarget = fs.readlinkSync(curFull);
        const curDir = fs.realpathSync(path.dirname(curFull));
        nextFull = path.resolve(curDir, linkTarget);
      } catch {
        break;
      }
      const nextRel = toRel(nextFull);
      if (!nextRel || isForbidden(nextRel)) break;
      const nextSt = safeLstat(nextFull);
      if (!nextSt) break;
      if (nextSt.isSymbolicLink()) {
        keepLinkParents(nextRel);
        if (visited.has(nextRel)) break;
        visited.add(nextRel);
        keep.add(nextRel);
        curFull = nextFull;
        continue;
      }
      try {
        const resolved = fs.realpathSync(nextFull);
        const resolvedRel = toRel(resolved);
        if (!resolvedRel || isForbidden(resolvedRel)) break;
        keepLinkParents(nextRel);
        if (nextSt.isDirectory()) addTree(resolved, true);
        else addEntry(resolvedRel);
      } catch {
        // Broken symlink target is ignored.
      }
      break;
    }
  };

  const addTree = (dirOrFile: string, skipTmpl: boolean) => {
    const st = safeLstat(dirOrFile);
    if (!st) return;
    const rel = toRel(dirOrFile);
    if (rel && isForbidden(rel)) return;
    if (!st.isDirectory() || st.isSymbolicLink()) {
      if (rel && (!skipTmpl || !rel.endsWith(".tmpl"))) addEntry(rel);
      return;
    }
    for (const name of fs.readdirSync(dirOrFile)) {
      if (name === ".git") continue;
      addTree(path.join(dirOrFile, name), skipTmpl);
    }
  };

  const addRef = (rawRel: string) => {
    const cleaned = rawRel.replace(/[.,;:)'"`]+$/, "").replace(/^\/+/, "");
    if (!cleaned) return;
    const star = cleaned.indexOf("*");
    const targetRel = star >= 0 ? cleaned.slice(0, star).replace(/\/+$/, "") : cleaned;
    if (!targetRel) return;
    const full = path.resolve(gstackReal, targetRel);
    const rel = toRel(full);
    if (!rel || isForbidden(rel)) return;
    const st = safeLstat(full);
    if (!st) return;
    if (st.isDirectory() && !st.isSymbolicLink()) addTree(full, true);
    else addEntry(rel);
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
  for (const rel of ["VERSION", "ETHOS.md", "package.json", "SKILL.md"]) addEntry(rel);

  // 2. Target skill directory inside gstack (skipping *.tmpl).
  addTree(path.join(gstackReal, skill), true);

  // 3. Filter host skills directory to the target skill only, and record symlink targets inside gstack.
  if (fs.existsSync(skillsDir)) {
    const keptSkillEntries = new Set<string>();
    for (const name of fs.readdirSync(skillsDir)) {
      const full = path.join(skillsDir, name);
      if (name === "gstack") {
        // Keep the root ~/.claude/skills/gstack (or ~/.codex/skills/gstack) symlink so ~/.claude/skills/gstack/bin/...
        // and ~/.claude/skills/gstack/review/... resolve into the pruned checkout without adding the whole repo to keep.
        keptSkillEntries.add(name);
        continue;
      }
      const matchesName = name === skill || name === "gstack-" + skill;
      const fm = frontMatterName(path.join(full, "SKILL.md"));
      const matchesFm = fm === skill || fm === "gstack-" + skill;
      if (!matchesName && !matchesFm) continue;
      keptSkillEntries.add(name);
      const collectLinks = (cur: string) => {
        const st = safeLstat(cur);
        if (!st) return;
        if (st.isSymbolicLink()) {
          try {
            const target = fs.realpathSync(cur);
            const rel = toRel(target);
            if (rel && !isForbidden(rel)) addTree(target, true);
          } catch {
            // Broken symlink is left alone.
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

  // 4. Host hooks directory and exact hook files referenced by the host's settings/hooks config.
  addTree(path.join(gstackReal, "hosts", host, "hooks"), true);
  const hookConfigFile = host === "claude" ? path.join(home, ".claude", "settings.json") : path.join(home, ".codex", "hooks.json");
  if (fs.existsSync(hookConfigFile)) {
    try {
      const cfgText = fs.readFileSync(hookConfigFile, "utf8");
      for (const m of cfgText.matchAll(/gstack\/([a-zA-Z0-9_./-]+)/g)) {
        addRef(m[1]!);
      }
    } catch {
      // Unreadable hook config is ignored.
    }
  }

  // 5. Core harness bins required by calibration and skill execution.
  const CORE_BINS = [
    "gstack-skill-start", "gstack-skill-load", "gstack-skill-end",
    "gstack-session-kind", "gstack-skill-gates", "gstack-config",
    "gstack-paths", "gstack-slug",
  ];
  for (const b of CORE_BINS) addEntry("bin/" + b);

  // 6. Unified transitive closure across markdown, JS/TS, and shell files.
  const TranspilerCtor = (globalThis as { Bun?: { Transpiler?: new (opts: { loader: string }) => { scanImports(code: string): Array<{ path: string }> } } }).Bun?.Transpiler;
  const tsScanner = TranspilerCtor ? new TranspilerCtor({ loader: "ts" }) : null;

  const extractJsImports = (text: string): string[] => {
    const code = text.startsWith("#!") ? text.replace(/^#![^\r\n]*(?:\r?\n|$)/, "") : text;
    if (tsScanner) {
      try {
        return tsScanner.scanImports(code).map((i) => i.path);
      } catch {
        // Fall back to regex on syntax that Bun.Transpiler cannot parse.
      }
    }
    const specs: string[] = [];
    for (const m of code.matchAll(/(?:^|[\s;])(?:import|export)\s+(?:(?:type\s+)?(?:[^{;"'\n]*\{[^}]*\}|[^;"'\n]*?)\s+from\s+)?["'](\.\.?\/[^"']+)["']|\brequire\(\s*["'](\.\.?\/[^"']+)["']\s*\)|\bimport\(\s*["'](\.\.?\/[^"']+)["']\s*\)/g)) {
      const spec = m[1] || m[2] || m[3];
      if (spec) specs.push(spec);
    }
    return specs;
  };

  const jsCandidates = (fromDir: string, spec: string): string[] => {
    const base = path.resolve(fromDir, spec);
    const list = [
      base,
      base + ".ts",
      base + ".tsx",
      base + ".js",
      base + ".mjs",
      base + ".cjs",
      base + ".json",
      path.join(base, "index.ts"),
      path.join(base, "index.js"),
    ];
    if (/\.js$/i.test(base)) list.push(base.replace(/\.js$/i, ".ts"), base.replace(/\.js$/i, ".tsx"));
    else if (/\.mjs$/i.test(base)) list.push(base.replace(/\.mjs$/i, ".mts"));
    else if (/\.cjs$/i.test(base)) list.push(base.replace(/\.cjs$/i, ".cts"));
    return list;
  };

  const pushAbs = (cand: string) => {
    const candRel = toRel(cand);
    if (!candRel || isForbidden(candRel)) return;
    const st = safeLstat(cand);
    if (st && (st.isFile() || st.isSymbolicLink())) addEntry(candRel);
  };

  const isShellHelperRel = (rel: string): boolean => /^(?:bin|lib|scripts|hosts)\//.test(rel);
  const pushFirstShellHelper = (candidates: string[]) => {
    for (const c of candidates) {
      const st = safeLstat(c);
      if (st && (st.isFile() || st.isSymbolicLink())) {
        const candRel = toRel(c);
        if (candRel) {
          if (!isForbidden(candRel) && isShellHelperRel(candRel)) addEntry(candRel);
          return;
        }
      }
    }
  };

  const seen = new Set<string>();
  while (queue.length) {
    const rel = queue.shift()!;
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (rel.endsWith(".json")) continue;
    const full = path.join(gstackReal, rel);
    let text = "";
    try { text = fs.readFileSync(full, "utf8"); } catch { continue; }

    if (rel.endsWith(".md")) {
      for (const m of text.matchAll(/(?:~\/\.(?:claude|codex|agents)\/skills\/gstack|\$\{?(?:GSTACK_ROOT|GSTACK_DIR|CLAUDE_PLUGIN_ROOT|_ROOT)\}?)\/([A-Za-z0-9._\/*-]+)/g)) {
        addRef(m[1]!);
      }
      for (const m of text.matchAll(/(?:\$\{?GSTACK_BIN\}?\/|bin\/|runBin\(["'])(gstack-[a-zA-Z0-9._-]+)/g)) {
        addEntry("bin/" + m[1]!);
      }
      for (const m of text.matchAll(/\$\{?GSTACK_SCRIPTS_DIR\}?\/([A-Za-z0-9._\/-]+)/g)) {
        addRef("scripts/" + m[1]!);
      }
      for (const m of text.matchAll(/\$\{?GSTACK_LIB_DIR\}?\/([A-Za-z0-9._\/-]+)/g)) {
        addRef("lib/" + m[1]!);
      }
      continue;
    }

    const firstLine = text.slice(0, text.indexOf("\n") === -1 ? text.length : text.indexOf("\n"));
    const isTsJs =
      /\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/.test(rel) ||
      /^#!(?:[^\r\n]*\/)?(?:env(?:\s+-\S+)*\s+)?(?:bun|node)(?:\s|\r?$)/.test(firstLine);
    if (isTsJs) {
      for (const spec of extractJsImports(text)) {
        if (!spec.startsWith("./") && !spec.startsWith("../")) continue;
        for (const c of jsCandidates(path.dirname(full), spec)) {
          const st = safeLstat(c);
          if (st && (st.isFile() || st.isSymbolicLink())) { pushAbs(c); break; }
        }
      }
      for (const m of text.matchAll(/runBin\(["'](gstack-[a-zA-Z0-9._-]+)["']\)/g)) {
        addEntry("bin/" + m[1]!);
      }
      for (const m of text.matchAll(/GSTACK_SCRIPTS_DIR\s*\+\s*["']\/?([a-zA-Z0-9_./-]+)["']/g)) {
        addRef("scripts/" + m[1]!);
      }
      for (const m of text.matchAll(/GSTACK_LIB_DIR\s*\+\s*["']\/?([a-zA-Z0-9_./-]+)["']/g)) {
        addRef("lib/" + m[1]!);
      }
      continue;
    }

    const isShell =
      rel.endsWith(".sh") ||
      /^#!(?:[^\r\n]*\/)?(?:env(?:\s+-\S+)*\s+)?(?:ba|da|z)?sh(?:\s|\r?$)/.test(firstLine) ||
      rel.startsWith("bin/") ||
      rel.startsWith("hosts/");
    if (isShell) {
      const codeLines = text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
      for (const m of codeLines.matchAll(/(?:\$\{?(SCRIPT_DIR|BIN_DIR|BIN|_BIN|DIR|_DIR|HERE|HERE_POSIX|GSTACK_BIN|_GSTACK_BIN|_GSTACK_[A-Z0-9_]+_(?:BIN|DIR)|_gstack_[a-z0-9_]+_(?:bin|dir)|ROOT|ROOT_DIR|REPO_ROOT|GSTACK_ROOT|GSTACK_DIR|INSTALL_DIR|GSTACK_LIB_DIR|GSTACK_SCRIPTS_DIR)\}?)\/([a-zA-Z0-9_./-]+)/g)) {
        const varName = m[1] || "";
        const sub = m[2]!;
        const candidates =
          varName === "GSTACK_LIB_DIR"
            ? [path.join(gstackReal, "lib", sub)]
            : varName === "GSTACK_SCRIPTS_DIR"
              ? [path.join(gstackReal, "scripts", sub)]
              : [path.resolve(path.dirname(full), sub), path.join(gstackReal, sub), path.join(gstackReal, "bin", sub)];
        pushFirstShellHelper(candidates);
      }
      for (const m of codeLines.matchAll(/\$\(\s*(?:cd\s+["']?\$\(\s*dirname\s+["']?(?:\$0|\$\{?BASH_SOURCE\[0\](?::-[^}]+)?\}?)["']?\s*\)(\/[a-zA-Z0-9_./-]*)?["']?[^)\n]*&&\s*pwd(?:\s+-[LP])?|dirname\s+["']?(?:\$0|\$\{?BASH_SOURCE\[0\](?::-[^}]+)?\}?)["']?)\s*\)\/([a-zA-Z0-9_./-]+)/g)) {
        const cdRel = m[1] ? m[1].replace(/^\//, "") : "";
        const sub = m[2]!;
        const anchor = cdRel ? path.resolve(path.dirname(full), cdRel) : path.dirname(full);
        pushFirstShellHelper([path.resolve(anchor, sub), path.join(gstackReal, sub), path.join(gstackReal, "bin", sub)]);
      }
      for (const m of codeLines.matchAll(/(?:^[ \t]*|[;&|({][ \t]*|\b(?:then|else|do)[ \t]+)(?:\.|source)[ \t]+(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;|&)<>]+))/gm)) {
        const raw = m[1] || m[2] || m[3] || "";
        if (!raw.endsWith(".sh") || !raw.includes("/")) continue;
        const candidates: string[] = [];
        if (/^\.\.?\//.test(raw)) {
          candidates.push(path.resolve(path.dirname(full), raw), path.resolve(gstackReal, raw));
        } else {
          const helperMatch = raw.match(/(?:^|\/)((?:bin|lib|scripts|hosts)\/[a-zA-Z0-9_./-]+\.sh)$/);
          if (helperMatch) {
            candidates.push(path.resolve(path.dirname(full), helperMatch[1]!), path.join(gstackReal, helperMatch[1]!));
          } else {
            const varTail = raw.match(/\$\{?[A-Za-z0-9_]+\}?\/([a-zA-Z0-9_./-]+\.sh)$/);
            if (varTail) {
              candidates.push(
                path.resolve(path.dirname(full), varTail[1]!),
                path.join(gstackReal, varTail[1]!),
                path.join(gstackReal, "bin", varTail[1]!),
              );
            } else {
              const baseMatch = raw.match(/\/([a-zA-Z0-9_.-]+\.sh)$/);
              if (baseMatch) {
                candidates.push(
                  path.resolve(path.dirname(full), baseMatch[1]!),
                  path.join(gstackReal, baseMatch[1]!),
                  path.join(gstackReal, "bin", baseMatch[1]!),
                );
              }
            }
          }
        }
        pushFirstShellHelper(candidates);
      }
      for (const m of codeLines.matchAll(/\b(?:import|require)\(\s*["'](\.\.?\/[a-zA-Z0-9_./-]+)["']\s*\)/g)) {
        const spec = m[1]!;
        pushFirstShellHelper([...jsCandidates(path.dirname(full), spec), ...jsCandidates(gstackReal, spec)]);
      }
      for (const m of codeLines.matchAll(/GSTACK_SCRIPTS_DIR\s*\+\s*["']\/?([a-zA-Z0-9_./-]+)["']/g)) {
        addRef("scripts/" + m[1]!);
      }
      for (const m of codeLines.matchAll(/GSTACK_LIB_DIR\s*\+\s*["']\/?([a-zA-Z0-9_./-]+)["']/g)) {
        addRef("lib/" + m[1]!);
      }
      for (const m of codeLines.matchAll(/runBin\(["'](gstack-[a-zA-Z0-9._-]+)["']\)/g)) {
        addEntry("bin/" + m[1]!);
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
  return stripBundleCore(home, options.skill, options.host);
}

/**
 * Wraps a gstack stack arm's installer command with the post-install bundle stripper so the resulting arm image holds
 * only the installed skill bundle and its runtime helpers (no .git/, tests, changelogs, or unrelated repo sources).
 * Keeps set -e active across baseCommand by placing the stripper on a subsequent line instead of an AND-OR list.
 */
export function gstackArmInstall(host: Host, options: { skill: string; baseCommand?: string }): string {
  const base = (options.baseCommand ?? stackInstall(host)).trim().replace(/;+$/, "");
  const inline = "(" + stripBundleCore.toString() + ")(process.env.HOME||'',process.argv[1],process.argv[2]);";
  return "set -e\n" + base + "\nbun -e " + shellQuote(inline) + " " + shellQuote(options.skill) + " " + shellQuote(host);
}
