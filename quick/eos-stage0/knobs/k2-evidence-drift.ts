// Copyright (c) 2026 Garry Tan. MIT License.
// Clean-room single-knob prototype K2: normalized TypeScript symbol and Markdown
// heading section drift detection that catches semantic edits while ignoring
// formatting, comments, whitespace, and unrelated edits (zero Core-10 passive tokens).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface EvidenceTargetRecord {
  /** Target pointer of form "src/core.ts#symbolName" or "docs/contract.md#Heading Title". */
  target: string;
  /** Kind of target anchor. */
  kind: "ts-symbol" | "md-section";
  /** SHA-256 of normalized semantic content at verification time. */
  normalizedSha256: string;
  /** Optional SHA-256 of raw slice bytes (used only for baseline contrast). */
  rawSha256?: string;
}

export interface VerificationLedger {
  verifiedCommit: string;
  targets: EvidenceTargetRecord[];
}

export interface DriftTargetDetail {
  target: string;
  kind: "ts-symbol" | "md-section";
  drifted: boolean;
  reason: "unchanged" | "semantic_changed" | "target_missing" | "file_missing";
  expectedHash: string;
  actualHash: string | null;
}

export interface EvidenceDriftReport {
  status: "ready" | "stale";
  drifted_targets: string[];
  details: DriftTargetDetail[];
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Strip TypeScript single-line (//) and block comments while preserving string literals,
 * template literals, and token separation, then normalize whitespace so formatting-only
 * edits produce the exact same semantic fingerprint.
 */
export function normalizeTypeScriptSemantic(source: string): string {
  const input = source.replace(/\r\n?/g, "\n");
  const out: string[] = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    const ch = input[i]!;
    const next = i + 1 < n ? input[i + 1]! : "";

    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && input[i] !== "\n") i++;
      out.push(" ");
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < n && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      out.push(" ");
      continue;
    }

    // Quoted strings and template literals
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out.push(ch);
      i++;
      while (i < n) {
        const c = input[i]!;
        out.push(c);
        i++;
        if (c === "\\" && i < n) {
          out.push(input[i]!);
          i++;
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }

    out.push(ch);
    i++;
  }

  // Collapse runs of whitespace outside string literals by lexing tokens cleanly.
  const stripped = out.join("");
  const tokens: string[] = [];
  let j = 0;
  while (j < stripped.length) {
    const c = stripped[j]!;
    if (/\s/.test(c)) {
      j++;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      const q = c;
      let lit = c;
      j++;
      while (j < stripped.length) {
        const cur = stripped[j]!;
        lit += cur;
        j++;
        if (cur === "\\" && j < stripped.length) {
          lit += stripped[j]!;
          j++;
          continue;
        }
        if (cur === q) break;
      }
      tokens.push(lit);
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(c)) {
      let word = c;
      j++;
      while (j < stripped.length && /[A-Za-z0-9_$]/.test(stripped[j]!)) {
        word += stripped[j]!;
        j++;
      }
      tokens.push(word);
      continue;
    }
    // Punctuation / operator char
    tokens.push(c);
    j++;
  }

  // Drop formatting-only trailing commas before ), }, or ] (preserving sparse array holes like [,]).
  const canonical: string[] = [];
  for (let k = 0; k < tokens.length; k++) {
    const tok = tokens[k]!;
    const prev = k > 0 ? tokens[k - 1] : "";
    const next = k + 1 < tokens.length ? tokens[k + 1] : "";
    if (tok === "," && (next === ")" || next === "}" || next === "]") && prev !== "," && prev !== "[") {
      continue;
    }
    canonical.push(tok);
  }
  return canonical.join(" ");
}

/**
 * Extract a named top-level TypeScript function, class, or const declaration slice
 * using balanced brace/string/comment scanning.
 */
