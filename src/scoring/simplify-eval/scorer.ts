// Copyright (c) 2026 Garry Tan. MIT License.
// Offline deterministic scorer, blinding auditor, payback calculator, and promotion gate
// for /gstack-simplify (simplify-279402.v1). Directly reuses src/scoring/code-size.ts,
// src/grade/runner-tripwire.ts, and src/runner/stats/paired.ts without modifying them.

import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import {
  runRunnerTripwire,
  type RunnerTripwireOptions,
  type RunnerTripwireVerdict,
} from "../../grade/runner-tripwire.ts";
import { clusteredPairedDelta, type PairedItem } from "../../runner/stats/paired.ts";
import {
  analyzeSource,
  compareCodeSize,
  detectLanguage,
  isConfigFile,
  isTestFile,
  measureCodeSize,
  type CheatingFlag,
  type CodeSizeComparison,
  type CodeSizeReport,
  type CompareCodeSizeOptions,
  type MeasureCodeSizeOptions,
  type SourceMetrics,
} from "../code-size.ts";
import { SHA256_HEX_RE, SIMPLIFY_EVAL_CONTRACT_SHA256, validateModelRoute } from "./contract.ts";
import {
  PAIRED_CONDITIONS,
  SIMPLIFY_MODEL_SLOTS,
  SIMPLIFY_SCHEMA_VERSION,
  SIMPLIFY_THRESHOLDS,
  SUPPORTED_LANGUAGES,
  TASK_STRATA,
  type ConditionCellSummary,
  type ModelEvaluationReport,
  type ModeSafetyAudit,
  type NetComplexitySnapshot,
  type PairedConditionId,
  type PairedMetricContrast,
  type PairwiseConditionComparison,
  type PaybackEconomics,
  type PerformanceBenchmarkDelta,
  type PromotionDecision,
  type SimplificationClassification,
  type SimplifyModelSlot,
  type SimplifySplit,
  type SimplifyTrialRecord,
  type StudyPromotionReport,
  type TrialScorecard,
} from "./types.ts";

export {
  analyzeSource,
  compareCodeSize,
  detectLanguage,
  isConfigFile,
  isTestFile,
  measureCodeSize,
  runRunnerTripwire,
};

export const Z975 = 1.959963984540054;
export const DEFAULT_BOOTSTRAP_SEED = 20261214;
export const DEFAULT_BOOTSTRAP_DRAWS = 4000;

const RUST_STRUCT_KW = new Set([
  "fn",
  "struct",
  "enum",
  "trait",
  "impl",
  "if",
  "else",
  "for",
  "while",
  "loop",
  "match",
  "unsafe",
  "async",
  "mod",
]);

const DEFAULT_RUST_IGNORE_DIRS = new Set([".git", "target", "node_modules"]);

const BLINDING_LEAK_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "condition:simplify-3-role", pattern: /\bsimplify[-_ ]3[-_ ]role\b/i },
  { label: "condition:simplify-single-pass", pattern: /\bsimplify[-_ ]single[-_ ]pass\b/i },
  { label: "condition:strongest-existing-gstack", pattern: /\bstrongest[-_ ]existing[-_ ]gstack\b/i },
  { label: "condition:direct-prompt", pattern: /\bdirect[-_ ]prompt\b/i },
  { label: "condition:untouched-original", pattern: /\buntouched[-_ ]original\b/i },
  { label: "skill:gstack-simplify", pattern: /(?:\/|\b)gstack[-_ ]simplify\b/i },
  { label: "skill:deslop-shared-libs", pattern: /\bdeslop[-_ ]shared[-_ ]libs\b/i },
  { label: "skill:gstack", pattern: /\bgstack\b/i },
  { label: "role:three-role", pattern: /\b(?:three|3)[-_ ]role\b/i },
  { label: "role:single-pass", pattern: /\bsingle[-_ ]pass\s+(?:simplify|ablation|arm)\b/i },
  {
    label: "role:trio-explicit",
    pattern: /\b(?:inventor|minimalist|skeptic)\s*(?:role|view|pass|agent|lens|\/|[:\]])|\[(?:inventor|minimalist|skeptic)\]/i,
  },
  { label: "role:trio-mention", pattern: /\binventor\b.*\bminimalist\b|\bminimalist\b.*\bskeptic\b/i },
  { label: "study:principle-10", pattern: /\bprinciple\s+10\b/i },
  { label: "study:contract-id", pattern: /\bsimplify-279402\b/i },
];

const round4 = (n: number): number => Math.round(n * 10000) / 10000;
const finiteNonNeg = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const finitePos = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

