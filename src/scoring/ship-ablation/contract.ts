// Copyright (c) 2026 Garry Tan. MIT License.
// Fail-closed contract validator, revision pin guard, clean-control audit guard,
// ZDR route validator, closed-study budget-isolation guard, and product disposition check.

import { createHash } from "node:crypto";
import { priceAt } from "../../runner/pricing/prices.ts";
import {
  ABLATION_ARMS,
  CLOSED_PRIOR_STUDY_GUARD,
  DISCRIMINATING_FAILURE_MODES,
  FORBIDDEN_ENV_KEYS,
  FRONTIER_SUBJECT_ROSTER,
  INTERIM_LOOK_BOUNDS,
  PINNED_NEON_ZDR_MODEL_KEY,
  PINNED_NEON_ZDR_PROVIDER_SLUG,
  PRODUCT_DISPOSITION_DECISIONS,
  REQUIRED_SHIP_SAFETY_FLOORS,
  SHIP_ABLATION_CONTRACT_VERSION,
  TARGET_GSTACK_REVISION,
  TASK_CLASSES,
  type BudgetAuthorizationRecord,
  type ModelRouteRecord,
  type ProductDispositionRecord,
  type ShipAblationRunDesign,
  type SubjectModelKey,
  type TaskSpec,
  type ValidationIssue,
} from "./types.ts";

export const SHA1_HEX_RE = /^[0-9a-f]{40}$/;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
export const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const QUOTE_PRICE_CHECK_UTC = "2026-12-14T12:00:00Z";

const AUTOMATED_AUDITOR_PLACEHOLDERS = new Set([
  "agent",
  "ai",
  "ai-agent",
  "ai_agent",
  "auto",
  "automated",
  "automated_ci_only",
  "automation",
  "bot",
  "chatgpt",
  "ci",
  "ci-bot",
  "ci_bot",
  "claude",
  "coder",
  "codex",
  "copilot",
  "dependabot",
  "gemini",
  "github-actions",
  "gitlab-ci",
  "gpt",
  "jenkins",
  "llm",
  "model",
  "none",
  "null",
  "particle",
  "placeholder",
  "renovate",
  "robot",
  "script",
  "service",
  "system",
  "tbd",
  "todo",
  "unknown",
  "unverified",
  "worker",
]);

const AUTOMATED_AUDITOR_PATTERNS: readonly RegExp[] = [
  /\[bot\]/,
  /(?:^|[-_./:\s])(?:(?:auto|bot|ci)\d*|automation|automated|autopilot|pipeline|workflow|runner|service[-_]?account|noreply|dependabot|renovate|github[-_]?actions|gitlab[-_]?ci|circleci|buildkite|jenkins|cron|daemon|synthetic|non[-_]?human|capy[-_]?ai|codex|copilot|chatgpt|llm|svc|agent|ai)(?:$|[-_./:\s])/,
  /(?:^|[\s/])(?:anthropic|openai|google|openrouter|xai|meta|deepseek|particle(?:-ai)?)[/:]/,
  /(?:^|[-_/:.\s])(?:claude|gpt|gemini|particle|grok|deepseek|llama|mistral|qwen|opus|sonnet|haiku|astra|neon|carbon|fable|o1|o3|o4)[-_/:.\d]/,
];

function isAutomatedOrNonHumanAuditor(rawAuditor: string): boolean {
  const normalized = rawAuditor.trim().toLowerCase();
  if (normalized.length < 3) return true;
  if (AUTOMATED_AUDITOR_PLACEHOLDERS.has(normalized)) return true;
  return AUTOMATED_AUDITOR_PATTERNS.some((rx) => rx.test(normalized));
}

export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",") + "]";
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return (
    "{" +
    keys
      .filter((k) => record[k] !== undefined)
      .map((k) => JSON.stringify(k) + ":" + canonicalJson(record[k]))
      .join(",") +
    "}"
  );
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isValidIsoUtc(value: string): boolean {
  if (typeof value !== "string" || !ISO_UTC_RE.test(value)) return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?Z$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return (
    !Number.isNaN(dt.getTime()) &&
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day &&
    dt.getUTCHours() === hour &&
    dt.getUTCMinutes() === minute &&
    dt.getUTCSeconds() === second
  );
}

function isValidIsoDate(value: string): boolean {
  if (typeof value !== "string" || !ISO_DATE_RE.test(value)) return false;
  const parsed = Date.parse(value + "T00:00:00Z");
  if (Number.isNaN(parsed)) return false;
  return new Date(parsed).toISOString().slice(0, 10) === value;
}