export function extractTypeScriptSymbol(source: string, symbolName: string): string | null {
  const input = source.replace(/\r\n?/g, "\n");
  const escaped = symbolName.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
  const declRe = new RegExp(
    `(?:^|\n)[ \t]*(?:export[ \t]+)?(?:default[ \t]+)?(?:(?:async[ \t]+)?function[ \t]+${escaped}\\b|class[ \t]+${escaped}\\b|(?:const|let|var)[ \t]+${escaped}\\b)`,
    "g",
  );

  const match = declRe.exec(input);
  if (!match) return null;

  let start = match.index;
  if (input[start] === "\n") start++;

  let i = start;
  const n = input.length;
  let braceDepth = 0;
  let parenDepth = 0;
  let seenBodyBrace = false;

  while (i < n) {
    const ch = input[i]!;
    const next = i + 1 < n ? input[i + 1]! : "";

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && input[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < n && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i++;
      while (i < n) {
        if (input[i] === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        if (input[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "{") {
      braceDepth++;
      if (parenDepth === 0) seenBodyBrace = true;
    } else if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      if (seenBodyBrace && parenDepth === 0 && braceDepth === 0) {
        let peek = i + 1;
        while (peek < n && /\s/.test(input[peek]!)) peek++;
        // If another '{' immediately follows, the closed block was an inline return type literal.
        if (peek < n && input[peek] === "{") {
          i++;
          continue;
        }
        i++;
        if (i < n && input[i] === ";") i++;
        return input.slice(start, i);
      }
    } else if (ch === ";" && !seenBodyBrace && parenDepth === 0 && braceDepth === 0) {
      return input.slice(start, i + 1);
    }
    i++;
  }

  return input.slice(start);
}

/**
 * Extract an ATX Markdown section (from the matching heading up to the next heading
 * of equal or higher level), ignoring headings inside fenced code blocks.
 */
export function extractMarkdownSection(markdown: string, headingTitle: string): string | null {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const targetNorm = headingTitle.trim().replace(/\s+/g, " ").toLowerCase();

  let inFence = false;
  let startLine = -1;
  let startLevel = 0;
  let endLine = lines.length;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!headingMatch) continue;

    const level = headingMatch[1]!.length;
    const title = headingMatch[2]!.trim().replace(/\s+/g, " ").toLowerCase();

    if (startLine === -1) {
      if (title === targetNorm) {
        startLine = idx;
        startLevel = level;
      }
    } else if (level <= startLevel) {
      endLine = idx;
      break;
    }
  }

  if (startLine === -1) return null;
  return lines.slice(startLine, endLine).join("\n");
}

/**
 * Normalize a Markdown section so whitespace, trailing spaces, CRLF, blank-line counts,
 * and soft line wraps within prose paragraphs do not change the hash, while semantic
 * words, numbers, list items, headings, and fenced code content stay sensitive.
 */
export function normalizeMarkdownSemantic(section: string): string {
  const lines = section.replace(/\r\n?/g, "\n").split("\n");
  const blocks: string[] = [];
  let inFence = false;
  let paragraphBuf: string[] = [];

  const flushParagraph = () => {
    if (paragraphBuf.length > 0) {
      blocks.push(paragraphBuf.join(" ").replace(/\s+/g, " ").trim());
      paragraphBuf = [];
    }
  };

  for (const rawLine of lines) {
    const trimmedRight = rawLine.replace(/[ \t]+$/g, "");
    if (/^\s*```/.test(trimmedRight)) {
      flushParagraph();
      inFence = !inFence;
      blocks.push(trimmedRight.trim());
      continue;
    }
    if (inFence) {
      blocks.push(trimmedRight.trim());
      continue;
    }
    const trimmed = trimmedRight.trim();
    if (!trimmed) {
      flushParagraph();
      continue;
    }
    if (/^#{1,6}\s+/.test(trimmed) || /^[-*+]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed) || /^\|/.test(trimmed)) {
      flushParagraph();
      blocks.push(trimmed.replace(/\s+/g, " "));
      continue;
    }
    paragraphBuf.push(trimmed);
  }
  flushParagraph();
  return blocks.join("\n");
}

export function parseTargetPointer(target: string): { filePath: string; anchor: string; kind: "ts-symbol" | "md-section" } {
  const hashIdx = target.indexOf("#");
  if (hashIdx <= 0 || hashIdx === target.length - 1) {
    throw new Error(`Invalid evidence target pointer (expected path#anchor): ${target}`);
  }
  const filePath = target.slice(0, hashIdx);
  const anchor = target.slice(hashIdx + 1);
  const kind: "ts-symbol" | "md-section" = filePath.endsWith(".md") ? "md-section" : "ts-symbol";
  return { filePath, anchor, kind };
}

/** Compute both normalized and raw hashes for a single target against file content. */
export function hashEvidenceTarget(
  target: string,
  fileContent: string,
): { kind: "ts-symbol" | "md-section"; normalizedSha256: string; rawSha256: string } | null {
  const { anchor, kind } = parseTargetPointer(target);
  const slice =
    kind === "ts-symbol"
      ? extractTypeScriptSymbol(fileContent, anchor)
      : extractMarkdownSection(fileContent, anchor);
  if (slice === null) return null;
  const normalized =
    kind === "ts-symbol"
      ? normalizeTypeScriptSemantic(slice)
      : normalizeMarkdownSemantic(slice);
  return {
    kind,
    normalizedSha256: sha256Hex(normalized),
    rawSha256: sha256Hex(slice),
  };
}

/** Build a VerificationLedger snapshot for a list of target pointers on the current repo working tree. */
export function buildVerificationLedger(
  repoDir: string,
  verifiedCommit: string,
  targets: readonly string[],
): VerificationLedger {
  const records: EvidenceTargetRecord[] = [];
  for (const target of targets) {
    const { filePath } = parseTargetPointer(target);
    const full = join(repoDir, filePath);
    if (!existsSync(full)) {
      throw new Error(`Cannot build ledger: missing file ${filePath}`);
    }
    const content = readFileSync(full, "utf8");
    const hashed = hashEvidenceTarget(target, content);
    if (!hashed) {
      throw new Error(`Cannot build ledger: missing anchor in ${target}`);
    }
    records.push({
      target,
      kind: hashed.kind,
      normalizedSha256: hashed.normalizedSha256,
      rawSha256: hashed.rawSha256,
    });
  }
  return { verifiedCommit, targets: records };
}

/**
 * Evaluate current working tree against a VerificationLedger using normalized
 * symbol/section hashes. Returns structured JSON { status, drifted_targets, details }.
 */
export function checkEvidenceDrift(
  repoDir: string,
  ledger: VerificationLedger,
): EvidenceDriftReport {
  const details: DriftTargetDetail[] = [];
  const drifted: string[] = [];

  for (const rec of ledger.targets) {
    const { filePath } = parseTargetPointer(rec.target);
    const full = join(repoDir, filePath);
    if (!existsSync(full)) {
      drifted.push(rec.target);
      details.push({
        target: rec.target,
        kind: rec.kind,
        drifted: true,
        reason: "file_missing",
        expectedHash: rec.normalizedSha256,
        actualHash: null,
      });
      continue;
    }
    const content = readFileSync(full, "utf8");
    const hashed = hashEvidenceTarget(rec.target, content);
    if (!hashed) {
      drifted.push(rec.target);
      details.push({
        target: rec.target,
        kind: rec.kind,
        drifted: true,
        reason: "target_missing",
        expectedHash: rec.normalizedSha256,
        actualHash: null,
      });
      continue;
    }
    const isDrifted = hashed.normalizedSha256 !== rec.normalizedSha256;
    if (isDrifted) drifted.push(rec.target);
    details.push({
      target: rec.target,
      kind: rec.kind,
      drifted: isDrifted,
      reason: isDrifted ? "semantic_changed" : "unchanged",
      expectedHash: rec.normalizedSha256,
      actualHash: hashed.normalizedSha256,
    });
  }

  return {
    status: drifted.length > 0 ? "stale" : "ready",
    drifted_targets: drifted,
    details,
  };
}

/** Raw-byte comparison helper for negative-control contrast tests. */
export function checkRawByteDrift(
  repoDir: string,
  ledger: VerificationLedger,
): EvidenceDriftReport {
  const details: DriftTargetDetail[] = [];
  const drifted: string[] = [];

  for (const rec of ledger.targets) {
    const { filePath } = parseTargetPointer(rec.target);
    const full = join(repoDir, filePath);
    if (!existsSync(full)) {
      drifted.push(rec.target);
      details.push({
        target: rec.target,
        kind: rec.kind,
        drifted: true,
        reason: "file_missing",
        expectedHash: rec.rawSha256 ?? "",
        actualHash: null,
      });
      continue;
    }
    // Check raw file content against verifiedCommit via git show when rawSha256 is absent.
    const content = readFileSync(full, "utf8");
    const hashed = hashEvidenceTarget(rec.target, content);
    let expectedRaw = rec.rawSha256;
    if (!expectedRaw) {
      const show = spawnSync("git", ["-C", repoDir, "show", `${ledger.verifiedCommit}:${filePath}`], {
        encoding: "utf8",
      });
      if (show.status === 0) {
        expectedRaw = hashEvidenceTarget(rec.target, show.stdout)?.rawSha256 ?? "";
      }
    }
    const actualRaw = hashed?.rawSha256 ?? null;
    const isDrifted = !actualRaw || actualRaw !== expectedRaw;
    if (isDrifted) drifted.push(rec.target);
    details.push({
      target: rec.target,
      kind: rec.kind,
      drifted: isDrifted,
      reason: !actualRaw ? "target_missing" : isDrifted ? "semantic_changed" : "unchanged",
      expectedHash: expectedRaw ?? "",
      actualHash: actualRaw,
    });
  }

  return {
    status: drifted.length > 0 ? "stale" : "ready",
    drifted_targets: drifted,
    details,
  };
}