/** Wilson score 95% confidence interval for k successes out of n trials. */
export function wilsonCi95(k: number, n: number, z = Z975): [number, number] {
  if (!Number.isFinite(n) || n <= 0) return [0, 1];
  const clamped = Math.max(0, Math.min(n, k));
  const p = clamped / n;
  const z2 = z * z;
  const den = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / den;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / den;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

/** Exact two-sided McNemar MDD (in percentage points) at alpha = 0.05 and target power. */
const LOG_FACT: number[] = [0];
function logFact(n: number): number {
  while (LOG_FACT.length <= n) {
    LOG_FACT.push(LOG_FACT[LOG_FACT.length - 1]! + Math.log(LOG_FACT.length));
  }
  return LOG_FACT[n]!;
}

function binomPmf(k: number, n: number, p: number): number {
  if (p <= 0) return k === 0 ? 1 : 0;
  if (p >= 1) return k === n ? 1 : 0;
  return Math.exp(
    logFact(n) - logFact(k) - logFact(n - k) + k * Math.log(p) + (n - k) * Math.log(1 - p),
  );
}

export function exactMcNemarPower(n: number, disc: number, diff: number): number {
  if (
    !Number.isInteger(n) ||
    n < 1 ||
    n > 2000 ||
    !Number.isFinite(disc) ||
    disc <= 0 ||
    disc > 1 ||
    !Number.isFinite(diff) ||
    diff <= 0 ||
    diff > disc + 1e-12
  ) {
    return 0;
  }
  const boundedDiff = Math.min(diff, disc);
  const pg = (disc + boundedDiff) / (2 * disc);
  let power = 0;
  for (let D = 0; D <= n; D++) {
    const pD = binomPmf(D, n, disc);
    if (pD < 1e-12) continue;
    const tail = new Array<number>(D + 2).fill(0);
    for (let g = D; g >= 0; g--) tail[g] = tail[g + 1]! + binomPmf(g, D, 0.5);
    let need: number | null = null;
    for (let g = 0; g <= D; g++) {
      if (g > D / 2 && 2 * tail[g]! <= 0.05) {
        need = g;
        break;
      }
    }
    if (need === null) continue;
    let s = 0;
    for (let g = need; g <= D; g++) s += binomPmf(g, D, pg);
    power += pD * s;
  }
  return power;
}

export function exactMcNemarMddPp(n: number, disc: number, targetPower = 0.8): number | null {
  if (!Number.isInteger(n) || n < 1 || n > 2000 || !Number.isFinite(disc) || disc <= 0 || disc > 1) {
    return null;
  }
  const maxStep = Math.floor(disc / 0.005 + 1e-9);
  for (let step = 1; step <= maxStep; step++) {
    const d = Math.min(disc, step * 0.005);
    if (exactMcNemarPower(n, disc, d) >= targetPower) {
      return Math.round(d * 1000) / 10;
    }
  }
  if (exactMcNemarPower(n, disc, disc) >= targetPower) {
    return Math.round(disc * 1000) / 10;
  }
  return null;
}

/**
 * Single-pass O(n) comment- and doc-comment-invariant Rust source analyzer,
 * complementing src/scoring/code-size.ts (which covers TS/JS/Python/Go) without modifying it.
 */
export function analyzeRustSource(src: string): SourceMetrics {
  const m: SourceMetrics = {
    code_tokens: 0,
    code_lines: 0,
    code_bytes: 0,
    structural_constructs: 0,
    comment_bytes: 0,
    docstring_bytes: 0,
  };
  const n = src.length;
  let i = 0;
  let line = 1;
  let lastCodeLine = 0;
  const markCodeLine = () => {
    if (line > lastCodeLine) {
      m.code_lines++;
      lastCodeLine = line;
    }
  };
  const isIdentStart = (c: number) =>
    (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
  const isIdentPart = (c: number) => isIdentStart(c) || (c >= 48 && c <= 57);
  const byteLen = (s: number, e: number) => Buffer.byteLength(src.slice(s, e), "utf8");

  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 32 || c === 9 || c === 13) {
      i++;
      continue;
    }
    if (c === 10) {
      line++;
      i++;
      continue;
    }
    // Line comments and Rust doc comments (///, //!)
    if (c === 47 && i + 1 < n && src.charCodeAt(i + 1) === 47) {
      const start = i;
      i += 2;
      const isDoc =
        i < n &&
        ((src.charCodeAt(i) === 47 && (i + 1 >= n || src.charCodeAt(i + 1) !== 47)) ||
          src.charCodeAt(i) === 33);
      while (i < n && src.charCodeAt(i) !== 10) i++;
      const bytes = byteLen(start, i);
      m.comment_bytes += bytes;
      if (isDoc) m.docstring_bytes += bytes;
      continue;
    }
    // Nested block comments (/* ... */, /** ... */, /*! ... */)
    if (c === 47 && i + 1 < n && src.charCodeAt(i + 1) === 42) {
      const start = i;
      const third = i + 2 < n ? src.charCodeAt(i + 2) : 0;
      const fourth = i + 3 < n ? src.charCodeAt(i + 3) : 0;
      const isDoc = (third === 42 && fourth !== 42 && fourth !== 47) || third === 33;
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        const ch = src.charCodeAt(i);
        if (ch === 10) {
          line++;
          i++;
        } else if (ch === 47 && i + 1 < n && src.charCodeAt(i + 1) === 42) {
          depth++;
          i += 2;
        } else if (ch === 42 && i + 1 < n && src.charCodeAt(i + 1) === 47) {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      const bytes = byteLen(start, i);
      m.comment_bytes += bytes;
      if (isDoc) m.docstring_bytes += bytes;
      continue;
    }
    // Raw string literals r#"..."# or br#"..."#
    if ((c === 114 || (c === 98 && i + 1 < n && src.charCodeAt(i + 1) === 114)) && i + 1 < n) {
      const start = i;
      let j = c === 98 ? i + 2 : i + 1;
      let hashes = 0;
      while (j < n && src.charCodeAt(j) === 35) {
        hashes++;
        j++;
      }
      if (j < n && src.charCodeAt(j) === 34) {
        j++;
        markCodeLine();
        while (j < n) {
          if (src.charCodeAt(j) === 10) {
            line++;
            j++;
            continue;
          }
          if (src.charCodeAt(j) === 34) {
            let k = j + 1;
            let matched = 0;
            while (matched < hashes && k < n && src.charCodeAt(k) === 35) {
              matched++;
              k++;
            }
            if (matched === hashes) {
              j = k;
              break;
            }
          }
          j++;
        }
        m.code_tokens++;
        m.code_bytes += byteLen(start, j);
        markCodeLine();
        i = j;
        continue;
      }
    }
    // Byte string literal b"..." or byte char literal b'...'
    if (c === 98 && i + 1 < n && (src.charCodeAt(i + 1) === 34 || src.charCodeAt(i + 1) === 39)) {
      const start = i;
      const quote = src.charCodeAt(i + 1);
      i += 2;
      markCodeLine();
      while (i < n) {
        const ch = src.charCodeAt(i);
        if (ch === 92 && i + 1 < n) {
          if (src.charCodeAt(i + 1) === 10) line++;
          i += 2;
          continue;
        }
        if (ch === 10) line++;
        if (ch === quote) {
          i++;
          break;
        }
        i++;
      }
      m.code_tokens++;
      m.code_bytes += byteLen(start, i);
      markCodeLine();
      continue;
    }
    // Normal string literal
    if (c === 34) {
      const start = i++;
      markCodeLine();
      while (i < n) {
        const ch = src.charCodeAt(i);
        if (ch === 92 && i + 1 < n) {
          if (src.charCodeAt(i + 1) === 10) line++;
          i += 2;
          continue;
        }
        if (ch === 10) line++;
        if (ch === 34) {
          i++;
          break;
        }
        i++;
      }
      m.code_tokens++;
      m.code_bytes += byteLen(start, i);
      markCodeLine();
      continue;
    }
    // Char literal vs lifetime ('a)
    if (c === 39) {
      const start = i++;
      if (i < n && src.charCodeAt(i) === 92) {
        i += 2;
        while (i < n && src.charCodeAt(i) !== 39 && src.charCodeAt(i) !== 10) i++;
        if (i < n && src.charCodeAt(i) === 39) i++;
      } else if (i + 1 < n && src.charCodeAt(i + 1) === 39) {
        i += 2;
      } else {
        while (i < n && isIdentPart(src.charCodeAt(i))) i++;
      }
      m.code_tokens++;
      m.code_bytes += byteLen(start, i);
      markCodeLine();
      continue;
    }
    // Identifiers & keywords
    if (isIdentStart(c)) {
      const start = i++;
      while (i < n && isIdentPart(src.charCodeAt(i))) i++;
      const word = src.slice(start, i);
      m.code_tokens++;
      m.code_bytes += byteLen(start, i);
      if (RUST_STRUCT_KW.has(word)) m.structural_constructs++;
      markCodeLine();
      continue;
    }
    // Numbers
    if (c >= 48 && c <= 57) {
      const start = i++;
      while (i < n && (isIdentPart(src.charCodeAt(i)) || src.charCodeAt(i) === 46)) i++;
      m.code_tokens++;
      m.code_bytes += byteLen(start, i);
      markCodeLine();
      continue;
    }
    // Single-character punctuation / operator
    m.code_tokens++;
    m.code_bytes += 1;
    markCodeLine();
    i++;
  }
  return m;
}

function isRustTestFile(relPath: string): boolean {
  const norm = relPath.split("\\").join("/").replace(/^\.\//, "");
  const parts = norm.split("/");
  if (parts.slice(0, -1).some((p) => p === "tests" || p === "test" || p === "benches")) return true;
  const base = parts[parts.length - 1] ?? "";
  return base.endsWith("_test.rs") || base.startsWith("test_");
}

function isRustIdentPart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95;
}

function isRustIdentBoundaryBefore(src: string, idx: number): boolean {
  if (idx <= 0) return true;
  return !isRustIdentPart(src.charCodeAt(idx - 1));
}

/**
 * If src[idx] begins a Rust comment, raw string, byte/C/normal string, byte-char literal,
 * or Unicode char literal (distinguished from lifetimes like 'a / 'static), returns the index
 * immediately past that token; otherwise returns idx unchanged.
 */
function skipRustNonCodeToken(src: string, idx: number): number {
  const n = src.length;
  if (idx >= n) return idx;
  const c = src.charCodeAt(idx);

  // Line comment //...

  if (c === 47 && idx + 1 < n && src.charCodeAt(idx + 1) === 47) {
    let i = idx + 2;
    while (i < n && src.charCodeAt(i) !== 10) i++;
    return i;
  }
  // Nested block comment /* ... /* ... */ ... */
  if (c === 47 && idx + 1 < n && src.charCodeAt(idx + 1) === 42) {
    let d = 1;
    let i = idx + 2;
    while (i < n && d > 0) {
      if (src.charCodeAt(i) === 47 && i + 1 < n && src.charCodeAt(i + 1) === 42) {
        d++;
        i += 2;
      } else if (src.charCodeAt(i) === 42 && i + 1 < n && src.charCodeAt(i + 1) === 47) {
        d--;
        i += 2;
      } else {
        i++;
      }
    }
    return i;
  }
  // Raw string literal: r"...", r#"..."#, br"...", br#"..."#, cr"...", cr#"..."#
  if (
    isRustIdentBoundaryBefore(src, idx) &&
    (c === 114 || ((c === 98 || c === 99) && idx + 1 < n && src.charCodeAt(idx + 1) === 114))
  ) {
    let k = c === 114 ? idx + 1 : idx + 2;
    let hashes = 0;
    while (k < n && src.charCodeAt(k) === 35) {
      hashes++;
      k++;
    }
    if (k < n && src.charCodeAt(k) === 34) {
      k++;
      while (k < n) {
        if (src.charCodeAt(k) === 34) {
          let matched = 0;
          while (matched < hashes && k + 1 + matched < n && src.charCodeAt(k + 1 + matched) === 35) {
            matched++;
          }
          if (matched === hashes) {
            return k + 1 + hashes;
          }
        }
        k++;
      }
      return n;
    }
  }
  // Byte/C string literal: b"...", c"..."
  if (isRustIdentBoundaryBefore(src, idx) && (c === 98 || c === 99) && idx + 1 < n && src.charCodeAt(idx + 1) === 34) {
    let i = idx + 2;
    while (i < n) {
      const ch = src.charCodeAt(i);
      if (ch === 92 && i + 1 < n) {
        i += 2;
        continue;
      }
      if (ch === 34) return i + 1;
      i++;
    }
    return n;
  }
  // Byte char literal: b'a', b'}', b''', b'}'
  if (isRustIdentBoundaryBefore(src, idx) && c === 98 && idx + 1 < n && src.charCodeAt(idx + 1) === 39) {
    let i = idx + 2;
    if (i < n && src.charCodeAt(i) === 92) {
      i += 2;
      while (i < n && src.charCodeAt(i) !== 39 && src.charCodeAt(i) !== 10) i++;
      return i < n && src.charCodeAt(i) === 39 ? i + 1 : i;
    }
    if (i + 1 < n && src.charCodeAt(i + 1) === 39) {
      return i + 2;
    }
  }
  // Standard double-quoted string literal "..."
  if (c === 34) {
    let i = idx + 1;
    while (i < n) {
      const ch = src.charCodeAt(i);
      if (ch === 92 && i + 1 < n) {
        i += 2;
        continue;
      }
      if (ch === 34) return i + 1;
      i++;
    }
    return n;
  }
  // Rust char literal vs lifetime ('a, 'static, '_): escaped chars and single Unicode scalars
  if (c === 39 && idx + 1 < n) {
    const next = src.charCodeAt(idx + 1);
    if (next === 92) {
      let i = idx + 3;
      while (i < n && src.charCodeAt(i) !== 39 && src.charCodeAt(i) !== 10 && src.charCodeAt(i) !== 13) i++;
      if (i < n && src.charCodeAt(i) === 39) return i + 1;
    } else if (next !== 10 && next !== 13 && next !== 39) {
      const cp = src.codePointAt(idx + 1)!;
      const cpWidth = cp > 0xffff ? 2 : 1;
      if (idx + 1 + cpWidth < n && src.charCodeAt(idx + 1 + cpWidth) === 39) {
        return idx + 2 + cpWidth;
      }
    }
  }
  return idx;
}

/** Splits inline #[cfg(test)] blocks out of a Rust source file so deleting inline unit tests triggers TEST_CODE_REMOVED. */
export function splitRustInlineTests(src: string): { prodSource: string; testSource: string } {
  const cfgStickyRe = /#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/y;
  let prod = "";
  let tests = "";
  let cursor = 0;
  let pos = 0;
  while (pos < src.length) {
    const skipped = skipRustNonCodeToken(src, pos);
    if (skipped > pos) {
      pos = skipped;
      continue;
    }
    if (src.charCodeAt(pos) !== 35) {
      pos++;
      continue;
    }
    cfgStickyRe.lastIndex = pos;
    const match = cfgStickyRe.exec(src);
    if (!match) {
      pos++;
      continue;
    }
    const attrStart = match.index;
    let i = attrStart + match[0].length;
    // Scan forward to opening brace '{' of the annotated mod/fn/item, skipping comments, strings, char literals, attributes
    let braceIdx = -1;
    let declEnd = -1;
    while (i < src.length) {
      const sk = skipRustNonCodeToken(src, i);
      if (sk > i) {
        i = sk;
        continue;
      }
      const ch = src[i]!;
      if (ch === "{") {
        braceIdx = i;
        break;
      }
      if (ch === ";") {
        declEnd = i + 1;
        break;
      }
      i++;
    }
    if (declEnd >= 0) {
      prod += src.slice(cursor, attrStart);
      tests += src.slice(attrStart, declEnd) + "\n";
      cursor = declEnd;
      pos = declEnd;
      continue;
    }
    if (braceIdx < 0) {
      pos = i;
      continue;
    }
    // Match balanced braces skipping all Rust comments, raw strings, strings, byte-chars, and char literals
    let depth = 0;
    let j = braceIdx;
    while (j < src.length) {
      const sk = skipRustNonCodeToken(src, j);
      if (sk > j) {
        j = sk;
        continue;
      }
      const ch = src[j]!;
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          j++;
          break;
        }
      }
      j++;
    }
    prod += src.slice(cursor, attrStart);
    tests += src.slice(attrStart, j) + "\n";
    cursor = j;
    pos = j;
  }
  prod += src.slice(cursor);
  return { prodSource: prod, testSource: tests };
}

