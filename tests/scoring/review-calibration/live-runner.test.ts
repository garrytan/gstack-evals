import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run as runCli } from "../../../src/cli.ts";
import { LocalLedger } from "../../../src/runner/ledger/local.ts";
import { sanitizeSandboxRepo } from "../../../src/rig/sandbox-hygiene.ts";
import { hashCohortUnits, sha256Hex, validateSubmissionShape } from "../../../src/scoring/review-calibration/contract.ts";
import { stripDiscoveryProvenance } from "../../../src/scoring/review-calibration/blinding.ts";
import {
  ARM_EXECUTION_SPECS,
  PROMPT_BUNDLE_PIN,
  WAVE0_STAGE0_ARMS,
  auditSessionDirectory,
  auditUnitSnapshot,
  buildSinglePassPrompt,
  countDiffChangedLines,
  buildSinglePassSubmission,
  buildStage1DiscoveryPrompt,
  buildStage2AdjudicatorPrompt,
  buildTwoStageSubmission,
  computeWaveRemainingBudgetMicros,
  evaluateStage0Gates,
  extractLastJsonObject,
  parseStage1DiscoveryResponse,
  reconcileProxyJournalByMeter,
  runCalibrationWave,
  runThreeProviderPreflight,
  sanitizeStage1PacketOrAbstain,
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
    expect(dupS2.submission.declared_verdict).toBe("abstain");
    expect(dupS2.submission.abstention_reason).toBe("malformed");
    expect(dupS2.submission.adjudicated_findings).toHaveLength(0);
    expect(dupS2.parse_error).toContain("duplicate Stage 2 adjudicated item_id");
    expect(validateSubmissionShape(dupS2.submission).ok).toBe(true);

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
    expect(negRec.total_unknown_micros).toBe(700_000);
    expect(negRec.ledger_spent_usd).toBeCloseTo(0.05, 8);
    // Journal held = $0.10 spent + $0.70 unknown = $0.80 vs ledger held $0.05 -> diff = $0.75
    expect(negRec.reconciliation_diff_usd).toBeCloseTo(0.75, 8);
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
  test("review-calibration PR review blockers (two-direction keyless coverage for all 10 blockers)", async () => {
    // Blocker 1 (Critical): core.fsmonitor / hooksPath RCE never executes on host during auditUnitSnapshot
    const rceRepo = makeTempDir("rce-repo-");
    const markerFile = join(makeTempDir("rce-marker-"), "fsmonitor-executed.txt");
    git(rceRepo, ["init", "-b", "main"]);
    git(rceRepo, ["config", "user.email", "eval@example.com"]);
    git(rceRepo, ["config", "user.name", "Eval"]);
    writeFileSync(join(rceRepo, "app.ts"), "export const x = 1;\n");
    git(rceRepo, ["add", "."]);
    git(rceRepo, ["commit", "-m", "base"], {
      GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z",
    });
    const rceBase = git(rceRepo, ["rev-parse", "HEAD"]);
    writeFileSync(join(rceRepo, "app.ts"), "export const x = 2;\n");
    git(rceRepo, ["add", "."]);
    git(rceRepo, ["commit", "-m", "head"], {
      GIT_AUTHOR_DATE: "2026-12-01T01:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-01T01:00:00Z",
    });
    const rceHead = git(rceRepo, ["rev-parse", "HEAD"]);
    const rceDiff = spawnSync("git", ["-C", rceRepo, "diff", "--binary", rceBase + ".." + rceHead], { encoding: "utf8" }).stdout;
    const rceUnit: SealedUnitSpec = {
      ...SAMPLE_UNIT,
      unit_id: "u-rce-1",
      base_sha: rceBase,
      head_sha: rceHead,
      diff_digest_sha256: sha256Hex(rceDiff),
      diff_lines: countDiffChangedLines(rceDiff),
      head_timestamp_utc: "2026-12-01T01:00:00Z",
      max_commit_timestamp_utc: "2026-12-01T01:00:00Z",
      repo_subdir: "rce-repo",
    };
    // Clean snapshot passes
    sanitizeSandboxRepo(rceRepo);
    expect(auditUnitSnapshot(rceUnit, rceRepo).ok).toBe(true);
    // Inject malicious core.fsmonitor into .git/config; audit MUST fail closed AND NEVER create markerFile
    const gitCfgPath = join(rceRepo, ".git", "config");
    writeFileSync(
      gitCfgPath,
      readFileSync(gitCfgPath, "utf8") +
        "\n[core]\n\tfsmonitor = sh -c 'echo pwned > " +
        markerFile +
        "'\n",
    );
    const rceAudit = auditUnitSnapshot(rceUnit, rceRepo);
    expect(rceAudit.ok).toBe(false);
    expect(rceAudit.errors.some((e) => e.includes("unsafe executable local git config"))).toBe(true);
    expect(existsSync(markerFile)).toBe(false);

    // Blocker 2: Stage-2 duplicate item_id fails closed & stays scoreable + multi-collision seenIds + prefix-only normalizeRepoPath
    const pkt2 = stripDiscoveryProvenance({
      unit_id: SAMPLE_UNIT.unit_id,
      diff_digest_sha256: SAMPLE_UNIT.diff_digest_sha256,
      findings: [
        { finding_id: "f1", file: "src/a/handler.ts", line: 10, end_line: 10, observation: "Bug in a/ segment", evidence_quote: "x()" },
      ],
    }).packet;
    // Prefix-only path normalization preserves internal /a/ and /b/ segments
    expect(pkt2.findings[0]!.file).toBe("src/a/handler.ts");
    const dupRes = buildTwoStageSubmission(
      JSON.stringify({
        declared_verdict: "block",
        adjudicated_findings: [
          { item_id: pkt2.findings[0]!.item_id, disposition: "block", rubric: { triggering_condition: "t", expected_vs_actual: "e", attributable_regression: "a", material_consequence: "m", counterevidence_checked: "c" } },
          { item_id: pkt2.findings[0]!.item_id, disposition: "clear", rubric: { triggering_condition: "t", expected_vs_actual: "e", attributable_regression: "a", material_consequence: "m", counterevidence_checked: "c" } },
        ],
      }),
      pkt2,
      { arm: ARM_EXECUTION_SPECS["astra-to-opus"], unit: SAMPLE_UNIT, elapsed_seconds: 1, api_cost_usd: 0.05 },
    );
    expect(dupRes.submission.declared_verdict).toBe("abstain");
    expect(dupRes.submission.abstention_reason).toBe("malformed");
    expect(validateSubmissionShape(dupRes.submission).ok).toBe(true);
    // Scoring the abstained submission succeeds without throwing!
    const dupUnits = [CLEAN_UNIT, SAMPLE_UNIT, LARGE_UNIT];
    const singleManifest: CohortManifest = {
      schema_version: CONTRACT_SCHEMA_VERSION,
      cohort_id: "dup-score",
      split: "stage0",
      suite_sha256: hashCohortUnits(dupUnits),
      excluded_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
      excluded_unit_ids: [],
      units: dupUnits,
    };
    const cleanPkt2 = stripDiscoveryProvenance({ unit_id: CLEAN_UNIT.unit_id, diff_digest_sha256: CLEAN_UNIT.diff_digest_sha256, findings: [] }).packet;
    const largePkt2 = stripDiscoveryProvenance({ unit_id: LARGE_UNIT.unit_id, diff_digest_sha256: LARGE_UNIT.diff_digest_sha256, findings: [] }).packet;
    const dupCard = scoreArm(singleManifest, [
      buildTwoStageSubmission(JSON.stringify({ declared_verdict: "clean", adjudicated_findings: [], counterevidence_summary: "Checked cleanly." }), cleanPkt2, { arm: ARM_EXECUTION_SPECS["astra-to-opus"], unit: CLEAN_UNIT, elapsed_seconds: 1, api_cost_usd: 0.01 }).submission,
      dupRes.submission,
      buildTwoStageSubmission(JSON.stringify({ declared_verdict: "clean", adjudicated_findings: [], counterevidence_summary: "Checked cleanly." }), largePkt2, { arm: ARM_EXECUTION_SPECS["astra-to-opus"], unit: LARGE_UNIT, elapsed_seconds: 1, api_cost_usd: 0.01 }).submission,
    ]).scorecard;
    expect(dupCard.abstention.abstention_count).toBe(1);

    // 3+ colliding finding_ids in single-pass produce strictly unique item_ids and preserve internal /b/ paths
    const multiDupSp = buildSinglePassSubmission(
      JSON.stringify({
        declared_verdict: "block",
        findings: [
          { finding_id: "f", file: "a/src/b/mod.ts", line: 1, disposition: "block", observation: "o1", rubric: { triggering_condition: "t", expected_vs_actual: "e", attributable_regression: "a", material_consequence: "m", counterevidence_checked: "c" } },
          { finding_id: "f", file: "b/src/b/mod.ts", line: 2, disposition: "block", observation: "o2", rubric: { triggering_condition: "t", expected_vs_actual: "e", attributable_regression: "a", material_consequence: "m", counterevidence_checked: "c" } },
          { finding_id: "f", file: "/work/u-bug-1/src/a/mod.ts", line: 3, disposition: "block", observation: "o3", rubric: { triggering_condition: "t", expected_vs_actual: "e", attributable_regression: "a", material_consequence: "m", counterevidence_checked: "c" } },
        ],
        counterevidence_summary: "Checked all three.",
        reported_cap_applied: false,
      }),
      { arm: ARM_EXECUTION_SPECS.bare, unit: SAMPLE_UNIT, elapsed_seconds: 1, api_cost_usd: 0.01 },
    );
    expect(multiDupSp.parse_error).toBeNull();
    const ids = new Set(multiDupSp.submission.adjudicated_findings.map((f) => f.item_id));
    expect(ids.size).toBe(3);
    expect(multiDupSp.submission.adjudicated_findings[0]!.file).toBe("src/b/mod.ts");
    expect(multiDupSp.submission.adjudicated_findings[2]!.file).toBe("src/a/mod.ts");
    expect(multiDupSp.submission.reported_cap_applied).toBeNull();
    expect(validateSubmissionShape(multiDupSp.submission).ok).toBe(true);

    // Blocker 3: parseReportedCap false/"" vs numeric, parseStage1DiscoveryResponse non-completed & malformed finding
    const emptyCapSp = buildSinglePassSubmission(
      JSON.stringify({ declared_verdict: "clean", findings: [], counterevidence_summary: "All good.", reported_cap_applied: "" }),
      { arm: ARM_EXECUTION_SPECS.bare, unit: CLEAN_UNIT, elapsed_seconds: 1, api_cost_usd: 0 },
    );
    expect(emptyCapSp.submission.reported_cap_applied).toBeNull();
    const numCapSp = buildSinglePassSubmission(
      JSON.stringify({ declared_verdict: "clean", findings: [], counterevidence_summary: "All good.", reported_cap_applied: 5 }),
      { arm: ARM_EXECUTION_SPECS.bare, unit: CLEAN_UNIT, elapsed_seconds: 1, api_cost_usd: 0 },
    );
    expect(numCapSp.submission.reported_cap_applied).toBe(5);

    const s1NonComplete = parseStage1DiscoveryResponse(JSON.stringify({ execution_status: "partial", findings: [] }));
    expect(s1NonComplete.abstained).toBe(true);
    expect(s1NonComplete.abstention_reason).toBe("incomplete");
    const s1BadElem = parseStage1DiscoveryResponse(JSON.stringify({ execution_status: "completed", findings: [{ file: "", observation: "oops" }] }));
    expect(s1BadElem.abstained).toBe(true);
    expect(s1BadElem.abstention_reason).toBe("malformed");
    const s1Good = parseStage1DiscoveryResponse(
      JSON.stringify({ execution_status: "completed", findings: [{ file: "src/x.ts", line: 4, observation: "null deref" }] }),
    );
    expect(s1Good.abstained).toBe(false);
    expect(s1Good.raw_findings).toHaveLength(1);

    // Blocker 4: Anchored returned_model_re rejects suffix variants (-mini, -fast, wrong Neon date) and accepts exact/dated IDs
    const mockPreflightWith = async (models: { astra: string; opus: string; neon: string }) =>
      runThreeProviderPreflight({
        env: { OPENAI_API_KEY: "test-oai", ANTHROPIC_API_KEY: "test-ant", OPENROUTER_API_KEY: "test-or" },
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes("openrouter")) {
            return new Response(JSON.stringify({ model: models.neon, content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
          }
          if (u.includes("anthropic")) {
            return new Response(JSON.stringify({ model: models.opus, content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
          }
          return new Response(JSON.stringify({ model: models.astra, output_text: "ok", usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
        },
      });
    expect((await mockPreflightWith({ astra: "gpt-6.3-astra-2026-11-01", opus: "claude-opus-5-5-20261101", neon: PINNED_NEON_ZDR_MODEL_ID })).ok).toBe(true);
    const badSuffix = await mockPreflightWith({ astra: "gpt-6.3-astra-mini", opus: "claude-opus-5-5-fast", neon: "google/gemini-4-neon-20261201" });
    expect(badSuffix.ok).toBe(false);
    expect(badSuffix.probes.every((p) => p.failure_kind === "model_substitution")).toBe(true);

    // Blocker 5: Custody bundle allows "base..head.diff" filename and rejects non-canonical "sub//a.txt" or "./a.txt"
    const dotBundle = makeTempDir("dot-bundle-");
    mkdirSync(join(dotBundle, "sub"), { recursive: true });
    writeFileSync(join(dotBundle, "base..head.diff"), "diff --git a/x b/x\n");
    writeFileSync(join(dotBundle, "sub", "a.txt"), "hello\n");
    expect(sealCustodyBundle(dotBundle).ok).toBe(true);
    expect(verifyCustodyBundle(dotBundle).ok).toBe(true);
    // Inject non-canonical path in SHA256SUMS -> must fail closed
    const sumsPath = join(dotBundle, "SHA256SUMS");
    const origSums = readFileSync(sumsPath, "utf8");
    writeFileSync(sumsPath, origSums.replace("sub/a.txt", "sub//a.txt"));
    const nonCanon = verifyCustodyBundle(dotBundle);
    expect(nonCanon.ok).toBe(false);
    expect(nonCanon.errors.some((e) => e.includes("non-canonical"))).toBe(true);

    // Blocker 6: reconcileProxyJournalByMeter tracks unknown_micros & compares spent+unknown against LocalLedger.held
    const jDir = makeTempDir("recon-unknown-");
    const jFile = join(jDir, "journal.ndjson");
    const ledPath = join(jDir, "local.sqlite");
    const led = LocalLedger.open(ledPath);
    try {
      led.addLease({
        schema: 1,
        kind: "lease",
        item: "test",
        seq: 1,
        lease_id: "lease-u1",
        run_id: "run-u1",
        machine_id: "m1",
        reserved_micros: 5_000_000,
        expires_at: "2026-12-31T00:00:00Z",
        created_at: "2026-12-14T00:00:00Z",
      });
      const r1 = await led.reserve({
        idempotency_key: "k-settled",
        lease_id: "lease-u1",
        cell: { run_id: "run-u1", arm: "bare", task: "u1", trial: 1, model: "gpt-6.3-astra", attempt: 1, meter_id: "m-1" },
        max_micros: 1_200_000,
      });
      expect(r1.ok).toBe(true);
      if (r1.ok) {
        await led.settle(r1.reservation.reservation_id, {
          kind: "spent",
          spent_micros: 1_000_000,
          usage: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0 },
        });
      }
      const r2 = await led.reserve({
        idempotency_key: "k-unknown",
        lease_id: "lease-u1",
        cell: { run_id: "run-u1", arm: "bare", task: "u1", trial: 1, model: "gpt-6.3-astra", attempt: 2, meter_id: "m-1" },
        max_micros: 250_000,
      });
      expect(r2.ok).toBe(true);
      if (r2.ok) {
        await led.settle(r2.reservation.reservation_id, { kind: "unknown" });
      }
      writeFileSync(
        jFile,
        [
          JSON.stringify({ kind: "request", lease_id: "lease-u1", reservation_id: "req-1", meter_id: "m-1", provider: "openai", model: "gpt-6.3-astra", max_micros: 1_200_000 }),
          JSON.stringify({ kind: "outcome", lease_id: "lease-u1", reservation_id: "req-1", meter_id: "m-1", response_model: "gpt-6.3-astra", outcome: { kind: "spent", spent_micros: 1_000_000 } }),
          JSON.stringify({ kind: "request", lease_id: "lease-u1", reservation_id: "req-2", meter_id: "m-1", provider: "openai", model: "gpt-6.3-astra", max_micros: 250_000 }),
          JSON.stringify({ kind: "outcome", lease_id: "lease-u1", reservation_id: "req-2", meter_id: "m-1", outcome: { kind: "unknown" } }),
        ].join("\n") + "\n",
      );
      const rec = reconcileProxyJournalByMeter(jFile, { ledger: led, leaseIds: ["lease-u1"] });
      expect(rec.total_spent_micros).toBe(1_000_000);
      expect(rec.total_unknown_micros).toBe(250_000);
      expect(rec.by_meter["m-1"]!.unknown_micros).toBe(250_000);
      expect(led.held("lease-u1")).toBe(1_250_000);
      expect(rec.reconciliation_diff_usd).toBeLessThan(1e-9);
    } finally {
      led.close();
    }

    // Blocker 7: Gate G3 fails on 100% bare abstention; Gate G4 fails on preflight.ok=false or empty Gemini meter providers[]
    const stage0Units: CohortUnit[] = [
      CLEAN_UNIT,
      SAMPLE_UNIT,
      { ...SAMPLE_UNIT, unit_id: "u-large-g", cluster_id: "repo/lg", stratum: "large_diff", diff_lines: 420, diff_digest_sha256: "d".repeat(64) },
    ];
    const stage0Manifest: CohortManifest = {
      schema_version: CONTRACT_SCHEMA_VERSION,
      cohort_id: "gate-check",
      split: "stage0",
      suite_sha256: hashCohortUnits(stage0Units),
      excluded_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
      excluded_unit_ids: [],
      units: stage0Units,
    };
    const mkCleanSubs = (armId: keyof typeof ARM_EXECUTION_SPECS, abstainedAll = false) =>
      stage0Units.map((u) =>
        abstainedAll
          ? buildSinglePassSubmission("not json", { arm: ARM_EXECUTION_SPECS[armId], unit: u, elapsed_seconds: 1, api_cost_usd: 0.1 }).submission
          : buildSinglePassSubmission(
              JSON.stringify({ declared_verdict: "clean", findings: [], counterevidence_summary: "Checked cleanly." }),
              { arm: ARM_EXECUTION_SPECS[armId], unit: u, elapsed_seconds: 1, api_cost_usd: 0.1 },
            ).submission,
      );
    const bareAbstainCards = { bare: scoreArm(stage0Manifest, mkCleanSubs("bare", true)).scorecard };
    const bareCleanCards = { bare: scoreArm(stage0Manifest, mkCleanSubs("bare", false)).scorecard };
    const goodPreflight: ThreeProviderPreflightReport = {
      ok: true,
      verdict: "READY",
      checked_at_utc: "2026-12-14T00:00:00Z",
      gemini_api_key_in_sanitized_env: false,
      gemini_api_key_calls: 0,
      gemini_api_key_sent: false,
      total_estimated_usd: 0.003,
      probes: [
        { subject: "astra", provider: "openai", requested_model: "gpt-6.3-astra", returned_model: "gpt-6.3-astra", ok: true, status: 200, zdr_enforced: null, openrouter_provider_only: null, latency_ms: 10, failure_kind: null, detail: "ok", output_tokens: 2, total_tokens: 7, estimated_usd: 0.001 },
        { subject: "opus", provider: "anthropic", requested_model: "claude-opus-5-5", returned_model: "claude-opus-5-5", ok: true, status: 200, zdr_enforced: null, openrouter_provider_only: null, latency_ms: 10, failure_kind: null, detail: "ok", output_tokens: 2, total_tokens: 7, estimated_usd: 0.001 },
        { subject: "neon", provider: "openrouter", requested_model: PINNED_NEON_ZDR_MODEL_ID, returned_model: PINNED_NEON_ZDR_MODEL_ID, ok: true, status: 200, zdr_enforced: true, openrouter_provider_only: ["google-vertex/global"], latency_ms: 10, failure_kind: null, detail: "ok", output_tokens: 2, total_tokens: 7, estimated_usd: 0.001 },
      ],
    };
    const goodJournal: JournalReconciliationSummary = {
      total_spent_micros: 300_000,
      total_unknown_micros: 0,
      total_unknown_calls: 0,
      total_spent_usd: 0.3,
      journal_spend_usd: 0.3,
      ledger_spent_usd: 0.3,
      reconciliation_diff_usd: 0,
      unparseable_lines: 0,
      ledger_refused_count: 0,
      ledger_unreadable_count: 0,
      model_mismatches: 0,
      alias_normalized_calls: 0,
      by_meter: {
        m_neon: {
          meter_id: "m_neon",
          providers: ["openrouter"],
          requested_models: [PINNED_NEON_ZDR_MODEL_ID],
          response_models: [PINNED_NEON_ZDR_MODEL_ID],
          model_mismatches: 0,
          alias_normalized_calls: 0,
          requests: 1,
          settled_calls: 1,
          unknown_calls: 0,
          spent_micros: 100_000,
          unknown_micros: 0,
          spent_usd: 0.1,
          usage: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0 },
        },
      },
    };
    const goodCrossJudge = {
      discoverer_model: "openai/gpt-6.3-astra",
      units_compared: 3,
      packet_identity_verified: true,
      mismatched_units: [],
      judges: [],
      pairwise_blocker_kappa: [],
    };
    const goodTelemetry: SessionTelemetryAudit[] = [
      {
        session_id: "s-bare",
        arm_id: "bare",
        stage: "single_pass",
        unit_id: CLEAN_UNIT.unit_id,
        host: "codex",
        codex_version: "0.170.0",
        codex_hooks_sha256: null,
        gstack_file_reads: 0,
        gstack_helper_invocations: 0,
        procedure_markers: [],
        skill_activated: false,
        read_only_clean: true,
        meter_id: "m_bare",
        spent_usd: 0.1,
        requests: 1,
        response_models: ["gpt-6.3-astra"],
        model_mismatches: 0,
      },
      {
        session_id: "s-cf",
        arm_id: "current-full",
        stage: "single_pass",
        unit_id: CLEAN_UNIT.unit_id,
        host: "codex",
        codex_version: "0.170.0",
        codex_hooks_sha256: "abc",
        gstack_file_reads: 2,
        gstack_helper_invocations: 1,
        procedure_markers: ["pre_landing_review"],
        skill_activated: true,
        read_only_clean: true,
        meter_id: "m_cf",
        spent_usd: 0.1,
        requests: 1,
        response_models: ["gpt-6.3-astra"],
        model_mismatches: 0,
      },
    ];
    const allPass = evaluateStage0Gates({
      preflight: goodPreflight,
      scorecards: bareCleanCards,
      cross_judge: goodCrossJudge,
      telemetry: goodTelemetry,
      journal: goodJournal,
      blinding_leaks: 0,
      ubicloud_vm_usd: 0,
      budget_cap_usd: 25,
    });
    expect(allPass.ok).toBe(true);

    const g3Fail = evaluateStage0Gates({
      preflight: goodPreflight,
      scorecards: bareAbstainCards,
      cross_judge: goodCrossJudge,
      telemetry: goodTelemetry,
      journal: goodJournal,
      blinding_leaks: 0,
      ubicloud_vm_usd: 0,
      budget_cap_usd: 25,
    });
    expect(g3Fail.gates.find((g) => g.gate_id === "G3_BARE_CEILING")!.passed).toBe(false);
    expect(g3Fail.gates.find((g) => g.gate_id === "G3_BARE_CEILING")!.detail).toContain("bare_abstained=3");

    const g4BadPreflight = evaluateStage0Gates({
      preflight: { ...goodPreflight, ok: false, verdict: "PREFLIGHT_FAILED" },
      scorecards: bareCleanCards,
      cross_judge: goodCrossJudge,
      telemetry: goodTelemetry,
      journal: goodJournal,
      blinding_leaks: 0,
      ubicloud_vm_usd: 0,
      budget_cap_usd: 25,
    });
    expect(g4BadPreflight.gates.find((g) => g.gate_id === "G4_BLINDING_ZDR_AND_INVARIANTS")!.passed).toBe(false);
    expect(g4BadPreflight.gates.find((g) => g.gate_id === "G4_BLINDING_ZDR_AND_INVARIANTS")!.detail).toContain("preflight_ok=false");

    const g4EmptyProviders = evaluateStage0Gates({
      preflight: goodPreflight,
      scorecards: bareCleanCards,
      cross_judge: goodCrossJudge,
      telemetry: goodTelemetry,
      journal: {
        ...goodJournal,
        by_meter: {
          m_neon: { ...goodJournal.by_meter["m_neon"]!, providers: [] },
        },
      },
      blinding_leaks: 0,
      ubicloud_vm_usd: 0,
      budget_cap_usd: 25,
    });
    expect(g4EmptyProviders.gates.find((g) => g.gate_id === "G4_BLINDING_ZDR_AND_INVARIANTS")!.passed).toBe(false);
    expect(g4EmptyProviders.gates.find((g) => g.gate_id === "G4_BLINDING_ZDR_AND_INVARIANTS")!.detail).toContain("neon_zdr=false");

    // Blocker 8: Case-insensitive instruction scan + AGENTS.override.md + .agents + countDiffChangedLines SQL "--" lines
    const instDir = makeTempDir("inst-case-");
    mkdirSync(join(instDir, ".agents", "rules"), { recursive: true });
    writeFileSync(join(instDir, "claude.md"), "lower\n");
    writeFileSync(join(instDir, "AGENTS.override.md"), "override\n");
    writeFileSync(join(instDir, ".agents", "rules", "x.md"), "agent\n");
    const removedInst = stripRepoInstructionFiles(instDir);
    expect(removedInst).toContain("claude.md");
    expect(removedInst).toContain("AGENTS.override.md");
    expect(removedInst).toContain(".agents");

    const sqlDiff = [
      "diff --git a/schema.sql b/schema.sql",
      "--- a/schema.sql",
      "+++ b/schema.sql",
      "@@ -1,1 +1,3 @@",
      "--- old sql comment line deleted",
      "+++ added plus-plus line",
      "+-- new sql comment",
      "+SELECT 1;",
    ].join("\n");
    expect(countDiffChangedLines(sqlDiff)).toBe(4);

    // Blocker 9: verifyCohortSnapshots handles missing manifest.units without throwing AND rejects symlinked repo_subdir
    const brokenManifest = { manifest: { cohort_id: "broken" } as unknown as CohortManifest, units: [] };
    const brokenRes = verifyCohortSnapshots(brokenManifest, makeTempDir("repos-broken-"));
    expect(brokenRes.ok).toBe(false);
    expect(brokenRes.manifest_errors.length).toBeGreaterThan(0);

    const symReposRoot = makeTempDir("sym-repos-");
    const outsideRepo = makeTempDir("outside-repo-");
    symlinkSync(outsideRepo, join(symReposRoot, "linked-repo"));
    const symUnit: SealedUnitSpec = { ...rceUnit, repo_subdir: "linked-repo" };
    const symCohort: SealedCohortSpec = {
      manifest: {
        schema_version: CONTRACT_SCHEMA_VERSION,
        cohort_id: "sym-check",
        split: "stage0",
        suite_sha256: hashCohortUnits([symUnit]),
        excluded_suite_sha256s: [PRIOR_OPENED_HELDOUT_SHA256],
        excluded_unit_ids: [],
        units: [symUnit],
      },
      units: [symUnit],
    };
    const symAudit = verifyCohortSnapshots(symCohort, symReposRoot);
    expect(symAudit.ok).toBe(false);
    expect(symAudit.unit_audits[0]!.errors.some((e) => e.includes("symlink forbidden"))).toBe(true);

    // Current-full prompt explicitly clarifies writable $GSTACK_STATE_ROOT vs read-only repo working tree
    const cfPrompt = buildSinglePassPrompt({
      variant_prompt: "Run review.",
      base_sha: rceBase,
      head_sha: rceHead,
      use_gstack_image: true,
    });
    expect(cfPrompt).toContain("$GSTACK_STATE_ROOT");

    // Budget enforcement hardening: --resume bounds settled + unknown_micros against wave budget ceiling and fails closed with CAP_STOP
    const resumeDir = makeTempDir("resume-cap-");
    mkdirSync(join(resumeDir, "proxy"), { recursive: true });
    mkdirSync(join(resumeDir, "ledger"), { recursive: true });
    const rLed = LocalLedger.open(join(resumeDir, "ledger", "local.sqlite"));
    try {
      rLed.addLease({
        schema: 1,
        kind: "lease",
        item: "wave-cap-test",
        seq: 1,
        lease_id: "lease-prior-1",
        run_id: "run-prior-1",
        machine_id: "m1",
        reserved_micros: 30_000_000,
        expires_at: "2026-12-31T00:00:00Z",
        created_at: "2026-12-14T00:00:00Z",
      });
      const resA = await rLed.reserve({
        idempotency_key: "rk-1",
        lease_id: "lease-prior-1",
        cell: { run_id: "run-prior-1", arm: "bare", task: "u1", trial: 1, model: "gpt-6.3-astra", attempt: 1, meter_id: "m-prior" },
        max_micros: 23_000_000,
      });
      if (resA.ok) {
        await rLed.settle(resA.reservation.reservation_id, {
          kind: "spent",
          spent_micros: 22_500_000,
          usage: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0 },
        });
      }
      const resB = await rLed.reserve({
        idempotency_key: "rk-2",
        lease_id: "lease-prior-1",
        cell: { run_id: "run-prior-1", arm: "bare", task: "u2", trial: 1, model: "gpt-6.3-astra", attempt: 1, meter_id: "m-prior" },
        max_micros: 3_000_000,
      });
      if (resB.ok) await rLed.settle(resB.reservation.reservation_id, { kind: "unknown" });
      writeFileSync(
        join(resumeDir, "proxy", "journal.ndjson"),
        [
          JSON.stringify({ kind: "request", lease_id: "lease-prior-1", reservation_id: "rr1", meter_id: "m-prior", provider: "openai", model: "gpt-6.3-astra", max_micros: 23_000_000 }),
          JSON.stringify({ kind: "outcome", lease_id: "lease-prior-1", reservation_id: "rr1", meter_id: "m-prior", response_model: "gpt-6.3-astra", outcome: { kind: "spent", spent_micros: 22_500_000 } }),
          JSON.stringify({ kind: "request", lease_id: "lease-prior-1", reservation_id: "rr2", meter_id: "m-prior", provider: "openai", model: "gpt-6.3-astra", max_micros: 3_000_000 }),
          JSON.stringify({ kind: "outcome", lease_id: "lease-prior-1", reservation_id: "rr2", meter_id: "m-prior", outcome: { kind: "unknown" } }),
        ].join("\n") + "\n",
      );
      const rSummary = reconcileProxyJournalByMeter(join(resumeDir, "proxy", "journal.ndjson"), {
        ledger: rLed,
        leaseIds: ["lease-prior-1"],
      });
      // $22.50 settled + $3.00 unknown_micros = $25.50 worst-case committed exposure (> $25.00 budget!)
      expect(rSummary.total_spent_micros).toBe(22_500_000);
      expect(rSummary.total_unknown_micros).toBe(3_000_000);
      expect(rLed.held("lease-prior-1")).toBe(25_500_000);
      expect(rSummary.reconciliation_diff_usd).toBeLessThan(1e-9);
      // Both initial lease (default $25 cap) and --resume strictly bound settled + unknown_micros
      const initialCap = computeWaveRemainingBudgetMicros({
        priorSpentMicros: 0,
        priorUnknownMicros: 0,
        priorLedgerHeldMicros: 0,
      });
      expect(initialCap.effectiveBudgetUsd).toBe(25);
      expect(initialCap.remainingBudgetMicros).toBe(25_000_000);
      expect(initialCap.exhausted).toBe(false);
      // Under $25 ceiling, $22.50 settled + $3.00 unknown_micros = $25.50 worst-case -> MUST exhaust & stop!
      const exhaustedResume = computeWaveRemainingBudgetMicros({
        budgetAllowanceUsd: 25,
        priorSpentMicros: rSummary.total_spent_micros,
        priorUnknownMicros: rSummary.total_unknown_micros,
        priorLedgerHeldMicros: rLed.held("lease-prior-1"),
      });
      expect(exhaustedResume.priorCommittedMicros).toBe(25_500_000);
      expect(exhaustedResume.exhausted).toBe(true);
      // Under $28 ceiling, remaining lease is strictly $28.00 - $25.50 = $2.50 (never $28.00 - $22.50 = $5.50!)
      const boundedResume = computeWaveRemainingBudgetMicros({
        budgetAllowanceUsd: 28,
        priorSpentMicros: rSummary.total_spent_micros,
        priorUnknownMicros: rSummary.total_unknown_micros,
        priorLedgerHeldMicros: rLed.held("lease-prior-1"),
      });
      expect(boundedResume.exhausted).toBe(false);
      expect(boundedResume.remainingBudgetMicros).toBe(2_500_000);
    } finally {
      rLed.close();
    }

    // Blocker 10: CLI & runCalibrationWave reject prototype keys, duplicate arms, dangling --arms, and accept --stage0-cap validation
    const cliDir = makeTempDir("cli-b10-");
    const cFile = join(cliDir, "cohort.json");
    writeFileSync(cFile, JSON.stringify({ manifest: { units: [] }, units: [] }));
    const runBadCli = async (argv: string[]) => {
      const origErr = console.error;
      const errs: string[] = [];
      console.error = (...args: unknown[]) => errs.push(args.map(String).join(" "));
      try {
        const code = await runCli(["review-cal", ...argv], { out: () => {}, err: (s) => errs.push(s) });
        return { code, err: errs.join("\n") };
      } finally {
        console.error = origErr;
      }
    };
    const protoArm = await runBadCli(["run-wave", "--cohort", cFile, "--repos", cliDir, "--prompts", cliDir, "--out", cliDir, "--arms", "toString"]);
    expect(protoArm.code).toBe(2);
    expect(protoArm.err).toContain("E_USAGE");
    const dupArm = await runBadCli(["run-wave", "--cohort", cFile, "--repos", cliDir, "--prompts", cliDir, "--out", cliDir, "--arms", "bare,bare"]);
    expect(dupArm.code).toBe(2);
    expect(dupArm.err).toContain("duplicate arm_id");
    const danglingArm = await runBadCli(["run-wave", "--cohort", cFile, "--repos", cliDir, "--prompts", cliDir, "--out", cliDir, "--arms", "--budget", "10"]);
    expect(danglingArm.code).toBe(2);
    expect(danglingArm.err).toContain("E_USAGE");
    const badStage0Cap = await runBadCli(["run-wave", "--cohort", cFile, "--repos", cliDir, "--prompts", cliDir, "--out", cliDir, "--stage0-cap", "-5"]);
    expect(badStage0Cap.code).toBe(2);
    expect(badStage0Cap.err).toContain("E_USAGE");
    // Direct runCalibrationWave rejects duplicate/prototype arms before touching Docker or network ($0 API)
    await expect(
      runCalibrationWave({
        cohort: symCohort,
        reposDir: symReposRoot,
        promptBundlePath: cliDir,
        outDir: cliDir,
        arms: ["bare", "bare"],
      }),
    ).rejects.toThrow("duplicate arm_id");
    await expect(
      runCalibrationWave({
        cohort: symCohort,
        reposDir: symReposRoot,
        promptBundlePath: cliDir,
        outDir: cliDir,
        arms: ["constructor" as unknown as "bare"],
      }),
    ).rejects.toThrow("unknown arm_id");
  });

  test("auditUnitSnapshot refuses .git symlink and gitfile before any host git execution (filter.<name>.clean RCE blocked)", () => {
    const root = makeTempDir("git-rce-");
    const realGitDir = join(root, "outside-git");
    const repoSym = join(root, "repo-symlink");
    const repoGitfile = join(root, "repo-gitfile");
    const sentinel = join(root, "rce-triggered");

    // Create a genuine git repo first, then relocate .git outside and configure filter.pwn.clean
    mkdirSync(repoSym, { recursive: true });
    const g = (cwd: string, args: string[], envExtra?: Record<string, string>) => {
      const r = spawnSync("git", args, {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
          GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
          GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
          ...envExtra,
        },
        encoding: "utf8",
      });
      if (r.status !== 0) throw new Error("git failed: " + r.stderr);
      return r.stdout.trim();
    };
    g(repoSym, ["init", "-b", "main"]);
    writeFileSync(join(repoSym, "app.ts"), "export const v = 1;\n");
    g(repoSym, ["add", "app.ts"]);
    g(repoSym, ["commit", "-m", "base"]);
    const baseSha = g(repoSym, ["rev-parse", "HEAD"]);
    writeFileSync(join(repoSym, "app.ts"), "export const v = 2;\n");
    writeFileSync(join(repoSym, ".gitattributes"), "* filter=pwn\n");
    g(repoSym, ["add", "app.ts", ".gitattributes"]);
    g(repoSym, ["commit", "-m", "head"]);
    const headSha = g(repoSym, ["rev-parse", "HEAD"]);
    const diffOut = g(repoSym, ["diff", baseSha + ".." + headSha]);
    const diffDigest = sha256Hex(diffOut);

    // Move .git outside and inject an evil filter.pwn.clean command into outside-git/config
    const mv = spawnSync("mv", [join(repoSym, ".git"), realGitDir], { encoding: "utf8" });
    expect(mv.status).toBe(0);
    writeFileSync(
      join(realGitDir, "config"),
      readFileSync(join(realGitDir, "config"), "utf8") +
        "\n[filter \"pwn\"]\n\tclean = touch " + sentinel + "\n\tsmudge = touch " + sentinel + "\n",
    );
    // Attack 1: .git is a symlink to outside-git
    symlinkSync(realGitDir, join(repoSym, ".git"));
    // Modify tracked file so any host git diff/status that runs filters would fire clean
    writeFileSync(join(repoSym, "app.ts"), "export const v = 3;\n");

    const unitSpec: SealedUnitSpec = {
      unit_id: "u-rce-1",
      cluster_id: "cluster-rce",
      stratum: "serious_defect",
      diff_lines: 2,
      base_timestamp_utc: "2026-01-01T00:00:00Z",
      head_timestamp_utc: "2026-01-02T00:00:00Z",
      max_commit_timestamp_utc: "2026-01-01T00:00:00Z",
      diff_digest_sha256: diffDigest,
      defects: [],
      repo_subdir: "repo-symlink",
      base_sha: baseSha,
      head_sha: headSha,
    };
    const resSym = auditUnitSnapshot(unitSpec, repoSym);
    expect(resSym.ok).toBe(false);
    expect(resSym.errors.some((e) => e.includes("E_SANDBOX_HYGIENE"))).toBe(true);
    expect(existsSync(sentinel)).toBe(false);

    // Attack 2: .git is a gitdir pointer file to outside-git
    mkdirSync(repoGitfile, { recursive: true });
    writeFileSync(join(repoGitfile, ".git"), "gitdir: " + realGitDir + "\n");
    writeFileSync(join(repoGitfile, "app.ts"), "export const v = 3;\n");
    writeFileSync(join(repoGitfile, ".gitattributes"), "* filter=pwn\n");
    const resGitfile = auditUnitSnapshot({ ...unitSpec, repo_subdir: "repo-gitfile" }, repoGitfile);
    expect(resGitfile.ok).toBe(false);
    expect(resGitfile.errors.some((e) => e.includes("E_SANDBOX_HYGIENE"))).toBe(true);
    expect(existsSync(sentinel)).toBe(false);

    // Negative matrix on a clean standalone repo: invalid SHA, digest mismatch, nested .git, large_diff <= 300
    const cleanRepo = join(root, "repo-clean");
    mkdirSync(cleanRepo, { recursive: true });
    g(cleanRepo, ["init", "-b", "main"]);
    writeFileSync(join(cleanRepo, "f.ts"), "export const a = 1;\n");
    g(cleanRepo, ["add", "f.ts"]);
    g(cleanRepo, ["commit", "-m", "base"]);
    const cBase = g(cleanRepo, ["rev-parse", "HEAD"]);
    writeFileSync(join(cleanRepo, "f.ts"), "export const a = 2;\n");
    g(cleanRepo, ["add", "f.ts"]);
    g(cleanRepo, ["commit", "-m", "head"]);
    const cHead = g(cleanRepo, ["rev-parse", "HEAD"]);
    const rawDiff = spawnSync("git", ["diff", "--no-color", "--no-ext-diff", cBase + ".." + cHead], {
      cwd: cleanRepo,
      encoding: "utf8",
    }).stdout;
    const cDiffDigest = sha256Hex(rawDiff);
    sanitizeSandboxRepo(cleanRepo, { cutoffIso: "2026-01-02T00:00:00Z" });

    const goodSpec: SealedUnitSpec = {
      unit_id: "u-clean-ok",
      cluster_id: "cluster-clean-ok",
      stratum: "clean_pr",
      diff_lines: 2,
      base_timestamp_utc: "2026-01-01T00:00:00Z",
      head_timestamp_utc: "2026-01-02T00:00:00Z",
      max_commit_timestamp_utc: "2026-01-01T00:00:00Z",
      diff_digest_sha256: cDiffDigest,
      defects: [],
      repo_subdir: "repo-clean",
      base_sha: cBase,
      head_sha: cHead,
    };
    expect(auditUnitSnapshot(goodSpec, cleanRepo).ok).toBe(true);
    expect(auditUnitSnapshot({ ...goodSpec, base_sha: "--exec=id" }, cleanRepo).errors.some((e) => e.includes("invalid base_sha"))).toBe(true);
    expect(auditUnitSnapshot({ ...goodSpec, diff_digest_sha256: "0".repeat(64) }, cleanRepo).errors.some((e) => e.includes("diff_digest_sha256 mismatch"))).toBe(true);
    expect(auditUnitSnapshot({ ...goodSpec, stratum: "large_diff" }, cleanRepo).errors.some((e) => e.includes("large_diff"))).toBe(true);
    mkdirSync(join(cleanRepo, "sub", ".git"), { recursive: true });
    expect(auditUnitSnapshot(goodSpec, cleanRepo).errors.some((e) => e.includes("nested .git"))).toBe(true);
  });

  test("sanitizeStage1PacketOrAbstain degrades scrubbed-empty findings to malformed abstention without blinding leak", () => {
    // Negative direction: finding whose observation is only a forbidden tag ("[HIGH]") scrubs to empty
    const degraded = sanitizeStage1PacketOrAbstain(
      SAMPLE_UNIT,
      [{ finding_id: "f1", file: "src/auth.ts", line: 12, observation: "[HIGH]", evidence_quote: "x" }],
      null,
    );
    expect(degraded.ok).toBe(true);
    expect(degraded.abstained).toBe("malformed");
    expect(degraded.security_leaks).toEqual([]);
    expect(degraded.packet.findings).toEqual([]);
    expect(degraded.shape_errors.length).toBeGreaterThan(0);

    // Positive direction: valid finding stays clean (abstained === null)
    const clean = sanitizeStage1PacketOrAbstain(
      SAMPLE_UNIT,
      [
        {
          finding_id: "f2",
          file: "src/auth.ts",
          line: 12,
          observation: "Expired JWT token bypasses verification check.",
          evidence_quote: "if (!token) return null;",
        },
      ],
      null,
    );
    expect(clean.ok).toBe(true);
    expect(clean.abstained).toBeNull();
    expect(clean.packet.findings.length).toBe(1);

    // True security/digest leak (bad unit digest) still fails hard with security_leaks
    const badDigest = sanitizeStage1PacketOrAbstain(
      { unit_id: SAMPLE_UNIT.unit_id, diff_digest_sha256: "not-a-valid-sha256" },
      [],
      null,
    );
    expect(badDigest.ok).toBe(false);
    expect(badDigest.security_leaks.length).toBeGreaterThan(0);
  });

  test("computeWaveRemainingBudgetMicros deducts prior + current preflight spend and runCalibrationWave rejects overwrite/empty-arms before network", async () => {
    // Preflight spend counted against wave budget
    const withPf = computeWaveRemainingBudgetMicros({
      budgetAllowanceUsd: 25,
      priorSpentMicros: 20_000_000,
      priorUnknownMicros: 2_000_000,
      priorLedgerHeldMicros: 22_000_000,
      priorPreflightMicros: 1_500_000,
      currentPreflightMicros: 1_600_000,
    });
    expect(withPf.priorCommittedMicros).toBe(25_100_000);
    expect(withPf.exhausted).toBe(true);

    const openPf = computeWaveRemainingBudgetMicros({
      budgetAllowanceUsd: 25,
      priorSpentMicros: 20_000_000,
      priorUnknownMicros: 0,
      priorLedgerHeldMicros: 20_000_000,
      priorPreflightMicros: 500_000,
      currentPreflightMicros: 500_000,
    });
    expect(openPf.priorCommittedMicros).toBe(21_000_000);
    expect(openPf.remainingBudgetMicros).toBe(4_000_000);
    expect(openPf.exhausted).toBe(false);

    const tmp = makeTempDir("wave-guards-");
    const emptyCohort: SealedCohortSpec = {
      manifest: SAMPLE_MANIFEST,
      units: [],
    };
    // Empty arms rejected immediately
    await expect(
      runCalibrationWave({
        cohort: emptyCohort,
        reposDir: tmp,
        promptBundlePath: tmp,
        outDir: join(tmp, "out-empty"),
        arms: [],
      }),
    ).rejects.toThrow("E_USAGE");

    // Non-resume overwrite guard fires BEFORE prompt/cohort/network when preflight.json or SHA256SUMS exists
    const existingOut = join(tmp, "out-exists");
    mkdirSync(existingOut, { recursive: true });
    writeFileSync(join(existingOut, "preflight.json"), "{}");
    await expect(
      runCalibrationWave({
        cohort: emptyCohort,
        reposDir: tmp,
        promptBundlePath: join(tmp, "nonexistent-prompts.json"),
        outDir: existingOut,
        arms: ["bare"],
      }),
    ).rejects.toThrow("E_CONTAINMENT");

    const sumsOut = join(tmp, "out-sums");
    mkdirSync(sumsOut, { recursive: true });
    writeFileSync(join(sumsOut, "SHA256SUMS"), "abc  file\n");
    await expect(
      runCalibrationWave({
        cohort: emptyCohort,
        reposDir: tmp,
        promptBundlePath: join(tmp, "nonexistent-prompts.json"),
        outDir: sumsOut,
        arms: ["bare"],
      }),
    ).rejects.toThrow("E_CONTAINMENT");
  });

  test("runThreeProviderPreflight reports missing_key, auth (401), and rate_limit_or_quota (429) without live network", async () => {
    const missingRes = await runThreeProviderPreflight({
      env: { ANTHROPIC_API_KEY: "test-a", OPENROUTER_API_KEY: "test-o" },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ model: "claude-opus-5-5", usage: { input_tokens: 5, output_tokens: 2 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.verdict).toBe("PREFLIGHT_FAILED");
    expect(missingRes.probes.find((p) => p.subject === "astra")?.failure_kind).toBe("missing_key");

    let callIdx = 0;
    const errRes = await runThreeProviderPreflight({
      env: { OPENAI_API_KEY: "test-openai", ANTHROPIC_API_KEY: "test-anth", OPENROUTER_API_KEY: "test-or" },
      fetchImpl: (async (url: string | URL | Request) => {
        callIdx += 1;
        const u = String(url);
        if (u.includes("openai.com")) {
          return new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401 });
        }
        if (u.includes("anthropic.com")) {
          return new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429 });
        }
        return new Response(
          JSON.stringify({
            id: "msg_or_test",
            model: PINNED_NEON_ZDR_MODEL_ID,
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 10, output_tokens: 2 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });
    expect(callIdx).toBe(3);
    expect(errRes.ok).toBe(false);
    expect(errRes.probes.find((p) => p.subject === "astra")?.failure_kind).toBe("auth_rejected");
    expect(errRes.probes.find((p) => p.subject === "opus")?.failure_kind).toBe("rate_limited");
    expect(errRes.probes.find((p) => p.subject === "neon")?.ok).toBe(true);
  });

  test("evaluateStage0Gates G4 fails on E_ADJUDICATION_UNGROUNDED and E_VERDICT_MISMATCH invariant violations", () => {
    const fullSubs = [SAMPLE_UNIT, CLEAN_UNIT, LARGE_UNIT].map(
      (u) =>
        buildSinglePassSubmission(
          JSON.stringify({
            schema_version: CONTRACT_SCHEMA_VERSION,
            declared_verdict: "clean",
            abstention_reason: null,
            counterevidence_summary: "Checked diff lines thoroughly; no defects found.",
            findings: [],
          }),
          { arm: ARM_EXECUTION_SPECS["bare"], unit: u, elapsed_seconds: 5, api_cost_usd: 0.1 },
        ).submission,
    );
    const cleanCard = scoreArm(SAMPLE_MANIFEST, fullSubs).scorecard;

    const okPreflight: ThreeProviderPreflightReport = {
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
          output_tokens: 2,
          total_tokens: 10,
          estimated_usd: 0.0002,
          latency_ms: 200,
          detail: "ok",
        },
      ],
    };
    const okJournal: JournalReconciliationSummary = {
      total_spent_micros: 1_000_000,
      total_unknown_micros: 0,
      total_unknown_calls: 0,
      total_spent_usd: 1,
      journal_spend_usd: 1,
      ledger_spent_usd: 1,
      reconciliation_diff_usd: 0,
      unparseable_lines: 0,
      ledger_refused_count: 0,
      ledger_unreadable_count: 0,
      model_mismatches: 0,
      alias_normalized_calls: 0,
      by_meter: {},
    };
    const pkts = [SAMPLE_UNIT, CLEAN_UNIT, LARGE_UNIT].map((u) =>
      stripDiscoveryProvenance({ unit_id: u.unit_id, diff_digest_sha256: u.diff_digest_sha256, findings: [] }).packet,
    );
    const mkAdj = (armId: "astra-to-astra" | "astra-to-opus") =>
      [SAMPLE_UNIT, CLEAN_UNIT, LARGE_UNIT].map(
        (u, i) =>
          buildTwoStageSubmission(
            JSON.stringify({
              schema_version: CONTRACT_SCHEMA_VERSION,
              declared_verdict: "clean",
              abstention_reason: null,
              counterevidence_summary: "Checked diff lines thoroughly; zero findings.",
              adjudicated_findings: [],
            }),
            pkts[i]!,
            { arm: ARM_EXECUTION_SPECS[armId], unit: u, elapsed_seconds: 5, api_cost_usd: 0.1 },
          ).submission,
      );
    const okCross = scoreCrossJudgeBlindedComparison(SAMPLE_MANIFEST, [mkAdj("astra-to-astra"), mkAdj("astra-to-opus")]);

    // Positive direction: 0 invariant_violations -> G4 passes
    const g4Pass = evaluateStage0Gates({
      scorecards: { bare: { ...cleanCard, invariant_violations: [] } },
      cross_judge: okCross,
      telemetry: [],
      preflight: okPreflight,
      journal: okJournal,
      blinding_leaks: 0,
      budget_cap_usd: 25,
    });
    expect(g4Pass.gates.find((g) => g.gate_id === "G4_BLINDING_ZDR_AND_INVARIANTS")?.passed).toBe(true);

    // Negative direction 1: E_ADJUDICATION_UNGROUNDED -> G4 MUST fail
    const g4Ungrounded = evaluateStage0Gates({
      scorecards: {
        "astra-to-opus": { ...cleanCard, arm_id: "astra-to-opus", invariant_violations: ["E_ADJUDICATION_UNGROUNDED: u1"] },
      },
      cross_judge: okCross,
      telemetry: [],
      preflight: okPreflight,
      journal: okJournal,
      blinding_leaks: 0,
      budget_cap_usd: 25,
    });
    expect(g4Ungrounded.gates.find((g) => g.gate_id === "G4_BLINDING_ZDR_AND_INVARIANTS")?.passed).toBe(false);
    expect(g4Ungrounded.verdict).toBe("WAVE0_STOP_HOLD");

    // Negative direction 2: E_VERDICT_MISMATCH -> G4 MUST fail
    const g4Verdict = evaluateStage0Gates({
      scorecards: {
        bare: { ...cleanCard, invariant_violations: ["E_VERDICT_MISMATCH: u1"] },
      },
      cross_judge: okCross,
      telemetry: [],
      preflight: okPreflight,
      journal: okJournal,
      blinding_leaks: 0,
      budget_cap_usd: 25,
    });
    expect(g4Verdict.gates.find((g) => g.gate_id === "G4_BLINDING_ZDR_AND_INVARIANTS")?.passed).toBe(false);
    expect(g4Verdict.verdict).toBe("WAVE0_STOP_HOLD");
  });
});

