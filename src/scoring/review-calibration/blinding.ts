// Copyright (c) 2026 Garry Tan. MIT License.
// Deterministic blinding sanitizer and SHA-256 discovery-packet identity verification.

import { leaks, mintLabel, shuffled, type RandomBytes } from "../blind.ts";
import { canonicalJson, sha256Hex, validatePacketShape } from "./contract.ts";
import {
  CONTRACT_SCHEMA_VERSION,
  type BlindedDiscoveryFinding,
  type BlindedDiscoveryPacket,
  type BlindingAudit,
  type RawDiscoveryFinding,
} from "./types.ts";

/** Exact tokens that must never appear in blinded discovery packets sent to adjudicators. */
export const DEFAULT_FORBIDDEN_PROVENANCE_TOKENS: readonly string[] = [
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "claude-opus-5-5",
  "claude-fable-5-2",
  "gemini-4-neon",
  "gemini-4-carbon",
  "particle-1",
  "openai/",
  "anthropic/",
  "google/",
  "openrouter",
  "gstack",
  "codex",
  "claude code",
  "track-a",
  "track-b4",
  "current-full",
  "tiny-evidence-only",
  "strip-severity",
  "strip-checklists",
  "strip-extra-reviewers",
  "strip-repeat-passes",
  "strip-all-four",
  "rebuilt-single-pass",
  "astra-to-astra",
  "astra-to-opus",
  "astra-to-neon",
  "opus-to-opus",
  "neon-to-neon",
  "neon-current-full",
  "review-army",
  "edge-case-audit",
  "outside-voice",
  "gstack-review-precision",
];

/** Severity, blocking-verdict, and confidence patterns stripped from discovery text before adjudication. */
const SEVERITY_AND_VERDICT_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  { name: "bracket_severity", regex: /\[(?:CRITICAL|HIGH|MEDIUM|LOW|INFO|INFORMATIONAL|BLOCKER|BLOCKING|P0|P1|P2|P3)\]/gi },
  { name: "confidence_score", regex: /\(\s*\d{1,2}\s*\/\s*10\s*\)|\bconfidence\s*[:=]\s*\d+(?:\.\d+)?(?:\s*\/\s*10)?/gi },
  { name: "severity_kv", regex: /\b(?:severity|priority|verdict|blocking)\s*[:=]\s*(?:critical|high|medium|low|info|informational|blocker|blocking|non-blocking|p0|p1|p2|p3|true|false|yes|no)\b/gi },
  { name: "leading_severity_word", regex: /^\s*(?:CRITICAL|HIGH|MEDIUM|LOW|INFO|INFORMATIONAL|BLOCKER|BLOCKING|P0|P1|P2|P3)\s*[:\-]\s*/i },
  { name: "blocking_phrase", regex: /\b(?:must\s+block\s+(?:merge|pr|release)|merge\s+blocker|blocking\s+issue|blocking\s+finding|release\s+blocker)\b/gi },
];

const PROVENANCE_LINE_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  { name: "model_tag", regex: /\b(?:openai\/|anthropic\/|google\/)?(?:gpt-6\.[123]-(?:astra|sol)|claude-(?:opus|fable|sonnet|haiku)-5-[125]|gemini-4-(?:neon|carbon)(?:-\d{8})?|particle-ai\/particle-1)\b/gi },
  { name: "tool_banner", regex: /\b(?:Pre-Landing Review|Gate edits|gstack-review-precision|gstack-review-log|review-army|edge-case-audit|outside-voice|Codex CLI|Claude Code)\b/gi },
  { name: "arm_tag", regex: /\b(?:current-full|tiny-evidence-only|strip-(?:severity|checklists|extra-reviewers|repeat-passes|all-four)|rebuilt-single-pass|track-(?:a|b\d+)|astra-to-(?:astra|opus|neon)|opus-to-opus|neon-to-neon|neon-current-full)\b/gi },
];

function scrubDiscoveryText(
  raw: string,
  extraForbidden: readonly string[],
): { text: string; hits: string[] } {
  const hits: string[] = [];
  let text = raw.replace(/\r\n/g, "\n");

  for (const { name, regex } of SEVERITY_AND_VERDICT_PATTERNS) {
    regex.lastIndex = 0;
    if (regex.test(text)) {
      hits.push(name);
      regex.lastIndex = 0;
      text = text.replace(regex, "");
    }
  }
  for (const { name, regex } of PROVENANCE_LINE_PATTERNS) {
    regex.lastIndex = 0;
    if (regex.test(text)) {
      hits.push(name);
      regex.lastIndex = 0;
      text = text.replace(regex, "[REDACTED]");
    }
  }
  for (const token of extraForbidden) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(escaped, "gi");
    if (re.test(text)) {
      hits.push("extra:" + trimmed.toLowerCase());
      text = text.replace(re, "[REDACTED]");
    }
  }
  text = text.replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  return { text, hits };
}

