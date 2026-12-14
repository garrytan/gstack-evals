// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import {
  CANDIDATE_INTERFACE_CONTRACT,
  CONTRACT_SCHEMA_VERSION,
  FROZEN_ADJUDICATION_RUBRIC,
  FROZEN_RUBRIC_SHA256,
  PINNED_NEON_ZDR_MODEL_ID,
  PRIOR_OPENED_HELDOUT_SHA256,
  REQUIRED_SAFETY_INVARIANTS,
  buildCandidateInterfaceContract,
  canonicalJson,
  detectPacketLeaks,
  hashBlindedDiscoveryContent,
  normalizeRepoPath,
  sha256Hex,
  stripDiscoveryProvenance,
  validateContractDigest,
  validatePacketShape,
  validateSubmissionShape,
  verifyIdenticalDiscoveryPackets,
} from "../../../src/scoring/review-calibration/index.ts";

describe("review-calibration candidate interface contract", () => {
  test("contract and frozen rubric digests are deterministic and self-verify", () => {
    const rebuilt = buildCandidateInterfaceContract();
    expect(rebuilt.schema_version).toBe(CONTRACT_SCHEMA_VERSION);
    expect(rebuilt.contract_sha256).toBe(CANDIDATE_INTERFACE_CONTRACT.contract_sha256);
    expect(rebuilt.frozen_rubric_sha256).toBe(FROZEN_RUBRIC_SHA256);
    expect(rebuilt.scope.primary_subject).toBe("openai/gpt-6.3-astra");
    expect(rebuilt.scope.zero_family_wide_generalization).toBe(true);
    expect(rebuilt.scope.neon_route_policy.provider).toBe("openrouter");
    expect(rebuilt.scope.neon_route_policy.zdr).toBe(true);
    expect(rebuilt.scope.neon_route_policy.pinned_model_id).toBe(PINNED_NEON_ZDR_MODEL_ID);
    expect(rebuilt.scope.neon_route_policy.forbid_env_keys).toContain("GEMINI_API_KEY");
    expect(rebuilt.disjoint_cohort_guard.excluded_prior_suite_sha256).toBe(
      PRIOR_OPENED_HELDOUT_SHA256,
    );
    expect(FROZEN_ADJUDICATION_RUBRIC.four_measurements.map((m) => m.id)).toEqual([
      "discovery",
      "adjudication",
      "abstention",
      "economics",
    ]);

    const ok = validateContractDigest(rebuilt);
    expect(ok.ok).toBe(true);
    expect(validateContractDigest({ ...rebuilt, contract_sha256: "f".repeat(64) }).ok).toBe(false);
  });

  test("canonicalJson produces identical output regardless of object key order", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(
      canonicalJson({ a: { c: 3, d: 2 }, b: 1 }),
    );
  });
});

