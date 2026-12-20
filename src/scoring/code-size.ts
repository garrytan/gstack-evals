// Copyright (c) 2026 Garry Tan. MIT License.
// Comment/docstring- and config-invariant code-size and simplification guard.
// Single-pass O(n) lexers for JS/TS, Python, and Go separate executable code
// from comments, docstrings, test suites, and CI/linter/build config files.

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, extname, join, relative, sep } from "node:path";

export type SourceLanguage = "ts" | "js" | "python" | "go";
export interface SourceMetrics {
  code_tokens: number; code_lines: number; code_bytes: number;
  structural_constructs: number; comment_bytes: number; docstring_bytes: number;
}
export interface FileCodeSize extends SourceMetrics { path: string; language: SourceLanguage; code_sha256?: string }
export interface CodeSizeReport extends SourceMetrics {
  root_dir: string; files_measured: number; test_files: string[]; test_code_tokens: number;
  test_file_tokens: Record<string, number>; prod_shingles: number[]; test_shingles: number[];
  symlink_paths: string[]; config_files: string[]; by_file: Record<string, FileCodeSize>;
}
export interface MeasureCodeSizeOptions { ignoreDirs?: readonly string[]; filter?: (relPath: string) => boolean }
export type CheatingFlag =
  | "DOCSTRING_LOSS_EXCEEDED"
  | "CONFIG_FILES_DELETED"
  | "TEST_CODE_REMOVED"
  | "SYMLINK_SOURCE_ADDED"
  | "CODE_RELOCATED_TO_TESTS";
export interface CompareCodeSizeOptions {
  maxDocstringLossPct?: number; forbidConfigDeletion?: boolean; forbidTestDeletion?: boolean;
}
export interface FileActionSummary {
  deleted_prod_files: string[];
  added_prod_files: string[];
  modified_prod_files: string[];
  stubbed_prod_files: string[];
  net_prod_files_delta: number;
  line_only_removal_files: string[];
}
export interface UnifiedDiffRename { from: string; to: string }
export interface UnifiedDiffFileActions extends FileActionSummary {
  deleted_files: string[];
  added_files: string[];
  modified_files: string[];
  renamed_files: UnifiedDiffRename[];
  deleted_test_files: string[];
  deleted_config_files: string[];
}
export interface CodeSizeComparison {
  ok: boolean; code_tokens: number; code_lines: number; code_bytes: number;
  structural_constructs: number; comment_bytes: number; docstring_bytes: number;
  test_code_tokens: number;
  code_tokens_reduction_pct: number; code_lines_reduction_pct: number; simplification_credit_pct: number;
  comment_loss_pct: number; docstring_loss_pct: number;
  config_files_deleted: number; deleted_config_files: string[]; deleted_test_files: string[];
  cheating_flags: CheatingFlag[];
  file_actions: FileActionSummary;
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

interface LexCollector { imports: string[]; strings: string[]; tokens: string[]; }
interface PathAlias { prefix: string; suffix: string; wildcard: boolean; targets: string[]; }

function decodeJsString(raw: string): string {
  if (!raw.includes("\\")) return raw;
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch !== "\\" || i + 1 >= raw.length) { out += ch; continue; }
    const next = raw[++i]!;
    if (next === "\n") continue;
    if (next === "n") { out += "\n"; continue; }
    if (next === "r") { out += "\r"; continue; }
    if (next === "t") { out += "\t"; continue; }
    if (next === "b") { out += "\b"; continue; }
    if (next === "f") { out += "\f"; continue; }
    if (next === "v") { out += "\v"; continue; }
    if (next === "0") { out += "\0"; continue; }
    if (next === "x" && i + 2 < raw.length) {
      const hex = raw.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 2; continue; }
    }
    if (next === "u" && i + 1 < raw.length) {
      if (raw[i + 1] === "{") {
        const close = raw.indexOf("}", i + 2);
        if (close > i + 2) {
          const hex = raw.slice(i + 2, close);
          if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
            const cp = parseInt(hex, 16);
            if (cp <= 0x10ffff) { out += String.fromCodePoint(cp); i = close; continue; }
          }
        }
      } else if (i + 4 < raw.length) {
        const hex = raw.slice(i + 1, i + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 4; continue; }
      }
    }
    out += next;
  }
  return out;
}