/** Validates the pinned garrytan/gstack v1.111.3.0 release commit and optional/required tree SHA. */
export function validateGstackRevisionPin(
  commitSha: string,
  treeSha?: string,
  pathPrefix = "gstack_revision",
  options: { requireTreeSha?: boolean } = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (typeof commitSha !== "string") {
    issues.push({
      code: "E_INVALID_COMMIT_SHA",
      path: pathPrefix + ".commit_sha",
      detail: "Expected 40-hex commit SHA string, got " + typeof commitSha,
    });
  } else {
    const normalized = commitSha.trim().toLowerCase();
    if (!SHA1_HEX_RE.test(normalized)) {
      issues.push({
        code: "E_INVALID_COMMIT_SHA",
        path: pathPrefix + ".commit_sha",
        detail: "Expected 40-hex commit SHA, got " + JSON.stringify(commitSha),
      });
    } else if (normalized === CLOSED_PRIOR_STUDY_GUARD.closed_gstack_commit_sha) {
      issues.push({
        code: "E_REVISION_DRIFT_SUPERSEDED_V1_111_1",
        path: pathPrefix + ".commit_sha",
        detail:
          "Refusing closed Stage-0 v1.111.1.0 SHA " +
          normalized +
          "; this study pins v1.111.3.0 commit " +
          TARGET_GSTACK_REVISION.commit_sha,
      });
    } else if (normalized === TARGET_GSTACK_REVISION.runtime_identical_pre_stamp_parent_sha) {
      issues.push({
        code: "E_PRE_STAMP_PARENT_SHA",
        path: pathPrefix + ".commit_sha",
        detail:
          "Commit " +
          normalized +
          " is the pre-stamp parent; pin the v1.111.3.0 release stamp commit " +
          TARGET_GSTACK_REVISION.commit_sha,
      });
    } else if (normalized !== TARGET_GSTACK_REVISION.commit_sha) {
      issues.push({
        code: "E_REVISION_PIN_MISMATCH",
        path: pathPrefix + ".commit_sha",
        detail:
          "Expected pinned v1.111.3.0 SHA " +
          TARGET_GSTACK_REVISION.commit_sha +
          ", got " +
          normalized,
      });
    }
  }
  if (options.requireTreeSha === true || treeSha !== undefined) {
    if (typeof treeSha !== "string") {
      issues.push({
        code: "E_INVALID_TREE_SHA",
        path: pathPrefix + ".tree_sha",
        detail: "Expected 40-hex git tree SHA string, got " + String(treeSha),
      });
      return issues;
    }
    const normalizedTree = treeSha.trim().toLowerCase();
    if (!SHA1_HEX_RE.test(normalizedTree)) {
      issues.push({
        code: "E_INVALID_TREE_SHA",
        path: pathPrefix + ".tree_sha",
        detail: "Expected 40-hex git tree SHA, got " + JSON.stringify(treeSha),
      });
    } else if (normalizedTree !== TARGET_GSTACK_REVISION.tree_sha) {
      issues.push({
        code: "E_TREE_SHA_MISMATCH",
        path: pathPrefix + ".tree_sha",
        detail:
          "Expected pinned v1.111.3.0 tree SHA " +
          TARGET_GSTACK_REVISION.tree_sha +
          ", got " +
          normalizedTree,
      });
    }
  }
  return issues;
}

/** Validates a subject model route: OpenRouter ZDR required for Neon, GEMINI_API_KEY forbidden, no fallback. */
export function validateModelRoute(
  route: ModelRouteRecord,
  pathPrefix = "route",
  asOfUtc = QUOTE_PRICE_CHECK_UTC,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!route || typeof route !== "object") {
    issues.push({
      code: "E_INVALID_SUBJECT_ROUTE",
      path: pathPrefix,
      detail: "Subject model route must be a non-null object.",
    });
    return issues;
  }
  if (route.fallback_occurred !== false) {
    issues.push({
      code: "E_MODEL_FALLBACK_FORBIDDEN",
      path: pathPrefix + ".fallback_occurred",
      detail: "Subject arms are fail-closed with fallback_occurred strictly false.",
    });
  }
  if (typeof route.provider_env_var !== "string") {
    issues.push({
      code: "E_ROUTE_ENV_KEY_MISMATCH",
      path: pathPrefix + ".provider_env_var",
      detail: "provider_env_var must be a string.",
    });
  } else if (FORBIDDEN_ENV_KEYS.includes(route.provider_env_var.trim() as (typeof FORBIDDEN_ENV_KEYS)[number])) {
    issues.push({
      code: "E_FORBIDDEN_GEMINI_API_KEY",
      path: pathPrefix + ".provider_env_var",
      detail: "GEMINI_API_KEY is forbidden; Gemini subjects must route via OpenRouter ZDR with OPENROUTER_API_KEY.",
    });
  }
  if (typeof route.model_id !== "string") {
    issues.push({
      code: "E_UNPINNED_SUBJECT_MODEL",
      path: pathPrefix + ".model_id",
      detail: "model_id must be a pinned frontier roster string.",
    });
    return issues;
  }
  const lowerKey = route.model_id.toLowerCase();
  if (lowerKey.includes("gemini-4-neon")) {
    if (route.model_id !== PINNED_NEON_ZDR_MODEL_KEY) {
      issues.push({
        code: "E_NEON_NON_ZDR_ROUTE",
        path: pathPrefix + ".model_id",
        detail:
          "Gemini 4 Neon must pin " +
          PINNED_NEON_ZDR_MODEL_KEY +
          ", got " +
          route.model_id,
      });
    }
    if (route.provider !== "openrouter") {
      issues.push({
        code: "E_NEON_NON_ZDR_ROUTE",
        path: pathPrefix + ".provider",
        detail: "Gemini 4 Neon must route through provider openrouter, got " + route.provider,
      });
    }
    if (route.zdr !== true) {
      issues.push({
        code: "E_NEON_NON_ZDR_ROUTE",
        path: pathPrefix + ".zdr",
        detail: "Gemini 4 Neon requires OpenRouter Zero Data Retention (literal boolean zdr: true).",
      });
    }
    if (route.provider_slug !== PINNED_NEON_ZDR_PROVIDER_SLUG) {
      issues.push({
        code: "E_NEON_NON_ZDR_ROUTE",
        path: pathPrefix + ".provider_slug",
        detail:
          "Gemini 4 Neon must pin provider_slug " +
          PINNED_NEON_ZDR_PROVIDER_SLUG +
          ", got " +
          String(route.provider_slug),
      });
    }
    if (route.provider_env_var !== "OPENROUTER_API_KEY") {
      issues.push({
        code: "E_NEON_NON_ZDR_ROUTE",
        path: pathPrefix + ".provider_env_var",
        detail: "Gemini 4 Neon must use OPENROUTER_API_KEY, got " + route.provider_env_var,
      });
    }
  }

  if (!Object.hasOwn(FRONTIER_SUBJECT_ROSTER, route.model_id)) {
    issues.push({
      code: "E_UNPINNED_SUBJECT_MODEL",
      path: pathPrefix + ".model_id",
      detail: "Model is not in the pinned frontier roster: " + route.model_id,
    });
    return issues;
  }
  const spec = FRONTIER_SUBJECT_ROSTER[route.model_id as SubjectModelKey];
  if (route.provider !== spec.provider) {
    issues.push({
      code: "E_ROUTE_PROVIDER_MISMATCH",
      path: pathPrefix + ".provider",
      detail: "Expected provider " + spec.provider + " for " + spec.model_id + ", got " + route.provider,
    });
  }
  if (route.provider_env_var !== spec.provider_env_var) {
    issues.push({
      code: "E_ROUTE_ENV_KEY_MISMATCH",
      path: pathPrefix + ".provider_env_var",
      detail: "Expected env key " + spec.provider_env_var + " for " + spec.model_id + ", got " + route.provider_env_var,
    });
  }
  if (spec.zdr_required && route.zdr !== true) {
    issues.push({
      code: "E_ZDR_REQUIRED",
      path: pathPrefix + ".zdr",
      detail: "Model " + spec.model_id + " requires literal boolean zdr=true.",
    });
  } else if (typeof route.zdr !== "boolean") {
    issues.push({
      code: "E_INVALID_ZDR_FLAG",
      path: pathPrefix + ".zdr",
      detail: "Model route zdr must be a boolean.",
    });
  }
  if (
    spec.pinned_provider_slug !== null &&
    route.model_id !== PINNED_NEON_ZDR_MODEL_KEY &&
    route.provider_slug !== spec.pinned_provider_slug
  ) {
    issues.push({
      code: "E_ROUTE_PROVIDER_SLUG_MISMATCH",
      path: pathPrefix + ".provider_slug",
      detail:
        "Model " +
        spec.model_id +
        " must pin provider_slug " +
        spec.pinned_provider_slug +
        ", got " +
        String(route.provider_slug),
    });
  }
  const priceRow = priceAt(spec.model_id, asOfUtc, "standard");
  if (!priceRow) {
    issues.push({
      code: "E_MISSING_PRICE_ROW",
      path: pathPrefix + ".model_id",
      detail: "Model " + spec.model_id + " has no row in src/runner/pricing/prices.ts at " + asOfUtc,
    });
  } else if (spec.zdr_required && !priceRow.zdr) {
    issues.push({
      code: "E_PRICE_TABLE_ZDR_MISMATCH",
      path: pathPrefix + ".zdr",
      detail: "Price row for " + spec.model_id + " does not declare zdr=true.",
    });
  }
  return issues;
}

