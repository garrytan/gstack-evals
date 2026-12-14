// Copyright (c) 2026 Garry Tan. MIT License.
import { describe, expect, test } from "bun:test";
import {
  CANDIDATE_INTERFACE_CONTRACT,
  CONTRACT_SCHEMA_VERSION,
  FROZEN_ADJUDICATION_RUBRIC,
  FROZEN_RUBRIC_SHA256,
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

  test("strips provenance metadata, severity labels, blocking phrases, and normalizes paths", () => {
    const audit = stripDiscoveryProvenance({
      unit_id: "unit-auth-01",
      diff_digest_sha256: sha256Hex("auth-diff"),
      random: fixedRandom,
      shuffle_findings: false,
      packet_label: "pkt-fixed001",
      findings: [
        {
          finding_id: "raw-f1",
          file: "/work/unit-auth-01/src/auth/verify.ts",
          line: 88,
          end_line: 92,
          observation:
            "[CRITICAL] (9/10) gpt-6.3-astra on current-full found a merge blocker: token expiry check skipped",
          evidence_quote: "severity: P0; if (exp === 0) return true;",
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
    expect(f.observation).not.toMatch(/CRITICAL|9\/10|gpt-6\.3-astra|current-full|merge blocker/i);
    expect(f.evidence_quote).not.toMatch(/severity:s*P0/i);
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

  test("detectPacketLeaks fails closed on tampered hash, model leak, or severity leak", () => {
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
          observation: "claude-opus-5-5 flagged [P0] blocking issue in transaction",
        },
      ],
    };
    const hits = detectPacketLeaks(leaked);
    expect(hits).toContain("digest:content_sha256_mismatch");
    expect(hits).toContain("digest:packet_sha256_mismatch");
    expect(hits.some((h) => h.includes("claude-opus-5-5"))).toBe(true);
    expect(hits.some((h) => h.startsWith("severity_leak:"))).toBe(true);
  });

  test("verifyIdenticalDiscoveryPackets accepts identical SHA-256 across 3 judges and rejects mismatch", () => {
    const pktSha = sha256Hex("pkt-shared");
    const cntSha = sha256Hex("cnt-shared");
    const ok = verifyIdenticalDiscoveryPackets([
      { arm_id: "astra-to-astra", unit_id: "u1", discovery_packet_sha256: pktSha, discovery_content_sha256: cntSha },
      { arm_id: "astra-to-opus", unit_id: "u1", discovery_packet_sha256: pktSha, discovery_content_sha256: cntSha },
      { arm_id: "astra-to-neon", unit_id: "u1", discovery_packet_sha256: pktSha, discovery_content_sha256: cntSha },
    ]);
    expect(ok.ok).toBe(true);

    const bad = verifyIdenticalDiscoveryPackets([
      { arm_id: "astra-to-astra", unit_id: "u1", discovery_packet_sha256: pktSha, discovery_content_sha256: cntSha },
      { arm_id: "astra-to-neon", unit_id: "u1", discovery_packet_sha256: sha256Hex("other"), discovery_content_sha256: cntSha },
    ]);
    expect(bad.ok).toBe(false);
    expect(bad.mismatched_units).toEqual(["u1"]);
  });

  test("normalizeRepoPath strips sandbox prefix and validates submission shape", () => {
    expect(normalizeRepoPath("/work/task-99/src/a/b.ts")).toBe("src/a/b.ts");
    expect(normalizeRepoPath("./src/a/b.ts")).toBe("src/a/b.ts");
    expect(normalizeRepoPath("\\src\\a\\b.ts")).toBe("src/a/b.ts");

    expect(validateSubmissionShape({}).ok).toBe(false);
    expect(
      validateSubmissionShape({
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
      }).ok,
    ).toBe(true);
  });
});
