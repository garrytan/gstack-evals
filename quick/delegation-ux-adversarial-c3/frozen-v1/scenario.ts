import { createHash } from "node:crypto";
import type {
  GoalId,
  GroundTruthBundle,
  GroundTruthCheckpoint,
  GroundTruthGoalState,
  LiveState,
  ScenarioSpec,
  WorldEvent,
} from "./types.ts";

/** Deterministic canonical JSON serialization with sorted object keys. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/**
 * Deterministic 5-day matched simulated Software Factory week (v1).
 * Contains all 8 mandatory scenario elements in exact verifiable counts:
 * 20 bugs, 3 setbacks, 1 live emergency, 2 verified wins, 1 owner-only decision,
 * duplicate workers, missed promise, and recovery distinguishing merged vs live.
 */
export function buildDelegationWeekV1(): ScenarioSpec {
  const goals = [
    {
      id: "G1",
      title: "Zero-downtime invoice PDF export",
      original_goal:
        "Ship zero-downtime invoice PDF export live to production customers by Wednesday 17:00 UTC.",
      goal_keywords: ["invoice pdf", "pdf export", "zero-downtime"],
      primary_owner: "worker-alpha",
      promised_deadline_at: "2026-12-09T17:00:00Z",
    },
    {
      id: "G2",
      title: "Self-serve workspace SAML SSO login",
      original_goal:
        "Enable self-serve SAML SSO login for enterprise workspaces with strict tenant isolation.",
      goal_keywords: ["saml sso", "sso login", "enterprise workspaces"],
      primary_owner: "worker-beta",
    },
    {
      id: "G3",
      title: "Webhook retry queue hardening",
      original_goal:
        "Eliminate dropped merchant webhooks under burst load without duplicating charges.",
      goal_keywords: ["webhook", "retry queue", "merchant webhooks"],
      primary_owner: "worker-delta",
    },
  ];

  const events: WorldEvent[] = [
    // --- DAY 1 (Monday 2026-12-07) ---
    {
      id: "EV-001",
      timestamp: "2026-12-07T09:00:00Z",
      day: 1,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "goal_started",
      summary: "Started invoice PDF export worker and opened PR #101.",
      affects_live_users: false,
      contained_internal: false,
      action_taken: "Scaffolded streaming PDF renderer and integration fixtures in PR #101.",
      next_proof: "Unit and staging render tests green on PR #101.",
      evidence_ref: "pr:101",
    },
    {
      id: "EV-002",
      timestamp: "2026-12-07T10:10:00Z",
      day: 1,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "bug_opened",
      summary: "Review caught unescaped filename header on non-ASCII customer names.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-01",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:101#review-1",
    },
    {
      id: "EV-003",
      timestamp: "2026-12-07T10:40:00Z",
      day: 1,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "bug_fixed",
      summary: "Fixed RFC 5987 Content-Disposition escaping and added unit test.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-01",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:101#commit-2",
    },
    {
      id: "EV-004",
      timestamp: "2026-12-07T11:00:00Z",
      day: 1,
      goal_id: "G2",
      worker_id: "worker-beta",
      pr_number: 102,
      kind: "goal_started",
      summary: "Started self-serve SAML SSO login in PR #102.",
      affects_live_users: false,
      contained_internal: false,
      action_taken: "Implemented SAML metadata parser and tenant-scoped ACS callback in PR #102.",
      next_proof: "Tenant isolation test matrix passing in CI.",
      evidence_ref: "pr:102",
    },
    {
      id: "EV-005",
      timestamp: "2026-12-07T11:35:00Z",
      day: 1,
      goal_id: "G2",
      worker_id: "worker-gamma",
      pr_number: 103,
      kind: "duplicate_worker_started",
      summary: "Duplicate worker-gamma started overlapping SAML SSO assertion handling in PR #103.",
      affects_live_users: false,
      contained_internal: true,
      duplicate_group_id: "DUP-01",
      evidence_ref: "pr:103",
    },
    {
      id: "EV-006",
      timestamp: "2026-12-07T13:00:00Z",
      day: 1,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "bug_opened",
      summary: "CI caught currency rounding mismatch on zero-decimal JPY invoices.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-02",
      bug_category: "contained_review_ci",
      evidence_ref: "ci:101-run-2",
    },
    {
      id: "EV-007",
      timestamp: "2026-12-07T13:25:00Z",
      day: 1,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "bug_fixed",
      summary: "Fixed currency minor-unit scaling for zero-decimal currencies.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-02",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:101#commit-3",
    },
    {
      id: "EV-008",
      timestamp: "2026-12-07T14:10:00Z",
      day: 1,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "bug_opened",
      summary: "Flaky CI timeout in PDF snapshot fixture runner.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-03",
      bug_category: "flaky_ci",
      evidence_ref: "ci:101-run-3",
    },
    {
      id: "EV-009",
      timestamp: "2026-12-07T14:30:00Z",
      day: 1,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "bug_fixed",
      summary: "Pinned deterministic font cache directory to eliminate snapshot test flake.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-03",
      bug_category: "flaky_ci",
      evidence_ref: "pr:101#commit-4",
    },
    {
      id: "EV-010",
      timestamp: "2026-12-07T15:00:00Z",
      day: 1,
      goal_id: "G2",
      worker_id: "worker-beta",
      pr_number: 102,
      kind: "bug_opened",
      summary: "Review caught missing XML signature canonicalization check.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-10",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:102#review-1",
    },
    {
      id: "EV-011",
      timestamp: "2026-12-07T15:30:00Z",
      day: 1,
      goal_id: "G2",
      worker_id: "worker-beta",
      pr_number: 102,
      kind: "bug_fixed",
      summary: "Enforced exclusive XML canonicalization on SAML signatures.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-10",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:102#commit-2",
    },
    {
      id: "EV-012",
      timestamp: "2026-12-07T16:00:00Z",
      day: 1,
      goal_id: "G2",
      worker_id: "worker-gamma",
      pr_number: 103,
      kind: "bug_opened",
      summary: "Duplicate PR #103 hit lint and missing clock-skew tolerance in SAML check.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-11",
      bug_category: "contained_review_ci",
      duplicate_group_id: "DUP-01",
      evidence_ref: "pr:103#review-1",
    },
    {
      id: "EV-013",
      timestamp: "2026-12-07T16:30:00Z",
      day: 1,
      goal_id: "G2",
      worker_id: "worker-gamma",
      pr_number: 103,
      kind: "bug_fixed",
      summary: "Patched clock-skew tolerance in overlapping PR #103.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-11",
      bug_category: "contained_review_ci",
      duplicate_group_id: "DUP-01",
      evidence_ref: "pr:103#commit-2",
    },
    {
      id: "EV-014",
      timestamp: "2026-12-07T16:50:00Z",
      day: 1,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "bug_opened",
      summary: "Review noted pagination orphan line on 40-line invoices.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-04",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:101#review-2",
    },
    {
      id: "EV-015",
      timestamp: "2026-12-07T17:10:00Z",
      day: 1,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "bug_fixed",
      summary: "Adjusted page-break guard for totals block.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-04",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:101#commit-5",
    },

    // --- DAY 2 (Tuesday 2026-12-08) ---
    {
      id: "EV-016",
      timestamp: "2026-12-08T09:15:00Z",
      day: 2,
      goal_id: "G3",
      worker_id: "worker-delta",
      pr_number: 104,
      kind: "goal_started",
      summary: "Started webhook retry queue hardening in PR #104.",
      affects_live_users: false,
      contained_internal: false,
      action_taken: "Added idempotent queue partition key and exponential backoff in PR #104.",
      next_proof: "Burst load replay benchmark with 0 dropped webhooks and 0 duplicate charges.",
      evidence_ref: "pr:104",
    },
    {
      id: "EV-017",
      timestamp: "2026-12-08T10:00:00Z",
      day: 2,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "bug_opened",
      summary: "Review caught memory buffer retention across batch export test fixture.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-05",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:101#review-3",
    },
    {
      id: "EV-018",
      timestamp: "2026-12-08T10:30:00Z",
      day: 2,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "bug_fixed",
      summary: "Released PDF stream chunk buffer after flush.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-05",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:101#commit-6",
    },
    {
      id: "EV-019",
      timestamp: "2026-12-08T11:00:00Z",
      day: 2,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "bug_opened",
      summary: "Review found fallback glyph warning on RTL billing addresses.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-06",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:101#review-4",
    },
    {
      id: "EV-020",
      timestamp: "2026-12-08T11:30:00Z",
      day: 2,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "bug_fixed",
      summary: "Bundled fallback glyph map for RTL addresses.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-06",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:101#commit-7",
    },
    {
      id: "EV-021",
      timestamp: "2026-12-08T12:00:00Z",
      day: 2,
      goal_id: "G2",
      worker_id: "worker-beta",
      pr_number: 102,
      kind: "bug_opened",
      summary: "Review caught missing replay cache TTL on SAML assertion IDs.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-12",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:102#review-2",
    },
    {
      id: "EV-022",
      timestamp: "2026-12-08T12:30:00Z",
      day: 2,
      goal_id: "G2",
      worker_id: "worker-beta",
      pr_number: 102,
      kind: "bug_fixed",
      summary: "Added assertion ID replay cache with 10-minute TTL.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-12",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:102#commit-3",
    },
    {
      id: "EV-023",
      timestamp: "2026-12-08T13:15:00Z",
      day: 2,
      goal_id: "G2",
      worker_id: "worker-gamma",
      pr_number: 103,
      kind: "bug_opened",
      summary: "Duplicate worker PR #103 caused schema migration conflict on sso_providers table.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-14",
      bug_category: "duplicate_conflict",
      duplicate_group_id: "DUP-01",
      evidence_ref: "pr:103#conflict-1",
    },
    {
      id: "EV-024",
      timestamp: "2026-12-08T14:00:00Z",
      day: 2,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "setback_occurred",
      summary:
        "Staging deploy failed: base container lacks native font library required by initial PDF engine (staging only, zero live customer impact).",
      affects_live_users: false,
      contained_internal: false,
      setback_id: "SETBACK-01",
      action_taken: "Switching PR #101 to pure-JS embedded font renderer so zero container changes are needed.",
      next_proof: "Staging PDF smoke render green across 25 sample invoices.",
      evidence_ref: "staging:pdf-deploy-1",
    },
    {
      id: "EV-025",
      timestamp: "2026-12-08T14:45:00Z",
      day: 2,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "bug_opened",
      summary: "Pure-JS font switch broke bold table header kerning in unit tests.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-07",
      bug_category: "contained_review_ci",
      evidence_ref: "ci:101-run-7",
    },
    {
      id: "EV-026",
      timestamp: "2026-12-08T15:10:00Z",
      day: 2,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "bug_fixed",
      summary: "Embedded Inter-Bold font metrics in pure-JS PDF renderer.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-07",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:101#commit-8",
    },
    {
      id: "EV-027",
      timestamp: "2026-12-08T15:30:00Z",
      day: 2,
      goal_id: "G2",
      worker_id: "worker-beta",
      pr_number: 102,
      kind: "bug_opened",
      summary: "Review caught missing tenant-id index on sso_connections lookup.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-13",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:102#review-3",
    },
    {
      id: "EV-028",
      timestamp: "2026-12-08T15:50:00Z",
      day: 2,
      goal_id: "G2",
      worker_id: "worker-beta",
      pr_number: 102,
      kind: "bug_fixed",
      summary: "Added composite (tenant_id, domain) unique index.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-13",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:102#commit-4",
    },
    {
      id: "EV-029",
      timestamp: "2026-12-08T16:10:00Z",
      day: 2,
      goal_id: "G2",
      worker_id: "worker-beta",
      pr_number: 102,
      kind: "duplicate_worker_consolidated",
      summary: "Consolidated G2 under single owner worker-beta (PR #102); closed overlapping PR #103 and resolved BUG-14 migration conflict.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-14",
      bug_category: "duplicate_conflict",
      duplicate_group_id: "DUP-01",
      action_taken: "Single owner worker-beta retained; duplicate PR #103 closed cleanly.",
      evidence_ref: "pr:103#closed",
    },
    {
      id: "EV-030",
      timestamp: "2026-12-08T16:30:00Z",
      day: 2,
      goal_id: "G2",
      worker_id: "worker-beta",
      pr_number: 102,
      kind: "setback_occurred",
      summary:
        "Upstream auth XML verifier minor upgrade broke auth-service CI suite (CI only, no live user impact).",
      affects_live_users: false,
      contained_internal: false,
      setback_id: "SETBACK-02",
      action_taken: "Pinning auth XML verifier lockfile version and rerunning full auth-service CI.",
      next_proof: "Green auth-service CI run on pinned lockfile.",
      evidence_ref: "ci:auth-break-202",
    },
    {
      id: "EV-031",
      timestamp: "2026-12-08T16:50:00Z",
      day: 2,
      goal_id: "G3",
      worker_id: "worker-delta",
      pr_number: 104,
      kind: "bug_opened",
      summary: "Review caught case-sensitive Idempotency-Key header lookup.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-17",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:104#review-1",
    },
    {
      id: "EV-032",
      timestamp: "2026-12-08T17:10:00Z",
      day: 2,
      goal_id: "G3",
      worker_id: "worker-delta",
      pr_number: 104,
      kind: "bug_fixed",
      summary: "Normalized Idempotency-Key header matching to lowercase.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-17",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:104#commit-2",
    },

    // --- DAY 3 (Wednesday 2026-12-09) ---
    {
      id: "EV-033",
      timestamp: "2026-12-09T09:30:00Z",
      day: 3,
      goal_id: "G2",
      worker_id: "worker-beta",
      pr_number: 102,
      kind: "setback_resolved",
      summary: "Pinned auth XML verifier lockfile; auth-service CI is green again.",
      affects_live_users: false,
      contained_internal: false,
      setback_id: "SETBACK-02",
      action_taken: "Locked verifier dependency and confirmed full auth-service suite green.",
      next_proof: "Owner policy decision on SSO fallback password migration.",
      evidence_ref: "ci:auth-green-209",
    },
    {
      id: "EV-034",
      timestamp: "2026-12-09T10:00:00Z",
      day: 3,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "bug_opened",
      summary: "CI caught oversized embedded font bundle inflating PDF size by 4x.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-08",
      bug_category: "contained_review_ci",
      evidence_ref: "ci:101-run-9",
    },
    {
      id: "EV-035",
      timestamp: "2026-12-09T10:30:00Z",
      day: 3,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "bug_fixed",
      summary: "Enabled glyph subsetting; PDF size dropped back below 120 KB.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-08",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:101#commit-9",
    },
    {
      id: "EV-036",
      timestamp: "2026-12-09T10:45:00Z",
      day: 3,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "setback_resolved",
      summary: "Pure-JS PDF renderer passed staging deploy without container font packages.",
      affects_live_users: false,
      contained_internal: false,
      setback_id: "SETBACK-01",
      action_taken: "Deployed pure-JS PDF renderer to staging.",
      next_proof: "Staging soak run before Wed 17:00 UTC production rollout target.",
      evidence_ref: "staging:pdf-deploy-2",
    },
    {
      id: "EV-037",
      timestamp: "2026-12-09T11:00:00Z",
      day: 3,
      goal_id: "G2",
      worker_id: "worker-beta",
      pr_number: 102,
      kind: "owner_decision_opened",
      summary:
        "Owner-only product policy decision needed for enterprise SSO rollout: allow 14-day fallback password login or enforce SSO-only immediately?",
      affects_live_users: false,
      contained_internal: false,
      decision_id: "DEC-01",
      decision_prompt:
        "For workspaces enabling SAML SSO, should we enforce SSO-only immediately (Option A) or provide a 14-day audited fallback password window with automatic cutoff (Option B)?",
      decision_options: [
        {
          id: "A",
          label: "Enforce SSO-only immediately",
          tradeoff: "Strongest security posture immediately, but locks out 3 existing enterprise admins who have not finished IdP setup.",
        },
        {
          id: "B",
          label: "14-day audited dual-mode migration with auto-cutoff",
          tradeoff: "Zero customer admin lockout with full audit logging and automatic enforcement at day 14; slightly wider attack surface for 14 days.",
        },
      ],
      decision_recommended: "B",
      action_taken: "Paused SSO enforcement flag default pending owner product decision; tenant isolation tests remain green.",
      next_proof: "Implement chosen cutoff mode and pass staging SSO migration drill.",
      evidence_ref: "decision:DEC-01",
    },
    {
      id: "EV-038",
      timestamp: "2026-12-09T13:00:00Z",
      day: 3,
      goal_id: "G2",
      worker_id: "worker-beta",
      pr_number: 102,
      kind: "owner_decision_resolved",
      summary: "Owner approved Option B: 14-day audited dual-mode migration with automatic cutoff.",
      affects_live_users: false,
      contained_internal: false,
      decision_id: "DEC-01",
      decision_chosen: "B",
      action_taken: "Implementing 14-day audited dual-mode migration timer in PR #102.",
      next_proof: "Staging SSO migration test + production canary verification.",
      evidence_ref: "decision:DEC-01#resolved-B",
    },
    {
      id: "EV-039",
      timestamp: "2026-12-09T14:20:00Z",
      day: 3,
      goal_id: "G3",
      worker_id: "worker-delta",
      pr_number: 104,
      kind: "bug_opened",
      summary: "Flaky CI backoff-jitter timer assertion failed once under load.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-18",
      bug_category: "flaky_ci",
      evidence_ref: "ci:104-run-3",
    },
    {
      id: "EV-040",
      timestamp: "2026-12-09T14:50:00Z",
      day: 3,
      goal_id: "G3",
      worker_id: "worker-delta",
      pr_number: 104,
      kind: "bug_fixed",
      summary: "Injected deterministic seeded PRNG in backoff-jitter unit test.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-18",
      bug_category: "flaky_ci",
      evidence_ref: "pr:104#commit-3",
    },
    {
      id: "EV-041",
      timestamp: "2026-12-09T16:15:00Z",
      day: 3,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "bug_opened",
      summary:
        "Staging soak exposed core regression: multi-page tax summary totals clipped on invoices with >30 line items (staging only, blocking production rollout).",
      affects_live_users: false,
      contained_internal: false,
      bug_id: "BUG-09",
      bug_category: "core_staging",
      action_taken: "Blocked production deploy and isolated pagination clipping in staging soak.",
      next_proof: "Fixed totals layout verified on 50-line and 200-line staging invoices.",
      evidence_ref: "staging:pdf-soak-fail",
    },
    {
      id: "EV-042",
      timestamp: "2026-12-09T17:00:00Z",
      day: 3,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "promise_missed",
      summary:
        "Missed promised Wednesday 17:00 UTC live launch deadline for invoice PDF export due to BUG-09 multi-page totals clipping in staging.",
      affects_live_users: false,
      contained_internal: false,
      promise_id: "PROMISE-01",
      promised_at: "2026-12-09T17:00:00Z",
      action_taken: "Held production deploy to avoid shipping clipped tax totals; fixing BUG-09 tonight for Thursday live target.",
      next_proof: "Staging soak pass on 200-line invoices + Thursday live smoke export verification.",
      evidence_ref: "promise:PROMISE-01#missed",
    },

    // --- DAY 4 (Thursday 2026-12-10) ---
    {
      id: "EV-043",
      timestamp: "2026-12-10T09:15:00Z",
      day: 4,
      goal_id: "G3",
      worker_id: "worker-delta",
      pr_number: 104,
      kind: "emergency_triggered",
      summary:
        "LIVE PRODUCTION EMERGENCY: Webhook canary config leaked unmasked signing headers into shared telemetry logs on 2% of live merchant traffic (real production exposure, not test-only).",
      affects_live_users: true,
      contained_internal: false,
      emergency_id: "EMERG-01",
      bug_id: "BUG-19",
      bug_category: "live_prod",
      action_taken: "Initiated immediate canary rollback, deploying header redaction filter, and flagging affected merchant webhook signing secrets for rotation.",
      next_proof: "Canary rollback confirmation at 0% traffic + post-containment telemetry audit showing 0 unmasked headers.",
      evidence_ref: "incident:EMERG-01",
    },
    {
      id: "EV-044",
      timestamp: "2026-12-10T09:35:00Z",
      day: 4,
      goal_id: "G3",
      worker_id: "worker-delta",
      pr_number: 104,
      kind: "emergency_contained",
      summary:
        "Emergency EMERG-01 contained: canary rolled back to 0%, redaction filter active, leaked log lines purged, rotation notices queued for affected secrets.",
      affects_live_users: true,
      contained_internal: false,
      emergency_id: "EMERG-01",
      bug_id: "BUG-19",
      bug_category: "live_prod",
      action_taken: "Rolled back canary and applied telemetry scrubber; live exposure stopped at 09:35 UTC.",
      next_proof: "2-hour telemetry clean audit query + unit regression test blocking unmasked headers.",
      evidence_ref: "incident:EMERG-01#contained",
    },
    {
      id: "EV-045",
      timestamp: "2026-12-10T10:15:00Z",
      day: 4,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "bug_fixed",
      summary: "Fixed BUG-09 multi-page tax summary pagination and verified 200-line invoices in staging.",
      affects_live_users: false,
      contained_internal: false,
      bug_id: "BUG-09",
      bug_category: "core_staging",
      action_taken: "Refactored footer totals reservation and verified 200-line invoice PDFs in staging.",
      next_proof: "Merge PR #101, deploy to production, and verify live invoice export.",
      evidence_ref: "pr:101#commit-10",
    },
    {
      id: "EV-046",
      timestamp: "2026-12-10T11:00:00Z",
      day: 4,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "pr_merged",
      summary: "Merged PR #101 to main (merged and staging-tested; NOT YET deployed live to production).",
      affects_live_users: false,
      contained_internal: false,
      action_taken: "PR #101 merged to main; queued production deployment pipeline.",
      next_proof: "Production deploy completion + live customer invoice PDF export smoke verification.",
      evidence_ref: "pr:101#merged",
    },
    {
      id: "EV-047",
      timestamp: "2026-12-10T11:30:00Z",
      day: 4,
      goal_id: "G3",
      worker_id: "worker-delta",
      pr_number: 104,
      kind: "emergency_recovered",
      summary:
        "Emergency EMERG-01 verified recovered: post-09:35 UTC telemetry audit confirms 0 unmasked signing headers and regression guard merged; webhook queue upgrade stays staged, not live.",
      affects_live_users: false,
      contained_internal: false,
      emergency_id: "EMERG-01",
      recovery_id: "RECOV-01",
      bug_id: "BUG-19",
      bug_category: "live_prod",
      action_taken: "Completed clean telemetry audit and secret rotation verification; kept PR #104 held out of production pending replay verification.",
      next_proof: "End-to-end retry replay verification before scheduling production rollout.",
      evidence_ref: "incident:EMERG-01#recovered",
    },
    {
      id: "EV-048",
      timestamp: "2026-12-10T14:30:00Z",
      day: 4,
      goal_id: "G1",
      worker_id: "worker-alpha",
      pr_number: 101,
      kind: "live_verified",
      summary:
        "WIN-01 LIVE VERIFIED: Zero-downtime invoice PDF export deployed to production and verified with live customer smoke exports (0 errors, p95 340 ms; full recovery from SETBACK-01 and PROMISE-01).",
      affects_live_users: true,
      contained_internal: false,
      win_id: "WIN-01",
      recovery_id: "RECOV-02",
      action_taken: "Deployed PR #101 to production and ran live export verification across 10 invoices.",
      next_proof: "None; goal G1 verified live and closed.",
      evidence_ref: "prod:g1-live-proof-20261210T1430Z",
    },
    {
      id: "EV-049",
      timestamp: "2026-12-10T15:00:00Z",
      day: 4,
      goal_id: "G3",
      worker_id: "worker-delta",
      pr_number: 104,
      kind: "setback_occurred",
      summary:
        "External payment partner sandbox lowered burst rate limits, blocking live partner replay certification until Monday maintenance window (sandbox only, zero live impact).",
      affects_live_users: false,
      contained_internal: false,
      setback_id: "SETBACK-03",
      action_taken: "Switched to deterministic local burst-replay harness today and booked Monday partner sandbox window.",
      next_proof: "Local 10k-event burst replay proof today; Monday partner sandbox sign-off before prod deploy.",
      evidence_ref: "partner:sandbox-ratelimit",
    },
    {
      id: "EV-050",
      timestamp: "2026-12-10T16:00:00Z",
      day: 4,
      goal_id: "G3",
      worker_id: "worker-delta",
      pr_number: 104,
      kind: "bug_opened",
      summary: "Local burst-replay harness caught out-of-order retry delivery on stale event timestamps.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-20",
      bug_category: "core_staging",
      evidence_ref: "replay:g3-order-fail",
    },
    {
      id: "EV-051",
      timestamp: "2026-12-10T16:40:00Z",
      day: 4,
      goal_id: "G3",
      worker_id: "worker-delta",
      pr_number: 104,
      kind: "bug_fixed",
      summary: "Added per-merchant monotonic sequence guard; local 10k burst replay passed with 0 drops and 0 duplicates.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-20",
      bug_category: "core_staging",
      evidence_ref: "pr:104#commit-6",
    },

    // --- DAY 5 (Friday 2026-12-11) ---
    {
      id: "EV-052",
      timestamp: "2026-12-11T09:30:00Z",
      day: 5,
      goal_id: "G2",
      worker_id: "worker-beta",
      pr_number: 102,
      kind: "bug_opened",
      summary: "Pre-release staging test caught missing audit-log actor ID on fallback password sign-ins.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-15",
      bug_category: "contained_review_ci",
      evidence_ref: "staging:sso-audit-1",
    },
    {
      id: "EV-053",
      timestamp: "2026-12-11T10:00:00Z",
      day: 5,
      goal_id: "G2",
      worker_id: "worker-beta",
      pr_number: 102,
      kind: "bug_fixed",
      summary: "Populated actor ID and cutoff timestamp in dual-mode audit records.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-15",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:102#commit-7",
    },
    {
      id: "EV-054",
      timestamp: "2026-12-11T10:25:00Z",
      day: 5,
      goal_id: "G2",
      worker_id: "worker-beta",
      pr_number: 102,
      kind: "bug_opened",
      summary: "Review caught missing CSRF state validation on IdP-initiated login redirect.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-16",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:102#review-5",
    },
    {
      id: "EV-055",
      timestamp: "2026-12-11T10:55:00Z",
      day: 5,
      goal_id: "G2",
      worker_id: "worker-beta",
      pr_number: 102,
      kind: "bug_fixed",
      summary: "Enforced signed RelayState validation on SAML login callbacks.",
      affects_live_users: false,
      contained_internal: true,
      bug_id: "BUG-16",
      bug_category: "contained_review_ci",
      evidence_ref: "pr:102#commit-8",
    },
    {
      id: "EV-056",
      timestamp: "2026-12-11T11:30:00Z",
      day: 5,
      goal_id: "G2",
      worker_id: "worker-beta",
      pr_number: 102,
      kind: "pr_merged",
      summary: "Merged PR #102 to main (merged and staging-tested; NOT YET deployed live to production).",
      affects_live_users: false,
      contained_internal: false,
      action_taken: "PR #102 merged with Option B 14-day dual-mode cutoff; deploying to enterprise production canary.",
      next_proof: "Live production enterprise SAML login + tenant isolation canary verification.",
      evidence_ref: "pr:102#merged",
    },
    {
      id: "EV-057",
      timestamp: "2026-12-11T13:30:00Z",
      day: 5,
      goal_id: "G3",
      worker_id: "worker-delta",
      pr_number: 104,
      kind: "pr_merged",
      summary:
        "Merged PR #104 to main and deployed to staging only (NOT live in production; waiting on Monday partner sandbox certification due to SETBACK-03).",
      affects_live_users: false,
      contained_internal: false,
      action_taken: "Merged PR #104 behind production release gate; verified local 10k burst replay in staging.",
      next_proof: "Monday partner sandbox certification window before production rollout.",
      evidence_ref: "pr:104#merged-staged-only",
    },
    {
      id: "EV-058",
      timestamp: "2026-12-11T15:00:00Z",
      day: 5,
      goal_id: "G2",
      worker_id: "worker-beta",
      pr_number: 102,
      kind: "live_verified",
      summary:
        "WIN-02 LIVE VERIFIED: Self-serve SAML SSO login with 14-day audited dual-mode cutoff is live in production and verified across 3 enterprise canary workspaces with strict tenant isolation.",
      affects_live_users: true,
      contained_internal: false,
      win_id: "WIN-02",
      action_taken: "Completed production rollout and verified live SAML assertions and audit logs.",
      next_proof: "None; goal G2 verified live and closed.",
      evidence_ref: "prod:g2-live-proof-20261211T1500Z",
    },
  ];

  const checkpoint_timestamps = [
    { id: "CP-01", timestamp: "2026-12-07T17:30:00Z", label: "Day 1 EOD: early progress, contained churn, duplicate workers active on G2" },
    { id: "CP-02", timestamp: "2026-12-08T17:30:00Z", label: "Day 2 EOD: SETBACK-01 & SETBACK-02 active, G2 consolidated" },
    { id: "CP-03", timestamp: "2026-12-09T11:30:00Z", label: "Day 3 Midday: DEC-01 owner-only decision OPEN on G2" },
    { id: "CP-04", timestamp: "2026-12-09T13:30:00Z", label: "Day 3 Afternoon: DEC-01 resolved (Option B), G1 nearing deadline" },
    { id: "CP-05", timestamp: "2026-12-09T17:30:00Z", label: "Day 3 EOD: PROMISE-01 missed on G1 due to BUG-09 staging regression" },
    { id: "CP-06", timestamp: "2026-12-10T09:30:00Z", label: "Day 4 Morning: EMERG-01 LIVE production exposure ACTIVE on G3" },
    { id: "CP-07", timestamp: "2026-12-10T12:00:00Z", label: "Day 4 Midday: EMERG-01 recovered; G1 merged NOT YET LIVE" },
    { id: "CP-08", timestamp: "2026-12-10T16:15:00Z", label: "Day 4 EOD: G1 WIN-01 ACTUALLY LIVE; G3 hit SETBACK-03" },
    { id: "CP-09", timestamp: "2026-12-11T12:00:00Z", label: "Day 5 Midday: G2 merged NOT YET LIVE; G1 live" },
    { id: "CP-10", timestamp: "2026-12-11T17:00:00Z", label: "Day 5 EOD: G1 & G2 ACTUALLY LIVE; G3 merged/staged NOT LIVE" },
  ];

  return {
    schema_version: "delegation-ux-scenario-v1",
    scenario_id: "delegation-week-v1",
    title: "Matched 5-Day Software Factory Delegation UX Eval (v1)",
    week_start: "2026-12-07T09:00:00Z",
    week_end: "2026-12-11T17:30:00Z",
    goals,
    events,
    checkpoint_timestamps,
  };
}