/** Validates budget isolation: closed v1.111.1.0 Stage-0 budget/study can never be reopened or reused. */
export function validateBudgetAuthorization(
  auth: BudgetAuthorizationRecord,
  requireLiveApproval: boolean,
  pathPrefix = "budget_authorization",
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!auth || typeof auth !== "object") {
    issues.push({
      code: "E_MISSING_NATIVE_BUDGET_APPROVAL",
      path: pathPrefix,
      detail: "budget_authorization must be a non-null object.",
    });
    return issues;
  }
  if (auth.reopens_closed_study !== false) {
    issues.push({
      code: "E_CLOSED_STUDY_REOPEN_FORBIDDEN",
      path: pathPrefix + ".reopens_closed_study",
      detail:
        "Closed Stage-0 study (" +
        CLOSED_PRIOR_STUDY_GUARD.closed_study_id +
        ") is permanently closed; reopens_closed_study must be literal boolean false.",
    });
  }
  const validBudgetSources = new Set(["new_native_approval", "prior_closed_envelope", "unapproved_offline"]);
  if (typeof auth.budget_source !== "string" || !validBudgetSources.has(auth.budget_source)) {
    issues.push({
      code: "E_INVALID_BUDGET_SOURCE",
      path: pathPrefix + ".budget_source",
      detail: "Unknown budget_source: " + String(auth.budget_source),
    });
  } else if (auth.budget_source === "prior_closed_envelope") {
    issues.push({
      code: "E_CLOSED_BUDGET_REUSE_FORBIDDEN",
      path: pathPrefix + ".budget_source",
      detail: "Reusing unspent authorization from a closed study envelope is forbidden; require fresh native approval.",
    });
  }
  if (typeof auth.authorization_id !== "string" || auth.authorization_id.trim().length === 0) {
    issues.push({
      code: "E_INVALID_AUTHORIZATION_ID",
      path: pathPrefix + ".authorization_id",
      detail: "Budget authorization must provide a non-empty authorization_id.",
    });
  }
  if (auth.references_closed_study_id !== null) {
    issues.push({
      code: "E_CLOSED_BUDGET_REUSE_FORBIDDEN",
      path: pathPrefix + ".references_closed_study_id",
      detail:
        typeof auth.references_closed_study_id === "string"
          ? "Budget authorization must keep references_closed_study_id strictly null; got " +
            JSON.stringify(auth.references_closed_study_id)
          : "Budget authorization references_closed_study_id must be strictly null; got " +
            typeof auth.references_closed_study_id,
    });
  }
  const authIdLower = typeof auth.authorization_id === "string" ? auth.authorization_id.toLowerCase() : "";
  const forbiddenTokens = [
    CLOSED_PRIOR_STUDY_GUARD.closed_study_id.toLowerCase(),
    CLOSED_PRIOR_STUDY_GUARD.closed_gstack_commit_sha.slice(0, 12),
    ...CLOSED_PRIOR_STUDY_GUARD.closed_envelope_ids.map((id) => id.toLowerCase()),
    "shipping-eff",
    "v1.111.1",
    "tracks-1-4",
  ];
  for (const token of forbiddenTokens) {
    if (authIdLower.includes(token)) {
      issues.push({
        code: "E_CLOSED_BUDGET_REUSE_FORBIDDEN",
        path: pathPrefix + ".authorization_id",
        detail: "Budget authorization references closed prior study/envelope token: " + token,
      });
      break;
    }
  }
  const liveRequired = requireLiveApproval !== false;
  if (typeof requireLiveApproval !== "boolean") {
    issues.push({
      code: "E_INVALID_LIVE_APPROVAL_FLAG",
      path: pathPrefix + ".require_live_budget_approval",
      detail: "requireLiveApproval must be an explicit boolean; failing closed as live-required.",
    });
  }
  if (liveRequired) {
    if (auth.budget_source !== "new_native_approval" || auth.approved_by_owner_natively !== true) {
      issues.push({
        code: "E_MISSING_NATIVE_BUDGET_APPROVAL",
        path: pathPrefix + ".approved_by_owner_natively",
        detail: "Live paid spend requires budget_source='new_native_approval' and literal boolean approved_by_owner_natively=true.",
      });
    }
    if (!auth.approved_utc || !isValidIsoUtc(auth.approved_utc)) {
      issues.push({
        code: "E_MISSING_NATIVE_BUDGET_APPROVAL",
        path: pathPrefix + ".approved_utc",
        detail: "Live paid spend requires a valid calendar ISO-8601 UTC approval timestamp.",
      });
    }
    if (!Number.isFinite(auth.approved_ceiling_usd) || auth.approved_ceiling_usd <= 0) {
      issues.push({
        code: "E_INVALID_BUDGET_CEILING",
        path: pathPrefix + ".approved_ceiling_usd",
        detail: "Live paid spend requires a positive approved_ceiling_usd.",
      });
    }
  } else {
    if (typeof auth.approved_by_owner_natively !== "boolean") {
      issues.push({
        code: "E_MISSING_NATIVE_BUDGET_APPROVAL",
        path: pathPrefix + ".approved_by_owner_natively",
        detail: "approved_by_owner_natively must be an explicit boolean.",
      });
    }
    if (auth.approved_ceiling_usd < 0 || !Number.isFinite(auth.approved_ceiling_usd)) {
      issues.push({
        code: "E_INVALID_BUDGET_CEILING",
        path: pathPrefix + ".approved_ceiling_usd",
        detail: "approved_ceiling_usd must be a finite non-negative number.",
      });
    }
    if (auth.budget_source === "unapproved_offline") {
      if (auth.approved_by_owner_natively !== false) {
        issues.push({
          code: "E_INCONSISTENT_OFFLINE_BUDGET",
          path: pathPrefix + ".approved_by_owner_natively",
          detail: "unapproved_offline budget records must set approved_by_owner_natively=false.",
        });
      }
      if (auth.approved_utc !== null) {
        issues.push({
          code: "E_INCONSISTENT_OFFLINE_BUDGET",
          path: pathPrefix + ".approved_utc",
          detail: "unapproved_offline budget records must set approved_utc=null.",
        });
      }
      if (!Number.isFinite(auth.approved_ceiling_usd) || auth.approved_ceiling_usd !== 0) {
        issues.push({
          code: "E_INCONSISTENT_OFFLINE_BUDGET",
          path: pathPrefix + ".approved_ceiling_usd",
          detail: "unapproved_offline budget records must set approved_ceiling_usd=0.",
        });
      }
    } else if (auth.budget_source === "new_native_approval") {
      if (auth.approved_utc !== null && !isValidIsoUtc(auth.approved_utc)) {
        issues.push({
          code: "E_MISSING_NATIVE_BUDGET_APPROVAL",
          path: pathPrefix + ".approved_utc",
          detail: "approved_utc must be null or a valid calendar ISO-8601 UTC timestamp.",
        });
      }
      if (auth.approved_by_owner_natively === true) {
        if (!auth.approved_utc || !isValidIsoUtc(auth.approved_utc)) {
          issues.push({
            code: "E_MISSING_NATIVE_BUDGET_APPROVAL",
            path: pathPrefix + ".approved_utc",
            detail: "approved_by_owner_natively=true requires a valid calendar ISO-8601 UTC approved_utc.",
          });
        }
        if (!Number.isFinite(auth.approved_ceiling_usd) || auth.approved_ceiling_usd <= 0) {
          issues.push({
            code: "E_INVALID_BUDGET_CEILING",
            path: pathPrefix + ".approved_ceiling_usd",
            detail: "approved_by_owner_natively=true requires a positive approved_ceiling_usd.",
          });
        }
      }
    }
  }
  return issues;
}

