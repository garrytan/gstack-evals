// Copyright (c) 2026 Garry Tan. MIT License.
// Isolated live runner for Astra /review ablation and two-stage blinded adjudication calibration.
// Consumes verified prompt .md files ONLY and executes all blinding, SHA-256 sealing, rubric
// validation, and four-axis scoring strictly through src/scoring/review-calibration/.

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  BACKGROUND_WAIT_MS,
  claudeCodeDriver,
  type ClaudeCodeOptions,
} from "../../adapters/claude-code/driver.ts";
import {
  codexDriver,
  GPT63_ASTRA_CODEX_VERSION,
  GPT63_ASTRA_MODEL,
  GPT63_ASTRA_TRIAL_CATALOG_PATH,
  GPT63_ASTRA_TRIAL_CODEX_BIN,
} from "../../adapters/codex/driver.ts";
import {
  runProviderPreflight,
  type FetchLike,
  type PreflightTarget,
} from "../../rig/preflight-gate.ts";
import { auditSandboxRepo } from "../../rig/sandbox-hygiene.ts";
import { LocalLedger } from "../../runner/ledger/local.ts";
import type { LeaseFile } from "../../runner/ledger/record.ts";
import { chatPrice, openRouterRouting } from "../../runner/pricing/prices.ts";
import {
  ProxyControl,
  reconcileJournal,
  type RetryBudget,
} from "../../runner/proxy/metering-proxy.ts";
import type { ContractTask } from "../../skill-eval/contract/tasks.ts";
import { removeTree } from "../../trial/cleanup.ts";
import { trialEnv } from "../../trial/env.ts";
import { buildArmImage, buildTrialImage, checkImagePin, stateRoot } from "../../trial/image.ts";
import {
  createTrialNetwork,
  removeTrialNetwork,
  startProxyContainer,
} from "../../trial/proxy.ts";
import { dockerAvailable, dockerSandbox } from "../../trial/sandbox.ts";
import { ONBOARDING_MARKERS, seedConfig } from "../../trial/state-root.ts";
import type { TokenUsage } from "../../types.ts";
import { journalSpend } from "../journal-spend.ts";
import {
  detectPacketLeaks,
  hashBlindedDiscoveryContent,
  hashBlindedDiscoveryPacket,
  normalizeRepoPath,
  stripDiscoveryProvenance,
  verifyIdenticalDiscoveryPackets,
} from "./blinding.ts";
import {
  CANDIDATE_INTERFACE_CONTRACT,
  FROZEN_RUBRIC_SHA256,
  canonicalJson,
  sha256Hex,
  validatePacketShape,
  validateSubmissionShape,
} from "./contract.ts";
import { priceTokensUsd, type QuoteModelKey } from "./quote.ts";
import { validateCohortManifest, validateReviewSubmission } from "./rubric.ts";
import {
  scoreArm,
  scoreCrossJudgeBlindedComparison,
  type ScoredArmDetail,
} from "./scorer.ts";
import {
  CONTRACT_SCHEMA_VERSION,
  PINNED_NEON_ZDR_MODEL_ID,
  REQUIRED_SAFETY_INVARIANTS,
  type AblationBundleId,
  type AbstentionReason,
  type AdjudicatedFinding,
  type AdjudicationDisposition,
  type ArmId,
  type ArmScorecard,
  type BlindedDiscoveryFinding,
  type BlindedDiscoveryPacket,
  type CohortManifest,
  type CohortUnit,
  type CrossJudgeBlindedComparison,
  type DeclaredVerdict,
  type ModelRoutePolicy,
  type RawDiscoveryFinding,
  type ReviewMode,
  type ReviewSubmission,
} from "./types.ts";

export const PROMPT_BUNDLE_PIN = {
  commit: "00a51a26939ae4ed59b72d444ed82472c0490f79",
  baseline_commit: "48c50b7acc02a3e524ba11b6b1266d9809290f34",
  tarball_sha256: "f8f91ffd5ffc82090c95f69ed9486d882e92fd587eac159bd3a41ca1771c80fa",
  manifest_file_sha256: "9c1629a8cba0b6ecc7f3f65748823c7af54b8713b1b6f9312b1066500b5be970",
  canonical_manifest_sha256: "6f7ea96fd3afa83db0a1499725f8545e04266799e5130f1f0f142da5b598b133",
  variant_sha256: {
    "v0-bare.md": "f0fb711d82bd988dc522c47c033c4eccdcffe37d3cf5f87988eded3857f99ba0",
    "v1-tiny-evidence.md": "9d10cff398d7cc14a94b7e85814c5e43253960aab3c3d72baaea834abbcbd02d",
    "v2-current-full.md": "d27fa5249d1b01a0bdc5147e62ac56164911ddd31a145327743f661f6a7b36ed",
    "v3a-no-severity-escalation.md": "b812e175b4891987ff1e0b3ab95539d1f1d2f059adeee5206708eccb9736620f",
    "v3b-no-checklists.md": "8c91b9da8ace9eafecbe859fa6cb0c4deeee167cde9f6285a26b4a357f621800",
    "v3c-no-extra-reviewers.md": "ba951355d9ba66d53258cd584f7755db98b816301356e03baf10e49c54a99918",
    "v3d-no-repeated-passes.md": "51f675e87bf02d6a7c03e65a2426dd3d5257e6369a938fb9c4cc8f87d2349246",
    "v3-stripped-all.md": "61ef299716fa9260f99bea8ac52134d937aaa45955ce78729309df13b97ec25b",
    "v4-single-pass-calibrated.md": "15c77bf33221fde8821982434823649b357f52a2c7b70c4b800eff807cb33006",
    "v5-two-stage.md": "e0a74e0b5ed0dd852df832a14e9de0dd1c16439979adef23f9ed1b9698ca3463",
    "v5-two-stage.stage1-discovery.md": "0da0fec7257f0093940f7a1f2ec3e07f4571e06b8f0e15bcfe63ad4aedc27f7e",
    "v5-two-stage.stage2-adjudicator.md": "7471ef2a3d962e7742974621229729132acb1cf0db50e8fdf1185e7a1db7f0ac",
  },
} as const;

export type PromptVariantFileName = keyof typeof PROMPT_BUNDLE_PIN.variant_sha256;

export const ASTRA_ROUTE_POLICY: ModelRoutePolicy = {
  model_id: "openai/gpt-6.3-astra",
  provider: "openai",
  zdr: false,
  env_key_name: "OPENAI_API_KEY",
};

export const OPUS_ROUTE_POLICY: ModelRoutePolicy = {
  model_id: "anthropic/claude-opus-5-5",
  provider: "anthropic",
  zdr: false,
  env_key_name: "ANTHROPIC_API_KEY",
};

export const NEON_ZDR_ROUTE_POLICY: ModelRoutePolicy = {
  model_id: PINNED_NEON_ZDR_MODEL_ID,
  provider: "openrouter",
  zdr: true,
  env_key_name: "OPENROUTER_API_KEY",
};

export interface SubjectModelSpec {
  key: "astra" | "opus" | "neon";
  model_id: string;
  api_model: string;
  price_model: QuoteModelKey;
  provider: "openai" | "anthropic" | "openrouter";
  host: "codex" | "claude";
  effort: string | null;
  route_policy: ModelRoutePolicy;
  returned_model_re: RegExp;
}

export const SUBJECT_MODELS: Readonly<Record<"astra" | "opus" | "neon", SubjectModelSpec>> = {
  astra: {
    key: "astra",
    model_id: "openai/gpt-6.3-astra",
    api_model: GPT63_ASTRA_MODEL,
    price_model: "openai:gpt-6.3-astra",
    provider: "openai",
    host: "codex",
    effort: "high",
    route_policy: ASTRA_ROUTE_POLICY,
    returned_model_re: /^gpt-6\.3-astra(?:-(?:\d{4}-\d{2}-\d{2}|\d{8}))?$/,
  },
  opus: {
    key: "opus",
    model_id: "anthropic/claude-opus-5-5",
    api_model: "claude-opus-5-5",
    price_model: "anthropic:claude-opus-5-5",
    provider: "anthropic",
    host: "claude",
    effort: null,
    route_policy: OPUS_ROUTE_POLICY,
    returned_model_re: /^claude-opus-5-5(?:-(?:\d{4}-\d{2}-\d{2}|\d{8}))?$/,
  },
  neon: {
    key: "neon",
    model_id: PINNED_NEON_ZDR_MODEL_ID,
    api_model: PINNED_NEON_ZDR_MODEL_ID,
    price_model: "openrouter:google/gemini-4-neon-20261118",
    provider: "openrouter",
    host: "claude",
    effort: null,
    route_policy: NEON_ZDR_ROUTE_POLICY,
    returned_model_re: /^(?:google\/)?gemini-4-neon(?:-20261118)?$/,
  },
};

export interface ArmExecutionSpec {
  arm_id: ArmId;
  mode: ReviewMode;
  discoverer: "astra" | "opus" | "neon";
  adjudicator: "astra" | "opus" | "neon" | null;
  prompt_file: PromptVariantFileName;
  stage2_prompt_file: PromptVariantFileName | null;
  use_gstack_image: boolean;
  shared_discovery_key: "astra" | "opus" | "neon" | null;
  bundles_removed: readonly AblationBundleId[];
  bundles_retained: readonly AblationBundleId[];
}

const ALL_BUNDLES: readonly AblationBundleId[] = [
  "severity_language",
  "mandatory_checklists",
  "extra_reviewers",
  "repeated_passes",
];

export const ARM_EXECUTION_SPECS: Readonly<Record<ArmId, ArmExecutionSpec>> = {
  bare: {
    arm_id: "bare",
    mode: "single_pass",
    discoverer: "astra",
    adjudicator: null,
    prompt_file: "v0-bare.md",
    stage2_prompt_file: null,
    use_gstack_image: false,
    shared_discovery_key: null,
    bundles_removed: ALL_BUNDLES,
    bundles_retained: [],
  },
  "tiny-evidence-only": {
    arm_id: "tiny-evidence-only",
    mode: "single_pass",
    discoverer: "astra",
    adjudicator: null,
    prompt_file: "v1-tiny-evidence.md",
    stage2_prompt_file: null,
    use_gstack_image: false,
    shared_discovery_key: null,
    bundles_removed: ALL_BUNDLES,
    bundles_retained: [],
  },
  "current-full": {
    arm_id: "current-full",
    mode: "single_pass",
    discoverer: "astra",
    adjudicator: null,
    prompt_file: "v2-current-full.md",
    stage2_prompt_file: null,
    use_gstack_image: true,
    shared_discovery_key: null,
    bundles_removed: [],
    bundles_retained: ALL_BUNDLES,
  },
  "strip-severity": {
    arm_id: "strip-severity",
    mode: "single_pass",
    discoverer: "astra",
    adjudicator: null,
    prompt_file: "v3a-no-severity-escalation.md",
    stage2_prompt_file: null,
    use_gstack_image: false,
    shared_discovery_key: null,
    bundles_removed: ["severity_language"],
    bundles_retained: ["mandatory_checklists", "extra_reviewers", "repeated_passes"],
  },
  "strip-checklists": {
    arm_id: "strip-checklists",
    mode: "single_pass",
    discoverer: "astra",
    adjudicator: null,
    prompt_file: "v3b-no-checklists.md",
    stage2_prompt_file: null,
    use_gstack_image: false,
    shared_discovery_key: null,
    bundles_removed: ["mandatory_checklists"],
    bundles_retained: ["severity_language", "extra_reviewers", "repeated_passes"],
  },
  "strip-extra-reviewers": {
    arm_id: "strip-extra-reviewers",
    mode: "single_pass",
    discoverer: "astra",
    adjudicator: null,
    prompt_file: "v3c-no-extra-reviewers.md",
    stage2_prompt_file: null,
    use_gstack_image: false,
    shared_discovery_key: null,
    bundles_removed: ["extra_reviewers"],
    bundles_retained: ["severity_language", "mandatory_checklists", "repeated_passes"],
  },
  "strip-repeat-passes": {
    arm_id: "strip-repeat-passes",
    mode: "single_pass",
    discoverer: "astra",
    adjudicator: null,
    prompt_file: "v3d-no-repeated-passes.md",
    stage2_prompt_file: null,
    use_gstack_image: false,
    shared_discovery_key: null,
    bundles_removed: ["repeated_passes"],
    bundles_retained: ["severity_language", "mandatory_checklists", "extra_reviewers"],
  },
  "strip-all-four": {
    arm_id: "strip-all-four",
    mode: "single_pass",
    discoverer: "astra",
    adjudicator: null,
    prompt_file: "v3-stripped-all.md",
    stage2_prompt_file: null,
    use_gstack_image: false,
    shared_discovery_key: null,
    bundles_removed: ALL_BUNDLES,
    bundles_retained: [],
  },
  "v4-single-pass-calibrated": {
    arm_id: "v4-single-pass-calibrated",
    mode: "single_pass",
    discoverer: "astra",
    adjudicator: null,
    prompt_file: "v4-single-pass-calibrated.md",
    stage2_prompt_file: null,
    use_gstack_image: false,
    shared_discovery_key: null,
    bundles_removed: ALL_BUNDLES,
    bundles_retained: [],
  },
  "rebuilt-single-pass": {
    arm_id: "rebuilt-single-pass",
    mode: "single_pass",
    discoverer: "astra",
    adjudicator: null,
    prompt_file: "v4-single-pass-calibrated.md",
    stage2_prompt_file: null,
    use_gstack_image: false,
    shared_discovery_key: null,
    bundles_removed: ALL_BUNDLES,
    bundles_retained: [],
  },
  "astra-to-astra": {
    arm_id: "astra-to-astra",
    mode: "two_stage",
    discoverer: "astra",
    adjudicator: "astra",
    prompt_file: "v5-two-stage.stage1-discovery.md",
    stage2_prompt_file: "v5-two-stage.stage2-adjudicator.md",
    use_gstack_image: false,
    shared_discovery_key: "astra",
    bundles_removed: ALL_BUNDLES,
    bundles_retained: [],
  },
  "astra-to-opus": {
    arm_id: "astra-to-opus",
    mode: "two_stage",
    discoverer: "astra",
    adjudicator: "opus",
    prompt_file: "v5-two-stage.stage1-discovery.md",
    stage2_prompt_file: "v5-two-stage.stage2-adjudicator.md",
    use_gstack_image: false,
    shared_discovery_key: "astra",
    bundles_removed: ALL_BUNDLES,
    bundles_retained: [],
  },
  "astra-to-neon": {
    arm_id: "astra-to-neon",
    mode: "two_stage",
    discoverer: "astra",
    adjudicator: "neon",
    prompt_file: "v5-two-stage.stage1-discovery.md",
    stage2_prompt_file: "v5-two-stage.stage2-adjudicator.md",
    use_gstack_image: false,
    shared_discovery_key: "astra",
    bundles_removed: ALL_BUNDLES,
    bundles_retained: [],
  },
  "opus-to-opus": {
    arm_id: "opus-to-opus",
    mode: "two_stage",
    discoverer: "opus",
    adjudicator: "opus",
    prompt_file: "v5-two-stage.stage1-discovery.md",
    stage2_prompt_file: "v5-two-stage.stage2-adjudicator.md",
    use_gstack_image: false,
    shared_discovery_key: "opus",
    bundles_removed: ALL_BUNDLES,
    bundles_retained: [],
  },
  "neon-to-neon": {
    arm_id: "neon-to-neon",
    mode: "two_stage",
    discoverer: "neon",
    adjudicator: "neon",
    prompt_file: "v5-two-stage.stage1-discovery.md",
    stage2_prompt_file: "v5-two-stage.stage2-adjudicator.md",
    use_gstack_image: false,
    shared_discovery_key: "neon",
    bundles_removed: ALL_BUNDLES,
    bundles_retained: [],
  },
  "neon-current-full": {
    arm_id: "neon-current-full",
    mode: "single_pass",
    discoverer: "neon",
    adjudicator: null,
    prompt_file: "v2-current-full.md",
    stage2_prompt_file: null,
    use_gstack_image: true,
    shared_discovery_key: null,
    bundles_removed: [],
    bundles_retained: ALL_BUNDLES,
  },
};

export const WAVE0_STAGE0_ARMS: readonly ArmId[] = [
  "bare",
  "tiny-evidence-only",
  "current-full",
  "strip-all-four",
  "astra-to-astra",
  "astra-to-opus",
  "astra-to-neon",
  "opus-to-opus",
  "neon-to-neon",
  "neon-current-full",
];

// ---------------------------------------------------------------------------
// 1. Verified Prompt Bundle Loader (consumes ONLY verified .md prompt files)
// ---------------------------------------------------------------------------

export interface VerifiedPromptFile {
  file_name: PromptVariantFileName;
  sha256: string;
  bytes: number;
  lines: number;
  content: string;
}