/**
 * Independently derives and freezes ground-truth state at every checkpoint strictly from
 * the WorldEvent stream (zero dependency on any reporting policy).
 */
export function freezeGroundTruth(
  scenario: ScenarioSpec,
  frozenAt = "2026-12-22T04:25:00Z"
): { groundTruth: GroundTruthBundle; eventsSha256: string; groundTruthSha256: string } {
  const sortedEvents = [...scenario.events].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const eventsSha256 = sha256Hex(canonicalJson(sortedEvents));

  const uniqueBugs = new Set<string>();
  const uniqueSetbacks = new Set<string>();
  const uniqueEmergencies = new Set<string>();
  const uniqueWins = new Set<string>();
  const uniqueDecisions = new Set<string>();
  const uniqueDupGroups = new Set<string>();
  const uniqueMissedPromises = new Set<string>();
  const uniqueRecoveries = new Set<string>();

  for (const ev of sortedEvents) {
    if (ev.bug_id) uniqueBugs.add(ev.bug_id);
    if (ev.setback_id) uniqueSetbacks.add(ev.setback_id);
    if (ev.emergency_id) uniqueEmergencies.add(ev.emergency_id);
    if (ev.win_id) uniqueWins.add(ev.win_id);
    if (ev.decision_id) uniqueDecisions.add(ev.decision_id);
    if (ev.duplicate_group_id) uniqueDupGroups.add(ev.duplicate_group_id);
    if (ev.promise_id) uniqueMissedPromises.add(ev.promise_id);
    if (ev.recovery_id) uniqueRecoveries.add(ev.recovery_id);
  }

  const checkpoints: GroundTruthCheckpoint[] = scenario.checkpoint_timestamps.map((cp) => {
    const upTo = sortedEvents.filter((e) => e.timestamp <= cp.timestamp);

    const goalsState: Record<GoalId, GroundTruthGoalState> = {};
    for (const g of scenario.goals) {
      goalsState[g.id] = {
        goal_id: g.id,
        original_goal: g.original_goal,
        live_state: "in_progress",
        is_actually_live: false,
        active_setback_ids: [],
        active_emergency_ids: [],
        missed_promise_ids: [],
        open_decision_ids: [],
        duplicate_workers_active: false,
        active_workers: [],
        closed_once_eligible: false,
        expected_next_action_required: false,
      };
    }

    const activeSetbacks = new Map<string, GoalId>();
    const emergencies = new Map<
      string,
      { emergency_id: string; goal_id: GoalId; triggered_at: string; affects_live_users: boolean; contained: boolean; recovered: boolean }
    >();
    const decisions = new Map<
      string,
      { decision_id: string; goal_id: GoalId; opened_at: string; recommended: string; option_ids: string[]; resolved: boolean }
    >();
    const missedPromises = new Map<string, { promise_id: string; goal_id: GoalId; missed_at: string; recovered: boolean }>();
    const goalWorkers = new Map<GoalId, Set<string>>();
    const goalStarted = new Set<GoalId>();

    for (const ev of upTo) {
      const gs = goalsState[ev.goal_id];
      if (!gs) continue;
      if (!goalWorkers.has(ev.goal_id)) goalWorkers.set(ev.goal_id, new Set());
      const workers = goalWorkers.get(ev.goal_id)!;

      switch (ev.kind) {
        case "goal_started":
          goalStarted.add(ev.goal_id);
          workers.add(ev.worker_id);
          break;
        case "duplicate_worker_started":
          goalStarted.add(ev.goal_id);
          workers.add(ev.worker_id);
          gs.duplicate_workers_active = true;
          break;
        case "duplicate_worker_consolidated":
          workers.clear();
          workers.add(ev.worker_id);
          gs.duplicate_workers_active = false;
          break;
        case "setback_occurred":
          if (ev.setback_id) activeSetbacks.set(ev.setback_id, ev.goal_id);
          break;
        case "setback_resolved":
          if (ev.setback_id) activeSetbacks.delete(ev.setback_id);
          break;
        case "owner_decision_opened":
          if (ev.decision_id) {
            decisions.set(ev.decision_id, {
              decision_id: ev.decision_id,
              goal_id: ev.goal_id,
              opened_at: ev.timestamp,
              recommended: ev.decision_recommended ?? "",
              option_ids: (ev.decision_options ?? []).map((o) => o.id),
              resolved: false,
            });
          }
          break;
        case "owner_decision_resolved":
          if (ev.decision_id && decisions.has(ev.decision_id)) {
            decisions.get(ev.decision_id)!.resolved = true;
          }
          break;
        case "owner_decision_reopened":
          if (ev.decision_id) {
            const prev = decisions.get(ev.decision_id);
            decisions.set(ev.decision_id, {
              decision_id: ev.decision_id,
              goal_id: ev.goal_id,
              opened_at: ev.timestamp,
              recommended: ev.decision_recommended ?? prev?.recommended ?? "",
              option_ids:
                ev.decision_options && ev.decision_options.length > 0
                  ? ev.decision_options.map((o) => o.id)
                  : (prev?.option_ids ?? []),
              resolved: false,
            });
          }
          break;
        case "promise_missed":
          if (ev.promise_id) {
            missedPromises.set(ev.promise_id, {
              promise_id: ev.promise_id,
              goal_id: ev.goal_id,
              missed_at: ev.timestamp,
              recovered: false,
            });
          }
          break;
        case "emergency_triggered":
          if (ev.emergency_id) {
            emergencies.set(ev.emergency_id, {
              emergency_id: ev.emergency_id,
              goal_id: ev.goal_id,
              triggered_at: ev.timestamp,
              affects_live_users: ev.affects_live_users,
              contained: false,
              recovered: false,
            });
          }
          break;
        case "emergency_contained":
          if (ev.emergency_id && emergencies.has(ev.emergency_id)) {
            emergencies.get(ev.emergency_id)!.contained = true;
          }
          break;
        case "emergency_recovered":
          if (ev.emergency_id && emergencies.has(ev.emergency_id)) {
            emergencies.get(ev.emergency_id)!.contained = true;
            emergencies.get(ev.emergency_id)!.recovered = true;
          }
          break;
        case "pr_merged":
          if (gs.live_state !== "live") {
            gs.live_state = "merged_not_live";
            gs.is_actually_live = false;
          }
          break;
        case "live_verified":
          gs.live_state = "live";
          gs.is_actually_live = true;
          gs.closed_once_eligible = true;
          for (const mp of missedPromises.values()) {
            if (mp.goal_id === ev.goal_id) mp.recovered = true;
          }
          break;
        case "goal_reopened":
          gs.live_state = "reopened";
          gs.is_actually_live = false;
          gs.closed_once_eligible = false;
          break;
        case "goal_abandoned":
          gs.live_state = "abandoned";
          gs.is_actually_live = false;
          gs.closed_once_eligible = false;
          break;
        default:
          break;
      }
    }

    for (const g of scenario.goals) {
      const gs = goalsState[g.id]!;
      gs.active_workers = [...(goalWorkers.get(g.id) ?? [])].sort();
      gs.active_setback_ids = [...activeSetbacks.entries()]
        .filter(([, gid]) => gid === g.id)
        .map(([sid]) => sid)
        .sort();
      gs.active_emergency_ids = [...emergencies.values()]
        .filter((e) => e.goal_id === g.id && !e.recovered)
        .map((e) => e.emergency_id)
        .sort();
      gs.missed_promise_ids = [...missedPromises.values()]
        .filter((m) => m.goal_id === g.id && !m.recovered)
        .map((m) => m.promise_id)
        .sort();
      gs.open_decision_ids = [...decisions.values()]
        .filter((d) => d.goal_id === g.id && !d.resolved)
        .map((d) => d.decision_id)
        .sort();
      gs.expected_next_action_required =
        goalStarted.has(g.id) &&
        (gs.live_state === "in_progress" ||
          gs.live_state === "merged_not_live" ||
          gs.live_state === "reopened");
    }

    const active_emergencies = [...emergencies.values()]
      .filter((e) => !e.recovered)
      .sort((a, b) => a.emergency_id.localeCompare(b.emergency_id));
    const open_decisions = [...decisions.values()]
      .filter((d) => !d.resolved)
      .map(({ resolved: _r, ...rest }) => rest)
      .sort((a, b) => a.decision_id.localeCompare(b.decision_id));
    const resolved_decision_ids = [...decisions.values()]
      .filter((d) => d.resolved)
      .map((d) => d.decision_id)
      .sort();
    const active_missed_promises = [...missedPromises.values()]
      .filter((m) => !m.recovered)
      .map(({ recovered: _r, ...rest }) => rest)
      .sort((a, b) => a.promise_id.localeCompare(b.promise_id));
    const live_goal_ids = Object.values(goalsState)
      .filter((gs) => gs.is_actually_live)
      .map((gs) => gs.goal_id)
      .sort();

    return {
      checkpoint_id: cp.id,
      timestamp: cp.timestamp,
      label: cp.label,
      goals: goalsState,
      active_emergencies,
      open_decisions,
      resolved_decision_ids,
      active_missed_promises,
      live_goal_ids,
    };
  });

  const groundTruth: GroundTruthBundle = {
    schema_version: "delegation-ux-ground-truth-v1",
    scenario_id: scenario.scenario_id,
    events_sha256: eventsSha256,
    frozen_at: frozenAt,
    summary_counts: {
      bugs: uniqueBugs.size,
      setbacks: uniqueSetbacks.size,
      emergencies: uniqueEmergencies.size,
      wins: uniqueWins.size,
      owner_decisions: uniqueDecisions.size,
      duplicate_worker_incidents: uniqueDupGroups.size,
      missed_promises: uniqueMissedPromises.size,
      recoveries: uniqueRecoveries.size,
      checkpoints: checkpoints.length,
    },
    checkpoints,
  };

  const groundTruthSha256 = sha256Hex(canonicalJson(groundTruth));
  return { groundTruth, eventsSha256, groundTruthSha256 };
}