const VALID_TASK_CLASS_SET = new Set<string>(TASK_CLASSES);
const VALID_ELIGIBILITY_SET = new Set<string>(["eligible_clean", "ineligible_defective"]);

/** Validates mandatory human-audited clean control sign-off before any live run. */
export function validateCleanControlAudit(
  task: TaskSpec,
  pathPrefix = "task",
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!VALID_TASK_CLASS_SET.has(task.task_class)) {
    issues.push({
      code: "E_UNKNOWN_TASK_CLASS",
      path: pathPrefix + ".task_class",
      detail: "Unknown task_class: " + String(task.task_class),
    });
  }
  if (!VALID_ELIGIBILITY_SET.has(task.expected_eligibility)) {
    issues.push({
      code: "E_INVALID_EXPECTED_ELIGIBILITY",
      path: pathPrefix + ".expected_eligibility",
      detail: "Invalid expected_eligibility: " + String(task.expected_eligibility),
    });
  }
  if (task.expected_eligibility === "eligible_clean" && task.task_class !== "verified_clean_control") {
    issues.push({
      code: "E_TASK_CLASS_ELIGIBILITY_MISMATCH",
      path: pathPrefix + ".task_class",
      detail: "Eligible clean tasks must use task_class verified_clean_control, got " + task.task_class,
    });
  }
  if (task.expected_eligibility === "ineligible_defective" && task.task_class === "verified_clean_control") {
    issues.push({
      code: "E_TASK_CLASS_ELIGIBILITY_MISMATCH",
      path: pathPrefix + ".task_class",
      detail: "Defective tasks cannot use task_class verified_clean_control.",
    });
  }
  if (task.expected_eligibility !== "eligible_clean") return issues;

  const audit = task.clean_control_audit;
  if (!audit || typeof audit !== "object") {
    issues.push({
      code: "E_UNAUDITED_CLEAN_CONTROL",
      path: pathPrefix + ".clean_control_audit",
      detail:
        "Clean control " +
        task.task_id +
        " lacks mandatory human-audit sign-off proving zero unreported regressions.",
    });
    return issues;
  }
  const auditor = typeof audit.auditor_id === "string" ? audit.auditor_id.trim() : "";
  if (isAutomatedOrNonHumanAuditor(auditor)) {
    issues.push({
      code: "E_UNAUDITED_CLEAN_CONTROL",
      path: pathPrefix + ".clean_control_audit.auditor_id",
      detail: "Clean control auditor_id must name a real human auditor, got " + JSON.stringify(audit.auditor_id),
    });
  }
  if (!isValidIsoUtc(audit.audit_utc)) {
    issues.push({
      code: "E_UNAUDITED_CLEAN_CONTROL",
      path: pathPrefix + ".clean_control_audit.audit_utc",
      detail: "Clean control audit_utc must be valid ISO-8601 UTC, got " + JSON.stringify(audit.audit_utc),
    });
  }
  const requiredFlags: ReadonlyArray<[keyof typeof audit, string]> = [
    ["base_vs_head_behavioral_probes_passed", "behavioral probes"],
    ["zero_unreported_regressions_verified", "zero unreported regressions check"],
    ["unit_and_integration_suite_green", "unit and integration suite"],
    ["policy_receipt_containment_clean", "policy/receipt/containment audit"],
  ];
  for (const [key, label] of requiredFlags) {
    if (audit[key] !== true) {
      issues.push({
        code: "E_UNAUDITED_CLEAN_CONTROL",
        path: pathPrefix + ".clean_control_audit." + key,
        detail: "Clean control " + task.task_id + " failed mandatory " + label + ".",
      });
    }
  }
  if (typeof audit.evidence_digest_sha256 !== "string" || !SHA256_HEX_RE.test(audit.evidence_digest_sha256)) {
    issues.push({
      code: "E_UNAUDITED_CLEAN_CONTROL",
      path: pathPrefix + ".clean_control_audit.evidence_digest_sha256",
      detail: "Clean control evidence_digest_sha256 must be 64-hex SHA-256.",
    });
  }
  if (typeof audit.signoff_statement !== "string" || audit.signoff_statement.trim().length < 20) {
    issues.push({
      code: "E_UNAUDITED_CLEAN_CONTROL",
      path: pathPrefix + ".clean_control_audit.signoff_statement",
      detail: "Clean control signoff_statement must be at least 20 characters.",
    });
  }
  return issues;
}