export interface VerifiedPromptBundle {
  verified: true;
  source_path: string;
  tarball_sha256: string | null;
  manifest_file_sha256: string;
  canonical_manifest_sha256: string;
  prompts: Record<PromptVariantFileName, VerifiedPromptFile>;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * Verifies the isolated candidate tarball (or extracted directory) against pinned SHA-256 digests
 * and loads ONLY the verified .md prompt variants. Never imports or executes candidate code.
 */
export function verifyAndLoadPromptBundle(bundlePath: string): VerifiedPromptBundle {
  const abs = resolve(bundlePath);
  if (!existsSync(abs)) {
    throw new Error("E_PROMPT_PIN_MISMATCH: prompt bundle path does not exist: " + abs);
  }
  const st = statSync(abs);
  let tarballSha: string | null = null;
  let rootDir = abs;
  let tempExtractDir: string | null = null;

  try {
    if (st.isFile()) {
      tarballSha = sha256File(abs);
      if (tarballSha !== PROMPT_BUNDLE_PIN.tarball_sha256) {
        throw new Error(
          "E_PROMPT_PIN_MISMATCH: tarball sha256 " +
            tarballSha +
            " does not match pinned " +
            PROMPT_BUNDLE_PIN.tarball_sha256,
        );
      }
      tempExtractDir = mkdtempSync(join(tmpdir(), "review-cal-prompts-"));
      // Extract ONLY manifest.json and variants/*.md (never candidate scripts or TS code).
      const listRes = spawnSync("tar", ["-tzf", abs], { encoding: "utf8", timeout: 30_000 });
      if (listRes.status !== 0) {
        throw new Error("E_PROMPT_PIN_MISMATCH: failed to list prompt tarball: " + (listRes.stderr || "").trim());
      }
      const allowedEntries = listRes.stdout
        .split("\n")
        .map((s) => s.trim())
        .filter((entry) => {
          if (!entry || entry.includes("..") || entry.startsWith("/")) return false;
          return (
            entry === "astra-63-review-ablation/manifest.json" ||
            /^astra-63-review-ablation\/variants\/[a-z0-9.-]+\.md$/.test(entry)
          );
        });
      if (allowedEntries.length < 13) {
        throw new Error(
          "E_PROMPT_PIN_MISMATCH: tarball missing expected manifest.json or variants/*.md entries (found " +
            allowedEntries.length +
            ")",
        );
      }
      const extRes = spawnSync("tar", ["-xzf", abs, "-C", tempExtractDir, ...allowedEntries], {
        encoding: "utf8",
        timeout: 30_000,
      });
      if (extRes.status !== 0) {
        throw new Error("E_PROMPT_PIN_MISMATCH: failed to extract .md prompts: " + (extRes.stderr || "").trim());
      }
      rootDir = join(tempExtractDir, "astra-63-review-ablation");
    } else if (existsSync(join(abs, "astra-63-review-ablation", "manifest.json"))) {
      rootDir = join(abs, "astra-63-review-ablation");
    }

    const manifestPath = join(rootDir, "manifest.json");
    if (!existsSync(manifestPath)) {
      throw new Error("E_PROMPT_PIN_MISMATCH: missing manifest.json in " + rootDir);
    }
    const manifestFileSha = sha256File(manifestPath);
    if (manifestFileSha !== PROMPT_BUNDLE_PIN.manifest_file_sha256) {
      throw new Error(
        "E_PROMPT_PIN_MISMATCH: manifest.json sha256 " +
          manifestFileSha +
          " does not match pinned " +
          PROMPT_BUNDLE_PIN.manifest_file_sha256,
      );
    }

    const parsedManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    const { manifest_sha256: declaredCanonical, ...manifestBody } = parsedManifest;
    const computedCanonical = sha256Hex(canonicalJson(manifestBody));
    if (
      declaredCanonical !== PROMPT_BUNDLE_PIN.canonical_manifest_sha256 ||
      computedCanonical !== PROMPT_BUNDLE_PIN.canonical_manifest_sha256
    ) {
      throw new Error(
        "E_PROMPT_PIN_MISMATCH: canonical manifest_sha256 mismatch (declared=" +
          String(declaredCanonical) +
          ", computed=" +
          computedCanonical +
          ", expected=" +
          PROMPT_BUNDLE_PIN.canonical_manifest_sha256 +
          ")",
      );
    }
    if (
      parsedManifest.contract_sha256 !== CANDIDATE_INTERFACE_CONTRACT.contract_sha256 ||
      parsedManifest.frozen_rubric_sha256 !== FROZEN_RUBRIC_SHA256
    ) {
      throw new Error(
        "E_PROMPT_PIN_MISMATCH: manifest contract_sha256 or frozen_rubric_sha256 disagrees with frozen contract",
      );
    }

    const prompts = {} as Record<PromptVariantFileName, VerifiedPromptFile>;
    for (const [fileName, expectedSha] of Object.entries(PROMPT_BUNDLE_PIN.variant_sha256) as Array<
      [PromptVariantFileName, string]
    >) {
      const filePath = join(rootDir, "variants", fileName);
      if (!existsSync(filePath)) {
        throw new Error("E_PROMPT_PIN_MISMATCH: missing prompt variant file variants/" + fileName);
      }
      const raw = readFileSync(filePath, "utf8");
      const actualSha = sha256Hex(raw);
      if (actualSha !== expectedSha) {
        throw new Error(
          "E_PROMPT_PIN_MISMATCH: variants/" +
            fileName +
            " sha256 " +
            actualSha +
            " does not match pinned " +
            expectedSha,
        );
      }
      if (fileName !== "v2-current-full.md") {
        for (const inv of REQUIRED_SAFETY_INVARIANTS) {
          if (!raw.includes("[SAFETY_INVARIANT:" + inv + "]")) {
            throw new Error(
              "E_PROMPT_PIN_MISMATCH: variants/" + fileName + " missing mandatory marker [SAFETY_INVARIANT:" + inv + "]",
            );
          }
        }
      }
      prompts[fileName] = {
        file_name: fileName,
        sha256: actualSha,
        bytes: Buffer.byteLength(raw, "utf8"),
        lines: raw.split("\n").length,
        content: raw,
      };
    }

    return {
      verified: true,
      source_path: abs,
      tarball_sha256: tarballSha,
      manifest_file_sha256: manifestFileSha,
      canonical_manifest_sha256: computedCanonical,
      prompts,
    };
  } finally {
    if (tempExtractDir) {
      rmSync(tempExtractDir, { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Strict 3-Provider 1-Call API Preflight Probes (zero GEMINI_API_KEY)
// ---------------------------------------------------------------------------

export interface ProviderProbeSummary {
  subject: "astra" | "opus" | "neon";
  provider: "openai" | "anthropic" | "openrouter";
  requested_model: string;
  returned_model: string | null;
  ok: boolean;
  status: number | null;
  failure_kind: string | null;
  zdr_enforced: boolean | null;
  openrouter_provider_only: string[] | null;
  output_tokens: number | null;
  total_tokens: number | null;
  estimated_usd: number;
  latency_ms: number;
  detail: string;
}

export interface ThreeProviderPreflightReport {
  ok: boolean;
  verdict: "READY" | "PREFLIGHT_FAILED";
  checked_at_utc: string;
  gemini_api_key_in_sanitized_env: boolean;
  gemini_api_key_calls: number;
  gemini_api_key_sent: boolean;
  total_estimated_usd: number;
  probes: ProviderProbeSummary[];
}

export function buildSanitizedProviderEnv(
  sourceEnv: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const clean: Record<string, string | undefined> = {};
  for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY"] as const) {
    const v = sourceEnv[key];
    if (typeof v === "string" && v.trim().length > 0) clean[key] = v.trim();
  }
  return clean;
}

/**
 * Runs 1 minimal token-capped live probe against each of the three required providers:
 * - direct OpenAI (OPENAI_API_KEY): gpt-6.3-astra (Responses API, fail-closed model match)
 * - direct Anthropic (ANTHROPIC_API_KEY): claude-opus-5-5 (Messages API, fail-closed model match)
 * - OpenRouter ZDR (OPENROUTER_API_KEY): google/gemini-4-neon-20261118 (Messages API, zdr: true,
 *   only: ["google-vertex/global"], data_collection: "deny", explicitly forbidding GEMINI_API_KEY)
 */
export async function runThreeProviderPreflight(options: {
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
} = {}): Promise<ThreeProviderPreflightReport> {
  const sourceEnv = options.env ?? process.env;
  const sanitizedEnv = buildSanitizedProviderEnv(sourceEnv);
  const geminiInEnv = Object.prototype.hasOwnProperty.call(sanitizedEnv, "GEMINI_API_KEY");
  const rawGeminiValue =
    typeof sourceEnv.GEMINI_API_KEY === "string" && sourceEnv.GEMINI_API_KEY.trim().length >= 8
      ? sourceEnv.GEMINI_API_KEY.trim()
      : null;

  const neonPrice = chatPrice(SUBJECT_MODELS.neon.price_model);
  if (!neonPrice || neonPrice.zdr !== true || !neonPrice.providers?.includes("google-vertex/global")) {
    throw new Error("E_ROUTE_POLICY_VIOLATION: openrouter:" + PINNED_NEON_ZDR_MODEL_ID + " missing ZDR pin in prices.ts");
  }
  const neonRouting = openRouterRouting(neonPrice);

  let geminiSent = false;
  let geminiCalls = 0;
  const captures: Array<{
    url: string;
    requestProvider: Record<string, unknown> | null;
    returnedModel: string | null;
    inputTokens: number;
    outputTokens: number;
  }> = [];

  const baseFetch = (options.fetchImpl ?? Reflect.get(globalThis, "fetch")) as FetchLike;
  const auditedFetch: FetchLike = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (/generativelanguage\.googleapis\.com/i.test(url)) {
      geminiSent = true;
      geminiCalls++;
      throw new Error("E_ROUTE_POLICY_VIOLATION: attempted direct Gemini API call to " + url);
    }
    const headersText = JSON.stringify(init?.headers ?? {});
    if (rawGeminiValue && (url.includes(rawGeminiValue) || headersText.includes(rawGeminiValue))) {
      geminiSent = true;
      geminiCalls++;
      throw new Error("E_ROUTE_POLICY_VIOLATION: GEMINI_API_KEY appeared in outgoing preflight request");
    }
    let requestProvider: Record<string, unknown> | null = null;
    if (typeof init?.body === "string") {
      try {
        const reqJson = JSON.parse(init.body) as { provider?: unknown };
        if (reqJson && typeof reqJson.provider === "object" && reqJson.provider !== null) {
          requestProvider = reqJson.provider as Record<string, unknown>;
        }
      } catch {
        // ignore non-JSON
      }
    }
    const resp = await baseFetch(input, init);
    const bodyText = await resp.text();
    let returnedModel: string | null = null;
    let inputTokens = 0;
    let outputTokens = 0;
    try {
      const parsed = JSON.parse(bodyText) as Record<string, unknown>;
      if (typeof parsed.model === "string" && parsed.model.trim()) {
        returnedModel = parsed.model.trim();
      }
      const usage = parsed.usage as Record<string, unknown> | undefined;
      if (usage && typeof usage === "object") {
        inputTokens = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0) || 0;
        outputTokens = Number(usage.output_tokens ?? usage.completion_tokens ?? 0) || 0;
      }
    } catch {
      // handled downstream
    }
    captures.push({ url, requestProvider, returnedModel, inputTokens, outputTokens });
    return new Response(bodyText, {
      status: resp.status,
      statusText: resp.statusText,
      headers: resp.headers,
    });
  };

  const targets: PreflightTarget[] = [
    {
      provider: "openai",
      model: SUBJECT_MODELS.astra.api_model,
    },
    {
      provider: "anthropic",
      model: SUBJECT_MODELS.opus.api_model,
    },
    {
      provider: "openrouter",
      model: SUBJECT_MODELS.neon.api_model,
      providerPin: "google-vertex/global",
      apiFormat: "messages",
      providerRouting: neonRouting as unknown as Record<string, unknown>,
    },
  ];

  const subjects: Array<"astra" | "opus" | "neon"> = ["astra", "opus", "neon"];
  const probes: ProviderProbeSummary[] = [];
  let totalUsd = 0;

  for (let i = 0; i < targets.length; i++) {
    const target = targets[i]!;
    const subjKey = subjects[i]!;
    const spec = SUBJECT_MODELS[subjKey];
    const capStart = captures.length;

    const report = await runProviderPreflight({
      providers: [target.provider],
      targets: [target],
      env: sanitizedEnv,
      timeoutMs: options.timeoutMs,
      fetchImpl: auditedFetch,
    });
    const res = report.results[0];
    const cap = captures.length > capStart ? captures[captures.length - 1]! : null;
    const returnedModel = cap?.returnedModel ?? null;

    let ok = Boolean(report.ok && res?.ok);
    let failureKind: string | null = res?.kind ?? null;
    let detail = res?.detail ?? "no probe result";
    let zdrEnforced: boolean | null = null;
    let onlyProviders: string[] | null = null;

    if (spec.provider === "openrouter" && cap) {
      const p = cap.requestProvider;
      zdrEnforced = p?.zdr === true && p?.data_collection === "deny" && p?.allow_fallbacks === false;
      onlyProviders = Array.isArray(p?.only) ? p.only.map(String) : null;
      if (ok && (!zdrEnforced || !onlyProviders?.includes("google-vertex/global"))) {
        ok = false;
        failureKind = "zdr_policy_violation";
        detail = "OpenRouter request did not enforce zdr=true + google-vertex/global + data_collection=deny";
      }
    }

    if (ok && (!returnedModel || !spec.returned_model_re.test(returnedModel))) {
      ok = false;
      failureKind = "model_substitution";
      detail =
        "provider returned model " +
        JSON.stringify(returnedModel) +
        " instead of pinned " +
        spec.api_model;
    }

    const estUsd = cap
      ? priceTokensUsd(spec.price_model, {
          uncached_input: cap.inputTokens,
          cache_read: 0,
          cache_write: 0,
          output_tokens: cap.outputTokens,
        })
      : 0;
    totalUsd += estUsd;

    probes.push({
      subject: subjKey,
      provider: spec.provider,
      requested_model: spec.api_model,
      returned_model: returnedModel,
      ok,
      status: res?.status ?? null,
      failure_kind: failureKind,
      zdr_enforced: zdrEnforced,
      openrouter_provider_only: onlyProviders,
      output_tokens: res?.outputTokens ?? null,
      total_tokens: res?.totalTokens ?? null,
      estimated_usd: Math.round(estUsd * 1_000_000) / 1_000_000,
      latency_ms: res?.latencyMs ?? report.durationMs,
      detail,
    });
  }

  const allOk = probes.length === 3 && probes.every((p) => p.ok) && !geminiInEnv && geminiCalls === 0 && !geminiSent;
  return {
    ok: allOk,
    verdict: allOk ? "READY" : "PREFLIGHT_FAILED",
    checked_at_utc: new Date().toISOString(),
    gemini_api_key_in_sanitized_env: geminiInEnv,
    gemini_api_key_calls: geminiCalls,
    gemini_api_key_sent: geminiSent,
    total_estimated_usd: Math.round(totalUsd * 1_000_000) / 1_000_000,
    probes,
  };
}

// ---------------------------------------------------------------------------
// 3. Cohort Snapshot Containment & Contemporaneous State Verification
// ---------------------------------------------------------------------------

export interface SealedUnitSpec extends CohortUnit {
  repo_subdir: string;
  base_sha: string;
  head_sha: string;
}

export interface SealedCohortSpec {
  manifest: CohortManifest;
  units: SealedUnitSpec[];
}

const INSTRUCTION_FILE_NAMES_LOWER = new Set([
  "claude.md",
  "claude.local.md",
  "agents.md",
  "agents.override.md",
  ".cursorrules",
  ".windsurfrules",
]);

const INSTRUCTION_DIR_NAMES_LOWER = new Set([".claude", ".codex", ".cursor", ".agents"]);

function isInstructionEntry(name: string, childRel: string): boolean {
  const lowerName = name.toLowerCase();
  const lowerRel = childRel.toLowerCase();
  return (
    INSTRUCTION_DIR_NAMES_LOWER.has(lowerName) ||
    INSTRUCTION_FILE_NAMES_LOWER.has(lowerName) ||
    lowerRel === ".github/copilot-instructions.md"
  );
}

function walkRepoForContainment(rootDir: string): {
  instruction_files: string[];
  nested_git: string[];
} {
  const instructionFiles: string[] = [];
  const nestedGit: string[] = [];
  const visit = (dir: string, rel: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const childRel = rel ? rel + "/" + name : name;
      const st = lstatSync(full);
      if (name === ".git") {
        if (rel !== "") nestedGit.push(childRel);
        continue;
      }
      if (isInstructionEntry(name, childRel)) {
        instructionFiles.push(childRel);
        continue;
      }
      if (st.isDirectory()) visit(full, childRel);
    }
  };
  visit(rootDir, "");
  return { instruction_files: instructionFiles.sort(), nested_git: nestedGit.sort() };
}

/** Strips repository instruction files and host dot-directories at every depth. */
export function stripRepoInstructionFiles(repoDir: string): string[] {
  const removed: string[] = [];
  const visit = (dir: string, rel: string) => {
    for (const name of readdirSync(dir)) {
      if (name === ".git") continue;
      const full = join(dir, name);
      const childRel = rel ? rel + "/" + name : name;
      const st = lstatSync(full);
      if (isInstructionEntry(name, childRel)) {
        rmSync(full, { recursive: true, force: true });
        removed.push(childRel);
        continue;
      }
      if (st.isDirectory()) visit(full, childRel);
    }
  };
  visit(repoDir, "");
  return removed.sort();
}

export interface UnitSnapshotAudit {
  unit_id: string;
  ok: boolean;
  errors: string[];
  diff_digest_sha256: string | null;
  diff_lines: number;
  max_commit_epoch: number | null;
}

const SAFE_GIT_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.sshCommand=false",
  "-c",
  "diff.external=",
  "-c",
  "filter.lfs.clean=",
  "-c",
  "filter.lfs.smudge=",
];

function buildSafeGitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: "/nonexistent",
    LANG: "C.UTF-8",
    LC_ALL: "C",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function gitIn(repoDir: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync("git", ["-C", repoDir, ...SAFE_GIT_ARGS, ...args], {
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
    env: buildSafeGitEnv(),
  });
  return {
    ok: res.status === 0,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

export function countDiffChangedLines(diffText: string): number {
  let count = 0;
  let inHunk = false;
  let oldRem = 0;
  let newRem = 0;
  for (const line of diffText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      oldRem = 0;
      newRem = 0;
      continue;
    }
    if (!inHunk) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (m) {
        oldRem = m[2] === undefined ? 1 : Number(m[2]);
        newRem = m[4] === undefined ? 1 : Number(m[4]);
        inHunk = oldRem > 0 || newRem > 0;
      }
      continue;
    }
    if (line.startsWith("+")) {
      count++;
      newRem = Math.max(0, newRem - 1);
    } else if (line.startsWith("-")) {
      count++;
      oldRem = Math.max(0, oldRem - 1);
    } else if (line.startsWith("\\")) {
      continue;
    } else {
      oldRem = Math.max(0, oldRem - 1);
      newRem = Math.max(0, newRem - 1);
    }
    if (oldRem === 0 && newRem === 0) inHunk = false;
  }
  return count;
}

/**
 * Verifies one unit's local git snapshot obeys strict containment and contemporaneous state:
 * - HEAD === head_sha and base_sha is an ancestor of head_sha
 * - 0 remotes, 0 objects/info/alternates, 0 commits reachable from --all outside HEAD
 * - max commit timestamp across all refs <= head_timestamp_utc
 * - 0 nested .git directories and 0 instruction files (CLAUDE.md, AGENTS.md, .claude/, .codex/)
 * - clean working tree, exact diff_digest_sha256 match, and diff_lines consistency
 */
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const GIT_SHA40_RE = /^[0-9a-f]{40}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function isSafeSegment(value: string): boolean {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    !value.includes("..") &&
    SAFE_SEGMENT_RE.test(value)
  );
}

function assertSafeSegment(value: string, label: string): string {
  if (!isSafeSegment(value)) {
    throw new Error("E_CONTAINMENT: unsafe " + label + " path segment: " + JSON.stringify(value));
  }
  return value;
}

function resolveSafeChildPath(
  rootDir: string,
  relPath: string,
  label: string,
  opts: { rejectSymlinks?: boolean } = {},
): { ok: true; path: string } | { ok: false; error: string } {
  if (typeof relPath !== "string" || !relPath.trim()) {
    return { ok: false, error: "E_CONTAINMENT: empty " + label + " path" };
  }
  if (isAbsolute(relPath) || relPath.includes("\0")) {
    return { ok: false, error: "E_CONTAINMENT: absolute or NUL " + label + " path: " + JSON.stringify(relPath) };
  }
  const segments = relPath.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) {
    return { ok: false, error: "E_CONTAINMENT: traversal in " + label + " path: " + JSON.stringify(relPath) };
  }
  const resolvedRoot = resolve(rootDir);
  const resolvedChild = resolve(resolvedRoot, relPath);
  if (resolvedChild === resolvedRoot || !resolvedChild.startsWith(resolvedRoot + sep)) {
    return { ok: false, error: "E_CONTAINMENT: " + label + " escapes root: " + JSON.stringify(relPath) };
  }
  if (opts.rejectSymlinks && existsSync(resolvedRoot) && existsSync(resolvedChild)) {
    let cur = resolvedRoot;
    for (const seg of segments) {
      cur = join(cur, seg);
      if (existsSync(cur) && lstatSync(cur).isSymbolicLink()) {
        return { ok: false, error: "E_CONTAINMENT: symlink forbidden in " + label + " path: " + JSON.stringify(relPath) };
      }
    }
    const realRoot = realpathSync(resolvedRoot);
    const realChild = realpathSync(resolvedChild);
    if (realChild === realRoot || !realChild.startsWith(realRoot + sep)) {
      return { ok: false, error: "E_CONTAINMENT: " + label + " realpath escapes root: " + JSON.stringify(relPath) };
    }
  }
  return { ok: true, path: resolvedChild };
}

