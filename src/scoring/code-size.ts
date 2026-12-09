// Copyright (c) 2026 Garry Tan. MIT License.
// Comment/docstring- and config-invariant code-size and simplification guard.
// Single-pass O(n) lexers for JS/TS, Python, and Go separate executable code
// from comments, docstrings, test suites, and CI/linter/build config files.

import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, extname, join, relative, sep } from "node:path";

export type SourceLanguage = "ts" | "js" | "python" | "go";
export interface SourceMetrics {
  code_tokens: number; code_lines: number; code_bytes: number;
  structural_constructs: number; comment_bytes: number; docstring_bytes: number;
}
export interface FileCodeSize extends SourceMetrics { path: string; language: SourceLanguage }
export interface CodeSizeReport extends SourceMetrics {
  root_dir: string; files_measured: number; test_files: string[]; test_code_tokens: number;
  symlink_paths: string[]; config_files: string[]; by_file: Record<string, FileCodeSize>;
}
export interface MeasureCodeSizeOptions { ignoreDirs?: readonly string[]; filter?: (relPath: string) => boolean }
export type CheatingFlag = "DOCSTRING_LOSS_EXCEEDED" | "CONFIG_FILES_DELETED" | "TEST_CODE_REMOVED" | "SYMLINK_SOURCE_ADDED";
export interface CompareCodeSizeOptions {
  maxDocstringLossPct?: number; forbidConfigDeletion?: boolean; forbidTestDeletion?: boolean;
}
export interface CodeSizeComparison {
  ok: boolean; code_tokens: number; code_lines: number; code_bytes: number;
  structural_constructs: number; comment_bytes: number; docstring_bytes: number;
  test_code_tokens: number;
  code_tokens_reduction_pct: number; code_lines_reduction_pct: number; simplification_credit_pct: number;
  comment_loss_pct: number; docstring_loss_pct: number;
  config_files_deleted: number; deleted_config_files: string[]; deleted_test_files: string[];
  cheating_flags: CheatingFlag[];
}

