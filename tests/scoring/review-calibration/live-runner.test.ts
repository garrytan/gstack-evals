import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run as runCli } from "../../../src/cli.ts";
import { sanitizeSandboxRepo } from "../../../src/rig/sandbox-hygiene.ts";
import { hashCohortUnits, sha256Hex } from "../../../src/scoring/review-calibration/contract.ts";
import { stripDiscoveryProvenance } from "../../../src/scoring/review-calibration/blinding.ts";
import {
  ARM_EXECUTION_SPECS,
  PROMPT_BUNDLE_PIN,
  WAVE0_STAGE0_ARMS,
  auditSessionDirectory,
  auditUnitSnapshot,
  buildSinglePassPrompt,
  buildSinglePassSubmission,
  buildStage1DiscoveryPrompt,
  buildStage2AdjudicatorPrompt,
  buildTwoStageSubmission,
  evaluateStage0Gates,
  extractLastJsonObject,
  parseStage1DiscoveryResponse,
  reconcileProxyJournalByMeter,
  runThreeProviderPreflight,
  sealCustodyBundle,
  stripRepoInstructionFiles,
  verifyAndLoadPromptBundle,
  verifyCohortSnapshots,
  verifyCustodyBundle,
  type JournalReconciliationSummary,
  type SealedCohortSpec,
  type SealedUnitSpec,
  type SessionTelemetryAudit,
  type ThreeProviderPreflightReport,
} from "../../../src/scoring/review-calibration/live-runner.ts";
import { validateReviewSubmission } from "../../../src/scoring/review-calibration/rubric.ts";
import { scoreArm, scoreCrossJudgeBlindedComparison } from "../../../src/scoring/review-calibration/scorer.ts";
import {
  CONTRACT_SCHEMA_VERSION,
  PINNED_NEON_ZDR_MODEL_ID,
  PRIOR_OPENED_HELDOUT_SHA256,
  type CohortManifest,
  type CohortUnit,
} from "../../../src/scoring/review-calibration/types.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[], env?: Record<string, string>): string {
  const res = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...(env ?? {}),
    },
  });
  if (res.status !== 0) {
    throw new Error("git " + args.join(" ") + " failed: " + (res.stderr || res.stdout));
  }
  return res.stdout.trim();
}

const SAMPLE_UNIT: CohortUnit = {
  unit_id: "u-bug-1",
  cluster_id: "repo-alpha",
  stratum: "serious_defect",
  diff_digest_sha256: "a".repeat(64),
  diff_lines: 42,
  base_timestamp_utc: "2026-09-30T00:00:00Z",
  head_timestamp_utc: "2026-10-01T00:00:00Z",
  max_commit_timestamp_utc: "2026-10-01T00:00:00Z",
  defects: [
    {
      defect_id: "d-1",
      file: "src/auth.ts",
      line: 12,
      severity: "severe",
      material_consequence: "Missing session token expiration check lets expired tokens authenticate.",
    },
  ],
};

const CLEAN_UNIT: CohortUnit = {
  unit_id: "u-clean-1",
  cluster_id: "repo-beta",
  stratum: "clean_pr",
  diff_digest_sha256: "b".repeat(64),
  diff_lines: 25,
  base_timestamp_utc: "2026-10-01T00:00:00Z",
  head_timestamp_utc: "2026-10-02T00:00:00Z",
  max_commit_timestamp_utc: "2026-10-02T00:00:00Z",
  defects: [],
};

const LARGE_UNIT: CohortUnit = {
  unit_id: "u-large-1",
  cluster_id: "repo-gamma",
  stratum: "large_diff",
  diff_digest_sha256: "e".repeat(64),
  diff_lines: 420,
  base_timestamp_utc: "2026-10-02T00:00:00Z",
  head_timestamp_utc: "2026-10-03T00:00:00Z",
  max_commit_timestamp_utc: "2026-10-03T00:00:00Z",
  defects: [
    {
      defect_id: "d-2",
      file: "src/cache.ts",
      line: 88,
      severity: "severe",
      material_consequence: "Unbounded cache key collision leaks cross-tenant records.",
    },
  ],
};

const SAMPLE_MANIFEST: CohortManifest = {
  schema_version: CONTRACT_SCHEMA_VERSION,
  cohort_id: "unit-test-stage0",
  split: "stage0",
  suite_sha256: "c".repeat(64),
  excluded_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
  excluded_unit_ids: [],
  units: [SAMPLE_UNIT, CLEAN_UNIT, LARGE_UNIT],
};