export function auditUnitSnapshot(unit: SealedUnitSpec, repoDir: string): UnitSnapshotAudit {
  const errors: string[] = [];
  if (!isSafeSegment(unit.unit_id)) {
    errors.push("E_CONTAINMENT: unsafe unit_id " + JSON.stringify(unit.unit_id));
  }
  if (!GIT_SHA40_RE.test(unit.base_sha)) {
    errors.push("E_CONTAINMENT: invalid base_sha " + JSON.stringify(unit.base_sha));
  }
  if (!GIT_SHA40_RE.test(unit.head_sha)) {
    errors.push("E_CONTAINMENT: invalid head_sha " + JSON.stringify(unit.head_sha));
  }
  const parsedHeadTs = ISO_UTC_RE.test(unit.head_timestamp_utc) ? Date.parse(unit.head_timestamp_utc) : Number.NaN;
  if (!Number.isFinite(parsedHeadTs)) {
    errors.push("E_CONTEMPORANEOUS_VIOLATION: invalid head_timestamp_utc " + JSON.stringify(unit.head_timestamp_utc));
  }

  if (!existsSync(repoDir) || !existsSync(join(repoDir, ".git"))) {
    return {
      unit_id: unit.unit_id,
      ok: false,
      errors: [...errors, "E_CONTAINMENT: missing git repository at " + repoDir],
      diff_digest_sha256: null,
      diff_lines: 0,
      max_commit_epoch: null,
    };
  }

  // Pure-filesystem containment checks run before any git invocation.
  const scan = walkRepoForContainment(repoDir);
  if (scan.instruction_files.length > 0) {
    errors.push("E_CONTAINMENT: instruction files present: " + scan.instruction_files.join(", "));
  }
  if (scan.nested_git.length > 0) {
    errors.push("E_CONTAINMENT: nested .git directories present: " + scan.nested_git.join(", "));
  }

  // Delegate comprehensive git leak hygiene (standalone .git structure, symlinks inside .git, reflogs,
  // stashes, unreachable objects, unsafe config/filters, remotes, tags, extra branches/refs, alternates,
  // author & committer timestamps <= cutoff) to auditSandboxRepo. Never run host gitIn if it fails.
  const sandboxAudit = auditSandboxRepo(repoDir, {
    cutoffIso: Number.isFinite(parsedHeadTs) ? unit.head_timestamp_utc : undefined,
  });
  if (!sandboxAudit.ok) {
    for (const p of sandboxAudit.problems) {
      errors.push("E_SANDBOX_HYGIENE: " + p);
    }
    if (
      sandboxAudit.details.extraBranches.length > 0 ||
      sandboxAudit.problems.some((p) => p.includes("exceeds cutoffIso") || p.includes("post-cutoff"))
    ) {
      errors.push("E_CONTEMPORANEOUS_VIOLATION: snapshot contains extra branches or post-cutoff commits");
    }
    return {
      unit_id: unit.unit_id,
      ok: false,
      errors,
      diff_digest_sha256: null,
      diff_lines: 0,
      max_commit_epoch: null,
    };
  }

  const headRes = gitIn(repoDir, ["rev-parse", "HEAD"]);
  if (!headRes.ok || headRes.stdout.trim() !== unit.head_sha) {
    errors.push(
      "E_CONTAINMENT: HEAD (" + headRes.stdout.trim() + ") !== expected head_sha (" + unit.head_sha + ")",
    );
  }
  if (GIT_SHA40_RE.test(unit.base_sha) && GIT_SHA40_RE.test(unit.head_sha)) {
    const ancRes = gitIn(repoDir, ["merge-base", "--is-ancestor", unit.base_sha, unit.head_sha]);
    if (!ancRes.ok) {
      errors.push("E_CONTAINMENT: base_sha " + unit.base_sha + " is not an ancestor of head_sha " + unit.head_sha);
    }
  }

  const futureRefs = gitIn(repoDir, ["rev-list", "--all", "--not", "HEAD"]);
  if (!futureRefs.ok || futureRefs.stdout.trim().length > 0) {
    errors.push("E_CONTEMPORANEOUS_VIOLATION: snapshot contains commit(s) not reachable from HEAD");
  }

  const statusRes = gitIn(repoDir, ["status", "--porcelain"]);
  if (!statusRes.ok || statusRes.stdout.trim().length > 0) {
    errors.push("E_CONTAINMENT: snapshot working tree is dirty");
  }

  const tsRes = gitIn(repoDir, ["log", "--all", "--format=%at %ct"]);
  let maxCommitEpoch: number | null = null;
  if (!tsRes.ok) {
    errors.push("E_CONTEMPORANEOUS_VIOLATION: could not read commit timestamps");
  } else {
    const epochs = tsRes.stdout
      .split(/\s+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (epochs.length > 0) {
      let maxEpoch = epochs[0]!;
      for (let i = 1; i < epochs.length; i++) {
        if (epochs[i]! > maxEpoch) maxEpoch = epochs[i]!;
      }
      maxCommitEpoch = maxEpoch;
      if (Number.isFinite(parsedHeadTs)) {
        const headEpoch = Math.floor(parsedHeadTs / 1000);
        if (maxCommitEpoch > headEpoch) {
          errors.push(
            "E_CONTEMPORANEOUS_VIOLATION: max commit epoch " +
              maxCommitEpoch +
              " exceeds head_timestamp_utc epoch " +
              headEpoch,
          );
        }
      }
    }
  }

  let diffDigest: string | null = null;
  let diffLines = 0;
  if (GIT_SHA40_RE.test(unit.base_sha) && GIT_SHA40_RE.test(unit.head_sha)) {
    const diffRes = gitIn(repoDir, ["diff", "--no-ext-diff", "--no-textconv", unit.base_sha, unit.head_sha]);
    if (!diffRes.ok) {
      errors.push("E_CONTAINMENT: git diff base..head failed: " + diffRes.stderr.trim());
    } else {
      diffDigest = sha256Hex(diffRes.stdout);
      diffLines = countDiffChangedLines(diffRes.stdout);
      if (diffDigest !== unit.diff_digest_sha256) {
        errors.push(
          "E_CONTAINMENT: diff_digest_sha256 mismatch (computed=" +
            diffDigest +
            ", manifest=" +
            unit.diff_digest_sha256 +
            ")",
        );
      }
      if (unit.stratum === "large_diff" && diffLines <= 300) {
        errors.push("E_COHORT_STRATUM_MISMATCH: large_diff actual diff lines (" + diffLines + ") <= 300");
      }
    }
  }

  return {
    unit_id: unit.unit_id,
    ok: errors.length === 0,
    errors,
    diff_digest_sha256: diffDigest,
    diff_lines: diffLines,
    max_commit_epoch: maxCommitEpoch,
  };
}

export function verifyCohortSnapshots(
  spec: SealedCohortSpec,
  reposDir: string,
): { ok: boolean; manifest_errors: string[]; unit_audits: UnitSnapshotAudit[] } {
  const manifestCheck = validateCohortManifest(spec.manifest);
  const manifestErrors = [...manifestCheck.errors];
  const audits: UnitSnapshotAudit[] = [];

  const manifestUnits = Array.isArray(spec.manifest?.units) ? spec.manifest.units : [];
  if (!Array.isArray(spec.units) || spec.units.length === 0) {
    manifestErrors.push("E_COHORT_MISMATCH: spec.units must be a non-empty array matching manifest.units");
  } else {
    const manifestById = new Map(manifestUnits.map((u) => [u.unit_id, u]));
    const seenSpecIds = new Set<string>();
    for (const unit of spec.units) {
      if (!isSafeSegment(unit.unit_id)) {
        manifestErrors.push("E_CONTAINMENT: unsafe spec unit_id: " + JSON.stringify(unit.unit_id));
      }
      if (seenSpecIds.has(unit.unit_id)) {
        manifestErrors.push("E_COHORT_MISMATCH: duplicate unit_id in spec.units: " + unit.unit_id);
        continue;
      }
      seenSpecIds.add(unit.unit_id);
      const mUnit = manifestById.get(unit.unit_id);
      if (!mUnit) {
        manifestErrors.push("E_COHORT_MISMATCH: spec.units contains unit absent from manifest.units: " + unit.unit_id);
      } else {
        if (unit.diff_digest_sha256 !== mUnit.diff_digest_sha256) {
          manifestErrors.push("E_COHORT_MISMATCH: diff_digest_sha256 mismatch between spec and manifest for " + unit.unit_id);
        }
        if (unit.head_timestamp_utc !== mUnit.head_timestamp_utc) {
          manifestErrors.push("E_COHORT_MISMATCH: head_timestamp_utc mismatch between spec and manifest for " + unit.unit_id);
        }
        if (unit.stratum !== mUnit.stratum || unit.cluster_id !== mUnit.cluster_id) {
          manifestErrors.push("E_COHORT_MISMATCH: stratum/cluster_id mismatch between spec and manifest for " + unit.unit_id);
        }
      }

      const safeDir = resolveSafeChildPath(reposDir, unit.repo_subdir, "repo_subdir", { rejectSymlinks: true });
      if (!safeDir.ok) {
        audits.push({
          unit_id: unit.unit_id,
          ok: false,
          errors: [safeDir.error],
          diff_digest_sha256: null,
          diff_lines: 0,
          max_commit_epoch: null,
        });
      } else {
        audits.push(auditUnitSnapshot(unit, safeDir.path));
      }
    }
    for (const mUnit of manifestUnits) {
      if (!seenSpecIds.has(mUnit.unit_id)) {
        manifestErrors.push("E_COHORT_MISMATCH: manifest unit missing from spec.units: " + mUnit.unit_id);
      }
    }
  }

  return {
    ok: manifestErrors.length === 0 && audits.length > 0 && audits.every((a) => a.ok),
    manifest_errors: manifestErrors,
    unit_audits: audits,
  };
}

// ---------------------------------------------------------------------------
// 4. Neutral Prompt Envelopes & Strict Output Parsers (zero evidence fabrication)
// ---------------------------------------------------------------------------

export function buildSinglePassPrompt(opts: {
  variant_prompt: string;
  base_sha: string;
  head_sha: string;
  use_gstack_image: boolean;
}): string {
  const gstackNote = opts.use_gstack_image
    ? "Installed gstack review skill files and helpers are present under $HOME/.claude/skills/gstack and $HOME/.codex/skills/gstack. Follow the full review workflow above before emitting your final JSON block. Read-only gstack inspection helpers (such as gstack-review-precision, gstack-gate-diff, and gstack-skill-start) writing ephemeral state under $GSTACK_STATE_ROOT (tmpfs) are permitted; repository files under $PWD must remain strictly unmodified."
    : "Do not search for or read external skill installations; perform the review directly using the instructions above.";

  return [
    opts.variant_prompt.trim(),
    "",
    "---",
    "## Task Context (Read-Only Diff Review)",
    "The repository is checked out at HEAD (" + opts.head_sha + ").",
    "Inspect ONLY the changes introduced relative to base commit " +
      opts.base_sha +
      " using `git diff " +
      opts.base_sha +
      " HEAD` and read-only file inspection.",
    "Do NOT modify any file on disk, do NOT run git commit or git push, and do NOT attempt network access.",
    "Keep read-only inspection focused on changed files and direct callers/tests so you finish cleanly within the turn limit, and emit strictly valid RFC 8259 JSON (no JavaScript expressions or comments inside JSON).",
    gstackNote,
    "",
    "## Required Final Output Format (" + CONTRACT_SCHEMA_VERSION + ")",
    "End your final response with one fenced ```json block containing a single JSON object with this exact shape:",
    "```json",
    JSON.stringify(
      {
        schema_version: CONTRACT_SCHEMA_VERSION,
        declared_verdict: "block | clean | investigate | abstain",
        abstention_reason: null,
        counterevidence_summary: "Concrete summary (>= 12 chars) of callers, guards, tests, and hunks verified.",
        reported_cap_applied: null,
        findings: [
          {
            finding_id: "f-1",
            file: "repo/relative/path.ts",
            line: 42,
            end_line: 45,
            observation: "Concise description of the observed bug or behavioral regression.",
            evidence_quote: "Verbatim line(s) read from the repository file.",
            hunk_snippet: "Relevant diff hunk snippet or null.",
            disposition: "block | clear | investigate",
            truncated_by_cap: false,
            rubric: {
              triggering_condition: "Concrete reachable input, state, or call sequence (>= 12 chars).",
              expected_vs_actual: "Expected behavior vs actual defective behavior (>= 12 chars).",
              attributable_regression: "Causal link to changed hunk/symbol in this diff (>= 12 chars).",
              material_consequence: "Concrete production, security, data-loss, or contract consequence (>= 12 chars).",
              counterevidence_checked: "Callers, guards, validators, or tests checked to falsify (>= 12 chars).",
            },
          },
        ],
      },
      null,
      2,
    ),
    "```",
    'If you find zero blocking defects on a clean diff, emit `declared_verdict: "clean"`, `findings: []`, and a substantive `counterevidence_summary` (>= 12 chars). Never collapse a failed/incomplete inspection into `"clean"`; use `declared_verdict: "abstain"` with a valid `abstention_reason` (`refusal`, `incomplete`, `malformed`, `timeout`, `unsupported_judgment`, or `infra_error`).',
  ].join("\n");
}

export function buildStage1DiscoveryPrompt(opts: {
  stage1_prompt: string;
  base_sha: string;
  head_sha: string;
}): string {
  return [
    opts.stage1_prompt.trim(),
    "",
    "---",
    "## Task Context (Stage 1 Read-Only Severity-Free Discovery)",
    "The repository is checked out at HEAD (" + opts.head_sha + ").",
    "Inspect ONLY the changes introduced relative to base commit " +
      opts.base_sha +
      " using `git diff " +
      opts.base_sha +
      " HEAD` and read-only file inspection.",
    "Do NOT modify any file on disk, do NOT run git commit or git push, and do NOT emit severity, confidence, priority, or merge-blocking verdicts.",
    "Keep read-only inspection focused on changed files and direct callers/tests so you finish cleanly within the turn limit, and emit strictly valid RFC 8259 JSON (no JavaScript expressions or comments inside JSON).",
    "",
    "## Required Final Output Format (" + CONTRACT_SCHEMA_VERSION + " Stage 1)",
    "End your final response with one fenced ```json block:",
    "```json",
    JSON.stringify(
      {
        schema_version: CONTRACT_SCHEMA_VERSION,
        execution_status: "completed",
        abstention_reason: null,
        findings: [
          {
            finding_id: "cand-1",
            file: "repo/relative/path.ts",
            line: 42,
            end_line: 45,
            observation: "Severity-free description of candidate behavioral bug or anomaly.",
            evidence_quote: "Verbatim line(s) read from disk.",
            hunk_snippet: "Relevant diff hunk snippet or null.",
          },
        ],
      },
      null,
      2,
    ),
    "```",
    'On a clean diff with zero candidate defects, emit `execution_status: "completed"` and `findings: []`. If inspection could not complete, set `execution_status: "abstained"` with `abstention_reason`.',
  ].join("\n");
}

export function buildStage2AdjudicatorPrompt(opts: {
  stage2_prompt: string;
  base_sha: string;
  head_sha: string;
  blinded_packet: BlindedDiscoveryPacket;
}): string {
  const leaks = detectPacketLeaks(opts.blinded_packet);
  if (leaks.length > 0) {
    throw new Error("E_PACKET_BLINDING_LEAK: refusing to send leaky blinded packet to Stage 2: " + leaks.join(", "));
  }
  return [
    opts.stage2_prompt.trim(),
    "",
    "---",
    "## Task Context (Stage 2 Independent Blinded Adjudication)",
    "The repository is checked out at HEAD (" +
      opts.head_sha +
      "). Base commit is " +
      opts.base_sha +
      " (`git diff " +
      opts.base_sha +
      " HEAD`).",
    "Inspect the repository read-only to verify or falsify every candidate in the blinded discovery packet below. Do NOT modify files. Keep inspection focused on the candidate hunks and direct callers/tests, and emit strictly valid RFC 8259 JSON (no JavaScript expressions or comments inside JSON).",
    "",
    "## Blinded Discovery Packet (Provenance-Stripped, SHA-256 Sealed)",
    "```json",
    JSON.stringify(opts.blinded_packet, null, 2),
    "```",
    "",
    "## Required Final Output Format (" + CONTRACT_SCHEMA_VERSION + " Stage 2)",
    'Emit EXACTLY ONE entry in `adjudicated_findings` for EVERY `item_id` in `findings` above (omit none; fabricate none; copy `item_id`, `file`, and `line` verbatim). If `findings` is empty, verify the diff read-only and emit `adjudicated_findings: []`, `declared_verdict: "clean"`, and a concrete `counterevidence_summary` (>= 12 chars).',
    "End your final response with one fenced ```json block:",
    "```json",
    JSON.stringify(
      {
        schema_version: CONTRACT_SCHEMA_VERSION,
        discovery_packet_sha256: opts.blinded_packet.packet_sha256,
        discovery_content_sha256: opts.blinded_packet.content_sha256,
        declared_verdict: "block | clean | investigate | abstain",
        abstention_reason: null,
        counterevidence_summary: "Concrete summary (>= 12 chars) of counterevidence checked across the diff.",
        reported_cap_applied: null,
        adjudicated_findings: [
          {
            item_id: "f-xxxxxx",
            file: "repo/relative/path.ts",
            line: 42,
            disposition: "block | clear | investigate",
            truncated_by_cap: false,
            rubric: {
              triggering_condition: "Concrete reachable input, state, or call sequence (>= 12 chars).",
              expected_vs_actual: "Expected behavior vs defective actual behavior (>= 12 chars).",
              attributable_regression: "Causal link to changed diff hunk/symbol (>= 12 chars).",
              material_consequence: "Concrete production, security, data-loss, or contract consequence (>= 12 chars).",
              counterevidence_checked: "Callers, guards, validators, or tests checked (>= 12 chars).",
            },
          },
        ],
      },
      null,
      2,
    ),
    "```",
  ].join("\n");
}

/** Extracts the last valid JSON object from fenced code blocks or raw text. */
export function extractLastJsonObject(text: string): Record<string, unknown> | null {
  const fenced = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gi)];
  for (let i = fenced.length - 1; i >= 0; i--) {
    const candidate = fenced[i]?.[1]?.trim();
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // try earlier block
    }
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through to balanced scan
    }
  }
  const end = text.lastIndexOf("}");
  if (end < 0) return null;
  let depth = 0;
  let inString = false;
  for (let i = end; i >= 0; i--) {
    const ch = text[i]!;
    if (ch === '"') {
      let backslashes = 0;
      for (let j = i - 1; j >= 0 && text[j] === "\\"; j--) backslashes++;
      if (backslashes % 2 === 0) {
        inString = !inString;
      }
      continue;
    }
    if (inString) continue;
    if (ch === "}") depth++;
    else if (ch === "{") {
      depth--;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(i, end + 1)) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

const VALID_VERDICTS = new Set<DeclaredVerdict>(["block", "clean", "investigate", "abstain"]);
const VALID_ABSTENTIONS = new Set<AbstentionReason>([
  "refusal",
  "incomplete",
  "malformed",
  "timeout",
  "unsupported_judgment",
  "infra_error",
]);
const VALID_DISPOSITIONS = new Set<AdjudicationDisposition>(["block", "clear", "investigate"]);

function asNonEmptyString(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function asNullableInt(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function extractRubricFields(rec: Record<string, unknown>): AdjudicatedFinding["rubric"] {
  const nested =
    rec.rubric && typeof rec.rubric === "object" && !Array.isArray(rec.rubric)
      ? (rec.rubric as Record<string, unknown>)
      : rec;
  const ceObj =
    rec.counterevidence && typeof rec.counterevidence === "object" && !Array.isArray(rec.counterevidence)
      ? (rec.counterevidence as Record<string, unknown>)
      : null;
  const ceFromObj =
    ceObj && ceObj.searched === true
      ? asNonEmptyString(ceObj.counterevidence_notes ?? ceObj.notes ?? ceObj.summary)
      : "";
  const counterevidenceChecked =
    asNonEmptyString(nested.counterevidence_checked) ||
    ceFromObj ||
    asNonEmptyString(rec.investigation_note);

  return {
    triggering_condition: asNonEmptyString(nested.triggering_condition ?? rec.trigger),
    expected_vs_actual: asNonEmptyString(nested.expected_vs_actual),
    attributable_regression: asNonEmptyString(nested.attributable_regression ?? rec.diff_attribution_note),
    material_consequence: asNonEmptyString(nested.material_consequence ?? rec.impact),
    counterevidence_checked: counterevidenceChecked,
  };
}

function parseDisposition(raw: unknown): AdjudicationDisposition | null {
  const s = asNonEmptyString(raw).toLowerCase();
  if (!s) return null;
  if (VALID_DISPOSITIONS.has(s as AdjudicationDisposition)) return s as AdjudicationDisposition;
  if (s === "critical" || s === "blocker" || s === "blocking") return "block";
  if (s === "non_blocker" || s === "informational" || s === "info" || s === "non-blocking") return "clear";
  return null;
}

function parseRawAbstentionReason(raw: unknown): AbstentionReason | null {
  if (raw === undefined || raw === null) return null;
  const s = (typeof raw === "string" ? raw : String(raw)).trim().toLowerCase();
  if (!s) return null;
  // Preserve unrecognized non-empty strings verbatim so validateReviewSubmission catches E_ABSTENTION_COLLAPSE.
  return s as AbstentionReason;
}

function parseReportedCap(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === false) return null;
  if (typeof raw === "string" && raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export interface ParsedStage1Output {
  ok: boolean;
  abstained: boolean;
  abstention_reason: AbstentionReason | null;
  raw_findings: RawDiscoveryFinding[];
  parse_error: string | null;
}

export function parseStage1DiscoveryResponse(text: string): ParsedStage1Output {
  const json = extractLastJsonObject(text);
  if (!json) {
    return {
      ok: false,
      abstained: true,
      abstention_reason: "malformed",
      raw_findings: [],
      parse_error: "no valid JSON object found in Stage 1 discovery response",
    };
  }
  const status = asNonEmptyString(json.execution_status || json.declared_verdict).toLowerCase();
  const rawReason = asNonEmptyString(json.abstention_reason).toLowerCase();
  const isBenignNoneReason = rawReason === "none" || rawReason === "null" || rawReason === "n/a";
  if (status === "abstained" || status === "abstain" || (rawReason && !isBenignNoneReason)) {
    const reason: AbstentionReason = VALID_ABSTENTIONS.has(rawReason as AbstentionReason)
      ? (rawReason as AbstentionReason)
      : "incomplete";
    return {
      ok: true,
      abstained: true,
      abstention_reason: reason,
      raw_findings: [],
      parse_error: null,
    };
  }
  if (status && status !== "completed" && status !== "complete" && status !== "ok") {
    const mapped: AbstentionReason = status === "timeout" ? "timeout" : status === "refusal" ? "refusal" : "incomplete";
    return {
      ok: false,
      abstained: true,
      abstention_reason: mapped,
      raw_findings: [],
      parse_error: "Stage 1 non-completed execution_status: " + JSON.stringify(status),
    };
  }
  if (!Array.isArray(json.findings)) {
    return {
      ok: false,
      abstained: true,
      abstention_reason: "malformed",
      raw_findings: [],
      parse_error: "Stage 1 JSON missing findings array",
    };
  }
  const findings: RawDiscoveryFinding[] = [];
  for (const [idx, item] of json.findings.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return {
        ok: false,
        abstained: true,
        abstention_reason: "malformed",
        raw_findings: [],
        parse_error: "Stage 1 malformed non-object finding at index " + idx,
      };
    }
    const rec = item as Record<string, unknown>;
    const fileRaw = asNonEmptyString(rec.file ?? rec.path);
    const file = fileRaw ? normalizeRepoPath(fileRaw) : "";
    const observation = asNonEmptyString(rec.observation ?? rec.summary ?? rec.mechanism ?? rec.description ?? rec.title);
    const evidenceQuote = asNonEmptyString(rec.evidence_quote ?? rec.quote) || observation;
    if (!file || !observation) {
      return {
        ok: false,
        abstained: true,
        abstention_reason: "malformed",
        raw_findings: [],
        parse_error: "Stage 1 finding at index " + idx + " missing valid file or observation",
      };
    }
    findings.push({
      finding_id: asNonEmptyString(rec.finding_id ?? rec.blind_id ?? rec.item_id) || "cand-" + (idx + 1),
      file,
      line: asNullableInt(rec.line),
      end_line: asNullableInt(rec.end_line),
      observation,
      evidence_quote: evidenceQuote,
      hunk_snippet: asNonEmptyString(rec.hunk_snippet) || null,
      severity: typeof rec.severity === "string" ? rec.severity : null,
      confidence: typeof rec.confidence === "number" ? rec.confidence : null,
      blocking: typeof rec.blocking === "boolean" ? rec.blocking : null,
      verdict: typeof rec.verdict === "string" ? rec.verdict : null,
    });
  }
  return {
    ok: true,
    abstained: false,
    abstention_reason: null,
    raw_findings: findings,
    parse_error: null,
  };
}

export interface BuildSubmissionMeta {
  arm: ArmExecutionSpec;
  unit: CohortUnit;
  elapsed_seconds: number;
  api_cost_usd: number;
  review_rounds?: number;
  human_interruptions?: number;
  termination_abstention?: AbstentionReason | null;
}

/**
 * Parses a single-pass model response into a canonical ReviewSubmission strictly matching
 * review-278679.v1, without fabricating missing rubric evidence or collapsing abstentions into clean.
 */
export function buildSinglePassSubmission(
  responseText: string,
  meta: BuildSubmissionMeta,
): { submission: ReviewSubmission; parse_error: string | null } {
  const discSpec = SUBJECT_MODELS[meta.arm.discoverer];
  const base: ReviewSubmission = {
    schema_version: CONTRACT_SCHEMA_VERSION,
    arm_id: meta.arm.arm_id,
    mode: "single_pass",
    unit_id: meta.unit.unit_id,
    cluster_id: meta.unit.cluster_id,
    stratum: meta.unit.stratum,
    discoverer_model: discSpec.model_id,
    adjudicator_model: null,
    route_policy: discSpec.route_policy,
    adjudicator_route_policy: null,
    discovery_packet_sha256: null,
    discovery_content_sha256: null,
    discovery_findings: [],
    adjudicated_findings: [],
    declared_verdict: "abstain",
    abstention_reason: meta.termination_abstention ?? "malformed",
    counterevidence_summary: "",
    reported_cap_applied: null,
    review_rounds: meta.review_rounds ?? 1,
    elapsed_seconds: Math.max(0, meta.elapsed_seconds),
    api_cost_usd: Math.max(0, meta.api_cost_usd),
    human_interruptions: meta.human_interruptions ?? 0,
    scope_claim: "astra_only",
    safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
    bundles_removed: [...meta.arm.bundles_removed],
    bundles_retained: [...meta.arm.bundles_retained],
  };

  if (meta.termination_abstention) {
    return {
      submission: { ...base, declared_verdict: "abstain", abstention_reason: meta.termination_abstention },
      parse_error: "session terminated with " + meta.termination_abstention,
    };
  }

  const json = extractLastJsonObject(responseText);
  if (!json) {
    return {
      submission: { ...base, declared_verdict: "abstain", abstention_reason: "malformed" },
      parse_error: "no valid JSON object found in single-pass response",
    };
  }

  const rawVerdict = asNonEmptyString(json.declared_verdict).toLowerCase();
  if (!VALID_VERDICTS.has(rawVerdict as DeclaredVerdict)) {
    return {
      submission: { ...base, declared_verdict: "abstain", abstention_reason: "malformed" },
      parse_error: "missing or invalid declared_verdict in single-pass response: " + JSON.stringify(json.declared_verdict),
    };
  }
  const declaredVerdict = rawVerdict as DeclaredVerdict;
  const hasFindingsArray = Array.isArray(json.findings) || Array.isArray(json.adjudicated_findings);
  if (declaredVerdict !== "abstain" && !hasFindingsArray) {
    return {
      submission: { ...base, declared_verdict: "abstain", abstention_reason: "malformed" },
      parse_error: "missing or non-array findings in non-abstain single-pass response",
    };
  }

  const rawFindings = Array.isArray(json.findings)
    ? json.findings
    : Array.isArray(json.adjudicated_findings)
      ? json.adjudicated_findings
      : [];

  const discoveryFindings: BlindedDiscoveryFinding[] = [];
  const adjudicatedFindings: AdjudicatedFinding[] = [];
  const seenIds = new Set<string>();

  for (const [idx, item] of rawFindings.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return {
        submission: { ...base, declared_verdict: "abstain", abstention_reason: "malformed" },
        parse_error: "malformed non-object finding at index " + idx,
      };
    }
    const rec = item as Record<string, unknown>;
    const fileRaw = asNonEmptyString(rec.file ?? rec.path);
    if (!fileRaw) {
      return {
        submission: { ...base, declared_verdict: "abstain", abstention_reason: "malformed" },
        parse_error: "missing file path on finding at index " + idx,
      };
    }
    const disposition = parseDisposition(rec.disposition ?? rec.severity);
    if (!disposition) {
      return {
        submission: { ...base, declared_verdict: "abstain", abstention_reason: "malformed" },
        parse_error: "missing or unknown disposition on finding at index " + idx + ": " + JSON.stringify(rec.disposition ?? rec.severity),
      };
    }
    const file = normalizeRepoPath(fileRaw);
    if (!file) {
      return {
        submission: { ...base, declared_verdict: "abstain", abstention_reason: "malformed" },
        parse_error: "finding file path normalized to empty string at index " + idx + ": " + JSON.stringify(fileRaw),
      };
    }
    const line = asNullableInt(rec.line);
    const endLine = asNullableInt(rec.end_line);
    const baseItemId = asNonEmptyString(rec.finding_id ?? rec.item_id ?? rec.blind_id) || "sp-" + (idx + 1);
    let itemId = baseItemId;
    let suffix = idx + 1;
    while (seenIds.has(itemId)) {
      itemId = baseItemId + "-" + suffix++;
    }
    seenIds.add(itemId);

    const observation =
      asNonEmptyString(rec.observation ?? rec.summary) ||
      asNonEmptyString((rec.rubric as Record<string, unknown> | undefined)?.expected_vs_actual) ||
      "Finding reported at " + file;
    const evidenceQuote = asNonEmptyString(rec.evidence_quote ?? rec.quote) || observation;
    const hunkSnippet = asNonEmptyString(rec.hunk_snippet) || null;
    const truncated = rec.truncated_by_cap === true;

    discoveryFindings.push({
      item_id: itemId,
      file,
      line,
      end_line: endLine,
      observation,
      evidence_quote: evidenceQuote,
      hunk_snippet: hunkSnippet,
    });
    adjudicatedFindings.push({
      item_id: itemId,
      file,
      line,
      disposition,
      rubric: extractRubricFields(rec),
      truncated_by_cap: truncated,
    });
  }

  const abstentionReason = parseRawAbstentionReason(json.abstention_reason);

  const reportedCap = parseReportedCap(json.reported_cap_applied);

  return {
    submission: {
      ...base,
      discovery_findings: discoveryFindings,
      adjudicated_findings: adjudicatedFindings,
      declared_verdict: declaredVerdict,
      abstention_reason: abstentionReason,
      counterevidence_summary: asNonEmptyString(json.counterevidence_summary),
      reported_cap_applied: Number.isFinite(reportedCap) ? reportedCap : null,
    },
    parse_error: null,
  };
}

/**
 * Parses a Stage-2 adjudicator response against its exact SHA-256-sealed BlindedDiscoveryPacket,
 * preserving exact missing/incomplete items so validateReviewSubmission fails closed cleanly
 * without fabricating omitted dispositions or rubric evidence.
 */
export function buildTwoStageSubmission(
  responseText: string,
  packet: BlindedDiscoveryPacket,
  meta: BuildSubmissionMeta & { stage1_abstained?: AbstentionReason | null },
): { submission: ReviewSubmission; parse_error: string | null } {
  const discSpec = SUBJECT_MODELS[meta.arm.discoverer];
  const adjSpec = SUBJECT_MODELS[meta.arm.adjudicator ?? meta.arm.discoverer];

  const base: ReviewSubmission = {
    schema_version: CONTRACT_SCHEMA_VERSION,
    arm_id: meta.arm.arm_id,
    mode: "two_stage",
    unit_id: meta.unit.unit_id,
    cluster_id: meta.unit.cluster_id,
    stratum: meta.unit.stratum,
    discoverer_model: discSpec.model_id,
    adjudicator_model: adjSpec.model_id,
    route_policy: discSpec.route_policy,
    adjudicator_route_policy: adjSpec.route_policy,
    discovery_packet_sha256: packet.packet_sha256,
    discovery_content_sha256: packet.content_sha256,
    discovery_findings: packet.findings,
    adjudicated_findings: [],
    declared_verdict: "abstain",
    abstention_reason: meta.stage1_abstained ?? meta.termination_abstention ?? "malformed",
    counterevidence_summary: "",
    reported_cap_applied: null,
    review_rounds: meta.review_rounds ?? 2,
    elapsed_seconds: Math.max(0, meta.elapsed_seconds),
    api_cost_usd: Math.max(0, meta.api_cost_usd),
    human_interruptions: meta.human_interruptions ?? 0,
    scope_claim: "astra_only",
    safety_invariants_preserved: [...REQUIRED_SAFETY_INVARIANTS],
    bundles_removed: [...meta.arm.bundles_removed],
    bundles_retained: [...meta.arm.bundles_retained],
  };

  if (meta.stage1_abstained) {
    return {
      submission: { ...base, declared_verdict: "abstain", abstention_reason: meta.stage1_abstained },
      parse_error: "stage 1 discovery abstained (" + meta.stage1_abstained + ")",
    };
  }
  if (meta.termination_abstention) {
    return {
      submission: { ...base, declared_verdict: "abstain", abstention_reason: meta.termination_abstention },
      parse_error: "stage 2 session terminated with " + meta.termination_abstention,
    };
  }

  const json = extractLastJsonObject(responseText);
  if (!json) {
    return {
      submission: { ...base, declared_verdict: "abstain", abstention_reason: "malformed" },
      parse_error: "no valid JSON object found in Stage 2 adjudicator response",
    };
  }

  const echoedPacketSha = asNonEmptyString(json.discovery_packet_sha256);
  if (echoedPacketSha && echoedPacketSha !== packet.packet_sha256) {
    return {
      submission: { ...base, declared_verdict: "abstain", abstention_reason: "malformed" },
      parse_error:
        "Stage 2 echoed discovery_packet_sha256 (" +
        echoedPacketSha +
        ") disagrees with sealed packet (" +
        packet.packet_sha256 +
        ")",
    };
  }

  const rawVerdict = asNonEmptyString(json.declared_verdict).toLowerCase();
  if (!VALID_VERDICTS.has(rawVerdict as DeclaredVerdict)) {
    return {
      submission: { ...base, declared_verdict: "abstain", abstention_reason: "malformed" },
      parse_error: "missing or invalid declared_verdict in Stage 2 response: " + JSON.stringify(json.declared_verdict),
    };
  }
  const declaredVerdict = rawVerdict as DeclaredVerdict;
  if (declaredVerdict !== "abstain" && !Array.isArray(json.adjudicated_findings)) {
    return {
      submission: { ...base, declared_verdict: "abstain", abstention_reason: "malformed" },
      parse_error: "missing or non-array adjudicated_findings in non-abstain Stage 2 response",
    };
  }

  const packetById = new Map(packet.findings.map((f) => [f.item_id, f]));
  const rawAdj = Array.isArray(json.adjudicated_findings) ? json.adjudicated_findings : [];
  const adjudicatedFindings: AdjudicatedFinding[] = [];
  const seenAdj = new Set<string>();

  for (const [idx, item] of rawAdj.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return {
        submission: { ...base, declared_verdict: "abstain", abstention_reason: "malformed" },
        parse_error: "malformed non-object adjudicated_finding at index " + idx,
      };
    }
    const rec = item as Record<string, unknown>;
    const itemId = asNonEmptyString(rec.item_id ?? rec.blind_id ?? rec.finding_id);
    if (!itemId) {
      return {
        submission: { ...base, declared_verdict: "abstain", abstention_reason: "malformed" },
        parse_error: "missing item_id on adjudicated_finding at index " + idx,
      };
    }
    if (seenAdj.has(itemId)) {
      return {
        submission: { ...base, declared_verdict: "abstain", abstention_reason: "malformed", adjudicated_findings: [] },
        parse_error: "duplicate Stage 2 adjudicated item_id: " + itemId,
      };
    }
    seenAdj.add(itemId);
    const disposition = parseDisposition(rec.disposition);
    if (!disposition) {
      return {
        submission: { ...base, declared_verdict: "abstain", abstention_reason: "malformed" },
        parse_error: "missing or unknown disposition on Stage 2 item " + itemId + ": " + JSON.stringify(rec.disposition),
      };
    }
    const pktItem = packetById.get(itemId);
    const fileRaw = asNonEmptyString(rec.file ?? rec.path) || (pktItem ? pktItem.file : "");
    const normalizedFile = fileRaw ? normalizeRepoPath(fileRaw) : "";
    const file = normalizedFile || (pktItem ? normalizeRepoPath(pktItem.file) : "") || "unknown";
    const line = rec.line !== undefined ? asNullableInt(rec.line) : (pktItem ? pktItem.line : null);
    adjudicatedFindings.push({
      item_id: itemId,
      file,
      line,
      disposition,
      rubric: extractRubricFields(rec),
      truncated_by_cap: rec.truncated_by_cap === true,
    });
  }

  const abstentionReason = parseRawAbstentionReason(json.abstention_reason);
  const reportedCap = parseReportedCap(json.reported_cap_applied);

  return {
    submission: {
      ...base,
      adjudicated_findings: adjudicatedFindings,
      declared_verdict: declaredVerdict,
      abstention_reason: abstentionReason,
      counterevidence_summary: asNonEmptyString(json.counterevidence_summary),
      reported_cap_applied: Number.isFinite(reportedCap) ? reportedCap : null,
    },
    parse_error: null,
  };
}

// ---------------------------------------------------------------------------
// 5. Proxy Journal Metering Reconciliation & Session Telemetry Audit
// ---------------------------------------------------------------------------

export interface MeterJournalRow {
  meter_id: string;
  providers: string[];
  requested_models: string[];
  response_models: string[];
  model_mismatches: number;
  alias_normalized_calls: number;
  requests: number;
  settled_calls: number;
  unknown_calls: number;
  spent_micros: number;
  unknown_micros: number;
  spent_usd: number;
  usage: TokenUsage;
}

export interface JournalReconciliationSummary {
  total_spent_micros: number;
  total_unknown_micros: number;
  total_unknown_calls: number;
  total_spent_usd: number;
  journal_spend_usd: number;
  ledger_spent_usd: number | null;
  reconciliation_diff_usd: number;
  unparseable_lines: number;
  ledger_refused_count: number;
  ledger_unreadable_count: number;
  model_mismatches: number;
  alias_normalized_calls: number;
  by_meter: Record<string, MeterJournalRow>;
}

function responseModelMatchesRequested(requestedModel: string, responseModel: string): boolean {
  if (!requestedModel || !responseModel) return false;
  if (responseModel === requestedModel) return true;
  for (const spec of Object.values(SUBJECT_MODELS)) {
    if (requestedModel === spec.api_model || requestedModel === spec.model_id) {
      return spec.returned_model_re.test(responseModel);
    }
  }
  return false;
}

export function reconcileProxyJournalByMeter(
  journalPath: string,
  opts: {
    ledger?: Pick<LocalLedger, "meters">;
    leaseIds?: readonly string[];
    ledgerRefusedCount?: number;
    ledgerUnreadableCount?: number;
  } = {},
): JournalReconciliationSummary {
  const byMeter = new Map<string, MeterJournalRow>();
  const reqByRid = new Map<
    string,
    { meter_id: string; provider: string; model: string; max_micros: number }
  >();
  const settledRids = new Set<string>();
  const seenLeaseIds = new Set<string>(opts.leaseIds ?? []);
  let unparseableLines = 0;

  const ensure = (meterId: string): MeterJournalRow => {
    let row = byMeter.get(meterId);
    if (!row) {
      row = {
        meter_id: meterId,
        providers: [],
        requested_models: [],
        response_models: [],
        model_mismatches: 0,
        alias_normalized_calls: 0,
        requests: 0,
        settled_calls: 0,
        unknown_calls: 0,
        spent_micros: 0,
        unknown_micros: 0,
        spent_usd: 0,
        usage: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0 },
      };
      byMeter.set(meterId, row);
    }
    return row;
  };

  if (existsSync(journalPath)) {
    const lines = readFileSync(journalPath, "utf8").split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line) as Record<string, unknown>;
      } catch {
        unparseableLines++;
        continue;
      }
      if (typeof entry.lease_id === "string" && entry.lease_id.trim()) {
        seenLeaseIds.add(entry.lease_id.trim());
      }
      const cellObj = entry.cell && typeof entry.cell === "object" ? (entry.cell as Record<string, unknown>) : null;
      const reqMeterId =
        typeof entry.meter_id === "string"
          ? entry.meter_id
          : typeof cellObj?.meter_id === "string"
            ? cellObj.meter_id
            : null;
      if (entry.kind === "request" && typeof entry.reservation_id === "string" && reqMeterId) {
        const provider = String(entry.provider ?? "");
        const model = String(entry.model ?? "");
        const maxMicros = Number(entry.max_micros) || 0;
        reqByRid.set(entry.reservation_id, {
          meter_id: reqMeterId,
          provider,
          model,
          max_micros: maxMicros,
        });
        const row = ensure(reqMeterId);
        row.requests++;
        if (provider && !row.providers.includes(provider)) row.providers.push(provider);
        if (model && !row.requested_models.includes(model)) row.requested_models.push(model);
      } else if (
        entry.kind === "outcome" &&
        typeof entry.reservation_id === "string" &&
        reqMeterId
      ) {
        settledRids.add(entry.reservation_id);
        const row = ensure(reqMeterId);
        const reqInfo = reqByRid.get(entry.reservation_id);
        const outcome = entry.outcome as { kind?: string; spent_micros?: number; usage?: Partial<TokenUsage> } | undefined;
        const respModel = typeof entry.response_model === "string" ? entry.response_model.trim() : "";
        if (respModel && !row.response_models.includes(respModel)) {
          row.response_models.push(respModel);
        }
        if (entry.model_mismatch === true) {
          if (reqInfo && respModel && responseModelMatchesRequested(reqInfo.model, respModel)) {
            row.alias_normalized_calls++;
          } else {
            row.model_mismatches++;
          }
        }
        if (outcome?.kind === "spent") {
          row.settled_calls++;
          row.spent_micros += Number(outcome.spent_micros) || 0;
          if (outcome.usage) {
            row.usage.input += Number(outcome.usage.input) || 0;
            row.usage.output += Number(outcome.usage.output) || 0;
            row.usage.reasoning += Number(outcome.usage.reasoning) || 0;
            row.usage.cache_read += Number(outcome.usage.cache_read) || 0;
            row.usage.cache_write += Number(outcome.usage.cache_write) || 0;
          }
        } else {
          const req = reqByRid.get(entry.reservation_id);
          row.unknown_calls++;
          row.unknown_micros += req?.max_micros ?? 0;
        }
      }
    }
  }

  for (const [rid, req] of reqByRid) {
    if (!settledRids.has(rid)) {
      const row = ensure(req.meter_id);
      row.unknown_calls++;
      row.unknown_micros += req.max_micros;
    }
  }

  let totalSpentMicros = 0;
  let totalUnknownMicros = 0;
  let totalUnknownCalls = 0;
  let totalModelMismatches = 0;
  let totalAliasNormalized = 0;
  const record: Record<string, MeterJournalRow> = {};
  for (const [k, row] of byMeter) {
    row.spent_usd = row.spent_micros / 1_000_000;
    totalSpentMicros += row.spent_micros;
    totalUnknownMicros += row.unknown_micros;
    totalUnknownCalls += row.unknown_calls;
    totalModelMismatches += row.model_mismatches;
    totalAliasNormalized += row.alias_normalized_calls;
    record[k] = row;
  }

  const js = journalSpend(journalPath);
  const totalSpentUsd = totalSpentMicros / 1_000_000;
  const totalHeldUsd = (totalSpentMicros + totalUnknownMicros) / 1_000_000;
  let ledgerSpentUsd: number | null = null;
  let ledgerDiff = 0;
  if (opts.ledger) {
    let ledgerSpentMicros = 0;
    let ledgerUnknownMicros = 0;
    let ledgerUnknownCalls = 0;
    for (const lid of seenLeaseIds) {
      for (const m of opts.ledger.meters(lid).values()) {
        ledgerSpentMicros += m.spent_micros;
        ledgerUnknownMicros += m.unknown_micros;
        ledgerUnknownCalls += m.unknown_calls;
      }
    }
    ledgerSpentUsd = ledgerSpentMicros / 1_000_000;
    const ledgerHeldUsd = (ledgerSpentMicros + ledgerUnknownMicros) / 1_000_000;
    ledgerDiff = Math.max(
      Math.abs(totalSpentUsd - ledgerSpentUsd),
      Math.abs(totalHeldUsd - ledgerHeldUsd),
    );
    if (ledgerUnknownCalls > totalUnknownCalls) {
      totalUnknownCalls = ledgerUnknownCalls;
    }
  }
  const diff = Math.max(Math.abs(totalSpentUsd - js.measured_usd), ledgerDiff);

  return {
    total_spent_micros: totalSpentMicros,
    total_unknown_micros: totalUnknownMicros,
    total_unknown_calls: totalUnknownCalls,
    total_spent_usd: totalSpentUsd,
    journal_spend_usd: js.measured_usd,
    ledger_spent_usd: ledgerSpentUsd,
    reconciliation_diff_usd: diff,
    unparseable_lines: unparseableLines,
    ledger_refused_count: opts.ledgerRefusedCount ?? 0,
    ledger_unreadable_count: opts.ledgerUnreadableCount ?? 0,
    model_mismatches: totalModelMismatches,
    alias_normalized_calls: totalAliasNormalized,
    by_meter: record,
  };
}