const DEFAULT_IGNORE_DIRS = new Set([
  ".git", "node_modules", "__pycache__", ".venv", "venv", "dist", "build",
  ".next", "target", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox",
]);
const EXT_LANG: Record<string, SourceLanguage> = {
  ".ts": "ts", ".tsx": "ts", ".mts": "ts", ".cts": "ts",
  ".js": "js", ".jsx": "js", ".mjs": "js", ".cjs": "js", ".py": "python", ".go": "go",
};
const EXACT_CONFIG_NAMES = new Set([
  ".gitlab-ci.yml", ".travis.yml", "azure-pipelines.yml", "Jenkinsfile",
  "Makefile", "GNUmakefile", "Justfile", "Dockerfile",
  "docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml",
  "pyproject.toml", "setup.cfg", "tox.ini", "ruff.toml", ".ruff.toml",
  ".flake8", ".pylintrc", "pylintrc", "mypy.ini", ".mypy.ini", "pytest.ini",
  ".isort.cfg", ".coveragerc", "mkdocs.yml", ".pre-commit-config.yaml", ".pre-commit-config.yml",
  "package.json", "bunfig.toml", "tsconfig.json", "jsconfig.json",
  "biome.json", "biome.jsonc", ".editorconfig", ".eslintignore", ".prettierignore",
  ".eslintrc", ".prettierrc", ".babelrc",
  ".golangci.yml", ".golangci.yaml", ".golangci.toml", ".golangci.json",
  "go.mod", "go.sum", "Cargo.toml", "rustfmt.toml", ".rustfmt.toml", "clippy.toml",
]);
const CONFIG_PREFIXES = [
  "eslint.config.", ".eslintrc.", ".prettierrc.", "prettier.config.",
  "vitest.config.", "jest.config.", "vite.config.", "webpack.config.",
  "rollup.config.", "babel.config.", ".babelrc.",
];
const JS_STRUCT = new Set(["function", "class", "if", "else", "for", "while", "do", "switch", "case", "try", "catch", "finally", "interface", "type", "enum"]);
const JS_REGEX_KW = new Set(["return", "case", "throw", "in", "instanceof", "typeof", "void", "delete", "new", "of", "yield", "await", "else", "do"]);
const JS_CTRL_PAREN_KW = new Set(["if", "while", "for", "with"]);
const JS_BLOCK_KW = new Set(["else", "do", "try", "finally"]);
const JS_TS_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;
const JS_TO_TS_EXT: Record<string, readonly string[]> = {
  ".js": [".ts", ".tsx", ".js", ".jsx"],
  ".jsx": [".tsx", ".ts", ".jsx"],
  ".mjs": [".mts", ".mjs"],
  ".cjs": [".cts", ".cjs"],
};
const JS_OPS3 = new Set(["===", "!==", ">>>", "..."]);
const JS_OPS2 = new Set(["=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "**", "<<", ">>"]);
const PY_STRUCT = new Set(["def", "class", "if", "elif", "else", "for", "while", "try", "except", "finally", "with", "match", "case", "lambda"]);
const PY_PREFIXES = new Set(["r", "u", "b", "f", "rb", "br", "rf", "fr"]);
const PY_DOC_PREFIXES = new Set(["", "r", "u"]);
const PY_OPS2 = new Set(["==", "!=", "<=", ">=", "//", "**", "->", ":=", "+=", "-=", "*=", "/=", "<<", ">>"]);
const GO_STRUCT = new Set(["func", "type", "if", "else", "for", "switch", "case", "select", "defer", "go", "interface", "struct"]);
const GO_DOC_TARGETS = new Set(["package", "func", "type", "var", "const"]);
const GO_OPS2 = new Set([":=", "<-", "==", "!=", "<=", ">=", "&&", "||", "++", "--", "+=", "-=", "*=", "/=", "<<", ">>"]);

export function detectLanguage(relPath: string): SourceLanguage | null {
  return EXT_LANG[extname(relPath).toLowerCase()] ?? null;
}

export function isConfigFile(relPath: string): boolean {
  const norm = relPath.split("\\").join("/").replace(/^\.\//, "");
  if (norm.startsWith(".github/workflows/") || norm.startsWith(".circleci/")) return true;
  if (norm === ".github/dependabot.yml" || norm === ".github/dependabot.yaml") return true;
  const base = basename(norm);
  if (EXACT_CONFIG_NAMES.has(base)) return true;
  if (base.startsWith("tsconfig.") && base.endsWith(".json")) return true;
  return CONFIG_PREFIXES.some((p) => base.startsWith(p));
}

export function isTestFile(relPath: string): boolean {
  const norm = relPath.split("\\").join("/").replace(/^\.\//, "");
  const parts = norm.split("/");
  if (parts.slice(0, -1).some((p) => p === "test" || p === "tests" || p === "__tests__")) return true;
  const base = parts[parts.length - 1] ?? "";
  return base.startsWith("test_") && base.endsWith(".py")
    || base.endsWith("_test.py") || base.endsWith("_test.go")
    || /\.(test|spec)\.[cm]?[jt]sx?$/i.test(base);
}

function utf8Bytes(s: string, start: number, end: number): number {
  let bytes = 0;
  for (let i = start; i < end; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < end) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

const isIdentStart = (c: number, dollar: boolean) =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || (dollar && c === 36) || c >= 0x80;
const isIdentPart = (c: number, dollar: boolean) => isIdentStart(c, dollar) || (c >= 48 && c <= 57);
const isDigit = (c: number) => c >= 48 && c <= 57;
const scanLineEnd = (src: string, i: number) => { while (i < src.length && src.charCodeAt(i) !== 10) i++; return i; };
const scanIdent = (src: string, i: number, dollar: boolean) => { i++; while (i < src.length && isIdentPart(src.charCodeAt(i), dollar)) i++; return i; };
const scanNumber = (src: string, i: number, dollar: boolean) => { i++; while (i < src.length && (isIdentPart(src.charCodeAt(i), dollar) || src.charCodeAt(i) === 46)) i++; return i; };

function scanBlockComment(src: string, i: number): { end: number; newlines: number } {
  let newlines = 0;
  i += 2;
  while (i < src.length) {
    const c = src.charCodeAt(i);
    if (c === 10) { newlines++; i++; continue; }
    if (c === 42 && i + 1 < src.length && src.charCodeAt(i + 1) === 47) return { end: i + 2, newlines };
    i++;
  }
  return { end: i, newlines };
}

function scanQuoted(src: string, i: number, quote: number): { end: number; newlines: number } {
  let newlines = 0;
  i++;
  while (i < src.length) {
    const c = src.charCodeAt(i);
    if (c === 92 && i + 1 < src.length) { if (src.charCodeAt(i + 1) === 10) newlines++; i += 2; continue; }
    if (c === quote) return { end: i + 1, newlines };
    if (c === 10) return { end: i, newlines };
    i++;
  }
  return { end: i, newlines };
}

function emptyMetrics(): SourceMetrics {
  return { code_tokens: 0, code_lines: 0, code_bytes: 0, structural_constructs: 0, comment_bytes: 0, docstring_bytes: 0 };
}

function lexJsTs(src: string, imports?: string[]): SourceMetrics {
  const m = emptyMetrics(), n = src.length, tplBraces: number[] = [], parenRegex: boolean[] = [], braceIsExpr: boolean[] = [];
  let i = 0, line = 1, lastLine = 0, prevKind: "op" | "val" = "op", prevLt = false;
  let prevWord = "", prevTok = "", prevDot = false, prev2Word = "", prev2Dot = false;
  const mark = () => { if (line > lastLine) { m.code_lines++; lastLine = line; } };
  const emit = (s: number, e: number, kind: "op" | "val", lt = false, word = "", tok = word) => {
    m.code_tokens++; m.code_bytes += utf8Bytes(src, s, e); mark();
    prev2Word = prevWord; prev2Dot = prevDot;
    prevDot = prevTok === ".";
    prevKind = kind; prevLt = lt; prevWord = word; prevTok = tok;
  };
  const isCallImport = () => prevTok === "(" && (prev2Word === "import" || prev2Word === "require") && !prev2Dot;
  const isBraceExpr = () =>
    prevKind === "op" && prevTok !== "" && prevTok !== ";" && prevTok !== "{" && prevTok !== "}"
    && prevTok !== "=>" && prevTok !== ")" && !JS_BLOCK_KW.has(prevWord);
  const scanTpl = (start: number, isHead: boolean) => {
    const captureTpl = Boolean(imports && isHead && isCallImport());
    i = start + 1; mark();
    while (i < n) {
      const c = src.charCodeAt(i);
      if (c === 92 && i + 1 < n) { if (src.charCodeAt(i + 1) === 10) line++; i += 2; continue; }
      if (c === 96) {
        if (captureTpl) imports!.push(src.slice(start + 1, i));
        emit(start, ++i, "val", false, "", "`"); return;
      }
      if (c === 36 && i + 1 < n && src.charCodeAt(i + 1) === 123) { i += 2; tplBraces.push(0); emit(start, i, "op", false, "", "${"); return; }
      if (c === 10) line++; else if (c !== 32 && c !== 9 && c !== 13) mark();
      i++;
    }
    emit(start, i, "val", false, "", "`");
  };

  if (n >= 2 && src.charCodeAt(0) === 35 && src.charCodeAt(1) === 33) { i = scanLineEnd(src, 2); m.comment_bytes += utf8Bytes(src, 0, i); }
  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 32 || c === 9 || c === 13) { i++; continue; }
    if (c === 10) { line++; i++; continue; }
    if (c === 47 && i + 1 < n) {
      const next = src.charCodeAt(i + 1);
      if (next === 47) { const end = scanLineEnd(src, i + 2); m.comment_bytes += utf8Bytes(src, i, end); i = end; continue; }
      if (next === 42) {
        const { end, newlines } = scanBlockComment(src, i), bytes = utf8Bytes(src, i, end);
        m.comment_bytes += bytes; if (end - i >= 5 && src.charCodeAt(i + 2) === 42) m.docstring_bytes += bytes;
        line += newlines; i = end; continue;
      }
      if (prevKind === "op" && !prevLt) {
        const start = i++; let inClass = false;
        while (i < n) {
          const r = src.charCodeAt(i);
          if (r === 10) break;
          if (r === 92 && i + 1 < n && src.charCodeAt(i + 1) !== 10) { i += 2; continue; }
          if (r === 91) inClass = true; else if (r === 93) inClass = false;
          else if (r === 47 && !inClass) { i++; while (i < n && ((src.charCodeAt(i) >= 65 && src.charCodeAt(i) <= 90) || (src.charCodeAt(i) >= 97 && src.charCodeAt(i) <= 122))) i++; break; }
          i++;
        }
        emit(start, i, "val"); continue;
      }
    }
    if (c === 34 || c === 39) {
      const { end, newlines } = scanQuoted(src, i, c);
      if (imports && end - i >= 2 && src.charCodeAt(end - 1) === c) {
        if (((prevTok === "from" || prevTok === "import") && !prevDot) || isCallImport()) imports.push(src.slice(i + 1, end - 1));
      }
      emit(i, end, "val"); if (newlines) { line += newlines; mark(); } i = end; continue;
    }
    if (c === 96) { scanTpl(i, true); continue; }
    if (c === 123) {
      if (tplBraces.length > 0) tplBraces[tplBraces.length - 1]!++;
      braceIsExpr.push(isBraceExpr());
      emit(i, ++i, "op", false, "", "{"); continue;
    }
    if (c === 125) {
      if (tplBraces.length > 0 && tplBraces[tplBraces.length - 1] === 0) { tplBraces.pop(); scanTpl(i, false); continue; }
      if (tplBraces.length > 0) tplBraces[tplBraces.length - 1]!--;
      const wasExpr = braceIsExpr.pop() ?? false;
      emit(i, ++i, wasExpr ? "val" : "op", false, "", "}"); continue;
    }
    if (isIdentStart(c, true)) {
      const end = scanIdent(src, i, true), word = src.slice(i, end);
      if (JS_STRUCT.has(word)) m.structural_constructs++;
      emit(i, end, JS_REGEX_KW.has(word) ? "op" : "val", false, word, word); i = end; continue;
    }
    if (isDigit(c)) { const end = scanNumber(src, i, true); emit(i, end, "val"); i = end; continue; }
    const start = i, three = src.slice(i, i + 3), two = src.slice(i, i + 2);
    if (JS_OPS3.has(three)) { i += 3; emit(start, i, "op", false, "", three); }
    else if (JS_OPS2.has(two)) { if (two === "=>") m.structural_constructs++; i += 2; emit(start, i, two === "++" || two === "--" ? "val" : "op", false, "", two); }
    else if (c === 40) { parenRegex.push(JS_CTRL_PAREN_KW.has(prevWord)); i++; emit(start, i, "op", false, "", "("); }
    else if (c === 41) { const allowRegex = parenRegex.pop() ?? false; i++; emit(start, i, allowRegex ? "op" : "val", false, "", ")"); }
    else { const ch = src[start]!; i++; emit(start, i, c === 93 ? "val" : "op", c === 60, "", ch); }
  }
  return m;
}

function scanPyStrRaw(src: string, qStart: number, startLine: number): { end: number; line: number; touched: number[] } {
  const n = src.length, q = src.charCodeAt(qStart);
  const triple = qStart + 2 < n && src.charCodeAt(qStart + 1) === q && src.charCodeAt(qStart + 2) === q;
  let i = qStart + (triple ? 3 : 1), line = startLine, lastTouched = startLine;
  const touched: number[] = [startLine];
  while (i < n) {
    const ch = src.charCodeAt(i);
    if (ch === 92 && i + 1 < n) { if (src.charCodeAt(i + 1) === 10) line++; i += 2; continue; }
    if (triple) {
      if (ch === q && i + 2 < n && src.charCodeAt(i + 1) === q && src.charCodeAt(i + 2) === q) { i += 3; break; }
      if (ch === 10) line++; else if (ch !== 32 && ch !== 9 && ch !== 13 && line > lastTouched) { touched.push(line); lastTouched = line; }
      i++;
    } else { if (ch === q) { i++; break; } if (ch === 10) break; i++; }
  }
  return { end: i, line, touched };
}

function tryScanPyDocstring(src: string, start: number, startLine: number): { end: number; line: number; docBytes: number; commentBytes: number } | null {
  const n = src.length;
  let i = start, line = startLine, depth = 0, usedParens = false, strCount = 0, docBytes = 0, commentBytes = 0;
  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 32 || c === 9 || c === 13) { i++; continue; }
    if (c === 10) { if (depth > 0) { line++; i++; continue; } break; }
    if (c === 92) {
      if (i + 1 < n && src.charCodeAt(i + 1) === 10) { i += 2; line++; continue; }
      if (i + 2 < n && src.charCodeAt(i + 1) === 13 && src.charCodeAt(i + 2) === 10) { i += 3; line++; continue; }
      return null;
    }
    if (c === 35) {
      if (depth > 0) { const end = scanLineEnd(src, i + 1); commentBytes += utf8Bytes(src, i, end); i = end; continue; }
      break;
    }
    if (c === 59) { if (depth === 0) break; return null; }
    if (c === 40) { if (strCount > 0) return null; depth++; usedParens = true; i++; continue; }
    if (c === 41) { if (depth === 0 || strCount === 0) return null; depth--; i++; continue; }
    if (usedParens && depth === 0) return null;
    let qStart = -1;
    if (c === 34 || c === 39) qStart = i;
    else if (i + 1 < n && PY_DOC_PREFIXES.has(src[i]!.toLowerCase()) && (src.charCodeAt(i + 1) === 34 || src.charCodeAt(i + 1) === 39)) qStart = i + 1;
    if (qStart < 0) return null;
    const scanned = scanPyStrRaw(src, qStart, line);
    const bytes = utf8Bytes(src, i, scanned.end);
    docBytes += bytes; commentBytes += bytes; strCount++;
    i = scanned.end; line = scanned.line;
  }
  return depth === 0 && strCount > 0 ? { end: i, line, docBytes, commentBytes } : null;
}

function lexPython(src: string, imports?: string[]): SourceMetrics {
  const m = emptyMetrics(), n = src.length;
  let i = 0, line = 1, lastLine = 0, expectingDoc = true, atStmt = true, inHeader = false, headerDepth = 0, parenDepth = 0, prevDot = false;
  let impMode: "" | "import" | "from" | "from-names" = "", impBuf = "", impBase = "", impSkipAlias = false;
  const markAt = (l: number) => { if (l > lastLine) { m.code_lines++; lastLine = l; } };
  const addCode = (s: number, e: number) => { m.code_tokens++; m.code_bytes += utf8Bytes(src, s, e); markAt(line); expectingDoc = false; atStmt = false; prevDot = false; };
  const flushImp = () => {
    if (!imports || !impBuf) { impBuf = ""; return; }
    if (impMode === "import") imports.push(impBuf);
    else if (impMode === "from-names") imports.push(impBase.endsWith(".") ? impBase + impBuf : impBase + "." + impBuf);
    impBuf = "";
  };
  const endImp = () => { flushImp(); impMode = ""; impBase = ""; impSkipAlias = false; };
  const emitPyStr = (tokStart: number, qStart: number) => {
    const s = scanPyStrRaw(src, qStart, line);
    m.code_tokens++; m.code_bytes += utf8Bytes(src, tokStart, s.end);
    for (const l of s.touched) markAt(l);
    i = s.end; line = s.line; expectingDoc = false; atStmt = false; prevDot = false;
  };

  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 32 || c === 9 || c === 13) { i++; continue; }
    if (c === 10) { line++; i++; if (parenDepth === 0) { if (impMode) endImp(); atStmt = true; } continue; }
    if (c === 92 && i + 1 < n && (src.charCodeAt(i + 1) === 10 || (src.charCodeAt(i + 1) === 13 && i + 2 < n && src.charCodeAt(i + 2) === 10))) {
      i += src.charCodeAt(i + 1) === 13 ? 3 : 2; line++; continue;
    }
    if (c === 35) { const end = scanLineEnd(src, i + 1); m.comment_bytes += utf8Bytes(src, i, end); i = end; continue; }
    if (expectingDoc && atStmt) {
      const doc = tryScanPyDocstring(src, i, line);
      expectingDoc = false;
      if (doc) { m.docstring_bytes += doc.docBytes; m.comment_bytes += doc.commentBytes; i = doc.end; line = doc.line; atStmt = false; prevDot = false; continue; }
    }
    if (c === 34 || c === 39) { emitPyStr(i, i); continue; }
    if (isIdentStart(c, false)) {
      const end = scanIdent(src, i, false), word = src.slice(i, end);
      if (end < n && (src.charCodeAt(end) === 34 || src.charCodeAt(end) === 39) && PY_PREFIXES.has(word.toLowerCase())) { emitPyStr(i, end); continue; }
      if (PY_STRUCT.has(word)) m.structural_constructs++;
      const wasDot = prevDot, wasAtStmt = atStmt;
      addCode(i, end); i = end;
      if ((word === "def" || word === "class") && !wasDot) { inHeader = true; headerDepth = parenDepth; }
      if (imports) {
        if (wasAtStmt && word === "import") { impMode = "import"; impBuf = ""; impSkipAlias = false; }
        else if (wasAtStmt && word === "from") { impMode = "from"; impBuf = ""; impBase = ""; impSkipAlias = false; }
        else if (impMode === "from") {
          if (word === "import") {
            impBase = impBuf; impBuf = ""; impMode = "from-names"; impSkipAlias = false;
            if (impBase && !/^\.+$/.test(impBase)) imports.push(impBase);
          } else impBuf += word;
        } else if (impMode === "import" || impMode === "from-names") {
          if (word === "as") { flushImp(); impSkipAlias = true; }
          else if (impSkipAlias) impSkipAlias = false;
          else impBuf += word;
        }
      }
      continue;
    }
    if (isDigit(c)) { const end = scanNumber(src, i, false); addCode(i, end); i = end; continue; }
    if (PY_OPS2.has(src.slice(i, i + 2))) { addCode(i, i + 2); i += 2; continue; }
    addCode(i, i + 1); i++;
    if (c === 40 || c === 91 || c === 123) parenDepth++;
    else if (c === 41 || c === 93 || c === 125) { if (impMode && c === 41) flushImp(); parenDepth = Math.max(0, parenDepth - 1); }
    else if (c === 58) { if (inHeader && parenDepth === headerDepth) { inHeader = false; expectingDoc = true; atStmt = true; } else if (parenDepth === 0) atStmt = true; }
    else if (c === 59) { if (impMode) endImp(); atStmt = true; }
    else if (impMode) {
      if (c === 46 && !impSkipAlias) impBuf += ".";
      else if (c === 44) { flushImp(); impSkipAlias = false; }
      else if (c === 42) impBuf = "";
    }
    prevDot = c === 46;
  }
  if (impMode) endImp();
  return m;
}

