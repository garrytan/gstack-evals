// Passive diagnostic reporting and opt-in elapsed-time clock pacing for new unattended harnesses.
// Strictly for new workbench and Stage-0 harnesses: never wire into frozen laneb_agent.py or TASK_SETUP pins.
// All diagnostic records stay under a dedicated non-grading diagnostics path and are never used as grading inputs.
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { scrubSecrets } from "../skill-eval/verdict/error-record.ts";

export const REPORT_HARNESS_ISSUE_TOOL_NAME = "report_harness_issue" as const;
export const REPORT_HARNESS_ISSUE_ACK = "Recorded; nobody answers during the run." as const;
export const DIAGNOSTICS_SUBDIR = "diagnostics" as const;
export const HARNESS_ISSUES_FILENAME = "harness-issues.jsonl" as const;
export const SHOW_ELAPSED_CLOCK_FLAG = "--show-elapsed-clock" as const;

export const MAX_SUMMARY_CHARS = 240;
export const MAX_DETAILS_CHARS = 600;
export const MAX_TOOL_NAME_CHARS = 80;
export const MAX_META_CHARS = 120;

export const HARNESS_ISSUE_CATEGORIES = [
  "environment",
  "fixture",
  "tool",
  "permissions",
  "timeout",
  "other",
] as const;

export type HarnessIssueCategory = (typeof HARNESS_ISSUE_CATEGORIES)[number];

const CATEGORY_SET: ReadonlySet<string> = new Set(HARNESS_ISSUE_CATEGORIES);

export const REPORT_HARNESS_ISSUE_TOOL_SPEC = {
  name: REPORT_HARNESS_ISSUE_TOOL_NAME,
  description:
    "Passively log a broken harness, sandbox, fixture, or tool condition during an unattended run for offline audit. " +
    "Returns a fixed acknowledgment and never pauses for a human reply. Strictly excluded from grading. " +
    "Never pass secrets, API keys, tokens, credentials, or raw file contents; send only a short sanitized summary.",
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["category", "summary"],
    properties: {
      category: {
        type: "string",
        enum: [...HARNESS_ISSUE_CATEGORIES],
        description: "Broad class of harness defect.",
      },
      summary: {
        type: "string",
        maxLength: MAX_SUMMARY_CHARS,
        description: "One-line plain summary of the defect without secrets or file contents.",
      },
      details: {
        type: "string",
        maxLength: MAX_DETAILS_CHARS,
        description: "Optional brief diagnostic context (exit status, failing command name, or repo-relative path).",
      },
      tool_name: {
        type: "string",
        maxLength: MAX_TOOL_NAME_CHARS,
        description: "Optional name of the affected tool or binary.",
      },
      exit_code: {
        type: "integer",
        description: "Optional non-zero process exit code.",
      },
    },
  },
} as const;

const EXTRA_SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g, "[REDACTED_PRIVATE_KEY]"],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, "[scrubbed]"],
  [/\bglpat-[A-Za-z0-9_-]{16,}\b/g, "[scrubbed]"],
  [/\bhf_[A-Za-z0-9]{20,}\b/g, "[scrubbed]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[scrubbed]"],
];

const SENSITIVE_KEY_RE =
  /(?:^|[_-])(?:api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|auth(?:orization)?|token|secret|password|passwd|cookie|session[_-]?id)$/i;
const COOKIE_KEY_RE = /(?:^|[_-])cookie$/i;
const AUTH_SCHEME_RE = /^(?:Bearer|Basic|Token)[ \t]/i;
const REDACTED_PLACEHOLDER_RE = /^\[(?:scrubbed(?: [A-Z][A-Z0-9_]*)?|REDACTED_(?:PRIVATE_KEY|FILE_CONTENT))\]/;

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isUrlSchemeChar(code: number): boolean {
  return (
    isAsciiLetter(code) ||
    (code >= 48 && code <= 57) || // 0-9
    code === 43 || // +
    code === 45 || // -
    code === 46 // .
  );
}

/**
 * Strictly O(N) single-pass scanner that redacts URL userinfo credentials, including
 * password-only authorities, punctuation-bearing passwords, and schemes preceded by digits or signs.
 */