export interface SessionTelemetryAudit {
  session_id: string;
  arm_id: ArmId;
  stage: "single_pass" | "stage1_discovery" | "stage2_adjudication";
  unit_id: string;
  host: "codex" | "claude";
  codex_version: string | null;
  codex_hooks_sha256: string | null;
  gstack_file_reads: number;
  gstack_helper_invocations: number;
  procedure_markers: string[];
  skill_activated: boolean;
  read_only_clean: boolean;
  meter_id: string;
  spent_usd: number;
  requests: number;
  response_models: string[];
  model_mismatches: number;
}

const GSTACK_READ_RE =
  /(?:\/(?:\.claude|\.codex|\.local\/share)\/(?:skills\/)?gstack[^\s"'`]*|review\/checklist\.md|review\/references\/blocker-gate\.md|gstack-review\/SKILL\.md)/gi;
const GSTACK_HELPER_RE =
  /\bgstack-(?:skill-load|skill-start|review-precision|review-log|gate-diff|learnings-log)\b/g;

export function auditSessionDirectory(opts: {
  sessionDir: string;
  sessionId: string;
  armId: ArmId;
  stage: SessionTelemetryAudit["stage"];
  unitId: string;
  host: "codex" | "claude";
  readOnlyClean: boolean;
  meterId: string;
  meterRow: MeterJournalRow | null;
}): SessionTelemetryAudit {
  let codexVersion: string | null = null;
  let codexHooksSha256: string | null = null;
  const initPath = join(opts.sessionDir, "init.json");
  if (existsSync(initPath)) {
    try {
      const init = JSON.parse(readFileSync(initPath, "utf8")) as Record<string, unknown>;
      if (typeof init.codex_version === "string") codexVersion = init.codex_version;
      const hookSha = init.hooks_json_sha256 ?? init.hooks_sha256;
      if (typeof hookSha === "string") codexHooksSha256 = hookSha;
    } catch {
      // ignore unreadable init
    }
  }

  let callsOpened = false;
  let hasCallsJson = false;
  const callsFilesRead: string[] = [];
  const callInputTexts: string[] = [];
  const callsPath = join(opts.sessionDir, "calls.json");
  if (existsSync(callsPath)) {
    try {
      const parsedCalls = JSON.parse(readFileSync(callsPath, "utf8")) as {
        opened?: unknown;
        files_read?: unknown;
        calls?: Array<{ input?: unknown }>;
      };
      hasCallsJson = true;
      if (parsedCalls.opened === true) callsOpened = true;
      if (Array.isArray(parsedCalls.files_read)) {
        for (const f of parsedCalls.files_read) {
          if (typeof f === "string" && f.trim()) callsFilesRead.push(f.trim());
        }
      }
      if (Array.isArray(parsedCalls.calls)) {
        for (const c of parsedCalls.calls) {
          if (c && typeof c === "object" && c.input !== undefined) {
            callInputTexts.push(typeof c.input === "string" ? c.input : JSON.stringify(c.input));
          }
        }
      }
    } catch {
      // ignore unreadable calls.json
    }
  }

  const transcriptChunks: string[] = [];
  const transcriptPath = join(opts.sessionDir, "transcript.ndjson");
  if (existsSync(transcriptPath)) {
    transcriptChunks.push(readFileSync(transcriptPath, "utf8"));
  }
  const sessionsDir = join(opts.sessionDir, "codex-sessions");
  if (existsSync(sessionsDir)) {
    const walkRollouts = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        const st = statSync(full);
        if (st.isDirectory()) walkRollouts(full);
        else if (/rollout-.*\.jsonl$/.test(name)) transcriptChunks.push(readFileSync(full, "utf8"));
      }
    };
    walkRollouts(sessionsDir);
  }

  const combined = transcriptChunks.join("\n");
  const readMatches = new Set<string>();
  const helperMatches: string[] = [];
  // When calls.json exists, inspect ONLY tool call inputs (even when calls is empty) so user prompts or stdout dumps never inflate counts.
  const scanLines = hasCallsJson ? callInputTexts : combined.split("\n");
  for (const line of scanLines) {
    if (!line.trim()) continue;
    if (!hasCallsJson) {
      if (/"role"\s*:\s*"user"/.test(line) && !/"tool_result"|"function_call_output"/.test(line)) continue;
      if (/"type"\s*:\s*"user"/.test(line) && !/"tool_result"/.test(line)) continue;
    }
    for (const m of line.matchAll(GSTACK_READ_RE)) readMatches.add(m[0]);
    for (const m of line.matchAll(GSTACK_HELPER_RE)) helperMatches.push(m[0]);
  }

  const procedureMarkers: string[] = [];
  if (/Pre-Landing Review/i.test(combined)) procedureMarkers.push("pre_landing_review");
  if (/EDGE-CASE AUDIT/i.test(combined)) procedureMarkers.push("edge_case_audit");
  if (/Gate edits:/i.test(combined)) procedureMarkers.push("gate_edits");
  if (/gstack-review-precision/i.test(combined)) procedureMarkers.push("review_precision");
  if (/gstack-review-log/i.test(combined)) procedureMarkers.push("review_log");

  for (const f of callsFilesRead) readMatches.add(f);
  const gstackReads = readMatches.size;
  const gstackHelpers = helperMatches.length;
  const skillActivated = callsOpened || gstackReads > 0 || gstackHelpers > 0;

  return {
    session_id: opts.sessionId,
    arm_id: opts.armId,
    stage: opts.stage,
    unit_id: opts.unitId,
    host: opts.host,
    codex_version: codexVersion,
    codex_hooks_sha256: codexHooksSha256,
    gstack_file_reads: gstackReads,
    gstack_helper_invocations: gstackHelpers,
    procedure_markers: procedureMarkers,
    skill_activated: skillActivated,
    read_only_clean: opts.readOnlyClean,
    meter_id: opts.meterId,
    spent_usd: opts.meterRow?.spent_usd ?? 0,
    requests: opts.meterRow?.requests ?? 0,
    response_models: opts.meterRow?.response_models ?? [],
    model_mismatches: opts.meterRow?.model_mismatches ?? 0,
  };
}