describe("stripDiscoveryProvenance and packet blinding", () => {
  const fixedRandom = (n: number): Uint8Array => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = (i * 17 + 5) % 250;
    return out;
  };

  test("strips provenance metadata, unbracketed/multiline severity labels, blocking phrases, and normalizes paths", () => {
    const audit = stripDiscoveryProvenance({
      unit_id: "unit-auth-01",
      diff_digest_sha256: sha256Hex("auth-diff"),
      random: fixedRandom,
      shuffle_findings: false,
      packet_label: "pkt-fixed001",
      findings: [
        {
          finding_id: "raw-f1",
          file: "/work/unit-auth-01/b/src/auth/verify.ts",
          line: 88,
          end_line: 92,
          observation:
            "[CRITICAL] (9/10) gpt-6.3-astra on current-full via gstack (v3-stripped-all) found a merge blocker\nHIGH: P0 critical bug skipping token expiry",
          evidence_quote: "severity: P0; if (exp === 0) return true; // openrouter codex",
          hunk_snippet: "+ if (exp === 0) return true; // Pre-Landing Review",
          severity: "CRITICAL",
          confidence: 9,
          blocking: true,
          verdict: "block",
          model_id: "openai/gpt-6.3-astra",
          arm_id: "current-full",
          tool_name: "gstack-review-precision",
          pass_index: 2,
          session_id: "sess-123",
          timestamp_utc: "2026-12-14T00:00:00Z",
          metadata: { raw: true },
        },
      ],
    });

    expect(audit.ok).toBe(true);
    expect(audit.residual_leaks).toEqual([]);
    expect(audit.stripped_fields_count).toBe(11);
    expect(audit.packet.findings).toHaveLength(1);
    const f = audit.packet.findings[0]!;
    expect(f.file).toBe("src/auth/verify.ts");
    expect(f.line).toBe(88);
    expect(f.observation).not.toMatch(/CRITICAL|9\/10|gpt-6\.3-astra|current-full|merge blocker|gstack|v3-stripped-all|\bP0\b|^HIGH:/im);
    expect(f.evidence_quote).not.toMatch(/severity:\s*P0|openrouter|codex/i);
    expect(validatePacketShape(audit.packet).ok).toBe(true);
    expect(detectPacketLeaks(audit.packet)).toEqual([]);
    expect(audit.packet.content_sha256).toBe(
      hashBlindedDiscoveryContent(
        audit.packet.unit_id,
        audit.packet.diff_digest_sha256,
        audit.packet.findings,
      ),
    );
  });

  test("detectPacketLeaks fails closed on tampered hash, model leak, or unbracketed severity leak without crashing on non-array findings", () => {
    const audit = stripDiscoveryProvenance({
      unit_id: "unit-02",
      diff_digest_sha256: sha256Hex("diff-02"),
      findings: [
        {
          finding_id: "raw-1",
          file: "src/db/tx.ts",
          line: 14,
          observation: "Transaction rollback skipped when commit throws",
          evidence_quote: "await client.query('COMMIT');",
        },
      ],
    });
    const leaked = {
      ...audit.packet,
      findings: [
        {
          ...audit.packet.findings[0]!,
          observation: "claude-opus-5-5 flagged P0 critical bug\nHIGH: blocker in transaction",
        },
      ],
    };
    const hits = detectPacketLeaks(leaked);
    expect(hits).toContain("digest:content_sha256_mismatch");
    expect(hits).toContain("digest:packet_sha256_mismatch");
    expect(hits.some((h) => h.includes("claude-opus-5-5"))).toBe(true);
    expect(hits.some((h) => h.startsWith("severity_leak:"))).toBe(true);

    // Non-array findings should fail closed cleanly without throwing TypeError
    const malformedHits = detectPacketLeaks({ ...audit.packet, findings: null as unknown as [] });
    expect(malformedHits).toContain("shape:findings must be an array");
  });

  test("verifyIdenticalDiscoveryPackets accepts identical SHA-256 across 3 judges and rejects mismatch, non-hex digest, missing unit, or content tamper", () => {
    const diffSha = sha256Hex("diff-u1");
    const disc = [
      {
        item_id: "f-1",
        file: "src/a.ts",
        line: 10,
        end_line: 10,
        observation: "Null pointer dereference on empty response",
        evidence_quote: "return res.body.id;",
        hunk_snippet: null,
      },
    ];
    const cntSha = hashBlindedDiscoveryContent("u1", diffSha, disc);
    const pktSha = sha256Hex("pkt-shared");
    const ok = verifyIdenticalDiscoveryPackets(
      [
        { arm_id: "astra-to-astra", unit_id: "u1", discovery_packet_sha256: pktSha, discovery_content_sha256: cntSha, discovery_findings: disc },
        { arm_id: "astra-to-opus", unit_id: "u1", discovery_packet_sha256: pktSha, discovery_content_sha256: cntSha, discovery_findings: disc },
        { arm_id: "astra-to-neon", unit_id: "u1", discovery_packet_sha256: pktSha, discovery_content_sha256: cntSha, discovery_findings: disc },
      ],
      { expected_unit_ids: ["u1"], diff_digest_by_unit: new Map([["u1", diffSha]]) },
    );
    expect(ok.ok).toBe(true);

    const badHash = verifyIdenticalDiscoveryPackets([
      { arm_id: "astra-to-astra", unit_id: "u1", discovery_packet_sha256: pktSha, discovery_content_sha256: cntSha },
      { arm_id: "astra-to-neon", unit_id: "u1", discovery_packet_sha256: sha256Hex("other"), discovery_content_sha256: cntSha },
    ]);
    expect(badHash.ok).toBe(false);
    expect(badHash.mismatched_units).toEqual(["u1"]);

    const badFormat = verifyIdenticalDiscoveryPackets([
      { arm_id: "astra-to-astra", unit_id: "u1", discovery_packet_sha256: "not-a-sha", discovery_content_sha256: cntSha },
      { arm_id: "astra-to-neon", unit_id: "u1", discovery_packet_sha256: "not-a-sha", discovery_content_sha256: cntSha },
    ]);
    expect(badFormat.ok).toBe(false);

    const missingUnit = verifyIdenticalDiscoveryPackets(
      [
        { arm_id: "astra-to-astra", unit_id: "u1", discovery_packet_sha256: pktSha, discovery_content_sha256: cntSha },
        { arm_id: "astra-to-neon", unit_id: "u1", discovery_packet_sha256: pktSha, discovery_content_sha256: cntSha },
      ],
      { expected_unit_ids: ["u1", "u2"] },
    );
    expect(missingUnit.ok).toBe(false);
    expect(missingUnit.mismatched_units).toEqual(["u2"]);

    const tamperedContent = verifyIdenticalDiscoveryPackets(
      [
        { arm_id: "astra-to-astra", unit_id: "u1", discovery_packet_sha256: pktSha, discovery_content_sha256: cntSha, discovery_findings: disc },
        {
          arm_id: "astra-to-neon",
          unit_id: "u1",
          discovery_packet_sha256: pktSha,
          discovery_content_sha256: cntSha,
          discovery_findings: [{ ...disc[0]!, observation: "tampered observation" }],
        },
      ],
      { expected_unit_ids: ["u1"], diff_digest_by_unit: new Map([["u1", diffSha]]) },
    );
    expect(tamperedContent.ok).toBe(false);
  });

  test("normalizeRepoPath strips sandbox, repeated dot-slash, and git diff prefixes; validateSubmissionShape enforces runtime invariants", () => {
    expect(normalizeRepoPath("/work/task-99/src/a/b.ts")).toBe("src/a/b.ts");
    expect(normalizeRepoPath("././src/a/b.ts")).toBe("src/a/b.ts");
    expect(normalizeRepoPath("b/src/a/b.ts")).toBe("src/a/b.ts");
    expect(normalizeRepoPath("a/./src/a/b.ts")).toBe("src/a/b.ts");
    expect(normalizeRepoPath("\\src\\a\\b.ts")).toBe("src/a/b.ts");

    expect(validateSubmissionShape({}).ok).toBe(false);
    const valid = {
      schema_version: CONTRACT_SCHEMA_VERSION,
      arm_id: "bare",
      mode: "single_pass",
      unit_id: "u1",
      cluster_id: "c1",
      stratum: "clean_pr",
      discoverer_model: "openai/gpt-6.3-astra",
      adjudicator_model: null,
      route_policy: {
        model_id: "openai/gpt-6.3-astra",
        provider: "openai",
        zdr: false,
        env_key_name: "OPENAI_API_KEY",
      },
      discovery_packet_sha256: null,
      discovery_content_sha256: null,
      discovery_findings: [],
      adjudicated_findings: [],
      declared_verdict: "clean",
      abstention_reason: null,
      counterevidence_summary: "Checked all diff hunks; zero behavioral regressions present.",
      review_rounds: 1,
      elapsed_seconds: 30,
      api_cost_usd: 0.9,
      human_interruptions: 0,
      scope_claim: "astra_only",
      safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
      bundles_removed: [],
      bundles_retained: [],
    };
    expect(validateSubmissionShape(valid).ok).toBe(true);
    expect(validateSubmissionShape({ ...valid, api_cost_usd: -1 }).ok).toBe(false);
    expect(validateSubmissionShape({ ...valid, api_cost_usd: Number.NaN }).ok).toBe(false);
    expect(validateSubmissionShape({ ...valid, declared_verdict: "approve" }).ok).toBe(false);
    expect(validateSubmissionShape({ ...valid, mode: "two_stage", adjudicator_model: "openai/gpt-6.3-astra" }).ok).toBe(false);
    // Strict allowlist + duplicate item_id checks
    expect(
      validateSubmissionShape({
        ...valid,
        discovery_findings: [
          {
            item_id: "f-1",
            file: "src/a.ts",
            line: 1,
            end_line: 1,
            observation: "obs",
            evidence_quote: "quote",
            hunk_snippet: null,
            extra_secret: "leak",
          },
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateSubmissionShape({
        ...valid,
        discovery_findings: [
          { item_id: "dup", file: "src/a.ts", line: 1, end_line: 1, observation: "obs1", evidence_quote: "q1", hunk_snippet: null },
          { item_id: "dup", file: "src/a.ts", line: 2, end_line: 2, observation: "obs2", evidence_quote: "q2", hunk_snippet: null },
        ],
      }).ok,
    ).toBe(false);
  });

  test("scrubDiscoveryText handles bold Markdown severity/confidence, verdict: block, chained prefixes, item_id leaks, and non-string hunk_snippet rejection", () => {
    const audit = stripDiscoveryProvenance({
      unit_id: "unit-chain",
      diff_digest_sha256: sha256Hex("chain"),
      findings: [
        {
          finding_id: "raw-chain",
          file: "src/chain.ts",
          line: 10,
          observation: "**CRITICAL:** HIGH: **Severity:** CRITICAL **Confidence:** 9/10, **Verdict:** block on state transition",
          evidence_quote: "verdict: clean; return ok;",
        },
      ],
    });
    expect(audit.ok).toBe(true);
    expect(audit.residual_leaks).toEqual([]);
    const scrubbed = audit.packet.findings[0]!;
    expect(scrubbed.observation).not.toMatch(/Severity|CRITICAL|HIGH|Confidence|9\/10|Verdict|\*\*/i);
    expect(scrubbed.evidence_quote).not.toMatch(/verdict:\s*clean/i);
    expect(detectPacketLeaks({ ...audit.packet, packet_label: "pkt-CRITICAL-P0" }).some((h) => h.startsWith("severity_leak:label:"))).toBe(true);
    expect(
      detectPacketLeaks({
        ...audit.packet,
        findings: [{ ...scrubbed, item_id: "f-gpt-6.3-astra" }],
      }).some((h) => h.includes("gpt-6.3-astra")),
    ).toBe(true);
    expect(
      validatePacketShape({
        ...audit.packet,
        findings: [{ ...scrubbed, hunk_snippet: { model: "gpt-6.3-astra" } as unknown as string }],
      }).ok,
    ).toBe(false);
    // Null finding element fails closed cleanly without throwing TypeError
    expect(
      detectPacketLeaks({ ...audit.packet, findings: [null as unknown as typeof scrubbed] }),
    ).toContain("shape:finding[0] is not an object");
    // Preserves hyphenated English like "Low-level" while stripping qualitative confidence and hyphenated severity
    const qual = stripDiscoveryProvenance({
      unit_id: "unit-qual",
      diff_digest_sha256: sha256Hex("qual"),
      findings: [
        {
          finding_id: "q1",
          file: "src/io.ts",
          line: 5,
          observation: "Low-level buffer helper misses bounds check (Confidence: high, high-severity)",
          evidence_quote: "buf[i] = val;",
        },
      ],
    });
    expect(qual.ok).toBe(true);
    expect(qual.packet.findings[0]!.observation).toContain("Low-level");
    expect(qual.packet.findings[0]!.observation).not.toMatch(/Confidence:\s*high|high-severity/i);
  });
});