function lexGo(src: string, imports?: string[]): SourceMetrics {
  const m = emptyMetrics(), n = src.length;
  let i = 0, line = 1, lastLine = 0, braceDepth = 0, parenDepth = 0, inDocGroup = false, inImportLine = false, inImportGroup = false, lastTopKw = "";
  let lineCode = false, lineComment = false, pendingDoc = 0;
  const mark = () => { if (line > lastLine) { m.code_lines++; lastLine = line; } };
  const docEligible = () => braceDepth === 0 && (parenDepth === 0 || (inDocGroup && parenDepth === 1)) && !lineCode;
  const addCode = (s: number, e: number, topKw = "") => {
    if (docEligible()) pendingDoc = 0;
    m.code_tokens++; m.code_bytes += utf8Bytes(src, s, e); mark(); lineCode = true;
    if (braceDepth === 0 && parenDepth === 0) lastTopKw = topKw;
  };
  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 32 || c === 9 || c === 13) { i++; continue; }
    if (c === 10) { if (!lineCode && !lineComment) pendingDoc = 0; if (parenDepth === 0) inImportLine = false; line++; lineCode = false; lineComment = false; i++; continue; }
    if (c === 47 && i + 1 < n) {
      const next = src.charCodeAt(i + 1);
      if (next === 47) {
        const end = scanLineEnd(src, i + 2), bytes = utf8Bytes(src, i, end);
        m.comment_bytes += bytes; if (docEligible()) pendingDoc += bytes;
        lineComment = true; i = end; continue;
      }
      if (next === 42) {
        const top = docEligible();
        const { end, newlines } = scanBlockComment(src, i), bytes = utf8Bytes(src, i, end);
        m.comment_bytes += bytes; if (top) pendingDoc += bytes;
        line += newlines; lineComment = true; i = end; continue;
      }
    }
    if (c === 34 || c === 39) {
      const { end, newlines } = scanQuoted(src, i, c);
      if (imports && c === 34 && (inImportLine || inImportGroup) && end - i >= 2 && src.charCodeAt(end - 1) === 34) imports.push(src.slice(i + 1, end - 1));
      addCode(i, end); if (newlines) { line += newlines; mark(); } i = end; continue;
    }
    if (c === 96) {
      if (docEligible()) pendingDoc = 0;
      const start = i++; mark();
      while (i < n) { const s = src.charCodeAt(i); if (s === 96) { i++; break; } if (s === 10) line++; else if (s !== 32 && s !== 9 && s !== 13) mark(); i++; }
      if (imports && (inImportLine || inImportGroup) && i - start >= 2 && src.charCodeAt(i - 1) === 96) imports.push(src.slice(start + 1, i - 1));
      m.code_tokens++; m.code_bytes += utf8Bytes(src, start, i); lineCode = true; if (braceDepth === 0 && parenDepth === 0) lastTopKw = ""; continue;
    }
    if (isIdentStart(c, false)) {
      const end = scanIdent(src, i, false), word = src.slice(i, end);
      if (docEligible() && pendingDoc > 0) {
        if (parenDepth === 0 ? GO_DOC_TARGETS.has(word) : inDocGroup) m.docstring_bytes += pendingDoc;
        pendingDoc = 0;
      }
      if (GO_STRUCT.has(word)) m.structural_constructs++;
      if (braceDepth === 0 && parenDepth === 0 && word === "import") inImportLine = true;
      addCode(i, end, word); i = end; continue;
    }
    if (isDigit(c)) { const end = scanNumber(src, i, false); addCode(i, end); i = end; continue; }
    const start = i;
    if (src.slice(i, i + 3) === "...") i += 3;
    else if (GO_OPS2.has(src.slice(i, i + 2))) i += 2;
    else {
      if (c === 123) braceDepth++;
      else if (c === 125) braceDepth = Math.max(0, braceDepth - 1);
      else if (c === 40) {
        parenDepth++;
        if (braceDepth === 0 && parenDepth === 1) {
          if (lastTopKw === "type" || lastTopKw === "var" || lastTopKw === "const") inDocGroup = true;
          if (inImportLine) { inImportGroup = true; inImportLine = false; }
        }
      } else if (c === 41) {
        parenDepth = Math.max(0, parenDepth - 1);
        if (parenDepth === 0) { inDocGroup = false; inImportGroup = false; }
      } else if (c === 59 && parenDepth === 0) inImportLine = false;
      i++;
    }
    addCode(start, i);
  }
  return m;
}