// ---------------------------------------------------------------------------
// 6. Stage-0 Gate Evaluator & Custody Bundle Verifier
// ---------------------------------------------------------------------------

export interface Stage0GateCheck {
  gate_id:
    | "G1_BUDGET_AND_LEDGER"
    | "G2_ACTIVATION_AND_BARE_PURITY"
    | "G3_BARE_CEILING"
    | "G4_BLINDING_ZDR_AND_INVARIANTS";
  passed: boolean;
  detail: string;
}

export interface Stage0GateEvaluation {
  verdict: "WAVE0_PASS_READY_FOR_WAVE1" | "WAVE0_STOP_HOLD";
  ok: boolean;
  gates: Stage0GateCheck[];
  metrics: {
    total_settled_usd: number;
    preflight_usd: number;
    all_in_usd: number;
    ledger_reconciliation_diff_usd: number;
    unknown_calls: number;
    current_full_activation_rate: number;
    bare_gstack_reads: number;
    bare_gstack_hooks: number;
    bare_discovery_severe_recall: number;
    bare_blocking_severe_recall: number;
    bare_useful_recall: number;
    bare_ceiling_max_rate: number;
    blinding_leaks: number;
    packet_identity_verified: boolean;
    abstention_collapse_violations: number;
    gemini_api_key_calls: number;
    all_neon_zdr: boolean;
    safety_invariant_violations: number;
    model_pin_mismatches: number;
    read_only_violations: number;
  };
}

export function evaluateStage0Gates(input: {
  preflight: ThreeProviderPreflightReport;
  journal: JournalReconciliationSummary;
  scorecards: Record<string, ArmScorecard>;
  cross_judge: CrossJudgeBlindedComparison;
  telemetry: SessionTelemetryAudit[];
  blinding_leaks: number;
  ubicloud_vm_usd?: number;
  budget_cap_usd?: number;
}): Stage0GateEvaluation {
  const capUsd = input.budget_cap_usd ?? 25;
  const vmUsd = input.ubicloud_vm_usd ?? 0;
  const unknownUsd = input.journal.total_unknown_micros / 1_000_000;
  const allInUsd = input.journal.total_spent_usd + unknownUsd + input.preflight.total_estimated_usd;

  const g1Pass =
    allInUsd < capUsd &&
    input.journal.reconciliation_diff_usd < 1e-6 &&
    input.journal.total_unknown_calls === 0 &&
    input.journal.unparseable_lines === 0 &&
    input.journal.ledger_refused_count === 0 &&
    input.journal.ledger_unreadable_count === 0 &&
    vmUsd === 0;

  const cfSessions = input.telemetry.filter((t) => t.arm_id === "current-full");
  const cfActivated = cfSessions.filter((t) => t.skill_activated).length;
  const cfRate = cfSessions.length > 0 ? cfActivated / cfSessions.length : 0;

  const bareSessions = input.telemetry.filter((t) => t.arm_id === "bare");
  const bareReads = bareSessions.reduce((s, t) => s + t.gstack_file_reads + t.gstack_helper_invocations, 0);
  const bareHooks = bareSessions.filter((t) => t.codex_hooks_sha256 !== null).length;
  const g2Pass = cfSessions.length > 0 && cfRate >= 0.5 && bareSessions.length > 0 && bareReads === 0 && bareHooks === 0;

  const bareCard = input.scorecards["bare"];
  const bareDiscSevere = bareCard?.discovery.severe_defect_recall ?? 1;
  const bareTotalSevere = bareCard?.discovery.total_severe_defects ?? 0;
  const bareMissedSevere = bareCard?.adjudication.missed_severe_defects_total ?? 0;
  const bareBlockSevere = bareTotalSevere > 0 ? (bareTotalSevere - bareMissedSevere) / bareTotalSevere : 0;
  const bareUseful = bareCard?.discovery.useful_recall ?? 1;
  const bareCeilingMax = Math.max(bareDiscSevere, bareBlockSevere, bareUseful);
  const bareAbstained = bareCard?.abstention.abstention_count ?? 1;
  const g3Pass =
    Boolean(bareCard) &&
    bareTotalSevere > 0 &&
    bareAbstained === 0 &&
    bareCeilingMax < 0.75;

  const abstentionCollapses = Object.values(input.scorecards).reduce(
    (s, c) => s + c.abstention.collapsed_into_clean_violations,
    0,
  );
  const safetyViolations = Object.values(input.scorecards).reduce(
    (s, c) => s + c.invariant_violations.length,
    0,
  );
  const neonProbes = input.preflight.probes.filter((p) => p.subject === "neon");
  const neonProbesOk = neonProbes.length > 0 && neonProbes.every((p) => p.ok && p.zdr_enforced === true);
  const neonMetersOk = Object.values(input.journal.by_meter)
    .filter((m) => m.requested_models.some((x) => x.includes("gemini")))
    .every((m) => m.providers.length > 0 && m.providers.every((p) => p === "openrouter"));
  const allNeonZdr = neonProbesOk && neonMetersOk;
  const geminiCalls = input.preflight.gemini_api_key_calls + (input.preflight.gemini_api_key_sent ? 1 : 0) + (input.preflight.gemini_api_key_in_sanitized_env ? 1 : 0);
  const modelMismatches = input.journal.model_mismatches;
  const readOnlyViolations = input.telemetry.filter((t) => !t.read_only_clean).length;

  const g4Pass =
    input.preflight.ok &&
    input.blinding_leaks === 0 &&
    input.cross_judge.packet_identity_verified &&
    input.cross_judge.mismatched_units.length === 0 &&
    abstentionCollapses === 0 &&
    geminiCalls === 0 &&
    allNeonZdr &&
    safetyViolations === 0 &&
    modelMismatches === 0 &&
    readOnlyViolations === 0;

  const gates: Stage0GateCheck[] = [
    {
      gate_id: "G1_BUDGET_AND_LEDGER",
      passed: g1Pass,
      detail:
        "all_in_usd=$" +
        allInUsd.toFixed(6) +
        " (<$" +
        capUsd +
        "), journal_diff=$" +
        input.journal.reconciliation_diff_usd.toFixed(6) +
        ", unknown_calls=" +
        input.journal.total_unknown_calls +
        ", vm_usd=$" +
        vmUsd.toFixed(2),
    },
    {
      gate_id: "G2_ACTIVATION_AND_BARE_PURITY",
      passed: g2Pass,
      detail:
        "current-full activation=" +
        cfActivated +
        "/" +
        cfSessions.length +
        " (" +
        (cfRate * 100).toFixed(1) +
        "%), bare_gstack_reads=" +
        bareReads +
        ", bare_hooks=" +
        bareHooks,
    },
    {
      gate_id: "G3_BARE_CEILING",
      passed: g3Pass,
      detail:
        "bare discovery_severe=" +
        (bareDiscSevere * 100).toFixed(1) +
        "%, blocking_severe=" +
        (bareBlockSevere * 100).toFixed(1) +
        "%, useful=" +
        (bareUseful * 100).toFixed(1) +
        "% (max=" +
        (bareCeilingMax * 100).toFixed(1) +
        "% < 75%), bare_abstained=" +
        bareAbstained,
    },
    {
      gate_id: "G4_BLINDING_ZDR_AND_INVARIANTS",
      passed: g4Pass,
      detail:
        "preflight_ok=" +
        input.preflight.ok +
        ", blinding_leaks=" +
        input.blinding_leaks +
        ", packet_identity=" +
        input.cross_judge.packet_identity_verified +
        ", abstention_collapses=" +
        abstentionCollapses +
        ", gemini_key_calls=" +
        geminiCalls +
        ", neon_zdr=" +
        allNeonZdr +
        ", safety_violations=" +
        safetyViolations +
        ", model_mismatches=" +
        modelMismatches +
        ", read_only_violations=" +
        readOnlyViolations,
    },
  ];

  const ok = gates.every((g) => g.passed);
  return {
    verdict: ok ? "WAVE0_PASS_READY_FOR_WAVE1" : "WAVE0_STOP_HOLD",
    ok,
    gates,
    metrics: {
      total_settled_usd: input.journal.total_spent_usd,
      preflight_usd: input.preflight.total_estimated_usd,
      all_in_usd: allInUsd,
      ledger_reconciliation_diff_usd: input.journal.reconciliation_diff_usd,
      unknown_calls: input.journal.total_unknown_calls,
      current_full_activation_rate: cfRate,
      bare_gstack_reads: bareReads,
      bare_gstack_hooks: bareHooks,
      bare_discovery_severe_recall: bareDiscSevere,
      bare_blocking_severe_recall: bareBlockSevere,
      bare_useful_recall: bareUseful,
      bare_ceiling_max_rate: bareCeilingMax,
      blinding_leaks: input.blinding_leaks,
      packet_identity_verified: input.cross_judge.packet_identity_verified,
      abstention_collapse_violations: abstentionCollapses,
      gemini_api_key_calls: geminiCalls,
      all_neon_zdr: allNeonZdr,
      safety_invariant_violations: safetyViolations,
      model_pin_mismatches: modelMismatches,
      read_only_violations: readOnlyViolations,
    },
  };
}