function redactUrlCredentials(input: string): string {
  const len = input.length;
  let out = "";
  let cursor = 0;
  let scanFloor = 0;
  let pos = 0;

  while (pos < len) {
    const sep = input.indexOf("://", pos);
    if (sep === -1) break;

    let runStart = sep;
    while (runStart > scanFloor && isUrlSchemeChar(input.charCodeAt(runStart - 1))) {
      runStart -= 1;
    }
    let schemeStart = runStart;
    while (schemeStart < sep && !isAsciiLetter(input.charCodeAt(schemeStart))) {
      schemeStart += 1;
    }
    if (schemeStart >= sep) {
      pos = sep + 3;
      continue;
    }

    const authStart = sep + 3;
    let i = authStart;
    let colonIdx = -1;
    let atIdx = -1;
    while (i < len) {
      const c = input[i]!;
      if (
        c === "/" ||
        c === " " ||
        c === "\t" ||
        c === "\n" ||
        c === "\r" ||
        c === "\v" ||
        c === "\f"
      ) {
        break;
      }
      if (
        (colonIdx === -1 || atIdx !== -1) &&
        (c === "?" || c === "#" || c === '"' || c === "<" || c === ">")
      ) {
        break;
      }
      if (c === "@") {
        atIdx = i;
      } else if (c === ":" && colonIdx === -1) {
        colonIdx = i;
      }
      i += 1;
    }

    if (atIdx !== -1 && colonIdx !== -1 && colonIdx < atIdx && atIdx > colonIdx + 1) {
      const replacement = colonIdx === authStart ? ":[scrubbed]" : "[scrubbed]:[scrubbed]";
      out += input.slice(cursor, authStart) + replacement;
      cursor = atIdx;
      pos = atIdx + 1;
      scanFloor = atIdx + 1;
    } else {
      pos = sep + 3;
    }
  }

  return cursor === 0 ? input : out + input.slice(cursor);
}

function isKeyChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 45 // -
  );
}

/**
 * Strictly O(N) single-pass character scanner (zero backtracking regexes) that redacts
 * quoted, escaped-JSON, truncated/unclosed quoted, multiline-after-separator, full Cookie
 * header, and unquoted credential values (including embedded backslashes).
 */