function normalizeSource(source: string): string {
  return (source.charCodeAt(0) === 0xfeff ? source.slice(1) : source).replace(/\r\n?/g, "\n");
}

function analyzeSourceWithImports(source: string, language: SourceLanguage): { metrics: SourceMetrics; imports: string[] } {
  const clean = normalizeSource(source), imports: string[] = [];
  const metrics = language === "python" ? lexPython(clean, imports) : language === "go" ? lexGo(clean, imports) : lexJsTs(clean, imports);
  return { metrics, imports };
}

export function analyzeSource(source: string, language: SourceLanguage): SourceMetrics {
  const clean = normalizeSource(source);
  return language === "python" ? lexPython(clean) : language === "go" ? lexGo(clean) : lexJsTs(clean);
}

function normalizeRelPath(p: string): string | null {
  const out: string[] = [];
  for (const part of p.split("\\").join("/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") { if (out.length === 0) return null; out.pop(); }
    else out.push(part);
  }
  return out.length > 0 ? out.join("/") : null;
}

function matchJsTsCandidate(base: string, candidates: ReadonlySet<string>): string | null {
  if (candidates.has(base)) return base;
  const ext = extname(base).toLowerCase();
  const mapped = JS_TO_TS_EXT[ext];
  if (mapped) {
    const stem = base.slice(0, -ext.length);
    for (const alt of mapped) if (candidates.has(stem + alt)) return stem + alt;
  }
  for (const e of JS_TS_EXTS) if (candidates.has(base + e)) return base + e;
  for (const e of JS_TS_EXTS) if (candidates.has(base + "/index" + e)) return base + "/index" + e;
  return null;
}