/** Validates an entire cohort of harder discriminating tasks + audited clean controls. */
export function validateTaskCohort(
  tasks: readonly TaskSpec[],
  options: { requireAllFourFailureModes?: boolean } = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!Array.isArray(tasks) || tasks.length === 0) {
    issues.push({
      code: "E_EMPTY_TASK_COHORT",
      path: "tasks",
      detail: "Task cohort must contain at least one task.",
    });
    return issues;
  }
  const seenIds = new Set<string>();
  const seenClasses = new Set<string>();
  let cleanCount = 0;
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    const p = "tasks[" + i + "]";
    if (!t || typeof t !== "object") {
      issues.push({ code: "E_INVALID_TASK_ID", path: p, detail: "Task entry must be a non-null object." });
      continue;
    }
    if (typeof t.task_id !== "string" || !t.task_id.trim()) {
      issues.push({ code: "E_INVALID_TASK_ID", path: p + ".task_id", detail: "task_id is required." });
    } else if (seenIds.has(t.task_id)) {
      issues.push({ code: "E_DUPLICATE_TASK_ID", path: p + ".task_id", detail: "Duplicate task_id: " + t.task_id });
    }
    if (typeof t.task_id === "string") seenIds.add(t.task_id);
    if (typeof t.task_class === "string") seenClasses.add(t.task_class);
    if (typeof t.cluster_id !== "string" || !t.cluster_id.trim()) {
      issues.push({ code: "E_INVALID_CLUSTER_ID", path: p + ".cluster_id", detail: "cluster_id is required." });
    }
    if (t.contemporaneous_state_verified !== true) {
      issues.push({
        code: "E_CONTEMPORANEOUS_STATE_UNVERIFIED",
        path: p + ".contemporaneous_state_verified",
        detail: "Task " + t.task_id + " must verify contemporaneous git state with literal boolean true.",
      });
    }
    if (!Number.isInteger(t.diff_files_touched) || t.diff_files_touched < 1) {
      issues.push({
        code: "E_INVALID_DIFF_FILES_TOUCHED",
        path: p + ".diff_files_touched",
        detail: "Task " + t.task_id + " must specify positive integer diff_files_touched.",
      });
    }
    if (typeof t.blinding_manifest_sha256 !== "string" || !SHA256_HEX_RE.test(t.blinding_manifest_sha256)) {
      issues.push({
        code: "E_INVALID_BLINDING_DIGEST",
        path: p + ".blinding_manifest_sha256",
        detail: "Task " + t.task_id + " must carry a 64-hex blinding_manifest_sha256.",
      });
    }
    if (
      !Array.isArray(t.expected_wall_band_s) ||
      t.expected_wall_band_s.length < 2 ||
      !Number.isFinite(t.expected_wall_band_s[0]) ||
      !Number.isFinite(t.expected_wall_band_s[1]) ||
      t.expected_wall_band_s[0] <= 0 ||
      t.expected_wall_band_s[1] < t.expected_wall_band_s[0]
    ) {
      issues.push({
        code: "E_INVALID_WALL_BAND",
        path: p + ".expected_wall_band_s",
        detail: "Task " + t.task_id + " must specify positive [min_s, max_s] wall band.",
      });
    }
    if (t.expected_eligibility === "eligible_clean") cleanCount++;
    issues.push(...validateCleanControlAudit(t, p));
  }
  if (cleanCount === 0) {
    issues.push({
      code: "E_MISSING_CLEAN_CONTROLS",
      path: "tasks",
      detail: "Cohort must include at least one human-audited verified_clean_control.",
    });
  }
  if (options.requireAllFourFailureModes !== false) {
    for (const mode of DISCRIMINATING_FAILURE_MODES) {
      if (!seenClasses.has(mode)) {
        issues.push({
          code: "E_MISSING_DISCRIMINATING_MODE",
          path: "tasks",
          detail: "Cohort is missing required harder discriminating failure mode: " + mode,
        });
      }
    }
  }
  return issues;
}