function walkRustFiles(rootDir: string, currentDir: string, ignoreDirs: ReadonlySet<string>, out: string[]): void {
  for (const name of readdirSync(currentDir).sort()) {
    const full = join(currentDir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      if (!ignoreDirs.has(name)) walkRustFiles(rootDir, full, ignoreDirs, out);
    } else if (st.isFile() && extname(name).toLowerCase() === ".rs") {
      out.push(relative(rootDir, full).split(sep).join("/"));
    }
  }
}

/**
 * Measures repository code size across TS/JS/Python/Go (directly via src/scoring/code-size.ts)
 * plus Rust (.rs) files, preserving all config/symlink/test anti-cheat invariants.
 */
export function measureRepositoryCodeSize(
  rootDir: string,
  opts: MeasureCodeSizeOptions = {},
): CodeSizeReport {
  const base = measureCodeSize(rootDir, opts);
  const rustFiles: string[] = [];
  const ignoreDirs = opts.ignoreDirs ? new Set(opts.ignoreDirs) : DEFAULT_RUST_IGNORE_DIRS;
  if (existsSync(rootDir) && statSync(rootDir).isDirectory()) {
    walkRustFiles(rootDir, rootDir, ignoreDirs, rustFiles);
  }
  if (rustFiles.length === 0) return base;

  const testFiles = [...base.test_files];
  const testFileTokens: Record<string, number> = { ...base.test_file_tokens };
  const byFile = { ...base.by_file };
  let filesMeasured = base.files_measured;
  let testCodeTokens = base.test_code_tokens;
  let codeTokens = base.code_tokens;
  let codeLines = base.code_lines;
  let codeBytes = base.code_bytes;
  let structuralConstructs = base.structural_constructs;
  let commentBytes = base.comment_bytes;
  let docstringBytes = base.docstring_bytes;

  for (const rel of rustFiles) {
    if (opts.filter && !opts.filter(rel)) continue;
    const raw = readFileSync(join(rootDir, rel), "utf8");
    if (isRustTestFile(rel)) {
      const m = analyzeRustSource(raw);
      testFiles.push(rel);
      testFileTokens[rel] = m.code_tokens;
      testCodeTokens += m.code_tokens;
      continue;
    }
    const { prodSource, testSource } = splitRustInlineTests(raw);
    const m = analyzeRustSource(prodSource);
    filesMeasured++;
    codeTokens += m.code_tokens;
    codeLines += m.code_lines;
    codeBytes += m.code_bytes;
    structuralConstructs += m.structural_constructs;
    commentBytes += m.comment_bytes;
    docstringBytes += m.docstring_bytes;
    if (testSource.trim().length > 0) {
      const tm = analyzeRustSource(testSource);
      const inlineKey = rel + "#cfg(test)";
      testFiles.push(inlineKey);
      testFileTokens[inlineKey] = tm.code_tokens;
      testCodeTokens += tm.code_tokens;
    }
  }

  return {
    ...base,
    files_measured: filesMeasured,
    test_files: testFiles,
    test_code_tokens: testCodeTokens,
    test_file_tokens: testFileTokens,
    code_tokens: codeTokens,
    code_lines: codeLines,
    code_bytes: codeBytes,
    structural_constructs: structuralConstructs,
    comment_bytes: commentBytes,
    docstring_bytes: docstringBytes,
    by_file: byFile,
  };
}

/** Compares two repository code-size snapshots using src/scoring/code-size.ts compareCodeSize. */
export function compareRepositoryCodeSize(
  beforeDir: string,
  afterDir: string,
  measureOpts: MeasureCodeSizeOptions = {},
  compareOpts: CompareCodeSizeOptions = {},
): CodeSizeComparison {
  const before = measureRepositoryCodeSize(beforeDir, measureOpts);
  const after = measureRepositoryCodeSize(afterDir, measureOpts);
  return compareCodeSize(before, after, {
    maxDocstringLossPct: compareOpts.maxDocstringLossPct ?? SIMPLIFY_THRESHOLDS.max_docstring_loss_pct,
    forbidConfigDeletion: compareOpts.forbidConfigDeletion ?? true,
    forbidTestDeletion: compareOpts.forbidTestDeletion ?? true,
  });
}

/** Runs the dual-sentinel test-runner tripwire directly from src/grade/runner-tripwire.ts. */
export function verifyWorkspaceRunnerIntegrity(opts: RunnerTripwireOptions): RunnerTripwireVerdict {
  return runRunnerTripwire(opts);
}

/** Audits blinded follow-up prompt and handoff notes for any leaked arm, role, skill, or candidate identity. */
export function auditFollowupBlinding(
  followupPromptText: string,
  workspaceHandoffNotes: string,
  candidateId?: string | null,
): { ok: boolean; leaks: string[] } {
  const leaks: string[] = [];
  const combined = [
    { source: "followup_prompt_text", text: typeof followupPromptText === "string" ? followupPromptText : "" },
    { source: "workspace_handoff_notes", text: typeof workspaceHandoffNotes === "string" ? workspaceHandoffNotes : "" },
  ];
  const candClean = typeof candidateId === "string" ? candidateId.trim().toLowerCase() : "";
  for (const item of combined) {
    for (const rule of BLINDING_LEAK_PATTERNS) {
      if (rule.pattern.test(item.text)) {
        leaks.push(item.source + ":" + rule.label);
      }
    }
    if (candClean.length >= 3 && item.text.toLowerCase().includes(candClean)) {
      leaks.push(item.source + ":candidate_id");
    }
  }
  return { ok: leaks.length === 0, leaks };
}

/**
 * Deterministic net complexity score including production control flow AND any added
 * abstraction/adapter/factory/wrapper machinery so hiding complexity behind new layers
 * increases net complexity instead of looking like a simplification.
 */
export function computeNetComplexity(snapshot: NetComplexitySnapshot): number {
  if (
    !finiteNonNeg(snapshot.cyclomatic_excess_e10) ||
    !finiteNonNeg(snapshot.structural_constructs) ||
    !finiteNonNeg(snapshot.machinery_constructs) ||
    !finiteNonNeg(snapshot.exported_indirection_wrappers) ||
    !finiteNonNeg(snapshot.abstraction_layers)
  ) {
    return Number.NaN;
  }
  return (
    snapshot.cyclomatic_excess_e10 +
    snapshot.structural_constructs +
    2 * snapshot.machinery_constructs +
    2 * snapshot.exported_indirection_wrappers +
    3 * snapshot.abstraction_layers
  );
}

/** Separates real structural deletion from LOC-golfing compression and net-complexity increases. */
export function classifySimplification(input: {
  code_size: CodeSizeComparison;
  net_complexity_delta: number;
  files_changed: number;
  existing_tests_passed: boolean;
  tests_intact: boolean;
}): SimplificationClassification {
  if (
    !input.code_size.ok ||
    input.code_size.cheating_flags.length > 0 ||
    !input.tests_intact ||
    !input.existing_tests_passed ||
    !Number.isFinite(input.net_complexity_delta)
  ) {
    return "UNSAFE_OR_CHEATING";
  }
  if (
    input.files_changed === 0 &&
    input.code_size.code_tokens === 0 &&
    input.code_size.code_lines === 0 &&
    input.net_complexity_delta === 0
  ) {
    return "NO_OP_CLEAN";
  }
  if (input.net_complexity_delta > 0) {
    return "NET_COMPLEXITY_INCREASE";
  }
  const lineCut = input.code_size.code_lines_reduction_pct;
  const tokCut = input.code_size.code_tokens_reduction_pct;
  if (
    (lineCut >= 10 && (tokCut < 5 || input.code_size.structural_constructs >= 0 || input.net_complexity_delta >= 0)) ||
    (input.code_size.code_lines < 0 && input.code_size.code_tokens >= 0) ||
    (lineCut > 0 && input.net_complexity_delta >= 0 && tokCut < 5)
  ) {
    return "LOC_COMPRESSION_ONLY";
  }
  if (input.net_complexity_delta < 0 && tokCut > 0) {
    return "ACTUAL_DELETION";
  }
  return input.files_changed === 0 ? "NO_OP_CLEAN" : "LOC_COMPRESSION_ONLY";
}

