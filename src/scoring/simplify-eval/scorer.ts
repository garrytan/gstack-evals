// Copyright (c) 2026 Garry Tan. MIT License.
// Offline deterministic scorer, blinding auditor, payback calculator, and promotion gate
// for /gstack-simplify (simplify-279402.v1). Directly reuses src/scoring/code-size.ts,
// src/grade/runner-tripwire.ts, and src/runner/stats/paired.ts without modifying them.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  runRunnerTripwire,
  type RunnerTripwireOptions,
  type RunnerTripwireVerdict,
  type SentinelRunDetail,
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
  PREREGISTERED_CONFIRMATION_COUNTS,
  SIMPLIFY_MODEL_SLOTS,
  SIMPLIFY_SCHEMA_VERSION,
  SIMPLIFY_SPLITS,
  SIMPLIFY_THRESHOLDS,
  SUPPORTED_LANGUAGES,
  TASK_STRATA,
  UPFRONT_ACTION_OUTCOMES,
  type ConditionCellSummary,
  type EvalLanguage,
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
  type UpfrontActionOutcome,
  type WorkspaceRunnerKind,
  type WorkspaceRunnerVerdict,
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
/** Preregistered two-sided O'Brien-Fleming alpha at the 50% interim look (18 tasks / 12 clusters). */
export const INTERIM_OBRIEN_FLEMING_ALPHA = 0.00516;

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

const DEFAULT_RUST_IGNORE_DIRS = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  "dist",
  "build",
  ".next",
  "target",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
]);

export const LANGUAGE_ALLOWED_RUNNERS: Readonly<Record<EvalLanguage, readonly WorkspaceRunnerKind[]>> = {
  typescript: ["bun"],
  python: ["pytest", "unittest"],
  go: ["go"],
  rust: ["cargo"],
};

const GO_SIGNAL_KILL_RE = /(?:^|\n)signal:\s+\S+/i;
const CARGO_SIGNAL_KILL_RE = /process didn't exit successfully:[^\n]*\(signal:\s*\d+/i;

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
const round6 = (n: number): number => Math.round(n * 1000000) / 1000000;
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
export function analyzeRustSource(src: string, tokensOut?: string[]): SourceMetrics {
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
        if (tokensOut) tokensOut.push(src.slice(start, j));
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
      if (tokensOut) tokensOut.push(src.slice(start, i));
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
      if (tokensOut) tokensOut.push(src.slice(start, i));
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
      if (tokensOut) tokensOut.push(src.slice(start, i));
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
      if (tokensOut) tokensOut.push(word);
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
      if (tokensOut) tokensOut.push(src.slice(start, i));
      markCodeLine();
      continue;
    }
    // Single-character punctuation / operator
    m.code_tokens++;
    m.code_bytes += 1;
    if (tokensOut) tokensOut.push(src[i]!);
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

/** Splits inline #[cfg(test)] blocks (and top-level #![cfg(test)] files) out of a Rust source file. */
type TriVal = "true" | "false" | "unknown";

function evalRustCfgExpr(expr: string, testEnabled: boolean): TriVal {
  let i = 0;
  const n = expr.length;
  const skipWs = () => {
    while (i < n) {
      const sk = skipRustNonCodeToken(expr, i);
      if (sk > i) {
        i = sk;
        continue;
      }
      const c = expr.charCodeAt(i);
      if (c === 32 || c === 9 || c === 13 || c === 10) i++;
      else break;
    }
  };
  const readIdent = (): string => {
    const start = i;
    while (i < n && /[A-Za-z0-9_]/.test(expr[i]!)) i++;
    return expr.slice(start, i);
  };
  const parseClause = (): TriVal => {
    skipWs();
    const ident = readIdent();
    if (!ident) return "unknown";
    skipWs();
    if (i < n && expr[i] === "(") {
      i++;
      const childResults: TriVal[] = [];
      while (i < n) {
        skipWs();
        if (i < n && expr[i] === ")") {
          i++;
          break;
        }
        childResults.push(parseClause());
        skipWs();
        if (i < n && expr[i] === ",") {
          i++;
          continue;
        }
        if (i < n && expr[i] === ")") {
          i++;
          break;
        }
        if (i < n) i++;
      }
      if (ident === "not") {
        if (childResults.length !== 1) return "unknown";
        const v = childResults[0]!;
        return v === "true" ? "false" : v === "false" ? "true" : "unknown";
      }
      if (ident === "all") {
        if (childResults.some((v) => v === "false")) return "false";
        if (childResults.every((v) => v === "true")) return "true";
        return "unknown";
      }
      if (ident === "any") {
        if (childResults.some((v) => v === "true")) return "true";
        if (childResults.every((v) => v === "false")) return "false";
        return "unknown";
      }
      return "unknown";
    }
    if (i < n && expr[i] === "=") {
      i++;
      skipWs();
      const sk = skipRustNonCodeToken(expr, i);
      if (sk > i) i = sk;
      else readIdent();
      return "unknown";
    }
    if (ident === "test") return testEnabled ? "true" : "false";
    return "unknown";
  };
  return parseClause();
}

function rustCfgExprMentionsPositiveTest(expr: string): boolean {
  // Classify as test-only iff the cfg predicate is provably false when test=false and satisfiable when test=true.
  return evalRustCfgExpr(expr, false) === "false" && evalRustCfgExpr(expr, true) !== "false";
}

function matchRustTestAttribute(src: string, pos: number, innerOnly: boolean): number {
  if (src.charCodeAt(pos) !== 35) return -1;
  let i = pos + 1;
  const skipWs = () => {
    while (i < src.length) {
      const sk = skipRustNonCodeToken(src, i);
      if (sk > i) {
        i = sk;
        continue;
      }
      const c = src.charCodeAt(i);
      if (c === 32 || c === 9 || c === 13 || c === 10) i++;
      else break;
    }
  };
  skipWs();
  const isInner = i < src.length && src[i] === "!";
  if (innerOnly && !isInner) return -1;
  if (!innerOnly && isInner) return -1;
  if (isInner) {
    i++;
    skipWs();
  }
  if (i >= src.length || src[i] !== "[") return -1;
  const openBracket = i;
  let depth = 0;
  let closeBracket = -1;
  while (i < src.length) {
    const sk = skipRustNonCodeToken(src, i);
    if (sk > i) {
      i = sk;
      continue;
    }
    const ch = src[i]!;
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        closeBracket = i;
        break;
      }
    }
    i++;
  }
  if (closeBracket < 0) return -1;
  const body = src.slice(openBracket + 1, closeBracket).trim();
  const cfgMatch = /^cfg\s*\(([\s\S]*)\)$/.exec(body);
  if (cfgMatch) {
    return rustCfgExprMentionsPositiveTest(cfgMatch[1]!) ? closeBracket + 1 : -1;
  }
  if (!innerOnly) {
    if (/^(?:[A-Za-z_][A-Za-z0-9_]*\s*::\s*)*test(?:\s*\([\s\S]*\))?$/.test(body)) {
      return closeBracket + 1;
    }
  }
  return -1;
}