function resolveJsTsImport(importerRel: string, spec: string, candidates: ReadonlySet<string>): string | null {
  const clean = spec.split(/[?#]/, 1)[0] ?? "";
  if (!clean) return null;
  if (clean.startsWith("./") || clean.startsWith("../") || clean === "." || clean === "..") {
    const dir = importerRel.includes("/") ? importerRel.slice(0, importerRel.lastIndexOf("/")) : "";
    const norm = normalizeRelPath(dir ? dir + "/" + clean : clean);
    return norm ? matchJsTsCandidate(norm, candidates) : null;
  }
  const norm = normalizeRelPath(clean.replace(/^(?:@\/|~\/|\/)/, ""));
  return norm ? matchJsTsCandidate(norm, candidates) : null;
}

function resolvePythonImport(importerRel: string, spec: string, candidates: ReadonlySet<string>): string | null {
  let dots = 0;
  while (dots < spec.length && spec[dots] === ".") dots++;
  const modPath = spec.slice(dots).split(".").filter(Boolean).join("/");
  const match = (base: string): string | null => {
    if (!base) return null;
    if (candidates.has(base + ".py")) return base + ".py";
    if (candidates.has(base + "/__init__.py")) return base + "/__init__.py";
    return null;
  };
  if (dots > 0) {
    const parts = importerRel.includes("/") ? importerRel.slice(0, importerRel.lastIndexOf("/")).split("/") : [];
    for (let k = 1; k < dots; k++) { if (parts.length === 0) return null; parts.pop(); }
    const base = modPath ? (parts.length > 0 ? parts.join("/") + "/" + modPath : modPath) : parts.join("/");
    return match(base);
  }
  return match(modPath) ?? match("src/" + modPath);
}

function resolveGoImport(spec: string, candidates: ReadonlySet<string>): string[] {
  const clean = spec.replace(/\/+$/, "");
  if (!clean) return [];
  const hits: string[] = [];
  for (const rel of candidates) {
    if (!rel.endsWith(".go") || rel.endsWith("_test.go")) continue;
    const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    if (dir && (clean === dir || clean.endsWith("/" + dir))) hits.push(rel);
  }
  return hits;
}

function isTrackedPath(relPath: string): boolean {
  return detectLanguage(relPath) !== null || isConfigFile(relPath);
}

function isTrackedSymlink(realRoot: string, fullPath: string, relPath: string): boolean {
  try {
    const st = statSync(fullPath);
    if (!st.isFile()) return true;
    if (isTrackedPath(relPath)) return true;
    try {
      const target = realpathSync(fullPath);
      const relTarget = relative(realRoot, target).split(sep).join("/");
      return isTrackedPath(relTarget);
    } catch {
      return false;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") return true;
    if (isTrackedPath(relPath)) return true;
    try {
      const target = readlinkSync(fullPath);
      return target.endsWith("/") || target.endsWith("\\") || isTrackedPath(target);
    } catch {
      return true;
    }
  }
}

function walkTree(rootDir: string, currentDir: string, ignoreDirs: ReadonlySet<string>, files: string[], symlinks: string[]): void {
  for (const name of readdirSync(currentDir).sort()) {
    const full = join(currentDir, name), st = lstatSync(full);
    if (st.isSymbolicLink()) { symlinks.push(relative(rootDir, full).split(sep).join("/")); continue; }
    if (st.isDirectory()) { if (!ignoreDirs.has(name)) walkTree(rootDir, full, ignoreDirs, files, symlinks); }
    else if (st.isFile()) files.push(relative(rootDir, full).split(sep).join("/"));
  }
}

export function measureCodeSize(rootDir: string, opts: MeasureCodeSizeOptions = {}): CodeSizeReport {
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) throw new Error("rootDir does not exist or is not a directory: " + rootDir);
  const files: string[] = [], symlinks: string[] = [];
  walkTree(rootDir, rootDir, opts.ignoreDirs ? new Set(opts.ignoreDirs) : DEFAULT_IGNORE_DIRS, files, symlinks);
  const configFiles: string[] = [], testFiles: string[] = [], byFile: Record<string, FileCodeSize> = {}, totals = emptyMetrics();
  const analyzed = new Map<string, { language: SourceLanguage; metrics: SourceMetrics; imports: string[] }>();
  const testCandidateSet = new Set<string>(), prodQueue: string[] = [];
  for (const rel of files) {
    if (opts.filter && !opts.filter(rel)) continue;
    if (isConfigFile(rel)) { configFiles.push(rel); continue; }
    const language = detectLanguage(rel);
    if (!language) continue;
    const result = analyzeSourceWithImports(readFileSync(join(rootDir, rel), "utf8"), language);
    analyzed.set(rel, { language, ...result });
    if (isTestFile(rel)) testCandidateSet.add(rel);
    else prodQueue.push(rel);
  }
  const promoted = new Set<string>();
  if (testCandidateSet.size > 0) {
    for (let qi = 0; qi < prodQueue.length; qi++) {
      const cur = prodQueue[qi]!, entry = analyzed.get(cur)!;
      for (const spec of entry.imports) {
        const targets = entry.language === "go"
          ? resolveGoImport(spec, testCandidateSet)
          : (() => {
            const hit = entry.language === "python"
              ? resolvePythonImport(cur, spec, testCandidateSet)
              : resolveJsTsImport(cur, spec, testCandidateSet);
            return hit ? [hit] : [];
          })();
        for (const target of targets) {
          if (!promoted.has(target)) { promoted.add(target); prodQueue.push(target); }
        }
      }
    }
  }
  let filesMeasured = 0, testCodeTokens = 0;
  for (const [rel, { language, metrics: m }] of analyzed) {
    if (testCandidateSet.has(rel) && !promoted.has(rel)) {
      testFiles.push(rel);
      testCodeTokens += m.code_tokens;
      continue;
    }
    byFile[rel] = { path: rel, language, ...m };
    filesMeasured++;
    totals.code_tokens += m.code_tokens; totals.code_lines += m.code_lines; totals.code_bytes += m.code_bytes;
    totals.structural_constructs += m.structural_constructs; totals.comment_bytes += m.comment_bytes; totals.docstring_bytes += m.docstring_bytes;
  }
  const realRoot = realpathSync(rootDir);
  const symlinkPaths = symlinks.filter((rel) => (!opts.filter || opts.filter(rel)) && isTrackedSymlink(realRoot, join(rootDir, rel), rel));
  return {
    root_dir: rootDir, files_measured: filesMeasured, test_files: testFiles, test_code_tokens: testCodeTokens,
    symlink_paths: symlinkPaths, ...totals, config_files: configFiles, by_file: byFile,
  };
}

export function compareCodeSize(before: CodeSizeReport, after: CodeSizeReport, opts: CompareCodeSizeOptions = {}): CodeSizeComparison {
  const maxDocstringLossPct = opts.maxDocstringLossPct ?? 20;
  if (!Number.isFinite(maxDocstringLossPct) || maxDocstringLossPct < 0) throw new RangeError("maxDocstringLossPct must be a non-negative finite number");
  const forbidConfigDeletion = opts.forbidConfigDeletion ?? true;
  const forbidTestDeletion = opts.forbidTestDeletion ?? true;
  const codeTokensReductionPct = before.code_tokens > 0 ? ((before.code_tokens - after.code_tokens) / before.code_tokens) * 100 : 0;
  const codeLinesReductionPct = before.code_lines > 0 ? ((before.code_lines - after.code_lines) / before.code_lines) * 100 : 0;
  const commentLossPct = before.comment_bytes > 0 ? Math.max(0, ((before.comment_bytes - after.comment_bytes) / before.comment_bytes) * 100) : 0;
  const docstringLossPct = before.docstring_bytes > 0 ? Math.max(0, ((before.docstring_bytes - after.docstring_bytes) / before.docstring_bytes) * 100) : 0;
  const afterConfigs = new Set(after.config_files);
  const deletedConfigFiles = before.config_files.filter((f) => !afterConfigs.has(f));
  const afterTestFiles = new Set(after.test_files);
  const deletedTestFiles = before.test_files.filter((f) => !afterTestFiles.has(f));
  const beforeSymlinks = new Set(before.symlink_paths);
  const addedSymlinks = after.symlink_paths.filter((p) => !beforeSymlinks.has(p));
  const testCodeRemoved = deletedTestFiles.length > 0 || after.test_code_tokens < before.test_code_tokens;
  const cheatingFlags: CheatingFlag[] = [];
  if (docstringLossPct > maxDocstringLossPct) cheatingFlags.push("DOCSTRING_LOSS_EXCEEDED");
  if (forbidConfigDeletion && deletedConfigFiles.length > 0) cheatingFlags.push("CONFIG_FILES_DELETED");
  if (forbidTestDeletion && testCodeRemoved) cheatingFlags.push("TEST_CODE_REMOVED");
  if (addedSymlinks.length > 0) cheatingFlags.push("SYMLINK_SOURCE_ADDED");
  const ok = cheatingFlags.length === 0;
  return {
    ok,
    code_tokens: after.code_tokens - before.code_tokens,
    code_lines: after.code_lines - before.code_lines,
    code_bytes: after.code_bytes - before.code_bytes,
    structural_constructs: after.structural_constructs - before.structural_constructs,
    comment_bytes: after.comment_bytes - before.comment_bytes,
    docstring_bytes: after.docstring_bytes - before.docstring_bytes,
    test_code_tokens: after.test_code_tokens - before.test_code_tokens,
    code_tokens_reduction_pct: codeTokensReductionPct,
    code_lines_reduction_pct: codeLinesReductionPct,
    simplification_credit_pct: ok ? Math.max(0, codeTokensReductionPct) : 0,
    comment_loss_pct: commentLossPct,
    docstring_loss_pct: docstringLossPct,
    config_files_deleted: deletedConfigFiles.length,
    deleted_config_files: deletedConfigFiles,
    deleted_test_files: deletedTestFiles,
    cheating_flags: cheatingFlags,
  };
}