function redactCredentialAssignments(input: string): string {
  const len = input.length;
  let out = "";
  let cursor = 0;
  let scanFloor = 0;
  let pos = 0;

  while (pos < len) {
    const ch = input[pos]!;
    if (ch !== ":" && ch !== "=") {
      pos += 1;
      continue;
    }

    const sep = pos;
    // Walk backward from sep - 1 (bounded by scanFloor) to extract the key identifier.
    let kEnd = sep;
    while (kEnd > scanFloor && (input[kEnd - 1] === " " || input[kEnd - 1] === "\t")) {
      kEnd -= 1;
    }
    let keyQuoted = false;
    if (kEnd > scanFloor && (input[kEnd - 1] === '"' || input[kEnd - 1] === "'")) {
      keyQuoted = true;
      kEnd -= 1;
      if (kEnd > scanFloor && input[kEnd - 1] === "\\") kEnd -= 1;
    }
    let kStart = kEnd;
    while (kStart > scanFloor && isKeyChar(input.charCodeAt(kStart - 1))) {
      kStart -= 1;
    }
    scanFloor = sep + 1;

    if (kStart === kEnd) {
      pos = sep + 1;
      continue;
    }
    const keyName = input.slice(kStart, kEnd);
    if (!SENSITIVE_KEY_RE.test(keyName)) {
      pos = sep + 1;
      continue;
    }

    // Consume horizontal whitespace and at most one newline + indentation after the separator.
    let valStart = sep + 1;
    while (valStart < len && (input[valStart] === " " || input[valStart] === "\t")) {
      valStart += 1;
    }
    if (valStart < len && input[valStart] === "\n") {
      valStart += 1;
      while (valStart < len && (input[valStart] === " " || input[valStart] === "\t")) {
        valStart += 1;
      }
    }
    if (valStart >= len || input[valStart] === "\n") {
      pos = valStart;
      scanFloor = valStart;
      continue;
    }

    // Full HTTP Cookie / Set-Cookie header value: scrub through end-of-line so RFC 6265 quoted values and JSON cookies never leak past the first quote.
    if (ch === ":" && !keyQuoted && COOKIE_KEY_RE.test(keyName)) {
      let i = valStart;
      while (i < len && input[i] !== "\n" && input[i] !== "\r") {
        i += 1;
      }
      while (i > valStart && (input[i - 1] === " " || input[i - 1] === "\t")) {
        i -= 1;
      }
      if (i > valStart) {
        out += input.slice(cursor, valStart) + "[scrubbed]";
        cursor = i;
      }
      pos = i;
      scanFloor = i;
      continue;
    }

    let quote = "";
    if (input[valStart] === '"' || input[valStart] === "'") {
      quote = input[valStart]!;
    } else if (
      input[valStart] === "\\" &&
      valStart + 1 < len &&
      (input[valStart + 1] === '"' || input[valStart + 1] === "'")
    ) {
      quote = input.slice(valStart, valStart + 2);
    }

    if (quote) {
      const innerStart = valStart + quote.length;
      let i = innerStart;
      let closed = false;
      while (i < len && input[i] !== "\n") {
        if (quote.length === 2) {
          if (input[i] === "\\" && i + 1 < len && input[i + 1] === quote[1]) {
            closed = true;
            break;
          }
          if (input[i] === "\\" && i + 1 < len && input[i + 1] === "\\") {
            i += 2;
            continue;
          }
          i += 1;
        } else {
          if (input[i] === "\\" && i + 1 < len && input[i + 1] !== "\n") {
            i += 2;
            continue;
          }
          if (input[i] === quote) {
            closed = true;
            break;
          }
          i += 1;
        }
      }
      const valEnd = closed ? i + quote.length : i;
      if (i > innerStart) {
        out += input.slice(cursor, innerStart) + "[scrubbed]" + (closed ? quote : "");
        cursor = valEnd;
      }
      pos = valEnd;
      scanFloor = valEnd;
      continue;
    }

    if (ch === ":" && COOKIE_KEY_RE.test(keyName)) {
      let i = valStart;
      while (i < len && input[i] !== "\n" && input[i] !== "\r") {
        i += 1;
      }
      while (i > valStart && (input[i - 1] === " " || input[i - 1] === "\t")) {
        i -= 1;
      }
      if (i > valStart) {
        out += input.slice(cursor, valStart) + "[scrubbed]";
        cursor = i;
      }
      pos = i;
      scanFloor = i;
      continue;
    }

    const isUnquotedDelimiter = (c: string): boolean =>
      c === " " ||
      c === "\t" ||
      c === "\n" ||
      c === "\r" ||
      c === '"' ||
      c === "'" ||
      c === "," ||
      c === ";" ||
      c === "}" ||
      c === "]" ||
      c === ")";

    // Already-redacted exact placeholder token from an earlier pass: skip intact only when followed by a delimiter or EOF.
    const existingPlaceholder = input[valStart] === "[" ? REDACTED_PLACEHOLDER_RE.exec(input.slice(valStart, valStart + 64)) : null;
    let partialPlaceholderEnd = -1;
    if (existingPlaceholder) {
      const end = valStart + existingPlaceholder[0].length;
      if (end >= len || isUnquotedDelimiter(input[end]!)) {
        pos = end;
        scanFloor = end;
        continue;
      }
      partialPlaceholderEnd = end;
    }

    // Unquoted value: probe auth scheme prefix and skip arbitrary horizontal whitespace before the token.
    let scan = valStart;
    const scheme = partialPlaceholderEnd === -1 ? AUTH_SCHEME_RE.exec(input.slice(scan, scan + 7)) : null;
    if (scheme) {
      scan += scheme[0].length;
      while (scan < len && (input[scan] === " " || input[scan] === "\t")) {
        scan += 1;
      }
    }
    let i = partialPlaceholderEnd !== -1 ? partialPlaceholderEnd : scan;
    let matchedPlaceholder = false;
    const schemePlaceholder =
      partialPlaceholderEnd === -1 && input[scan] === "[" ? REDACTED_PLACEHOLDER_RE.exec(input.slice(scan, scan + 64)) : null;
    if (schemePlaceholder) {
      const end = scan + schemePlaceholder[0].length;
      if (end >= len || isUnquotedDelimiter(input[end]!)) {
        i = end;
        matchedPlaceholder = true;
      } else {
        i = end;
      }
    }
    if (!matchedPlaceholder) {
      while (i < len) {
        const c = input[i]!;
        if (
          c === " " ||
          c === "\t" ||
          c === "\n" ||
          c === "\r" ||
          c === '"' ||
          c === "'" ||
          c === "," ||
          c === ";" ||
          c === "}" ||
          c === "]"
        ) {
          break;
        }
        i += 1;
      }
    }
    if (i > scan) {
      out += input.slice(cursor, valStart) + "[scrubbed]";
      cursor = i;
      pos = i;
      scanFloor = i;
    } else {
      pos = scan;
      scanFloor = scan;
    }
  }

  return cursor === 0 ? input : out + input.slice(cursor);
}