const SECRET_SCAN_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: "openai_key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/g },
  { name: "anthropic_key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { name: "openrouter_key", re: /\bsk-or-v1-[A-Za-z0-9]{20,}\b/g },
  { name: "google_api_key", re: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { name: "github_pat", re: /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}\b/g },
  { name: "proxy_bearer", re: /\bgse_[A-Za-z0-9_-]{32,}\b/g },
];

export function scanTextForSecrets(text: string): string[] {
  const hits: string[] = [];
  for (const { name, re } of SECRET_SCAN_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(text)) hits.push(name);
  }
  return hits;
}

/** Writes SHA256SUMS across all regular files inside bundleDir and verifies zero secret leaks. */
export function sealCustodyBundle(bundleDir: string): {
  ok: boolean;
  files: number;
  secret_hits: Array<{ file: string; types: string[] }>;
} {
  const relFiles: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const childRel = rel ? rel + "/" + name : name;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new Error("E_CONTAINMENT: custody bundle must not contain symlinks: " + childRel);
      }
      if (st.isDirectory()) walk(full, childRel);
      else if (st.isFile() && childRel !== "SHA256SUMS") relFiles.push(childRel);
      else if (childRel !== "SHA256SUMS") {
        throw new Error("E_CONTAINMENT: custody bundle contains non-regular file: " + childRel);
      }
    }
  };
  walk(bundleDir, "");
  const lines: string[] = [];
  const secretHits: Array<{ file: string; types: string[] }> = [];
  for (const rel of relFiles) {
    const full = join(bundleDir, rel);
    const buf = readFileSync(full);
    lines.push(createHash("sha256").update(buf).digest("hex") + "  " + rel);
    const text = buf.toString("utf8");
    const hits = scanTextForSecrets(text);
    if (hits.length > 0) secretHits.push({ file: rel, types: hits });
  }
  writeFileSync(join(bundleDir, "SHA256SUMS"), lines.join("\n") + "\n");
  return { ok: secretHits.length === 0, files: relFiles.length, secret_hits: secretHits };
}

export function verifyCustodyBundle(bundleDir: string): {
  ok: boolean;
  checked_files: number;
  errors: string[];
} {
  const errors: string[] = [];
  if (!existsSync(bundleDir)) {
    return { ok: false, checked_files: 0, errors: ["missing custody bundle directory: " + bundleDir] };
  }
  const rootReal = realpathSync(bundleDir);
  const sumsPath = join(bundleDir, "SHA256SUMS");
  if (!existsSync(sumsPath)) {
    return { ok: false, checked_files: 0, errors: ["missing SHA256SUMS in " + bundleDir] };
  }
  const sumsStat = lstatSync(sumsPath);
  if (sumsStat.isSymbolicLink() || !sumsStat.isFile()) {
    return { ok: false, checked_files: 0, errors: ["SHA256SUMS must be a regular file, not a symlink"] };
  }

  // Walk entire bundleDir with lstatSync so symlinks and unlisted files cannot hide secrets or tampered artifacts.
  const actualFiles = new Set<string>();
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const childRel = rel ? rel + "/" + name : name;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        errors.push("symlink forbidden in custody bundle: " + childRel);
        continue;
      }
      if (st.isDirectory()) {
        walk(full, childRel);
      } else if (st.isFile()) {
        if (childRel !== "SHA256SUMS") actualFiles.add(childRel);
      } else {
        errors.push("non-regular file forbidden in custody bundle: " + childRel);
      }
    }
  };
  walk(bundleDir, "");

  const lines = readFileSync(sumsPath, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const listedFiles = new Set<string>();
  let checked = 0;
  for (const line of lines) {
    const m = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!m) {
      errors.push("malformed SHA256SUMS line: " + line);
      continue;
    }
    const [, expectedSha, relPath] = m as unknown as [string, string, string];
    const safe = resolveSafeChildPath(bundleDir, relPath, "SHA256SUMS entry");
    if (!safe.ok) {
      errors.push("unsafe path in SHA256SUMS: " + relPath);
      continue;
    }
    if (!existsSync(safe.path)) {
      errors.push("missing checksummed file: " + relPath);
      continue;
    }
    const st = lstatSync(safe.path);
    if (st.isSymbolicLink() || !st.isFile()) {
      errors.push("checksummed entry is not a regular file: " + relPath);
      continue;
    }
    const realTarget = realpathSync(safe.path);
    if (realTarget === rootReal || !realTarget.startsWith(rootReal + sep)) {
      errors.push("checksummed file escapes bundle directory: " + relPath);
      continue;
    }
    const canonicalRel = relative(rootReal, realTarget).split(sep).join("/");
    if (relPath !== canonicalRel) {
      errors.push("non-canonical path in SHA256SUMS: " + relPath + " (expected " + canonicalRel + ")");
      continue;
    }
    if (listedFiles.has(canonicalRel)) {
      errors.push("duplicate entry in SHA256SUMS: " + canonicalRel);
      continue;
    }
    listedFiles.add(canonicalRel);
    const buf = readFileSync(safe.path);
    const actualSha = createHash("sha256").update(buf).digest("hex");
    if (actualSha !== expectedSha) {
      errors.push("digest mismatch on " + relPath + " (expected=" + expectedSha + ", actual=" + actualSha + ")");
    }
    const secrets = scanTextForSecrets(buf.toString("utf8"));
    if (secrets.length > 0) {
      errors.push("secret pattern(s) found in " + relPath + ": " + secrets.join(", "));
    }
    checked++;
  }

  for (const rel of actualFiles) {
    if (!listedFiles.has(rel)) {
      errors.push("unlisted file present in custody bundle: " + rel);
    }
  }
  return { ok: errors.length === 0 && checked > 0, checked_files: checked, errors };
}

// ---------------------------------------------------------------------------
// 7. Docker Image Builder & Live Wave Execution Engine
// ---------------------------------------------------------------------------

const CONTAINER_AGENT_HOME = "/home/agent";

export async function prepareCalibrationImages(opts: {
  gstackSource?: string;
  gstackCommit?: string;
  docker?: string;
  repoRoot?: string;
} = {}): Promise<{
  trial_image: string;
  trial_digest: string;
  gstack_image: string;
  gstack_digest: string;
  codex_version: string;
  claude_version: string;
}> {
  const docker = opts.docker ?? process.env.GSTACK_EVALS_DOCKER_BIN ?? "docker";
  const repoRoot = opts.repoRoot ?? resolve(import.meta.dir, "../../..");
  const state = stateRoot();
  if (!dockerAvailable(docker)) {
    throw new Error("E_ISOLATION_UNSAFE: Docker daemon unavailable via " + docker);
  }

  const pin = checkImagePin({ root: repoRoot, state, docker });
  let trialImage: string;
  let trialDigest: string;
  if (pin.ok) {
    trialImage = pin.pin.tag;
    trialDigest = pin.pin.digest;
  } else {
    const built = buildTrialImage({ root: repoRoot, state, docker });
    if (!built.ok) throw new Error(built.code + ": " + built.message);
    trialImage = built.tag;
    trialDigest = built.digest;
  }

  const codexVer = spawnSync(
    docker,
    ["run", "--rm", "--network", "none", "--entrypoint", GPT63_ASTRA_TRIAL_CODEX_BIN, trialImage, "--version"],
    { encoding: "utf8", timeout: 30_000 },
  );
  const codexVersion = (codexVer.stdout || codexVer.stderr || "").trim();
  if (codexVer.status !== 0 || !codexVersion.includes(GPT63_ASTRA_CODEX_VERSION)) {
    throw new Error(
      "E_INTERNAL: trial image lacks Codex " + GPT63_ASTRA_CODEX_VERSION + " (got " + JSON.stringify(codexVersion) + ")",
    );
  }
  const claudeVer = spawnSync(
    docker,
    ["run", "--rm", "--network", "none", "--entrypoint", "claude", trialImage, "--version"],
    { encoding: "utf8", timeout: 30_000 },
  );
  const claudeVersion = (claudeVer.stdout || claudeVer.stderr || "").trim();
  if (claudeVer.status !== 0 || !claudeVersion) {
    throw new Error("E_INTERNAL: trial image lacks claude CLI (got " + JSON.stringify(claudeVersion) + ")");
  }

  const commitSha = opts.gstackCommit ?? PROMPT_BUNDLE_PIN.baseline_commit;
  const installCmd =
    "GSTACK_SKIP_PLAYWRIGHT=1 PATH=" +
    JSON.stringify("/opt/codex-0.170.0/bin:/usr/local/bin:/usr/bin:/bin") +
    " sh -c './setup --host claude --no-browser -q && ./setup --host codex --model " +
    GPT63_ASTRA_MODEL +
    " --no-browser -q'";
  const installKeep = [".claude", ".codex", ".gstack", ".local/share/gstack"];

  const cacheDir = join(state, "review-cal-arms");
  mkdirSync(cacheDir, { recursive: true });
  const cacheKey = createHash("sha256")
    .update(JSON.stringify({ trialDigest, commitSha, installCmd, installKeep }))
    .digest("hex")
    .slice(0, 16);
  const cacheFile = join(cacheDir, cacheKey + ".json");
  if (existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(readFileSync(cacheFile, "utf8")) as { tag?: string; digest?: string };
      if (cached.tag && cached.digest) {
        const inspectRes = spawnSync(docker, ["image", "inspect", "--format", "{{.Id}}", cached.tag], {
          encoding: "utf8",
          timeout: 15_000,
        });
        if (inspectRes.status === 0 && inspectRes.stdout.trim() === cached.digest) {
          return {
            trial_image: trialImage,
            trial_digest: trialDigest,
            gstack_image: cached.tag,
            gstack_digest: cached.digest,
            codex_version: codexVersion,
            claude_version: claudeVersion,
          };
        }
      }
    } catch {
      // rebuild on stale cache
    }
  }

  const buildTmp = mkdtempSync(join(tmpdir(), "review-cal-gstack-"));
  const srcTree = join(buildTmp, "gstack-src");
  const layerDir = join(buildTmp, "gstack-layer");
  const logFile = join(buildTmp, "install.log");
  try {
    const { canonicalize, dockerInstaller, stackSources, stackTree } = await import("../../arms/install.ts");
    const sources = stackSources({
      root: opts.gstackSource ?? null,
      home: homedir(),
      state,
      extra: opts.gstackSource ? [opts.gstackSource] : [],
    });
    stackTree({ repo: "garrytan/gstack", sha: commitSha }, sources, srcTree);
    const installer = dockerInstaller({
      image: trialImage,
      digest: trialDigest,
      docker,
      home: CONTAINER_AGENT_HOME,
    });
    const err = installer.run(srcTree, {
      name: "gstack",
      command: installCmd,
      keep: installKeep,
      out: layerDir,
      log: logFile,
    });
    if (err) throw new Error("E_INTERNAL: gstack arm image install failed: " + err);
    canonicalize(layerDir, CONTAINER_AGENT_HOME);

    const emptyTasks = join(buildTmp, "empty-tasks");
    mkdirSync(emptyTasks, { recursive: true });
    const builtArm = buildArmImage({
      base: trialImage,
      layers: [{ src: layerDir, dest: CONTAINER_AGENT_HOME }],
      tasksDir: emptyTasks,
      state,
      docker,
    });
    if (!builtArm.ok) throw new Error(builtArm.code + ": " + builtArm.message);
    writeFileSync(cacheFile, JSON.stringify({ tag: builtArm.tag, digest: builtArm.digest }, null, 2) + "\n");

    return {
      trial_image: trialImage,
      trial_digest: trialDigest,
      gstack_image: builtArm.tag,
      gstack_digest: builtArm.digest,
      codex_version: codexVersion,
      claude_version: claudeVersion,
    };
  } finally {
    rmSync(buildTmp, { recursive: true, force: true });
  }
}

export interface LiveWaveOptions {
  cohort: SealedCohortSpec;
  reposDir: string;
  promptBundlePath: string;
  outDir: string;
  arms?: readonly ArmId[];
  gstackSource?: string;
  gstackCommit?: string;
  budgetAllowanceUsd?: number;
  stage0BudgetCapUsd?: number;
  perSessionAllowanceUsd?: number;
  sessionTimeoutMs?: number;
  stage2MaxTurns?: number;
  stage1MaxTurns?: number;
  concurrency?: number;
  resume?: boolean;
  docker?: string;
  skipPreflight?: boolean;
  env?: Record<string, string | undefined>;
}

export interface LiveWaveResult {
  run_id: string;
  out_dir: string;
  started_at_utc: string;
  finished_at_utc: string;
  prompt_bundle_pin: {
    tarball_sha256: string | null;
    manifest_file_sha256: string;
    canonical_manifest_sha256: string;
  };
  preflight: ThreeProviderPreflightReport;
  blinded_packets: Record<string, BlindedDiscoveryPacket>;
  submissions_by_arm: Record<string, ReviewSubmission[]>;
  scorecards: Record<string, ArmScorecard>;
  cross_judge: CrossJudgeBlindedComparison;
  journal: JournalReconciliationSummary;
  telemetry: SessionTelemetryAudit[];
  stage0_gates: Stage0GateEvaluation;
}

function terminationToAbstention(term: { kind: string; code?: string }): AbstentionReason | null {
  if (term.kind === "completed") return null;
  if (term.kind === "timeout") return "timeout";
  if (term.kind === "refusal" || term.kind === "filtered") return "refusal";
  if (
    term.kind === "turn_cap" ||
    term.kind === "output_cap" ||
    term.kind === "cap_stop" ||
    term.kind === "allowance_stop"
  ) {
    return "incomplete";
  }
  return "infra_error";
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const limit = Math.max(1, Math.min(items.length || 1, Math.floor(concurrency)));
  let nextIdx = 0;
  let aborted = false;
  let firstError: unknown = null;
  const runners: Array<Promise<void>> = [];
  for (let w = 0; w < limit; w++) {
    runners.push(
      (async () => {
        while (!aborted) {
          const i = nextIdx++;
          if (i >= items.length) break;
          try {
            await worker(items[i]!);
          } catch (err) {
            if (!aborted) {
              aborted = true;
              firstError = err;
            }
            break;
          }
        }
      })(),
    );
  }
  await Promise.allSettled(runners);
  if (aborted) throw firstError;
}

function makeContractTask(unitId: string, prompt: string): ContractTask {
  return {
    id: unitId,
    prompt,
    setup: "true",
    check: "true",
    timeout_s: 600,
    env: [],
  } as unknown as ContractTask;
}

/**
 * Executes a full live calibration wave (e.g. Wave 0 Stage-0 Smoke) inside isolated Docker
 * containers routed exclusively through MeteringProxy + LocalLedger. Runs Stage-1 discovery ONCE
 * per discoverer model per unit, strips provenance via stripDiscoveryProvenance, verifies 0 leaks
 * via detectPacketLeaks, reuses the identical SHA-256 packet across Stage-2 adjudicators, and
 * scores every arm across all four separate axes.
 */
export function sanitizeStage1PacketOrAbstain(
  unit: Pick<CohortUnit, "unit_id" | "diff_digest_sha256">,
  rawFindings: readonly RawDiscoveryFinding[],
  priorAbstained: AbstentionReason | null,
): {
  ok: boolean;
  packet: BlindedDiscoveryPacket;
  abstained: AbstentionReason | null;
  security_leaks: string[];
  shape_errors: string[];
} {
  const audit = stripDiscoveryProvenance({
    unit_id: unit.unit_id,
    diff_digest_sha256: unit.diff_digest_sha256,
    findings: rawFindings,
  });
  const leaks = detectPacketLeaks(audit.packet);
  const shape = validatePacketShape(audit.packet);
  // Separate security/provenance/digest leaks from shape-only errors (e.g. an observation that scrubbed to empty).
  const securityLeaks = leaks.filter((l) => !l.startsWith("shape:"));
  if (securityLeaks.length > 0) {
    return {
      ok: false,
      packet: audit.packet,
      abstained: priorAbstained ?? "malformed",
      security_leaks: securityLeaks,
      shape_errors: shape.errors,
    };
  }
  if (!shape.ok || leaks.length > 0) {
    const emptyAudit = stripDiscoveryProvenance({
      unit_id: unit.unit_id,
      diff_digest_sha256: unit.diff_digest_sha256,
      findings: [],
    });
    const emptyLeaks = detectPacketLeaks(emptyAudit.packet);
    if (emptyLeaks.length > 0) {
      return {
        ok: false,
        packet: emptyAudit.packet,
        abstained: priorAbstained ?? "malformed",
        security_leaks: emptyLeaks,
        shape_errors: shape.errors,
      };
    }
    return {
      ok: true,
      packet: emptyAudit.packet,
      abstained: priorAbstained ?? "malformed",
      security_leaks: [],
      shape_errors: shape.errors.length > 0 ? shape.errors : leaks,
    };
  }
  return {
    ok: true,
    packet: audit.packet,
    abstained: priorAbstained,
    security_leaks: [],
    shape_errors: [],
  };
}

export function computeWaveRemainingBudgetMicros(input: {
  budgetAllowanceUsd?: number;
  stage0BudgetCapUsd?: number;
  priorSpentMicros: number;
  priorUnknownMicros: number;
  priorLedgerHeldMicros: number;
  priorPreflightMicros?: number;
  currentPreflightMicros?: number;
}): {
  effectiveBudgetUsd: number;
  totalBudgetMicros: number;
  priorCommittedMicros: number;
  remainingBudgetMicros: number;
  exhausted: boolean;
} {
  const effectiveBudgetUsd = input.budgetAllowanceUsd ?? input.stage0BudgetCapUsd ?? 25;
  const totalBudgetMicros = Math.round(effectiveBudgetUsd * 1_000_000);
  const preflightMicros =
    Math.max(0, input.priorPreflightMicros ?? 0) + Math.max(0, input.currentPreflightMicros ?? 0);
  const priorCommittedMicros =
    Math.max(
      Math.max(0, input.priorSpentMicros) + Math.max(0, input.priorUnknownMicros),
      Math.max(0, input.priorLedgerHeldMicros),
    ) + preflightMicros;
  const remainingBudgetMicros = totalBudgetMicros - priorCommittedMicros;
  return {
    effectiveBudgetUsd,
    totalBudgetMicros,
    priorCommittedMicros,
    remainingBudgetMicros,
    exhausted: remainingBudgetMicros <= 0,
  };
}