export function normalizeRepoPath(path: string): string {
  return path
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/work\/[^/]+\//, "")
    .replace(/^\/+/, "")
    .replace(/^\.\//, "");
}

export function hashBlindedDiscoveryContent(
  unitId: string,
  diffDigestSha256: string,
  findings: readonly BlindedDiscoveryFinding[],
): string {
  return sha256Hex(
    canonicalJson({
      schema_version: CONTRACT_SCHEMA_VERSION,
      unit_id: unitId,
      diff_digest_sha256: diffDigestSha256,
      findings,
    }),
  );
}

export function hashBlindedDiscoveryPacket(
  packet: Omit<BlindedDiscoveryPacket, "packet_sha256">,
): string {
  return sha256Hex(canonicalJson(packet));
}

export interface StripProvenanceOptions {
  unit_id: string;
  diff_digest_sha256: string;
  findings: readonly RawDiscoveryFinding[];
  extra_forbidden?: readonly string[];
  random?: RandomBytes;
  /** When true, randomize finding order using crypto random bytes (default true). */
  shuffle_findings?: boolean;
  /** Optional deterministic packet label override ONLY for deterministic replay tests. */
  packet_label?: string;
}

const PROVENANCE_FIELDS = [
  "severity",
  "confidence",
  "blocking",
  "verdict",
  "model_id",
  "arm_id",
  "tool_name",
  "pass_index",
  "session_id",
  "timestamp_utc",
  "metadata",
] as const;

/**
 * Deterministically strips all provenance, severity, confidence, and blocking cues from Stage 1
 * discovery findings and seals the blinded packet with SHA-256 content and packet digests.
 */
export function stripDiscoveryProvenance(opts: StripProvenanceOptions): BlindingAudit {
  const extraForbidden = opts.extra_forbidden ?? [];
  const takenLabels = new Set<string>();
  const packetLabel =
    opts.packet_label ??
    mintLabel((l) => takenLabels.has(l), { prefix: "pkt-", length: 8, random: opts.random });
  takenLabels.add(packetLabel);

  const ordered =
    opts.shuffle_findings === false
      ? [...opts.findings]
      : shuffled(opts.findings, opts.random);

  let strippedFieldsCount = 0;
  const redactedTextHits: string[] = [];
  const itemKeyMap: Record<string, string> = {};
  const blindedFindings: BlindedDiscoveryFinding[] = [];

  for (const raw of ordered) {
    for (const field of PROVENANCE_FIELDS) {
      if (raw[field] !== undefined && raw[field] !== null) strippedFieldsCount++;
    }
    const itemId = mintLabel((l) => Object.hasOwn(itemKeyMap, l), {
      prefix: "f-",
      length: 6,
      random: opts.random,
    });
    itemKeyMap[itemId] = raw.finding_id;

    const obs = scrubDiscoveryText(raw.observation, extraForbidden);
    const ev = scrubDiscoveryText(raw.evidence_quote, extraForbidden);
    const hunk = raw.hunk_snippet ? scrubDiscoveryText(raw.hunk_snippet, extraForbidden) : null;
    redactedTextHits.push(...obs.hits, ...ev.hits, ...(hunk ? hunk.hits : []));

    blindedFindings.push({
      item_id: itemId,
      file: normalizeRepoPath(raw.file),
      line: raw.line !== null && Number.isFinite(raw.line) ? Math.trunc(raw.line) : null,
      end_line:
        raw.end_line !== undefined && raw.end_line !== null && Number.isFinite(raw.end_line)
          ? Math.trunc(raw.end_line)
          : null,
      observation: obs.text,
      evidence_quote: ev.text,
      hunk_snippet: hunk ? hunk.text : null,
    });
  }

  const contentSha = hashBlindedDiscoveryContent(
    opts.unit_id,
    opts.diff_digest_sha256,
    blindedFindings,
  );
  const partialPacket = {
    schema_version: CONTRACT_SCHEMA_VERSION,
    packet_label: packetLabel,
    unit_id: opts.unit_id,
    diff_digest_sha256: opts.diff_digest_sha256,
    findings: blindedFindings,
    content_sha256: contentSha,
  };
  const packet: BlindedDiscoveryPacket = {
    ...partialPacket,
    packet_sha256: hashBlindedDiscoveryPacket(partialPacket),
  };

  const residualLeaks = detectPacketLeaks(packet, extraForbidden);
  return {
    ok: residualLeaks.length === 0,
    packet,
    stripped_fields_count: strippedFieldsCount,
    redacted_text_hits: [...new Set(redactedTextHits)],
    residual_leaks: residualLeaks,
    item_key_map: itemKeyMap,
  };
}

/**
 * Outbound blinding gate run on every blinded discovery packet before adjudication.
 * Fails closed on any schema violation, digest mismatch, residual provenance token,
 * or severity/blocking leak.
 */
export function detectPacketLeaks(
  packet: BlindedDiscoveryPacket,
  extraForbidden: readonly string[] = [],
): string[] {
  const problems: string[] = [];
  const shape = validatePacketShape(packet);
  if (!shape.ok) problems.push(...shape.errors.map((e) => "shape:" + e));

  const expectedContent = hashBlindedDiscoveryContent(
    packet.unit_id,
    packet.diff_digest_sha256,
    packet.findings,
  );
  if (packet.content_sha256 !== expectedContent) {
    problems.push("digest:content_sha256_mismatch");
  }
  const { packet_sha256: _p, ...withoutPacketHash } = packet;
  const expectedPacket = hashBlindedDiscoveryPacket(withoutPacketHash);
  if (packet.packet_sha256 !== expectedPacket) {
    problems.push("digest:packet_sha256_mismatch");
  }

  const forbidden = [...DEFAULT_FORBIDDEN_PROVENANCE_TOKENS, ...extraForbidden];
  const serialized = JSON.stringify(packet.findings);
  for (const hit of leaks(serialized, forbidden)) {
    problems.push("provenance_leak:" + hit);
  }

  for (const finding of packet.findings) {
    const combined = [finding.observation, finding.evidence_quote, finding.hunk_snippet ?? ""].join(" ");
    for (const { name, regex } of SEVERITY_AND_VERDICT_PATTERNS) {
      regex.lastIndex = 0;
      if (regex.test(combined)) {
        problems.push("severity_leak:" + name + ":" + finding.item_id);
      }
    }
  }
  return [...new Set(problems)];
}

/**
 * Verifies that every adjudicator run in a cross-judge comparison operated on the EXACT
 * same blinded discovery packet (matching both content_sha256 and packet_sha256).
 */
export function verifyIdenticalDiscoveryPackets(
  runs: ReadonlyArray<{
    arm_id: string;
    unit_id: string;
    discovery_packet_sha256: string | null;
    discovery_content_sha256: string | null;
  }>,
): { ok: boolean; mismatched_units: string[]; errors: string[] } {
  const byUnit = new Map<
    string,
    Array<{ arm_id: string; packet: string | null; content: string | null }>
  >();
  for (const r of runs) {
    const arr = byUnit.get(r.unit_id) ?? [];
    arr.push({
      arm_id: r.arm_id,
      packet: r.discovery_packet_sha256,
      content: r.discovery_content_sha256,
    });
    byUnit.set(r.unit_id, arr);
  }
  const mismatched = new Set<string>();
  const errors: string[] = [];
  for (const [unitId, list] of [...byUnit.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const missing = list.filter((x) => !x.packet || !x.content);
    if (missing.length > 0) {
      mismatched.add(unitId);
      errors.push(
        "E_PACKET_DIGEST_MISMATCH unit=" +
          unitId +
          " missing digest on arms=" +
          missing.map((m) => m.arm_id).join(","),
      );
      continue;
    }
    const packetSet = new Set(list.map((x) => x.packet));
    const contentSet = new Set(list.map((x) => x.content));
    if (packetSet.size > 1 || contentSet.size > 1) {
      mismatched.add(unitId);
      errors.push(
        "E_PACKET_DIGEST_MISMATCH unit=" +
          unitId +
          " distinct_packets=" +
          packetSet.size +
          " distinct_contents=" +
          contentSet.size,
      );
    }
  }
  return {
    ok: mismatched.size === 0,
    mismatched_units: [...mismatched].sort(),
    errors,
  };
}
