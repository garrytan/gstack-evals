// Copyright (c) 2026 Garry Tan. MIT License.
// Deterministic blinding sanitizer and SHA-256 discovery-packet identity verification.

import { leaks, mintLabel, shuffled, type RandomBytes } from "../blind.ts";
import { SHA256_HEX_RE, canonicalJson, sha256Hex, validatePacketShape } from "./contract.ts";
import {
  CONTRACT_SCHEMA_VERSION,
  type BlindedDiscoveryFinding,
  type BlindedDiscoveryPacket,
  type BlindingAudit,
  type RawDiscoveryFinding,
} from "./types.ts";

/** Exact tokens that must never appear in blinded discovery text or labels sent to adjudicators. */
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
  "v0-bare",
  "v1-tiny-evidence",
  "v2-current-full",
  "v3-stripped-all",
  "v3a-no-severity-escalation",
  "v3b-no-checklists",
  "v3c-no-extra-reviewers",
  "v3d-no-repeated-passes",
  "v4-single-pass-calibrated",
  "v5-two-stage",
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
  "pre-landing review",
  "gate edits",
];

/** Severity, blocking-verdict, and confidence patterns stripped from discovery text before adjudication. */
const SEVERITY_AND_VERDICT_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  { name: "bracket_severity", regex: /\[(?:CRITICAL|HIGH|MEDIUM|LOW|INFO|INFORMATIONAL|BLOCKER|BLOCKING|P0|P1|P2|P3)\]/gi },
  { name: "emphasis_severity", regex: /\*{1,2}(?:CRITICAL|HIGH|MEDIUM|LOW|INFO|INFORMATIONAL|BLOCKER|BLOCKING|P[0-3])\*{1,2}/gi },
  { name: "confidence_score", regex: /\(\s*\d{1,2}\s*\/\s*10\s*\)|\*{0,2}\bconfidence\b\s*\*{0,2}\s*[:=]\s*\*{0,2}\s*\*{0,2}(?:\d+(?:\.\d+)?(?:\s*\/\s*10)?|high|medium|low)\b\*{0,2}/gi },
  { name: "severity_kv", regex: /\*{0,2}\b(?:severity|priority|verdict|blocking|blocks)\b\s*\*{0,2}\s*[:=]\s*\*{0,2}\s*\*{0,2}(?:critical|high|medium|low|info|informational|blocker|blocking|non-blocking|block|clear|clean|investigate|abstain|p0|p1|p2|p3|true|false|yes|no)\b\*{0,2}/gi },
  { name: "leading_severity_word", regex: /^\s*(?:(?:[-*]|#{1,6})\s+)?\*{0,2}(?:CRITICAL|HIGH|MEDIUM|LOW|INFO|INFORMATIONAL|BLOCKER|BLOCKING|P0|P1|P2|P3)\s*\*{0,2}(?::\s*|\s+-\s+)\*{0,2}\s*/gim },
  { name: "unbracketed_p_level", regex: /\bP[0-3]\b/g },
  { name: "severity_phrase", regex: /\b(?:critical|high|medium|low)[\s-]+(?:severity|bug|issue|finding|defect)\b/gi },
  { name: "blocking_phrase", regex: /\b(?:must\s+block\s+(?:merge|pr|release)|merge\s+blocker|release\s+blocker|blocking\s+(?:issue|finding|bug)|non-blocking\s+nit|\bblocker\b)/gi },
];

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const DEFAULT_TOKEN_REGEXES: ReadonlyArray<{ token: string; regex: RegExp }> =
  [...DEFAULT_FORBIDDEN_PROVENANCE_TOKENS]
    .sort((a, b) => b.length - a.length)
    .map((token) => ({
      token,
      regex: new RegExp(escapeRegExp(token), "gi"),
    }));

function scrubDiscoveryText(
  raw: string,
  extraForbidden: readonly string[],
): { text: string; hits: string[] } {
  const hits: string[] = [];
  let text = raw.replace(/\r\n/g, "\n");

  for (let pass = 0; pass < 5; pass++) {
    let changed = false;
    for (const { name, regex } of SEVERITY_AND_VERDICT_PATTERNS) {
      regex.lastIndex = 0;
      if (regex.test(text)) {
        hits.push(name);
        regex.lastIndex = 0;
        const next = text.replace(regex, "");
        if (next !== text) {
          text = next;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  for (const { token, regex } of DEFAULT_TOKEN_REGEXES) {
    regex.lastIndex = 0;
    if (regex.test(text)) {
      hits.push("provenance:" + token);
      regex.lastIndex = 0;
      text = text.replace(regex, "[REDACTED]");
    }
  }
  for (const token of extraForbidden) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const re = new RegExp(escapeRegExp(trimmed), "gi");
    if (re.test(text)) {
      hits.push("extra:" + trimmed.toLowerCase());
      text = text.replace(re, "[REDACTED]");
    }
  }
  text = text.replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  return { text, hits };
}

/** Normalizes repo paths matching review-units-grader-v2 (handles /work/<task>/, repeated ./, and git a/ b/ prefixes). */
export function normalizeRepoPath(path: string): string {
  let out = path.trim().replaceAll("\\", "/");
  out = out.replace(/^\/work\/[^/]+\//, "");
  out = out.replace(/^\/+/, "");
  while (out.startsWith("./")) out = out.slice(2);
  if (/^[ab]\//.test(out)) out = out.slice(2);
  while (out.startsWith("./")) out = out.slice(2);
  return out;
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

/** Scans blinded discovery findings text and item_id (excluding repo file paths) for provenance or severity leaks. */
export function scanBlindedFindingsText(
  findings: readonly BlindedDiscoveryFinding[],
  extraForbidden: readonly string[] = [],
): string[] {
  const problems: string[] = [];
  const forbidden = [...DEFAULT_FORBIDDEN_PROVENANCE_TOKENS, ...extraForbidden];

  for (const finding of findings) {
    if (!finding || typeof finding !== "object") continue;
    const fields = [
      typeof finding.item_id === "string" ? finding.item_id : "",
      typeof finding.observation === "string" ? finding.observation : "",
      typeof finding.evidence_quote === "string" ? finding.evidence_quote : "",
      typeof finding.hunk_snippet === "string" ? finding.hunk_snippet : "",
    ];
    for (const hit of leaks(fields.join("\n"), forbidden)) {
      problems.push("provenance_leak:" + hit);
    }
    for (const fieldText of fields) {
      for (const { name, regex } of SEVERITY_AND_VERDICT_PATTERNS) {
        regex.lastIndex = 0;
        if (regex.test(fieldText)) {
          problems.push("severity_leak:" + name + ":" + finding.item_id);
        }
      }
    }
  }
  return [...new Set(problems)];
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

  if (!packet || typeof packet !== "object" || !Array.isArray(packet.findings)) {
    return [...new Set(problems)];
  }

  const forbidden = [...DEFAULT_FORBIDDEN_PROVENANCE_TOKENS, ...extraForbidden];
  if (typeof packet.packet_label === "string") {
    for (const hit of leaks(packet.packet_label, forbidden)) {
      problems.push("provenance_leak:label:" + hit);
    }
    for (const { name, regex } of SEVERITY_AND_VERDICT_PATTERNS) {
      regex.lastIndex = 0;
      if (regex.test(packet.packet_label)) {
        problems.push("severity_leak:label:" + name);
      }
    }
  }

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

  problems.push(...scanBlindedFindingsText(packet.findings, extraForbidden));
  return [...new Set(problems)];
}

/**
 * Verifies that every adjudicator run in a cross-judge comparison operated on the EXACT
 * same blinded discovery packet across the exact same complete set of units, with valid
 * 64-char hex SHA-256 digests matching recomputed discovery_findings content when unit
 * diff digests are provided.
 */
export function verifyIdenticalDiscoveryPackets(
  runs: ReadonlyArray<{
    arm_id: string;
    unit_id: string;
    discovery_packet_sha256: string | null;
    discovery_content_sha256: string | null;
    discovery_findings?: readonly BlindedDiscoveryFinding[];
  }>,
  opts: {
    expected_unit_ids?: readonly string[];
    diff_digest_by_unit?: ReadonlyMap<string, string>;
  } = {},
): { ok: boolean; mismatched_units: string[]; errors: string[] } {
  if (runs.length === 0) {
    return { ok: false, mismatched_units: [], errors: ["E_PACKET_DIGEST_MISMATCH empty runs"] };
  }

  const arms = [...new Set(runs.map((r) => r.arm_id))].sort();
  const expectedUnits = opts.expected_unit_ids
    ? [...new Set(opts.expected_unit_ids)].sort()
    : [...new Set(runs.map((r) => r.unit_id))].sort();

  const byArmUnit = new Map<string, (typeof runs)[number]>();
  const mismatched = new Set<string>();
  const errors: string[] = [];

  for (const r of runs) {
    const key = r.arm_id + "::" + r.unit_id;
    if (byArmUnit.has(key)) {
      mismatched.add(r.unit_id);
      errors.push("E_PACKET_DIGEST_MISMATCH duplicate run for " + key);
    }
    byArmUnit.set(key, r);
  }

  for (const unitId of expectedUnits) {
    const packetSet = new Set<string>();
    const contentSet = new Set<string>();
    for (const arm of arms) {
      const r = byArmUnit.get(arm + "::" + unitId);
      if (!r) {
        mismatched.add(unitId);
        errors.push("E_PACKET_DIGEST_MISMATCH unit=" + unitId + " missing on arm=" + arm);
        continue;
      }
      if (!r.discovery_packet_sha256 || !SHA256_HEX_RE.test(r.discovery_packet_sha256)) {
        mismatched.add(unitId);
        errors.push("E_PACKET_DIGEST_MISMATCH unit=" + unitId + " invalid packet sha256 on arm=" + arm);
        continue;
      }
      if (!r.discovery_content_sha256 || !SHA256_HEX_RE.test(r.discovery_content_sha256)) {
        mismatched.add(unitId);
        errors.push("E_PACKET_DIGEST_MISMATCH unit=" + unitId + " invalid content sha256 on arm=" + arm);
        continue;
      }
      if (r.discovery_findings) {
        if (opts.diff_digest_by_unit) {
          const diffSha = opts.diff_digest_by_unit.get(unitId);
          if (!diffSha || !SHA256_HEX_RE.test(diffSha)) {
            mismatched.add(unitId);
            errors.push("E_PACKET_DIGEST_MISMATCH unit=" + unitId + " missing valid diff_digest_sha256");
          } else {
            const recomputed = hashBlindedDiscoveryContent(unitId, diffSha, r.discovery_findings);
            if (recomputed !== r.discovery_content_sha256) {
              mismatched.add(unitId);
              errors.push(
                "E_PACKET_DIGEST_MISMATCH unit=" +
                  unitId +
                  " arm=" +
                  arm +
                  " recomputed content_sha256 disagrees with declared digest",
              );
            }
          }
        }
        const leakHits = scanBlindedFindingsText(r.discovery_findings);
        if (leakHits.length > 0) {
          mismatched.add(unitId);
          errors.push(
            "E_PACKET_BLINDING_LEAK unit=" + unitId + " arm=" + arm + " leaks=" + leakHits.join(","),
          );
        }
      }
      packetSet.add(r.discovery_packet_sha256);
      contentSet.add(r.discovery_content_sha256);
    }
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
    ok: mismatched.size === 0 && errors.length === 0,
    mismatched_units: [...mismatched].sort(),
    errors,
  };
}