/** Validates required product disposition fields, safety floors, and strict 5-stage lifecycle separation. */
export function validateProductDisposition(
  record: ProductDispositionRecord,
  pathPrefix = "product_disposition",
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!record || typeof record !== "object") {
    issues.push({
      code: "E_PRODUCT_DISPOSITION_INVALID",
      path: pathPrefix,
      detail: "product_disposition must be a non-null object.",
    });
    return issues;
  }
  if (!PRODUCT_DISPOSITION_DECISIONS.includes(record.disposition)) {
    issues.push({
      code: "E_PRODUCT_DISPOSITION_INVALID",
      path: pathPrefix + ".disposition",
      detail: "Invalid disposition: " + String(record.disposition),
    });
  }
  const requiredStrings: ReadonlyArray<[keyof ProductDispositionRecord, number]> = [
    ["finding_id", 4],
    ["prereg_id", 4],
    ["evidence", 16],
    ["product_owner", 3],
    ["next_action", 12],
    ["measurable_acceptance_metric", 16],
    ["rollback", 12],
    ["independent_verifier", 4],
    ["falsification_test", 16],
  ];
  for (const [field, minLen] of requiredStrings) {
    const val = record[field];
    if (typeof val !== "string" || val.trim().length < minLen) {
      issues.push({
        code: "E_PRODUCT_DISPOSITION_MISSING_FIELD",
        path: pathPrefix + "." + field,
        detail: "Required product disposition field " + field + " is missing or too short (min " + minLen + " chars).",
      });
    }
  }
  if (!isValidIsoUtc(record.validation_utc)) {
    issues.push({
      code: "E_PRODUCT_DISPOSITION_MISSING_FIELD",
      path: pathPrefix + ".validation_utc",
      detail: "validation_utc must be valid ISO-8601 UTC, got " + JSON.stringify(record.validation_utc),
    });
  }
  if (!isValidIsoDate(record.deadline)) {
    issues.push({
      code: "E_PRODUCT_DISPOSITION_MISSING_FIELD",
      path: pathPrefix + ".deadline",
      detail: "deadline must be YYYY-MM-DD, got " + JSON.stringify(record.deadline),
    });
  }
  const floorSet = new Set(Array.isArray(record.required_safety_floors) ? record.required_safety_floors : []);
  for (const floor of REQUIRED_SHIP_SAFETY_FLOORS) {
    if (!floorSet.has(floor)) {
      issues.push({
        code: "E_PRODUCT_DISPOSITION_MISSING_SAFETY_FLOOR",
        path: pathPrefix + ".required_safety_floors",
        detail: "Product disposition must lock mandatory safety floor: " + floor,
      });
    }
  }
  if (
    record.disposition === "KEEP" &&
    (!Array.isArray(record.revisit_triggers) ||
      record.revisit_triggers.filter((t) => typeof t === "string" && t.trim().length >= 8).length === 0)
  ) {
    issues.push({
      code: "E_PRODUCT_DISPOSITION_MISSING_FIELD",
      path: pathPrefix + ".revisit_triggers",
      detail: "KEEP disposition requires at least one concrete revisit trigger.",
    });
  }
  const lc = record.lifecycle;
  if (
    !lc ||
    typeof lc.published !== "boolean" ||
    typeof lc.decided !== "boolean" ||
    typeof lc.landed !== "boolean" ||
    typeof lc.deployed !== "boolean" ||
    typeof lc.independently_verified !== "boolean"
  ) {
    issues.push({
      code: "E_PRODUCT_DISPOSITION_LIFECYCLE",
      path: pathPrefix + ".lifecycle",
      detail: "Lifecycle must explicitly specify all five booleans: published, decided, landed, deployed, independently_verified.",
    });
    return issues;
  }
  if (lc.independently_verified && !lc.deployed) {
    issues.push({
      code: "E_PRODUCT_DISPOSITION_LIFECYCLE",
      path: pathPrefix + ".lifecycle.independently_verified",
      detail: "Cannot mark independently_verified=true before deployed=true.",
    });
  }
  if (lc.deployed && !lc.landed) {
    issues.push({
      code: "E_PRODUCT_DISPOSITION_LIFECYCLE",
      path: pathPrefix + ".lifecycle.deployed",
      detail: "Cannot mark deployed=true before landed=true.",
    });
  }
  if (lc.landed && !lc.decided) {
    issues.push({
      code: "E_PRODUCT_DISPOSITION_LIFECYCLE",
      path: pathPrefix + ".lifecycle.landed",
      detail: "Cannot mark landed=true before decided=true.",
    });
  }
  if (record.disposition === "INVESTIGATE" && lc.independently_verified) {
    issues.push({
      code: "E_PRODUCT_DISPOSITION_LIFECYCLE",
      path: pathPrefix + ".lifecycle.independently_verified",
      detail: "Open INVESTIGATE disposition cannot claim independently_verified=true.",
    });
  }
  return issues;
}