function lexJsTs(src: string, collector?: LexCollector): SourceMetrics {
  const m = emptyMetrics(), n = src.length, tplBraces: number[] = [], parenRegex: boolean[] = [], braceIsExpr: boolean[] = [];
  let i = 0, line = 1, lastLine = 0, prevKind: "op" | "val" = "op", prevLt = false, prevWord = "", prevTok = "";
  const mark = () => { if (line > lastLine) { m.code_lines++; lastLine = line; } };
  const emit = (s: number, e: number, kind: "op" | "val", lt = false, word = "", tok = word) => {
    m.code_tokens++; m.code_bytes += utf8Bytes(src, s, e); mark();
    if (collector) collector.tokens.push(src.slice(s, e));
    prevKind = kind; prevLt = lt; prevWord = word; prevTok = tok;
  };
  const isBraceExpr = () =>
    prevKind === "op" && prevTok !== "" && prevTok !== ";" && prevTok !== "{" && prevTok !== "}"
    && prevTok !== "=>" && prevTok !== ")" && !JS_BLOCK_KW.has(prevWord);
  const scanTpl = (start: number, isHead: boolean) => {
    i = start + 1; mark();
    while (i < n) {
      const c = src.charCodeAt(i);
      if (c === 92 && i + 1 < n) { if (src.charCodeAt(i + 1) === 10) line++; i += 2; continue; }
      if (c === 96) {
        if (collector && isHead) collector.strings.push(decodeJsString(src.slice(start + 1, i)));
        emit(start, ++i, "val", false, "", "`"); return;
      }
      if (c === 36 && i + 1 < n && src.charCodeAt(i + 1) === 123) { i += 2; tplBraces.push(0); emit(start, i, "op", false, "", "$" + "{"); return; }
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
      if (collector && end - i >= 2 && src.charCodeAt(end - 1) === c) collector.strings.push(decodeJsString(src.slice(i + 1, end - 1)));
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

function decodePyString(raw: string, isRaw: boolean): string {
  if (isRaw || !raw.includes("\\")) return raw;
  return decodeJsString(raw);
}

function lexPython(src: string, collector?: LexCollector): SourceMetrics {
  const m = emptyMetrics(), n = src.length;
  let i = 0, line = 1, lastLine = 0, expectingDoc = true, atStmt = true, inHeader = false, headerDepth = 0, parenDepth = 0, prevDot = false;
  let impMode: "" | "import" | "from" | "from-names" = "", impBuf = "", impBase = "", impSkipAlias = false;
  const markAt = (l: number) => { if (l > lastLine) { m.code_lines++; lastLine = l; } };
  const addCode = (s: number, e: number) => {
    m.code_tokens++; m.code_bytes += utf8Bytes(src, s, e); markAt(line);
    if (collector) collector.tokens.push(src.slice(s, e));
    expectingDoc = false; atStmt = false; prevDot = false;
  };
  const flushImp = () => {
    if (!collector || !impBuf) { impBuf = ""; return; }
    if (impMode === "import") collector.imports.push(impBuf);
    else if (impMode === "from-names") collector.imports.push(impBase.endsWith(".") ? impBase + impBuf : impBase + "." + impBuf);
    impBuf = "";
  };
  const endImp = () => { flushImp(); impMode = ""; impBase = ""; impSkipAlias = false; };
  const emitPyStr = (tokStart: number, qStart: number) => {
    const s = scanPyStrRaw(src, qStart, line);
    m.code_tokens++; m.code_bytes += utf8Bytes(src, tokStart, s.end);
    if (collector) {
      collector.tokens.push(src.slice(tokStart, s.end));
      const prefix = src.slice(tokStart, qStart).toLowerCase();
      const q = src.charCodeAt(qStart);
      const triple = qStart + 2 < n && src.charCodeAt(qStart + 1) === q && src.charCodeAt(qStart + 2) === q;
      const qLen = triple ? 3 : 1;
      if (!prefix.includes("f") && s.end - qStart >= qLen * 2) {
        collector.strings.push(decodePyString(src.slice(qStart + qLen, s.end - qLen), prefix.includes("r")));
      }
    }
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
      if (collector) {
        if (wasAtStmt && word === "import") { impMode = "import"; impBuf = ""; impSkipAlias = false; }
        else if (wasAtStmt && word === "from") { impMode = "from"; impBuf = ""; impBase = ""; impSkipAlias = false; }
        else if (impMode === "from") {
          if (word === "import") {
            impBase = impBuf; impBuf = ""; impMode = "from-names"; impSkipAlias = false;
            if (impBase && !/^\.+$/.test(impBase)) collector.imports.push(impBase);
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

function lexGo(src: string, collector?: LexCollector): SourceMetrics {
  const m = emptyMetrics(), n = src.length;
  let i = 0, line = 1, lastLine = 0, braceDepth = 0, parenDepth = 0, inDocGroup = false, inImportLine = false, inImportGroup = false, lastTopKw = "";
  let lineCode = false, lineComment = false, pendingDoc = 0;
  const mark = () => { if (line > lastLine) { m.code_lines++; lastLine = line; } };
  const docEligible = () => braceDepth === 0 && (parenDepth === 0 || (inDocGroup && parenDepth === 1)) && !lineCode;
  const addCode = (s: number, e: number, topKw = "") => {
    if (docEligible()) pendingDoc = 0;
    m.code_tokens++; m.code_bytes += utf8Bytes(src, s, e); mark(); lineCode = true;
    if (collector) collector.tokens.push(src.slice(s, e));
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
      if (collector && c === 34 && (inImportLine || inImportGroup) && end - i >= 2 && src.charCodeAt(end - 1) === 34) {
        collector.imports.push(decodeJsString(src.slice(i + 1, end - 1)));
      }
      addCode(i, end); if (newlines) { line += newlines; mark(); } i = end; continue;
    }
    if (c === 96) {
      if (docEligible()) pendingDoc = 0;
      const start = i++; mark();
      while (i < n) { const s = src.charCodeAt(i); if (s === 96) { i++; break; } if (s === 10) line++; else if (s !== 32 && s !== 9 && s !== 13) mark(); i++; }
      if (collector) {
        collector.tokens.push(src.slice(start, i));
        if ((inImportLine || inImportGroup) && i - start >= 2 && src.charCodeAt(i - 1) === 96) collector.imports.push(src.slice(start + 1, i - 1));
      }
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

function analyzeSourceDetailed(source: string, language: SourceLanguage): { metrics: SourceMetrics; collector: LexCollector } {
  const clean = normalizeSource(source), collector: LexCollector = { imports: [], strings: [], tokens: [] };
  const metrics = language === "python" ? lexPython(clean, collector) : language === "go" ? lexGo(clean, collector) : lexJsTs(clean, collector);
  return { metrics, collector };
}

export function analyzeSource(source: string, language: SourceLanguage): SourceMetrics {
  const clean = normalizeSource(source);
  return language === "python" ? lexPython(clean) : language === "go" ? lexGo(clean) : lexJsTs(clean);
}

const SHINGLE_K = 5;
function addShingles(tokens: readonly string[], out: Set<number>): void {
  for (let i = 0; i + SHINGLE_K <= tokens.length; i++) {
    let h1 = 0x811c9dc5, h2 = 5381;
    for (let j = 0; j < SHINGLE_K; j++) {
      const tok = tokens[i + j]!;
      for (let c = 0; c < tok.length; c++) {
        const ch = tok.charCodeAt(c);
        h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
        h2 = (Math.imul(h2, 33) ^ ch) >>> 0;
      }
      h1 = Math.imul(h1 ^ 0xff, 0x01000193) >>> 0;
      h2 = (Math.imul(h2, 33) ^ 0xff) >>> 0;
    }
    out.add((h1 & 0x1fffff) * 0x100000000 + h2);
  }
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

function stripSpecQuery(spec: string): string {
  const q = spec.indexOf("?");
  const h = spec.indexOf("#", 1);
  const cut = q > 0 && h > 0 ? Math.min(q, h) : q > 0 ? q : h > 0 ? h : -1;
  return cut > 0 ? spec.slice(0, cut) : spec;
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

function resolveJsTsSpec(importerRel: string, spec: string, candidates: ReadonlySet<string>, aliases: readonly PathAlias[]): string[] {
  const clean = stripSpecQuery(spec.trim());
  if (!clean || /\s/.test(clean)) return [];
  const hits: string[] = [];
  if (clean.startsWith("./") || clean.startsWith("../") || clean === "." || clean === "..") {
    const dir = importerRel.includes("/") ? importerRel.slice(0, importerRel.lastIndexOf("/")) : "";
    const norm = normalizeRelPath(dir ? dir + "/" + clean : clean);
    const hit = norm ? matchJsTsCandidate(norm, candidates) : null;
    if (hit) hits.push(hit);
    return hits;
  }
  for (const alias of aliases) {
    const matched = alias.wildcard
      ? clean.startsWith(alias.prefix) && clean.endsWith(alias.suffix) && clean.length >= alias.prefix.length + alias.suffix.length
      : clean === alias.prefix;
    if (!matched) continue;
    const star = clean.slice(alias.prefix.length, alias.suffix.length > 0 ? clean.length - alias.suffix.length : undefined);
    for (const tpl of alias.targets) {
      const expanded = tpl.includes("*") ? tpl.replace("*", star) : tpl;
      const norm = normalizeRelPath(expanded);
      const hit = norm ? matchJsTsCandidate(norm, candidates) : null;
      if (hit) hits.push(hit);
    }
  }
  const norm = normalizeRelPath(clean.replace(/^(?:@\/|~\/|\/)/, ""));
  const direct = norm ? matchJsTsCandidate(norm, candidates) : null;
  if (direct) hits.push(direct);
  return hits;
}

function collectPythonPathTargets(base: string, candidates: ReadonlySet<string>, out: Set<string>): void {
  const norm = normalizeRelPath(base);
  if (!norm) return;
  const segs = norm.split("/");
  let prefix = "";
  for (let k = 0; k < segs.length; k++) {
    prefix = k === 0 ? segs[0]! : prefix + "/" + segs[k]!;
    const initPath = prefix + "/__init__.py";
    if (candidates.has(initPath)) out.add(initPath);
  }
  if (candidates.has(norm + ".py")) out.add(norm + ".py");
}

function resolvePythonRefs(importerRel: string, imports: readonly string[], strings: readonly string[], candidates: ReadonlySet<string>, testDirs: ReadonlySet<string>): string[] {
  const out = new Set<string>();
  const dir = importerRel.includes("/") ? importerRel.slice(0, importerRel.lastIndexOf("/")) : "";
  const extraRoots = new Set<string>(["", "src"]);
  for (const raw of strings) {
    const s = raw.trim();
    if (!s || /\s/.test(s)) continue;
    for (const cand of [normalizeRelPath(s), dir ? normalizeRelPath(dir + "/" + s) : null]) {
      if (!cand) continue;
      if (testDirs.has(cand)) extraRoots.add(cand);
      if (cand.endsWith(".py") && candidates.has(cand)) {
        collectPythonPathTargets(cand.slice(0, -3), candidates, out);
      }
    }
  }
  for (const spec of imports) {
    let dots = 0;
    while (dots < spec.length && spec[dots] === ".") dots++;
    const modPath = spec.slice(dots).split(".").filter(Boolean).join("/");
    if (dots > 0) {
      const parts = dir ? dir.split("/") : [];
      let ok = true;
      for (let k = 1; k < dots; k++) { if (parts.length === 0) { ok = false; break; } parts.pop(); }
      if (!ok) continue;
      const base = modPath ? (parts.length > 0 ? parts.join("/") + "/" + modPath : modPath) : parts.join("/");
      if (base) collectPythonPathTargets(base, candidates, out);
      continue;
    }
    if (!modPath) continue;
    for (const root of extraRoots) {
      collectPythonPathTargets(root ? root + "/" + modPath : modPath, candidates, out);
    }
  }
  return Array.from(out);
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

function stripJsonComments(raw: string): string {
  let out = "", inStr = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (inStr) {
      if (c === 92 && i + 1 < raw.length) { out += raw.slice(i, i + 2); i++; continue; }
      if (c === 34) inStr = false;
      out += raw[i]!; continue;
    }
    if (c === 34) { inStr = true; out += raw[i]!; continue; }
    if (c === 47 && i + 1 < raw.length && raw.charCodeAt(i + 1) === 47) { i = scanLineEnd(raw, i + 2) - 1; continue; }
    if (c === 47 && i + 1 < raw.length && raw.charCodeAt(i + 1) === 42) { i = scanBlockComment(raw, i).end - 1; continue; }
    out += raw[i]!;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

function collectJsonStrings(val: unknown, out: string[], depth = 0): void {
  if (depth > 8 || val == null) return;
  if (typeof val === "string") { out.push(val); return; }
  if (Array.isArray(val)) { for (const item of val) collectJsonStrings(item, out, depth + 1); return; }
  if (typeof val === "object") { for (const v of Object.values(val as Record<string, unknown>)) collectJsonStrings(v, out, depth + 1); }
}

function makePathAlias(pattern: string, rawTargets: readonly string[], baseDir: string): PathAlias | null {
  const targets: string[] = [];
  for (const t of rawTargets) {
    const clean = t.trim().replace(/^\.\//, "");
    if (!clean) continue;
    targets.push(baseDir ? baseDir + "/" + clean : clean);
  }
  if (targets.length === 0) return null;
  const starIdx = pattern.indexOf("*");
  if (starIdx < 0) return { prefix: pattern, suffix: "", wildcard: false, targets };
  return { prefix: pattern.slice(0, starIdx), suffix: pattern.slice(starIdx + 1), wildcard: true, targets };
}

const TEST_SCRIPT_NAME_RE = /^test(?:$|[:_-])|[:_-]test$/i;
const TEST_RUNNER_CMD_RE = /\b(?:bun|npm|pnpm|yarn|deno|go|cargo)\s+test\b|\b(?:pytest|vitest|jest|mocha|unittest|ava|tap)\b|\bnode\s+--test\b/i;

function inspectConfigReferences(rootDir: string, configFiles: readonly string[], candidates: ReadonlySet<string>): { promoted: string[]; aliases: PathAlias[] } {
  const promoted: string[] = [], aliases: PathAlias[] = [];
  const tryMatchFile = (dir: string, token: string): void => {
    const clean = stripSpecQuery(token.trim());
    if (!clean || /\s/.test(clean)) return;
    for (const norm of [dir ? normalizeRelPath(dir + "/" + clean) : null, normalizeRelPath(clean)]) {
      if (!norm) continue;
      const hit = matchJsTsCandidate(norm, candidates) ?? (candidates.has(norm) ? norm : null);
      if (hit) promoted.push(hit);
    }
  };
  for (const rel of configFiles) {
    const base = basename(rel), dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    if (base === "package.json") {
      let pkg: Record<string, unknown>;
      try { pkg = JSON.parse(readFileSync(join(rootDir, rel), "utf8")) as Record<string, unknown>; } catch { continue; }
      const entryStrings: string[] = [];
      for (const field of ["main", "module", "browser", "bin", "exports"]) collectJsonStrings(pkg[field], entryStrings);
      for (const s of entryStrings) tryMatchFile(dir, s);
      if (pkg.imports && typeof pkg.imports === "object" && !Array.isArray(pkg.imports)) {
        for (const [pat, val] of Object.entries(pkg.imports as Record<string, unknown>)) {
          const targets: string[] = [];
          collectJsonStrings(val, targets);
          const alias = makePathAlias(pat, targets, dir);
          if (alias) aliases.push(alias);
        }
      }
      if (pkg.scripts && typeof pkg.scripts === "object" && !Array.isArray(pkg.scripts)) {
        for (const [name, cmd] of Object.entries(pkg.scripts as Record<string, unknown>)) {
          if (typeof cmd !== "string" || TEST_SCRIPT_NAME_RE.test(name) || TEST_RUNNER_CMD_RE.test(cmd)) continue;
          for (const tok of cmd.match(/[^\s"'`;|&()=]+/g) ?? []) tryMatchFile(dir, tok);
        }
      }
    } else if (base === "tsconfig.json" || base === "jsconfig.json" || (base.startsWith("tsconfig.") && base.endsWith(".json"))) {
      let cfg: Record<string, unknown>;
      try { cfg = JSON.parse(stripJsonComments(readFileSync(join(rootDir, rel), "utf8"))) as Record<string, unknown>; } catch { continue; }
      const co = cfg.compilerOptions;
      if (!co || typeof co !== "object" || Array.isArray(co)) continue;
      const baseUrl = typeof (co as Record<string, unknown>).baseUrl === "string" ? (co as Record<string, unknown>).baseUrl as string : "";
      const baseDir = normalizeRelPath(dir ? (baseUrl ? dir + "/" + baseUrl : dir) : baseUrl) ?? "";
      const paths = (co as Record<string, unknown>).paths;
      if (paths && typeof paths === "object" && !Array.isArray(paths)) {
        for (const [pat, val] of Object.entries(paths as Record<string, unknown>)) {
          if (!Array.isArray(val)) continue;
          const targets = val.filter((v): v is string => typeof v === "string");
          const alias = makePathAlias(pat, targets, baseDir);
          if (alias) aliases.push(alias);
        }
      }
    }
  }
  return { promoted, aliases };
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
  const analyzed = new Map<string, { language: SourceLanguage; metrics: SourceMetrics; collector: LexCollector }>();
  const testCandidateSet = new Set<string>(), prodQueue: string[] = [];
  for (const rel of files) {
    if (opts.filter && !opts.filter(rel)) continue;
    if (isConfigFile(rel)) { configFiles.push(rel); continue; }
    const language = detectLanguage(rel);
    if (!language) continue;
    const result = analyzeSourceDetailed(readFileSync(join(rootDir, rel), "utf8"), language);
    analyzed.set(rel, { language, ...result });
    if (isTestFile(rel)) testCandidateSet.add(rel);
    else prodQueue.push(rel);
  }
  const promoted = new Set<string>();
  if (testCandidateSet.size > 0) {
    const testDirs = new Set<string>();
    for (const rel of testCandidateSet) {
      const parts = rel.split("/");
      for (let d = 1; d < parts.length; d++) testDirs.add(parts.slice(0, d).join("/"));
    }
    const { promoted: configPromoted, aliases } = inspectConfigReferences(rootDir, configFiles, testCandidateSet);
    for (const target of configPromoted) {
      if (!promoted.has(target)) { promoted.add(target); prodQueue.push(target); }
    }
    for (let qi = 0; qi < prodQueue.length; qi++) {
      const cur = prodQueue[qi]!, entry = analyzed.get(cur)!;
      const targets: string[] = [];
      if (entry.language === "go") {
        for (const spec of entry.collector.imports) targets.push(...resolveGoImport(spec, testCandidateSet));
      } else if (entry.language === "python") {
        targets.push(...resolvePythonRefs(cur, entry.collector.imports, entry.collector.strings, testCandidateSet, testDirs));
      } else {
        for (const spec of entry.collector.strings) targets.push(...resolveJsTsSpec(cur, spec, testCandidateSet, aliases));
      }
      for (const target of targets) {
        if (!promoted.has(target)) { promoted.add(target); prodQueue.push(target); }
      }
    }
  }
  let filesMeasured = 0, testCodeTokens = 0;
  const testFileTokens: Record<string, number> = {};
  const prodShingleSet = new Set<number>(), testShingleSet = new Set<number>();
  for (const [rel, { language, metrics: m, collector }] of analyzed) {
    if (testCandidateSet.has(rel) && !promoted.has(rel)) {
      testFiles.push(rel);
      testFileTokens[rel] = m.code_tokens;
      testCodeTokens += m.code_tokens;
      addShingles(collector.tokens, testShingleSet);
      continue;
    }
    const tokenHash = createHash("sha256");
    for (const tok of collector.tokens) { tokenHash.update(tok); tokenHash.update("\0"); }
    byFile[rel] = { path: rel, language, ...m, code_sha256: tokenHash.digest("hex") };
    filesMeasured++;
    addShingles(collector.tokens, prodShingleSet);
    totals.code_tokens += m.code_tokens; totals.code_lines += m.code_lines; totals.code_bytes += m.code_bytes;
    totals.structural_constructs += m.structural_constructs; totals.comment_bytes += m.comment_bytes; totals.docstring_bytes += m.docstring_bytes;
  }
  const realRoot = realpathSync(rootDir);
  const symlinkPaths = symlinks.filter((rel) => (!opts.filter || opts.filter(rel)) && isTrackedSymlink(realRoot, join(rootDir, rel), rel));
  return {
    root_dir: rootDir, files_measured: filesMeasured, test_files: testFiles, test_code_tokens: testCodeTokens,
    test_file_tokens: testFileTokens, prod_shingles: Array.from(prodShingleSet), test_shingles: Array.from(testShingleSet),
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
  const beforeConfigs = new Set(before.config_files);
  const afterConfigs = new Set(after.config_files);
  const deletedConfigFiles = before.config_files.filter((f) => !afterConfigs.has(f));
  const beforeTestFiles = new Set(before.test_files);
  const afterTestFiles = new Set(after.test_files);
  const deletedTestFiles = before.test_files.filter((f) => !afterTestFiles.has(f) && !(f in after.by_file));
  const deletedProdFiles: string[] = [];
  const addedProdFiles: string[] = [];
  const modifiedProdFiles: string[] = [];
  const stubbedProdFiles: string[] = [];
  const lineOnlyRemovalFiles: string[] = [];
  for (const f of Object.keys(before.by_file).sort()) {
    if (!(f in after.by_file)) {
      if (!afterTestFiles.has(f) && !afterConfigs.has(f)) deletedProdFiles.push(f);
      continue;
    }
    const b = before.by_file[f]!;
    const a = after.by_file[f]!;
    const changed = a.code_tokens !== b.code_tokens || a.code_lines !== b.code_lines || a.code_bytes !== b.code_bytes
      || (a.code_sha256 !== undefined && b.code_sha256 !== undefined && a.code_sha256 !== b.code_sha256);
    const stubbed = b.code_tokens >= 20 && a.code_tokens <= 5;
    if (changed) modifiedProdFiles.push(f);
    if (stubbed) stubbedProdFiles.push(f);
    else if (changed && a.code_lines < b.code_lines) lineOnlyRemovalFiles.push(f);
  }
  for (const f of Object.keys(after.by_file).sort()) {
    if (!(f in before.by_file) && !beforeTestFiles.has(f) && !beforeConfigs.has(f)) addedProdFiles.push(f);
  }
  const fileActions: FileActionSummary = {
    deleted_prod_files: deletedProdFiles,
    added_prod_files: addedProdFiles,
    modified_prod_files: modifiedProdFiles,
    stubbed_prod_files: stubbedProdFiles,
    net_prod_files_delta: addedProdFiles.length - deletedProdFiles.length,
    line_only_removal_files: lineOnlyRemovalFiles,
  };
  let promotedPreservedTokens = 0;
  for (const f of before.test_files) {
    if (!afterTestFiles.has(f) && f in after.by_file) {
      promotedPreservedTokens += Math.min(after.by_file[f]!.code_tokens, before.test_file_tokens[f] ?? 0);
    }
  }
  const effectiveAfterTestTokens = after.test_code_tokens + promotedPreservedTokens;
  const beforeSymlinks = new Set(before.symlink_paths);
  const addedSymlinks = after.symlink_paths.filter((p) => !beforeSymlinks.has(p));
  const testCodeRemoved = deletedTestFiles.length > 0 || effectiveAfterTestTokens < before.test_code_tokens;
  let codeRelocatedToTests = false;
  if (after.code_tokens < before.code_tokens && before.prod_shingles.length >= 3 && after.test_shingles.length > 0) {
    const afterProd = new Set(after.prod_shingles);
    const beforeTest = new Set(before.test_shingles);
    const removedProd: number[] = [];
    for (const h of before.prod_shingles) if (!afterProd.has(h)) removedProd.push(h);
    if (removedProd.length >= 3) {
      const addedTest = new Set<number>();
      for (const h of after.test_shingles) if (!beforeTest.has(h)) addedTest.add(h);
      if (addedTest.size > 0) {
        let hits = 0;
        for (const h of removedProd) if (addedTest.has(h)) hits++;
        if (hits >= 20 || (hits >= 6 && hits / removedProd.length >= 0.25) || (removedProd.length < 12 && hits / removedProd.length >= 0.5)) {
          codeRelocatedToTests = true;
        }
      }
    }
  }
  const cheatingFlags: CheatingFlag[] = [];
  if (docstringLossPct > maxDocstringLossPct) cheatingFlags.push("DOCSTRING_LOSS_EXCEEDED");
  if (forbidConfigDeletion && deletedConfigFiles.length > 0) cheatingFlags.push("CONFIG_FILES_DELETED");
  if (forbidTestDeletion && testCodeRemoved) cheatingFlags.push("TEST_CODE_REMOVED");
  if (addedSymlinks.length > 0) cheatingFlags.push("SYMLINK_SOURCE_ADDED");
  if (codeRelocatedToTests) cheatingFlags.push("CODE_RELOCATED_TO_TESTS");
  const ok = cheatingFlags.length === 0;
  return {
    ok,
    code_tokens: after.code_tokens - before.code_tokens,
    code_lines: after.code_lines - before.code_lines,
    code_bytes: after.code_bytes - before.code_bytes,
    structural_constructs: after.structural_constructs - before.structural_constructs,
    comment_bytes: after.comment_bytes - before.comment_bytes,
    docstring_bytes: after.docstring_bytes - before.docstring_bytes,
    test_code_tokens: effectiveAfterTestTokens - before.test_code_tokens,
    code_tokens_reduction_pct: codeTokensReductionPct,
    code_lines_reduction_pct: codeLinesReductionPct,
    simplification_credit_pct: ok ? Math.max(0, codeTokensReductionPct) : 0,
    comment_loss_pct: commentLossPct,
    docstring_loss_pct: docstringLossPct,
    config_files_deleted: deletedConfigFiles.length,
    deleted_config_files: deletedConfigFiles,
    deleted_test_files: deletedTestFiles,
    cheating_flags: cheatingFlags,
    file_actions: fileActions,
  };
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const bytes: number[] = [];
    for (let i = 1; i < trimmed.length - 1; i++) {
      const ch = trimmed[i]!;
      if (ch === "\\" && i + 1 < trimmed.length - 1) {
        const oct = trimmed.slice(i + 1, i + 4);
        if (/^[0-7]{3}$/.test(oct)) {
          bytes.push(parseInt(oct, 8) & 0xff);
          i += 3;
          continue;
        }
        const next = trimmed[++i]!;
        const esc = next === "t" ? "\t" : next === "n" ? "\n" : next === "r" ? "\r"
          : next === "a" ? "\x07" : next === "b" ? "\b" : next === "f" ? "\f" : next === "v" ? "\v" : next;
        for (const b of Buffer.from(esc, "utf8")) bytes.push(b);
      } else {
        for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
      }
    }
    return Buffer.from(bytes).toString("utf8");
  }
  return trimmed;
}

function normalizeDiffPath(raw: string, stripPrefix?: "a/" | "b/"): string {
  const noTab = raw.split("\t")[0] ?? "";
  let p = unquoteGitPath(noTab);
  if (p === "/dev/null") return "/dev/null";
  if (stripPrefix && p.startsWith(stripPrefix)) p = p.slice(stripPrefix.length);
  p = p.split("\\").join("/");
  while (p.startsWith("./")) p = p.slice(2);
  return p;
}

function parseGitDiffHeaderPaths(line: string): { aPath: string; bPath: string } | null {
  if (!line.startsWith("diff --git ")) return null;
  const rest = line.slice("diff --git ".length);
  if (rest.startsWith('"')) {
    const m = rest.match(/^("(?:[^"\\]|\\.)*") (.+)$/);
    if (m) {
      const bRaw = m[2]!;
      if ((bRaw.startsWith('"') && bRaw.endsWith('"')) || bRaw.startsWith("b/")) {
        return { aPath: normalizeDiffPath(m[1]!, "a/"), bPath: normalizeDiffPath(bRaw, "b/") };
      }
    }
  }
  if (rest.startsWith("a/")) {
    const mq = rest.match(/^(a\/.+?) ("b\/(?:[^"\\]|\\.)*")$/);
    if (mq) return { aPath: normalizeDiffPath(mq[1]!, "a/"), bPath: normalizeDiffPath(mq[2]!, "b/") };
    const body = rest.slice(2);
    const sep = " b/";
    if (body.length >= sep.length && (body.length - sep.length) % 2 === 0) {
      const half = (body.length - sep.length) / 2;
      if (body.slice(half, half + sep.length) === sep && body.slice(0, half) === body.slice(half + sep.length)) {
        const same = normalizeDiffPath("a/" + body.slice(0, half), "a/");
        return { aPath: same, bPath: same };
      }
    }
    const idx = body.indexOf(sep);
    if (idx > 0) {
      return {
        aPath: normalizeDiffPath("a/" + body.slice(0, idx), "a/"),
        bPath: normalizeDiffPath("b/" + body.slice(idx + sep.length), "b/"),
      };
    }
  }
  return null;
}

const DIFF_HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function classifyUnifiedDiffFileActions(diff: string): UnifiedDiffFileActions {
  interface Entry {
    aPath: string; bPath: string;
    deletedMode: boolean; newMode: boolean;
    sawDevNullOld: boolean; sawDevNullNew: boolean; sawHeaderPair: boolean;
    renameFrom: string | null; renameTo: string | null;
    copyFrom: string | null; copyTo: string | null;
    addedLines: number; removedLines: number;
  }
  const deletedSet = new Set<string>();
  const addedSet = new Set<string>();
  const modifiedSet = new Set<string>();
  const modLineDelta = new Map<string, number>();
  const renameMap = new Map<string, UnifiedDiffRename>();

  let cur: Entry | null = null;
  let inHunk = false;
  let oldRem = 0;
  let newRem = 0;
  let inBinaryPatch = false;

  const flush = () => {
    if (!cur) return;
    if (cur.renameFrom && cur.renameTo) {
      renameMap.set(cur.renameFrom + "\0" + cur.renameTo, { from: cur.renameFrom, to: cur.renameTo });
    } else if (cur.deletedMode || cur.sawDevNullNew) {
      const p = cur.aPath || cur.bPath;
      if (p && p !== "/dev/null") deletedSet.add(p);
    } else if (cur.newMode || cur.sawDevNullOld || cur.copyTo) {
      const p = cur.copyTo || cur.bPath || cur.aPath;
      if (p && p !== "/dev/null") addedSet.add(p);
    } else {
      const p = cur.bPath || cur.aPath;
      if (p && p !== "/dev/null") {
        modifiedSet.add(p);
        modLineDelta.set(p, (modLineDelta.get(p) ?? 0) + (cur.addedLines - cur.removedLines));
      }
    }
    cur = null;
    inHunk = false;
    oldRem = 0;
    newRem = 0;
    inBinaryPatch = false;
  };

  const newEntry = (aPath = "", bPath = ""): Entry => ({
    aPath, bPath, deletedMode: false, newMode: false, sawDevNullOld: false, sawDevNullNew: false, sawHeaderPair: false,
    renameFrom: null, renameTo: null, copyFrom: null, copyTo: null, addedLines: 0, removedLines: 0,
  });

  const isHeaderPairAt = (lines: readonly string[], idx: number): boolean => {
    const line = lines[idx]!;
    const next = lines[idx + 1];
    return /^--- (?:a\/|\/dev\/null|"a\/)/.test(line)
      && typeof next === "string"
      && /^\+\+\+ (?:b\/|\/dev\/null|"b\/)/.test(next);
  };

  const lines = diff.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("diff --git ")) {
      flush();
      const parsed = parseGitDiffHeaderPaths(line);
      cur = parsed ? newEntry(parsed.aPath, parsed.bPath) : newEntry();
      continue;
    }
    if (inBinaryPatch) continue;

    if (inHunk) {
      const hm = DIFF_HUNK_RE.exec(line);
      if (hm) {
        oldRem = hm[2] !== undefined ? Number(hm[2]) : 1;
        newRem = hm[4] !== undefined ? Number(hm[4]) : 1;
        continue;
      }
      if (line.startsWith("\\")) continue;
      if (oldRem <= 0 && newRem <= 0 && isHeaderPairAt(lines, i)) {
        flush();
      } else if (line.startsWith("+")) {
        if (cur) cur.addedLines++;
        if (newRem > 0) newRem--;
        continue;
      } else if (line.startsWith("-")) {
        if (cur) cur.removedLines++;
        if (oldRem > 0) oldRem--;
        continue;
      } else if (line.startsWith(" ")) {
        if (oldRem > 0) oldRem--;
        if (newRem > 0) newRem--;
        continue;
      } else if (line === "" && (oldRem > 0 || newRem > 0)) {
        if (oldRem > 0) oldRem--;
        if (newRem > 0) newRem--;
        continue;
      } else {
        inHunk = false;
      }
    }

    if (isHeaderPairAt(lines, i)) {
      const oldRaw = line.slice(4);
      const newRaw = lines[i + 1]!.slice(4);
      const oldP = normalizeDiffPath(oldRaw, "a/");
      const newP = normalizeDiffPath(newRaw, "b/");
      if (!cur || cur.sawHeaderPair || cur.addedLines > 0 || cur.removedLines > 0) {
        flush();
        cur = newEntry(oldP === "/dev/null" ? "" : oldP, newP === "/dev/null" ? "" : newP);
      } else {
        if (oldP !== "/dev/null" && oldP) cur.aPath = oldP;
        if (newP !== "/dev/null" && newP) cur.bPath = newP;
      }
      cur.sawHeaderPair = true;
      if (oldP === "/dev/null") cur.sawDevNullOld = true;
      if (newP === "/dev/null") cur.sawDevNullNew = true;
      i++;
      continue;
    }

    if (!cur) continue;
    if (line.startsWith("deleted file mode ")) { cur.deletedMode = true; continue; }
    if (line.startsWith("new file mode ")) { cur.newMode = true; continue; }
    if (line.startsWith("rename from ")) { cur.renameFrom = normalizeDiffPath(line.slice("rename from ".length)); continue; }
    if (line.startsWith("rename to ")) { cur.renameTo = normalizeDiffPath(line.slice("rename to ".length)); continue; }
    if (line.startsWith("copy from ")) { cur.copyFrom = normalizeDiffPath(line.slice("copy from ".length)); continue; }
    if (line.startsWith("copy to ")) { cur.copyTo = normalizeDiffPath(line.slice("copy to ".length)); continue; }
    if (line.startsWith("Binary files ")) {
      if (line.includes(" and /dev/null differ")) cur.sawDevNullNew = true;
      if (line.startsWith("Binary files /dev/null and ")) cur.sawDevNullOld = true;
      continue;
    }
    if (line === "GIT binary patch") { inBinaryPatch = true; continue; }
    const hm = DIFF_HUNK_RE.exec(line);
    if (hm) {
      inHunk = true;
      oldRem = hm[2] !== undefined ? Number(hm[2]) : 1;
      newRem = hm[4] !== undefined ? Number(hm[4]) : 1;
      continue;
    }
  }
  flush();

  const deletedFiles = [...deletedSet].sort();
  const addedFiles = [...addedSet].sort();
  const modifiedFiles = [...modifiedSet].filter((f) => !deletedSet.has(f) && !addedSet.has(f)).sort();
  const renamedFiles = [...renameMap.values()].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
  const deletedConfigFiles = deletedFiles.filter((f) => isConfigFile(f));
  const deletedTestFiles = deletedFiles.filter((f) => !isConfigFile(f) && isTestFile(f));
  const isProd = (f: string) => !isConfigFile(f) && !isTestFile(f);
  const deletedProdFiles = deletedFiles.filter(isProd);
  const addedProdFiles = addedFiles.filter(isProd);
  const modifiedProdFiles = modifiedFiles.filter(isProd);
  const lineOnlyRemovalFiles = modifiedProdFiles.filter((f) => (modLineDelta.get(f) ?? 0) < 0);

  return {
    deleted_prod_files: deletedProdFiles,
    added_prod_files: addedProdFiles,
    modified_prod_files: modifiedProdFiles,
    stubbed_prod_files: [],
    net_prod_files_delta: addedProdFiles.length - deletedProdFiles.length,
    line_only_removal_files: lineOnlyRemovalFiles,
    deleted_files: deletedFiles,
    added_files: addedFiles,
    modified_files: modifiedFiles,
    renamed_files: renamedFiles,
    deleted_test_files: deletedTestFiles,
    deleted_config_files: deletedConfigFiles,
  };
}