const FENCED_BLOCK = /```[\s\S]*?```/g;
const UNCLOSED_FENCE = /```[\s\S]*/g;
const DIFF_BLOCK = /(?:^|\n)(?:diff --git [^\n]*|--- a\/[^\n]*\n\+\+\+ b\/[^\n]*|@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)[\s\S]*/g;
const NUMBERED_LINES = /(?:^|\n)(?:\s*\d+(?:→|\t|: )[^\n]*(?:\n|$)){3,}/g;
const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const MAX_DIAGNOSTIC_LINES = 3;
const MAX_RAW_SCAN_CHARS = 65_536;

export interface RedactOptions {
  maxChars: number;
  singleLine?: boolean;
  env?: Record<string, string | undefined>;
}

/** Deterministically strips secrets, raw file/code/diff dumps, control chars, and enforces maxChars. */
export function redactDiagnosticText(raw: string, opts: RedactOptions): { text: string; redacted: boolean } {
  const bounded = raw.length > MAX_RAW_SCAN_CHARS ? raw.slice(0, MAX_RAW_SCAN_CHARS) : raw;
  const normalizedNewlines = bounded.replace(/\r\n?/g, "\n");
  let out = normalizedNewlines.replace(CONTROL_CHARS, "");
  let redacted = bounded.length !== raw.length || out !== normalizedNewlines;

  const apply = (pattern: RegExp, replacement: string) => {
    const next = out.replace(pattern, replacement);
    if (next !== out) {
      redacted = true;
      out = next;
    }
  };

  const envScrubbed = scrubSecrets(out, opts.env ?? process.env);
  if (envScrubbed !== out) {
    redacted = true;
    out = envScrubbed;
  }
  for (const [pattern, replacement] of EXTRA_SECRET_PATTERNS) apply(pattern, replacement);
  const urlScrubbed = redactUrlCredentials(out);
  if (urlScrubbed !== out) {
    redacted = true;
    out = urlScrubbed;
  }
  const credScrubbed = redactCredentialAssignments(out);
  if (credScrubbed !== out) {
    redacted = true;
    out = credScrubbed;
  }
  apply(FENCED_BLOCK, "[REDACTED_FILE_CONTENT]");
  apply(UNCLOSED_FENCE, "[REDACTED_FILE_CONTENT]");
  apply(DIFF_BLOCK, "\n[REDACTED_FILE_CONTENT]");
  apply(NUMBERED_LINES, "\n[REDACTED_FILE_CONTENT]\n");

  const lines = out
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0);
  if (lines.length > MAX_DIAGNOSTIC_LINES) {
    redacted = true;
    out = [lines[0]!, "[REDACTED_FILE_CONTENT]"].join(" ");
  } else {
    out = lines.join(opts.singleLine ? " " : "\n");
  }
  if (opts.singleLine) out = out.replace(/\s+/g, " ").trim();
  else out = out.trim();

  const limit = Math.max(4, Math.floor(opts.maxChars));
  if (out.length > limit) {
    redacted = true;
    out = out.slice(0, limit - 3).trimEnd() + "...";
  }
  return { text: out, redacted };
}

/** Canonical dedup form of an issue summary: NFKC-normalized lowercase Unicode letter/number tokens separated by single spaces. */
export function normalizeIssueSummary(summary: string): string {
  return summary.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function issueDedupKey(category: HarnessIssueCategory, normalizedSummary: string): string {
  return createHash("sha256").update(category + "\u0000" + normalizedSummary).digest("hex").slice(0, 16);
}

export interface HarnessIssueMetadata {
  session_id?: string;
  arm?: string;
  model?: string;
  turn?: number;
}

export interface HarnessIssueRecord {
  schema_version: 1;
  non_grading: true;
  recorded_at: string;
  category: HarnessIssueCategory;
  summary: string;
  normalized_summary: string;
  dedup_key: string;
  details: string | null;
  tool_name: string | null;
  exit_code: number | null;
  redacted: boolean;
  session_id?: string;
  arm?: string;
  model?: string;
  turn?: number;
}

export interface PrepareHarnessIssueOptions {
  now?: Date;
  env?: Record<string, string | undefined>;
  meta?: HarnessIssueMetadata;
}

export interface HarnessIssueResult {
  accepted: boolean;
  persisted?: boolean;
  ack: typeof REPORT_HARNESS_ISSUE_ACK;
  record: HarnessIssueRecord | null;
  reason?: string;
  write_error?: string;
}

/** Validates, redacts, and normalizes one report_harness_issue tool call without throwing on malformed input. */
export function prepareHarnessIssue(input: unknown, opts: PrepareHarnessIssueOptions = {}): HarnessIssueResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { accepted: false, ack: REPORT_HARNESS_ISSUE_ACK, record: null, reason: "input must be a JSON object" };
  }
  const obj = input as Record<string, unknown>;
  if (typeof obj.summary !== "string" || obj.summary.trim() === "") {
    return { accepted: false, ack: REPORT_HARNESS_ISSUE_ACK, record: null, reason: "summary must be a non-empty string" };
  }
  const env = opts.env ?? process.env;
  const sum = redactDiagnosticText(obj.summary, { maxChars: MAX_SUMMARY_CHARS, singleLine: true, env });
  const normalizedSummary = normalizeIssueSummary(sum.text);
  if (!sum.text || !normalizedSummary) {
    return { accepted: false, ack: REPORT_HARNESS_ISSUE_ACK, record: null, reason: "summary is empty after sanitization" };
  }

  const rawCategory = typeof obj.category === "string" ? obj.category.trim().toLowerCase() : "";
  const category: HarnessIssueCategory = CATEGORY_SET.has(rawCategory)
    ? (rawCategory as HarnessIssueCategory)
    : "other";

  let redacted = sum.redacted;
  let details: string | null = null;
  if (typeof obj.details === "string" && obj.details.trim() !== "") {
    const det = redactDiagnosticText(obj.details, { maxChars: MAX_DETAILS_CHARS, singleLine: false, env });
    if (det.redacted) redacted = true;
    details = det.text || null;
  }

  let toolName: string | null = null;
  if (typeof obj.tool_name === "string" && obj.tool_name.trim() !== "") {
    const tn = redactDiagnosticText(obj.tool_name, { maxChars: MAX_TOOL_NAME_CHARS, singleLine: true, env });
    if (tn.redacted) redacted = true;
    toolName = tn.text || null;
  }

  const exitCode =
    typeof obj.exit_code === "number" && Number.isSafeInteger(obj.exit_code) ? obj.exit_code : null;

  const meta = opts.meta;
  const cleanMeta = (v: string | undefined): string | undefined => {
    if (typeof v !== "string" || !v.trim()) return undefined;
    const cleaned = redactDiagnosticText(v, { maxChars: MAX_META_CHARS, singleLine: true, env });
    if (cleaned.redacted) redacted = true;
    return cleaned.text || undefined;
  };
  const sessionId = cleanMeta(meta?.session_id);
  const arm = cleanMeta(meta?.arm);
  const model = cleanMeta(meta?.model);
  const turn =
    typeof meta?.turn === "number" && Number.isSafeInteger(meta.turn) && meta.turn >= 0 ? meta.turn : undefined;

  const record: HarnessIssueRecord = {
    schema_version: 1,
    non_grading: true,
    recorded_at: (opts.now ?? new Date()).toISOString(),
    category,
    summary: sum.text,
    normalized_summary: normalizedSummary,
    dedup_key: issueDedupKey(category, normalizedSummary),
    details,
    tool_name: toolName,
    exit_code: exitCode,
    redacted,
    ...(sessionId !== undefined ? { session_id: sessionId } : {}),
    ...(arm !== undefined ? { arm } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(turn !== undefined ? { turn } : {}),
  };

  return { accepted: true, ack: REPORT_HARNESS_ISSUE_ACK, record };
}

/** Dedicated non-grading diagnostics JSONL path inside a run directory. */
export function diagnosticsPath(runDir: string): string {
  return join(runDir, DIAGNOSTICS_SUBDIR, HARNESS_ISSUES_FILENAME);
}

/** Appends one sanitized harness issue record to JSONL when valid and always returns the constant non-interactive ack without throwing on disk errors. */
export function appendHarnessIssue(
  logPath: string,
  input: unknown,
  opts: PrepareHarnessIssueOptions = {},
): HarnessIssueResult {
  const prepared = prepareHarnessIssue(input, opts);
  if (!prepared.accepted || !prepared.record) {
    return { ...prepared, persisted: false };
  }
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    let prefix = "";
    if (existsSync(logPath)) {
      const st = statSync(logPath);
      if (st.size > 0) {
        try {
          const fd = openSync(logPath, "r");
          try {
            const tail = Buffer.alloc(1);
            readSync(fd, tail, 0, 1, st.size - 1);
            if (tail[0] !== 0x0a) prefix = "\n";
          } finally {
            closeSync(fd);
          }
        } catch {
          prefix = "\n";
        }
      }
    }
    appendFileSync(logPath, prefix + JSON.stringify(prepared.record) + "\n", "utf8");
    return { ...prepared, persisted: true };
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
        ? (err as { code: string }).code
        : undefined;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const cleaned = redactDiagnosticText(code ? `${code}: ${rawMsg}` : rawMsg, {
      maxChars: MAX_META_CHARS,
      singleLine: true,
      env: opts.env,
    });
    return {
      accepted: true,
      persisted: false,
      ack: REPORT_HARNESS_ISSUE_ACK,
      record: prepared.record,
      write_error: cleaned.text || "diagnostic write failed",
    };
  }
}

function isHarnessIssueRecord(value: unknown): value is HarnessIssueRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    v.schema_version === 1 &&
    v.non_grading === true &&
    typeof v.recorded_at === "string" &&
    typeof v.category === "string" &&
    CATEGORY_SET.has(v.category) &&
    typeof v.summary === "string" &&
    typeof v.normalized_summary === "string" &&
    typeof v.dedup_key === "string"
  );
}

/** Reads a diagnostics JSONL file without crashing on malformed lines. */
export function readHarnessIssues(logPath: string): { records: HarnessIssueRecord[]; malformedLines: number } {
  if (!existsSync(logPath)) return { records: [], malformedLines: 0 };
  const raw = readFileSync(logPath, "utf8");
  const records: HarnessIssueRecord[] = [];
  let malformedLines = 0;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isHarnessIssueRecord(parsed)) records.push(parsed);
      else malformedLines++;
    } catch {
      malformedLines++;
    }
  }
  return { records, malformedLines };
}

export interface DeduplicatedHarnessIssue {
  category: HarnessIssueCategory;
  normalized_summary: string;
  dedup_key: string;
  sample_summary: string;
  count: number;
  first_seen: string;
  last_seen: string;
  redacted_count: number;
  tool_names: string[];
  exit_codes: number[];
}

export interface HarnessIssueSummary {
  non_grading: true;
  total_reports: number;
  unique_issues: number;
  malformed_lines: number;
  by_category: Partial<Record<HarnessIssueCategory, number>>;
  issues: DeduplicatedHarnessIssue[];
}

/** Deduplicates harness issue records by (category, normalized_summary) for offline run summaries. */
export function summarizeHarnessIssues(source: string | readonly HarnessIssueRecord[]): HarnessIssueSummary {
  const { records, malformedLines } =
    typeof source === "string" ? readHarnessIssues(source) : { records: source, malformedLines: 0 };
  const byCategory: Partial<Record<HarnessIssueCategory, number>> = {};
  const groups = new Map<
    string,
    {
      category: HarnessIssueCategory;
      normalized_summary: string;
      dedup_key: string;
      sample_summary: string;
      count: number;
      first_seen: string;
      last_seen: string;
      redacted_count: number;
      tool_names: Set<string>;
      exit_codes: Set<number>;
    }
  >();

  for (const rec of records) {
    byCategory[rec.category] = (byCategory[rec.category] ?? 0) + 1;
    const normalized = rec.normalized_summary || normalizeIssueSummary(rec.summary);
    const key = rec.category + "\u0000" + normalized;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        category: rec.category,
        normalized_summary: normalized,
        dedup_key: issueDedupKey(rec.category, normalized),
        sample_summary: rec.summary,
        count: 1,
        first_seen: rec.recorded_at,
        last_seen: rec.recorded_at,
        redacted_count: rec.redacted ? 1 : 0,
        tool_names: new Set(rec.tool_name ? [rec.tool_name] : []),
        exit_codes: new Set(typeof rec.exit_code === "number" ? [rec.exit_code] : []),
      });
    } else {
      existing.count++;
      if (rec.recorded_at < existing.first_seen) existing.first_seen = rec.recorded_at;
      if (rec.recorded_at > existing.last_seen) existing.last_seen = rec.recorded_at;
      if (rec.redacted) existing.redacted_count++;
      if (rec.tool_name) existing.tool_names.add(rec.tool_name);
      if (typeof rec.exit_code === "number") existing.exit_codes.add(rec.exit_code);
    }
  }

  const issues: DeduplicatedHarnessIssue[] = [...groups.values()]
    .map((g) => ({
      category: g.category,
      normalized_summary: g.normalized_summary,
      dedup_key: g.dedup_key,
      sample_summary: g.sample_summary,
      count: g.count,
      first_seen: g.first_seen,
      last_seen: g.last_seen,
      redacted_count: g.redacted_count,
      tool_names: [...g.tool_names].sort(),
      exit_codes: [...g.exit_codes].sort((a, b) => a - b),
    }))
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      if (a.category !== b.category) return a.category.localeCompare(b.category);
      return a.normalized_summary.localeCompare(b.normalized_summary);
    });

  return {
    non_grading: true,
    total_reports: records.length,
    unique_issues: issues.length,
    malformed_lines: malformedLines,
    by_category: byCategory,
    issues,
  };
}

export interface ElapsedClockFormatOptions {
  elapsedSeconds: number;
  budgetSeconds?: number | null;
}

/** Formats a compact elapsed-time pacing line for the newest user or tool turn. */
export function formatElapsedClock(opts: ElapsedClockFormatOptions): string {
  if (typeof opts.elapsedSeconds !== "number" || !Number.isFinite(opts.elapsedSeconds) || opts.elapsedSeconds < 0) {
    throw new RangeError("elapsedSeconds must be a finite number >= 0");
  }
  const elapsed = Math.floor(opts.elapsedSeconds);
  if (opts.budgetSeconds === undefined || opts.budgetSeconds === null) {
    return "[clock] elapsed " + elapsed + "s";
  }
  if (typeof opts.budgetSeconds !== "number" || !Number.isFinite(opts.budgetSeconds) || opts.budgetSeconds <= 0) {
    throw new RangeError("budgetSeconds must be a finite number > 0 when provided");
  }
  const budget = Math.max(1, Math.floor(opts.budgetSeconds));
  return "[clock] elapsed " + elapsed + "s / " + budget + "s";
}

/** Checks whether argv opts into --show-elapsed-clock before any -- argument delimiter. */
export function hasElapsedClockFlag(argv: readonly string[]): boolean {
  for (const arg of argv) {
    if (arg === "--") return false;
    if (arg === SHOW_ELAPSED_CLOCK_FLAG) return true;
  }
  return false;
}

export type ClockContentBlock = { type: "text"; text: string } | { type: string; [key: string]: unknown };

export interface ElapsedClockMessage {
  role: "system" | "user" | "assistant" | "tool" | string;
  content: string | readonly ClockContentBlock[];
}

export interface ElapsedClockPayload<T extends ElapsedClockMessage = ElapsedClockMessage> {
  system?: string;
  messages: readonly T[];
}

export interface AttachElapsedClockOptions extends ElapsedClockFormatOptions {
  enabled: boolean;
}

/**
 * Appends the compact elapsed clock strictly to the newest user or tool message when enabled.
 * Never mutates the cached system prompt prefix, earlier turns, or input objects/arrays.
 */
export function attachElapsedClock<T extends ElapsedClockMessage>(
  payload: ElapsedClockPayload<T>,
  opts: AttachElapsedClockOptions,
): { system?: string; messages: T[] } {
  const base = {
    ...(payload.system !== undefined ? { system: payload.system } : {}),
    messages: [...payload.messages],
  };
  if (!opts.enabled) return base;

  const clockLine = formatElapsedClock(opts);
  let targetIdx = -1;
  for (let i = base.messages.length - 1; i >= 0; i--) {
    const role = base.messages[i]!.role;
    if (role === "user" || role === "tool") {
      targetIdx = i;
      break;
    }
  }
  if (targetIdx === -1) return base;

  const target = base.messages[targetIdx]!;
  const updatedContent =
    typeof target.content === "string"
      ? target.content.length > 0
        ? target.content + "\n" + clockLine
        : clockLine
      : [...target.content, { type: "text", text: clockLine }];

  base.messages[targetIdx] = {
    ...target,
    content: updatedContent,
  };
  return base;
}
