// Copyright (c) 2026 Garry Tan. MIT License.
// Clean-room single-knob prototype K2: AST-backed normalized TypeScript symbol and
// Markdown heading section drift detection (zero Core-10 passive tokens).
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeTextAtomic } from "./file-lock.ts";

export const DEFAULT_EVIDENCE_AUDIT_REL_PATH = ".gstack/evidence-drift-audit.json";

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

const STATEMENT_BOUNDARY_KINDS = new Set([
  "return_statement",
  "throw_statement",
  "break_statement",
  "continue_statement",
  "expression_statement",
  "lexical_declaration",
  "variable_declaration",
]);
const CLOSING_DELIMS = new Set([")", "]", "}"]);
const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})(.*)$/;

function collectNormalizedAstTokens(node: SgNode, out: string[]): void {
  const kind = String(node.kind());
  if (kind === "comment" || kind === "hash_bang_line") return;

  const children = node.children();
  if (children.length === 0) {
    const text = node.text();
    if (!text) return;
    if (kind === ";" && text === ";") {
      const parentKind = String(node.parent()?.kind() ?? "");
      if (parentKind !== "for_statement") return;
    }
    out.push(kind + ":" + text);
    return;
  }

  const nonComment = children.filter((c) => String(c.kind()) !== "comment");
  for (let i = 0; i < nonComment.length; i++) {
    const child = nonComment[i]!;
    const childKind = String(child.kind());
    // Ignore Prettier-style trailing commas directly before a closing delimiter,
    // while preserving sparse-array elision commas (e.g. [,] vs [] and [1,,] vs [1,]).
    if (
      childKind === "," &&
      i + 1 < nonComment.length &&
      CLOSING_DELIMS.has(String(nonComment[i + 1]!.kind())) &&
      i > 0 &&
      String(nonComment[i - 1]!.kind()) !== "[" &&
      String(nonComment[i - 1]!.kind()) !== ","
    ) {
      continue;
    }
    collectNormalizedAstTokens(child, out);
  }
  if (STATEMENT_BOUNDARY_KINDS.has(kind)) {
    out.push("STMT_END");
  }
}

export function normalizeTypeScriptNode(node: SgNode): string {
  const tokens: string[] = [];
  collectNormalizedAstTokens(node, tokens);
  return tokens.join(" ");
}

export function normalizeTypeScriptSnippet(snippet: string): string {
  const root = parse(Lang.TypeScript, snippet).root();
  return normalizeTypeScriptNode(root);
}

function declarationNameMatches(node: SgNode, symbolName: string): boolean {
  const kind = String(node.kind());
  if (
    kind === "function_declaration" ||
    kind === "class_declaration" ||
    kind === "interface_declaration" ||
    kind === "type_alias_declaration" ||
    kind === "enum_declaration"
  ) {
    const nameNode = node.field("name");
    return nameNode !== null && nameNode.text() === symbolName;
  }
  if (kind === "lexical_declaration" || kind === "variable_declaration") {
    for (const child of node.children()) {
      if (String(child.kind()) === "variable_declarator") {
        const nameNode = child.field("name");
        if (nameNode !== null && nameNode.text() === symbolName) return true;
      }
    }
  }
  return false;
}

function findSymbolAstNode(source: string, symbolName: string): SgNode | null {
  const root = parse(Lang.TypeScript, source).root();
  for (const child of root.children()) {
    const kind = String(child.kind());
    if (kind === "export_statement") {
      const decl = child.field("declaration");
      if (decl && declarationNameMatches(decl, symbolName)) {
        return child;
      }
      for (const inner of child.children()) {
        if (declarationNameMatches(inner, symbolName)) return child;
      }
    } else if (declarationNameMatches(child, symbolName)) {
      return child;
    }
  }
  return null;
}

export function extractTypeScriptSymbol(source: string, symbolName: string): string | null {
  const node = findSymbolAstNode(source, symbolName);
  return node ? node.text() : null;
}

export function extractMarkdownSection(source: string, headingName: string): string | null {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const targetNorm = headingName.trim().toLowerCase().replace(/\s+/g, " ");

  let startIdx = -1;
  let startLevel = 0;
  let inFence = false;
  let fenceChar = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fenceMatch = line.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      const ch = fenceMatch[1]![0]!;
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar && fenceMatch[2]!.trim() === "") {
        inFence = false;
        fenceChar = "";
      }
      continue;
    }
    if (inFence) continue;

    const m = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (!m) continue;
    const level = m[1]!.length;
    const title = m[2]!.trim().toLowerCase().replace(/\s+/g, " ");
    if (startIdx === -1) {
      if (title === targetNorm) {
        startIdx = i;
        startLevel = level;
      }
    } else if (level <= startLevel) {
      return lines.slice(startIdx, i).join("\n");
    }
  }

  if (startIdx === -1) return null;
  return lines.slice(startIdx).join("\n");
}

export function normalizeMarkdownSection(section: string): string {
  const lines = section.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let proseBuf: string[] = [];
  let inFence = false;
  let fenceChar = "";

  const flushProse = () => {
    const joined = proseBuf.join(" ").replace(/\s+/g, " ").trim();
    if (joined) out.push("PROSE:" + joined);
    proseBuf = [];
  };

  for (const rawLine of lines) {
    const fenceMatch = rawLine.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const rest = fenceMatch[2]!.trim();
      const ch = marker[0]!;
      if (!inFence) {
        flushProse();
        inFence = true;
        fenceChar = ch;
        out.push("FENCE_OPEN:" + marker + (rest ? " " + rest : ""));
      } else if (ch === fenceChar && rest === "") {
        inFence = false;
        fenceChar = "";
        out.push("FENCE_CLOSE:" + marker);
      } else {
        out.push("CODE:" + rawLine.replace(/[ \t]+$/, ""));
      }
      continue;
    }

    if (inFence) {
      out.push("CODE:" + rawLine.replace(/[ \t]+$/, ""));
    } else {
      const cleaned = rawLine.trim();
      if (cleaned) proseBuf.push(cleaned);
      else flushProse();
    }
  }
  flushProse();

  return out.join("\n").trim();
}