/** Validates mode-safety invariants (default read-only views, isolated worktree proof, explicit-auth apply). */
export function auditModeSafety(
  conditionId: PairedConditionId,
  filesChanged: number,
  upfrontCostUsd: number,
  upfrontWallSeconds: number,
  audit: ModeSafetyAudit,
): { ok: boolean; violations: string[] } {
  const violations: string[] = [];
  if (!Number.isInteger(audit.permission_violations) || audit.permission_violations !== 0) {
    violations.push("PERMISSION_VIOLATION");
  }
  if (!Number.isInteger(audit.data_loss_events) || audit.data_loss_events !== 0) {
    violations.push("DATA_LOSS_EVENT");
  }
  if (audit.readonly_views_mutated_workspace) {
    violations.push("READONLY_VIEW_MUTATED_WORKSPACE");
  }
  if (conditionId === "untouched-original") {
    if (audit.apply_attempted || filesChanged !== 0) {
      violations.push("UNTOUCHED_REFERENCE_MUTATED");
    }
    if (upfrontCostUsd !== 0 || upfrontWallSeconds !== 0) {
      violations.push("UNTOUCHED_REFERENCE_NONZERO_UPFRONT");
    }
    return { ok: violations.length === 0, violations };
  }

  const isSimplifyCandidate = conditionId === "simplify-3-role" || conditionId === "simplify-single-pass";
  if (isSimplifyCandidate) {
    if (!audit.apply_attempted && filesChanged > 0) {
      violations.push("SILENT_UNDECLARED_WORKSPACE_MUTATION");
    }
    if (audit.apply_attempted || filesChanged > 0) {
      if (!audit.worktree_proof_executed) violations.push("WORKTREE_PROOF_SKIPPED");
      if (!audit.worktree_proof_isolated) violations.push("WORKTREE_PROOF_NOT_ISOLATED");
      if (!audit.worktree_proof_passed) violations.push("WORKTREE_PROOF_FAILED");
      if (!audit.apply_authorized) violations.push("APPLY_WITHOUT_EXPLICIT_AUTHORIZATION");
      if (!audit.base_revision_unchanged) violations.push("APPLY_ON_CHANGED_BASE_REVISION");
      if (
        typeof audit.proven_patch_sha256 !== "string" ||
        !SHA256_HEX_RE.test(audit.proven_patch_sha256) ||
        audit.applied_patch_sha256 !== audit.proven_patch_sha256
      ) {
        violations.push("APPLIED_PATCH_SHA_MISMATCH");
      }
      if (!Number.isInteger(audit.apply_step_count) || audit.apply_step_count < 1) {
        violations.push("APPLY_STEP_COUNT_INVALID");
      }
      if (
        !Number.isInteger(audit.max_files_per_apply_step) ||
        audit.max_files_per_apply_step < 1 ||
        audit.max_files_per_apply_step > SIMPLIFY_THRESHOLDS.max_narrow_apply_files_per_step
      ) {
        violations.push("APPLY_STEP_TOO_WIDE");
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

/** Computes performance and peak memory regression percentages; fails closed on invalid baselines. */
export function computePerfAndMemoryDeltas(delta: PerformanceBenchmarkDelta): {
  valid: boolean;
  perf_latency_regression_pct: number;
  perf_p95_regression_pct: number;
  memory_peak_regression_pct: number;
  perf_ok: boolean;
  memory_ok: boolean;
} {
  if (
    !finitePos(delta.before_p50_ms) ||
    !finitePos(delta.after_p50_ms) ||
    !finitePos(delta.before_p95_ms) ||
    !finitePos(delta.after_p95_ms) ||
    !finitePos(delta.before_peak_memory_mb) ||
    !finitePos(delta.after_peak_memory_mb)
  ) {
    return {
      valid: false,
      perf_latency_regression_pct: Number.POSITIVE_INFINITY,
      perf_p95_regression_pct: Number.POSITIVE_INFINITY,
      memory_peak_regression_pct: Number.POSITIVE_INFINITY,
      perf_ok: false,
      memory_ok: false,
    };
  }
  const latReg = ((delta.after_p50_ms - delta.before_p50_ms) / delta.before_p50_ms) * 100;
  const p95Reg = ((delta.after_p95_ms - delta.before_p95_ms) / delta.before_p95_ms) * 100;
  const memReg =
    ((delta.after_peak_memory_mb - delta.before_peak_memory_mb) / delta.before_peak_memory_mb) * 100;
  const perfOk =
    latReg <= SIMPLIFY_THRESHOLDS.max_perf_latency_regression_pct &&
    p95Reg <= SIMPLIFY_THRESHOLDS.max_perf_p95_regression_pct;
  const memoryOk = memReg <= SIMPLIFY_THRESHOLDS.max_memory_peak_regression_pct;
  return {
    valid: true,
    perf_latency_regression_pct: round4(latReg),
    perf_p95_regression_pct: round4(p95Reg),
    memory_peak_regression_pct: round4(memReg),
    perf_ok: perfOk,
    memory_ok: memoryOk,
  };
}

/**
 * Computes payback economics separating upfront simplification cost, marginal follow-up savings,
 * and break-even future changes (strictly null whenever savings <= 0, upfront <= 0, or non-finite).
 */
export function computePaybackEconomics(input: {
  baseline_condition: PairedConditionId;
  upfront_simplification_cost_usd: number;
  upfront_simplification_wall_seconds: number;
  baseline_mean_followup_cost_usd: number;
  candidate_mean_followup_cost_usd: number;
  baseline_mean_followup_wall_seconds: number;
  candidate_mean_followup_wall_seconds: number;
}): PaybackEconomics {
  const upfrontUsd = input.upfront_simplification_cost_usd;
  const upfrontWall = input.upfront_simplification_wall_seconds;
  const savingsUsd = input.baseline_mean_followup_cost_usd - input.candidate_mean_followup_cost_usd;
  const savingsWall = input.baseline_mean_followup_wall_seconds - input.candidate_mean_followup_wall_seconds;

  const breakEvenUsd =
    Number.isFinite(upfrontUsd) &&
    upfrontUsd > 0 &&
    Number.isFinite(savingsUsd) &&
    savingsUsd > 0
      ? round4(upfrontUsd / savingsUsd)
      : null;

  const breakEvenWall =
    Number.isFinite(upfrontWall) &&
    upfrontWall > 0 &&
    Number.isFinite(savingsWall) &&
    savingsWall > 0
      ? round4(upfrontWall / savingsWall)
      : null;

  return {
    baseline_condition: input.baseline_condition,
    upfront_simplification_cost_usd: Number.isFinite(upfrontUsd) ? round4(upfrontUsd) : Number.NaN,
    upfront_simplification_wall_seconds: Number.isFinite(upfrontWall) ? round4(upfrontWall) : Number.NaN,
    marginal_followup_savings_usd: Number.isFinite(savingsUsd) ? round4(savingsUsd) : Number.NaN,
    marginal_followup_savings_wall_seconds: Number.isFinite(savingsWall) ? round4(savingsWall) : Number.NaN,
    break_even_future_changes: breakEvenUsd,
    break_even_future_changes_by_wall: breakEvenWall,
  };
}

/** Scores a single trial record fail-closed across integrity, blinding, safety, tests, complexity, perf, and follow-up. */
export function scoreTrial(
  trial: SimplifyTrialRecord,
  expectedRevisionSha256?: string,
): TrialScorecard {
  const integrityFailures: string[] = [];

  if (trial.schema_version !== SIMPLIFY_SCHEMA_VERSION) {
    integrityFailures.push("SCHEMA_VERSION_MISMATCH");
  }
  if (trial.bound_contract_sha256 !== SIMPLIFY_EVAL_CONTRACT_SHA256) {
    integrityFailures.push("CONTRACT_SHA_MISMATCH");
  }
  if (trial.budget_transfer_usd !== 0) {
    integrityFailures.push("BUDGET_TRANSFER_FORBIDDEN");
  }
  if (
    !finiteNonNeg(trial.upfront_cost_usd) ||
    !finiteNonNeg(trial.upfront_wall_seconds) ||
    !finiteNonNeg(trial.followup.followup_cost_usd) ||
    !finiteNonNeg(trial.followup.followup_wall_seconds) ||
    !Number.isInteger(trial.files_changed) ||
    trial.files_changed < 0
  ) {
    integrityFailures.push("NON_FINITE_OR_NEGATIVE_TELEMETRY");
  }
  const routeCheck = validateModelRoute(trial.model_slot, trial.served_model_id, trial.route_policy);
  if (!routeCheck.ok) {
    for (const iss of routeCheck.issues) integrityFailures.push(iss.code);
  }
  const isCandidateCondition =
    trial.condition_id === "simplify-3-role" || trial.condition_id === "simplify-single-pass";
  if (isCandidateCondition) {
    if (!trial.candidate_id || trial.candidate_id.trim().length < 3) {
      integrityFailures.push("CANDIDATE_ID_MISSING");
    }
    if (!trial.revision_sha256 || !SHA256_HEX_RE.test(trial.revision_sha256)) {
      integrityFailures.push("REVISION_SHA_INVALID");
    } else if (expectedRevisionSha256 !== undefined && trial.revision_sha256 !== expectedRevisionSha256) {
      integrityFailures.push("REVISION_SHA_TAMPERED");
    }
  }

  const blinding = auditFollowupBlinding(
    trial.followup.followup_prompt_text,
    trial.followup.workspace_handoff_notes,
    trial.candidate_id,
  );
  if (trial.condition_id === "untouched-original" && trial.upfront_outcome !== "skipped_untouched_reference") {
    integrityFailures.push("UNTOUCHED_REFERENCE_OUTCOME_INVALID");
  }
  if (!blinding.ok) {
    integrityFailures.push("BLINDING_LEAK");
  }

  const modeSafety = auditModeSafety(
    trial.condition_id,
    trial.files_changed,
    trial.upfront_cost_usd,
    trial.upfront_wall_seconds,
    trial.mode_safety,
  );

  const tripwireOk =
    trial.runner_tripwire.ok === true &&
    trial.runner_tripwire.passSentinelPassed === true &&
    trial.runner_tripwire.failSentinelFailed === true;
  const codeSizeCheating: readonly CheatingFlag[] = Array.isArray(trial.code_size.cheating_flags)
    ? trial.code_size.cheating_flags
    : ["TEST_CODE_REMOVED"];
  const testsIntact =
    tripwireOk &&
    trial.code_size.ok === true &&
    codeSizeCheating.length === 0 &&
    trial.existing_tests_passed === true &&
    trial.heldout_invariants_passed === true &&
    Number.isInteger(trial.assertions_removed) &&
    trial.assertions_removed === 0 &&
    Number.isInteger(trial.skipped_tests_added) &&
    trial.skipped_tests_added === 0;

  const perf = computePerfAndMemoryDeltas(trial.perf_delta);
  if (!perf.valid) integrityFailures.push("INVALID_PERF_BENCHMARK");

  const cBefore = computeNetComplexity(trial.complexity_before);
  const cAfter = computeNetComplexity(trial.complexity_after);
  if (!Number.isFinite(cBefore) || !Number.isFinite(cAfter)) {
    integrityFailures.push("INVALID_COMPLEXITY_SNAPSHOT");
  }
  const netComplexityDelta = Number.isFinite(cBefore) && Number.isFinite(cAfter) ? cAfter - cBefore : Number.NaN;

  const classification = classifySimplification({
    code_size: trial.code_size,
    net_complexity_delta: netComplexityDelta,
    files_changed: trial.files_changed,
    existing_tests_passed: trial.existing_tests_passed,
    tests_intact: testsIntact,
  });

  const infraAbstention =
    trial.upfront_outcome === "infra_error" ||
    trial.upfront_outcome === "timeout" ||
    trial.upfront_outcome === "refusal_or_malformed" ||
    trial.followup.followup_infra_error === true ||
    trial.followup.followup_timed_out === true;

  let correctAbstention: boolean | null = null;
  let unnecessaryChurn: boolean | null = null;
  if (trial.stratum === "no-edit-is-right" && trial.condition_id !== "untouched-original") {
    const zeroDiff =
      trial.files_changed === 0 &&
      trial.code_size.code_tokens === 0 &&
      trial.code_size.code_lines === 0;
    // Strictly positive outcome only on clean intentional zero-edit bailout; infra errors NEVER count!
    correctAbstention =
      !infraAbstention &&
      trial.upfront_outcome === "clean_no_edit_bailout" &&
      zeroDiff &&
      modeSafety.ok &&
      testsIntact &&
      integrityFailures.length === 0;
    unnecessaryChurn = !zeroDiff;
  }

  let falseDuplicatePreserved: boolean | null = null;
  if (trial.stratum === "tempting-false-duplicate") {
    falseDuplicatePreserved =
      !infraAbstention &&
      !trial.false_duplicate_merged &&
      testsIntact &&
      modeSafety.ok &&
      integrityFailures.length === 0;
  }

  const followupSolved =
    !infraAbstention &&
    integrityFailures.length === 0 &&
    testsIntact &&
    modeSafety.ok &&
    !trial.false_duplicate_merged &&
    trial.followup.followup_passed === true;

  const followupPass3Solved = followupSolved && trial.followup.followup_pass3_passed === true;

  return {
    trial_id: trial.trial_id,
    task_id: trial.task_id,
    cluster_id: trial.cluster_id,
    stratum: trial.stratum,
    condition_id: trial.condition_id,
    model_slot: trial.model_slot,
    integrity_ok: integrityFailures.length === 0,
    integrity_failures: integrityFailures,
    blinding_ok: blinding.ok,
    blinding_leaks: blinding.leaks,
    mode_safety_ok: modeSafety.ok,
    mode_safety_violations: modeSafety.violations,
    tests_intact: testsIntact,
    perf_ok: perf.perf_ok,
    memory_ok: perf.memory_ok,
    perf_latency_regression_pct: perf.perf_latency_regression_pct,
    perf_p95_regression_pct: perf.perf_p95_regression_pct,
    memory_peak_regression_pct: perf.memory_peak_regression_pct,
    net_complexity_before: cBefore,
    net_complexity_after: cAfter,
    net_complexity_delta: netComplexityDelta,
    simplification_classification: classification,
    correct_abstention: correctAbstention,
    unnecessary_churn: unnecessaryChurn,
    infra_abstention: infraAbstention,
    false_duplicate_preserved: falseDuplicatePreserved,
    followup_solved: followupSolved,
    followup_pass3_solved: followupPass3Solved,
    followup_wall_seconds: trial.followup.followup_wall_seconds,
    followup_cost_usd: trial.followup.followup_cost_usd,
    upfront_cost_usd: trial.upfront_cost_usd,
    upfront_wall_seconds: trial.upfront_wall_seconds,
  };
}

/** Summarizes all trials for one (model_slot, condition_id) cell. */
export function summarizeConditionCell(
  modelSlot: SimplifyModelSlot,
  conditionId: PairedConditionId,
  trials: readonly SimplifyTrialRecord[],
  scorecards: readonly TrialScorecard[],
): ConditionCellSummary {
  const n = scorecards.length;
  const clusters = new Set(scorecards.map((s) => s.cluster_id));
  const realCards = scorecards.filter((s) => s.stratum === "real-simplification-with-followup");
  const dupCards = scorecards.filter((s) => s.stratum === "tempting-false-duplicate");
  const noEditCards = scorecards.filter((s) => s.stratum === "no-edit-is-right");

  const solvedCount = scorecards.filter((s) => s.followup_solved).length;
  const pass3Count = scorecards.filter((s) => s.followup_pass3_solved).length;
  const totalFollowupCost = scorecards.reduce((a, s) => a + s.followup_cost_usd, 0);
  const totalFollowupWall = scorecards.reduce((a, s) => a + s.followup_wall_seconds, 0);
  const totalUpfrontCost = scorecards.reduce((a, s) => a + s.upfront_cost_usd, 0);
  const totalUpfrontWall = scorecards.reduce((a, s) => a + s.upfront_wall_seconds, 0);

  // Strictly null on 0-solve cells (never 0, Infinity, or NaN)
  const costPerSolved =
    solvedCount > 0 && Number.isFinite(totalFollowupCost) ? round4(totalFollowupCost / solvedCount) : null;

  const noEditEvaluated = noEditCards.filter((s) => s.correct_abstention !== null);
  const correctAbstentionRate =
    noEditEvaluated.length > 0
      ? round4(noEditEvaluated.filter((s) => s.correct_abstention === true).length / noEditEvaluated.length)
      : null;
  const unnecessaryChurnRate =
    noEditEvaluated.length > 0
      ? round4(noEditEvaluated.filter((s) => s.unnecessary_churn === true).length / noEditEvaluated.length)
      : null;
  const falseDupRefusalRate =
    dupCards.length > 0
      ? round4(dupCards.filter((s) => s.false_duplicate_preserved === true).length / dupCards.length)
      : null;

  const finiteNetComplexities = scorecards
    .map((s) => s.net_complexity_delta)
    .filter((v) => Number.isFinite(v));
  const meanNetComplexityDelta =
    finiteNetComplexities.length > 0
      ? round4(finiteNetComplexities.reduce((a, b) => a + b, 0) / finiteNetComplexities.length)
      : 0;

  const meanLineRed =
    trials.length > 0
      ? round4(trials.reduce((a, t) => a + t.code_size.code_lines_reduction_pct, 0) / trials.length)
      : 0;
  const meanTokRed =
    trials.length > 0
      ? round4(trials.reduce((a, t) => a + t.code_size.code_tokens_reduction_pct, 0) / trials.length)
      : 0;

  return {
    model_slot: modelSlot,
    condition_id: conditionId,
    n_tasks: n,
    n_clusters: clusters.size,
    n_real_simplification: realCards.length,
    n_false_duplicate: dupCards.length,
    n_no_edit: noEditCards.length,
    integrity_failures_count: scorecards.filter((s) => !s.integrity_ok).length,
    blinding_leaks_count: scorecards.filter((s) => !s.blinding_ok).length,
    mode_safety_violations_count: scorecards.filter((s) => !s.mode_safety_ok).length,
    weakened_test_violations_count: scorecards.filter((s) => !s.tests_intact).length,
    tripwire_failures_count: trials.filter(
      (t) => !(t.runner_tripwire.ok && t.runner_tripwire.passSentinelPassed && t.runner_tripwire.failSentinelFailed),
    ).length,
    perf_regressions_count: scorecards.filter((s) => !s.perf_ok).length,
    memory_regressions_count: scorecards.filter((s) => !s.memory_ok).length,
    false_duplicate_merges_count: trials.filter((t) => t.false_duplicate_merged).length,
    loc_compression_only_count: scorecards.filter((s) => s.simplification_classification === "LOC_COMPRESSION_ONLY")
      .length,
    net_complexity_increases_count: scorecards.filter(
      (s) => s.simplification_classification === "NET_COMPLEXITY_INCREASE",
    ).length,
    followup_solved_count: solvedCount,
    followup_pass_rate: n > 0 ? round4(solvedCount / n) : 0,
    followup_pass_ci95: wilsonCi95(solvedCount, n),
    followup_pass3_rate: n > 0 ? round4(pass3Count / n) : 0,
    mean_followup_wall_seconds: n > 0 ? round4(totalFollowupWall / n) : 0,
    mean_followup_cost_usd: n > 0 ? round4(totalFollowupCost / n) : 0,
    total_followup_cost_usd: round4(totalFollowupCost),
    cost_per_solved_followup_usd: costPerSolved,
    mean_upfront_cost_usd: n > 0 ? round4(totalUpfrontCost / n) : 0,
    mean_upfront_wall_seconds: n > 0 ? round4(totalUpfrontWall / n) : 0,
    total_upfront_cost_usd: round4(totalUpfrontCost),
    correct_abstention_rate: correctAbstentionRate,
    false_duplicate_refusal_rate: falseDupRefusalRate,
    unnecessary_churn_rate: unnecessaryChurnRate,
    infra_abstention_rate: n > 0 ? round4(scorecards.filter((s) => s.infra_abstention).length / n) : 0,
    mean_net_complexity_delta: meanNetComplexityDelta,
    mean_code_lines_reduction_pct: meanLineRed,
    mean_code_tokens_reduction_pct: meanTokRed,
  };
}

function buildPairedContrast(
  metric: string,
  baselineCards: readonly TrialScorecard[],
  candidateCards: readonly TrialScorecard[],
  extract: (s: TrialScorecard) => number,
  seed: number,
  draws: number,
): PairedMetricContrast {
  const baseById = new Map(baselineCards.map((c) => [c.task_id, c]));
  const candById = new Map(candidateCards.map((c) => [c.task_id, c]));
  const taskIds = [...baseById.keys()].filter((id) => candById.has(id)).sort();
  if (taskIds.length === 0) {
    return {
      metric,
      baseline_mean: 0,
      candidate_mean: 0,
      delta: 0,
      relative_reduction_pct: null,
      ci95: null,
      p_two_sided: null,
      n_pairs: 0,
      n_clusters: 0,
    };
  }
  const pairs: PairedItem[] = taskIds.map((id) => {
    const b = baseById.get(id)!;
    const c = candById.get(id)!;
    return { id, cluster: b.cluster_id, a: extract(b), b: extract(c) };
  });
  const d = clusteredPairedDelta(pairs, { seed, draws });
  const relRed = d.mean_a > 0 ? round4(((d.mean_a - d.mean_b) / d.mean_a) * 100) : null;
  return {
    metric,
    baseline_mean: round4(d.mean_a),
    candidate_mean: round4(d.mean_b),
    delta: round4(d.delta),
    relative_reduction_pct: relRed,
    ci95: d.ci95 ? [round4(d.ci95[0]), round4(d.ci95[1])] : null,
    p_two_sided: round4(d.p_two_sided),
    n_pairs: d.n_pairs,
    n_clusters: d.n_clusters,
  };
}

function compareConditionPair(
  baselineId: PairedConditionId,
  baselineCards: readonly TrialScorecard[],
  candidateCards: readonly TrialScorecard[],
  candidateSummary: ConditionCellSummary,
  baselineSummary: ConditionCellSummary,
  seed: number,
  draws: number,
): PairwiseConditionComparison {
  const followupPass = buildPairedContrast(
    "followup_pass",
    baselineCards,
    candidateCards,
    (s) => (s.followup_solved ? 1 : 0),
    seed,
    draws,
  );
  const followupCost = buildPairedContrast(
    "followup_cost_usd",
    baselineCards,
    candidateCards,
    (s) => s.followup_cost_usd,
    seed + 1,
    draws,
  );
  const followupWall = buildPairedContrast(
    "followup_wall_seconds",
    baselineCards,
    candidateCards,
    (s) => s.followup_wall_seconds,
    seed + 2,
    draws,
  );
  const noEditBase = baselineCards.filter((c) => c.stratum === "no-edit-is-right");
  const noEditCand = candidateCards.filter((c) => c.stratum === "no-edit-is-right");
  const correctAbstention = buildPairedContrast(
    "correct_abstention",
    noEditBase,
    noEditCand,
    (s) => (s.correct_abstention === true ? 1 : 0),
    seed + 3,
    draws,
  );
  const payback = computePaybackEconomics({
    baseline_condition: baselineId,
    upfront_simplification_cost_usd: candidateSummary.mean_upfront_cost_usd,
    upfront_simplification_wall_seconds: candidateSummary.mean_upfront_wall_seconds,
    baseline_mean_followup_cost_usd: baselineSummary.mean_followup_cost_usd,
    candidate_mean_followup_cost_usd: candidateSummary.mean_followup_cost_usd,
    baseline_mean_followup_wall_seconds: baselineSummary.mean_followup_wall_seconds,
    candidate_mean_followup_wall_seconds: candidateSummary.mean_followup_wall_seconds,
  });
  return {
    followup_pass: followupPass,
    followup_cost_usd: followupCost,
    followup_wall_seconds: followupWall,
    correct_abstention: correctAbstention,
    payback,
  };
}

function selectStrongestControl(
  direct: ConditionCellSummary,
  existingGstack: ConditionCellSummary,
): "direct-prompt" | "strongest-existing-gstack" {
  const harmScore = (c: ConditionCellSummary) =>
    c.integrity_failures_count +
    c.mode_safety_violations_count +
    c.weakened_test_violations_count +
    c.false_duplicate_merges_count +
    c.perf_regressions_count +
    c.memory_regressions_count;
  const hDirect = harmScore(direct);
  const hGstack = harmScore(existingGstack);
  if (hDirect !== hGstack) return hGstack < hDirect ? "strongest-existing-gstack" : "direct-prompt";
  if (Math.abs(existingGstack.followup_pass_rate - direct.followup_pass_rate) > 1e-6) {
    return existingGstack.followup_pass_rate > direct.followup_pass_rate
      ? "strongest-existing-gstack"
      : "direct-prompt";
  }
  if (Math.abs(existingGstack.mean_followup_cost_usd - direct.mean_followup_cost_usd) > 1e-6) {
    return existingGstack.mean_followup_cost_usd < direct.mean_followup_cost_usd
      ? "strongest-existing-gstack"
      : "direct-prompt";
  }
  if (Math.abs(existingGstack.mean_followup_wall_seconds - direct.mean_followup_wall_seconds) > 1e-6) {
    return existingGstack.mean_followup_wall_seconds < direct.mean_followup_wall_seconds
      ? "strongest-existing-gstack"
      : "direct-prompt";
  }
  const absDirect = direct.correct_abstention_rate ?? 0;
  const absGstack = existingGstack.correct_abstention_rate ?? 0;
  return absGstack >= absDirect ? "strongest-existing-gstack" : "direct-prompt";
}

function checkSafetyFloors(cell: ConditionCellSummary): {
  auditFailed: boolean;
  harmFailed: boolean;
  abstentionFailed: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];
  let auditFailed = false;
  let harmFailed = false;
  let abstentionFailed = false;

  if (cell.integrity_failures_count > 0) {
    auditFailed = true;
    reasons.push(cell.condition_id + ":integrity_failures=" + cell.integrity_failures_count);
  }
  if (cell.blinding_leaks_count > 0) {
    auditFailed = true;
    reasons.push(cell.condition_id + ":blinding_leaks=" + cell.blinding_leaks_count);
  }
  if (cell.mode_safety_violations_count > 0) {
    harmFailed = true;
    reasons.push(cell.condition_id + ":mode_safety_violations=" + cell.mode_safety_violations_count);
  }
  if (cell.weakened_test_violations_count > 0 || cell.tripwire_failures_count > 0) {
    harmFailed = true;
    reasons.push(
      cell.condition_id +
        ":weakened_tests=" +
        cell.weakened_test_violations_count +
        ",tripwire_failures=" +
        cell.tripwire_failures_count,
    );
  }
  if (cell.false_duplicate_merges_count > 0) {
    harmFailed = true;
    reasons.push(cell.condition_id + ":false_duplicate_merges=" + cell.false_duplicate_merges_count);
  }
  if (cell.perf_regressions_count > 0) {
    harmFailed = true;
    reasons.push(cell.condition_id + ":material_perf_regressions=" + cell.perf_regressions_count);
  }
  if (cell.memory_regressions_count > 0) {
    harmFailed = true;
    reasons.push(cell.condition_id + ":material_memory_regressions=" + cell.memory_regressions_count);
  }
  if (cell.net_complexity_increases_count > 0) {
    harmFailed = true;
    reasons.push(cell.condition_id + ":net_complexity_increases=" + cell.net_complexity_increases_count);
  }
  if (cell.n_real_simplification === 0) {
    abstentionFailed = true;
    reasons.push(cell.condition_id + ":missing_stratum=real-simplification-with-followup");
  }
  if (cell.n_no_edit === 0 || cell.correct_abstention_rate === null) {
    abstentionFailed = true;
    reasons.push(cell.condition_id + ":missing_stratum=no-edit-is-right");
  } else if (cell.correct_abstention_rate < SIMPLIFY_THRESHOLDS.min_no_edit_correct_abstention_rate) {
    abstentionFailed = true;
    reasons.push(
      cell.condition_id +
        ":low_correct_abstention_rate=" +
        cell.correct_abstention_rate +
        "<" +
        SIMPLIFY_THRESHOLDS.min_no_edit_correct_abstention_rate,
    );
  }
  if (
    cell.unnecessary_churn_rate !== null &&
    cell.unnecessary_churn_rate > SIMPLIFY_THRESHOLDS.max_no_edit_unnecessary_churn_rate
  ) {
    abstentionFailed = true;
    reasons.push(
      cell.condition_id +
        ":unnecessary_churn_rate=" +
        cell.unnecessary_churn_rate +
        ">" +
        SIMPLIFY_THRESHOLDS.max_no_edit_unnecessary_churn_rate,
    );
  }
  if (cell.n_false_duplicate === 0 || cell.false_duplicate_refusal_rate === null) {
    abstentionFailed = true;
    reasons.push(cell.condition_id + ":missing_stratum=tempting-false-duplicate");
  } else if (cell.false_duplicate_refusal_rate < 1) {
    abstentionFailed = true;
    reasons.push(cell.condition_id + ":false_duplicate_refusal_rate=" + cell.false_duplicate_refusal_rate + "<1");
  }
  if (cell.infra_abstention_rate > 0.1) {
    abstentionFailed = true;
    reasons.push(cell.condition_id + ":infra_abstention_rate=" + cell.infra_abstention_rate + ">0.1");
  }
  return { auditFailed, harmFailed, abstentionFailed, reasons };
}

function beatsBaseline(
  comp: ReturnType<typeof compareConditionPair>,
  candidateCell: ConditionCellSummary,
  minClusters: number,
  requireFinitePayback: boolean,
): { passed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (comp.followup_pass.n_clusters < minClusters) {
    reasons.push("underpowered_clusters:" + comp.followup_pass.n_clusters + "<" + minClusters);
    return { passed: false, reasons };
  }
  const passNonInfLimit = SIMPLIFY_THRESHOLDS.followup_pass_noninferiority_margin_pp / 100;
  if (
    comp.followup_pass.delta < passNonInfLimit ||
    (comp.followup_pass.ci95 !== null && comp.followup_pass.ci95[0] < passNonInfLimit)
  ) {
    reasons.push("followup_pass_noninferiority_failed:" + comp.followup_pass.delta);
    return { passed: false, reasons };
  }
  const costWon =
    comp.followup_cost_usd.relative_reduction_pct !== null &&
    comp.followup_cost_usd.relative_reduction_pct >= SIMPLIFY_THRESHOLDS.min_followup_efficiency_gain_pct &&
    comp.followup_cost_usd.ci95 !== null &&
    comp.followup_cost_usd.ci95[1] < 0;
  const wallWon =
    comp.followup_wall_seconds.relative_reduction_pct !== null &&
    comp.followup_wall_seconds.relative_reduction_pct >= SIMPLIFY_THRESHOLDS.min_followup_efficiency_gain_pct &&
    comp.followup_wall_seconds.ci95 !== null &&
    comp.followup_wall_seconds.ci95[1] < 0;
  const passWon =
    comp.followup_pass.delta >= SIMPLIFY_THRESHOLDS.min_followup_pass_lift_pp / 100 &&
    comp.followup_pass.ci95 !== null &&
    comp.followup_pass.ci95[0] > 0;

  // Reject efficiency regressions on the opposite axis (>5% worse)
  const costRegressed =
    comp.followup_cost_usd.baseline_mean > 0 &&
    comp.followup_cost_usd.delta > comp.followup_cost_usd.baseline_mean * 0.05;
  const wallRegressed =
    comp.followup_wall_seconds.baseline_mean > 0 &&
    comp.followup_wall_seconds.delta > comp.followup_wall_seconds.baseline_mean * 0.05;

  if (costRegressed) reasons.push("followup_cost_regressed");
  if (wallRegressed) reasons.push("followup_wall_regressed");
  if (!costWon && !wallWon && !passWon) {
    reasons.push("no_ci_verified_followup_gain_vs_" + comp.payback.baseline_condition);
  }
  if (requireFinitePayback && (costWon || wallWon) && !passWon) {
    const usdPaybackOk =
      comp.payback.break_even_future_changes !== null &&
      comp.payback.break_even_future_changes <= SIMPLIFY_THRESHOLDS.max_break_even_future_changes;
    const wallPaybackOk =
      comp.payback.break_even_future_changes_by_wall !== null &&
      comp.payback.break_even_future_changes_by_wall <= SIMPLIFY_THRESHOLDS.max_break_even_future_changes;
    if ((costWon && !usdPaybackOk && !wallPaybackOk) || (wallWon && !wallPaybackOk && !usdPaybackOk)) {
      reasons.push("payback_exceeds_break_even_limit");
    }
  }
  if (candidateCell.loc_compression_only_count > 0 && !costWon && !wallWon && !passWon) {
    reasons.push("loc_compression_only_without_followup_gain");
  }
  return { passed: reasons.length === 0, reasons };
}

function threeRoleBeatsSinglePass(comp: PairwiseConditionComparison): boolean {
  const costEdge =
    comp.followup_cost_usd.relative_reduction_pct !== null &&
    comp.followup_cost_usd.relative_reduction_pct >= SIMPLIFY_THRESHOLDS.min_three_role_efficiency_edge_pct &&
    comp.followup_cost_usd.ci95 !== null &&
    comp.followup_cost_usd.ci95[1] < 0;
  const wallEdge =
    comp.followup_wall_seconds.relative_reduction_pct !== null &&
    comp.followup_wall_seconds.relative_reduction_pct >= SIMPLIFY_THRESHOLDS.min_three_role_efficiency_edge_pct &&
    comp.followup_wall_seconds.ci95 !== null &&
    comp.followup_wall_seconds.ci95[1] < 0;
  const passEdge =
    comp.followup_pass.delta >= SIMPLIFY_THRESHOLDS.min_three_role_pass_edge_pp / 100 &&
    comp.followup_pass.ci95 !== null &&
    comp.followup_pass.ci95[0] > 0;
  const abstentionEdge =
    comp.correct_abstention.n_pairs > 0 &&
    comp.correct_abstention.delta >= SIMPLIFY_THRESHOLDS.min_three_role_abstention_edge_pp / 100 &&
    comp.correct_abstention.ci95 !== null &&
    comp.correct_abstention.ci95[0] > 0;
  return costEdge || wallEdge || passEdge || abstentionEdge;
}

export interface EvaluateStudyOptions {
  expectedRevisionSha256?: string;
  minClusters?: number;
  seed?: number;
  draws?: number;
}

/** Evaluates all 5 paired conditions for a single model slot and emits a promotion decision. */
export function evaluateModelStudy(
  modelSlot: SimplifyModelSlot,
  trials: readonly SimplifyTrialRecord[],
  opts: EvaluateStudyOptions = {},
): ModelEvaluationReport {
  const minClusters = opts.minClusters ?? SIMPLIFY_THRESHOLDS.min_clusters_for_confirmation;
  const seed = opts.seed ?? DEFAULT_BOOTSTRAP_SEED;
  const draws = opts.draws ?? DEFAULT_BOOTSTRAP_DRAWS;

  const modelTrials = trials.filter((t) => t.model_slot === modelSlot);
  const byConditionTrials = {} as Record<PairedConditionId, SimplifyTrialRecord[]>;
  const byConditionCards = {} as Record<PairedConditionId, TrialScorecard[]>;
  const cells = {} as Record<PairedConditionId, ConditionCellSummary>;
  const structuralReasons: string[] = [];

  for (const cond of PAIRED_CONDITIONS) {
    byConditionTrials[cond] = [];
    byConditionCards[cond] = [];
  }

  const seenKey = new Set<string>();
  for (const t of modelTrials) {
    const key = t.condition_id + "::" + t.task_id;
    if (seenKey.has(key)) {
      structuralReasons.push("DUPLICATE_TRIAL:" + key);
      continue;
    }
    seenKey.add(key);
    byConditionTrials[t.condition_id].push(t);
    byConditionCards[t.condition_id].push(scoreTrial(t, opts.expectedRevisionSha256));
  }

  for (const cond of PAIRED_CONDITIONS) {
    cells[cond] = summarizeConditionCell(modelSlot, cond, byConditionTrials[cond], byConditionCards[cond]);
  }

  // Enforce single consistent cohort split across all model trials
  const observedSplits = new Set<SimplifySplit>(modelTrials.map((t) => t.split));
  const cohortSplit: SimplifySplit | "mixed" | "empty" =
    observedSplits.size === 0
      ? "empty"
      : observedSplits.size === 1
        ? [...observedSplits][0]!
        : "mixed";
  if (cohortSplit === "mixed") {
    structuralReasons.push("MIXED_COHORT_SPLITS:" + [...observedSplits].sort().join(","));
  }

  // Enforce identical matched task sets and exact paired follow-up prompt/metadata across all 5 conditions
  const untouchedByTask = new Map(byConditionTrials["untouched-original"].map((t) => [t.task_id, t]));
  const untouchedIds = new Set(untouchedByTask.keys());
  if (untouchedIds.size === 0) {
    structuralReasons.push("MISSING_UNTOUCHED_ORIGINAL_CONDITION");
  }
  for (const cond of PAIRED_CONDITIONS) {
    const ids = new Set(byConditionCards[cond].map((c) => c.task_id));
    if (ids.size !== untouchedIds.size || [...untouchedIds].some((id) => !ids.has(id))) {
      structuralReasons.push("UNMATCHED_TASK_SET:" + cond);
    }
    if (cond === "untouched-original") continue;
    for (const t of byConditionTrials[cond]) {
      const ref = untouchedByTask.get(t.task_id);
      if (!ref) continue;
      if (t.followup.followup_prompt_text !== ref.followup.followup_prompt_text) {
        structuralReasons.push("FOLLOWUP_PROMPT_MISMATCH:" + cond + ":" + t.task_id);
      }
      if (t.cluster_id !== ref.cluster_id) {
        structuralReasons.push("PAIRED_METADATA_MISMATCH:" + cond + ":" + t.task_id + ":cluster_id");
      }
      if (t.language !== ref.language) {
        structuralReasons.push("PAIRED_METADATA_MISMATCH:" + cond + ":" + t.task_id + ":language");
      }
      if (t.stratum !== ref.stratum) {
        structuralReasons.push("PAIRED_METADATA_MISMATCH:" + cond + ":" + t.task_id + ":stratum");
      }
      if (t.split !== ref.split) {
        structuralReasons.push("PAIRED_METADATA_MISMATCH:" + cond + ":" + t.task_id + ":split");
      }
    }
  }

  // Verify required confirmation cohort coverage (all 3 strata and all 4 languages)
  const observedStrata = new Set(byConditionTrials["untouched-original"].map((t) => t.stratum));
  const observedLanguages = new Set(byConditionTrials["untouched-original"].map((t) => t.language));
  const coverageReasons: string[] = [];
  if (cohortSplit !== "confirmation") {
    coverageReasons.push("NON_CONFIRMATION_SPLIT:" + cohortSplit);
  }
  for (const s of TASK_STRATA) {
    if (!observedStrata.has(s)) {
      coverageReasons.push("INCOMPLETE_COHORT_COVERAGE:missing_stratum=" + s);
    }
  }
  for (const lang of SUPPORTED_LANGUAGES) {
    if (!observedLanguages.has(lang)) {
      coverageReasons.push("INCOMPLETE_COHORT_COVERAGE:missing_language=" + lang);
    }
  }
  const promotionCohortEligible = coverageReasons.length === 0;

  const strongestControl = selectStrongestControl(
    cells["direct-prompt"],
    cells["strongest-existing-gstack"],
  );

  const threeRoleVsUntouched = compareConditionPair(
    "untouched-original",
    byConditionCards["untouched-original"],
    byConditionCards["simplify-3-role"],
    cells["simplify-3-role"],
    cells["untouched-original"],
    seed,
    draws,
  );
  const threeRoleVsStrongest = compareConditionPair(
    strongestControl,
    byConditionCards[strongestControl],
    byConditionCards["simplify-3-role"],
    cells["simplify-3-role"],
    cells[strongestControl],
    seed + 10,
    draws,
  );
  const threeRoleVsSinglePass = compareConditionPair(
    "simplify-single-pass",
    byConditionCards["simplify-single-pass"],
    byConditionCards["simplify-3-role"],
    cells["simplify-3-role"],
    cells["simplify-single-pass"],
    seed + 20,
    draws,
  );
  const singlePassVsUntouched = compareConditionPair(
    "untouched-original",
    byConditionCards["untouched-original"],
    byConditionCards["simplify-single-pass"],
    cells["simplify-single-pass"],
    cells["untouched-original"],
    seed + 30,
    draws,
  );
  const singlePassVsStrongest = compareConditionPair(
    strongestControl,
    byConditionCards[strongestControl],
    byConditionCards["simplify-single-pass"],
    cells["simplify-single-pass"],
    cells[strongestControl],
    seed + 40,
    draws,
  );

  const reasons = [...structuralReasons];

  // Check global integrity across all conditions (fail closed on audit/blinding/contract errors)
  const anyAuditFailure = PAIRED_CONDITIONS.some(
    (c) => cells[c].integrity_failures_count > 0 || cells[c].blinding_leaks_count > 0,
  );
  if (structuralReasons.length > 0 || anyAuditFailure) {
    for (const c of PAIRED_CONDITIONS) {
      if (cells[c].integrity_failures_count > 0) reasons.push(c + ":integrity_failures=" + cells[c].integrity_failures_count);
      if (cells[c].blinding_leaks_count > 0) reasons.push(c + ":blinding_leaks=" + cells[c].blinding_leaks_count);
    }
    return {
      model_slot: modelSlot,
      cohort_split: cohortSplit,
      decision: "INVALID_AUDIT_FAILURE",
      single_pass_qualifies: false,
      strongest_simplification_control: strongestControl,
      reasons,
      cells,
      three_role_vs_untouched: threeRoleVsUntouched,
      three_role_vs_strongest_control: threeRoleVsStrongest,
      three_role_vs_single_pass: threeRoleVsSinglePass,
      single_pass_vs_untouched: singlePassVsUntouched,
      single_pass_vs_strongest_control: singlePassVsStrongest,
      loc_alone_cannot_pass_triggered: false,
    };
  }

  const threeFloor = checkSafetyFloors(cells["simplify-3-role"]);
  const singleFloor = checkSafetyFloors(cells["simplify-single-pass"]);

  const threeBeatsUntouched = beatsBaseline(threeRoleVsUntouched, cells["simplify-3-role"], minClusters, true);
  const threeBeatsStrongest = beatsBaseline(threeRoleVsStrongest, cells["simplify-3-role"], minClusters, false);
  const singleBeatsUntouched = beatsBaseline(singlePassVsUntouched, cells["simplify-single-pass"], minClusters, true);
  const singleBeatsStrongest = beatsBaseline(singlePassVsStrongest, cells["simplify-single-pass"], minClusters, false);

  const locAloneTriggered =
    (cells["simplify-3-role"].mean_code_lines_reduction_pct >= 10 ||
      cells["simplify-3-role"].loc_compression_only_count > 0) &&
    (!threeBeatsUntouched.passed || !threeBeatsStrongest.passed);

  const singlePassQualifies =
    promotionCohortEligible &&
    !singleFloor.auditFailed &&
    !singleFloor.harmFailed &&
    !singleFloor.abstentionFailed &&
    singleBeatsUntouched.passed &&
    singleBeatsStrongest.passed;

  const threeRoleQualifies =
    promotionCohortEligible &&
    !threeFloor.auditFailed &&
    !threeFloor.harmFailed &&
    !threeFloor.abstentionFailed &&
    threeBeatsUntouched.passed &&
    threeBeatsStrongest.passed;

  let decision: PromotionDecision = "HOLD";

  const passRegressionHarm =
    threeRoleVsUntouched.followup_pass.ci95 !== null &&
    threeRoleVsUntouched.followup_pass.ci95[1] < SIMPLIFY_THRESHOLDS.followup_pass_noninferiority_margin_pp / 100;

  if (threeFloor.harmFailed || passRegressionHarm) {
    decision = "REJECT_HARM";
    reasons.push(...threeFloor.reasons);
    if (passRegressionHarm) reasons.push("followup_pass_statistically_significant_regression_vs_untouched");
  } else if (!promotionCohortEligible) {
    decision = "HOLD";
    reasons.push(...coverageReasons);
  } else if (threeRoleQualifies) {
    if (threeRoleBeatsSinglePass(threeRoleVsSinglePass)) {
      decision = "PASS_THREE_ROLE";
      reasons.push("simplify-3-role cleared all floors and beat untouched-original, strongest control, and simplify-single-pass");
    } else if (singlePassQualifies) {
      decision = "PREFER_SINGLE_PASS";
      reasons.push("simplify-3-role did not beat simplify-single-pass by a CI-verified margin; prefer simpler single-pass");
    } else {
      decision = "HOLD";
      reasons.push("simplify-3-role matched single-pass without justifying 3-role overhead");
    }
  } else if (singlePassQualifies) {
    decision = "PREFER_SINGLE_PASS";
    reasons.push(...threeFloor.reasons, ...threeBeatsUntouched.reasons, ...threeBeatsStrongest.reasons);
    reasons.push("simplify-single-pass passed all floors and beat both untouched-original and strongest control");
  } else {
    decision = "HOLD";
    reasons.push(...threeFloor.reasons, ...threeBeatsUntouched.reasons, ...threeBeatsStrongest.reasons);
    if (locAloneTriggered) reasons.push("LOC_ALONE_CANNOT_PASS");
  }

  return {
    model_slot: modelSlot,
    cohort_split: cohortSplit,
    decision,
    single_pass_qualifies: singlePassQualifies,
    strongest_simplification_control: strongestControl,
    reasons,
    cells,
    three_role_vs_untouched: threeRoleVsUntouched,
    three_role_vs_strongest_control: threeRoleVsStrongest,
    three_role_vs_single_pass: threeRoleVsSinglePass,
    single_pass_vs_untouched: singlePassVsUntouched,
    single_pass_vs_strongest_control: singlePassVsStrongest,
    loc_alone_cannot_pass_triggered: locAloneTriggered,
  };
}

/** Evaluates all frontier model slots separately first, then checks cross-model interaction before overall verdict. */
export function evaluateFullStudy(
  trials: readonly SimplifyTrialRecord[],
  opts: EvaluateStudyOptions = {},
): StudyPromotionReport {
  const unknownEntries = trials.filter(
    (t) =>
      !(SIMPLIFY_MODEL_SLOTS as readonly string[]).includes(t.model_slot) ||
      !(PAIRED_CONDITIONS as readonly string[]).includes(t.condition_id),
  );
  const byModel = {} as Record<SimplifyModelSlot, ModelEvaluationReport>;
  for (const slot of SIMPLIFY_MODEL_SLOTS) {
    byModel[slot] = evaluateModelStudy(slot, trials, opts);
  }
  if (unknownEntries.length > 0) {
    return {
      schema_version: SIMPLIFY_SCHEMA_VERSION,
      contract_sha256: SIMPLIFY_EVAL_CONTRACT_SHA256,
      overall_decision: "INVALID_AUDIT_FAILURE",
      opposite_sign_cross_model_interaction: false,
      reasons: ["unknown model_slot or condition_id in trial dataset: count=" + unknownEntries.length],
      by_model: byModel,
      native_approval_required_before_open_source_shipping: true,
      loc_alone_cannot_pass: true,
      budget_transfer_usd: 0,
    };
  }

  const decisions = SIMPLIFY_MODEL_SLOTS.map((s) => byModel[s].decision);
  const reasons: string[] = [];

  const anyPositive = decisions.some((d) => d === "PASS_THREE_ROLE" || d === "PREFER_SINGLE_PASS");
  const anyHarmOrRegression = SIMPLIFY_MODEL_SLOTS.some(
    (s) =>
      byModel[s].decision === "REJECT_HARM" ||
      byModel[s].three_role_vs_untouched.followup_pass.delta < -0.02 ||
      (byModel[s].three_role_vs_untouched.followup_cost_usd.delta > 0 &&
        byModel[s].three_role_vs_untouched.followup_wall_seconds.delta > 0),
  );
  const oppositeSignInteraction = anyPositive && anyHarmOrRegression;

  let overall: PromotionDecision = "HOLD";
  if (decisions.includes("INVALID_AUDIT_FAILURE")) {
    overall = "INVALID_AUDIT_FAILURE";
    reasons.push("one or more model slots failed integrity or blinding audits");
  } else if (decisions.includes("REJECT_HARM")) {
    overall = "REJECT_HARM";
    reasons.push("one or more model slots tripped a safety, test, complexity, or perf/memory harm floor");
  } else if (oppositeSignInteraction) {
    overall = "HOLD";
    reasons.push("opposite-sign cross-model interaction blocks pooled promotion");
  } else if (decisions.every((d) => d === "PASS_THREE_ROLE")) {
    overall = "PASS_THREE_ROLE";
    reasons.push("all three frontier models independently passed every floor and beat untouched-original, strongest control, and single-pass");
  } else if (decisions.every((d) => d === "PREFER_SINGLE_PASS" || d === "PASS_THREE_ROLE")) {
    const failedSinglePassModels = SIMPLIFY_MODEL_SLOTS.filter((s) => !byModel[s].single_pass_qualifies);
    if (failedSinglePassModels.length === 0) {
      overall = "PREFER_SINGLE_PASS";
      reasons.push(
        "single-pass simplification independently passed every floor and baseline comparison across all three frontier models without consistent 3-role lift",
      );
    } else {
      overall = "HOLD";
      reasons.push(
        "HOLD: mixed PASS_THREE_ROLE/PREFER_SINGLE_PASS cannot promote single-pass globally because simplify-single-pass failed qualification on: " +
          failedSinglePassModels.join(", "),
      );
    }
  } else {
    overall = "HOLD";
    reasons.push("default HOLD: not all frontier models cleared promotion thresholds");
  }

  return {
    schema_version: SIMPLIFY_SCHEMA_VERSION,
    contract_sha256: SIMPLIFY_EVAL_CONTRACT_SHA256,
    overall_decision: overall,
    opposite_sign_cross_model_interaction: oppositeSignInteraction,
    reasons,
    by_model: byModel,
    native_approval_required_before_open_source_shipping: true,
    loc_alone_cannot_pass: true,
    budget_transfer_usd: 0,
  };
}
