// Copyright (c) 2026 Garry Tan. MIT License.
// Clean-room single-knob prototype K2: AST-backed normalized TypeScript symbol and
// Markdown heading section drift detection (zero Core-10 passive tokens).
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface EvidenceTargetRecord {
  target: string;
  kind: "ts-symbol" | "md-section";
  normalizedSha256: string;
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

function serializeAstNode(node: SgNode): string {
  const kind = node.kind();
  if (kind === "comment") return "";

  const children = node.children();
  if (children.length === 0) {
    return kind + ":" + JSON.stringify(node.text());
  }

  const nonComment = children.filter((c) => c.kind() !== "comment");
  const parts: string[] = [];
  for (let i = 0; i < nonComment.length; i++) {
    const cur = nonComment[i]!;
    const prev = i > 0 ? nonComment[i - 1] : null;
    const next = i + 1 < nonComment.length ? nonComment[i + 1] : null;
    const isTrailingComma =
      cur.kind() === "," &&
      next !== null &&
      (next.kind() === ")" || next.kind() === "}" || next.kind() === "]") &&
      prev !== null &&
      prev.kind() !== "," &&
      prev.kind() !== "[";
    if (isTrailingComma) continue;
    const serialized = serializeAstNode(cur);
    if (serialized) parts.push(serialized);
  }

  return "(" + kind + (parts.length > 0 ? " " + parts.join(" ") : "") + ")";
}

/**
 * Parse TypeScript using tree-sitter (@ast-grep/napi) and serialize the syntax tree
 * with comments and formatting-only trailing commas removed. Preserves exact operator
 * boundaries (e.g. x++ + y vs x + ++y) and automatic-semicolon-insertion newlines
 * (e.g. "return value;" vs "return\nvalue;").
 */
export function normalizeTypeScriptSemantic(source: string): string {
  const input = source.replace(/\r\n?/g, "\n");
  const root = parse(Lang.TypeScript, input).root();
  return serializeAstNode(root);
}

function declaredSymbolNames(node: SgNode): string[] {
  const kind = node.kind();
  if (kind === "export_statement") {
    const names: string[] = [];
    for (const child of node.children()) {
      names.push(...declaredSymbolNames(child));
    }
    return names;
  }
  if (kind === "function_declaration" || kind === "class_declaration" || kind === "abstract_class_declaration") {
    const nameNode = node.field("name");
    return nameNode ? [nameNode.text()] : [];
  }
  if (kind === "lexical_declaration" || kind === "variable_declaration") {
    const names: string[] = [];
    for (const child of node.children()) {
      if (child.kind() === "variable_declarator") {
        const nameNode = child.field("name");
        if (nameNode) names.push(nameNode.text());
      }
    }
    return names;
  }
  return [];
}

/**
 * Extract a named top-level TypeScript function, class, or variable declaration using
 * the parsed TypeScript AST so destructured parameters, return types, comments, and
 * template literals are handled accurately.
 */
export function extractTypeScriptSymbol(source: string, symbolName: string): string | null {
  const input = source.replace(/\r\n?/g, "\n");
  const root = parse(Lang.TypeScript, input).root();
  for (const stmt of root.children()) {
    if (declaredSymbolNames(stmt).includes(symbolName)) {
      return stmt.text();
    }
  }
  return null;
}

const FENCE_RE = /^\s*\x60\x60\x60/;

export function extractMarkdownSection(markdown: string, headingTitle: string): string | null {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const targetNorm = headingTitle.trim().replace(/\s+/g, " ").toLowerCase();

  let inFence = false;
  let startLine = -1;
  let startLevel = 0;
  let endLine = lines.length;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    if (FENCE_RE.test(line)) {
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
    if (FENCE_RE.test(trimmedRight)) {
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
    throw new Error("Invalid evidence target pointer (expected path#anchor): " + target);
  }
  const filePath = target.slice(0, hashIdx);
  const anchor = target.slice(hashIdx + 1);
  const kind: "ts-symbol" | "md-section" = filePath.endsWith(".md") ? "md-section" : "ts-symbol";
  return { filePath, anchor, kind };
}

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
      throw new Error("Cannot build ledger: missing file " + filePath);
    }
    const content = readFileSync(full, "utf8");
    const hashed = hashEvidenceTarget(target, content);
    if (!hashed) {
      throw new Error("Cannot build ledger: missing anchor in " + target);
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
    const content = readFileSync(full, "utf8");
    const hashed = hashEvidenceTarget(rec.target, content);
    let expectedRaw = rec.rawSha256;
    if (!expectedRaw) {
      const show = spawnSync("git", ["-C", repoDir, "show", ledger.verifiedCommit + ":" + filePath], {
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