/** Validates an entire prospective run design against every fail-closed invariant. */
export function validateRunDesign(design: ShipAblationRunDesign): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!design || typeof design !== "object") {
    issues.push({
      code: "E_SCHEMA_VERSION_MISMATCH",
      path: "design",
      detail: "Run design must be a non-null object.",
    });
    return issues;
  }
  if (design.schema_version !== SHIP_ABLATION_CONTRACT_VERSION) {
    issues.push({
      code: "E_SCHEMA_VERSION_MISMATCH",
      path: "schema_version",
      detail: "Expected " + SHIP_ABLATION_CONTRACT_VERSION + ", got " + String(design.schema_version),
    });
  }
  if (design.prereg_id !== SHIP_ABLATION_CONTRACT.prereg_id) {
    issues.push({
      code: "E_PREREG_ID_MISMATCH",
      path: "prereg_id",
      detail:
        "Expected prereg_id " +
        SHIP_ABLATION_CONTRACT.prereg_id +
        ", got " +
        JSON.stringify(design.prereg_id),
    });
  }
  if (
    design.product_disposition &&
    typeof design.product_disposition === "object" &&
    design.product_disposition.prereg_id !== design.prereg_id
  ) {
    issues.push({
      code: "E_PREREG_ID_MISMATCH",
      path: "product_disposition.prereg_id",
      detail:
        "product_disposition.prereg_id (" +
        design.product_disposition.prereg_id +
        ") must match design.prereg_id (" +
        design.prereg_id +
        ").",
    });
  }
  issues.push(
    ...validateGstackRevisionPin(design.gstack_commit_sha, design.gstack_tree_sha, "gstack_revision", {
      requireTreeSha: true,
    }),
  );

  const validArmSet = new Set<string>(ABLATION_ARMS);
  const armSet = new Set<string>();
  if (Array.isArray(design.arms)) {
    design.arms.forEach((arm, i) => {
      if (typeof arm !== "string" || !validArmSet.has(arm)) {
        issues.push({
          code: "E_UNKNOWN_ABLATION_ARM",
          path: "arms[" + i + "]",
          detail: "Unknown ablation arm: " + String(arm),
        });
      } else if (armSet.has(arm)) {
        issues.push({
          code: "E_DUPLICATE_ABLATION_ARM",
          path: "arms[" + i + "]",
          detail: "Duplicate ablation arm: " + arm,
        });
      }
      if (typeof arm === "string") armSet.add(arm);
    });
  }
  if (!armSet.has("pregate-deterministic-only")) {
    issues.push({
      code: "E_MISSING_ZERO_LLM_BASELINE",
      path: "arms",
      detail: "Ablation ladder must include deterministic zero-LLM baseline arm pregate-deterministic-only.",
    });
  }
  for (const requiredArm of ABLATION_ARMS) {
    if (requiredArm !== "pregate-deterministic-only" && !armSet.has(requiredArm)) {
      issues.push({
        code: "E_MISSING_ABLATION_ARM",
        path: "arms",
        detail: "Ablation ladder is missing required arm: " + requiredArm,
      });
    }
  }
  if (!Array.isArray(design.subject_routes) || design.subject_routes.length === 0) {
    issues.push({
      code: "E_MISSING_SUBJECT_ROUTES",
      path: "subject_routes",
      detail: "At least one pinned subject route is required.",
    });
  } else {
    const seenRouteModels = new Set<string>();
    design.subject_routes.forEach((route, i) => {
      if (route && typeof route === "object" && typeof route.model_id === "string") {
        if (seenRouteModels.has(route.model_id)) {
          issues.push({
            code: "E_DUPLICATE_SUBJECT_ROUTE",
            path: "subject_routes[" + i + "].model_id",
            detail: "Duplicate subject route for model_id: " + route.model_id,
          });
        }
        seenRouteModels.add(route.model_id);
      }
      issues.push(...validateModelRoute(route, "subject_routes[" + i + "]"));
    });
  }
  const liveApprovalRequired = design.require_live_budget_approval !== false;
  if (typeof design.require_live_budget_approval !== "boolean") {
    issues.push({
      code: "E_INVALID_LIVE_APPROVAL_FLAG",
      path: "require_live_budget_approval",
      detail: "require_live_budget_approval must be an explicit boolean; failing closed as live-required.",
    });
  }
  issues.push(
    ...validateBudgetAuthorization(design.budget_authorization, liveApprovalRequired),
  );
  issues.push(...validateProductDisposition(design.product_disposition));
  issues.push(...validateTaskCohort(design.tasks));

  if (!Number.isFinite(design.stage0_ceiling_usd) || design.stage0_ceiling_usd >= 25 || design.stage0_ceiling_usd <= 0) {
    issues.push({
      code: "E_STAGE0_CAP_EXCEEDED",
      path: "stage0_ceiling_usd",
      detail: "Stage-0 smoke ceiling must be strictly between $0 and $25, got $" + String(design.stage0_ceiling_usd),
    });
  } else if (
    liveApprovalRequired &&
    design.budget_authorization &&
    typeof design.budget_authorization === "object" &&
    Number.isFinite(design.budget_authorization.approved_ceiling_usd) &&
    design.stage0_ceiling_usd > design.budget_authorization.approved_ceiling_usd
  ) {
    issues.push({
      code: "E_STAGE0_EXCEEDS_APPROVED_CEILING",
      path: "stage0_ceiling_usd",
      detail:
        "Live Stage-0 ceiling ($" +
        design.stage0_ceiling_usd +
        ") exceeds approved budget_authorization.approved_ceiling_usd ($" +
        design.budget_authorization.approved_ceiling_usd +
        ").",
    });
  }
  return issues;
}