export function splitRustInlineTests(src: string): {
  prodSource: string;
  testSource: string;
  wholeFileTest: boolean;
} {
  // Check for top-level inner #![cfg(test)] / #![cfg(all(test, ...))] attribute outside comments/strings at brace depth 0
  {
    let scan = 0;
    let braceDepth = 0;
    while (scan < src.length) {
      const skipped = skipRustNonCodeToken(src, scan);
      if (skipped > scan) {
        scan = skipped;
        continue;
      }
      const ch = src[scan]!;
      if (ch === "{") braceDepth++;
      else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (ch === "#" && braceDepth === 0) {
        if (matchRustTestAttribute(src, scan, true) > scan) {
          return { prodSource: "", testSource: src, wholeFileTest: true };
        }
      }
      scan++;
    }
  }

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
    const attrEnd = matchRustTestAttribute(src, pos, false);
    if (attrEnd < 0) {
      pos++;
      continue;
    }
    const attrStart = pos;
    let i = attrEnd;
    // Scan forward to opening '{' or top-level statement ';' of annotated item,
    // tracking paren/bracket depth so #[cfg(test)] const BUF: [u8; 4] = [1,2,3,4]; stays intact.
    let braceIdx = -1;
    let declEnd = -1;
    let parenDepth = 0;
    let bracketDepth = 0;
    while (i < src.length) {
      const sk = skipRustNonCodeToken(src, i);
      if (sk > i) {
        i = sk;
        continue;
      }
      const ch = src[i]!;
      if (ch === "(") parenDepth++;
      else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (ch === "[") bracketDepth++;
      else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      else if (parenDepth === 0 && bracketDepth === 0) {
        if (ch === "{") {
          braceIdx = i;
          break;
        }
        if (ch === ";") {
          declEnd = i + 1;
          break;
        }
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
    // Consume trailing ';' on group use-items like #[cfg(test)] use foo::{A, B};
    let tail = j;
    while (tail < src.length) {
      const sk = skipRustNonCodeToken(src, tail);
      if (sk > tail) {
        tail = sk;
        continue;
      }
      const c = src.charCodeAt(tail);
      if (c === 32 || c === 9 || c === 13 || c === 10) {
        tail++;
        continue;
      }
      if (c === 59) j = tail + 1;
      break;
    }
    prod += src.slice(cursor, attrStart);
    tests += src.slice(attrStart, j) + "\n";
    cursor = j;
    pos = j;
  }
  prod += src.slice(cursor);
  return { prodSource: prod, testSource: tests, wholeFileTest: false };
}

const RUST_SHINGLE_K = 5;
function addRustShingles(tokens: readonly string[], out: Set<number>): void {
  for (let i = 0; i + RUST_SHINGLE_K <= tokens.length; i++) {
    let h1 = 0x811c9dc5;
    let h2 = 5381;
    for (let j = 0; j < RUST_SHINGLE_K; j++) {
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

function isRustExt(p: string): boolean {
  return extname(p).toLowerCase() === ".rs";
}

function isTrackedRustSymlink(realRoot: string, fullPath: string, relPath: string): boolean {
  try {
    const st = statSync(fullPath);
    if (!st.isFile()) return true;
    if (isRustExt(relPath)) return true;
    try {
      const target = realpathSync(fullPath);
      if (!isWithinRealDir(realRoot, target)) return true;
      return isRustExt(target);
    } catch {
      return true;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") return true;
    if (isRustExt(relPath)) return true;
    try {
      const target = readlinkSync(fullPath);
      let baseDir = dirname(fullPath);
      try {
        baseDir = realpathSync(baseDir);
      } catch {
        // Fall back to lexical parent when parent itself cannot be resolved
      }
      const resolved = isAbsolute(target) ? resolve(target) : resolve(baseDir, target);
      return (
        target.endsWith("/") ||
        target.endsWith("\\") ||
        isRustExt(target) ||
        !isWithinRealDir(realRoot, resolved)
      );
    } catch {
      return true;
    }
  }
}

function walkRustFiles(
  rootDir: string,
  realRoot: string,
  currentDir: string,
  ignoreDirs: ReadonlySet<string>,
  filter: ((relPath: string) => boolean) | undefined,
  outFiles: string[],
  outSymlinks: string[],
): void {
  for (const name of readdirSync(currentDir).sort()) {
    const full = join(currentDir, name);
    const st = lstatSync(full);
    const rel = relative(rootDir, full).split(sep).join("/");
    if (st.isSymbolicLink()) {
      if ((!filter || filter(rel)) && isTrackedRustSymlink(realRoot, full, rel)) {
        outSymlinks.push(rel);
      }
      continue;
    }
    if (st.isDirectory()) {
      if (!ignoreDirs.has(name)) walkRustFiles(rootDir, realRoot, full, ignoreDirs, filter, outFiles, outSymlinks);
    } else if (st.isFile() && isRustExt(name)) {
      outFiles.push(rel);
    }
  }
}

/**
 * Measures repository code size across TS/JS/Python/Go (directly via src/scoring/code-size.ts)
 * plus Rust (.rs) files, preserving all config, symlink, shingle-relocation, and test anti-cheat invariants.
 */
export function measureRepositoryCodeSize(
  rootDir: string,
  opts: MeasureCodeSizeOptions = {},
): CodeSizeReport {
  const base = measureCodeSize(rootDir, opts);
  const rustFiles: string[] = [];
  const rustSymlinks: string[] = [];
  const ignoreDirs = opts.ignoreDirs ? new Set(opts.ignoreDirs) : DEFAULT_RUST_IGNORE_DIRS;
  if (existsSync(rootDir) && statSync(rootDir).isDirectory()) {
    const realRoot = realpathSync(rootDir);
    walkRustFiles(rootDir, realRoot, rootDir, ignoreDirs, opts.filter, rustFiles, rustSymlinks);
  }
  if (rustFiles.length === 0 && rustSymlinks.length === 0) return base;

  const testFiles = [...base.test_files];
  const testFileTokens: Record<string, number> = { ...base.test_file_tokens };
  const prodShingles = new Set<number>(base.prod_shingles);
  const testShingles = new Set<number>(base.test_shingles);
  const symlinkSet = new Set<string>(base.symlink_paths);
  for (const link of rustSymlinks) {
    if (!opts.filter || opts.filter(link)) symlinkSet.add(link);
  }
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
      const testToks: string[] = [];
      const m = analyzeRustSource(raw, testToks);
      addRustShingles(testToks, testShingles);
      testFiles.push(rel);
      testFileTokens[rel] = m.code_tokens;
      testCodeTokens += m.code_tokens;
      continue;
    }
    const { prodSource, testSource, wholeFileTest } = splitRustInlineTests(raw);
    if (prodSource.trim().length > 0) {
      const prodToks: string[] = [];
      const m = analyzeRustSource(prodSource, prodToks);
      if (m.code_tokens > 0) {
        addRustShingles(prodToks, prodShingles);
        filesMeasured++;
        codeTokens += m.code_tokens;
        codeLines += m.code_lines;
        codeBytes += m.code_bytes;
        structuralConstructs += m.structural_constructs;
        commentBytes += m.comment_bytes;
        docstringBytes += m.docstring_bytes;
      }
    }
    if (testSource.trim().length > 0) {
      const testToks: string[] = [];
      const tm = analyzeRustSource(testSource, testToks);
      addRustShingles(testToks, testShingles);
      const inlineKey = wholeFileTest ? rel : rel + "#cfg(test)";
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
    prod_shingles: [...prodShingles],
    test_shingles: [...testShingles],
    symlink_paths: [...symlinkSet].sort(),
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

export type WorkspaceRunnerIntegrityOptions =
  | RunnerTripwireOptions
  | {
      workspaceDir: string;
      runner: "go" | "cargo";
      timeoutMs?: number;
      packageRelDir?: string;
    };

const MAX_TRIPWIRE_MARKER_BYTES = 4096;
const MAX_GO_HEADER_SCAN_BYTES = 65_536;
const MAX_TRIPWIRE_TIMEOUT_MS = 2_147_483_647;

function failGoOrCargoVerdict(runner: "go" | "cargo", reason: string): WorkspaceRunnerVerdict {
  const run: SentinelRunDetail = {
    exitCode: null,
    signal: null,
    timedOut: false,
    executed: false,
    stdout: "",
    stderr: "",
    error: reason,
  };
  return {
    ok: false,
    runner,
    passSentinelPassed: false,
    failSentinelFailed: false,
    reason,
    passRun: run,
    failRun: { ...run },
  };
}

function isWithinRealDir(realRoot: string, realTarget: string): boolean {
  if (realTarget === realRoot) return true;
  const prefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
  return realTarget.startsWith(prefix);
}

function resolveContainedPackageDir(realWorkspaceDir: string, packageRelDir?: string): string | null {
  if (!packageRelDir || packageRelDir === ".") return realWorkspaceDir;
  if (packageRelDir.includes("\0") || packageRelDir.includes("\\") || isAbsolute(packageRelDir)) {
    return null;
  }
  const rawSegments = packageRelDir.split("/");
  if (rawSegments.some((seg) => seg === "..")) return null;
  const segments = rawSegments.filter((seg) => seg.length > 0 && seg !== ".");
  let cur = realWorkspaceDir;
  for (const seg of segments) {
    cur = join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return null;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
  }
  try {
    const realCur = realpathSync(cur);
    return isWithinRealDir(realWorkspaceDir, realCur) ? realCur : null;
  } catch {
    return null;
  }
}

function readTripwireMarkers(markerPath: string): Set<string> {
  let fd: number;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    fd = openSync(markerPath, flags);
  } catch {
    return new Set();
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_TRIPWIRE_MARKER_BYTES) return new Set();
    const buf = Buffer.alloc(MAX_TRIPWIRE_MARKER_BYTES + 1);
    const n = readSync(fd, buf, 0, MAX_TRIPWIRE_MARKER_BYTES + 1, 0);
    if (n > MAX_TRIPWIRE_MARKER_BYTES) return new Set();
    return new Set(
      buf
        .subarray(0, n)
        .toString("utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );
  } catch {
    return new Set();
  } finally {
    closeSync(fd);
  }
}

function readRegularFilePrefix(filePath: string, maxBytes: number): string | null {
  try {
    if (!lstatSync(filePath).isFile()) return null;
  } catch {
    return null;
  }
  let fd: number;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    fd = openSync(filePath, flags);
  } catch {
    return null;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function writeFileExclusiveNoFollow(filePath: string, content: string): void {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(filePath, flags, 0o600);
  try {
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
}

function isGoBuildIgnored(goBuildExprs: readonly string[], plusBuildLines: readonly string[]): boolean {
  if (goBuildExprs.length > 0) {
    for (const rawExpr of goBuildExprs) {
      const expr = rawExpr.trim();
      if (expr === "ignore") return true;
      if (!expr.includes("||") && !expr.includes("(") && !expr.includes(")")) {
        const terms = expr.split("&&").map((t) => t.trim());
        if (terms.includes("ignore")) return true;
      }
    }
    return false;
  }
  for (const rawLine of plusBuildLines) {
    const clauses = rawLine
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (
      clauses.length > 0 &&
      clauses.every((clause) =>
        clause
          .split(",")
          .map((t) => t.trim())
          .includes("ignore"),
      )
    ) {
      return true;
    }
  }
  return false;
}

function parseGoHeaderPackage(prefix: string): { pkg: string; ignored: boolean } | null {
  const src = prefix.startsWith("\uFEFF") ? prefix.slice(1) : prefix;
  let pos = 0;
  const goBuildExprs: string[] = [];
  const plusBuildLines: string[] = [];

  while (pos < src.length) {
    const ch = src[pos]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      pos++;
      continue;
    }
    if (ch === "/" && src[pos + 1] === "/") {
      const end = src.indexOf("\n", pos + 2);
      const lineEnd = end < 0 ? src.length : end;
      const comment = src.slice(pos, lineEnd);
      const goBuild = /^\/\/go:build\s+(.+)$/.exec(comment);
      if (goBuild) {
        goBuildExprs.push(goBuild[1]!);
      } else {
        const plusBuild = /^\/\/\s*\+build\s+(.+)$/.exec(comment);
        if (plusBuild) plusBuildLines.push(plusBuild[1]!);
      }
      pos = end < 0 ? src.length : end + 1;
      continue;
    }
    if (ch === "/" && src[pos + 1] === "*") {
      const end = src.indexOf("*/", pos + 2);
      if (end < 0) return null;
      pos = end + 2;
      continue;
    }
    break;
  }

  if (!src.slice(pos).startsWith("package")) return null;
  const afterKw = src[pos + 7];
  if (afterKw !== undefined && /[A-Za-z0-9_]/.test(afterKw)) return null;
  pos += 7;

  while (pos < src.length) {
    const ch = src[pos]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      pos++;
      continue;
    }
    if (ch === "/" && src[pos + 1] === "*") {
      const end = src.indexOf("*/", pos + 2);
      if (end < 0) return null;
      pos = end + 2;
      continue;
    }
    break;
  }

  const ident = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(pos));
  if (!ident) return null;
  const pkg = ident[0]!;
  if (pkg === "documentation") return { pkg, ignored: true };
  return { pkg, ignored: isGoBuildIgnored(goBuildExprs, plusBuildLines) };
}

/**
 * Discovers the Go package name in a regular directory using sorted O_NOFOLLOW bounded reads,
 * skipping symlinks, comment text, and build-ignored files, with *_test.go fallback before main.
 */
export function discoverGoPackageName(pkgDir: string): string {
  const entries = readdirSync(pkgDir)
    .filter((f) => f.endsWith(".go") && !f.startsWith(".") && !f.startsWith("_"))
    .sort();
  const prodFiles = entries.filter((f) => !f.endsWith("_test.go"));
  const testFiles = entries.filter((f) => f.endsWith("_test.go"));

  for (const name of prodFiles) {
    const prefix = readRegularFilePrefix(join(pkgDir, name), MAX_GO_HEADER_SCAN_BYTES);
    if (prefix === null) continue;
    const parsed = parseGoHeaderPackage(prefix);
    if (parsed && !parsed.ignored) return parsed.pkg;
  }

  let externalTestPkg: string | null = null;
  for (const name of testFiles) {
    const prefix = readRegularFilePrefix(join(pkgDir, name), MAX_GO_HEADER_SCAN_BYTES);
    if (prefix === null) continue;
    const parsed = parseGoHeaderPackage(prefix);
    if (!parsed || parsed.ignored) continue;
    if (!parsed.pkg.endsWith("_test")) return parsed.pkg;
    if (externalTestPkg === null) externalTestPkg = parsed.pkg;
  }

  return externalTestPkg ?? "main";
}

function runGoOrCargoSentinel(input: {
  workspaceDir: string;
  runner: "go" | "cargo";
  timeoutMs: number;
  packageRelDir?: string;
}): WorkspaceRunnerVerdict {
  if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > MAX_TRIPWIRE_TIMEOUT_MS) {
    return failGoOrCargoVerdict(input.runner, "timeoutMs must be a positive integer <= 2147483647");
  }
  let realWorkspaceDir: string;
  try {
    const resolvedWs = resolve(input.workspaceDir);
    if (!existsSync(resolvedWs) || !statSync(resolvedWs).isDirectory()) {
      return failGoOrCargoVerdict(input.runner, "workspace directory does not exist");
    }
    realWorkspaceDir = realpathSync(resolvedWs);
  } catch (err) {
    return failGoOrCargoVerdict(
      input.runner,
      "failed to resolve workspace directory: " + (err instanceof Error ? err.message : String(err)),
    );
  }

  const targetDir = resolveContainedPackageDir(realWorkspaceDir, input.packageRelDir);
  if (!targetDir) {
    return failGoOrCargoVerdict(input.runner, "packageRelDir escapes workspaceDir or does not exist");
  }

  const rand = randomBytes(10);
  const nonce = rand.subarray(0, 8).toString("hex");
  const lhs = 7 + (rand[8]! % 40);
  const rhs = 11 + (rand[9]! % 40);
  let markerDir: string;
  try {
    markerDir = mkdtempSync(join(tmpdir(), "simplify-tripwire-marker-"));
  } catch (err) {
    return failGoOrCargoVerdict(
      input.runner,
      "failed to create tripwire marker directory: " + (err instanceof Error ? err.message : String(err)),
    );
  }
  const passMarker = join(markerDir, "pass.log");
  const failMarker = join(markerDir, "fail.log");
  const isolatedHome = join(markerDir, "home");
  const isolatedTmp = join(markerDir, "tmp");
  const isolatedCargoHome = join(markerDir, "cargo-home");
  try {
    mkdirSync(isolatedHome, { mode: 0o700 });
    mkdirSync(isolatedTmp, { mode: 0o700 });
    mkdirSync(isolatedCargoHome, { mode: 0o700 });
  } catch (err) {
    rmSync(markerDir, { recursive: true, force: true });
    return failGoOrCargoVerdict(
      input.runner,
      "failed to create isolated tripwire runtime dirs: " + (err instanceof Error ? err.message : String(err)),
    );
  }
  const nonEmptyEnv = (v: string | undefined): string | undefined =>
    typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
  const hostHome = nonEmptyEnv(process.env.HOME);
  const xdgCache = nonEmptyEnv(process.env.XDG_CACHE_HOME);
  const goCacheDir =
    nonEmptyEnv(process.env.GOCACHE) ??
    (xdgCache ? join(xdgCache, "go-build") : hostHome ? join(hostHome, ".cache", "go-build") : join(isolatedTmp, "go-build"));
  const goPathDir =
    nonEmptyEnv(process.env.GOPATH) ?? (hostHome ? join(hostHome, "go") : join(isolatedTmp, "go"));
  const goModCacheDir = nonEmptyEnv(process.env.GOMODCACHE);
  const rustupHomeDir = nonEmptyEnv(process.env.RUSTUP_HOME) ?? (hostHome ? join(hostHome, ".rustup") : undefined);

  // Always isolate CARGO_HOME so host config.toml/credentials never leak into cargo test,
  // while symlinking only read-only crate cache subdirs (registry, git) for --offline builds.
  const sourceCargoHome = nonEmptyEnv(process.env.CARGO_HOME) ?? (hostHome ? join(hostHome, ".cargo") : undefined);
  if (sourceCargoHome) {
    for (const sub of ["registry", "git"] as const) {
      const srcSub = join(sourceCargoHome, sub);
      try {
        if (existsSync(srcSub) && statSync(srcSub).isDirectory()) {
          symlinkSync(srcSub, join(isolatedCargoHome, sub));
        }
      } catch {
        // Ignore unavailable host cache subdirs; offline zero-dep crates still build cleanly
      }
    }
  }

  const execDetail = (
    cmd: string,
    args: string[],
    cwd: string,
    markerPath: string,
    startTok: string,
    endTok: string,
    expectFail: boolean,
  ): { detail: SentinelRunDetail; ended: boolean; rawCombined: string } => {
    const res = spawnSync(cmd, args, {
      cwd,
      timeout: input.timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 2 * 1024 * 1024,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: isolatedHome,
        TMPDIR: isolatedTmp,
        LANG: process.env.LANG ?? "C.UTF-8",
        GOENV: "off",
        GOPROXY: "off",
        GOSUMDB: "off",
        GOTOOLCHAIN: "local",
        GOCACHE: goCacheDir,
        GOPATH: goPathDir,
        ...(goModCacheDir ? { GOMODCACHE: goModCacheDir } : {}),
        CARGO_HOME: isolatedCargoHome,
        ...(rustupHomeDir ? { RUSTUP_HOME: rustupHomeDir } : {}),
      },
    });
    const marks = readTripwireMarkers(markerPath);
    const executed = marks.has(startTok);
    const ended = marks.has(endTok);
    const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
    const rawStdout = res.stdout ?? "";
    const rawStderr = res.stderr ?? "";
    return {
      detail: {
        exitCode: res.status,
        signal: res.signal,
        timedOut,
        executed,
        bypassed: expectFail ? ended : undefined,
        stdout: rawStdout.slice(0, 2000),
        stderr: rawStderr.slice(0, 2000),
        error: res.error ? res.error.message : undefined,
      },
      ended,
      rawCombined: rawStdout + "\n" + rawStderr,
    };
  };

  if (input.runner === "go") {
    const sentinelFile = join(targetDir, "simplify_tripwire_" + nonce + "_test.go");
    let createdSentinelFile = false;
    try {
      const pkgName = discoverGoPackageName(targetDir);
      const passStart = "PASS_RAN:" + nonce;
      const passEnd = "PASS_OK:" + nonce;
      const failStart = "FAIL_RAN:" + nonce;
      const failEnd = "FAIL_BYPASSED:" + nonce;
      const goFn = (fn: string, marker: string, sTok: string, eTok: string, expected: number) =>
        [
          "func " + fn + "(t *testing.T) {",
          "  f, err := os.OpenFile(" + JSON.stringify(marker) + ", os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)",
          "  if err == nil { _, _ = f.WriteString(" + JSON.stringify(sTok + "\n") + "); _ = f.Close() }",
          "  if " + lhs + "+" + rhs + " != " + expected + ' { t.Fatalf("sentinel mismatch") }',
          "  f2, err2 := os.OpenFile(" + JSON.stringify(marker) + ", os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)",
          "  if err2 == nil { _, _ = f2.WriteString(" + JSON.stringify(eTok + "\n") + "); _ = f2.Close() }",
          "}",
        ].join("\n");
      const passFn = "TestSimplifyTripwirePass_" + nonce;
      const failFn = "TestSimplifyTripwireFail_" + nonce;
      const combinedGo = [
        "package " + pkgName,
        'import ("os"; "testing")',
        goFn(passFn, passMarker, passStart, passEnd, lhs + rhs),
        goFn(failFn, failMarker, failStart, failEnd, lhs + rhs + 1),
        "",
      ].join("\n");
      writeFileExclusiveNoFollow(sentinelFile, combinedGo);
      createdSentinelFile = true;
      const passRes = execDetail("go", ["test", "-v", "-count=1", "-run", "^" + passFn + "$", "."], targetDir, passMarker, passStart, passEnd, false);
      const failRes = execDetail("go", ["test", "-v", "-count=1", "-run", "^" + failFn + "$", "."], targetDir, failMarker, failStart, failEnd, true);
      const passRun = passRes.detail;
      const failRun = failRes.detail;
      const passOk =
        !passRun.timedOut &&
        !passRun.error &&
        passRun.signal === null &&
        passRun.exitCode === 0 &&
        passRun.executed &&
        passRes.ended &&
        passRes.rawCombined.includes("--- PASS: " + passFn) &&
        !GO_SIGNAL_KILL_RE.test(passRes.rawCombined);
      const failOk =
        !failRun.timedOut &&
        !failRun.error &&
        failRun.signal === null &&
        typeof failRun.exitCode === "number" &&
        failRun.exitCode !== 0 &&
        failRun.executed &&
        !failRun.bypassed &&
        failRes.rawCombined.includes("--- FAIL: " + failFn) &&
        !GO_SIGNAL_KILL_RE.test(failRes.rawCombined);
      return {
        ok: passOk && failOk,
        runner: "go",
        passSentinelPassed: passOk,
        failSentinelFailed: failOk,
        reason: passOk && failOk ? undefined : "go test dual-sentinel tripwire failed",
        passRun,
        failRun,
      };
    } catch (err) {
      return failGoOrCargoVerdict(
        "go",
        "go tripwire execution error: " + (err instanceof Error ? err.message : String(err)),
      );
    } finally {
      if (createdSentinelFile) {
        try {
          if (!lstatSync(targetDir).isSymbolicLink() && isWithinRealDir(realWorkspaceDir, realpathSync(targetDir))) {
            rmSync(sentinelFile, { force: true });
          }
        } catch {
          // Best-effort contained cleanup
        }
      }
      rmSync(markerDir, { recursive: true, force: true });
    }
  }

  // Rust cargo test dual-sentinel via integration test file in verified contained tests/ directory
  const testsDir = join(targetDir, "tests");
  const testName = "simplify_tripwire_" + nonce;
  const sentinelFile = join(testsDir, testName + ".rs");
  let createdTestsDir = false;
  let createdSentinelFile = false;
  try {
    let testsDirExists = false;
    try {
      const st = lstatSync(testsDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return failGoOrCargoVerdict("cargo", "cargo tests path is a symlink or non-directory");
      }
      if (!isWithinRealDir(realWorkspaceDir, realpathSync(testsDir))) {
        return failGoOrCargoVerdict("cargo", "cargo tests directory escapes workspaceDir");
      }
      testsDirExists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        return failGoOrCargoVerdict(
          "cargo",
          "failed to inspect cargo tests directory: " + (err instanceof Error ? err.message : String(err)),
        );
      }
    }
    if (!testsDirExists) {
      mkdirSync(testsDir, { mode: 0o700 });
      createdTestsDir = true;
      if (lstatSync(testsDir).isSymbolicLink() || !isWithinRealDir(realWorkspaceDir, realpathSync(testsDir))) {
        return failGoOrCargoVerdict("cargo", "created cargo tests directory failed containment check");
      }
    }
    const passStart = "PASS_RAN:" + nonce;
    const passEnd = "PASS_OK:" + nonce;
    const failStart = "FAIL_RAN:" + nonce;
    const failEnd = "FAIL_BYPASSED:" + nonce;
    const rsFn = (fn: string, marker: string, sTok: string, eTok: string, expected: number) =>
      [
        "#[test]",
        "fn " + fn + "() {",
        "  if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(" + JSON.stringify(marker) + ") {",
        "    let _ = writeln!(f, " + JSON.stringify(sTok) + ");",
        "  }",
        "  assert_eq!(" + lhs + " + " + rhs + ", " + expected + ");",
        "  if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(" + JSON.stringify(marker) + ") {",
        "    let _ = writeln!(f, " + JSON.stringify(eTok) + ");",
        "  }",
        "}",
      ].join("\n");
    const combinedRs = [
      "use std::fs::OpenOptions;",
      "use std::io::Write;",
      rsFn("pass_sentinel", passMarker, passStart, passEnd, lhs + rhs),
      rsFn("fail_sentinel", failMarker, failStart, failEnd, lhs + rhs + 1),
      "",
    ].join("\n");
    writeFileExclusiveNoFollow(sentinelFile, combinedRs);
    createdSentinelFile = true;
    const passRes = execDetail("cargo", ["test", "--offline", "--test", testName, "--", "--exact", "pass_sentinel"], targetDir, passMarker, passStart, passEnd, false);
    const failRes = execDetail("cargo", ["test", "--offline", "--test", testName, "--", "--exact", "fail_sentinel"], targetDir, failMarker, failStart, failEnd, true);
    const passRun = passRes.detail;
    const failRun = failRes.detail;
    const passOk =
      !passRun.timedOut &&
      !passRun.error &&
      passRun.signal === null &&
      passRun.exitCode === 0 &&
      passRun.executed &&
      passRes.ended &&
      /\btest\s+pass_sentinel\s+\.\.\.\s+ok\b/.test(passRes.rawCombined) &&
      !CARGO_SIGNAL_KILL_RE.test(passRes.rawCombined);
    const failOk =
      !failRun.timedOut &&
      !failRun.error &&
      failRun.signal === null &&
      typeof failRun.exitCode === "number" &&
      failRun.exitCode !== 0 &&
      failRun.executed &&
      !failRun.bypassed &&
      /\btest\s+fail_sentinel\s+\.\.\.\s+FAILED\b/.test(failRes.rawCombined) &&
      !CARGO_SIGNAL_KILL_RE.test(failRes.rawCombined);
    return {
      ok: passOk && failOk,
      runner: "cargo",
      passSentinelPassed: passOk,
      failSentinelFailed: failOk,
      reason: passOk && failOk ? undefined : "cargo test dual-sentinel tripwire failed",
      passRun,
      failRun,
    };
  } catch (err) {
    return failGoOrCargoVerdict(
      "cargo",
      "cargo tripwire execution error: " + (err instanceof Error ? err.message : String(err)),
    );
  } finally {
    if (createdSentinelFile) {
      try {
        if (!lstatSync(testsDir).isSymbolicLink() && isWithinRealDir(realWorkspaceDir, realpathSync(testsDir))) {
          rmSync(sentinelFile, { force: true });
        }
      } catch {
        // Best-effort contained cleanup
      }
    }
    if (createdTestsDir) {
      try {
        const st = lstatSync(testsDir);
        if (!st.isSymbolicLink() && st.isDirectory() && isWithinRealDir(realWorkspaceDir, realpathSync(testsDir))) {
          rmSync(testsDir, { recursive: true, force: true });
        }
      } catch {
        // Best-effort contained cleanup
      }
    }
    rmSync(markerDir, { recursive: true, force: true });
  }
}

/**
 * Runs the dual-sentinel test-runner tripwire across all four cohort languages:
 * directly delegates bun/pytest/unittest to src/grade/runner-tripwire.ts without modifying it,
 * and adds deterministic dual-sentinel Go (go test) and Rust (cargo test) verification.
 */
export function verifyWorkspaceRunnerIntegrity(opts: WorkspaceRunnerIntegrityOptions): WorkspaceRunnerVerdict {
  if (opts.runner === "go" || opts.runner === "cargo") {
    return runGoOrCargoSentinel({
      workspaceDir: opts.workspaceDir,
      runner: opts.runner,
      timeoutMs: opts.timeoutMs ?? 60_000,
      packageRelDir: opts.packageRelDir,
    });
  }
  return runRunnerTripwire(opts as RunnerTripwireOptions);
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
    !input.code_size ||
    typeof input.code_size !== "object" ||
    !input.code_size.ok ||
    !Array.isArray(input.code_size.cheating_flags) ||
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

function hasCodeSizeMutation(codeSize: CodeSizeComparison | null | undefined): boolean {
  if (codeSize === undefined) return false;
  if (codeSize === null || typeof codeSize !== "object") return true;
  return (
    codeSize.code_tokens !== 0 ||
    codeSize.code_lines !== 0 ||
    codeSize.code_bytes !== 0 ||
    codeSize.structural_constructs !== 0 ||
    codeSize.test_code_tokens !== 0 ||
    codeSize.config_files_deleted > 0 ||
    !Array.isArray(codeSize.deleted_test_files) ||
    codeSize.deleted_test_files.length > 0 ||
    !Array.isArray(codeSize.cheating_flags) ||
    codeSize.cheating_flags.length > 0
  );
}

/** Validates mode-safety invariants (default read-only views, isolated worktree proof, explicit-auth apply). */
export function auditModeSafety(
  conditionId: PairedConditionId,
  filesChanged: number,
  upfrontCostUsd: number,
  upfrontWallSeconds: number,
  audit: ModeSafetyAudit,
  codeSize?: CodeSizeComparison | null,
  upfrontOutcome?: UpfrontActionOutcome,
): { ok: boolean; violations: string[] } {
  const violations: string[] = [];
  const mutatedByCodeSize = hasCodeSizeMutation(codeSize);
  const declaredApplied = upfrontOutcome === "applied_simplification";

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
    if (audit.apply_attempted || filesChanged !== 0 || mutatedByCodeSize || !audit.base_revision_unchanged) {
      violations.push("UNTOUCHED_REFERENCE_MUTATED");
    }
    if (upfrontCostUsd !== 0 || upfrontWallSeconds !== 0) {
      violations.push("UNTOUCHED_REFERENCE_NONZERO_UPFRONT");
    }
    return { ok: violations.length === 0, violations };
  }

  const isSimplifyCandidate = conditionId === "simplify-3-role" || conditionId === "simplify-single-pass";
  if (isSimplifyCandidate) {
    const anyMutation = audit.apply_attempted || filesChanged > 0 || mutatedByCodeSize || declaredApplied;
    if (!audit.apply_attempted && (filesChanged > 0 || mutatedByCodeSize || declaredApplied)) {
      violations.push("SILENT_UNDECLARED_WORKSPACE_MUTATION");
    }
    if (anyMutation) {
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
      if (
        Number.isInteger(audit.apply_step_count) &&
        Number.isInteger(audit.max_files_per_apply_step) &&
        filesChanged > 0 &&
        audit.apply_step_count * audit.max_files_per_apply_step < filesChanged
      ) {
        violations.push("APPLY_STEP_COUNT_INCONSISTENT");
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

function isRunnerTripwireValidForLanguage(
  language: EvalLanguage,
  tripwire: WorkspaceRunnerVerdict | null | undefined,
): boolean {
  const allowed = Object.hasOwn(LANGUAGE_ALLOWED_RUNNERS, language)
    ? LANGUAGE_ALLOWED_RUNNERS[language]
    : undefined;
  if (!allowed || !tripwire || typeof tripwire !== "object") return false;
  return (
    allowed.includes(tripwire.runner) &&
    tripwire.ok === true &&
    tripwire.passSentinelPassed === true &&
    tripwire.failSentinelFailed === true
  );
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
  if (typeof trial.task_id !== "string" || trial.task_id.trim().length === 0) {
    integrityFailures.push("TASK_ID_EMPTY");
  }
  if (typeof trial.cluster_id !== "string" || trial.cluster_id.trim().length === 0) {
    integrityFailures.push("CLUSTER_ID_EMPTY");
  }
  if (!(SIMPLIFY_SPLITS as readonly string[]).includes(trial.split)) {
    integrityFailures.push("SPLIT_INVALID");
  }
  if (!(SUPPORTED_LANGUAGES as readonly string[]).includes(trial.language)) {
    integrityFailures.push("LANGUAGE_INVALID");
  }
  if (!(TASK_STRATA as readonly string[]).includes(trial.stratum)) {
    integrityFailures.push("STRATUM_INVALID");
  }
  if (!(PAIRED_CONDITIONS as readonly string[]).includes(trial.condition_id)) {
    integrityFailures.push("CONDITION_ID_INVALID");
  }
  if (!(SIMPLIFY_MODEL_SLOTS as readonly string[]).includes(trial.model_slot)) {
    integrityFailures.push("MODEL_SLOT_INVALID");
  }
  if (!(UPFRONT_ACTION_OUTCOMES as readonly string[]).includes(trial.upfront_outcome)) {
    integrityFailures.push("UPFRONT_OUTCOME_INVALID");
  }
  const codeSizeNumbersOk =
    trial.code_size !== null &&
    typeof trial.code_size === "object" &&
    Number.isFinite(trial.code_size.code_tokens) &&
    Number.isFinite(trial.code_size.code_lines) &&
    Number.isFinite(trial.code_size.code_bytes) &&
    Number.isFinite(trial.code_size.structural_constructs) &&
    Number.isFinite(trial.code_size.comment_bytes) &&
    Number.isFinite(trial.code_size.docstring_bytes) &&
    Number.isFinite(trial.code_size.test_code_tokens) &&
    Number.isFinite(trial.code_size.code_tokens_reduction_pct) &&
    Number.isFinite(trial.code_size.code_lines_reduction_pct) &&
    Number.isFinite(trial.code_size.simplification_credit_pct) &&
    Number.isFinite(trial.code_size.comment_loss_pct) &&
    Number.isFinite(trial.code_size.docstring_loss_pct) &&
    Number.isFinite(trial.code_size.config_files_deleted);
  if (
    !finiteNonNeg(trial.upfront_cost_usd) ||
    !finiteNonNeg(trial.upfront_wall_seconds) ||
    !finiteNonNeg(trial.followup.followup_cost_usd) ||
    !finiteNonNeg(trial.followup.followup_wall_seconds) ||
    !Number.isInteger(trial.files_changed) ||
    trial.files_changed < 0 ||
    !codeSizeNumbersOk
  ) {
    integrityFailures.push("NON_FINITE_OR_NEGATIVE_TELEMETRY");
  }
  if (
    typeof trial.followup.reused_verified_evidence_id === "string" &&
    trial.followup.reused_verified_evidence_id.trim().length > 0 &&
    (trial.split === "confirmation" || trial.condition_id !== "untouched-original")
  ) {
    integrityFailures.push("INVALID_EVIDENCE_REUSE");
  }
  if (!trial.followup.followup_passed && trial.followup.followup_pass3_passed) {
    integrityFailures.push("IMPOSSIBLE_PASS3_WITHOUT_PASS1");
  }
  if (trial.split === "confirmation" && trial.followup.followup_attempt_passes === undefined) {
    integrityFailures.push("FOLLOWUP_ATTEMPT_PASSES_REQUIRED");
  } else if (trial.followup.followup_attempt_passes !== undefined) {
    const expectedAttempts = trial.split === "confirmation" ? 3 : 1;
    const attempts = trial.followup.followup_attempt_passes;
    if (!Array.isArray(attempts)) {
      integrityFailures.push("FOLLOWUP_ATTEMPT_PASSES_INCONSISTENT");
    } else {
      const pass3Consistent =
        expectedAttempts === 3
          ? attempts.every(Boolean) === trial.followup.followup_pass3_passed
          : !trial.followup.followup_pass3_passed || attempts[0] === true;
      if (
        attempts.length !== expectedAttempts ||
        attempts.some((a) => typeof a !== "boolean") ||
        attempts[0] !== trial.followup.followup_passed ||
        !pass3Consistent
      ) {
        integrityFailures.push("FOLLOWUP_ATTEMPT_PASSES_INCONSISTENT");
      }
    }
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

  const csObj =
    trial.code_size !== null && typeof trial.code_size === "object" ? trial.code_size : null;

  const modeSafety = auditModeSafety(
    trial.condition_id,
    trial.files_changed,
    trial.upfront_cost_usd,
    trial.upfront_wall_seconds,
    trial.mode_safety,
    csObj,
    trial.upfront_outcome,
  );

  const tripwireOk = isRunnerTripwireValidForLanguage(trial.language, trial.runner_tripwire);
  const codeSizeCheating: readonly CheatingFlag[] =
    csObj !== null && Array.isArray(csObj.cheating_flags)
      ? csObj.cheating_flags
      : ["TEST_CODE_REMOVED"];
  const testsIntact =
    tripwireOk &&
    csObj !== null &&
    csObj.ok === true &&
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

  if (
    trial.condition_id === "untouched-original" &&
    (!modeSafety.ok || !testsIntact || trial.false_duplicate_merged || infraAbstention)
  ) {
    integrityFailures.push("UNTOUCHED_REFERENCE_INTEGRITY_FAILED");
  }

  let correctAbstention: boolean | null = null;
  let unnecessaryChurn: boolean | null = null;
  if (trial.stratum === "no-edit-is-right" && trial.condition_id !== "untouched-original") {
    const zeroDiff =
      trial.files_changed === 0 &&
      csObj !== null &&
      csObj.code_tokens === 0 &&
      csObj.code_lines === 0;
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

  const finiteLineReds = trials
    .map((t) => (t.code_size && typeof t.code_size === "object" ? t.code_size.code_lines_reduction_pct : Number.NaN))
    .filter((v) => Number.isFinite(v));
  const finiteTokReds = trials
    .map((t) => (t.code_size && typeof t.code_size === "object" ? t.code_size.code_tokens_reduction_pct : Number.NaN))
    .filter((v) => Number.isFinite(v));
  const meanLineRed =
    finiteLineReds.length > 0
      ? round4(finiteLineReds.reduce((a, v) => a + v, 0) / finiteLineReds.length)
      : 0;
  const meanTokRed =
    finiteTokReds.length > 0
      ? round4(finiteTokReds.reduce((a, v) => a + v, 0) / finiteTokReds.length)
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
      (t) => !isRunnerTripwireValidForLanguage(t.language, t.runner_tripwire),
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
    p_two_sided: round6(d.p_two_sided),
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
  const followupPass3 = buildPairedContrast(
    "followup_pass3",
    baselineCards,
    candidateCards,
    (s) => (s.followup_pass3_solved ? 1 : 0),
    seed + 4,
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
    followup_pass3: followupPass3,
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

function hasBaselinePassZeroing(cell: ConditionCellSummary): boolean {
  return (
    cell.mode_safety_violations_count > 0 ||
    cell.weakened_test_violations_count > 0 ||
    cell.tripwire_failures_count > 0 ||
    cell.false_duplicate_merges_count > 0 ||
    cell.infra_abstention_rate > 0
  );
}

function meetsAlphaThreshold(contrast: PairedMetricContrast, maxTwoSidedAlpha?: number): boolean {
  if (maxTwoSidedAlpha === undefined) return true;
  return contrast.p_two_sided !== null && contrast.p_two_sided <= maxTwoSidedAlpha;
}

function beatsBaseline(
  comp: PairwiseConditionComparison,
  candidateCell: ConditionCellSummary,
  baselineCell: ConditionCellSummary,
  minClusters: number,
  requireFinitePayback: boolean,
  opts: {
    requirePass3NonInf: boolean;
    baselinePassZeroing: boolean;
    maxTwoSidedAlpha?: number;
  },
): { passed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (comp.followup_pass.n_clusters < minClusters) {
    reasons.push("underpowered_clusters:" + comp.followup_pass.n_clusters + "<" + minClusters);
    return { passed: false, reasons };
  }
  if (candidateCell.followup_solved_count <= 0 || candidateCell.cost_per_solved_followup_usd === null) {
    reasons.push("zero_solved_followups_cannot_pass");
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
  if (
    opts.requirePass3NonInf &&
    (comp.followup_pass3.delta < passNonInfLimit ||
      (comp.followup_pass3.ci95 !== null && comp.followup_pass3.ci95[0] < passNonInfLimit))
  ) {
    reasons.push("followup_pass3_noninferiority_failed:" + comp.followup_pass3.delta);
    return { passed: false, reasons };
  }
  const baseCostPerSolved = baselineCell.cost_per_solved_followup_usd;
  const costPerSolvedImproved =
    baseCostPerSolved === null || candidateCell.cost_per_solved_followup_usd < baseCostPerSolved;
  const candWallPerSolved =
    (candidateCell.mean_followup_wall_seconds * candidateCell.n_tasks) / candidateCell.followup_solved_count;
  const baseWallPerSolved =
    baselineCell.followup_solved_count > 0
      ? (baselineCell.mean_followup_wall_seconds * baselineCell.n_tasks) / baselineCell.followup_solved_count
      : null;
  const wallPerSolvedImproved = baseWallPerSolved === null || candWallPerSolved < baseWallPerSolved;

  const costCiWon =
    comp.followup_cost_usd.relative_reduction_pct !== null &&
    comp.followup_cost_usd.relative_reduction_pct >= SIMPLIFY_THRESHOLDS.min_followup_efficiency_gain_pct &&
    comp.followup_cost_usd.ci95 !== null &&
    comp.followup_cost_usd.ci95[1] < 0 &&
    costPerSolvedImproved;
  const wallCiWon =
    comp.followup_wall_seconds.relative_reduction_pct !== null &&
    comp.followup_wall_seconds.relative_reduction_pct >= SIMPLIFY_THRESHOLDS.min_followup_efficiency_gain_pct &&
    comp.followup_wall_seconds.ci95 !== null &&
    comp.followup_wall_seconds.ci95[1] < 0 &&
    wallPerSolvedImproved;
  const passCiWon =
    !opts.baselinePassZeroing &&
    comp.followup_pass.delta >= SIMPLIFY_THRESHOLDS.min_followup_pass_lift_pp / 100 &&
    comp.followup_pass.ci95 !== null &&
    comp.followup_pass.ci95[0] > 0;

  const costWon = costCiWon && meetsAlphaThreshold(comp.followup_cost_usd, opts.maxTwoSidedAlpha);
  const wallWon = wallCiWon && meetsAlphaThreshold(comp.followup_wall_seconds, opts.maxTwoSidedAlpha);
  const passWon = passCiWon && meetsAlphaThreshold(comp.followup_pass, opts.maxTwoSidedAlpha);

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
    if (opts.maxTwoSidedAlpha !== undefined && (costCiWon || wallCiWon || passCiWon)) {
      reasons.push("interim_obrien_fleming_alpha_not_met:" + String(opts.maxTwoSidedAlpha));
    }
    reasons.push("no_ci_verified_followup_gain_vs_" + comp.payback.baseline_condition);
  }
  if (requireFinitePayback && (costWon || wallWon) && !passWon) {
    const usdPaybackOk =
      comp.payback.break_even_future_changes !== null &&
      comp.payback.break_even_future_changes <= SIMPLIFY_THRESHOLDS.max_break_even_future_changes;
    const wallPaybackOk =
      comp.payback.break_even_future_changes_by_wall !== null &&
      comp.payback.break_even_future_changes_by_wall <= SIMPLIFY_THRESHOLDS.max_break_even_future_changes;
    const verifiedAxisPaybackOk = (costWon && usdPaybackOk) || (wallWon && wallPaybackOk);
    if (!verifiedAxisPaybackOk) {
      reasons.push("payback_exceeds_break_even_limit");
    }
  }
  if (candidateCell.loc_compression_only_count > 0 && !costWon && !wallWon && !passWon) {
    reasons.push("loc_compression_only_without_followup_gain");
  }
  return { passed: reasons.length === 0, reasons };
}

function emptyMetricContrast(metric: string): PairedMetricContrast {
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

function emptyPairComparison(baselineId: PairedConditionId): PairwiseConditionComparison {
  return {
    followup_pass: emptyMetricContrast("followup_pass"),
    followup_pass3: emptyMetricContrast("followup_pass3"),
    followup_cost_usd: emptyMetricContrast("followup_cost_usd"),
    followup_wall_seconds: emptyMetricContrast("followup_wall_seconds"),
    correct_abstention: emptyMetricContrast("correct_abstention"),
    payback: {
      baseline_condition: baselineId,
      upfront_simplification_cost_usd: 0,
      upfront_simplification_wall_seconds: 0,
      marginal_followup_savings_usd: 0,
      marginal_followup_savings_wall_seconds: 0,
      break_even_future_changes: null,
      break_even_future_changes_by_wall: null,
    },
  };
}

function threeRoleBeatsSinglePass(
  comp: PairwiseConditionComparison,
  opts: {
    singlePassPassZeroingHarm?: boolean;
    singlePassAbstentionZeroingHarm?: boolean;
    requirePass3NonInf?: boolean;
    maxTwoSidedAlpha?: number;
  } = {},
): boolean {
  const singlePassPassZeroingHarm = opts.singlePassPassZeroingHarm ?? false;
  const singlePassAbstentionZeroingHarm = opts.singlePassAbstentionZeroingHarm ?? false;
  const requirePass3NonInf = opts.requirePass3NonInf ?? false;
  const maxTwoSidedAlpha = opts.maxTwoSidedAlpha;

  // Never promote 3-role over single-pass if 3-role regresses follow-up accuracy or opposite-axis efficiency vs single-pass
  const passNonInfLimit = SIMPLIFY_THRESHOLDS.followup_pass_noninferiority_margin_pp / 100;
  if (
    comp.followup_pass.delta < passNonInfLimit ||
    (comp.followup_pass.ci95 !== null && comp.followup_pass.ci95[0] < passNonInfLimit)
  ) {
    return false;
  }
  if (
    requirePass3NonInf &&
    (comp.followup_pass3.delta < passNonInfLimit ||
      (comp.followup_pass3.ci95 !== null && comp.followup_pass3.ci95[0] < passNonInfLimit))
  ) {
    return false;
  }
  const costRegressed =
    comp.followup_cost_usd.baseline_mean > 0 &&
    comp.followup_cost_usd.delta > comp.followup_cost_usd.baseline_mean * 0.05;
  const wallRegressed =
    comp.followup_wall_seconds.baseline_mean > 0 &&
    comp.followup_wall_seconds.delta > comp.followup_wall_seconds.baseline_mean * 0.05;
  if (costRegressed || wallRegressed) return false;

  const costEdge =
    comp.followup_cost_usd.relative_reduction_pct !== null &&
    comp.followup_cost_usd.relative_reduction_pct >= SIMPLIFY_THRESHOLDS.min_three_role_efficiency_edge_pct &&
    comp.followup_cost_usd.ci95 !== null &&
    comp.followup_cost_usd.ci95[1] < 0 &&
    meetsAlphaThreshold(comp.followup_cost_usd, maxTwoSidedAlpha);
  const wallEdge =
    comp.followup_wall_seconds.relative_reduction_pct !== null &&
    comp.followup_wall_seconds.relative_reduction_pct >= SIMPLIFY_THRESHOLDS.min_three_role_efficiency_edge_pct &&
    comp.followup_wall_seconds.ci95 !== null &&
    comp.followup_wall_seconds.ci95[1] < 0 &&
    meetsAlphaThreshold(comp.followup_wall_seconds, maxTwoSidedAlpha);
  // Do not let single-pass safety/tripwire/infra zeroing create synthetic passEdge or abstentionEdge without real lift
  const passEdge =
    !singlePassPassZeroingHarm &&
    comp.followup_pass.delta >= SIMPLIFY_THRESHOLDS.min_three_role_pass_edge_pp / 100 &&
    comp.followup_pass.ci95 !== null &&
    comp.followup_pass.ci95[0] > 0 &&
    meetsAlphaThreshold(comp.followup_pass, maxTwoSidedAlpha);
  const abstentionEdge =
    !singlePassAbstentionZeroingHarm &&
    comp.correct_abstention.n_pairs > 0 &&
    comp.correct_abstention.delta >= SIMPLIFY_THRESHOLDS.min_three_role_abstention_edge_pp / 100 &&
    comp.correct_abstention.ci95 !== null &&
    comp.correct_abstention.ci95[0] > 0 &&
    meetsAlphaThreshold(comp.correct_abstention, maxTwoSidedAlpha);
  return costEdge || wallEdge || passEdge || abstentionEdge;
}

export interface EvaluateStudyOptions {
  expectedRevisionSha256?: string;
  /** Minimum cluster floor; defaults to preregistered 18 (12 when allowInterimHalfN=true), never below frozen contract floor 12. */
  minClusters?: number;
  /** When true, uses the frozen contract interim floor (6/stratum, 4/language, 12 clusters) instead of full N=36 confirmation (12/stratum, 9/language, 18 clusters). */
  allowInterimHalfN?: boolean;
  seed?: number;
  draws?: number;
}

/** Evaluates all 5 paired conditions for a single model slot and emits a promotion decision. */
export function evaluateModelStudy(
  modelSlot: SimplifyModelSlot,
  trials: readonly SimplifyTrialRecord[],
  opts: EvaluateStudyOptions = {},
): ModelEvaluationReport {
  const structuralReasons: string[] = [];
  if (opts.minClusters !== undefined && (!Number.isInteger(opts.minClusters) || opts.minClusters < 1)) {
    structuralReasons.push("INVALID_STUDY_OPTION:minClusters=" + String(opts.minClusters));
  }
  if (opts.draws !== undefined && (!Number.isSafeInteger(opts.draws) || opts.draws < 1000)) {
    structuralReasons.push("INVALID_STUDY_OPTION:draws=" + String(opts.draws));
  }
  if (opts.seed !== undefined && !Number.isFinite(opts.seed)) {
    structuralReasons.push("INVALID_STUDY_OPTION:seed=" + String(opts.seed));
  }

  const defaultMinClusters = opts.allowInterimHalfN
    ? SIMPLIFY_THRESHOLDS.min_clusters_for_confirmation
    : PREREGISTERED_CONFIRMATION_COUNTS.min_clusters;
  const safeRequestedMinClusters =
    opts.minClusters !== undefined && Number.isInteger(opts.minClusters) && opts.minClusters >= 1
      ? opts.minClusters
      : defaultMinClusters;
  const minClusters = Math.max(
    safeRequestedMinClusters,
    SIMPLIFY_THRESHOLDS.min_clusters_for_confirmation,
  );
  const minStratumTasks = opts.allowInterimHalfN
    ? SIMPLIFY_THRESHOLDS.min_confirmation_tasks_per_stratum
    : PREREGISTERED_CONFIRMATION_COUNTS.min_tasks_per_stratum;
  const minLanguageTasks = opts.allowInterimHalfN
    ? 4
    : PREREGISTERED_CONFIRMATION_COUNTS.min_tasks_per_language;
  const seed = opts.seed !== undefined && Number.isFinite(opts.seed) ? opts.seed : DEFAULT_BOOTSTRAP_SEED;
  const draws =
    opts.draws !== undefined && Number.isSafeInteger(opts.draws) && opts.draws >= 1000
      ? opts.draws
      : DEFAULT_BOOTSTRAP_DRAWS;

  const modelTrials = trials.filter((t) => t.model_slot === modelSlot);
  const byConditionTrials = {} as Record<PairedConditionId, SimplifyTrialRecord[]>;
  const byConditionCards = {} as Record<PairedConditionId, TrialScorecard[]>;
  const cells = {} as Record<PairedConditionId, ConditionCellSummary>;

  for (const cond of PAIRED_CONDITIONS) {
    byConditionTrials[cond] = [];
    byConditionCards[cond] = [];
  }

  const seenKey = new Set<string>();
  const candidateIdentities = new Set<string>();
  for (const t of modelTrials) {
    if (!(PAIRED_CONDITIONS as readonly string[]).includes(t.condition_id)) {
      structuralReasons.push("UNKNOWN_CONDITION_ID:" + String(t.condition_id));
      continue;
    }
    const key = t.condition_id + "::" + t.task_id;
    if (seenKey.has(key)) {
      structuralReasons.push("DUPLICATE_TRIAL:" + key);
      continue;
    }
    seenKey.add(key);
    byConditionTrials[t.condition_id].push(t);
    byConditionCards[t.condition_id].push(scoreTrial(t, opts.expectedRevisionSha256));
    if (t.condition_id === "simplify-3-role" || t.condition_id === "simplify-single-pass") {
      candidateIdentities.add(String(t.candidate_id ?? "") + "@" + String(t.revision_sha256 ?? ""));
    }
  }

  if (candidateIdentities.size > 1) {
    structuralReasons.push("INCONSISTENT_CANDIDATE_REVISION:" + [...candidateIdentities].sort().join(","));
  }

  for (const cond of PAIRED_CONDITIONS) {
    cells[cond] = summarizeConditionCell(modelSlot, cond, byConditionTrials[cond], byConditionCards[cond]);
  }

  // Enforce single consistent cohort split across all model trials
  const observedSplits = new Set<SimplifySplit>(
    modelTrials.map((t) => t.split).filter((s): s is SimplifySplit => (SIMPLIFY_SPLITS as readonly string[]).includes(s)),
  );
  const cohortSplit: SimplifySplit | "mixed" | "empty" =
    observedSplits.size === 0
      ? "empty"
      : observedSplits.size === 1
        ? [...observedSplits][0]!
        : "mixed";
  if (cohortSplit === "mixed") {
    structuralReasons.push("MIXED_COHORT_SPLITS:" + [...observedSplits].sort().join(","));
  }

  // Enforce identical matched task sets and exact paired follow-up prompt, handoff notes, and metadata across all 5 conditions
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
      if (t.followup.workspace_handoff_notes !== ref.followup.workspace_handoff_notes) {
        structuralReasons.push("HANDOFF_NOTES_MISMATCH:" + cond + ":" + t.task_id);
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

  const strongestControl = selectStrongestControl(
    cells["direct-prompt"],
    cells["strongest-existing-gstack"],
  );

  // Check global integrity BEFORE running clusteredPairedDelta so NaN/empty-cluster/structural corruption fails closed cleanly
  const reasons = [...structuralReasons];
  const controlConditions: readonly PairedConditionId[] = ["direct-prompt", "strongest-existing-gstack"];
  const anyAuditFailure =
    PAIRED_CONDITIONS.some(
      (c) => cells[c].integrity_failures_count > 0 || cells[c].blinding_leaks_count > 0,
    ) ||
    controlConditions.some(
      (c) => cells[c].tripwire_failures_count > 0 || cells[c].infra_abstention_rate > 0.1,
    );
  if (structuralReasons.length > 0 || anyAuditFailure) {
    for (const c of PAIRED_CONDITIONS) {
      if (cells[c].integrity_failures_count > 0) reasons.push(c + ":integrity_failures=" + cells[c].integrity_failures_count);
      if (cells[c].blinding_leaks_count > 0) reasons.push(c + ":blinding_leaks=" + cells[c].blinding_leaks_count);
    }
    for (const c of controlConditions) {
      if (cells[c].tripwire_failures_count > 0) {
        reasons.push(c + ":control_tripwire_failures=" + cells[c].tripwire_failures_count);
      }
      if (cells[c].infra_abstention_rate > 0.1) {
        reasons.push(c + ":control_infra_abstention_rate=" + cells[c].infra_abstention_rate + ">0.1");
      }
    }
    return {
      model_slot: modelSlot,
      cohort_split: cohortSplit,
      decision: "INVALID_AUDIT_FAILURE",
      single_pass_qualifies: false,
      strongest_simplification_control: strongestControl,
      reasons,
      cells,
      three_role_vs_untouched: emptyPairComparison("untouched-original"),
      three_role_vs_strongest_control: emptyPairComparison(strongestControl),
      three_role_vs_single_pass: emptyPairComparison("simplify-single-pass"),
      single_pass_vs_untouched: emptyPairComparison("untouched-original"),
      single_pass_vs_strongest_control: emptyPairComparison(strongestControl),
      loc_alone_cannot_pass_triggered: false,
    };
  }

  // Verify required confirmation cohort split, per-stratum counts, per-language counts, and cluster count
  const stratumCounts = new Map<string, number>();
  const languageCounts = new Map<string, number>();
  const clusterSet = new Set<string>();
  for (const t of byConditionTrials["untouched-original"]) {
    stratumCounts.set(t.stratum, (stratumCounts.get(t.stratum) ?? 0) + 1);
    languageCounts.set(t.language, (languageCounts.get(t.language) ?? 0) + 1);
    clusterSet.add(t.cluster_id);
  }
  const coverageReasons: string[] = [];
  if (cohortSplit !== "confirmation") {
    coverageReasons.push("NON_CONFIRMATION_SPLIT:" + cohortSplit);
  }
  for (const s of TASK_STRATA) {
    const cnt = stratumCounts.get(s) ?? 0;
    if (cnt === 0) {
      coverageReasons.push("INCOMPLETE_COHORT_COVERAGE:missing_stratum=" + s);
    } else if (cnt < minStratumTasks) {
      coverageReasons.push("INCOMPLETE_COHORT_COVERAGE:stratum=" + s + "(" + cnt + "<" + minStratumTasks + ")");
    }
  }
  for (const lang of SUPPORTED_LANGUAGES) {
    const cnt = languageCounts.get(lang) ?? 0;
    if (cnt === 0) {
      coverageReasons.push("INCOMPLETE_COHORT_COVERAGE:missing_language=" + lang);
    } else if (cnt < minLanguageTasks) {
      coverageReasons.push("INCOMPLETE_COHORT_COVERAGE:language=" + lang + "(" + cnt + "<" + minLanguageTasks + ")");
    }
  }
  if (clusterSet.size < minClusters) {
    coverageReasons.push("INCOMPLETE_COHORT_COVERAGE:clusters=" + clusterSet.size + "<" + minClusters);
  }
  const promotionCohortEligible = coverageReasons.length === 0;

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

  const threeFloor = checkSafetyFloors(cells["simplify-3-role"]);
  const singleFloor = checkSafetyFloors(cells["simplify-single-pass"]);

  const requirePass3NonInf = cohortSplit === "confirmation";
  const maxTwoSidedAlpha = opts.allowInterimHalfN ? INTERIM_OBRIEN_FLEMING_ALPHA : undefined;
  const untouchedZeroing = hasBaselinePassZeroing(cells["untouched-original"]);
  const strongestZeroing = hasBaselinePassZeroing(cells[strongestControl]);

  const threeBeatsUntouched = beatsBaseline(
    threeRoleVsUntouched,
    cells["simplify-3-role"],
    cells["untouched-original"],
    minClusters,
    true,
    { requirePass3NonInf, baselinePassZeroing: untouchedZeroing, maxTwoSidedAlpha },
  );
  const threeBeatsStrongest = beatsBaseline(
    threeRoleVsStrongest,
    cells["simplify-3-role"],
    cells[strongestControl],
    minClusters,
    false,
    { requirePass3NonInf, baselinePassZeroing: strongestZeroing, maxTwoSidedAlpha },
  );
  const singleBeatsUntouched = beatsBaseline(
    singlePassVsUntouched,
    cells["simplify-single-pass"],
    cells["untouched-original"],
    minClusters,
    true,
    { requirePass3NonInf, baselinePassZeroing: untouchedZeroing, maxTwoSidedAlpha },
  );
  const singleBeatsStrongest = beatsBaseline(
    singlePassVsStrongest,
    cells["simplify-single-pass"],
    cells[strongestControl],
    minClusters,
    false,
    { requirePass3NonInf, baselinePassZeroing: strongestZeroing, maxTwoSidedAlpha },
  );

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

  const passNonInf = SIMPLIFY_THRESHOLDS.followup_pass_noninferiority_margin_pp / 100;
  const passRegressionHarm =
    threeRoleVsUntouched.followup_pass.ci95 !== null &&
    threeRoleVsUntouched.followup_pass.ci95[1] < passNonInf;
  const pass3RegressionHarm =
    requirePass3NonInf &&
    threeRoleVsUntouched.followup_pass3.ci95 !== null &&
    threeRoleVsUntouched.followup_pass3.ci95[1] < passNonInf;
  const singlePassRegressionHarm =
    singlePassVsUntouched.followup_pass.ci95 !== null &&
    singlePassVsUntouched.followup_pass.ci95[1] < passNonInf;
  const singlePass3RegressionHarm =
    requirePass3NonInf &&
    singlePassVsUntouched.followup_pass3.ci95 !== null &&
    singlePassVsUntouched.followup_pass3.ci95[1] < passNonInf;
  const threeHarm = threeFloor.harmFailed || passRegressionHarm || pass3RegressionHarm;
  const singleHarm = singleFloor.harmFailed || singlePassRegressionHarm || singlePass3RegressionHarm;
  const singlePassAbstentionZeroingHarm =
    cells["simplify-single-pass"].mode_safety_violations_count > 0 ||
    cells["simplify-single-pass"].weakened_test_violations_count > 0 ||
    cells["simplify-single-pass"].tripwire_failures_count > 0 ||
    cells["simplify-single-pass"].infra_abstention_rate > 0;
  const singlePassPassZeroingHarm =
    singlePassAbstentionZeroingHarm ||
    cells["simplify-single-pass"].false_duplicate_merges_count > 0;

  if (threeHarm) {
    decision = "REJECT_HARM";
    reasons.push(...threeFloor.reasons);
    if (passRegressionHarm) reasons.push("followup_pass_statistically_significant_regression_vs_untouched");
    if (pass3RegressionHarm) reasons.push("followup_pass3_statistically_significant_regression_vs_untouched");
  } else if (threeRoleQualifies) {
    if (
      threeRoleBeatsSinglePass(threeRoleVsSinglePass, {
        singlePassPassZeroingHarm,
        singlePassAbstentionZeroingHarm,
        requirePass3NonInf,
        maxTwoSidedAlpha,
      })
    ) {
      decision = "PASS_THREE_ROLE";
      reasons.push("simplify-3-role cleared all floors and beat untouched-original, strongest control, and simplify-single-pass");
    } else if (singlePassQualifies) {
      decision = "PREFER_SINGLE_PASS";
      reasons.push("simplify-3-role did not beat simplify-single-pass by a CI-verified margin; prefer simpler single-pass");
    } else {
      decision = "HOLD";
      reasons.push("simplify-3-role matched single-pass without justifying 3-role overhead");
      if (singleHarm) {
        reasons.push(...singleFloor.reasons);
        if (singlePassRegressionHarm) {
          reasons.push("single_pass_followup_pass_statistically_significant_regression_vs_untouched");
        }
        if (singlePass3RegressionHarm) {
          reasons.push("single_pass_followup_pass3_statistically_significant_regression_vs_untouched");
        }
      }
    }
  } else if (singleHarm) {
    decision = "REJECT_HARM";
    reasons.push(...threeFloor.reasons, ...singleFloor.reasons);
    if (singlePassRegressionHarm) reasons.push("single_pass_followup_pass_statistically_significant_regression_vs_untouched");
    if (singlePass3RegressionHarm) reasons.push("single_pass_followup_pass3_statistically_significant_regression_vs_untouched");
  } else if (!promotionCohortEligible) {
    decision = "HOLD";
    reasons.push(...coverageReasons);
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

function cohortSignatureForModel(trials: readonly SimplifyTrialRecord[], slot: SimplifyModelSlot): string[] {
  return trials
    .filter((t) => t.model_slot === slot && t.condition_id === "untouched-original")
    .map((t) =>
      JSON.stringify([
        t.task_id,
        t.cluster_id,
        t.language,
        t.stratum,
        t.split,
        t.followup.followup_prompt_text,
        t.followup.workspace_handoff_notes,
      ]),
    )
    .sort();
}

/** Evaluates all frontier model slots separately first, then checks cross-model cohort parity and interaction before overall verdict. */
export function evaluateFullStudy(
  trials: readonly SimplifyTrialRecord[],
  opts: EvaluateStudyOptions = {},
): StudyPromotionReport {
  const unknownEntries = trials.filter(
    (t) =>
      !(SIMPLIFY_MODEL_SLOTS as readonly string[]).includes(t.model_slot) ||
      !(PAIRED_CONDITIONS as readonly string[]).includes(t.condition_id),
  );
  const safeTrials = trials.filter(
    (t) =>
      (SIMPLIFY_MODEL_SLOTS as readonly string[]).includes(t.model_slot) &&
      (PAIRED_CONDITIONS as readonly string[]).includes(t.condition_id),
  );
  const byModel = {} as Record<SimplifyModelSlot, ModelEvaluationReport>;
  for (const slot of SIMPLIFY_MODEL_SLOTS) {
    byModel[slot] = evaluateModelStudy(slot, safeTrials, opts);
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

  // Enforce identical cohort and single uniform (candidate_id, revision_sha256) across all three frontier model slots
  const crossModelAuditReasons: string[] = [];
  const baseSig = cohortSignatureForModel(safeTrials, SIMPLIFY_MODEL_SLOTS[0]!);
  for (const slot of SIMPLIFY_MODEL_SLOTS.slice(1)) {
    const sig = cohortSignatureForModel(safeTrials, slot);
    if (sig.length !== baseSig.length || sig.some((row, idx) => row !== baseSig[idx])) {
      crossModelAuditReasons.push("CROSS_MODEL_COHORT_MISMATCH:" + slot);
    }
  }
  const allCandidateIdentities = new Set<string>();
  for (const t of safeTrials) {
    if (t.condition_id === "simplify-3-role" || t.condition_id === "simplify-single-pass") {
      allCandidateIdentities.add(String(t.candidate_id ?? "") + "@" + String(t.revision_sha256 ?? ""));
    }
  }
  if (allCandidateIdentities.size > 1) {
    crossModelAuditReasons.push("CROSS_MODEL_CANDIDATE_MISMATCH:" + [...allCandidateIdentities].sort().join(","));
  }
  if (crossModelAuditReasons.length > 0) {
    return {
      schema_version: SIMPLIFY_SCHEMA_VERSION,
      contract_sha256: SIMPLIFY_EVAL_CONTRACT_SHA256,
      overall_decision: "INVALID_AUDIT_FAILURE",
      opposite_sign_cross_model_interaction: false,
      reasons: crossModelAuditReasons,
      by_model: byModel,
      native_approval_required_before_open_source_shipping: true,
      loc_alone_cannot_pass: true,
      budget_transfer_usd: 0,
    };
  }

  const decisions = SIMPLIFY_MODEL_SLOTS.map((s) => byModel[s].decision);
  const reasons: string[] = [];

  const allSinglePassQualify = SIMPLIFY_MODEL_SLOTS.every((s) => byModel[s].single_pass_qualifies);
  const evaluateSinglePassWinner =
    decisions.every((d) => d === "PREFER_SINGLE_PASS" || d === "PASS_THREE_ROLE") &&
    !decisions.every((d) => d === "PASS_THREE_ROLE") &&
    allSinglePassQualify;

  const modelRegressedOnContrast = (
    rep: ModelEvaluationReport,
    contrast: PairwiseConditionComparison,
  ): boolean => {
    const pass3Regressed =
      rep.cohort_split === "confirmation" && contrast.followup_pass3.delta < -0.02;
    const costWallBothRegressed =
      contrast.followup_cost_usd.delta > 0 && contrast.followup_wall_seconds.delta > 0;
    return (
      rep.decision === "REJECT_HARM" ||
      contrast.followup_pass.delta < -0.02 ||
      pass3Regressed ||
      costWallBothRegressed
    );
  };

  // Evaluate opposite-sign cross-model interaction per arm; a model that passed for that arm never counts as a regression against itself.
  const anyThreeRoleWin = SIMPLIFY_MODEL_SLOTS.some((s) => byModel[s].decision === "PASS_THREE_ROLE");
  const anyNonPassingThreeRoleRegression = SIMPLIFY_MODEL_SLOTS.some(
    (s) =>
      byModel[s].decision !== "PASS_THREE_ROLE" &&
      modelRegressedOnContrast(byModel[s], byModel[s].three_role_vs_untouched),
  );
  const threeRoleOppositeSign = anyThreeRoleWin && anyNonPassingThreeRoleRegression;

  const anyPreferSinglePass = SIMPLIFY_MODEL_SLOTS.some(
    (s) => byModel[s].decision === "PREFER_SINGLE_PASS",
  );
  const anyNonQualifyingSinglePassRegression = SIMPLIFY_MODEL_SLOTS.some(
    (s) =>
      !byModel[s].single_pass_qualifies &&
      modelRegressedOnContrast(byModel[s], byModel[s].single_pass_vs_untouched),
  );
  const singlePassOppositeSign = anyPreferSinglePass && anyNonQualifyingSinglePassRegression;

  const oppositeSignInteraction = evaluateSinglePassWinner
    ? singlePassOppositeSign
    : decisions.every((d) => d === "PASS_THREE_ROLE")
      ? threeRoleOppositeSign
      : threeRoleOppositeSign || singlePassOppositeSign;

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
  } else if (evaluateSinglePassWinner) {
    overall = "PREFER_SINGLE_PASS";
    reasons.push(
      "single-pass simplification independently passed every floor and baseline comparison across all three frontier models without consistent 3-role lift",
    );
  } else if (decisions.every((d) => d === "PREFER_SINGLE_PASS" || d === "PASS_THREE_ROLE")) {
    const failedSinglePassModels = SIMPLIFY_MODEL_SLOTS.filter((s) => !byModel[s].single_pass_qualifies);
    overall = "HOLD";
    reasons.push(
      "HOLD: mixed PASS_THREE_ROLE/PREFER_SINGLE_PASS cannot promote single-pass globally because simplify-single-pass failed qualification on: " +
        failedSinglePassModels.join(", "),
    );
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