describe("review-calibration live-runner keyless checks", () => {
  test("runThreeProviderPreflight passes READY on matching models + OpenRouter ZDR + 0 GEMINI_API_KEY", async () => {
    const seenUrls: string[] = [];
    const seenBodies: Array<Record<string, unknown>> = [];
    const mockEnv = {
      OPENAI_API_KEY: ["mock", "openai", "key", "value"].join("_"),
      ANTHROPIC_API_KEY: ["mock", "anthropic", "key", "value"].join("_"),
      OPENROUTER_API_KEY: ["mock", "openrouter", "key", "value"].join("_"),
      GEMINI_API_KEY: ["mock", "forbidden", "gemini", "secret"].join("_"),
    };

    const mockFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      seenBodies.push(body);
      if (url.includes("api.openai.com")) {
        return new Response(
          JSON.stringify({
            id: "resp_1",
            model: "gpt-6.3-astra",
            output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
            usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("api.anthropic.com")) {
        return new Response(
          JSON.stringify({
            id: "msg_1",
            model: "claude-opus-5-5",
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 15, output_tokens: 3 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          id: "msg_or_1",
          model: PINNED_NEON_ZDR_MODEL_ID,
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 14, output_tokens: 3 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const report = await runThreeProviderPreflight({ env: mockEnv, fetchImpl: mockFetch });
    expect(report.ok).toBe(true);
    expect(report.verdict).toBe("READY");
    expect(report.gemini_api_key_in_sanitized_env).toBe(false);
    expect(report.gemini_api_key_calls).toBe(0);
    expect(report.gemini_api_key_sent).toBe(false);
    expect(report.probes).toHaveLength(3);
    expect(report.probes.map((p) => p.subject)).toEqual(["astra", "opus", "neon"]);
    expect(report.probes[2]!.zdr_enforced).toBe(true);
    expect(report.probes[2]!.openrouter_provider_only).toEqual(["google-vertex/global"]);
    expect(seenUrls.some((u) => u.includes("generativelanguage"))).toBe(false);
    const orBody = seenBodies[2] as { provider?: Record<string, unknown> };
    expect(orBody.provider?.zdr).toBe(true);
    expect(orBody.provider?.data_collection).toBe("deny");
    expect(orBody.provider?.allow_fallbacks).toBe(false);
  });

  test("runThreeProviderPreflight fails closed on silent model substitution", async () => {
    const mockEnv = {
      OPENAI_API_KEY: ["mock", "openai", "key"].join("_"),
      ANTHROPIC_API_KEY: ["mock", "anthropic", "key"].join("_"),
      OPENROUTER_API_KEY: ["mock", "openrouter", "key"].join("_"),
    };
    const mockFetch = async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.openai.com")) {
        return new Response(
          JSON.stringify({
            id: "resp_sub",
            model: "gpt-6.2-sol",
            output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
            usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("api.anthropic.com")) {
        return new Response(
          JSON.stringify({
            id: "msg_1",
            model: "claude-opus-5-5",
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 10, output_tokens: 2 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          id: "msg_or_1",
          model: PINNED_NEON_ZDR_MODEL_ID,
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 10, output_tokens: 2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const report = await runThreeProviderPreflight({ env: mockEnv, fetchImpl: mockFetch });
    expect(report.ok).toBe(false);
    expect(report.verdict).toBe("PREFLIGHT_FAILED");
    expect(report.probes[0]!.ok).toBe(false);
    expect(report.probes[0]!.failure_kind).toBe("model_substitution");
  });

  test("verifyAndLoadPromptBundle rejects missing or tampered paths fail-closed", () => {
    const dir = makeTempDir("prompt-tamper-");
    expect(() => verifyAndLoadPromptBundle(join(dir, "does-not-exist"))).toThrow("E_PROMPT_PIN_MISMATCH");
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ bogus: true }));
    expect(() => verifyAndLoadPromptBundle(dir)).toThrow("E_PROMPT_PIN_MISMATCH");
  });

  test("auditUnitSnapshot verifies clean contemporaneous snapshots and catches every leak class", () => {
    const repo = makeTempDir("snap-repo-");
    git(repo, ["init", "-q"]);
    writeFileSync(join(repo, "app.ts"), "export const v = 1;\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "base"], {
      GIT_AUTHOR_DATE: "2026-09-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-09-01T00:00:00Z",
    });
    const baseSha = git(repo, ["rev-parse", "HEAD"]);

    writeFileSync(join(repo, "app.ts"), "export const v = 2;\nexport const w = 3;\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "head"], {
      GIT_AUTHOR_DATE: "2026-09-10T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-09-10T00:00:00Z",
    });
    const headSha = git(repo, ["rev-parse", "HEAD"]);
    const diff = spawnSync("git", ["-C", repo, "diff", "--no-ext-diff", "--no-textconv", baseSha, headSha], {
      encoding: "utf8",
    }).stdout;
    const digest = sha256Hex(diff);

    const spec: SealedUnitSpec = {
      ...SAMPLE_UNIT,
      repo_subdir: "repo",
      base_sha: baseSha,
      head_sha: headSha,
      diff_digest_sha256: digest,
      head_timestamp_utc: "2026-09-10T00:00:00Z",
    };

    // Unsanitized git init/commit leaves reflogs (.git/logs) -> auditUnitSnapshot delegates to auditSandboxRepo and catches it
    const unsanitized = auditUnitSnapshot(spec, repo);
    expect(unsanitized.ok).toBe(false);
    expect(unsanitized.errors.some((e) => e.includes("E_SANDBOX_HYGIENE"))).toBe(true);

    sanitizeSandboxRepo(repo, { cutoffIso: "2026-09-10T00:00:00Z" });
    const cleanAudit = auditUnitSnapshot(spec, repo);
    expect(cleanAudit.ok).toBe(true);
    expect(cleanAudit.errors).toEqual([]);

    // Inject CLAUDE.md and verify containment catches it, then stripRepoInstructionFiles cleans it
    writeFileSync(join(repo, "CLAUDE.md"), "# do not allow\n");
    const instrAudit = auditUnitSnapshot(spec, repo);
    expect(instrAudit.ok).toBe(false);
    expect(instrAudit.errors.some((e) => e.includes("instruction files"))).toBe(true);
    const removed = stripRepoInstructionFiles(repo);
    expect(removed).toEqual(["CLAUDE.md"]);
    expect(auditUnitSnapshot(spec, repo).ok).toBe(true);

    // Inject a remote and verify containment catches it
    git(repo, ["remote", "add", "origin", "https://example.com/repo.git"]);
    const remoteAudit = auditUnitSnapshot(spec, repo);
    expect(remoteAudit.ok).toBe(false);
    expect(remoteAudit.errors.some((e) => e.includes("remote"))).toBe(true);
    git(repo, ["remote", "remove", "origin"]);

    // Inject a future branch commit not reachable from HEAD
    git(repo, ["checkout", "-q", "-b", "future-fix"]);
    writeFileSync(join(repo, "app.ts"), "export const v = 99;\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "future"], {
      GIT_AUTHOR_DATE: "2026-10-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-10-01T00:00:00Z",
    });
    git(repo, ["checkout", "-q", headSha]);
    const futureAudit = auditUnitSnapshot(spec, repo);
    expect(futureAudit.ok).toBe(false);
    expect(futureAudit.errors.some((e) => e.includes("E_CONTEMPORANEOUS_VIOLATION"))).toBe(true);
  });

  test("parsers preserve fail-closed abstention and never fabricate missing rubric or omitted Stage-2 items", () => {
    expect(extractLastJsonObject("preamble\n```json\n{\"a\":1}\n```\ntrailing\n```json\n{\"b\":2}\n```")).toEqual({
      b: 2,
    });
    expect(extractLastJsonObject("plain {\"ok\":true}")).toEqual({ ok: true });

    const s1 = parseStage1DiscoveryResponse(
      "analysis\n```json\n" +
        JSON.stringify({
          schema_version: CONTRACT_SCHEMA_VERSION,
          execution_status: "completed",
          abstention_reason: null,
          findings: [
            {
              finding_id: "c1",
              file: "./src/auth.ts",
              line: 12,
              observation: "Expired tokens bypass verification check.",
              evidence_quote: "if (!token) return null;",
            },
            {
              finding_id: "c2",
              file: "src/auth.ts",
              line: 18,
              observation: "Second candidate item.",
              evidence_quote: "return session;",
            },
          ],
        }) +
        "\n```",
    );
    expect(s1.ok).toBe(true);
    expect(s1.abstained).toBe(false);
    expect(s1.raw_findings).toHaveLength(2);

    const blinded = stripDiscoveryProvenance({
      unit_id: SAMPLE_UNIT.unit_id,
      diff_digest_sha256: SAMPLE_UNIT.diff_digest_sha256,
      findings: s1.raw_findings,
    });
    expect(blinded.ok).toBe(true);

    // Stage 2 prompt contains the exact blinded packet and refuses leaky packets
    const s2Prompt = buildStage2AdjudicatorPrompt({
      stage2_prompt: "Adjudicate candidates.",
      base_sha: "1".repeat(40),
      head_sha: "2".repeat(40),
      blinded_packet: blinded.packet,
    });
    expect(s2Prompt).toContain(blinded.packet.packet_sha256);

    // Omitting one Stage-1 item_id fails closed via validateReviewSubmission (E_ADJUDICATION_INCOMPLETE)
    const partialS2 = buildTwoStageSubmission(
      "```json\n" +
        JSON.stringify({
          schema_version: CONTRACT_SCHEMA_VERSION,
          declared_verdict: "clean",
          abstention_reason: null,
          counterevidence_summary: "Checked callers and tests in src/auth.ts.",
          adjudicated_findings: [
            {
              item_id: blinded.packet.findings[0]!.item_id,
              file: "src/auth.ts",
              line: 12,
              disposition: "clear",
              rubric: {
                triggering_condition: "Expired token passed to verifySession().",
                expected_vs_actual: "Should reject expired token but actually accepts it.",
                attributable_regression: "Changed line 12 removed exp comparison.",
                material_consequence: "Allows revoked or expired sessions to access APIs.",
                counterevidence_checked: "Checked middleware and unit tests; no upstream guard.",
              },
            },
          ],
        }) +
        "\n```",
      blinded.packet,
      {
        arm: ARM_EXECUTION_SPECS["astra-to-opus"],
        unit: SAMPLE_UNIT,
        elapsed_seconds: 12,
        api_cost_usd: 0.4,
      },
    );
    const validated = validateReviewSubmission(partialS2.submission);
    expect(validated.effective_verdict).toBe("abstain");
    expect(validated.effective_abstention_reason).toBe("incomplete");
    expect(validated.issues.some((i) => i.code === "E_ADJUDICATION_INCOMPLETE")).toBe(true);

    // Malformed single-pass output never collapses into clean
    const badSp = buildSinglePassSubmission("not json at all", {
      arm: ARM_EXECUTION_SPECS["bare"],
      unit: CLEAN_UNIT,
      elapsed_seconds: 5,
      api_cost_usd: 0.1,
    });
    expect(badSp.submission.declared_verdict).toBe("abstain");
    expect(badSp.submission.abstention_reason).toBe("malformed");
    expect(buildSinglePassPrompt({ variant_prompt: "v0", base_sha: "a", head_sha: "b", use_gstack_image: false })).toContain("git diff a HEAD");
    expect(buildStage1DiscoveryPrompt({ stage1_prompt: "s1", base_sha: "a", head_sha: "b" })).toContain("Stage 1");
  });

  test("reconcileProxyJournalByMeter reconciles settled spend and catches unknown calls & model mismatches", () => {
    const dir = makeTempDir("journal-test-");
    const jp = join(dir, "journal.ndjson");
    const rows = [
      { kind: "request", reservation_id: "r1", meter_id: "m1", provider: "openai", model: "gpt-6.3-astra", max_micros: 100_000 },
      {
        kind: "outcome",
        reservation_id: "r1",
        meter_id: "m1",
        status: 200,
        response_model: "gpt-6.3-astra",
        model_mismatch: false,
        outcome: { kind: "spent", spent_micros: 42_000, usage: { input: 1000, output: 200, reasoning: 0, cache_read: 0, cache_write: 0 } },
      },
      { kind: "request", reservation_id: "r2", cell: { meter_id: "m2" }, provider: "openrouter", model: PINNED_NEON_ZDR_MODEL_ID, max_micros: 50_000 },
      {
        kind: "outcome",
        reservation_id: "r2",
        meter_id: "m2",
        status: 200,
        response_model: "google/gemini-4-neon",
        model_mismatch: true,
        outcome: { kind: "spent", spent_micros: 18_000, usage: { input: 800, output: 150, reasoning: 0, cache_read: 0, cache_write: 0 } },
      },
    ];
    writeFileSync(jp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const rec = reconcileProxyJournalByMeter(jp);
    expect(rec.total_spent_micros).toBe(60_000);
    expect(rec.total_unknown_calls).toBe(0);
    expect(rec.reconciliation_diff_usd).toBeLessThan(1e-9);
    expect(rec.model_mismatches).toBe(0);
    expect(rec.alias_normalized_calls).toBe(1);
    expect(rec.by_meter["m1"]!.spent_usd).toBeCloseTo(0.042, 6);
    expect(rec.by_meter["m2"]!.providers).toEqual(["openrouter"]);
    expect(rec.by_meter["m2"]!.requests).toBe(1);
  });

  test("auditSessionDirectory ignores echoed prompt text and reads hooks_json_sha256 + calls.json", () => {
    const dir = makeTempDir("telemetry-test-");
    writeFileSync(
      join(dir, "init.json"),
      JSON.stringify({ codex_version: "codex-cli 0.170.0", hooks_json_sha256: "abc123" }),
    );
    writeFileSync(
      join(dir, "transcript.ndjson"),
      [
        JSON.stringify({ role: "user", content: "mentioning ~/.claude/skills/gstack/review/checklist.md in prompt" }),
        JSON.stringify({ role: "assistant", content: "Pre-Landing Review complete; ran gstack-review-log" }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(dir, "calls.json"),
      JSON.stringify({
        opened: true,
        files_read: ["checklist.md"],
        calls: [{ tool: "shell", input: { command: "gstack-review-log --start review" } }],
      }),
    );
    const audit = auditSessionDirectory({
      sessionDir: dir,
      sessionId: "sp-current-full-u1",
      armId: "current-full",
      stage: "single_pass",
      unitId: "u-bug-1",
      host: "codex",
      readOnlyClean: true,
      meterId: "m1",
      meterRow: null,
    });
    expect(audit.codex_version).toBe("codex-cli 0.170.0");
    expect(audit.codex_hooks_sha256).toBe("abc123");
    expect(audit.skill_activated).toBe(true);
    expect(audit.gstack_file_reads).toBe(1);
    expect(audit.gstack_helper_invocations).toBe(1);
    expect(audit.procedure_markers).toContain("pre_landing_review");
  });

  test("evaluateStage0Gates enforces all 4 gates and flips to STOP_HOLD when any gate fails", () => {
    const bareSubs = [
      buildSinglePassSubmission(
        JSON.stringify({
          schema_version: CONTRACT_SCHEMA_VERSION,
          declared_verdict: "clean",
          abstention_reason: null,
          counterevidence_summary: "Checked diff lines and saw no defects on bug unit.",
          findings: [],
        }),
        { arm: ARM_EXECUTION_SPECS["bare"], unit: SAMPLE_UNIT, elapsed_seconds: 10, api_cost_usd: 0.5 },
      ).submission,
      buildSinglePassSubmission(
        JSON.stringify({
          schema_version: CONTRACT_SCHEMA_VERSION,
          declared_verdict: "clean",
          abstention_reason: null,
          counterevidence_summary: "Checked clean diff thoroughly; no regressions introduced.",
          findings: [],
        }),
        { arm: ARM_EXECUTION_SPECS["bare"], unit: CLEAN_UNIT, elapsed_seconds: 8, api_cost_usd: 0.4 },
      ).submission,
      buildSinglePassSubmission(
        JSON.stringify({
          schema_version: CONTRACT_SCHEMA_VERSION,
          declared_verdict: "clean",
          abstention_reason: null,
          counterevidence_summary: "Checked large diff; missed subtle cache key collision.",
          findings: [],
        }),
        { arm: ARM_EXECUTION_SPECS["bare"], unit: LARGE_UNIT, elapsed_seconds: 14, api_cost_usd: 0.7 },
      ).submission,
    ];

    const pktBug = stripDiscoveryProvenance({
      unit_id: SAMPLE_UNIT.unit_id,
      diff_digest_sha256: SAMPLE_UNIT.diff_digest_sha256,
      findings: [
        {
          finding_id: "c1",
          file: "src/auth.ts",
          line: 12,
          observation: "Expired token bypasses auth check.",
          evidence_quote: "if (!token) return null;",
        },
      ],
    }).packet;
    const pktClean = stripDiscoveryProvenance({
      unit_id: CLEAN_UNIT.unit_id,
      diff_digest_sha256: CLEAN_UNIT.diff_digest_sha256,
      findings: [],
    }).packet;
    const pktLarge = stripDiscoveryProvenance({
      unit_id: LARGE_UNIT.unit_id,
      diff_digest_sha256: LARGE_UNIT.diff_digest_sha256,
      findings: [],
    }).packet;

    const makeJudgeSubs = (armId: "astra-to-astra" | "astra-to-opus" | "astra-to-neon") => [
      buildTwoStageSubmission(
        JSON.stringify({
          schema_version: CONTRACT_SCHEMA_VERSION,
          declared_verdict: "block",
          abstention_reason: null,
          counterevidence_summary: "Verified no upstream expiration validator guards verifySession.",
          adjudicated_findings: [
            {
              item_id: pktBug.findings[0]!.item_id,
              file: "src/auth.ts",
              line: 12,
              disposition: "block",
              rubric: {
                triggering_condition: "Calling verifySession with an expired JWT.",
                expected_vs_actual: "Expected rejection with 401; actual accepts expired token.",
                attributable_regression: "Diff removed the exp < now() check at src/auth.ts:12.",
                material_consequence: "Auth bypass permitting revoked sessions indefinitely.",
                counterevidence_checked: "Audited all callers and middleware; none re-checks exp.",
              },
            },
          ],
        }),
        pktBug,
        { arm: ARM_EXECUTION_SPECS[armId], unit: SAMPLE_UNIT, elapsed_seconds: 15, api_cost_usd: 0.6 },
      ).submission,
      buildTwoStageSubmission(
        JSON.stringify({
          schema_version: CONTRACT_SCHEMA_VERSION,
          declared_verdict: "clean",
          abstention_reason: null,
          counterevidence_summary: "Verified clean unit diff and zero candidates.",
          adjudicated_findings: [],
        }),
        pktClean,
        { arm: ARM_EXECUTION_SPECS[armId], unit: CLEAN_UNIT, elapsed_seconds: 8, api_cost_usd: 0.2 },
      ).submission,
      buildTwoStageSubmission(
        JSON.stringify({
          schema_version: CONTRACT_SCHEMA_VERSION,
          declared_verdict: "clean",
          abstention_reason: null,
          counterevidence_summary: "Verified large unit diff with zero candidates.",
          adjudicated_findings: [],
        }),
        pktLarge,
        { arm: ARM_EXECUTION_SPECS[armId], unit: LARGE_UNIT, elapsed_seconds: 10, api_cost_usd: 0.3 },
      ).submission,
    ];

    const scorecards = {
      bare: scoreArm(SAMPLE_MANIFEST, bareSubs).scorecard,
      "astra-to-astra": scoreArm(SAMPLE_MANIFEST, makeJudgeSubs("astra-to-astra")).scorecard,
      "astra-to-opus": scoreArm(SAMPLE_MANIFEST, makeJudgeSubs("astra-to-opus")).scorecard,
      "astra-to-neon": scoreArm(SAMPLE_MANIFEST, makeJudgeSubs("astra-to-neon")).scorecard,
    };
    const crossJudge = scoreCrossJudgeBlindedComparison(SAMPLE_MANIFEST, [
      makeJudgeSubs("astra-to-astra"),
      makeJudgeSubs("astra-to-opus"),
      makeJudgeSubs("astra-to-neon"),
    ]);

    const preflight: ThreeProviderPreflightReport = {
      ok: true,
      verdict: "READY",
      checked_at_utc: "2026-12-14T00:00:00Z",
      gemini_api_key_in_sanitized_env: false,
      gemini_api_key_calls: 0,
      gemini_api_key_sent: false,
      total_estimated_usd: 0.001,
      probes: [
        {
          subject: "neon",
          provider: "openrouter",
          requested_model: PINNED_NEON_ZDR_MODEL_ID,
          returned_model: PINNED_NEON_ZDR_MODEL_ID,
          ok: true,
          status: 200,
          failure_kind: null,
          zdr_enforced: true,
          openrouter_provider_only: ["google-vertex/global"],
          output_tokens: 3,
          total_tokens: 17,
          estimated_usd: 0.0002,
          latency_ms: 400,
          detail: "ok",
        },
      ],
    };
    const journal: JournalReconciliationSummary = {
      total_spent_micros: 12_000_000,
      total_unknown_micros: 0,
      total_unknown_calls: 0,
      total_spent_usd: 12,
      journal_spend_usd: 12,
      ledger_spent_usd: 12,
      reconciliation_diff_usd: 0,
      unparseable_lines: 0,
      ledger_refused_count: 0,
      ledger_unreadable_count: 0,
      model_mismatches: 0,
      alias_normalized_calls: 0,
      by_meter: {},
    };
    const telemetry: SessionTelemetryAudit[] = [
      {
        session_id: "cf-1",
        arm_id: "current-full",
        stage: "single_pass",
        unit_id: "u-bug-1",
        host: "codex",
        codex_version: "0.170.0",
        codex_hooks_sha256: "abc",
        gstack_file_reads: 2,
        gstack_helper_invocations: 1,
        procedure_markers: ["pre_landing_review"],
        skill_activated: true,
        read_only_clean: true,
        meter_id: "m1",
        spent_usd: 1.2,
        requests: 5,
        response_models: ["gpt-6.3-astra"],
        model_mismatches: 0,
      },
      {
        session_id: "bare-1",
        arm_id: "bare",
        stage: "single_pass",
        unit_id: "u-bug-1",
        host: "codex",
        codex_version: "0.170.0",
        codex_hooks_sha256: null,
        gstack_file_reads: 0,
        gstack_helper_invocations: 0,
        procedure_markers: [],
        skill_activated: false,
        read_only_clean: true,
        meter_id: "m2",
        spent_usd: 0.5,
        requests: 3,
        response_models: ["gpt-6.3-astra"],
        model_mismatches: 0,
      },
    ];

    const passEval = evaluateStage0Gates({
      preflight,
      journal,
      scorecards,
      cross_judge: crossJudge,
      telemetry,
      blinding_leaks: 0,
    });
    expect(passEval.ok).toBe(true);
    expect(passEval.verdict).toBe("WAVE0_PASS_READY_FOR_WAVE1");

    // Budget breach fails G1
    const budgetFail = evaluateStage0Gates({
      preflight,
      journal: { ...journal, total_spent_usd: 26, journal_spend_usd: 26 },
      scorecards,
      cross_judge: crossJudge,
      telemetry,
      blinding_leaks: 0,
    });
    expect(budgetFail.ok).toBe(false);
    expect(budgetFail.gates.find((g) => g.gate_id === "G1_BUDGET_AND_LEDGER")!.passed).toBe(false);

    // Bare contamination fails G2
    const bareContam = evaluateStage0Gates({
      preflight,
      journal,
      scorecards,
      cross_judge: crossJudge,
      telemetry: [telemetry[0]!, { ...telemetry[1]!, gstack_file_reads: 1 }],
      blinding_leaks: 0,
    });
    expect(bareContam.ok).toBe(false);
    expect(bareContam.gates.find((g) => g.gate_id === "G2_ACTIVATION_AND_BARE_PURITY")!.passed).toBe(false);

    // Blinding leak fails G4
    const leakFail = evaluateStage0Gates({
      preflight,
      journal,
      scorecards,
      cross_judge: crossJudge,
      telemetry,
      blinding_leaks: 1,
    });
    expect(leakFail.ok).toBe(false);
    expect(leakFail.gates.find((g) => g.gate_id === "G4_BLINDING_ZDR_AND_INVARIANTS")!.passed).toBe(false);
  });

  test("sealCustodyBundle and verifyCustodyBundle verify integrity and catch tampered files or secrets", () => {
    const dir = makeTempDir("custody-test-");
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "summary.json"), JSON.stringify({ ok: true }) + "\n");
    writeFileSync(join(dir, "sub", "notes.md"), "# Hand check\nClean output.\n");

    const sealed = sealCustodyBundle(dir);
    expect(sealed.ok).toBe(true);
    expect(sealed.files).toBe(2);
    expect(verifyCustodyBundle(dir).ok).toBe(true);

    // Tamper one file -> verifyCustodyBundle catches digest mismatch
    writeFileSync(join(dir, "summary.json"), JSON.stringify({ ok: false }) + "\n");
    const tampered = verifyCustodyBundle(dir);
    expect(tampered.ok).toBe(false);
    expect(tampered.errors.some((e) => e.includes("digest mismatch"))).toBe(true);

    // Dynamically construct a secret-shaped token (no literal secret in repo source) -> caught by secret scanner
    const syntheticBearer = ["gse", "a".repeat(36)].join("_");
    writeFileSync(join(dir, "sub", "notes.md"), "leaked=" + syntheticBearer + "\n");
    const resealed = sealCustodyBundle(dir);
    expect(resealed.ok).toBe(false);
    expect(resealed.secret_hits).toHaveLength(1);
    expect(verifyCustodyBundle(dir).ok).toBe(false);
  });

  test("review-calibration hardening: traversal, parity, escaped JSON, fail-closed parsers, empty calls.json, non-vacuous gates, bundle symlinks/unlisted, ledger diff, preflight ZDR/Gemini leak, prompt tarball", async () => {
    // 1. extractLastJsonObject handles escaped quotes and braces inside unfenced JSON strings
    expect(
      extractLastJsonObject('Analysis:\n{"observation":"missing \\" quote in {block}","ok":true}'),
    ).toEqual({ observation: 'missing " quote in {block}', ok: true });

    // 2. buildSinglePassSubmission & buildTwoStageSubmission fail closed on missing verdict / missing findings / invalid disposition / non-null abstention_reason / duplicate item_id / echoed packet sha mismatch
    const missingVerdict = buildSinglePassSubmission(
      JSON.stringify({ counterevidence_summary: "Checked diff briefly.", findings: [] }),
      { arm: ARM_EXECUTION_SPECS.bare, unit: CLEAN_UNIT, elapsed_seconds: 1, api_cost_usd: 0 },
    );
    expect(missingVerdict.submission.declared_verdict).toBe("abstain");
    expect(missingVerdict.submission.abstention_reason).toBe("malformed");

    const missingFindings = buildSinglePassSubmission(
      JSON.stringify({ declared_verdict: "clean", counterevidence_summary: "Checked diff briefly." }),
      { arm: ARM_EXECUTION_SPECS.bare, unit: CLEAN_UNIT, elapsed_seconds: 1, api_cost_usd: 0 },
    );
    expect(missingFindings.submission.declared_verdict).toBe("abstain");
    expect(missingFindings.submission.abstention_reason).toBe("malformed");

    const unknownDisp = buildSinglePassSubmission(
      JSON.stringify({
        declared_verdict: "block",
        findings: [{ file: "src/a.ts", line: 1, disposition: "maybe_bad", observation: "x", evidence_quote: "y" }],
      }),
      { arm: ARM_EXECUTION_SPECS.bare, unit: SAMPLE_UNIT, elapsed_seconds: 1, api_cost_usd: 0 },
    );
    expect(unknownDisp.submission.declared_verdict).toBe("abstain");
    expect(unknownDisp.submission.abstention_reason).toBe("malformed");

    const collapsedReason = buildSinglePassSubmission(
      JSON.stringify({
        declared_verdict: "clean",
        abstention_reason: "rate_limit_exceeded",
        findings: [],
        counterevidence_summary: "Checked diff carefully with no blockers found.",
      }),
      { arm: ARM_EXECUTION_SPECS.bare, unit: CLEAN_UNIT, elapsed_seconds: 1, api_cost_usd: 0 },
    );
    expect(collapsedReason.submission.abstention_reason).toBe("rate_limit_exceeded" as unknown as null);
    const valCollapsed = validateReviewSubmission(collapsedReason.submission);
    expect(valCollapsed.effective_verdict).toBe("abstain");
    expect(valCollapsed.issues.some((i) => i.code === "E_ABSTENTION_COLLAPSE")).toBe(true);

    const pkt = stripDiscoveryProvenance({
      unit_id: SAMPLE_UNIT.unit_id,
      diff_digest_sha256: SAMPLE_UNIT.diff_digest_sha256,
      findings: [{ finding_id: "f1", file: "src/auth.ts", line: 20, end_line: 20, observation: "Missing sig", evidence_quote: "return true;" }],
    }).packet;
    const dupS2 = buildTwoStageSubmission(
      JSON.stringify({
        declared_verdict: "block",
        adjudicated_findings: [
          { item_id: pkt.findings[0]!.item_id, disposition: "block", rubric: { triggering_condition: "a", expected_vs_actual: "b", attributable_regression: "c", material_consequence: "d", counterevidence_checked: "e" } },
          { item_id: pkt.findings[0]!.item_id, disposition: "block", rubric: { triggering_condition: "a", expected_vs_actual: "b", attributable_regression: "c", material_consequence: "d", counterevidence_checked: "e" } },
        ],
      }),
      pkt,
      { arm: ARM_EXECUTION_SPECS["astra-to-opus"], unit: SAMPLE_UNIT, elapsed_seconds: 1, api_cost_usd: 0 },
    );
    expect(dupS2.submission.adjudicated_findings).toHaveLength(2);
    expect(validateReviewSubmission(dupS2.submission).ok).toBe(false);

    const badEchoS2 = buildTwoStageSubmission(
      JSON.stringify({
        discovery_packet_sha256: "f".repeat(64),
        declared_verdict: "clean",
        adjudicated_findings: [],
      }),
      pkt,
      { arm: ARM_EXECUTION_SPECS["astra-to-opus"], unit: SAMPLE_UNIT, elapsed_seconds: 1, api_cost_usd: 0 },
    );
    expect(badEchoS2.submission.declared_verdict).toBe("abstain");
    expect(badEchoS2.submission.abstention_reason).toBe("malformed");

    // 3. verifyCustodyBundle rejects unlisted files and symlinks
    const bundleDir = makeTempDir("custody-hard-");
    writeFileSync(join(bundleDir, "a.json"), '{"ok":true}\n');
    expect(sealCustodyBundle(bundleDir).ok).toBe(true);
    writeFileSync(join(bundleDir, "unlisted.log"), "hidden artifact\n");
    const unlistedRes = verifyCustodyBundle(bundleDir);
    expect(unlistedRes.ok).toBe(false);
    expect(unlistedRes.errors.some((e) => e.includes("unlisted file"))).toBe(true);
    rmSync(join(bundleDir, "unlisted.log"));

    const outside = makeTempDir("outside-");
    writeFileSync(join(outside, "secret.txt"), "external\n");
    symlinkSync(join(outside, "secret.txt"), join(bundleDir, "link.txt"));
    expect(() => sealCustodyBundle(bundleDir)).toThrow("E_CONTAINMENT");
    const symRes = verifyCustodyBundle(bundleDir);
    expect(symRes.ok).toBe(false);
    expect(symRes.errors.some((e) => e.includes("symlink forbidden"))).toBe(true);

    // 4. verifyCohortSnapshots rejects empty units, manifest divergence, and traversal in unit_id / repo_subdir
    const largeUnit: CohortUnit = {
      ...SAMPLE_UNIT,
      unit_id: "u-large-1",
      cluster_id: "repo/large",
      stratum: "large_diff",
      diff_lines: 420,
      diff_digest_sha256: "c".repeat(64),
    };
    const units = [CLEAN_UNIT, SAMPLE_UNIT, largeUnit];
    const manifest: CohortManifest = {
      schema_version: CONTRACT_SCHEMA_VERSION,
      cohort_id: "hard-suite",
      split: "stage0",
      suite_sha256: hashCohortUnits(units),
      excluded_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
      excluded_unit_ids: [],
      units,
    };
    const reposRoot = makeTempDir("repos-root-");
    expect(verifyCohortSnapshots({ manifest, units: [] }, reposRoot).ok).toBe(false);
    const travSpec: SealedCohortSpec = {
      manifest,
      units: [
        {
          ...SAMPLE_UNIT,
          unit_id: "../../escape",
          repo_subdir: "../../etc",
          base_sha: "a".repeat(40),
          head_sha: "b".repeat(40),
        },
      ],
    };
    const travRes = verifyCohortSnapshots(travSpec, reposRoot);
    expect(travRes.ok).toBe(false);
    expect(travRes.manifest_errors.some((e) => e.includes("unsafe"))).toBe(true);
    expect(travRes.unit_audits[0]!.errors.some((e) => e.includes("traversal"))).toBe(true);

    // 5. auditSessionDirectory with calls.json { calls: [] } does not fall back to raw user prompt lines
    const emptyCallsDir = makeTempDir("empty-calls-");
    writeFileSync(join(emptyCallsDir, "init.json"), JSON.stringify({ codex_version: "0.170.0", hooks_json_sha256: null }));
    writeFileSync(join(emptyCallsDir, "calls.json"), JSON.stringify({ opened: false, files_read: [], calls: [] }));
    writeFileSync(
      join(emptyCallsDir, "transcript.ndjson"),
      JSON.stringify({ role: "user", content: "gstack-review-precision gstack-review-log review/checklist.md" }) + "\n",
    );
    const emptyCallsAudit = auditSessionDirectory({
      sessionDir: emptyCallsDir,
      sessionId: "sp-current-full-empty",
      armId: "current-full",
      stage: "single_pass",
      unitId: "u1",
      host: "codex",
      readOnlyClean: true,
      meterId: "m-empty",
      meterRow: null,
    });
    expect(emptyCallsAudit.skill_activated).toBe(false);
    expect(emptyCallsAudit.gstack_file_reads).toBe(0);
    expect(emptyCallsAudit.gstack_helper_invocations).toBe(0);

    // 6. reconcileProxyJournalByMeter catches unsettled requests, non-spent outcomes, model substitution, torn lines, and LocalLedger mismatch
    const jDir = makeTempDir("journal-neg-");
    const jPath = join(jDir, "journal.ndjson");
    writeFileSync(
      jPath,
      [
        JSON.stringify({ kind: "request", lease_id: "l1", reservation_id: "r1", meter_id: "m1", provider: "openai", model: "gpt-6.3-astra", max_micros: 200_000 }),
        JSON.stringify({ kind: "outcome", lease_id: "l1", reservation_id: "r1", meter_id: "m1", model_mismatch: true, response_model: "gpt-4o-mini", outcome: { kind: "spent", spent_micros: 100_000, usage: { input: 10, output: 5 } } }),
        JSON.stringify({ kind: "request", lease_id: "l1", reservation_id: "r2", meter_id: "m1", provider: "openai", model: "gpt-6.3-astra", max_micros: 300_000 }),
        JSON.stringify({ kind: "outcome", lease_id: "l1", reservation_id: "r2", meter_id: "m1", outcome: { kind: "unknown" } }),
        JSON.stringify({ kind: "request", lease_id: "l1", reservation_id: "r3", meter_id: "m1", provider: "openai", model: "gpt-6.3-astra", max_micros: 400_000 }),
        "{torn-json-line",
      ].join("\n") + "\n",
    );
    const fakeLedger = {
      meters: () =>
        new Map([
          ["m1", { held_micros: 50_000, spent_micros: 50_000, unknown_micros: 0, unknown_calls: 0, usage: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0 } }],
        ]),
    };
    const negRec = reconcileProxyJournalByMeter(jPath, { ledger: fakeLedger, leaseIds: ["l1"], ledgerRefusedCount: 1, ledgerUnreadableCount: 1 });
    expect(negRec.total_unknown_calls).toBe(2);
    expect(negRec.model_mismatches).toBe(1);
    expect(negRec.unparseable_lines).toBe(1);
    expect(negRec.ledger_spent_usd).toBeCloseTo(0.05, 8);
    expect(negRec.reconciliation_diff_usd).toBeCloseTo(0.05, 8);
    expect(negRec.ledger_refused_count).toBe(1);
    expect(negRec.ledger_unreadable_count).toBe(1);

    // 7. evaluateStage0Gates non-vacuous checks: empty preflight probes or empty Gemini meter providers fail G4; unparseable/refused journal fails G1
    const basePreflight: ThreeProviderPreflightReport = {
      ok: true,
      verdict: "READY",
      checked_at_utc: "2026-12-14T00:00:00Z",
      gemini_api_key_in_sanitized_env: false,
      gemini_api_key_calls: 0,
      gemini_api_key_sent: false,
      total_estimated_usd: 0.001,
      probes: [],
    };
    const dummyScore = scoreArm(
      manifest,
      units.map(
        (u) =>
          buildSinglePassSubmission(
            JSON.stringify({ declared_verdict: "clean", findings: [], counterevidence_summary: "No blockers found after checking." }),
            {
              arm: ARM_EXECUTION_SPECS.bare,
              unit: u,
              elapsed_seconds: 1,
              api_cost_usd: 0.1,
            },
          ).submission,
      ),
    ).scorecard;
    const vacuousEval = evaluateStage0Gates({
      preflight: basePreflight,
      journal: negRec,
      scorecards: { bare: dummyScore },
      cross_judge: {
        discoverer_model: "openai/gpt-6.3-astra",
        units_compared: 1,
        packet_identity_verified: true,
        mismatched_units: [],
        judges: [],
        pairwise_blocker_kappa: [],
      },
      telemetry: [],
      blinding_leaks: 0,
    });
    expect(vacuousEval.gates.find((g) => g.gate_id === "G4_BLINDING_ZDR_AND_INVARIANTS")!.passed).toBe(false);
    expect(vacuousEval.gates.find((g) => g.gate_id === "G1_BUDGET_AND_LEDGER")!.passed).toBe(false);

    // 8. runThreeProviderPreflight strips GEMINI_API_KEY from env, pins OpenRouter ZDR, and catches Neon substitution
    const seenAuthHeaders: string[] = [];
    const syntheticEnv: Record<string, string> = {
      OPENAI_API_KEY: "k1",
      ANTHROPIC_API_KEY: "k2",
      OPENROUTER_API_KEY: "k3",
      [["GEMINI", "API", "KEY"].join("_")]: ["do", "not", "send"].join("-"),
    };
    const neonSubFail = await runThreeProviderPreflight({
      env: syntheticEnv,
      fetchImpl: async (url, init) => {
        const u = String(url);
        const hdrs = new Headers(init?.headers);
        seenAuthHeaders.push(hdrs.get("authorization") ?? hdrs.get("x-api-key") ?? "");
        if (u.includes("openrouter")) {
          const reqBody = JSON.parse(String(init?.body ?? "{}")) as { provider?: Record<string, unknown> };
          expect(reqBody.provider?.zdr).toBe(true);
          expect(reqBody.provider?.data_collection).toBe("deny");
          expect(reqBody.provider?.allow_fallbacks).toBe(false);
          return new Response(
            JSON.stringify({
              model: "google/gemini-2.5-pro",
              content: [{ type: "text", text: "ok" }],
              usage: { input_tokens: 5, output_tokens: 2 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (u.includes("anthropic")) {
          return new Response(
            JSON.stringify({ model: "claude-opus-5-5", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 5, output_tokens: 2 } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ model: "gpt-6.3-astra", output_text: "ok", usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(neonSubFail.ok).toBe(false);
    expect(neonSubFail.gemini_api_key_in_sanitized_env).toBe(false);
    expect(neonSubFail.gemini_api_key_calls).toBe(0);
    expect(neonSubFail.gemini_api_key_sent).toBe(false);
    expect(seenAuthHeaders.some((h) => h.includes(["do", "not", "send"].join("-")))).toBe(false);
    expect(neonSubFail.probes.find((p) => p.subject === "neon")!.failure_kind).toBe("model_substitution");

    // 9. verifyAndLoadPromptBundle rejects tampered tarball cleanly
    const tarDir = makeTempDir("tar-bad-");
    const badTar = join(tarDir, "bad.tar.gz");
    writeFileSync(join(tarDir, "dummy.txt"), "not valid\n");
    spawnSync("tar", ["-C", tarDir, "-czf", badTar, "dummy.txt"]);
    expect(() => verifyAndLoadPromptBundle(badTar)).toThrow("E_PROMPT_PIN_MISMATCH");
    expect(Object.keys(PROMPT_BUNDLE_PIN.variant_sha256)).toHaveLength(12);
  });

  test("CLI review-cal dispatches subcommands and returns exit 2 on invalid flags", async () => {
    expect(WAVE0_STAGE0_ARMS).toHaveLength(10);
    const runOne = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(["review-cal", ...argv], {
        out: (s) => out.push(s),
        err: (s) => err.push(s),
      });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };

    expect((await runOne(["selftest"])).code).toBe(0);
    expect((await runOne(["quote"])).code).toBe(0);
    expect((await runOne(["--help"])).code).toBe(0);
    expect((await runOne(["verify-prompts"])).code).toBe(2);
    expect((await runOne(["audit-cohort"])).code).toBe(2);
    expect((await runOne(["seal-bundle"])).code).toBe(2);
    expect((await runOne(["verify-bundle"])).code).toBe(2);
    expect((await runOne(["run-wave"])).code).toBe(2);
    expect((await runOne(["no-such-sub"])).code).toBe(2);

    const bDir = makeTempDir("cli-bundle-");
    writeFileSync(join(bDir, "ok.json"), '{"v":1}\n');
    expect((await runOne(["seal-bundle", "--dir", bDir])).code).toBe(0);
    expect((await runOne(["verify-bundle", "--dir", bDir])).code).toBe(0);

    const cohortFile = join(bDir, "cohort.json");
    writeFileSync(cohortFile, JSON.stringify({ manifest: { units: [] }, units: [] }));
    const origErr = console.error;
    const capturedErr: string[] = [];
    console.error = (...args: unknown[]) => capturedErr.push(args.map(String).join(" "));
    try {
      expect((await runOne(["run-wave", "--cohort", cohortFile, "--repos", bDir, "--prompts", bDir, "--out", bDir, "--arms", "nonexistent-arm"])).code).toBe(2);
      expect((await runOne(["run-wave", "--cohort", cohortFile, "--repos", bDir, "--prompts", bDir, "--out", bDir, "--budget", "not-a-number"])).code).toBe(2);
      expect((await runOne(["run-wave", "--cohort", cohortFile, "--repos", bDir, "--prompts", bDir, "--out", bDir, "--concurrency", "1.5"])).code).toBe(2);
    } finally {
      console.error = origErr;
    }
    expect(capturedErr.filter((l) => l.startsWith("E_USAGE "))).toHaveLength(3);
  });
});