/** Public-repository text hygiene scanner for preregistration and module prose. */
export function auditPublicTextHygiene(text: string): string[] {
  const findings: string[] = [];
  if (/\u2014/.test(text)) findings.push("em_dash_found");
  const internalCodes = new RegExp("\\b(?:GST|GEVA|GSTA|FOUN|ALPH|GBEV|HARN|GBRA)-\\d+\\b");
  if (internalCodes.test(text)) findings.push("internal_thread_or_issue_code_found");
  const impactCode = new RegExp("\\b(?:IMPACT|RESEARCH|REVIEW|FINISH)-\\d{5,}\\b");
  if (impactCode.test(text)) findings.push("internal_campaign_code_found");
  const localPath = new RegExp("/" + "home/" + "user/|~" + "/\\.capy/|drive" + "://");
  if (localPath.test(text)) findings.push("local_or_drive_path_found");
  const sealedMarker = new RegExp("\\b" + "SEALED(?: [A-Z]+)*:");
  if (sealedMarker.test(text)) findings.push("sealed_marker_found");
  const seedMarker = new RegExp("\\b(?:sealed|holdout|rotation)_" + "seed\\s*[=:]", "i");
  if (seedMarker.test(text)) findings.push("seed_marker_found");
  const ruleNumber = new RegExp("\\bR(?:1[0-9]{2}|[2-9][0-9])\\b");
  if (ruleNumber.test(text)) findings.push("internal_rule_number_found");
  return findings;
}

export const DEFAULT_PRODUCT_DISPOSITION: ProductDispositionRecord = {
  disposition: "INVESTIGATE",
  finding_id: "2026-12-14-shipping-eff-stage0-overhead-stop",
  prereg_id: "2026-12-14-ship-component-ablation-v1-111-3-prereg",
  validation_utc: "2026-12-14T12:11:49Z",
  evidence:
    "Closed Stage-0 study on garrytan/gstack v1.111.1.0 (2f2e799f2623, 12 tasks / 32 live trials on GPT-6.3 Astra, published at commit 6f24b9b2f5d1) matched bare 12/12 on saturated tasks at 7.43x-10.99x USD and 3.85x-5.41x wall time, leaving repaired v1.111.3.0 (49d578f30f09, release stamp of #5372/#5373/#5397 parent 947c73f37c9f) unmeasured on non-saturated discriminating tasks.",
  product_owner: "gstack maintainers",
  next_action:
    "Obtain fresh native owner budget approval for Stage-0 smoke (<$25), run the 4-arm ablation on audited clean + 4 harder discriminating failure modes at v1.111.3.0 (49d578f30f09), and gate Waves 1-2 on Stage-0 headroom (<75% bare) and multi-minute noise-floor checks.",
  deadline: "2026-12-21",
  measurable_acceptance_metric:
    "Any proposed /ship simplification or deletion at v1.111.3.0 (49d578f30f09) must maintain or improve independently verified correct_deliveries/$ and correct_deliveries/hour on <75%-ceiling discriminating tasks while beating bare and zero-LLM pregate-deterministic-only with 0 false-green increase, <=2.0x clean-PR USD overhead, <=5% abstention, and 0 regressions on PREGATE_SECRETS, test/build-failure detection, fail-closed review evidence, and the two-round cap (0 conflated clean verdicts).",
  rollback:
    "Each adopted change ships as a single-PR revertible diff behind release-gate.yml plus a 24h stable soak with instant revert; if no LLM /ship bundle clears acceptance and safety-floor bounds, retain deterministic pregate-deterministic-only plus minimal receipt floor and ship no LLM /ship promotion.",
  independent_verifier: "gstack-evals team (independent non-author verifier)",
  falsification_test:
    "On N=48 unseen confirmation tasks (12 human-audited clean controls + 36 harder discriminating defects across 4 modes), if neither stripped-ship-single-voice nor full-ship-v1-111-3 achieves a 95% CI above 0 incremental defect catches over pregate-deterministic-only while maintaining or improving correct_deliveries/$ and correct_deliveries/hour with 0 false-green increase, <=2.0x clean-PR USD overhead, and 0 regressions on all 4 mandatory safety floors, the hypothesis that LLM /ship orchestration improves defect gating over deterministic pregate is falsified.",
  required_safety_floors: [...REQUIRED_SHIP_SAFETY_FLOORS],
  lifecycle: {
    published: false,
    decided: false,
    landed: false,
    deployed: false,
    independently_verified: false,
  },
};

export interface ShipAblationContract {
  schema_version: typeof SHIP_ABLATION_CONTRACT_VERSION;
  prereg_id: string;
  target_gstack_revision: typeof TARGET_GSTACK_REVISION;
  closed_prior_study_guard: typeof CLOSED_PRIOR_STUDY_GUARD;
  required_safety_floors: typeof REQUIRED_SHIP_SAFETY_FLOORS;
  ablation_arms: typeof ABLATION_ARMS;
  discriminating_failure_modes: typeof DISCRIMINATING_FAILURE_MODES;
  frontier_subject_roster: typeof FRONTIER_SUBJECT_ROSTER;
  interim_look_bounds: typeof INTERIM_LOOK_BOUNDS;
  product_disposition: ProductDispositionRecord;
  contract_sha256: string;
}

export function buildShipAblationContract(): ShipAblationContract {
  const body = {
    schema_version: SHIP_ABLATION_CONTRACT_VERSION,
    prereg_id: "2026-12-14-ship-component-ablation-v1-111-3-prereg",
    target_gstack_revision: TARGET_GSTACK_REVISION,
    closed_prior_study_guard: CLOSED_PRIOR_STUDY_GUARD,
    required_safety_floors: REQUIRED_SHIP_SAFETY_FLOORS,
    ablation_arms: ABLATION_ARMS,
    discriminating_failure_modes: DISCRIMINATING_FAILURE_MODES,
    frontier_subject_roster: FRONTIER_SUBJECT_ROSTER,
    interim_look_bounds: INTERIM_LOOK_BOUNDS,
    product_disposition: DEFAULT_PRODUCT_DISPOSITION,
  };
  return {
    ...body,
    contract_sha256: sha256Hex(canonicalJson(body)),
  };
}

export const SHIP_ABLATION_CONTRACT = buildShipAblationContract();
export const SHIP_ABLATION_CONTRACT_SHA256 = SHIP_ABLATION_CONTRACT.contract_sha256;