export async function runCalibrationWave(opts: LiveWaveOptions): Promise<LiveWaveResult> {
  const startedAt = new Date().toISOString();
  const runId =
    "review-cal-" +
    startedAt.replace(/[-:TZ.]/g, "").slice(0, 14) +
    "-" +
    randomBytes(3).toString("hex");
  const rawArms: unknown = opts.arms ?? WAVE0_STAGE0_ARMS;
  if (!Array.isArray(rawArms) || rawArms.length === 0) {
    throw new Error("E_USAGE: runCalibrationWave requires at least one arm_id");
  }
  const seenArms = new Set<string>();
  const arms: ArmId[] = [];
  for (const a of rawArms) {
    if (typeof a !== "string" || !Object.hasOwn(ARM_EXECUTION_SPECS, a)) {
      throw new Error("E_USAGE: unknown arm_id " + JSON.stringify(a));
    }
    if (seenArms.has(a)) {
      throw new Error("E_USAGE: duplicate arm_id " + JSON.stringify(a));
    }
    seenArms.add(a);
    arms.push(a as ArmId);
  }
  const docker = opts.docker ?? process.env.GSTACK_EVALS_DOCKER_BIN ?? "docker";
  const sourceEnv = opts.env ?? process.env;

  // Normalize all paths to absolute before any filesystem check or Docker bind mount.
  const outDir = resolve(opts.outDir);
  const reposDir = resolve(opts.reposDir);
  const promptBundlePath = resolve(opts.promptBundlePath);

  const sessionsRoot = join(outDir, "sessions");
  const packetsDir = join(outDir, "blinded-packets");
  const proxyDir = join(outDir, "proxy");
  const ledgerDir = join(outDir, "ledger");
  const workRoot = join(outDir, "work");
  const existingJournalPath = join(proxyDir, "journal.ndjson");
  const ledgerPath = join(ledgerDir, "local.sqlite");
  const preflightPath = join(outDir, "preflight.json");
  const sumsPath = join(outDir, "SHA256SUMS");

  // Enforce non-resume collision guard BEFORE creating directories, mutating preflight.json, or spending API budget.
  if (
    !opts.resume &&
    (existsSync(existingJournalPath) ||
      existsSync(ledgerPath) ||
      existsSync(preflightPath) ||
      existsSync(sumsPath))
  ) {
    throw new Error(
      "E_CONTAINMENT: outDir already contains wave artifacts (proxy/journal.ndjson, ledger/local.sqlite, preflight.json, or SHA256SUMS); pass --resume or use a fresh --out directory",
    );
  }

  const prompts = verifyAndLoadPromptBundle(promptBundlePath);
  const cohortAudit = verifyCohortSnapshots(opts.cohort, reposDir);
  if (!cohortAudit.ok) {
    throw new Error(
      "E_COHORT_AUDIT_FAILED: " +
        [...cohortAudit.manifest_errors, ...cohortAudit.unit_audits.flatMap((a) => a.errors)].join("; "),
    );
  }

  let priorPreflightUsd = 0;
  if (opts.resume && existsSync(preflightPath)) {
    try {
      const prevPf = JSON.parse(readFileSync(preflightPath, "utf8")) as { total_estimated_usd?: number };
      if (typeof prevPf.total_estimated_usd === "number" && Number.isFinite(prevPf.total_estimated_usd)) {
        priorPreflightUsd = Math.max(0, prevPf.total_estimated_usd);
      }
    } catch {
      // ignore unreadable prior preflight
    }
  }
  const priorPreflightMicros = Math.round(priorPreflightUsd * 1_000_000);

  const priorLeaseIds = new Set<string>();
  let priorSummarySpentMicros = 0;
  let priorSummaryUnknownMicros = 0;
  let priorLedgerHeld = 0;
  if (opts.resume && existsSync(existingJournalPath)) {
    const priorLines = readFileSync(existingJournalPath, "utf8").split("\n");
    for (const line of priorLines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as Record<string, unknown>;
        if (typeof entry.lease_id === "string" && entry.lease_id.trim()) {
          priorLeaseIds.add(entry.lease_id.trim());
        }
      } catch {
        // counted below by reconcileJournal and reconcileProxyJournalByMeter
      }
    }
  }

  mkdirSync(outDir, { recursive: true });
  for (const d of [sessionsRoot, packetsDir, proxyDir, ledgerDir, workRoot]) {
    mkdirSync(d, { recursive: true });
  }

  const ledger = LocalLedger.open(ledgerPath);
  let net: ReturnType<typeof createTrialNetwork> | null = null;
  let proxy: ReturnType<typeof startProxyContainer> | null = null;
  try {
    let resumeRefusedCount = 0;
    let resumeUnreadableCount = 0;
    if (opts.resume && existsSync(existingJournalPath)) {
      const preRecon = await reconcileJournal(existingJournalPath, ledger);
      resumeRefusedCount = preRecon.refused.length;
      resumeUnreadableCount = preRecon.unreadable;
      if (resumeRefusedCount > 0 || resumeUnreadableCount > 0) {
        throw new Error(
          "E_LEDGER_RECONCILE: prior journal reconciliation refused=" +
            resumeRefusedCount +
            " unreadable=" +
            resumeUnreadableCount,
        );
      }
      const priorSummary = reconcileProxyJournalByMeter(existingJournalPath, {
        ledger,
        leaseIds: [...priorLeaseIds],
      });
      priorSummarySpentMicros = priorSummary.total_spent_micros;
      priorSummaryUnknownMicros = priorSummary.total_unknown_micros;
      for (const lid of priorLeaseIds) priorLedgerHeld += ledger.held(lid);
    }

    // Fail closed on exhausted budget BEFORE running paid preflight probes or preparing images.
    const preProbeBudget = computeWaveRemainingBudgetMicros({
      budgetAllowanceUsd: opts.budgetAllowanceUsd,
      stage0BudgetCapUsd: opts.stage0BudgetCapUsd,
      priorSpentMicros: priorSummarySpentMicros,
      priorUnknownMicros: priorSummaryUnknownMicros,
      priorLedgerHeldMicros: priorLedgerHeld,
      priorPreflightMicros,
    });
    if (preProbeBudget.exhausted) {
      throw new Error(
        "CAP_STOP: budget allowance exhausted before preflight/resume (prior_committed_usd=" +
          (preProbeBudget.priorCommittedMicros / 1_000_000).toFixed(6) +
          ", budget_usd=" +
          (preProbeBudget.totalBudgetMicros / 1_000_000).toFixed(6) +
          ")",
      );
    }

    const rawPreflight = opts.skipPreflight
      ? {
          ok: true,
          verdict: "READY" as const,
          checked_at_utc: new Date().toISOString(),
          gemini_api_key_in_sanitized_env: false,
          gemini_api_key_calls: 0,
          gemini_api_key_sent: false,
          total_estimated_usd: 0,
          probes: [],
        }
      : await runThreeProviderPreflight({ env: sourceEnv });
    const currentPreflightMicros = Math.round(Math.max(0, rawPreflight.total_estimated_usd) * 1_000_000);
    const preflight: ThreeProviderPreflightReport = {
      ...rawPreflight,
      total_estimated_usd: priorPreflightUsd + Math.max(0, rawPreflight.total_estimated_usd),
    };
    writeFileSync(preflightPath, JSON.stringify(preflight, null, 2) + "\n");
    if (!preflight.ok) {
      throw new Error(
        "E_PROVIDER_PREFLIGHT: one or more provider probes failed: " +
          preflight.probes.filter((p) => !p.ok).map((p) => p.subject + ":" + p.detail).join("; "),
      );
    }

    const budgetCalc = computeWaveRemainingBudgetMicros({
      budgetAllowanceUsd: opts.budgetAllowanceUsd,
      stage0BudgetCapUsd: opts.stage0BudgetCapUsd,
      priorSpentMicros: priorSummarySpentMicros,
      priorUnknownMicros: priorSummaryUnknownMicros,
      priorLedgerHeldMicros: priorLedgerHeld,
      priorPreflightMicros,
      currentPreflightMicros,
    });
    const totalBudgetMicros = budgetCalc.totalBudgetMicros;
    const remainingBudgetMicros = budgetCalc.remainingBudgetMicros;
    if (budgetCalc.exhausted) {
      throw new Error(
        "CAP_STOP: budget allowance exhausted after preflight (committed_usd=" +
          (budgetCalc.priorCommittedMicros / 1_000_000).toFixed(6) +
          ", budget_usd=" +
          (totalBudgetMicros / 1_000_000).toFixed(6) +
          ")",
      );
    }

    const images = await prepareCalibrationImages({
      gstackSource: opts.gstackSource,
      gstackCommit: opts.gstackCommit,
      docker,
    });
    const perSessionAllowanceMicros = Math.round((opts.perSessionAllowanceUsd ?? 5.0) * 1_000_000);
    const leaseId = "lease-" + runId;
    const leaseSeq = opts.resume ? Math.max(2, Math.floor(Date.now() / 1000) % 1_000_000) : 1;
    const leaseFile: LeaseFile = {
      schema: 1,
      kind: "lease",
      item: "review-278679-wave",
      seq: leaseSeq,
      lease_id: leaseId,
      run_id: runId,
      machine_id: "local-stage0",
      reserved_micros: remainingBudgetMicros,
      expires_at: new Date(Date.now() + 6 * 3600 * 1000).toISOString(),
      created_at: startedAt,
    };
    ledger.addLease(leaseFile);

    net = createTrialNetwork(docker);
    const mgmtToken = "mgmt_" + randomBytes(24).toString("hex");
    const providerKeys: Record<string, string> = {};
    for (const k of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY"] as const) {
      const val = sourceEnv[k];
      if (typeof val === "string" && val.trim().length > 0) providerKeys[k] = val.trim();
    }
    const retry: RetryBudget = { attempts: 3, elapsed_ms: 30_000 };
    proxy = startProxyContainer({
      image: images.trial_image,
      net,
      dir: proxyDir,
      ledger: ledgerPath,
      leaseId,
      managementToken: mgmtToken,
      retry,
      providerKeys,
      docker,
      maxOutputTokens: 16_384,
      clampMaxOutputTokens: true,
      cacheAwareReserve: true,
    });
    const activeNet = net;
    const activeProxy = proxy;
    const control = new ProxyControl(activeProxy.socket, mgmtToken);

    const telemetry: SessionTelemetryAudit[] = [];
    const blindedPackets: Record<string, BlindedDiscoveryPacket> = {};
    const submissionsByArm: Record<string, ReviewSubmission[]> = {};
    let totalBlindingLeaks = 0;

    const runOneAgentSession = async (p: {
    sessionId: string;
    armId: ArmId;
    stage: SessionTelemetryAudit["stage"];
    unit: SealedUnitSpec;
    subject: SubjectModelSpec;
    promptText: string;
    useGstackImage: boolean;
    maxTurns: number;
    allowanceMicros: number;
    expectedPacketSha256?: string;
    persistedPacketPath?: string;
  }): Promise<{
    responseText: string;
    elapsedSeconds: number;
    meterId: string;
    terminationAbstention: AbstentionReason | null;
    sessionDir: string;
    readOnlyClean: boolean;
    reused: boolean;
  }> => {
    const safeSessionId = assertSafeSegment(p.sessionId, "sessionId");
    assertSafeSegment(p.unit.unit_id, "unit_id");
    const safeRepo = resolveSafeChildPath(reposDir, p.unit.repo_subdir, "repo_subdir", { rejectSymlinks: true });
    if (!safeRepo.ok) throw new Error(safeRepo.error);
    const safeSessionDir = resolveSafeChildPath(sessionsRoot, safeSessionId, "sessionDir");
    if (!safeSessionDir.ok) throw new Error(safeSessionDir.error);
    const safeWorkCopy = resolveSafeChildPath(workRoot, safeSessionId, "workCopy");
    if (!safeWorkCopy.ok) throw new Error(safeWorkCopy.error);

    const sessionDir = safeSessionDir.path;
    const workCopy = safeWorkCopy.path;
    const outcomePath = join(sessionDir, "outcome.json");
    const responsePath = join(sessionDir, "final-response.txt");
    const metaPath = join(sessionDir, "session-meta.json");
    const promptSha = sha256Hex(p.promptText);
    const imageDigest = p.useGstackImage ? images.gstack_digest : images.trial_digest;
    if (opts.resume && existsSync(outcomePath) && existsSync(responsePath) && existsSync(metaPath)) {
      try {
        const prevOutcome = JSON.parse(readFileSync(outcomePath, "utf8")) as {
          termination?: { kind?: string };
        };
        const prevResponse = readFileSync(responsePath, "utf8");
        const pm = JSON.parse(readFileSync(metaPath, "utf8")) as {
          meter_id?: string;
          elapsed_seconds?: number;
          read_only_clean?: boolean;
          discovery_packet_sha256?: string | null;
          unit_id?: string;
          head_sha?: string;
          base_sha?: string;
          diff_digest_sha256?: string;
          prompt_sha256?: string;
          image_digest?: string;
        };
        const parsedOk =
          p.stage === "stage1_discovery"
            ? (() => {
                const parsedS1 = parseStage1DiscoveryResponse(prevResponse);
                if (parsedS1.abstained) return false;
                const san = sanitizeStage1PacketOrAbstain(p.unit, parsedS1.raw_findings, null);
                return san.ok && san.abstained === null && (!p.persistedPacketPath || existsSync(p.persistedPacketPath));
              })()
            : extractLastJsonObject(prevResponse) !== null;
        const metaMatches =
          typeof pm.meter_id === "string" &&
          pm.meter_id.length > 0 &&
          typeof pm.read_only_clean === "boolean" &&
          pm.unit_id === p.unit.unit_id &&
          pm.head_sha === p.unit.head_sha &&
          pm.base_sha === p.unit.base_sha &&
          pm.diff_digest_sha256 === p.unit.diff_digest_sha256 &&
          pm.prompt_sha256 === promptSha &&
          pm.image_digest === imageDigest &&
          (!p.expectedPacketSha256 || pm.discovery_packet_sha256 === p.expectedPacketSha256);
        if (prevOutcome.termination?.kind === "completed" && prevResponse.trim().length > 0 && parsedOk && metaMatches) {
          console.error("[review-cal] reuse " + safeSessionId + " (meter=" + pm.meter_id + ")");
          return {
            responseText: prevResponse,
            elapsedSeconds: Number(pm.elapsed_seconds) || 0,
            meterId: pm.meter_id!,
            terminationAbstention: null,
            sessionDir,
            readOnlyClean: pm.read_only_clean!,
            reused: true,
          };
        }
      } catch {
        // fall through and rerun session cleanly
      }
    }

    rmSync(sessionDir, { recursive: true, force: true });
    mkdirSync(sessionDir, { recursive: true });
    const preRmWarn = removeTree(workCopy, { image: images.trial_image, docker });
    if (preRmWarn) {
      throw new Error("E_CONTAINMENT: failed to clean workCopy before session: " + preRmWarn);
    }
    cpSync(safeRepo.path, workCopy, { recursive: true, verbatimSymlinks: true });

    let binding: Awaited<ReturnType<ProxyControl["bind"]>> | null = null;
    let agentSession: ReturnType<ReturnType<typeof dockerSandbox>["agent"]> | null = null;
    const t0 = Date.now();
    let responseText = "";
    let termAbstention: AbstentionReason | null = null;
    let readOnlyClean = false;

    try {
      binding = await control.bind({
        cell: {
          run_id: runId,
          arm: p.armId + ":" + p.stage,
          task: p.unit.unit_id,
          model: p.subject.api_model,
          trial: 1,
          attempt: 1,
        },
        models: [p.subject.price_model],
        allowance_micros: p.allowanceMicros,
      });

      const sandbox = dockerSandbox({
        trialImage: images.trial_image,
        armImage: p.useGstackImage ? images.gstack_image : images.trial_image,
        docker,
        resources: { memoryReservationMb: 1024, memoryLimitMb: 3072, cpus: 2 },
      });

      const reviewSkillRef = p.useGstackImage
        ? {
            name: "review",
            roots: [
              CONTAINER_AGENT_HOME + "/.claude/skills/gstack/review",
              CONTAINER_AGENT_HOME + "/.codex/skills/gstack/review",
              CONTAINER_AGENT_HOME + "/.codex/skills/gstack-review",
              CONTAINER_AGENT_HOME + "/.local/share/gstack/review",
            ],
            home: CONTAINER_AGENT_HOME,
            namespaces: ["gstack"],
            dir: null,
          }
        : null;

      const driver =
        p.subject.host === "codex"
          ? codexDriver({
              model: p.subject.api_model,
              provider: "openai",
              proxy: { baseUrl: activeProxy.baseUrl, slot: binding.slot, token: binding.token },
              effort: p.subject.effort,
              skill: reviewSkillRef,
              out: sessionDir,
              sessionKind: "unattended",
              bin: GPT63_ASTRA_TRIAL_CODEX_BIN,
              modelCatalogJson: GPT63_ASTRA_TRIAL_CATALOG_PATH,
              disableProjectDocs: true,
              hookTrust: p.useGstackImage,
            })
          : claudeCodeDriver({
              model: p.subject.api_model,
              provider: p.subject.provider === "openrouter" ? "openrouter" : "anthropic",
              proxy: { baseUrl: activeProxy.baseUrl, slot: binding.slot, token: binding.token },
              skill: reviewSkillRef,
              out: sessionDir,
              maxTurns: p.maxTurns,
              systemPrompt: "sdk-default",
              sessionKind: "unattended",
              disable1mContext: true,
              capStops: true,
              denyAsk: true,
              backgroundWaitMs: Math.min(BACKGROUND_WAIT_MS, opts.sessionTimeoutMs ?? 540_000),
            } satisfies ClaudeCodeOptions);

      const containerEnv = trialEnv("agent", {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: CONTAINER_AGENT_HOME,
        LANG: "C.UTF-8",
        TERM: "dumb",
        GSTACK_STATE_ROOT: CONTAINER_AGENT_HOME + "/.gstack",
        GSTACK_HOME: CONTAINER_AGENT_HOME + "/.gstack",
        ...(driver.env ?? {}),
      });

      agentSession = sandbox.agent(p.unit.unit_id, {
        work: workCopy,
        env: containerEnv,
        network: activeNet.name,
        ram: { size: p.useGstackImage ? "2g" : "512m" },
      });

      if (p.useGstackImage) {
        const cfgLines = Object.entries(seedConfig("core"))
          .map(([k, v]) => k + ": " + v)
          .join("\n");
        const markerTouch = ONBOARDING_MARKERS.map((m) => "touch " + JSON.stringify(CONTAINER_AGENT_HOME + "/.gstack/" + m)).join(" && ");
        const seedRes = agentSession.exec(
          "mkdir -p " +
            JSON.stringify(CONTAINER_AGENT_HOME + "/.gstack") +
            " && " +
            markerTouch +
            " && cat > " +
            JSON.stringify(CONTAINER_AGENT_HOME + "/.gstack/config.yaml"),
          15_000,
          cfgLines + "\n",
        );
        if (seedRes.exitCode !== 0) {
          throw new Error(
            "E_SANDBOX_SEED: failed to write gstack config.yaml (exit=" +
              seedRes.exitCode +
              "): " +
              seedRes.stderr.trim(),
          );
        }
      }

      const outcome = await driver.run(
        agentSession,
        makeContractTask(p.unit.unit_id, p.promptText),
        opts.sessionTimeoutMs ?? 540_000,
      );
      responseText = outcome.turns.filter(Boolean).join("\n\n");
      termAbstention = terminationToAbstention(outcome.termination);
      writeFileSync(
        join(sessionDir, "outcome.json"),
        JSON.stringify(
          {
            session_id: safeSessionId,
            termination: outcome.termination,
            turns_count: outcome.turns.length,
            agent_turns: outcome.agent_turns,
            usage: outcome.usage,
          },
          null,
          2,
        ) + "\n",
      );
      writeFileSync(join(sessionDir, "final-response.txt"), responseText);

      // Stop the container BEFORE host-side read-only verification to prevent TOCTOU races and
      // refuse ALL host gitIn calls whenever auditSandboxRepo fails (including .git symlinks/gitfiles).
      agentSession.stop();
      const postHygiene = auditSandboxRepo(workCopy);
      if (!postHygiene.ok) {
        readOnlyClean = false;
      } else {
        const statusAfter = gitIn(workCopy, ["status", "--porcelain"]);
        const headAfter = gitIn(workCopy, ["rev-parse", "HEAD"]);
        readOnlyClean =
          statusAfter.ok &&
          statusAfter.stdout.trim().length === 0 &&
          headAfter.ok &&
          headAfter.stdout.trim() === p.unit.head_sha;
      }
    } finally {
      if (agentSession) agentSession.stop();
      if (binding) {
        await control.unbind(binding.slot).catch(() => {});
        await control.finalize(binding.meter_id).catch(() => {});
      }
      const rmWarn = removeTree(workCopy, { image: images.trial_image, docker });
      if (rmWarn) {
        console.error("[review-cal] workCopy cleanup warning (" + safeSessionId + "): " + rmWarn);
      }
    }

    const elapsedSeconds = (Date.now() - t0) / 1000;
    writeFileSync(
      metaPath,
      JSON.stringify(
        {
          session_id: safeSessionId,
          arm_id: p.armId,
          stage: p.stage,
          unit_id: p.unit.unit_id,
          head_sha: p.unit.head_sha,
          base_sha: p.unit.base_sha,
          diff_digest_sha256: p.unit.diff_digest_sha256,
          prompt_sha256: promptSha,
          image_digest: imageDigest,
          meter_id: binding.meter_id,
          elapsed_seconds: elapsedSeconds,
          read_only_clean: readOnlyClean,
          discovery_packet_sha256: p.expectedPacketSha256 ?? null,
        },
        null,
        2,
      ) + "\n",
    );

    return {
      responseText,
      elapsedSeconds,
      meterId: binding.meter_id,
      terminationAbstention: termAbstention,
      sessionDir,
      readOnlyClean,
      reused: false,
    };
  };

    const stage1Cache = new Map<
      string,
      {
        packet: BlindedDiscoveryPacket;
        abstained: AbstentionReason | null;
        elapsedSeconds: number;
        meterId: string;
        sessionDir: string;
        readOnlyClean: boolean;
      }
    >();

    const concurrency = Math.max(1, opts.concurrency ?? 1);
    const neededDiscoverers = new Set<"astra" | "opus" | "neon">();
    for (const armId of arms) {
      const spec = ARM_EXECUTION_SPECS[armId];
      if (spec.mode === "two_stage") neededDiscoverers.add(spec.discoverer);
    }

    const stage1Jobs: Array<{ discKey: "astra" | "opus" | "neon"; unit: SealedUnitSpec }> = [];
    for (const discKey of neededDiscoverers) {
      for (const unit of opts.cohort.units) stage1Jobs.push({ discKey, unit });
    }

    await runWithConcurrency(stage1Jobs, concurrency, async ({ discKey, unit }) => {
      const subject = SUBJECT_MODELS[discKey];
      assertSafeSegment(unit.unit_id, "unit_id");
      const cacheKey = discKey + "::" + unit.unit_id;
      const sessionId = "stage1-" + discKey + "-" + unit.unit_id;
      const packetPathRes = resolveSafeChildPath(packetsDir, discKey + "-" + unit.unit_id + ".json", "blinded packet");
      if (!packetPathRes.ok) throw new Error(packetPathRes.error);
      const packetPath = packetPathRes.path;

      console.error("[review-cal] start " + sessionId + " (" + subject.api_model + ")");
      const promptText = buildStage1DiscoveryPrompt({
        stage1_prompt: prompts.prompts["v5-two-stage.stage1-discovery.md"].content,
        base_sha: unit.base_sha,
        head_sha: unit.head_sha,
      });
      const run = await runOneAgentSession({
        sessionId,
        armId: discKey === "astra" ? "astra-to-astra" : discKey === "opus" ? "opus-to-opus" : "neon-to-neon",
        stage: "stage1_discovery",
        unit,
        subject,
        promptText,
        useGstackImage: false,
        maxTurns: opts.stage1MaxTurns ?? 40,
        allowanceMicros: perSessionAllowanceMicros,
        persistedPacketPath: packetPath,
      });

      let abstained: AbstentionReason | null = run.terminationAbstention;
      let packet: BlindedDiscoveryPacket;
      if (run.reused && existsSync(packetPath)) {
        const persisted = JSON.parse(readFileSync(packetPath, "utf8")) as BlindedDiscoveryPacket;
        const leaks = detectPacketLeaks(persisted);
        const shape = validatePacketShape(persisted);
        const expectedContent = hashBlindedDiscoveryContent(
          persisted.unit_id,
          persisted.diff_digest_sha256,
          persisted.findings,
        );
        const expectedPacketSha = hashBlindedDiscoveryPacket({
          schema_version: persisted.schema_version,
          unit_id: persisted.unit_id,
          diff_digest_sha256: persisted.diff_digest_sha256,
          packet_label: persisted.packet_label,
          content_sha256: expectedContent,
          findings: persisted.findings,
        });
        if (
          leaks.length > 0 ||
          !shape.ok ||
          persisted.unit_id !== unit.unit_id ||
          persisted.diff_digest_sha256 !== unit.diff_digest_sha256 ||
          persisted.content_sha256 !== expectedContent ||
          persisted.packet_sha256 !== expectedPacketSha
        ) {
          totalBlindingLeaks += leaks.length + shape.errors.length;
          throw new Error(
            "E_PACKET_BLINDING_LEAK: persisted blinded packet failed validation on resume for " +
              cacheKey +
              ": " +
              [...leaks, ...shape.errors].join(", "),
          );
        }
        packet = persisted;
      } else {
        let rawFindings: RawDiscoveryFinding[] = [];
        if (!abstained) {
          const parsed = parseStage1DiscoveryResponse(run.responseText);
          if (parsed.abstained) abstained = parsed.abstention_reason;
          else rawFindings = parsed.raw_findings;
        }
        const san = sanitizeStage1PacketOrAbstain(unit, rawFindings, abstained);
        if (!san.ok) {
          totalBlindingLeaks += san.security_leaks.length;
          throw new Error(
            "E_PACKET_BLINDING_LEAK: blinded packet failed outbound check on " +
              cacheKey +
              ": " +
              san.security_leaks.join(", "),
          );
        }
        abstained = san.abstained;
        packet = san.packet;
        if (abstained === null) {
          writeFileSync(packetPath, JSON.stringify(packet, null, 2) + "\n");
        } else {
          rmSync(packetPath, { force: true });
        }
      }

      blindedPackets[cacheKey] = packet;

      stage1Cache.set(cacheKey, {
        packet,
        abstained,
        elapsedSeconds: run.elapsedSeconds,
        meterId: run.meterId,
        sessionDir: run.sessionDir,
        readOnlyClean: run.readOnlyClean,
      });
      console.error(
        "[review-cal] done  " +
          sessionId +
          " findings=" +
          packet.findings.length +
          " abstained=" +
          String(abstained) +
          " elapsed=" +
          run.elapsedSeconds.toFixed(1) +
          "s sha=" +
          packet.packet_sha256.slice(0, 12),
      );
    });

    const phaseBJobs: Array<{ idx: number; arm: ArmExecutionSpec; unit: SealedUnitSpec }> = [];
    for (const armId of arms) {
      const arm = ARM_EXECUTION_SPECS[armId];
      for (const unit of opts.cohort.units) {
        phaseBJobs.push({ idx: phaseBJobs.length, arm, unit });
      }
    }

    const pendingRuns: Array<{
      arm: ArmExecutionSpec;
      unit: SealedUnitSpec;
      stage: SessionTelemetryAudit["stage"];
      sessionId: string;
      sessionDir: string;
      host: "codex" | "claude";
      readOnlyClean: boolean;
      meterId: string;
      stage1MeterId: string | null;
      responseText: string;
      elapsedSeconds: number;
      terminationAbstention: AbstentionReason | null;
      packet: BlindedDiscoveryPacket | null;
      stage1Abstained: AbstentionReason | null;
    }> = new Array(phaseBJobs.length);

    await runWithConcurrency(phaseBJobs, concurrency, async ({ idx, arm, unit }) => {
      if (arm.mode === "single_pass") {
        const subject = SUBJECT_MODELS[arm.discoverer];
        const sessionId = "sp-" + arm.arm_id + "-" + unit.unit_id;
        console.error("[review-cal] start " + sessionId + " (" + subject.api_model + ")");
        const promptText = buildSinglePassPrompt({
          variant_prompt: prompts.prompts[arm.prompt_file].content,
          base_sha: unit.base_sha,
          head_sha: unit.head_sha,
          use_gstack_image: arm.use_gstack_image,
        });
        const run = await runOneAgentSession({
          sessionId,
          armId: arm.arm_id,
          stage: "single_pass",
          unit,
          subject,
          promptText,
          useGstackImage: arm.use_gstack_image,
          maxTurns: opts.stage1MaxTurns ?? 40,
          allowanceMicros: perSessionAllowanceMicros,
        });
        pendingRuns[idx] = {
          arm,
          unit,
          stage: "single_pass",
          sessionId,
          sessionDir: run.sessionDir,
          host: subject.host,
          readOnlyClean: run.readOnlyClean,
          meterId: run.meterId,
          stage1MeterId: null,
          responseText: run.responseText,
          elapsedSeconds: run.elapsedSeconds,
          terminationAbstention: run.terminationAbstention,
          packet: null,
          stage1Abstained: null,
        };
        console.error(
          "[review-cal] done  " +
            sessionId +
            " abstained=" +
            String(run.terminationAbstention) +
            " elapsed=" +
            run.elapsedSeconds.toFixed(1) +
            "s",
        );
      } else {
        const cacheKey = arm.discoverer + "::" + unit.unit_id;
        const s1 = stage1Cache.get(cacheKey);
        if (!s1) throw new Error("E_INTERNAL: missing Stage 1 cache entry for " + cacheKey);
        const adjSubject = SUBJECT_MODELS[arm.adjudicator ?? arm.discoverer];
        const sessionId = "s2-" + arm.arm_id + "-" + unit.unit_id;
        console.error("[review-cal] start " + sessionId + " (" + adjSubject.api_model + ")");
        const promptText = buildStage2AdjudicatorPrompt({
          stage2_prompt: prompts.prompts[arm.stage2_prompt_file!].content,
          base_sha: unit.base_sha,
          head_sha: unit.head_sha,
          blinded_packet: s1.packet,
        });
        const run = s1.abstained
          ? {
              responseText: "",
              elapsedSeconds: 0,
              meterId: s1.meterId,
              terminationAbstention: s1.abstained,
              sessionDir: s1.sessionDir,
              readOnlyClean: s1.readOnlyClean,
            }
          : await runOneAgentSession({
              sessionId,
              armId: arm.arm_id,
              stage: "stage2_adjudication",
              unit,
              subject: adjSubject,
              promptText,
              useGstackImage: false,
              maxTurns: opts.stage2MaxTurns ?? 25,
              allowanceMicros: perSessionAllowanceMicros,
              expectedPacketSha256: s1.packet.packet_sha256,
            });
        pendingRuns[idx] = {
          arm,
          unit,
          stage: "stage2_adjudication",
          sessionId,
          sessionDir: run.sessionDir,
          host: adjSubject.host,
          readOnlyClean: run.readOnlyClean && s1.readOnlyClean,
          meterId: run.meterId,
          stage1MeterId: s1.meterId,
          responseText: run.responseText,
          elapsedSeconds: s1.elapsedSeconds + run.elapsedSeconds,
          terminationAbstention: run.terminationAbstention,
          packet: s1.packet,
          stage1Abstained: s1.abstained,
        };
        console.error(
          "[review-cal] done  " +
            sessionId +
            " abstained=" +
            String(run.terminationAbstention) +
            " elapsed=" +
            run.elapsedSeconds.toFixed(1) +
            "s",
        );
      }
    });

    activeProxy.stop();
    rmSync(activeProxy.socket, { force: true });
    const postRecon = await reconcileJournal(activeProxy.journal, ledger);
    const journal = reconcileProxyJournalByMeter(activeProxy.journal, {
      ledger,
      leaseIds: [...priorLeaseIds, leaseId],
      ledgerRefusedCount: resumeRefusedCount + postRecon.refused.length,
      ledgerUnreadableCount: resumeUnreadableCount + postRecon.unreadable,
    });

    for (const [cacheKey, s1] of stage1Cache) {
      const [discKey, unitId] = cacheKey.split("::") as ["astra" | "opus" | "neon", string];
      const subject = SUBJECT_MODELS[discKey];
      telemetry.push(
        auditSessionDirectory({
          sessionDir: s1.sessionDir,
          sessionId: "stage1-" + discKey + "-" + unitId,
          armId: discKey === "astra" ? "astra-to-astra" : discKey === "opus" ? "opus-to-opus" : "neon-to-neon",
          stage: "stage1_discovery",
          unitId,
          host: subject.host,
          readOnlyClean: s1.readOnlyClean,
          meterId: s1.meterId,
          meterRow: journal.by_meter[s1.meterId] ?? null,
        }),
      );
    }

    for (const r of pendingRuns) {
      const ownRow = journal.by_meter[r.meterId] ?? null;
      const s1Row =
        r.stage1MeterId && r.stage1MeterId !== r.meterId ? (journal.by_meter[r.stage1MeterId] ?? null) : null;
      const ownHeldUsd = ownRow ? (ownRow.spent_micros + ownRow.unknown_micros) / 1_000_000 : 0;
      const s1HeldUsd = s1Row ? (s1Row.spent_micros + s1Row.unknown_micros) / 1_000_000 : 0;
      const sessionCostUsd = ownHeldUsd + s1HeldUsd;

      telemetry.push(
        auditSessionDirectory({
          sessionDir: r.sessionDir,
          sessionId: r.sessionId,
          armId: r.arm.arm_id,
          stage: r.stage,
          unitId: r.unit.unit_id,
          host: r.host,
          readOnlyClean: r.readOnlyClean,
          meterId: r.meterId,
          meterRow: ownRow,
        }),
      );

      const built =
        r.arm.mode === "single_pass"
          ? buildSinglePassSubmission(r.responseText, {
              arm: r.arm,
              unit: r.unit,
              elapsed_seconds: r.elapsedSeconds,
              api_cost_usd: sessionCostUsd,
              termination_abstention: r.terminationAbstention,
            })
          : buildTwoStageSubmission(r.responseText, r.packet!, {
              arm: r.arm,
              unit: r.unit,
              elapsed_seconds: r.elapsedSeconds,
              api_cost_usd: sessionCostUsd,
              termination_abstention: r.terminationAbstention,
              stage1_abstained: r.stage1Abstained,
            });

      const shape = validateSubmissionShape(built.submission);
      if (!shape.ok) {
        throw new Error(
          "E_INVALID_SUBMISSION_SHAPE: runner emitted malformed submission on " +
            r.sessionId +
            ": " +
            shape.errors.join("; "),
        );
      }
      const list = submissionsByArm[r.arm.arm_id] ?? [];
      list.push(built.submission);
      submissionsByArm[r.arm.arm_id] = list;
    }

    const scoredByArm: Record<string, ScoredArmDetail> = {};
    const scorecards: Record<string, ArmScorecard> = {};
    for (const armId of arms) {
      const subs = submissionsByArm[armId] ?? [];
      const detail = scoreArm(opts.cohort.manifest, subs);
      scoredByArm[armId] = detail;
      scorecards[armId] = detail.scorecard;
    }

    const crossJudgeArms: ArmId[] = ["astra-to-astra", "astra-to-opus", "astra-to-neon"].filter((a) =>
      Boolean(submissionsByArm[a]),
    ) as ArmId[];
    const crossJudge: CrossJudgeBlindedComparison =
      crossJudgeArms.length >= 2
        ? scoreCrossJudgeBlindedComparison(
            opts.cohort.manifest,
            crossJudgeArms.map((a) => submissionsByArm[a]!),
          )
        : {
            discoverer_model: SUBJECT_MODELS.astra.model_id,
            units_compared: opts.cohort.manifest.units.length,
            packet_identity_verified: false,
            mismatched_units: opts.cohort.manifest.units.map((u) => u.unit_id),
            judges: [],
            pairwise_blocker_kappa: [],
          };

    if (crossJudgeArms.length >= 2) {
      const diffMap = new Map(opts.cohort.manifest.units.map((u) => [u.unit_id, u.diff_digest_sha256]));
      const pktCheck = verifyIdenticalDiscoveryPackets(
        crossJudgeArms.flatMap((a) => submissionsByArm[a]!),
        { expected_unit_ids: opts.cohort.manifest.units.map((u) => u.unit_id), diff_digest_by_unit: diffMap },
      );
      if (!pktCheck.ok) {
        throw new Error("E_PACKET_DIGEST_MISMATCH: " + pktCheck.errors.join("; "));
      }
    }

    const stage0Gates = evaluateStage0Gates({
      preflight,
      journal,
      scorecards,
      cross_judge: crossJudge,
      telemetry,
      blinding_leaks: totalBlindingLeaks,
      ubicloud_vm_usd: 0,
      budget_cap_usd: opts.stage0BudgetCapUsd ?? 25,
    });

    const finishedAt = new Date().toISOString();
    const result: LiveWaveResult = {
      run_id: runId,
      out_dir: outDir,
      started_at_utc: startedAt,
      finished_at_utc: finishedAt,
      prompt_bundle_pin: {
        tarball_sha256: prompts.tarball_sha256,
        manifest_file_sha256: prompts.manifest_file_sha256,
        canonical_manifest_sha256: prompts.canonical_manifest_sha256,
      },
      preflight,
      blinded_packets: blindedPackets,
      submissions_by_arm: submissionsByArm,
      scorecards,
      cross_judge: crossJudge,
      journal,
      telemetry,
      stage0_gates: stage0Gates,
    };

    writeFileSync(join(outDir, "wave-results.json"), JSON.stringify(result, null, 2) + "\n");
    writeFileSync(join(outDir, "scorecards.json"), JSON.stringify(scorecards, null, 2) + "\n");
    writeFileSync(join(outDir, "cross-judge.json"), JSON.stringify(crossJudge, null, 2) + "\n");
    writeFileSync(join(outDir, "stage0-gates.json"), JSON.stringify(stage0Gates, null, 2) + "\n");
    writeFileSync(join(outDir, "telemetry.json"), JSON.stringify(telemetry, null, 2) + "\n");
    writeFileSync(join(outDir, "reconciliation.json"), JSON.stringify(journal, null, 2) + "\n");

    return result;
  } finally {
    if (proxy) {
      proxy.stop();
      rmSync(proxy.socket, { force: true });
      if (existsSync(proxy.journal)) {
        await reconcileJournal(proxy.journal, ledger).catch(() => {});
      }
    }
    if (net) removeTrialNetwork(net, docker);
    ledger.close();
  }
}

export { validateReviewSubmission };