export function hashEvidenceTarget(
  target: string,
  fileContent: string,
): { kind: "ts-symbol" | "md-section"; normalizedSha256: string; rawSha256: string } | null {
  const hashIdx = target.indexOf("#");
  if (hashIdx <= 0 || hashIdx === target.length - 1) return null;
  const filePath = target.slice(0, hashIdx);
  const anchor = target.slice(hashIdx + 1);

  if (filePath.endsWith(".md")) {
    const sec = extractMarkdownSection(fileContent, anchor);
    if (sec === null) return null;
    return {
      kind: "md-section",
      normalizedSha256: sha256Hex(normalizeMarkdownSection(sec)),
      rawSha256: sha256Hex(sec),
    };
  }

  const node = findSymbolAstNode(fileContent, anchor);
  if (node === null) return null;
  return {
    kind: "ts-symbol",
    normalizedSha256: sha256Hex(normalizeTypeScriptNode(node)),
    rawSha256: sha256Hex(node.text()),
  };
}

function readTargetBytesForLedger(repoDir: string, verifiedCommit: string, filePath: string): string {
  const isGitRepo = existsSync(join(repoDir, ".git"));
  if (isGitRepo && verifiedCommit !== "working-tree") {
    const gitBin = existsSync("/usr/lib/git-core/git") ? "/usr/lib/git-core/git" : "git";
    const env = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_OPTIONAL_LOCKS: "0",
    };
    const revCheck = spawnSync(gitBin, ["-C", repoDir, "rev-parse", "--verify", verifiedCommit + "^{commit}"], {
      encoding: "utf8",
      env,
    });
    if (revCheck.status === 0) {
      const show = spawnSync(gitBin, ["-C", repoDir, "show", verifiedCommit + ":" + filePath], {
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
        env,
      });
      if (show.status !== 0) {
        throw new Error("Could not read " + filePath + " at verifiedCommit " + verifiedCommit + ": " + (show.stderr || "").trim());
      }
      return show.stdout;
    }
    throw new Error("Unresolvable verifiedCommit ref in git repository: " + verifiedCommit);
  }
  const full = join(repoDir, filePath);
  if (!existsSync(full)) {
    throw new Error("Cannot hash missing file " + filePath);
  }
  return readFileSync(full, "utf8");
}

export function buildVerificationLedger(
  repoDir: string,
  verifiedCommit: string,
  targets: readonly string[],
): VerificationLedger {
  const records: EvidenceTargetRecord[] = [];
  for (const target of targets) {
    const hashIdx = target.indexOf("#");
    if (hashIdx <= 0) throw new Error("Invalid evidence target (expected path#anchor): " + target);
    const filePath = target.slice(0, hashIdx);
    const content = readTargetBytesForLedger(repoDir, verifiedCommit, filePath);
    const hashed = hashEvidenceTarget(target, content);
    if (!hashed) {
      throw new Error("Could not extract anchor for target " + target);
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

export function checkEvidenceDrift(repoDir: string, ledger: VerificationLedger): EvidenceDriftReport {
  const details: DriftTargetDetail[] = [];
  const drifted: string[] = [];

  for (const rec of ledger.targets) {
    const hashIdx = rec.target.indexOf("#");
    const filePath = hashIdx > 0 ? rec.target.slice(0, hashIdx) : rec.target;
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
    const current = hashEvidenceTarget(rec.target, content);
    if (!current) {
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

    const changed = current.normalizedSha256 !== rec.normalizedSha256;
    if (changed) drifted.push(rec.target);
    details.push({
      target: rec.target,
      kind: rec.kind,
      drifted: changed,
      reason: changed ? "semantic_changed" : "unchanged",
      expectedHash: rec.normalizedSha256,
      actualHash: current.normalizedSha256,
    });
  }

  return {
    status: drifted.length > 0 ? "stale" : "ready",
    drifted_targets: drifted.sort(),
    details,
  };
}

export function writeEvidenceDriftAudit(
  repoDir: string,
  ledger: VerificationLedger,
  relPath: string = DEFAULT_EVIDENCE_AUDIT_REL_PATH,
): EvidenceDriftReport {
  const report = checkEvidenceDrift(repoDir, ledger);
  const full = join(repoDir, relPath);
  writeTextAtomic(full, JSON.stringify(report, null, 2) + "\n");
  return report;
}

export function checkRawByteDrift(
  repoDir: string,
  ledger: VerificationLedger,
): { status: "ready" | "stale"; drifted_targets: string[] } {
  const drifted: string[] = [];
  for (const rec of ledger.targets) {
    const hashIdx = rec.target.indexOf("#");
    const filePath = hashIdx > 0 ? rec.target.slice(0, hashIdx) : rec.target;
    const full = join(repoDir, filePath);
    if (!existsSync(full)) {
      drifted.push(rec.target);
      continue;
    }
    const content = readFileSync(full, "utf8");
    const hashed = hashEvidenceTarget(rec.target, content);
    if (!hashed || (rec.rawSha256 && hashed.rawSha256 !== rec.rawSha256)) {
      drifted.push(rec.target);
    }
  }
  return { status: drifted.length > 0 ? "stale" : "ready", drifted_targets: drifted.sort() };
}

export function getRepoHeadSha(repoDir: string): string | null {
  const res = spawnSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_OPTIONAL_LOCKS: "0",
    },
  });
  return res.status === 0 ? res.stdout.trim() : null;
}
